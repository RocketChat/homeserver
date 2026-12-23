import { UnsupportedRoomVersionError, createLogger, signEvent } from '@rocket.chat/federation-core';
import {
	type EventID,
	type EventStore,
	Pdu,
	type PduContent,
	PduForType,
	type PduType,
	PduWithHashesAndSignaturesOptional,
	PersistentEventBase,
	PersistentEventFactory,
	RejectCode,
	RejectCodes,
	RoomID,
	RoomState,
	RoomVersion,
	type SupportedRoomVersion,
	State,
	type StateID,
	type StateMapKey,
	StateResolverAuthorizationError,
	type UserID,
	checkEventAuthWithState,
	checkEventAuthWithoutState,
	extractDomainFromId,
	resolveStateV2Plus,
	roomServerName,
} from '@rocket.chat/federation-room';
import type { ClientSession } from 'mongodb';
import { delay, inject, singleton } from 'tsyringe';

import { ConfigService } from './config.service';
import type { EventNotifierService } from './event-notifier.service';
import { MatrixError } from '../matrix-error';
import { type EventAdmission, EventRepository, getStoredRoomId } from '../repositories/event.repository';
import { StateGraphRepository } from '../repositories/state-graph.repository';
import {
	encryptedReplacement,
	encryptedReply,
	encryptedThread,
	isRedactionAllowed,
	localEncryptedReplacement,
} from '../utils/event-relations';
import { pendingCancellation, verificationAdmission, verificationPeer } from '../utils/room-verification';
import { getStickyExpiresAt } from '../utils/sticky';

type StrippedEvent = {
	content: PduContent;
	sender: string;
	state_key?: string;
	type: PduType;
};

/*
 * event -> state id -> state map -> state service
 */

export class DuplicateRoomEventError extends Error {}

export class PartialStateResolutionError extends Error {
	constructor(event: PersistentEventBase) {
		const message = `Unable to process event, we don't have complete state yet (${event.toStrippedJson()})`;
		super(message);
	}
}

export class MissingAuthorizationEventsError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'MissingAuthorizationEventsError';
	}
}

export class UnknownRoomError extends Error {
	constructor(roomId: RoomID) {
		super(`Room ${roomId} does not exist`);
		this.name = 'UnknownRoomError';
	}
}

@singleton()
export class StateService {
	private readonly logger = createLogger('StateService');

	constructor(
		@inject(delay(() => StateGraphRepository))
		private readonly stateRepository: StateGraphRepository,
		@inject(delay(() => EventRepository))
		private readonly eventRepository: EventRepository,
		private readonly configService: ConfigService,
	) {}

	// reading room_version off raw content is unavoidable here: you need the version before
	// you can build the version aware wrapper that would otherwise hand it to you. this is
	// the only place that does it, so it is also where an unsupported version is caught
	private async findCreateEvent(roomId: RoomID) {
		const createEvent = await this.eventRepository.findByRoomIdAndType(roomId, 'm.room.create');
		if (!createEvent) {
			throw new UnknownRoomError(roomId);
		}

		const { room_version: roomVersion } = createEvent.event.content;
		if (!PersistentEventFactory.isSupportedRoomVersion(roomVersion)) {
			throw new UnsupportedRoomVersionError(`Room ${roomId} is at unsupported version ${roomVersion}`);
		}

		return { event: createEvent.event, roomVersion };
	}

	async getRoomVersion(roomId: RoomID): Promise<SupportedRoomVersion> {
		const { roomVersion } = await this.findCreateEvent(roomId);

		return roomVersion;
	}

	// the seam for anything derived from a room's create event. returns the version aware
	// wrapper rather than raw content so format changes (v11 moved the creator from
	// content to sender) stay inside the version classes instead of leaking to callers
	async getCreateEvent(roomId: RoomID): Promise<PersistentEventBase<RoomVersion, 'm.room.create'>> {
		const { event, roomVersion } = await this.findCreateEvent(roomId);

		return PersistentEventFactory.createFromRawEvent<'m.room.create'>(event, roomVersion);
	}

	/**
	 * the server whose user created the room. before v12 the room id names it; from v12 on it is
	 * only known if we hold the create event, otherwise undefined
	 */
	async getRoomOriginServer(roomId: RoomID): Promise<string | undefined> {
		const fromRoomId = roomServerName(roomId);
		if (fromRoomId) {
			return fromRoomId;
		}

		const createEvent = await this.eventRepository.findByRoomIdAndType(roomId, 'm.room.create');

		return createEvent ? extractDomainFromId(createEvent.event.sender) : undefined;
	}

	// helps with logging state
	private logState(label: string, state: State) {
		const printableState = Array.from(state.entries()).map(([key, value]) => {
			return {
				internalStateKey: key,
				strippedEvent: {
					state_key: value.stateKey,
					sender: value.sender,
					origin: value.origin,
					content: value.getContent(),
				},
			};
		});

		// TODO: change to debug later
		this.logger.info({ state: printableState }, label);
	}

	private async addToRoomGraph(event: PersistentEventBase, stateId: StateID, admission?: EventAdmission) {
		const result = await this.eventRepository.insertOrUpdateEventWithStateId(
			event.roomId,
			event.eventId,
			event.event,
			stateId,
			event.isPartial(),
			admission,
		);
		if (admission && !result.upsertedCount) throw new DuplicateRoomEventError('Matrix event already stored');
		await this.eventRepository.updateNextEventReferences(event.eventId, event.getPreviousEventIds(), admission?.session);
	}

	/** Missing state is not evidence that the viewer was outside the room. */
	async getEncryptedHistoryAbsences(roomId: string, userId: string, eventIds: string[]): Promise<string[]> {
		const originals = await this.eventRepository.encryptedOriginalStates(roomId, eventIds as EventID[]);
		if (!originals.length) return [];

		const stateIds = new Set(originals.map(({ stateId }) => stateId));
		const members = await this.stateRepository.membershipAtStates(roomId, userId, [...stateIds]);
		if (!members.length) return [];

		const membershipIds = new Set(members.map(({ eventId }) => eventId));
		const absent = new Set(await this.eventRepository.nonJoinedMembershipIds(roomId, userId, [...membershipIds]));
		const outside = new Set<StateID>();
		for (const { _id, eventId } of members) {
			if (absent.has(eventId)) outside.add(_id);
		}
		return originals.filter(({ stateId }) => outside.has(stateId)).map(({ _id }) => _id);
	}

