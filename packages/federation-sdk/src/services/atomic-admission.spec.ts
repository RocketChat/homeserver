import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { writeSync } from 'node:fs';
import { text } from 'node:stream/consumers';

import type { EventRouterService } from '@rocket.chat/appservice';
import { type EventStore, generateKeyPairs } from '@rocket.chat/federation-core';
import { type Pdu, PersistentEventFactory, type RoomID, type UserID } from '@rocket.chat/federation-room';
import { type Db, MongoClient, UUID } from 'mongodb';

import type { ConfigService } from './config.service';
import { E2EEService } from './e2ee.service';
import { EventEmitterService } from './event-emitter.service';
import { EventSenderService } from './event-sender.service';
import type { EventService } from './event.service';
import type { FederationRequestService } from './federation-request.service';
import { FederationSenderService } from './federation-sender.service';
import { type EncryptedAdmission, FederationService } from './federation.service';
import { SendJoinService } from './send-join.service';
import { StateService } from './state.service';
import type { StickyEventService } from './sticky-event.service';
import { E2EERepository } from '../repositories/e2ee.repository';
import { EventRepository } from '../repositories/event.repository';
import { StateGraphRepository, type StateGraphStore } from '../repositories/state-graph.repository';
import { TransactionRepository } from '../repositories/transaction.repository';

const origin = 'local.example';
const alice = '@alice:local.example' as UserID;
const peers = ['a.example', 'b.example'];
const content = { algorithm: 'm.megolm.v1.aes-sha2', session_id: 'session', ciphertext: 'encrypted' };
const defaults = () => ({ origin_server_ts: Date.now(), auth_events: [], prev_events: [], depth: 0 });
const worker = process.env.MATRIX_ADMISSION_KILL;
const connect = () =>
	new MongoClient(process.env.MONGO_URL ?? 'mongodb://127.0.0.1:27017', { monitorCommands: true, serverSelectionTimeoutMS: 3000 });

type AdmissionFixture = {
	db: Db;
	state: StateService;
	events: EventRepository;
	store: TransactionRepository;
	sender: FederationSenderService;
	federation: FederationService;
	sent: { domain: string; pdus: Pdu[] }[];
	local: EventSenderService;
	routed: string[];
	devices: E2EERepository;
	e2ee: E2EEService;
};

async function services(client: MongoClient, name: string): Promise<AdmissionFixture> {
	const db = client.db(name);
	const key = await generateKeyPairs(randomBytes(32));
	const config = { serverName: origin, getSigningKey: async () => [key] } as unknown as ConfigService;
	const events = new EventRepository(db.collection<EventStore>('events'));
	const state = new StateService(new StateGraphRepository(db.collection<StateGraphStore>('state')), events, config);
	const store = new TransactionRepository(db);
	const sent: { domain: string; pdus: Pdu[] }[] = [];
	const requests = {
		async makeSignedRequest({ domain, signedBody, beforeSend }: Parameters<FederationRequestService['makeSignedRequest']>[0]) {
			await beforeSend?.();
			sent.push({ domain, pdus: signedBody?.pdus as Pdu[] });
			return { status: 200 };
		},
	} as unknown as FederationRequestService;
	const sender = new FederationSenderService(config, requests, store);
	const federation = new FederationService(config, requests, state, sender);
	const routed: string[] = [];
	const router = { routePersistent: async ({ eventId }: { eventId: string }) => routed.push(eventId) } as unknown as EventRouterService;
	const local = new EventSenderService(state, federation, router, {} as StickyEventService);
	const devices = new E2EERepository(db);
	const e2ee = new E2EEService(config, requests, state, events, devices, sender);
	return { db, state, events, store, sender, federation, sent, local, routed, devices, e2ee };
}

