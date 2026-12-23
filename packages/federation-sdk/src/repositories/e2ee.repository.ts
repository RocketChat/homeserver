import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import { encodeCanonicalJson } from '@rocket.chat/federation-crypto';
import type { ClientSession, Collection, Db, Filter, MongoClient } from 'mongodb';

import { ControlRepository } from './control.repository';
import { dehydratedPage, pageSequence, pageToken, validateDehydratedDevice } from './dehydrated-device';
import { documentBudget, storageLimits, type StorageLimits } from './storage-policy';
import { VaultRepository } from './vault.repository';
import { createWriterQueue } from './writer-queue';
import { MatrixError } from '../matrix-error';
import { object, publicKey, signingPublicKey, verifiedSignature } from '../utils/matrix-keys';

type Json = Record<string, unknown>;
type Device =
	| { id: string; json: string; displayName?: string; approved?: true; revoked?: never; dehydrated?: never }
	| { id: string; json: string; dehydrated: true; approved?: never; revoked?: never }
	| { id: string; revoked: number; identityReset?: true; json?: never; approved?: never; dehydrated?: never };
export type DeviceStatus = 'unknown' | 'active' | 'pending' | 'revoked' | 'dehydrated';
export type DeviceList = {
	user_id: string;
	stream_id: number;
	master_key?: Json;
	self_signing_key?: Json;
	devices: { device_id: string; keys: Json }[];
};
export type KeyQuery = {
	device_keys: Record<string, Record<string, Json>>;
	master_keys: Record<string, Json>;
	self_signing_keys: Record<string, Json>;
	user_signing_keys?: Record<string, Json>;
};
type Announcement = { deviceId: string; deleted: boolean; previous?: number };
export type DeviceUpdate = Announcement & { userId: string; stream: number };
// A remote server can expose a global cursor. Pin authorization to the cursor that introduced this user's snapshot.
export type Revision = { stream: number; remote?: number; snapshotStream?: number; gap?: boolean; snapshot?: string };
type Directory = Revision & {
	_id: string;
	outbox?: Announcement;
	cleanup?: { id: string; epoch: string }[];
	vaultFence?: number;
	admissionFence?: number;
	signingDigest?: string;
	devices?: Device[];
	master?: string;
	self?: string;
	userSigning?: string;
	reset?: { receipt: string; previousEpoch: string; stream: number; cleanup?: { deviceId: string; master: string } };
	bootstrap?: string;
	retired?: string[];
	trust?: Record<string, { binding: string; signature: string }>;
};
type UploadedKey = { scope: string; algorithm: string; fallback: boolean; name: string; json: string };
type DeviceKey = UploadedKey & { _id: string; used?: boolean; seen?: string[] };
type Mailbox = {
	_id: string;
	sequence: number;
	secret: string;
	data?: Json;
	chargedKeys?: number;
	chargedMessages?: number;
	keyFence?: number;
};
type Delivery = { _id: string; scope: string; sequence: number; sender: string; json: string };
type Cursor = { received: number[]; streams: Record<string, number> };

const pageSize = 100;
const receiptBatch = 256;
const receiptIndex = 'unaccounted_spent';

/** Share a fixed budget across requests. A failed batch must drain before the caller can retry. */
export class KeyWorkPool {
	private active = 0;

	private readonly waiting: { size: number; resume: () => void }[] = [];

	constructor(private readonly limit = 8) {}

	private async reserve<T>(size: number, work: (queued: boolean) => Promise<T>) {
		const queued = this.waiting.length > 0 || this.active + size > this.limit;
		if (queued) {
			const { promise, resolve } = Promise.withResolvers<void>();
			this.waiting.push({ size, resume: resolve });
			await promise;
		} else {
			this.active += size;
		}
		try {
			return await work(queued);
		} finally {
			this.active -= size;
			while (this.waiting.length && this.active + this.waiting[0].size <= this.limit) {
				const next = this.waiting[0];
				this.waiting.shift();
				this.active += next.size;
				next.resume();
			}
		}
	}

	run<T>(work: () => Promise<T>) {
		return this.reserve(1, work);
	}

	async each<T>(
		items: Iterable<T>,
		work: (item: T) => Promise<void>,
		before?: (batch: T[], deferred: boolean, slots: number) => Promise<void>,
		preparationWidth = 0,
	) {
		const batch: T[] = [];
		let deferred = false;
		const dispatch = () => {
			const slots = Math.min(this.limit, Math.max(batch.length, preparationWidth));
			return this.reserve(slots, async (queued) => {
				if (before) await before(batch, deferred || queued, slots);
				const results = await Promise.allSettled(batch.map(work));
				for (const result of results) {
					if (result.status === 'rejected') throw result.reason;
				}
			});
		};
		for await (const item of items) {
			batch.push(item);
			if (batch.length === this.limit) {
				await dispatch();
				batch.length = 0;
				deferred = true;
			}
		}
		if (batch.length) await dispatch();
	}
}

export const deviceWork = new KeyWorkPool();

const digest = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('base64url');

function deviceScope(userId: string, deviceId: string, epoch?: string) {
	return epoch ? digest(userId, deviceId, epoch) : digest(userId, deviceId);
}

// Slot zero belongs to the identity's founding device even after revocation.
function primary(userId: string, deviceId: string) {
	return { '_id': userId, 'devices.0.id': deviceId, 'devices.0.revoked': { $exists: false } };
}

function active(userId: string, deviceId: string) {
	return {
		_id: userId,
		$or: [primary(userId, deviceId), { devices: { $elemMatch: { id: deviceId, approved: true as const } } }],
	};
}

function deviceName(value: unknown) {
	if (typeof value !== 'string' || /[\p{Cc}\p{Bidi_Control}]/u.test(value)) {
		throw new MatrixError('M_INVALID_PARAM', 'Invalid Matrix device name');
	}
	const name = value.trim();
	if (!name || name.length > 100) throw new MatrixError('M_INVALID_PARAM', 'Invalid Matrix device name');
	return name;
}

// Promotion must preserve the login's latest name, even if it changed after the signing proof was read.
function currentLogin(deviceId: string) {
	return { $first: { $filter: { input: '$devices', cond: { $eq: ['$$this.id', { $literal: deviceId }] } } } };
}

function statusOf(list: Directory | null, device: Device | undefined): DeviceStatus {
	if (!device) return 'unknown';
	if (device.revoked !== undefined) return 'revoked';
	if (device.dehydrated) return 'dehydrated';
	return device === list?.devices?.[0] || device.approved ? 'active' : 'pending';
}

function recipient(status: DeviceStatus) {
	return status === 'active' || status === 'dehydrated';
}

function deviceList(userId: string, list: Directory | null, pending?: boolean | string): DeviceList {
	const devices: DeviceList['devices'] = [];
	for (const device of list?.devices ?? []) {
		if (device.revoked !== undefined) continue;
		if (device.dehydrated) {
			if (pending !== undefined) continue;
		} else if (pending !== true && pending !== device.id && statusOf(list, device) !== 'active') continue;
		devices.push({ device_id: device.id, keys: JSON.parse(device.json) });
	}
	return {
		user_id: userId,
		stream_id: list?.stream ?? 0,
		...(list?.master && { master_key: JSON.parse(list.master) as Json }),
		...(list?.self && { self_signing_key: JSON.parse(list.self) as Json }),
		devices,
	};
}

function addKeys(result: KeyQuery, list: DeviceList, ids: string[] = []) {
	const { user_id, devices, master_key, self_signing_key } = list;
	if (master_key && self_signing_key) {
		result.master_keys[user_id] = master_key;
		result.self_signing_keys[user_id] = self_signing_key;
	}
	result.device_keys[user_id] = Object.fromEntries(
		devices.filter(({ device_id }) => !ids.length || ids.includes(device_id)).map(({ device_id, keys }) => [device_id, keys]),
	);
}

async function signingKey(record: Json, userId: string, usage: string, signerId: string, signer: string) {
	const key = signingPublicKey(record, userId, usage);
	const signature = await verifiedSignature(record, userId, signerId, signer);
	const json = encodeCanonicalJson({
		user_id: userId,
		usage: [usage],
		keys: record.keys,
		signatures: { [userId]: { [signerId]: signature } },
	});
	return { key, json };
}

async function signingChain(userId: string, deviceId: string, registered: Json, body: Json) {
	const id = `ed25519:${deviceId}`;
	const signer = publicKey(object(registered.keys)[id]);
	const master = await signingKey(object(body.master_key), userId, 'master', id, signer);
	const self = await signingKey(object(body.self_signing_key), userId, 'self_signing', `ed25519:${master.key}`, master.key);
	const user =
		body.user_signing_key === undefined
			? undefined
			: await signingKey(object(body.user_signing_key), userId, 'user_signing', `ed25519:${master.key}`, master.key);
	return { signer, master, self, user };
}