	async getLatestEncryptedReplacement(roomId: string, originalEventId: string, sender: string) {
		const row = await this.eventRepository.latestEncryptedReplacement(roomId, originalEventId as EventID, sender);
		if (!row) return;
		return {
			eventId: row._id as string,
			sender,
			originServerTs: row.event.origin_server_ts,
			content: encryptedReplacement.parse(row.event.content),
		};
	}

	getEncryptedReplacementTarget(id: EventID) {
		return this.eventRepository.encryptedReplacementTarget(id);
	}

	async getEncryptedEventReceipt(id: string, digest: string) {
		if (!id || !digest) throw new MatrixError('M_INVALID_PARAM', 'Invalid Matrix message receipt');
		const record = await this.eventRepository.findAdmission(id);
		if (!record) return null;
		if (record.admission.digest !== digest) throw new MatrixError('M_RECEIPT_CONFLICT', 'Conflicting Matrix message receipt');
		return { eventId: record._id, originServerTs: record.event.origin_server_ts };
	}

	/** A receipt prevents a second send, but it does not grant ongoing access to a verification. */
	async authorizeVerificationReceipt(
		roomId: RoomID,
		eventId: EventID,
		sender: UserID,
		peer: string,
		authorize: (state: State, session: ClientSession) => Promise<void>,
	) {
		const version = await this.getRoomVersion(roomId);
		await this.eventRepository.withVerificationReceipt(roomId, eventId, sender, peer, async (pdu, session) => {
			const state = await this._mergeDivergentBranches(roomId, version, session);
			await checkEventAuthWithState(PersistentEventFactory.createFromRawEvent(pdu, version), state, this._getStore(version, session));
			await authorize(state, session);
		});
	}

	// at event isalways the stateId referenced for that event
	private async getStateIdAtEvent(event: PersistentEventBase, session?: ClientSession) {
		const stateId = await this.eventRepository.findStateIdByEventId(event.eventId, session);
		if (!stateId) {
			throw new Error(`Event ${event.eventId} not found in db, failed to fidn associated state id`);
		}

		return stateId;
	}

	async getLatestRoomState(roomId: RoomID): Promise<State> {
		const roomVersion = await this.getRoomVersion(roomId);

		const state = await this._mergeDivergentBranches(roomId, roomVersion);
		if (!state) {
			throw new Error(`No state found for room ${roomId}`);
		}

		return state;
	}

	async getLatestRoomState2(roomId: RoomID) {
		const state = await this.getLatestRoomState(roomId);
		return new RoomState(state);
	}

	public async getStrippedRoomState(roomId: RoomID): Promise<StrippedEvent[]> {
		const state = await this.getLatestRoomState(roomId);

		const strippedState: StrippedEvent[] = [];

		for (const event of state.values()) {
			strippedState.push(this.stripEvent(event));
		}

		return strippedState;
	}

	private stripEvent(event: PersistentEventBase): StrippedEvent {
		return {
			content: event.getContent(),
			sender: event.sender,
			state_key: event.stateKey,
			type: event.type,
		};
	}

	async getEvent(eventId: EventID) {
		const event = await this.eventRepository.findById(eventId);
		if (!event) {
			return null;
		}

		const roomVersion = await this.getRoomVersion(getStoredRoomId(event));

		const pdu = PersistentEventFactory.createFromRawEvent(event.event, roomVersion, event.partial);

		if (event.rejectCode !== undefined) {
			pdu.reject(event.rejectCode, event.rejectDetail?.reason ?? '', event.rejectDetail?.rejectedBy);
		}

		return pdu;
	}

	public _getStore(roomVersion: RoomVersion, session?: ClientSession): EventStore {
		const cache = new Map<string, PersistentEventBase>();

		const store: EventStore = {
			getEvents: async (eventIds: EventID[]): Promise<PersistentEventBase[]> => {
				if (eventIds.length === 0) {
					return [];
				}

				this.logger.debug({ eventIds }, 'fetching from db or cache');
				const events = [];
				const toFind: EventID[] = [];

				for (const eventId of eventIds) {
					const event = cache.get(eventId);
					if (event) {
						events.push(event);
						continue;
					}

					toFind.push(eventId);
				}

				const resultEventsCursor = this.eventRepository.findByIds(toFind, session);
				const resultEvents = await resultEventsCursor.toArray();
				const eventsFromStore = resultEvents.map((event) => {
					const e = PersistentEventFactory.createFromRawEvent(event.event, roomVersion);
					if (event.rejectCode) {
						e.reject(event.rejectCode, event.rejectDetail?.reason ?? '', event.rejectDetail?.rejectedBy ?? ('' as EventID));
					}
					cache.set(e.eventId, e);
					return e;
				});

				return events.concat(eventsFromStore);
			},
		};
		if (!session) return store;

		// The resolver can request several chains concurrently, but a transaction has one operation in flight.
		let previous: Promise<PersistentEventBase[]> | undefined;
		return {
			getEvents(ids) {
				const load = () => store.getEvents(ids);
				previous = previous ? previous.then(load) : load();
				return previous;
			},
		};
	}

	// roomVersion is optional: callers that already hold it save a lookup, everyone else
	// should not have to know rooms have versions at all
	async buildEvent<T extends PduType>(
		event: PduWithHashesAndSignaturesOptional<PduForType<T>>,
		roomVersion?: RoomVersion,
	): Promise<PersistentEventBase<RoomVersion, T>> {
		if (!roomVersion && !event.room_id) {
			throw new Error(`Cannot build ${event.type} without a room_id or a room version`);
		}
		const version = roomVersion ?? (await this.getRoomVersion(event.room_id as RoomID));
		const instance = PersistentEventFactory.createFromRawEvent<T>(event, version);
		await Promise.all([
			instance.event.auth_events.length === 0 && this.addAuthEvents(instance),
			instance.event.prev_events.length === 0 && this.addPrevEvents(instance),
		]);
		await this.signEvent(instance);

		return instance;
	}

