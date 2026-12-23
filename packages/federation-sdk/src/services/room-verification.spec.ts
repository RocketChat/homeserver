import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { randomBytes, randomUUID } from 'node:crypto';

import type { EventRouterService } from '@rocket.chat/appservice';
import { type EventStore, generateKeyPairs } from '@rocket.chat/federation-core';
import {
	PersistentEventFactory,
	type EventID,
	type Pdu,
	type PduWithHashesAndSignaturesOptional,
	type RoomID,
	type State,
	type UserID,
} from '@rocket.chat/federation-room';
import { type CommandStartedEvent, MongoClient } from 'mongodb';

import type { ConfigService } from './config.service';
import { E2EEService } from './e2ee.service';
import { EventSenderService } from './event-sender.service';
import type { FederationRequestService } from './federation-request.service';
import { FederationSenderService } from './federation-sender.service';
import { FederationService } from './federation.service';
import { StateService } from './state.service';
import { E2EERepository } from '../repositories/e2ee.repository';
import { EventRepository } from '../repositories/event.repository';
import { StateGraphRepository, type StateGraphStore } from '../repositories/state-graph.repository';
import { TransactionRepository } from '../repositories/transaction.repository';
import { FederationSDK } from '../sdk';

const alice = '@alice:hs1' as UserID;
const bob = '@bob:rc1' as UserID;
const other = '@other:rc1' as UserID;
const request = {
	body: 'not for delivery',
	msgtype: 'm.key.verification.request',
	from_device: 'ELEMENT',
	methods: ['m.sas.v1', 'm.qr_code.scan.v1', 'm.reciprocate.v1'],
	to: bob,
};
const reference = (event_id: string) => ({ 'm.relates_to': { rel_type: 'm.reference', event_id } });
const sas = {
	from_device: 'ELEMENT',
	method: 'm.sas.v1',
	key_agreement_protocols: ['curve25519-hkdf-sha256'],
	hashes: ['sha256'],
	message_authentication_codes: ['hkdf-hmac-sha256.v2', 'hkdf-hmac-sha256'],
	short_authentication_string: ['decimal', 'emoji'],
};