function signedTarget(body: Json, userId: string) {
	const entries = object(body[userId]);
	const ids = Object.keys(entries);
	if (Object.keys(body).length !== 1 || ids.length !== 1) throw new MatrixError('M_INVALID_PARAM', 'Invalid Matrix signing target');
	const [targetId] = ids;
	return { targetId, signed: object(entries[targetId]) };
}

async function signedDevice(current: Json, signed: Json, userId: string, key: string, original?: Json) {
	const { signatures, unsigned: _unsigned, ...payload } = current;
	const { signatures: _submitted, unsigned: _ignored, ...received } = signed;
	if (encodeCanonicalJson(payload) !== encodeCanonicalJson(received)) {
		throw new MatrixError('M_FORBIDDEN', 'Cannot change Matrix device during signing');
	}
	const keyId = `ed25519:${key}`;
	const signature = await verifiedSignature(signed, userId, keyId, key);
	const existing = original ?? object(signatures);
	const merged = { ...existing, [userId]: { ...object(existing[userId]), [keyId]: signature } };
	return JSON.stringify({ ...current, signatures: merged });
}

function sign(secret: string, payload: string) {
	return createHmac('sha256', secret).update(payload).digest('base64url');
}

function readCursor(secret: string, token: string): Cursor {
	const payload = token.slice(0, token.indexOf('.'));
	const expected = Buffer.from(`${payload}.${sign(secret, payload)}`);
	const received = Buffer.from(token);
	if (expected.length !== received.length || !timingSafeEqual(expected, received)) {
		throw new MatrixError('M_INVALID_PARAM', 'Invalid Matrix device sync token');
	}
	return JSON.parse(Buffer.from(payload, 'base64url').toString());
}

export class E2EERepository {
	readonly vault: VaultRepository;

	readonly control: ControlRepository;

	private readonly directory: Collection<Directory>;

	private readonly keys: Collection<DeviceKey>;

	private readonly mailboxes: Collection<Mailbox>;

	private readonly inbox: Collection<Delivery>;

	private readonly withMailboxWriters = createWriterQueue();

	private indexes?: Promise<unknown>;

	private readonly mongo: MongoClient;

	private readonly limits: StorageLimits;

	constructor(db: Db, limits?: Partial<StorageLimits>) {
		this.mongo = (db as Db & { client: MongoClient }).client;
		this.limits = storageLimits(limits);
		this.directory = db.collection('matrix_device_lists');
		const lookup = async (userId: string, session?: ClientSession, fence = false) => {
			const projection = { trust: 0, retired: 0 };
			// A vault writer must conflict with concurrent device revocation and identity reset.
			const list =
				session && fence
					? await this.directory.findOneAndUpdate(
							{ _id: userId },
							{ $inc: { vaultFence: 1 } },
							{ session, projection, returnDocument: 'after' },
					  )
					: await this.directory.findOne({ _id: userId }, { session, projection });
			return {
				...deviceList(userId, list, false),
				dehydratedDeviceId: list?.devices?.find((device) => device.dehydrated)?.id,
				identityReset: Boolean(list?.reset),
				vaultFence: list?.vaultFence ?? 0,
			};
		};
		this.vault = new VaultRepository(db, lookup, this.putDehydratedDevice.bind(this), this.limits);
		this.control = new ControlRepository(db, (userId, deviceId) => this.deviceState(userId, deviceId));
		this.keys = db.collection('matrix_device_keys');
		this.mailboxes = db.collection('matrix_device_mailboxes');
		this.inbox = db.collection('matrix_device_inbox');
	}

	private ensureIndexes() {
		this.indexes ??= this.createIndexes();
		return this.indexes;
	}

	// A cold sync must stay within its single Mongo slot even during index initialization.
	private async createIndexes() {
		const live = { scope: { $exists: true } };
		const spent = { key: { spent: 1 } as const, sparse: true };
		const unaccounted = {
			key: { spent: 1, _id: 1 } as const,
			name: receiptIndex,
			partialFilterExpression: { spent: { $exists: true }, charged: null },
		};
		await this.directory.createIndex({ outbox: 1 }, { sparse: true });
		await this.keys.createIndexes([{ key: { scope: 1, fallback: 1, algorithm: 1 }, partialFilterExpression: live }, spent, unaccounted]);
		await this.inbox.createIndexes([{ key: { scope: 1, sequence: 1 }, partialFilterExpression: live }, spent, unaccounted]);
	}

	private async deviceState(userId: string, deviceId: string) {
		const list = await this.directory.findOne(
			{ _id: userId },
			{
				projection: {
					'devices.id': 1,
					'devices.approved': 1,
					'devices.revoked': 1,
					'devices.dehydrated': 1,
					'reset.receipt': 1,
					'bootstrap': 1,
				},
			},
		);
		const device = list?.devices?.find(({ id }) => id === deviceId);
		return { status: statusOf(list, device), epoch: list?.reset?.receipt, bootstrap: list?.bootstrap };
	}

	async status(userId: string, deviceId: string): Promise<DeviceStatus> {
		return (await this.deviceState(userId, deviceId)).status;
	}

	async wasIdentityReset(userId: string, deviceId: string): Promise<boolean> {
		// Pending-device retirement can share a stream with a reset; only an explicit reason belongs in the alert.
		return Boolean(
			await this.directory.findOne(
				{ _id: userId, devices: { $elemMatch: { id: deviceId, identityReset: true } } },
				{ projection: { _id: 1 } },
			),
		);
	}

	async *registeredDevices(userId?: string) {
		const filter = userId === undefined ? { 'devices.0': { $exists: true } } : { _id: userId };
		const projection = { 'devices.id': 1, 'devices.revoked': 1, 'devices.dehydrated': 1, 'cleanup': 1, 'reset': 1 };
		for await (const list of this.directory.find(filter, { projection })) {
			if (list.reset?.cleanup)
				await this.cleanReset(list._id, list.reset.cleanup.deviceId, list.reset.cleanup.master, list.reset, list.devices);
			for (const { id, epoch } of list.cleanup ?? []) {
				// eslint-disable-next-line no-await-in-loop -- Retirements update the same user's directory in cleanup order.
				await this.finishRetirement(list._id, id, epoch);
			}
			const deviceIds: string[] = [];
			let dehydratedDeviceId: string | undefined;
			for (const entry of list.devices ?? []) {
				if (entry.dehydrated) dehydratedDeviceId = entry.id;
				else if (entry.revoked === undefined) deviceIds.push(entry.id);
			}
			if (deviceIds.length || dehydratedDeviceId) yield { userId: list._id, deviceIds, ...(dehydratedDeviceId && { dehydratedDeviceId }) };
		}
	}

	async manage(userId: string, actorId?: string) {
		const list = await this.directory.findOne({ _id: userId }, { projection: { trust: 0, retired: 0 } });
		let actor: DeviceStatus = 'active';
		if (actorId !== undefined) {
			const device = list?.devices?.find(({ id }) => id === actorId);
			actor = statusOf(list, device);
			if (actor !== 'active' && actor !== 'pending') throw new MatrixError('M_INACTIVE_DEVICE', 'Invalid Matrix device');
		}
		const first = list?.devices?.[0];
		const primaryDeviceId = first?.revoked === undefined ? first?.id : undefined;
		const keys: KeyQuery = { device_keys: {}, master_keys: {}, self_signing_keys: {} };
		const visible = deviceList(userId, list, actor === 'active' ? true : actorId);
		addKeys(keys, visible);
		if (list?.userSigning) keys.user_signing_keys = { [userId]: JSON.parse(list.userSigning) };
		const devices = (list?.devices ?? []).flatMap((device) => {
			if (!Object.hasOwn(keys.device_keys[userId], device.id)) return [];
			const fingerprint = object(keys.device_keys[userId][device.id].keys)[`ed25519:${device.id}`] as string;
			return [
				{
					deviceId: device.id,
					fingerprint,
					status: statusOf(list, device),
					...('displayName' in device && { displayName: device.displayName }),
				},
			];
		});
		return { primaryDeviceId, devices, keys, notificationPending: Boolean(list?.outbox) };
	}

	async renameDevice(userId: string, actorId: string, body: Json) {
		const { deviceId } = body;
		if (typeof deviceId !== 'string' || !deviceId || Object.keys(body).length !== 2) {
			throw new MatrixError('M_INVALID_PARAM', 'Expected a device on this account');
		}
		const displayName = deviceName(body.displayName);
		const result = await this.directory.updateOne(
			{
				...active(userId, actorId),
				devices: { $elemMatch: { id: deviceId, revoked: { $exists: false }, dehydrated: { $exists: false } } },
			},
			{ $set: { 'devices.$[target].displayName': displayName } },
			{ arrayFilters: [{ 'target.id': deviceId }] },
		);
		if (!result.matchedCount) throw new MatrixError('M_INACTIVE_DEVICE', 'Invalid Matrix device');
		return result.modifiedCount > 0;
	}