	private async addAuthEvents(event: PersistentEventBase) {
		const state = await this.getLatestRoomState(event.roomId);

		const eventsNeeded = event.getAuthEventStateKeys();

		for (const stateKey of eventsNeeded) {
			const authEvent = state.get(stateKey);
			if (authEvent) {
				event.authedBy(authEvent);
			}
		}
	}

	async addPrevEvents(event: PersistentEventBase) {
		const roomVersion = await this.getRoomVersion(event.roomId);

		const prevEvents = await this.eventRepository.findLatestEvents(event.roomId);

		const events = [] as PersistentEventBase[];

		for (const prevEvent of prevEvents) {
			const e = PersistentEventFactory.createFromRawEvent(prevEvent.event, roomVersion);
			events.push(e);
		}

		event.addPrevEvents(events);
	}

	public async signEvent<T extends PersistentEventBase>(event: T) {
		if (process.env.NODE_ENV === 'test') return event;

		const signingKey = await this.configService.getSigningKey();

		const origin = this.configService.serverName;

		const result = await signEvent(
			// Before signing the event, the content hash of the event is calculated as described below. The hash is encoded using Unpadded Base64 and stored in the event object, in a hashes object, under a sha256 key.
			// ^^ is done already through redactedEvent fgetter
			// The event object is then redacted, following the redaction algorithm. Finally it is signed as described in Signing JSON, using the server's signing key (see also Retrieving server keys).
			event.redactedEvent as Pdu,
			signingKey[0],
			origin,
			false, // already passed through redactedEvent, hash is already part of this
		);

		const keyId = `${signingKey[0].algorithm}:${signingKey[0].version}`;

		event.addSignature(origin, keyId, result.signatures[origin][keyId]);

		return event;
	}

	private buildStateFromEvents(events: PersistentEventBase[]): State {
		const state: State = new Map();
		for (const event of events) {
			state.set(event.getUniqueStateIdentifier(), event);
		}
		return state;
	}

	private async buildStateFromStateMap(stateMap: Map<StateMapKey, EventID>, roomVersion: RoomVersion, session?: ClientSession) {
		if (stateMap.size === 0) {
			throw new Error('State map is empty, cannot build state');
		}

		const eventIds = stateMap.values().toArray();

		const events = await this.eventRepository.findByIds(eventIds, session).toArray();
		const state: State = new Map();
		for (const event of events) {
			const e = PersistentEventFactory.createFromRawEvent(event.event, roomVersion);
			state.set(e.getUniqueStateIdentifier(), e);
		}
		return state;
	}

	async saveRejectedEvent(event: PersistentEventBase, stateId: StateID) {
		if (!event.rejectCode) {
			throw new Error('Event is not rejected, no reject reason found in pdu');
		}

		await this.eventRepository.rejectEvent(
			event.roomId,
			event.eventId,
			event.event,
			stateId,
			event.rejectCode as RejectCode,
			event.rejectReason ?? 'unknown',
			event.rejectedBy,
		);
	}

	// saves a full/partial state
	// returns the final state id
	// notifier is a parameter (not a constructor dependency) because EventNotifierService
	// depends on this service for power-level diffs — injecting it would recreate the cycle
	async processInitialState(pdus: Pdu[], authChain: Pdu[], notifier: EventNotifierService) {
		// from v12 no event lists the create event in auth_events, so it may only be part of the state
		const create = authChain.find((pdu) => pdu.type === 'm.room.create') ?? pdus.find((pdu) => pdu.type === 'm.room.create');
		if (create?.type !== 'm.room.create') {
			throw new Error('No create event found in auth chain or state to save');
		}

		const version = create.content.room_version;
		if (!PersistentEventFactory.isSupportedRoomVersion(version)) {
			throw new UnsupportedRoomVersionError(`Cannot save state of a room at unsupported version ${version}`);
		}

		const createEvent = PersistentEventFactory.createFromRawEvent(create, version);
		checkEventAuthWithoutState(createEvent, []);

		// auth chain for whole state, if sorted by depth, should never have multiples with same branches
		// this confirms correct sorting and being able to save with correct state for each

		// build the map first because .. ?? feels iterative now but makes sense ig

		const authChainCache = new Map<EventID, PersistentEventBase>();
		for (const pdu of authChain) {
			const event = PersistentEventFactory.createFromRawEvent(pdu, version);
			if (!authChainCache.has(event.eventId)) {
				authChainCache.set(event.eventId, event);
			}
		}

		const eventCache = new Map<EventID, PersistentEventBase>();
		for (const pdu of pdus) {
			const event = PersistentEventFactory.createFromRawEvent(pdu, version);
			if (eventCache.has(event.eventId) || authChainCache.has(event.eventId)) {
				continue;
			}
			eventCache.set(event.eventId, event);
		}

		const store = this._getStore(version);

		// Collect IDs of events that already exist in the DB so we can skip re-emitting them.
		// This is important for re-join scenarios where the room already exists and most events
		// were already processed and emitted. Without this, we could send duplicated
		// join/leave/membership events and mess up room history.
		// IMPORTANT: this query must run BEFORE the create event is saved below, otherwise the
		// create event would be incorrectly treated as pre-existing and never notified.
		const allEventIds = [...authChainCache.keys(), ...eventCache.keys()];
		const existingEvents = await store.getEvents(allEventIds);
		const knownEventIds = new Set(existingEvents.map((e) => e.eventId));

		// handle create separately
		const stateId = await this.stateRepository.createDelta(createEvent, '' as StateID);
		await this.addToRoomGraph(createEvent, stateId);
		this.logger.info({ eventId: createEvent.eventId, roomId: createEvent.roomId, stateId }, 'create event saved');

		const getAuthEventStateMap = (e: PersistentEventBase) => {
			return e.getAuthEventIds().reduce((accum, curr) => {
				// every event should have it's auth events in the auth chain
				const event = authChainCache.get(curr);
				if (event) {
					accum.set(event.getUniqueStateIdentifier(), event);
				}
				return accum;
			}, new Map<StateMapKey, PersistentEventBase>());
		};

		const sortedEvents = Array.from(eventCache.values())
			.concat(Array.from(authChainCache.values()))
			.sort((e1, e2) => {
				if (e1.depth !== e2.depth) {
					return e1.depth - e2.depth;
				}

				if (e1.originServerTs !== e2.originServerTs) {
					return e1.originServerTs - e2.originServerTs;
				}

				return e1.eventId.localeCompare(e2.eventId);
			});

		let previousStateId = stateId;

		for await (const event of sortedEvents) {
			const authState = getAuthEventStateMap(event);
			try {
				await checkEventAuthWithState(event, authState, store);
			} catch (error) {
				this.logger.error({
					eventId: event.eventId,
					authEvents: event.getAuthEventIds(),
					msg: 'event failed auth check while saving state, this should not have happened while walking an auth chain, the chain is incorrect',
				});

				// propagating throw, at this point this is not supposed to fail, something is wrong with the state we received
				throw error;
			}

			// auth events themseleves can be partial at any point
			event.setPartial(
				// if some of the previous events are partial this one also needs to be partial
				event.getPreviousEventIds().some((id) => {
					const event = authChainCache.get(id) || eventCache.get(id);
					// event notseen
					if (!event) {
						return true;
					}

					// seen event is also partial
					return event.isPartial();
				}),
			);
			previousStateId = await this.stateRepository.createDelta(event, previousStateId);
			await this.addToRoomGraph(event, previousStateId);

			if (!knownEventIds.has(event.eventId)) {
				await notifier.notify(event);
			}
		}

		return previousStateId;
	}

