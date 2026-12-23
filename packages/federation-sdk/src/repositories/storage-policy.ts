const defaults = {
	MAILBOX_MESSAGES: 1000,
	MAILBOX_IDS: 1_000_000,
	DEVICE_KEYS: 512,
	KEY_IDS: 1_000_000,
	FALLBACK_VERSIONS: 4096,
	DEVICES: 8192,
	TRUST_PEERS: 8192,
	RETIRED_KEYS: 4096,
	BACKUP_GENERATIONS: 4096,
	BACKUP_SESSIONS: 100_000,
};

export type StorageLimits = typeof defaults;

export function storageLimits(overrides: Partial<StorageLimits> = {}): StorageLimits {
	const limits = { ...defaults };
	for (const name of Object.keys(defaults) as (keyof StorageLimits)[]) {
		const setting = `MATRIX_E2EE_${name}`;
		const value = overrides[name] ?? Number(process.env[setting] ?? defaults[name]);
		if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) throw new RangeError(`Invalid ${setting}`);
		limits[name] = value;
	}
	return limits;
}

// Leave room for revocation, completion of in-flight signings and cleanup even at capacity.
export const documentBudget = 12 * 1024 * 1024;
