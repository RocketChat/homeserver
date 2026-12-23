import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';

import { type EventStore, generateKeyPairs, signEvent } from '@rocket.chat/federation-core';
import { encodeCanonicalJson } from '@rocket.chat/federation-crypto';
import {
	type EventID,
	type Pdu,
	type PduWithHashesAndSignaturesOptional,
	PersistentEventFactory,
	type UserID,
} from '@rocket.chat/federation-room';
import { MongoClient } from 'mongodb';

import type { ConfigService } from './config.service';
import { EventService } from './event.service';
import { StateService } from './state.service';
import { EventRepository } from '../repositories/event.repository';
import { StateGraphRepository, type StateGraphStore } from '../repositories/state-graph.repository';
import { FederationSDK } from '../sdk';

const alice = '@alice:hs1' as UserID;
const remote = 'hs2:8448';
const bob = `@bob:${remote}` as UserID;
const plain = { msgtype: 'm.text', body: 'private' };
const encrypted = { algorithm: 'm.megolm.v1.aes-sha2', session_id: 'session', ciphertext: 'private' };

it('binds absences to the exact resolved state of each event and ignores missing or unconfirmed memberships', async () => {
	const events = {
		encryptedOriginalStates: async () => [
			{ _id: '$joined', stateId: 'joined' },
			{ _id: '$one', stateId: 'away' },
			{ _id: '$two', stateId: 'away' },
			{ _id: '$unknown', stateId: 'missing' },
		],
		nonJoinedMembershipIds: async () => ['$left'],
	};
	const states = {
		membershipAtStates: async () => [
			{ _id: 'away', eventId: '$left' },
			{ _id: 'joined', eventId: '$back' },
		],
	};
	const service = new StateService(
		states as unknown as StateGraphRepository,
		events as unknown as EventRepository,
		{ serverName: 'hs1' } as ConfigService,
	);
	expect(await service.getEncryptedHistoryAbsences('!room:hs1', bob, ['$one', '$joined', '$unknown', '$two'])).toEqual(['$one', '$two']);
});

