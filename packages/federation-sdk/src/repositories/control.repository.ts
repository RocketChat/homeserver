import { createHash } from 'node:crypto';

import type { Collection, Db, MongoClient } from 'mongodb';
import * as z from 'zod';

import type { DeviceStatus } from './e2ee.repository';
import { MatrixError } from '../matrix-error';

type Json = Record<string, unknown>;
type State = { status: DeviceStatus; epoch: string | undefined };
type Message = {
	sender: string;
	actorId: string;
	userId: string;
	deviceId: string;
	type: string;
	txnId: string;
	content: Json;
};
type Delivery = {
	_id: string;
	userId: string;
	deviceId: string;
	epoch: string;
	sender: string;
	actorId: string;
	senderEpoch: string;
	remote: boolean;
	sequence: number;
	created: Date;
	transactionId?: string;
	type: string;
	json?: string;
};

const pageSize = 100;
const retention = 7 * 24 * 60 * 60;
const pending = () => ({ json: { $exists: true }, created: { $gt: new Date(Date.now() - retention * 1000) } });
const verification = /^m\.key\.verification\.(request|ready|start|accept|key|mac|done|cancel)$/;
const acknowledgements = z.array(z.string().regex(/^[A-Za-z0-9_-]{43}$/)).max(pageSize);
const digest = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('base64url');

function allowed(self: boolean, type: string, actor: DeviceStatus, target: DeviceStatus) {
	if (actor === 'active' && target === 'active') {
		return verification.test(type) || (self && ['m.secret.request', 'm.room_key_request', 'm.room.encrypted'].includes(type));
	}
	if (!self || !verification.test(type)) return false;
	return (actor === 'active' && target === 'pending') || (actor === 'pending' && target === 'active');
}

export class ControlRepository {
	private readonly mongo: MongoClient;

	private readonly inbox: Collection<Delivery>;

	private readonly counters: Collection<{ _id: string; sequence: number }>;

	private indexes?: Promise<unknown>;

	constructor(db: Db, private readonly state: (userId: string, deviceId: string) => Promise<State>) {
		this.mongo = (db as Db & { client: MongoClient }).client;
		this.inbox = db.collection('matrix_control_inbox');
		this.counters = db.collection('matrix_control_sequences');
	}

	private ensureIndexes() {
		this.indexes ??= Promise.all([
			this.inbox.createIndex(
				{ userId: 1, deviceId: 1, epoch: 1, sender: 1, sequence: 1 },
				{ partialFilterExpression: { json: { $exists: true } } },
			),
			this.inbox.createIndex({ sender: 1, actorId: 1, senderEpoch: 1 }),
			this.inbox.createIndex(
				{ userId: 1, deviceId: 1, epoch: 1, sender: 1, transactionId: 1 },
				{ partialFilterExpression: { transactionId: { $exists: true } } },
			),
			this.inbox.createIndex({ created: 1 }, { expireAfterSeconds: retention }),
		]);
		return this.indexes;
	}

	private async endpoints({ sender, actorId, userId, deviceId }: Message, remote: boolean) {
		const [target, actor] = await Promise.all([
			this.state(userId, deviceId),
			remote ? { status: 'active' as const, epoch: undefined } : this.state(sender, actorId),
		]);
		return { target: target.status, actor: actor.status, epoch: target.epoch ?? '', senderEpoch: actor.epoch ?? '' };
	}

	async enqueue(message: Message, remote = false) {
		const { sender, actorId, userId, deviceId, type, txnId, content } = message;
		const self = sender === userId;
		if ((self && (actorId === deviceId || remote)) || deviceId === '*' || actorId === '*' || !txnId || txnId.length > 512) {
			throw new MatrixError('M_INVALID_PARAM', 'Invalid Matrix control route');
		}
		const json = JSON.stringify(content);
		if (Buffer.byteLength(json) > 128 * 1024) throw new MatrixError('M_INVALID_PARAM', 'Matrix control content too large');
		const { target, actor, epoch, senderEpoch } = await this.endpoints(message, remote);
		if (!allowed(self, type, actor, target)) throw new MatrixError('M_FORBIDDEN', 'Invalid Matrix control devices');
		await this.ensureIndexes();
		const scope = digest(userId, deviceId);
		const _id = digest(scope, epoch, sender, actorId, senderEpoch, txnId);
		const route = { userId, deviceId, epoch, sender };
		const binding = remote && ['m.key.verification.request', 'm.key.verification.ready', 'm.key.verification.start'].includes(type);
		// Serialize admissions for the target so concurrent senders cannot all take the final slot.
		const admitted = await this.mongo.withSession((session) =>
			session.withTransaction(async () => {
				const { sequence } = (await this.counters.findOneAndUpdate(
					{ _id: scope },
					{ $inc: { sequence: 1 } },
					{ session, upsert: true, returnDocument: 'after' },
				)) as { sequence: number };
				const full = await this.inbox
					.find({ ...route, ...pending() }, { session, projection: { _id: 1 } })
					.skip(999)
					.limit(1)
					.next();
				if (full) {
					if (await this.inbox.findOne({ _id }, { session, projection: { _id: 1 } })) return false;
					throw new Error('Matrix control mailbox full');
				}
				const delivery = {
					...route,
					actorId,
					senderEpoch,
					remote,
					sequence,
					created: new Date(),
					...(binding && typeof content.transaction_id === 'string' && { transactionId: content.transaction_id }),
					type,
					json,
				};
				const result = await this.inbox.updateOne({ _id }, { $setOnInsert: delivery }, { session, upsert: true });
				return result.upsertedCount > 0;
			}),
		);
		// A reset or tombstone can win between the initial device checks and the insert.
		const live = await this.endpoints(message, remote);
		if (epoch !== live.epoch || senderEpoch !== live.senderEpoch || !allowed(self, type, live.actor, live.target)) {
			await this.inbox.deleteOne({ _id });
			if (live.target === 'revoked') await this.counters.deleteOne({ _id: scope });
			throw new MatrixError('M_INACTIVE_DEVICE', 'Inactive Matrix control device');
		}
		return admitted;
	}

