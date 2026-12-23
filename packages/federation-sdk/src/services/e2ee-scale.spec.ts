import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { setImmediate, setTimeout as sleep } from 'node:timers/promises';

import type { EventStore } from '@rocket.chat/federation-core';
import { encodeCanonicalJson, toUnpaddedBase64 } from '@rocket.chat/federation-crypto';
import { type CommandStartedEvent, type Db, MongoClient } from 'mongodb';
import nacl from 'tweetnacl';

import type { ConfigService } from './config.service';
import { E2EEService } from './e2ee.service';
import { FederationRequestService } from './federation-request.service';
import { FederationSenderService } from './federation-sender.service';
import { StateService } from './state.service';
import { E2EERepository } from '../repositories/e2ee.repository';
import { EventRepository } from '../repositories/event.repository';
import { StateGraphRepository, type StateGraphStore } from '../repositories/state-graph.repository';
import { TransactionRepository } from '../repositories/transaction.repository';
import { FederationEndpoints } from '../specs/federation-api';

const local = 'local.example';
const sender = `@sender:${local}`;
const domains = Array.from({ length: 12 }, (_, i) => `remote${i}.example`);
const remote = Array.from({ length: 264 }, (_, i) => `@member${i}:${domains[i % domains.length]}`);
const residents = Array.from({ length: 256 }, (_, i) => `@local${i}:${local}`);
const entries = <T>(users: string[], value: (user: string) => T) => Object.fromEntries(users.map((id) => [id, value(id)]));

function account(user_id: string) {
	const signer = nacl.sign.keyPair();
	const curve = () => toUnpaddedBase64(nacl.box.keyPair().publicKey);
	const signed = <T extends object>(payload: T) => {
		const signature = toUnpaddedBase64(nacl.sign.detached(Buffer.from(encodeCanonicalJson(payload)), signer.secretKey));
		return { ...payload, signatures: { [user_id]: { 'ed25519:WEB': signature } } };
	};
	const keys = { 'ed25519:WEB': toUnpaddedBase64(signer.publicKey), 'curve25519:WEB': curve() };
	const algorithms = ['m.olm.v1.curve25519-aes-sha2', 'm.megolm.v1.aes-sha2'];
	return {
		device_keys: signed({ user_id, device_id: 'WEB', keys, algorithms }),
		one_time_keys: { 'signed_curve25519:once': signed({ key: curve() }) },
	};
}

function* batches(users: string[]) {
	for (let i = 0; i < users.length; i += 8) yield users.slice(i, i + 8);
}

class Meter {
	active = 0;

	peak = 0;

	calls = 0;

	start() {
		this.calls++;
		this.peak = Math.max(this.peak, ++this.active);
	}

	end() {
		this.active--;
	}
}

function counters() {
	return { network: new Meter(), db: new Meter(), get: new Meter(), post: new Meter(), put: new Meter() };
}