	private async purge(scopes: string[]) {
		const scope = { $in: scopes };
		// Exact retry receipts are needed until their device epoch can no longer be used.
		const retired = { $or: [{ scope }, { spent: scope }] };
		// In-flight admissions must commit before the payload sweep or lose their mailbox fence and retry.
		await this.mailboxes.deleteMany({ _id: scope });
		await Promise.all([this.keys.deleteMany(retired), this.inbox.deleteMany(retired)]);
	}

	async revoke(userId: string, deviceId: string, actorId: string): Promise<number> {
		// Concurrent removals must not let two browsers revoke each other.
		if (actorId === deviceId) throw new MatrixError('M_FORBIDDEN', 'Cannot revoke the current Matrix device');
		const result = await this.tombstone(userId, deviceId, actorId);
		if (!result) throw new MatrixError('M_INACTIVE_DEVICE', 'Unknown Matrix device');
		return result.stream;
	}

	async retire(userId: string, deviceId: string) {
		const result = await this.tombstone(userId, deviceId);
		return result?.changed === true;
	}

	private async finishRetirement(userId: string, deviceId: string, epoch: string) {
		await Promise.all([this.purge([deviceScope(userId, deviceId, epoch)]), this.control.purge(userId, deviceId)]);
		await this.directory.updateOne({ _id: userId }, { $pull: { cleanup: { id: deviceId, epoch } } });
	}

	private async tombstone(userId: string, deviceId: string, actorId?: string) {
		const actor = actorId === undefined ? { _id: userId } : active(userId, actorId);
		const target = { $literal: deviceId };
		// Pending devices were never public. Retiring one must not reveal it or supersede an earlier public update.
		const published = {
			$or: [
				{ $eq: [{ $first: '$devices.id' }, target] },
				{
					$in: [
						target,
						{
							$map: { input: { $filter: { input: '$devices', cond: { $or: ['$$this.approved', '$$this.dehydrated'] } } }, in: '$$this.id' },
						},
					],
				},
			],
		};
		const deletion = { deviceId: target, deleted: true, previous: { $cond: ['$outbox', '$$REMOVE', '$stream'] } };
		const updated = await this.directory.findOneAndUpdate(
			{ ...actor, devices: { $elemMatch: { id: deviceId, revoked: { $exists: false } } } },
			[
				{
					$set: {
						stream: { $cond: [published, { $add: ['$stream', 1] }, '$stream'] },
						outbox: { $cond: [published, deletion, '$outbox'] },
						// A crash after revocation must not orphan the retired device's keys and mailbox.
						cleanup: { $concatArrays: [{ $ifNull: ['$cleanup', []] }, [{ id: target, epoch: { $ifNull: ['$reset.receipt', ''] } }]] },
					},
				},
				{
					$set: {
						devices: {
							$map: {
								input: '$devices',
								in: { $cond: [{ $eq: ['$$this.id', target] }, { id: '$$this.id', revoked: '$stream' }, '$$this'] },
							},
						},
					},
				},
			],
			{ returnDocument: 'after', projection: { stream: 1, reset: 1 } },
		);
		const result =
			updated ?? (await this.directory.findOne(actor, { projection: { devices: { $elemMatch: { id: deviceId } }, reset: 1 } }));
		const stream = updated?.stream ?? result?.devices?.[0]?.revoked;
		if (stream === undefined) return;
		await this.finishRetirement(userId, deviceId, result?.reset?.receipt ?? '');
		return { stream, changed: Boolean(updated) };
	}

	// A writer that overlapped the tombstone must discard late inserts too.
	private async afterWrite(userId: string, deviceId: string, scope: string, epoch?: string) {
		const current = await this.deviceState(userId, deviceId);
		if (current.status === 'revoked' || epoch !== current.epoch) {
			await this.purge([scope]);
			return 'revoked';
		}
		return current.status;
	}

	private async publish(userId: string, deviceId: string, identity: Json, session: ClientSession, displayName?: string) {
		const keys = object(identity.keys);
		const names = [`ed25519:${deviceId}`, `curve25519:${deviceId}`];
		if (
			identity.user_id !== userId ||
			identity.device_id !== deviceId ||
			names.some((name) => typeof keys[name] !== 'string' || !keys[name])
		) {
			throw new MatrixError('M_INVALID_PARAM', 'Invalid Matrix device identity');
		}
		const identityRecord = { id: deviceId, json: JSON.stringify(identity) };
		if (Buffer.byteLength(deviceId) > 255 || Buffer.byteLength(identityRecord.json) > 32 * 1024) {
			throw new MatrixError('M_INVALID_PARAM', 'Matrix device identity at capacity');
		}
		await this.directory.updateOne({ _id: userId }, { $setOnInsert: { stream: 0, devices: [] } }, { session, upsert: true });
		const devices = { $ifNull: ['$devices', []] };
		// Only an interrupted bootstrap can replace slot zero; a published signing root always requires approval or recovery.
		const first = {
			$let: {
				vars: { founder: { $first: devices } },
				in: { $and: [{ $not: ['$master'] }, { $or: [{ $not: ['$$founder'] }, '$$founder.revoked'] }] },
			},
		};
		const registration = { $literal: displayName ? { ...identityRecord, displayName } : identityRecord };
		const founder = { $ifNull: [currentLogin(deviceId), registration] };
		const others = { $filter: { input: devices, cond: { $ne: ['$$this.id', { $literal: deviceId }] } } };
		const result = await this.directory.updateOne(
			{
				_id: userId,
				$or: [
					{
						'devices.id': { $ne: deviceId },
						'$expr': {
							$and: [{ $lt: [{ $size: devices }, this.limits.DEVICES] }, { $lt: [{ $bsonSize: '$$ROOT' }, documentBudget] }],
						},
					},
					{ 'master': { $exists: false }, 'devices.0.revoked': { $exists: true }, 'devices': { $elemMatch: identityRecord } },
				],
			},
			[
				{
					$set: {
						devices: { $cond: [first, { $concatArrays: [[founder], others] }, { $concatArrays: [devices, [registration]] }] },
						stream: { $cond: [first, { $add: ['$stream', 1] }, '$stream'] },
						outbox: { $cond: [first, { $literal: { deviceId, deleted: false } }, '$outbox'] },
					},
				},
			],
			{ session },
		);
		if (!result.modifiedCount) {
			const list = await this.directory.findOne({ _id: userId }, { session, projection: { devices: { $elemMatch: { id: deviceId } } } });
			const existing = list?.devices?.[0];
			if (!existing) throw new MatrixError('M_FORBIDDEN', 'Matrix device directory at capacity');
			if (existing.revoked !== undefined) throw new MatrixError('M_INACTIVE_DEVICE', 'Revoked Matrix device');
			if (existing.dehydrated) throw new MatrixError('M_INACTIVE_DEVICE', 'Invalid Matrix login device');
			const registered = object(JSON.parse(existing.json).keys);
			if (names.some((name) => registered[name] !== keys[name])) {
				throw new MatrixError('M_FORBIDDEN', 'Cannot replace Matrix device identity');
			}
		}
	}

	private async counts(scope: string, session?: ClientSession, unused?: string[]): Promise<Record<string, number>> {
		const inventory = this.keys.aggregate<{ _id: string; count?: number }>(
			[{ $match: { scope, fallback: false } }, { $group: { _id: '$algorithm', count: { $sum: 1 } } }],
			{ session },
		);
		// Keep the one-time key count covered by its index. Only fallback records need their used flag.
		if (unused) {
			inventory.addStage({
				$unionWith: {
					coll: this.keys.collectionName,
					pipeline: [{ $match: { scope, fallback: true, used: false } }, { $group: { _id: '$algorithm' } }],
				},
			});
		}
		const available: Record<string, number> = { signed_curve25519: 0 };
		for await (const { _id, count } of inventory) {
			if (count === undefined) unused?.push(_id);
			else available[_id] = count;
		}
		return available;
	}