if (worker) {
	it('terminates the SDK writer at the requested Mongo acknowledgement', async () => {
		process.env.NODE_ENV = 'development';
		const database = process.env.MATRIX_ADMISSION_DB;
		if (!database) throw new Error('Missing admission test database');
		const client = connect();
		const { local } = await services(client, database);
		let eventWrite: number | undefined;
		client.on('commandStarted', ({ command, requestId }) => {
			if (command.update === 'events' && command.updates[0].u.$setOnInsert?.event?.type === 'm.room.encrypted') {
				eventWrite = requestId;
				writeSync(1, `test-writer:${command.lsid.id.toUUID().toString()}\n`);
			}
		});
		client.on('commandSucceeded', ({ commandName, requestId }) => {
			if (eventWrite && (worker === 'event' ? requestId === eventWrite : commandName === 'commitTransaction')) {
				process.kill(process.pid, 'SIGKILL');
			}
		});
		await local.sendCustomEvent(process.env.MATRIX_ADMISSION_ROOM as RoomID, 'm.room.encrypted', content, alice);
		throw new Error('Writer returned before the requested acknowledgement');
	});
} else if (process.env.RUN_MONGO_TESTS) {
	describe('atomic room PDU admission', () => {
		let client: MongoClient;
		let sdk: AdmissionFixture;
		let interruptedWriter: UUID | undefined;
		let roomId: RoomID;
		beforeEach(async () => {
			client = connect();
			interruptedWriter = undefined;
			sdk = await services(client, `admission_${randomUUID()}`);
			const create = PersistentEventFactory.newCreateEvent(alice, '11');
			roomId = create.roomId;
			await sdk.state.handlePdu(create);
			const join = async (sender: UserID) =>
				sdk.state.handlePdu(
					await sdk.state.buildEvent<'m.room.member'>({
						type: 'm.room.member',
						room_id: roomId,
						sender,
						state_key: sender,
						content: { membership: 'join' },
						...defaults(),
					}),
				);
			await join(alice);
			await sdk.state.handlePdu(
				await sdk.state.buildEvent<'m.room.join_rules'>({
					type: 'm.room.join_rules',
					room_id: roomId,
					sender: alice,
					state_key: '',
					content: { join_rule: 'public' },
					...defaults(),
				}),
			);
			for await (const peer of peers) await join(`@bob:${peer}` as UserID);
		});
		afterEach(async () => {
			await sdk.sender.stop();
			try {
				// Release the dead writer's locks after asserting isolation, rather than awaiting Mongo's transaction timeout.
				if (interruptedWriter) await sdk.db.admin().command({ killSessions: [{ id: interruptedWriter }] });
				await sdk.db.dropDatabase();
			} finally {
				await client.close();
			}
		});

		async function crash(at: 'event' | 'commit') {
			const child = spawn(
				process.execPath,
				['test', '--preload', new URL('../../../../test-setup.ts', import.meta.url).pathname, import.meta.path],
				{
					env: { ...process.env, MATRIX_ADMISSION_KILL: at, MATRIX_ADMISSION_DB: sdk.db.databaseName, MATRIX_ADMISSION_ROOM: roomId },
					stdio: ['ignore', 'pipe', 'ignore'],
					timeout: 10_000,
				},
			);
			const output = text(child.stdout);
			expect(await once(child, 'exit')).toEqual([null, 'SIGKILL']);
			if (at === 'event') {
				const id = /test-writer:([a-f0-9-]+)/.exec(await output)?.[1];
				if (!id) throw new Error('Missing writer id');
				interruptedWriter = new UUID(id);
			}
		}

		it('a SIGKILL after the event write leaves neither an accepted PDU nor partial fan-out', async () => {
			const heads = await sdk.events.findLatestEvents(roomId);
			await crash('event');
			expect(await sdk.events.findByType('m.room.encrypted').toArray()).toEqual([]);
			expect(await sdk.events.findLatestEvents(roomId)).toEqual(heads);
			expect(await sdk.store.ready(origin)).toEqual([]);
		});

		it('a SIGKILL after majority commit recovers the signed event on every destination, exactly once', async () => {
			await crash('commit');
			const [stored] = await sdk.events.findByType('m.room.encrypted').toArray();
			expect(Object.keys(stored.event.signatures[origin])).toContainEqual(expect.stringMatching(/^ed25519:/));
			await sdk.sender.start();
			await sdk.sender.stop();
			expect(sdk.sent.map(({ domain }) => domain).sort()).toEqual(peers);
			for (const { pdus } of sdk.sent) expect(pdus).toEqual([stored.event]);
			await sdk.federation.sendEventToAllServersInRoom(PersistentEventFactory.createFromRawEvent(stored.event, '11'));
			await sdk.sender.stop();
			expect(sdk.sent).toHaveLength(2);
		});

		it('keeps new work behind a frozen older transaction on restart without delaying another peer', async () => {
			const first = { origin, destination: peers[0] };
			const older = { type: 'm.room.encrypted', content: { ...content, ciphertext: 'prior' } };
			await sdk.store.append(first, [{ kind: 'pdu', json: JSON.stringify(older) }]);
			const lease = await sdk.store.claim(first);
			if (!lease) throw new Error('Expected the older transaction');
			await sdk.store.retry(lease, 60_000);

			await crash('commit');
			const [stored] = await sdk.events.findByType('m.room.encrypted').toArray();
			await sdk.sender.start();
			await sdk.sender.stop();
			expect(sdk.sent).toEqual([{ domain: peers[1], pdus: [stored.event] }]);
			expect(await sdk.store.state(first)).toMatchObject({ head: 0, end: 1, tail: 2 });
			await sdk.sender.notifyRemoteServerUp(peers[0]);
			expect(sdk.sent.slice(1)).toEqual([
				{ domain: peers[0], pdus: [older] },
				{ domain: peers[0], pdus: [stored.event] },
			]);
		});

		it('admits a two-peer PDU with one lane reservation per peer and one outbox insert', async () => {
			let writes = 0;
			let admissionWrites: number | undefined;
			client.on('commandStarted', ({ commandName, command }) => {
				if (commandName === 'commitTransaction') admissionWrites ??= writes;
				if (command[commandName] === 'matrix_federation_destinations' || command[commandName] === 'matrix_federation_transactions') {
					if (['update', 'findAndModify', 'insert'].includes(commandName)) writes++;
				}
			});
			const event = await sdk.local.sendCustomEvent(roomId, 'm.room.encrypted', content, alice);
			await sdk.sender.stop();
			expect(sdk.sent.map(({ domain }) => domain).sort()).toEqual(peers);
			for (const { pdus } of sdk.sent) expect(pdus).toEqual([event.event]);
			expect(admissionWrites).toBeLessThanOrEqual(peers.length + 1);
		});

		it('does not repeat authorization when a local acknowledgement overlaps the admission snapshot', async () => {
			const route = { origin, destination: peers[0] };
			const other = { origin, destination: 'independent.example' };
			const prior = [{ kind: 'edu' as const, json: JSON.stringify({ edu_type: 'm.typing', content: {} }) }];
			await sdk.store.append(route, prior);
			const lease = await sdk.store.claim(route);
			if (!lease) throw new Error('Expected the prior transaction');
			const entered = Promise.withResolvers<void>();
			const resume = Promise.withResolvers<void>();
			let attempts = 0;
			const admission = sdk.local.admitEncryptedEvent(roomId, content, alice, {
				id: randomUUID(),
				digest: 'next',
				peers: [alice, `@bob:${peers[0]}`, `@carol:${peers[0]}`, '@absent:elsewhere.example'],
				authorize: async () => {
					attempts++;
					entered.resolve();
					await resume.promise;
				},
			});
			await entered.promise;
			const finishing = sdk.store.acknowledge(lease);
			try {
				await sdk.store.append(other, prior);
				const independent = await sdk.store.claim(other);
				if (!independent) throw new Error('Expected the independent transaction');
				await sdk.store.acknowledge(independent);
			} finally {
				resume.resolve();
			}
			await Promise.all([admission, finishing]);
			await sdk.sender.stop();
			expect(sdk.sent.map(({ domain }) => domain).sort()).toEqual(peers);
			expect(await sdk.store.state(route)).toMatchObject({ head: 2, tail: 2 });
			expect(attempts).toBe(1);
		});

		it('rolls back event, graph heads and other lanes on a destination write failure', async () => {
			const heads = await sdk.events.findLatestEvents(roomId);
			await sdk.db.createCollection('matrix_federation_transactions', {
				validator: { route: { $ne: JSON.stringify([origin, peers[1]]) } },
			});
			await expect(sdk.local.sendCustomEvent(roomId, 'm.room.encrypted', content, alice)).rejects.toThrow(/validation/i);
			expect(await sdk.events.findByType('m.room.encrypted').toArray()).toEqual([]);
			expect(await sdk.events.findLatestEvents(roomId)).toEqual(heads);
			expect(await sdk.store.ready(origin)).toEqual([]);
			expect(sdk.sent).toEqual([]);
			expect(sdk.routed).toEqual([]);
		});

		it('admits encrypted rich replies to live originals and lets a reply be edited or start a thread', async () => {
			const root = await sdk.local.sendCustomEvent(roomId, 'm.room.encrypted', content, alice);
			const reply = (event_id: string) => ({ ...content, 'm.relates_to': { 'm.in_reply_to': { event_id } } });
			const send = (input: Record<string, unknown>, sender = alice) =>
				sdk.local.admitEncryptedEvent(roomId, input, sender, {
					id: randomUUID(),
					digest: 'reply',
					peers: [sender],
					authorize: async () => undefined,
				});
			const quote = await send(reply(root.eventId), `@bob:${peers[0]}` as UserID);
			expect((await sdk.events.findById(quote.eventId))?.event.content).toEqual(reply(root.eventId));
			const edit = await send(
				{ ...content, 'm.relates_to': { rel_type: 'm.replace', event_id: quote.eventId } },
				`@bob:${peers[0]}` as UserID,
			);
			expect(await sdk.state.getEncryptedReplacementTarget(edit.eventId)).toBe(quote.eventId);
			const nested = await send(reply(quote.eventId));
			const thread = await send({
				...content,
				'm.relates_to': {
					'rel_type': 'm.thread',
					'event_id': quote.eventId,
					'is_falling_back': true,
					'm.in_reply_to': { event_id: quote.eventId },
				},
			});
			const forward = await send(reply(thread.eventId));
			expect(sdk.routed).toEqual([root.eventId, quote.eventId, edit.eventId, nested.eventId, thread.eventId, forward.eventId]);
		});

		it('rejects invalid encrypted rich replies before routing without changing cleartext replies', async () => {
			const root = await sdk.local.sendCustomEvent(roomId, 'm.room.encrypted', content, alice);
			const edit = await sdk.local.sendCustomEvent(
				roomId,
				'm.room.encrypted',
				{
					...content,
					'm.relates_to': { rel_type: 'm.replace', event_id: root.eventId },
				},
				alice,
			);
			const clear = await sdk.local.sendCustomEvent(roomId, 'm.room.message', { msgtype: 'm.text', body: 'clear' }, alice);
			const relation = (event_id: string) => ({ 'm.in_reply_to': { event_id } });
			const plain = { 'msgtype': 'm.text', 'body': 'reply', 'm.relates_to': relation(clear.eventId) };
			const clearReply = await sdk.local.sendCustomEvent(roomId, 'm.room.message', plain, alice);
			expect((await sdk.events.findById(clearReply.eventId))?.event.content).toEqual(plain);

			const invalid = async (target: object, extra: object = {}) => {
				const attempt = { id: randomUUID(), digest: 'invalid', peers: [alice], authorize: async () => undefined };
				const input = { ...content, 'm.relates_to': target, ...extra };
				await expect(sdk.local.admitEncryptedEvent(roomId, input, alice, attempt)).rejects.toMatchObject({
					name: 'EventRejectedError',
					code: 'validation_error',
				});
				expect(await sdk.state.getEncryptedEventReceipt(attempt.id, attempt.digest)).toBeNull();
			};
			const before = await sdk.events.findLatestEvents(roomId);
			await invalid(relation('$missing'));
			await invalid(relation(clear.eventId));
			await invalid(relation(edit.eventId));
			await invalid(relation(root.eventId), { body: 'clear' });
			await invalid(relation(root.eventId), { session_id: '' });
			await invalid({ 'm.in_reply_to': { event_id: root.eventId, body: 'clear' } });
			await invalid({ ...relation(root.eventId), event_id: root.eventId });
			await invalid({ ...relation(root.eventId), is_falling_back: false });
			await invalid({ ...relation(root.eventId), rel_type: 'm.annotation' });
			expect(await sdk.events.findLatestEvents(roomId)).toEqual(before);
			expect(sdk.routed).toEqual([root.eventId, edit.eventId, clear.eventId, clearReply.eventId]);
			await sdk.local.sendCustomEvent(roomId, 'm.room.redaction', { redacts: root.eventId }, alice);
			await invalid(relation(root.eventId));
		});

		it('admits encrypted threads only for a live root and fallback or explicit reply in the same thread', async () => {
			const root = await sdk.local.sendCustomEvent(roomId, 'm.room.encrypted', content, alice);
			const other = await sdk.local.sendCustomEvent(roomId, 'm.room.encrypted', { ...content, ciphertext: 'other' }, alice);
			const thread = (event_id: string, target = event_id, is_falling_back = true) => ({
				...content,
				'm.relates_to': { 'rel_type': 'm.thread', event_id, is_falling_back, 'm.in_reply_to': { event_id: target } },
			});
			const send = (input: Record<string, unknown>, sender = alice) =>
				sdk.local.admitEncryptedEvent(roomId, input, sender, {
					id: randomUUID(),
					digest: 'reply',
					peers: [sender],
					authorize: async () => undefined,
				});
			const first = await send(thread(root.eventId), `@bob:${peers[0]}` as UserID);
			const reply = await send(thread(root.eventId, first.eventId));
			const explicit = await send(thread(root.eventId, first.eventId, false));
			const explicitRoot = await send(thread(root.eventId, root.eventId, false));
			const edit = await send({ ...content, 'm.relates_to': { rel_type: 'm.replace', event_id: reply.eventId } });
			const invalid = async (input: Record<string, unknown>) => {
				await expect(send(input)).rejects.toMatchObject({ name: 'EventRejectedError', code: 'validation_error' });
			};
			const valid = thread(root.eventId);
			await invalid(thread('$missing'));
			await invalid(thread(reply.eventId));
			await invalid(thread(edit.eventId));
			await invalid(thread(root.eventId, other.eventId));
			await invalid(thread(other.eventId, first.eventId));
			await invalid({ ...content, 'm.relates_to': { rel_type: 'm.thread', event_id: root.eventId } });
			await invalid(thread(other.eventId, first.eventId, false));
			await invalid(thread(root.eventId, edit.eventId, false));
			await invalid({ ...valid, 'm.relates_to': { rel_type: 'm.thread', event_id: root.eventId, is_falling_back: false } });
			await invalid({
				...valid,
				'm.relates_to': { 'rel_type': 'm.thread', 'event_id': root.eventId, 'm.in_reply_to': { event_id: first.eventId } },
			});
			await invalid({ ...valid, body: 'clear' });
			await invalid({ ...valid, 'm.relates_to': { ...valid['m.relates_to'], key: 'mixed' } });
			expect(sdk.routed).toEqual([
				root.eventId,
				other.eventId,
				first.eventId,
				reply.eventId,
				explicit.eventId,
				explicitRoot.eventId,
				edit.eventId,
			]);
			await sdk.local.sendCustomEvent(roomId, 'm.room.redaction', { redacts: first.eventId }, alice);
			await invalid(thread(root.eventId, first.eventId, false));
			await sdk.local.sendCustomEvent(roomId, 'm.room.redaction', { redacts: root.eventId }, alice);
			await invalid(valid);
		});

		it('rejects invalid encrypted replacements before admission or delivery and reuses a committed receipt', async () => {
			const root = await sdk.local.sendCustomEvent(roomId, 'm.room.encrypted', content, alice);
			const clear = await sdk.local.sendCustomEvent(roomId, 'm.room.message', { msgtype: 'm.text', body: 'clear' }, alice);
			const edit = (event_id: string) => ({ ...content, 'ciphertext': 'edit', 'm.relates_to': { rel_type: 'm.replace', event_id } });
			let approvals = 0;
			const admission = (): EncryptedAdmission => ({
				id: randomUUID(),
				digest: 'edit',
				peers: [alice],
				authorize: async (state) => {
					expect(state.get(`m.room.member:${alice}`)?.getMembership()).toBe('join');
					approvals++;
				},
			});
			const committed = admission();
			const receipt = await sdk.local.admitEncryptedEvent(roomId, edit(root.eventId), alice, committed);
			const invalid = async (input: Record<string, unknown>, sender = alice) => {
				const attempt = admission();
				await expect(sdk.local.admitEncryptedEvent(roomId, input, sender, attempt)).rejects.toMatchObject({
					name: 'EventRejectedError',
					code: 'validation_error',
				});
				expect(await sdk.state.getEncryptedEventReceipt(attempt.id, attempt.digest)).toBeNull();
			};
			const before = await sdk.events.findLatestEvents(roomId);
			await invalid(edit('$missing'));
			await invalid(edit(clear.eventId));
			await invalid(edit(receipt.eventId));
			await invalid(edit(root.eventId), `@bob:${peers[0]}` as UserID);
			await invalid({ ...edit(root.eventId), 'm.new_content': { body: 'not encrypted' } });
			await invalid({ ...edit(root.eventId), 'm.relates_to': { rel_type: 'm.replace', event_id: root.eventId, key: 'extra' } });
			await invalid({ ...edit(root.eventId), session_id: '' });
			await expect(sdk.local.sendStateEvent(roomId, 'm.room.encrypted', '', edit(root.eventId), alice)).rejects.toMatchObject({
				name: 'EventRejectedError',
				code: 'validation_error',
			});
			expect(await sdk.events.findLatestEvents(roomId)).toEqual(before);
			expect(sdk.routed).toEqual([root.eventId, clear.eventId, receipt.eventId]);

			await sdk.local.sendCustomEvent(roomId, 'm.room.redaction', { redacts: root.eventId }, alice);
			await invalid(edit(root.eventId));
			expect(await sdk.local.admitEncryptedEvent(roomId, edit(root.eventId), alice, committed)).toEqual(receipt);
			expect(approvals).toBe(1);
			expect(await sdk.events.findByType('m.room.encrypted').toArray()).toHaveLength(2);
		});

		it('commits the caller’s local send marker only with the room event', async () => {
			const id = randomUUID();
			const markers = await sdk.db.createCollection<{ _id: string }>('send_markers');
			let allowed = false;
			const admission: EncryptedAdmission = {
				id,
				digest: 'first',
				peers: [alice],
				async authorize(_state, session, db) {
					await db.collection<{ _id: string }>('send_markers').insertOne({ _id: id }, { session });
					if (!allowed) throw new Error('Send cancelled');
				},
			};
			await expect(sdk.local.admitEncryptedEvent(roomId, content, alice, admission)).rejects.toThrow('Send cancelled');
			expect(await markers.findOne({ _id: id })).toBeNull();
			expect(await sdk.state.getEncryptedEventReceipt(id, admission.digest)).toBeNull();
			allowed = true;
			const receipt = await sdk.local.admitEncryptedEvent(roomId, content, alice, admission);
			expect(await markers.findOne({ _id: id })).toEqual({ _id: id });
			expect(await sdk.state.getEncryptedEventReceipt(id, admission.digest)).toEqual(receipt);
		});

		it('commits the local message receipt once across simultaneous senders, then recovers it after access changes', async () => {
			const users = [alice, ...peers.map((peer) => `@bob:${peer}`)];
			await sdk.devices.upload(alice, 'WEB', {
				device_keys: { user_id: alice, device_id: 'WEB', keys: { 'curve25519:WEB': 'agreement', 'ed25519:WEB': 'signing' } },
			});
			const revision = await sdk.e2ee.cachedRevision(users);
			const admission: EncryptedAdmission = {
				id: randomUUID(),
				digest: 'first',
				peers: users,
				authorize: (_state, session) => sdk.e2ee.fenceSend(session, alice, 'WEB', users, revision),
			};
			const receipts = await Promise.all([0, 1].map(() => sdk.local.admitEncryptedEvent(roomId, content, alice, admission)));
			await sdk.sender.stop();
			const [event] = await sdk.events.findByType('m.room.encrypted').toArray();
			const expected = { eventId: event._id, originServerTs: event.event.origin_server_ts };
			expect(receipts).toEqual([expected, expected]);
			expect(sdk.routed).toEqual([event._id]);
			expect(sdk.sent.map(({ domain }) => domain).sort()).toEqual(peers);
			await sdk.devices.retire(alice, 'WEB');
			const restarted = await services(client, sdk.db.databaseName);
			const revoked = {
				...admission,
				authorize: async () => {
					throw new Error('revoked');
				},
			};
			expect(await restarted.local.admitEncryptedEvent(roomId, content, alice, revoked)).toEqual(expected);
			await expect(restarted.local.admitEncryptedEvent(roomId, content, alice, { ...revoked, digest: 'other' })).rejects.toMatchObject({
				code: 'M_RECEIPT_CONFLICT',
			});
			expect(restarted.routed).toEqual([]);
			expect(restarted.sent).toEqual([]);
		});

		it.each(['retire', 'change'])(
			'a racing device operation (%s) cannot leave an accepted event, delivery or receipt',
			async (operation) => {
				const id = randomUUID();
				const deviceId = 'WEB';
				const users = [alice, ...peers.map((peer) => `@bob:${peer}`)];
				await sdk.devices.upload(alice, deviceId, {
					device_keys: { user_id: alice, device_id: deviceId, keys: { 'curve25519:WEB': 'agreement', 'ed25519:WEB': 'signing' } },
				});
				await sdk.devices.changed(users[1]);
				const revision = await sdk.e2ee.cachedRevision(users);
				let raced = false;
				await expect(
					sdk.local.admitEncryptedEvent(roomId, content, alice, {
						id,
						digest: 'first',
						peers: users,
						authorize: async (state, session) => {
							expect(state.get(`m.room.member:${alice}`)?.getMembership()).toBe('join');
							if (!raced) {
								raced = true;
								if (operation === 'retire') await sdk.devices.retire(alice, deviceId);
								else await sdk.devices.changed(users[1]);
							}
							await sdk.e2ee.fenceSend(session, alice, deviceId, users, revision);
						},
					}),
				).rejects.toThrow(operation === 'retire' ? /inactive/i : /stale/i);
				expect(await sdk.state.getEncryptedEventReceipt(id, 'first')).toBeNull();
				expect(await sdk.events.findByType('m.room.encrypted').toArray()).toEqual([]);
				expect(await sdk.store.ready(origin)).toEqual([]);
				expect(sdk.sent).toEqual([]);
				expect(sdk.routed).toEqual([]);
			},
		);

		it('rolls back a membership delta when its target is at capacity and admits the target once free', async () => {
			const target = 'third.example';
			const route = { origin, destination: target };
			await sdk.store.append(route, [{ kind: 'edu', json: JSON.stringify({ edu_type: 'm.typing', content: {} }) }]);
			const capacity = new TransactionRepository(sdk.db, 1);
			const config = { serverName: origin } as ConfigService;
			const requests = {} as FederationRequestService;
			const bounded = new FederationService(config, requests, sdk.state, new FederationSenderService(config, requests, capacity));
			const carol = `@carol:${target}` as UserID;
			await sdk.state.handlePdu(
				await sdk.state.buildEvent<'m.room.member'>({
					type: 'm.room.member',
					room_id: roomId,
					sender: carol,
					state_key: carol,
					content: { membership: 'join' },
					...defaults(),
				}),
			);
			const leave = await sdk.state.buildEvent<'m.room.member'>({
				type: 'm.room.member',
				room_id: roomId,
				sender: alice,
				state_key: carol,
				content: { membership: 'leave' },
				...defaults(),
			});
			await expect(bounded.sendEventToAllServersInRoom(leave)).rejects.toThrow(/capacity/i);
			expect(await sdk.events.findById(leave.eventId)).toBeNull();
			expect(await sdk.db.collection('state').countDocuments({ eventId: leave.eventId })).toBe(0);
			for await (const destination of peers) expect(await sdk.store.state({ origin, destination })).toBeNull();
			expect(await sdk.store.state(route)).toMatchObject({ head: 0, tail: 1 });
			await sdk.sender.notifyRemoteServerUp(target);
			await sdk.federation.sendEventToAllServersInRoom(leave);
			await sdk.sender.stop();
			expect(
				sdk.sent
					.filter(({ pdus }) => pdus.length)
					.map(({ domain }) => domain)
					.sort(),
			).toEqual([...peers, target]);
			expect((await sdk.state.getLatestRoomState(roomId)).get(`m.room.member:${carol}`)?.eventId).toBe(leave.eventId);
		});

		it('explicit relay recovers a legacy local event once, retaining omissions across concurrent retries and restart', async () => {
			const event = await sdk.state.buildEvent<'m.room.encrypted'>({
				type: 'm.room.encrypted',
				room_id: roomId,
				sender: alice,
				content,
				...defaults(),
			});
			await sdk.state.handlePdu(event);
			const later = '@dave:later.example' as UserID;
			await sdk.state.handlePdu(
				await sdk.state.buildEvent<'m.room.member'>({
					type: 'm.room.member',
					room_id: roomId,
					sender: later,
					state_key: later,
					content: { membership: 'join' },
					...defaults(),
				}),
			);
			const before = await sdk.events.findLatestEvents(roomId);
			const relay = () => sdk.federation.sendEventToAllServersInRoom(event, [peers[0]]);
			await Promise.all([relay(), relay()]);
			await sdk.sender.stop();
			expect(sdk.sent).toEqual([{ domain: peers[1], pdus: [event.event] }]);
			const restarted = await services(client, sdk.db.databaseName);
			await restarted.federation.sendEventToAllServersInRoom(event);
			await restarted.sender.stop();
			expect(restarted.sent).toEqual([]);
			expect(await sdk.store.state({ origin, destination: peers[1] })).toMatchObject({ head: 1, tail: 1 });
			expect(await sdk.store.state({ origin, destination: peers[0] })).toBeNull();
			expect(await sdk.store.state({ origin, destination: 'later.example' })).toBeNull();
			expect(await sdk.events.findLatestEvents(roomId)).toEqual(before);
		});

		it.each(['legacy', 'fresh'])('send_join relays a %s join to resident peers but never repeats it on retry', async (mode) => {
			const joining = '@carol:third.example' as UserID;
			const event = await sdk.state.buildEvent<'m.room.member'>({
				type: 'm.room.member',
				room_id: roomId,
				sender: joining,
				state_key: joining,
				content: { membership: 'join' },
				...defaults(),
			});
			if (mode === 'legacy') await sdk.state.handlePdu(event);
			const service = new SendJoinService(
				{ getEventsByIds: (ids) => sdk.events.findByIds(ids).toArray() } as EventService,
				new EventEmitterService(),
				sdk.state,
				{ serverName: origin } as ConfigService,
				sdk.federation,
				{ catchUpIfNewServer: async () => undefined } as unknown as StickyEventService,
			);
			await service.sendJoin(roomId, event.eventId, event.event);
			await sdk.sender.stop();
			await service.sendJoin(roomId, event.eventId, event.event);
			await sdk.sender.stop();
			expect(sdk.sent.map(({ domain }) => domain).sort()).toEqual(peers);
			for (const { pdus } of sdk.sent) expect(pdus).toEqual([event.event]);
			expect(await sdk.db.collection('state').countDocuments({ eventId: event.eventId })).toBe(1);
		});

		it('explicit relay of a legacy event can retry after destination failure rolls back the claim', async () => {
			const event = await sdk.state.buildEvent<'m.room.encrypted'>({
				type: 'm.room.encrypted',
				room_id: roomId,
				sender: alice,
				content,
				...defaults(),
			});
			await sdk.state.handlePdu(event);
			await sdk.db.createCollection('matrix_federation_transactions', {
				validator: { route: { $ne: JSON.stringify([origin, peers[1]]) } },
			});
			await expect(sdk.federation.sendEventToAllServersInRoom(event)).rejects.toThrow(/validation/i);
			expect(await sdk.events.findById(event.eventId)).not.toBeNull();
			expect(await sdk.store.ready(origin)).toEqual([]);
			await sdk.db.command({ collMod: 'matrix_federation_transactions', validator: {} });
			await sdk.federation.sendEventToAllServersInRoom(event);
			await sdk.sender.stop();
			expect(sdk.sent.map(({ domain }) => domain).sort()).toEqual(peers);
		});

		it('omits a nominated server and never forwards an incoming timeline event', async () => {
			const encrypted = (sender: UserID) =>
				sdk.state.buildEvent<'m.room.encrypted'>({
					type: 'm.room.encrypted',
					room_id: roomId,
					sender,
					content,
					...defaults(),
				});
			const received = await encrypted('@bob:a.example' as UserID);
			await sdk.state.handlePdu(received);
			await sdk.federation.sendEventToAllServersInRoom(received);
			const local = await encrypted(alice);
			await sdk.federation.sendEventToAllServersInRoom(local, [peers[0]]);
			await sdk.sender.stop();
			expect(sdk.sent).toEqual([{ domain: peers[1], pdus: [local.event] }]);
			expect(await sdk.events.findById(received.eventId)).not.toBeNull();
			expect(await sdk.events.findById(local.eventId)).not.toBeNull();
		});
	});
}
