import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

import type { BaseEDU } from '@rocket.chat/federation-core';
import { encodeCanonicalJson } from '@rocket.chat/federation-crypto';

import { isMatrixError, MatrixError } from '../matrix-error';
import type { Delivery, KeyGrant, Lease, TransactionRepository } from '../repositories/transaction.repository';
import { type FederationRequestService, FederationTransactionError } from '../services/federation-request.service';
import { FederationEndpoints, type Transaction } from '../specs/federation-api';

function positive(value: string | undefined, fallback: number) {
	const number = Number(value);
	return Number.isFinite(number) && number >= 1 ? number : fallback;
}

type Attempt = { lease: Lease } | { delivery: Delivery; authorize: () => Promise<void>; retry: boolean };

export type KeyAuthorizer = (grant: KeyGrant, destination: string, edus: BaseEDU[]) => Promise<boolean>;

class RevokedKey extends Error {}

/** Only a matching receipt can authorize reconstruction of the pre-upgrade wire ID. */
function legacyDirectMessage(txnId: string, edus: BaseEDU[], scope: string, digest: string | undefined) {
	const [edu] = edus;
	if (txnId.length !== 43 || edus.length !== 1 || edu.edu_type !== 'm.direct_to_device' || edu.content.message_id !== txnId.slice(0, 32)) {
		return;
	}
	const json = encodeCanonicalJson([{ ...edu, content: { ...edu.content, message_id: txnId } }]);
	if (createHash('sha256').update(json).update(scope).digest('base64url') === digest) return json;
}

/** An encrypted key is replayable only for its original room and devices. */
export class PerDestinationQueue {
	private readonly initial = positive(process.env.FEDERATION_OUTGOING_INITIAL_BACKOFF_MS, 1000);

	private readonly maximum = positive(process.env.FEDERATION_OUTGOING_MAX_BACKOFF_MS, 3600000);

	private readonly multiplier = positive(process.env.FEDERATION_OUTGOING_BACKOFF_MULTIPLIER, 2);

	constructor(
		private readonly route: { origin: string; destination: string },
		private readonly requests: FederationRequestService,
		private readonly store: TransactionRepository,
		private readonly authorizeKey?: KeyAuthorizer,
	) {}

	async enqueueKey(txnId: string, edus: BaseEDU[], grant: KeyGrant) {
		const json = encodeCanonicalJson(edus);
		const scope = encodeCanonicalJson(grant);
		const digest = createHash('sha256').update(json).update(scope).digest('base64url');
		try {
			return await this.store.append(this.route, [{ kind: 'key', json, grant }], { txnId, digest, timestamp: Date.now() });
		} catch (error) {
			if (!isMatrixError(error) || error.code !== 'M_TRANSACTION_CONFLICT') throw error;
			const prior = await this.store.lookup(this.route, txnId);
			if (!prior || !legacyDirectMessage(txnId, edus, scope, prior.digest)) throw error;
			if (prior.cancelled) throw new MatrixError('M_TRANSACTION_CANCELLED', 'Matrix transaction cancelled');
			return prior.acknowledged === true;
		}
	}

	/** A foreground operation may help the existing head, never overtake it or acknowledge another caller's request. */
	async deliver(txnId: string, edus: BaseEDU[], client?: { revision: string; authorize: () => Promise<void> }) {
		let json = encodeCanonicalJson(edus);
		const digest = createHash('sha256')
			.update(json)
			.update(client?.revision ?? '')
			.digest('base64url');
		const delivery: Delivery = { txnId, digest, timestamp: Date.now() };
		if (client) {
			await this.store.prepare(this.route);
		} else if (await this.store.append(this.route, [{ kind: 'update', json }], delivery)) {
			return;
		}

		const deadline = Date.now() + 2500;
		/* eslint-disable no-await-in-loop -- Recheck the head after each wait or dispatch before attempting delivery. */
		for (;;) {
			const prior = await this.store.lookup(this.route, txnId);
			if (prior && prior.digest !== delivery.digest) {
				const legacy = client && legacyDirectMessage(txnId, edus, client.revision, prior.digest);
				if (!legacy || !prior.digest) throw new MatrixError('M_TRANSACTION_CONFLICT', 'Conflicting Matrix transaction');
				json = legacy;
				delivery.digest = prior.digest;
			}
			if (prior?.cancelled) throw new MatrixError('M_TRANSACTION_CANCELLED', 'Matrix transaction cancelled');
			if (prior?.acknowledged) return;
			const lane = await this.store.state(this.route);
			if (!lane) throw new Error('Missing Matrix transaction lane');
			const wait = (lane.due?.getTime() ?? 0) - Date.now();
			if (lane.blocked === 'cancellation-refused') throw new Error('Matrix cancellation requires operator retry');
			if (lane.blocked && (!client || prior?.sequence !== lane.head + 1) && !(lane.owner && wait > 0)) {
				throw new Error('Matrix delivery blocked: original client transaction required');
			}
			if (wait > 0) {
				if (Date.now() >= deadline || (!lane.owner && (!client || Date.now() + wait > deadline))) {
					throw new Error('Matrix transaction pending');
				}
				await sleep(lane.owner ? Math.min(wait, 50) : wait);
				continue;
			}
			if (Date.now() >= deadline) throw new Error('Matrix transaction pending');
			if (client && (lane.head === lane.tail || lane.blocked)) {
				if (prior) delivery.timestamp = prior.timestamp;
				await this.send(
					{ origin: this.route.origin, origin_server_ts: delivery.timestamp, pdus: [], edus: JSON.parse(json) },
					{ delivery, authorize: client.authorize, retry: true },
				);
				return;
			}
			await this.dispatch();
		}
		/* eslint-enable no-await-in-loop */
	}