	private async _neeedsProcessing<P extends PersistentEventBase>(event: P, session?: ClientSession): Promise<P | null> {
		const record = await this.eventRepository.findById(event.eventId, session);
		if (record?.partial) {
			// event is saved and is partial, pass it
			event.setPartial(true);
			return event;
		}

		const previousEvents = await this.eventRepository.findByIds(event.getPreviousEventIds(), session).toArray();
		if (previousEvents.length !== event.getPreviousEventIds().length) {
			// if we don't have all the previous events now, this is a partial state
			event.setPartial(true);
			return event;
		}

		if (previousEvents.some((e) => e.partial)) {
			// if any of the previouseventsis partial this is too
			event.setPartial(true);
			return event;
		}

		// isn't partial, check if already stored, then skip
		if (record) {
			// a stored rejection stands: skipping as handled would let callers act on the event as accepted
			if (record.rejectCode) {
				const reason = record.rejectDetail?.reason ?? 'previously rejected';
				event.reject(record.rejectCode, reason, record.rejectDetail?.rejectedBy);
				throw new StateResolverAuthorizationError(record.rejectCode, { rejectedEvent: event, reason });
			}

			return null;
		}

		return event;
	}

	async isRoomStatePartial(roomId: RoomID, session?: ClientSession) {
		const events = await this.eventRepository.findLatestEvents(roomId, session);
		const stateIds = new Set(events.map((e) => e.stateId));
		switch (stateIds.size) {
			case 0:
				return false;
			case 1: {
				const stateId = stateIds.values().toArray().pop();
				const delta = stateId && (await this.stateRepository.findOneById(stateId, session));
				if (!delta) {
					throw new Error(`No delta found for ${stateId}`);
				}
				return delta.partial;
			}
			default: {
				const deltas = this.stateRepository.findByStateIds(stateIds.values().toArray(), session);

				for await (const delta of deltas) {
					if (delta.partial) {
						return true;
					}
				}

				return false;
			}
		}
	}

	// handle received pdu from transaction
	// implements spec:https://spec.matrix.org/v1.12/server-server-api/#checks-performed-on-receipt-of-a-pdu
	// TODO: this is not state related, can and should accept timeline events too, move to event service?
	async handlePdu<P extends PersistentEventBase>(pdu: P): Promise<void> {
		await this.persistPdu(pdu);
	}

	/** Ordinary replies are timeline originals, so they can also start a thread. */
	private isThreadRoot(relation: unknown) {
		return relation === undefined || encryptedReply.shape['m.relates_to'].safeParse(relation).success;
	}

	private async isValidEncryptedReply(event: PersistentEventBase, session: ClientSession) {
		if (!event.isTimelineEvent() || event.rejected) return false;
		const targetId = encryptedReply.safeParse(event.getContent()).data?.['m.relates_to']['m.in_reply_to'].event_id;
		if (!targetId || targetId === event.eventId) return false;
		const target = await this.eventRepository.encryptedThreadTarget(event.roomId, targetId, session);
		return !!target && (this.isThreadRoot(target.relation) || encryptedThread.shape['m.relates_to'].safeParse(target.relation).success);
	}

	/** The root anchors a thread even when an inbound quote is no longer available. */
	async isValidEncryptedThread(event: PersistentEventBase, session?: ClientSession) {
		if (!event.isTimelineEvent() || event.rejected) return false;
		const relation = encryptedThread.safeParse(event.getContent()).data?.['m.relates_to'];
		if (!relation || relation.event_id === event.eventId) return false;
		const targetId = relation['m.in_reply_to']?.event_id;
		if (session && (!targetId || relation.is_falling_back === undefined)) return false;
		if (targetId === event.eventId) return false;
		const root = await this.eventRepository.encryptedThreadTarget(event.roomId, relation.event_id, session);
		if (!root || !this.isThreadRoot(root.relation)) return false;
		if (!targetId || targetId === relation.event_id) return true;
		const target = await this.eventRepository.encryptedThreadTarget(event.roomId, targetId, session);
		if (target) return encryptedThread.shape['m.relates_to'].safeParse(target.relation).data?.event_id === relation.event_id;
		if (session || relation.is_falling_back !== false) return false;

		const stored = await this.eventRepository.findById(targetId);
		return (
			!stored ||
			(stored.event.room_id === event.roomId && stored.event.type === 'm.room.encrypted' && !!stored.event.unsigned?.redacted_because)
		);
	}