	async upload(userId: string, deviceId: string, body: Json) {
		const { status, epoch } = await this.deviceState(userId, deviceId);
		if (status === 'dehydrated') throw new MatrixError('M_INACTIVE_DEVICE', 'Invalid Matrix login device');
		if (object(body.device_keys ?? {}).dehydrated === true) throw new MatrixError('M_INVALID_PARAM', 'Invalid Matrix login device');
		if (body.initial_device_display_name !== undefined && body.device_keys === undefined) {
			throw new MatrixError('M_INVALID_PARAM', 'Matrix device name requires device keys');
		}
		const displayName = body.initial_device_display_name === undefined ? undefined : deviceName(body.initial_device_display_name);
		const scope = deviceScope(userId, deviceId, epoch);
		const entries = (fallback: boolean, value: unknown) =>
			Object.entries(object(value ?? {})).map(([name, data]) => {
				const separator = name.indexOf(':');
				if (separator < 1 || separator === name.length - 1) {
					throw new MatrixError('M_INVALID_PARAM', 'Invalid Matrix key id');
				}
				const json = JSON.stringify(data);
				if (Buffer.byteLength(name) > 255 || Buffer.byteLength(json) > 16 * 1024)
					throw new MatrixError('M_INVALID_PARAM', 'Matrix key at capacity');
				return { scope, algorithm: name.slice(0, separator), fallback, name, json };
			});
		const once = entries(false, body.one_time_keys);
		const fallbacks = entries(true, body.fallback_keys);
		await this.ensureIndexes();
		if (body.device_keys === undefined && (status === 'unknown' || status === 'revoked'))
			throw new MatrixError('M_INACTIVE_DEVICE', 'Invalid Matrix device');
		if (body.device_keys === undefined && !once.length && !fallbacks.length) return { one_time_key_counts: await this.counts(scope) };
		return this.mongo.withSession((session) =>
			session.withTransaction(async () => {
				if (body.device_keys !== undefined) await this.publish(userId, deviceId, object(body.device_keys), session, displayName);
				if (once.length || fallbacks.length) {
					const list = await this.directory.findOne(
						{
							'_id': userId,
							'reset.receipt': epoch ?? { $exists: false },
							'devices': { $elemMatch: { id: deviceId, revoked: { $exists: false } } },
						},
						{ session, projection: { bootstrap: 1 } },
					);
					if (!list) throw new MatrixError('M_INACTIVE_DEVICE', 'Revoked Matrix device');
					const mailbox = await this.mailboxes.findOneAndUpdate(
						{ _id: scope },
						{ $inc: { keyFence: 1 } },
						{ session, projection: { chargedKeys: 1 } },
					);
					if (!mailbox) await this.createMailbox(session, userId, scope, list.bootstrap, 0);
					await this.admitKeys(session, scope, mailbox?.chargedKeys ?? 0, once, fallbacks);
				}
				return { one_time_key_counts: await this.counts(scope, session) };
			}),
		);
	}

	/** Reading a page never consumes it. A failed restore can restart from the sealed pickle. */
	async readDehydratedDevice(userId: string, actor: string, body?: Json): Promise<Json> {
		const page = body && dehydratedPage.safeParse(body);
		if (page && !page.success) throw new MatrixError('M_INVALID_PARAM', 'Invalid Matrix dehydrated page');
		return this.mongo.withSession({ snapshot: true }, async (session) => {
			const list = await this.directory.findOne(active(userId, actor), {
				session,
				projection: { 'devices': { $elemMatch: { dehydrated: true } }, 'reset.receipt': 1 },
			});
			if (!list) throw new MatrixError('M_INACTIVE_DEVICE', 'Inactive Matrix device');
			const device_id = list.devices?.[0]?.id;
			if (page && page.data.device_id !== device_id) throw new MatrixError('M_STALE_REVISION', 'Stale Matrix dehydrated device');
			if (!device_id) return {};
			const scope = deviceScope(userId, device_id, list.reset?.receipt);
			const mailbox = await this.mailboxes.findOne({ _id: scope }, { session, projection: page ? { secret: 1 } : { data: 1 } });
			if (!mailbox) throw new Error('Missing Matrix dehydrated mailbox');
			if (!page) return { device_id, device_data: mailbox.data };
			const after = page.data.next_batch ? pageSequence(mailbox.secret, actor, page.data.next_batch) : 0;
			const batch = await this.inbox
				.find({ scope, sequence: { $gt: after } }, { session, projection: { sequence: 1, json: 1 } })
				.sort({ sequence: 1 })
				.limit(pageSize)
				.toArray();
			const next_batch = pageToken(mailbox.secret, actor, batch.at(-1)?.sequence ?? after);
			return { events: batch.map(({ json }) => JSON.parse(json)), next_batch };
		});
	}

	/** The vault and mailbox fences make rotation conflict with both recovery changes and late key delivery. */
	private async putDehydratedDevice(session: ClientSession, userId: string, actor: string, version: string, body: Json) {
		const list = await this.directory.findOne(active(userId, actor), {
			session,
			projection: { 'devices': 1, 'self': 1, 'stream': 1, 'reset.receipt': 1 },
		});
		if (!list?.self || !list.devices) throw new MatrixError('M_INACTIVE_DEVICE', 'Inactive Matrix device');
		const self = signingPublicKey(JSON.parse(list.self), userId, 'self_signing');
		const { device_id, previous_device_id, next_batch, device_data, entry, keys } = await validateDehydratedDevice(
			body,
			userId,
			self,
			version,
			this.limits.DEVICE_KEYS,
		);
		const previous = list.devices.find((device) => device.dehydrated)?.id;
		if ((previous ?? null) !== previous_device_id || Boolean(previous) !== Boolean(next_batch))
			throw new MatrixError('M_STALE_REVISION', 'Stale Matrix dehydrated device');
		if (list.devices.length >= this.limits.DEVICES) throw new MatrixError('M_FORBIDDEN', 'Matrix device directory at capacity');
		const epoch = list.reset?.receipt;
		for (const device of list.devices) {
			if (device.id === device_id || (device.json && JSON.parse(device.json).keys[`curve25519:${device.id}`] === device_id)) {
				throw new MatrixError('M_INVALID_PARAM', 'Duplicate Matrix dehydrated device');
			}
		}
		if (previous && next_batch) {
			const scope = deviceScope(userId, previous, epoch);
			const mailbox = await this.mailboxes.findOneAndDelete({ _id: scope }, { session, projection: { secret: 1, sequence: 1 } });
			if (!mailbox || pageSequence(mailbox.secret, actor, next_batch) !== mailbox.sequence)
				throw new MatrixError('M_STALE_REVISION', 'Stale Matrix dehydrated device');
			await this.keys.deleteMany({ $or: [{ scope }, { spent: scope }] }, { session });
			await this.inbox.deleteMany({ scope }, { session });
		}
		const stream = list.stream + 1;
		const devices: Device[] = list.devices.map((device) => (device.dehydrated ? { id: device.id, revoked: stream } : device));
		devices.push(entry);
		const result = await this.directory.updateOne(
			{ _id: userId, $expr: { $lt: [{ $bsonSize: '$$ROOT' }, documentBudget] } },
			{ $set: { devices, stream, outbox: { deviceId: device_id, deleted: false } } },
			{ session },
		);
		if (!result.modifiedCount) throw new MatrixError('M_FORBIDDEN', 'Matrix device directory at capacity');
		const scope = deviceScope(userId, device_id, epoch);
		await this.mailboxes.insertOne(
			{ _id: scope, secret: randomBytes(32).toString('base64url'), data: device_data, sequence: 0 },
			{ session },
		);
		await this.ensureIndexes();
		await this.admitKeys(session, scope, 0, ...keys(scope));
		return { device_id };
	}

	// Only immutable spent receipts can be cached across a downgrade. Older writers can still add live or uncharged rows.
	private async chargeSpent(session: ClientSession, scope: string, field: 'chargedKeys' | 'chargedMessages', remaining: number) {
		const keys = field === 'chargedKeys';
		const collection = keys ? this.keys : this.inbox;
		const pending = { spent: scope, charged: null };
		const options = { session, hint: receiptIndex };
		const count = remaining < 0 ? 0 : await collection.countDocuments(pending, { ...options, limit: remaining + 1 });
		if (count > remaining)
			throw new MatrixError('M_FORBIDDEN', keys ? 'Matrix key history at capacity' : 'Matrix mailbox history at capacity');
		if (count < receiptBatch) return;
		// Cap the write set even if a legacy epoch has years of receipts. Keep every digest and its retirement scope.
		const batch = await collection
			.aggregate<{ _id: string }>([{ $match: pending }, { $limit: receiptBatch }, { $project: { _id: 1 } }], options)
			.toArray();
		await collection.updateMany({ _id: { $in: batch.map(({ _id }) => _id) } }, { $set: { charged: true } }, { session });
		await this.mailboxes.updateOne({ _id: scope }, { $inc: { [field]: batch.length } }, { session });
	}

