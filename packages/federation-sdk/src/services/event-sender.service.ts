import { createHash, randomUUID } from 'node:crypto';

import { EventRouterService } from '@rocket.chat/appservice';
import { createLogger } from '@rocket.chat/federation-core';
import { encodeCanonicalJson } from '@rocket.chat/federation-crypto';
import {
	type EventID,
	type PduForType,
	type PduType,
	type PduWithHashesAndSignaturesOptional,
	type PersistentEventBase,
	type RejectCode,
	RoomID,
	type State,
	UserID,
} from '@rocket.chat/federation-room';
import { type ClientSession, MongoServerError } from 'mongodb';
import { singleton } from 'tsyringe';

import { type EncryptedAdmission, FederationService } from './federation.service';
import { DuplicateRoomEventError, StateService } from './state.service';
import { StickyEventService } from './sticky-event.service';
import { MatrixError } from '../matrix-error';
import { getEventSchemaForType } from '../utils/event-schemas';
import { verificationControl, verificationPeer } from '../utils/room-verification';
import { MAX_STICKY_DURATION_MS, STICKY_EVENT_FIELD } from '../utils/sticky';

/** the room's authorization rules refused an event built on behalf of a local user */
export class EventRejectedError extends Error {
	readonly eventId: EventID;

	readonly code: RejectCode;

	readonly reason: string;

	constructor(event: PersistentEventBase, options?: ErrorOptions) {
		super(`Event ${event.eventId} was rejected: ${event.rejectReason}`, options);
		this.name = 'EventRejectedError';
		this.eventId = event.eventId;
		this.code = event.rejectCode as RejectCode;
		this.reason = event.rejectReason;
	}
}

export class StickyEventsDisabledError extends Error {
	constructor() {
		super('Sticky events (MSC4354) are not enabled on this server');
		this.name = 'StickyEventsDisabledError';
	}
}

@singleton()
export class EventSenderService {
	private readonly logger = createLogger('EventSenderService');

	private readonly writers = new Map<string, { tail: Promise<void>; depth: number }>();

	constructor(
		private readonly stateService: StateService,
		private readonly federationService: FederationService,
		private readonly eventRouterService: EventRouterService,
		private readonly stickyEventService: StickyEventService,
	) {}

	/**
	 * Send an arbitrary event into a room. Use this for events that are not
	 * plain text messages — e.g. the ping events bridges emit. The event is
	 * persisted, relayed to every federated server in the room and routed to
	 * interested bridges, exactly like any other event.
	 *
	 * Custom (vendor-namespaced) event types the homeserver does not know about
	 * are allowed through, as the Matrix spec permits. Known event types are
	 * validated against their schema, just like any other event.
	 *
	 * @throws {EventRejectedError} when the room's authorization rules refuse the event
	 */
	async sendCustomEvent(
		roomId: RoomID,
		eventType: string,
		content: Record<string, unknown>,
		senderUserId: UserID,
	): Promise<PersistentEventBase> {
		const event = await this.buildAndPersist(roomId, senderUserId, { type: eventType, content });
		this.routeToAppservices(event);
		return event;
	}

	async admitEncryptedEvent(roomId: RoomID, content: Record<string, unknown>, sender: UserID, admission: EncryptedAdmission) {
		return this.withWriters(admission.peers, async () => {
			const { event, receipt } = await this.commitOnce(admission, () =>
				this.buildAndPersist(roomId, sender, { type: 'm.room.encrypted', content }, admission),
			);
			if (receipt) return receipt;
			this.routeToAppservices(event);
			return { eventId: event.eventId, originServerTs: event.originServerTs };
		});
	}