	/** Inbound edits may precede the original; local senders must already have a live target. */
	private async validateEncryptedRelation(event: PersistentEventBase, session?: ClientSession) {
		const content = event.getContent<PduForType<'m.room.encrypted'>['content']>();
		const relation = content['m.relates_to'];
		if (relation?.rel_type !== 'm.replace') {
			if (!session || relation === undefined) return;
			const thread = relation?.rel_type === 'm.thread';
			if (!thread && relation?.rel_type && relation['m.in_reply_to'] === undefined) return;
			if (thread ? await this.isValidEncryptedThread(event, session) : await this.isValidEncryptedReply(event, session)) return;

			const reason = thread ? 'Invalid encrypted Matrix thread' : 'Invalid encrypted Matrix reply';
			event.reject(RejectCodes.ValidationError, reason);
			throw new StateResolverAuthorizationError(RejectCodes.ValidationError, { rejectedEvent: event, reason });
		}

		const schema = session ? localEncryptedReplacement : encryptedReplacement;
		const parsed = schema.safeParse(content);
		const target = parsed.data?.['m.relates_to'].event_id as EventID | undefined;
		if (target && event.isTimelineEvent() && !event.rejected) {
			if (!session || (await this.eventRepository.fenceEncryptedOriginal(session, event.roomId, target, event.sender))) return target;
		}
		if (session) {
			const reason = 'Invalid encrypted Matrix replacement';
			event.reject(RejectCodes.ValidationError, reason);
			throw new StateResolverAuthorizationError(RejectCodes.ValidationError, { rejectedEvent: event, reason });
		}
	}

	private async redactEncryptedTarget(redaction: PersistentEventBase, target: PersistentEventBase, session?: ClientSession) {
		const allowed = await isRedactionAllowed(redaction, target, {
			getStateBeforeEvent: (event) => this.getStateBeforeEvent(event, session),
		});
		const targetId = redaction.getRedacts();
		if (!allowed || !targetId) return false;

		const redacted = target.redactedEvent;
		redacted.unsigned = { ...redacted.unsigned, redacted_because: redaction.event };
		await this.eventRepository.redactEvent(targetId, redacted as Pdu, session);
		return true;
	}

	private async applyEncryptedRedaction(event: PersistentEventBase, session?: ClientSession) {
		const target = event.getRedacts();
		if (!target || event.isState()) return;
		let row = await this.eventRepository.findById(target, session);
		if (!row) {
			await this.eventRepository.deferRedaction(event.eventId, target, session);
			if (session) return;
			// A sibling may have arrived between the first lookup and the pending marker.
			row = await this.eventRepository.findById(target);
		}
		if (
			row?.event.type !== 'm.room.encrypted' ||
			row.rejectCode ||
			row.event.room_id !== event.roomId ||
			row.event.unsigned?.redacted_because
		)
			return;
		await this.redactEncryptedTarget(event, PersistentEventFactory.createFromRawEvent(row.event, event.version), session);
	}

	/** Sibling events can arrive in either order. Never announce a revision already removed by a permitted redaction. */
	private async applyEarlierRedaction(event: PersistentEventBase) {
		for await (const row of this.eventRepository.pendingRedactions(event.roomId, event.eventId)) {
			const redaction = PersistentEventFactory.createFromRawEvent(row.event, event.version);
			if (await this.redactEncryptedTarget(redaction, event)) {
				event.setUnsigned('redacted_because', row.event);
				return;
			}
		}
	}

	private async releaseInvitedVerification(event: PersistentEventBase, auth: PersistentEventBase[], state: State, session?: ClientSession) {
		if (!event.isMembershipEvent() || event.getMembership() !== 'join' || event.sender !== event.stateKey) return;
		if (event.origin !== this.configService.serverName) return;
		const invite = auth.find((e) => e.isMembershipEvent() && e.stateKey === event.sender && e.getMembership() === 'invite');
		if (!invite || verificationPeer(state, event.sender) !== invite.sender) return;
		await this.eventRepository.releaseInvitedVerification(event.roomId, invite.eventId, invite.sender, event.sender, session);
	}