	// Continuations without from_device may use only an unambiguous, recent remote handshake.
	async verificationActor(sender: string, userId: string, deviceId: string, transactionId: string) {
		const { status, epoch = '' } = await this.state(userId, deviceId);
		if (status !== 'active') return;
		const actors = await this.inbox.distinct('actorId', {
			sender,
			userId,
			deviceId,
			epoch,
			remote: true,
			transactionId,
			created: { $gt: new Date(Date.now() - 10 * 60 * 1000) },
		});
		return actors.length === 1 ? actors[0] : undefined;
	}

	async sync(userId: string, deviceId: string, peer: string, remoteActors?: Set<string>) {
		await this.ensureIndexes();
		const { epoch = '' } = await this.state(userId, deviceId);
		const batch = await this.inbox
			.find<Delivery & { json: string }>({
				userId,
				deviceId,
				epoch,
				sender: peer,
				...pending(),
			})
			.sort({ sequence: 1 })
			.limit(pageSize)
			.toArray();
		const self = peer === userId;
		const actors = new Map<string, State>();
		if (!remoteActors) {
			const ids = new Set(batch.map(({ actorId }) => actorId));
			await Promise.all(Array.from(ids, async (id) => actors.set(id, await this.state(peer, id))));
		}
		const { status: target, epoch: current = '' } = await this.state(userId, deviceId);
		if (epoch !== current || (target !== 'active' && !(self && target === 'pending')))
			throw new MatrixError('M_INACTIVE_DEVICE', 'Inactive Matrix control device');
		const events: { type: string; sender: string; content: Json }[] = [];
		const ids: string[] = [];
		const stale: string[] = [];
		for (const item of batch) {
			const local = actors.get(item.actorId);
			const remote = remoteActors?.has(item.actorId) ? 'active' : 'unknown';
			const actor = item.remote ? remote : local?.status ?? 'unknown';
			if (item.senderEpoch !== (local?.epoch ?? '') || !allowed(self, item.type, actor, target)) {
				stale.push(item._id);
				continue;
			}
			events.push({ sender: peer, type: item.type, content: JSON.parse(item.json) });
			ids.push(item._id);
		}
		// A stale handshake must not become usable again on a delayed retry.
		if (stale.length) await this.inbox.updateMany({ _id: { $in: stale } }, { $unset: { json: '', transactionId: '' } });
		return { events, ids };
	}

	async ack(userId: string, deviceId: string, ids: unknown) {
		const received = acknowledgements.safeParse(ids);
		if (!received.success) throw new MatrixError('M_INVALID_PARAM', 'Invalid Matrix control acknowledgements');
		const { status, epoch = '' } = await this.state(userId, deviceId);
		if (status !== 'active' && status !== 'pending') throw new MatrixError('M_INACTIVE_DEVICE', 'Inactive Matrix control device');
		// Discard the payload, retaining the retry id and verification binding until expiry.
		await this.inbox.updateMany({ userId, deviceId, epoch, _id: { $in: received.data } }, { $unset: { json: '' } });
		return {};
	}

	async purge(userId: string, deviceId: string, epoch?: string) {
		await this.inbox.deleteMany({
			$or: [
				{ userId, deviceId, ...(epoch !== undefined && { epoch }) },
				{ sender: userId, actorId: deviceId, ...(epoch !== undefined && { senderEpoch: epoch }) },
			],
		});
		if (epoch === undefined) await this.counters.deleteOne({ _id: digest(userId, deviceId) });
	}
}
