import { expect, it } from 'bun:test';

import { loadEd25519SignerFromSeed, signJson, toUnpaddedBase64 } from '@rocket.chat/federation-crypto';

import { remoteDirectory, verifiedSignature } from './matrix-keys';

const user = '@alice:hs1';
const snapshot = { user_id: user, stream_id: 1, devices: [] };
const query = { device_keys: { [user]: {} } };

it('classifies a mismatched signature as invalid input, not a verifier outage', async () => {
	const signer = await loadEd25519SignerFromSeed(new Uint8Array(32));
	const key = toUnpaddedBase64(signer.getPublicKey());
	const signature = await signJson({ device_id: 'WEB' }, signer);
	const signatures = { [user]: { [signer.id]: signature } };
	await expect(verifiedSignature({ device_id: 'PHONE', signatures }, user, signer.id, key)).rejects.toMatchObject({
		code: 'M_INVALID_PARAM',
	});
});

it('recognizes the Synapse null pair as an absent identity, without creating signing authority', async () => {
	const directory = await remoteDirectory(user, { ...snapshot, master_key: null, self_signing_key: null }, query);
	expect(directory).toEqual(await remoteDirectory(user, snapshot, query));
	expect(directory.master).toBeUndefined();
	expect(directory.self).toBeUndefined();
});

it('does not drop a conflicting signing identity when Synapse reports null keys', async () => {
	const response = { ...query, master_keys: { [user]: { user_id: user } } };
	await expect(remoteDirectory(user, { ...snapshot, master_key: null, self_signing_key: null }, response)).rejects.toThrow();
});
