import { afterAll, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';

import { type Db, MongoClient } from 'mongodb';
import { container } from 'tsyringe';

import { assertDeliveryStartup, deliveryWitness } from './delivery-startup.repository';
import { DeliveryStatsRepository } from './delivery-stats.repository';
import { TransactionRepository } from './transaction.repository';
import { init as initSDK } from '../index';
import { init as initWorker } from '../init';
import { FederationSDK } from '../sdk';
import { type AppConfig, ConfigService } from '../services/config.service';
import { FederationSenderService } from '../services/federation-sender.service';
import { FederationService } from '../services/federation.service';

describe.skipIf(!process.env.RUN_MONGO_TESTS)('Matrix delivery startup fence', () => {
	const client = new MongoClient(process.env.MONGO_URL ?? 'mongodb://127.0.0.1:27017', { serverSelectionTimeoutMS: 3000 });
	const databases: Db[] = [];
	const fresh = () => {
		const db = client.db(`delivery_fence_${randomUUID()}`);
		databases.push(db);
		return db;
	};
	const copy = async (source: Db) => {
		const target = fresh();
		for (const { name } of await source.listCollections().toArray()) {
			/* eslint-disable no-await-in-loop -- Restore each collection and its indexes before loading its rows. */
			const collection = await target.createCollection(name);
			for (const { key, name: indexName } of await source.collection(name).indexes()) {
				if (indexName !== '_id_') await collection.createIndex(key, { name: indexName });
			}
			const rows = await source.collection(name).find().toArray();
			if (rows.length) await collection.insertMany(rows);
			/* eslint-enable no-await-in-loop */
		}
		return target;
	};
	afterAll(async () => {
		try {
			await Promise.all(databases.map((db) => db.dropDatabase()));
		} finally {
			await client.close();
		}
	});

	it('refuses pre-revocation state, permits only the trusted copy, then restarts after new writes', async () => {
		const source = fresh();
		await Promise.all([assertDeliveryStartup(source), assertDeliveryStartup(source)]);
		const directory = source.collection('matrix_device_lists');
		await directory.insertOne({ stream: 1, active: true });
		const stale = await copy(source);
		await directory.updateOne({}, { $set: { stream: 2, active: false } });
		const witness = await deliveryWitness(source);
		const current = await copy(source);
		await expect(assertDeliveryStartup(stale)).rejects.toThrow('restore');
		await expect(assertDeliveryStartup(stale, { target: stale.databaseName, witness })).rejects.toThrow('mismatch');
		await expect(assertDeliveryStartup(current, { target: current.databaseName })).rejects.toThrow('witness');
		await expect(assertDeliveryStartup(current, { target: stale.databaseName, witness })).rejects.toThrow('witness');
		const approved = { target: current.databaseName, witness };
		await assertDeliveryStartup(current, approved);
		await current.collection('matrix_device_lists').updateOne({}, { $inc: { stream: 1 } });
		await assertDeliveryStartup(current, approved);
		await assertDeliveryStartup(current);
		expect(await current.collection('matrix_device_lists').findOne({})).toMatchObject({ stream: 3, active: false });
		await current.collection('matrix_device_lists').drop();
		await current.createCollection('matrix_device_lists');
		await expect(assertDeliveryStartup(current)).rejects.toThrow('restore');
		await expect(assertDeliveryStartup(current, approved)).rejects.toThrow('mismatch');
	});

	it('requires a current source to enrol existing state and never overwrites an incompatible format', async () => {
		const legacy = fresh();
		await legacy.collection('matrix_federation_destinations').insertOne({ head: 0, tail: 0 });
		await expect(assertDeliveryStartup(legacy)).rejects.toThrow('unmarked');
		const legacyWitness = await deliveryWitness(legacy);
		await expect(assertDeliveryStartup(legacy, { target: legacy.databaseName, witness: legacyWitness })).rejects.toThrow('unmarked');
		await assertDeliveryStartup(legacy, { legacyWitness });
		await assertDeliveryStartup(legacy);
		const marker = legacy.collection('matrix_delivery_format');
		await marker.updateOne({}, { $set: { format: 2 } });
		await expect(assertDeliveryStartup(legacy)).rejects.toThrow('Incompatible');
		await expect(assertDeliveryStartup(legacy, { target: legacy.databaseName, witness: await deliveryWitness(legacy) })).rejects.toThrow(
			'Incompatible',
		);
		expect(await marker.findOne({})).toMatchObject({ format: 2 });
		await marker.updateOne({}, { $set: { format: 1 } });
		await assertDeliveryStartup(legacy);
		await marker.drop();
		await expect(assertDeliveryStartup(legacy)).rejects.toThrow('unmarked');
	});

	it('reports unavailable instead of an empty queue until the worker has a configured origin', async () => {
		const db = fresh();
		const route = { origin: 'workspace.example', destination: 'peer.example' };
		const store = new TransactionRepository(db);
		await store.append(route, [{ kind: 'edu', json: '{}' }]);
		const worker = container.createChildContainer();
		worker.registerInstance(ConfigService, new ConfigService());
		worker.registerInstance(DeliveryStatsRepository, new DeliveryStatsRepository(db));
		worker.registerInstance(TransactionRepository, store);
		worker.register(FederationSenderService, { useClass: FederationSenderService });
		worker.register(FederationService, { useClass: FederationService });
		worker.register(FederationSDK, { useClass: FederationSDK });
		const sdk = worker.resolve(FederationSDK);
		await expect(sdk.getDeliveryDestinations({})).rejects.toThrow('origin');
		await expect(sdk.getDeliveryStats()).rejects.toThrow('origin');
		await expect(sdk.retryDelivery(route.destination, 1)).rejects.toThrow('origin');
		sdk.setConfig({ serverName: route.origin } as AppConfig);
		expect((await sdk.getDeliveryDestinations({})).destinations[0]).toMatchObject({ destination: route.destination, pending: 1 });
		expect((await sdk.getDeliveryStats()).pending).toBe(1);
		expect(await sdk.retryDelivery(route.destination, 2)).toBe(false);
	});

	it('keeps both SDK entry points fenced before any worker can open an incompatible store', async () => {
		const db = fresh();
		await assertDeliveryStartup(db);
		await db.collection('matrix_delivery_format').updateOne({}, { $set: { format: 99 } });
		const uri = new URL(process.env.MONGO_URL ?? 'mongodb://127.0.0.1:27017');
		uri.pathname = `/${db.databaseName}`;
		const dbConfig = { uri: uri.href, poolSize: 1 };
		await expect(initSDK({ dbConfig })).rejects.toThrow('Incompatible');
		await expect(initWorker({ dbConfig })).rejects.toThrow('Incompatible');
	});

	it('includes the backup and indexes in the protected checkpoint and rejects unknown blocked states', async () => {
		const source = fresh();
		await assertDeliveryStartup(source);
		const backup = source.collection('matrix_backup_sessions');
		const before = await deliveryWitness(source);
		await backup.insertOne({ revision: 1 });
		const after = await deliveryWitness(source);
		expect(after).not.toEqual(before);
		await backup.createIndex({ revision: 1 });
		expect(await deliveryWitness(source)).not.toEqual(after);
		await source.collection('matrix_federation_destinations').insertOne({ head: 0, tail: 1, blocked: 'future-format' });
		await expect(assertDeliveryStartup(source)).rejects.toThrow('Incompatible');
	});
});