	/** Inbound processing never starts delivery. Explicit relay may recover an accepted event from an older writer. */
	async persistPdu(pdu: PersistentEventBase, admission?: EventAdmission): Promise<State | undefined> {
		const session = admission?.session;
		if (pdu.isCreateEvent()) {
			this.logger.debug({ eventId: pdu.eventId }, 'handling create event');
			checkEventAuthWithoutState(pdu, []);

			const stateId = await this.stateRepository.createDelta(pdu, '' as StateID, session);

			await this.addToRoomGraph(pdu, stateId, admission);

			return;
		}

		const replacementOf = pdu.type === 'm.room.encrypted' ? await this.validateEncryptedRelation(pdu, session) : undefined;

		const event = await this._neeedsProcessing(pdu, session);
		if (!event) {
			if (admission?.receipt) throw new DuplicateRoomEventError('Matrix event already stored');
			if (!session) return;

			// A resident may relay a remote user's own join or leave, not arbitrary inbound traffic.
			if (pdu.origin !== this.configService.serverName) {
				if (!pdu.isMembershipEvent() || pdu.sender !== pdu.stateKey) return;
				const membership = pdu.getMembership();
				if (membership !== 'join' && membership !== 'leave') return;
			}
			const stored = await this.eventRepository.claimStoredRelay(pdu.eventId, session);
			if (!stored) return;
			if (PersistentEventBase.getContentHashString(stored.event) !== pdu.getContentHashString()) {
				throw new DuplicateRoomEventError('Stored Matrix event no longer matches the relay');
			}
			// Later joins must not expand the audience for a historical event.
			return this.getStateAtStateId(stored.stateId, pdu.version, session);
		}

		this.logger.debug({ eventId: event.eventId, type: event.type }, 'handling pdu');

		if (await this.isRoomStatePartial(event.roomId, session)) {
			throw new PartialStateResolutionError(event);
		}

		// handle create events separately
		// TODO: 1. Is a valid event, otherwise it is dropped. For an event to be valid, it must contain a room_id, and it must comply with the event format of that room version.
		// 2. Passes signature checks, otherwise it is dropped.
		// ^ done someplace else. move here? TODO:
		// 3. Passes hash checks, otherwise it is redacted before being processed further. same as 2
		// 4. Passes authorization rules based on the event’s auth events, otherwise it is rejected.

		const store = this._getStore(event.version, session);

		const authEventIds = event.getAuthEventIds();
		const authEvents = await store.getEvents(authEventIds);

		// not knowing an auth event is not the same as it denying this event, and rejecting here would be
		// permanent since a stored event is never processed again
		const foundAuthEventIds = new Set(authEvents.map((authEvent) => authEvent.eventId));
		const missingAuthEventIds = authEventIds.filter((authEventId) => !foundAuthEventIds.has(authEventId));
		if (missingAuthEventIds.length > 0) {
			throw new MissingAuthorizationEventsError(
				`Cannot authorize event ${event.eventId}, missing auth events ${missingAuthEventIds.join(', ')}`,
			);
		}

		try {
			// the auth_events themselves: duplicates, excess or rejected entries, entries from another room,
			// and from v12 a listed m.room.create
			checkEventAuthWithoutState(event, authEvents);

			await checkEventAuthWithState(event, this.buildStateFromEvents(authEvents), store);
		} catch (error) {
			if (error instanceof StateResolverAuthorizationError) {
				this.logger.warn({ error }, 'event not authorized');
				event.reject(error.code, error.reason, error.rejectedBy);

				// at this point potentially there is no state for this event, logic same
				// as for any state at event.
				// since auth events reject this event, it is also pointless to increase state chains
				// for a state that doesn't NEED to have state
				// latest events filter out rejected events anyway, therefore no need to be afraid of having no state id associated with an event here

				if (!admission) await this.saveRejectedEvent(event, '' as StateID);
			}

			throw error;
		}

		this.logger.debug({ eventId: event.eventId }, 'event authorized against auth events');

		// 5. Passes authorization rules based on the state before the event and store event, otherwise it is rejected.
		const verification = await this._resolveStateAtEvent(event, admission);
		if (admission?.verificationRecipient && verification?.recipient !== admission.verificationRecipient) {
			throw new MatrixError('M_FORBIDDEN', 'Invalid Matrix verification audience at event');
		}

		/*
		 * NOTE(Debdut):
		 * At this point the event was allowed in state AT THE TIME OF IT'S CREATION.
		 * which could make you think why not update the state with this event?
		 * I can not. Because it's not just about THIS part of the state needing change, this change can propagate
		 * a whole lot of changes down the road for all states.
		 * State resolution algorithm is SUPPOSED to handle this. Having two branches, merging them and giving the final correct state.
		 *
		 * When we receive an event out of order, instead of just accepting it, we later pass it through state resoltion,
		 * and this event becomes a new forward extrmity for the state graph.
		 *
		 * Spec does not dictate us having to have consistent state at all times, not to mention the complexity of doing so.
		 * If we try to , this would mean having to replay every single event from the point of this event until the end.
		 *
		 * Given that all events are always checked against latest state, we need to make sure the newest state is correct.
		 */

		// indicates the event was allowed at the state, we should save it as part of that state

		// 6. Passes authorization rules based on the current state of the room, otherwise it is “soft failed”.

		// if event already rejected, can skip soft fail check
		// if we are here, means the event is technically "valid", in other words when the event came into existence, nothing was wrong with it, possibly we received it much later.
		// soft fail check is about if the event even passes auth rules based on current state, if not means, again, event valid, but doesn't matter because current state doesn't allow it, something changed in between, no need to worry about it.

		const roomVersion = event.version;

		this.logger.debug({ eventId: event.eventId }, 'validating against latest state');

		// 6. Passes authorization rules based on the current state of the room, otherwise it is “soft failed”.

		// we in memory figure out what the state is NOW
		const state = await this._mergeDivergentBranches(event.roomId, roomVersion, session);

		if (state.get(event.getUniqueStateIdentifier())?.eventId === event.eventId) {
			await this.releaseInvitedVerification(event, authEvents, state, session);
			return state;
		}

		try {
			await checkEventAuthWithState(event, state, store);
			if (verification) await this.eventRepository.acceptVerification(event.eventId, verification, session);
			const cancelled = pendingCancellation(event);
			if (cancelled) await this.eventRepository.cancelInvitedVerification(event.roomId, cancelled, event.sender, session);
			if (event.type === 'm.room.redaction') {
				await this.applyEncryptedRedaction(event, session);
			} else if (event.type === 'm.room.encrypted') {
				if (!session) await this.applyEarlierRedaction(event);
				if (replacementOf) await this.eventRepository.acceptEncryptedReplacement(event.eventId, replacementOf, session);
			}
			return state;
		} catch (error) {
			if (error instanceof StateResolverAuthorizationError) {
				// soft fail
				// TODO: separate flag for soft fail?
				this.logger.warn({ error }, 'event soft failed');
				if (getStickyExpiresAt(event.event, Date.now()) !== undefined) {
					// it stays hidden even if the room state later allows it while it would still be sticky
					this.logger.warn({ eventId: event.eventId, roomId: event.roomId, sender: event.sender }, 'sticky event soft failed');
				}
				event.reject(error.code, error.reason, error.rejectedBy);
				if (!admission) await this.saveRejectedEvent(event, await this.getStateIdAtEvent(event));
			}

			throw error;
		}
	}

