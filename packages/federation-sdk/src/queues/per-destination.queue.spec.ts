import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { BaseEDU } from '@rocket.chat/federation-core';
import type { Pdu } from '@rocket.chat/federation-room';
import { MongoClient } from 'mongodb';
import nacl from 'tweetnacl';

import { PerDestinationQueue } from './per-destination.queue';
import { MatrixError } from '../matrix-error';
import { type Lease, TransactionRepository } from '../repositories/transaction.repository';
import * as discovery from '../server-discovery/discovery';
import type { ConfigService } from '../services/config.service';
import { FederationRequestService } from '../services/federation-request.service';
import { FederationSenderService } from '../services/federation-sender.service';
import type { Transaction } from '../specs/federation-api';

const origin = 'local.example';
const destination = 'peer.example';
const route = { origin, destination };
const typing = (n: number): BaseEDU => ({ edu_type: 'm.typing', content: { user_id: `@${n}:local.example` } });
const pdu = (depth: number) => ({ depth, room_id: '!test:local.example', type: 'm.room.message', content: { body: 'test' } } as Pdu);

describe.skipIf(!process.env.RUN_MONGO_TESTS)('durable Matrix destination ordering', () => {
	const name = `destination_order_${randomUUID()}`;
	const connect = () => new MongoClient(process.env.MONGO_URL ?? 'mongodb://127.0.0.1:27017', { serverSelectionTimeoutMS: 3000 });
	const primary = connect();
	const secondary = connect();
	const db = primary.db(name);
	const store = new TransactionRepository(db);
	const other = new TransactionRepository(secondary.db(name));
	const signing = Buffer.from(nacl.sign.keyPair().secretKey).toString('base64');
	const config = {
		serverName: origin,
		getConfig: () => origin,
		getSigningKeyBase64: async () => signing,
		getSigningKeyId: async () => 'ed25519:1',
	} as unknown as ConfigService;
	const requests = new FederationRequestService(config);
	const sender = new FederationSenderService(config, requests, store);
	const standby = new FederationSenderService(config, new FederationRequestService(config), other);
	const received: { host: string; uri: string; body: string }[] = [];
	let respond: (response: ServerResponse) => void;
	const peer = createServer(async (req, res) => {
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		assert(req.headers.host && req.url);
		received.push({ host: req.headers.host, uri: req.url, body: Buffer.concat(chunks).toString() });
		respond(res);
	});
	const ok = (response: ServerResponse) => response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"pdus":{}}');
	let discoveryOverride: { mockRestore(): void };
	const limits = ['FEDERATION_OUTGOING_INITIAL_BACKOFF_MS', 'FEDERATION_OUTGOING_MAX_BACKOFF_MS', 'FEDERATION_OUTGOING_TIMEOUT_MS'];
	const original = limits.map((key) => process.env[key]);

	beforeAll(async () => {
		await Promise.all([primary.connect(), secondary.connect()]);
		const listening = Promise.withResolvers<void>();
		peer.listen(0, '127.0.0.1', listening.resolve);
		await listening.promise;
		const { port } = peer.address() as AddressInfo;
		// Only redirect discovery: signing, HTTP, disconnects, retries and all persistence run through the SDK.
		discoveryOverride = spyOn(discovery, 'getHomeserverFinalAddress').mockImplementation(async (host) => [
			`http://127.0.0.1:${port}` as const,
			{ Host: host },
		]);
	});
	beforeEach(() => {
		received.length = 0;
		respond = ok;
	});
	afterEach(async () => {
		for (const [i, key] of limits.entries()) {
			if (original[i] === undefined) delete process.env[key];
			else process.env[key] = original[i];
		}
		await Promise.all([sender.stop(), standby.stop()]);
		await db.collection('matrix_federation_destinations').deleteMany({});
		await db.collection('matrix_federation_transactions').deleteMany({});
	});
	afterAll(async () => {
		discoveryOverride.mockRestore();
		peer.closeAllConnections();
		peer.close();
		try {
			await db.dropDatabase();
		} finally {
			await Promise.all([primary.close(), secondary.close()]);
		}
	});

	it('holds later batches behind a delayed, dropped response and replays its exact bytes after restart', async () => {
		process.env.FEDERATION_OUTGOING_TIMEOUT_MS = '800';
		const started = Promise.withResolvers<ServerResponse>();
		respond = started.resolve;
		await sender.sendPDU(destination, pdu(1));
		const delayed = await started.promise;
		try {
			await standby.sendEDUToMultiple(
				[destination],
				Array.from({ length: 101 }, (_, i) => typing(i)),
			);
			await standby.stop();
			expect(received).toHaveLength(1);
			await sender.stop();
		} finally {
			delayed.destroy();
		}
		const failed = await store.state(route);
		expect(failed).toMatchObject({ head: 0, end: 1, tail: 102, attempts: 1 });
		respond = ok;
		await standby.notifyRemoteServerUp(destination);
		expect(received[1]).toEqual(received[0]);
		expect(received[0].uri).toMatch(/^\/_matrix\/federation\/v1\/send\/[A-Za-z0-9_-]+$/);
		expect(new Set(received.map(({ uri }) => uri)).size).toBe(3);
		const bodies = received.map(({ body }) => JSON.parse(body) as Transaction);
		expect(bodies[0]).toMatchObject({ origin, pdus: [pdu(1)], edus: [] });
		expect(bodies.slice(2).map(({ edus }) => edus?.length)).toEqual([100, 1]);
		expect(bodies.slice(2).flatMap(({ edus }) => edus)).toEqual(Array.from({ length: 101 }, (_, i) => typing(i)));
		expect(await store.state(route)).toMatchObject({ head: 102, tail: 102, attempts: 0 });
	});

	it('admits another PDU on the same route while the first PUT awaits its response', async () => {
		const started = Promise.withResolvers<ServerResponse>();
		respond = started.resolve;
		await sender.sendPDU(destination, pdu(1));
		const delayed = await started.promise;
		try {
			await sender.admitPDU(pdu(2), async () => [destination], [`@bob:${destination}`]);
			expect(await store.state(route)).toMatchObject({ head: 0, end: 1, tail: 2 });
			expect(received).toHaveLength(1);
		} finally {
			respond = ok;
			ok(delayed);
		}
		await sender.stop();
		expect(received.map(({ body }) => JSON.parse(body).pdus)).toEqual([[pdu(1)], [pdu(2)]]);
	});

	it('does not acknowledge other 2xx responses, and does not block unrelated destinations or origins', async () => {
		respond = (res) => res.writeHead(202).end('{}');
		await sender.sendEDU(destination, typing(0));
		await sender.stop();
		respond = ok;
		await standby.sendPDU(destination, pdu(2));
		await standby.sendPDU('other.example', pdu(3));
		await standby.stop();
		expect(received.map(({ host }) => host)).toEqual([destination, 'other.example']);
		const second = { ...config, serverName: 'second.example', getConfig: () => 'second.example' } as unknown as ConfigService;
		const independent = new FederationSenderService(second, new FederationRequestService(second), other);
		await independent.sendEDU(destination, typing(4));
		await independent.stop();
		expect(JSON.parse(received[2].body).origin).toBe('second.example');
		await standby.notifyRemoteServerUp(destination);
		expect(received[3]).toEqual(received[0]);
		expect(JSON.parse(received[4].body).pdus).toEqual([pdu(2)]);
	});

	it('uses a bounded timeout, never a new transaction ID for the timed-out request', async () => {
		process.env.FEDERATION_OUTGOING_TIMEOUT_MS = '300';
		const started = Promise.withResolvers<ServerResponse>();
		respond = started.resolve;
		await sender.sendPDU(destination, pdu(7));
		const delayed = await started.promise;
		try {
			await sender.stop();
			expect(await store.state(route)).toMatchObject({ head: 0, attempts: 1 });
		} finally {
			delayed.destroy();
		}
		respond = ok;
		await standby.notifyRemoteServerUp(destination);
		expect(received).toEqual([received[0], received[0]]);
		expect((await store.state(route))?.head).toBe(1);
	});

	it('retains the head beyond ten retries and one-hour exponential backoff; the restarted sweeper recovers all PDUs', async () => {
		process.env.FEDERATION_OUTGOING_INITIAL_BACKOFF_MS = '1800000';
		process.env.FEDERATION_OUTGOING_MAX_BACKOFF_MS = '3600000';
		respond = (res) => res.writeHead(503).end();
		await store.append(
			route,
			Array.from({ length: 51 }, (_, i) => ({ kind: 'pdu', json: JSON.stringify(pdu(i)) })),
		);
		for (let i = 0; i < 12; i++) {
			/* eslint-disable no-await-in-loop -- Check each retry's backoff before the next worker wakes the same head. */
			await (i % 2 ? standby : sender).notifyRemoteServerUp(destination);
			const pending = await store.state(route);
			/* eslint-enable no-await-in-loop */
			expect(pending).toMatchObject({ head: 0, end: 50, attempts: i + 1 });
			assert(pending?.due);
			const remaining = pending.due.getTime() - Date.now();
			expect(Math.abs(remaining - (i ? 3600000 : 1800000))).toBeLessThan(5000);
		}
		const change = [{ edu_type: 'm.device_list_update', content: { user_id: '@test:local.example', stream_id: 17, deleted: true } }];
		await expect(standby.deliver(destination, 'retirement', change)).rejects.toThrow('pending');
		await standby.start();
		await standby.stop();
		expect(received).toHaveLength(12);
		respond = ok;
		await store.wake(route);
		await standby.start();
		await standby.stop();
		expect(received).toHaveLength(15);
		expect(received.slice(0, 13).every(({ uri, body }) => uri === received[0].uri && body === received[0].body)).toBe(true);
		expect(JSON.parse(received[0].body).pdus).toEqual(Array.from({ length: 50 }, (_, i) => pdu(i)));
		expect(JSON.parse(received[13].body).pdus).toEqual([pdu(50)]);
		expect(received[14].uri).toBe('/_matrix/federation/v1/send/retirement');
		expect(JSON.parse(received[14].body).edus).toEqual(change);
		await sender.deliver(destination, 'retirement', change);
		expect(received).toHaveLength(15);
		expect(await db.collection('matrix_federation_transactions').countDocuments({ acknowledged: { $ne: true } })).toBe(0);
	});

	it('fences stale owners after a process dies holding a lease, even with another queued PDU', async () => {
		await store.append(route, [{ kind: 'pdu', json: JSON.stringify(pdu(1)) }]);
		const child = Bun.spawn({
			cwd: import.meta.dir,
			cmd: [
				process.execPath,
				'-e',
				`
				import { MongoClient } from 'mongodb';
				import { TransactionRepository } from '../repositories/transaction.repository';
				const client = new MongoClient(process.env.MONGO_URL ?? 'mongodb://127.0.0.1:27017');
				const store = new TransactionRepository(client.db(${JSON.stringify(name)}));
				const lease = await store.claim(${JSON.stringify(route)});
				await client.close();
				console.log(JSON.stringify(lease));
			`,
			],
			stdout: 'pipe',
			stderr: 'pipe',
		});
		const [exit, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
		expect(exit).toBe(0);
		const abandoned = JSON.parse(output) as Lease;
		await other.append(route, [{ kind: 'pdu', json: JSON.stringify(pdu(2)) }]);
		expect(await other.claim(route)).toBeUndefined();
		await db.collection('matrix_federation_destinations').updateOne({ owner: abandoned.owner }, { $set: { due: new Date(0) } });
		const queue = new PerDestinationQueue(route, requests, other);
		expect(await queue.dispatch()).toBe(true);
		await expect(store.renew(abandoned)).rejects.toThrow('Expired');
		await expect(store.acknowledge(abandoned)).rejects.toThrow('Lost');
		await store.retry(abandoned, 3600000);
		expect(await queue.dispatch()).toBe(false);
		expect(received[0].uri.endsWith(abandoned.first.txnId)).toBe(true);
		expect(received.map(({ body }) => JSON.parse(body).pdus)).toEqual([[pdu(1)], [pdu(2)]]);
	});

	it('does not acknowledge or duplicate an unconfirmed transaction when a second worker submits the same update', async () => {
		const pending = Promise.withResolvers<ServerResponse>();
		respond = pending.resolve;
		const update = [{ edu_type: 'm.device_list_update', content: { user_id: '@test:local.example', stream_id: 8, deleted: true } }];
		const first = sender.deliver(destination, 'deletion', update);
		const response = await pending.promise;
		const second = standby.deliver(destination, 'deletion', update);
		try {
			const lane = await store.state(route);
			expect(lane).toMatchObject({ head: 0, end: 1, tail: 1 });
			expect(await store.lookup(route, 'deletion')).not.toHaveProperty('acknowledged');
		} finally {
			ok(response);
		}
		await Promise.all([first, second]);
		expect(received).toHaveLength(1);
		expect(await store.lookup(route, 'deletion')).toMatchObject({ acknowledged: true });
	});

	const grant = {
		uid: 'local',
		rid: 'private',
		sender: '@user:local.example',
		deviceId: 'WEB',
		revision: 'a'.repeat(64),
		audience: 'b'.repeat(64),
	};
	const key = (body = 'A'.repeat(64), target = '@alice:peer.example'): BaseEDU => ({
		edu_type: 'm.direct_to_device',
		content: {
			message_id: 'share',
			type: 'm.room.encrypted',
			sender: grant.sender,
			messages: {
				[target]: {
					PHONE: {
						algorithm: 'm.olm.v1.curve25519-aes-sha2',
						sender_key: 'B'.repeat(43),
						ciphertext: { ['C'.repeat(43)]: { type: 0, body } },
					},
				},
			},
		},
	});
	const admit = (worker: FederationSenderService, message = key(), binding = grant) =>
		worker.deliver(destination, 'share', [message], {
			revision: binding.revision,
			key: binding,
			authorize: async () => {
				if (binding.uid !== grant.uid) throw new TypeError('Inactive login');
			},
		});

	it('reconciles a legacy key receipt only for a typed conflict, regardless of the diagnostic text', async () => {
		const queue = new PerDestinationQueue(route, requests, store);
		const txnId = 'l'.repeat(43);
		const edu = key();
		const legacy = [{ ...edu, content: { ...edu.content, message_id: txnId } }];
		const current = [{ ...edu, content: { ...edu.content, message_id: txnId.slice(0, 32) } }];
		await queue.enqueueKey(txnId, legacy, grant);
		const lease = await store.claim(route);
		if (!lease) throw new Error('Missing legacy key transaction');
		await store.acknowledge(lease);
		const append = spyOn(store, 'append');
		try {
			const internal = new TypeError('Conflicting Matrix transaction');
			append.mockRejectedValueOnce(internal);
			await expect(queue.enqueueKey(txnId, current, grant)).rejects.toBe(internal);
			append.mockRejectedValueOnce(new MatrixError('M_TRANSACTION_CONFLICT', 'Digest changed'));
			expect(await queue.enqueueKey(txnId, current, grant)).toBe(true);
		} finally {
			append.mockRestore();
		}
	});

	it('keeps a key after an unexpected authorizer failure but cancels it on definitive denial', async () => {
		process.env.FEDERATION_OUTGOING_INITIAL_BACKOFF_MS = '60000';
		sender.setKeyAuthorizer(async () => {
			throw new TypeError('Inactive Matrix device');
		});
		await admit(sender);
		await sender.stop();
		expect(await store.lookup(route, 'share')).toMatchObject({ grant });
		sender.setKeyAuthorizer(async () => {
			throw new MatrixError('M_INACTIVE_DEVICE', 'Login retired');
		});
		await sender.notifyRemoteServerUp(destination);
		expect(await store.lookup(route, 'share')).toMatchObject({ cancelled: true });
		expect(received).toEqual([]);
	});

	it('orders concurrent room shares and their PDUs across a warm and a fresh destination', async () => {
		const destinations = [destination, 'fresh.example'];
		await sender.sendPDU(destination, pdu(0));
		await sender.stop();
		const shares = [1, 2, 3].map((n) => ({
			n,
			txnId: `share-${n}`,
			binding: { ...grant, uid: `user-${n}`, sender: `@user-${n}:${origin}` },
		}));
		await Promise.all(
			shares.map(async ({ n, txnId, binding }) => {
				await Promise.all(
					destinations.map(async (host, index) => {
						const queue = new PerDestinationQueue({ origin, destination: host }, requests, (n + index) % 2 ? store : other);
						const { content } = key(String(n).repeat(64), `@alice:${host}`);
						const edu = { edu_type: 'm.direct_to_device', content: { ...content, message_id: txnId, sender: binding.sender } };
						expect(await queue.enqueueKey(txnId, [edu], binding)).toBe(false);
					}),
				);
				await store.admitPDU(
					origin,
					async () => [...destinations],
					() => JSON.stringify(pdu(n)),
					new Set(destinations),
				);
			}),
		);
		sender.setKeyAuthorizer(
			async (binding, host, [edu]) => destinations.includes(host) && binding.sender === edu.content.sender && binding.rid === grant.rid,
		);
		await Promise.all(destinations.map((host) => sender.notifyRemoteServerUp(host)));
		for await (const host of destinations) {
			const transactions = received.filter((item) => item.host === host).map(({ body }) => JSON.parse(body) as Transaction);
			const order = transactions.flatMap(({ edus, pdus }) => [
				...(edus ?? []).map(({ content }) => content.message_id),
				...pdus.map(({ depth }) => depth),
			]);
			const expected = shares.flatMap(({ txnId, n }) => [txnId, n]);
			if (host === destination) expected.unshift(0);
			expect(order).toHaveLength(expected.length);
			expect(new Set(order)).toEqual(new Set(expected));
			for (const { txnId, n } of shares) expect(order.indexOf(txnId)).toBeLessThan(order.indexOf(n));
			expect(await store.state({ origin, destination: host })).toMatchObject({ head: expected.length, tail: expected.length });
		}
	});

	it('accepts a key behind another transaction even while the destination is unavailable', async () => {
		process.env.FEDERATION_OUTGOING_INITIAL_BACKOFF_MS = '60000';
		respond = (res) => res.writeHead(503).end();
		await sender.sendPDU(destination, pdu(1));
		await sender.stop();
		sender.setKeyAuthorizer(async (binding) => binding.sender === grant.sender);
		await admit(sender);
		await sender.stop();
		expect(received).toHaveLength(1);
		expect(await store.state(route)).toMatchObject({ head: 0, tail: 2, end: 1 });
		respond = ok;
		await sender.notifyRemoteServerUp(destination);
		expect(received[1]).toEqual(received[0]);
		expect(JSON.parse(received[2].body).edus).toEqual([key()]);
	});

	it('retries encrypted keys after a worker restart and discards ciphertext and scope on HTTP 200', async () => {
		process.env.FEDERATION_OUTGOING_INITIAL_BACKOFF_MS = '60000';
		respond = (res) => res.writeHead(504).end();
		const check = async (binding: typeof grant, server: string, edus: BaseEDU[]) =>
			binding.rid === grant.rid && server === destination && edus[0].edu_type === 'm.direct_to_device';
		sender.setKeyAuthorizer(check);
		await admit(sender);
		await sender.stop();
		expect(received).toHaveLength(1);
		const rows = db.collection('matrix_federation_transactions');
		const pending = await rows.findOne({ txnId: 'share' });
		expect(pending).toMatchObject({ kind: 'key', grant });
		assert(pending);
		expect(JSON.parse(pending.json)).toEqual([key()]);
		await standby.sendPDU(destination, pdu(9));
		await standby.stop();
		respond = ok;
		const cold = new FederationSenderService(config, new FederationRequestService(config), other);
		await cold.notifyRemoteServerUp(destination);
		expect(received).toHaveLength(1);
		standby.setKeyAuthorizer(check);
		await Promise.all([standby.notifyRemoteServerUp(destination), sender.notifyRemoteServerUp(destination)]);
		expect(received[1]).toEqual(received[0]);
		expect(JSON.parse(received[2].body).pdus).toEqual([pdu(9)]);
		const receipt = await rows.findOne({ txnId: 'share' });
		expect(receipt).toMatchObject({ acknowledged: true, digest: pending.digest });
		expect(receipt).not.toHaveProperty('json');
		expect(receipt).not.toHaveProperty('grant');
		await admit(standby);
		await expect(admit(sender, key('D'.repeat(64)))).rejects.toMatchObject({ code: 'M_TRANSACTION_CONFLICT' });
		await expect(admit(sender, key(), { ...grant, rid: 'another-room' })).rejects.toThrow('Conflicting');
		expect(received).toHaveLength(3);
	});

	it('cancels a denied key before its first PUT, but not on a temporary lookup failure', async () => {
		process.env.FEDERATION_OUTGOING_INITIAL_BACKOFF_MS = '60000';
		sender.setKeyAuthorizer(async () => {
			throw new Error('Temporarily offline');
		});
		await admit(sender);
		await sender.stop();
		expect(received).toHaveLength(0);
		expect(await store.state(route)).toMatchObject({ head: 0, tail: 1, attempts: 1 });
		await sender.sendPDU(destination, pdu(2));
		await sender.stop();
		sender.setKeyAuthorizer(async () => false);
		await sender.notifyRemoteServerUp(destination);
		expect(received.map(({ body }) => JSON.parse(body).pdus)).toEqual([[pdu(2)]]);
		const row = await db.collection('matrix_federation_transactions').findOne({ txnId: 'share' });
		expect(row).toMatchObject({ cancelled: true });
		expect(row).not.toHaveProperty('acknowledged');
		expect(row).not.toHaveProperty('grant');
		expect(row).not.toHaveProperty('json');
		await expect(admit(sender)).rejects.toMatchObject({ code: 'M_TRANSACTION_CANCELLED' });
	});

	it('closes a cancelled transaction with its own ID and no events, only after HTTP 200, even after losing its lease', async () => {
		process.env.FEDERATION_OUTGOING_INITIAL_BACKOFF_MS = '60000';
		respond = (res) => res.writeHead(504).end();
		sender.setKeyAuthorizer(async (binding) => binding.rid === grant.rid);
		await admit(sender);
		await sender.stop();
		expect(received).toHaveLength(1);
		respond = ok;
		await sender.sendPDU(destination, pdu(1));
		await sender.stop();
		standby.setKeyAuthorizer(async () => false);
		await standby.notifyRemoteServerUp(destination);
		expect(await store.state(route)).toMatchObject({ blocked: 'authorization-revoked', head: 0, tail: 2 });
		const row = await db.collection('matrix_federation_transactions').findOne({ txnId: 'share' });
		assert(row);
		expect(row).not.toHaveProperty('json');
		expect(row).not.toHaveProperty('grant');
		expect(row).not.toHaveProperty('acknowledged');
		const routes = db.collection('matrix_federation_destinations');
		await routes.updateOne(route, { $unset: { due: 1 } });
		expect((await other.ready(origin)).map((r) => r.destination)).toContain(destination);
		const abandoned = await other.claim(route);
		assert(abandoned);
		expect(abandoned.first.cancelled).toBe(true);
		await sender.sendPDU('other.example', pdu(3));
		await sender.stop();
		expect(received.map(({ host }) => host)).toEqual([destination, 'other.example']);
		await routes.updateOne(route, { $set: { due: new Date(0) } });
		respond = (res) => res.writeHead(202).end('{}');
		await sender.notifyRemoteServerUp(destination);
		expect(received[2].uri).toBe(received[0].uri);
		expect(JSON.parse(received[2].body)).toEqual({ origin, origin_server_ts: row.timestamp, pdus: [], edus: [] });
		expect(await store.state(route)).toMatchObject({ blocked: 'authorization-revoked', head: 0 });
		await expect(other.acknowledge(abandoned)).rejects.toThrow('Lost');
		respond = ok;
		await Promise.all([standby.notifyRemoteServerUp(destination), sender.notifyRemoteServerUp(destination)]);
		expect(received[3]).toEqual(received[2]);
		expect(JSON.parse(received[4].body).pdus).toEqual([pdu(1)]);
		expect(await store.state(route)).toMatchObject({ head: 2, tail: 2 });
		const receipt = await store.lookup(route, 'share');
		expect(receipt).toMatchObject({ cancelled: true, reconciled: true });
		expect(receipt).not.toHaveProperty('acknowledged');
		await expect(admit(sender)).rejects.toMatchObject({ code: 'M_TRANSACTION_CANCELLED' });
		expect(received).toHaveLength(5);
	});

	it.each(['truncated', 'stalled', 'invalid'])(
		'distinguishes a %s cancellation body after HTTP 200 headers from a receipt',
		async (mode) => {
			process.env.FEDERATION_OUTGOING_INITIAL_BACKOFF_MS = '60000';
			respond = (res) => res.writeHead(504).end();
			sender.setKeyAuthorizer(async () => true);
			await admit(sender);
			await sender.stop();
			await sender.sendPDU(destination, pdu(2));
			await sender.stop();
			standby.setKeyAuthorizer(async () => false);
			await standby.notifyRemoteServerUp(destination);
			expect(received).toHaveLength(1);
			process.env.FEDERATION_OUTGOING_TIMEOUT_MS = '500';
			respond = (res) => {
				res.writeHead(200, { 'Content-Type': 'application/json' });
				if (mode === 'invalid') {
					res.end('{"error":"private peer detail"}');
					return;
				}
				res.flushHeaders();
				res.write('{"pdus":');
				if (mode === 'truncated') setTimeout(() => res.destroy(), 100);
			};
			await standby.notifyRemoteServerUp(destination);
			const attempts = received.length;
			expect(attempts).toBeGreaterThan(1);
			expect(received[1].uri).toBe(received[0].uri);
			expect(JSON.parse(received[1].body)).toEqual({
				origin,
				origin_server_ts: JSON.parse(received[0].body).origin_server_ts,
				pdus: [],
				edus: [],
			});
			for (const request of received.slice(2)) expect(request).toEqual(received[1]);
			const row = await db.collection('matrix_federation_transactions').findOne({ txnId: 'share' });
			expect(row).toMatchObject({ cancelled: true });
			for (const field of ['json', 'grant', 'acknowledged', 'reconciled']) expect(row).not.toHaveProperty(field);
			const lane = await store.state(route);
			expect(lane).toMatchObject({ head: 0, end: 1, tail: 2, attempts: 1 });
			expect(JSON.stringify(lane)).not.toContain('private peer detail');
			await db.collection('matrix_federation_destinations').updateOne(route, { $set: { due: new Date(0) } });
			respond = ok;
			await sender.start();
			await sender.stop();
			if (mode === 'invalid') {
				expect(lane).toMatchObject({ blocked: 'cancellation-refused', refusalStatus: 200 });
				expect(received).toHaveLength(attempts);
				return;
			}
			expect(lane?.blocked).toBe('authorization-revoked');
			expect(lane).not.toHaveProperty('refusalStatus');
			expect(received[attempts]).toEqual(received[1]);
			expect(JSON.parse(received[attempts + 1].body).pdus).toEqual([pdu(2)]);
			expect(received).toHaveLength(attempts + 2);
			const receipt = await store.lookup(route, 'share');
			expect(receipt).toMatchObject({ cancelled: true, reconciled: true });
			expect(receipt).not.toHaveProperty('acknowledged');
		},
	);

	it('holds a refused cancellation through restart and only reconciles the cancelled ID with a real peer response', async () => {
		process.env.FEDERATION_OUTGOING_INITIAL_BACKOFF_MS = '60000';
		respond = (res) => res.writeHead(504).end();
		sender.setKeyAuthorizer(async () => true);
		await admit(sender);
		await sender.stop();
		await sender.sendPDU(destination, pdu(2));
		await sender.stop();
		expect(received).toHaveLength(1);
		expect(JSON.parse(received[0].body).edus).toEqual([key()]);
		standby.setKeyAuthorizer(async () => false);
		await standby.notifyRemoteServerUp(destination);
		expect(received).toHaveLength(1);
		respond = (res) => res.writeHead(400).end('sensitive peer detail');
		await standby.notifyRemoteServerUp(destination);
		const refused = await store.state(route);
		expect(refused).toMatchObject({ blocked: 'cancellation-refused', refusalStatus: 400, head: 0, end: 1, tail: 2 });
		expect(JSON.stringify(refused)).not.toContain('sensitive peer detail');
		const cancelled = await store.lookup(route, 'share');
		expect(cancelled).toMatchObject({ cancelled: true });
		expect(cancelled).not.toHaveProperty('grant');
		expect(cancelled).not.toHaveProperty('acknowledged');
		assert(cancelled);
		const envelope = { origin, origin_server_ts: cancelled.timestamp, pdus: [], edus: [] };
		expect(received[1].uri).toBe(received[0].uri);
		expect(JSON.parse(received[1].body)).toEqual(envelope);

		respond = ok;
		const cold = new FederationSenderService(config, new FederationRequestService(config), other);
		await cold.start();
		await cold.stop();
		await cold.notifyRemoteServerUp(destination);
		await sender.sendEDU(destination, typing(3));
		await sender.stop();
		await expect(admit(sender)).rejects.toMatchObject({ code: 'M_TRANSACTION_CANCELLED' });
		expect(await cold.retryDelivery(destination, 2, true)).toBe(false);
		expect(await cold.retryDelivery('other.example', 1, true)).toBe(false);
		expect(await store.ready(origin)).toEqual([]);
		expect(received).toHaveLength(2);

		respond = (res) => res.writeHead(422).end();
		expect(await cold.retryDelivery(destination, 1)).toBe(true);
		await cold.stop();
		expect(received[2]).toEqual(received[1]);
		expect(await store.state(route)).toMatchObject({ blocked: 'cancellation-refused', refusalStatus: 422, head: 0 });

		const started = Promise.withResolvers<ServerResponse>();
		respond = started.resolve;
		const scheduled = await Promise.all([cold.retryDelivery(destination, 1, true), sender.retryDelivery(destination, 1, true)]);
		expect(scheduled.sort()).toEqual([false, true]);
		const pending = await started.promise;
		try {
			expect(await standby.retryDelivery(destination, 1)).toBe(false);
			await standby.notifyRemoteServerUp(destination);
			expect(received).toHaveLength(4);
			expect(received[3].uri).toBe(received[0].uri);
			expect(JSON.parse(received[3].body)).toEqual({
				...envelope,
				edus: [{ edu_type: 'chat.rocket.transaction_barrier', content: {} }],
			});
		} finally {
			pending.writeHead(403).end();
		}
		await Promise.all([sender.stop(), cold.stop()]);
		expect(await store.state(route)).toMatchObject({ blocked: 'cancellation-refused', barrier: true, refusalStatus: 403, head: 0 });
		for (const reply of [
			'not json',
			'{}',
			'{"pdus":[]}',
			'{"pdus":{"$other":{}}}',
			'{"pdus":{},"errcode":"M_FORBIDDEN"}',
			'{"pdus":{},"error":"refused"}',
		]) {
			respond = (res) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(reply);
			/* eslint-disable no-await-in-loop -- Each reply must leave the same head blocked for the next retry. */
			expect(await standby.retryDelivery(destination, 1)).toBe(true);
			await standby.stop();
			expect(received.at(-1)).toEqual(received[3]);
			expect(await store.state(route)).toMatchObject({ blocked: 'cancellation-refused', head: 0, tail: 3 });
			expect(await store.lookup(route, 'share')).not.toHaveProperty('reconciled');
			/* eslint-enable no-await-in-loop */
		}
		respond = (res) => res.writeHead(503).end();
		expect(await standby.retryDelivery(destination, 1)).toBe(true);
		await standby.stop();
		expect(received.at(-1)).toEqual(received[3]);
		expect(await store.state(route)).toMatchObject({ blocked: 'cancellation-refused', head: 0 });
		expect(await store.ready(origin)).toEqual([]);
		respond = ok;
		expect(await store.retryDelivery(route, 1, false)).toBe(true);
		const abandoned = await other.claim(route);
		assert(abandoned);
		await other.renew(abandoned);
		expect(abandoned.barrier).toBe(true);
		await db.collection('matrix_federation_destinations').updateOne({ owner: abandoned.owner }, { $set: { due: new Date(0) } });
		await cold.start();
		await cold.stop();
		await expect(other.acknowledge(abandoned)).rejects.toThrow('Lost');
		expect(received.at(-2)).toEqual(received[3]);
		expect(JSON.parse(received[received.length - 1].body)).toMatchObject({ pdus: [pdu(2)], edus: [typing(3)] });
		const receipt = await store.lookup(route, 'share');
		expect(receipt).toMatchObject({ cancelled: true, reconciled: true });
		expect(receipt).not.toHaveProperty('acknowledged');
		const drained = await store.state(route);
		expect(drained).toMatchObject({ head: 3, tail: 3 });
		expect(drained).not.toHaveProperty('blocked');
		expect(drained).not.toHaveProperty('barrier');
		expect(drained).not.toHaveProperty('refusalStatus');
		expect(await cold.retryDelivery(destination, 1, true)).toBe(false);
	});

	it('preserves the client window, then retries a refused expired control without ever reconstructing it', async () => {
		await store.prepare(route);
		const control = { txnId: 'old-control', digest: 'proof', timestamp: Date.now() };
		const lease = await store.claim(route, control);
		assert(lease);
		await store.retry(lease, 0);
		expect(await sender.retryDelivery(destination, 1)).toBe(false);
		expect(await sender.retryDelivery(destination, 1, true)).toBe(false);
		await db.collection('matrix_federation_destinations').updateOne(route, { $set: { clientUntil: new Date(0) } });
		respond = (res) => res.writeHead(400).end();
		await sender.start();
		await sender.stop();
		expect(await store.state(route)).toMatchObject({ blocked: 'cancellation-refused', head: 0 });
		respond = ok;
		expect(await standby.retryDelivery(destination, 1)).toBe(true);
		await standby.stop();
		expect(received[1]).toEqual(received[0]);
		expect(JSON.parse(received[1].body)).toEqual({ origin, origin_server_ts: control.timestamp, pdus: [], edus: [] });
		expect(await store.lookup(route, control.txnId)).toMatchObject({ cancelled: true, reconciled: true });
	});

	it('wakes only the current backed-off ordinary head and never substitutes a barrier for accepted work', async () => {
		process.env.FEDERATION_OUTGOING_INITIAL_BACKOFF_MS = '60000';
		respond = (res) => res.writeHead(503).end();
		await sender.sendPDU(destination, pdu(1));
		await sender.stop();
		await sender.sendPDU(destination, pdu(2));
		await sender.stop();
		expect(await standby.retryDelivery(destination, 1, true)).toBe(false);
		expect(await standby.retryDelivery(destination, 2)).toBe(false);
		respond = ok;
		expect(await standby.retryDelivery(destination, 1)).toBe(true);
		await standby.stop();
		expect(received[1]).toEqual(received[0]);
		expect(JSON.parse(received[2].body).pdus).toEqual([pdu(2)]);
		expect(await standby.retryDelivery(destination, 1)).toBe(false);
		expect(await standby.retryDelivery(destination, 3)).toBe(false);
	});

	it('discovers a legacy client head left by another worker after startup and drains it in order', async () => {
		const lanes = db.collection('matrix_federation_destinations');
		await standby.start(25);
		await store.prepare(route);
		const lease = await store.claim(route, { txnId: 'mixed', digest: 'proof', timestamp: Date.now() });
		assert(lease);
		await store.retry(lease, 0);
		await lanes.updateOne(route, { $unset: { clientUntil: 1 } });
		await sender.sendPDU(destination, pdu(5));
		await sender.stop();
		const waitFor = async (predicate: () => Promise<boolean>) => {
			for (let i = 0; i < 80; i++) {
				/* eslint-disable no-await-in-loop -- Poll only after the previous check and delay finish. */
				if (await predicate()) return;
				await Bun.sleep(25);
				/* eslint-enable no-await-in-loop */
			}
			throw new Error('Legacy client head did not progress');
		};
		await waitFor(async () => !!(await store.state(route))?.clientUntil);
		expect(received).toHaveLength(0);
		await lanes.updateOne(route, { $set: { clientUntil: new Date(0) } });
		await waitFor(async () => (await store.state(route))?.head === 2);
		await standby.stop();
		expect(received.map((r) => JSON.parse(r.body).pdus)).toEqual([[], [pdu(5)]]);
		expect(received[0].uri.endsWith('/mixed')).toBe(true);
	});

	it('preserves the live verification retry window, then releases an abandoned digest-only transaction without its payload', async () => {
		const delivery = { txnId: 'old-control', digest: 'proof', timestamp: Date.now() };
		await store.prepare(route);
		const lease = await store.claim(route, delivery);
		assert(lease);
		await store.retry(lease, 0);
		await sender.sendPDU(destination, pdu(4));
		await sender.stop();
		expect(received).toHaveLength(0);
		expect(await other.ready(origin)).toHaveLength(0);
		await db.collection('matrix_federation_destinations').updateOne(route, { $set: { clientUntil: new Date(0) } });
		await standby.start();
		await standby.stop();
		expect(received.map((r) => JSON.parse(r.body).pdus)).toEqual([[], [pdu(4)]]);
		expect(received[0].uri.endsWith('/old-control')).toBe(true);
		expect(JSON.parse(received[0].body).edus).toEqual([]);
		const cancelled = await store.lookup(route, 'old-control');
		expect(cancelled).toMatchObject({ cancelled: true, reconciled: true });
		expect(cancelled).not.toHaveProperty('acknowledged');
	});

	it('pauses encrypted traffic without erasing keys or affecting plain federation, including disablement during authorization', async () => {
		const transport = new FederationRequestService(config);
		const worker = new FederationSenderService(config, transport, store);
		let enabled = true;
		let encrypted = true;
		transport.setDeliveryPolicy((privateTraffic) => enabled && (!privateTraffic || encrypted));
		worker.setKeyAuthorizer(async () => {
			encrypted = false;
			return true;
		});
		await admit(worker);
		await worker.stop();
		expect(received).toHaveLength(0);
		expect((await store.lookup(route, 'share'))?.grant).toEqual(grant);
		await worker.notifyRemoteServerUp(destination);
		expect(received).toHaveLength(0);
		await worker.sendPDU('other.example', pdu(2));
		await worker.stop();
		expect(received.map((r) => r.host)).toEqual(['other.example']);
		worker.setKeyAuthorizer(async () => true);
		enabled = false;
		encrypted = true;
		await worker.sendPDU('other.example', pdu(3));
		await worker.stop();
		await worker.notifyRemoteServerUp(destination);
		expect(received).toHaveLength(1);
		enabled = true;
		await worker.notifyRemoteServerUp(destination);
		await worker.notifyRemoteServerUp('other.example');
		expect(JSON.parse(received[1].body).edus).toEqual([key()]);
		expect(JSON.parse(received[2].body).pdus).toEqual([pdu(3)]);
		expect((await store.lookup(route, 'share'))?.acknowledged).toBe(true);
	});

	it('rejects admission above the configured destination limit without dropping older messages or blocking another peer', async () => {
		const bounded = new TransactionRepository(db, 2);
		await bounded.append(
			route,
			[1, 2].map((n) => ({ kind: 'pdu', json: JSON.stringify(pdu(n)) })),
		);
		await expect(bounded.append(route, [{ kind: 'edu', json: JSON.stringify(typing(3)) }])).rejects.toThrow('capacity');
		await standby.sendPDU('other.example', pdu(4));
		await standby.stop();
		await standby.notifyRemoteServerUp(destination);
		expect(received.map((r) => JSON.parse(r.body).pdus)).toEqual([[pdu(4)], [pdu(1), pdu(2)]]);
		await bounded.append(route, [{ kind: 'pdu', json: JSON.stringify(pdu(5)) }]);
		await sender.notifyRemoteServerUp(destination);
		expect(JSON.parse(received[2].body).pdus).toEqual([pdu(5)]);
	});

	it('rejects direct-to-device messages on the unattended path and never sends to self', async () => {
		const direct = { edu_type: 'm.direct_to_device', content: {} };
		await expect(sender.sendEDU(destination, direct)).rejects.toMatchObject({ code: 'M_FORBIDDEN' });
		await expect(sender.deliver(destination, 'unsafe', [direct])).rejects.toMatchObject({ code: 'M_INVALID_PARAM' });
		await sender.sendPDU(origin, pdu(1));
		await sender.sendEDU(origin, typing(1));
		await sender.stop();
		expect(received).toEqual([]);
		expect(await db.collection('matrix_federation_transactions').countDocuments()).toBe(0);
	});
});
