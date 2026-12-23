import { createHash } from 'node:crypto';

import {
	computeHashString,
	encodeCanonicalJson,
	fromBase64ToBytes,
	loadEd25519VerifierFromPublicKey,
	verifyJsonSignature,
} from '@rocket.chat/federation-crypto';
import { BSON, type ClientSession, type Collection, type Db, type MongoClient, type UpdateOneModel } from 'mongodb';
import * as z from 'zod';

import type { DeviceList } from './e2ee.repository';
import { documentBudget, storageLimits, type StorageLimits } from './storage-policy';
import { MatrixError } from '../matrix-error';
import { verifyMatrixSignature } from '../utils/matrix-keys';

const pageSize = 100;
const version = z.string().regex(/^[0-9a-f]{32}$/);
const empty = z.strictObject({});

function base64(min: number, max = min) {
	return z
		.string()
		.max(4 * Math.ceil(max / 3))
		.refine((value) => {
			const bytes = Buffer.from(value, 'base64');
			if (bytes.length < min || bytes.length > max) return false;
			const canonical = bytes.toString('base64');
			return value === canonical || value === canonical.replace(/=+$/, '');
		});
}

const key = base64(32);
const sealed = z.strictObject({
	encrypted: z.record(version, z.strictObject({ iv: base64(16), ciphertext: base64(43, 44), mac: key })),
});
const setup = z.strictObject({
	accountData: z.record(z.string(), z.unknown()),
	backup: z.strictObject({
		version,
		algorithm: z.literal('m.megolm_backup.v1.curve25519-aes-sha2'),
		auth_data: z.strictObject({ public_key: key, signatures: z.record(z.string(), z.record(z.string(), base64(64))) }),
	}),
});
const stageLifetime = 24 * 60 * 60 * 1000;
const maxStages = 8;
const etag = z.string().regex(/^(0|[1-9]\d{0,15})$/);
const rotation = setup.extend({ previousVersion: version, previousEtag: etag });
const select = z.strictObject({ version });
const activation = select.extend({ etag, count: z.uint32(), dehydrated_device: z.record(z.string(), z.unknown()).optional() });
const offlineSecret = 'org.matrix.msc3814';
const room = z.string().regex(/^!\S{1,254}$/);
const session = z.strictObject({
	first_message_index: z.uint32(),
	forwarded_count: z.uint32(),
	is_verified: z.boolean(),
	session_data: z.strictObject({
		ciphertext: base64(16, 65536).refine((value) => Buffer.byteLength(value, 'base64') % 16 === 0),
		ephemeral: key,
		mac: base64(8),
		proof: z.strictObject({ iv: base64(12), ciphertext: base64(18, 2048) }),
	}),
});
const backupRequest = z.strictObject({
	version,
	rooms: z.record(room, z.strictObject({ sessions: z.record(key, session) })),
});
const restoreRequest = z.strictObject({ version, after: key.optional() });
const oneSession = z.strictObject({ version, roomId: room, sessionId: key });

type Json = Record<string, unknown>;
type Directory = DeviceList & { identityReset?: boolean; vaultFence: number; dehydratedDeviceId?: string };
type Totals = { count: number; etag: string };
type Generation = { version: string; legacy?: boolean; totals?: Totals };
type Stage = Generation & {
	json: string;
	deviceId: string;
	previousVersion: string;
	previousEtag: string;
	expiresAt: Date;
};
type Recovery = Generation & {
	_id: string;
	json: string;
	used: string[];
	vaultFence?: number;
	digest?: string;
	stages?: Stage[];
	retired?: Generation[];
	receipt?: { deviceId: string; count: number; etag: string };
};
type Scope = { userId: string; version: string; master?: string };
type Session = z.infer<typeof session>;
type Entry = Scope & { _id: string; roomId: string; sessionId: string; data: Session; earlier?: Session; revision: number };
type Rooms = z.infer<typeof backupRequest>['rooms'];

function validate<T>(schema: z.ZodType<T>, value: unknown): T {
	const result = schema.safeParse(value);
	if (!result.success) throw new MatrixError('M_INVALID_PARAM', 'Invalid encrypted Matrix recovery data');
	return result.data;
}

