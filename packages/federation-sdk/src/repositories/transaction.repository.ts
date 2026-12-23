import { createHash, randomUUID } from 'node:crypto';

import type { ClientSession, Collection, Db, MongoClient } from 'mongodb';

import { createWriterQueue } from './writer-queue';
import { MatrixError } from '../matrix-error';

type Route = { origin: string; destination: string };

type Pending = { kind: 'pdu' | 'edu' | 'update'; json: string } | { kind: 'key'; json: string; grant: KeyGrant };
export type PersistRoomEvent = (session: ClientSession, db: Db) => Promise<string[]>;

type Lane = Route & {
	_id: string;
	head: number;
	tail: number;
	end?: number;
	attempts: number;
	owner?: string;
	due?: Date;
	blocked?: 'requires-client-retry' | 'authorization-revoked' | 'cancellation-refused';
	refusalStatus?: number;
	retryRequested?: true;
	barrier?: true;
	attempted?: true;
	clientUntil?: Date;
};

export type Delivery = { txnId: string; digest: string; timestamp: number };

export type KeyGrant = {
	uid: string;
	rid: string;
	sender: string;
	deviceId: string;
	revision: string;
	audience: string;
};

type Entry = {
	_id: string;
	route: string;
	sequence: number;
	txnId: string;
	timestamp: number;
	kind: 'pdu' | 'edu' | 'update' | 'client' | 'key';
	grant?: KeyGrant;
	cancelled?: true;
	reconciled?: true;
	receiptOwner?: string;
	json?: string;
	digest?: string;
	acknowledged?: true;
};

export type Lease = {
	route: string;
	owner: string;
	attempts: number;
	end: number;
	first: Entry;
	batch: Entry[];
	barrier?: true;
};

const majority = { w: 'majority' } as const;
const leaseMs = 60_000;
const clientWindowMs = 10 * 60_000;
const receiptOwner = (sender: string, deviceId: string) =>
	createHash('sha256')
		.update(JSON.stringify([sender, deviceId]))
		.digest('base64url');
const routeId = ({ origin, destination }: Route) => JSON.stringify([origin, destination]);

function assertCancellation(first: Entry, count: number) {
	if (!first.cancelled || first.json || first.grant || !first.digest || count !== 1 || (first.kind !== 'key' && first.kind !== 'client'))
		throw new Error('Invalid Matrix cancellation');
}

function assertClientDelivery(first: Entry, client?: Delivery) {
	if (first.kind !== 'client' || first.txnId !== client?.txnId || first.digest !== client.digest || first.timestamp !== client.timestamp) {
		throw new Error('Matrix delivery blocked: original client transaction required');
	}
}

function deliveryReceipt(first: Entry, cancelled: boolean) {
	if (cancelled) return { cancelled: true as const };
	if (first.cancelled) return { reconciled: true as const };
	return {
		acknowledged: true as const,
		...(first.grant && { receiptOwner: receiptOwner(first.grant.sender, first.grant.deviceId) }),
	};
}

/** Only the current owner can advance past an acknowledgement or a provably unsent key. */
export class TransactionRepository {
	private readonly lanes: Collection<Lane>;

	private readonly entries: Collection<Entry>;

	private indexes?: Promise<unknown>;

	private readonly mongo: MongoClient;

	private readonly withWriters = createWriterQueue();

	constructor(
		private readonly db: Db,
		private readonly maxPending = Number(process.env.FEDERATION_MAX_PENDING_PER_DESTINATION ?? 100_000),
	) {
		if (!Number.isSafeInteger(maxPending) || maxPending < 1) throw new RangeError('Invalid federation queue capacity');
		this.mongo = (db as Db & { client: MongoClient }).client;
		const options = { writeConcern: majority, readConcern: { level: 'majority' }, readPreference: 'primary' } as const;
		this.lanes = db.collection('matrix_federation_destinations', options);
		this.entries = db.collection('matrix_federation_transactions', options);
	}

	private async atomic<T>(keys: string[], run: (session: ClientSession) => Promise<T>) {
		this.indexes ??= Promise.all([
			this.lanes.createIndex({ origin: 1, due: 1 }),
			this.lanes.createIndex({ origin: 1, blocked: 1, clientUntil: 1 }),
			this.entries.createIndex({ route: 1, sequence: 1 }, { unique: true }),
			this.entries.createIndex({ receiptOwner: 1 }, { sparse: true }),
		]).catch((error) => {
			this.indexes = undefined;
			throw error;
		});
		await this.indexes;
		return this.withWriters(keys, () =>
			this.mongo.withSession((session) =>
				session.withTransaction(() => run(session), {
					readConcern: { level: 'snapshot' },
					writeConcern: majority,
					readPreference: 'primary',
				}),
			),
		);
	}