	private async admitKeys(session: ClientSession, scope: string, charged: number, once: UploadedKey[], fallbacks: UploadedKey[]) {
		let inserted = 0;
		if (once.length) {
			const result = await this.keys.bulkWrite(
				once.map((key) => ({
					updateOne: { filter: { _id: digest(scope, 'once', key.name) }, update: { $setOnInsert: key }, upsert: true },
				})),
				{ session },
			);
			inserted = result.upsertedCount;
		}
		let added = inserted;
		for await (const key of fallbacks) {
			const _id = digest(scope, 'fallback', key.algorithm);
			const current = await this.keys.findOne<{ seen?: string[]; name: string; bytes: number }>(
				{ _id },
				{ session, projection: { seen: 1, name: 1, bytes: { $bsonSize: '$$ROOT' } } },
			);
			const seen = current?.seen ?? (current ? [current.name] : []);
			// A replay must not revive a replaced fallback or reset its used flag.
			if (seen.includes(key.name)) continue;
			if (seen.length >= this.limits.FALLBACK_VERSIONS || (current && current.bytes >= documentBudget)) {
				throw new MatrixError('M_FORBIDDEN', 'Matrix fallback key history at capacity');
			}
			seen.push(key.name);
			await this.keys.replaceOne({ _id }, { ...key, used: false, seen }, { session, upsert: true });
			if (!current) inserted++;
			added++;
		}
		if (!added) return;
		const remaining = this.limits.KEY_IDS - charged;
		const threshold = inserted ? Math.min(this.limits.DEVICE_KEYS, remaining) : remaining;
		const live = (await this.keys
			.aggregate(
				[
					{ $match: { scope } },
					{ $limit: Math.max(1, threshold + 1) },
					{ $group: { _id: null, slots: { $sum: 1 }, ids: { $sum: { $cond: ['$seen', { $size: '$seen' }, 1] } } } },
				],
				{ session },
			)
			.next()) as { slots: number; ids: number };
		if (inserted && live.slots > this.limits.DEVICE_KEYS) throw new MatrixError('M_FORBIDDEN', 'Matrix device inventory at capacity');
		await this.chargeSpent(session, scope, 'chargedKeys', remaining - live.ids);
	}

	signing(userId: string, deviceId: string, body: Json) {
		return this.publishSigning(userId, deviceId, body);
	}

	/** Publish a new identity and its founding device together, including on retry after an interrupted setup. */
	private async publishSigning(userId: string, deviceId: string, body: Json, proof?: Json) {
		const actor = primary(userId, deviceId);
		const list = await this.directory.findOne(actor, { projection: { devices: { $slice: 1 }, _id: 1 } });
		const first = list?.devices?.[0];
		if (!first || first.revoked !== undefined) {
			throw new MatrixError('M_FORBIDDEN', 'Only the first device may publish signing keys');
		}
		const registered = JSON.parse(first.json);
		const { master, self, user } = await signingChain(userId, deviceId, registered, body);
		const pair = { master: master.json, self: self.json };
		const keys = user ? { ...pair, userSigning: user.json } : pair;
		// Older identities may add the missing public key, but cannot rotate any part of the chain.
		const allowed: Filter<Directory>[] = [{ master: { $exists: false } }];
		if (user) allowed.push({ ...pair, userSigning: { $exists: false } });
		let approval: { 'devices.0.json': string; 'devices.0.approved': true } | undefined;
		if (proof) {
			const { targetId, signed } = signedTarget(proof, userId);
			if (!user || targetId !== deviceId || Object.keys(body).length !== 3) {
				throw new MatrixError('M_INVALID_PARAM', 'Expected the founding device and its signing chain');
			}
			const json = await signedDevice(registered, signed, userId, self.key);
			approval = { 'devices.0.json': json, 'devices.0.approved': true };
			allowed.push(keys);
		}
		const result = await this.directory.updateOne(
			{
				...actor,
				$or: allowed,
				...(approval && { 'devices.0.json': first.json, 'devices.0.approved': { $ne: true as const } }),
			},
			{ $set: { ...keys, ...approval, outbox: { deviceId, deleted: false } }, $inc: { stream: 1 } },
		);
		if (!result.modifiedCount && !(await this.directory.findOne({ ...actor, ...keys, ...approval }, { projection: { _id: 1 } }))) {
			throw new MatrixError('M_FORBIDDEN', 'Cannot replace Matrix signing keys');
		}
		return {};
	}

	// A receipt is also the mailbox epoch. A crash after the CAS cannot expose any previous queue.
	async resetIdentity(userId: string, deviceId: string, body: Json) {
		const previous = publicKey(body.previousMaster);
		const signing = object(body.signing);
		const { signed, targetId } = signedTarget(object(body.signatures), userId);
		if (targetId !== deviceId || Object.keys(body).length !== 3 || Object.keys(signing).length !== 3) {
			throw new MatrixError('M_INVALID_PARAM', 'Invalid Matrix identity reset');
		}
		const receipt = digest(userId, deviceId, encodeCanonicalJson(body));
		const list = await this.directory.findOne(
			{ _id: userId },
			{ projection: { devices: { $elemMatch: { id: deviceId } }, master: 1, self: 1, userSigning: 1, retired: 1, reset: 1 } },
		);
		const actor = list?.devices?.[0];
		if (!list?.master || !list.self || !actor || actor.dehydrated || actor.revoked !== undefined)
			throw new MatrixError('M_INACTIVE_DEVICE', 'Invalid Matrix reset actor');
		if (list.reset?.receipt === receipt) {
			return this.finishReset(userId, deviceId, previous, receipt);
		}
		const root = signingPublicKey(JSON.parse(list.master), userId, 'master');
		if (previous !== root) throw new MatrixError('M_STALE_REVISION', 'Stale Matrix identity');
		if (list.reset?.cleanup) {
			const { cleanup, receipt } = list.reset;
			await this.finishReset(userId, cleanup.deviceId, cleanup.master, receipt, true);
		}
		const registered = JSON.parse(actor.json) as Json;
		const { signer, master, self, user } = await signingChain(userId, deviceId, registered, signing);
		if (!user) throw new MatrixError('M_INVALID_PARAM', 'Expected Matrix user signing key');
		const retired = [...(list.retired ?? []), root, signingPublicKey(JSON.parse(list.self), userId, 'self_signing')];
		if (list.userSigning) retired.push(signingPublicKey(JSON.parse(list.userSigning), userId, 'user_signing'));
		if (retired.length > this.limits.RETIRED_KEYS) throw new MatrixError('M_FORBIDDEN', 'Matrix signing history at capacity');
		const fresh = [master.key, self.key, user.key];
		if (new Set(fresh).size !== fresh.length || fresh.some((key) => key === signer || retired.includes(key))) {
			throw new MatrixError('M_INVALID_PARAM', 'Expected fresh Matrix signing keys');
		}
		const id = `ed25519:${deviceId}`;
		const signature = await verifiedSignature(registered, userId, id, signer);
		const json = await signedDevice(registered, signed, userId, self.key, { [userId]: { [id]: signature } });
		const stream = { $add: ['$stream', 1] };
		const siblings = { $filter: { input: '$devices', cond: { $ne: ['$$this.id', { $literal: deviceId }] } } };
		await this.directory.updateOne(
			{
				_id: userId,
				master: list.master,
				self: list.self,
				$expr: { $lt: [{ $bsonSize: '$$ROOT' }, documentBudget + 1024 * 1024] },
				userSigning: list.userSigning ?? { $exists: false },
				devices: { $elemMatch: { id: deviceId, revoked: { $exists: false } } },
			},
			[
				{
					$set: {
						master: master.json,
						self: self.json,
						userSigning: user.json,
						retired,
						trust: '$$REMOVE',
						stream,
						reset: { receipt, previousEpoch: list.reset?.receipt ?? '', stream, cleanup: { $literal: { deviceId, master: previous } } },
						outbox: { $literal: { deviceId, deleted: false } },
						devices: {
							$concatArrays: [
								[{ $mergeObjects: [currentLogin(deviceId), { $literal: { json, approved: true } }] }],
								{
									$map: {
										input: siblings,
										in: {
											$cond: ['$$this.revoked', '$$this', { id: '$$this.id', revoked: stream, identityReset: true }],
										},
									},
								},
							],
						},
					},
				},
			],
		);
		return this.finishReset(userId, deviceId, previous, receipt);
	}

	private async finishReset(userId: string, deviceId: string, previous: string, receipt: string, cleanupOnly = false) {
		const list = await this.directory.findOne(
			{ ...(cleanupOnly ? { _id: userId } : primary(userId, deviceId)), 'reset.receipt': receipt },
			{ projection: { 'devices.id': 1, 'devices.revoked': 1, 'reset': 1 } },
		);
		if (!list?.reset || !list.devices) throw new MatrixError('M_STALE_REVISION', 'Stale Matrix identity');
		return this.cleanReset(userId, deviceId, previous, list.reset, list.devices);
	}