function generation({ accountData: data, backup }: z.infer<typeof setup>) {
	const { key: id } = validate(z.strictObject({ key: version }), data['m.secret_storage.default_key']);
	const description = `m.secret_storage.key.${id}`;
	const { mac } = validate(
		z.strictObject({ algorithm: z.literal('m.secret_storage.v1.aes-hmac-sha2'), iv: base64(16), mac: key }),
		data[description],
	);
	const secrets = ['m.cross_signing.master', 'm.cross_signing.self_signing', 'm.cross_signing.user_signing', 'm.megolm_backup.v1'];
	if (Object.hasOwn(data, offlineSecret)) secrets.push(offlineSecret);
	if (Object.keys(data).length !== secrets.length + 2) throw new MatrixError('M_INVALID_PARAM', 'Unexpected Matrix account data');
	for (const name of secrets) {
		const { encrypted } = validate(sealed, data[name]);
		if (Object.keys(encrypted).length !== 1 || !encrypted[id]) throw new MatrixError('M_INVALID_PARAM', 'Mismatched Matrix storage key');
	}
	return [
		`version:${backup.version}`,
		`storage:${id}`,
		`mac:${mac.replace(/=$/, '')}`,
		`backup:${backup.auth_data.public_key.replace(/=$/, '')}`,
	];
}

function masterKey(list: DeviceList) {
	if (!list.master_key) return;
	return validate(key, Object.values(list.master_key.keys as Json)[0]);
}

async function verifyBackup(list: DeviceList, master: string, deviceId: string, auth: z.infer<typeof setup>['backup']['auth_data']) {
	const device = list.devices.find(({ device_id }) => device_id === deviceId);
	const primary = `ed25519:${master}`;
	const actor = `ed25519:${deviceId}`;
	const signatures = auth.signatures[list.user_id];
	if (!device || Object.keys(auth.signatures).length !== 1 || !signatures?.[primary])
		throw new MatrixError('M_INVALID_PARAM', 'Missing Matrix backup signature');
	for await (const [id, signature] of Object.entries(signatures)) {
		if (id !== primary && id !== actor) throw new MatrixError('M_INVALID_PARAM', 'Unexpected Matrix backup signer');
		const signer = id === primary ? master : (device.keys.keys as Json)[actor];
		await verifyMatrixSignature({ public_key: auth.public_key }, signature, validate(key, signer));
	}
}

function scope(userId: string, master: string, { version, legacy }: Generation): Scope {
	return { userId, version, ...(!legacy && { master }) };
}

function match(owner: Scope) {
	return { ...owner, master: owner.master ?? { $exists: false } };
}

function ownedStage(record: Recovery, deviceId: string, version: string) {
	const stage = record.stages?.find((item) => item.version === version);
	if (!stage || stage.deviceId !== deviceId || stage.previousVersion !== record.version) {
		throw new MatrixError('M_STALE_REVISION', 'Unknown Matrix recovery stage');
	}
	return stage;
}