	// // privating because want to limit events loaded in memory at once for large rooms
	// private async *getMembersOfRoom(roomId: string) {
	// 	const membersFromStateId = await this.getLatestStateIdForRoom(roomId);

	// 	const stateMappingsCursor =
	// 		await this.stateRepository.findByRoomIdAndIdentifiersAndStateId(
	// 			roomId,
	// 			// TODO: why it must to end whit `:` ?
	// 			/^m\.room\.member:/,
	// 			membersFromStateId,
	// 		);

	// 	for await (const stateMapping of stateMappingsCursor) {
	// 		const event = await this.eventRepository.findById(
	// 			stateMapping.delta.eventId,
	// 		);
	// 		if (!event) {
	// 			this.logger.warn(
	// 				{
	// 					eventId: stateMapping.delta.eventId,
	// 					roomId: roomId,
	// 				},
	// 				'event not found for member state mapping, possibly a bug',
	// 			);
	// 			continue;
	// 		}

	// 		const rawEvent = event.event;

	// 		if (
	// 			rawEvent.type === 'm.room.member' &&
	// 			rawEvent.content.membership === 'join'
	// 		) {
	// 			yield rawEvent.state_key;
	// 		}
	// 	}
	// }

	// async getServersInRoom(roomId: string) {
	// 	const servers = new Set<string>();
	// 	for await (const member of this.getMembersOfRoom(roomId)) {
	// 		const server = extractDomainFromId(member);
	// 		if (server) {
	// 			servers.add(server);
	// 		}
	// 	}

	// 	return servers.values().toArray();
	// }

	async getStateAtStateId(stateId: StateID, roomVersion: RoomVersion, session?: ClientSession) {
		const stateMap = await this.stateRepository.buildStateMapById(stateId, session);
		if (!stateMap) {
			throw new Error(`getStateAtStateId: no state map found for state id ${stateId}`);
		}

		return this.buildStateFromStateMap(stateMap, roomVersion, session);
	}

	// async getStateBeforeEvent(event: PersistentEventBase): Promise<State> {
	// 	const stateId = await this.getStateIdBeforeEvent(event);
	// 	return this.getStateAtStateId(stateId, event.version);
	// }
	async getServerSetInRoom(roomId: RoomID, roomState?: State) {
		const state = roomState ?? (await this.getLatestRoomState(roomId));

		const servers = new Set<string>();

		for (const event of state.values()) {
			if (!event.isMembershipEvent() || event.getMembership() !== 'join') {
				continue;
			}

			try {
				const server = extractDomainFromId(event.stateKey as string);
				if (server) {
					servers.add(server);
				}
			} catch (error) {
				this.logger.error({
					err: error,
					eventId: event.eventId,
					msg: 'error extracting server',
				});
			}
		}

		return servers;
	}

	async isUserJoined(roomId: RoomID, userId: UserID): Promise<boolean> {
		try {
			const state = await this.getLatestRoomState2(roomId);
			return state.isUserInRoom(userId);
		} catch (error) {
			if (error instanceof UnknownRoomError) {
				return false;
			}
			throw error;
		}
	}

	async getJoinedServers(roomId: RoomID): Promise<string[]> {
		try {
			return Array.from(await this.getServerSetInRoom(roomId));
		} catch (error) {
			if (error instanceof UnknownRoomError) {
				return [];
			}
			throw error;
		}
	}

	private async _isSameChain(stateIds: StateID[], session?: ClientSession) {
		const stateDocs = await this.stateRepository.findByStateIds(stateIds, session).toArray();

		const chainIds = new Set<string>();
		const depths = new Set<number>();

		for (const stateDoc of stateDocs) {
			chainIds.add(stateDoc.chainId);
			depths.add(stateDoc.depth);
		}

		return chainIds.size === 1 /* same chain */ && depths.size === stateIds.length /* no branches */;
	}

	private async _resolveState(stateIds: StateID[], roomVersion: RoomVersion, session?: ClientSession): Promise<State> {
		if (await this._isSameChain(stateIds, session)) {
			// pick the latest id from the chain, that's the state to use
			const latestDelta = await this.stateRepository.findLatestByStateIds(stateIds, session);
			if (!latestDelta) {
				throw new Error(`Failed to find latest state id from list ${stateIds}`);
			}

			return this.getStateAtStateId(latestDelta._id, roomVersion, session);
		}

		let states: State[];
		if (session) {
			states = [];
			// eslint-disable-next-line no-await-in-loop -- MongoDB forbids concurrent operations in one transaction.
			for (const id of stateIds) states.push(await this.getStateAtStateId(id, roomVersion, session));
		} else {
			states = await Promise.all(stateIds.map((id) => this.getStateAtStateId(id, roomVersion)));
		}

		const state = await resolveStateV2Plus(
			states,
			this._getStore(roomVersion, session),
			PersistentEventFactory.getCapabilities(roomVersion).stateResolution,
		);

		return state;
	}

	private async _resolveAndSaveState(stateIds: StateID[], roomVersion: RoomVersion, session?: ClientSession) {
		const state = await this._resolveState(stateIds, roomVersion, session);

		const stateId = await this.stateRepository.createSnapshot(state.values().toArray(), session);

		return { stateId, state };
	}