	async ready(origin: string) {
		const now = new Date();
		const candidates = await this.lanes
			.find(
				{
					origin,
					$or: [
						{ due: { $lte: now }, blocked: { $exists: false } },
						{ blocked: 'authorization-revoked', $or: [{ due: { $lte: now } }, { due: { $exists: false } }] },
						{ blocked: 'cancellation-refused', retryRequested: true, due: { $lte: now } },
						{ blocked: 'requires-client-retry', due: { $lte: now }, clientUntil: { $lte: now } },
						{ blocked: 'requires-client-retry', clientUntil: { $exists: false } },
					],
				},
				{ projection: { destination: 1, blocked: 1, clientUntil: 1 } },
			)
			.sort({ due: 1 })
			.limit(64)
			.toArray();
		// During a rolling upgrade, an older worker can introduce a deadline-less request after startup.
		const legacy = candidates.filter((lane) => lane.blocked === 'requires-client-retry' && !lane.clientUntil);
		if (legacy.length) {
			await this.lanes.updateMany(
				{ _id: { $in: legacy.map((lane) => lane._id) }, blocked: 'requires-client-retry', clientUntil: { $exists: false } },
				[{ $set: { clientUntil: { $add: ['$$NOW', clientWindowMs] } } }],
			);
		}
		return candidates
			.filter((lane) => lane.blocked !== 'requires-client-retry' || lane.clientUntil)
			.map(({ _id, destination }) => ({ _id, destination }));
	}

	async wake(route: Route) {
		const _id = routeId(route);
		await this.withWriters([_id], () =>
			this.lanes.updateOne(
				{ _id, due: { $exists: true }, owner: { $exists: false }, blocked: { $nin: ['requires-client-retry', 'cancellation-refused'] } },
				{ $set: { due: new Date(0) } },
			),
		);
	}

	/** An operator can request another attempt on the observed head, never supply a receipt or advance the queue. */
	async retryDelivery(route: Route, sequence: number, barrier: boolean) {
		if (!Number.isSafeInteger(sequence) || sequence < 1) return false;
		const refused = { blocked: 'cancellation-refused' as const, end: sequence };
		const _id = routeId(route);
		const result = await this.withWriters([_id], () =>
			this.lanes.updateOne(
				{
					_id,
					head: sequence - 1,
					tail: { $gte: sequence },
					owner: { $exists: false },
					retryRequested: { $exists: false },
					...(barrier
						? refused
						: {
								$or: [
									refused,
									{ blocked: { $exists: false }, $expr: { $gt: ['$due', '$$NOW'] } },
									{ blocked: 'authorization-revoked', $expr: { $gt: ['$due', '$$NOW'] } },
								],
						  }),
				},
				[
					{
						$set: {
							due: new Date(0),
							retryRequested: { $cond: [{ $eq: ['$blocked', 'cancellation-refused'] }, true, '$$REMOVE'] },
							...(barrier && { barrier: true }),
						},
					},
				],
			),
		);
		return result.matchedCount === 1;
	}

	assertCapacity(lane: Pick<Lane, 'head' | 'tail'>, count: number) {
		if (lane.tail - lane.head + count > this.maxPending) throw new Error('Matrix destination at capacity');
	}

	async prepare(route: Route) {
		const _id = routeId(route);
		await this.withWriters([_id], () =>
			this.lanes.updateOne({ _id }, { $setOnInsert: { ...route, head: 0, tail: 0, attempts: 0 } }, { upsert: true }),
		);
	}

	async append(route: Route, items: Pending[], update?: Delivery) {
		await this.prepare(route);
		const key = routeId(route);
		return this.atomic([key], async (session) => {
			if (update) {
				const prior = await this.entries.findOne({ _id: JSON.stringify([key, update.txnId]) }, { session });
				if (prior) {
					if (prior.digest !== update.digest) throw new MatrixError('M_TRANSACTION_CONFLICT', 'Conflicting Matrix transaction');
					if (prior.cancelled) throw new MatrixError('M_TRANSACTION_CANCELLED', 'Matrix transaction cancelled');
					return prior.acknowledged === true;
				}
			}
			const rows: Entry[] = [];
			await this.reserve(session, route, key, items, rows, update);
			await this.entries.insertMany(rows, { session });
			return false;
		});
	}

