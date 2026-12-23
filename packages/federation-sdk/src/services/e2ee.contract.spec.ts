import type { E2EEService } from './e2ee.service';
import type { MatrixOperationArgs } from '../matrix-operations';

// Type-check without issuing requests or requiring a MongoDB session.
async function clientContract(service: E2EEService, op: 'query' | 'claim', name: string, request: MatrixOperationArgs<'query' | 'claim'>) {
	const user = '@owner:example.org';
	const peers = [user];
	const query = { device_keys: { [user]: ['WEB'] } };
	const keys = await service.client(user, 'WEB', 'query', query, peers);
	const publicKey: string = keys.device_keys[user].WEB.keys['ed25519:WEB'];
	const dynamic = await service.client(user, 'WEB', ...request);
	const { failures } = dynamic;
	const sync = await service.client(user, 'WEB', 'sync', {}, peers);
	await service.client(user, 'WEB', 'sync', { since: sync.next_batch }, peers);
	// @ts-expect-error A query cannot consume one-time keys.
	keys.one_time_keys;
	// @ts-expect-error A sync token is not a number.
	const sequence: number = sync.next_batch;
	// @ts-expect-error Account lifecycle hooks are not client operations.
	await service.client(user, 'WEB', 'retire', { deviceId: 'PHONE' }, peers);
	// @ts-expect-error No fallback accepting arbitrary operation names.
	await service.client(user, 'WEB', name, query, peers);
	// @ts-expect-error A claim needs the algorithms for each targeted device.
	await service.client(user, 'WEB', 'claim', query, peers);
	// @ts-expect-error A union name does not prove which body to send.
	await service.client(user, 'WEB', op, query, peers);
	// @ts-expect-error The list scope is determined by the authenticated user.
	await service.client(user, 'WEB', 'devices', { userId: user }, peers);
	// @ts-expect-error A key share needs a device revision.
	await service.client(user, 'WEB', 'send', { type: 'm.room.encrypted', txnId: 'tx', messages: {} }, peers);
	// @ts-expect-error A stage receipt must include the count and etag.
	await service.client(user, 'WEB', 'commitRotation', { version: 'v' }, peers);
	const messages = { [user]: { WEB: { transaction_id: 'tx' } } };
	await service.client(user, 'WEB', 'controlSend', { type: 'm.key.verification.done', txnId: 'tx', messages }, peers);
	// @ts-expect-error A verification request needs more than a transaction ID.
	await service.client(user, 'WEB', 'controlSend', { type: 'm.key.verification.request', txnId: 'tx', messages }, peers);
	return { publicKey, sequence, failures };
}

void clientContract;
