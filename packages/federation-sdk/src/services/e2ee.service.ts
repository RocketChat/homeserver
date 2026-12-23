import { createHash } from 'node:crypto';

import { type BaseEDU, createLogger } from '@rocket.chat/federation-core';
import { encodeCanonicalJson } from '@rocket.chat/federation-crypto';
import { type EventID, type PersistentEventBase, type RoomID, RoomState, type State, type UserID } from '@rocket.chat/federation-room';
import type { ClientSession } from 'mongodb';
import { delay, inject, singleton } from 'tsyringe';
import * as z from 'zod';

import { ConfigService } from './config.service';
import { PendingReads } from './e2ee-pending-reads';
import type { EventSenderService } from './event-sender.service';
import { FederationRequestError, FederationRequestService } from './federation-request.service';
import { FederationSenderService } from './federation-sender.service';
import { StateService, UnknownRoomError } from './state.service';
import { isMatrixError, MatrixError } from '../matrix-error';
import type { MatrixOperationArgs, MatrixOperations } from '../matrix-operations';
import {
	type DeviceStatus,
	type DeviceUpdate,
	deviceWork,
	E2EERepository,
	KeyWorkPool,
	type Revision,
} from '../repositories/e2ee.repository';
import { EventRepository } from '../repositories/event.repository';
import type { KeyGrant } from '../repositories/transaction.repository';
import { FederationEndpoints } from '../specs/federation-api';
import { type RemoteDirectory, remoteDirectory } from '../utils/matrix-keys';
import { verificationControl, verificationPeer } from '../utils/room-verification';
import { USERNAME_REGEX } from '../utils/validation-regex';

type Json = Record<string, unknown>;
type KeyRequest = 'device_keys' | 'one_time_keys';
type JoinedRooms = Map<RoomID, { room: RoomState; state: State } | undefined>;
type SyncRooms = Map<RoomID, Promise<ReadonlySet<string> | undefined>>;
type RoomBinding = Pick<KeyGrant, 'uid' | 'rid'>;
type VerificationEvent = { type: string; event_id: string; origin_server_ts: number; sender: string; content: Json };
const federationWork = new KeyWorkPool();
// A foreground delivery can help drain an older share while holding its own federation slots.
const replayWork = new KeyWorkPool();
const notificationWork = new KeyWorkPool();
const roomWork = new KeyWorkPool();
// Each sync runs its room and mailbox reads serially so distinct devices can occupy all eight slots.
const syncWork = new KeyWorkPool();
type Operation = keyof MatrixOperations;
const pendingOperations: Operation[] = [
	'upload',
	'devices',
	'getRecovery',
	'recover',
	'resetIdentity',
	'controlSend',
	'controlSync',
	'controlAck',
];
const roomOperations: Operation[] = ['query', 'claim', 'send'];
const vaultOperations: Operation[] = [
	'getDehydratedDevice',
	'dehydratedEvents',
	'putDehydratedDevice',
	'setupRecovery',
	'getRecovery',
	'backupKeys',
	'restoreKeys',
	'restoreSession',
	'backupStatus',
	'beginRotation',
	'stageKeys',
	'readStage',
	'commitRotation',
	'cancelRotation',
];
const identifier = z.string().min(1).max(512);
const publicKey = z.string().regex(/^[A-Za-z0-9+/]{43}=?$/);
const methods = z.array(identifier).min(1).max(32);
const flow = { transaction_id: identifier };
const start = { ...flow, from_device: identifier };
const verification: Record<string, z.ZodType> = {
	'm.key.verification.request': z.strictObject({ ...start, methods, timestamp: z.int().nonnegative() }),
	'm.key.verification.ready': z.strictObject({ ...start, methods }),
	'm.key.verification.start': z.union([
		z.strictObject({ ...start, method: z.literal('m.reciprocate.v1'), secret: identifier }),
		z.strictObject({
			...start,
			method: z.literal('m.sas.v1'),
			key_agreement_protocols: methods,
			hashes: methods,
			message_authentication_codes: methods,
			short_authentication_string: methods,
		}),
	]),
	'm.key.verification.accept': z.strictObject({
		...flow,
		method: z.literal('m.sas.v1').optional(),
		key_agreement_protocol: identifier,
		hash: identifier,
		message_authentication_code: identifier,
		short_authentication_string: methods,
		commitment: identifier,
	}),
	'm.key.verification.key': z.strictObject({ ...flow, key: publicKey }),
	'm.key.verification.mac': z.strictObject({ ...flow, keys: identifier, mac: z.record(identifier, identifier) }),
	'm.key.verification.done': z.strictObject(flow),
	'm.key.verification.cancel': z.strictObject({ ...flow, code: identifier, reason: identifier }),
};

const request = { requesting_device_id: identifier, request_id: identifier };
const cancellation = z.strictObject({ ...request, action: z.literal('request_cancellation') });
const secretRequest = z.strictObject({
	...request,
	action: z.literal('request'),
	name: z.enum(['m.cross_signing.master', 'm.cross_signing.self_signing', 'm.cross_signing.user_signing', 'm.megolm_backup.v1']),
});
const withheld = z.object({
	algorithm: z.literal('m.megolm.v1.aes-sha2'),
	room_id: z.string().regex(/^!\S{1,254}$/),
	session_id: publicKey,
	sender_key: publicKey,
	from_device: identifier.optional(),
	code: z.enum(['m.blacklisted', 'm.unverified', 'm.unauthorised', 'm.unavailable']),
});
const withheldLifetime = 7 * 24 * 60 * 60 * 1000;
const keyRequest = z.strictObject({
	...request,
	action: z.literal('request'),
	body: z.strictObject({
		algorithm: z.literal('m.megolm.v1.aes-sha2'),
		room_id: z.string().regex(/^!\S{1,254}$/),
		sender_key: publicKey,
		session_id: publicKey,
	}),
});
const olm = z.strictObject({
	algorithm: z.literal('m.olm.v1.curve25519-aes-sha2'),
	sender_key: publicKey,
	ciphertext: z.record(
		publicKey,
		z.strictObject({
			type: z.union([z.literal(0), z.literal(1)]),
			body: z
				.string()
				.min(43)
				.max(87384)
				.regex(/^[a-zA-Z0-9+/]+={0,2}$/),
		}),
	),
});

const roomOlm = olm.extend({
	'org.matrix.msgid': z
		.string()
		.regex(/^[a-f0-9]{32}$/)
		.optional(),
});

