import { type BaseEDU, createLogger } from '@rocket.chat/federation-core';
import { extractDomainFromId, type Pdu } from '@rocket.chat/federation-room';
import { delay, inject, singleton } from 'tsyringe';

import { ConfigService } from './config.service';
import { FederationRequestService } from './federation-request.service';
import { MatrixError } from '../matrix-error';
import { type KeyAuthorizer, PerDestinationQueue } from '../queues/per-destination.queue';
import { KeyWorkPool } from '../repositories/e2ee.repository';
import { type KeyGrant, type PersistRoomEvent, TransactionRepository } from '../repositories/transaction.repository';

const backgroundWork = new KeyWorkPool();

@singleton()
export class FederationSenderService {
	private readonly logger = createLogger('FederationSenderService');

	private readonly running = new Map<string, Promise<void>>();

	private authorizeKey?: KeyAuthorizer;

	private timer?: NodeJS.Timeout;

	private sweep?: Promise<void>;

	constructor(
		private readonly config: ConfigService,
		private readonly requests: FederationRequestService,
		@inject(delay(() => TransactionRepository)) private readonly store: TransactionRepository,
	) {}

	/** Room traffic returns after durable admission, independently of peer availability. */
	async sendPDU(destination: string, pdu: Pdu) {
		if (destination === this.config.serverName) return;
		await this.store.append({ origin: this.config.serverName, destination }, [{ kind: 'pdu', json: JSON.stringify(pdu) }]);
		void this.drain(destination);
	}

	async sendEDU(destination: string, edu: BaseEDU) {
		await this.sendEDUToMultiple([destination], [edu]);
	}

	async admitPDU(pdu: Pdu, persist: PersistRoomEvent, peers?: string[]) {
		const origin = this.config.serverName;
		const hints = new Set<string>();
		if (peers) {
			for (const peer of peers) {
				if (peer.includes(':')) hints.add(extractDomainFromId(peer));
			}
			hints.delete(origin);
		}
		const destinations = await this.store.admitPDU(origin, persist, () => JSON.stringify(pdu), hints);
		for (const destination of destinations) void this.drain(destination);
	}

	async sendEDUToMultiple(destinations: string[], edus: BaseEDU[]) {
		if (!edus.length) return;
		if (edus.some(({ edu_type }) => edu_type === 'm.direct_to_device'))
			throw new MatrixError('M_FORBIDDEN', 'Client authorization required');
		const items = edus.map((edu) => ({ kind: 'edu' as const, json: JSON.stringify(edu) }));
		await Promise.all(
			destinations.map(async (destination) => {
				if (destination === this.config.serverName) return;
				await this.store.append({ origin: this.config.serverName, destination }, items);
				void this.drain(destination);
			}),
		);
	}

	retireReceipts(sender: string, deviceId: string) {
		return this.store.retireReceipts(sender, deviceId);
	}

	setKeyAuthorizer(authorize: KeyAuthorizer) {
		this.authorizeKey = authorize;
	}

	private queue(destination: string) {
		return new PerDestinationQueue({ origin: this.config.serverName, destination }, this.requests, this.store, this.authorizeKey);
	}

	async deliver(
		destination: string,
		txnId: string,
		edus: BaseEDU[],
		client?: { revision: string; authorize: () => Promise<void>; key?: KeyGrant },
	) {
		if (destination === this.config.serverName) throw new MatrixError('M_INVALID_PARAM', 'Unexpected local destination');
		if (
			!edus.length ||
			edus.length > 100 ||
			(!client && edus.some(({ edu_type }) => !['m.device_list_update', 'm.signing_key_update'].includes(edu_type)))
		) {
			throw new MatrixError('M_INVALID_PARAM', 'Invalid Matrix device transaction');
		}
		const queue = this.queue(destination);
		if (client?.key) {
			const [edu] = edus;
			if (
				!this.authorizeKey ||
				edus.length !== 1 ||
				edu.edu_type !== 'm.direct_to_device' ||
				edu.content.type !== 'm.room.encrypted' ||
				edu.content.sender !== client.key.sender ||
				(edu.content.message_id !== txnId && (txnId.length !== 43 || edu.content.message_id !== txnId.slice(0, 32)))
			) {
				throw new MatrixError('M_INVALID_PARAM', 'Invalid Matrix key delivery');
			}
			await client.authorize();
			if (!(await queue.enqueueKey(txnId, edus, client.key))) void this.drain(destination);
			return;
		}
		await queue.deliver(txnId, edus, client);
	}

	async retryDelivery(destination: string, sequence: number, barrier = false) {
		const scheduled = await this.store.retryDelivery({ origin: this.config.serverName, destination }, sequence, barrier);
		if (scheduled) void this.drain(destination);
		return scheduled;
	}

	async notifyRemoteServerUp(destination: string) {
		try {
			await this.store.wake({ origin: this.config.serverName, destination });
			await this.drain(destination);
		} catch {
			this.logger.warn({ destination }, 'Could not wake Matrix transaction queue');
		}
	}

	/** Local coalescing is only an optimization. Mongo arbitrates all claims, including restarts and other processes. */
	private drain(destination: string) {
		const active = this.running.get(destination);
		if (active) return active;
		const queue = this.queue(destination);
		const run = async () => {
			try {
				// eslint-disable-next-line no-await-in-loop -- A destination must acknowledge one transaction before the next.
				while (await backgroundWork.run(() => queue.dispatch())) {
					// Give other destinations a turn between acknowledged transactions.
				}
			} catch {
				this.logger.warn({ destination }, 'Matrix transaction pending');
			} finally {
				this.running.delete(destination);
			}
		};
		const promise = run();
		this.running.set(destination, promise);
		return promise;
	}

	start(intervalMs = 1000) {
		const run = () => {
			if (!this.config.serverName || this.sweep) return this.sweep;
			this.sweep = this.store
				.ready(this.config.serverName)
				.then((lanes) => {
					for (const { destination } of lanes) void this.drain(destination);
				})
				.catch(() => this.logger.warn('Could not resume Matrix transactions'))
				.finally(() => {
					this.sweep = undefined;
				});
			return this.sweep;
		};
		this.timer ??= setInterval(run, intervalMs);
		this.timer.unref();
		return run();
	}

	async stop() {
		clearInterval(this.timer);
		this.timer = undefined;
		await this.sweep;
		await Promise.all(this.running.values());
	}
}
