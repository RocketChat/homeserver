import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';

import { encodeCanonicalJson, toUnpaddedBase64 } from '@rocket.chat/federation-crypto';
import { MongoClient } from 'mongodb';
import nacl from 'tweetnacl';

import { E2EERepository } from './e2ee.repository';

const user = '@admin:rc.example.org';
const peer = '@alice:hs.example.org';
const other = '@alice:elsewhere.example.org';
const device = 'WEB.1';
const second = 'WEB.2';
const peers = [user, peer];
const identity = {
	user_id: user,
	device_id: device,
	algorithms: ['m.olm.v1.curve25519-aes-sha2', 'm.megolm.v1.aes-sha2'],
	keys: { [`ed25519:${device}`]: 'signing', [`curve25519:${device}`]: 'agreement' },
	signatures: { [user]: { [`ed25519:${device}`]: 'signature' } },
};
const algorithm = 'signed_curve25519';
const signedKey = (key: string) => ({ key, signatures: identity.signatures });
const claim = { one_time_keys: { [user]: { [device]: algorithm } } };
const message = (index: number, sender = peer) => ({
	sender,
	type: 'm.room.encrypted',
	content: { algorithm: 'm.olm.v1.curve25519-aes-sha2', ciphertext: { 'opaque.recipient': { type: 0, body: `encrypted-${index}` } } },
});

const signature = (key: nacl.SignKeyPair, payload: object) =>
	toUnpaddedBase64(nacl.sign.detached(Buffer.from(encodeCanonicalJson(payload)), key.secretKey));

function crossSigning() {
	const signer = nacl.sign.keyPair();
	const master = nacl.sign.keyPair();
	const self = nacl.sign.keyPair();
	const root = toUnpaddedBase64(master.publicKey);
	const subkey = toUnpaddedBase64(self.publicKey);
	const masterData = { user_id: user, usage: ['master'], keys: { [`ed25519:${root}`]: root } };
	const selfData = { user_id: user, usage: ['self_signing'], keys: { [`ed25519:${subkey}`]: subkey } };
	const master_key = { ...masterData, signatures: { [user]: { [`ed25519:${device}`]: signature(signer, masterData) } } };
	const self_signing_key = { ...selfData, signatures: { [user]: { [`ed25519:${root}`]: signature(master, selfData) } } };
	const { signatures: _, ...data } = identity;
	const payload = { ...data, keys: { ...identity.keys, [`ed25519:${device}`]: toUnpaddedBase64(signer.publicKey) } };
	const original = { [`ed25519:${device}`]: signature(signer, payload) };
	const additional = { [`ed25519:${subkey}`]: signature(self, payload) };
	return {
		signer,
		root,
		device_keys: { ...payload, signatures: { [user]: original } },
		body: { master_key, self_signing_key },
		userSigning(pair = nacl.sign.keyPair()) {
			const key = toUnpaddedBase64(pair.publicKey);
			const payload = { user_id: user, usage: ['user_signing'], keys: { [`ed25519:${key}`]: key } };
			return { ...payload, signatures: { [user]: { [`ed25519:${root}`]: signature(master, payload) } } };
		},
		signed: { ...payload, signatures: { [user]: additional } },
		merged: { ...payload, signatures: { [user]: { ...original, ...additional } } },
		sibling(id = second) {
			const key = nacl.sign.keyPair();
			const fingerprint = toUnpaddedBase64(key.publicKey);
			const keys = { [`ed25519:${id}`]: fingerprint, [`curve25519:${id}`]: toUnpaddedBase64(nacl.box.keyPair().publicKey) };
			const sibling = { ...data, device_id: id, keys };
			const own = { [`ed25519:${id}`]: signature(key, sibling) };
			const approval = { [`ed25519:${subkey}`]: signature(self, sibling) };
			return {
				fingerprint,
				signer: key,
				device_keys: { ...sibling, signatures: { [user]: own } },
				signatures: { [user]: { [id]: { ...sibling, signatures: { [user]: approval } } } },
				merged: { ...sibling, signatures: { [user]: { ...own, ...approval } } },
			};
		},
	};
}

type EnrolledActor = {
	signer: nacl.SignKeyPair;
	device_keys: { device_id: string; signatures: Record<string, Record<string, string>> };
};

function resetProof(previousMaster: string, actor: EnrolledActor) {
	const { signatures: original, ...payload } = actor.device_keys;
	const id = payload.device_id;
	const master = nacl.sign.keyPair();
	const self = nacl.sign.keyPair();
	const root = toUnpaddedBase64(master.publicKey);
	const subkey = toUnpaddedBase64(self.publicKey);
	const signedKey = (usage: string, key: string, signer: nacl.SignKeyPair, name: string) => {
		const data = { user_id: user, usage: [usage], keys: { [`ed25519:${key}`]: key } };
		return { ...data, signatures: { [user]: { [`ed25519:${name}`]: signature(signer, data) } } };
	};
	const signing = {
		master_key: signedKey('master', root, actor.signer, id),
		self_signing_key: signedKey('self_signing', subkey, master, root),
		user_signing_key: signedKey('user_signing', toUnpaddedBase64(nacl.sign.keyPair().publicKey), master, root),
	};
	const approval = { [`ed25519:${subkey}`]: signature(self, payload) };
	const signatures = { [user]: { [id]: { ...payload, signatures: { [user]: approval } } } };
	return {
		root,
		body: { previousMaster, signing, signatures },
		merged: { ...payload, signatures: { [user]: { ...original[user], ...approval } } },
	};
}

function signedPeer(pair: nacl.SignKeyPair, target = peer) {
	const root = toUnpaddedBase64(nacl.sign.keyPair().publicKey);
	const master = { user_id: target, usage: ['master'], keys: { [`ed25519:${root}`]: root } };
	const proof = { [`ed25519:${toUnpaddedBase64(pair.publicKey)}`]: signature(pair, master) };
	const signatures = { [target]: { [root]: { ...master, signatures: { [user]: proof } } } };
	return { master, root, signatures, proof };
}