function isObject(value: unknown): value is Json {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function domain(userId: string) {
	return USERNAME_REGEX.exec(userId)?.[1];
}

function isOlmMessage(value: unknown): value is Json & { ciphertext: Json; sender_key: string } {
	if (
		!isObject(value) ||
		value.algorithm !== 'm.olm.v1.curve25519-aes-sha2' ||
		typeof value.sender_key !== 'string' ||
		!isObject(value.ciphertext)
	) {
		return false;
	}
	const ciphertexts = Object.values(value.ciphertext);
	return (
		ciphertexts.length > 0 &&
		ciphertexts.every((item) => isObject(item) && (item.type === 0 || item.type === 1) && typeof item.body === 'string')
	);
}

function curveKey(devices: Record<string, Json> | undefined, id: string) {
	const keys = devices?.[id]?.keys;
	return isObject(keys) ? keys[`curve25519:${id}`] : undefined;
}

function matchesRoomTargets(targets: unknown, devices: Record<string, Json> | undefined, actor: string, strict: boolean, exclude?: string) {
	if (!isObject(targets) || !Object.keys(targets).length) return false;
	for (const [id, content] of Object.entries(targets)) {
		const key = curveKey(devices, id);
		if (
			id === '*' ||
			id === exclude ||
			typeof key !== 'string' ||
			!isOlmMessage(content) ||
			content.sender_key !== actor ||
			Object.keys(content.ciphertext).length !== 1 ||
			!Object.hasOwn(content.ciphertext, key) ||
			(strict && !roomOlm.safeParse(content).success)
		) {
			return false;
		}
	}
	return true;
}

function validControl(type: string, content: Json, actorId: string) {
	if (Object.hasOwn(verification, type)) {
		if (!verification[type].safeParse(content).success) return false;
		if (Object.hasOwn(content, 'from_device') && content.from_device !== actorId) {
			throw new MatrixError('M_INVALID_SENDER', 'Invalid Matrix control message');
		}
		return true;
	}
	if (type === 'm.room.encrypted') {
		return olm.safeParse(content).success;
	}
	if (type !== 'm.secret.request' && type !== 'm.room_key_request') return false;
	const requestSchema = type === 'm.secret.request' ? secretRequest : keyRequest;
	const schema = content.action === 'request_cancellation' ? cancellation : requestSchema;
	if (!schema.safeParse(content).success) return false;
	if (content.requesting_device_id !== actorId) throw new MatrixError('M_INVALID_SENDER', 'Invalid Matrix control message');
	return true;
}

function controlGroups(type: string, messages: unknown, actorId: string) {
	if (!isObject(messages)) throw new MatrixError('M_INVALID_PARAM', 'Expected Matrix control messages');
	const groups = new Map<string, Record<string, Record<string, Json>>>();
	let count = 0;
	for (const [userId, devices] of Object.entries(messages)) {
		const server = domain(userId);
		if (!server || !isObject(devices) || !Object.keys(devices).length)
			throw new MatrixError('M_INVALID_PARAM', 'Invalid Matrix control recipient');
		for (const [deviceId, content] of Object.entries(devices)) {
			if (!deviceId || deviceId === '*' || !isObject(content) || ++count > 100 || !validControl(type, content, actorId)) {
				throw new MatrixError('M_INVALID_PARAM', 'Invalid Matrix control message');
			}
		}
		const group = groups.get(server) ?? {};
		group[userId] = devices as Record<string, Json>;
		groups.set(server, group);
	}
	if (!count) throw new MatrixError('M_INVALID_PARAM', 'Missing Matrix control recipients');
	return groups;
}

function transactionId(...parts: (string | number)[]) {
	return createHash('sha256').update(JSON.stringify(parts)).digest('base64url');
}

function revisionHash(users: string[], streams: Record<string, Revision>) {
	const binding = users.map((id) => {
		const { stream, remote, snapshotStream, snapshot } = streams[id];
		return [id, stream, snapshotStream ?? remote, snapshot];
	});
	return createHash('sha256').update(JSON.stringify(binding)).digest('hex');
}

function remoteAuthorization(authorize?: () => Promise<void>) {
	if (!authorize) throw new MatrixError('M_FORBIDDEN', 'Missing Matrix delivery authorization');
	return authorize;
}

/** Validate the entire scope before partially forwarding a request or consuming any keys. */
function byServer(field: KeyRequest | 'messages', entries: unknown, peers?: string[] | Set<string>) {
	if (!isObject(entries)) {
		throw new MatrixError('M_INVALID_PARAM', `Expected ${field}`);
	}
	const groups = new Map<string, Json>();
	const joined = Array.isArray(peers) ? new Set(peers) : peers;
	for (const [userId, value] of Object.entries(entries)) {
		const server = domain(userId);
		if (!server) throw new MatrixError('M_INVALID_PARAM', 'Expected a joined Matrix user');
		if (joined && !joined.has(userId)) throw new MatrixError('M_FORBIDDEN', 'Expected a joined Matrix user');
		if (field === 'device_keys') {
			if (!Array.isArray(value) || !value.every((id) => typeof id === 'string')) {
				throw new MatrixError('M_INVALID_PARAM', 'Expected device IDs');
			}
		} else if (
			!isObject(value) ||
			!Object.values(value).every((item) => (field === 'messages' ? isOlmMessage(item) : item === 'signed_curve25519'))
		) {
			throw new MatrixError('M_INVALID_PARAM', `Invalid ${field}`);
		}
		let group = groups.get(server);
		if (!group) {
			group = {};
			groups.set(server, group);
		}
		group[userId] = value;
	}
	return groups;
}

const temporaryStatuses = [408, 425, 429, 502, 503, 504];
const temporaryConnections = ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN'];

class DirectoryUnavailable extends Error {
	constructor() {
		super('Matrix device directory temporarily unavailable');
	}
}

const staleDirectory = 'Invalid or stale Matrix key response';
const directoryConflict = 'M_MATRIX_DIRECTORY_CONFLICT';

class DirectoryConflict extends Error {
	readonly code = directoryConflict;

	constructor(readonly revision: string) {
		super(staleDirectory);
	}
}

/** Only a preflight or a query can invite a caller to retry. Dispatch may already have side effects. */
function retryableRead(error: unknown): never {
	if (error instanceof DirectoryUnavailable) throw Object.assign(error, { code: 'M_MATRIX_DIRECTORY_UNAVAILABLE' });
	throw error;
}

async function directoryRequest(read: (signal: AbortSignal) => Promise<Json>, unreachable: () => void) {
	const controller = new AbortController();
	const deadline = Promise.withResolvers<never>();
	const timer = setTimeout(() => {
		deadline.reject(new DirectoryUnavailable());
		controller.abort();
	}, 4000);
	try {
		return await Promise.race([read(controller.signal), deadline.promise]);
	} catch (error) {
		if (isObject(error) && error.code === directoryConflict) throw new Error(staleDirectory);
		if (error instanceof DirectoryUnavailable) unreachable();
		if (error instanceof FederationRequestError) {
			const { status, errorCode } = error.response;
			if (status === undefined ? errorCode && temporaryConnections.includes(errorCode) : temporaryStatuses.includes(status)) {
				if (status !== 429 && status !== 425) unreachable();
				throw new DirectoryUnavailable();
			}
		}
		throw error;
	} finally {
		clearTimeout(timer);
	}
}

/** A temporary outage must not conceal a definitive failure in the same batch. */
async function directoryBatch<T>(network: KeyWorkPool, items: Iterable<T>, read: (item: T) => Promise<void>) {
	let unavailable: DirectoryUnavailable | undefined;
	await network.each(items, async (item) => {
		if (unavailable) return;
		try {
			await read(item);
		} catch (error) {
			if (!(error instanceof DirectoryUnavailable)) throw error;
			unavailable = error;
		}
	});
	if (unavailable) throw unavailable;
}

function* remoteUsers(groups: Map<string, Json>) {
	for (const [server, users] of groups) {
		for (const id of Object.keys(users)) yield { server, id };
	}
}

function* recipients(messages: Json, peers: Iterable<string>, active?: Record<string, Record<string, Json>>) {
	for (const userId of peers) {
		const targets = messages[userId];
		if (!isObject(targets)) continue;
		for (const [id, content] of Object.entries(targets)) {
			if (active && (id === '*' || !Object.hasOwn(active[userId], id) || !isOlmMessage(content))) continue;
			yield { userId, id, content };
		}
	}
}

function* localShares(messages: Json) {
	let batch: { userId: string; id: string; content: unknown }[] = [];
	for (const target of recipients(messages, Object.keys(messages))) {
		batch.push(target);
		if (batch.length === 8) {
			yield batch;
			batch = [];
		}
	}
	if (batch.length) yield batch;
}

@singleton()
export class E2EEService {
	private readonly logger = createLogger('E2EEService');

	private readonly syncReads = new PendingReads<Json>(syncWork);

	private syncRooms: SyncRooms = new Map();

	private readonly sendStatus = new PendingReads<DeviceStatus>(deviceWork);

	private readonly preflights = new PendingReads<{ revision: string; directories: Map<string, RemoteDirectory> }>();

	private readonly unreachable = new Map<string, number>();

	private readonly sending = new Map<string, { stream: number; promise: Promise<void> }>();

	private timer?: NodeJS.Timeout;

	private replay?: Promise<void>;

	private readonly listeners = new Set<(userId: string) => void>();

	private readonly wakes = new Set<string>();

	private wakeTimer?: NodeJS.Timeout;

	private keyDeliveryEnabled = false;

	constructor(
		private readonly config: ConfigService,
		private readonly requests: FederationRequestService,
		private readonly state: StateService,
		@inject(delay(() => EventRepository)) private readonly events: EventRepository,
		@inject(delay(() => E2EERepository)) private readonly store: E2EERepository,
		private readonly sender: FederationSenderService,
	) {}

	/** Reconstruct authority for each attempt without retaining a request or login credential. */
	onKeyDelivery(check: (grant: KeyGrant) => Promise<string[] | false>, enabled?: (encrypted: boolean) => boolean): void {
		if (enabled) this.requests.setDeliveryPolicy(enabled);
		this.sender.setKeyAuthorizer(async (grant, destination, edus) => {
			const { sender, deviceId, revision } = grant;
			if (
				domain(sender) !== this.config.serverName ||
				destination === this.config.serverName ||
				edus.length !== 1 ||
				edus[0].edu_type !== 'm.direct_to_device'
			) {
				return false;
			}
			const { content } = edus[0];
			if (
				!isObject(content) ||
				content.sender !== sender ||
				content.type !== 'm.room.encrypted' ||
				typeof content.message_id !== 'string' ||
				!content.message_id ||
				!isObject(content.messages)
			) {
				return false;
			}
			const { messages } = content;
			const targets = Object.keys(messages);
			if (!targets.length || targets.some((id) => domain(id) !== destination)) return false;

			const allowed = async () => {
				// Temporarily disabling the workspace must not cancel an in-flight lookup.
				if (enabled && !enabled(true)) throw new Error('Matrix delivery paused');
				const peers = await roomWork.run(() => check(grant));
				if (enabled && !enabled(true)) throw new Error('Matrix delivery paused');
				if (peers === false) return false;
				const joined = new Set(peers);
				if (!joined.has(sender) || !targets.every((user) => joined.has(user))) return false;
				return deviceWork.run(async () => {
					if ((await this.status(sender, deviceId)) !== 'active') return false;
					return (await this.cachedRevision(peers)) === revision;
				});
			};
			// A local revocation is final even during a peer outage. Recheck after the network wait, too.
			if (!(await allowed())) return false;
			const { directories } = await this.synchronize(targets, replayWork);
			const own = await this.store.query({ device_keys: { [sender]: [deviceId] } });
			const actor = curveKey(own.device_keys[sender], deviceId);
			if (typeof actor !== 'string') return false;
			for (const user of targets) {
				if (!matchesRoomTargets(messages[user], directories.get(user)?.devices, actor, true)) return false;
			}
			return allowed();
		});
		this.keyDeliveryEnabled = true;
	}

	/** Hints carry no keys, room identifiers or device data. Durable mailboxes remain the source of truth. */
	onWake(listener: (userId: string) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	private wake(userId: string) {
		if (!this.listeners.size || domain(userId) !== this.config.serverName) return;
		this.wakes.add(userId);
		this.wakeTimer ??= setTimeout(() => this.flushWakes(), 25);
	}

	private flushWakes() {
		clearTimeout(this.wakeTimer);
		this.wakeTimer = undefined;
		for (const userId of this.wakes) {
			for (const listener of this.listeners) {
				try {
					listener(userId);
				} catch {
					this.logger.warn('Failed to notify a local Matrix device listener');
				}
			}
		}
		this.wakes.clear();
	}

	async sendVerificationEvent(
		writer: EventSenderService,
		roomId: string,
		sender: string,
		deviceId: string,
		peer: string,
		type: string,
		content: Json,
		revision: string,
		authorize: (state: State) => Promise<void>,
	): Promise<string> {
		if (domain(sender) !== this.config.serverName) throw new MatrixError('M_INVALID_SENDER', 'Invalid Matrix verification participants');
		if (!domain(peer) || !deviceId) throw new MatrixError('M_INVALID_PARAM', 'Invalid Matrix verification participants');
		if (sender === peer) throw new MatrixError('M_FORBIDDEN', 'Invalid Matrix verification participants');
		const { eventId, replayed } = await writer.admitVerificationEvent(
			roomId as RoomID,
			sender as UserID,
			deviceId,
			peer,
			type,
			content,
			async (state, session, root) => {
				await authorize(state);
				await this.fenceSend(session, sender, deviceId, [sender, peer], revision);
				if (root) await this.events.fenceVerificationRoot(session, roomId, root, sender, deviceId, peer, type);
			},
		);
		if (!replayed) this.wake(peer);
		return eventId;
	}

	/** The caller has already checked the device and current subscription to this exact DM. */
	async verificationEvents(roomId: string, userId: string, peer: string): Promise<VerificationEvent[]> {
		if (domain(userId) !== this.config.serverName || !domain(peer) || userId === peer) return [];
		return this.readVerification(roomId, userId, peer);
	}

	private async readVerification(roomId: string, userId: string, peer: string, eventId?: EventID) {
		const now = Date.now();
		const records = await this.events.recentVerification(roomId, userId, peer, now, eventId);
		const roots = new Set<EventID>();
		const controls: VerificationEvent[] = [];
		const references = new Map<string, EventID>();
		for (const { _id, event } of records.reverse()) {
			const { type, origin_server_ts, sender } = event;
			const control = verificationControl(type, event.content, userId);
			if (!control) continue;
			if (control.root) {
				roots.add(control.root);
				references.set(_id, control.root);
			}
			controls.push({ type, event_id: _id, sender, origin_server_ts, content: control.content });
		}
		if (!roots.size) return controls;
		const accepted = new Set(await this.events.verificationRoots(roomId, userId, peer, [...roots], now));
		return controls.filter(({ event_id }) => {
			const root = references.get(event_id);
			return !root || accepted.has(root);
		});
	}

	/** Consume even unsupported controls in encrypted rooms, but issue a hint only for a deliverable event. */
	async notifyVerification(event: PersistentEventBase, state?: State): Promise<boolean> {
		const current = state ?? (await this.state.getLatestRoomState(event.roomId));
		if (!current.has('m.room.encryption:')) return false;
		const recipient = verificationPeer(current, event.sender);
		if (
			recipient &&
			domain(recipient) === this.config.serverName &&
			(await this.readVerification(event.roomId, recipient, event.sender, event.eventId)).length
		) {
			this.wake(recipient);
		}
		return true;
	}

	/** Server-side session reconciliation needs device IDs, not key material. */
	async *localDevices(userId?: string): AsyncIterable<{ userId: string; deviceIds: string[]; dehydratedDeviceId?: string }> {
		for await (const account of this.store.registeredDevices(userId)) {
			if (domain(account.userId) === this.config.serverName) yield account;
		}
	}

	/** Only the authenticated host's session lifecycle can retire a login without a second active device. */
	async retire(userId: string, deviceId: string): Promise<void> {
		if (domain(userId) !== this.config.serverName || !deviceId) throw new MatrixError('M_INVALID_PARAM', 'Invalid local Matrix device');
		if (await this.store.retire(userId, deviceId)) this.wake(userId);
		await this.notifyPeers(userId);
		await this.sender.retireReceipts(userId, deviceId);
	}

	async query(body: Json) {
		const local = byServer('device_keys', body.device_keys).get(this.config.serverName);
		return this.store.query({ device_keys: local ?? {} });
	}

	async claim(body: Json) {
		const local = byServer('one_time_keys', body.one_time_keys).get(this.config.serverName);
		return this.store.claim({ one_time_keys: local ?? {} });
	}

	async devices(userId: string) {
		if (domain(userId) !== this.config.serverName) {
			throw new MatrixError('M_INVALID_PARAM', 'Expected a local Matrix user');
		}
		return this.store.devices(userId);
	}

	status(userId: string, deviceId: string) {
		return this.store.status(userId, deviceId);
	}

	wasIdentityReset(userId: string, deviceId: string) {
		return this.store.wasIdentityReset(userId, deviceId);
	}

	/** Inbound sync and decryption must work even when the origin is offline. Never authorize a send with this alone. */
	async cachedRevision(users: string[]): Promise<string> {
		const ids = [...new Set(users)].sort();
		return revisionHash(ids, await this.store.streams(ids));
	}

	async revision(users: string[]): Promise<string> {
		return (await this.preflight(users, 'revision')).revision;
	}

	/** Fence the local commit against device changes after the last remote check. */
	async fenceSend(session: ClientSession, userId: string, deviceId: string, peers: string[], revision: string): Promise<void> {
		if (domain(userId) !== this.config.serverName || !peers.includes(userId))
			throw new MatrixError('M_INVALID_SENDER', 'Invalid Matrix sender');
		const ids = [...new Set(peers)].sort();
		const streams = await this.store.fenceSend(session, userId, deviceId, ids);
		if (revisionHash(ids, streams) !== revision) throw new MatrixError('M_STALE_REVISION', 'Stale Matrix device revision');
	}

	private preflight(users: string[], purpose: 'revision' | 'delivery') {
		const ids = [...new Set(users)].sort();
		const read = this.preflights.run(JSON.stringify(ids), () => this.readDirectory(ids, federationWork, true).catch(retryableRead));
		if (purpose === 'revision') return read;
		return read.catch((error: unknown) => {
			if (error instanceof DirectoryConflict) throw new Error(staleDirectory);
			throw error;
		});
	}

	private synchronize(users: string[], network = federationWork) {
		return this.readDirectory([...new Set(users)].sort(), network);
	}

	/** Reachability is a bounded scheduling hint. The durable queue still owns ordering and authorization. */
	private markUnreachable(server: string) {
		this.unreachable.delete(server);
		if (this.unreachable.size >= 1024) {
			const oldest = this.unreachable.keys().next();
			if (!oldest.done) this.unreachable.delete(oldest.value);
		}
		this.unreachable.set(server, performance.now());
	}

	private resumeDestinations(groups: Map<string, Json>, started: number) {
		if (!this.unreachable.size) return;
		for (const server of groups.keys()) {
			const failure = this.unreachable.get(server);
			if (failure === undefined || started <= failure) continue;
			this.unreachable.delete(server);
			if (started - failure < 3_600_000) void this.sender.notifyRemoteServerUp(server);
		}
	}

	private async fetchDirectories(groups: Map<string, Json>, network: KeyWorkPool) {
		const directories = new Map<string, RemoteDirectory>();
		const responses: Record<string, Json> = Object.create(null);
		await directoryBatch(network, groups, async ([server, device_keys]) => {
			const response = await directoryRequest(
				(signal) => this.requests.post<Json>(server, FederationEndpoints.queryKeys, undefined, undefined, { device_keys }, signal),
				() => this.markUnreachable(server),
			);
			const { device_keys: devices, failures } = response;
			if (
				(failures !== undefined && (!isObject(failures) || Object.keys(failures).length)) ||
				!isObject(devices) ||
				Object.keys(device_keys).some((id) => !isObject(devices[id]))
			) {
				throw new MatrixError('M_INVALID_REMOTE_RESPONSE', 'Incomplete Matrix key response');
			}
			responses[server] = response;
		});
		await directoryBatch(network, remoteUsers(groups), async ({ id, server }) => {
			const list = await directoryRequest(
				(signal) => this.requests.get<Json>(server, FederationEndpoints.userDevices(encodeURIComponent(id)), undefined, signal),
				() => this.markUnreachable(server),
			);
			try {
				directories.set(id, await remoteDirectory(id, list, responses[server]));
			} catch (error) {
				// Bad peer data is not a malformed request from our own device.
				if (!isMatrixError(error) || error.code !== 'M_INVALID_PARAM') throw error;
				throw new MatrixError('M_INVALID_REMOTE_RESPONSE', error.message);
			}
		});
		return directories;
	}

	/** A final revocation can be lost without leaving any detectable gap in the EDU stream. */
	private async readDirectory(ids: string[], network: KeyWorkPool, preflight = false) {
		const groups = byServer('device_keys', Object.fromEntries(ids.map((id) => [id, []])));
		groups.delete(this.config.serverName);
		const streams = await deviceWork.run(() => this.store.streams(ids));
		if (!groups.size) return { revision: revisionHash(ids, streams), directories: new Map<string, RemoteDirectory>() };

		const started = performance.now();
		let directories = await this.fetchDirectories(groups, network);
		const initial: { id: string; remote: number; snapshot: string }[] = [];
		const changes: { id: string; remote: number; snapshot: string; expected: number }[] = [];
		for (const [id, { stream: remote, snapshot }] of directories) {
			const previous = streams[id];
			if (previous.stream === 0) {
				initial.push({ id, remote, snapshot });
				streams[id] = { stream: 1, remote, snapshot };
			} else if (previous.remote !== remote || previous.snapshot !== snapshot || previous.gap) {
				changes.push({ id, remote, snapshot, expected: previous.stream });
			}
		}
		if (initial.length) await deviceWork.run(() => this.store.initializeSnapshots(initial));
		let overlap = false;
		await deviceWork.each(changes, async ({ id, remote, snapshot }) => {
			const previous = streams[id];
			const result = await this.store.reconciled(id, remote, snapshot, previous);
			if (!result.applied) {
				// Two readers can confirm the same notification. Revalidate the losing read against both the winner and the origin.
				const confirming = previous.remote === remote && previous.snapshot === undefined;
				if (!confirming && (previous.remote === undefined || remote <= previous.remote)) throw new Error(staleDirectory);
				overlap = true;
			}
			streams[id] = result.revision;
		});
		const revision = revisionHash(ids, streams);
		const checkRevision = async () => {
			const latest = await deviceWork.run(() => this.store.streams(ids));
			if (revision !== revisionHash(ids, latest)) throw new Error(staleDirectory);
			if (!ids.some((id) => latest[id].remote !== streams[id].remote)) return;

			// An overtaken response cannot authorize a send, even if the signed directory is unchanged.
			if (!preflight) throw new Error(staleDirectory);
			for (const id of ids) {
				const checked = streams[id];
				const current = latest[id];
				if (checked.gap || current.gap) throw new Error(staleDirectory);
				if (!directories.has(id)) {
					if (checked.remote !== current.remote) throw new Error(staleDirectory);
					continue;
				}
				if (
					checked.remote === undefined ||
					current.remote === undefined ||
					current.remote < checked.remote ||
					!checked.snapshot ||
					current.snapshot !== checked.snapshot
				) {
					throw new Error(staleDirectory);
				}
			}
			throw new DirectoryConflict(revision);
		};
		await checkRevision();
		if (overlap) {
			// Require fresh signed evidence after the competing commit.
			directories = await this.fetchDirectories(groups, network);
			for (const [id, { stream, snapshot }] of directories) {
				if (stream !== streams[id].remote || snapshot !== streams[id].snapshot) throw new Error(staleDirectory);
			}
			await checkRevision();
		}
		this.resumeDestinations(groups, started);
		if (this.listeners.size && (initial.length || changes.length)) {
			const changed = initial.map(({ id }) => id);
			for (const { id, expected } of changes) {
				if (streams[id].stream !== expected) changed.push(id);
			}
			if (changed.length) {
				try {
					for (const peer of await this.joinedUsers(changed, true)) this.wake(peer);
				} catch {
					this.logger.warn('Could not resolve local Matrix directory listeners');
				}
			}
		}
		return { revision, directories };
	}

	private async authorize(userId: string, deviceId: string, op: Operation) {
		const status =
			op === 'send'
				? await this.sendStatus.run(JSON.stringify([userId, deviceId]), () => this.status(userId, deviceId))
				: await this.status(userId, deviceId);
		if (
			status === 'revoked' ||
			status === 'dehydrated' ||
			(status === 'pending' && !pendingOperations.includes(op)) ||
			(status === 'unknown' && op !== 'upload' && op !== 'sync')
		) {
			throw new MatrixError('M_INACTIVE_DEVICE', 'Inactive Matrix device');
		}
		return status;
	}

	async client<Op extends Operation>(
		userId: string,
		deviceId: string,
		...request: MatrixOperationArgs & [op: Op, ...rest: unknown[]]
	): Promise<MatrixOperations[Op]['result']>;

	async client(
		userId: string,
		deviceId: string,
		op: Operation,
		body: Json,
		peers: string[],
		authorizeDelivery?: () => Promise<void>,
		binding?: RoomBinding,
	): Promise<Json> {
		if (domain(userId) !== this.config.serverName || !peers.includes(userId)) {
			throw new MatrixError('M_INVALID_SENDER', 'Invalid Matrix device request');
		}
		if (peers.length !== 1 && !roomOperations.includes(op)) throw new MatrixError('M_FORBIDDEN', 'Invalid Matrix device request');
		if (!deviceId || !isObject(body)) throw new MatrixError('M_INVALID_PARAM', 'Invalid Matrix device request');
		if (op === 'sync') return this.syncDevice(userId, deviceId, body);
		const status = await this.authorize(userId, deviceId, op);
		if (vaultOperations.includes(op)) return this.recoveryOperation(userId, deviceId, op, body);
		switch (op) {
			case 'devices': {
				if (Object.keys(body).length) {
					throw new MatrixError('M_INVALID_PARAM', 'Unexpected Matrix device list arguments');
				}
				const [inventory, backupVersion] = await Promise.all([this.store.manage(userId, deviceId), this.store.vault.version(userId)]);
				return { userId, currentDeviceId: deviceId, ...inventory, recoveryEnabled: Boolean(backupVersion), backupVersion };
			}
			case 'controlSend':
				return this.controlSend(userId, deviceId, status === 'active', body, authorizeDelivery);
			case 'controlAck':
				if (Object.keys(body).length !== 1) throw new MatrixError('M_INVALID_PARAM', 'Expected Matrix control IDs');
				return this.store.control.ack(userId, deviceId, body.ids);
			case 'controlSync':
			case 'trustQuery':
			case 'trustSign':
				return this.peerOperation(userId, deviceId, status === 'active', op, body);
			case 'renameDevice':
				if (await this.store.renameDevice(userId, deviceId, body)) this.wake(userId);
				return {};
			case 'revoke':
			case 'upload':
				return this.registration(userId, deviceId, status, op, body);
			case 'signing':
			case 'resetIdentity':
			case 'recover':
			case 'signatures': {
				const result = await this.store[op](userId, deviceId, body);
				this.wake(userId);
				await this.notifyPeers(userId);
				return result;
			}
			case 'query': {
				const accountQuery = peers.length === 1 && isObject(body.device_keys) && Object.keys(body.device_keys).some((id) => id !== userId);
				const scope = accountQuery ? await this.joinedUsers([userId]) : peers;
				return this.store.mergeTrust(userId, deviceId, await this.exchange('device_keys', body, scope, userId));
			}
			case 'claim':
				return this.exchange('one_time_keys', body, peers);
			case 'send':
				return this.send(userId, deviceId, body, peers, authorizeDelivery, binding);
			default:
				throw new MatrixError('M_INVALID_PARAM', 'Unsupported Matrix device request');
		}
	}

	private syncDevice(userId: string, deviceId: string, body: Json) {
		const { since } = body;
		if (Object.keys(body).some((key) => key !== 'since') || (since !== undefined && typeof since !== 'string')) {
			throw new MatrixError('M_INVALID_PARAM', 'Invalid sync token');
		}
		return this.syncReads.run(JSON.stringify([userId, deviceId, since]), async () => {
			const wave = this.syncRooms;
			await this.authorize(userId, deviceId, 'sync');
			const batch = await this.store.sync(userId, deviceId, since, await this.syncPeers(userId, wave));
			if (batch.to_device.events.some((event) => event.type === 'm.room_key.withheld')) {
				batch.to_device.events = await this.filterWithheld(userId, batch.to_device.events);
				// Revocation during notice validation must also block the encrypted shares in this batch.
				await this.authorize(userId, deviceId, 'sync');
			}
			return batch;
		});
	}

	private async registration(userId: string, deviceId: string, status: DeviceStatus, op: 'upload' | 'revoke', body: Json) {
		if (op === 'revoke') {
			const target = body.deviceId;
			if (typeof target !== 'string' || !target || Object.keys(body).length !== 1) {
				throw new MatrixError('M_INVALID_PARAM', 'Expected another device on this account');
			}
			if (target === deviceId) throw new MatrixError('M_FORBIDDEN', 'Expected another device on this account');
			await this.store.revoke(userId, target, deviceId);
			this.wake(userId);
			await this.notifyPeers(userId);
			await this.sender.retireReceipts(userId, target);
			return {};
		}
		const result = await this.store.upload(userId, deviceId, body);
		if (body.device_keys) {
			const current = await this.status(userId, deviceId);
			if (status !== current) this.wake(userId);
			if (current === 'active') await this.notifyPeers(userId);
		}
		return result;
	}

	private async recoveryOperation(userId: string, deviceId: string, op: Operation, body: Json) {
		if (op === 'getDehydratedDevice') {
			if (Object.keys(body).length) throw new MatrixError('M_INVALID_PARAM', 'Unexpected Matrix dehydrated device arguments');
			return this.store.readDehydratedDevice(userId, deviceId);
		}
		if (op === 'dehydratedEvents') return this.store.readDehydratedDevice(userId, deviceId, body);
		const result = await this.store.vault.client(userId, deviceId, op, body);
		if (op === 'setupRecovery' || op === 'commitRotation' || op === 'putDehydratedDevice') this.wake(userId);
		if (op === 'putDehydratedDevice' || (op === 'commitRotation' && body.dehydrated_device)) await this.notifyPeers(userId);
		return result;
	}

	private async peerOperation(
		userId: string,
		deviceId: string,
		active: boolean,
		op: 'controlSync' | 'trustQuery' | 'trustSign',
		body: Json,
	) {
		if (Object.keys(body).length !== 1) throw new MatrixError('M_INVALID_PARAM', 'Expected one Matrix peer');
		const { signatures } = body;
		let { peer } = body;
		if (op === 'trustSign') {
			if (!isObject(signatures) || Object.keys(signatures).length !== 1)
				throw new MatrixError('M_INVALID_PARAM', 'Expected one Matrix signature upload');
			[peer] = Object.keys(signatures);
		}
		if (typeof peer !== 'string') throw new MatrixError('M_INVALID_PARAM', 'Invalid Matrix peer');
		if (op === 'controlSync' && peer === userId) return this.store.control.sync(userId, deviceId, peer);
		if (!active) throw new MatrixError('M_INACTIVE_DEVICE', 'Inactive Matrix device');
		await this.requireJoined(userId, peer);
		if (op === 'controlSync') {
			const remote = domain(peer) !== this.config.serverName ? await this.activeDevices(peer) : undefined;
			return this.store.control.sync(userId, deviceId, peer, remote);
		}
		const keys = await this.exchange('device_keys', { device_keys: { [peer]: [] } }, [peer]);
		if (op === 'trustQuery') {
			const devices = keys.device_keys[peer];
			if (isObject(devices)) {
				keys.device_keys[peer] = Object.fromEntries(
					Object.entries(devices).filter(([, record]) => isObject(record) && record.dehydrated !== true),
				);
			}
			return this.store.mergeTrust(userId, deviceId, keys);
		}
		const master = keys.master_keys?.[peer];
		if (!isObject(master) || master.user_id !== peer) throw new MatrixError('M_FORBIDDEN', 'Expected a current Matrix peer master');
		if (await this.store.trustSign(userId, deviceId, signatures as Json, master)) this.wake(userId);
		return { failures: {} };
	}

	private async requireJoined(userId: string, peer: string) {
		if (!domain(peer)) throw new MatrixError('M_INVALID_PARAM', 'Expected a joined Matrix peer');
		if (peer === userId || !(await this.localPeers(userId, [peer])).has(peer)) {
			throw new MatrixError('M_FORBIDDEN', 'Expected a joined Matrix peer');
		}
	}

	private async activeDevices(userId: string) {
		const { device_keys } = await this.exchange('device_keys', { device_keys: { [userId]: [] } }, [userId]);
		const devices = device_keys[userId];
		if (!isObject(devices)) throw new Error('Missing Matrix device directory');
		const active = new Set<string>();
		for (const [id, record] of Object.entries(devices)) {
			if (!isObject(record) || record.dehydrated === true || record.user_id !== userId || record.device_id !== id || !isObject(record.keys))
				continue;
			if (typeof record.keys[`ed25519:${id}`] === 'string' && typeof record.keys[`curve25519:${id}`] === 'string') active.add(id);
		}
		return active;
	}

	private async checkSiblings(sender: string, actorId: string, type: string, targets: Record<string, Json>) {
		const { keys, devices } = await this.store.manage(sender, actorId);
		const verifying = Object.hasOwn(verification, type);
		const curve = (id: string) => {
			const device = keys.device_keys[sender][id]?.keys;
			return isObject(device) ? device[`curve25519:${id}`] : undefined;
		};
		for (const [deviceId, content] of Object.entries(targets)) {
			const recipient = devices.find((item) => item.deviceId === deviceId);
			if (deviceId === actorId || !recipient || (!verifying && recipient.status !== 'active')) {
				throw new MatrixError('M_FORBIDDEN', 'Invalid Matrix control recipient');
			}
			if (type !== 'm.room.encrypted') continue;
			const key = curve(deviceId);
			if (
				content.sender_key !== curve(actorId) ||
				typeof key !== 'string' ||
				!isObject(content.ciphertext) ||
				Object.keys(content.ciphertext).length !== 1 ||
				!Object.hasOwn(content.ciphertext, key)
			) {
				throw new MatrixError('M_FORBIDDEN', 'Matrix control keys do not match active devices');
			}
		}
	}

	private async controlSend(sender: string, actorId: string, active: boolean, body: Json, authorizeDelivery?: () => Promise<void>) {
		const { type, messages, txnId } = body;
		if (Object.keys(body).length !== 3 || typeof type !== 'string' || typeof txnId !== 'string' || !txnId || txnId.length > 512) {
			throw new MatrixError('M_INVALID_PARAM', 'Invalid Matrix control transaction');
		}
		const verifying = Object.hasOwn(verification, type);
		if (!active && !verifying) throw new MatrixError('M_INACTIVE_DEVICE', 'Inactive Matrix device');
		const groups = controlGroups(type, messages, actorId);
		const authorize = groups.size > 1 || !groups.has(this.config.serverName) ? remoteAuthorization(authorizeDelivery) : undefined;
		for await (const group of groups.values()) {
			for await (const [userId, targets] of Object.entries(group)) {
				if (userId === sender) {
					await this.checkSiblings(sender, actorId, type, targets);
					continue;
				}
				if (!active || !verifying) throw new MatrixError('M_FORBIDDEN', 'Expected same-account Matrix devices');
				await this.requireJoined(sender, userId);
				const devices = await this.activeDevices(userId);
				if (Object.keys(targets).some((id) => !devices.has(id))) throw new MatrixError('M_INACTIVE_DEVICE', 'Inactive Matrix recipient');
			}
		}
		const local = groups.get(this.config.serverName);
		if (local) {
			for await (const [userId, targets] of Object.entries(local)) {
				for await (const [deviceId, content] of Object.entries(targets)) {
					if (await this.store.control.enqueue({ sender, actorId, userId, deviceId, type, txnId, content })) this.wake(userId);
				}
			}
			groups.delete(this.config.serverName);
		}
		if (authorize) {
			if ((await this.status(sender, actorId)) !== 'active') throw new MatrixError('M_INACTIVE_DEVICE', 'Inactive Matrix sender');
			const transaction = transactionId('control', sender, actorId, txnId);
			const message_id = transaction.slice(0, 32);
			for await (const [server, group] of groups) {
				// A recipient can decline before sending a ready event that identifies its device.
				const routing = type === 'm.key.verification.cancel' ? { sender_device: actorId } : {};
				const content = { sender, type, message_id, messages: group, ...routing };
				const targets = Object.keys(group);
				const scope = [sender, ...targets];
				const revision = await this.cachedRevision(scope);
				await this.sender.deliver(server, transaction, [{ edu_type: 'm.direct_to_device', content }], {
					revision,
					authorize: async () => {
						const { directories } = await this.synchronize(targets);
						for (const target of targets) {
							// eslint-disable-next-line no-await-in-loop -- Stop checking recipients at the first revoked membership.
							await this.requireJoined(sender, target);
							const directory = directories.get(target);
							if (!directory || Object.keys(group[target]).some((id) => !Object.hasOwn(directory.devices, id))) {
								throw new MatrixError('M_INACTIVE_DEVICE', 'Inactive Matrix recipient');
							}
						}
						await authorize();
						if ((await this.status(sender, actorId)) !== 'active') {
							throw new MatrixError('M_INACTIVE_DEVICE', 'Stale Matrix verification devices');
						}
						if ((await this.cachedRevision(scope)) !== revision) {
							throw new MatrixError('M_STALE_REVISION', 'Stale Matrix verification devices');
						}
					},
				});
			}
		}
		return {};
	}

	private async exchange(field: KeyRequest, body: Json, peers: string[] | Set<string>, requester?: string) {
		const groups = byServer(field, body[field], peers);
		const local = groups.get(this.config.serverName);
		groups.delete(this.config.serverName);
		const result: Record<string, Json> = { [field]: {}, failures: {} };
		if (field === 'one_time_keys') {
			if (local) result.one_time_keys = (await this.store.claim({ one_time_keys: local })).one_time_keys;
			await federationWork.each(groups, async ([server, one_time_keys]) => {
				const response = await this.requests.post<Json>(server, FederationEndpoints.claimKeys, undefined, undefined, { one_time_keys });
				if (!isObject(response.one_time_keys)) throw new Error('Invalid Matrix key response');
				for (const id of Object.keys(one_time_keys)) {
					const keys = response.one_time_keys[id];
					if (isObject(keys)) result.one_time_keys[id] = keys;
				}
			});
			return result;
		}

		if (local) {
			const own = requester && Object.hasOwn(local, requester) ? requester : undefined;
			const keys = await this.store.query({ device_keys: local }, own);
			result.device_keys = keys.device_keys;
			if (keys.user_signing_keys) result.user_signing_keys = keys.user_signing_keys;
			if (Object.keys(keys.master_keys).length) {
				result.master_keys = keys.master_keys;
				result.self_signing_keys = keys.self_signing_keys;
			}
		}
		if (!groups.size) return result;
		const { directories } = await this.synchronize(Array.from(groups.values()).flatMap(Object.keys)).catch(retryableRead);
		const requested = body.device_keys as Record<string, string[]>;
		for (const [id, { devices, master, self }] of directories) {
			const ids = requested[id];
			result.device_keys[id] = ids.length
				? Object.fromEntries(Object.entries(devices).filter(([device]) => ids.includes(device)))
				: devices;
			if (master && self) {
				(result.master_keys ??= {})[id] = master;
				(result.self_signing_keys ??= {})[id] = self;
			}
		}
		return result;
	}

	start(intervalMs = 5000) {
		const run = () => {
			if (!this.config.serverName || this.replay) {
				return this.replay;
			}
			this.replay = this.flush()
				.catch(() => this.logger.warn('Matrix device notifications remain pending; retrying on the next pass'))
				.finally(() => {
					this.replay = undefined;
				});
			return this.replay;
		};
		if (!this.timer) {
			this.timer = setInterval(run, intervalMs);
			this.timer.unref();
		}
		return run();
	}

	async stop() {
		clearInterval(this.timer);
		this.timer = undefined;
		await this.replay;
		this.flushWakes();
	}

	/** Give healthy peers a chance to catch up, but do not hold the user's login or revocation open for an offline peer. */
	private async notifyPeers(userId: string) {
		const deadline = Promise.withResolvers<void>();
		const timer = setTimeout(deadline.resolve, 1000);
		try {
			await Promise.race([this.flush(userId), deadline.promise]);
		} finally {
			clearTimeout(timer);
		}
	}

	private async flush(userId?: string) {
		const pending = await this.store.pending(userId);
		if (!pending.length) {
			return;
		}
		if (pending.length === 1) {
			return this.schedule(pending[0], userId !== undefined);
		}
		await notificationWork.each(pending, (update) => this.schedule(update, false));
	}

	/** Serialize changes for each account so a slow request cannot overtake a later deletion. */
	private schedule(update: DeviceUpdate, wakePeers: boolean) {
		const { userId, stream } = update;
		const running = this.sending.get(userId);
		if (running && running.stream >= stream) {
			return running.promise;
		}
		const send = () => this.broadcast(update, wakePeers);
		const promise = (running ? running.promise.then(send, send) : send()).finally(() => {
			if (this.sending.get(userId)?.stream === stream) {
				this.sending.delete(userId);
			}
		});
		this.sending.set(userId, { stream, promise });
		return promise;
	}

	private async broadcast({ userId, deviceId, stream, deleted, previous }: DeviceUpdate, wakePeers: boolean) {
		const destinations = new Set<string>();
		for (const peer of await this.joinedUsers([userId])) {
			const server = domain(peer);
			if (server && server !== this.config.serverName) destinations.add(server);
			else if (wakePeers && peer !== userId) this.wake(peer);
		}
		if (destinations.size) {
			const { stream_id, devices, master_key, self_signing_key } = await this.devices(userId);
			if (stream_id !== stream) {
				return;
			}
			const device = deleted ? { device_id: deviceId, deleted: true } : devices.find(({ device_id }) => device_id === deviceId);
			if (!device) {
				throw new Error('Published device not found');
			}
			// A caught-up peer can apply a deletion even if its reverse connection is down. Coalesced changes still require a resync.
			const content = { user_id: userId, stream_id, prev_id: previous === undefined ? [] : [previous], ...device };
			const edus: BaseEDU[] = [{ edu_type: 'm.device_list_update', content }];
			if (previous === undefined && master_key && self_signing_key) {
				edus.push({ edu_type: 'm.signing_key_update', content: { user_id: userId, master_key, self_signing_key } });
			}
			const id = transactionId('update', userId, deviceId, stream);
			let failed = false;
			await federationWork.each(destinations, async (server) => {
				try {
					await this.sender.deliver(server, id, edus);
				} catch {
					failed = true;
				}
			});
			if (failed) {
				// The local change is final. Keep its outbox entry until every destination acknowledges it.
				this.logger.warn('Matrix device notification pending; retrying on the next pass');
				return;
			}
		}
		await this.store.acknowledge(userId, stream);
	}

	private parseDeviceMessage({ type, txnId, revision, audience }: Json) {
		if (
			type !== 'm.room.encrypted' ||
			typeof txnId !== 'string' ||
			!txnId ||
			typeof revision !== 'string' ||
			!/^[a-f0-9]{64}$/.test(revision) ||
			(audience !== undefined && (typeof audience !== 'string' || !/^[a-f0-9]{64}$/.test(audience)))
		) {
			throw new MatrixError('M_INVALID_PARAM', 'Expected an encrypted device message, transaction ID and revision');
		}
		return { type, txnId, revision, audience } as const;
	}

	private async send(
		sender: string,
		deviceId: string,
		body: Json,
		peers: string[],
		authorizeDelivery?: () => Promise<void>,
		binding?: RoomBinding,
	) {
		const { type, txnId, revision, audience } = this.parseDeviceMessage(body);
		const transaction = transactionId('send', sender, deviceId, txnId);
		const groups = byServer('messages', body.messages, peers);
		if (!groups.size) throw new MatrixError('M_INVALID_PARAM', 'Missing Matrix recipients');
		const local = groups.get(this.config.serverName);
		const federated = groups.size > 1 || !local;
		const authorizeRemote = federated ? remoteAuthorization(authorizeDelivery) : undefined;
		if (federated && binding && !this.keyDeliveryEnabled) throw new MatrixError('M_FORBIDDEN', 'Missing Matrix delivery authorization');
		let key: KeyGrant | undefined;
		if (binding) {
			const { uid, rid } = binding;
			if (typeof uid !== 'string' || !uid || typeof rid !== 'string' || !rid || !audience) {
				throw new MatrixError('M_FORBIDDEN', 'Invalid Matrix room authorization');
			}
			if (federated) key = { uid, rid, sender, deviceId, revision, audience };
		}
		const scope = audience ? transactionId('room', revision, audience) : revision;
		const device_keys = Object.fromEntries([sender, ...Object.keys(local ?? {})].map((id) => [id, []]));
		const [fresh, own] = await Promise.all([this.preflight(peers, 'delivery'), this.store.query({ device_keys })]);
		if (revision !== fresh.revision) throw new MatrixError('M_STALE_REVISION', 'Stale Matrix device revision');
		const actor = curveKey(own.device_keys[sender], deviceId);
		if (typeof actor !== 'string') throw new MatrixError('M_INACTIVE_DEVICE', 'Inactive Matrix device');
		// Rust may split the audience into multiple transactions. Every envelope in this chunk must still be current.
		let remoteCount = 0;
		for (const messages of groups.values()) {
			for (const [user, targets] of Object.entries(messages)) {
				if (messages !== local) remoteCount++;
				const devices = own.device_keys[user] ?? fresh.directories.get(user)?.devices;
				if (!matchesRoomTargets(targets, devices, actor, Boolean(binding), user === sender ? deviceId : undefined)) {
					throw new MatrixError('M_FORBIDDEN', 'Matrix room keys do not match active devices');
				}
			}
		}
		if (key && authorizeRemote) await authorizeRemote();
		const checkRevision = async () => {
			if (revision !== (await this.cachedRevision(peers))) throw new MatrixError('M_STALE_REVISION', 'Stale Matrix device revision');
		};
		if (local) {
			await deviceWork.each(localShares(local), async (batch) => {
				await checkRevision();
				if (batch.length === 1) {
					const [{ userId, id, content }] = batch;
					if (await this.store.enqueue(userId, id, transaction, { sender, type, content })) this.wake(userId);
					return;
				}
				const delivered = await this.store.enqueueBatch(sender, transaction, batch);
				for (const userId of delivered) this.wake(userId);
			});
			groups.delete(this.config.serverName);
		}
		if (!authorizeRemote) return {};
		const admission = key && new PendingReads<void>(deviceWork);
		let width = 1;
		await federationWork.each(
			groups,
			([server, messages]) => {
				const content = { sender, type, message_id: transaction.slice(0, 32), messages };
				const authorize = async () => {
					// Refresh the actual destination after any wait, using only this dispatch's reserved slots.
					await this.synchronize(Object.keys(messages), new KeyWorkPool(width));
					await authorizeRemote();
					if ((await this.status(sender, deviceId)) !== 'active') throw new MatrixError('M_INACTIVE_DEVICE', 'Inactive Matrix sender');
					await deviceWork.run(checkRevision);
				};
				return this.sender.deliver(server, transaction, [{ edu_type: 'm.direct_to_device', content }], {
					revision: scope,
					key,
					authorize: admission ? () => admission.run(scope, checkRevision) : authorize,
				});
			},
			async (batch, _deferred, slots) => {
				width = Math.floor(slots / batch.length);
				if (!admission) await deviceWork.run(checkRevision);
			},
			remoteCount,
		);
		return {};
	}

	/** Olm envelopes hide the room. Only a shared, resolved Megolm room can establish a peer relationship. */
	private async encryptedRoom(roomId: RoomID) {
		const state = await this.state.getLatestRoomState(roomId);
		const room = new RoomState(state);
		const encryption = state.get('m.room.encryption:')?.getContent();
		if (room.isInviteOnly() && encryption && 'algorithm' in encryption && encryption.algorithm === 'm.megolm.v1.aes-sha2') {
			return { room, state };
		}
	}

	/** Only syncs admitted before the first room read can share its state. Each still needs its own current join. */
	private async syncPeers(userId: string, wave: SyncRooms) {
		const rooms = await roomWork.run(() => this.events.findRoomIdsWithJoin([userId]));
		if (rooms.length && wave === this.syncRooms) this.syncRooms = new Map();
		const peers = new Set([userId]);
		for (const id of rooms) {
			let read = wave.get(id);
			if (!read) {
				read = roomWork.run(async () => {
					const joined = await this.encryptedRoom(id);
					if (!joined) return;
					const members = new Set<string>();
					for (const member of joined.room.members) {
						if (domain(member) && joined.room.isUserInRoom(member)) members.add(member);
					}
					return members;
				});
				wave.set(id, read);
			}
			// eslint-disable-next-line no-await-in-loop -- A single sync must not occupy every room reader.
			const members = await read;
			if (members?.has(userId)) {
				for (const member of members) peers.add(member);
			}
		}
		return [...peers].sort();
	}

	/** Resolve each candidate room once, even when many changed users share it. Never authorize from historical joins. */
	private async joinedUsers(users: string[], localOnly = false) {
		const peers = new Set<string>();
		if (!localOnly) peers.add(users[0]);
		const sources = users.length > 1 ? new Set(users) : undefined;
		const rooms = await roomWork.run(() => this.events.findRoomIdsWithJoin(users));
		await roomWork.each(rooms, async (roomId) => {
			const joined = await this.encryptedRoom(roomId);
			if (!joined || (!sources && !joined.room.isUserInRoom(users[0]))) return;
			const { members } = joined.room;
			if (sources && !members.some((id) => sources.has(id))) return;
			for (const id of members) {
				const server = domain(id);
				if (server && (!localOnly || server === this.config.serverName)) peers.add(id);
			}
		});
		return peers;
	}

	private async localPeers(sender: string, targets: string[], allowInvites = false) {
		const peers = new Set<string>();
		const rooms = await this.events.findRoomIdsWithJoin([sender]);
		const invites: EventID[] = [];
		for await (const roomId of rooms) {
			const joined = await roomWork.run(() => this.encryptedRoom(roomId));
			if (!joined?.room.isUserInRoom(sender)) continue;
			for (const id of targets) {
				if (peers.has(id)) {
					continue;
				}
				const member = joined.state.get(`m.room.member:${id}`);
				if (!member?.isMembershipEvent()) {
					continue;
				}
				if (member.getMembership() === 'join') {
					peers.add(id);
					if (peers.size === targets.length) {
						return peers;
					}
				} else if (allowInvites && member.getMembership() === 'invite' && member.sender === sender) {
					invites.push(member.eventId);
				}
			}
		}
		// Early shares stay opaque until the joined peer scope allows sync.
		if (allowInvites && peers.size < targets.length) {
			const pending = targets.filter((id) => !peers.has(id));
			for (const id of await this.events.pendingInviteRecipients(sender, pending, rooms, invites)) {
				peers.add(id);
			}
		}
		return peers;
	}

	private async receiveDeviceList(sender: string, { stream_id, prev_id }: Json) {
		if (typeof stream_id !== 'number' || !Number.isSafeInteger(stream_id) || stream_id < 0) return;
		const peers = await this.joinedUsers([sender], true);
		const previous = Array.isArray(prev_id) && prev_id.every(Number.isSafeInteger) ? prev_id : [];
		if (peers.size && (await this.store.changed(sender, stream_id, previous))) {
			for (const peer of peers) this.wake(peer);
		}
	}

	async receive(origin: string, { edu_type, content }: BaseEDU) {
		if (!origin || origin === this.config.serverName || !isObject(content)) {
			return;
		}
		const sender = edu_type === 'm.direct_to_device' ? content.sender : content.user_id;
		if (typeof sender !== 'string' || domain(sender) !== origin) {
			return;
		}
		if (edu_type === 'm.device_list_update') return this.receiveDeviceList(sender, content);
		if (edu_type === 'm.signing_key_update') {
			const { master_key, self_signing_key } = content;
			const keys = [master_key, self_signing_key].filter((key) => key !== undefined);
			if (!keys.length || !keys.every((key) => isObject(key) && key.user_id === sender)) return;
			const peers = await this.joinedUsers([sender], true);
			const signing = { master_key: master_key ?? null, self_signing_key: self_signing_key ?? null };
			if (peers.size && (await this.store.signingChanged(sender, transactionId(encodeCanonicalJson(signing))))) {
				for (const peer of peers) this.wake(peer);
			}
			return;
		}
		const { message_id, messages, type } = content;
		if (edu_type !== 'm.direct_to_device' || typeof message_id !== 'string' || !message_id || !isObject(messages)) return;
		const targets = Object.keys(messages).filter((id) => domain(id) === this.config.serverName);
		if (!targets.length) return;
		if (type === 'm.room.encrypted') {
			await this.deliver(sender, message_id, messages, await this.localPeers(sender, targets, true));
			return;
		}
		if (message_id.length > 512 || targets.length > 100) return;
		if (type === 'm.room_key.withheld') {
			await this.receiveWithheld(sender, message_id, messages, targets, content.sender_device);
			return;
		}
		if (typeof type !== 'string' || !Object.hasOwn(verification, type)) return;
		const peers = await this.localPeers(sender, targets);
		if (!peers.size) return;
		await this.receiveVerification(sender, type, message_id, peers, messages, content.sender_device);
	}

	// Another shared room, or a later rejoin, must not authorize a queued history notice.
	private async withheldScope(rooms: JoinedRooms, roomId: RoomID, sender: string, userId: string) {
		if (!rooms.has(roomId)) {
			try {
				rooms.set(roomId, await roomWork.run(() => this.encryptedRoom(roomId)));
			} catch (error) {
				if (!(error instanceof UnknownRoomError)) throw error;
				rooms.set(roomId, undefined);
			}
		}
		const joined = rooms.get(roomId);
		if (!joined?.room.isUserInRoom(sender) || !joined.room.isUserInRoom(userId)) return;
		const actor = joined.state.get(`m.room.member:${sender}`);
		const recipient = joined.state.get(`m.room.member:${userId}`);
		if (actor && recipient) return transactionId(actor.eventId, recipient.eventId);
	}

	// Device and signing changes invalidate queued advisories, not encrypted deliveries. Sync must not depend on a live remote.
	private async filterWithheld(userId: string, events: Json[]) {
		const senders = new Set<string>();
		for (const { type, sender } of events) {
			if (type === 'm.room_key.withheld' && typeof sender === 'string') senders.add(sender);
		}
		const streams = await this.store.streams([...senders]);
		const visible: Json[] = [];
		const rooms: JoinedRooms = new Map();
		for await (const event of events) {
			if (event.type !== 'm.room_key.withheld') {
				visible.push(event);
				continue;
			}
			const { sender, content, received_at, membership, revision } = event;
			if (typeof sender !== 'string' || revision !== revisionHash([sender], streams)) continue;
			if (typeof received_at !== 'number' || received_at <= Date.now() - withheldLifetime) continue;
			const parsed = withheld.safeParse(content);
			if (!parsed.success || !membership || membership !== (await this.withheldScope(rooms, parsed.data.room_id as RoomID, sender, userId)))
				continue;
			visible.push({ type: event.type, sender, content: parsed.data, received_at });
		}
		return visible;
	}

	private async receiveWithheld(sender: string, messageId: string, messages: Json, targets: string[], claimed: unknown) {
		const rooms: JoinedRooms = new Map();
		let directory: RemoteDirectory | undefined;
		let revision: string | undefined;
		let count = 0;
		for await (const { userId, id, content } of recipients(messages, targets)) {
			if (++count > 100) return;
			if (!id || id === '*' || id.length > 512) continue;
			// Only session-specific codes are meaningful here. Never forward the sender's free-form reason.
			const parsed = withheld.safeParse(content);
			if (!parsed.success) continue;
			const { room_id, sender_key, from_device } = parsed.data;
			const membership = await this.withheldScope(rooms, room_id as RoomID, sender, userId);
			if (!membership || (await this.status(userId, id)) !== 'active') continue;
			if (!directory) {
				// An uncheckable advisory must not prevent a later key in this transaction from reaching its mailbox.
				const checked = await this.preflight([sender], 'delivery').catch(() => undefined);
				if (!checked) return;
				directory = checked.directories.get(sender);
				if (!directory) return;
				revision = checked.revision;
			}
			const { devices } = directory;
			const actor = Object.keys(devices).find((key) => curveKey(devices, key) === sender_key);
			if (!actor || (from_device !== undefined && actor !== from_device) || (claimed !== undefined && actor !== claimed)) continue;
			const event = {
				type: 'm.room_key.withheld',
				sender,
				content: { ...parsed.data, from_device: actor },
				received_at: Date.now(),
				membership,
				revision,
			};
			if (await this.store.enqueue(userId, id, messageId, event)) this.wake(userId);
		}
	}

	private async receiveVerification(sender: string, type: string, txnId: string, peers: Set<string>, messages: Json, claimed: unknown) {
		const actors = await this.activeDevices(sender);
		let count = 0;
		for await (const userId of peers) {
			const devices = messages[userId];
			if (!isObject(devices)) continue;
			for await (const [deviceId, content] of Object.entries(devices)) {
				if (++count > 100) return;
				if (!deviceId || deviceId === '*' || !isObject(content) || !verification[type].safeParse(content).success) continue;
				const transactionId = content.transaction_id as string;
				const actor = content.from_device ?? (await this.store.control.verificationActor(sender, userId, deviceId, transactionId));
				const actorId = actor ?? (type === 'm.key.verification.cancel' ? claimed : undefined);
				if (typeof actorId !== 'string' || !actors.has(actorId) || (claimed !== undefined && actorId !== claimed)) continue;
				if ((await this.status(userId, deviceId)) !== 'active') continue;
				if (await this.store.control.enqueue({ sender, actorId, userId, deviceId, type, txnId, content }, true)) this.wake(userId);
			}
		}
	}

	private async deliver(sender: string, messageId: string, messages: Json, peers: Set<string>) {
		if (!peers.size) return;
		const device_keys = Object.fromEntries(Array.from(peers, (id) => [id, []]));
		const active = await this.store.query({ device_keys });
		await deviceWork.each(recipients(messages, peers, active.device_keys), async ({ userId, id, content }) => {
			if (await this.store.enqueue(userId, id, messageId, { sender, type: 'm.room.encrypted', content })) this.wake(userId);
		});
	}
}
