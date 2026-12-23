import { beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';

import { type EventStagingStore, type EventStore, generateKeyPairs, signEvent } from '@rocket.chat/federation-core';
import { type Pdu, PersistentEventFactory, type RoomID, type UserID } from '@rocket.chat/federation-room';
import { MongoClient } from 'mongodb';

import type { ConfigService } from './config.service';
import { E2EEService } from './e2ee.service';
import { EventEmitterService } from './event-emitter.service';
import { EventNotifierService } from './event-notifier.service';
import { EventService } from './event.service';
import { StagingAreaService } from './staging-area.service';
import { StateService } from './state.service';
import { StickyEventService } from './sticky-event.service';
import { EventStagingRepository } from '../repositories/event-staging.repository';
import { EventRepository } from '../repositories/event.repository';
import { StateGraphRepository, type StateGraphStore } from '../repositories/state-graph.repository';

const ROOM_ID = '!room:remote.example.com';
const ALICE = '@alice:remote.example.com';

function receivedPdu(fields: Record<string, unknown>) {
	return PersistentEventFactory.createFromRawEvent(
		{
			room_id: ROOM_ID,
			sender: ALICE,
			origin_server_ts: 1700000000000,
			depth: 7,
			auth_events: ['$auth:remote.example.com'],
			prev_events: ['$prev:remote.example.com'],
			...fields,
		} as unknown as Pdu,
		'10',
	);
}

describe('EventNotifierService', () => {
	let emitter: EventEmitterService;
	let notifier: EventNotifierService;
	const emitted: { name: string; payload: { event_id: string; event: Record<string, unknown>; sticky?: { expiresAt: number } } }[] = [];

	beforeEach(() => {
		emitter = new EventEmitterService();
		notifier = new EventNotifierService(emitter, {} as StateService, null as never);
		emitted.length = 0;

		for (const name of ['homeserver.matrix.event', 'homeserver.matrix.message', 'homeserver.matrix.membership'] as const) {
			emitter.on(name, (payload) => {
				emitted.push({ name, payload: payload as (typeof emitted)[number]['payload'] });
			});
		}
	});

	test.if(process.env.RUN_MONGO_TESTS)('routes signed, stored SAS controls to the local DM participant instead of chat', async () => {
		const client = new MongoClient(process.env.MONGO_URL ?? 'mongodb://127.0.0.1:27017', { serverSelectionTimeoutMS: 3000 });
		const db = client.db(`verification_wake_${randomUUID()}`);
		const origin = 'remote.example.com';
		const bob = '@bob:local.example.com';
		const key = await generateKeyPairs(new Uint8Array(32).fill(3));
		const config = { serverName: 'local.example.com' } as ConfigService;
		const events = new EventRepository(db.collection<EventStore>('events'));
		const state = new StateService(new StateGraphRepository(db.collection<StateGraphStore>('state')), events, config);
		const e2ee = new E2EEService(config, null as never, state, events, null as never, null as never);
		const wakes: string[][] = [];
		const off = e2ee.onWake((...args) => wakes.push(args));
		const queued: RoomID[] = [];
		const service = new EventService(
			config,
			{ enqueue: (room: RoomID) => queued.push(room) } as never,
			state,
			{ getPublicKey: async () => Buffer.from(key.publicKey).toString('base64') } as never,
			emitter,
			events,
			new EventStagingRepository(db.collection<EventStagingStore>('staging')),
			new EventNotifierService(emitter, state, e2ee),
			new StickyEventService(events, config, state, null as never),
			e2ee,
		);
		const staging = new StagingAreaService(config, service, null as never, null as never, emitter, state, null as never, null as never);
		const create = PersistentEventFactory.newCreateEvent(ALICE as UserID, '11');
		const { roomId } = create;
		const build = (type: string, content: object, fields: object = {}) =>
			state.buildEvent({
				type,
				content,
				room_id: roomId,
				sender: ALICE,
				auth_events: [],
				prev_events: [],
				origin_server_ts: Date.now(),
				depth: 0,
				...fields,
			} as Pdu);
		const member = async (state_key: string, membership: 'join' | 'invite') =>
			state.handlePdu(await build('m.room.member', { membership }, { state_key, sender: membership === 'invite' ? ALICE : state_key }));
		const receive = async (type: string, content: object) => {
			const pdu = await build(type, content);
			const signed = await signEvent(pdu.redactedEvent as Pdu, key, origin, false);
			const keyId = `${key.algorithm}:${key.version}`;
			pdu.addSignature(origin, keyId, signed.signatures[origin][keyId]);
			await service.processIncomingTransaction({ origin, pdus: [pdu.event as Pdu] });
			expect(queued.splice(0)).toEqual([roomId]);
			const worker = staging.processEventForRoom(roomId);
			expect((await worker.next()).done).toBe(false);
			await worker.return(undefined);
			expect((await events.findById(pdu.eventId))?._id).toBe(pdu.eventId);
			await e2ee.stop();
			return pdu.eventId;
		};
		const request = { msgtype: 'm.key.verification.request', body: 'Verify', from_device: 'WEB', methods: ['m.sas.v1'], to: bob };
		const { logger } = state as unknown as { logger: { debug: (entry: unknown) => void } };
		const debug = spyOn(logger, 'debug').mockImplementation(() => undefined);
		try {
			await state.handlePdu(create);
			await member(ALICE, 'join');
			await state.handlePdu(await build('m.room.join_rules', { join_rule: 'invite' }, { state_key: '' }));
			await member(bob, 'invite');
			await member(bob, 'join');
			await receive('m.room.message', request);
			expect(emitted.splice(0).map(({ name }) => name)).toEqual(['homeserver.matrix.message', 'homeserver.matrix.event']);
			expect(wakes).toEqual([]);

			await state.handlePdu(await build('m.room.encryption', { algorithm: 'm.megolm.v1.aes-sha2' }, { state_key: '' }));
			const eventId = await receive('m.room.message', request);
			expect(JSON.stringify(debug.mock.calls).includes('from_device')).toBe(false);
			expect(wakes.splice(0)).toEqual([[bob]]);
			expect(emitted.map(({ name }) => name)).toEqual([]);
			const doneId = await receive('m.key.verification.done', { 'm.relates_to': { rel_type: 'm.reference', event_id: eventId } });
			expect(wakes.splice(0)).toEqual([[bob]]);
			const controls = await e2ee.verificationEvents(roomId, bob, ALICE);
			expect(controls.map(({ event_id }) => event_id)).toEqual([eventId, doneId]);
			await receive('m.room.message', { ...request, to: '@other:local.example.com' });
			await receive('m.key.verification.unknown', {});
			await member('@other:local.example.com', 'invite');
			await member('@other:local.example.com', 'join');
			await receive('m.room.message', request);
			expect(wakes).toEqual([]);
			expect(emitted.map(({ name }) => name)).toEqual([]);
		} finally {
			debug.mockRestore();
			off();
			try {
				await db.dropDatabase();
			} finally {
				await client.close();
			}
		}
	});

	test('notifies a pdu of a type without a typed notification, with every field it was received with', async () => {
		const pdu = receivedPdu({
			type: 'org.matrix.msc3401.call.member',
			state_key: `_${ALICE}_DEVICE_m.call`,
			content: { application: 'm.call', call_id: '', device_id: 'DEVICE' },
			unsigned: { age: 1234 },
			msc4354_sticky: { duration_ms: 3600000 },
		});

		await notifier.notify(pdu);

		expect(emitted).toHaveLength(1);
		expect(emitted[0].name).toBe('homeserver.matrix.event');
		expect(emitted[0].payload.event_id).toBe(pdu.eventId);
		expect(emitted[0].payload.event).toMatchObject({
			type: 'org.matrix.msc3401.call.member',
			state_key: `_${ALICE}_DEVICE_m.call`,
			content: { application: 'm.call', call_id: '', device_id: 'DEVICE' },
			sender: ALICE,
			room_id: ROOM_ID,
			origin_server_ts: 1700000000000,
			unsigned: { age: 1234 },
			msc4354_sticky: { duration_ms: 3600000 },
		});
		expect(emitted[0].payload).not.toHaveProperty('sticky');
	});

	test('tells when the stickiness of a sticky pdu ends', async () => {
		const pdu = receivedPdu({
			type: 'org.matrix.msc4143.rtc.member',
			content: { msc4354_sticky_key: 'member-1' },
			msc4354_sticky: { duration_ms: 3600000 },
		});

		await notifier.notify(pdu, { sticky: { expiresAt: 1700003600000 } });

		expect(emitted[0].payload).toMatchObject({
			event_id: pdu.eventId,
			event: { msc4354_sticky: { duration_ms: 3600000 } },
			sticky: { expiresAt: 1700003600000 },
		});
	});

	test('notifies a state event whose content is empty', async () => {
		const pdu = receivedPdu({
			type: 'org.matrix.msc3401.call.member',
			state_key: `_${ALICE}_DEVICE_m.call`,
			content: {},
		});

		await notifier.notify(pdu);

		expect(emitted.map(({ name }) => name)).toEqual(['homeserver.matrix.event']);
		expect(emitted[0].payload.event.content).toEqual({});
	});

	test.each([
		['m.room.message', 'homeserver.matrix.message', { content: { msgtype: 'm.text', body: 'hi' } }],
		['m.room.member', 'homeserver.matrix.membership', { state_key: ALICE, content: { membership: 'join' } }],
	])('notifies a %s pdu through its typed notification first, then generically', async (type, typedName, fields) => {
		const pdu = receivedPdu({ type, ...fields });

		await notifier.notify(pdu);

		expect(emitted.map(({ name }) => name)).toEqual([typedName, 'homeserver.matrix.event']);
		expect(emitted[1].payload).toEqual({ ...emitted[0].payload, room_id: pdu.roomId });
	});

	test.each([
		[
			'an edit of an event it does not know',
			{
				type: 'm.room.message',
				content: {
					'msgtype': 'm.text',
					'body': '* hi',
					'm.new_content': { msgtype: 'm.text', body: 'hi' },
					'm.relates_to': { rel_type: 'm.replace', event_id: '$unknown:remote.example.com' },
				},
			},
		],
		['a redaction it cannot authorize', { type: 'm.room.redaction', redacts: '$unknown:remote.example.com', content: {} }],
	])('notifies nobody, not even generically, of %s', async (_, fields) => {
		notifier = new EventNotifierService(emitter, { getEvent: async () => null } as unknown as StateService, null as never);

		await notifier.notify(receivedPdu(fields));

		expect(emitted).toEqual([]);
	});
});