describe.skipIf(!process.env.RUN_MONGO_TESTS)('Matrix device persistence', () => {
	const client = new MongoClient(process.env.MONGO_URL ?? 'mongodb://127.0.0.1:27017', { serverSelectionTimeoutMS: 3000 });
	const db = client.db(`device_store_${randomUUID()}`);
	let store: E2EERepository;

	beforeAll(async () => {
		await client.connect();
	});
	beforeEach(async () => {
		await db.dropDatabase();
		store = new E2EERepository(db);
	});
	afterAll(async () => {
		try {
			await db.dropDatabase();
		} finally {
			await client.close();
		}
	});

	it('storage policy rejects invalid limits and oversized payloads before registration or delivery', async () => {
		expect(() => {
			new E2EERepository(db, { MAILBOX_MESSAGES: 0 });
		}).toThrow(RangeError);
		expect(() => {
			new E2EERepository(db, { KEY_IDS: 1.5 });
		}).toThrow(RangeError);
		await expect(store.upload(user, device, { device_keys: { ...identity, extra: 'x'.repeat(32768) } })).rejects.toThrow('capacity');
		const one_time_keys = { [`${algorithm}:n`]: signedKey('x'.repeat(16384)) };
		await expect(store.upload(user, device, { device_keys: identity, one_time_keys })).rejects.toThrow('capacity');
		expect(await store.status(user, device)).toBe('unknown');
		await store.upload(user, device, { device_keys: identity });
		await expect(store.enqueue(user, device, 'large', { sender: peer, data: 'é'.repeat(65536) })).rejects.toThrow('capacity');
		expect((await store.sync(user, device, undefined, peers)).to_device.events).toEqual([]);
	});

	it('storage policy serializes overlapping last-slot deliveries, drains only visible work and preserves receipts', async () => {
		const limits = { MAILBOX_MESSAGES: 2, MAILBOX_IDS: 3 };
		const writer = new MongoClient(process.env.MONGO_URL ?? 'mongodb://127.0.0.1:27017');
		try {
			const alternate = new E2EERepository(writer.db(db.databaseName), limits);
			await store.upload(user, device, { device_keys: identity });
			await store.enqueue(user, device, 'hidden', message(0, other));
			store = new E2EERepository(db, limits);
			const attempts = await Promise.allSettled([
				store.enqueue(user, device, '1', message(1)),
				alternate.enqueue(user, device, '2', message(2)),
			]);
			expect(attempts.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
			const accepted = attempts.findIndex(({ status }) => status === 'fulfilled') + 1;
			const refused = 3 - accepted;
			expect(await alternate.enqueue(user, device, String(accepted), message(accepted))).toBe(false);
			const first = await store.sync(user, device, undefined, peers);
			expect(first.to_device.events).toEqual([message(accepted)]);
			await expect(store.enqueue(user, device, String(refused), message(refused))).rejects.toThrow('capacity');
			await store.sync(user, device, first.next_batch, peers);
			expect(await alternate.enqueue(user, device, String(refused), message(refused))).toBe(true);
			const second = await store.sync(user, device, first.next_batch, peers);
			expect(second.to_device.events).toEqual([message(refused)]);
			expect(await alternate.enqueue(user, device, String(accepted), message(accepted))).toBe(false);
			const lowered = new E2EERepository(db, { MAILBOX_MESSAGES: 1, MAILBOX_IDS: 1 });
			const hidden = await lowered.sync(user, device, second.next_batch, [other]);
			expect(hidden.to_device.events).toEqual([message(0, other)]);
			await lowered.sync(user, device, hidden.next_batch, [other]);
			await expect(alternate.enqueue(user, device, '4', message(4))).rejects.toThrow('capacity');
			expect(await store.retire(user, device)).toBe(true);
			expect(await db.collection('matrix_device_inbox').countDocuments()).toBe(0);
			expect(await db.collection('matrix_device_mailboxes').countDocuments()).toBe(0);
		} finally {
			await writer.close();
		}
	});

	it('storage policy rolls back key batches and registration, releases claims, and budgets exact fallback history', async () => {
		const limits = { DEVICE_KEYS: 2, KEY_IDS: 4, FALLBACK_VERSIONS: 2 };
		store = new E2EERepository(db, limits);
		const otk = (id: string) => ({ [`${algorithm}:${id}`]: signedKey(id) });
		const fallback = (id: string) => ({ fallback_keys: otk(id) });
		const initial = { device_keys: identity, one_time_keys: { ...otk('a'), ...otk('b') }, ...fallback('first') };
		await expect(store.upload(user, device, initial)).rejects.toThrow('capacity');
		expect(await store.status(user, device)).toBe('unknown');
		expect(await db.collection('matrix_device_keys').countDocuments()).toBe(0);
		await store.upload(user, device, { device_keys: identity, ...fallback('first') });
		const attempts = await Promise.allSettled(
			['a', 'b'].map((id) => new E2EERepository(db, limits).upload(user, device, { one_time_keys: otk(id) })),
		);
		expect(attempts.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
		const accepted = attempts[0].status === 'fulfilled' ? 'a' : 'b';
		const refused = accepted === 'a' ? 'b' : 'a';
		await store.upload(user, device, { one_time_keys: otk(accepted) });
		expect((await store.claim(claim)).one_time_keys[user][device]).toEqual(otk(accepted));
		await store.upload(user, device, { one_time_keys: otk(refused), ...fallback('next') });
		expect((await store.claim(claim)).one_time_keys[user][device]).toEqual(otk(refused));
		await expect(store.upload(user, device, { one_time_keys: otk('c') })).rejects.toThrow('capacity');
		await expect(new E2EERepository(db, { FALLBACK_VERSIONS: 2 }).upload(user, device, fallback('last'))).rejects.toThrow('capacity');
		store = new E2EERepository(db, { DEVICE_KEYS: 1, KEY_IDS: 1 });
		await store.upload(user, device, initial);
		expect((await store.claim(claim)).one_time_keys[user][device]).toEqual(otk('next'));
		expect(await store.retire(user, device)).toBe(true);
		expect(await db.collection('matrix_device_keys').countDocuments()).toBe(0);
	});

	it('storage policy preserves revoked IDs, signing history, trust updates and retries at account capacity', async () => {
		const primary = crossSigning();
		const pair = nacl.sign.keyPair();
		const sibling = primary.sibling(second);
		store = new E2EERepository(db, { DEVICES: 2, RETIRED_KEYS: 3, TRUST_PEERS: 1 });
		await store.upload(user, device, { device_keys: primary.device_keys });
		await store.signing(user, device, { ...primary.body, user_signing_key: primary.userSigning(pair) });
		await store.upload(user, second, { device_keys: sibling.device_keys });
		await store.retire(user, second);
		const next = primary.sibling('NEW');
		await expect(store.upload(user, 'NEW', { device_keys: next.device_keys })).rejects.toThrow('capacity');
		await expect(store.upload(user, second, { device_keys: sibling.device_keys })).rejects.toMatchObject({ code: 'M_INACTIVE_DEVICE' });
		await store.upload(user, device, { device_keys: primary.device_keys });
		const first = signedPeer(pair);
		const replacement = signedPeer(pair);
		const another = signedPeer(pair, other);
		await store.trustSign(user, device, first.signatures, first.master);
		await expect(store.trustSign(user, device, another.signatures, another.master)).rejects.toThrow('capacity');
		expect(await store.trustSign(user, device, replacement.signatures, replacement.master)).toBe(true);
		expect(await store.trustSign(user, device, replacement.signatures, replacement.master)).toBe(false);
		const reset = resetProof(primary.root, primary);
		await store.resetIdentity(user, device, reset.body);
		await store.resetIdentity(user, device, reset.body);
		await expect(store.resetIdentity(user, device, resetProof(reset.root, primary).body)).rejects.toThrow('capacity');
		expect(await store.status(user, second)).toBe('revoked');
		expect(await store.retire(user, device)).toBe(true);
	});

	it('storage policy reserves Mongo directory space for retirement and never revives a revoked device', async () => {
		await store.upload(user, device, { device_keys: identity });
		const directory = db.collection<{ _id: string; trust: Record<string, { binding: string; signature: string }> }>('matrix_device_lists');
		// A pre-quota directory can be close to the BSON ceiling even with few devices.
		const proof = { binding: 'b'.repeat(43), signature: 's'.repeat(86) };
		const trust = Object.fromEntries(Array.from({ length: 62000 }, (_, i) => [String(i).padStart(43, '0'), proof]));
		await directory.updateOne({ _id: user }, { $set: { trust } });
		const additional = crossSigning().sibling();
		await expect(store.upload(user, second, { device_keys: additional.device_keys })).rejects.toThrow('capacity');
		await store.upload(user, device, { device_keys: identity });
		expect(await store.retire(user, device)).toBe(true);
		expect(await store.status(user, device)).toBe('revoked');
		await expect(store.upload(user, device, { device_keys: identity })).rejects.toThrow('Revoked');
	});

	it('storage policy scopes bootstrap cursors without accumulating mailboxes for abandoned logins', async () => {
		const early = await store.sync(user, device);
		const abandoned = await store.sync(user, 'OTHER');
		expect(await db.collection('matrix_device_mailboxes').countDocuments()).toBe(0);
		await store.upload(user, device, { device_keys: identity });
		await store.enqueue(user, device, 'after', message(1));
		store = new E2EERepository(db);
		await expect(store.sync(user, device, abandoned.next_batch, peers)).rejects.toThrow('Invalid Matrix device sync token');
		expect((await store.sync(user, device, early.next_batch, peers)).to_device.events).toEqual([message(1)]);
	});

	it('storage policy recounts legacy pending and spent IDs without replay or evicting accepted work', async () => {
		const body = { one_time_keys: { [`${algorithm}:old`]: signedKey('old') }, fallback_keys: { [`${algorithm}:f`]: signedKey('f') } };
		await store.upload(user, device, { ...body, device_keys: identity });
		await store.claim(claim);
		await store.enqueue(user, device, '1', message(1));
		const first = await store.sync(user, device, undefined, peers);
		await store.sync(user, device, first.next_batch, peers);
		await store.enqueue(user, device, '2', message(2));
		store = new E2EERepository(db, { KEY_IDS: 2, MAILBOX_IDS: 2 });
		await store.upload(user, device, body);
		await expect(store.upload(user, device, { one_time_keys: { [`${algorithm}:new`]: signedKey('new') } })).rejects.toThrow('capacity');
		expect((await store.claim(claim)).one_time_keys[user][device]).toEqual(body.fallback_keys);
		expect(await store.enqueue(user, device, '1', message(1))).toBe(false);
		await expect(store.enqueue(user, device, '3', message(3))).rejects.toThrow('capacity');
		expect((await store.sync(user, device, first.next_batch, peers)).to_device.events).toEqual([message(2)]);
	});

	it('storage re-upgrade charges pre-counter deliveries against both pending and permanent limits', async () => {
		await store.upload(user, device, { device_keys: identity });
		await store.enqueue(user, device, 'current', message(1));
		const inbox = db.collection<{ _id: string; scope: string; sequence: number; sender: string; json: string }>('matrix_device_inbox');
		const first = await inbox.findOne({ sequence: 1 });
		assert(first);
		const { scope } = first;
		await db.collection<{ _id: string; sequence: number }>('matrix_device_mailboxes').updateOne({ _id: scope }, { $inc: { sequence: 1 } });
		await inbox.insertOne({ _id: randomUUID(), scope, sequence: 2, sender: peer, json: JSON.stringify(message(2)) });
		store = new E2EERepository(db, { MAILBOX_MESSAGES: 2 });
		await expect(store.enqueue(user, device, 'third', message(3))).rejects.toThrow('capacity');
		expect(await store.enqueue(user, device, 'current', message(1))).toBe(false);
		const pending = await store.sync(user, device, undefined, peers);
		expect(pending.to_device.events).toEqual([message(1), message(2)]);
		await store.sync(user, device, pending.next_batch, peers);
		store = new E2EERepository(db, { MAILBOX_IDS: 2 });
		await expect(store.enqueue(user, device, 'third', message(3))).rejects.toThrow('capacity');
		expect(await store.enqueue(user, device, 'current', message(1))).toBe(false);
		expect((await store.sync(user, device, undefined, peers)).to_device.events).toEqual([]);
		expect(await inbox.countDocuments()).toBe(2);
	});

	it('storage re-upgrade charges claimed and unclaimed pre-counter keys without reissuing either', async () => {
		const current = { [`${algorithm}:current`]: signedKey('current') };
		const upload = { one_time_keys: current };
		await store.upload(user, device, { ...upload, device_keys: identity });
		const keys = db.collection<{ _id: string; scope: string; algorithm: string; fallback: boolean; name: string; json: string }>(
			'matrix_device_keys',
		);
		const first = await keys.findOne({ fallback: false });
		const name = `${algorithm}:legacy`;
		assert(first);
		await keys.insertOne({
			_id: randomUUID(),
			scope: first.scope,
			algorithm,
			fallback: false,
			name,
			json: JSON.stringify(signedKey('legacy')),
		});
		store = new E2EERepository(db, { KEY_IDS: 2 });
		const third = { one_time_keys: { [`${algorithm}:third`]: signedKey('third') } };
		await expect(store.upload(user, device, third)).rejects.toThrow('capacity');
		await store.upload(user, device, upload);
		const claimed = await store.claim(claim);
		const remaining = await store.claim(claim);
		expect({ ...claimed.one_time_keys[user][device], ...remaining.one_time_keys[user][device] }).toEqual({
			...current,
			[name]: signedKey('legacy'),
		});
		store = new E2EERepository(db, { KEY_IDS: 2 });
		await expect(store.upload(user, device, third)).rejects.toThrow('capacity');
		await store.upload(user, device, upload);
		expect((await store.claim(claim)).one_time_keys).toEqual({});
		expect(await keys.countDocuments()).toBe(2);
	});

	it('storage re-upgrade accounts for pre-counter fallback rotations even though the number of live slots is unchanged', async () => {
		const initial = { fallback_keys: { [`${algorithm}:first`]: signedKey('first') } };
		await store.upload(user, device, { device_keys: identity, ...initial });
		const name = `${algorithm}:legacy`;
		const fallback = signedKey('legacy');
		await db
			.collection<{ fallback: boolean; name: string; seen: string[]; json: string }>('matrix_device_keys')
			.updateOne({ fallback: true }, { $set: { name, json: JSON.stringify(fallback) }, $push: { seen: name } });
		store = new E2EERepository(db, { KEY_IDS: 2 });
		await store.upload(user, device, initial);
		await expect(store.upload(user, device, { fallback_keys: { [`${algorithm}:third`]: signedKey('third') } })).rejects.toThrow('capacity');
		expect((await store.claim(claim)).one_time_keys[user][device]).toEqual({ [name]: fallback });
	});

	it('storage re-upgrade protects old spent receipts across incremental reconciliation, restart and retirement', async () => {
		await store.upload(user, device, { device_keys: identity });
		await store.enqueue(user, device, 'current', message(1));
		const mailbox = await db.collection<{ _id: string }>('matrix_device_mailboxes').findOne({}, { projection: { _id: 1 } });
		assert(mailbox);
		const receipts = Array.from({ length: 530 }, () => ({ _id: randomUUID(), spent: mailbox._id }));
		const keys = db.collection<{ _id: string; spent: string }>('matrix_device_keys');
		const inbox = db.collection<{ _id: string; spent: string }>('matrix_device_inbox');
		await keys.insertMany(receipts);
		await inbox.insertMany(receipts);
		const upload = (id: number) => ({ one_time_keys: { [`${algorithm}:${id}`]: signedKey(String(id)) } });
		const reconcileAfterRestart = async (i: number) => {
			store = new E2EERepository(db, { MAILBOX_IDS: 533, KEY_IDS: 532 });
			await store.upload(user, device, upload(i));
			await store.claim(claim);
			await store.enqueue(user, device, String(i), message(i));
			const page = await store.sync(user, device, undefined, peers);
			await store.sync(user, device, page.next_batch, peers);
		};
		await reconcileAfterRestart(2);
		await reconcileAfterRestart(3);
		store = new E2EERepository(db, { MAILBOX_IDS: 533, KEY_IDS: 532 });
		await expect(store.upload(user, device, upload(4))).rejects.toThrow('capacity');
		await expect(store.enqueue(user, device, '4', message(4))).rejects.toThrow('capacity');
		await store.upload(user, device, upload(2));
		expect((await store.claim(claim)).one_time_keys).toEqual({});
		expect(await store.enqueue(user, device, 'current', message(1))).toBe(false);
		const old = { _id: { $in: receipts.map(({ _id }) => _id) }, spent: mailbox._id };
		expect(await keys.countDocuments(old)).toBe(receipts.length);
		expect(await inbox.countDocuments(old)).toBe(receipts.length);
		await store.retire(user, device);
		expect(await keys.countDocuments()).toBe(0);
		expect(await inbox.countDocuments()).toBe(0);
	});

	it('storage policy measures offline backlog, replay, drain and bounded login churn on Mongo', async () => {
		const start = performance.now();
		const backlog = 128;
		const churn = 32;
		const keySlots = 64;
		const limits = { MAILBOX_MESSAGES: backlog, MAILBOX_IDS: backlog, DEVICE_KEYS: keySlots, KEY_IDS: keySlots, DEVICES: churn + 1 };
		store = new E2EERepository(db, limits);
		const primary = crossSigning();
		const one_time_keys = Object.fromEntries(
			Array.from({ length: keySlots }, (_, i) => {
				const data = { key: toUnpaddedBase64(nacl.box.keyPair().publicKey) };
				return [`${algorithm}:${i}`, { ...data, signatures: { [user]: { [`ed25519:${device}`]: signature(primary.signer, data) } } }];
			}),
		);
		await store.upload(user, device, { device_keys: primary.device_keys, one_time_keys });
		await store.signing(user, device, primary.body);
		const events = Array.from({ length: backlog }, (_, i) => {
			const event = message(i);
			event.content.ciphertext['opaque.recipient'].body = toUnpaddedBase64(nacl.randomBytes(1024));
			return event;
		});
		for (let i = 0; i < backlog; i++) {
			// eslint-disable-next-line no-await-in-loop -- The sync pages must preserve this enqueue order.
			await store.enqueue(user, device, String(i), events[i]);
		}
		const loaded = performance.now();
		const occupancy = async (name: string) =>
			db
				.collection(name)
				.aggregate([{ $group: { _id: null, documents: { $sum: 1 }, bytes: { $sum: { $bsonSize: '$$ROOT' } } } }, { $unset: '_id' }])
				.next();
		const full = await occupancy('matrix_device_inbox');
		const unclaimed = await occupancy('matrix_device_keys');
		await expect(store.enqueue(user, device, 'overflow', message(999))).rejects.toThrow('capacity');
		await expect(store.upload(user, device, { one_time_keys: { [`${algorithm}:overflow`]: signedKey('extra') } })).rejects.toThrow(
			'capacity',
		);
		store = new E2EERepository(db, limits);
		const first = await store.sync(user, device, undefined, peers);
		const last = await store.sync(user, device, first.next_batch, peers);
		expect([...first.to_device.events, ...last.to_device.events]).toEqual(events);
		await store.sync(user, device, last.next_batch, peers);
		const drained = await occupancy('matrix_device_inbox');
		expect(drained?.bytes).toBeLessThan(full?.bytes);
		const claimed = {};
		for (let i = 0; i < keySlots; i++) {
			// eslint-disable-next-line no-await-in-loop -- Each claim consumes the next available key.
			Object.assign(claimed, (await store.claim(claim)).one_time_keys[user][device]);
		}
		expect(claimed).toEqual(one_time_keys);
		await store.upload(user, device, { one_time_keys });
		expect((await store.claim(claim)).one_time_keys).toEqual({});
		const spent = await occupancy('matrix_device_keys');
		expect(spent?.bytes).toBeLessThan(unclaimed?.bytes);
		for (let i = 0; i < backlog; i++) {
			// eslint-disable-next-line no-await-in-loop -- Replay the original workload in order.
			expect(await store.enqueue(user, device, String(i), events[i])).toBe(false);
		}
		expect(await occupancy('matrix_device_inbox')).toEqual(drained);
		const replayed = performance.now();
		for (let i = 0; i < churn; i++) {
			const id = `CHURN.${i}`;
			const sibling = primary.sibling(id);
			/* eslint-disable no-await-in-loop -- Retire each login before the next one starts. */
			await store.upload(user, id, { device_keys: sibling.device_keys, one_time_keys: { [`${algorithm}:key`]: signedKey('once') } });
			await store.signatures(user, device, sibling.signatures);
			await store.enqueue(user, id, 'pending', message(i));
			await store.retire(user, id);
			/* eslint-enable no-await-in-loop */
		}
		await expect(store.upload(user, 'extra', { device_keys: primary.sibling('extra').device_keys })).rejects.toThrow('capacity');
		expect(await store.status(user, 'CHURN.0')).toBe('revoked');
		expect(await occupancy('matrix_device_keys')).toEqual(spent);
		expect(await occupancy('matrix_device_inbox')).toEqual(drained);
		expect(await db.collection('matrix_device_mailboxes').countDocuments()).toBe(1);
		const directory = await occupancy('matrix_device_lists');
		console.log(
			'storage-mongo',
			JSON.stringify({
				backlog,
				keySlots,
				churn,
				full,
				drained,
				unclaimed,
				spent,
				directory,
				loadMs: loaded - start,
				drainReplayMs: replayed - loaded,
				churnMs: performance.now() - replayed,
			}),
		);
		await store.retire(user, device);
		expect(await db.collection('matrix_device_keys').countDocuments()).toBe(0);
		expect(await db.collection('matrix_device_inbox').countDocuments()).toBe(0);
		expect(await db.collection('matrix_device_mailboxes').countDocuments()).toBe(0);
	});

	it('preserves signed JSON and scopes directory queries to exact Matrix users and devices', async () => {
		await store.upload(user, device, { device_keys: identity });
		const first = await store.devices(user);
		expect(first.devices).toEqual([{ device_id: device, keys: identity }]);
		expect(first.user_id).toBe(user);
		await store.upload(user, device, { device_keys: identity });
		expect(await store.devices(user)).toEqual(first);
		const devices = (await store.query({ device_keys: { [user]: [], '@admin:elsewhere.example.org': [device] } })).device_keys;
		expect(devices[user]).toEqual({ [device]: identity });
		expect(devices['@admin:elsewhere.example.org']?.[device]).toBeUndefined();
		expect((await store.query({ device_keys: { [user]: ['OTHER'] } })).device_keys[user]?.[device]).toBeUndefined();
		const pending = { ...identity, device_id: second, keys: { [`ed25519:${second}`]: 'new', [`curve25519:${second}`]: 'new' } };
		await store.upload(user, second, { device_keys: pending });
		expect(await store.devices(user)).toEqual(first);
		expect((await store.query({ device_keys: { [user]: [device] } })).device_keys).toEqual({ [user]: { [device]: identity } });
	});

	it('rejects uploads for a different identity and key replacement under a bound device id', async () => {
		await expect(store.upload(peer, device, { device_keys: identity })).rejects.toThrow();
		await expect(store.upload(user, 'OTHER', { device_keys: identity })).rejects.toThrow();
		await store.upload(user, device, { device_keys: identity });
		const rotated = { ...identity, keys: { ...identity.keys, [`ed25519:${device}`]: 'rotated' } };
		await expect(store.upload(user, device, { device_keys: rotated })).rejects.toThrow();
		expect((await store.devices(user)).devices[0].keys).toEqual(identity);
	});

	it('publishes first enrollment in one directory revision and tolerates a lost acknowledgement', async () => {
		const primary = crossSigning();
		const signing = { ...primary.body, user_signing_key: primary.userSigning() };
		const enrollment = { signing, signatures: { [user]: { [device]: primary.signed } } };
		await store.upload(user, device, { device_keys: primary.device_keys });
		const before = await store.devices(user);
		await store.acknowledge(user, before.stream_id);
		await expect(store.signatures(user, device, { signing, signatures: primary.sibling().signatures })).rejects.toThrow();
		await expect(store.signatures(user, device, { signing, signatures: { [user]: { [device]: primary.device_keys } } })).rejects.toThrow();
		expect(await store.devices(user)).toEqual(before);
		expect(await store.pending(user)).toEqual([]);

		await Promise.all([store, new E2EERepository(db)].map((writer) => writer.signatures(user, device, enrollment)));
		const published = await store.devices(user);
		expect(published).toEqual({
			user_id: user,
			stream_id: before.stream_id + 1,
			...primary.body,
			devices: [{ device_id: device, keys: primary.merged }],
		});
		expect(await store.pending(user)).toEqual([{ userId: user, deviceId: device, stream: published.stream_id, deleted: false }]);
		await store.acknowledge(user, published.stream_id);
		await new E2EERepository(db).signatures(user, device, enrollment);
		const different = { ...signing, user_signing_key: primary.userSigning() };
		await expect(store.signatures(user, device, { ...enrollment, signing: different })).rejects.toThrow();
		expect(await store.devices(user)).toEqual(published);
		expect(await store.pending(user)).toEqual([]);
	});

	it('finishes an interrupted two-step enrollment with the same signing chain', async () => {
		const primary = crossSigning();
		const signing = { ...primary.body, user_signing_key: primary.userSigning() };
		await store.upload(user, device, { device_keys: primary.device_keys });
		await store.signing(user, device, signing);
		await store.signatures(user, device, { signing, signatures: { [user]: { [device]: primary.signed } } });
		expect((await store.devices(user)).devices).toEqual([{ device_id: device, keys: primary.merged }]);
	});

	it('publishes the public trust chain and merges a verified self-signing signature without losing the device signature', async () => {
		const { device_keys, body, signed, merged } = crossSigning();
		const signatures = { [user]: { [device]: signed } };
		await store.upload(user, device, { device_keys });
		const before = await store.devices(user);
		expect(await store.signing(user, device, body)).toEqual({});
		const published = await store.devices(user);
		expect(published.stream_id).toBeGreaterThan(before.stream_id);
		expect(await store.signatures(user, device, signatures)).toEqual({ failures: {} });
		const list = await store.devices(user);
		expect(list.stream_id).toBeGreaterThan(published.stream_id);
		expect(list).toEqual({ user_id: user, stream_id: list.stream_id, ...body, devices: [{ device_id: device, keys: merged }] });
		await store.upload(user, device, { device_keys });
		await store.signing(user, device, body);
		await store.signatures(user, device, signatures);
		const restarted = new E2EERepository(db);
		expect(await restarted.devices(user)).toEqual(list);
		expect(await restarted.query({ device_keys: { [user]: [] } })).toEqual({
			device_keys: { [user]: { [device]: merged } },
			master_keys: { [user]: body.master_key },
			self_signing_keys: { [user]: body.self_signing_key },
		});
	});

	it('returns the master-signed public user-signing key only in authenticated queries for the requester', async () => {
		const { device_keys, body, userSigning } = crossSigning();
		const user_signing_key = userSigning();
		const keys = { ...body, user_signing_key };
		await store.upload(user, device, { device_keys });
		await store.signing(user, device, keys);
		const published = await store.devices(user);
		expect(published).toEqual({
			user_id: user,
			stream_id: published.stream_id,
			...body,
			devices: [{ device_id: device, keys: device_keys }],
		});
		await store.signing(user, device, keys);
		await store.signing(user, device, body);
		const restarted = new E2EERepository(db);
		const query = { device_keys: { [user]: [], [peer]: [] } };
		expect((await restarted.query(query, user)).user_signing_keys).toEqual({ [user]: user_signing_key });
		expect((await restarted.query(query, peer)).user_signing_keys).toBeUndefined();
		expect((await restarted.query({ ...query, requester: user })).user_signing_keys).toBeUndefined();
		expect((await restarted.query({ device_keys: { [peer]: [] } }, user)).user_signing_keys).toBeUndefined();
		expect((await restarted.manage(user, device)).keys.user_signing_keys).toEqual({ [user]: user_signing_key });
		expect(await restarted.devices(user)).toEqual(published);
	});

	it('validates the user-signing key before publishing and allows only one addition to an existing identity', async () => {
		const { device_keys, body, userSigning } = crossSigning();
		const user_signing_key = userSigning();
		await store.upload(user, device, { device_keys });
		for await (const invalid of [crossSigning().userSigning(), body.self_signing_key, { ...user_signing_key, private_key: 'forbidden' }]) {
			await expect(store.signing(user, device, { ...body, user_signing_key: invalid })).rejects.toThrow();
		}
		expect((await store.devices(user)).master_key).toBeUndefined();
		await store.signing(user, device, body);
		await store.signing(user, device, { ...body, user_signing_key });
		await expect(store.signing(user, device, { ...body, user_signing_key: userSigning() })).rejects.toThrow();
		expect((await store.query({ device_keys: { [user]: [] } }, user)).user_signing_keys).toEqual({ [user]: user_signing_key });
	});

	it('rejects invalid cross-signatures, other signers, non-public fields and replacement roots', async () => {
		const { device_keys, body, signed } = crossSigning();
		await store.upload(user, device, { device_keys });
		await expect(store.signing(user, 'OTHER', body)).rejects.toThrow();
		await expect(store.signing(user, device, { ...body, master_key: { ...body.master_key, private_key: 'forbidden' } })).rejects.toThrow();
		await expect(store.signing(user, device, { ...body, self_signing_key: crossSigning().body.self_signing_key })).rejects.toThrow();
		expect((await store.devices(user)).master_key).toBeUndefined();
		await store.signing(user, device, body);
		const before = await store.devices(user);
		await expect(store.signing(user, device, crossSigning().body)).rejects.toThrow();
		await expect(store.signatures(user, device, { [peer]: { [device]: signed } })).rejects.toThrow();
		await expect(
			store.signatures(user, device, { [user]: { [device]: { ...signed, signatures: device_keys.signatures } } }),
		).rejects.toThrow();
		await expect(store.signatures(user, device, { [user]: { [device]: { ...signed, keys: {} } } })).rejects.toThrow();
		expect(await store.devices(user)).toEqual(before);
	});

	const inventory = {
		one_time_keys: { [`${algorithm}:new`]: signedKey('new') },
		fallback_keys: { [`${algorithm}:backup`]: { ...signedKey('backup'), fallback: true } },
	};
	const claimSecond = { one_time_keys: { [user]: { [second]: algorithm } } };

	async function register() {
		const primary = crossSigning();
		const sibling = primary.sibling();
		await store.upload(user, device, { device_keys: primary.device_keys });
		await store.signing(user, device, primary.body);
		await store.signatures(user, device, { [user]: { [device]: primary.signed } });
		await store.upload(user, second, { device_keys: sibling.device_keys, ...inventory });
		return { primary, sibling };
	}

	it('keeps device names private across enrollment retries, approval, recovery and identity reset', async () => {
		const primary = crossSigning();
		const sibling = primary.sibling();
		const third = primary.sibling('THIRD');
		await store.upload(user, device, { device_keys: primary.device_keys, initial_device_display_name: '  Firefox on Linux  ' });
		await store.signing(user, device, primary.body);
		await store.signatures(user, device, { [user]: { [device]: primary.signed } });
		await store.upload(user, second, { device_keys: sibling.device_keys, initial_device_display_name: 'Browser' });
		await store.upload(user, 'THIRD', { device_keys: third.device_keys, initial_device_display_name: 'Tablet' });
		const names = async () => (await new E2EERepository(db).manage(user, device)).devices.map(({ displayName }) => displayName);
		expect(await names()).toEqual(['Firefox on Linux', 'Browser', 'Tablet']);
		const rename = { deviceId: second, displayName: '  Office laptop ' };
		await store.renameDevice(user, device, rename);
		await store.renameDevice(user, device, rename);
		await store.upload(user, second, { device_keys: sibling.device_keys, initial_device_display_name: 'Browser' });
		await store.signatures(user, device, sibling.signatures);
		await store.recover(user, 'THIRD', third.signatures);
		await store.upload(user, second, { device_keys: sibling.device_keys, ...inventory });
		expect(await names()).toEqual(['Firefox on Linux', 'Office laptop', 'Tablet']);
		const directory = await store.devices(user);
		expect(directory.devices).toEqual([
			{ device_id: device, keys: primary.merged },
			{ device_id: second, keys: sibling.merged },
			{ device_id: 'THIRD', keys: third.merged },
		]);
		await store.acknowledge(user, directory.stream_id);
		await store.renameDevice(user, second, { deviceId: second, displayName: '$Personal' });
		expect(await store.devices(user)).toEqual(directory);
		expect(await store.pending(user)).toEqual([]);
		expect((await store.query({ device_keys: { [user]: [second] } }, peer)).device_keys[user]).toEqual({ [second]: sibling.merged });
		const reset = resetProof(primary.root, sibling);
		await store.resetIdentity(user, second, reset.body);
		await store.resetIdentity(user, second, reset.body);
		expect((await store.manage(user, second)).devices).toEqual([
			{ deviceId: second, fingerprint: sibling.fingerprint, status: 'active', displayName: '$Personal' },
		]);
	});

	it('preserves device names when a pending login takes over an interrupted bootstrap', async () => {
		const sibling = crossSigning().sibling();
		await store.upload(user, device, { device_keys: identity });
		await store.upload(user, second, { device_keys: sibling.device_keys, initial_device_display_name: 'First name' });
		await store.retire(user, device);
		await store.upload(user, second, { device_keys: sibling.device_keys, initial_device_display_name: 'Retry' });
		expect((await store.manage(user, second)).devices).toEqual([
			{ deviceId: second, fingerprint: sibling.fingerprint, status: 'active', displayName: 'First name' },
		]);
	});

	it('rejects invalid device names without changing registration or an existing name', async () => {
		const invalid = ['', '   ', 'x'.repeat(101), '\tname', 'bad\u0000name', 'x\u0085y', 'x\u202ey', '\u2066test', '\u200f', null, 123];
		for (const initial_device_display_name of invalid) {
			// eslint-disable-next-line no-await-in-loop -- Each attempt must leave the same device unregistered.
			await expect(store.upload(user, device, { device_keys: identity, initial_device_display_name })).rejects.toMatchObject({
				code: 'M_INVALID_PARAM',
			});
		}
		expect(await store.status(user, device)).toBe('unknown');
		await store.upload(user, device, { device_keys: identity });
		await store.upload(user, device, { device_keys: identity, initial_device_display_name: 'Too late' });
		expect((await store.manage(user, device)).devices[0]).not.toHaveProperty('displayName');
		await expect(store.upload(user, device, { initial_device_display_name: 'No device keys' })).rejects.toMatchObject({
			code: 'M_INVALID_PARAM',
		});
		const name = 'é'.repeat(100);
		await store.renameDevice(user, device, { deviceId: device, displayName: ` ${name} ` });
		for (const displayName of invalid) {
			// eslint-disable-next-line no-await-in-loop -- Test successive rejected renames of the same device.
			await expect(store.renameDevice(user, device, { deviceId: device, displayName })).rejects.toMatchObject({ code: 'M_INVALID_PARAM' });
		}
		expect((await store.manage(user, device)).devices[0].displayName).toBe(name);
	});

	it('checks device names against the active actor and live target at write time', async () => {
		await register();
		const rename = { deviceId: device, displayName: 'Other' };
		await expect(store.renameDevice(user, second, rename)).rejects.toMatchObject({ code: 'M_INACTIVE_DEVICE' });
		await store.revoke(user, second, device);
		await expect(store.renameDevice(user, second, rename)).rejects.toMatchObject({ code: 'M_INACTIVE_DEVICE' });
		await expect(store.renameDevice(user, device, { ...rename, deviceId: second })).rejects.toMatchObject({ code: 'M_INACTIVE_DEVICE' });
		expect((await store.manage(user, device)).devices[0]).not.toHaveProperty('displayName');
	});

	it('resets from a pending login, tombstones every sibling and announces the new identity once', async () => {
		const { primary, sibling } = await register();
		const approved = primary.sibling('APPROVED');
		await store.upload(user, 'APPROVED', { device_keys: approved.device_keys, ...inventory });
		await store.signatures(user, device, approved.signatures);
		await store.enqueue(user, 'APPROVED', 'old', message(1));
		const pending = primary.sibling('PENDING');
		await store.upload(user, 'PENDING', { device_keys: pending.device_keys, ...inventory });
		const old = await store.devices(user);
		const reset = resetProof(primary.root, sibling);
		await store.resetIdentity(user, second, reset.body);
		const restarted = new E2EERepository(db);
		await restarted.acknowledge(user, old.stream_id);
		expect(await restarted.pending(user)).toEqual([{ userId: user, deviceId: second, deleted: false, stream: old.stream_id + 1 }]);
		expect(await restarted.devices(user)).toEqual({
			user_id: user,
			stream_id: old.stream_id + 1,
			master_key: reset.body.signing.master_key,
			self_signing_key: reset.body.signing.self_signing_key,
			devices: [{ device_id: second, keys: reset.merged }],
		});
		const actor = await restarted.manage(user, second);
		expect(actor.primaryDeviceId).toBe(second);
		expect(actor.keys.user_signing_keys).toEqual({ [user]: reset.body.signing.user_signing_key });
		for await (const id of [device, 'APPROVED', 'PENDING']) {
			expect(await restarted.status(user, id)).toBe('revoked');
			await expect(store.upload(user, id, inventory)).rejects.toThrow();
		}
		await expect(store.upload(user, device, { device_keys: primary.device_keys })).rejects.toThrow();
		await expect(store.resetIdentity(user, device, resetProof(reset.root, primary).body)).rejects.toThrow();
		expect(await db.collection('matrix_device_inbox').countDocuments({})).toBe(0);
		expect(await db.collection('matrix_device_keys').countDocuments({})).toBe(0);
	});

	it('purges old actor queues, invalidates the cursor and keeps new mail and keys across exact reset retries', async () => {
		const { primary } = await register();
		await store.upload(user, device, inventory);
		await store.enqueue(user, device, 'before', message(1));
		await store.upload(other, device, { device_keys: { ...identity, user_id: other } });
		const control = {
			sender: other,
			actorId: device,
			userId: user,
			deviceId: device,
			type: 'm.key.verification.request',
			txnId: 'before',
			content: { transaction_id: 'before', from_device: device, methods: ['m.sas.v1'], timestamp: Date.now() },
		};
		await store.control.enqueue(control);
		expect((await store.control.sync(user, device, other)).events).toHaveLength(1);
		const old = await store.sync(user, device, undefined, peers);
		const inbox = db.collection('matrix_device_inbox');
		const keys = db.collection('matrix_device_keys');
		const oldMail = await inbox.find().toArray();
		const oldKeys = await keys.find().toArray();
		const reset = resetProof(primary.root, primary);
		await store.resetIdentity(user, device, reset.body);
		// Late inserts from the previous identity must be inaccessible even if their writer crashed.
		await inbox.insertMany(oldMail);
		await keys.insertMany(oldKeys);
		await expect(store.sync(user, device, old.next_batch, peers)).rejects.toThrow();
		expect((await store.control.sync(user, device, other)).events).toEqual([]);
		expect((await store.sync(user, device, undefined, peers)).to_device.events).toEqual([]);
		expect(await store.claim(claim)).toEqual({ one_time_keys: {} });
		expect((await store.devices(user)).devices[0].keys).toEqual(reset.merged);
		const { stream_id } = await store.devices(user);
		await store.acknowledge(user, stream_id);
		await store.upload(user, device, inventory);
		await store.enqueue(user, device, 'after', message(2));
		await store.control.enqueue({ ...control, txnId: 'after', content: { ...control.content, transaction_id: 'after' } });
		await new E2EERepository(db).resetIdentity(user, device, reset.body);
		expect((await store.control.sync(user, device, other)).events[0].content.transaction_id).toBe('after');
		expect(await inbox.countDocuments({ _id: { $in: oldMail.map(({ _id }) => _id) } })).toBe(0);
		expect(await keys.countDocuments({ _id: { $in: oldKeys.map(({ _id }) => _id) } })).toBe(0);
		expect(await store.pending(user)).toEqual([]);
		expect((await store.devices(user)).stream_id).toBe(stream_id);
		expect((await store.sync(user, device, undefined, peers)).to_device.events).toEqual([message(2)]);
		expect((await store.claim(claim)).one_time_keys[user][device]).toEqual(inventory.one_time_keys);
		await expect(store.resetIdentity(user, device, { ...reset.body, previousMaster: reset.root })).rejects.toThrow();
	});

	it('rejects stale, incomplete and mismatched reset proofs before mutating the directory', async () => {
		const { primary, sibling } = await register();
		const before = await store.manage(user, device);
		const { body } = resetProof(primary.root, sibling);
		const { signing, signatures } = body;
		const signed = signatures[user][second];
		const wrong = resetProof(primary.root, primary);
		for await (const invalid of [
			{ ...body, previousMaster: wrong.root },
			{ ...body, signing: { ...signing, user_signing_key: undefined } },
			{ ...body, signing: { ...signing, master_key: wrong.body.signing.master_key } },
			{ ...body, signing: { ...signing, self_signing_key: wrong.body.signing.self_signing_key } },
			{ ...body, signing: { ...signing, user_signing_key: wrong.body.signing.user_signing_key } },
			{ ...body, signatures: wrong.body.signatures },
			{ ...body, signatures: { [user]: { [second]: { ...signed, keys: primary.device_keys.keys } } } },
			{ ...body, signatures: sibling.signatures },
			{ ...body, signatures: { [user]: { [second]: signed, [device]: primary.signed } } },
		]) {
			await expect(store.resetIdentity(user, second, invalid)).rejects.toThrow();
		}
		await expect(store.resetIdentity(user, 'UNKNOWN', body)).rejects.toThrow();
		expect(await store.manage(user, device)).toEqual(before);
	});

	it('chooses a single reset winner and rejects stale signing, recovery and replay after another reset', async () => {
		const { primary, sibling } = await register();
		const left = resetProof(primary.root, primary);
		const right = resetProof(primary.root, primary);
		const results = await Promise.allSettled([
			store.resetIdentity(user, device, left.body),
			new E2EERepository(db).resetIdentity(user, device, right.body),
		]);
		expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
		const winner = results[0].status === 'fulfilled' ? left : right;
		expect((await store.devices(user)).master_key).toEqual(winner.body.signing.master_key);
		await expect(store.signing(user, device, primary.body)).rejects.toThrow();
		await expect(store.signatures(user, device, sibling.signatures)).rejects.toThrow();
		await expect(store.recover(user, second, sibling.signatures)).rejects.toThrow();
		const next = resetProof(winner.root, primary);
		await store.resetIdentity(user, device, next.body);
		await expect(store.resetIdentity(user, device, winner.body)).rejects.toThrow();
		await expect(store.resetIdentity(user, device, { ...winner.body, previousMaster: next.root })).rejects.toThrow();
		expect((await store.devices(user)).master_key).toEqual(next.body.signing.master_key);
	});

	it('binds private trust to the active signer and exact peer master; strips third-party signatures', async () => {
		const { primary, sibling } = await register();
		const pair = nacl.sign.keyPair();
		await store.signing(user, device, { ...primary.body, user_signing_key: primary.userSigning(pair) });
		const target = signedPeer(pair);
		const changed = signedPeer(pair);
		const wrong = signedPeer(nacl.sign.keyPair());
		await expect(store.trustSign(user, second, target.signatures, target.master)).rejects.toThrow();
		await expect(store.trustSign(user, device, wrong.signatures, wrong.master)).rejects.toThrow();
		await expect(store.trustSign(user, device, target.signatures, changed.master)).rejects.toThrow();
		await expect(store.trustSign(user, device, { ...target.signatures, [other]: {} }, target.master)).rejects.toThrow();
		expect(await store.trustSign(user, device, target.signatures, target.master)).toBe(true);
		expect(await store.trustSign(user, device, target.signatures, target.master)).toBe(false);
		await store.signatures(user, device, sibling.signatures);
		const restarted = new E2EERepository(db);
		const keys = (master = target.master): { master_keys: Record<string, Record<string, unknown>> } => ({
			master_keys: { [peer]: { ...master, signatures: { [peer]: { owner: 'retained' }, [other]: target.proof, [user]: wrong.proof } } },
		});
		const merged = await restarted.mergeTrust(user, second, keys());
		expect(merged.master_keys[peer].signatures).toEqual({ [peer]: { owner: 'retained' }, [user]: target.proof });
		expect((await store.mergeTrust(user, device, keys(changed.master))).master_keys[peer].signatures).toEqual({
			[peer]: { owner: 'retained' },
		});
		await store.trustSign(user, device, changed.signatures, changed.master);
		const replaced = await store.mergeTrust(user, device, keys(changed.master));
		expect(replaced.master_keys[peer].signatures).toEqual({ [peer]: { owner: 'retained' }, [user]: changed.proof });
		expect((await store.mergeTrust(user, device, keys())).master_keys[peer].signatures).toEqual({ [peer]: { owner: 'retained' } });
		await store.upload(other, device, { device_keys: { ...identity, user_id: other } });
		expect((await store.mergeTrust(other, device, keys())).master_keys[peer].signatures).toEqual({ [peer]: { owner: 'retained' } });
		await store.resetIdentity(user, device, resetProof(primary.root, primary).body);
		await expect(store.trustSign(user, device, target.signatures, target.master)).rejects.toThrow();
		await expect(store.mergeTrust(user, second, keys())).rejects.toThrow();
		expect((await store.mergeTrust(user, device, keys(changed.master))).master_keys[peer].signatures).toEqual({
			[peer]: { owner: 'retained' },
		});
	});

	it('does not let a racing approval or user signature survive a reset', async () => {
		const { primary, sibling } = await register();
		const pair = nacl.sign.keyPair();
		await store.signing(user, device, { ...primary.body, user_signing_key: primary.userSigning(pair) });
		const target = signedPeer(pair);
		const reset = resetProof(primary.root, primary);
		const concurrent = Promise.allSettled([
			store.signatures(user, device, sibling.signatures),
			store.trustSign(user, device, target.signatures, target.master),
		]);
		await new E2EERepository(db).resetIdentity(user, device, reset.body);
		await concurrent;
		expect(await store.status(user, second)).toBe('revoked');
		const keys = { master_keys: { [peer]: target.master } };
		expect((await store.mergeTrust(user, device, keys)).master_keys[peer]).toEqual(target.master);
	});

	it('preserves the first signed device and stream from a pre-approval directory on retry', async () => {
		const { device_keys, body, merged, signed } = crossSigning();
		await db
			.collection<{ _id: string; stream: number; devices: { id: string; json: string }[]; master: string; self: string }>(
				'matrix_device_lists',
			)
			.insertOne({
				_id: user,
				stream: 9,
				devices: [{ id: device, json: JSON.stringify(merged) }],
				master: encodeCanonicalJson(body.master_key),
				self: encodeCanonicalJson(body.self_signing_key),
			});
		expect(await store.status(user, device)).toBe('active');
		expect((await store.manage(user)).primaryDeviceId).toBe(device);
		await store.upload(user, device, { device_keys });
		await store.signing(user, device, body);
		await store.signatures(user, device, { [user]: { [device]: signed } });
		expect(await store.devices(user)).toEqual({ user_id: user, stream_id: 9, ...body, devices: [{ device_id: device, keys: merged }] });
	});

	it('keeps new devices private and undeliverable until a verified approval, without consuming pending keys', async () => {
		const { primary, sibling } = await register();
		const before = await store.devices(user);
		expect(before.devices).toEqual([{ device_id: device, keys: primary.merged }]);
		expect((await store.query({ device_keys: { [user]: [second] } })).device_keys[user]).toEqual({});
		expect(await store.claim(claimSecond)).toEqual({ one_time_keys: {} });
		expect(await store.status(user, 'NEW')).toBe('unknown');
		expect(await store.status(user, second)).toBe('pending');
		expect(await store.manage(user)).toEqual({
			primaryDeviceId: device,
			notificationPending: true,
			devices: [
				{ deviceId: device, fingerprint: primary.device_keys.keys[`ed25519:${device}`], status: 'active' },
				{ deviceId: second, fingerprint: sibling.fingerprint, status: 'pending' },
			],
			keys: {
				device_keys: { [user]: { [device]: primary.merged, [second]: sibling.device_keys } },
				master_keys: { [user]: primary.body.master_key },
				self_signing_keys: { [user]: primary.body.self_signing_key },
			},
		});
		await store.enqueue(user, second, 'before', message(1));
		await expect(store.sync(user, second, undefined, peers)).rejects.toThrow();
		await Promise.all([store, new E2EERepository(db)].map((repo) => repo.signatures(user, device, sibling.signatures)));
		await store.upload(user, second, { device_keys: sibling.device_keys });
		const after = await store.devices(user);
		expect(after.stream_id).toEqual(before.stream_id + 1);
		expect(after.devices).toEqual([...before.devices, { device_id: second, keys: sibling.merged }]);
		expect(await store.status(user, second)).toBe('active');
		expect((await store.query({ device_keys: { [user]: [second] } })).device_keys[user]).toEqual({ [second]: sibling.merged });
		expect((await store.claim(claimSecond)).one_time_keys[user][second]).toEqual(inventory.one_time_keys);
		expect((await store.claim(claimSecond)).one_time_keys[user][second]).toEqual(inventory.fallback_keys);
		await store.enqueue(user, second, 'after', message(2));
		expect((await store.sync(user, second, undefined, peers)).to_device.events).toEqual([message(2)]);
	});

	it('rejects approval of mismatched identities, signatures, users, multiple targets and pending signers', async () => {
		const { primary, sibling } = await register();
		const before = await store.devices(user);
		const signed = sibling.signatures[user][second];
		const another = crossSigning().sibling().signatures[user][second];
		const approve = (target: object) => store.signatures(user, device, { [user]: { [second]: target } });
		await expect(approve(primary.sibling().signatures[user][second])).rejects.toThrow();
		await expect(approve({ ...signed, signatures: another.signatures })).rejects.toThrow();
		await expect(approve({ ...signed, signatures: primary.signed.signatures })).rejects.toThrow();
		await expect(store.signatures(user, device, { [peer]: { [second]: signed } })).rejects.toThrow();
		await expect(store.signatures(user, device, { [user]: { [second]: signed, [device]: primary.signed } })).rejects.toThrow();
		await expect(store.signatures(user, second, sibling.signatures)).rejects.toThrow();
		await expect(store.upload(user, second, { device_keys: primary.sibling().device_keys })).rejects.toThrow();
		expect(await store.devices(user)).toEqual(before);
		expect(await store.status(user, second)).toBe('pending');
	});

	it('limits pending management to its own and active identities without hiding the public recovery chain', async () => {
		const { primary, sibling } = await register();
		const user_signing_key = primary.userSigning();
		await store.signing(user, device, { ...primary.body, user_signing_key });
		const third = primary.sibling('THIRD');
		await store.upload(user, 'THIRD', { device_keys: third.device_keys });
		const pending = await store.manage(user, second);
		expect(pending.keys.device_keys[user]).toEqual({ [device]: primary.merged, [second]: sibling.device_keys });
		expect(pending.keys.user_signing_keys).toEqual({ [user]: user_signing_key });
		expect(pending.devices.map(({ deviceId }) => deviceId)).toEqual([device, second]);
		await store.signatures(user, device, sibling.signatures);
		expect((await store.manage(user, second)).keys.device_keys[user].THIRD).toEqual(third.device_keys);
		await store.revoke(user, second, device);
		await expect(store.manage(user, second)).rejects.toThrow();
		await expect(store.manage(user, 'UNKNOWN')).rejects.toThrow();
	});

	it('requires the registered self-signing key and exact own pending identity to recover', async () => {
		const { primary, sibling } = await register();
		const third = primary.sibling('THIRD');
		await store.upload(user, 'THIRD', { device_keys: third.device_keys });
		const before = await store.devices(user);
		await expect(store.recover(user, second, third.signatures)).rejects.toThrow();
		await expect(store.recover(user, second, { [user]: { [second]: sibling.device_keys } })).rejects.toThrow();
		await expect(store.recover(user, second, primary.sibling().signatures)).rejects.toThrow();
		const wrong = crossSigning().sibling().signatures[user][second].signatures;
		await expect(store.recover(user, second, { [user]: { [second]: { ...sibling.device_keys, signatures: wrong } } })).rejects.toThrow();
		await expect(store.recover(user, device, { [user]: { [device]: primary.signed } })).rejects.toThrow();
		expect(await store.devices(user)).toEqual(before);
		await store.recover(user, second, sibling.signatures);
		const restarted = new E2EERepository(db);
		expect((await restarted.devices(user)).devices).toEqual([...before.devices, { device_id: second, keys: sibling.merged }]);
		expect(await restarted.pending()).toEqual([{ userId: user, deviceId: second, stream: before.stream_id + 1, deleted: false }]);
		await restarted.revoke(user, second, device);
		await expect(store.recover(user, second, sibling.signatures)).rejects.toThrow();
		await expect(store.signatures(user, second, third.signatures)).rejects.toThrow();
		expect(await store.status(user, 'THIRD')).toBe('pending');
	});

	it('announces activation even if the device registered already signed keys', async () => {
		const { primary } = await register();
		const third = primary.sibling('THIRD');
		await store.upload(user, 'THIRD', { device_keys: third.merged });
		const { stream_id } = await store.devices(user);
		expect(await store.status(user, 'THIRD')).toBe('pending');
		await store.recover(user, 'THIRD', third.signatures);
		expect((await store.devices(user)).stream_id).toBe(stream_id + 1);
	});

	it('stages every public mutation through restart, coalescing without losing a newer deletion to a stale receipt', async () => {
		const primary = crossSigning();
		const sibling = primary.sibling();
		const check = async (deviceId: string, deleted = false) => {
			const restarted = new E2EERepository(db);
			const { stream_id: stream } = await restarted.devices(user);
			expect(await restarted.pending(user)).toEqual([{ userId: user, deviceId, stream, deleted }]);
			return stream;
		};
		await store.upload(user, device, { device_keys: primary.device_keys });
		await store.acknowledge(user, await check(device));
		await store.signing(user, device, primary.body);
		await store.acknowledge(user, await check(device));
		await store.signatures(user, device, { [user]: { [device]: primary.signed } });
		await store.acknowledge(user, await check(device));
		await store.upload(user, second, { device_keys: sibling.device_keys });
		await store.signing(user, device, primary.body);
		await store.upload(user, device, { device_keys: primary.device_keys });
		expect(await store.pending()).toEqual([]);
		await store.signatures(user, device, sibling.signatures);
		const stale = await check(second);
		const removed = await store.revoke(user, second, device);
		await store.acknowledge(user, stale);
		await store.acknowledge(peer, removed);
		expect(await check(second, true)).toBe(removed);
		await store.acknowledge(user, removed);
		await store.revoke(user, second, device);
		expect(await new E2EERepository(db).pending()).toEqual([]);
	});

	it('selects one original device across concurrent first publications and retries', async () => {
		const primary = crossSigning();
		const candidates = [primary.device_keys, primary.sibling().device_keys, primary.sibling('THIRD').device_keys];
		await Promise.all(
			[...candidates, ...candidates].map((device_keys) => new E2EERepository(db).upload(user, device_keys.device_id, { device_keys })),
		);
		const list = await store.devices(user);
		expect(list.devices).toHaveLength(1);
		const { devices, primaryDeviceId } = await store.manage(user);
		expect(primaryDeviceId).toBe(list.devices[0].device_id);
		expect(devices.map(({ deviceId }) => deviceId).sort()).toEqual(candidates.map(({ device_id }) => device_id).sort());
		for (const { deviceId, status } of devices) {
			expect(status).toBe(deviceId === primaryDeviceId ? 'active' : 'pending');
		}
	});

	it('keeps one active device if two approved browsers revoke each other at the same time', async () => {
		const { sibling } = await register();
		await store.signatures(user, device, sibling.signatures);
		const results = await Promise.allSettled([store.revoke(user, second, device), new E2EERepository(db).revoke(user, device, second)]);
		expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
		expect((await store.devices(user)).devices).toHaveLength(1);
	});

	it('durably revokes an approved device, erases queued shares and inventory and never reuses the login', async () => {
		const { primary, sibling } = await register();
		await store.signatures(user, device, sibling.signatures);
		const before = await store.devices(user);
		const token = (await store.sync(user, second)).next_batch;
		await store.enqueue(user, second, 'queued', message(1));
		await store.enqueue(user, device, 'queued', message(2));
		await expect(store.revoke(peer, second, device)).rejects.toThrow();
		const stream = await store.revoke(user, second, device);
		expect(stream).toBe(before.stream_id + 1);
		const restarted = new E2EERepository(db);
		expect(await restarted.status(user, second)).toBe('revoked');
		expect((await restarted.manage(user)).devices.map(({ deviceId }) => deviceId)).toEqual([device]);
		expect((await restarted.manage(user)).keys.device_keys[user]).toEqual({ [device]: primary.merged });
		expect((await restarted.query({ device_keys: { [user]: [] } })).device_keys[user]).toEqual({ [device]: primary.merged });
		expect(await restarted.claim(claimSecond)).toEqual({ one_time_keys: {} });
		await restarted.enqueue(user, second, 'late', message(3));
		await expect(restarted.sync(user, second, token, peers)).rejects.toThrow();
		await expect(restarted.upload(user, second, inventory)).rejects.toThrow();
		await expect(restarted.upload(user, second, { device_keys: sibling.device_keys })).rejects.toThrow();
		await expect(restarted.signatures(user, device, sibling.signatures)).rejects.toThrow();
		expect((await restarted.sync(user, device, undefined, peers)).to_device.events).toEqual([message(2)]);
		expect(await db.collection('matrix_device_inbox').countDocuments({ json: { $exists: true } })).toBe(1);
		expect(await db.collection('matrix_device_keys').countDocuments({ json: { $exists: true } })).toBe(0);
		await restarted.changed(user);
		expect(await restarted.revoke(user, second, device)).toBe(stream);
		expect((await restarted.devices(user)).stream_id).toBe(stream + 1);
	});

	it('finishes interrupted retirement on the next session sweep without republishing the device', async () => {
		await register();
		const queue = db.collection('matrix_control_inbox');
		await queue.insertOne({ userId: user, deviceId: second, json: 'undelivered' });
		const failure = spyOn(store.control, 'purge').mockRejectedValueOnce(new Error('interrupted cleanup'));
		try {
			await expect(store.retire(user, second)).rejects.toThrow('interrupted cleanup');
		} finally {
			failure.mockRestore();
		}
		expect(await store.status(user, second)).toBe('revoked');
		expect(await queue.countDocuments({})).toBe(1);
		const restarted = new E2EERepository(db);
		expect(await Array.fromAsync(restarted.registeredDevices())).toEqual([{ userId: user, deviceIds: [device] }]);
		expect(await queue.countDocuments({})).toBe(0);
		expect(await restarted.status(user, second)).toBe('revoked');
	});

	it('keeps a tombstone when pending approval, key uploads and duplicate revocations race', async () => {
		const { sibling } = await register();
		const otherStore = new E2EERepository(db);
		const pending = Promise.allSettled([
			store.signatures(user, device, sibling.signatures),
			store.upload(user, second, { device_keys: sibling.device_keys, ...inventory }),
			store.enqueue(user, second, 'racing', message(4)),
		]);
		const [first, retry] = await Promise.all([store.revoke(user, second, device), otherStore.revoke(user, second, device)]);
		await pending;
		expect(first).toBe(retry);
		expect(await otherStore.status(user, second)).toBe('revoked');
		expect((await store.devices(user)).devices.map(({ device_id }) => device_id)).toEqual([device]);
		expect(await store.claim(claimSecond)).toEqual({ one_time_keys: {} });
		expect(await db.collection('matrix_device_inbox').countDocuments({ json: { $exists: true } })).toBe(0);
		expect(await db.collection('matrix_device_keys').countDocuments({ json: { $exists: true } })).toBe(0);
	});

	it('allows another approved signer but no replacement root after the original signing device is revoked', async () => {
		const { primary, sibling } = await register();
		await store.signatures(user, device, sibling.signatures);
		await store.revoke(user, device, second);
		const third = primary.sibling('THIRD');
		await store.upload(user, 'THIRD', { device_keys: third.device_keys });
		expect((await store.manage(user)).primaryDeviceId).toBeUndefined();
		expect(await store.status(user, second)).toBe('active');
		expect(await store.status(user, 'THIRD')).toBe('pending');
		expect((await store.devices(user)).master_key).toEqual(primary.body.master_key);
		expect((await store.claim(claimSecond)).one_time_keys[user][second]).toEqual(inventory.one_time_keys);
		for await (const actor of [device, second, 'THIRD']) {
			await expect(store.signing(user, actor, primary.body)).rejects.toThrow();
		}
		await expect(store.revoke(user, second, second)).rejects.toThrow();
		await expect(store.signatures(user, device, third.signatures)).rejects.toThrow();
		await expect(store.signatures(user, 'THIRD', third.signatures)).rejects.toThrow();
		await expect(store.signatures(user, second, { [user]: { THIRD: third.device_keys } })).rejects.toThrow();
		await store.signatures(user, second, third.signatures);
		expect((await store.devices(user)).devices).toEqual([
			{ device_id: second, keys: sibling.merged },
			{ device_id: 'THIRD', keys: third.merged },
		]);
	});

	it('delivers every six-sender room share once across local batches and federated arrivals', async () => {
		const local = [user, '@two:rc.example.org', '@three:rc.example.org'];
		const senders = [...local, peer, '@two:hs.example.org', other];
		const inventory = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`${algorithm}:${i}`, signedKey(`key-${i}`)]));
		await Promise.all(
			local.map((userId) => store.upload(userId, device, { device_keys: { ...identity, user_id: userId }, one_time_keys: inventory })),
		);
		const shares = senders.map((sender, index) => ({ sender, index, targets: local.filter((id) => id !== sender) }));
		const claims = await Promise.all(
			shares.map(({ targets }) => store.claim({ one_time_keys: Object.fromEntries(targets.map((id) => [id, { [device]: algorithm }])) })),
		);
		for (const id of local) {
			const entries = claims.flatMap(({ one_time_keys }) => Object.entries(one_time_keys[id]?.[device] ?? {}));
			expect(entries).toHaveLength(5);
			expect(Object.fromEntries(entries)).toEqual(inventory);
		}

		const share = async (repo: E2EERepository, { sender, index, targets }: (typeof shares)[number]) => {
			const event = message(index, sender);
			if (local.includes(sender)) {
				return repo.enqueueBatch(
					sender,
					'share',
					targets.map((userId) => ({ userId, id: device, content: event.content })),
				);
			}
			await Promise.all(targets.map((id) => repo.enqueue(id, device, 'share', event)));
		};
		const writer = new MongoClient(process.env.MONGO_URL ?? 'mongodb://127.0.0.1:27017', { monitorCommands: true });
		let starts = 0;
		writer.on('commandStarted', ({ command }) => {
			if (command.startTransaction) starts++;
		});
		try {
			const repo = new E2EERepository(writer.db(db.databaseName));
			await Promise.all(shares.map((item) => share(repo, item)));
		} finally {
			await writer.close();
		}
		for await (const id of local) {
			const batch = await store.sync(id, device, undefined, senders);
			expect(batch.to_device.events).toHaveLength(5);
			for (const [index, sender] of senders.entries()) {
				if (sender !== id) expect(batch.to_device.events).toContainEqual(message(index, sender));
			}
			expect(batch.device_one_time_keys_count[algorithm]).toBe(0);
			await store.sync(id, device, batch.next_batch, senders);
		}
		await Promise.all(shares.map((item) => share(store, item)));
		for await (const id of local) expect((await store.sync(id, device, undefined, senders)).to_device.events).toEqual([]);
		// Three local batches and nine inbound envelopes must not restart each other's snapshots.
		expect(starts).toBe(12);
	});

	it('keeps waiting room shares in their original identity while an unrelated mailbox advances', async () => {
		const { primary } = await register();
		const reset = resetProof(primary.root, primary);
		await store.upload(other, device, { device_keys: { ...identity, user_id: other } });
		const writer = new MongoClient(process.env.MONGO_URL ?? 'mongodb://127.0.0.1:27017', { monitorCommands: true });
		const repo = new E2EERepository(writer.db(db.databaseName));
		const paused = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const observed = Promise.withResolvers<void>();
		// Hold a real admission after its directory read, before it can conflict with retirement.
		const inbox = Reflect.get(repo, 'inbox');
		const find = inbox.findOne.bind(inbox);
		const gate = spyOn(inbox, 'findOne').mockImplementationOnce(async (...args: unknown[]) => {
			paused.resolve();
			await release.promise;
			return find(...args);
		});
		try {
			const first = repo.enqueue(user, device, 'first', message(0));
			await paused.promise;
			expect(await repo.enqueue(other, device, 'independent', message(3))).toBe(true);
			let reads = 0;
			writer.on('commandSucceeded', ({ commandName, reply }) => {
				if (commandName !== 'find') return;
				const { cursor } = reply as { cursor: { ns: string } };
				if (cursor.ns === `${db.databaseName}.matrix_device_lists` && ++reads === 2) observed.resolve();
			});
			const single = repo.enqueue(user, device, 'next', message(1));
			const group = repo.enqueueBatch(
				peer,
				'batch',
				[user, other].map((userId) => ({ userId, id: device, content: message(2).content })),
			);
			await observed.promise;
			await store.resetIdentity(user, device, reset.body);
			release.resolve();
			expect(await first).toBe(false);
			expect(await single).toBe(false);
			expect(await group).toEqual([other]);
			expect((await store.sync(user, device, undefined, peers)).to_device.events).toEqual([]);
			expect((await store.sync(other, device, undefined, peers)).to_device.events).toEqual([message(3), message(2)]);
		} finally {
			release.resolve();
			gate.mockRestore();
			await writer.close();
		}
	});

	it('allows exactly one claim per key even after concurrent requests, re-upload and restart', async () => {
		const one_time_keys = { [`${algorithm}:n.1`]: signedKey('first'), [`${algorithm}:n.2`]: signedKey('second') };
		const body = { device_keys: identity, one_time_keys };
		expect(await store.upload(user, device, body)).toEqual({ one_time_key_counts: { [algorithm]: 2 } });
		const wrong = await store.claim({
			one_time_keys: { [peer]: { [device]: algorithm }, [user]: { OTHER: algorithm, [device]: 'other' } },
		});
		expect(wrong.one_time_keys[peer]?.[device]).toBeUndefined();
		expect(wrong.one_time_keys[user]?.OTHER).toBeUndefined();
		expect(wrong.one_time_keys[user]?.[device]).toBeUndefined();
		const claimed = await Promise.all(Array.from({ length: 10 }, async () => (await store.claim(claim)).one_time_keys[user]?.[device]));
		const entries = claimed.flatMap((keys) => Object.entries(keys ?? {}));
		expect(entries).toHaveLength(2);
		expect(Object.fromEntries(entries)).toEqual(one_time_keys);
		const restarted = new E2EERepository(db);
		await restarted.upload(user, device, body);
		expect((await restarted.claim(claim)).one_time_keys[user]?.[device]).toBeUndefined();
		expect((await restarted.sync(user, device, undefined, peers)).device_one_time_keys_count[algorithm]).toBe(0);
	});

	it('bounds retired mailbox and key receipts across device churn without dropping pending or replaying spent ids', async () => {
		const primary = crossSigning();
		await store.upload(user, device, { device_keys: primary.device_keys });
		await store.signing(user, device, primary.body);
		const inventory = { one_time_keys: { [`${algorithm}:shared`]: signedKey('shared') } };
		await store.upload(user, device, inventory);
		await store.enqueue(user, device, 'held', message(0, other));
		const keys = db.collection('matrix_device_keys');
		const inbox = db.collection('matrix_device_inbox');
		for await (const i of Array(12).keys()) {
			const id = `WEB.CHURN${i}`;
			const sibling = primary.sibling(id);
			await store.upload(user, id, { device_keys: sibling.device_keys, ...inventory });
			await store.signatures(user, device, sibling.signatures);
			await store.enqueue(user, id, 'delivered', message(i));
			const page = await store.sync(user, id, undefined, peers);
			expect(page.to_device.events).toEqual([message(i)]);
			await store.sync(user, id, page.next_batch, peers);
			const target = { one_time_keys: { [user]: { [id]: algorithm } } };
			expect((await store.claim(target)).one_time_keys[user][id]).toEqual(inventory.one_time_keys);
			store = new E2EERepository(db);
			await store.upload(user, id, inventory);
			expect((await store.claim(target)).one_time_keys).toEqual({});
			expect(await store.enqueue(user, id, 'delivered', message(i))).toBe(false);
			expect((await store.sync(user, id, page.next_batch, peers)).to_device.events).toEqual([]);
			expect(await store.retire(user, id)).toBe(true);
			expect(await store.retire(user, id)).toBe(false);
			await expect(store.upload(user, id, { device_keys: sibling.device_keys })).rejects.toThrow('Revoked Matrix device');
			expect(await keys.countDocuments()).toBe(1);
			expect(await inbox.countDocuments()).toBe(1);
		}
		expect((await store.sync(user, device, undefined, [other])).to_device.events).toEqual([message(0, other)]);
		expect((await store.claim(claim)).one_time_keys[user][device]).toEqual(inventory.one_time_keys);
	});

	it('discards consumed receipts for the reset epoch only, including after a repeated cleanup', async () => {
		const { primary } = await register();
		const consume = async () => {
			await store.upload(user, device, { one_time_keys: { [`${algorithm}:epoch`]: signedKey('epoch') } });
			expect((await store.claim(claim)).one_time_keys[user][device]).toEqual({ [`${algorithm}:epoch`]: signedKey('epoch') });
			await store.enqueue(user, device, 'epoch', message(1));
			const page = await store.sync(user, device, undefined, peers);
			expect(page.to_device.events).toEqual([message(1)]);
			await store.sync(user, device, page.next_batch, peers);
		};
		await consume();
		await store.control.enqueue({
			sender: user,
			actorId: device,
			userId: user,
			deviceId: second,
			txnId: 'old',
			type: 'm.key.verification.request',
			content: {},
		});
		const reset = resetProof(primary.root, primary);
		await store.resetIdentity(user, device, reset.body);
		await consume();
		store = new E2EERepository(db);
		await store.resetIdentity(user, device, reset.body);
		expect(await db.collection('matrix_device_keys').countDocuments()).toBe(1);
		expect(await db.collection('matrix_device_inbox').countDocuments()).toBe(1);
		expect(await db.collection('matrix_control_sequences').countDocuments()).toBe(0);
		expect(await store.enqueue(user, device, 'epoch', message(2))).toBe(false);
		await store.upload(user, device, { one_time_keys: { [`${algorithm}:epoch`]: signedKey('epoch') } });
		expect((await store.claim(claim)).one_time_keys).toEqual({});
	});

	it('reports independent live counts and unused fallback algorithms on mailbox resume', async () => {
		await store.upload(user, device, {
			device_keys: identity,
			one_time_keys: { 'alternate:first': signedKey('one'), 'alternate:second': signedKey('two') },
			fallback_keys: { 'alternate:f': signedKey('alternate'), [`${algorithm}:f`]: signedKey('fallback') },
		});
		const first = await store.sync(user, device);
		expect(first.device_one_time_keys_count).toEqual({ [algorithm]: 0, alternate: 2 });
		expect(first.device_unused_fallback_key_types.sort()).toEqual(['alternate', algorithm]);
		await store.claim(claim);
		await store.claim({ one_time_keys: { [user]: { [device]: 'alternate' } } });
		const next = await store.sync(user, device, first.next_batch);
		expect(next.device_one_time_keys_count).toEqual({ [algorithm]: 0, alternate: 1 });
		expect(next.device_unused_fallback_key_types).toEqual(['alternate']);
	});

	it('prefers one-time keys, then reuses fallback until rotation without reviving an old upload', async () => {
		const fallback_keys = { [`${algorithm}:f1`]: { ...signedKey('fallback'), fallback: true } };
		const one_time_keys = { [`${algorithm}:o`]: signedKey('once') };
		await store.upload(user, device, { device_keys: identity, one_time_keys, fallback_keys });
		expect((await store.claim(claim)).one_time_keys[user][device]).toEqual(one_time_keys);
		expect((await store.sync(user, device)).device_unused_fallback_key_types).toEqual([algorithm]);
		expect((await store.claim(claim)).one_time_keys[user][device]).toEqual(fallback_keys);
		await store.upload(user, device, { fallback_keys });
		expect((await store.sync(user, device)).device_unused_fallback_key_types).toEqual([]);
		expect((await store.claim(claim)).one_time_keys[user][device]).toEqual(fallback_keys);
		const next = { [`${algorithm}:f2`]: { ...signedKey('replacement'), fallback: true } };
		await store.upload(user, device, { fallback_keys: next });
		await store.upload(user, device, { fallback_keys });
		expect((await store.sync(user, device)).device_unused_fallback_key_types).toEqual([algorithm]);
		expect((await store.claim(claim)).one_time_keys[user][device]).toEqual(next);
	});

	it('redelivers an unacknowledged ordered batch after restart; retries cannot delete later events or resurrect acknowledged ones', async () => {
		await store.upload(user, device, { device_keys: identity });
		await Promise.all(Array.from({ length: 4 }, () => store.enqueue(user, device, '1', message(1))));
		await store.enqueue(user, device, '2', message(2));
		const first = await store.sync(user, device, undefined, peers);
		expect(first.to_device.events).toEqual([message(1), message(2)]);
		const restarted = new E2EERepository(db);
		expect((await restarted.sync(user, device, undefined, peers)).to_device.events).toEqual(first.to_device.events);
		await restarted.enqueue(user, device, '3', message(3));
		const second = await restarted.sync(user, device, first.next_batch, peers);
		expect(second.to_device.events).toEqual([message(3)]);
		await restarted.enqueue(user, device, '1', message(1));
		expect((await restarted.sync(user, device, first.next_batch, peers)).to_device.events).toEqual([message(3)]);
		expect((await restarted.sync(user, device, second.next_batch, peers)).to_device.events).toEqual([]);
	});

	it('isolates identical message ids by sender, recipient and device and rejects foreign or forged acknowledgements', async () => {
		const { sibling } = await register();
		await store.signatures(user, device, sibling.signatures);
		await store.upload(other, device, { device_keys: { ...identity, user_id: other } });
		await store.enqueue(user, device, 'same', message(1));
		await store.enqueue(user, device, 'same', message(2, other));
		await store.enqueue(user, second, 'same', message(3));
		await store.enqueue(other, device, 'same', message(4));
		const first = await store.sync(user, device, undefined, peers);
		expect(first.to_device.events).toEqual([message(1)]);
		await expect(store.sync(user, second, first.next_batch, peers)).rejects.toThrow();
		await expect(store.sync(other, device, first.next_batch, peers)).rejects.toThrow();
		await expect(store.sync(user, device, `${first.next_batch}x`, peers)).rejects.toMatchObject({ code: 'M_INVALID_PARAM' });
		await expect(store.sync(user, device, `${first.next_batch.slice(0, -1)}é`, peers)).rejects.toMatchObject({ code: 'M_INVALID_PARAM' });
		expect((await store.sync(user, device, first.next_batch, [user, other])).to_device.events).toEqual([message(2, other)]);
		expect((await store.sync(user, second, undefined, peers)).to_device.events).toEqual([message(3)]);
		expect((await store.sync(other, device, undefined, [other, peer])).to_device.events).toEqual([message(4)]);
	});

	it('storage contention avoids restarting room admission when unrelated keys arrive after its snapshot', async () => {
		await store.upload(user, device, { device_keys: identity });
		await store.upload(other, device, { device_keys: { ...identity, user_id: other } });
		await store.enqueue(other, device, 'before', message(1));
		let attempts = 0;
		const ids = [user, other];
		const admitted = await client.withSession((session) =>
			session.withTransaction(
				async () => {
					await store.streams(ids, session);
					if (++attempts === 1) {
						await store.enqueue(other, device, 'during', message(2));
						await store.upload(other, device, { one_time_keys: { [`${algorithm}:fresh`]: signedKey('fresh') } });
					}
					return store.fenceSend(session, user, device, ids);
				},
				{ readConcern: { level: 'snapshot' } },
			),
		);
		expect(admitted).toEqual(await store.streams(ids));
		const synced = await store.sync(other, device, undefined, peers);
		expect(synced.to_device.events).toEqual([message(1), message(2)]);
		expect(synced.device_one_time_keys_count[algorithm]).toBe(1);
		expect(attempts).toBe(1);
	});

	it('excludes a retiring device without losing another recipient in the same encrypted share', async () => {
		const worker = new E2EERepository(db);
		const targets = [user, other].map((userId) => ({ userId, id: device, content: { userId } }));
		await store.upload(user, device, { device_keys: identity });
		await store.upload(other, device, { device_keys: { ...identity, user_id: other } });
		await store.enqueue(user, device, 'initial', message(0));
		const writes = Array.from({ length: 4 }, (_, i) => store.enqueueBatch(peer, `share-${i}`, targets));
		expect(await worker.retire(user, device)).toBe(true);
		await Promise.all(writes);
		await expect(store.sync(user, device)).rejects.toThrow('Inactive Matrix device');
		expect(await store.enqueueBatch(peer, 'share-1', targets)).toEqual([]);
		const remaining = await store.sync(other, device, undefined, [other, peer]);
		expect(remaining.to_device.events).toEqual(Array(4).fill({ sender: peer, type: 'm.room.encrypted', content: { userId: other } }));
		expect(await db.collection('matrix_device_mailboxes').countDocuments()).toBe(1);
		expect(await db.collection('matrix_device_inbox').countDocuments()).toBe(4);
	});

	it('storage contention never leaves a late delivery after concurrent retirement of fresh and established mailboxes', async () => {
		const worker = new E2EERepository(db);
		const raceRetirement = async (owner: string) => {
			await store.upload(owner, device, { device_keys: { ...identity, user_id: owner } });
			if (owner === other) await store.enqueue(owner, device, 'initial', message(0));
			const incoming = Array.from({ length: 8 }, (_, i) => store.enqueue(owner, device, `racing-${i}`, message(i)));
			expect(await worker.retire(owner, device)).toBe(true);
			await Promise.all(incoming);
			expect(await store.enqueue(owner, device, 'after', message(9))).toBe(false);
			await expect(store.sync(owner, device)).rejects.toThrow('Inactive Matrix device');
			expect(await db.collection('matrix_device_mailboxes').countDocuments()).toBe(0);
			expect(await db.collection('matrix_device_inbox').countDocuments()).toBe(0);
		};
		await raceRetirement(user);
		await raceRetirement(other);
	});

	it('fences the sender and every peer against directory changes after the admission snapshot', async () => {
		await register();
		const ids = [peer, user, other];
		await store.changed(peer, 10);
		const admit = (change: () => Promise<unknown>) =>
			client.withSession((session) => {
				let first = true;
				return session.withTransaction(
					async () => {
						await db.collection('matrix_device_lists').findOne({}, { session });
						if (first) {
							first = false;
							await change();
						}
						return store.fenceSend(session, user, device, ids);
					},
					{ readConcern: { level: 'snapshot' } },
				);
			});
		const streams = await admit(() => store.changed(peer, 11, [10]));
		expect(streams).toEqual(await store.streams(ids));
		expect(streams[peer].remote).toBe(11);
		expect(streams[other]).toEqual({ stream: 0 });
		await expect(admit(() => store.retire(user, device))).rejects.toThrow('Inactive Matrix device');
	});

	it('tracks device updates per peer and cursor; repeated remote versions do not re-trigger changes', async () => {
		const start = await store.sync(user, device, undefined, peers);
		await store.changed(other, 2);
		await store.changed(peer, 10);
		const update = await store.sync(user, device, start.next_batch, peers);
		expect(update.device_lists.changed).toEqual([peer]);
		await store.changed(peer, 10);
		expect((await store.sync(user, device, update.next_batch, peers)).device_lists.changed).toEqual([]);
		await store.changed(peer, 11);
		const latest = await store.sync(user, device, update.next_batch, peers);
		expect(latest.device_lists.changed).toEqual([peer]);
		await store.changed(peer, 1);
		expect((await store.sync(user, device, latest.next_batch, peers)).device_lists.changed).toEqual([]);
		expect((await store.sync(user, device, update.next_batch, [user])).device_lists.left).toEqual([peer]);
	});

	it('persists remote gaps until a fresh snapshot and rejects stale snapshots, duplicates and late updates', async () => {
		const restarted = new E2EERepository(db);
		const remote = async () => (await restarted.streams(peers))[peer];
		expect(await remote()).toEqual({ stream: 0 });
		await store.changed(peer, 10, []);
		expect(await remote()).toEqual({ stream: 1, remote: 10, gap: true });
		expect(await store.reconciled(peer, 10, 'first', await remote())).toMatchObject({ applied: true, revision: { stream: 1 } });
		await store.changed(peer, 13, [10]);
		expect(await remote()).toMatchObject({ stream: 2, remote: 13, gap: false });
		await store.changed(peer, 15, [14]);
		await store.changed(peer, 16, [15]);
		await store.changed(peer, 14, [13]);
		await store.changed(peer, 16, []);
		await expect(store.reconciled(peer, 15, 'stale', await remote())).rejects.toThrow('stale Matrix key response');
		expect(await remote()).toMatchObject({ stream: 4, remote: 16, gap: true });
		expect(await store.reconciled(peer, 19, 'later', await remote())).toMatchObject({ applied: true, revision: { stream: 5 } });
		await store.changed(peer, 18, [17]);
		expect(await remote()).toEqual({ stream: 5, remote: 19, gap: false, snapshot: 'later' });
		expect(await store.pending()).toEqual([]);
	});

	it('orders same-stream snapshots across workers and never lets a delayed read undo a revocation or signing update', async () => {
		const worker = new E2EERepository(db);
		await store.initializeSnapshots([{ id: peer, remote: 7, snapshot: 'both' }]);
		const initial = (await worker.streams(peers))[peer];
		const before = await store.sync(user, device, undefined, peers);
		const removal = await worker.reconciled(peer, 7, 'only-phone', initial);
		expect(removal).toMatchObject({ applied: true, revision: { stream: 2 } });
		expect((await store.reconciled(peer, 7, 'both', initial)).applied).toBe(false);
		expect(await worker.reconciled(peer, 7, 'only-phone', removal.revision)).toMatchObject({ applied: true, revision: { stream: 2 } });
		const update = await store.sync(user, device, before.next_batch, peers);
		expect(update.device_lists.changed).toEqual([peer]);
		await worker.signingChanged(peer, 'new-master');
		expect((await store.reconciled(peer, 7, 'only-phone', removal.revision)).applied).toBe(false);
		await expect(store.reconciled(peer, 6, 'both', (await worker.streams(peers))[peer])).rejects.toThrow('stale Matrix key response');
		const latest = await worker.streams(peers);
		expect(latest[peer]).toMatchObject({ stream: 3, remote: 7 });
	});

	it('orders EDUs by the global cursor while only actual user changes wake sync and fence a delayed lookup', async () => {
		await store.initializeSnapshots([{ id: peer, remote: 7, snapshot: 'verified' }]);
		const before = await store.sync(user, device, undefined, peers);
		const observed = await store.reconciled(peer, 15, 'verified', (await store.streams(peers))[peer]);
		expect(observed.applied).toBe(true);
		expect(await store.changed(peer, 12, [7])).toBe(false);
		expect((await store.sync(user, device, before.next_batch, peers)).device_lists.changed).toEqual([]);
		expect(await store.changed(peer, 18, [17])).toBe(true);
		expect((await store.reconciled(peer, 19, 'verified', observed.revision)).applied).toBe(false);
		const pending = (await store.streams(peers))[peer];
		expect(pending).toEqual({ stream: 2, remote: 18, gap: true });
		expect((await store.sync(user, device, before.next_batch, peers)).device_lists.changed).toEqual([peer]);
		await expect(store.reconciled(peer, 17, 'verified', pending)).rejects.toThrow('stale Matrix key response');
		expect((await store.reconciled(peer, 18, 'verified', pending)).revision).toEqual({
			stream: 2,
			remote: 18,
			snapshot: 'verified',
			gap: false,
		});
	});

	it('updates sync and persisted revisions once per new remote signing key digest without clearing gaps', async () => {
		await store.changed(peer, 5, []);
		const cursor = await store.sync(user, device, undefined, peers);
		const restarted = new E2EERepository(db);
		await Promise.all([store.signingChanged(peer, 'first'), restarted.signingChanged(peer, 'first')]);
		const update = await restarted.sync(user, device, cursor.next_batch, peers);
		expect(update.device_lists.changed).toEqual([peer]);
		await restarted.signingChanged(peer, 'first');
		expect((await store.sync(user, device, update.next_batch, peers)).device_lists.changed).toEqual([]);
		await store.signingChanged(peer, 'replacement');
		expect((await restarted.streams(peers))[peer]).toEqual({ stream: 3, remote: 5, gap: true });
		expect(await store.pending()).toEqual([]);
	});
});