	/** Peers hint at local contention. Only the persisted room state determines fan-out. */
	async admitPDU(origin: string, persist: PersistRoomEvent, serialize: () => string, hints?: ReadonlySet<string>) {
		const keys = hints ? Array.from(hints, (destination) => routeId({ origin, destination })) : [];
		return this.atomic(keys, async (session) => {
			const destinations = await persist(session, this.db);
			if (!destinations.length) return destinations;
			const items: Pending[] = [{ kind: 'pdu', json: serialize() }];
			const rows: Entry[] = [];
			for (const destination of destinations.sort()) {
				const route = { origin, destination };
				// eslint-disable-next-line no-await-in-loop -- MongoDB forbids parallel reservations in one transaction.
				await this.reserve(session, route, routeId(route), items, rows);
			}
			await this.entries.insertMany(rows, { session });
			return destinations;
		});
	}

	private async reserve(session: ClientSession, route: Route, key: string, items: Pending[], rows: Entry[], update?: Delivery) {
		const lane = await this.lanes.findOneAndUpdate(
			{ _id: key, origin: route.origin, destination: route.destination },
			[
				{
					$set: {
						head: { $ifNull: ['$head', 0] },
						attempts: { $ifNull: ['$attempts', 0] },
						tail: { $add: [{ $ifNull: ['$tail', 0] }, items.length] },
						due: { $ifNull: ['$due', '$$NOW'] },
					},
				},
			],
			{ session, upsert: true, projection: { head: 1, tail: 1, _id: 0 } },
		);
		const prior = lane ?? { head: 0, tail: 0 };
		this.assertCapacity(prior, items.length);
		const timestamp = update?.timestamp ?? Date.now();
		for (const [index, item] of items.entries()) {
			const txnId = update?.txnId ?? randomUUID();
			rows.push({
				_id: JSON.stringify([key, txnId]),
				route: key,
				sequence: prior.tail + index + 1,
				txnId,
				timestamp,
				...item,
				...(update && { digest: update.digest }),
			});
		}
	}

	async lookup(route: Route, txnId: string) {
		return this.entries.findOne({ _id: JSON.stringify([routeId(route), txnId]) }, { projection: { json: 0 } });
	}

	/** The retired device can no longer resubmit these requests. A pending head must still be reconciled. */
	async retireReceipts(sender: string, deviceId: string) {
		await this.entries.deleteMany({ receiptOwner: receiptOwner(sender, deviceId), kind: 'key', acknowledged: true });
	}

	async state(route: Route) {
		return this.lanes.findOne({ _id: routeId(route) });
	}

	/** Freeze the exact batch before the first attempt, including across an expired worker lease. */
	async claim(route: Route, client?: Delivery): Promise<Lease | undefined> {
		const key = routeId(route);
		const owner = randomUUID();
		return this.atomic([key], async (session) => {
			const lane = await this.lanes.findOneAndUpdate(
				{
					_id: key,
					$expr: client
						? {
								$or: [
									{ $eq: ['$head', '$tail'] },
									{
										$and: [
											{ $eq: ['$blocked', 'requires-client-retry'] },
											{ $lte: ['$due', '$$NOW'] },
											{ $gt: [{ $ifNull: ['$clientUntil', { $add: ['$$NOW', clientWindowMs] }] }, '$$NOW'] },
										],
									},
								],
						  }
						: {
								$and: [
									{ $lt: ['$head', '$tail'] },
									{ $lte: [{ $ifNull: ['$due', new Date(0)] }, '$$NOW'] },
									{
										$or: [
											{ $eq: [{ $ifNull: ['$blocked', null] }, null] },
											{ $eq: ['$blocked', 'authorization-revoked'] },
											{ $and: [{ $eq: ['$blocked', 'cancellation-refused'] }, { $eq: ['$retryRequested', true] }] },
											{
												$and: [
													{ $eq: ['$blocked', 'requires-client-retry'] },
													{ $eq: [{ $type: '$clientUntil' }, 'date'] },
													{ $lte: ['$clientUntil', '$$NOW'] },
												],
											},
										],
									},
								],
						  },
				},
				[{ $set: { owner, due: { $add: ['$$NOW', leaseMs] } } }],
				{ session },
			);
			if (!lane) return;
			const batch: Entry[] = [];
			if (client && !lane.blocked) {
				// Store a commitment, not a replayable key share or verification secret.
				const entry: Entry = {
					_id: JSON.stringify([key, client.txnId]),
					route: key,
					sequence: lane.tail + 1,
					kind: 'client',
					...client,
				};
				await this.entries.insertOne(entry, { session });
				batch.push(entry);
			} else {
				const cursor = this.entries.find(
					{ route: key, sequence: { $gt: lane.head, $lte: lane.end ?? lane.tail } },
					{ session, sort: { sequence: 1 }, limit: 150 },
				);
				let pdus = 0;
				let edus = 0;
				for await (const item of cursor) {
					if (item.sequence !== lane.head + batch.length + 1 || item.acknowledged) throw new Error('Invalid Matrix transaction sequence');
					if (item.kind === 'client' || item.kind === 'update' || item.kind === 'key') {
						if (!batch.length) batch.push(item);
						break;
					}
					if (item.kind === 'pdu' ? ++pdus > 50 : ++edus > 100) break;
					batch.push(item);
				}
			}
			const first = batch[0];
			const end = lane.head + batch.length;
			if (!first || (lane.end !== undefined && lane.end !== end)) throw new Error('Incomplete Matrix transaction');
			if (lane.blocked === 'authorization-revoked' || lane.blocked === 'cancellation-refused') {
				assertCancellation(first, batch.length);
			} else if (!client && lane.blocked === 'requires-client-retry') {
				if (first.kind !== 'client' || !first.digest || batch.length !== 1) throw new Error('Invalid Matrix client transaction');
				first.cancelled = true;
				await this.entries.updateOne({ _id: first._id }, { $set: { cancelled: true } }, { session });
				await this.lanes.updateOne({ _id: key }, { $set: { blocked: 'authorization-revoked' }, $unset: { clientUntil: 1 } }, { session });
			} else if (client || first.kind === 'client') {
				assertClientDelivery(first, client);
			}
			if (!lane.end) {
				await this.lanes.updateOne(
					{ _id: key },
					[
						{
							$set: {
								end,
								...(client && { tail: end, blocked: 'requires-client-retry', clientUntil: { $add: ['$$NOW', clientWindowMs] } }),
							},
						},
					],
					{ session },
				);
			}
			return { route: key, owner, attempts: lane.attempts, end, first, batch, barrier: lane.barrier };
		});
	}