	private async cleanReset(
		userId: string,
		deviceId: string,
		previous: string,
		reset: NonNullable<Directory['reset']>,
		devices: Device[] = [],
	) {
		const { previousEpoch, stream, receipt } = reset;
		const ids = devices.filter(({ id, revoked }) => id === deviceId || revoked === stream).map(({ id }) => id);
		await Promise.all([
			this.purge(ids.map((id) => deviceScope(userId, id, previousEpoch))),
			this.vault.invalidate(userId, previous),
			deviceWork.each(ids, (id) => this.control.purge(userId, id, id === deviceId ? previousEpoch : undefined)),
		]);
		await this.directory.updateOne({ '_id': userId, 'reset.receipt': receipt }, { $unset: { 'reset.cleanup': '' } });
		return {};
	}

	async trustSign(userId: string, deviceId: string, signatures: Json, master: Json) {
		const peer = master.user_id;
		if (typeof peer !== 'string' || peer === userId) throw new MatrixError('M_INVALID_PARAM', 'Invalid Matrix trust target');
		const { targetId, signed } = signedTarget(signatures, peer);
		if (signingPublicKey(master, peer, 'master') !== targetId || signingPublicKey(signed, peer, 'master') !== targetId) {
			throw new MatrixError('M_STALE_REVISION', 'Expected current Matrix master key');
		}
		const actor = active(userId, deviceId);
		const peerId = digest(peer);
		const path = `trust.${peerId}`;
		const list = await this.directory.findOne(actor, { projection: { userSigning: 1, [path]: 1 } });
		if (!list?.userSigning) throw new MatrixError('M_FORBIDDEN', 'Missing Matrix user signing key');
		const key = signingPublicKey(JSON.parse(list.userSigning), userId, 'user_signing');
		const signature = await verifiedSignature(signed, userId, `ed25519:${key}`, key);
		const { signatures: _submitted, ...payload } = signed;
		const proof = { binding: digest(key, peer, encodeCanonicalJson(payload)), signature };
		const previous = list.trust?.[peerId] ?? { $exists: false };
		const result = await this.directory.updateOne(
			{
				...actor,
				userSigning: list.userSigning,
				$and: [
					{ $or: [{ [path]: previous }, { [path]: proof }] },
					{
						$or: [
							{ [path]: { $exists: true } },
							{
								$expr: {
									$and: [
										{ $lt: [{ $size: { $objectToArray: { $ifNull: ['$trust', {}] } } }, this.limits.TRUST_PEERS] },
										{ $lt: [{ $bsonSize: '$$ROOT' }, documentBudget] },
									],
								},
							},
						],
					},
				],
			},
			{ $set: { [path]: proof } },
		);
		if (!result.matchedCount) throw new MatrixError('M_STALE_REVISION', 'Stale Matrix trust signature or directory at capacity');
		return result.modifiedCount > 0;
	}

	// Never accept a verifier's signature from a federation response.
	async mergeTrust<T extends { master_keys?: Json }>(userId: string, deviceId: string, keys: T): Promise<T> {
		if (!keys.master_keys) return keys;
		const peers = Object.keys(keys.master_keys).filter((peer) => peer !== userId);
		if (!peers.length) return keys;
		const projection: Record<string, number> = { userSigning: 1 };
		for (const peer of peers) projection[`trust.${digest(peer)}`] = 1;
		const list = await this.directory.findOne(active(userId, deviceId), { projection });
		if (!list) throw new MatrixError('M_INACTIVE_DEVICE', 'Inactive Matrix device');
		const key = list.userSigning && signingPublicKey(JSON.parse(list.userSigning), userId, 'user_signing');
		for (const peer of peers) {
			const master = object(keys.master_keys[peer]);
			const { signatures, ...payload } = master;
			const owner = signatures && object(signatures)[peer];
			const saved = list.trust?.[digest(peer)];
			const verified = key && saved && saved.binding === digest(key, peer, encodeCanonicalJson(payload));
			if (owner || verified) {
				const allowed: Json = {};
				if (owner) allowed[peer] = owner;
				if (verified) allowed[userId] = { [`ed25519:${key}`]: saved.signature };
				payload.signatures = allowed;
			}
			keys.master_keys[peer] = payload;
		}
		return keys;
	}

	async signatures(userId: string, deviceId: string, body: Json) {
		if (!Object.hasOwn(body, 'signing')) return this.approve(userId, deviceId, body, false);
		if (Object.keys(body).length !== 2) throw new MatrixError('M_INVALID_PARAM', 'Invalid Matrix enrollment');
		await this.publishSigning(userId, deviceId, object(body.signing), object(body.signatures));
		return { failures: {} };
	}

	recover(userId: string, deviceId: string, body: Json) {
		return this.approve(userId, deviceId, body, true);
	}

	private async approve(userId: string, deviceId: string, body: Json, recovery: boolean) {
		const { targetId, signed } = signedTarget(body, userId);
		if (recovery && targetId !== deviceId) throw new MatrixError('M_FORBIDDEN', 'Recovery requires this Matrix device');
		const actor = recovery ? { '_id': userId, 'devices.0.id': { $ne: deviceId } } : active(userId, deviceId);
		const list = await this.directory.findOne(actor, {
			projection: { devices: { $elemMatch: { id: targetId } }, self: 1 },
		});
		const target = list?.devices?.[0];
		if (!target || target.dehydrated || target.revoked !== undefined || !list?.self) {
			throw new MatrixError('M_FORBIDDEN', 'Invalid Matrix signing target');
		}
		const key = signingPublicKey(JSON.parse(list.self), userId, 'self_signing');
		const json = await signedDevice(JSON.parse(target.json), signed, userId, key);
		const approved = { id: targetId, json, approved: true as const };
		const changed = recovery || targetId !== deviceId || json !== target.json;
		const pending = { id: targetId, json: target.json, approved: { $ne: true as const }, revoked: { $exists: false } };
		const result = await this.directory.updateOne(
			{
				...actor,
				self: list.self,
				devices: { $elemMatch: pending },
				$expr: { $lt: [{ $bsonSize: '$$ROOT' }, documentBudget + 1024 * 1024] },
			},
			{
				$set: {
					'devices.$[target].json': json,
					'devices.$[target].approved': true,
					...(changed && { outbox: { deviceId: targetId, deleted: false } }),
				},
				...(changed && { $inc: { stream: 1 } }),
			},
			{ arrayFilters: [{ 'target.id': targetId }] },
		);
		if (
			!result.modifiedCount &&
			(recovery ||
				!(await this.directory.findOne({ ...actor, self: list.self, devices: { $elemMatch: approved } }, { projection: { _id: 1 } })))
		) {
			throw new MatrixError('M_FORBIDDEN', 'Invalid Matrix signing target');
		}
		return { failures: {} };
	}

	async devices(userId: string) {
		return deviceList(userId, await this.directory.findOne({ _id: userId }, { projection: { devices: 1, stream: 1, master: 1, self: 1 } }));
	}

	async query(body: Json, requester?: string) {
		const requested = object(body.device_keys);
		const ids = Object.keys(requested);
		const result: KeyQuery = { device_keys: {}, master_keys: {}, self_signing_keys: {} };
		for (const id of ids) {
			if (!Array.isArray(requested[id])) throw new MatrixError('M_INVALID_PARAM', 'Expected Matrix device ids');
			result.device_keys[id] = {};
		}
		if (!ids.length) return result;
		const projection = { devices: 1, master: 1, self: 1, ...(requester && { userSigning: 1 }) };
		await deviceWork.run(async () => {
			for await (const list of this.directory.find({ _id: { $in: ids } }, { projection })) {
				const userId = list._id;
				addKeys(result, deviceList(userId, list), requested[userId] as string[]);
				if (requester === userId && list.userSigning) {
					result.user_signing_keys = { [userId]: JSON.parse(list.userSigning) };
				}
			}
		});
		return result;
	}

	async claim(body: Json) {
		const one_time_keys: Record<string, Record<string, Json>> = {};
		const targets = [];
		for (const [userId, devices] of Object.entries(object(body.one_time_keys))) {
			for (const [deviceId, algorithm] of Object.entries(object(devices))) {
				if (typeof algorithm !== 'string') throw new MatrixError('M_INVALID_PARAM', 'Expected a Matrix key algorithm');
				targets.push({ userId, deviceId, algorithm });
			}
		}
		await deviceWork.each(targets, async ({ userId, deviceId, algorithm }) => {
			const { status, epoch } = await this.deviceState(userId, deviceId);
			if (!recipient(status)) return;
			const target = { scope: deviceScope(userId, deviceId, epoch), algorithm };
			// Keep the id as a receipt so retrying the upload cannot reissue a consumed key.
			const key =
				(await this.keys.findOneAndUpdate({ ...target, fallback: false }, [{ $project: { _id: 1, spent: '$scope' } }])) ??
				(await this.keys.findOneAndUpdate({ ...target, fallback: true }, { $set: { used: true } }));
			if (key && recipient(await this.afterWrite(userId, deviceId, target.scope, epoch))) {
				(one_time_keys[userId] ??= Object.create(null))[deviceId] = { [key.name]: JSON.parse(key.json) };
			}
		});
		return { one_time_keys };
	}

