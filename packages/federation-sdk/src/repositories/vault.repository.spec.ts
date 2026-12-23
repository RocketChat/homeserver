import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { computeHashString, encodeCanonicalJson, toUnpaddedBase64 } from '@rocket.chat/federation-crypto';
import { MongoClient } from 'mongodb';
import nacl from 'tweetnacl';

import { E2EERepository } from './e2ee.repository';

const alice = '@alice:rc.example.org';
const bob = '@bob:rc.example.org';
const first = 'WEB.1';
const second = 'WEB.2';
const newVersion = () => randomBytes(16).toString('hex');
const room = '!room:rc.example.org';
const version = randomBytes(16).toString('hex');
const bytes = (size: number) => toUnpaddedBase64(randomBytes(size));
const sessionId = bytes(32);
const sign = (key: nacl.SignKeyPair, payload: object) =>
	toUnpaddedBase64(nacl.sign.detached(Buffer.from(encodeCanonicalJson(payload)), key.secretKey));

async function register(store: E2EERepository, userId: string) {
	const primary = nacl.sign.keyPair();
	const keys = { [`ed25519:${first}`]: toUnpaddedBase64(primary.publicKey), [`curve25519:${first}`]: bytes(32) };
	const payload = { user_id: userId, device_id: first, keys };
	const device_keys = { ...payload, signatures: { [userId]: { [`ed25519:${first}`]: sign(primary, payload) } } };
	await store.upload(userId, first, { device_keys });
	const identity = () => {
		const master = nacl.sign.keyPair();
		const root = toUnpaddedBase64(master.publicKey);
		const rootId = `ed25519:${root}`;
		const self = nacl.sign.keyPair();
		const selfKey = toUnpaddedBase64(self.publicKey);
		const masterKey = { user_id: userId, usage: ['master'], keys: { [rootId]: root } };
		const child = (usage: string, key: string) => {
			const data = { user_id: userId, usage: [usage], keys: { [`ed25519:${key}`]: key } };
			return { ...data, signatures: { [userId]: { [rootId]: sign(master, data) } } };
		};
		const signing = {
			master_key: { ...masterKey, signatures: { [userId]: { [`ed25519:${first}`]: sign(primary, masterKey) } } },
			self_signing_key: child('self_signing', selfKey),
			user_signing_key: child('user_signing', toUnpaddedBase64(nacl.sign.keyPair().publicKey)),
		};
		const signed = { ...payload, signatures: { [userId]: { [`ed25519:${selfKey}`]: sign(self, payload) } } };
		return { master, root, rootId, self, selfKey, signing, signatures: { [userId]: { [first]: signed } } };
	};
	let current = identity();
	await store.signing(userId, first, current.signing);
	return {
		resetBody() {
			const previousMaster = current.root;
			current = identity();
			const { signing, signatures } = current;
			return { previousMaster, signing, signatures };
		},
		dehydrated(previous_device_id: string | null = null, next_batch?: string) {
			const signer = nacl.sign.keyPair();
			const device_id = bytes(32);
			const keyId = `ed25519:${device_id}`;
			const signed = (fallback: boolean) => {
				const payload = { key: bytes(32), ...(fallback && { fallback: true }) };
				return { ...payload, signatures: { [userId]: { [keyId]: sign(signer, payload) } } };
			};
			const identity = {
				user_id: userId,
				dehydrated: true,
				device_id,
				algorithms: ['m.olm.v1.curve25519-aes-sha2', 'm.megolm.v1.aes-sha2'],
				keys: { [keyId]: toUnpaddedBase64(signer.publicKey), [`curve25519:${device_id}`]: device_id },
			};
			const owner = `ed25519:${current.selfKey}`;
			const signatures = { [userId]: { [owner]: sign(current.self, identity), [keyId]: sign(signer, identity) } };
			return {
				previous_device_id,
				next_batch,
				backup_version: version,
				device_id,
				device_data: { algorithm: 'org.matrix.msc3814.v2', device_pickle: bytes(1700), nonce: bytes(12) },
				device_keys: { ...identity, signatures },
				one_time_keys: { 'signed_curve25519:A': signed(false) },
				fallback_keys: { 'signed_curve25519:A': signed(true) },
			};
		},
		async approveSibling() {
			const sibling = nacl.sign.keyPair();
			const id = `ed25519:${second}`;
			const keys = { [id]: toUnpaddedBase64(sibling.publicKey), [`curve25519:${second}`]: bytes(32) };
			const payload = { user_id: userId, device_id: second, keys };
			const device_keys = { ...payload, signatures: { [userId]: { [id]: sign(sibling, payload) } } };
			await store.upload(userId, second, { device_keys });
			const signed = { ...payload, signatures: { [userId]: { [`ed25519:${current.selfKey}`]: sign(current.self, payload) } } };
			await store.signatures(userId, first, { [userId]: { [second]: signed } });
			return () => this.setup(newVersion(), second, sibling);
		},
		setup(backupVersion = version, deviceId = first, signer = primary) {
			const { master, rootId } = current;
			const key = randomBytes(16).toString('hex');
			const encrypted = () => ({ encrypted: { [key]: { iv: bytes(16), ciphertext: bytes(43), mac: bytes(32) } } });
			const data = { public_key: bytes(32) };
			const signatures = { [userId]: { [rootId]: sign(master, data), [`ed25519:${deviceId}`]: sign(signer, data) } };
			return {
				accountData: {
					'm.secret_storage.default_key': { key },
					[`m.secret_storage.key.${key}`]: { algorithm: 'm.secret_storage.v1.aes-hmac-sha2', iv: bytes(16), mac: bytes(32) },
					'm.cross_signing.master': encrypted(),
					'm.cross_signing.self_signing': encrypted(),
					'm.cross_signing.user_signing': encrypted(),
					'm.megolm_backup.v1': encrypted(),
				},
				backup: { version: backupVersion, algorithm: 'm.megolm_backup.v1.curve25519-aes-sha2', auth_data: { ...data, signatures } },
			};
		},
	};
}

const session = (index = 5, forwarded = 1, verified = true) => ({
	first_message_index: index,
	forwarded_count: forwarded,
	is_verified: verified,
	session_data: { ciphertext: bytes(384), ephemeral: bytes(32), mac: bytes(8), proof: { iv: bytes(12), ciphertext: bytes(40) } },
});
const rooms = (data: unknown, id = sessionId) => ({ [room]: { sessions: { [id]: data } } });

