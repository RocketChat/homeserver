import type { KeyWorkPool } from '../repositories/e2ee.repository';

/** Only share work that has not started: no caller can inherit an earlier directory or mailbox snapshot. */
export class PendingReads<T> {
	private readonly waiting = new Map<string, Promise<T>>();

	constructor(private readonly pool?: KeyWorkPool) {}

	run(key: string, read: () => Promise<T>): Promise<T> {
		const queued = this.waiting.get(key);
		if (queued) return queued;
		const start = () => {
			this.waiting.delete(key);
			return read();
		};
		const promise = Promise.resolve().then(() => (this.pool ? this.pool.run(start) : start()));
		this.waiting.set(key, promise);
		return promise;
	}
}
