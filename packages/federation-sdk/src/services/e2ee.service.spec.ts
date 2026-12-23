import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';

import type { BaseEDU, EventStore } from '@rocket.chat/federation-core';
import { encodeCanonicalJson, toUnpaddedBase64 } from '@rocket.chat/federation-crypto';
import {
	PersistentEventFactory,
	type EventID,
	type Pdu,
	type PduWithHashesAndSignaturesOptional,
	type RoomID,
	type StateID,
} from '@rocket.chat/federation-room';
import { MongoClient } from 'mongodb';
import nacl from 'tweetnacl';

import { ConfigService } from './config.service';
import { E2EEService } from './e2ee.service';
import { EventEmitterService } from './event-emitter.service';
import { EventService } from './event.service';
import { FederationRequestError, FederationRequestService } from './federation-request.service';
import { FederationSenderService } from './federation-sender.service';
import { StateService } from './state.service';
import { isMatrixError } from '../matrix-error';
import type { MatrixOperations } from '../matrix-operations';
import { E2EERepository } from '../repositories/e2ee.repository';
import { EventRepository } from '../repositories/event.repository';
import { StateGraphRepository, type StateGraphStore } from '../repositories/state-graph.repository';
import { TransactionRepository } from '../repositories/transaction.repository';

const alice = '@alice:hs1';
const bob = '@bob:rc1';
const carol = '@carol:rc1';
const outsider = '@other:rc1';
const group = [alice, bob, carol];
const device = 'WEB';
const room = '!channel:hs1' as RoomID;
const encryption = { type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } } as const;
const rules = (join_rule = 'invite') => ({ type: 'm.room.join_rules', state_key: '', content: { join_rule } });
const member = (state_key: string, membership = 'join', sender = state_key) => ({
	type: 'm.room.member',
	state_key,
	sender,
	content: { membership },
});
type Share = MatrixOperations['send']['body']['messages'][string][string];
const share = (body: string): Share => ({
	algorithm: 'm.olm.v1.curve25519-aes-sha2',
	sender_key: 'sender',
	ciphertext: { recipient: { type: 0, body } },
});
const envelope = (sender: string, body: string) => ({ sender, type: 'm.room.encrypted' as const, content: share(body) });
const message = (message_id: string, recipients: string[], sender = alice): BaseEDU => ({
	edu_type: 'm.direct_to_device',
	content: {
		type: 'm.room.encrypted',
		sender,
		message_id,
		messages: Object.fromEntries(recipients.map((id) => [id, { [device]: share(`${id}/${message_id}`) }])),
	},
});

type AdvertisedDevice = { published: { device_id: string } };
type RemoteAccount = {
	primary: AdvertisedDevice;
	signing: { master_key: object; self_signing_key: object; user_signing_key: object };
};

function requestFailure(status: number | undefined, errorCode?: string) {
	const unread = async (): Promise<never> => {
		throw new Error('Unexpected error body read');
	};
	const response = {
		ok: false,
		status,
		errorCode,
		headers: { 'x-private': 'private header' },
		buffer: unread,
		body: unread,
		json: unread,
		text: unread,
		multipart: unread,
	};
	return new FederationRequestError(response, 'private peer response');
}

const unavailable = { code: 'M_MATRIX_DIRECTORY_UNAVAILABLE', message: 'Matrix device directory temporarily unavailable' };

function account(user_id: string) {
	const primary = nacl.sign.keyPair();
	const master = nacl.sign.keyPair();
	const self = nacl.sign.keyPair();
	const userSigning = nacl.sign.keyPair();
	const publicId = (pair: nacl.SignKeyPair) => toUnpaddedBase64(pair.publicKey);
	const signed = <T extends object>(payload: T, pair: nacl.SignKeyPair, id = publicId(pair)) => ({
		...payload,
		signatures: {
			[user_id]: { [`ed25519:${id}`]: toUnpaddedBase64(nacl.sign.detached(Buffer.from(encodeCanonicalJson(payload)), pair.secretKey)) },
		},
	});
	const signingKey = <Usage extends string>(pair: nacl.SignKeyPair, usage: Usage) => ({
		user_id,
		usage: [usage] as [Usage],
		keys: { [`ed25519:${publicId(pair)}`]: publicId(pair) },
	});
	const signing = (pair: nacl.SignKeyPair, id: string, root: nacl.SignKeyPair, signer: nacl.SignKeyPair, verifier: nacl.SignKeyPair) => ({
		master_key: signed(signingKey(root, 'master'), pair, id),
		self_signing_key: signed(signingKey(signer, 'self_signing'), root),
		user_signing_key: signed(signingKey(verifier, 'user_signing'), root),
	});
	const identity = (device_id: string, pair: nacl.SignKeyPair) => {
		const fingerprint = publicId(pair);
		const keys = { [`ed25519:${device_id}`]: fingerprint, [`curve25519:${device_id}`]: toUnpaddedBase64(nacl.box.keyPair().publicKey) };
		const payload = { user_id, device_id, keys };
		const upload = signed(payload, pair, device_id);
		const approval = signed(payload, self);
		return {
			published: { ...payload, signatures: { [user_id]: { ...upload.signatures[user_id], ...approval.signatures[user_id] } } },
			fingerprint,
			curve: keys[`curve25519:${device_id}`],
			upload: { device_keys: upload },
			approval: { [user_id]: { [device_id]: approval } },
			backupAuth: () => {
				const auth = { public_key: toUnpaddedBase64(nacl.box.keyPair().publicKey) };
				const signatures = { ...signed(auth, master).signatures[user_id], ...signed(auth, pair, device_id).signatures[user_id] };
				return { ...auth, signatures: { [user_id]: signatures } };
			},
			reset: () => {
				const root = nacl.sign.keyPair();
				const signer = nacl.sign.keyPair();
				return {
					previousMaster: publicId(master),
					signing: signing(pair, device_id, root, signer, nacl.sign.keyPair()),
					signatures: { [user_id]: { [device_id]: signed(payload, signer) } },
				};
			},
		};
	};
	return {
		primary: identity(device, primary),
		secondary: identity('PHONE', nacl.sign.keyPair()),
		third: identity('TABLET', nacl.sign.keyPair()),
		nextLogin: (id = 'NEXT') => identity(id, nacl.sign.keyPair()),
		signing: signing(primary, device, master, self, userSigning),
		trust: (peer: string, record: Record<string, unknown>) => {
			const { signatures: _signatures, ...fields } = record;
			const id = Object.values(fields.keys as Record<string, string>)[0];
			return { signatures: { [peer]: { [id]: signed(fields, userSigning) } } };
		},
	};
}