	/** The explicit Element transport may sign protocol fields only. It never publishes an appservice message. */
	async admitVerificationEvent(
		roomId: RoomID,
		sender: UserID,
		deviceId: string,
		peer: string,
		type: string,
		input: Record<string, unknown>,
		authorize: (state: State, session: ClientSession, root?: EventID) => Promise<void>,
	) {
		const control = verificationControl(type, input, peer);
		if (!control || Object.keys(input).some((key) => !Object.hasOwn(control.content, key))) {
			throw new MatrixError('M_INVALID_PARAM', 'Expected Matrix room SAS control');
		}
		const { content, root } = control;
		if ('from_device' in content && content.from_device !== deviceId)
			throw new MatrixError('M_INVALID_SENDER', 'Invalid Matrix verification device');
		if (type === 'm.key.verification.mac') {
			const keys = Object.keys(content.mac as Record<string, string>);
			const actor = `ed25519:${deviceId}`;
			if (!keys.includes(actor) || keys.some((key) => key !== actor && !/^ed25519:[A-Za-z0-9+/]{43}=?$/.test(key))) {
				throw new MatrixError('M_INVALID_PARAM', 'Invalid Matrix verification MAC keys');
			}
		}

		const peers = [sender, peer];
		// Only follow-ups have a request reference. Identical new requests must start distinct comparisons.
		const digest = createHash('sha256')
			.update(encodeCanonicalJson([roomId, sender, deviceId, peer, type, content]))
			.digest('hex');
		const admission = {
			id: root ? `verification:${digest}` : randomUUID(),
			digest,
			peers,
			verificationRecipient: peer,
			authorize: async (state, session) => {
				if (verificationPeer(state, sender) !== peer) throw new MatrixError('M_FORBIDDEN', 'Invalid Matrix verification DM');
				await authorize(state, session, root);
			},
		} satisfies EncryptedAdmission;
		return this.withWriters(peers, async () => {
			const commit = () => this.buildAndPersist(roomId, sender, { type, content }, admission);
			const { event, receipt } = root ? await this.commitOnce(admission, commit) : { event: await commit() };
			if (!receipt) return { eventId: event.eventId, replayed: false };
			await this.stateService.authorizeVerificationReceipt(roomId, receipt.eventId, sender, peer, admission.authorize);
			return { eventId: receipt.eventId, replayed: true };
		});
	}

	/** Avoid restarting a graph transaction against a local writer fencing the same recipients. Mongo still arbitrates across replicas. */
	private async withWriters<T>(recipients: string[], commit: () => Promise<T>): Promise<T> {
		const peers = new Set(recipients);
		const pending = new Set<Promise<void>>();
		for (const peer of peers) {
			const lane = this.writers.get(peer);
			if (!lane) continue;
			if (lane.depth >= 64) throw new Error('Matrix admission at capacity');
			pending.add(lane.tail);
		}
		const { promise, resolve } = Promise.withResolvers<void>();
		for (const peer of peers) {
			const lane = this.writers.get(peer);
			if (lane) {
				lane.depth++;
				lane.tail = promise;
			} else {
				this.writers.set(peer, { depth: 1, tail: promise });
			}
		}
		try {
			if (pending.size) await Promise.all(pending);
			return await commit();
		} finally {
			for (const peer of peers) {
				// eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- Each peer retains this writer's slot until release.
				const lane = this.writers.get(peer)!;
				if (--lane.depth === 0) this.writers.delete(peer);
			}
			resolve();
		}
	}

	/** A competing writer can commit the same receipt between the lookup and the graph transaction. */
	private async commitOnce({ id, digest }: EncryptedAdmission, commit: () => Promise<PersistentEventBase>) {
		const prior = await this.stateService.getEncryptedEventReceipt(id, digest);
		if (prior) return { receipt: prior };

		try {
			return { event: await commit() };
		} catch (error) {
			if (error instanceof DuplicateRoomEventError || (error instanceof MongoServerError && error.code === 11000)) {
				const committed = await this.stateService.getEncryptedEventReceipt(id, digest);
				if (committed) return { receipt: committed };
			}
			throw error;
		}
	}