describe.skipIf(!process.env.RUN_MONGO_TESTS)('federation event view', () => {
	const client = new MongoClient(process.env.MONGO_URL ?? 'mongodb://127.0.0.1:27017', { serverSelectionTimeoutMS: 3000 });
	const db = client.db(`event_view_${randomUUID()}`);
	let events: EventRepository;
	let state: StateService;
	let sdk: FederationSDK;

	beforeAll(async () => {
		await client.connect();
		events = new EventRepository(db.collection<EventStore>('events'));
		state = new StateService(new StateGraphRepository(db.collection<StateGraphStore>('state')), events, {
			serverName: 'hs1',
		} as ConfigService);
		const eventService = Object.assign(Object.create(EventService.prototype), { eventRepository: events, stateService: state });
		sdk = Object.assign(Object.create(FederationSDK.prototype), { eventService, stateService: state });
	});

	afterAll(async () => {
		try {
			await db.dropDatabase();
		} finally {
			await client.close();
		}
	});

	async function room(version: '10' | '11' | '12' = '11') {
		const create = PersistentEventFactory.newCreateEvent(alice, version);
		await state.handlePdu(create);
		const build = (type: string, content: object, fields: object = {}) =>
			state.buildEvent(
				{
					type,
					content,
					room_id: create.roomId,
					sender: alice,
					depth: 0,
					prev_events: [],
					auth_events: [],
					origin_server_ts: 1000,
					...fields,
				} as PduWithHashesAndSignaturesOptional,
				version,
			);
		const send = async (type: string, content: object, fields?: object) => {
			const event = await build(type, content, fields);
			await state.handlePdu(event);
			return event;
		};
		await send('m.room.member', { membership: 'join' }, { state_key: alice });
		await send('m.room.join_rules', { join_rule: 'invite' }, { state_key: '' });
		const visibility = (history_visibility: string) => send('m.room.history_visibility', { history_visibility }, { state_key: '' });
		const membership = (membership: 'invite' | 'join' | 'leave') =>
			send(
				'm.room.member',
				{ membership },
				{
					state_key: bob,
					sender: membership === 'invite' ? alice : bob,
				},
			);
		return { create, build, send, visibility, membership };
	}

	it('returns normal joins without a wrapper origin and preserves pre-join room state', async () => {
		const { create, send, visibility, membership } = await room('12');
		await visibility('joined');
		const name = await send('m.room.name', { name: 'Private room' }, { state_key: '' });
		await membership('invite');
		const join = await membership('join');
		expect(await events.findById(join.eventId)).not.toHaveProperty('origin');
		for await (const event of [create, name, join]) {
			expect(await sdk.getEventForFederation(event.eventId, remote)).toEqual(event.event);
		}
		expect(await sdk.getEventForFederation('$missing' as EventID, remote)).toBeNull();
	});

	it.each(['10', '12'] as const)('redacts joined-only timeline content without changing signed identity in v%s', async (version) => {
		const { build, send, visibility, membership } = await room(version);
		await visibility('joined');
		const message = await build('m.room.message', plain, { origin: 'hs1', unsigned: { extra: 'private' } });
		const key = await generateKeyPairs(new Uint8Array(32).fill(3));
		const signed = await signEvent(message.redactedEvent as Pdu, key, 'hs1', false);
		const keyId = `${key.algorithm}:${key.version}`;
		message.addSignature('hs1', keyId, signed.signatures.hs1[keyId]);
		await state.handlePdu(message);
		await membership('invite');
		const beforeJoin = await send('m.room.encrypted', encrypted);
		await membership('join');
		const afterJoin = await send('m.room.encrypted', encrypted);
		await visibility('shared');

		for await (const event of [message, beforeJoin]) {
			const view = await sdk.getEventForFederation(event.eventId, remote);
			if (!view) throw new Error('Missing historical predecessor');
			expect(view.content).toEqual({});
			const { signatures, unsigned, ...reference } = view;
			expect(unsigned).not.toHaveProperty('extra');
			expect(signatures).toEqual(event.event.signatures);
			expect(reference.hashes).toEqual(event.event.hashes);
			expect(`$${createHash('sha256').update(encodeCanonicalJson(reference)).digest('base64url')}`).toBe(event.eventId);
			expect((await sdk.getEventById(event.eventId))?.event).toEqual(event.event);
		}
		expect(await sdk.getEventForFederation(afterJoin.eventId, remote)).toEqual(afterJoin.event);
		expect((await sdk.getEventForFederation(afterJoin.eventId, 'hs2'))?.content).toEqual({});
		await events.redactEvent(message.eventId, message.redactedEvent as Pdu);
		expect((await sdk.getEventForFederation(message.eventId, remote))?.hashes).toEqual(message.event.hashes);
	});

	it('honors shared and public history and restricts invited history to the invitation and joined intervals', async () => {
		const { send, visibility, membership } = await room();
		const byDefault = await send('m.room.message', plain);
		await visibility('shared');
		const shared = await send('m.room.message', plain);
		await visibility('world_readable');
		const publicMessage = await send('m.room.message', plain);
		await visibility('invited');
		const beforeInvite = await send('m.room.message', plain);
		await membership('invite');
		const invited = await send('m.room.message', plain);
		await membership('join');
		const joined = await send('m.room.message', plain);
		await membership('leave');
		const absent = await send('m.room.message', plain);
		await membership('invite');
		await membership('join');
		for await (const event of [byDefault, shared, publicMessage, invited, joined]) {
			expect(await sdk.getEventForFederation(event.eventId, remote)).toEqual(event.event);
		}
		for await (const event of [beforeInvite, absent]) {
			expect((await sdk.getEventForFederation(event.eventId, remote))?.content).toEqual({});
		}
	});

	it.each(['11', '12'] as const)('reports only admitted encrypted originals outside the viewer’s membership in v%s', async (version) => {
		const { create, send, membership, build } = await room(version);
		const unknown = await send('m.room.encrypted', encrypted);
		await membership('invite');
		await membership('join');
		const joined = await send('m.room.encrypted', encrypted);
		await membership('leave');
		const away = await send('m.room.encrypted', encrypted);
		const another = await send('m.room.encrypted', encrypted);
		const plainText = await send('m.room.message', plain);
		const redacted = await send('m.room.encrypted', encrypted);
		await events.redactEvent(redacted.eventId, redacted.redactedEvent as Pdu);
		const outlier = await build('m.room.encrypted', encrypted);
		await events.insertOutlierEvent(outlier.roomId, outlier.eventId, outlier.event, 'hs1');
		await membership('invite');
		await membership('join');
		const back = await send('m.room.encrypted', encrypted);
		const ids = [back, unknown, joined, away, plainText, another, outlier, redacted].map(({ eventId }) => eventId);
		expect((await sdk.getEncryptedHistoryAbsences(create.roomId, bob, ids)).sort()).toEqual([away.eventId, another.eventId].sort());
		expect(await sdk.getEncryptedHistoryAbsences(create.roomId, alice, ids)).toEqual([]);
		expect(await sdk.getEncryptedHistoryAbsences((await room()).create.roomId, bob, ids)).toEqual([]);
	});

	it('does not use current membership to disclose an outlier without historical state', async () => {
		const { build, membership } = await room();
		await membership('invite');
		await membership('join');
		const outlier = await build('m.room.message', plain);
		await events.insertOutlierEvent(outlier.roomId, outlier.eventId, outlier.event, 'hs1');
		expect((await sdk.getEventForFederation(outlier.eventId, remote))?.content).toEqual({});
	});
});