describe.skipIf(!process.env.RUN_MONGO_TESTS)('in-room Element verification', () => {
	const client = new MongoClient(process.env.MONGO_URL ?? 'mongodb://127.0.0.1:27017', {
		serverSelectionTimeoutMS: 3000,
		monitorCommands: true,
	});
	const db = client.db(`verification_${randomUUID()}`);
	const collection = db.collection<EventStore>('events');
	let config: ConfigService;
	let events: EventRepository;
	let state: StateService;
	let exchange: E2EEService;
	let room: RoomID;
	let start: number;

	beforeAll(async () => {
		await client.connect();
		const key = await generateKeyPairs(randomBytes(32));
		config = { serverName: 'rc1', getSigningKey: async () => [key] } as unknown as ConfigService;
		events = new EventRepository(collection);
		state = new StateService(new StateGraphRepository(db.collection<StateGraphStore>('state')), events, config);
		exchange = new E2EEService(config, null as never, state, events, null as never, null as never);
	});
	afterAll(async () => {
		try {
			await db.dropDatabase();
		} finally {
			await client.close();
		}
	});

	async function send(type: string, content: object, sender = alice, state_key?: string, origin_server_ts = start++) {
		const event = await state.buildEvent(
			{
				room_id: room,
				sender,
				type,
				content,
				origin_server_ts,
				depth: 0,
				prev_events: [],
				auth_events: [],
				...(state_key !== undefined && { state_key }),
			} as PduWithHashesAndSignaturesOptional,
			'11',
		);
		await state.handlePdu(event);
		return event;
	}
	const join = async (id: UserID) => {
		await send('m.room.member', { membership: 'invite' }, alice, id);
		await send('m.room.member', { membership: 'join' }, id, id);
	};
	const encrypt = () => send('m.room.encryption', { algorithm: 'm.megolm.v1.aes-sha2' }, alice, '');
	const poll = () => exchange.verificationEvents(room, bob, alice);
	beforeEach(async () => {
		start = Date.now() - 30_000;
		const create = PersistentEventFactory.newCreateEvent(alice, '11');
		room = create.roomId;
		await state.handlePdu(create);
		await send('m.room.member', { membership: 'join' }, alice, alice);
		await send('m.room.join_rules', { join_rule: 'invite' }, alice, '');
	});

	it('delivers only the authenticated peer and protocol fields, including the canonical SAS start', async () => {
		await join(bob);
		await encrypt();
		const first = await send('m.room.message', { ...request, sender: other, event_id: '$wrong', formatted_body: 'not for delivery' });
		const ref = reference(first.eventId);
		const ready = { ...ref, methods: request.methods, from_device: request.from_device };
		const material = 'A'.repeat(43);
		const replies = [
			['ready', ready],
			['start', { ...ref, ...sas }],
			[
				'accept',
				{
					...ref,
					method: sas.method,
					hash: 'sha256',
					key_agreement_protocol: sas.key_agreement_protocols[0],
					message_authentication_code: sas.message_authentication_codes[0],
					short_authentication_string: ['emoji'],
					commitment: material,
				},
			],
			['key', { ...ref, key: material }],
			['mac', { ...ref, keys: material, mac: { 'ed25519:ELEMENT': material } }],
			['done', ref],
		] as const;
		for await (const [kind, content] of replies) await send(`m.key.verification.${kind}`, content);
		await send('m.key.verification.cancel', { ...ref, code: 'm.user', reason: 'not for delivery' });
		const rows = await poll();
		expect(rows.map(({ type }) => type)).toEqual([
			'm.room.message',
			...replies.map(([kind]) => `m.key.verification.${kind}`),
			'm.key.verification.cancel',
		]);
		expect(rows.every((row) => row.sender === alice)).toBe(true);
		expect(rows[0].event_id).toBe(first.eventId);
		expect(rows[0].origin_server_ts).toBe(first.originServerTs);
		expect(rows[0].content.to).toBe(bob);
		expect(rows[0].content.msgtype).toBe(request.msgtype);
		expect(rows[2].content).toEqual({ ...ref, ...sas });
		expect(JSON.stringify(rows).includes('not for delivery')).toBe(false);
		expect(await exchange.verificationEvents(room, other, alice)).toEqual([]);
		expect(await exchange.verificationEvents(room, bob, other)).toEqual([]);
	});

	it('never retroactively admits a clear-room, absent-user or multi-party request and targets only the joined local DM peer', async () => {
		const clear = await send('m.room.message', request);
		expect(await exchange.notifyVerification(clear)).toBe(false);
		await encrypt();
		const absent = await send('m.room.message', request);
		await join(bob);
		const dm = await send('m.room.message', request);
		const wakes: string[] = [];
		const stop = exchange.onWake((id) => wakes.push(id));
		try {
			expect(await exchange.notifyVerification(absent)).toBe(true);
			expect(await exchange.notifyVerification(dm)).toBe(true);
			await Bun.sleep(50);
			expect(wakes).toEqual([bob]);
			await join(other);
			const group = await send('m.room.message', request);
			expect(await exchange.notifyVerification(group)).toBe(true);
			await send('m.room.member', { membership: 'leave' }, bob, bob);
			expect(await exchange.notifyVerification(dm)).toBe(true);
			await Bun.sleep(50);
			expect(wakes).toEqual([bob]);
			await send('m.room.member', { membership: 'leave' }, other, other);
			await join(bob);
			expect((await poll()).map((row) => row.event_id)).toEqual([dm.eventId]);
		} finally {
			stop();
		}
	});

	describe('verification initiated while the DM invite is pending', () => {
		const invite = () => send('m.room.member', { membership: 'invite', is_direct: true }, alice, bob);
		const accept = () => send('m.room.member', { membership: 'join' }, bob, bob);
		const respond = (id: EventID) =>
			client.withSession((session) => events.fenceVerificationRoot(session, room, id, bob, 'WEB', alice, 'm.key.verification.ready'));

		beforeEach(async () => {
			await encrypt();
			await send('m.room.history_visibility', { history_visibility: 'invited' }, alice, '');
			await invite();
		});

		it('makes the original request answerable only after accepting the matching invitation', async () => {
			const root = await send('m.room.message', request);
			expect(await poll()).toEqual([]);
			await expect(respond(root.eventId)).rejects.toMatchObject({ code: 'M_FORBIDDEN' });
			await send('m.room.message', { msgtype: 'm.text', body: 'not for delivery' });
			await accept();

			const rows = await poll();
			expect(rows.map((row) => row.event_id)).toEqual([root.eventId]);
			expect(rows[0].content).toEqual({ ...request, body: 'Key verification request' });
			expect(rows[0].origin_server_ts).toBe(root.originServerTs);
			await respond(root.eventId);
			await expect(
				client.withSession((session) =>
					events.fenceVerificationRoot(session, room, root.eventId, bob, 'OTHER', alice, 'm.key.verification.ready'),
				),
			).rejects.toThrow('Expected an active Matrix verification request');
		});

		it('respects cancellation, redaction, expiry and state changes without dropping a later valid request', async () => {
			const cancelled = await send('m.room.message', request);
			await send('m.key.verification.cancel', { ...reference(cancelled.eventId), code: 'm.user', reason: 'cancelled' });
			const redacted = await send('m.room.message', request);
			await events.redactEvent(redacted.eventId, redacted.redactedEvent as Pdu);
			await send('m.room.message', request, alice, undefined, Date.now() - 600_001);
			const changed = await send('m.room.message', request);
			const valid = await send('m.room.message', request);
			await collection.updateOne({ _id: changed.eventId }, { $set: { stateId: 'changed' as EventStore['stateId'] } });
			await accept();
			expect((await poll()).map((row) => row.event_id)).toEqual([valid.eventId]);
		});

		it('does not carry a request across an invitation rejection and re-invite', async () => {
			await send('m.room.message', request);
			await send('m.room.member', { membership: 'leave' }, bob, bob);
			await invite();
			const valid = await send('m.room.message', request);
			await accept();
			expect((await poll()).map((row) => row.event_id)).toEqual([valid.eventId]);
		});

		it('does not promote a request when a third user has joined', async () => {
			await send('m.room.message', request);
			await join(other);
			await accept();
			await send('m.room.member', { membership: 'leave' }, other, other);
			expect(await poll()).toEqual([]);
		});
	});

	it('drops chat, malformed methods, non-references, unrelated roots, rejected events, expired controls and redactions', async () => {
		await join(bob);
		await encrypt();
		const chat = await send('m.room.message', { msgtype: 'm.text', body: 'not for delivery' });
		await send('m.room.message', { ...request, to: other });
		await send('m.room.message', { ...request, transaction_id: 'wrong-transport' });
		await send('m.room.message', { ...request, ...reference(chat.eventId) });
		await send('m.room.message', { ...request, methods: ['m.reciprocate.v1'] });
		await send('m.room.message', request, alice, undefined, Date.now() - 600_001);
		const root = await send('m.room.message', request);
		await send('m.key.verification.done', { 'm.relates_to': { rel_type: 'm.replace', event_id: root.eventId } });
		await send('m.key.verification.start', { ...reference(root.eventId), method: 'm.reciprocate.v1' });
		await send('m.key.verification.done', reference(chat.eventId));
		await send('m.key.verification.done', reference('$unknown'));
		const done = await send('m.key.verification.done', reference(root.eventId));
		const rejected = await send('m.room.message', request);
		await collection.updateOne({ _id: rejected.eventId }, { $set: { rejectCode: 'denied' as never } });
		expect((await poll()).map((row) => row.event_id)).toEqual([root.eventId, done.eventId]);
		await events.redactEvent(root.eventId, root.redactedEvent as Pdu);
		expect(await poll()).toEqual([]);
	});

	it('fails closed on a pre-upgrade request, partial history, changed state or a reference in another room', async () => {
		await join(bob);
		await encrypt();
		const old = await send('m.room.message', request);
		const partial = await send('m.room.message', request);
		const changed = await send('m.room.message', request);
		const foreign = await send('m.room.message', request);
		await collection.updateOne({ _id: old.eventId }, { $unset: { verification: '' } });
		await collection.updateOne({ _id: partial.eventId }, { $set: { partial: true } });
		await collection.updateOne({ _id: changed.eventId }, { $set: { stateId: 'other-state' as EventStore['stateId'] } });
		const followup = await send('m.key.verification.done', reference(foreign.eventId));
		await collection.updateOne({ _id: foreign.eventId }, { $set: { 'event.room_id': '!another:hs1' as RoomID } });
		expect(await poll()).toEqual([]);
		const wakes: string[] = [];
		const stop = exchange.onWake((id) => wakes.push(id));
		try {
			expect(await exchange.notifyVerification(followup)).toBe(true);
			await Bun.sleep(50);
			expect(wakes).toEqual([]);
		} finally {
			stop();
		}
	});

	describe('explicit signed Element transport', () => {
		const actor = 'WEB';
		const outgoing = { ...request, to: alice, from_device: actor };
		const delivered: string[] = [];
		const relayed: string[] = [];
		const bridged: string[] = [];
		const devices = new E2EERepository(db);
		const store = new TransactionRepository(db);
		let sdk: FederationSDK;
		let anotherWriter: EventSenderService;
		let relay: FederationSenderService;
		let revision: string;
		let environment: string | undefined;
		const allow = async (state: State) => {
			if (state.get(`m.room.member:${bob}`)?.getMembership() !== 'join') throw new Error('Membership required');
		};
		const publish = (type: string, content: Record<string, unknown>, peer = alice, device = actor) =>
			sdk.sendVerificationEvent(room, bob, device, peer, type, content, revision, allow);
		beforeEach(async () => {
			environment = process.env.NODE_ENV;
			await join(bob);
			await encrypt();
			process.env.NODE_ENV = 'development';
			delivered.length = 0;
			relayed.length = 0;
			bridged.length = 0;
			const router = { routePersistent: async () => bridged.push('routed') } as unknown as EventRouterService;
			const transport = {
				async makeSignedRequest({ domain, beforeSend, signedBody }: Parameters<FederationRequestService['makeSignedRequest']>[0]) {
					await beforeSend?.();
					delivered.push(domain);
					for (const pdu of signedBody?.pdus as Pdu[]) relayed.push(pdu.type);
					return { status: 200 };
				},
			} as unknown as FederationRequestService;
			relay = new FederationSenderService(config, transport, store);
			const federation = new FederationService(config, transport, state, relay);
			const eventSenderService = new EventSenderService(state, federation, router, null as never);
			anotherWriter = new EventSenderService(state, federation, router, null as never);
			const e2ee = new E2EEService(config, transport, state, events, devices, relay);
			sdk = Object.assign(Object.create(FederationSDK.prototype), { e2ee, eventSenderService, configService: config });
			await devices.upload(bob, actor, {
				device_keys: { user_id: bob, device_id: actor, keys: { 'curve25519:WEB': 'agreement', 'ed25519:WEB': 'signing' } },
			});
			revision = await e2ee.cachedRevision([alice, bob]);
		});
		afterEach(async () => {
			process.env.NODE_ENV = environment;
			await relay.stop();
		});

		it('signs the normalized request and response, relays only to the peer and accepts replies to the local request', async () => {
			const root = await publish('m.room.message', outgoing);
			const stored = await events.findById(root as EventID);
			expect(Boolean(stored?.event.signatures.rc1)).toBe(true);
			expect(JSON.stringify(stored?.event.content).includes(request.body)).toBe(false);
			const ready = await send('m.key.verification.ready', { ...reference(root), methods: request.methods, from_device: 'ELEMENT' });
			expect((await poll()).map((row) => row.event_id)).toEqual([ready.eventId]);
			await publish('m.key.verification.start', { ...reference(root), ...sas, from_device: actor });
			const digest = 'A'.repeat(43);
			const auth = { ...reference(root), keys: digest };
			await expect(publish('m.key.verification.mac', { ...auth, mac: { 'ed25519:OTHER': digest } })).rejects.toThrow();
			await publish('m.key.verification.mac', { ...auth, mac: { 'ed25519:WEB': digest, [`ed25519:${digest}`]: digest } });
			const cancel = await publish('m.key.verification.cancel', { ...reference(root), code: 'm.user', reason: request.body });
			expect(JSON.stringify((await events.findById(cancel as EventID))?.event.content).includes(request.body)).toBe(false);
			await relay.stop();
			expect(delivered.length).toBeGreaterThan(0);
			expect(new Set(delivered)).toEqual(new Set(['hs1']));
			expect(bridged).toEqual([]);
		});

		it('returns one signed accept after overlapping writers and a lost response, with one timeline event and one relay', async () => {
			const root = await send('m.room.message', request);
			const ref = reference(root.eventId);
			await publish('m.key.verification.ready', { ...ref, methods: request.methods, from_device: actor });
			const type = 'm.key.verification.accept';
			const content = {
				...ref,
				hash: 'sha256',
				key_agreement_protocol: sas.key_agreement_protocols[0],
				message_authentication_code: sas.message_authentication_codes[0],
				short_authentication_string: ['emoji'],
				commitment: 'A'.repeat(43),
			};
			const [first, concurrent, queued] = await Promise.all([
				publish(type, content),
				sdk.e2ee.sendVerificationEvent(anotherWriter, room, bob, actor, alice, type, content, revision, allow),
				publish(type, content),
			]);
			const retry = await publish(type, content);
			await relay.stop();
			expect([concurrent, queued, retry].every((id) => id === first)).toBe(true);
			expect(await collection.countDocuments({ 'event.room_id': room, 'event.type': type })).toBe(1);
			expect(relayed).toEqual(['m.key.verification.ready', type]);
			expect(bridged).toEqual([]);
		});

		it('keys receipts by canonical signed content and request, never coalescing fresh requests', async () => {
			const first = await publish('m.room.message', outgoing);
			const second = await publish('m.room.message', outgoing);
			expect(second).not.toBe(first);
			const digest = 'A'.repeat(43);
			const actorKey = 'ed25519:WEB';
			const masterKey = `ed25519:${digest}`;
			const type = 'm.key.verification.mac';
			const content = { ...reference(first), keys: digest, mac: { [actorKey]: digest, [masterKey]: digest } };
			const id = await publish(type, content);
			expect(await publish(type, { ...content, mac: { [masterKey]: digest, [actorKey]: digest } })).toBe(id);
			expect(await publish(type, { ...content, keys: 'B'.repeat(43) })).not.toBe(id);
			expect(await publish(type, { ...content, ...reference(second) })).not.toBe(id);
		});

		it('rechecks permission, device, revision, DM and active request before returning a signed receipt', async () => {
			const root = await send('m.room.message', request);
			const type = 'm.key.verification.ready';
			const content = { ...reference(root.eventId), from_device: actor, methods: request.methods };
			await publish(type, content);
			const deny = async () => {
				throw new Error('permission denied');
			};
			await expect(sdk.sendVerificationEvent(room, bob, actor, alice, type, content, revision, deny)).rejects.toThrow('permission denied');
			await expect(sdk.sendVerificationEvent(room, bob, actor, alice, type, content, 'stale', allow)).rejects.toThrow(
				'Stale Matrix device',
			);
			await expect(publish(type, { ...content, from_device: 'UNKNOWN' }, alice, 'UNKNOWN')).rejects.toThrow('Inactive Matrix device');
			await expect(publish(type, content, other)).rejects.toThrow();
			await join(other);
			await expect(publish(type, content)).rejects.toThrow();
			await send('m.room.member', { membership: 'leave' }, other, other);
			await collection.updateOne({ _id: root.eventId }, { $set: { createdAt: new Date(Date.now() - 600_001) } });
			await expect(publish(type, content)).rejects.toThrow('Expected an active Matrix verification request');
			expect(await collection.countDocuments({ 'event.room_id': room, 'event.type': type })).toBe(1);
		});

		it('does not wake a local peer twice and refuses the same receipt after the responder device is retired', async () => {
			const responder = '@responder:rc1' as UserID;
			await join(responder);
			await send('m.room.member', { membership: 'leave' }, alice, alice);
			await devices.upload(responder, actor, {
				device_keys: { user_id: responder, device_id: actor, keys: { 'curve25519:WEB': 'agreement', 'ed25519:WEB': 'signing' } },
			});
			revision = await sdk.e2ee.cachedRevision([bob, responder]);
			const root = await publish('m.room.message', { ...outgoing, to: responder }, responder);
			const content = { ...reference(root), from_device: actor, methods: request.methods };
			const ready = () => sdk.sendVerificationEvent(room, responder, actor, bob, 'm.key.verification.ready', content, revision, allow);
			const wakes: string[] = [];
			const stop = sdk.e2ee.onWake((id) => wakes.push(id));
			try {
				const id = await ready();
				await Bun.sleep(50);
				expect(await ready()).toBe(id);
				await Bun.sleep(50);
				expect(wakes).toEqual([bob]);
				await devices.retire(responder, actor);
				revision = await sdk.e2ee.cachedRevision([bob, responder]);
				await expect(ready()).rejects.toThrow('Inactive Matrix device');
			} finally {
				stop();
			}
		});

		it('never reissues a redacted follow-up or returns a receipt after request redaction', async () => {
			const root = await send('m.room.message', request);
			const ready = { ...reference(root.eventId), from_device: actor, methods: request.methods };
			await publish('m.key.verification.ready', ready);
			const type = 'm.key.verification.done';
			const content = reference(root.eventId);
			const id = await publish(type, content);
			const done = await state.getEvent(id as EventID);
			if (!done) throw new Error('Missing committed verification control');
			await events.redactEvent(id as EventID, done.redactedEvent as Pdu);
			await expect(publish(type, content)).rejects.toThrow();
			await events.redactEvent(root.eventId, root.redactedEvent as Pdu);
			await expect(publish('m.key.verification.ready', ready)).rejects.toThrow('Expected an active Matrix verification request');
			expect(await collection.countDocuments({ 'event.room_id': room, 'event.type': type })).toBe(1);
		});

		it('rolls back the graph and outbox for permission denial, stale revision, inactive device and wrong DM', async () => {
			const heads = await events.findLatestEvents(room);
			const deny = async () => {
				throw new Error('permission denied');
			};
			await expect(sdk.sendVerificationEvent(room, bob, actor, alice, 'm.room.message', outgoing, revision, deny)).rejects.toThrow(
				'permission denied',
			);
			await expect(sdk.sendVerificationEvent(room, bob, actor, alice, 'm.room.message', outgoing, 'stale', allow)).rejects.toThrow();
			await expect(publish('m.room.message', { ...outgoing, from_device: 'UNKNOWN' }, alice, 'UNKNOWN')).rejects.toThrow();
			await expect(publish('m.room.message', { ...outgoing, to: other }, other)).rejects.toThrow();
			expect((await events.findLatestEvents(room)).map((row) => row._id)).toEqual(heads.map((row) => row._id));
			expect(await store.ready('rc1')).toEqual([]);
			expect(delivered).toEqual([]);
			expect(bridged).toEqual([]);
		});

		it('refuses chat, unrecognized fields, device substitution, wrong relations, encrypted roots, redaction and expiry', async () => {
			const encrypted = await send('m.room.encrypted', { algorithm: 'm.megolm.v1.aes-sha2', ciphertext: 'opaque', session_id: 'session' });
			await expect(publish('m.room.message', { msgtype: 'm.text', body: 'chat' })).rejects.toThrow();
			await expect(publish('m.room.message', { ...outgoing, extra: 'chat' })).rejects.toThrow();
			await expect(publish('m.room.message', { ...outgoing, from_device: 'OTHER' })).rejects.toThrow();
			await expect(publish('m.key.verification.done', reference(encrypted.eventId))).rejects.toThrow();
			const root = await send('m.room.message', request);
			const reply = { ...reference(root.eventId), from_device: actor, methods: request.methods };
			await expect(publish('m.key.verification.done', reference(root.eventId))).rejects.toThrow();
			await expect(
				publish('m.key.verification.ready', { ...reply, 'm.relates_to': { rel_type: 'm.replace', event_id: root.eventId } }),
			).rejects.toThrow();
			await publish('m.key.verification.ready', reply);
			await events.redactEvent(root.eventId, root.redactedEvent as Pdu);
			await expect(publish('m.key.verification.done', reference(root.eventId))).rejects.toThrow();
			const expired = await send('m.room.message', request, alice, undefined, Date.now() - 600_001);
			await expect(publish('m.key.verification.ready', { ...reply, ...reference(expired.eventId) })).rejects.toThrow();
		});

		it('wakes a same-origin peer only after commit without bridge or federation delivery', async () => {
			await join(other);
			await send('m.room.member', { membership: 'leave' }, alice, alice);
			revision = await sdk.e2ee.cachedRevision([bob, other]);
			const wakes: string[] = [];
			const stop = sdk.e2ee.onWake((id) => wakes.push(id));
			try {
				const id = await publish('m.room.message', { ...outgoing, to: other }, other);
				expect((await sdk.e2ee.verificationEvents(room, other, bob)).map((row) => row.event_id)).toEqual([id]);
				await Bun.sleep(50);
				expect(wakes).toEqual([other]);
				expect(delivered).toEqual([]);
				expect(bridged).toEqual([]);
			} finally {
				stop();
			}
		});
	});

	it('bounds the indexed peer window and resolves all encrypted references in one batch without graph reads', async () => {
		await join(bob);
		await encrypt();
		const root = await send('m.room.encrypted', { algorithm: 'm.megolm.v1.aes-sha2', ciphertext: 'opaque', session_id: 'session' }, bob);
		const done = await send('m.key.verification.done', reference(root.eventId));
		const accepted = await events.findById(done.eventId);
		if (!accepted) throw new Error('Expected accepted control');
		const copies = Array.from({ length: 70 }, (_, index) => ({
			...accepted,
			_id: `$copy${index}` as typeof done.eventId,
			event: { ...accepted.event, origin_server_ts: start + index },
		}));
		await collection.insertMany(copies);
		const queries: string[] = [];
		let window: CommandStartedEvent['command'] | undefined;
		const count = ({ command }: CommandStartedEvent) => {
			if (command.find || command.aggregate) queries.push(command.find || command.aggregate);
			if (command.find && command.limit === 64) window = command;
		};
		client.on('commandStarted', count);
		try {
			expect((await poll()).map((row) => row.event_id)).toEqual(copies.slice(-64).map((row) => row._id));
			expect(queries).toEqual(['events', 'events']);
		} finally {
			client.off('commandStarted', count);
		}
		if (!window) throw new Error('Expected bounded verification read');
		const { find, filter, sort, hint, limit } = window;
		const { executionStats } = await db.command({ explain: { find, filter, sort, hint, limit }, verbosity: 'executionStats' });
		expect(executionStats.nReturned).toBe(64);
		expect(executionStats.totalKeysExamined).toBe(64);
		expect(executionStats.totalDocsExamined).toBe(64);
		await events.redactEvent(root.eventId, root.redactedEvent as Pdu);
		expect(await poll()).toEqual([]);
	});
});