function storeSession(scope: Scope, roomId: string, sessionId: string, data: Session): UpdateOneModel<Entry> {
	const identity = { ...scope, roomId, sessionId };
	const { is_verified, first_message_index, forwarded_count } = data;
	const improves = (path: string) => ({
		$or: [
			{ $lt: [first_message_index, `${path}.first_message_index`] },
			{
				$and: [{ $eq: [first_message_index, `${path}.first_message_index`] }, { $lt: [forwarded_count, `${path}.forwarded_count`] }],
			},
		],
	});
	// Matrix ranks verification before history, and history before the number of forwards.
	const replace = {
		$or: [
			{ $eq: [{ $type: '$data' }, 'missing'] },
			{ $gt: [is_verified, '$data.is_verified'] },
			{ $and: [{ $eq: [is_verified, '$data.is_verified'] }, improves('$data')] },
		],
	};
	const revision = { $add: [{ $ifNull: ['$revision', 0] }, 1] };
	const winner = {
		$mergeObjects: ['$$ROOT', { $literal: { ...identity, data } }, { revision, earlier: { $ifNull: ['$earlier', '$data'] } }],
	};
	// Only a less trusted copy can extend the winner's history. Never give it the winner's verification flag.
	const extend = {
		$and: [
			'$data.is_verified',
			{ $lt: [first_message_index, '$data.first_message_index'] },
			{ $or: [{ $eq: [{ $type: '$earlier' }, 'missing'] }, improves('$earlier')] },
		],
	};
	const alternative = is_verified
		? '$$ROOT'
		: { $cond: [extend, { $mergeObjects: ['$$ROOT', { revision, earlier: { $literal: data } }] }, '$$ROOT'] };
	return {
		filter: { _id: computeHashString(identity) },
		update: [
			{ $replaceWith: { $cond: [replace, winner, alternative] } },
			{ $set: { earlier: { $cond: [{ $lt: ['$earlier.first_message_index', '$data.first_message_index'] }, '$earlier', '$$REMOVE'] } } },
		],
		upsert: true,
	};
}

function sessionPage(entries: Entry[], start = 0) {
	const rooms: Rooms = {};
	let earlier: Rooms | undefined;
	for (let i = start; i < entries.length && i < start + pageSize; i++) {
		const entry = entries[i];
		const { roomId, sessionId } = entry;
		rooms[roomId] ??= { sessions: {} };
		rooms[roomId].sessions[sessionId] = entry.data;
		if (entry.earlier) {
			earlier ??= {};
			earlier[roomId] ??= { sessions: {} };
			earlier[roomId].sessions[sessionId] = entry.earlier;
		}
	}
	return { rooms, ...(earlier && { earlier }) };
}

export class VaultRepository {
	private readonly recovery: Collection<Recovery>;

	private readonly sessions: Collection<Entry>;

	private indexes?: Promise<unknown>;

	private readonly mongo: MongoClient;

	constructor(
		db: Db,
		private readonly lookup: (userId: string, tx?: ClientSession, fence?: boolean) => Promise<Directory>,
		private readonly putDevice: (
			tx: ClientSession,
			userId: string,
			actor: string,
			version: string,
			body: Json,
		) => Promise<{ device_id: string }>,
		private readonly limits: StorageLimits = storageLimits(),
	) {
		// Transactions must use the client that owns these collections.
		this.mongo = (db as Db & { client: MongoClient }).client;
		this.recovery = db.collection('matrix_recovery');
		this.sessions = db.collection('matrix_backup_sessions');
	}

	async invalidate(userId: string, master: string) {
		await Promise.all([
			this.recovery.deleteMany({ _id: { $in: [computeHashString({ userId, master }), userId] } }),
			this.sessions.deleteMany({ userId, $or: [{ master }, { master: { $exists: false } }] }),
		]);
	}

	// Pre-reset vaults used an account id alone. Bind one only after verifying the original owner's signature.
	private async current(list: Directory, master: string, tx: ClientSession, fenced: boolean): Promise<Recovery | null> {
		const userId = list.user_id;
		const _id = computeHashString({ userId, master });
		const current = await this.recovery.findOne({ _id }, { session: tx });
		if (current) {
			// A gap before this transaction means an older writer may have changed any generation.
			const previous = list.vaultFence - (fenced ? 1 : 0);
			if (current.vaultFence !== previous) {
				delete current.digest;
				delete current.totals;
				for (const stage of current.stages ?? []) delete stage.totals;
			}
			current.vaultFence = list.vaultFence;
			return current;
		}
		if (list.identityReset) return null;
		const legacy = await this.recovery.findOne({ _id: userId }, { session: tx });
		if (!legacy) return null;
		const data = validate(setup, JSON.parse(legacy.json));
		const { public_key, signatures } = data.backup.auth_data;
		const signature = signatures[userId]?.[`ed25519:${master}`];
		if (!signature || data.backup.version !== legacy.version) return null;
		const verifier = await loadEd25519VerifierFromPublicKey(fromBase64ToBytes(master));
		await verifyJsonSignature({ public_key }, signature, verifier);
		const { vaultFence } = fenced ? list : await this.lookup(userId, tx, true);
		const record = { _id, version: legacy.version, json: legacy.json, legacy: true, used: generation(data), vaultFence };
		await this.recovery.insertOne(record, { session: tx });
		await this.recovery.deleteOne({ _id: userId }, { session: tx });
		return record;
	}