describe.skipIf(!process.env.RUN_MONGO_TESTS)('large encrypted room', () => {
	const config = { serverName: local } as ConfigService;
	const directory = entries([sender], account);
	let client: MongoClient;
	let db: Db;
	let service: E2EEService;
	let dispatcher: FederationSenderService;
	let metrics = counters();
	let refreshAfter = Infinity;
	let refresh = new Meter();
	let onPut: ((destination: string) => Promise<void>) | undefined;
	let offline: string | undefined;
	let removed: string | undefined;
	const deliveries = new Map<string, Set<string>>();
	const transactions = new Set<string>();
	const requests = Object.assign(new FederationRequestService(config), {
		async get(server: string, uri: string) {
			return request('get', () => {
				const user_id = decodeURIComponent(uri.slice(uri.lastIndexOf('/') + 1));
				expect(user_id.endsWith(`:${server}`)).toBe(true);
				const devices = removed === user_id ? [] : [{ device_id: 'WEB', keys: directory[user_id].device_keys }];
				return { user_id, devices, stream_id: 1 };
			});
		},
		async post(server: string, uri: string, _a: unknown, _b: unknown, payload: Record<string, Record<string, unknown>>) {
			return request('post', () => {
				const users = Object.keys(payload.device_keys ?? payload.one_time_keys);
				expect(users.every((id) => id.endsWith(`:${server}`))).toBe(true);
				if (uri === FederationEndpoints.claimKeys) {
					return { one_time_keys: entries(users, (id) => ({ WEB: directory[id].one_time_keys })) };
				}
				expect(uri).toBe(FederationEndpoints.queryKeys);
				return { device_keys: entries(users, (id) => (removed === id ? {} : { WEB: directory[id].device_keys })) };
			});
		},
		async makeSignedRequest({ domain: server, uri, signedBody, beforeSend }: Parameters<FederationRequestService['makeSignedRequest']>[0]) {
			await beforeSend?.();
			const payload = signedBody as { edus: { content: { messages: Record<string, unknown> } }[] };
			return request('put', async () => {
				transactions.add(uri);
				await onPut?.(server);
				if (server === offline) throw new Error('Offline destination');
				const delivered = deliveries.get(server) ?? new Set<string>();
				for (const [user, devices] of Object.entries(payload.edus[0].content.messages)) {
					expect(user.endsWith(`:${server}`)).toBe(true);
					expect(encodeCanonicalJson(devices) === encodeCanonicalJson(envelope(user))).toBe(true);
					delivered.add(user);
				}
				deliveries.set(server, delivered);
				return { status: 200 };
			});
		},
	});

	async function request<T>(kind: 'get' | 'post' | 'put', operation: () => T) {
		const { network, [kind]: method } = metrics;
		const rechecking = kind === 'get' && method.calls >= refreshAfter;
		if (rechecking) refresh.start();
		network.start();
		method.start();
		try {
			await setImmediate();
			return await operation();
		} finally {
			method.end();
			network.end();
			if (rechecking) refresh.end();
		}
	}

	function envelope(user: string) {
		const curve = (id: string) => directory[id].device_keys.keys['curve25519:WEB'];
		const ciphertext = { [curve(user)]: { type: 0 as const, body: 'a'.repeat(44) } };
		return { WEB: { algorithm: 'm.olm.v1.curve25519-aes-sha2', sender_key: curve(sender), ciphertext } } as const;
	}

	async function measure<T>(operation: string, members: number, run: () => Promise<T>) {
		metrics = counters();
		const start = performance.now();
		const result = await run();
		const { network, get, post, put, db } = metrics;
		console.log(
			'room-scale',
			JSON.stringify({ operation, members, ms: Math.round(performance.now() - start), network, get, post, put, db }),
		);
		return result;
	}

	function percentiles(latencies: number[]) {
		latencies.sort((a, b) => a - b);
		const percentile = (p: number) => Number(latencies[Math.ceil(p * latencies.length) - 1].toFixed(2));
		return { p95Ms: percentile(0.95), p99Ms: percentile(0.99) };
	}

	async function sample(operation: string, members: number, waves: number, width: number, run: (index: number) => Promise<unknown>) {
		const latencies: number[] = [];
		const initial = process.memoryUsage();
		let peakRss = initial.rss;
		let peakHeap = initial.heapUsed;
		await measure(operation, members, async () => {
			for (let wave = 0; wave < waves; wave++) {
				// eslint-disable-next-line no-await-in-loop -- Keep concurrency at the requested wave width.
				await Promise.all(
					Array.from({ length: width }, async (_, index) => {
						const start = performance.now();
						await run(wave * width + index);
						latencies.push(performance.now() - start);
					}),
				);
				const { rss, heapUsed } = process.memoryUsage();
				peakRss = Math.max(peakRss, rss);
				peakHeap = Math.max(peakHeap, heapUsed);
			}
		});
		console.log(
			'room-samples',
			JSON.stringify({
				operation,
				waves,
				width,
				...percentiles(latencies),
				rssGrowthBytes: peakRss - initial.rss,
				heapGrowthBytes: peakHeap - initial.heapUsed,
			}),
		);
	}

	const send = (targets: string[], revision: string, txnId: string) =>
		service.client(
			sender,
			'WEB',
			'send',
			{ revision, txnId, type: 'm.room.encrypted', messages: entries(targets, envelope) },
			[sender, ...targets],
			async () => {
				if ((await service.status(sender, 'WEB')) !== 'active') throw new Error('Inactive login');
			},
		);

	function durable(peers: string[], revision: string, txnId: string, targets: string[]) {
		return service.client(
			sender,
			'WEB',
			'send',
			{
				type: 'm.room.encrypted',
				revision,
				audience: 'a'.repeat(64),
				txnId,
				messages: entries(targets, envelope),
			},
			peers,
			async () => {
				if ((await service.status(sender, 'WEB')) !== 'active') throw new Error('Inactive login');
			},
			{ uid: 'user', rid: 'room' },
		);
	}

	beforeAll(async () => {
		for await (const batch of batches([...residents, ...remote])) {
			Object.assign(directory, entries(batch, account));
			await setImmediate();
		}
		client = new MongoClient(process.env.MONGO_URL ?? 'mongodb://127.0.0.1:27017', {
			monitorCommands: true,
			serverSelectionTimeoutMS: 3000,
		});
		await client.connect();
		db = client.db(`room_scale_${randomUUID()}`);
		const store = new E2EERepository(db);
		const events = new EventRepository(db.collection<EventStore>('events'));
		const state = new StateService(new StateGraphRepository(db.collection<StateGraphStore>('state')), events, config);
		dispatcher = new FederationSenderService(config, requests, new TransactionRepository(db));
		service = new E2EEService(config, requests, state, events, store, dispatcher);
		for await (const batch of batches([sender, ...residents])) {
			await Promise.all(batch.map((id) => store.upload(id, 'WEB', directory[id])));
		}
		client.on('commandStarted', () => metrics.db.start());
		client.on('commandSucceeded', () => metrics.db.end());
		client.on('commandFailed', () => metrics.db.end());
	}, 15000);
	beforeEach(async () => {
		await db.collection('matrix_device_inbox').deleteMany({});
		await db.collection('matrix_federation_destinations').deleteMany({});
		await db.collection('matrix_federation_transactions').deleteMany({});
		await db.collection<{ _id: string }>('matrix_device_lists').deleteMany({ _id: { $in: remote } });
		offline = undefined;
		removed = undefined;
		onPut = undefined;
		deliveries.clear();
		transactions.clear();
		refreshAfter = Infinity;
		refresh = new Meter();
	});
	afterAll(async () => {
		try {
			await db.dropDatabase();
		} finally {
			await client.close();
		}
	});

	it('limits aggregate fresh lookups and reconciliation across origins, including overlapping reads', async () => {
		const peers = [sender, ...remote];
		const revision = await measure('cold directory', peers.length, () => service.revision(peers));
		expect(metrics.get.calls).toBe(remote.length);
		expect(metrics.post.calls).toBe(domains.length);
		expect(metrics.network.peak).toBeGreaterThan(1);
		expect(metrics.network.peak).toBeLessThanOrEqual(8);
		expect(metrics.db.peak).toBeLessThanOrEqual(8);
		expect(metrics.db.calls).toBeLessThan(12);
		const revisions = await measure('overlapping refreshes', peers.length, () =>
			Promise.all([service.revision(peers), service.revision(peers)]),
		);
		expect(revisions.every((value) => value === revision)).toBe(true);
		expect(metrics.get.calls).toBe(remote.length);
		expect(metrics.post.calls).toBe(domains.length);
		expect(metrics.network.peak).toBeLessThanOrEqual(8);
	});

	it('coalesces a reconnect wave without caching sync between waves or contacting peers', async () => {
		const first = await service.client(sender, 'WEB', 'sync', {}, [sender]);
		const sync = () => service.client(sender, 'WEB', 'sync', { since: first.next_batch }, [sender]);
		await sample('idle cursor read', 1, 100, 1, sync);
		const idleCalls = metrics.db.calls;
		expect(metrics.network.calls).toBe(0);
		await sample('same cursor reconnect', 1, 10, 16, sync);
		expect(metrics.network.calls).toBe(0);
		expect(metrics.db.calls).toBeLessThanOrEqual(idleCalls / 10);
		expect(metrics.db.peak).toBeLessThanOrEqual(8);
	});

	it('bounds concurrent mailbox work for distinct busy accounts', async () => {
		const users = residents.slice(0, 16);
		const repository = new E2EERepository(db);
		const delivery = (id: string) => ({ sender: id, type: 'm.room.encrypted' as const, content: envelope(id).WEB });
		for await (const batch of batches(users)) {
			await Promise.all(batch.map((id) => repository.enqueue(id, 'WEB', 'busy', delivery(id))));
		}
		await sample('busy account reconnect', users.length, 7, users.length, async (index) => {
			const user = users[index % users.length];
			const result = await service.client(user, 'WEB', 'sync', {}, [user]);
			expect(result.to_device).toEqual({ events: [delivery(user)] });
		});
		expect(metrics.network.calls).toBe(0);
		expect(metrics.db.peak).toBeLessThanOrEqual(8);
	});

	it('shares only burst preflight reads, not the fresh checks for each delivery attempt', async () => {
		const targets = remote.slice(0, 2);
		const peers = [sender, ...targets];
		const revision = await service.revision(peers);
		await measure('split burst share', peers.length, () =>
			Promise.all(
				targets.map((target, index) =>
					service.client(
						sender,
						'WEB',
						'send',
						{
							type: 'm.room.encrypted',
							revision,
							txnId: `chunk-${index}`,
							messages: { [target]: envelope(target) },
						},
						peers,
						async () => {
							if ((await service.status(sender, 'WEB')) !== 'active') throw new Error('Inactive login');
						},
					),
				),
			),
		);
		expect(metrics.put.calls).toBe(targets.length);
		expect(metrics.post.calls).toBe(2 * targets.length);
		expect(metrics.get.calls).toBe(2 * targets.length);
		expect(metrics.network.peak).toBeLessThanOrEqual(8);
	});

	it('measures fan-out and slow destinations including acknowledgement time', async () => {
		for await (const width of [1, 4]) {
			const targets = remote.slice(0, width);
			const revision = await service.revision([sender, ...targets]);
			const operation = width === 1 ? 'single destination' : 'fan-out with 8ms peer';
			onPut = async (server) => {
				if (width > 1 && server === domains[0]) await sleep(8);
			};
			await sample(operation, width + 1, 100, 1, (index) => send(targets, revision, `${width}-${index}`));
			expect(metrics.put.calls).toBe(100 * width);
			expect(metrics.get.calls).toBe(200 * width);
			expect(metrics.post.calls).toBe(200 * width);
			expect(metrics.network.peak).toBeLessThanOrEqual(8);
			expect(targets.every((id) => deliveries.get(id.split(':')[1])?.has(id))).toBe(true);
		}
	}, 30000);

	it('bounds background key attempts even when all destinations respond slowly', async () => {
		const targets = remote.slice(0, domains.length);
		const peers = [sender, ...targets];
		const revision = await service.revision(peers);
		service.onKeyDelivery(async () => peers);
		onPut = async () => sleep(100);
		let roomReads = 0;
		const count = ({ command }: CommandStartedEvent) => {
			if (command.find === 'matrix_device_lists' && command.filter?._id?.$in?.length === peers.length) roomReads++;
		};
		client.on('commandStarted', count);
		try {
			await measure('durable slow fan-out', peers.length, async () => {
				await durable(peers, revision, 'slow-wide', targets);
				await dispatcher.stop();
			});
		} finally {
			client.off('commandStarted', count);
		}
		console.log('room-rechecks', JSON.stringify({ destinations: domains.length, roomReads }));
		expect(roomReads).toBeLessThanOrEqual(2 + Math.ceil(domains.length / 8) + 2 * domains.length);
		expect(metrics.put.peak).toBeLessThanOrEqual(8);
		expect(metrics.put.calls).toBe(domains.length);
		expect(deliveries.size).toBe(domains.length);
	});

	it('checks silent removals after waiting for a background sender slot', async () => {
		const targets = remote.slice(0, 9);
		const peers = [sender, ...targets];
		const revision = await service.revision(peers);
		const held = Promise.withResolvers<void>();
		const saturated = Promise.withResolvers<void>();
		let started = 0;
		service.onKeyDelivery(async () => peers);
		onPut = async () => {
			if (++started === 8) saturated.resolve();
			await held.promise;
		};
		try {
			await durable(peers, revision, 'saturate', targets.slice(0, 8));
			await saturated.promise;
			await durable(peers, revision, 'waiting', targets.slice(8));
			removed = targets[8];
		} finally {
			held.resolve();
			await dispatcher.stop();
		}
		expect(deliveries.size).toBe(8);
		expect(deliveries.has(domains[8])).toBe(false);
		const cancelled = await db.collection('matrix_federation_transactions').findOne({ kind: 'key', cancelled: true });
		expect(cancelled?.route).toBe(JSON.stringify([local, domains[8]]));
		expect(cancelled).not.toHaveProperty('json');
	});

	it('measures durable admission separately from acknowledgement with a slow peer', async () => {
		const targets = remote.slice(0, 2);
		const peers = [sender, ...targets];
		const revision = await service.revision(peers);
		const admission: number[] = [];
		service.onKeyDelivery(async () => peers);
		onPut = async (server) => {
			if (server === domains[0]) await sleep(8);
		};
		await sample('durable acknowledgement and drain', peers.length, 100, 1, async (index) => {
			const start = performance.now();
			await durable(peers, revision, `durable-${index}`, targets);
			admission.push(performance.now() - start);
			await dispatcher.stop();
		});
		console.log('room-admission', JSON.stringify({ samples: admission.length, ...percentiles(admission) }));
		expect(metrics.put.calls).toBe(200);
		expect(metrics.get.calls).toBe(400);
		expect(metrics.post.calls).toBe(400);
	}, 30000);

	it('isolates a held peer, then drains its durable burst', async () => {
		const targets = remote.slice(0, 2);
		const peers = [sender, ...targets];
		const revision = await service.revision(peers);
		const held = Promise.withResolvers<void>();
		const started = Promise.withResolvers<void>();
		const healthy = Promise.withResolvers<void>();
		const depth = 5;
		let completed = 0;
		service.onKeyDelivery(async () => peers);
		onPut = async (server) => {
			if (server === domains[0]) {
				started.resolve();
				await held.promise;
			} else if (++completed === depth) {
				healthy.resolve();
			}
		};
		try {
			await sample('durable admission while peer held', peers.length, depth, 1, (index) =>
				durable(peers, revision, `held-${index}`, targets),
			);
			await Promise.all([started.promise, healthy.promise]);
			const heldCount = await db.collection('matrix_federation_transactions').countDocuments({
				kind: 'key',
				route: JSON.stringify([local, domains[0]]),
				json: { $exists: true },
			});
			expect(heldCount).toBe(depth);
			expect(metrics.put.calls).toBe(depth + 1);
			console.log('room-backlog', JSON.stringify({ heldCount, healthyPuts: completed }));
		} finally {
			held.resolve();
			await dispatcher.stop();
		}
		expect(metrics.put.calls).toBe(depth * targets.length);
		const pending = await db.collection('matrix_federation_transactions').countDocuments({ kind: 'key', json: { $exists: true } });
		expect(pending).toBe(0);
		console.log('room-drained', JSON.stringify({ pending, network: metrics.network, db: metrics.db }));
	});

	it('queries a mixed room without a separate Mongo read per local user', async () => {
		const peers = [sender, ...residents, ...remote];
		await service.revision(peers);
		const result = await measure('query', peers.length, () =>
			service.client(sender, 'WEB', 'query', { device_keys: entries(peers, () => []) }, peers),
		);
		expect(peers.every((user) => JSON.stringify(result.device_keys[user].WEB) === JSON.stringify(directory[user].device_keys))).toBe(true);
		expect(metrics.db.calls).toBeLessThan(20);
		expect(metrics.network.peak).toBeLessThanOrEqual(8);
	});

	it('claims across origins concurrently and cannot issue a consumed local key twice', async () => {
		const targets = [...residents, ...remote];
		const body = { one_time_keys: entries(targets, () => ({ WEB: 'signed_curve25519' as const })) };
		const result = await measure('claim', targets.length + 1, () => service.client(sender, 'WEB', 'claim', body, [sender, ...targets]));
		expect(targets.every((user) => JSON.stringify(result.one_time_keys[user].WEB) === JSON.stringify(directory[user].one_time_keys))).toBe(
			true,
		);
		expect(metrics.post.peak).toBeGreaterThan(1);
		expect(metrics.network.peak).toBeLessThanOrEqual(8);
		expect(metrics.db.peak).toBeGreaterThan(1);
		expect(metrics.db.peak).toBeLessThanOrEqual(8);
		const retry = await service.claim(body);
		expect(Object.keys(retry.one_time_keys)).toHaveLength(0);
	});

	it('delivers once to every local device after a retry with bounded parallel writes', async () => {
		const revision = await service.revision([sender, ...residents]);
		await measure('local share', residents.length + 1, () => send(residents, revision, 'local'));
		expect(metrics.db.calls).toBeLessThanOrEqual(2 * residents.length);
		expect(metrics.db.peak).toBeGreaterThan(2);
		expect(metrics.db.peak).toBeLessThanOrEqual(8);
		await send(residents, revision, 'local');
		const records = await db
			.collection<{ json: string }>('matrix_device_inbox')
			.find({}, { projection: { json: 1 } })
			.toArray();
		const recipients = new Set(records.map(({ json }) => Object.keys(JSON.parse(json).content.ciphertext)[0]));
		expect(records.length).toBe(residents.length);
		expect(residents.every((id) => recipients.has(directory[id].device_keys.keys['curve25519:WEB']))).toBe(true);
	});

	it('preserves mixed mailbox quotas, duplicates and inactive devices across a group retry', async () => {
		const [first, second] = residents.slice(0, 2);
		const targets = [first, second, '@unknown:local.example'].map((userId) => ({ userId, id: 'WEB', content: { userId } }));
		const store = new E2EERepository(db, { MAILBOX_MESSAGES: 1, MAILBOX_IDS: 2 });
		const read = (user: string, since?: string) => store.sync(user, 'WEB', since, [sender]);
		await store.enqueue(second, 'WEB', 'prior', { sender, type: 'm.room.encrypted' });
		await expect(store.enqueueBatch(sender, 'next', targets)).rejects.toThrow('mailbox at capacity');
		expect((await read(first)).to_device.events).toEqual([]);
		const initial = await read(second);
		await read(second, initial.next_batch);
		expect(await store.enqueueBatch(sender, 'next', targets)).toEqual([first, second]);
		for await (const user of [first, second]) {
			const batch = await read(user);
			expect(batch.to_device.events).toEqual([{ sender, type: 'm.room.encrypted', content: { userId: user } }]);
			await read(user, batch.next_batch);
		}
		expect(await store.enqueueBatch(sender, 'next', targets)).toEqual([]);
		await expect(store.enqueueBatch(sender, 'later', targets)).rejects.toThrow('mailbox history at capacity');
		expect((await read(first)).to_device.events).toEqual([]);
	});

	it('keeps concurrent shares distinct and skips previously acknowledged recipients on retry', async () => {
		const targets = residents.slice(0, 17);
		const revision = await service.revision([sender, ...targets]);
		await Promise.all(['one', 'two'].map((id) => send(targets, revision, id)));
		const store = new E2EERepository(db);
		const first = await store.sync(targets[0], 'WEB', undefined, [sender]);
		expect(first.to_device.events).toHaveLength(2);
		const ack = await store.sync(targets[0], 'WEB', first.next_batch, [sender]);
		await send(targets, revision, 'one');
		expect((await store.sync(targets[0], 'WEB', ack.next_batch, [sender])).to_device.events).toEqual([]);
		for await (const user of targets.slice(1)) {
			const batch = await store.sync(user, 'WEB', undefined, [sender]);
			expect(batch.to_device.events).toEqual(Array(2).fill({ sender, type: 'm.room.encrypted', content: envelope(user).WEB }));
		}
	});

	it('dispatches in parallel without repeating the full room fetch for every destination', async () => {
		const revision = await service.revision([sender, ...remote]);
		await measure('federated share', remote.length + 1, () => send(remote, revision, 'remote'));
		expect(remote.every((id) => deliveries.get(id.split(':')[1])?.has(id))).toBe(true);
		expect(metrics.put.calls).toBe(domains.length);
		expect(metrics.put.peak).toBeGreaterThan(1);
		expect(metrics.network.peak).toBeLessThanOrEqual(8);
		expect(metrics.get.calls).toBeLessThanOrEqual(2 * remote.length);
	}, 10000);

	it('refreshes many recipients at one delayed destination without serializing them', async () => {
		const users = remote.filter((id) => id.endsWith(`:${domains[0]}`));
		const targets = [residents[0], ...users];
		const revision = await service.revision([sender, ...targets]);
		refreshAfter = users.length;
		await measure('mixed share', targets.length + 1, () => send(targets, revision, 'mixed'));
		expect(refresh.calls).toBe(users.length);
		expect(refresh.peak).toBeGreaterThan(1);
		expect(metrics.network.peak).toBeLessThanOrEqual(8);
		expect(deliveries.get(domains[0])?.size).toBe(users.length);
	});

	it('drains failed dispatches and keeps transaction IDs stable on retry', async () => {
		const targets = remote.slice(0, domains.length);
		const revision = await service.revision([sender, ...targets]);
		offline = domains[1];
		await expect(send(targets, revision, 'retry')).rejects.toThrow('Offline destination');
		expect(metrics.network.active).toBe(0);
		expect(deliveries.has(offline)).toBe(false);
		offline = undefined;
		await send(targets, revision, 'retry');
		expect(deliveries.size).toBe(domains.length);
		expect(transactions.size).toBe(1);
	});

	it('stops queued destinations on a persisted change anywhere in the room', async () => {
		const targets = remote.slice(0, domains.length);
		const revision = await service.revision([sender, ...targets]);
		onPut = async () => {
			onPut = undefined;
			await new E2EERepository(db).changed(targets[0]);
		};
		await expect(send(targets, revision, 'changed')).rejects.toThrow();
		expect(deliveries.has(domains[domains.length - 1])).toBe(false);
	});

	it('rejects a silent same-stream removal at a queued origin and on retry before any dispatch', async () => {
		const targets = remote.slice(0, domains.length);
		const revision = await service.revision([sender, ...targets]);
		onPut = async () => {
			removed = targets.at(-1);
		};
		await expect(send(targets, revision, 'removed')).rejects.toThrow();
		expect(deliveries.has(domains[domains.length - 1])).toBe(false);
		deliveries.clear();
		await expect(send(targets, revision, 'removed')).rejects.toThrow();
		expect(deliveries.size).toBe(0);
	});
});
