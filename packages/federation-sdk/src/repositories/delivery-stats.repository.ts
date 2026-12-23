import type { Db } from 'mongodb';

export type DeliveryStats = {
	pending: number;
	largestQueue: number;
	oldestAge: number;
	maxRetries: number;
	blocked: number;
	reconciling: number;
	refused: number;
};
type Totals = Omit<DeliveryStats, 'oldestAge'> & { oldest: number; missing: number };
export type DeliveryPage = { destination?: string; after?: string; limit?: number };
type Head = {
	destination: string;
	sequence: number;
	pending: number;
	first: number;
	attempts: number;
	blocked?: 'requires-client-retry' | 'authorization-revoked' | 'cancellation-refused';
	refusalStatus?: number;
	barrier: boolean;
	inFlight: boolean;
	retryAfter: number;
};

const options = { readConcern: { level: 'snapshot' }, readPreference: 'primary', timeoutMS: 2000 } as const;
const head = {
	$lookup: {
		from: 'matrix_federation_transactions',
		let: { lane: '$_id', next: { $add: ['$head', 1] } },
		pipeline: [
			{ $match: { $expr: { $and: [{ $eq: ['$route', '$$lane'] }, { $eq: ['$sequence', '$$next'] }] } } },
			{ $project: { _id: 0, timestamp: 1 } },
		],
		as: 'entry',
	},
};
const first = { $arrayElemAt: ['$entry.timestamp', 0] };
const inFlight = { $and: [{ $toBool: '$owner' }, { $gt: ['$due', '$$NOW'] }] };
const pending = { $subtract: ['$tail', '$head'] };
const active = (origin: string) => ({ origin, $expr: { $lt: ['$head', '$tail'] } });
const age = (now: number, timestamp: number) => Math.max(0, Math.floor((now - timestamp) / 1000));

/** Read only the next unacknowledged slot per destination, never the history of completed transactions. */
export class DeliveryStatsRepository {
	constructor(private readonly db: Db) {}

	async destinations(origin: string, { destination, after, limit = 25 }: DeliveryPage, now = Date.now()) {
		if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || (destination && after)) throw new RangeError('Invalid delivery page');
		const rows = await this.db
			.collection('matrix_federation_destinations')
			.aggregate<Head>(
				[
					{ $match: { ...active(origin), ...(destination ? { destination } : after && { destination: { $gt: after } }) } },
					{ $sort: { destination: 1 } },
					{ $limit: limit + 1 },
					head,
					{
						$project: {
							_id: 0,
							destination: 1,
							sequence: { $add: ['$head', 1] },
							pending,
							first,
							attempts: 1,
							blocked: 1,
							refusalStatus: 1,
							barrier: { $eq: [{ $ifNull: ['$barrier', false] }, true] },
							inFlight,
							retryAfter: {
								$max: [
									0,
									{
										$ceil: {
											$divide: [
												{ $subtract: [{ $cond: [{ $eq: ['$blocked', 'requires-client-retry'] }, '$clientUntil', '$due'] }, '$$NOW'] },
												1000,
											],
										},
									},
								],
							},
						},
					},
				],
				options,
			)
			.toArray();
		const more = rows.length > limit;
		if (more) rows.pop();
		const destinations = rows.map(({ first: timestamp, ...status }) => {
			if (!Number.isFinite(timestamp)) throw new Error('Incomplete Matrix delivery snapshot');
			return { ...status, oldestAge: age(now, timestamp) };
		});
		return { destinations, more };
	}

	async snapshot(origin: string, now = Date.now()): Promise<DeliveryStats> {
		const totals = await this.db
			.collection('matrix_federation_destinations')
			.aggregate<Totals>(
				[
					{ $match: active(origin) },
					head,
					{
						$project: {
							_id: 0,
							slots: pending,
							first,
							attempts: 1,
							refused: { $eq: ['$blocked', 'cancellation-refused'] },
							reconciling: { $in: ['$blocked', ['authorization-revoked', 'cancellation-refused']] },
							waiting: { $and: [{ $eq: ['$blocked', 'requires-client-retry'] }, { $not: [inFlight] }] },
						},
					},
					{
						$group: {
							_id: null,
							pending: { $sum: '$slots' },
							largestQueue: { $max: '$slots' },
							oldest: { $min: '$first' },
							missing: { $sum: { $cond: [{ $isNumber: '$first' }, 0, 1] } },
							maxRetries: { $max: '$attempts' },
							blocked: { $sum: { $cond: [{ $or: ['$reconciling', '$waiting'] }, 1, 0] } },
							reconciling: { $sum: { $cond: ['$reconciling', 1, 0] } },
							refused: { $sum: { $cond: ['$refused', 1, 0] } },
						},
					},
				],
				options,
			)
			.next();
		if (totals?.missing) throw new Error('Incomplete Matrix delivery snapshot');
		return {
			pending: totals?.pending ?? 0,
			largestQueue: totals?.largestQueue ?? 0,
			oldestAge: totals ? age(now, totals.oldest) : 0,
			maxRetries: totals?.maxRetries ?? 0,
			blocked: totals?.blocked ?? 0,
			reconciling: totals?.reconciling ?? 0,
			refused: totals?.refused ?? 0,
		};
	}
}