	/**
	 * Set room state on behalf of a local user. Empty content withdraws state,
	 * e.g. a MatrixRTC call membership when its member leaves the call.
	 *
	 * @throws {EventRejectedError} when the room's authorization rules refuse the event
	 * @throws {Error} for `m.room.create`, which only creating a room may send
	 */
	async sendStateEvent(
		roomId: RoomID,
		eventType: string,
		stateKey: string,
		content: Record<string, unknown>,
		senderUserId: UserID,
	): Promise<{ eventId: EventID }> {
		// a create built here would get the room's heads as prev_events, and handlePdu persists creates without authorizing them
		if (eventType === 'm.room.create') {
			throw new Error('m.room.create can only be sent by creating a room');
		}

		const event = await this.buildAndPersist(roomId, senderUserId, { type: eventType, state_key: stateKey, content });

		this.routeToAppservices(event);

		return { eventId: event.eventId };
	}

	/**
	 * Send a message event on behalf of a local user, sticky (MSC4354) for `durationMs` from now.
	 *
	 * @throws {StickyEventsDisabledError} when sticky events are not enabled
	 * @throws {RangeError} when `durationMs` is not an integer from 1 to MAX_STICKY_DURATION_MS
	 * @throws {EventRejectedError} when the room's authorization rules refuse the event
	 */
	async sendStickyEvent(
		roomId: RoomID,
		eventType: string,
		content: Record<string, unknown>,
		senderUserId: UserID,
		durationMs: number,
	): Promise<{ eventId: EventID }> {
		if (!this.stickyEventService.enabled) {
			throw new StickyEventsDisabledError();
		}

		if (!Number.isInteger(durationMs) || durationMs < 1 || durationMs > MAX_STICKY_DURATION_MS) {
			throw new RangeError(`A sticky event lasts from 1 to ${MAX_STICKY_DURATION_MS} ms, not ${durationMs}`);
		}

		const sentAt = Date.now();

		const event = await this.buildAndPersist(roomId, senderUserId, {
			type: eventType,
			content,
			origin_server_ts: sentAt,
			[STICKY_EVENT_FIELD]: { duration_ms: durationMs },
		});

		// the event is already in the room: failing here would leave it unsent and invite a duplicate
		try {
			await this.stickyEventService.markSticky(event, sentAt);
		} catch (err) {
			this.logger.error({ msg: 'Failed to record a sent event as sticky', eventId: event.eventId, err });
		}

		this.routeToAppservices(event);

		return { eventId: event.eventId };
	}

	/** an event of a local user, validated, signed, authorized and persisted */
	private async buildAndPersist(
		roomId: RoomID,
		sender: UserID,
		fields: {
			type: string;
			content: Record<string, unknown>;
			state_key?: string;
			origin_server_ts?: number;
			[STICKY_EVENT_FIELD]?: { duration_ms: number };
		},
		admission?: EncryptedAdmission,
	): Promise<PersistentEventBase> {
		const roomVersion = await this.stateService.getRoomVersion(roomId);

		const rawEvent = {
			origin_server_ts: Date.now(),
			...fields,
			room_id: roomId,
			sender,
			auth_events: [],
			depth: 0,
			prev_events: [],
		};

		const validation = getEventSchemaForType(rawEvent.type, roomVersion).safeParse(rawEvent);
		if (!validation.success) {
			if (admission) throw new MatrixError('M_INVALID_PARAM', 'Invalid Matrix event');
			throw new Error(`Event of type ${rawEvent.type} failed schema validation: ${JSON.stringify(validation.error.format())}`);
		}

		const event = await this.stateService.buildEvent(
			rawEvent as unknown as PduWithHashesAndSignaturesOptional<PduForType<PduType>>,
			roomVersion,
		);

		await this.admit(event, admission);
		return event;
	}

	async admit(event: PersistentEventBase, admission?: EncryptedAdmission) {
		if (event.rejected) throw new EventRejectedError(event);
		try {
			if (admission) await this.federationService.sendEventToAllServersInRoom(event, [], admission);
			else await this.federationService.sendEventToAllServersInRoom(event);
		} catch (error) {
			if (event.rejected) {
				throw new EventRejectedError(event, { cause: error });
			}
			throw error;
		}
	}

	/** Bridge failures must not turn a committed room send into a failed client request. */
	routeToAppservices(event: PersistentEventBase): void {
		void this.eventRouterService
			.routePersistent(event)
			.catch((err) => this.logger.error({ msg: 'Failed to route event to appservices', err }));
	}
}
