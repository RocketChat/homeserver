/** Avoid restarting local snapshots for competing writes. Never hold a reservation during peer I/O. */
export function createWriterQueue() {
	const writers = new Map<string, Promise<void>>();
	return async function withWriters<T>(keys: string[], write: () => Promise<T>, beforeWait?: () => Promise<unknown>): Promise<T> {
		if (!keys.length) return write();
		let pending: Set<Promise<void>> | undefined;
		for (const key of keys) {
			const prior = writers.get(key);
			if (prior) (pending ??= new Set()).add(prior);
		}
		const { promise, resolve } = Promise.withResolvers<void>();
		for (const key of keys) writers.set(key, promise);
		try {
			if (pending) {
				try {
					if (beforeWait) await beforeWait();
				} finally {
					// A failed preflight must not let the next writer overtake an earlier reservation.
					await Promise.all(pending);
				}
			}
			return await write();
		} finally {
			for (const key of keys) {
				if (writers.get(key) === promise) writers.delete(key);
			}
			resolve();
		}
	};
}