describe.skipIf(!process.env.RUN_MONGO_TESTS)('encrypted private channel device exchange', () => {
	const client = new MongoClient(process.env.MONGO_URL ?? 'mongodb://127.0.0.1:27017', {
		serverSelectionTimeoutMS: 3000,
		monitorCommands: true,
	});
	const db = client.db(`channel_exchange_${randomUUID()}`);
	const config = { serverName: 'rc1' } as ConfigService;
	const graph = new StateGraphRepository(db.collection<StateGraphStore>('state'));
	const store = new E2EERepository(db);
	let events: EventRepository;
	let exchange: E2EEService;
	let transactions: EventService;
	const heads = new Map<RoomID, { head: EventID; stateId: StateID; depth: number }>();
	const sent: { server: string; uri: string; edus: BaseEDU[]; timestamp: number }[] = [];
	const fetches: { server: string; uri: string }[] = [];
	let snapshot: { user_id: string; stream_id: number; devices: unknown[]; master_key?: object; self_signing_key?: object };
	const offline = new Set<string>();
	let onPut: (() => void) | undefined;
	let blockedPeer: Promise<void> | undefined;
	let onPost: ((server: string) => Promise<void>) | undefined;
	let onGet: ((signal?: AbortSignal) => Promise<void>) | undefined;
	let remoteDirectory: Record<string, unknown> | undefined;
	function advertise(remote: RemoteAccount, stream_id = 7, active = [remote.primary]) {
		const { master_key, self_signing_key, user_signing_key } = remote.signing;
		const devices = active.map(({ published: keys }) => ({ device_id: keys.device_id, keys }));
		snapshot = { user_id: alice, stream_id, devices, master_key, self_signing_key };
		remoteDirectory = {
			device_keys: { [alice]: Object.fromEntries(devices.map(({ device_id, keys }) => [device_id, keys])) },
			master_keys: { [alice]: master_key },
			self_signing_keys: { [alice]: self_signing_key },
			user_signing_keys: { [alice]: user_signing_key },
		};
		return remoteDirectory;
	}
	const requests = Object.assign(new FederationRequestService(config), {
		async get(server: string, uri: string, _query?: unknown, signal?: AbortSignal) {
			fetches.push({ server, uri });
			await onGet?.(signal);
			if (offline.has(server)) throw new Error('Unreachable peer');
			return snapshot;
		},
		async post(server: string) {
			await onPost?.(server);
			if (remoteDirectory) return remoteDirectory;
			return {
				device_keys: { [snapshot.user_id]: {} },
				user_signing_keys: { [alice]: { user_id: alice }, '@signer:rc1': { user_id: '@signer:rc1' } },
			};
		},
		async makeSignedRequest({ domain: server, uri, signedBody, beforeSend }: Parameters<FederationRequestService['makeSignedRequest']>[0]) {
			await beforeSend?.();
			sent.push({ server, uri, edus: signedBody?.edus as BaseEDU[], timestamp: signedBody?.origin_server_ts as number });
			onPut?.();
			await blockedPeer;
			if (offline.has(server)) throw new Error('Unreachable peer');
			return { status: 200 };
		},
	});

	const authorize = (user: string) => async () => {
		if ((await store.status(user, device)) !== 'active') throw new Error('Inactive login');
	};

	function restart(
		sender = new FederationSenderService(config, requests, new TransactionRepository(db)),
		repository = new E2EERepository(db),
	) {
		return new E2EEService(config, requests, new StateService(graph, events, config), events, repository, sender);
	}

	beforeAll(async () => {
		await client.connect();
		events = new EventRepository(db.collection<EventStore>('events'));
		const state = new StateService(graph, events, config);
		exchange = new E2EEService(
			config,
			requests,
			state,
			events,
			store,
			new FederationSenderService(config, requests, new TransactionRepository(db)),
		);
		transactions = new EventService(
			config,
			null as never,
			state,
			null as never,
			new EventEmitterService(),
			events,
			null as never,
			null as never,
			null as never,
			exchange,
		);
		const keys = { 'ed25519:WEB': 'signing', 'curve25519:WEB': 'agreement' };
		await Promise.all(
			[bob, carol, outsider].map((user_id) =>
				exchange.client(user_id, device, 'upload', { device_keys: { user_id, device_id: device, keys } }, [user_id]),
			),
		);
	});
	beforeEach(async () => {
		const collections = ['events', 'state', 'matrix_device_inbox', 'matrix_federation_destinations', 'matrix_federation_transactions'];
		await Promise.all(collections.map((name) => db.collection(name).deleteMany({})));
		await db.collection<{ _id: string }>('matrix_device_lists').deleteOne({ _id: alice });
		heads.clear();
		sent.length = 0;
		fetches.length = 0;
		offline.clear();
		onPut = undefined;
		onPost = undefined;
		onGet = undefined;
		remoteDirectory = undefined;
		snapshot = { user_id: alice, stream_id: 7, devices: [] };
	});
	afterAll(async () => {
		try {
			await db.dropDatabase();
		} finally {
			await client.close();
		}
	});

	async function appendTo(roomId: RoomID, ...entries: { type: string; state_key: string; sender?: string; content: object }[]) {
		for await (const entry of entries) {
			const { head, stateId = '' as StateID, depth = 0 } = heads.get(roomId) ?? {};
			const raw = {
				room_id: roomId,
				sender: alice,
				depth: depth + 1,
				origin_server_ts: Date.now(),
				auth_events: [],
				prev_events: head ? [head] : [],
				...entry,
			} as PduWithHashesAndSignaturesOptional;
			const event = PersistentEventFactory.createFromRawEvent(raw, '11');
			const next = await graph.createDelta(event, stateId);
			await events.insertOrUpdateEventWithStateId(roomId, event.eventId, event.event, next);
			if (head) await events.updateNextEventReferences(event.eventId, [head]);
			heads.set(roomId, { head: event.eventId, stateId: next, depth: depth + 1 });
		}
	}
	const append = appendTo.bind(null, room);
	const create = { type: 'm.room.create', state_key: '', content: { room_version: '11' } };
	const incoming = (...edus: BaseEDU[]) => transactions.processIncomingTransaction({ origin: 'hs1', pdus: [], edus });
	const untypedAccountRequest = (user: string, id: string, op: string, body = {}, peers = [user]): Promise<Record<string, unknown>> =>
		// @ts-expect-error Runtime authorization tests also send unsupported operations and malformed payloads.
		exchange.client(user, id, op, body, peers);
	const sync = (user: string, since?: string, service = exchange) => service.client(user, device, 'sync', { since }, [user]);

	it('dehydrated operations belong only to an active account login', async () => {
		const owner = '@offline:rc1';
		const { primary, secondary } = account(owner);
		await store.upload(owner, device, primary.upload);
		await store.upload(owner, 'PHONE', secondary.upload);
		for await (const op of ['getDehydratedDevice', 'putDehydratedDevice', 'dehydratedEvents']) {
			await expect(untypedAccountRequest(owner, 'PHONE', op)).rejects.toMatchObject({ code: 'M_INACTIVE_DEVICE' });
			await expect(untypedAccountRequest(owner, device, op, {}, [owner, bob])).rejects.toMatchObject({ code: 'M_FORBIDDEN' });
		}
		expect(await exchange.client(owner, device, 'getDehydratedDevice', {}, [owner])).toEqual({});
		// @ts-expect-error An untyped client can send an unexpected account selector.
		await expect(exchange.client(owner, device, 'getDehydratedDevice', { user_id: bob }, [owner])).rejects.toMatchObject({
			code: 'M_INVALID_PARAM',
		});
	});

	it('uses one device cursor across overlapping private Megolm rooms and removes only the last shared membership', async () => {
		const second = '!other:hs1' as RoomID;
		const peer = '@other:hs1';
		await append(create, rules(), encryption, member(bob), member(alice), member(carol), member(outsider, 'invite', bob));
		await appendTo(second, create, rules(), encryption, member(peer), member(bob), member(carol));
		await appendTo('!open:hs1' as RoomID, create, rules('public'), encryption, member(bob), member(outsider));
		await appendTo('!left:hs1' as RoomID, create, rules(), encryption, member(bob), member(outsider), member(bob, 'leave'));
		await appendTo('!clear:hs1' as RoomID, create, rules(), member(bob), member(outsider));
		await store.enqueue(bob, device, 'blocked', envelope(outsider, 'not-shared'));
		await incoming(message('first', [bob]), message('second', [bob], peer));
		const batch = await sync(bob);
		expect(batch.tracked_users.sort()).toEqual([...group, peer].sort());
		expect(batch.to_device.events).toEqual([envelope(alice, `${bob}/first`), envelope(peer, `${bob}/second`)]);
		expect(batch.limited).toBe(false);
		await expect(exchange.client(bob, device, 'sync', {}, [bob, outsider])).rejects.toMatchObject({ code: 'M_FORBIDDEN' });
		// @ts-expect-error Runtime callers cannot expand the sync scope.
		await expect(exchange.client(bob, device, 'sync', { peers: [outsider] }, [bob])).rejects.toMatchObject({ code: 'M_INVALID_PARAM' });
		await append(member(bob, 'leave'));
		await incoming({ edu_type: 'm.device_list_update', content: { user_id: peer, stream_id: 17 } });
		const next = await sync(bob, batch.next_batch);
		expect(next.tracked_users.sort()).toEqual([bob, carol, peer].sort());
		expect(next.device_lists).toEqual({ changed: [peer], left: [alice] });
		expect(next.to_device.events).toEqual([]);
		await appendTo(second, member(carol, 'leave'));
		const final = await sync(bob, next.next_batch);
		expect(final.device_lists).toEqual({ changed: [], left: [carol] });
		await append(member(bob), member(outsider));
		expect((await sync(bob, final.next_batch)).to_device.events).toEqual([envelope(outsider, 'not-shared')]);
		expect(fetches).toEqual([]);
	});

	it('resolves shared room state once per reconnect wave and rechecks departures on the next read', async () => {
		const rooms = Array.from({ length: 8 }, (_, index) => `!sync-${index}:hs1` as RoomID);
		for await (const id of rooms) {
			await appendTo(id, create, rules(), encryption, member(bob), member(alice));
		}
		const first = await sync(bob);
		let calls = 0;
		const count = () => {
			calls++;
		};
		client.on('commandStarted', count);
		try {
			await sync(bob, first.next_batch);
			const single = calls;
			calls = 0;
			const wave = await Promise.all(Array.from({ length: 16 }, () => sync(bob, first.next_batch)));
			console.log('room-membership', JSON.stringify({ rooms: rooms.length, single, reconnect: calls, clients: wave.length }));
			expect(calls).toBe(single);
			expect(wave.every(({ tracked_users }) => tracked_users.includes(alice))).toBe(true);
		} finally {
			client.off('commandStarted', count);
		}
		for await (const id of rooms) await appendTo(id, member(alice, 'leave'));
		expect((await sync(bob, first.next_batch)).device_lists.left).toEqual([alice]);
		expect(fetches).toEqual([]);
	});

	it('allows only an active account login to change its own account device names', async () => {
		const owner = '@names:rc1';
		const other = '@names-other:rc1';
		const { primary, secondary } = account(owner);
		const deviceId = secondary.published.device_id;
		await exchange.client(other, device, 'upload', account(other).primary.upload, [other]);
		await exchange.client(owner, device, 'upload', primary.upload, [owner]);
		await exchange.client(owner, deviceId, 'upload', { ...secondary.upload, initial_device_display_name: 'Safari' }, [owner]);
		const inventory = () => exchange.client(owner, device, 'devices', {}, [owner]);
		expect((await inventory()).devices[1]).toMatchObject({ deviceId, displayName: 'Safari', status: 'pending' });
		const rename = { deviceId, displayName: 'Kitchen tablet' };
		await expect(exchange.client(owner, deviceId, 'renameDevice', rename, [owner])).rejects.toMatchObject({ code: 'M_INACTIVE_DEVICE' });
		await expect(exchange.client(other, device, 'renameDevice', rename, [other])).rejects.toMatchObject({ code: 'M_INACTIVE_DEVICE' });
		await expect(exchange.client(owner, device, 'renameDevice', rename, [owner, other])).rejects.toMatchObject({ code: 'M_FORBIDDEN' });
		const wrongAccount = { ...rename, userId: other };
		await expect(exchange.client(owner, device, 'renameDevice', wrongAccount, [owner])).rejects.toMatchObject({ code: 'M_INVALID_PARAM' });
		expect(await exchange.client(owner, device, 'renameDevice', rename, [owner])).toEqual({});
		expect((await inventory()).devices[1]).toMatchObject({ ...rename, status: 'pending' });
		await exchange.client(owner, device, 'revoke', { deviceId }, [owner]);
		await expect(exchange.client(owner, deviceId, 'renameDevice', rename, [owner])).rejects.toMatchObject({ code: 'M_INACTIVE_DEVICE' });
		await expect(exchange.client(owner, device, 'renameDevice', rename, [owner])).rejects.toMatchObject({ code: 'M_INACTIVE_DEVICE' });
	});

	it('bounds fresh room reads across distinct mailbox resumptions without sharing recipients or acknowledgements', async () => {
		const users = Array.from({ length: 8 }, (_, index) => `@resume${index}:rc1`);
		const keys = { 'ed25519:WEB': 'signing', 'curve25519:WEB': 'agreement' };
		const second = '!resume:hs1' as RoomID;
		await append(create, rules(), encryption, member(alice), ...users.map((id) => member(id)));
		await appendTo(second, create, rules(), encryption, member(carol), ...users.map((id) => member(id)), member(users[0], 'leave'));
		const cursors = await Promise.all(
			users.map(async (user_id) => {
				await store.upload(user_id, device, { device_keys: { user_id, device_id: device, keys } });
				await store.enqueue(user_id, device, 'old', envelope(alice, `old:${user_id}`));
				const first = await sync(user_id);
				expect(first.to_device.events).toEqual([envelope(alice, `old:${user_id}`)]);
				await store.enqueue(user_id, device, 'new', envelope(alice, user_id));
				await store.enqueue(user_id, device, 'private', envelope(carol, user_id));
				return first.next_batch;
			}),
		);
		let calls = 0;
		let active = 0;
		let peak = 0;
		const start = () => {
			calls++;
			peak = Math.max(peak, ++active);
		};
		const end = () => {
			active--;
		};
		client.on('commandStarted', start);
		client.on('commandSucceeded', end);
		client.on('commandFailed', end);
		try {
			const results = await Promise.all(users.map((id, index) => sync(id, cursors[index])));
			for (const [index, result] of results.entries()) {
				const id = users[index];
				expect(result.to_device.events).toEqual(index ? [envelope(alice, id), envelope(carol, id)] : [envelope(alice, id)]);
				expect(result.tracked_users.includes(carol)).toBe(index !== 0);
			}
			console.log('distinct-resume', JSON.stringify({ users: users.length, calls, peak }));
			expect(peak).toBeLessThanOrEqual(8);
			expect(calls).toBeLessThanOrEqual(11 * users.length);
			const warm = calls;
			calls = 0;
			peak = 0;
			const cold = restart();
			const retry = await Promise.all(users.map((id, index) => sync(id, cursors[index], cold)));
			expect(retry).toEqual(results);
			console.log('distinct-resume-restart', JSON.stringify({ users: users.length, calls, peak }));
			expect(peak).toBeLessThanOrEqual(8);
			expect(calls).toBeLessThanOrEqual(warm + 3);
		} finally {
			client.off('commandStarted', start);
			client.off('commandSucceeded', end);
			client.off('commandFailed', end);
		}
		await appendTo(second, member(users[0]), member(users[1], 'leave'));
		const [joined, departed] = await Promise.all(users.slice(0, 2).map((id, index) => sync(id, cursors[index])));
		expect(joined.to_device.events).toEqual([envelope(alice, users[0]), envelope(carol, users[0])]);
		expect(departed.to_device.events).toEqual([envelope(alice, users[1])]);
		expect(departed.device_lists.left).toEqual([carol]);
		expect(fetches).toEqual([]);
	});

	it('marks a full device page limited and acknowledges only that page across restart', async () => {
		await append(create, rules(), encryption, member(bob), member(carol));
		for (let i = 0; i < 101; i++) {
			// eslint-disable-next-line no-await-in-loop -- Insertion order determines which message falls on the second page.
			await store.enqueue(bob, device, String(i), envelope(carol, String(i)));
		}
		const first = await sync(bob);
		expect(first.limited).toBe(true);
		expect(first.to_device.events).toEqual(Array.from({ length: 100 }, (_, i) => envelope(carol, String(i))));
		const restarted = restart();
		expect((await restarted.client(bob, device, 'sync', {}, [bob])).to_device).toEqual(first.to_device);
		const next = await restarted.client(bob, device, 'sync', { since: first.next_batch }, [bob]);
		expect(next).toMatchObject({ limited: false, to_device: { events: [envelope(carol, '100')] } });
	});

	it('authorizes roomless device queries across joined rooms before fetching any remote keys', async () => {
		await append(create, rules(), encryption, member(bob), member(alice));
		await appendTo('!other:rc1' as RoomID, create, rules(), encryption, member(bob), member(carol), member(outsider, 'invite', bob));
		const query = (ids: string[]) =>
			exchange.client(bob, device, 'query', { device_keys: Object.fromEntries(ids.map((id) => [id, []])) }, [bob]);
		await expect(query([...group, outsider])).rejects.toThrow();
		expect(fetches).toEqual([]);
		expect((await query(group)).device_keys).toMatchObject({
			[alice]: {},
			[bob]: { WEB: expect.anything() },
			[carol]: { WEB: expect.anything() },
		});
		await append(member(alice, 'leave'));
		await expect(query(group)).rejects.toThrow();
		expect(fetches.map(({ server }) => server)).toEqual(['hs1']);
	});

	it('wakes local mailbox owners only for new deliveries and does not repeat directory hints on refresh', async () => {
		await append(create, rules(), encryption, ...group.map((id) => member(id)));
		const wakes: string[] = [];
		const first = Promise.withResolvers<string>();
		const off = exchange.onWake((id) => {
			wakes.push(id);
			first.resolve(id);
		});
		const drain = async () => {
			await exchange.stop();
			return wakes.splice(0).sort();
		};
		try {
			const delivery = message('wake', [bob, outsider]);
			await incoming(delivery);
			expect(await first.promise).toBe(bob);
			expect(await drain()).toEqual([bob]);
			await incoming(delivery);
			expect(await drain()).toEqual([]);
			const control: MatrixOperations['controlSend']['body'] = {
				type: 'm.key.verification.done',
				txnId: 'wake-control',
				messages: { [carol]: { WEB: { transaction_id: 'pair' } } },
			};
			await exchange.client(bob, device, 'controlSend', control, [bob]);
			expect(await drain()).toEqual([carol]);
			await exchange.client(bob, device, 'controlSend', control, [bob]);
			expect(await drain()).toEqual([]);
			const update = { edu_type: 'm.device_list_update', content: { user_id: alice, stream_id: 7 } };
			await incoming(update);
			expect(await drain()).toEqual([bob, carol]);
			await incoming(update);
			await exchange.revision([bob, alice]);
			expect(await drain()).toEqual([]);
			snapshot.stream_id++;
			await exchange.revision([bob, alice]);
			expect(await drain()).toEqual([]);
			advertise(account(alice), 9);
			await exchange.revision([bob, alice]);
			expect(await drain()).toEqual([bob, carol]);
			await exchange.revision([bob, alice]);
			expect(await drain()).toEqual([]);
			const signing = { edu_type: 'm.signing_key_update', content: { user_id: alice, master_key: account(alice).signing.master_key } };
			await incoming(signing);
			expect(await drain()).toEqual([bob, carol]);
			await incoming(signing);
			expect(await drain()).toEqual([]);
		} finally {
			off();
		}
		await incoming(message('detached', [bob]));
		expect(await drain()).toEqual([]);
	});

	it('retires pending and founding devices privately or via durable deletion, without a client operation', async () => {
		const user = '@retiring:rc1';
		const { primary, secondary, third, signing } = account(user);
		const call = untypedAccountRequest.bind(null, user);
		await append(create, rules(), encryption, member(user), member(bob), member(alice));
		await call(device, 'upload', { ...primary.upload, one_time_keys: { 'signed_curve25519:1': { key: 'public' } } });
		await call(device, 'signing', signing);
		await call('PHONE', 'upload', secondary.upload);
		await call('TABLET', 'upload', third.upload);
		await store.enqueue(user, device, 'private', envelope(bob, 'queued'));
		await call('PHONE', 'controlSend', {
			type: 'm.key.verification.done',
			txnId: 'retire',
			messages: { [user]: { WEB: { transaction_id: 'retire' } } },
		});
		sent.length = 0;
		const wakes: string[] = [];
		const off = exchange.onWake((id) => wakes.push(id));
		try {
			await expect(call(device, 'retire', { deviceId: 'PHONE' })).rejects.toThrow();
			await expect(exchange.retire(alice, device)).rejects.toThrow();
			await exchange.retire(user, 'PHONE');
			await exchange.stop();
			expect(await exchange.status(user, 'PHONE')).toBe('revoked');
			expect(wakes.splice(0)).toEqual([user]);
			expect(sent).toEqual([]);
			await call(device, 'signatures', third.approval);
			await exchange.stop();
			expect(wakes.splice(0).sort()).toEqual([bob, user]);
			const previous = (await exchange.devices(user)).stream_id;
			offline.add('hs1');
			sent.length = 0;
			await exchange.retire(user, device);
			await exchange.stop();
			expect(wakes.splice(0).sort()).toEqual([bob, user]);
			expect(await exchange.status(user, device)).toBe('revoked');
			expect(await exchange.status(user, 'TABLET')).toBe('active');
			expect(await store.pending(user)).toEqual([{ userId: user, deviceId: device, previous, stream: previous + 1, deleted: true }]);
			const restarted = restart();
			offline.clear();
			await new FederationSenderService(config, requests, new TransactionRepository(db)).notifyRemoteServerUp('hs1');
			await restarted.retire(user, device);
			expect(sent[1]).toEqual(sent[0]);
			expect(await store.pending(user)).toEqual([]);
			expect((await restarted.devices(user)).stream_id).toBe(previous + 1);
			expect((await restarted.devices(user)).master_key).toEqual(signing.master_key);
			await expect(call(device, 'upload', primary.upload)).rejects.toThrow();
			await expect(call(device, 'sync')).rejects.toThrow();
			expect(await db.collection('matrix_device_inbox').countDocuments({ json: { $exists: true } })).toBe(0);
			expect(await db.collection('matrix_control_inbox').countDocuments({ userId: user })).toBe(0);
		} finally {
			off();
		}
	});

	it('allows a new bootstrap after retirement interrupted the founding device before signing', async () => {
		const user = '@interrupted:rc1';
		const { primary, secondary, third } = account(user);
		await exchange.client(user, device, 'upload', primary.upload, [user]);
		await exchange.retire(user, device);
		await Promise.all([
			exchange.client(user, 'PHONE', 'upload', secondary.upload, [user]),
			exchange.client(user, 'TABLET', 'upload', third.upload, [user]),
		]);
		const { primaryDeviceId, devices } = await store.manage(user);
		if (!primaryDeviceId) throw new Error('No primary device');
		expect(devices.filter(({ status }) => status === 'active').map(({ deviceId }) => deviceId)).toEqual([primaryDeviceId]);
		expect(await exchange.status(user, device)).toBe('revoked');
		await expect(exchange.client(user, device, 'upload', primary.upload, [user])).rejects.toThrow();
		const actor = primaryDeviceId === 'PHONE' ? secondary : third;
		const waiting = primaryDeviceId === 'PHONE' ? third : secondary;
		await exchange.retire(user, actor.published.device_id);
		await exchange.client(user, waiting.published.device_id, 'upload', waiting.upload, [user]);
		expect(await exchange.status(user, waiting.published.device_id)).toBe('active');
		await exchange.client(user, waiting.published.device_id, 'signing', waiting.reset().signing, [user]);
		expect((await exchange.devices(user)).master_key).toBeDefined();
	});

	it('enumerates only local non-retired active and pending devices for session reconciliation', async () => {
		const user = '@inventory:rc1';
		const { primary, secondary, third } = account(user);
		await store.upload(user, device, primary.upload);
		await store.upload(user, 'PHONE', secondary.upload);
		await store.upload(user, 'TABLET', third.upload);
		await store.upload(alice, device, account(alice).primary.upload);
		await store.revoke(user, 'TABLET', device);
		const expected = { userId: user, deviceIds: [device, 'PHONE'] };
		expect(await Array.fromAsync(exchange.localDevices(user))).toEqual([expected]);
		const inventory = await Array.fromAsync(exchange.localDevices());
		expect(inventory).toContainEqual(expected);
		expect(inventory.some(({ userId }) => userId === alice)).toBe(false);
		await exchange.retire(user, device);
		await exchange.retire(user, 'PHONE');
		expect(await Array.fromAsync(exchange.localDevices(user))).toEqual([]);
	});

	it('returns the signed public user-signing key only to a device querying its own account', async () => {
		const user = '@signer:rc1';
		const { primary, secondary, signing } = account(user);
		const peers = [user, bob, alice];
		await append(create, rules(), encryption, ...peers.map((id) => member(id)));
		await exchange.client(user, device, 'upload', primary.upload, [user]);
		await exchange.client(user, device, 'signing', signing, [user]);
		await exchange.client(user, 'PHONE', 'upload', secondary.upload, [user]);
		await exchange.client(user, device, 'signatures', secondary.approval, [user]);
		const query = { device_keys: { [user]: [], [bob]: [], [alice]: [] } };
		const own = await exchange.client(user, 'PHONE', 'query', query, peers);
		expect(own.user_signing_keys).toEqual({ [user]: signing.user_signing_key });
		expect(own.master_keys).toEqual({ [user]: signing.master_key });
		expect(own.self_signing_keys).toEqual({ [user]: signing.self_signing_key });
		const others = { device_keys: { [bob]: [], [alice]: [] } };
		expect(await exchange.client(user, 'PHONE', 'query', others, peers)).not.toHaveProperty('user_signing_keys');
		expect(await exchange.client(bob, device, 'query', query, peers)).not.toHaveProperty('user_signing_keys');
		expect(await exchange.query({ ...query, requester: user })).not.toHaveProperty('user_signing_keys');
		expect(await exchange.devices(user)).not.toHaveProperty('user_signing_key');
		for (const { edus } of sent) {
			for (const { content } of edus) {
				expect(content).not.toHaveProperty('user_signing_key');
				expect(content).not.toHaveProperty('user_signing_keys');
			}
		}
	});

	it('keeps new devices private until approved and limits management to the authenticated account', async () => {
		const user = '@owner:rc1';
		const { primary, secondary, signing } = account(user);
		const call = untypedAccountRequest.bind(null, user);
		expect((await call(device, 'sync')).to_device).toEqual({ events: [] });
		await call(device, 'upload', primary.upload);
		await call(device, 'signing', signing);
		await call(device, 'signatures', primary.approval);
		await append(create, rules(), encryption, member(user), member(alice));
		await call('PHONE', 'upload', secondary.upload);
		expect(sent).toEqual([]);
		const pending = {
			userId: user,
			currentDeviceId: 'PHONE',
			primaryDeviceId: device,
			devices: [
				{ deviceId: device, fingerprint: primary.fingerprint, status: 'active' },
				{ deviceId: 'PHONE', fingerprint: secondary.fingerprint, status: 'pending' },
			],
		};
		expect(await call('PHONE', 'devices')).toMatchObject({
			...pending,
			recoveryEnabled: false,
			keys: { device_keys: { [user]: { PHONE: secondary.upload.device_keys } }, user_signing_keys: { [user]: signing.user_signing_key } },
		});
		expect(await call(device, 'devices')).toMatchObject({
			...pending,
			currentDeviceId: device,
			keys: { device_keys: { [user]: { PHONE: secondary.upload.device_keys } } },
		});
		expect(await exchange.status(user, 'PHONE')).toBe('pending');
		expect((await exchange.query({ device_keys: { [user]: [] } })).device_keys[user].PHONE).toBeUndefined();
		await expect(call('UNKNOWN', 'devices')).rejects.toThrow();
		await expect(call(device, 'devices', { userId: carol })).rejects.toThrow();
		await expect(call(device, 'revoke', { deviceId: 'PHONE', userId: carol })).rejects.toThrow();
		await expect(call(device, 'revoke', { deviceId: device })).rejects.toThrow();
		await expect(call('PHONE', 'revoke', { deviceId: device })).rejects.toThrow();
		await expect(call('PHONE', 'signatures', secondary.approval)).rejects.toThrow();
		await expect(call('PHONE', 'sync')).rejects.toThrow();
		await expect(call('PHONE', 'query', { device_keys: { [user]: [] } })).rejects.toThrow();
		await expect(call('PHONE', 'claim', { one_time_keys: { [user]: { WEB: 'signed_curve25519' } } })).rejects.toThrow();
		await expect(call('PHONE', 'send', { ...message('pending', [user], user).content, txnId: 'pending' })).rejects.toThrow();
		await call(device, 'signatures', secondary.approval);
		expect((await call('PHONE', 'devices')).keys).toMatchObject({ device_keys: { [user]: { WEB: expect.anything() } } });
		expect(await exchange.status(user, 'PHONE')).toBe('active');
		expect(sent.map(({ server }) => server)).toEqual(['hs1']);
		expect(sent[0].edus[0]).toMatchObject({
			edu_type: 'm.device_list_update',
			content: { user_id: user, device_id: 'PHONE', keys: { device_id: 'PHONE' } },
		});
		await call('PHONE', 'revoke', { deviceId: device });
		expect(await exchange.status(user, device)).toBe('revoked');
		expect((await call('PHONE', 'devices')).keys).not.toHaveProperty(`device_keys.${user}.WEB`);
		await expect(call(device, 'upload', primary.upload)).rejects.toThrow();
		await expect(call(device, 'devices')).rejects.toThrow();
		await expect(call(device, 'sync')).rejects.toThrow();
		await expect(call(device, 'revoke', { deviceId: 'PHONE' })).rejects.toThrow();
	});

	it('limits recovery to the requesting pending device and lets a recovered signer approve the next login', async () => {
		const user = '@recover:rc1';
		const { primary, secondary, third, signing, nextLogin } = account(user);
		const call = untypedAccountRequest.bind(null, user);
		await call(device, 'upload', primary.upload);
		await call(device, 'signing', signing);
		await call('PHONE', 'upload', secondary.upload);
		await call('TABLET', 'upload', third.upload);
		expect((await call('PHONE', 'devices')).keys).not.toHaveProperty(`device_keys.${user}.TABLET`);
		expect(await call('PHONE', 'getRecovery')).toEqual({});
		const bytes = (size: number) => toUnpaddedBase64(randomBytes(size));
		const setup = (actor = primary) => {
			const version = randomBytes(16).toString('hex');
			const key = randomBytes(16).toString('hex');
			const sealed = () => ({ encrypted: { [key]: { iv: bytes(16), ciphertext: bytes(43), mac: bytes(32) } } });
			return {
				accountData: {
					'm.secret_storage.default_key': { key },
					[`m.secret_storage.key.${key}`]: { algorithm: 'm.secret_storage.v1.aes-hmac-sha2', iv: bytes(16), mac: bytes(32) },
					'm.cross_signing.master': sealed(),
					'm.cross_signing.self_signing': sealed(),
					'm.cross_signing.user_signing': sealed(),
					'm.megolm_backup.v1': sealed(),
				},
				backup: { version, algorithm: 'm.megolm_backup.v1.curve25519-aes-sha2', auth_data: actor.backupAuth() },
			};
		};
		const recovery = setup();
		const { version } = recovery.backup;
		const vaultWake = async (id: string, operation: string, body: object, expected: string[]) => {
			const notified: string[] = [];
			const stop = exchange.onWake((id) => notified.push(id));
			try {
				const response = await call(id, operation, body);
				await exchange.stop();
				expect(notified).toEqual(expected);
				return response;
			} finally {
				stop();
			}
		};
		await vaultWake(device, 'setupRecovery', recovery, [user]);
		expect(await call('PHONE', 'devices')).toMatchObject({ recoveryEnabled: true, backupVersion: version });
		expect(await call('PHONE', 'getRecovery')).toEqual(recovery);
		const session = {
			first_message_index: 0,
			forwarded_count: 0,
			is_verified: true,
			session_data: { ciphertext: bytes(128), ephemeral: bytes(32), mac: bytes(8), proof: { iv: bytes(12), ciphertext: bytes(40) } },
		};
		const sessionId = bytes(32);
		const rooms = { [room]: { sessions: { [sessionId]: session } } };
		expect(await vaultWake(device, 'backupKeys', { version, rooms }, [])).toMatchObject({ count: 1 });
		await expect(call('PHONE', 'restoreKeys', { version })).rejects.toThrow('Inactive');
		for await (const op of [
			'setupRecovery',
			'backupKeys',
			'restoreKeys',
			'backupStatus',
			'beginRotation',
			'stageKeys',
			'readStage',
			'commitRotation',
			'cancelRotation',
			'restoreSession',
			'trustSign',
			'trustQuery',
		]) {
			await expect(call('PHONE', op)).rejects.toThrow('Inactive');
		}
		await expect(call('PHONE', 'recover', third.approval)).rejects.toThrow();
		await expect(call('PHONE', 'recover', { [user]: { PHONE: secondary.upload.device_keys } })).rejects.toThrow();
		expect(await exchange.status(user, 'PHONE')).toBe('pending');
		expect(await call('PHONE', 'recover', secondary.approval)).toEqual({ failures: {} });
		expect(await exchange.status(user, 'PHONE')).toBe('active');
		await call('PHONE', 'revoke', { deviceId: device });
		expect(await call('PHONE', 'restoreKeys', { version })).toEqual({ rooms });
		expect(await call('PHONE', 'restoreSession', { version, roomId: room, sessionId })).toEqual({ rooms });
		const next = setup(secondary);
		await expect(call('PHONE', 'rotateRecovery', { previousVersion: version, ...next })).rejects.toThrow('Unsupported');
		const live = await call('PHONE', 'backupStatus', { version });
		expect(live).toMatchObject({ version, count: 1 });
		const stage = { version: next.backup.version };
		await call('PHONE', 'beginRotation', { previousVersion: version, previousEtag: live.etag, ...next });
		const receipt = await call('PHONE', 'stageKeys', { ...stage, rooms });
		expect(await call('PHONE', 'readStage', stage)).toMatchObject({ ...receipt, rooms });
		expect(await call('PHONE', 'getRecovery')).toEqual(recovery);
		await vaultWake('PHONE', 'commitRotation', { ...stage, ...receipt }, [user]);
		await call('PHONE', 'cancelRotation', stage);
		expect((await call('PHONE', 'devices')).backupVersion).toBe(next.backup.version);
		await expect(call('PHONE', 'restoreSession', { version, roomId: room, sessionId })).rejects.toThrow();
		await expect(call('PHONE', 'backupKeys', { version, rooms })).rejects.toThrow();
		await expect(call(device, 'getRecovery')).rejects.toThrow();
		await expect(call(device, 'recover', primary.approval)).rejects.toThrow();
		await expect(call('PHONE', 'signing', signing)).rejects.toThrow();
		await call('PHONE', 'signatures', third.approval);
		expect(await exchange.status(user, 'TABLET')).toBe('active');
		await expect(exchange.client(user, 'PHONE', 'getRecovery', {}, [user, alice])).rejects.toThrow();
		await expect(exchange.client(user, 'PHONE', 'upload', secondary.upload, [user, alice])).rejects.toThrow();
		await expect(call('PHONE', 'query', { device_keys: { [bob]: [] } })).rejects.toThrow();
		await expect(call('PHONE', 'claim', { one_time_keys: { [bob]: { WEB: 'signed_curve25519' } } })).rejects.toThrow();
		await exchange.retire(user, 'PHONE');
		await exchange.retire(user, 'TABLET');
		const fresh = nextLogin();
		await call('NEXT', 'upload', fresh.upload);
		expect(await exchange.status(user, 'NEXT')).toBe('pending');
		expect(await call('NEXT', 'getRecovery')).toEqual(next);
		await call('NEXT', 'recover', fresh.approval);
		expect(await call('NEXT', 'restoreKeys', stage)).toEqual({ rooms });
	});

	it('delivers to-device SAS accepts with or without the legacy method and rejects other methods', async () => {
		const user = '@sas:rc1';
		const { primary, secondary, signing } = account(user);
		const call = untypedAccountRequest.bind(null, user, device);
		await call('upload', primary.upload);
		await call('signing', signing);
		await exchange.client(user, 'PHONE', 'upload', secondary.upload, [user]);
		const type = 'm.key.verification.accept';
		const accept = {
			transaction_id: 'pair',
			key_agreement_protocol: 'curve25519-hkdf-sha256',
			hash: 'sha256',
			message_authentication_code: 'hkdf-hmac-sha256.v2',
			short_authentication_string: ['emoji'],
			commitment: 'A'.repeat(43),
		};
		const legacy = { ...accept, method: 'm.sas.v1' as const };
		const send = (txnId: string, content: typeof accept) =>
			exchange.client(user, device, 'controlSend', { type, txnId, messages: { [user]: { PHONE: content } } }, [user]);
		await send('current', accept);
		await send('legacy', legacy);
		const invalid = (method: string | null) =>
			call('controlSend', { type, txnId: 'invalid', messages: { [user]: { PHONE: { ...accept, method } } } });
		await expect(invalid('m.reciprocate.v1')).rejects.toMatchObject({ code: 'M_INVALID_PARAM' });
		await expect(invalid(null)).rejects.toMatchObject({ code: 'M_INVALID_PARAM' });
		const batch = await exchange.client(user, 'PHONE', 'controlSync', { peer: user }, [user]);
		expect(batch.events).toStrictEqual([
			{ sender: user, type, content: accept },
			{ sender: user, type, content: legacy },
		]);
	});

	it('isolates pending self-verification and broadcasts a stepped-up identity reset exactly once', async () => {
		const user = '@reset:rc1';
		const { primary, secondary, third, nextLogin, signing } = account(user);
		const call = untypedAccountRequest.bind(null, user);
		await call(device, 'upload', primary.upload);
		await call(device, 'signing', signing);
		await call('PHONE', 'upload', secondary.upload);
		await call('TABLET', 'upload', third.upload);
		const type = 'm.key.verification.request';
		const content = { from_device: 'PHONE', transaction_id: 'pair', timestamp: Date.now(), methods: ['m.sas.v1'] };
		const request = (id: string, from = 'PHONE') =>
			call('PHONE', 'controlSend', { type, txnId: 'pair', messages: { [user]: { [id]: { ...content, from_device: from } } } });
		await expect(request(device, device)).rejects.toMatchObject({ code: 'M_INVALID_SENDER' });
		await expect(request('TABLET')).rejects.toThrow();
		await expect(request('*')).rejects.toThrow();
		await request(device);
		await request(device);
		expect((await call(device, 'sync')).to_device).toEqual({ events: [] });
		const batch = await call(device, 'controlSync', { peer: user });
		expect(batch.events).toEqual([{ sender: user, type, content }]);
		await call(device, 'controlSend', {
			type: 'm.key.verification.done',
			txnId: 'done',
			messages: { [user]: { PHONE: { transaction_id: 'pair' } } },
		});
		const reply = await call('PHONE', 'controlSync', { peer: user });
		expect(reply.events).toEqual([{ sender: user, type: 'm.key.verification.done', content: { transaction_id: 'pair' } }]);
		await call('PHONE', 'controlAck', { ids: reply.ids });
		await expect(call('PHONE', 'sync')).rejects.toThrow();
		await call('NEXT', 'upload', nextLogin().upload);
		await call(device, 'revoke', { deviceId: 'NEXT' });
		await append(create, rules(), encryption, member(user), member(alice));
		await expect(call('PHONE', 'controlSync', { peer: alice })).rejects.toThrow();
		const reset = secondary.reset();
		await expect(call('PHONE', 'resetIdentity', { ...reset, previousMaster: 'stale' })).rejects.toThrow();
		await call('PHONE', 'resetIdentity', reset);
		await call('PHONE', 'resetIdentity', reset);
		expect(await exchange.status(user, 'PHONE')).toBe('active');
		expect(await exchange.status(user, device)).toBe('revoked');
		expect(await exchange.status(user, 'TABLET')).toBe('revoked');
		const reopened = restart();
		expect(await reopened.wasIdentityReset(user, device)).toBe(true);
		expect(await reopened.wasIdentityReset(user, 'TABLET')).toBe(true);
		expect(await reopened.wasIdentityReset(user, 'NEXT')).toBe(false);
		expect(await reopened.wasIdentityReset(user, 'PHONE')).toBe(false);
		expect((await call('PHONE', 'devices')).primaryDeviceId).toBe('PHONE');
		expect(sent).toHaveLength(1);
		expect(sent[0].edus[1]).toMatchObject({ edu_type: 'm.signing_key_update', content: { master_key: reset.signing.master_key } });
		await expect(call(device, 'resetIdentity', primary.reset())).rejects.toThrow();
		await call('LATER', 'upload', nextLogin('LATER').upload);
		await call('PHONE', 'revoke', { deviceId: 'LATER' });
		expect(await reopened.wasIdentityReset(user, 'LATER')).toBe(false);
	});

	it('matches Olm envelopes and key requests to active siblings and prevents cross-recipient acknowledgements', async () => {
		const user = '@gossip:rc1';
		const { primary, secondary, signing } = account(user);
		const call = untypedAccountRequest.bind(null, user);
		await call(device, 'upload', primary.upload);
		await call(device, 'signing', signing);
		await call('PHONE', 'upload', secondary.upload);
		const packet = { type: 0, body: Buffer.alloc(96, 1).toString('base64') };
		const content = { algorithm: 'm.olm.v1.curve25519-aes-sha2', sender_key: primary.curve, ciphertext: { [secondary.curve]: packet } };
		const send = (payload: object, type = 'm.room.encrypted', txnId = 'olm', target = 'PHONE') =>
			call(device, 'controlSend', { type, txnId, messages: { [user]: { [target]: payload } } });
		const poll = () => call('PHONE', 'controlSync', { peer: user });
		const request = { action: 'request', requesting_device_id: device, request_id: 'one', name: 'm.megolm_backup.v1' };
		await expect(send(content)).rejects.toThrow();
		await expect(send(request, 'm.secret.request')).rejects.toThrow();
		await call(device, 'signatures', secondary.approval);
		await expect(send({ ...content, sender_key: secondary.curve })).rejects.toMatchObject({ code: 'M_FORBIDDEN' });
		await expect(send({ ...content, ciphertext: { [primary.curve]: packet } })).rejects.toThrow();
		await expect(send({ ...content, ciphertext: { ...content.ciphertext, [primary.curve]: packet } })).rejects.toThrow();
		await expect(send({ ...content, ciphertext: { [primary.curve]: packet } }, 'm.room.encrypted', 'self', device)).rejects.toThrow();
		await expect(send({ ...content, plaintext: 'invalid' })).rejects.toMatchObject({ code: 'M_INVALID_PARAM' });
		await expect(send({ ...request, requesting_device_id: 'PHONE' }, 'm.secret.request')).rejects.toMatchObject({
			code: 'M_INVALID_SENDER',
		});
		await expect(send(request, 'm.secret.send')).rejects.toThrow();
		await expect(send(request, 'm.forwarded_room_key')).rejects.toThrow();
		await send(request, 'm.secret.request', 'request');
		await send(content);
		const batch = await poll();
		expect(batch.events).toEqual([
			{ sender: user, type: 'm.secret.request', content: request },
			{ sender: user, type: 'm.room.encrypted', content },
		]);
		await call(device, 'controlAck', { ids: batch.ids });
		expect(await poll()).toEqual(batch);
		await call('PHONE', 'controlAck', { ids: batch.ids });
		await send(content);
		expect((await poll()).events).toEqual([]);
		const keyRequest = {
			action: 'request',
			requesting_device_id: device,
			request_id: 'two',
			body: { algorithm: 'm.megolm.v1.aes-sha2', room_id: room, sender_key: primary.curve, session_id: primary.fingerprint },
		};
		await send(keyRequest, 'm.room_key_request', 'request2');
		expect((await poll()).events).toEqual([{ sender: user, type: 'm.room_key_request', content: keyRequest }]);
		await call('PHONE', 'revoke', { deviceId: device });
		expect((await poll()).events).toEqual([]);
		await expect(call(device, 'controlSync', { peer: user })).rejects.toThrow();
	});

	it('keeps peer signatures private and bound to the current master across joined room and trust queries', async () => {
		const user = '@verifier:rc1';
		const verifier = account(user);
		const remote = account(alice);
		const call = untypedAccountRequest.bind(null, user, device);
		await call('upload', verifier.primary.upload);
		await call('signing', verifier.signing);
		const peer = { peer: alice };
		const master = remote.signing.master_key;
		const upload = verifier.trust(alice, master);
		advertise(remote);
		await append(create, rules(), encryption, member(user), member(bob), member(alice, 'invite', user));
		await expect(call('trustQuery', peer)).rejects.toThrow();
		await expect(call('trustSign', upload)).rejects.toThrow();
		await append(member(alice));
		await expect(call('trustQuery', { peer: user })).rejects.toThrow();
		await expect(call('trustQuery', { ...peer, userId: bob })).rejects.toThrow();
		expect(await call('trustQuery', peer)).not.toHaveProperty('user_signing_keys');
		await expect(call('trustSign', account(user).trust(alice, master))).rejects.toThrow();
		const notified: string[] = [];
		const stop = exchange.onWake((id) => notified.push(id));
		try {
			await call('trustSign', upload);
			await exchange.stop();
			expect(notified.splice(0)).toEqual([user]);
			await call('trustSign', upload);
			await exchange.stop();
			expect(notified).toEqual([]);
		} finally {
			stop();
		}
		const signed = { master_keys: { [alice]: { signatures: { [user]: expect.anything() } } } };
		expect(await call('trustQuery', peer)).toMatchObject(signed);
		const query = (actor: string) => exchange.client(actor, device, 'query', { device_keys: { [alice]: [] } }, [user, bob, alice]);
		expect(await query(user)).toMatchObject(signed);
		expect(await query(bob)).toMatchObject({ master_keys: { [alice]: master } });
		expect(await query(bob)).not.toMatchObject(signed);
		advertise(account(alice));
		expect(await call('trustQuery', peer)).not.toMatchObject(signed);
		await expect(call('trustSign', upload)).rejects.toThrow();
	});

	const advisory = (sender_key: string, message_id: string, recipient = bob): BaseEDU => ({
		edu_type: 'm.direct_to_device',
		content: {
			sender: alice,
			message_id,
			type: 'm.room_key.withheld',
			messages: {
				[recipient]: {
					[device]: {
						algorithm: encryption.content.algorithm,
						code: 'm.unverified',
						room_id: room,
						session_id: toUnpaddedBase64(randomBytes(32)),
						sender_key,
					},
				},
			},
		},
	});

	async function pairedMailboxes() {
		const user = `@recipient-${randomUUID()}:rc1`;
		const { primary, secondary, signing } = account(user);
		await store.upload(user, device, primary.upload);
		await store.signing(user, device, signing);
		await store.upload(user, 'PHONE', secondary.upload);
		await store.signatures(user, device, secondary.approval);
		await append(create, rules(), encryption, member(user), member(alice));
		const delivery: BaseEDU = {
			edu_type: 'm.direct_to_device',
			content: {
				sender: alice,
				type: 'm.room.encrypted',
				message_id: 'mixed-targets',
				messages: { [user]: { [device]: share('retiring'), PHONE: share('sibling') } },
			},
		};
		const sibling = (since?: string) => exchange.client(user, 'PHONE', 'sync', { since }, [user]);
		const revoke = () => exchange.client(user, 'PHONE', 'revoke', { deviceId: device }, [user]);
		const outcome = (since?: string, service = exchange) =>
			sync(user, since, service).then(
				() => 'returned batch',
				(error: unknown) => (isMatrixError(error) ? error.code : 'unexpected error'),
			);
		return { user, delivery, sibling, revoke, outcome };
	}

	it('delivers a retried encrypted EDU only to the active sibling after revocation', async () => {
		const { delivery, sibling, revoke, outcome } = await pairedMailboxes();
		await revoke();
		await incoming(delivery);
		await incoming(delivery);
		const batch = await sibling();
		expect(batch.to_device.events).toEqual([envelope(alice, 'sibling')]);
		expect(await db.collection('matrix_device_inbox').countDocuments()).toBe(1);
		expect(await outcome()).toBe('M_INACTIVE_DEVICE');
		expect((await sibling(batch.next_batch)).to_device.events.length).toBe(0);
		await incoming(delivery);
		expect((await sibling()).to_device.events.length).toBe(0);
		expect(await db.collection('matrix_device_inbox').countDocuments({ json: { $exists: true } })).toBe(0);
	});

	it('rejects both in-flight and overlapping syncs when revoked during withheld filtering', async () => {
		const { user, delivery, sibling, revoke, outcome } = await pairedMailboxes();
		const remote = account(alice);
		advertise(remote);
		const { next_batch: since } = await sync(user);
		await incoming(delivery);
		await incoming(advisory(remote.primary.curve, 'valid-advisory', user));
		const queued = await sync(user, since);
		expect(queued.to_device.events.map(({ type }) => type)).toEqual(['m.room.encrypted', 'm.room_key.withheld']);

		const started = Promise.withResolvers<void>();
		const held = Promise.withResolvers<void>();
		const reader = new E2EERepository(db);
		const streams = reader.streams.bind(reader);
		reader.streams = async (...args) => {
			const revisions = await streams(...args);
			started.resolve();
			await held.promise;
			return revisions;
		};
		const service = restart(undefined, reader);
		const original = outcome(since, service);
		let overlapping;
		try {
			expect(await Promise.race([started.promise, original])).toBeUndefined();
			await revoke();
			overlapping = outcome(since, service);
			const batch = await sibling();
			expect(batch.to_device.events).toEqual([envelope(alice, 'sibling')]);
		} finally {
			held.resolve();
		}
		expect(await Promise.all([original, overlapping])).toEqual(['M_INACTIVE_DEVICE', 'M_INACTIVE_DEVICE']);
	});

	it('does not let an unsigned sibling or offline origin block encrypted deliveries after a withheld notice', async () => {
		const remote = account(alice);
		const unsigned = remote.secondary.upload.device_keys;
		advertise(remote, 7, [remote.primary, { published: unsigned }]);
		await append(create, rules(), encryption, member(bob), member(alice));
		await incoming(advisory(remote.primary.curve, 'unsigned'), message('first-key', [bob]));
		const first = await sync(bob);
		expect(first.to_device.events).toEqual([envelope(alice, `${bob}/first-key`)]);
		offline.add('hs1');
		await incoming(advisory(remote.primary.curve, 'offline'), message('second-key', [bob]));
		expect((await sync(bob, first.next_batch)).to_device.events).toEqual([envelope(alice, `${bob}/second-key`)]);
	});

	it('rejects mixed signed and unsigned devices during preflight with a distinct error only for a missing signature', async () => {
		const remote = account(alice);
		const unsigned = remote.secondary.upload.device_keys;
		advertise(remote, 7, [remote.primary, { published: unsigned }]);
		await expect(exchange.revision([bob, alice])).rejects.toMatchObject({ code: 'M_UNSIGNED_DEVICE' });
		const forged = { ...remote.secondary.published.signatures[alice] };
		for (const id of Object.keys(forged)) {
			if (id !== `ed25519:${unsigned.device_id}`) forged[id] = 'A'.repeat(86);
		}
		const invalid = { ...unsigned, signatures: { [alice]: forged } };
		advertise(remote, 7, [remote.primary, { published: invalid }]);
		const rejected = exchange.revision([bob, alice]);
		await expect(rejected).rejects.toThrow();
		await expect(rejected).rejects.not.toMatchObject({ code: 'M_UNSIGNED_DEVICE' });
		expect(sent).toEqual([]);
	});

	it('drops a queued withheld notice after a signing update but still delivers encrypted keys offline', async () => {
		const remote = account(alice);
		advertise(remote);
		await append(create, rules(), encryption, member(bob), member(alice));
		await incoming(advisory(remote.primary.curve, 'before-signing-update'));
		const update = { edu_type: 'm.signing_key_update', content: { user_id: alice, master_key: account(alice).signing.master_key } };
		await incoming(update, message('after-signing-update', [bob]));
		offline.add('hs1');
		expect((await sync(bob)).to_device.events).toEqual([envelope(alice, `${bob}/after-signing-update`)]);
	});

	it('delivers scoped withheld notices without forwarding remote text or accepting unrelated device or room claims', async () => {
		const remote = account(alice);
		advertise(remote);
		await append(create, rules(), encryption, member(bob), member(alice), member(carol, 'invite', alice));
		const type = 'm.room_key.withheld';
		const content = {
			algorithm: encryption.content.algorithm,
			sender_key: remote.primary.curve,
			room_id: room,
			session_id: toUnpaddedBase64(randomBytes(32)),
			code: 'm.unverified',
		} as const;
		const notice = (message_id: string, changes = {}, id = device): BaseEDU => ({
			edu_type: 'm.direct_to_device',
			content: {
				type,
				sender: alice,
				message_id,
				messages: Object.fromEntries(
					[bob, carol].map((target) => [target, { [id]: { ...content, reason: 'sensitive text', ...changes } }]),
				),
			},
		});
		await transactions.processIncomingTransaction({ origin: 'other', pdus: [], edus: [notice('spoof')] });
		await incoming(
			notice('wrong-room', { room_id: '!other:hs1' }),
			notice('wrong-sender', { sender_key: remote.third.curve }),
			notice('wrong-device', { from_device: 'PHONE' }),
			notice('unscoped', { code: 'm.no_olm', session_id: undefined, room_id: undefined }),
			notice('no-olm-with-session', { code: 'm.no_olm' }),
			notice('missing-session', { session_id: undefined }),
			notice('missing-room', { room_id: undefined }),
			notice('malformed', { session_id: 'short' }),
			notice('unknown', { code: 'untrusted text' }),
			notice('unsupported', { algorithm: 'other' }),
			notice('wildcard', {}, '*'),
			notice('unknown-device', {}, 'UNKNOWN'),
			notice('valid'),
			notice('valid'),
		);
		await append(member(carol));
		expect((await sync(carol)).to_device.events).toEqual([]);
		const batch = await sync(bob);
		expect(batch.to_device.events).toEqual([
			{
				sender: alice,
				type,
				content: { ...content, from_device: device },
				received_at: expect.any(Number),
			},
		]);
		await incoming(notice('valid'), message('valid', [bob]));
		const keys = await sync(bob, batch.next_batch);
		expect(keys.to_device.events).toEqual([envelope(alice, `${bob}/valid`)]);
		expect((await sync(bob, keys.next_batch)).to_device.events).toEqual([]);
		await appendTo('!second:hs1' as RoomID, create, rules(), encryption, member(alice), member(bob));
		await incoming(notice('before-leave', { code: 'm.unauthorised' }));
		await append(member(bob, 'leave'));
		expect((await sync(bob)).to_device.events).toEqual([]);
		await append(member(bob));
		expect((await sync(bob)).to_device.events).toEqual([]);
		await incoming(notice('before-revocation'));
		await incoming(
			{
				edu_type: 'm.device_list_update',
				content: { user_id: alice, device_id: device, deleted: true, stream_id: 8, prev_id: [7] },
			},
			message('after-revocation', [bob]),
		);
		expect((await sync(bob)).to_device.events).toEqual([envelope(alice, `${bob}/after-revocation`)]);
	});

	it('routes verification EDUs only between active devices of joined users, with replay-safe control delivery', async () => {
		const user = '@verify:rc1';
		const local = account(user);
		const remote = account(alice);
		const call = untypedAccountRequest.bind(null, user, device);
		await call('upload', local.primary.upload);
		await call('signing', local.signing);
		await exchange.client(user, 'PHONE', 'upload', local.secondary.upload, [user]);
		advertise(remote);
		const type = 'm.key.verification.request';
		const request = { from_device: device, transaction_id: 'pair', timestamp: Date.now(), methods: ['m.sas.v1'] };
		const send = (target: string, id = device) =>
			exchange.client(
				user,
				device,
				'controlSend',
				{ type, txnId: 'pair', messages: { [target]: { [id]: request } } },
				[user],
				authorize(user),
			);
		const edu = (id: string, from = device): BaseEDU => ({
			edu_type: 'm.direct_to_device',
			content: { sender: alice, type, message_id: 'pair', messages: { [user]: { [id]: { ...request, from_device: from } } } },
		});
		await append(create, rules(), encryption, member(user), member(bob), member(alice, 'invite', user));
		await expect(send(alice)).rejects.toThrow();
		await incoming(edu(device));
		await append(member(alice));
		const poll = () => call('controlSync', { peer: alice });
		await transactions.processIncomingTransaction({ origin: 'elsewhere', pdus: [], edus: [edu(device)] });
		await incoming(edu('*'), edu('PHONE'), edu(device, 'STALE'));
		expect((await poll()).events).toEqual([]);
		await expect(send(alice, 'UNKNOWN')).rejects.toThrow();
		await expect(send(outsider)).rejects.toThrow();
		await send(bob);
		expect((await exchange.client(bob, device, 'controlSync', { peer: user }, [bob])).events).toEqual([
			{ sender: user, type, content: request },
		]);
		expect(sent).toEqual([]);
		await send(alice);
		expect(sent[0].edus[0].content.message_id).toBe(sent[0].uri.split('/').at(-1)?.slice(0, 32));
		expect(sent[0].edus).toMatchObject([
			{ edu_type: 'm.direct_to_device', content: { sender: user, type, messages: { [alice]: { WEB: request } } } },
		]);
		await incoming(edu(device), edu(device));
		expect((await sync(user)).to_device.events).toEqual([]);
		const batch = await poll();
		expect(batch.events).toEqual([{ sender: alice, type, content: request }]);
		await call('controlAck', { ids: batch.ids });
		await incoming(edu(device));
		expect((await poll()).events).toEqual([]);
		const continuation = (transaction_id: string): BaseEDU => ({
			edu_type: 'm.direct_to_device',
			content: {
				sender: alice,
				type: 'm.key.verification.done',
				message_id: `done-${transaction_id}`,
				messages: { [user]: { WEB: { transaction_id } } },
			},
		});
		await incoming(continuation('unbound'), continuation('pair'));
		expect((await poll()).events).toEqual([{ sender: alice, type: 'm.key.verification.done', content: { transaction_id: 'pair' } }]);
		advertise(remote, 8, []);
		expect((await poll()).events).toEqual([]);
		await append(member(alice, 'leave'));
		await expect(poll()).rejects.toThrow();
	});

	it('rejects inactive or wildcard local targets before forwarding anything, and discards wildcard inbound shares', async () => {
		const user = '@recipient:rc1';
		const { primary, secondary } = account(user);
		const peers = [user, bob, alice];
		await exchange.client(user, device, 'upload', primary.upload, [user]);
		await exchange.client(user, 'PHONE', 'upload', secondary.upload, [user]);
		await append(create, rules(), encryption, ...peers.map((id) => member(id)));
		const remote = account(alice);
		advertise(remote);
		const addressed = (key: string): Share => ({
			...share('olm'),
			sender_key: 'agreement',
			ciphertext: { [key]: { type: 0, body: 'opaque' } },
		});
		const send = async (target: string) =>
			exchange.client(
				bob,
				device,
				'send',
				{
					type: 'm.room.encrypted',
					txnId: target,
					revision: await exchange.revision(peers),
					messages: {
						[alice]: { WEB: addressed(remote.primary.curve) },
						[user]: { WEB: addressed(primary.curve), [target]: addressed(secondary.curve) },
					},
				},
				peers,
				authorize(bob),
			);
		await expect(send('*')).rejects.toThrow();
		await expect(send('PHONE')).rejects.toThrow();
		await expect(send('UNKNOWN')).rejects.toThrow();
		expect(sent).toEqual([]);
		await incoming({
			edu_type: 'm.direct_to_device',
			content: { type: 'm.room.encrypted', sender: alice, message_id: 'wild', messages: { [user]: { '*': share('broadcast') } } },
		});
		expect((await sync(user)).to_device.events).toEqual([]);
		expect(await exchange.client(user, device, 'revoke', { deviceId: 'PHONE' }, [user])).toEqual({});
		expect(await exchange.status(user, 'PHONE')).toBe('revoked');
		await expect(send('PHONE')).rejects.toThrow();
	});

	it('publishes roomless changes to distinct joined servers and retries a committed deletion with the original stream', async () => {
		const user = '@publisher:rc1';
		const { primary, secondary, signing } = account(user);
		const call = untypedAccountRequest.bind(null, user, device);
		await append(
			create,
			rules(),
			encryption,
			member(user),
			member(alice),
			member('@second:hs1'),
			member('@reader:hs2'),
			member('@gone:hs3'),
			member('@gone:hs3', 'leave'),
			member('@invite:hs4', 'invite', user),
		);
		const start = await exchange.revision([user, bob, alice]);
		expect(start).toMatch(/^[a-f0-9]{64}$/);
		await call('upload', primary.upload);
		expect(sent.map(({ server }) => server).sort()).toEqual(['hs1', 'hs2']);
		await call('signing', signing);
		const single = await exchange.revision([user, bob, alice]);
		expect(single).not.toEqual(start);
		expect(await exchange.revision([alice, bob, user, alice])).toBe(single);
		expect(await exchange.revision([bob, user])).not.toBe(single);
		await exchange.client(user, 'PHONE', 'upload', secondary.upload, [user]);
		sent.length = 0;
		await call('signatures', secondary.approval);
		expect(sent.map(({ server }) => server).sort()).toEqual(['hs1', 'hs2']);
		const both = await exchange.revision([bob, user, alice]);
		expect(both).not.toBe(single);
		const previous = (await exchange.devices(user)).stream_id;
		sent.length = 0;
		offline.add('hs1');
		const revoke = () => call('revoke', { deviceId: 'PHONE' });
		expect(await revoke()).toEqual({});
		expect((await call('devices')).notificationPending).toBe(true);
		expect(sent.map(({ server }) => server).sort()).toEqual(['hs1', 'hs2']);
		expect(await exchange.status(user, 'PHONE')).toBe('revoked');
		await expect(exchange.revision([bob, user, alice])).rejects.toThrow();
		expect(await exchange.cachedRevision([bob, user, alice])).not.toBe(both);
		const removed = (await exchange.devices(user)).stream_id;
		expect(removed).toBeGreaterThan(previous);
		const deletion = {
			edu_type: 'm.device_list_update',
			content: { user_id: user, device_id: 'PHONE', stream_id: removed, prev_id: [previous], deleted: true },
		};
		const initial = [...sent];
		expect(initial[0].edus).toEqual([deletion]);
		sent.length = 0;
		const restarted = restart();
		try {
			await restarted.start(25);
			expect(sent).toEqual([]);
			offline.clear();
			sent.length = 0;
			const retry = Promise.withResolvers<void>();
			onPut = retry.resolve;
			await retry.promise;
		} finally {
			await restarted.stop();
		}
		expect(sent).toEqual(initial.filter(({ server }) => server === 'hs1'));
		expect(await store.pending(user)).toEqual([]);
		expect((await call('devices')).notificationPending).toBe(false);
		await append(member(alice, 'leave'), member('@second:hs1', 'leave'));
		await call('signatures', primary.approval);
		const newer = (await exchange.devices(user)).stream_id;
		expect(newer).toBeGreaterThan(removed);
		sent.length = 0;
		expect(await revoke()).toEqual({});
		expect(sent).toEqual([]);
		expect((await exchange.devices(user)).stream_id).toBe(newer);
	});

	it('returns local revocation while a remote request is still in flight', async () => {
		const user = '@blocked:rc1';
		const { primary, secondary, signing } = account(user);
		await append(create, rules(), encryption, member(user), member(alice));
		await store.upload(user, device, primary.upload);
		await store.signing(user, device, signing);
		await store.upload(user, 'PHONE', secondary.upload);
		await store.signatures(user, device, secondary.approval);
		const blocked = Promise.withResolvers<void>();
		blockedPeer = blocked.promise;
		try {
			await exchange.client(user, device, 'revoke', { deviceId: 'PHONE' }, [user]);
			expect(await exchange.status(user, 'PHONE')).toBe('revoked');
			expect((await store.manage(user)).notificationPending).toBe(true);
		} finally {
			blocked.resolve();
			blockedPeer = undefined;
			await exchange.start();
			await exchange.stop();
		}
		expect((await store.manage(user)).notificationPending).toBe(false);
	});

	it('replays a crash between mutation and notification without publishing the superseded device', async () => {
		const user = '@crash:rc1';
		const { primary, secondary, signing } = account(user);
		await append(create, rules(), encryption, member(user), member(alice));
		await store.upload(user, device, primary.upload);
		await store.signing(user, device, signing);
		await store.upload(user, 'PHONE', secondary.upload);
		await store.signatures(user, device, secondary.approval);
		const stream = await store.revoke(user, 'PHONE', device);
		const restarted = restart();
		try {
			await restarted.start();
		} finally {
			await restarted.stop();
		}
		expect(sent).toHaveLength(1);
		expect(sent[0].edus[0].content).toEqual({ user_id: user, device_id: 'PHONE', stream_id: stream, deleted: true, prev_id: [] });
		expect(sent[0].edus[1].content).toEqual({ user_id: user, master_key: signing.master_key, self_signing_key: signing.self_signing_key });
		expect(await store.pending(user)).toEqual([]);
	});

	const keyRow = () => db.collection('matrix_federation_transactions').findOne({ kind: 'key' });
	const newSender = () => new FederationSenderService(config, requests, new TransactionRepository(db));

	async function roomShare() {
		const sender = `@outbox-${randomUUID()}:rc1`;
		const local = account(sender);
		const remote = account(alice);
		await exchange.client(sender, device, 'upload', local.primary.upload, [sender]);
		advertise(remote);
		const peers = [sender, alice];
		const revision = await exchange.revision(peers);
		const audience = 'a'.repeat(64);
		const scope = { uid: 'rc-user', rid: 'rc-room' };
		const content: Share = {
			'algorithm': 'm.olm.v1.curve25519-aes-sha2',
			'sender_key': local.primary.curve,
			'org.matrix.msgid': randomUUID().replaceAll('-', ''),
			'ciphertext': { [remote.primary.curve]: { type: 0, body: toUnpaddedBase64(randomBytes(256)) } },
		};
		const body = { messages: { [alice]: { WEB: content } }, revision, audience, txnId: 'original', type: 'm.room.encrypted' } as const;
		const worker = newSender();
		const service = restart(worker);
		const send = (payload: MatrixOperations['send']['body'] = body) =>
			service.client(sender, device, 'send', payload, peers, authorize(sender), scope);
		return { service, worker, send, peers, body, remote, grant: { ...scope, sender, deviceId: device, revision, audience } };
	}

	async function unacknowledgedShare() {
		const share = await roomShare();
		share.service.onKeyDelivery(async () => share.peers);
		onPut = () => {
			throw new Error('Dropped response');
		};
		try {
			await share.send();
		} finally {
			await share.worker.stop();
			onPut = undefined;
		}
		expect(sent).toHaveLength(1);
		const pending = await keyRow();
		expect(pending?.grant).toEqual(share.grant);
		expect(pending?.json).toBe(encodeCanonicalJson(sent[0].edus));
		return share;
	}

	it('keeps exact delivery receipts for live devices and reclaims them on retirement without deleting blocked work', async () => {
		const { service, worker, send, peers, grant, body } = await roomShare();
		service.onKeyDelivery(async () => peers);
		const rows = db.collection('matrix_federation_transactions');
		for await (const txnId of ['first', 'second', 'second']) {
			await send({ ...body, txnId });
			await worker.stop();
		}
		expect(sent).toHaveLength(2);
		expect(await rows.countDocuments({ kind: 'key', acknowledged: true })).toBe(2);
		onPut = () => {
			throw new Error('Pending');
		};
		try {
			await send({ ...body, txnId: 'stalled' });
			await worker.stop();
		} finally {
			onPut = undefined;
		}
		const unconfirmed = await rows.findOne({ kind: 'key', acknowledged: { $ne: true } });
		if (!unconfirmed) throw new Error('Expected an unacknowledged transaction');
		expect(unconfirmed.json).toBeString();
		await service.retire(grant.sender, device);
		expect(await rows.countDocuments({ kind: 'key', acknowledged: true })).toBe(0);
		expect(await rows.findOne({ _id: unconfirmed._id })).toMatchObject({ json: unconfirmed.json });
		await expect(send({ ...body, txnId: 'first' })).rejects.toThrow();
	});

	it('uses short wire IDs for new durable shares without shortening transaction receipts', async () => {
		const { service, worker, send, peers } = await roomShare();
		service.onKeyDelivery(async () => peers);
		await send();
		await worker.stop();
		const id = (await keyRow())?.txnId;
		expect(id).toHaveLength(43);
		expect(sent[0].uri.endsWith(`/${id}`)).toBe(true);
		expect(sent[0].edus[0].content.message_id).toBe(id.slice(0, 32));
	});

	it('resumes pre-upgrade durable shares and deduplicates old receipts without changing the original bytes', async () => {
		const { service, worker, send, peers, grant, body } = await roomShare();
		service.onKeyDelivery(async () => peers);
		const { sender } = grant;
		const txnId = createHash('sha256')
			.update(JSON.stringify(['send', sender, device, body.txnId]))
			.digest('base64url');
		const edus = [{ edu_type: 'm.direct_to_device', content: { sender, type: body.type, message_id: txnId, messages: body.messages } }];
		onPut = () => {
			throw new Error('Lost acknowledgement');
		};
		await worker.deliver('hs1', txnId, edus, { key: grant, revision: body.revision, authorize: authorize(sender) });
		await worker.stop();
		onPut = undefined;
		await send();
		await worker.notifyRemoteServerUp('hs1');
		await send();
		await worker.stop();
		expect(sent).toEqual([sent[0], sent[0]]);
		expect(sent[0].edus).toEqual(edus);
		expect((await keyRow())?.acknowledged).toBe(true);
		await expect(send({ ...body, audience: 'b'.repeat(64) })).rejects.toThrow('Conflicting');
	});

	it('uses the original wire ID for a digest-only control retry and accepts long inbound IDs', async () => {
		advertise(account(alice));
		await append(create, rules(), encryption, member(bob), member(alice));
		const messages = { [alice]: { WEB: { transaction_id: 'pair' } } };
		const type = 'm.key.verification.done';
		const txnId = 'legacy-control';
		const id = createHash('sha256')
			.update(JSON.stringify(['control', bob, device, txnId]))
			.digest('base64url');
		const edus = [{ edu_type: 'm.direct_to_device', content: { sender: bob, type, message_id: id, messages } }];
		const revision = await exchange.revision([bob, alice]);
		const digest = createHash('sha256').update(encodeCanonicalJson(edus)).update(revision).digest('base64url');
		const repository = new TransactionRepository(db);
		const route = { origin: config.serverName, destination: 'hs1' };
		await repository.prepare(route);
		const lease = await repository.claim(route, { txnId: id, digest, timestamp: 123 });
		if (!lease) throw new Error('Missing client retry');
		await repository.retry(lease, 0);
		const send = () => exchange.client(bob, device, 'controlSend', { type, messages, txnId }, [bob], authorize(bob));
		await send();
		await send();
		expect(sent).toEqual([{ server: 'hs1', uri: `/_matrix/federation/v1/send/${id}`, edus, timestamp: 123 }]);
		await incoming(message(id, [bob]), message(id, [bob]));
		expect((await sync(bob)).to_device.events).toEqual([envelope(alice, `${bob}/${id}`)]);
	});

	it('requires a registered room-key worker, a bound audience and only strict Olm fields before durable admission', async () => {
		const { service, worker, send, body, peers } = await roomShare();
		try {
			await expect(send()).rejects.toThrow('authorization');
			service.onKeyDelivery(async () => peers);
			await expect(send({ ...body, audience: undefined })).rejects.toThrow();
			const content = body.messages[alice].WEB;
			const messages = { [alice]: { WEB: { ...content, session_key: 'unexpected' } } };
			await expect(send({ ...body, messages })).rejects.toThrow();
			const [key] = Object.keys(content.ciphertext);
			const ciphertext = { [key]: { ...content.ciphertext[key], token: 'unexpected' } };
			await expect(send({ ...body, messages: { [alice]: { WEB: { ...content, ciphertext } } } })).rejects.toThrow();
		} finally {
			await worker.stop();
		}
		expect(await keyRow()).toBeNull();
		expect(sent).toEqual([]);
	});

	it('checks the durable room-key authority again after a remote lookup even on the first attempt', async () => {
		const { service, worker, send, peers } = await roomShare();
		let joined = true;
		service.onKeyDelivery(async () => {
			if (!joined) return false;
			onPost = async () => {
				joined = false;
			};
			return peers;
		});
		await send();
		await worker.stop();
		expect(joined).toBe(false);
		expect(sent).toEqual([]);
		expect((await keyRow())?.json).toBeUndefined();
	});

	it('replays a durable room-key share after an unrelated global cursor advance but not a recipient removal', async () => {
		const { peers, grant, remote } = await unacknowledgedShare();
		const worker = newSender();
		const service = restart(worker);
		service.onKeyDelivery(async () => peers);
		try {
			advertise(remote, 31);
			await worker.notifyRemoteServerUp('hs1');
			expect(sent).toEqual([sent[0], sent[0]]);
			expect((await keyRow())?.acknowledged).toBe(true);
			expect(await service.cachedRevision(peers)).toBe(grant.revision);
			advertise(remote, 32, []);
			expect(await service.revision(peers)).not.toBe(grant.revision);
		} finally {
			await worker.stop();
		}
	});

	it('replays a durable room-key share unchanged after restart and transient outages, then scrubs the grant and ciphertext', async () => {
		const { peers, grant } = await unacknowledgedShare();
		const worker = newSender();
		const service = restart(worker);
		let unavailable = true;
		service.onKeyDelivery(async (binding) => {
			if (unavailable) throw new Error('Room state unavailable');
			return encodeCanonicalJson(binding) === encodeCanonicalJson(grant) ? peers : false;
		});
		await worker.notifyRemoteServerUp('hs1');
		unavailable = false;
		offline.add('hs1');
		await worker.notifyRemoteServerUp('hs1');
		expect(sent).toHaveLength(1);
		expect((await keyRow())?.json).toBe(encodeCanonicalJson(sent[0].edus));
		offline.clear();
		await worker.notifyRemoteServerUp('hs1');
		expect(sent).toEqual([sent[0], sent[0]]);
		const receipt = await keyRow();
		expect(receipt?.acknowledged).toBe(true);
		expect(receipt).not.toHaveProperty('json');
		expect(receipt).not.toHaveProperty('grant');
	});

	it('preserves a pending share if the workspace pauses during the audience lookup', async () => {
		const { peers } = await unacknowledgedShare();
		const worker = newSender();
		const service = restart(worker);
		let enabled = true;
		service.onKeyDelivery(
			async () => {
				enabled = false;
				return false;
			},
			() => enabled,
		);
		await worker.notifyRemoteServerUp('hs1');
		expect((await keyRow())?.json).toBeString();
		expect(sent).toHaveLength(1);
		enabled = true;
		service.onKeyDelivery(
			async () => peers,
			() => enabled,
		);
		await worker.notifyRemoteServerUp('hs1');
		expect(sent).toEqual([sent[0], sent[0]]);
		expect((await keyRow())?.acknowledged).toBe(true);
	});

	for (const change of [
		'logout',
		'sender retirement',
		'recipient removal',
		'recipient replacement',
		'directory expansion',
		'room change',
	]) {
		it(`fences and scrubs an ambiguous durable room-key share after ${change} without waiting for an EDU`, async () => {
			const { peers, grant, remote } = await unacknowledgedShare();
			const worker = newSender();
			const service = restart(worker);
			service.onKeyDelivery(async () => {
				if (change === 'logout') return false;
				return change === 'room change' ? [...peers, carol] : peers;
			});
			if (change === 'sender retirement') await store.retire(grant.sender, device);
			if (change === 'recipient removal') advertise(remote, 7, []);
			if (change === 'recipient replacement') advertise(account(alice));
			if (change === 'directory expansion') advertise(remote, 7, [remote.primary, remote.secondary]);
			await worker.notifyRemoteServerUp('hs1');
			const lane = await db.collection('matrix_federation_destinations').findOne({ origin: 'rc1', destination: 'hs1' });
			expect(lane).toMatchObject({ blocked: 'authorization-revoked', head: 0 });
			const revoked = await keyRow();
			expect(revoked?.digest).toBeString();
			expect(revoked?.acknowledged).not.toBe(true);
			expect(revoked).not.toHaveProperty('json');
			expect(revoked).not.toHaveProperty('grant');
			expect(sent).toHaveLength(1);
		});
	}

	it('holds room traffic behind an unacknowledged share on another worker, even after revocation', async () => {
		const remote = account(alice);
		const peers = [bob, alice];
		advertise(remote);
		await append(create, rules(), encryption, member(bob), member(alice));
		const revision = await exchange.revision(peers);
		const content: Share = {
			...share('olm'),
			sender_key: 'agreement',
			ciphertext: { [remote.primary.curve]: { type: 0, body: 'opaque' } },
		};
		const body = { messages: { [alice]: { WEB: content } }, revision, txnId: 'ambiguous', type: 'm.room.encrypted' } as const;
		const started = Promise.withResolvers<void>();
		const unblock = Promise.withResolvers<void>();
		blockedPeer = unblock.promise;
		onPut = started.resolve;
		const first = exchange.client(bob, device, 'send', body, peers, authorize(bob));
		const worker = new FederationSenderService(config, requests, new TransactionRepository(db));
		try {
			await started.promise;
			await worker.sendPDU('hs1', { room_id: room, type: 'm.room.encrypted' } as Pdu);
			await worker.sendEDU('hs1', { edu_type: 'm.typing', content: { room_id: room } });
			await worker.stop();
			expect(new Set(sent.map(({ uri }) => uri)).size).toBe(1);
		} finally {
			onPut = undefined;
			advertise(remote, 7, []);
			unblock.reject(new Error('Lost acknowledgement'));
			blockedPeer = undefined;
			await expect(first).rejects.toThrow('Stale Matrix device revision');
		}
		await expect(restart().client(bob, device, 'send', body, peers, authorize(bob))).rejects.toThrow();
		await worker.notifyRemoteServerUp('hs1');
		const lane = await db.collection('matrix_federation_destinations').findOne({ origin: 'rc1', destination: 'hs1' });
		expect(lane).toMatchObject({ blocked: 'requires-client-retry', head: 0, tail: 3 });
		expect(sent).toHaveLength(1);
	});

	it('retries an eligible share in the live request and rejects conflicting reuse without a false acknowledgement', async () => {
		const remote = account(alice);
		const peers = [bob, alice];
		advertise(remote);
		await append(create, rules(), encryption, member(bob), member(alice));
		const revision = await exchange.revision(peers);
		const content: Share = {
			...share('olm'),
			sender_key: 'agreement',
			ciphertext: { [remote.primary.curve]: { type: 0, body: 'opaque' } },
		};
		const body = { messages: { [alice]: { WEB: content } }, revision, txnId: 'lost-once', type: 'm.room.encrypted' } as const;
		onPut = () => {
			onPut = undefined;
			throw new Error('Lost acknowledgement');
		};
		await exchange.client(bob, device, 'send', body, peers, authorize(bob));
		expect(sent).toEqual([sent[0], sent[0]]);
		expect(sent[0].edus[0].content.message_id).toHaveLength(32);
		const worker = restart();
		await worker.client(bob, device, 'send', body, peers, authorize(bob));
		content.ciphertext[remote.primary.curve].body = 'different';
		await expect(worker.client(bob, device, 'send', body, peers, authorize(bob))).rejects.toThrow('Conflicting');
		expect(sent).toHaveLength(2);
	});

	it('requires the live room grant on each attempt and binds the transaction to its original audience epoch', async () => {
		const remote = account(alice);
		const peers = [bob, alice];
		advertise(remote);
		await append(create, rules(), encryption, member(bob), member(alice));
		const revision = await exchange.revision(peers);
		const content: Share = {
			...share('olm'),
			sender_key: 'agreement',
			ciphertext: { [remote.primary.curve]: { type: 0, body: 'opaque' } },
		};
		const body = {
			messages: { [alice]: { WEB: content } },
			revision,
			audience: 'a'.repeat(64),
			txnId: 'epoch',
			type: 'm.room.encrypted',
		} as const;
		await expect(exchange.client(bob, device, 'send', body, peers)).rejects.toMatchObject({
			code: 'M_FORBIDDEN',
			message: 'Missing Matrix delivery authorization',
		});
		expect(sent).toEqual([]);
		const grant = async () => {
			if (!heads.has(room)) throw new TypeError('Lost room grant');
			await authorize(bob)();
		};
		onPut = () => {
			heads.delete(room);
			throw new Error('Dropped response');
		};
		await expect(exchange.client(bob, device, 'send', body, peers, grant)).rejects.toThrow('Lost room grant');
		onPut = undefined;
		const changed = { ...body, audience: 'b'.repeat(64) };
		await expect(restart().client(bob, device, 'send', changed, peers, authorize(bob))).rejects.toThrow('Conflicting');
		const pending = await db.collection('matrix_federation_transactions').findOne({ kind: 'client' });
		expect(pending?.digest).toBeString();
		expect(JSON.stringify(pending).includes('opaque')).toBe(false);
		expect(sent).toHaveLength(1);
	});

	it('holds verification and device notices behind an ambiguous share until the original caller resumes', async () => {
		const remote = account(alice);
		const peers = [bob, alice];
		advertise(remote);
		await append(create, rules(), encryption, member(bob), member(alice));
		const revision = await exchange.revision(peers);
		const content: Share = {
			...share('olm'),
			sender_key: 'agreement',
			ciphertext: { [remote.primary.curve]: { type: 0, body: 'opaque' } },
		};
		const body = { messages: { [alice]: { WEB: content } }, revision, txnId: 'mixed', type: 'm.room.encrypted' } as const;
		onPut = () => offline.add('hs1');
		await expect(exchange.client(bob, device, 'send', body, peers, authorize(bob))).rejects.toThrow('Unreachable');
		onPut = undefined;
		offline.clear();
		const worker = restart();
		const verify = () =>
			worker.client(
				bob,
				device,
				'controlSend',
				{
					type: 'm.key.verification.done',
					txnId: 'complete',
					messages: { [alice]: { WEB: { transaction_id: 'pair' } } },
				},
				[bob],
				authorize(bob),
			);
		await expect(verify()).rejects.toThrow('blocked');
		const user = '@mixed:rc1';
		await append(member(user));
		await worker.client(user, device, 'upload', account(user).primary.upload, [user]);
		expect(await store.pending(user)).toHaveLength(1);
		expect(sent).toHaveLength(1);
		await worker.client(bob, device, 'send', body, peers, authorize(bob));
		await worker.start();
		await worker.stop();
		await verify();
		expect(sent).toHaveLength(4);
		expect(sent[1]).toEqual(sent[0]);
		expect(sent[2].edus[0].edu_type).toBe('m.device_list_update');
		expect(sent[3].edus[0].content).toMatchObject({ type: 'm.key.verification.done' });
		expect(await store.pending(user)).toEqual([]);
	});

	it('never replays a verification to a peer who left while the acknowledgement was missing', async () => {
		advertise(account(alice));
		await append(create, rules(), encryption, member(bob), member(alice));
		const body: MatrixOperations['controlSend']['body'] = {
			type: 'm.key.verification.done',
			txnId: 'leave',
			messages: { [alice]: { WEB: { transaction_id: 'pair' } } },
		};
		const written = Promise.withResolvers<void>();
		const response = Promise.withResolvers<void>();
		blockedPeer = response.promise;
		onPut = written.resolve;
		const verification = exchange.client(bob, device, 'controlSend', body, [bob], authorize(bob));
		try {
			await written.promise;
			await append(member(alice, 'leave'));
		} finally {
			onPut = undefined;
			response.reject(new Error('Lost acknowledgement'));
			blockedPeer = undefined;
		}
		await expect(verification).rejects.toThrow('joined Matrix peer');
		await expect(restart().client(bob, device, 'controlSend', body, [bob], authorize(bob))).rejects.toThrow();
		expect(sent).toHaveLength(1);
	});

	it('checks fresh keys before every share retry even without an EDU, including after a worker restart', async () => {
		const remote = account(alice);
		const peers = [bob, alice];
		advertise(remote, 41, [remote.primary, remote.secondary]);
		const revision = await exchange.revision(peers);
		const recipient = remote.primary.curve;
		const packet = { type: 0, body: 'opaque' } as const;
		const content = { ...share('olm'), sender_key: 'agreement', ciphertext: { [recipient]: packet } };
		const send = (sdk: E2EEService, epoch = revision, target = device, payload: Share = content) =>
			sdk.client(
				bob,
				device,
				'send',
				{ revision: epoch, type: 'm.room.encrypted', txnId: 'original', messages: { [alice]: { [target]: payload } } },
				peers,
				authorize(bob),
			);
		await expect(send(exchange, '')).rejects.toThrow();
		await expect(send(exchange, revision, '*')).rejects.toThrow();
		await expect(send(exchange, revision, 'PHONE')).rejects.toThrow();
		await expect(send(exchange, revision, device, { ...content, sender_key: 'different' })).rejects.toThrow();
		await expect(send(exchange, revision, device, { ...content, ciphertext: { [recipient]: packet, other: packet } })).rejects.toThrow();
		expect(sent).toEqual([]);
		onPut = () => offline.add('hs1');
		await expect(send(exchange)).rejects.toThrow('Unreachable peer');
		onPut = undefined;
		offline.clear();
		const worker = restart();
		await send(worker);
		expect(sent).toEqual([sent[0], sent[0]]);
		advertise(remote, 41, [remote.secondary]);
		await expect(send(worker)).rejects.toThrow();
		const latest = await worker.revision(peers);
		expect(latest).not.toBe(revision);
		await expect(send(exchange, latest)).rejects.toThrow();
		const phone = { ...content, ciphertext: { [remote.secondary.curve]: packet } };
		await expect(send(exchange, revision, 'PHONE', phone)).rejects.toThrow();
		offline.add('hs1');
		await expect(send(worker, latest, 'PHONE', phone)).rejects.toThrow();
		expect(await exchange.cachedRevision(peers)).toBe(latest);
		expect(sent).toHaveLength(2);
	});

	it('rejects split views, bad owners and forged chain signatures before accepting queried keys', async () => {
		const remote = account(alice);
		const replacement = account(alice);
		const peers = [bob, alice];
		const query = () => exchange.client(bob, device, 'query', { device_keys: { [alice]: [] } }, peers);
		const current = advertise(remote);
		const first = await exchange.revision(peers);
		const keys = remote.primary.published;
		snapshot.devices = [{ device_id: device, keys: { ...keys, unsigned: { device_display_name: 'old' } } }];
		remoteDirectory = { ...current, device_keys: { [alice]: { WEB: { ...keys, unsigned: { device_display_name: 'new' } } } } };
		expect(await exchange.revision(peers)).toBe(first);
		expect(await query()).toMatchObject({ device_keys: { [alice]: { WEB: keys } } });
		for await (const invalid of [
			{ device_keys: { [alice]: {} } },
			{ device_keys: { [alice]: { WEB: replacement.primary.published } } },
			{ device_keys: { [alice]: { WEB: keys, PHONE: remote.secondary.published } } },
			{ master_keys: { [alice]: replacement.signing.master_key } },
			{ self_signing_keys: { [alice]: replacement.signing.self_signing_key } },
		]) {
			remoteDirectory = { ...current, ...invalid };
			await expect(query()).rejects.toMatchObject({ code: 'M_INVALID_REMOTE_RESPONSE' });
		}
		for await (const broken of [
			{ ...keys, user_id: bob },
			{ ...keys, device_id: 'PHONE' },
			{ ...keys, keys: replacement.primary.published.keys },
			{ ...keys, signatures: replacement.primary.published.signatures },
		]) {
			snapshot.devices = [{ device_id: device, keys: broken }];
			remoteDirectory = { ...current, device_keys: { [alice]: { WEB: broken } } };
			await expect(query()).rejects.toThrow();
		}
		const unsigned = remote.primary.upload.device_keys;
		snapshot.devices = [{ device_id: device, keys: unsigned }];
		remoteDirectory = { ...current, device_keys: { [alice]: { WEB: unsigned } } };
		await expect(query()).rejects.toMatchObject({ code: 'M_UNSIGNED_DEVICE' });
		advertise(remote);
		snapshot.self_signing_key = replacement.signing.self_signing_key;
		remoteDirectory = { ...current, self_signing_keys: { [alice]: replacement.signing.self_signing_key } };
		await expect(query()).rejects.toThrow();
		advertise(remote);
		snapshot.user_id = bob;
		await expect(query()).rejects.toThrow();
		advertise(remote, 7, [remote.primary, remote.primary]);
		await expect(query()).rejects.toThrow();
		advertise(remote, 6);
		await expect(query()).rejects.toThrow();
		advertise(replacement);
		expect(await exchange.revision(peers)).not.toBe(first);
	});

	it('distinguishes a replaced identity with the same device keys and no new stream or notification', async () => {
		const remote = account(alice);
		const peers = [bob, alice];
		advertise(remote);
		const before = await exchange.revision(peers);
		const reset = remote.primary.reset();
		const { device_keys } = remote.primary.upload;
		const signed = reset.signatures[alice][device];
		const signatures = { [alice]: { ...device_keys.signatures[alice], ...signed.signatures[alice] } };
		const primary = { published: { ...remote.primary.published, signatures } };
		advertise({ primary, signing: reset.signing });
		const after = await exchange.revision(peers);
		expect(after).not.toBe(before);
		expect(await exchange.cachedRevision(peers)).toBe(after);
	});

	it('rejects an active sender revoked on a second node while waiting for the remote query', async () => {
		const sender = '@sender:rc1';
		const { primary, secondary, signing } = account(sender);
		await store.upload(sender, device, primary.upload);
		await store.signing(sender, device, signing);
		await store.upload(sender, 'PHONE', secondary.upload);
		await store.signatures(sender, device, secondary.approval);
		const peers = [sender, alice];
		const remote = account(alice);
		advertise(remote);
		const revision = await exchange.revision(peers);
		const worker = restart();
		onPost = async () => {
			await worker.client(sender, 'PHONE', 'revoke', { deviceId: device }, [sender]);
		};
		const content: Share = {
			...share('olm'),
			sender_key: primary.curve,
			ciphertext: { [remote.primary.curve]: { type: 0, body: 'opaque' } },
		};
		const body = { messages: { [alice]: { WEB: content } }, revision, txnId: 'stale-actor', type: 'm.room.encrypted' } as const;
		await expect(exchange.client(sender, device, 'send', body, peers, authorize(sender))).rejects.toThrow();
		expect(await exchange.status(sender, device)).toBe('revoked');
		expect(sent).toEqual([]);
	});

	it('reports a sanitized temporary outage on a fresh directory read and checks again after recovery', async () => {
		const previous = await exchange.revision(group);
		for await (const status of [408, 425, 429, 502, 503, 504]) {
			onPost = async () => {
				throw requestFailure(status);
			};
			const failure: unknown = await exchange.revision(group).catch((error: unknown) => error);
			expect(failure).toBeInstanceOf(Error);
			expect(failure).toMatchObject(unavailable);
			expect(JSON.stringify(failure)).toBe(JSON.stringify({ code: unavailable.code }));
			expect(failure).not.toHaveProperty('cause');
		}
		onPost = undefined;
		for await (const code of ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN']) {
			onGet = async () => {
				throw requestFailure(undefined, code);
			};
			await expect(exchange.client(bob, device, 'query', { device_keys: { [alice]: [] } }, group)).rejects.toMatchObject(unavailable);
		}
		onGet = undefined;
		advertise(account(alice), 8);
		expect(await exchange.revision(group)).not.toBe(previous);
	});

	it('resumes a backed-off destination once after directory recovery without skipping its head or retrying a throttled peer', async () => {
		const worker = newSender();
		const service = restart(worker);
		const typing = { edu_type: 'm.typing', content: { room_id: room } };
		const delivered = Promise.withResolvers<void>();
		try {
			offline.add('hs1');
			await worker.sendEDU('hs1', typing);
			await worker.stop();
			const [head] = sent;
			expect(head.edus).toEqual([typing]);
			offline.clear();
			onPost = async () => {
				throw requestFailure(429);
			};
			await expect(service.revision(group)).rejects.toMatchObject(unavailable);
			onPost = undefined;
			await service.revision(group);
			onPost = async () => {
				throw requestFailure(502);
			};
			await expect(service.revision(group)).rejects.toMatchObject(unavailable);
			onPost = undefined;
			onGet = async () => {
				throw requestFailure(403);
			};
			await expect(service.revision(group)).rejects.toBeInstanceOf(FederationRequestError);
			expect(sent).toEqual([head]);
			onGet = undefined;
			onPut = delivered.resolve;
			await Promise.all([service.revision(group), service.revision(group)]);
			await delivered.promise;
			await worker.stop();
			expect(sent).toEqual([head, head]);
		} finally {
			await worker.stop();
		}
	});

	it('classifies a refused connection through the signed federation transport', async () => {
		const listener = createServer();
		listener.listen(0, '127.0.0.1');
		await once(listener, 'listening');
		const address = listener.address();
		const closed = once(listener, 'close');
		listener.close();
		await closed;
		if (!address || typeof address === 'string') throw new Error('Expected loopback socket');
		const signing = Object.assign(new ConfigService(), {
			getConfig: () => config.serverName,
			getSigningKeyBase64: async () => toUnpaddedBase64(nacl.sign.keyPair().secretKey),
			getSigningKeyId: async () => 'ed25519:1',
		});
		const transport = new FederationRequestService(signing);
		const state = new StateService(graph, events, config);
		const sender = new FederationSenderService(config, transport, new TransactionRepository(db));
		const worker = new E2EEService(config, transport, state, events, store, sender);
		await expect(worker.revision([bob, `@remote:127.0.0.1:${address.port}`])).rejects.toMatchObject(unavailable);
	});

	it('bounds an unresponsive directory read and aborts the request without dispatch', async () => {
		let aborted = false;
		onGet = (signal) => {
			if (!signal) throw new Error('Unbounded directory request');
			const { promise, reject } = Promise.withResolvers<void>();
			signal.addEventListener('abort', () => {
				aborted = true;
				reject(signal.reason);
			});
			return promise;
		};
		await expect(exchange.revision(group)).rejects.toMatchObject(unavailable);
		expect(aborted).toBe(true);
		expect(sent).toEqual([]);
	});

	it('keeps denials, malformed replies, TLS failures and unknown failures definitive during directory reads', async () => {
		for await (const failure of [
			...[400, 401, 403, 404, 409, 500, 501].map((status) => requestFailure(status)),
			requestFailure(undefined),
			requestFailure(undefined, 'CERT_HAS_EXPIRED'),
			new Error('connect ECONNREFUSED'),
			Object.assign(new Error('Bad request'), { response: { status: 503 } }),
			new SyntaxError('Not JSON'),
			new TypeError('Invalid Matrix device request'),
		]) {
			onPost = async () => {
				throw failure;
			};
			await expect(exchange.revision(group)).rejects.toBe(failure);
		}
		onPost = undefined;
		remoteDirectory = { failures: { hs1: { status: 503 } } };
		await expect(exchange.revision(group)).rejects.toThrow('Incomplete Matrix key response');
	});

	it('rejects a malformed key query before an unavailable device endpoint can mask it', async () => {
		remoteDirectory = { device_keys: { [alice]: null } };
		onGet = async () => {
			throw requestFailure(503);
		};
		await expect(exchange.revision(group)).rejects.toThrow('Incomplete Matrix key response');
		expect(fetches).toEqual([]);
	});

	it('does not mask a concurrent denial with a temporary outage at another origin', async () => {
		const denied = requestFailure(403);
		onPost = async (server) => {
			throw server === 'hs1' ? requestFailure(502) : denied;
		};
		await expect(exchange.revision([...group, '@zoe:hs2'])).rejects.toBe(denied);
	});

	it('does not repeat or mark a one-time claim as a temporary directory read', async () => {
		const failure = requestFailure(503);
		let claims = 0;
		onPost = async () => {
			claims++;
			throw failure;
		};
		const body = { one_time_keys: { [alice]: { WEB: 'signed_curve25519' } } } as const;
		await expect(exchange.client(bob, device, 'claim', body, group)).rejects.toBe(failure);
		expect(claims).toBe(1);
	});

	it('keeps a send and its transactional reply authorized across unrelated global cursor advances only', async () => {
		const { service, worker, send, peers, grant, remote } = await roomShare();
		service.onKeyDelivery(async () => peers);
		const commit = (members: string[]) =>
			client.withSession((session) =>
				session.withTransaction(() => service.fenceSend(session, grant.sender, device, members, grant.revision)),
			);
		advertise(remote, 12);
		await send();
		await worker.stop();
		expect(sent).toHaveLength(1);
		advertise(remote, 19);
		expect(await restart().revision(peers)).toBe(grant.revision);
		await commit(peers);
		await expect(commit([...peers, carol])).rejects.toThrow('Stale Matrix device revision');
		advertise(remote, 18);
		await expect(service.revision(peers)).rejects.toThrow('stale Matrix key response');
		advertise(remote, 20, []);
		await expect(send()).rejects.toThrow('Stale Matrix device revision');
		await expect(commit(peers)).rejects.toThrow('Stale Matrix device revision');
		expect(sent).toHaveLength(1);
	});

	it('preserves the user revision across overlapping reads of the same signed snapshot at a newer global cursor', async () => {
		const remote = account(alice);
		advertise(remote);
		const original = await exchange.revision(group);
		const worker = restart();
		advertise(remote, 19);
		onPost = async () => {
			onPost = undefined;
			expect(await worker.revision(group)).toBe(original);
		};
		expect(await exchange.revision(group)).toBe(original);
		expect((await store.streams(group))[alice]).toMatchObject({ remote: 19, stream: 1 });
		advertise(remote, 18, []);
		await expect(worker.revision(group)).rejects.toThrow('stale Matrix key response');
		expect(await exchange.cachedRevision(group)).toBe(original);
	});

	it('accepts a newer global cursor after a competing worker advanced only the same signed snapshot', async () => {
		const remote = account(alice);
		advertise(remote);
		const original = await exchange.revision(group);
		const worker = restart();
		onPost = async () => {
			onPost = undefined;
			advertise(remote, 11);
			await worker.revision(group);
			advertise(remote, 12);
		};
		expect(await exchange.revision(group)).toBe(original);
		expect((await store.streams(group))[alice]).toMatchObject({ remote: 12, stream: 1 });
	});

	function overtakeRead(remote: RemoteAccount, active = [remote.primary]) {
		const worker = restart();
		onPost = async () => {
			onPost = undefined;
			advertise(remote, 20, active);
			await worker.revision(group);
			advertise(remote, 7);
		};
	}

	it('reports a directory conflict with the checked revision only for an in-flight forward cursor advance', async () => {
		const remote = account(alice);
		advertise(remote);
		const original = await exchange.revision(group);
		overtakeRead(remote);
		fetches.length = 0;
		await expect(exchange.revision(group)).rejects.toMatchObject({
			code: 'M_MATRIX_DIRECTORY_CONFLICT',
			message: 'Invalid or stale Matrix key response',
			revision: original,
		});
		expect(fetches).toHaveLength(2);
		expect(await exchange.cachedRevision(group)).toBe(original);
	});

	async function expectStaleDirectory(read: Promise<unknown>) {
		await expect(read).rejects.toThrow('Invalid or stale Matrix key response');
		await expect(read).rejects.not.toHaveProperty('code');
		await expect(read).rejects.not.toHaveProperty('revision');
	}

	it('rejects a cursor already stale at the start of a read without reporting a directory conflict', async () => {
		const remote = account(alice);
		advertise(remote, 20);
		await exchange.revision(group);
		advertise(remote, 7);
		await expectStaleDirectory(exchange.revision(group));
	});

	it('rejects an in-flight device removal without reporting a directory conflict', async () => {
		const remote = account(alice);
		advertise(remote);
		const original = await exchange.revision(group);
		overtakeRead(remote, []);
		await expectStaleDirectory(exchange.revision(group));
		expect(await exchange.cachedRevision(group)).not.toBe(original);
	});

	it('does not expose a directory conflict from a device query', async () => {
		const remote = account(alice);
		advertise(remote);
		await exchange.revision(group);
		overtakeRead(remote);
		await expectStaleDirectory(exchange.client(bob, device, 'query', { device_keys: { [alice]: [] } }, group));
	});

	it('rejects a send without admitting a share or exposing a directory conflict', async () => {
		const { service, worker, send, peers, remote } = await roomShare();
		service.onKeyDelivery(async () => peers);
		overtakeRead(remote);
		try {
			await expectStaleDirectory(send());
		} finally {
			await worker.stop();
		}
		expect(await keyRow()).toBeNull();
		expect(sent).toEqual([]);
	});

	it('does not accept a directory conflict supplied by a peer', async () => {
		const revision = await exchange.revision(group);
		onPost = async () => {
			throw Object.assign(new Error('Invalid or stale Matrix key response'), { code: 'M_MATRIX_DIRECTORY_CONFLICT', revision });
		};
		await expectStaleDirectory(exchange.revision(group));
	});

	async function concurrentConfirmation(onRecheck?: (remote: ReturnType<typeof account>) => void) {
		await append(create, rules(), encryption, ...group.map((id) => member(id)));
		const remote = account(alice);
		advertise(remote);
		await exchange.revision(group);
		advertise(remote, 8, [remote.primary, remote.secondary]);
		await incoming({
			edu_type: 'm.device_list_update',
			content: { user_id: alice, device_id: 'PHONE', stream_id: 8, prev_id: [7] },
		});
		const worker = restart();
		const lookup = (service: E2EEService, user: string) => service.client(user, device, 'query', { device_keys: { [alice]: [] } }, [user]);
		onPost = async () => {
			onPost = undefined;
			const first = await lookup(worker, carol);
			expect(first.device_keys[alice]).toEqual({ WEB: remote.primary.published, PHONE: remote.secondary.published });
			if (onRecheck) {
				onPost = async () => {
					onPost = undefined;
					onRecheck(remote);
				};
			}
		};
		return { remote, query: () => lookup(exchange, bob) };
	}

	it('confirms the same notified device list for two concurrent account queries', async () => {
		const { remote, query } = await concurrentConfirmation();
		const revision = (await store.streams([alice]))[alice].stream;
		const result = await query();
		expect(result.device_keys[alice]).toEqual({ WEB: remote.primary.published, PHONE: remote.secondary.published });
		expect((await store.streams([alice]))[alice].stream).toBe(revision);
	});

	it('rejects a removal during revalidation of the same notified device list', async () => {
		const { remote, query } = await concurrentConfirmation((current) => advertise(current, 8));
		await expectStaleDirectory(query());
		expect(snapshot.devices).toHaveLength(1);
		expect((await query()).device_keys[alice]).toEqual({ WEB: remote.primary.published });
	});

	it('converges overlapping directory reads of the same advanced remote stream on separate workers', async () => {
		const remote = account(alice);
		advertise(remote);
		const original = await exchange.revision(group);
		advertise(remote, 8, [remote.primary, remote.secondary]);
		const worker = restart();
		const started = Promise.withResolvers<void>();
		const held = Promise.withResolvers<void>();
		onPost = async () => {
			onPost = undefined;
			started.resolve();
			await held.promise;
		};
		const pending = exchange.revision(group);
		await started.promise;
		const current = await worker.revision(group).finally(held.resolve);
		expect(current).not.toBe(original);
		expect(await pending).toBe(current);
		expect(await exchange.cachedRevision(group)).toBe(current);
	});

	it('rejects a silent removal during conflict revalidation instead of returning the winning snapshot', async () => {
		const remote = account(alice);
		advertise(remote);
		await exchange.revision(group);
		advertise(remote, 8);
		const worker = restart();
		onPost = async () => {
			onPost = undefined;
			await worker.revision(group);
			onPost = async () => {
				advertise(remote, 8, []);
			};
		};
		await expect(exchange.revision(group)).rejects.toThrow('stale Matrix key response');
		onPost = undefined;
		const winner = await exchange.cachedRevision(group);
		expect(await exchange.revision(group)).not.toBe(winner);
	});

	it('never joins a directory read that started before the caller observed a silent removal', async () => {
		const remote = account(alice);
		advertise(remote);
		const original = await exchange.revision(group);
		const held = Promise.withResolvers<void>();
		const started = Promise.withResolvers<void>();
		onPost = async () => {
			onPost = undefined;
			started.resolve();
			await held.promise;
		};
		const pending = exchange.revision(group);
		try {
			await started.promise;
			advertise(remote, 7, []);
			expect(await exchange.revision(group)).not.toBe(original);
		} finally {
			held.resolve();
			await expect(pending).rejects.toThrow('stale Matrix key response');
		}
	});

	it('fences local commit against device changes without contacting peers inside the transaction', async () => {
		advertise(account(alice));
		const revision = await exchange.revision(group);
		const calls = fetches.length;
		const commit = (id: string, expected: string) =>
			client.withSession((session) => session.withTransaction(() => exchange.fenceSend(session, bob, id, group, expected)));
		await commit(device, revision);
		await expect(commit('NOT-A-DEVICE', revision)).rejects.toMatchObject({ code: 'M_INACTIVE_DEVICE' });
		await expect(client.withSession((session) => exchange.fenceSend(session, outsider, device, group, revision))).rejects.toMatchObject({
			code: 'M_INVALID_SENDER',
		});
		await store.changed(alice, 8, [7]);
		await expect(commit(device, revision)).rejects.toMatchObject({ code: 'M_STALE_REVISION', message: 'Stale Matrix device revision' });
		expect(fetches).toHaveLength(calls);
	});

	it('blocks dispatch and partial local delivery when a second worker invalidates an in-flight remote lookup', async () => {
		const remote = account(alice);
		advertise(remote);
		const revision = await exchange.revision(group);
		const worker = new E2EERepository(db);
		onPost = async () => {
			await worker.changed(alice, 8, [7]);
		};
		const address = (key: string): Share => ({
			...share('olm'),
			sender_key: 'agreement',
			ciphertext: { [key]: { type: 0, body: 'opaque' } },
		});
		const messages = { [carol]: { WEB: address('agreement') }, [alice]: { WEB: address(remote.primary.curve) } };
		const body = { messages, revision, txnId: 'racing', type: 'm.room.encrypted' } as const;
		await expect(exchange.client(bob, device, 'send', body, group, authorize(bob))).rejects.toThrow();
		expect(sent).toEqual([]);
		expect((await sync(carol)).to_device.events).toEqual([]);
	});

	it('does not contact an offline origin while receiving and reading an encrypted share', async () => {
		await append(create, rules(), encryption, member(alice), member(bob));
		offline.add('hs1');
		await incoming(message('offline', [bob]));
		const peers = [alice, bob];
		await exchange.cachedRevision(peers);
		expect((await sync(bob)).to_device.events).toEqual([envelope(alice, `${bob}/offline`)]);
		expect(fetches).toEqual([]);
	});

	it('resynchronizes remote gaps, refuses stale snapshots and ignores duplicate and out-of-order EDUs', async () => {
		const remote = '@gap:hs1';
		const peers = [bob, remote];
		await append(create, rules(), encryption, member(remote), member(bob));
		const revision = () => exchange.revision(peers);
		const update = (stream_id: number, prev_id: number[]) =>
			incoming({ edu_type: 'm.device_list_update', content: { user_id: remote, device_id: 'PHONE', stream_id, prev_id } });
		snapshot = { user_id: remote, stream_id: 1, devices: [] };
		const start = await revision();
		await update(3, []);
		offline.add('hs1');
		await expect(revision()).rejects.toThrow();
		offline.clear();
		snapshot = { user_id: remote, stream_id: 2, devices: [] };
		await expect(revision()).rejects.toThrow();
		snapshot = { user_id: remote, stream_id: 4, devices: [] };
		const synced = await revision();
		expect(synced).not.toBe(start);
		expect(fetches.at(-1)?.server).toBe('hs1');
		expect(decodeURIComponent(fetches[fetches.length - 1].uri)).toBe(`/_matrix/federation/v1/user/devices/${remote}`);
		await update(4, [3]);
		await update(2, [1]);
		expect(await revision()).toBe(synced);
		await update(8, [4]);
		await expect(revision()).rejects.toThrow();
		snapshot.stream_id = 8;
		const next = await revision();
		expect(next).not.toBe(synced);
		await update(10, [9]);
		const query = () => exchange.client(bob, device, 'query', { device_keys: { [remote]: [] } }, peers);
		await expect(query()).rejects.toThrow();
		snapshot = { user_id: remote, stream_id: 11, devices: [] };
		await query();
		expect(await revision()).not.toBe(next);
		const signing = { edu_type: 'm.signing_key_update', content: { user_id: remote, master_key: account(remote).signing.master_key } };
		const before = await revision();
		await transactions.processIncomingTransaction({ origin: 'elsewhere', pdus: [], edus: [signing] });
		expect(await revision()).toBe(before);
		await incoming(signing);
		const signed = await revision();
		expect(signed).not.toBe(before);
		await incoming(signing);
		expect(await revision()).toBe(signed);
		onPost = async () => {
			await update(12, [11]);
		};
		await expect(query()).rejects.toThrow('stale Matrix key response');
	});

	it('delivers once to each joined local device and tracks the remote sender across a retried transaction', async () => {
		await append(create, rules(), encryption, ...group.map((id) => member(id)));
		const update = { edu_type: 'm.device_list_update', content: { user_id: alice, stream_id: 7 } };
		const before = await sync(bob);
		const delivery = message('one', [bob, carol, outsider]);
		await incoming(update, delivery);
		await incoming(update, delivery);
		for await (const id of [bob, carol]) {
			const batch = await sync(id, id === bob ? before.next_batch : undefined);
			expect(batch.to_device.events).toEqual([envelope(alice, `${id}/one`)]);
			expect(batch.device_lists.changed).toContain(alice);
			await incoming(update, delivery);
			const acknowledged = await sync(id, batch.next_batch);
			expect(acknowledged.to_device.events).toEqual([]);
			expect(acknowledged.device_lists.changed).not.toContain(alice);
		}
		expect((await sync(outsider)).to_device.events).toEqual([]);
	});

	it('does not deliver to historical members or from a departed sender, even after rejoin', async () => {
		await append(create, rules(), encryption, ...group.map((id) => member(id)), member(carol, 'leave'));
		await incoming(message('after-leave', [bob, carol]));
		await append(member(carol), member(alice, 'ban', bob));
		await incoming(message('after-ban', [bob, carol]));
		await append(member(alice));
		expect((await sync(bob)).to_device.events).toEqual([envelope(alice, `${bob}/after-leave`)]);
		expect((await sync(carol)).to_device.events).toEqual([]);
	});

	it('rejects clear, public, restricted and non-Megolm state and mismatched transaction origins', async () => {
		await append(create, rules(), member(alice), member(bob));
		await incoming(message('clear', [bob]));
		await append({ ...encryption, content: { algorithm: 'unsupported' } });
		await incoming(message('unsupported', [bob]));
		await append(encryption, rules('public'));
		await incoming(message('public', [bob]));
		await append(rules('restricted'));
		await incoming(message('restricted', [bob]));
		await append(rules());
		await transactions.processIncomingTransaction({ origin: 'elsewhere', pdus: [], edus: [message('wrong-origin', [bob])] });
		expect((await sync(bob)).to_device.events).toEqual([]);
	});

	it('buffers only the inviter’s early key for a recent encrypted, invite-only outlier until the joined scope permits sync', async () => {
		async function invite(id: string, stripped: object[], origin_server_ts = Date.now(), direct = false) {
			const invitation = {
				...member(bob, 'invite', alice),
				content: { membership: 'invite', is_direct: direct },
				room_id: room,
				origin_server_ts,
				unsigned: { invite_room_state: stripped },
			} as Pdu;
			await events.insertOutlierEvent(room, `$${id}` as EventID, invitation, 'hs1');
			await incoming(message(id, [bob, carol]));
		}
		await invite('public', [rules('public'), encryption], Date.now(), true);
		await invite('clear', [rules()], Date.now(), true);
		await invite('old', [rules(), encryption], Date.now() - 7_200_000);
		await invite('private', [rules(), encryption]);
		await incoming(message('impostor', [bob], '@else:hs1'));
		expect((await sync(bob)).to_device.events).toEqual([]);
		await append(create, rules(), encryption, member(alice), member(bob), member(carol));
		await append(member(bob, 'leave'));
		await incoming(message('obsolete-invite', [bob]));
		await append(member(bob));
		const batch = await sync(bob);
		expect(batch.to_device.events).toEqual([envelope(alice, `${bob}/private`)]);
		expect((await sync(carol)).to_device.events).toEqual([]);
		expect((await sync(bob, batch.next_batch)).to_device.events).toEqual([]);
	});

	it('stops buffering when the inviting server withdraws its invitation before any room state exists', async () => {
		const invitation = {
			...member(bob, 'invite', alice),
			room_id: room,
			origin_server_ts: Date.now(),
			depth: 7,
			unsigned: { invite_room_state: [rules(), encryption] },
		} as Pdu;
		await events.insertOutlierEvent(room, '$pending' as EventID, invitation, 'hs1');
		const withdrawal = PersistentEventFactory.createFromRawEvent(
			{
				...member(bob, 'leave', alice),
				room_id: room,
				origin_server_ts: Date.now(),
				depth: 8,
				prev_events: ['$pending'],
				auth_events: [],
			} as PduWithHashesAndSignaturesOptional,
			'11',
		).event;
		await transactions.processIncomingTransaction({ origin: 'elsewhere', pdus: [withdrawal] });
		await incoming(message('early', [bob]));
		await transactions.processIncomingTransaction({ origin: 'hs1', pdus: [withdrawal] });
		await incoming(message('withdrawn', [bob]));
		await append(create, rules(), encryption, member(alice), member(bob));
		expect((await sync(bob)).to_device.events).toEqual([envelope(alice, `${bob}/early`)]);
	});

	it('handles an invitation promoted into room state before join, but not after refusal', async () => {
		await append(create, rules(), encryption, member(alice), member(bob), member(carol, 'invite', alice));
		await incoming(message('invited', [carol]));
		await append(member(carol, 'leave'));
		await incoming(message('refused', [carol]));
		await append(member(carol));
		expect((await sync(carol)).to_device.events).toEqual([envelope(alice, `${carol}/invited`)]);
	});

	it('validates the full peer set before consuming or delivering a local share, then deduplicates retries', async () => {
		await append(create, rules(), encryption, ...group.map((id) => member(id)));
		const one_time_keys = { 'signed_curve25519:once': { key: 'public' } };
		await exchange.client(carol, device, 'upload', { one_time_keys }, [carol]);
		const target = { [device]: 'signed_curve25519' } as const;
		await expect(
			exchange.client(bob, device, 'claim', { one_time_keys: { [carol]: target, [outsider]: target } }, group),
		).rejects.toMatchObject({ code: 'M_FORBIDDEN' });
		const claim = () => exchange.client(bob, device, 'claim', { one_time_keys: { [carol]: target } }, group);
		const claims = await Promise.all([claim(), claim()]);
		expect(claims).toContainEqual({ failures: {}, one_time_keys: { [carol]: { [device]: one_time_keys } } });
		expect(claims).toContainEqual({ failures: {}, one_time_keys: {} });
		const revision = await exchange.revision(group);
		const content: Share = { ...share('local'), sender_key: 'agreement', ciphertext: { agreement: { type: 0, body: 'local' } } };
		const send = (recipients: string[], txnId: string) =>
			exchange.client(
				bob,
				device,
				'send',
				{
					type: 'm.room.encrypted',
					messages: Object.fromEntries(recipients.map((id) => [id, { [device]: content }])),
					txnId,
					revision,
				},
				group,
			);
		await expect(send([carol, outsider], 'denied')).rejects.toMatchObject({ code: 'M_FORBIDDEN' });
		const wakes: string[] = [];
		const off = exchange.onWake((id) => wakes.push(id));
		try {
			await send([carol], 'local');
			await exchange.stop();
			expect(wakes.splice(0)).toEqual([carol]);
			await send([carol], 'local');
			await exchange.stop();
			expect(wakes).toEqual([]);
		} finally {
			off();
		}
		expect((await sync(carol)).to_device.events).toEqual([{ sender: bob, type: 'm.room.encrypted', content }]);
	});
});