	// An update with no predecessors invalidates the entire remote list, so only the newest public change needs replay.
	async pending(userId?: string): Promise<DeviceUpdate[]> {
		await this.ensureIndexes();
		return this.directory
			.find({ ...(userId !== undefined && { _id: userId }), outbox: { $exists: true } })
			.project<DeviceUpdate>({
				_id: 0,
				userId: '$_id',
				stream: 1,
				deviceId: '$outbox.deviceId',
				deleted: '$outbox.deleted',
				previous: '$outbox.previous',
			})
			.toArray();
	}

	async acknowledge(userId: string, stream: number) {
		await this.directory.updateOne({ _id: userId, stream }, { $unset: { outbox: '' } });
	}

	// A snapshot alone cannot prevent an admission racing a sender retirement or a recipient directory change.
	async fenceSend(session: ClientSession, userId: string, deviceId: string, ids: string[]): Promise<Record<string, Revision>> {
		const update = { $inc: { admissionFence: 1 } };
		const result = await this.directory.updateOne(active(userId, deviceId), update, { session });
		if (!result.matchedCount) throw new MatrixError('M_INACTIVE_DEVICE', 'Inactive Matrix device');
		const writes = ids
			.filter((id) => id !== userId)
			.map((_id) => ({
				updateOne: { filter: { _id }, update: { ...update, $setOnInsert: { stream: 0 } }, upsert: true },
			}));
		if (writes.length) await this.directory.bulkWrite(writes, { session });
		return this.streams(ids, session);
	}

	async streams(userIds: string[], session?: ClientSession): Promise<Record<string, Revision>> {
		const revisions: Record<string, Revision> = Object.fromEntries(userIds.map((id) => [id, { stream: 0 }]));
		const projection = { stream: 1, remote: 1, snapshotStream: 1, gap: 1, snapshot: 1 };
		const cursor = this.directory.find({ _id: { $in: userIds } }, { session, projection });
		for await (const { _id, ...revision } of cursor) {
			revisions[_id] = revision;
		}
		return revisions;
	}

	async changed(userId: string, streamId?: number, prevIds: number[] = []) {
		if (streamId === undefined) {
			await this.directory.updateOne({ _id: userId }, { $inc: { stream: 1 } }, { upsert: true });
			return true;
		}
		const newer = { $lt: ['$remote', streamId] };
		const advance = { $add: [{ $ifNull: ['$stream', 0] }, 1] };
		const result = await this.directory.updateOne(
			{ _id: userId },
			[
				{
					$set: {
						remote: { $cond: [newer, streamId, '$remote'] },
						snapshot: { $cond: [newer, '$$REMOVE', '$snapshot'] },
						snapshotStream: { $cond: [newer, '$$REMOVE', '$snapshotStream'] },
						stream: { $cond: [newer, advance, '$stream'] },
						gap: { $cond: [newer, { $or: ['$gap', { $not: [{ $in: ['$remote', prevIds] }] }] }, '$gap'] },
					},
				},
			],
			{ upsert: true },
		);
		return result.modifiedCount + result.upsertedCount > 0;
	}

	/** Initialize unseen peers without overwriting a competing snapshot or device update. */
	async initializeSnapshots(snapshots: { id: string; remote: number; snapshot: string }[]) {
		await this.directory.bulkWrite(
			snapshots.map(({ id, remote, snapshot }) => ({
				updateOne: {
					filter: { _id: id },
					update: [
						{
							$replaceWith: {
								$cond: [
									{ $eq: [{ $ifNull: ['$stream', 0] }, 0] },
									{ $mergeObjects: ['$$ROOT', { stream: 1, remote, snapshot, gap: false }] },
									'$$ROOT',
								],
							},
						},
					],
					upsert: true,
				},
			})),
			{ ordered: false },
		);
	}

	// Both the account epoch and the observed cursor fence competing workers, even for an unchanged signed snapshot.
	async reconciled(userId: string, remote: number, snapshot: string, previous: Revision) {
		if (previous.remote !== undefined && remote < previous.remote) throw new Error('Invalid or stale Matrix key response');
		const same = previous.snapshot === snapshot && !previous.gap;
		// An EDU already advanced the account epoch when it cleared the snapshot at this exact cursor.
		const confirmed = previous.snapshot === undefined && previous.remote === remote;
		const stream = same || confirmed ? previous.stream : previous.stream + 1;
		const revision: Revision = { stream, remote, snapshot, gap: false };
		if (same) revision.snapshotStream = previous.snapshotStream ?? previous.remote;
		// An intermediate observation of the same snapshot need not invalidate a fresher one.
		const cursor =
			same && previous.remote !== undefined && remote > previous.remote
				? { $gte: previous.remote, $lt: remote }
				: previous.remote ?? { $exists: false };
		const result = await this.directory.updateOne(
			{ _id: userId, stream: previous.stream, remote: cursor, snapshot: previous.snapshot ?? { $exists: false } },
			{ $set: revision, ...(!same && { $unset: { snapshotStream: '' } }) },
		);
		return { revision, applied: result.matchedCount === 1 };
	}

	async signingChanged(userId: string, digest: string) {
		const advance = { $add: [{ $ifNull: ['$stream', 0] }, 1] };
		const signingDigest = { $literal: digest };
		const result = await this.directory.updateOne(
			{ _id: userId },
			[{ $set: { signingDigest, stream: { $cond: [{ $eq: ['$signingDigest', signingDigest] }, '$stream', advance] } } }],
			{ upsert: true },
		);
		return result.modifiedCount + result.upsertedCount > 0;
	}

	private async createMailbox(session: ClientSession, userId: string, scope: string, bootstrap: string | undefined, sequence: number) {
		// Creation must conflict with retirement even if its sweep finds nothing to delete.
		await this.directory.updateOne({ _id: userId }, { $inc: { admissionFence: 1 } }, { session });
		const secret = bootstrap ? sign(bootstrap, scope) : randomBytes(32).toString('base64url');
		await this.mailboxes.insertOne({ _id: scope, secret, sequence }, { session });
	}

	/** Do not scan a legacy mailbox's full history to admit a small group of key shares. */
	private async mailboxCounts(session: ClientSession, scopes: string[], field: 'scope' | 'spent') {
		const match = field === 'spent' ? { spent: { $in: scopes }, charged: null } : { scope: { $in: scopes } };
		const counts = await this.inbox
			.aggregate<{ _id: string; count: number }>(
				[{ $match: match }, { $limit: receiptBatch }, { $group: { _id: `$${field}`, count: { $sum: 1 } } }],
				{ session, ...(field === 'spent' && { hint: receiptIndex }) },
			)
			.toArray();
		if (counts.reduce((sum, item) => sum + item.count, 0) === receiptBatch) return;
		return new Map(counts.map(({ _id, count }) => [_id, count]));
	}

	private async checkMailboxCapacity(
		session: ClientSession,
		scope: string,
		charged: number,
		live?: Map<string, number>,
		spent?: Map<string, number>,
	) {
		const remaining = this.limits.MAILBOX_IDS - charged;
		const limit = Math.max(1, Math.min(this.limits.MAILBOX_MESSAGES, remaining));
		const pending = live ? live.get(scope) ?? 0 : await this.inbox.countDocuments({ scope }, { session, limit });
		if (pending >= this.limits.MAILBOX_MESSAGES) throw new Error('Matrix mailbox at capacity');
		if (!spent) return this.chargeSpent(session, scope, 'chargedMessages', remaining - pending - 1);
		if ((spent.get(scope) ?? 0) + pending >= remaining) throw new MatrixError('M_FORBIDDEN', 'Matrix mailbox history at capacity');
	}