	async dispatch() {
		const lease = await this.store.claim(this.route);
		if (!lease) return false;
		const { first, batch } = lease;
		const pdus = [];
		const edus = [];
		for (const item of batch) {
			if (item.cancelled) {
				// RC-only compatibility option for peers that reject transactions with no events.
				if (lease.barrier) edus.push({ edu_type: 'chat.rocket.transaction_barrier', content: {} });
				continue;
			}
			if (!item.json) throw new Error('Missing Matrix transaction payload');
			const value = JSON.parse(item.json);
			if (item.kind === 'update' || item.kind === 'key') edus.push(...value);
			else if (item.kind === 'pdu') pdus.push(value);
			else edus.push(value);
		}
		return this.send({ origin: this.route.origin, origin_server_ts: first.timestamp, pdus, edus }, { lease });
	}

	private async send(transaction: Transaction, attempt: Attempt): Promise<boolean> {
		let lease = 'lease' in attempt ? attempt.lease : undefined;
		const txnId = 'delivery' in attempt ? attempt.delivery.txnId : attempt.lease.first.txnId;
		const timeout = Math.min(30_000, positive(process.env.FEDERATION_OUTGOING_TIMEOUT_MS, 30_000));
		const controller = new AbortController();
		const { signal } = controller;
		const expired = Promise.withResolvers<never>();
		let refusalStatus: number | undefined;
		const timer = setTimeout(() => {
			controller.abort();
			expired.reject(new Error('Matrix transaction timed out'));
		}, timeout);
		try {
			const request = this.requests.makeSignedRequest({
				domain: this.route.destination,
				method: 'PUT',
				uri: FederationEndpoints.sendTransaction(txnId),
				signedBody: transaction,
				maxResponseBytes: lease?.first.cancelled ? 16 * 1024 : undefined,
				encrypted:
					transaction.pdus.some((pdu) => pdu.type === 'm.room.encrypted') ||
					transaction.edus?.some((edu) => edu.edu_type === 'm.direct_to_device'),
				signal,
				beforeSend: async () => {
					if ('lease' in attempt) {
						const { first } = attempt.lease;
						if (first.kind === 'key' && !first.cancelled) {
							if (!this.authorizeKey || !first.grant || !transaction.edus) throw new Error('Matrix key authorizer unavailable');
							let allowed: boolean;
							try {
								allowed = await this.authorizeKey(first.grant, this.route.destination, transaction.edus);
							} catch (error) {
								if (
									!isMatrixError(error) ||
									!['M_FORBIDDEN', 'M_INVALID_SENDER', 'M_INACTIVE_DEVICE', 'M_STALE_REVISION'].includes(error.code)
								) {
									throw error;
								}
								allowed = false;
							}
							signal.throwIfAborted();
							if (!allowed) throw new RevokedKey();
						}
						await this.store.renew(attempt.lease);
						return;
					}
					await attempt.authorize();
					signal.throwIfAborted();
					lease = await this.store.claim(this.route, attempt.delivery);
					if (!lease) throw new Error('Matrix transaction pending');
				},
			});
			const response = await Promise.race([request, expired.promise]);
			if (!lease || response.status !== 200) throw new Error('Matrix transaction not acknowledged');
			if (lease.first.cancelled) {
				// Only a complete response can establish either refusal or reconciliation.
				await Promise.race([response.body(), expired.promise]);
				refusalStatus = response.status;
				const result = await response.json();
				if (
					!result ||
					typeof result !== 'object' ||
					'errcode' in result ||
					'error' in result ||
					!('pdus' in result) ||
					!result.pdus ||
					typeof result.pdus !== 'object' ||
					Array.isArray(result.pdus) ||
					Object.keys(result.pdus).length
				) {
					throw new Error('Invalid Matrix cancellation response');
				}
			}
		} catch (error) {
			clearTimeout(timer);
			if (!lease) throw error;
			if (error instanceof RevokedKey) return this.store.cancelKey(lease);
			const delay = Math.ceil(Math.min(this.maximum, this.initial * this.multiplier ** lease.attempts));
			if (lease.first.cancelled && error instanceof FederationTransactionError) {
				const { status } = error;
				if (status && status >= 400 && status < 500 && ![408, 425, 429].includes(status)) refusalStatus = status;
			}
			await this.store.retry(lease, delay, refusalStatus);
			// A lost response must not strand an eligible device when the original request is still live.
			if ('delivery' in attempt && attempt.retry && delay <= 2500) {
				await sleep(delay);
				return this.send(transaction, { ...attempt, retry: false });
			}
			throw error;
		} finally {
			clearTimeout(timer);
		}
		return this.store.acknowledge(lease);
	}
}
