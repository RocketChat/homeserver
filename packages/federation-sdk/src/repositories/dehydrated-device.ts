import { createHmac, timingSafeEqual } from 'node:crypto';

import * as z from 'zod';

import { MatrixError } from '../matrix-error';
import { publicKey, verifiedSignature } from '../utils/matrix-keys';

const id = z.string().regex(/^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/);
const cursor = z.string().regex(/^(0|[1-9]\d{0,15})\.[A-Za-z0-9_-]{43}$/);
const signatures = z.record(z.string(), z.record(z.string(), z.string().length(86)));
const keyName = z.string().regex(/^signed_curve25519:[A-Za-z0-9+/]{1,128}$/);
const key = z.strictObject({ key: id, signatures });
const algorithm = 'signed_curve25519';
const upload = z.strictObject({
	backup_version: z.string().regex(/^[0-9a-f]{32}$/),
	previous_device_id: id.nullable(),
	next_batch: cursor.optional(),
	device_id: id,
	initial_device_display_name: z.string().max(255).optional(),
	device_data: z.strictObject({
		algorithm: z.literal('org.matrix.msc3814.v2'),
		nonce: z.string().regex(/^[A-Za-z0-9+/]{16}$/),
		device_pickle: z
			.string()
			.min(64)
			.max(64 * 1024)
			.refine((value) => Buffer.from(value, 'base64').toString('base64').replace(/=+$/, '') === value),
	}),
	device_keys: z.strictObject({
		user_id: z.string(),
		device_id: id,
		dehydrated: z.literal(true),
		algorithms: z.tuple([z.literal('m.olm.v1.curve25519-aes-sha2'), z.literal('m.megolm.v1.aes-sha2')]),
		keys: z.record(z.string(), id),
		signatures,
	}),
	one_time_keys: z.record(keyName, key),
	fallback_keys: z.record(keyName, key.extend({ fallback: z.literal(true) })),
});

export const dehydratedPage = z.strictObject({ device_id: id, next_batch: cursor.optional() });

export function pageToken(secret: string, actor: string, sequence: number) {
	const mac = createHmac('sha256', secret)
		.update(JSON.stringify(['dehydrated', actor, sequence]))
		.digest('base64url');
	return `${sequence}.${mac}`;
}

export function pageSequence(secret: string, actor: string, token: string) {
	const sequence = Number(token.slice(0, token.indexOf('.')));
	const expected = pageToken(secret, actor, sequence);
	if (token.length !== expected.length || !timingSafeEqual(Buffer.from(token), Buffer.from(expected))) {
		throw new MatrixError('M_INVALID_PARAM', 'Invalid Matrix dehydrated cursor');
	}
	return sequence;
}

/** Only the signed public bundle may enter the federated directory and claim inventory. */
export async function validateDehydratedDevice(body: unknown, userId: string, self: string, version: string, limit: number) {
	const result = upload.safeParse(body);
	if (!result.success) throw new MatrixError('M_INVALID_PARAM', 'Invalid Matrix dehydrated device');
	const { device_id, device_keys, previous_device_id, backup_version, next_batch, device_data, one_time_keys, fallback_keys } = result.data;
	const device = `ed25519:${device_id}`;
	const signer = publicKey(device_keys.keys[device]);
	const once = Object.entries(one_time_keys);
	const fallback = Object.entries(fallback_keys);
	if (version !== backup_version) throw new MatrixError('M_STALE_REVISION', 'Stale Matrix dehydrated device');
	if (
		device_keys.user_id !== userId ||
		device_keys.device_id !== device_id ||
		device_keys.keys[`curve25519:${device_id}`] !== device_id ||
		Object.keys(device_keys.keys).length !== 2 ||
		Object.keys(device_keys.signatures).length !== 1 ||
		Object.keys(device_keys.signatures[userId] ?? {}).length !== 2 ||
		device_id === self ||
		!once.length ||
		once.length + 1 > limit ||
		fallback.length !== 1
	)
		throw new MatrixError('M_INVALID_PARAM', 'Invalid Matrix dehydrated keys');
	await verifiedSignature(device_keys, userId, device, signer);
	await verifiedSignature(device_keys, userId, `ed25519:${self}`, self);
	const seen = new Set([device_id]);
	// Rust uses independent key ID counters for one-time and fallback keys. Public key values must still be distinct.
	for await (const [, record] of [...once, ...fallback]) {
		if (seen.has(record.key) || Object.keys(record.signatures).length !== 1 || Object.keys(record.signatures[userId] ?? {}).length !== 1) {
			throw new MatrixError('M_INVALID_PARAM', 'Invalid Matrix dehydrated key');
		}
		seen.add(record.key);
		await verifiedSignature(record, userId, device, signer);
	}
	const inventory = (scope: string, entries: typeof once, fallback: boolean) =>
		entries.map(([name, data]) => ({ scope, algorithm, fallback, name, json: JSON.stringify(data) }));
	return {
		device_id,
		previous_device_id,
		next_batch,
		device_data,
		entry: { id: device_id, json: JSON.stringify(device_keys), dehydrated: true as const },
		keys: (scope: string) => [inventory(scope, once, false), inventory(scope, fallback, true)] as const,
	};
}