	/** Record possible delivery before entering the transport, even if the worker dies during the PUT. */
	async renew({ route, owner, first }: Lease) {
		const result = await this.withWriters([route], () =>
			this.lanes.updateOne({ _id: route, owner, $expr: { $gt: ['$due', '$$NOW'] } }, [
				{ $set: { due: { $add: ['$$NOW', leaseMs] }, ...(first.kind === 'key' && { attempted: true }) } },
			]),
		);
		if (!result.matchedCount) throw new Error('Expired Matrix transaction lease');
	}

	async retry({ route, owner, first }: Lease, delay: number, refusalStatus?: number) {
		await this.withWriters([route], () =>
			this.lanes.updateOne({ _id: route, owner }, [
				{
					$set: {
						due: { $add: ['$$NOW', delay] },
						attempts: { $add: ['$attempts', 1] },
						...(first.cancelled && refusalStatus !== undefined && { blocked: 'cancellation-refused', refusalStatus }),
					},
				},
				{ $unset: ['owner', 'retryRequested'] },
			]),
		);
	}

	async acknowledge(lease: Lease) {
		return this.finish(lease, false);
	}

	/** A revoked key can be discarded, but a possibly transmitted transaction cannot be skipped. */
	async cancelKey(lease: Lease) {
		if (lease.first.kind !== 'key') throw new MatrixError('M_INVALID_PARAM', 'Not a Matrix key delivery');
		return this.finish(lease, true);
	}

	private async finish({ route, owner, end, first }: Lease, cancelled: boolean) {
		return this.atomic([route], async (session) => {
			const filter = { _id: route, owner, end };
			if (first.digest) {
				const receipt = deliveryReceipt(first, cancelled);
				await this.entries.updateOne({ _id: first._id }, { $set: receipt, $unset: { json: 1, grant: 1 } }, { session });
			}
			if (cancelled) {
				const fenced = await this.lanes.updateOne(
					{ ...filter, attempted: true },
					[{ $set: { blocked: 'authorization-revoked', due: '$$NOW', attempts: 0 } }, { $unset: 'owner' }],
					{ session },
				);
				if (fenced.matchedCount) return false;
			}
			const lane = await this.lanes.findOneAndUpdate(
				filter,
				[
					{ $set: { head: end, attempts: 0, due: { $cond: [{ $gt: ['$tail', end] }, '$$NOW', '$$REMOVE'] } } },
					{ $unset: ['end', 'owner', 'blocked', 'attempted', 'clientUntil', 'refusalStatus', 'retryRequested', 'barrier'] },
				],
				{ session },
			);
			if (!lane) throw new Error('Lost Matrix transaction lease');
			if (!first.digest) await this.entries.deleteMany({ route, sequence: { $gt: lane.head, $lte: end } }, { session });
			return lane.tail > end;
		});
	}
}