describe.skipIf(!process.env.RUN_MONGO_TESTS)('Matrix encrypted recovery vault', () => {
	const client = new MongoClient(process.env.MONGO_URL ?? 'mongodb://127.0.0.1:27017', {
		serverSelectionTimeoutMS: 3000,
		monitorCommands: true,
	});
	const db = client.db(`vault_${randomUUID()}`);
	const peer = new MongoClient(process.env.MONGO_URL ?? 'mongodb://127.0.0.1:27017', { serverSelectionTimeoutMS: 3000 });
	const peerStore = () => new E2EERepository(peer.db(db.databaseName));
	let store: E2EERepository;
	const request = (op: string, body: Record<string, unknown>, userId = alice) => store.vault.client(userId, first, op, body);
	const backup = (data: unknown) => request('backupKeys', { version, rooms: rooms(data) });
	const begin = async (replacement: object) => {
		const { etag } = await request('backupStatus', { version });
		return request('beginRotation', { previousVersion: version, previousEtag: etag, ...replacement });
	};
	const stage = (version: string, data: unknown, id = sessionId) => request('stageKeys', { version, rooms: rooms(data, id) });
	beforeAll(async () => {
		await Promise.all([client.connect(), peer.connect()]);
	});
	beforeEach(async () => {
		await db.dropDatabase();
		store = new E2EERepository(db);
	});
	afterAll(async () => {
		try {
			await db.dropDatabase();
		} finally {
			await Promise.all([client.close(), peer.close()]);
		}
	});

	it('dehydrated recipients are public and claimable but cannot own sessions; logout preserves the mailbox', async () => {
		const account = await register(store, alice);
		await request('setupRecovery', account.setup());
		await account.approveSibling();
		const offline = account.dehydrated();
		const { device_id, device_data } = offline;
		expect(await store.readDehydratedDevice(alice, first)).toEqual({});
		expect(await request('putDehydratedDevice', offline)).toEqual({ device_id });
		expect(await store.status(alice, device_id)).toBe('dehydrated');
		expect((await store.manage(alice, first)).devices.map(({ deviceId }) => deviceId)).toEqual([first, second]);
		expect((await store.query({ device_keys: { [alice]: [] } })).device_keys[alice][device_id]).toEqual(offline.device_keys);
		expect((await store.devices(alice)).devices.find((entry) => entry.device_id === device_id)?.keys).toEqual(offline.device_keys);
		const claim = { one_time_keys: { [alice]: { [device_id]: 'signed_curve25519' } } };
		expect((await store.claim(claim)).one_time_keys[alice][device_id]).toEqual(offline.one_time_keys);
		expect((await store.claim(claim)).one_time_keys[alice][device_id]).toEqual(offline.fallback_keys);
		await expect(store.sync(alice, device_id)).rejects.toThrow();
		await expect(store.upload(alice, device_id, offline)).rejects.toThrow();
		await expect(store.vault.client(alice, device_id, 'backupStatus', { version })).rejects.toThrow();
		await expect(store.readDehydratedDevice(alice, device_id)).rejects.toThrow();
		await expect(store.readDehydratedDevice(bob, first, { device_id })).rejects.toThrow();
		await store.retire(alice, first);
		await expect(store.readDehydratedDevice(alice, first)).rejects.toThrow();
		expect(await store.readDehydratedDevice(alice, second)).toEqual({ device_id, device_data });
		await store.retire(alice, second);
		const registered = await store.registeredDevices(alice).next();
		expect(registered.value).toEqual({ userId: alice, deviceIds: [], dehydratedDeviceId: device_id });
		expect((await store.devices(alice)).devices.map((d) => d.device_id)).toEqual([device_id]);
	});

	it('dehydrated mailbox replay is non-destructive; late deliveries block CAS and only one concurrent replacement wins', async () => {
		const account = await register(store, alice);
		await request('setupRecovery', account.setup());
		const initial = account.dehydrated();
		await request('putDehydratedDevice', initial);
		const id = initial.device_id;
		const read = (next_batch?: string) => store.readDehydratedDevice(alice, first, { device_id: id, next_batch });
		const event = { type: 'm.room.encrypted', sender: bob, content: { opaque: 'first' } };
		await store.enqueue(alice, id, 'one', event);
		const page = await read();
		expect(page.events).toEqual([event]);
		expect(await read()).toEqual(page);
		const tail = await read(page.next_batch as string);
		expect(tail.events).toEqual([]);
		await expect(read(`${tail.next_batch}x`)).rejects.toThrow();
		await expect(store.readDehydratedDevice(alice, first, { device_id: bytes(32) })).rejects.toThrow();
		const late = { ...event, content: { opaque: 'late' } };
		await peerStore().enqueueBatch(bob, 'two', [{ id, userId: alice, content: late.content }]);
		await expect(request('putDehydratedDevice', account.dehydrated(id, tail.next_batch as string))).rejects.toThrow('Stale');
		await expect(request('putDehydratedDevice', account.dehydrated(id))).rejects.toThrow();
		expect((await read()).events).toEqual([event, late]);
		const final = await read(tail.next_batch as string);
		expect(final.events).toEqual([late]);
		const next = (await read(final.next_batch as string)).next_batch as string;
		const attempts = await Promise.allSettled(
			[store, peerStore()].map((repo) => repo.vault.client(alice, first, 'putDehydratedDevice', account.dehydrated(id, next))),
		);
		expect(attempts.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
		await expect(read()).rejects.toThrow();
		expect(await db.collection('matrix_device_inbox').countDocuments()).toBe(0);
		expect(await store.status(alice, id)).toBe('revoked');
	});

	it('dehydrated pages preserve order across restart and do not let a second login skip unprocessed keys', async () => {
		const account = await register(store, alice);
		await request('setupRecovery', account.setup());
		await account.approveSibling();
		const initial = account.dehydrated();
		const { device_id } = initial;
		await request('putDehydratedDevice', initial);
		const events = Array.from({ length: 101 }, (_, index) => ({ sender: bob, type: 'm.room.encrypted', content: { index } }));
		for await (const event of events) await store.enqueue(alice, device_id, String(event.content.index), event);
		const firstPage = await store.readDehydratedDevice(alice, first, { device_id });
		expect(firstPage.events).toEqual(events.slice(0, 100));
		const replacement = account.dehydrated(device_id, firstPage.next_batch as string);
		await expect(request('putDehydratedDevice', replacement)).rejects.toThrow('Stale');
		const worker = peerStore();
		const after = { device_id, next_batch: firstPage.next_batch };
		await expect(worker.readDehydratedDevice(alice, second, after)).rejects.toThrow();
		const lastPage = await worker.readDehydratedDevice(alice, first, after);
		expect(lastPage.events).toEqual(events.slice(100));
		const terminal = await worker.readDehydratedDevice(alice, first, { device_id, next_batch: lastPage.next_batch });
		expect(terminal.events).toEqual([]);
		const complete = { ...replacement, next_batch: terminal.next_batch };
		await expect(worker.vault.client(alice, second, 'putDehydratedDevice', complete)).rejects.toThrow();
		expect(await worker.vault.client(alice, first, 'putDehydratedDevice', complete)).toEqual({ device_id: replacement.device_id });
		await expect(
			worker.readDehydratedDevice(alice, first, { device_id: replacement.device_id, next_batch: terminal.next_batch }),
		).rejects.toThrow();
	});

	it('dehydrated device validation rejects altered signed material, stale versions and cleartext before publication', async () => {
		const account = await register(store, alice);
		await request('setupRecovery', account.setup());
		const good = account.dehydrated();
		const once = good.one_time_keys['signed_curve25519:A'];
		const fallback = good.fallback_keys['signed_curve25519:A'];
		for await (const change of [
			{ device_keys: { ...good.device_keys, user_id: bob } },
			{ device_keys: { ...good.device_keys, signatures: {} } },
			{ device_data: { ...good.device_data, key: bytes(32) } },
			{ device_data: { ...good.device_data, nonce: 'not encrypted' } },
			{ one_time_keys: { 'signed_curve25519:A': { ...once, key: bytes(32) } } },
			{ fallback_keys: { 'signed_curve25519:A': { ...fallback, key: bytes(32) } } },
			{ backup_version: newVersion() },
			{ private_key: bytes(32) },
		])
			await expect(request('putDehydratedDevice', { ...good, ...change })).rejects.toThrow();
		expect(await store.readDehydratedDevice(alice, first)).toEqual({});
		expect(await db.collection('matrix_device_keys').countDocuments()).toBe(0);
	});

	it('dehydrated key and recovery rotate atomically; revocation and reset remove all device material', async () => {
		const account = await register(store, alice);
		const sealed = (v: string) => {
			const data = account.setup(v);
			data.accountData['org.matrix.msc3814'] = data.accountData['m.megolm_backup.v1'];
			return data;
		};
		await request('setupRecovery', sealed(version));
		const { device_id } = await request('putDehydratedDevice', account.dehydrated());
		const { next_batch } = await store.readDehydratedDevice(alice, first, { device_id });
		const replacement = sealed(newVersion());
		await expect(begin(account.setup(newVersion()))).rejects.toThrow();
		await begin(replacement);
		const commit = { version: replacement.backup.version, etag: '0', count: 0 };
		const upload = account.dehydrated(device_id as string, next_batch as string);
		await expect(request('commitRotation', { ...commit, dehydrated_device: { ...upload, next_batch: 'invalid' } })).rejects.toThrow();
		expect(await store.vault.version(alice)).toBe(version);
		expect((await store.readDehydratedDevice(alice, first)).device_id).toBe(device_id);
		await request('commitRotation', { ...commit, dehydrated_device: upload });
		await request('commitRotation', { ...commit, dehydrated_device: upload });
		expect(await store.vault.version(alice)).toBe(commit.version);
		expect((await store.readDehydratedDevice(alice, first)).device_id).toBe(upload.device_id);
		await store.revoke(alice, upload.device_id, first);
		expect(await store.readDehydratedDevice(alice, first)).toEqual({});
		const last = { ...account.dehydrated(), backup_version: commit.version };
		await request('putDehydratedDevice', last);
		await store.enqueue(alice, last.device_id, 'one', { sender: bob, type: 'm.room.encrypted', content: {} });
		await store.resetIdentity(alice, first, account.resetBody());
		expect(await store.readDehydratedDevice(alice, first)).toEqual({});
		expect(await store.status(alice, last.device_id)).toBe('revoked');
		await expect(request('putDehydratedDevice', last)).rejects.toThrow();
		for await (const name of ['matrix_device_keys', 'matrix_device_inbox', 'matrix_device_mailboxes']) {
			expect(await db.collection(name).countDocuments()).toBe(0);
		}
	});

	it('storage policy rejects entire excess batches, preserves earlier history and budgets cancelled generation IDs', async () => {
		const account = await register(store, alice);
		await request('setupRecovery', account.setup());
		const limits = { BACKUP_SESSIONS: 1, BACKUP_GENERATIONS: 3 };
		store = new E2EERepository(db, limits);
		const firstCopy = session(8);
		const excess = { [room]: { sessions: { [sessionId]: firstCopy, [bytes(32)]: session() } } };
		await expect(request('backupKeys', { version, rooms: excess })).rejects.toThrow('capacity');
		expect(await request('restoreKeys', { version })).toEqual({ rooms: {} });
		await backup(firstCopy);
		const earlier = session(1, 0, false);
		const live = await backup(earlier);
		const cancelled = account.setup(newVersion());
		await begin(cancelled);
		await request('cancelRotation', { version: cancelled.backup.version });
		const replacement = account.setup(newVersion());
		await begin(replacement);
		store = new E2EERepository(peer.db(db.databaseName), limits);
		await begin(replacement);
		await expect(begin(cancelled)).rejects.toThrow('Stale');
		await expect(begin(account.setup(newVersion()))).rejects.toThrow('capacity');
		const next = replacement.backup.version;
		await expect(request('stageKeys', { version: next, rooms: excess })).rejects.toThrow('capacity');
		expect(await backup(firstCopy)).toEqual(live);
		await stage(next, firstCopy);
		const receipt = await stage(next, earlier);
		await request('commitRotation', { version: next, ...receipt });
		store = new E2EERepository(db, { BACKUP_GENERATIONS: 1, BACKUP_SESSIONS: 1 });
		await request('commitRotation', { version: next, ...receipt });
		expect(await request('restoreKeys', { version: next })).toEqual({ rooms: rooms(firstCopy), earlier: rooms(earlier) });
		expect(await db.collection('matrix_backup_sessions').countDocuments()).toBe(1);
	});

	it('storage policy preserves history and strict improvements when an existing backup exceeds a lowered quota', async () => {
		const account = await register(store, alice);
		await request('setupRecovery', account.setup());
		const other = bytes(32);
		const otherCopy = session(2);
		await request('backupKeys', { version, rooms: { [room]: { sessions: { [sessionId]: session(9), [other]: otherCopy } } } });
		store = new E2EERepository(peer.db(db.databaseName), { BACKUP_SESSIONS: 1 });
		const improved = session(1);
		await backup(improved);
		await expect(request('backupKeys', { version, rooms: rooms(session(), bytes(32)) })).rejects.toThrow('capacity');
		expect(await request('restoreKeys', { version })).toEqual({
			rooms: { [room]: { sessions: { [sessionId]: improved, [other]: otherCopy } } },
		});
	});

	it('installs exactly one complete setup concurrently, survives restart and accepts only exact retries', async () => {
		const account = await register(store, alice);
		expect(await store.vault.version(alice)).toBeUndefined();
		expect(await request('getRecovery', {})).toEqual({});
		const candidates = [account.setup(), account.setup()];
		const attempts = await Promise.allSettled(candidates.map((data) => request('setupRecovery', data)));
		expect(attempts.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
		store = new E2EERepository(db);
		const installed = candidates[attempts.findIndex(({ status }) => status === 'fulfilled')];
		expect(await request('getRecovery', {})).toEqual(installed);
		expect(await request('setupRecovery', installed)).toEqual({});
		expect(await store.vault.version(alice)).toBe(version);
		expect(await store.vault.version(bob)).toBeUndefined();
		expect(await request('getRecovery', {}, bob)).toEqual({});
		await expect(request('getRecovery', { userId: alice }, bob)).rejects.toThrow();
		await expect(request('setupRecovery', installed, bob)).rejects.toThrow();
		await expect(request('resetRecovery', {})).rejects.toThrow();
	});

	it('requires a valid signature by this account’s pinned master and exact ciphertext-only SSSS records', async () => {
		const account = await register(store, alice);
		const setup = account.setup();
		const { backup, accountData } = setup;
		const { key } = accountData['m.secret_storage.default_key'];
		const sealed = accountData['m.cross_signing.master'].encrypted[key];
		const altered = (fields: object) => ({ ...setup, accountData: { ...accountData, ...fields } });
		const auth = (fields: object) => ({ ...setup, backup: { ...backup, auth_data: { ...backup.auth_data, ...fields } } });
		for await (const body of [
			{ ...setup, userId: bob },
			{ ...setup, backup: { ...backup, version: '1' } },
			{ ...setup, backup: { ...backup, algorithm: 'plaintext' } },
			auth({ public_key: bytes(32) }),
			auth({ signatures: { [alice]: { [`ed25519:${first}`]: backup.auth_data.signatures[alice][`ed25519:${first}`] } } }),
			auth({ private_key: bytes(32) }),
			altered({ 'm.secret_storage.default_key': { key: randomBytes(16).toString('hex') } }),
			altered({ 'm.cross_signing.master': bytes(32) }),
			altered({ 'm.cross_signing.user_signing': { encrypted: { [key]: { ...sealed, mac: 'not_base64' } } } }),
			altered({ 'm.megolm_backup.v1': { encrypted: { [key]: { ...sealed, plaintext: 'invalid' } } } }),
			altered({ 'm.secret': 'invalid' }),
		]) {
			await expect(request('setupRecovery', body)).rejects.toMatchObject({ code: 'M_INVALID_PARAM' });
		}
		expect(await request('getRecovery', {})).toEqual({});
	});

	it('rejects invalid batches before writing any entry or accepting a wrong owner or version', async () => {
		const account = await register(store, alice);
		await expect(backup(session())).rejects.toThrow();
		await request('setupRecovery', account.setup());
		const valid = session();
		const { session_data } = valid;
		for await (const invalid of [
			{ ...valid, first_message_index: -1 },
			{ ...valid, is_verified: 'true' },
			{ ...valid, session_key: 'plaintext' },
			{ ...valid, session_data: { ...session_data, mac: 'invalid' } },
			{ ...valid, session_data: { ...session_data, ciphertext: 'invalid' } },
			{ ...valid, session_data: { ...session_data, proof: { iv: bytes(12), ciphertext: bytes(16) } } },
			{ ...valid, session_data: { ...session_data, proof: undefined } },
		]) {
			const batch = { [room]: { sessions: { [sessionId]: valid, [bytes(32)]: invalid } } };
			await expect(request('backupKeys', { version, rooms: batch })).rejects.toThrow();
		}
		await expect(request('backupKeys', { version, rooms: rooms(valid, '$invalid') })).rejects.toThrow();
		await expect(request('backupKeys', { version, rooms: { invalid: rooms(valid)[room] } })).rejects.toThrow();
		await expect(request('backupKeys', { version, rooms: rooms(valid) }, bob)).rejects.toThrow();
		for await (const op of ['backupKeys', 'restoreKeys']) {
			await expect(
				request(op, { version: randomBytes(16).toString('hex'), ...(op === 'backupKeys' && { rooms: rooms(valid) }) }),
			).rejects.toThrow();
		}
		expect(await request('restoreKeys', { version })).toEqual({ rooms: {} });
	});

	it('prevents stale, unverified or more forwarded uploads replacing a better session, even on a racing retry', async () => {
		const account = await register(store, alice);
		await request('setupRecovery', account.setup());
		const original = session();
		const result = await backup(original);
		expect(result).toEqual({ count: 1, etag: expect.any(String) });
		expect(await backup(original)).toEqual(result);
		expect(await backup(session(6))).toEqual(result);
		expect(await backup(session(5, 1, false))).toEqual(result);
		expect(await backup(session(5, 2))).toEqual(result);
		expect(await request('restoreKeys', { version })).toEqual({ rooms: rooms(original) });
		const improved = session(0, 0);
		await Promise.all([backup(improved), backup(original), backup(improved)]);
		const updated = await backup(improved);
		expect(updated.count).toBe(1);
		expect(updated.etag).not.toEqual(result.etag);
		expect(await request('restoreKeys', { version })).toEqual({ rooms: rooms(improved) });
	});

	it('selects verified, then earlier, then less forwarded in both arrival orders and keeps only useful earlier history', async () => {
		const account = await register(store, alice);
		await request('setupRecovery', account.setup());
		const early = session(1, 4, false);
		const verified = session(8, 6);
		const other = bytes(32);
		const put = (id: string, entry: unknown) => request('backupKeys', { version, rooms: rooms(entry, id) });
		await put(sessionId, early);
		await put(other, verified);
		const before = await request('backupStatus', { version });
		await Promise.all([put(sessionId, verified), put(other, early)]);
		store = peerStore();
		const live = await request('backupStatus', { version });
		expect(live.count).toBe(2);
		expect(live.etag).toBe('4');
		expect(live.digest).not.toBe(before.digest);
		for await (const id of [sessionId, other]) {
			const get = () => request('restoreSession', { version, roomId: room, sessionId: id });
			expect(await get()).toEqual({ rooms: rooms(verified, id), earlier: rooms(early, id) });
			const improved = session(6, 9);
			const shortest = session(6, 7);
			const history = session(0, 7, false);
			await put(id, improved);
			expect((await get()).rooms).toEqual(rooms(improved, id));
			await put(id, shortest);
			await put(id, history);
			const receipt = await put(id, session(6, 7));
			for await (const stale of [verified, early, session(7, 0), session(0, 8, false), session(2, 0, false)]) {
				expect(await put(id, stale)).toEqual(receipt);
			}
			expect(await get()).toEqual({ rooms: rooms(shortest, id), earlier: rooms(history, id) });
			const complete = session(0, 10);
			await put(id, complete);
			expect(await get()).toEqual({ rooms: rooms(complete, id) });
		}
		expect(await db.collection('matrix_backup_sessions').countDocuments({ earlier: { $exists: true } })).toBe(0);
	});

	it('rejects rotation losing earlier history or verified provenance and commits an exact retry with both copies', async () => {
		const account = await register(store, alice);
		await request('setupRecovery', account.setup());
		const winner = session(7, 1);
		const earlier = session(0, 2, false);
		await backup(winner);
		await backup(earlier);
		const live = { rooms: rooms(winner), earlier: rooms(earlier) };
		expect(await request('restoreKeys', { version })).toEqual(live);
		const next = newVersion();
		await begin(account.setup(next));
		const commit = (status: object) => request('commitRotation', { version: next, ...status });
		const unverified = await stage(next, earlier);
		await expect(commit(unverified)).rejects.toThrow('Incomplete Matrix backup');
		const late = await stage(next, session(8));
		await expect(commit(late)).rejects.toThrow('Incomplete Matrix backup');
		const complete = await stage(next, winner);
		expect(await request('readStage', { version: next })).toEqual({ ...complete, ...live });
		await commit(complete);
		store = peerStore();
		await commit(complete);
		expect(await request('restoreKeys', { version: next })).toEqual(live);
		const last = newVersion();
		await request('beginRotation', { previousVersion: next, previousEtag: complete.etag, ...account.setup(last) });
		const partial = await stage(last, winner);
		await expect(request('commitRotation', { version: last, ...partial })).rejects.toThrow('Incomplete Matrix backup');
		expect(await request('restoreKeys', { version: next })).toEqual(live);
	});

	it('bounds simultaneous staging work without evicting live data, retryable stages or reuse guards', async () => {
		const account = await register(store, alice);
		await request('setupRecovery', account.setup());
		const initial = session();
		await backup(initial);
		const attempts = Array.from({ length: 9 }, () => account.setup(newVersion()));
		for await (const setup of attempts.slice(0, 8)) {
			await begin(setup);
			await stage(setup.backup.version, session());
		}
		store = peerStore();
		await expect(begin(attempts[8])).rejects.toThrow('Too many Matrix recovery stages');
		await begin(attempts[0]);
		await request('cancelRotation', { version: attempts[0].backup.version });
		await begin(attempts[8]);
		await expect(begin(attempts[0])).rejects.toThrow('Stale Matrix recovery rotation');
		for await (const setup of attempts.slice(1)) await request('cancelRotation', { version: setup.backup.version });
		expect(await db.collection('matrix_backup_sessions').countDocuments({ userId: alice })).toBe(1);
		expect(await request('restoreKeys', { version })).toEqual({ rooms: rooms(initial) });
	});

	it('paginates without dropping sessions and scopes repeated session ids and cursors to their room and owner', async () => {
		const account = await register(store, alice);
		const other = await register(store, bob);
		await request('setupRecovery', account.setup());
		await request('setupRecovery', other.setup(), bob);
		const data = session();
		const paddedId = `${sessionId}=`;
		await request('backupKeys', { version, rooms: rooms(data, paddedId) }, bob);
		const sessions = Object.fromEntries(Array.from({ length: 201 }, () => [bytes(32), session()]));
		const another = '!another:rc.example.org';
		const batch = { [room]: { sessions: { ...sessions, [sessionId]: session() } }, [another]: { sessions: { [sessionId]: session() } } };
		const response = await request('backupKeys', { version, rooms: batch });
		expect(response.count).toBe(203);
		store = new E2EERepository(db);
		const initial = await request('restoreKeys', { version });
		expect(initial.next).toEqual(expect.any(String));
		await expect(request('restoreKeys', { version, after: initial.next }, bob)).rejects.toThrow();
		await expect(request('restoreKeys', { version, after: { $gt: '' } })).rejects.toThrow();
		const restored: Record<string, { sessions: Record<string, unknown> }> = {};
		async function collect(page: Record<string, unknown>): Promise<void> {
			for (const [id, entry] of Object.entries(page.rooms as typeof restored)) {
				restored[id] ??= { sessions: {} };
				for (const [key, value] of Object.entries(entry.sessions)) {
					expect(restored[id].sessions[key]).toBeUndefined();
					restored[id].sessions[key] = value;
				}
			}
			if (page.next) await collect(await request('restoreKeys', { version, after: page.next }));
		}
		await collect(initial);
		expect(restored).toEqual(batch);
		expect(await request('restoreKeys', { version }, bob)).toEqual({ rooms: rooms(data) });
	});

	it('rotates a long history without rescanning the vault on every batch and page', async () => {
		const account = await register(store, alice);
		await request('setupRecovery', account.setup());
		const ids = Array.from({ length: 1000 }, () => bytes(32)).sort();
		const expected = createHash('sha256')
			.update(JSON.stringify(ids.map((id) => [room, id])))
			.digest('hex');
		const next = newVersion();
		let scans = 0;
		let reads = 0;
		const observe = ({ command }: { command: Record<string, unknown> }) => {
			if (command.aggregate === 'matrix_backup_sessions') scans++;
			if (command.find === 'matrix_backup_sessions') reads++;
		};
		const upload = async (op: string, version: string, offset = 0): Promise<void> => {
			const end = Math.min(offset + 100, ids.length);
			const sessions = Object.fromEntries(ids.slice(offset, end).map((id) => [id, session()]));
			const status = await request(op, { version, rooms: { [room]: { sessions } } });
			expect(status).toEqual({ count: end, etag: String(end) });
			if (end < ids.length) await upload(op, version, end);
		};
		client.on('commandStarted', observe);
		try {
			const start = performance.now();
			await upload('backupKeys', version);
			const uploaded = performance.now();
			await begin(account.setup(next));
			await upload('stageKeys', next);
			const staged = performance.now();
			const restored = new Set<string>();
			let pages = 0;
			const first = reads;
			const collect = async (after?: unknown): Promise<void> => {
				const page = await request('readStage', { version: next, after });
				expect(page.count).toBe(ids.length);
				expect(page.etag).toBe(String(ids.length));
				const rooms = page.rooms as Record<string, { sessions: Record<string, unknown> }>;
				for (const id of Object.keys(rooms[room].sessions)) {
					expect(restored.has(id)).toBe(false);
					restored.add(id);
				}
				pages++;
				if (page.next) await collect(page.next);
			};
			await collect();
			const read = performance.now();
			const pageReads = reads - first;
			expect([...restored].sort()).toEqual(ids);
			expect(pages).toBe(10);
			const improved = await stage(next, session(0), ids.at(-1));
			expect(improved).toEqual({ count: ids.length, etag: String(ids.length + 1) });
			await expect(request('commitRotation', { version: next, etag: String(ids.length), count: ids.length })).rejects.toThrow();
			expect(await store.vault.version(alice)).toBe(version);
			await request('commitRotation', { version: next, ...improved });
			const committed = performance.now();
			const status = { version: next, ...improved, digest: expected };
			expect(await request('backupStatus', { version: next })).toEqual(status);
			const prior = reads;
			store = new E2EERepository(db);
			expect(await request('backupStatus', { version: next })).toEqual(status);
			const redundant = reads - prior;
			console.info(
				`Mongo sessions=${ids.length} pages=${pages} totals_scans=${scans} page_reads=${pageReads} redundant_reads=${redundant} ` +
					`backup_ms=${Math.round(uploaded - start)} stage_ms=${Math.round(staged - uploaded)} ` +
					`read_ms=${Math.round(read - staged)} activate_ms=${Math.round(committed - read)}`,
			);
			expect(scans).toBeLessThanOrEqual(5);
			expect(pageReads).toBe(pages);
			expect(redundant).toBe(0);
		} finally {
			client.off('commandStarted', observe);
		}
	});

	it('restores exactly the requested session within this account, room and live version', async () => {
		const account = await register(store, alice);
		const other = await register(store, bob);
		await request('setupRecovery', account.setup());
		await request('setupRecovery', other.setup(), bob);
		const entry = session();
		const another = '!another:rc.example.org';
		const batch = {
			[room]: { sessions: { [sessionId]: entry, [bytes(32)]: session() } },
			[another]: { sessions: { [sessionId]: session() } },
		};
		await request('backupKeys', { version, rooms: batch });
		const query = { version, roomId: room, sessionId };
		expect(await request('restoreSession', { ...query, sessionId: `${sessionId}=` })).toEqual({ rooms: rooms(entry) });
		expect(await request('restoreSession', query, bob)).toEqual({ rooms: {} });
		expect(await request('restoreSession', { ...query, roomId: another })).toEqual({ rooms: { [another]: batch[another] } });
		expect(await request('restoreSession', { ...query, sessionId: bytes(32) })).toEqual({ rooms: {} });
		await expect(request('restoreSession', { ...query, sessionId: { $ne: null } })).rejects.toThrow();
		await expect(request('restoreSession', { ...query, userId: bob })).rejects.toThrow();
	});

	it('keeps staged data private through restart, then accepts only an exact activation replay', async () => {
		const account = await register(store, alice);
		const initial = account.setup();
		await request('setupRecovery', initial);
		const old = session();
		const live = await backup(old);
		const digest = createHash('sha256')
			.update(JSON.stringify([[room, sessionId]]))
			.digest('hex');
		expect(await request('backupStatus', { version })).toEqual({ version, ...live, digest });
		const next = newVersion();
		const replacement = account.setup(next);
		await expect(request('rotateRecovery', { previousVersion: version, ...replacement })).rejects.toThrow();
		expect(await begin(replacement)).toEqual({ version: next });
		const entry = session(0);
		const staged = await stage(next, entry);
		store = peerStore();
		expect(await begin(replacement)).toEqual({ version: next });
		await expect(begin(account.setup(next))).rejects.toThrow();
		expect(await stage(next, session(0))).toEqual(staged);
		expect(await request('readStage', { version: next })).toEqual({ ...staged, rooms: rooms(entry) });
		expect(await request('getRecovery', {})).toEqual(initial);
		expect(await store.vault.version(alice)).toBe(version);
		expect(await request('restoreKeys', { version })).toEqual({ rooms: rooms(old) });
		for await (const op of ['restoreKeys', 'backupStatus']) {
			await expect(request(op, { version: next })).rejects.toThrow();
		}
		await expect(request('restoreSession', { version: next, roomId: room, sessionId })).rejects.toThrow();
		await expect(request('backupKeys', { version: next, rooms: rooms(session()) })).rejects.toThrow();
		await expect(stage(version, entry)).rejects.toThrow();
		const commit = { version: next, ...staged };
		expect(await request('commitRotation', commit)).toEqual({ version: next });
		store = new E2EERepository(db);
		expect(await request('getRecovery', {})).toEqual(replacement);
		expect(await store.vault.version(alice)).toBe(next);
		expect(await request('restoreSession', { version: next, roomId: room, sessionId })).toEqual({ rooms: rooms(entry) });
		const status = await request('backupKeys', { version: next, rooms: rooms(session(), bytes(32)) });
		expect(await request('commitRotation', commit)).toEqual({ version: next });
		await expect(request('commitRotation', { ...commit, count: 2 })).rejects.toThrow();
		await expect(backup(session())).rejects.toThrow();
		await expect(request('restoreKeys', { version })).rejects.toThrow();
		await expect(request('restoreSession', { version, roomId: room, sessionId })).rejects.toThrow();
		await expect(request('readStage', { version: next })).rejects.toThrow();
		for await (const data of [account.setup(version), { ...initial, backup: { ...initial.backup, version: newVersion() } }]) {
			await expect(request('beginRotation', { previousVersion: next, previousEtag: status.etag, ...data })).rejects.toThrow();
		}
	});

	it('refuses missing, substituted, degraded and unconfirmed sessions independently of claimed totals', async () => {
		const account = await register(store, alice);
		await request('setupRecovery', account.setup());
		await backup(session());
		const next = newVersion();
		await begin(account.setup(next));
		const commit = (status: object) => request('commitRotation', { version: next, ...status });
		const { etag } = await request('readStage', { version: next });
		await expect(commit({ etag, count: 0 })).rejects.toThrow();
		const substituted = await request('stageKeys', { version: next, rooms: { '!other:rc.example.org': rooms(session())[room] } });
		await expect(commit(substituted)).rejects.toThrow();
		const degraded = await stage(next, session(6));
		await expect(commit(degraded)).rejects.toThrow();
		const complete = await stage(next, session(5));
		await expect(commit(degraded)).rejects.toThrow();
		await expect(commit({ ...complete, count: 1 })).rejects.toThrow();
		expect(await store.vault.version(alice)).toBe(version);
		expect(await commit(complete)).toEqual({ version: next });
	});

	it('binds staged pages, cancellation and activation to the live actor and signing identity', async () => {
		const account = await register(store, alice);
		await request('setupRecovery', account.setup());
		const sibling = await account.approveSibling();
		const replacement = sibling();
		const next = replacement.backup.version;
		const { etag } = await request('backupStatus', { version });
		const other = peerStore();
		const send = (op: string, body: Record<string, unknown>) => other.vault.client(alice, second, op, body);
		const body = { previousVersion: version, previousEtag: etag, ...replacement };
		await expect(request('beginRotation', body)).rejects.toThrow();
		await send('beginRotation', body);
		const status = await send('stageKeys', { version: next, rooms: rooms(session()) });
		const commit = { version: next, ...status };
		for await (const op of ['readStage', 'cancelRotation']) {
			await expect(request(op, { version: next })).rejects.toThrow();
		}
		await expect(stage(next, session())).rejects.toThrow();
		await expect(request('commitRotation', commit)).rejects.toThrow();
		await store.revoke(alice, second, first);
		await expect(send('commitRotation', commit)).rejects.toThrow();
		await expect(send('readStage', { version: next })).rejects.toThrow();
		await expect(send('backupStatus', { version })).rejects.toThrow();
		await expect(send('backupKeys', { version, rooms: rooms(session()) })).rejects.toThrow();
		const mine = account.setup(newVersion());
		await begin(mine);
		const mineStatus = await stage(mine.backup.version, session());
		await store.resetIdentity(alice, first, account.resetBody());
		await request('setupRecovery', account.setup());
		await expect(request('commitRotation', { version: mine.backup.version, ...mineStatus })).rejects.toMatchObject({
			code: 'M_STALE_REVISION',
		});
		expect(await request('restoreKeys', { version })).toEqual({ rooms: {} });
	});

	it('lets only one of two active devices on different Mongo clients activate an empty rotation', async () => {
		const account = await register(store, alice);
		await request('setupRecovery', account.setup());
		const sibling = await account.approveSibling();
		const other = peerStore();
		const { etag } = await request('backupStatus', { version });
		const prepare = async (node: E2EERepository, device: string, data: { backup: { version: string } }) => {
			const { version: next } = data.backup;
			await node.vault.client(alice, device, 'beginRotation', { previousVersion: version, previousEtag: etag, ...data });
			const { etag: staged, count } = await node.vault.client(alice, device, 'readStage', { version: next });
			return { data, activate: () => node.vault.client(alice, device, 'commitRotation', { version: next, etag: staged, count }) };
		};
		const candidates = await Promise.all([prepare(store, first, account.setup(newVersion())), prepare(other, second, sibling())]);
		const attempts = await Promise.allSettled(candidates.map(({ activate }) => activate()));
		expect(attempts.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
		const selected = candidates[attempts.findIndex(({ status }) => status === 'fulfilled')];
		expect(await request('getRecovery', {})).toEqual(selected.data);
		await selected.activate();
		expect(await request('restoreKeys', { version: selected.data.backup.version })).toEqual({ rooms: {} });
	});

	it('does not drop an old-version improvement acknowledged by another Mongo client during activation', async () => {
		const account = await register(store, alice);
		await request('setupRecovery', account.setup());
		const before = await backup(session());
		const next = newVersion();
		await begin(account.setup(next));
		const staged = await stage(next, session());
		const improved = session(0);
		const other = peerStore();
		const [write, activation] = await Promise.allSettled([
			other.vault.client(alice, first, 'backupKeys', { version, rooms: rooms(improved) }),
			request('commitRotation', { version: next, ...staged }),
		]);
		expect([write.status, activation.status].sort()).toEqual(['fulfilled', 'rejected']);
		if (write.status === 'fulfilled') {
			expect(write.value.etag).not.toEqual(before.etag);
			expect(await request('restoreKeys', { version })).toEqual({ rooms: rooms(improved) });
		} else {
			expect(await store.vault.version(alice)).toBe(next);
		}
	});

	it('refuses a stale live etag before begin or after staging even when count and coverage still match', async () => {
		const account = await register(store, alice);
		await request('setupRecovery', account.setup());
		const { etag } = await backup(session());
		const next = newVersion();
		await begin(account.setup(next));
		const staged = await stage(next, session(0));
		await backup(session(1));
		await expect(
			request('beginRotation', { previousVersion: version, previousEtag: etag, ...account.setup(newVersion()) }),
		).rejects.toThrow();
		await expect(request('commitRotation', { version: next, ...staged })).rejects.toMatchObject({ code: 'M_STALE_REVISION' });
		expect(await store.vault.version(alice)).toBe(version);
	});

	it('paginates a staged snapshot, detects intervening staged writes and only discards the cancelled version', async () => {
		const account = await register(store, alice);
		await request('setupRecovery', account.setup());
		const next = newVersion();
		const replacement = account.setup(next);
		await begin(replacement);
		const sessions = Object.fromEntries(Array.from({ length: 101 }, () => [bytes(32), session()]));
		const status = await request('stageKeys', { version: next, rooms: { [room]: { sessions } } });
		const page = await request('readStage', { version: next });
		expect(page.next).toEqual(expect.any(String));
		expect(page.etag).toBe(status.etag);
		const { etag } = await stage(next, session());
		const tail = await request('readStage', { version: next, after: page.next });
		expect(tail.etag).toBe(etag);
		expect(tail.etag).not.toBe(page.etag);
		expect(tail.count).toBe(102);
		await expect(request('commitRotation', { version: next, ...status })).rejects.toThrow();
		await expect(request('readStage', { version: next, after: bytes(32) })).rejects.toThrow();
		const other = newVersion();
		await begin(account.setup(other));
		const data = session();
		await stage(other, data);
		expect(await request('cancelRotation', { version: next })).toEqual({});
		expect(await request('cancelRotation', { version: next })).toEqual({});
		await expect(request('readStage', { version: next })).rejects.toThrow();
		await expect(begin(replacement)).rejects.toThrow();
		expect(await db.collection('matrix_backup_sessions').countDocuments({ userId: alice, version: next })).toBe(0);
		expect((await request('readStage', { version: other })).rooms).toEqual(rooms(data));
		expect(await store.vault.version(alice)).toBe(version);
	});

	describe.each(['backupStatus', 'readStage'])('mixed-version deployment with %s first', (firstRead) => {
		it('detects writes to live and staged history before reading pages or accepting a new batch', async () => {
			const account = await register(store, alice);
			await request('setupRecovery', account.setup());
			await backup(session());
			const next = newVersion();
			await begin(account.setup(next));
			const initial = await stage(next, session());
			await request('readStage', { version: next });
			await request('backupStatus', { version });

			const records = db.collection<{ _id: string; version: string }>('matrix_recovery');
			const writer = peerStore();
			const oldWrite = async (op: string, generation: string, id: string, index = 5) => {
				const before = await records.findOne({ version });
				if (!before) throw new Error('Missing recovery record');
				await writer.vault.client(alice, first, op, { version: generation, rooms: rooms(session(index), id) });
				// Pre-counter writers committed the session and actor fence but left the recovery document untouched.
				await records.replaceOne({ _id: before._id }, before);
			};
			const extra = bytes(32);
			await oldWrite('backupKeys', version, extra);
			await oldWrite('stageKeys', next, extra);
			const firstResult = await request(firstRead, { version: firstRead === 'backupStatus' ? version : next });
			expect(firstResult.count).toBe(2);
			const refreshed = firstRead === 'backupStatus' ? firstResult : await request('backupStatus', { version });
			const digest = createHash('sha256')
				.update(JSON.stringify([sessionId, extra].sort().map((id) => [room, id])))
				.digest('hex');
			expect(refreshed).toEqual({ version, count: 2, etag: '2', digest });
			const staged = firstRead === 'readStage' ? firstResult : await request('readStage', { version: next });
			expect(staged.count).toBe(2);
			expect(staged.etag).toBe('2');

			await oldWrite('backupKeys', version, sessionId, 0);
			await oldWrite('stageKeys', next, sessionId, 0);
			const added = bytes(32);
			const batches = [
				{ op: 'backupKeys', version },
				{ op: 'stageKeys', version: next },
			];
			if (firstRead === 'readStage') batches.reverse();
			for await (const batch of batches) {
				const receipt = await request(batch.op, { version: batch.version, rooms: rooms(session(), added) });
				expect(receipt).toEqual({ count: 3, etag: '4' });
			}
			await expect(request('commitRotation', { version: next, ...initial })).rejects.toThrow();
			expect(await store.vault.version(alice)).toBe(version);
		});
	});

	it('recounts pre-counter vaults and invalidates a cached inventory across Mongo clients', async () => {
		const account = await register(store, alice);
		await request('setupRecovery', account.setup());
		await backup(session());
		const next = newVersion();
		await begin(account.setup(next));
		await stage(next, session());
		await db.collection('matrix_recovery').updateOne({ version }, { $unset: { 'totals': '', 'digest': '', 'stages.0.totals': '' } });
		store = peerStore();
		const staged = await request('readStage', { version: next });
		expect(staged.count).toBe(1);
		expect(staged.etag).toBe('1');
		const live = await backup(session(0));
		expect(live).toEqual({ count: 1, etag: '2' });
		const cached = await request('backupStatus', { version });
		const extra = bytes(32);
		const writer = new E2EERepository(db);
		await writer.vault.client(alice, first, 'backupKeys', { version, rooms: rooms(session(), extra) });
		const updated = await request('backupStatus', { version });
		expect(updated.digest).not.toBe(cached.digest);
		expect(updated.count).toBe(2);
		expect(updated.etag).toBe('3');
		await expect(request('commitRotation', { version: next, count: staged.count, etag: staged.etag })).rejects.toThrow();
		expect(await store.vault.version(alice)).toBe(version);
	});

	it('expires abandoned stages on the next access without expiring the active backup', async () => {
		const account = await register(store, alice);
		await request('setupRecovery', account.setup());
		const entry = session();
		await backup(entry);
		const next = newVersion();
		await begin(account.setup(next));
		const staged = await stage(next, session());
		await db.collection('matrix_recovery').updateOne({ version }, { $set: { 'stages.0.expiresAt': new Date(0) } });
		store = peerStore();
		await expect(request('commitRotation', { version: next, ...staged })).rejects.toMatchObject({ code: 'M_STALE_REVISION' });
		expect(await request('restoreKeys', { version })).toEqual({ rooms: rooms(entry) });
		expect(await db.collection('matrix_backup_sessions').countDocuments({ userId: alice, version: next })).toBe(0);
	});

	it('serializes competing writes to the staged snapshot against activation', async () => {
		const account = await register(store, alice);
		await request('setupRecovery', account.setup());
		const next = newVersion();
		await begin(account.setup(next));
		const staged = await stage(next, session());
		const [write, activation] = await Promise.allSettled([
			peerStore().vault.client(alice, first, 'stageKeys', { version: next, rooms: rooms(session(0)) }),
			request('commitRotation', { version: next, ...staged }),
		]);
		expect([write.status, activation.status].sort()).toEqual(['fulfilled', 'rejected']);
		if (write.status === 'fulfilled') {
			expect(await store.vault.version(alice)).toBe(version);
			expect((await request('readStage', { version: next })).etag).toBe(write.value.etag);
		} else {
			expect(await store.vault.version(alice)).toBe(next);
		}
	});

	it('restarts an interrupted retirement without deleting the winning backup or another account', async () => {
		const account = await register(store, alice);
		const other = await register(store, bob);
		await request('setupRecovery', account.setup());
		await request('setupRecovery', other.setup(), bob);
		const data = session();
		await backup(session());
		await request('backupKeys', { version, rooms: rooms(data) }, bob);
		const next = newVersion();
		await begin(account.setup(next));
		const staged = await stage(next, data);
		const commit = { version: next, ...staged };
		const removal = spyOn(Reflect.get(store.vault, 'sessions'), 'deleteMany').mockRejectedValueOnce(new Error('Interrupted retirement'));
		try {
			await expect(request('commitRotation', commit)).rejects.toThrow('Interrupted retirement');
		} finally {
			removal.mockRestore();
		}
		store = peerStore();
		expect(await store.vault.version(alice)).toBe(next);
		expect(await request('commitRotation', commit)).toEqual({ version: next });
		expect(await db.collection('matrix_backup_sessions').countDocuments({ userId: alice, version })).toBe(0);
		expect(await request('restoreKeys', { version: next })).toEqual({ rooms: rooms(data) });
		expect(await request('restoreKeys', { version }, bob)).toEqual({ rooms: rooms(data) });
	});

	it('keeps the previous vault if storage, signer, backup key or version is invalid or reused', async () => {
		const account = await register(store, alice);
		const other = await register(store, bob);
		const initial = account.setup();
		await request('setupRecovery', initial);
		const next = randomBytes(16).toString('hex');
		const fresh = account.setup(next);
		for await (const replacement of [
			other.setup(next),
			account.setup(version),
			{ ...fresh, accountData: initial.accountData },
			{ ...fresh, backup: { ...initial.backup, version: next } },
			{ ...fresh, accountData: { ...fresh.accountData, 'm.cross_signing.master': bytes(32) } },
			{ ...fresh, backup: { ...fresh.backup, auth_data: { ...fresh.backup.auth_data, public_key: bytes(32) } } },
			{
				...fresh,
				backup: {
					...fresh.backup,
					auth_data: {
						...fresh.backup.auth_data,
						signatures: {
							[alice]: Object.fromEntries(
								Object.entries(fresh.backup.auth_data.signatures[alice]).filter(([id]) => id !== `ed25519:${first}`),
							),
						},
					},
				},
			},
			{ ...fresh, previousVersion: randomBytes(16).toString('hex') },
		]) {
			await expect(begin(replacement)).rejects.toThrow();
		}
		expect(await request('getRecovery', {})).toEqual(initial);
	});

	it('storage policy resumes interrupted reset cleanup on a session sweep even if the actor retired', async () => {
		const account = await register(store, alice);
		await request('setupRecovery', account.setup());
		await backup(session());
		const interrupted = account.resetBody();
		const failure = spyOn(store.vault, 'invalidate').mockRejectedValueOnce(new Error('Interrupted cleanup'));
		try {
			await expect(store.resetIdentity(alice, first, interrupted)).rejects.toThrow('Interrupted cleanup');
		} finally {
			failure.mockRestore();
		}
		await request('setupRecovery', account.setup());
		const current = session(1);
		await backup(current);
		await store.retire(alice, first);
		store = peerStore();
		expect(await Array.fromAsync(store.registeredDevices())).toEqual([]);
		const remaining = await db.collection('matrix_backup_sessions').find({ userId: alice }).toArray();
		expect(remaining.map(({ data }) => data)).toEqual([current]);
		expect(await db.collection('matrix_recovery').countDocuments()).toBe(1);
	});

	it('isolates the prior identity even if cleanup is interrupted, and reset retries preserve the new vault', async () => {
		const account = await register(store, alice);
		const initial = account.setup();
		await request('setupRecovery', initial);
		await backup(session());
		const interrupted = account.resetBody();
		store.vault.invalidate = async () => {
			throw new Error('Interrupted cleanup');
		};
		await expect(store.resetIdentity(alice, first, interrupted)).rejects.toThrow('Interrupted cleanup');
		store = new E2EERepository(db);
		expect(await request('getRecovery', {})).toEqual({});
		expect(await store.vault.version(alice)).toBeUndefined();
		await expect(request('restoreKeys', { version })).rejects.toThrow();
		await expect(request('setupRecovery', initial)).rejects.toThrow();
		const fresh = account.setup();
		await request('setupRecovery', fresh);
		expect(await request('restoreKeys', { version })).toEqual({ rooms: {} });
		const entry = session();
		await backup(entry);
		await store.resetIdentity(alice, first, interrupted);
		expect(await request('restoreKeys', { version })).toEqual({ rooms: rooms(entry) });
		const body = account.resetBody();
		await store.resetIdentity(alice, first, body);
		const final = account.setup();
		await request('setupRecovery', final);
		await store.resetIdentity(alice, first, body);
		expect(await request('getRecovery', {})).toEqual(final);
		expect(await request('restoreKeys', { version })).toEqual({ rooms: {} });
	});

	it('adopts a pre-scope vault only under its signed owner and never after reset', async () => {
		const account = await register(store, alice);
		await register(store, bob);
		const initial = account.setup();
		const records = db.collection<{ _id: string; version: string; json: string }>('matrix_recovery');
		const json = encodeCanonicalJson(initial);
		await records.insertMany([
			{ _id: alice, version, json },
			{ _id: bob, version, json },
		]);
		const data = session();
		const identity = { userId: alice, version, roomId: room, sessionId };
		const legacy = { _id: computeHashString(identity), ...identity, data, revision: 1 };
		await db.collection<typeof legacy>('matrix_backup_sessions').insertOne(legacy);
		expect(await request('getRecovery', {})).toEqual(initial);
		expect(await request('restoreSession', { version, roomId: room, sessionId })).toEqual({ rooms: rooms(data) });
		expect(await request('getRecovery', {}, bob)).toEqual({});
		await store.resetIdentity(alice, first, account.resetBody());
		await records.insertOne({ _id: alice, version, json });
		expect(await request('getRecovery', {})).toEqual({});
		await request('setupRecovery', account.setup());
		expect(await request('restoreKeys', { version })).toEqual({ rooms: {} });
	});
});
