import { createHash, verify } from 'node:crypto';
import { promisify } from 'node:util';

import { encodeCanonicalJson, fromBase64ToBytes, loadEd25519VerifierFromPublicKey, toBinaryData } from '@rocket.chat/federation-crypto';

import { MatrixError } from '../matrix-error';

type Json = Record<string, unknown>;

class UnsignedDeviceError extends Error {
	readonly code = 'M_UNSIGNED_DEVICE';

	constructor() {
		super('Matrix device is not signed by its owner');
	}
}

export function object(value: unknown): Json {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new MatrixError('M_INVALID_PARAM', 'Expected a Matrix object');
	}
	return value as Json;
}

export function publicKey(value: unknown): string {
	if (typeof value !== 'string' || !/^[a-zA-Z0-9+/]{42}[AEIMQUYcgkosw048]$/.test(value)) {
		throw new MatrixError('M_INVALID_PARAM', 'Invalid public Matrix key');
	}
	return value;
}

const verifyAsync = promisify(verify);

/** A signature mismatch is invalid input. Verifier failures must remain internal errors. */
export async function verifyMatrixSignature(payload: Json, signature: string, key: string) {
	const verifier = await loadEd25519VerifierFromPublicKey(fromBase64ToBytes(key));
	const data = toBinaryData(encodeCanonicalJson(payload));
	if (!(await verifyAsync(null, data, verifier.getPublicKeyPem(), fromBase64ToBytes(signature)))) {
		throw new MatrixError('M_INVALID_PARAM', 'Invalid Matrix signature');
	}
}

export async function verifiedSignature(record: Json, userId: string, keyId: string, key: string) {
	const { signatures, unsigned: _unsigned, ...payload } = record;
	const signature = object(object(signatures)[userId])[keyId];
	if (typeof signature !== 'string' || !/^[a-zA-Z0-9+/]{86}$/.test(signature)) {
		throw new MatrixError('M_INVALID_PARAM', 'Invalid Matrix signature');
	}
	await verifyMatrixSignature(payload, signature, key);
	return signature;
}

export function signingPublicKey(record: Json, userId: string, usage: string) {
	const keys = object(record.keys);
	const key = publicKey(Object.values(keys)[0]);
	if (
		record.user_id !== userId ||
		!Array.isArray(record.usage) ||
		record.usage.length !== 1 ||
		record.usage[0] !== usage ||
		Object.keys(keys).length !== 1 ||
		keys[`ed25519:${key}`] !== key ||
		Object.keys(record).some((field) => !['user_id', 'usage', 'keys', 'signatures'].includes(field))
	) {
		throw new MatrixError('M_INVALID_PARAM', 'Invalid Matrix cross-signing key');
	}
	return key;
}

export type RemoteDirectory = {
	stream: number;
	snapshot: string;
	devices: Record<string, Json>;
	master?: Json;
	self?: Json;
};

// Synapse can return different display names in the two responses. Neither is signed.
function signedFields(value: unknown) {
	const { unsigned: _unsigned, ...record } = object(value);
	return record;
}

function matchingRecord(snapshot: unknown, queried: unknown) {
	const record = signedFields(queried);
	if (encodeCanonicalJson(record) !== encodeCanonicalJson(signedFields(snapshot))) {
		throw new MatrixError('M_INVALID_PARAM', 'Inconsistent Matrix key response');
	}
	return record;
}

async function signingChain(user: string, list: Json, response: Json) {
	const master = response.master_keys === undefined ? undefined : object(response.master_keys)[user];
	const self = response.self_signing_keys === undefined ? undefined : object(response.self_signing_keys)[user];
	// Synapse returns two nulls for an account that has not set up cross-signing.
	const absent =
		(list.master_key === undefined && list.self_signing_key === undefined) || (list.master_key === null && list.self_signing_key === null);
	if (absent && master === undefined && self === undefined) return {};

	const masterKey = matchingRecord(list.master_key, master);
	const selfKey = matchingRecord(list.self_signing_key, self);
	const root = signingPublicKey(masterKey, user, 'master');
	const signer = signingPublicKey(selfKey, user, 'self_signing');
	if (root === signer) throw new MatrixError('M_INVALID_PARAM', 'Invalid Matrix signing chain');
	await verifiedSignature(selfKey, user, `ed25519:${root}`, root);
	return { masterKey, selfKey, root, signer };
}

/** Only a complete, authenticated public directory can authorize an outbound share. */
export async function remoteDirectory(user: string, list: Json, response: Json): Promise<RemoteDirectory> {
	const { stream_id, devices } = list;
	if (
		list.user_id !== user ||
		typeof stream_id !== 'number' ||
		!Number.isSafeInteger(stream_id) ||
		stream_id < 0 ||
		!Array.isArray(devices)
	) {
		throw new MatrixError('M_INVALID_PARAM', 'Invalid Matrix device snapshot');
	}
	const { masterKey, selfKey, root, signer } = await signingChain(user, list, response);
	const queried = object(object(response.device_keys)[user]);
	const active: Record<string, Json> = Object.create(null);
	const seen = new Set<string>();
	const curves = new Set<string>();
	const masterSignatures = masterKey?.signatures && object(masterKey.signatures)[user];
	for await (const item of devices) {
		const { device_id, keys } = object(item);
		if (typeof device_id !== 'string' || !device_id || device_id === '*' || seen.has(device_id)) {
			throw new MatrixError('M_INVALID_PARAM', 'Invalid Matrix device ID');
		}
		seen.add(device_id);
		// A login without any encryption keys is not an Olm recipient.
		if (keys === undefined) continue;
		const record = matchingRecord(keys, queried[device_id]);
		if (record.user_id !== user || record.device_id !== device_id) throw new MatrixError('M_INVALID_PARAM', 'Invalid Matrix device owner');
		const identity = object(record.keys);
		const id = `ed25519:${device_id}`;
		const ed = publicKey(identity[id]);
		const curve = publicKey(identity[`curve25519:${device_id}`]);
		if (curves.has(curve)) throw new MatrixError('M_INVALID_PARAM', 'Ambiguous Matrix recipient key');
		curves.add(curve);
		await verifiedSignature(record, user, id, ed);
		if (signer) {
			const ownerKey = `ed25519:${signer}`;
			if (!Object.hasOwn(object(object(record.signatures)[user]), ownerKey)) throw new UnsignedDeviceError();
			await verifiedSignature(record, user, ownerKey, signer);
		}
		// An original signer may already have been retired. Check every still-verifiable proof.
		if (masterKey && masterSignatures && Object.hasOwn(object(masterSignatures), id)) {
			await verifiedSignature(masterKey, user, id, ed);
		}
		active[device_id] = record;
	}
	if (curves.size !== Object.keys(queried).length) throw new MatrixError('M_INVALID_PARAM', 'Incomplete Matrix device snapshot');
	const binding = encodeCanonicalJson({ devices: active, master: root ?? null, self: signer ?? null });
	const snapshot = createHash('sha256').update(binding).digest('base64url');
	return { stream: stream_id, snapshot, devices: active, master: masterKey, self: selfKey };
}
