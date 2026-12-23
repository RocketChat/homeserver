import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';

import type { EventStore } from '@rocket.chat/federation-core';
import {
	type EventID,
	type PduWithHashesAndSignaturesOptional,
	PersistentEventFactory,
	type RoomID,
	type UserID,
} from '@rocket.chat/federation-room';
import { type CommandStartedEvent, type Document, MongoClient } from 'mongodb';

import type { ConfigService } from './config.service';
import { EventEmitterService } from './event-emitter.service';
import { EventNotifierService } from './event-notifier.service';
import { StateService } from './state.service';
import { EventRepository } from '../repositories/event.repository';
import { StateGraphRepository, type StateGraphStore } from '../repositories/state-graph.repository';
import { FederationSDK } from '../sdk';

const alice = '@alice:hs1' as UserID;
const bob = '@bob:hs2' as UserID;
const original = { algorithm: 'm.megolm.v1.aes-sha2', session_id: 'session', ciphertext: 'original' } as const;
const edit = (event_id: EventID, ciphertext: string) => ({
	...original,
	ciphertext,
	'm.relates_to': { rel_type: 'm.replace' as const, event_id },
});

describe.skipIf(!process.env.RUN_MONGO_TESTS)('encrypted replacements', () => {
	const client = new MongoClient(process.env.MONGO_URL ?? 'mongodb://127.0.0.1:27017', {
		serverSelectionTimeoutMS: 3000,
		monitorCommands: true,
	});
	const db = client.db(`replacement_${randomUUID()}`);
	const collection = db.collection<EventStore>('events');
	let events: EventRepository;
	let state: StateService;
	let sdk: FederationSDK;
	beforeAll(async () => {
		await client.connect();
		events = new EventRepository(collection);
		state = new StateService(new StateGraphRepository(db.collection<StateGraphStore>('state')), events, {
			serverName: 'hs1',
		} as ConfigService);
		sdk = Object.assign(Object.create(FederationSDK.prototype), { stateService: state });
	});
	afterAll(async () => {
		try {
			await db.dropDatabase();
		} finally {
			await client.close();
		}
	});

	async function createRoom(version: '10' | '11' | '12') {
		const create = PersistentEventFactory.newCreateEvent(alice, version);
		const { roomId } = create;
		await state.handlePdu(create);
		const build = (type: string, content: object, fields: object = {}) =>
			state.buildEvent(
				{
					type,
					content,
					room_id: roomId,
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
		await send('m.room.encryption', { algorithm: original.algorithm }, { state_key: '' });
		const redact = async (target: EventID, sender = alice) => {
			const fields = PersistentEventFactory.newRedactionEventFields(target, {}, version);
			return send('m.room.redaction', fields.content, { ...fields, sender });
		};
		return { roomId, send, build, redact };
	}

	it.each(['10', '11', '12'] as const)('resolves ties by largest event id and reverts before notifying in v%s', async (version) => {
		const { roomId, send, redact } = await createRoom(version);
		const root = await send('m.room.encrypted', original);
		const emitter = new EventEmitterService();
		const notifier = new EventNotifierService(emitter, state, null as never);
		const notifications: unknown[] = [];
		emitter.on('homeserver.matrix.redaction', async ({ redacts, replacementOf }) => {
			const winner = await sdk.getLatestEncryptedReplacement(roomId, root.eventId, alice);
			notifications.push({ redacts, replacementOf, winner: winner?.eventId });
		});
		const a = await send('m.room.encrypted', { ...edit(root.eventId, 'a'), extra: 'ignored' });
		const b = await send('m.room.encrypted', { ...edit(root.eventId, 'b'), extra: 'ignored' });
		const [winner, prior] = a.eventId > b.eventId ? [a, b] : [b, a];
		const stale = await send('m.room.encrypted', edit(root.eventId, 'old'), { origin_server_ts: 999 });
		await state.handlePdu(stale);
		expect(await sdk.getLatestEncryptedReplacement(roomId, root.eventId, alice)).toEqual({
			eventId: winner.eventId,
			sender: alice,
			originServerTs: 1000,
			content: edit(root.eventId, winner === a ? 'a' : 'b'),
		});
		const redaction = await redact(winner.eventId);
		await notifier.notify(redaction);
		await notifier.notify(redaction);
		const expected = { redacts: winner.eventId, replacementOf: root.eventId, winner: prior.eventId };
		expect(notifications).toEqual([expected, expected]);
		expect((await events.findById(winner.eventId))?.event.content).toEqual({});
		expect((await events.findById(root.eventId))?.event.content).toEqual(original);
		await notifier.notify(await redact(root.eventId));
		expect(notifications.at(-1)).toEqual({ redacts: root.eventId, replacementOf: undefined, winner: undefined });
		expect((await events.findById(prior.eventId))?.event.content).toMatchObject(edit(root.eventId, prior === a ? 'a' : 'b'));
	});

	it('notifies only encrypted threads with a valid same-room root and Element fallback', async () => {
		const { send, redact } = await createRoom('11');
		const elsewhere = await createRoom('11');
		const foreign = await elsewhere.send('m.room.encrypted', original);
		const root = await send('m.room.encrypted', original);
		const thread = (event_id: EventID, fallback = event_id) => ({
			...original,
			'm.relates_to': { 'rel_type': 'm.thread', event_id, 'is_falling_back': true, 'm.in_reply_to': { event_id: fallback } },
		});
		const emitter = new EventEmitterService();
		const notifier = new EventNotifierService(emitter, state, null as never);
		const visible: string[] = [];
		emitter.on('homeserver.matrix.encrypted', ({ event_id }) => {
			visible.push(event_id);
		});
		const receive = async (content: object) => {
			const event = await send('m.room.encrypted', content);
			await notifier.notify(event);
			return event.eventId;
		};
		const quote = await receive({ ...original, 'm.relates_to': { 'm.in_reply_to': { event_id: root.eventId } } });
		const quotedThread = await receive(thread(quote));
		const first = await receive(thread(root.eventId));
		const next = await receive(thread(root.eventId, first));
		const bare = await receive({ ...original, 'm.relates_to': { rel_type: 'm.thread', event_id: root.eventId } });
		const explicit = (target: EventID) =>
			receive({
				...original,
				'm.relates_to': { ...thread(root.eventId, target)['m.relates_to'], is_falling_back: false },
			});
		const known = await explicit(bare);
		const unavailable = await explicit('$unknown' as EventID);
		await redact(bare);
		const removed = await explicit(bare);
		await explicit(foreign.eventId);
		await explicit(quotedThread);
		await receive(thread(root.eventId, '$unknown' as EventID));
		await receive(thread(root.eventId, bare));
		await receive({ ...original, 'm.relates_to': { rel_type: 'm.thread', event_id: root.eventId, key: 'mixed' } });
		await receive(thread('$unknown' as EventID));
		await receive(thread(foreign.eventId));
		await receive(thread(next));
		await receive(thread(root.eventId, foreign.eventId));
		await receive({ ...thread(root.eventId), 'm.new_content': { body: 'clear' } });
		await redact(root.eventId);
		await receive(thread(root.eventId));
		expect(visible).toEqual([quote, quotedThread, first, next, bare, known, unavailable, removed]);
	});

	it('excludes unrelated, wrong-author, state, rejected and incomplete events in the indexed query', async () => {
		const { roomId, send, build } = await createRoom('11');
		await send('m.room.member', { membership: 'invite' }, { state_key: bob });
		await send('m.room.member', { membership: 'join' }, { sender: bob, state_key: bob });
		const root = await send('m.room.encrypted', original);
		const good = await send('m.room.encrypted', edit(root.eventId, 'claimed'));
		const invalid = edit(root.eventId, 'invalid');
		const later = { origin_server_ts: 1001 };
		const outsider = await build('m.room.encrypted', invalid, { ...later, sender: '@outsider:hs2' });
		await expect(state.handlePdu(outsider)).rejects.toMatchObject({ name: 'StateResolverAuthorizationError' });
		expect((await events.findById(outsider.eventId))?.rejectCode).toBe('auth_error');
		await send('m.room.encrypted', invalid, { ...later, sender: bob });
		await send('m.room.encrypted', invalid, { ...later, state_key: '' });
		await send('m.room.encrypted', { ...invalid, session_id: '' }, later);
		await send('m.room.encrypted', original, later);
		await send('m.room.message', { 'msgtype': 'm.text', 'body': 'clear', 'm.relates_to': invalid['m.relates_to'] }, later);
		await send('m.key.verification.done', { 'm.relates_to': { rel_type: 'm.reference', event_id: root.eventId } }, later);
		await send('m.room.encrypted', edit(good.eventId, 'edit of edit'), later);
		const other = await createRoom('12');
		await other.send('m.room.encrypted', invalid, later);
		const rejected = await send('m.room.encrypted', invalid, later);
		const partial = await send('m.room.encrypted', invalid, later);
		const outlier = await send('m.room.encrypted', invalid, later);
		const unbound = await send('m.room.encrypted', invalid, later);
		const changedState = await send('m.room.encrypted', invalid, later);
		const redacted = await send('m.room.encrypted', invalid, later);
		const rejectedState = await events.findStateIdByEventId(rejected.eventId);
		if (!rejectedState) throw new Error('Missing state for rejected replacement');
		await events.rejectEvent(roomId, rejected.eventId, rejected.event, rejectedState, 'auth_error', 'denied');
		await collection.updateOne({ _id: partial.eventId }, { $set: { partial: true } });
		await collection.updateOne({ _id: outlier.eventId }, { $set: { outlier: true } });
		await collection.updateOne({ _id: unbound.eventId }, { $unset: { stateId: '' } });
		const otherState = await events.findStateIdByEventId((await other.send('m.room.encrypted', original)).eventId);
		if (!otherState) throw new Error('Missing state for the other room');
		await events.updateStateId(changedState.eventId, otherState);
		await collection.updateOne({ _id: redacted.eventId }, { $set: { 'event.unsigned.redacted_because': {} } });
		const latest = (id = root.eventId, room: RoomID = roomId, sender = alice) => sdk.getLatestEncryptedReplacement(room, id, sender);
		expect(await latest(root.eventId, other.roomId)).toBeUndefined();
		expect(await latest(root.eventId, roomId, bob)).toBeUndefined();
		expect(await latest(good.eventId)).toBeUndefined();
		let query: Document | undefined;
		const capture = ({ command }: CommandStartedEvent) => {
			if (command.find === 'events' && command.sort) query = command;
		};
		client.on('commandStarted', capture);
		try {
			expect((await latest())?.eventId).toBe(good.eventId);
		} finally {
			client.off('commandStarted', capture);
		}
		if (!query) throw new Error('No replacement query captured');
		const { filter, sort, hint, projection } = query;
		const plan = await db.command({ explain: { find: 'events', filter, sort, hint, projection, limit: 1 }, verbosity: 'executionStats' });
		expect(JSON.stringify(plan.queryPlanner.winningPlan)).toContain('IXSCAN');
		expect(JSON.stringify(plan.queryPlanner.winningPlan)).not.toContain('"stage":"SORT"');
		expect(plan.executionStats.nReturned).toBe(1);
	});

	it('handles reordered siblings without reviving an earlier redacted edit or honoring a forbidden redaction', async () => {
		const { roomId, build, send, redact } = await createRoom('11');
		await send('m.room.member', { membership: 'invite' }, { state_key: bob });
		await send('m.room.member', { membership: 'join' }, { sender: bob, state_key: bob });
		const root = await build('m.room.encrypted', original);
		const early = await send('m.room.encrypted', edit(root.eventId, 'early'));
		const latest = () => sdk.getLatestEncryptedReplacement(roomId, root.eventId, alice);
		expect(await latest()).toBeUndefined();
		await state.handlePdu(root);
		await redact(early.eventId, bob);
		expect((await latest())?.eventId).toBe(early.eventId);
		const missing = await build('m.room.encrypted', edit(root.eventId, 'late'), { origin_server_ts: 1002 });
		await redact(missing.eventId);
		await state.handlePdu(missing);
		expect((await latest())?.eventId).toBe(early.eventId);
	});
});