	/** One distinct local device per envelope. Retrying a write conflict must not cross an identity reset. */
	async enqueueBatch(sender: string, messageId: string, targets: { userId: string; id: string; content: unknown }[]) {
		await this.ensureIndexes();
		const originalScopes = new Map<(typeof targets)[number], string>();
		let firstAttempt = true;
		const users = targets.map(({ userId }) => userId);
		const keys = targets.map(({ userId, id }) => JSON.stringify([userId, id]));
		// Pin the original recipients before a local wait. Only the transaction may authorize delivery.
		const readTargets = async (session?: ClientSession) => {
			const projection = {
				'devices.id': 1,
				'devices.approved': 1,
				'devices.revoked': 1,
				'devices.dehydrated': 1,
				'reset.receipt': 1,
				'bootstrap': 1,
			};
			const lists = await this.directory.find({ _id: { $in: users } }, { session, projection }).toArray();
			const activeTargets = targets.flatMap((target) => {
				const { userId, id } = target;
				const list = lists.find(({ _id }) => _id === userId);
				const device = list?.devices?.find((entry) => entry.id === id);
				if (!list || !recipient(statusOf(list, device))) return [];
				const scope = deviceScope(userId, id, list.reset?.receipt);
				if (firstAttempt) originalScopes.set(target, scope);
				else if (originalScopes.get(target) !== scope) return [];
				if (!session) return [];
				return [{ _id: digest(scope, sender, messageId), scope, target, bootstrap: list.bootstrap }];
			});
			firstAttempt = false;
			return activeTargets;
		};
		const write = (session: ClientSession) =>
			session.withTransaction(async () => {
				const activeTargets = await readTargets(session);
				if (!activeTargets.length) return [];
				const receipts = await this.inbox
					.find({ _id: { $in: activeTargets.map(({ _id }) => _id) } }, { session, projection: { _id: 1 } })
					.toArray();
				const fresh = activeTargets.filter(({ _id }) => !receipts.some((receipt) => receipt._id === _id));
				if (!fresh.length) return [];
				const scopes = fresh.map(({ scope }) => scope);
				const mailboxes = await this.mailboxes
					.find({ _id: { $in: scopes } }, { session, projection: { sequence: 1, chargedMessages: 1 } })
					.toArray();
				// A conflicting delivery or retirement invalidates the snapshot before any envelope can commit.
				await this.mailboxes.updateMany({ _id: { $in: scopes } }, { $inc: { sequence: 1 } }, { session });
				const live = await this.mailboxCounts(session, scopes, 'scope');
				const spent = await this.mailboxCounts(session, scopes, 'spent');
				const rows: Delivery[] = [];
				for (const {
					_id,
					scope,
					target: { userId, content },
					bootstrap,
				} of fresh) {
					const json = JSON.stringify({ sender, type: 'm.room.encrypted', content });
					if (Buffer.byteLength(json) > 128 * 1024) throw new MatrixError('M_INVALID_PARAM', 'Matrix mailbox event at capacity');
					const mailbox = mailboxes.find((entry) => entry._id === scope);
					const sequence = (mailbox?.sequence ?? 0) + 1;
					/* eslint-disable no-await-in-loop -- MongoDB forbids parallel operations in one transaction. */
					if (!mailbox) await this.createMailbox(session, userId, scope, bootstrap, sequence);
					await this.checkMailboxCapacity(session, scope, mailbox?.chargedMessages ?? 0, live, spent);
					/* eslint-enable no-await-in-loop */
					rows.push({ _id, scope, sequence, sender, json });
				}
				await this.inbox.insertMany(rows, { session });
				return fresh.map(({ target }) => target.userId);
			});
		return this.withMailboxWriters(keys, () => this.mongo.withSession(write), readTargets);
	}

	async enqueue(userId: string, deviceId: string, messageId: string, event: Json) {
		const { sender } = event;
		if (typeof sender !== 'string') throw new MatrixError('M_INVALID_SENDER', 'Missing Matrix sender');
		await this.ensureIndexes();
		let originalScope: string | null | undefined;
		const readTarget = async (session?: ClientSession) => {
			const target = active(userId, deviceId);
			const filter =
				event.type === 'm.room.encrypted'
					? { ...target, $or: [...target.$or, { devices: { $elemMatch: { id: deviceId, dehydrated: true as const } } }] }
					: target;
			const list = await this.directory.findOne(filter, { session, projection: { 'reset.receipt': 1, 'bootstrap': 1 } });
			const scope = list && deviceScope(userId, deviceId, list.reset?.receipt);
			if (originalScope === undefined) originalScope = scope;
			if (list && scope && scope === originalScope) return { scope, bootstrap: list.bootstrap };
		};
		const write = (session: ClientSession) =>
			session.withTransaction(async () => {
				const target = await readTarget(session);
				if (!target) return false;
				const { scope, bootstrap } = target;
				// A withheld advisory cannot suppress a later key with the same wire ID.
				const _id = event.type === 'm.room_key.withheld' ? digest(scope, sender, messageId, 'withheld') : digest(scope, sender, messageId);
				if (await this.inbox.findOne({ _id }, { session, projection: { _id: 1 } })) return false;
				const json = JSON.stringify(event);
				if (Buffer.byteLength(json) > 128 * 1024) throw new MatrixError('M_INVALID_PARAM', 'Matrix mailbox event at capacity');
				// Serialize only this mailbox, not every concurrent room admission that reads the recipient's directory.
				const mailbox = await this.mailboxes.findOneAndUpdate(
					{ _id: scope },
					{ $inc: { sequence: 1 } },
					{ session, projection: { sequence: 1, chargedMessages: 1 }, returnDocument: 'before' },
				);
				const sequence = (mailbox?.sequence ?? 0) + 1;
				if (!mailbox) await this.createMailbox(session, userId, scope, bootstrap, sequence);
				await this.checkMailboxCapacity(session, scope, mailbox?.chargedMessages ?? 0);
				await this.inbox.insertOne({ _id, scope, sequence, sender, json }, { session });
				return true;
			});
		return this.withMailboxWriters([JSON.stringify([userId, deviceId])], () => this.mongo.withSession(write), readTarget);
	}

	async sync(userId: string, deviceId: string, since?: string, peers: string[] = [userId]) {
		const { status, epoch, bootstrap } = await this.deviceState(userId, deviceId);
		if (status !== 'active' && status !== 'unknown') throw new MatrixError('M_INACTIVE_DEVICE', 'Inactive Matrix device');
		const scope = deviceScope(userId, deviceId, epoch);
		await this.ensureIndexes();
		const stored = await this.mailboxes.findOne({ _id: scope }, { projection: { secret: 1 } });
		let secret = stored?.secret ?? (bootstrap && sign(bootstrap, scope));
		if (!secret) {
			// Sync before enrollment must not leave one permanent mailbox per abandoned login.
			const list = (await this.directory.findOneAndUpdate(
				{ _id: userId },
				[{ $set: { bootstrap: { $ifNull: ['$bootstrap', randomBytes(32).toString('base64url')] }, stream: { $ifNull: ['$stream', 0] } } }],
				{ upsert: true, returnDocument: 'after', projection: { bootstrap: 1 } },
			)) as { bootstrap: string };
			secret = (await this.mailboxes.findOne({ _id: scope }, { projection: { secret: 1 } }))?.secret ?? sign(list.bootstrap, scope);
		}
		const previous: Cursor = since === undefined ? { received: [], streams: {} } : readCursor(secret, since);
		// Acknowledge only what was delivered, not a high-water mark: senders can be filtered and inserts can race.
		if (previous.received.length) {
			await this.inbox.updateMany({ scope, sequence: { $in: previous.received } }, [{ $project: { _id: 1, spent: '$scope' } }]);
		}
		const batch = await this.inbox
			.find({ scope, sender: { $in: peers } }, { projection: { _id: 0, sequence: 1, json: 1 } })
			.sort({ sequence: 1 })
			.limit(pageSize)
			.toArray();
		const revisions = await this.directory.find({ _id: { $in: peers } }, { projection: { stream: 1 } }).toArray();
		const unused: string[] = [];
		const counts = await this.counts(scope, undefined, unused);
		const current = await this.afterWrite(userId, deviceId, scope, epoch);
		if (current !== 'active' && current !== 'unknown') throw new MatrixError('M_INACTIVE_DEVICE', 'Inactive Matrix device');
		const streams = Object.fromEntries(peers.map((peer) => [peer, 0]));
		for (const { _id, stream } of revisions) {
			streams[_id] = stream;
		}
		const cursor: Cursor = { received: batch.map(({ sequence }) => sequence), streams };
		const payload = Buffer.from(JSON.stringify(cursor)).toString('base64url');
		return {
			next_batch: `${payload}.${sign(secret, payload)}`,
			tracked_users: peers,
			limited: batch.length === pageSize,
			to_device: { events: batch.map(({ json }) => JSON.parse(json) as Json) },
			device_lists: {
				changed: peers.filter((peer) => streams[peer] !== (previous.streams[peer] ?? 0)),
				left: Object.keys(previous.streams).filter((peer) => !(peer in streams)),
			},
			device_one_time_keys_count: counts,
			device_unused_fallback_key_types: unused,
		};
	}
}
