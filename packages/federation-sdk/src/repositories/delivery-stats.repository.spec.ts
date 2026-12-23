import { afterAll, describe, expect, it } from 'bun:test';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';

import { MongoClient } from 'mongodb';

import { DeliveryStatsRepository } from './delivery-stats.repository';
import { TransactionRepository } from './transaction.repository';

describe.skipIf(!process.env.RUN_MONGO_TESTS)('Matrix delivery operations snapshot', () => {
	const client = new MongoClient(process.env.MONGO_URL ?? 'mongodb://127.0.0.1:27017', { serverSelectionTimeoutMS: 3000 });
	const db = client.db(`delivery_stats_${randomUUID()}`);
	const store = new TransactionRepository(db);
	const stats = new DeliveryStatsRepository(db);
	const origin = 'local.example';
	const route = { origin, destination: 'private-marker.example' };
	const idle = { pending: 0, largestQueue: 0, oldestAge: 0, maxRetries: 0, blocked: 0, reconciling: 0, refused: 0 };
	const now = Date.now();
	const item = { kind: 'update', json: 'private-marker' } as const;
	const delivery = (timestamp: number) => ({ timestamp, digest: 'private-marker', txnId: randomUUID() });
	const claim = async (lane: typeof route, request?: { timestamp: number; digest: string; txnId: string }) => {
		const lease = await store.claim(lane, request);
		assert(lease);
		return lease;
	};

	afterAll(async () => {
		try {
			await db.dropDatabase();
		} finally {
			await client.close();
		}
	});

	it('includes just pending slots at this origin, not old receipts, and clears retry pressure on acknowledgement', async () => {
		expect(await stats.snapshot(origin, now)).toEqual(idle);
		await store.append({ ...route, origin: 'other.example' }, [item], delivery(now - 900_000));
		await store.append(route, [item], delivery(now - 600_000));
		await store.acknowledge(await claim(route));
		expect(await stats.snapshot(origin, now)).toEqual(idle);
		await store.append(route, [item], delivery(now - 300_999));
		await store.append(route, [item], delivery(now + 1000));
		await store.retry(await claim(route), 0);
		await store.retry(await claim(route), 0);
		const second = { origin, destination: 'other.example' };
		await store.prepare(second);
		const request = delivery(now - 1000);
		const active = await claim(second, request);
		const pressure = { ...idle, pending: 3, largestQueue: 2, oldestAge: 300, maxRetries: 2 };
		expect(await stats.snapshot(origin, now)).toEqual(pressure);
		await store.retry(active, 0);
		expect(await stats.snapshot(origin, now)).toEqual({ ...pressure, blocked: 1 });
		await store.acknowledge(await claim(second, request));
		await store.acknowledge(await claim(route));
		expect(await stats.snapshot(origin, now)).toEqual({ ...idle, pending: 1, largestQueue: 1 });
		await store.acknowledge(await claim(route));
		expect(await stats.snapshot(origin, now)).toEqual(idle);
	});

	it('keeps a cancelled slot visible through the reconciliation lease until confirmation', async () => {
		const lane = { origin: 'revoked.example', destination: 'peer.example' };
		const grant = { uid: 'uid', rid: 'rid', sender: 'sender', deviceId: 'device', revision: 'revision', audience: 'audience' };
		await store.append(lane, [{ kind: 'key', grant, json: 'private-marker' }], delivery(now - 10_000));
		const lease = await claim(lane);
		await store.renew(lease);
		await store.cancelKey(lease);
		const fence = await claim(lane);
		expect(await stats.snapshot(lane.origin, now)).toEqual({
			...idle,
			pending: 1,
			largestQueue: 1,
			oldestAge: 10,
			blocked: 1,
			reconciling: 1,
		});
		await store.acknowledge(fence);
		expect(await stats.snapshot(lane.origin, now)).toEqual(idle);
	});

	it('pages only current destinations, reports peer refusals and never returns transaction contents', async () => {
		const source = 'drill.example';
		const lane = { origin: source, destination: 'a.example' };
		const refused = { ...lane, destination: 'b.example' };
		await store.append(lane, [item], delivery(now - 2000));
		await store.append(refused, [item], delivery(now - 910_000));
		await store.append(refused, [item], delivery(now));
		await db.collection('matrix_federation_destinations').updateOne(refused, {
			$set: { blocked: 'cancellation-refused', refusalStatus: 400, attempts: 5, barrier: true, internal: 'private-marker' },
			$unset: { due: 1 },
		});
		const expected = {
			destination: refused.destination,
			sequence: 1,
			pending: 2,
			oldestAge: 910,
			attempts: 5,
			blocked: 'cancellation-refused',
			refusalStatus: 400,
			barrier: true,
			inFlight: false,
			retryAfter: 0,
		} as const;
		const first = await stats.destinations(source, { limit: 1 }, now);
		expect(first.more).toBe(true);
		expect(first.destinations[0].destination).toBe(lane.destination);
		expect(await stats.destinations(source, { after: lane.destination }, now)).toEqual({ destinations: [expected], more: false });
		expect(await stats.destinations(source, { destination: refused.destination }, now)).toEqual({ destinations: [expected], more: false });
		expect(await stats.destinations('unrelated', {}, now)).toEqual({ destinations: [], more: false });
		expect(await stats.snapshot(source, now)).toEqual({
			pending: 3,
			largestQueue: 2,
			oldestAge: 910,
			maxRetries: 5,
			blocked: 1,
			reconciling: 1,
			refused: 1,
		});
		const lease = await claim(lane);
		const active = await stats.destinations(source, { destination: lane.destination }, now);
		expect(active.destinations[0].inFlight).toBe(true);
		expect(active.destinations[0].retryAfter).toBeGreaterThan(0);
		expect(JSON.stringify(active)).not.toContain('private-marker');
		await store.acknowledge(lease);
		expect(await stats.destinations(source, { destination: lane.destination }, now)).toEqual({ destinations: [], more: false });
		await expect(stats.destinations(source, { limit: 101 }, now)).rejects.toThrow();
	});

	it('reports an unresolved revocation even without a due date and never treats a missing head as fresh', async () => {
		const lane = { origin: 'old.example', destination: 'peer.example' };
		await store.append(lane, [item], delivery(now - 60_000));
		await db.collection('matrix_federation_destinations').updateOne(lane, {
			$set: { blocked: 'authorization-revoked' },
			$unset: { due: 1 },
		});
		expect(await stats.snapshot(lane.origin, now)).toEqual({
			...idle,
			pending: 1,
			largestQueue: 1,
			oldestAge: 60,
			blocked: 1,
			reconciling: 1,
		});
		await db.collection('matrix_federation_transactions').deleteOne({ route: JSON.stringify([lane.origin, lane.destination]) });
		await expect(stats.snapshot(lane.origin, now)).rejects.toThrow('Incomplete Matrix delivery snapshot');
		await expect(stats.destinations(lane.origin, {}, now)).rejects.toThrow('Incomplete Matrix delivery snapshot');
	});
});
