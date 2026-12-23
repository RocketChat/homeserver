import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { randomBytes, randomUUID } from 'node:crypto';

import { MongoClient } from 'mongodb';

import { ControlRepository } from './control.repository';
import { E2EERepository } from './e2ee.repository';

const alice = '@alice:rc.example.org';
const bob = '@bob:rc.example.org';
const remote = '@eve:remote.example.org';
const first = 'WEB.1';
const second = 'WEB.2';
const key = () => randomBytes(32).toString('base64').slice(0, -1);
const message = (txnId: string, sender = alice, actorId = first, userId = alice, deviceId = second) => ({
	sender,
	actorId,
	userId,
	deviceId,
	txnId,
	type: 'm.key.verification.request',
	content: { from_device: actorId, transaction_id: txnId, methods: ['m.sas.v1'], timestamp: Date.now() },
});
const empty = { events: [], ids: [] };

describe.skipIf(!process.env.RUN_MONGO_TESTS)('Matrix control mailbox', () => {
	const client = new MongoClient(process.env.MONGO_URL ?? 'mongodb://127.0.0.1:27017', { serverSelectionTimeoutMS: 3000 });
	const db = client.db(`control_${randomUUID()}`);
	const epochs = new Map<string, string>();
	let store: E2EERepository;
	let control: ControlRepository;
	const open = () =>
		new ControlRepository(db, async (user, device) => ({ status: await store.status(user, device), epoch: epochs.get(user) }));
	const register = async (user_id: string, device_id: string) => {
		const keys = { [`ed25519:${device_id}`]: key(), [`curve25519:${device_id}`]: key() };
		await store.upload(user_id, device_id, { device_keys: { user_id, device_id, keys } });
	};
	beforeAll(async () => {
		await client.connect();
	});
	beforeEach(async () => {
		await db.dropDatabase();
		epochs.clear();
		store = new E2EERepository(db);
		control = open();
		await register(alice, first);
		await register(alice, second);
		await register(bob, first);
	});
	afterAll(async () => {
		try {
			await db.dropDatabase();
		} finally {
			await client.close();
		}
	});

	it('preserves order and retry identity across restart, peer filtering and recipient-only acknowledgement', async () => {
		const a = message('a', alice, second, alice, first);
		const b = message('b', alice, second, alice, first);
		const other = message('a', bob, first, alice, first);
		await Promise.all([control.enqueue(a), control.enqueue(a)]);
		await control.enqueue(other);
		await control.enqueue(b);
		await control.enqueue({ ...a, content: b.content });
		expect((await store.sync(alice, first)).to_device.events).toEqual([]);
		control = open();
		const pending = await control.sync(alice, first, alice);
		expect(pending.events).toEqual([a, b].map(({ type, sender, content }) => ({ type, sender, content })));
		expect((await control.sync(alice, first, bob)).events).toEqual([{ sender: bob, type: other.type, content: other.content }]);
		expect(await control.sync(alice, second, alice)).toEqual(empty);
		await control.ack(alice, second, pending.ids);
		await control.ack(bob, first, pending.ids);
		await expect(control.ack(alice, first, [{ $ne: null }])).rejects.toMatchObject({ code: 'M_INVALID_PARAM' });
		await expect(control.ack(alice, first, Array(101).fill(pending.ids[0]))).rejects.toThrow();
		expect(await control.sync(alice, first, alice)).toEqual(pending);
		await control.ack(alice, first, [pending.ids[0]]);
		await control.enqueue(a);
		expect(await control.sync(alice, first, alice)).toEqual({ events: [pending.events[1]], ids: [pending.ids[1]] });
	});

	it('admits only verification between an active device and its pending sibling', async () => {
		await register(alice, 'WEB.3');
		await control.enqueue(message('a'));
		expect((await control.sync(alice, second, alice)).events[0].sender).toBe(alice);
		for await (const event of [
			message('b', alice, second, alice, 'WEB.3'),
			message('c', alice, second, bob, first),
			message('d', bob, first, alice, second),
			message('e', alice, first, alice, first),
			message('f', alice, first, alice, '*'),
			message('g', alice, 'UNKNOWN', alice, first),
			...[
				'm.secret.send',
				'm.forwarded_room_key',
				'm.room.encrypted',
				'm.room_key_request',
				'm.secret.request',
				'm.key.verification.fake',
			].map((type) => ({ ...message(type), type })),
		]) {
			await expect(control.enqueue(event)).rejects.toThrow();
		}
	});

	it('checks sender and target at delivery, including a revoked actor and a remote actor absent from fresh keys', async () => {
		await control.enqueue(message('a'));
		await control.enqueue(message('b', alice, second, alice, first));
		const pending = await control.sync(alice, second, alice);
		store.control.purge = async () => {
			throw new Error('Interrupted cleanup');
		};
		await expect(store.revoke(alice, second, first)).rejects.toThrow('Interrupted cleanup');
		store = new E2EERepository(db);
		await expect(control.sync(alice, second, alice)).rejects.toThrow();
		await expect(control.ack(alice, second, pending.ids)).rejects.toMatchObject({ code: 'M_INACTIVE_DEVICE' });
		expect(await control.sync(alice, first, alice)).toEqual(empty);
		await expect(control.enqueue(message('c'))).rejects.toThrow();
		const inbound = message('d', remote, 'REMOTE', alice, first);
		await control.enqueue(inbound, true);
		expect((await control.sync(alice, first, remote, new Set(['REMOTE']))).events[0].sender).toBe(remote);
		expect(await control.sync(alice, first, remote, new Set())).toEqual(empty);
		expect(await control.sync(alice, first, remote, new Set(['REMOTE']))).toEqual(empty);
	});

	it('binds remote verification continuations to a single live request even after acknowledgement', async () => {
		const event = message('a', remote, 'REMOTE', alice, first);
		const actor = () => control.verificationActor(remote, alice, first, 'a');
		await control.enqueue(event, true);
		const page = await control.sync(alice, first, remote, new Set(['REMOTE']));
		await control.ack(alice, first, page.ids);
		expect(await actor()).toBe('REMOTE');
		expect(await control.verificationActor(remote, alice, second, 'a')).toBeUndefined();
		expect(await control.verificationActor(remote, bob, first, 'a')).toBeUndefined();
		epochs.set(alice, 'reset');
		expect(await actor()).toBeUndefined();
		await control.enqueue(event, true);
		await control.enqueue({ ...event, txnId: 'b', actorId: 'OTHER', content: { ...event.content, from_device: 'OTHER' } }, true);
		expect(await actor()).toBeUndefined();
	});

	it('expires a remote device binding independently of the payload retention period', async () => {
		const event = message('a', remote, 'REMOTE', alice, first);
		await control.enqueue(event, true);
		const created = new Date(Date.now() - 11 * 60 * 1000);
		await db.collection('matrix_control_inbox').updateOne({ sender: remote }, { $set: { created } });
		expect(await control.verificationActor(remote, alice, first, 'a')).toBeUndefined();
		expect((await control.sync(alice, first, remote, new Set(['REMOTE']))).events[0].sender).toBe(remote);
	});

	it('hides both sides of a reset before cleanup and keeps later messages on cleanup replay', async () => {
		const sent = message('a', alice, first, bob, first);
		const received = message('b', bob, first, alice, first);
		await control.enqueue(sent);
		await control.enqueue(received);
		const previous = await control.sync(alice, first, bob);
		epochs.set(alice, 'reset');
		expect(await control.sync(alice, first, bob)).toEqual(empty);
		expect(await control.sync(bob, first, alice)).toEqual(empty);
		await control.enqueue(sent);
		await control.enqueue(received);
		await control.purge(alice, first, '');
		await control.ack(alice, first, previous.ids);
		expect((await control.sync(alice, first, bob)).events).toEqual(previous.events);
		expect((await control.sync(bob, first, alice)).events[0].sender).toBe(alice);
		await control.purge(alice, first);
		expect(await control.sync(alice, first, bob)).toEqual(empty);
		expect(await control.sync(bob, first, alice)).toEqual(empty);
	});

	it('discards stale control content without reviving it on a retry within the deduplication window', async () => {
		const event = message('a', remote, 'REMOTE', alice, first);
		await control.enqueue(event, true);
		expect(await control.sync(alice, first, remote, new Set())).toEqual(empty);
		control = open();
		expect(await control.enqueue(event, true)).toBe(false);
		expect(await control.verificationActor(remote, alice, first, 'a')).toBeUndefined();
		expect(await control.sync(alice, first, remote, new Set(['REMOTE']))).toEqual(empty);
		expect(await db.collection('matrix_control_inbox').countDocuments({ json: { $exists: true } })).toBe(0);
	});

	it('does not let expired control events block fresh deliveries while waiting for the TTL monitor', async () => {
		await control.enqueue(message('first'));
		const inbox = db.collection('matrix_control_inbox');
		const created = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
		await inbox.insertMany(
			Array.from({ length: 1000 }, (_, sequence) => ({
				userId: alice,
				deviceId: second,
				sender: alice,
				epoch: '',
				sequence,
				created,
				json: '{}',
			})),
		);
		await control.enqueue(message('last'));
		const page = await control.sync(alice, second, alice);
		expect(page.events.map(({ content }) => content.transaction_id)).toEqual(['first', 'last']);
		await control.ack(alice, second, page.ids);
		expect(await control.sync(alice, second, alice)).toEqual(empty);
	});

	it('holds the control backlog limit across concurrent admissions and frees slots only after ack', async () => {
		const inbox = db.collection('matrix_control_inbox');
		await inbox.insertMany(
			Array.from({ length: 999 }, (_, sequence) => ({
				userId: alice,
				deviceId: second,
				sender: alice,
				actorId: first,
				senderEpoch: '',
				epoch: '',
				sequence: sequence + 10,
				type: 'm.key.verification.request',
				json: '{}',
				created: new Date(),
			})),
		);
		const attempts = await Promise.allSettled(Array.from({ length: 6 }, (_, index) => open().enqueue(message(`burst${index}`))));
		expect(attempts.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
		const winning = attempts.findIndex(({ status }) => status === 'fulfilled');
		expect(await control.enqueue(message(`burst${winning}`))).toBe(false);
		await expect(control.enqueue(message('queued'))).rejects.toThrow('Matrix control mailbox full');
		const page = await control.sync(alice, second, alice);
		await control.ack(alice, second, [page.ids[0]]);
		expect(await control.enqueue(message('queued'))).toBe(true);
		expect(await inbox.countDocuments({ json: { $exists: true } })).toBe(1000);
	});

	it('provides bounded batches without skipping unacknowledged events', async () => {
		for await (const index of Array(101).keys()) {
			await control.enqueue(message(String(index)));
		}
		const page = await control.sync(alice, second, alice);
		expect(page.ids).toHaveLength(100);
		await control.ack(alice, second, page.ids.slice(1));
		const rest = await control.sync(alice, second, alice);
		expect(rest.events.map(({ content }) => content.transaction_id)).toEqual(['0', '100']);
	});
});