	// A crash can leave ciphertext to reclaim, never an old generation eligible for activation.
	private async retire(userId: string, master: string, record: Recovery) {
		const retired = record.retired?.filter(({ version }) => version !== record.version);
		if (!retired?.length) return;
		await this.sessions.deleteMany({ $or: retired.map((item) => match(scope(userId, master, item))) });
		const versions = retired.map(({ version }) => version);
		await this.recovery.updateOne({ _id: record._id }, { $pull: { retired: { version: { $in: versions } } } });
	}

	private async access<T>(
		userId: string,
		op: string,
		run: (tx: ClientSession, list: Directory, master: string | undefined, record: Recovery | null) => Promise<T>,
	) {
		this.indexes ??= this.sessions.createIndexes([
			{ key: { userId: 1, master: 1, version: 1, _id: 1, revision: 1 } },
			{ key: { 'userId': 1, 'master': 1, 'version': 1, 'roomId': 1, 'sessionId': 1, 'data.first_message_index': 1, 'revision': 1 } },
		]);
		await this.indexes;
		const fence =
			op === 'beginRotation' ||
			op === 'putDehydratedDevice' ||
			op === 'commitRotation' ||
			op === 'cancelRotation' ||
			op === 'backupKeys' ||
			op === 'stageKeys' ||
			op === 'setupRecovery';
		const outcome = await this.mongo.withSession((tx) =>
			tx.withTransaction(
				async () => {
					// Revocation, reset, all session batches and activation serialize on the same account document.
					const list = await this.lookup(userId, tx, fence);
					const master = masterKey(list);
					const record = master ? await this.current(list, master, tx, fence) : null;
					const now = new Date();
					const expired = record?.stages?.filter(
						(stage) => stage.expiresAt <= now || !list.devices.some(({ device_id }) => device_id === stage.deviceId),
					);
					if (record && expired?.length) {
						if (!fence) record.vaultFence = (await this.lookup(userId, tx, true)).vaultFence;
						record.stages = record.stages?.filter((stage) => !expired.includes(stage));
						(record.retired ??= []).push(...expired.map(({ version }) => ({ version })));
					}
					const result = await run(tx, list, master, record);
					if (record && (fence || expired?.length)) {
						await this.recovery.replaceOne({ _id: record._id }, record, { session: tx });
					}
					return { result, master, record };
				},
				{ readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } },
			),
		);
		if (outcome.master && outcome.record?.retired?.length) await this.retire(userId, outcome.master, outcome.record);
		return outcome.result;
	}

	async version(userId: string) {
		return this.access(userId, 'version', async (_tx, _list, _master, record) => record?.version);
	}

	async client(userId: string, deviceId: string, op: string, body: Json): Promise<Json> {
		return this.access<Json>(userId, op, async (tx, list, master, record) => {
			if (op === 'getRecovery') {
				validate(empty, body);
				return record ? JSON.parse(record.json) : {};
			}
			if (!master) throw new MatrixError('M_FORBIDDEN', 'Missing Matrix signing identity');
			if (!list.devices.some(({ device_id }) => device_id === deviceId))
				throw new MatrixError('M_INACTIVE_DEVICE', 'Inactive Matrix device');
			if (op === 'setupRecovery') {
				const data = validate(setup, body);
				const used = generation(data);
				await verifyBackup(list, master, deviceId, data.backup.auth_data);
				const json = encodeCanonicalJson(data);
				if (record && record.json !== json) throw new MatrixError('M_FORBIDDEN', 'Cannot replace Matrix recovery');
				if (!record) {
					const _id = computeHashString({ userId, master });
					await this.recovery.insertOne(
						{ _id, version: data.backup.version, json, used, vaultFence: list.vaultFence, totals: { count: 0, etag: '0' } },
						{ session: tx },
					);
				}
				return {};
			}
			if (!record) throw new MatrixError('M_STALE_REVISION', 'Unknown Matrix backup version');
			const live = scope(userId, master, record);
			switch (op) {
				case 'putDehydratedDevice':
					return this.putDevice(tx, userId, deviceId, live.version, body);
				case 'beginRotation':
					return this.begin(tx, list, master, deviceId, record, live, validate(rotation, body));
				case 'cancelRotation':
					return this.cancel(record, deviceId, validate(select, body).version);
				case 'commitRotation':
					return this.commit(tx, master, deviceId, record, live, validate(activation, body), list.dehydratedDeviceId);
				case 'stageKeys':
				case 'backupKeys': {
					const { version, rooms } = validate(backupRequest, body);
					const target = op === 'stageKeys' ? ownedStage(record, deviceId, version) : record;
					const owner = scope(userId, master, target);
					if (version !== owner.version) throw new MatrixError('M_STALE_REVISION', 'Unknown Matrix backup version');
					return this.storeBatch(tx, owner, target, rooms);
				}
				case 'backupStatus': {
					const { version } = validate(select, body);
					if (version !== live.version) throw new MatrixError('M_STALE_REVISION', 'Unknown Matrix backup version');
					if (record.digest && record.totals) return { version, digest: record.digest, ...record.totals };
					const { count, etag, digest } = await this.status(tx, live);
					record.totals = { count, etag };
					record.digest = digest;
					await this.recovery.replaceOne({ _id: record._id }, record, { session: tx });
					return { version, count, etag, digest };
				}
				case 'readStage': {
					const { version, after } = validate(restoreRequest, body);
					const stage = ownedStage(record, deviceId, version);
					const staged = scope(userId, master, stage);
					if (!stage.totals) {
						stage.totals = await this.totals(tx, staged);
						await this.recovery.replaceOne({ _id: record._id }, record, { session: tx });
					}
					return { ...(await this.restore(tx, staged, after)), ...stage.totals };
				}
				case 'restoreKeys': {
					const { version, after } = validate(restoreRequest, body);
					if (version !== live.version) throw new MatrixError('M_STALE_REVISION', 'Unknown Matrix backup version');
					return this.restore(tx, live, after);
				}
				case 'restoreSession': {
					const { version, roomId, sessionId } = validate(oneSession, body);
					if (version !== live.version) throw new MatrixError('M_STALE_REVISION', 'Unknown Matrix backup version');
					const identity = { ...live, roomId, sessionId: sessionId.replace(/=$/, '') };
					const entry = await this.sessions.findOne({ _id: computeHashString(identity), ...identity }, { session: tx });
					return sessionPage(entry ? [entry] : []);
				}
				default:
					throw new MatrixError('M_INVALID_PARAM', 'Unsupported Matrix recovery operation');
			}
		});
	}

	private async storeBatch(tx: ClientSession, owner: Scope, target: Stage | Recovery, rooms: Rooms) {
		const writes = [];
		for (const [roomId, room] of Object.entries(rooms)) {
			for (const [id, data] of Object.entries(room.sessions)) {
				writes.push({ updateOne: storeSession(owner, roomId, id.replace(/=$/, ''), data) });
			}
		}
		// Only inserts and strict improvements advance the receipt. Older vaults need one initial recount.
		let inserted = 0;
		if (writes.length) {
			const { upsertedCount, modifiedCount } = await this.sessions.bulkWrite(writes, { session: tx });
			inserted = upsertedCount;
			if ((upsertedCount || modifiedCount) && 'digest' in target) delete target.digest;
			if (target.totals) {
				target.totals.count += upsertedCount;
				target.totals.etag = String(Number(target.totals.etag) + upsertedCount + modifiedCount);
			}
		}
		target.totals ??= await this.totals(tx, owner);
		// A refused insert rolls back the batch, including any improvements and the receipt.
		if (inserted && target.totals.count > this.limits.BACKUP_SESSIONS) throw new MatrixError('M_FORBIDDEN', 'Matrix backup at capacity');
		return target.totals;
	}

	private async begin(
		tx: ClientSession,
		list: Directory,
		master: string,
		deviceId: string,
		record: Recovery,
		live: Scope,
		data: z.infer<typeof rotation>,
	) {
		const { previousVersion, previousEtag, accountData, backup } = data;
		const { version } = backup;
		const used = generation(data);
		if (!accountData[offlineSecret] && (list.dehydratedDeviceId || JSON.parse(record.json).accountData[offlineSecret])) {
			throw new MatrixError('M_INVALID_PARAM', 'Missing encrypted Matrix dehydrated key');
		}
		if (!backup.auth_data.signatures[list.user_id]?.[`ed25519:${deviceId}`])
			throw new MatrixError('M_INVALID_PARAM', 'Missing Matrix device signature');
		await verifyBackup(list, master, deviceId, backup.auth_data);
		if (previousVersion !== live.version || previousEtag !== (await this.totals(tx, live)).etag) {
			throw new MatrixError('M_STALE_REVISION', 'Stale Matrix recovery rotation');
		}
		const json = encodeCanonicalJson({ accountData, backup });
		const existing = record.stages?.find((stage) => stage.version === version);
		if (existing?.deviceId === deviceId && existing.json === json && existing.previousEtag === previousEtag) return { version };
		// Never reuse a generation, even after cancellation or an interrupted retirement.
		if (used.some((id) => record.used.includes(id))) throw new MatrixError('M_STALE_REVISION', 'Stale Matrix recovery rotation');
		if ((record.stages?.length ?? 0) >= maxStages) throw new MatrixError('M_FORBIDDEN', 'Too many Matrix recovery stages');
		if (
			record.used.length + used.length > this.limits.BACKUP_GENERATIONS * used.length ||
			BSON.calculateObjectSize(record) >= documentBudget
		) {
			throw new MatrixError('M_FORBIDDEN', 'Matrix recovery history at capacity');
		}
		record.used.push(...used);
		const expiresAt = new Date(Date.now() + stageLifetime);
		(record.stages ??= []).push({ version, deviceId, previousVersion, previousEtag, json, expiresAt, totals: { count: 0, etag: '0' } });
		return { version };
	}

	private cancel(record: Recovery, deviceId: string, version: string) {
		const { stages } = record;
		if (!stages) return {};
		const index = stages.findIndex((stage) => stage.version === version);
		if (index === -1) return {};
		if (stages[index].deviceId !== deviceId) throw new MatrixError('M_STALE_REVISION', 'Unknown Matrix recovery stage');
		stages.splice(index, 1);
		(record.retired ??= []).push({ version });
		return {};
	}

	private async commit(
		tx: ClientSession,
		master: string,
		deviceId: string,
		record: Recovery,
		live: Scope,
		{ version, count, etag, dehydrated_device }: z.infer<typeof activation>,
		dehydratedDeviceId?: string,
	) {
		const { receipt } = record;
		if (version === live.version && receipt?.deviceId === deviceId && receipt.count === count && receipt.etag === etag) {
			return { version };
		}
		const stage = ownedStage(record, deviceId, version);
		const staged = scope(live.userId, master, stage);
		const uploaded = await this.totals(tx, staged);
		if (uploaded.count !== count || uploaded.etag !== etag || (await this.totals(tx, live)).etag !== stage.previousEtag) {
			throw new MatrixError('M_STALE_REVISION', 'Stale Matrix recovery rotation');
		}
		await this.assertCoverage(tx, live, staged);
		// Publication must not strand late room keys under a previous recovery secret.
		if (JSON.parse(stage.json).accountData[offlineSecret]) {
			if (!dehydrated_device) throw new MatrixError('M_INVALID_PARAM', 'Missing Matrix dehydrated device');
			await this.putDevice(tx, live.userId, deviceId, live.version, dehydrated_device);
		} else if (dehydratedDeviceId || dehydrated_device) {
			throw new MatrixError('M_INVALID_PARAM', 'Missing encrypted Matrix dehydrated key');
		}
		record.retired ??= [];
		record.retired.push({ version: live.version, ...(record.legacy && { legacy: true }) });
		for (const item of record.stages ?? []) {
			if (item !== stage) record.retired.push({ version: item.version });
		}
		record.version = version;
		record.json = stage.json;
		record.receipt = { deviceId, count, etag };
		record.totals = uploaded;
		delete record.digest;
		delete record.legacy;
		delete record.stages;
		return { version };
	}

	private async status(tx: ClientSession, live: Scope) {
		const entries = this.sessions.find(match(live), {
			session: tx,
			projection: { '_id': 0, 'roomId': 1, 'sessionId': 1, 'revision': 1, 'earlier.session_data.proof': 1 },
		});
		const pairs: string[][] = [];
		let revision = 0;
		for await (const entry of entries) {
			const proof = entry.earlier?.session_data.proof;
			pairs.push(proof ? [entry.roomId, entry.sessionId, proof.iv, proof.ciphertext] : [entry.roomId, entry.sessionId]);
			revision += entry.revision;
		}
		pairs.sort(([a, b], [c, d]) => {
			if (a !== c) return a < c ? -1 : 1;
			if (b !== d) return b < d ? -1 : 1;
			return 0;
		});
		const digest = createHash('sha256').update(JSON.stringify(pairs)).digest('hex');
		return { version: live.version, count: pairs.length, etag: String(revision), digest };
	}

	private async assertCoverage(tx: ClientSession, live: Scope, staged: Scope) {
		const ordered = (owner: Scope) =>
			this.sessions.find(match(owner), {
				session: tx,
				projection: {
					'_id': 0,
					'roomId': 1,
					'sessionId': 1,
					'data.first_message_index': 1,
					'data.is_verified': 1,
					'earlier.first_message_index': 1,
				},
				sort: { roomId: 1, sessionId: 1 },
				batchSize: pageSize,
			});
		// Every live pair must occur in the same order, but the stage may contain extra sessions.
		const required = ordered(live);
		try {
			let entry = await required.next();
			if (!entry) return;
			for await (const candidate of ordered(staged)) {
				if (candidate.roomId !== entry.roomId || candidate.sessionId !== entry.sessionId) continue;
				const losesHistory = (candidate.earlier ?? candidate.data).first_message_index > (entry.earlier ?? entry.data).first_message_index;
				const losesTrust =
					entry.data.is_verified && (!candidate.data.is_verified || candidate.data.first_message_index > entry.data.first_message_index);
				if (losesHistory || losesTrust) throw new MatrixError('M_INVALID_PARAM', 'Incomplete Matrix backup');
				entry = await required.next();
				if (!entry) return;
			}
			throw new MatrixError('M_INVALID_PARAM', 'Incomplete Matrix backup');
		} finally {
			await required.close();
		}
	}

	private async totals(tx: ClientSession, owner: Scope) {
		const totals = await this.sessions
			.aggregate<{ count: number; revision: number }>(
				[{ $match: match(owner) }, { $group: { _id: null, count: { $sum: 1 }, revision: { $sum: '$revision' } } }],
				{ session: tx },
			)
			.next();
		return { count: totals?.count ?? 0, etag: String(totals?.revision ?? 0) };
	}

	private async restore(tx: ClientSession, owner: Scope, after?: string) {
		const start = after ? 1 : 0;
		const limit = start + pageSize + 1;
		const page = await this.sessions
			.find(
				{ ...match(owner), ...(after && { _id: { $gte: after } }) },
				{
					session: tx,
					projection: { _id: 1, roomId: 1, sessionId: 1, data: 1, earlier: 1 },
					sort: { _id: 1 },
					batchSize: limit,
					limit,
				},
			)
			.toArray();
		if (after && page[0]?._id !== after) throw new MatrixError('M_INVALID_PARAM', 'Invalid Matrix backup cursor');
		const next = page.length === limit ? page[limit - 2]._id : undefined;
		return { ...sessionPage(page, start), ...(next && { next }) };
	}
}