	async _resolveStateAtEvent(event: PersistentEventBase, admission?: EventAdmission) {
		const session = admission?.session;
		const stateIdList = this.eventRepository.findStateIdsByEventIds(event.getPreviousEventIds(), session);
		const stateIds = new Set<StateID>();
		for await (const record of stateIdList) {
			stateIds.add(record.stateId);
		}

		if (stateIds.size === 0) {
			this.logger.debug(
				{
					eventId: event.eventId,
					previousEvents: event.getPreviousEventIds(),
				},
				'previous events',
			);
			throw new Error(`no previous state for event ${event.eventId}`);
		}

		if (event.isPartial()) {
			// walked over to this, since we have the state at this event, toggle event to be not partial any longer
			this.logger.debug({ eventId: event.eventId }, 'completing state at event');
			// previous states by this point should NOT be partial
			event.setPartial(!event.isPartial());
		}

		// different stateids, may need to run state resolution
		if (stateIds.size > 1) {
			const { stateId, state } = await this._resolveAndSaveState(stateIds.values().toArray(), event.version, session);

			// save the event with this state
			// this is more like "state before event"
			// but for timeline events, it's all the same
			await this.addToRoomGraph(event, stateId, admission);
			try {
				await checkEventAuthWithState(event, state, this._getStore(event.version, session));
			} catch (error) {
				if (error instanceof StateResolverAuthorizationError) {
					event.reject(error.code, error.reason, error.rejectedBy);
					// reject the event but save with the stateid already set, technically not needed anymore
					if (!admission) await this.saveRejectedEvent(event, stateId);
				}

				throw error;
			}

			// move pointer forward for state events
			if (event.isState()) {
				const deltaId = await this.stateRepository.createDelta(event, stateId, session);
				await this.eventRepository.updateStateId(event.eventId, deltaId, session);
			}

			return verificationAdmission(event, state, stateId);
		}

		// one state, check auth against it

		const [stateId] = stateIds.values().toArray();
		if (!stateId) {
			throw new Error('unreachable');
		}
		const state = await this.getStateAtStateId(stateId, event.version, session);
		const authState = new Map<StateMapKey, PersistentEventBase>();
		for (const key of event.getAuthEventStateKeys()) {
			const authEvent = state.get(key);
			if (authEvent) {
				authState.set(authEvent.getUniqueStateIdentifier(), authEvent);
			}
		}

		const authEventIdsInEvent = new Set(event.getAuthEventIds());

		const authEventsWeHaveSeen = Array.from(authState.values()).map((e) => e.eventId);

		if (
			authEventIdsInEvent.size !== authEventsWeHaveSeen.length ||
			authEventIdsInEvent.difference(new Set(authEventsWeHaveSeen)).size !== 0
		) {
			this.logger.debug(
				{
					authEventsWeHaveSeen,
					authEventsInEvent: Array.from(authEventIdsInEvent.values()),
				},
				'auth events differ from event to our state, checking against state',
			);
			try {
				await checkEventAuthWithState(event, authState, this._getStore(event.version, session));
			} catch (error) {
				if (error instanceof StateResolverAuthorizationError) {
					this.logger.warn({ error }, 'event not authorized against state');
					event.reject(error.code, error.reason, error.rejectedBy);
					// same state, save against it
					if (!admission) await this.saveRejectedEvent(event, stateId);
				}

				throw error;
			}
		}

		this.logger.debug({ eventId: event.eventId, stateId }, "event authorized against event's state");

		if (event.isTimelineEvent()) {
			// associate the event with the "previous state"
			await this.addToRoomGraph(event, stateId, admission);
			return verificationAdmission(event, state, stateId);
		}

		if (event.isState()) {
			// forward the pointer
			const deltaId = await this.stateRepository.createDelta(event, stateId, session);
			await this.addToRoomGraph(event, deltaId, admission);
		}
	}

	async _mergeDivergentBranches(roomId: RoomID, roomVersion_?: RoomVersion, session?: ClientSession) {
		const roomVersion = roomVersion_ || (await this.getRoomVersion(roomId));
		const records = await this.eventRepository.findLatestEvents(roomId, session);
		this.logger.debug({ roomId, events: records.map((r) => r._id) }, 'current latest events');
		const stateIds = new Set<StateID>();
		for (const record of records) {
			stateIds.add(record.stateId);
		}

		if (stateIds.size === 1) {
			// all pointing to the same state, no need to merge
			return this.getStateAtStateId(records[0].stateId, roomVersion, session);
		}

		const state = await this._resolveState(stateIds.values().toArray(), roomVersion, session);

		// if a new event says any of these events to be a previous event, we need the correct state for the event.
		// can not just update the state each events point to here, we must do it when a new event actually merges these branches
		// this state is not saved

		return state;
	}

	async getStateBeforeEvent(event: PersistentEventBase, session?: ClientSession) {
		const stateId = await this.getStateIdAtEvent(event, session);

		if (event.isTimelineEvent()) {
			return this.getStateAtStateId(stateId, event.version, session);
		}

		if (!event.isState()) {
			throw new Error('invalid event type');
		}

		const stateMap = await this.stateRepository.buildPreviousStateMapById(stateId);
		if (!stateMap) {
			throw new Error(`No state found for event ${event.eventId}`);
		}

		return this.buildStateFromStateMap(stateMap, event.version);
	}

	async getStateAtEvent(event: PersistentEventBase) {
		const stateId = await this.getStateIdAtEvent(event);

		return this.getStateAtStateId(stateId, event.version);
	}

	// TODO: remove this
	async findStateAtEvent(eventId: EventID) {
		const event = await this.getEvent(eventId);
		if (!event) {
			throw new Error(`EVent ${eventId} not found`);
		}

		return this.getStateAtEvent(event);
	}

	async getAllPublicRoomIdsAndNames() {
		const createEvents = await this.eventRepository.findByType('m.room.create');

		const result = [] as { name: string; room_id: RoomID }[];

		for await (const create of createEvents) {
			const roomId = getStoredRoomId(create);
			// TODO: exclude memberships here
			const state = await this.getLatestRoomState2(roomId);
			if (!state.isPublic()) {
				continue;
			}

			result.push({ name: state.name, room_id: roomId });
		}

		return result;
	}

	async getAllRoomIds() {
		const createEvents = await this.eventRepository.findByType('m.room.create');

		const result = [] as RoomID[];

		for await (const create of createEvents) {
			result.push(getStoredRoomId(create));
		}

		return result;
	}

	async getPartialEvents(roomId: RoomID) {
		const roomVersion = await this.getRoomVersion(roomId);
		return this.eventRepository
			.findPartialsByRoomId(roomId)
			.map((rec) => PersistentEventFactory.createFromRawEvent(rec.event, roomVersion, rec.partial))
			.toArray();
	}
}
