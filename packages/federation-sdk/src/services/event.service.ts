import type { BaseEDU, EventStagingStore, PresenceEDU, ReceiptEDU, TypingEDU, EventStore } from '@rocket.chat/federation-core';
import { isPresenceEDU, isReceiptEDU, isTypingEDU, checkSignAndHashes, createLogger } from '@rocket.chat/federation-core';
import { encodeCanonicalJson } from '@rocket.chat/federation-crypto';
import {
	type EventID,
	type Pdu,
	type PduForType,
	type PduType,
	type PersistentEventBase,
	PersistentEventFactory,
	RoomID,
	RoomVersion,
	getAuthChain,
} from '@rocket.chat/federation-room';
import { delay, inject, singleton } from 'tsyringe';

import { ConfigService } from './config.service';
import { E2EEService } from './e2ee.service';
import { EventEmitterService } from './event-emitter.service';
import { EventNotifierService } from './event-notifier.service';
import { ServerService } from './server.service';
import { StateService } from './state.service';
import { StickyEventService } from './sticky-event.service';
import { StagingAreaQueue } from '../queues/staging-area.queue';
import { EventStagingRepository } from '../repositories/event-staging.repository';
import { EventRepository, getStoredRoomId } from '../repositories/event.repository';
import { getEventSchemaForType } from '../utils/event-schemas';
import { canReadHistoryAtEvent } from '../utils/history-visibility';

// every room version caps both: https://spec.matrix.org/v1.19/rooms/v1/#event-format
const MAX_PREV_EVENTS = 20;
const MAX_AUTH_EVENTS = 10;
// https://spec.matrix.org/v1.19/client-server-api/#size-limits
const MAX_PDU_SIZE = 65536;
const MAX_LOGGED_SCHEMA_ISSUES = 10;
const MAX_LOGGED_FIELD_LENGTH = 255;

/** identifies a rejected PDU in the logs without copying contents of unbounded size into them */
function summarizeEventForLog(event: Pdu) {
	const field = (value: unknown) => (typeof value === 'string' ? value.slice(0, MAX_LOGGED_FIELD_LENGTH) : typeof value);

	return {
		type: field(event.type),
		room_id: field(event.room_id),
		sender: field(event.sender),
	};
}

export interface AuthEventParams {
	roomId: string;
	senderId: string;
}

@singleton()
export class EventService {
	private readonly logger = createLogger('EventService');

	private currentTransactions = new Set<string>();

	constructor(
		private readonly configService: ConfigService,
		private readonly stagingAreaQueue: StagingAreaQueue,
		private readonly stateService: StateService,
		private readonly serverService: ServerService,
		private readonly eventEmitterService: EventEmitterService,
		@inject(delay(() => EventRepository))
		private readonly eventRepository: EventRepository,
		@inject(delay(() => EventStagingRepository))
		private readonly eventStagingRepository: EventStagingRepository,
		private readonly eventNotifierService: EventNotifierService,
		private readonly stickyEventService: StickyEventService,
		private readonly e2ee: E2EEService,
	) {}

	async getEventById<T extends PduType, P extends EventStore<PduForType<T>>>(eventId: EventID, type?: T): Promise<P | null> {
		if (type) {
			return (this.eventRepository.findByIdAndType(eventId, type) ?? null) as Promise<P>;
		}
		return (this.eventRepository.findById(eventId) ?? null) as Promise<P>;
	}

	async getEventForFederation(eventId: EventID, serverName: string): Promise<Pdu | null> {
		const stored = await this.eventRepository.findById(eventId);
		if (!stored) return null;

		const { event, stateId } = stored;
		if ('state_key' in event && typeof event.state_key === 'string') return event;

		const version = await this.stateService.getRoomVersion(getStoredRoomId(stored));
		if (stateId && !stored.partial && !stored.outlier && !stored.rejectCode) {
			const state = await this.stateService.getStateAtStateId(stateId, version);
			if (canReadHistoryAtEvent(state, serverName)) return event;
		}

		// Keep the signed content hash even when the stored PDU was already redacted.
		return PersistentEventFactory.createFromRawEvent(event, version).redactedRawEvent as Pdu;
	}

	// which event a redaction targets. consumers must not read the field themselves: it is a top
	// level field before room v11 and lives in content from v11 on, and only the room knows which
	async getRedactionTarget(eventId: EventID): Promise<EventID | undefined> {
		const redaction = await this.getEventById(eventId, 'm.room.redaction');
		if (!redaction) {
			this.logger.warn(`No redaction event found with id ${eventId}`);
			return undefined;
		}

		const roomVersion = await this.stateService.getRoomVersion(redaction.event.room_id);

		return PersistentEventFactory.createFromRawEvent(redaction.event, roomVersion).getRedacts();
	}

	async checkIfEventsExists(eventIds: EventID[]): Promise<{ missing: EventID[]; found: EventID[] }> {
		// TODO, return only the IDs, not the full events
		const eventsCursor = this.eventRepository.findByIds(eventIds);
		const events = await eventsCursor.toArray();

		return eventIds.reduce(
			(acc: { missing: EventID[]; found: EventID[] }, id) => {
				const event = events.find((event) => event._id === id);

				if (event) {
					acc.found.push(event._id);
				} else {
					acc.missing.push(id);
				}

				return acc;
			},
			{ missing: [], found: [] },
		);
	}

	async getLeastDepthEventForRoom(roomId: string): Promise<EventStagingStore | null> {
		return this.eventStagingRepository.getLeastDepthEventForRoom(roomId);
	}

	/**
	 * Mark an event as no longer staged
	 */
	async markEventAsUnstaged(event: EventStagingStore): Promise<void> {
		await this.eventStagingRepository.removeByEventId(event._id);
	}

	async processIncomingTransaction({ origin, pdus, edus }: { origin: string; pdus: Pdu[]; edus?: BaseEDU[] }): Promise<void> {
		if (!Array.isArray(pdus)) {
			throw new Error('pdus must be an array');
		}

		if (edus && !Array.isArray(edus)) {
			throw new Error('edus must be an array');
		}

		const totalPdus = pdus.length;
		const totalEdus = edus?.length || 0;

		if (totalPdus > 50 || totalEdus > 100) {
			throw new Error('too-many-events');
		}

		// only one current transaction per origin is allowed
		if (this.currentTransactions.has(origin)) {
			throw new Error('too-many-concurrent-transactions');
		}

		try {
			this.currentTransactions.add(origin);

			// process both PDU and EDU in "parallel" to no block EDUs due to heavy PDU operations
			await Promise.all([this.processIncomingPDUs(origin, pdus), edus && this.processIncomingEDUs(origin, edus)]);
		} finally {
			this.currentTransactions.delete(origin);
		}
	}

	async processIncomingPDUs(origin: string, pdus: Pdu[]): Promise<void> {
		// organize events by room id
		const eventsByRoomId = new Map<RoomID, Pdu[]>();
		for (const event of pdus) {
			const roomId = event.room_id;
			// only a v12+ create event lacks a room_id, and a create never legitimately arrives in a transaction
			if (!roomId) {
				this.logger.warn({ origin, type: event.type }, 'Dropping received PDU without room_id');
				continue;
			}
			if (!eventsByRoomId.has(roomId)) {
				eventsByRoomId.set(roomId, []);
			}
			eventsByRoomId.get(roomId)?.push(event);
		}

		const roomIdToRoomVersionmap = new Map<string, RoomVersion>();
		const getRoomVersion = async (roomId: RoomID) => {
			if (roomIdToRoomVersionmap.has(roomId)) {
				return roomIdToRoomVersionmap.get(roomId) as RoomVersion;
			}

			const roomVersion = await this.stateService.getRoomVersion(roomId);

			roomIdToRoomVersionmap.set(roomId, roomVersion);

			return roomVersion;
		};

		// process each room's events in parallel
		// TODO implement a concurrency limit
		await Promise.all(
			Array.from(eventsByRoomId.entries()).map(async ([roomId, events]) => {
				for await (const event of events) {
					try {
						await this.validateEvent(event, roomId);
					} catch (err) {
						// this is a very specific use case where a remove server invites and then bans/kicks a user,
						// we need to emit something so the client can update the membership status to rejected instead of invite
						if (
							err instanceof Error &&
							err.name === 'UnknownRoomError' &&
							event.type === 'm.room.member' &&
							typeof event.state_key === 'string' &&
							Number.isSafeInteger(event.depth) &&
							['ban', 'leave'].includes(event.content.membership)
						) {
							await this.eventRepository.withdrawPendingInvites(roomId, event.state_key, origin, event.depth);
							await this.eventEmitterService.emit('homeserver.matrix.membership.rejected', {
								event,
								reason: err.message,
							});
						} else {
							this.logger.error({
								msg: 'Event validation failed',
								origin,
								event: summarizeEventForLog(event),
								err,
							});
						}
						continue;
					}

					const roomVersion = await getRoomVersion(roomId);

					const pdu = PersistentEventFactory.createFromRawEvent(event, roomVersion);

					const { eventId } = pdu;

					const existing = await this.eventRepository.findById(eventId);
					if (existing) {
						this.logger.info(`Ignoring received event ${eventId} which we have already seen`);

						// TODO we may need to check if an event is an outlier and re-process it
						continue;
					}

					// save the event as staged to be processed
					await this.eventStagingRepository.create(eventId, origin, event);

					// TODO change this to call stagingAreaService directly (line above)
					this.stagingAreaQueue.enqueue(roomId);
				}
			}),
		);
	}

	private async validateEvent(event: Pdu, roomId: RoomID): Promise<void> {
		// rejecting an oversized PDU must cost the same as rejecting a small one, so its bounds are
		// checked before anything whose cost grows with its contents
		const boundsErrors = this.validateEventBounds(event);
		if (boundsErrors.length > 0) {
			throw new Error(`M_INVALID_EVENT: ${boundsErrors.join('; ')}`);
		}

		const roomVersion = await this.stateService.getRoomVersion(roomId);

		if (event.type === 'm.room.member' && event.content.membership === 'invite' && 'third_party_invite' in event.content) {
			throw new Error('Third party invites are not supported');
		}

		const origin = event.sender.split(':').pop();
		if (!origin) {
			throw new Error('Event sender is missing domain');
		}

		const eventSchema = getEventSchemaForType(event.type, roomVersion);

		const validationResult = eventSchema.safeParse(event);
		if (!validationResult.success) {
			const { issues } = validationResult.error;
			this.logger.error({
				msg: 'Event failed schema validation',
				issueCount: issues.length,
				issues: issues.slice(0, MAX_LOGGED_SCHEMA_ISSUES).map(({ code, path, message }) => ({
					code,
					path: path.map(String).join('.'),
					message,
				})),
			});

			throw new Error('M_SCHEMA_VALIDATION_FAILED');
		}

		const validateErrors = this.validateEventByType(event);
		if (validateErrors.length > 0) {
			this.logger.error({
				msg: 'Create event validation failed',
				errors: validateErrors,
			});

			throw new Error('M_INVALID_EVENT');
		}

		if (!event.hashes && !event.signatures) {
			throw new Error('M_MISSING_SIGNATURES_OR_HASHES');
		}

		await checkSignAndHashes(
			event,
			origin,
			(origin, key) => {
				return this.serverService.getPublicKey(origin, key);
			},
			roomVersion,
		);
	}

	private async processIncomingEDUs(origin: string, edus: BaseEDU[]): Promise<void> {
		this.logger.debug(`Processing ${edus.length} incoming EDUs`);

		for await (const edu of edus) {
			// A failed durable write must fail the transaction so the sending server retries.
			if (edu?.edu_type === 'm.direct_to_device' || edu?.edu_type === 'm.device_list_update' || edu?.edu_type === 'm.signing_key_update') {
				await this.e2ee.receive(origin, edu);
				continue;
			}

			try {
				await this.processEDU(edu);
			} catch (error) {
				this.logger.error({
					msg: 'Error processing incoming EDU',
					edu,
					err: error,
				});
				// Continue processing other EDUs even if one fails
			}
		}
	}

	private async processEDU(edu: BaseEDU): Promise<void> {
		const { origin } = edu;

		if (isTypingEDU(edu)) {
			await this.processTypingEDU(edu, origin);
			return;
		}
		if (isPresenceEDU(edu)) {
			await this.processPresenceEDU(edu, origin);
		}
		if (isReceiptEDU(edu)) {
			await this.processReceiptEDU(edu);
		}
	}

	private async processTypingEDU(typingEDU: TypingEDU, origin?: string): Promise<void> {
		const config = this.configService.getConfig('edu');
		if (!config.processTyping) {
			return;
		}

		const { room_id, user_id, typing } = typingEDU.content;

		if (!room_id || !user_id || typeof typing !== 'boolean') {
			this.logger.warn('Invalid typing EDU content, missing room_id, user_id, or typing');
			return;
		}

		this.logger.debug(`Processing typing notification for room ${room_id}: ${user_id} (typing: ${typing})`);

		await this.eventEmitterService.emit('homeserver.matrix.typing', {
			room_id,
			user_id,
			typing,
			origin,
		});
	}

	private async processPresenceEDU(presenceEDU: PresenceEDU, origin?: string): Promise<void> {
		const config = this.configService.getConfig('edu');
		if (!config.processPresence) {
			return;
		}

		const { push } = presenceEDU.content;

		if (!push || !Array.isArray(push)) {
			this.logger.warn('Invalid presence EDU content, missing push array');
			return;
		}

		for await (const presenceUpdate of push) {
			if (!presenceUpdate.user_id || !presenceUpdate.presence) {
				this.logger.warn('Invalid presence update, missing user_id or presence');
				continue;
			}

			this.logger.debug(
				`Processing presence update for ${presenceUpdate.user_id}: ${presenceUpdate.presence}${
					presenceUpdate.last_active_ago !== undefined ? ` (${presenceUpdate.last_active_ago}ms ago)` : ''
				}`,
			);

			await this.eventEmitterService.emit('homeserver.matrix.presence', {
				user_id: presenceUpdate.user_id,
				presence: presenceUpdate.presence,
				last_active_ago: presenceUpdate.last_active_ago,
				origin,
			});
		}
	}

	private async processReceiptEDU(receiptEDU: ReceiptEDU): Promise<void> {
		const config = this.configService.getConfig('edu');

		// turned on by default, so if undefined we should process receipts
		if (config.processReceipt === false) {
			return;
		}

		const { content } = receiptEDU;

		if (!content || typeof content !== 'object') {
			this.logger.warn('Invalid receipt EDU content, missing or invalid content');
			return;
		}

		// Loop through each room in the receipt EDU
		for await (const [roomId, roomReceipts] of Object.entries(content)) {
			if (!roomReceipts?.['m.read']) {
				this.logger.warn(`Invalid receipt EDU for room ${roomId}, missing m.read`);
				continue;
			}

			const readReceipts = roomReceipts['m.read'];

			// Loop through each user's read receipt in this room
			for await (const [userId, receiptData] of Object.entries(readReceipts)) {
				if (!receiptData?.event_ids || !Array.isArray(receiptData.event_ids)) {
					this.logger.warn(`Invalid receipt data for user ${userId} in room ${roomId}, missing event_ids`);
					continue;
				}

				const { event_ids, data } = receiptData;

				this.logger.debug({ roomId, userId, event_ids, thread_id: data.thread_id }, 'Processing read receipt');

				await this.eventEmitterService.emit('homeserver.matrix.receipt', {
					room_id: roomId,
					user_id: userId,
					event_ids,
					ts: data.ts,
					thread_id: data.thread_id,
				});
			}
		}
	}

	private validateEventBounds(event: Pdu): string[] {
		const errors: string[] = [];

		// an excessive number of prev_events or auth_events could cause a huge state resolution
		// or cascade of event fetches
		if (Array.isArray(event.prev_events) && event.prev_events.length > MAX_PREV_EVENTS) {
			errors.push(`Event must not have more than ${MAX_PREV_EVENTS} prev_events`);
		}
		if (Array.isArray(event.auth_events) && event.auth_events.length > MAX_AUTH_EVENTS) {
			errors.push(`Event must not have more than ${MAX_AUTH_EVENTS} auth_events`);
		}

		// the size is only worth measuring once the arrays are known to be small
		if (errors.length === 0 && Buffer.byteLength(encodeCanonicalJson(event)) > MAX_PDU_SIZE) {
			errors.push(`Event must not be larger than ${MAX_PDU_SIZE} bytes`);
		}

		return errors;
	}

	private validateEventByType(event: Pdu): string[] {
		const errors: string[] = [];

		if (event.type !== 'm.room.create') {
			if (!Array.isArray(event.prev_events) || event.prev_events.length === 0) {
				errors.push('Event must reference previous events (prev_events)');
			} else if (new Set(event.prev_events).size !== event.prev_events.length) {
				// the event id is hashed over de-duplicated lists, so such an event could never get its sender's id
				errors.push('Event must not list duplicate prev_events');
			}
			// the schema leaves auth_events optional, but an empty list is valid (a v12 creator's first join)
			if (!Array.isArray(event.auth_events)) {
				errors.push('Event must list its auth_events');
			} else if (new Set(event.auth_events).size !== event.auth_events.length) {
				errors.push('Event must not list duplicate auth_events');
			}
		} else {
			if (event.prev_events && event.prev_events.length > 0) {
				errors.push('Create event must not have prev_events');
			}

			if (event.auth_events && event.auth_events.length > 0) {
				errors.push('Create event must not have auth_events');
			}

			const roomVersion = event.content?.room_version;
			if (!roomVersion) {
				errors.push('Create event must specify a room_version');
			} else if (!PersistentEventFactory.isSupportedRoomVersion(roomVersion)) {
				errors.push(`Unsupported room version: ${roomVersion}`);
			} else if (PersistentEventFactory.getCapabilities(roomVersion).roomIdFormat === 'create-event-hash') {
				if (event.room_id !== undefined) {
					errors.push(`Create event must not have a room_id in room version ${roomVersion}`);
				}
			} else if (!event.room_id) {
				errors.push('Create event must have a room_id');
			} else if (event.sender) {
				const roomDomain = this.extractDomain(event.room_id);
				const senderDomain = this.extractDomain(event.sender);

				if (roomDomain !== senderDomain) {
					errors.push(`Room ID domain (${roomDomain}) does not match sender domain (${senderDomain})`);
				}
			}
		}

		return errors;
	}

	private extractDomain(id: string): string {
		const parts = id.split(':');
		return parts.length > 1 ? parts[1] : '';
	}

	async getLastEventForRoom(roomId: string): Promise<EventStore | null> {
		return this.eventRepository.findLatestFromRoomId(roomId);
	}

	async getCreateEventForRoom(roomId: string): Promise<Pdu | null> {
		const createEvent = await this.eventRepository.findByRoomIdAndType(roomId, 'm.room.create');
		return createEvent?.event ?? null;
	}

	async getMissingEvents(
		roomId: string,
		earliestEventsId: EventID[],
		latestEventsId: EventID[],
		limit = 10,
		minDepth = 0,
	): Promise<{ events: Pdu[] }> {
		const latestEventsData = await this.eventRepository
			.findEventsByIdsWithDepth(roomId, latestEventsId)
			.map((e) => e.event.depth)
			.toArray();

		const maxDepth = Math.min(...latestEventsData);

		const events = await this.eventRepository
			.findEventsByRoomAndDepth(roomId, minDepth, maxDepth, [...earliestEventsId, ...latestEventsId], limit)
			.map((e) => e.event)
			.toArray();

		return { events };
	}

	async getEventsByIds(eventIds: EventID[]): Promise<{ _id: EventID; event: Pdu }[]> {
		if (!eventIds || eventIds.length === 0) {
			return [];
		}

		this.logger.debug(`Retrieving ${eventIds.length} events by IDs`);
		// TODO: This would benefit from adding projections to the query
		const events = await this.eventRepository.findByIds(eventIds).toArray();
		return events.map((event) => ({
			_id: event._id,
			event: event.event,
		}));
	}

	/**
	 * Find an invite event for a specific user in a specific room
	 */
	findInviteEvent(roomId: string, userId: string): Promise<EventStore | null> {
		return this.eventRepository.findInviteEventsByRoomIdAndUserId(roomId, userId);
	}

	async getAuthEventIds(eventType: PduType, params: AuthEventParams): Promise<EventStore[]> {
		const authEventsCursor = this.eventRepository.findAuthEvents(eventType, params.roomId, params.senderId);
		const authEvents: EventStore[] = [];

		for await (const storeEvent of authEventsCursor) {
			const { type } = storeEvent.event;

			// TODO: check if those are the only valid auth events or the only current implemented
			if (
				type &&
				[
					'm.reaction',
					'm.room.create',
					'm.room.member',
					'm.room.message',
					'm.room.redaction',
					'm.room.name',
					'm.room.power_levels',
					'm.room.topic',
				].includes(type)
			) {
				authEvents.push(storeEvent);
			} else {
				this.logger.warn(`EventStore with id ${storeEvent._id} has an unrecognized event type: ${storeEvent.event?.type}`);
			}
		}

		return authEvents;
	}

	async processRedaction(redactionEvent: PduForType<'m.room.redaction'>): Promise<void> {
		const roomVersion = await this.stateService.getRoomVersion(redactionEvent.room_id);

		const eventIdToRedact = PersistentEventFactory.createFromRawEvent(redactionEvent, roomVersion).getRedacts();
		if (!eventIdToRedact) {
			this.logger.error(`[REDACTION] Event is missing its redaction target in room ${redactionEvent.room_id}`);
			return;
		}

		const eventToRedact = await this.eventRepository.findById(eventIdToRedact);
		if (!eventToRedact) {
			this.logger.warn(`[REDACTION] Event to redact ${eventIdToRedact} not found`);
			return;
		}

		const { redactedEvent } = PersistentEventFactory.createFromRawEvent(eventToRedact.event, roomVersion);

		// According to Matrix spec, redacted events must contain a reference to what redacted them
		// in the unsigned section of the event
		redactedEvent.unsigned = { ...redactedEvent.unsigned, redacted_because: redactionEvent };

		await this.eventRepository.redactEvent(eventIdToRedact, redactedEvent as typeof eventToRedact.event);

		this.logger.info(`Successfully redacted event ${eventIdToRedact}`);
	}

	async processOldStagedEvents() {
		this.logger.info('Processing old staged events on startup');

		const rooms = await this.eventStagingRepository.getDistinctStagedRooms();
		if (rooms.length === 0) {
			this.logger.info('No old staged events found to process');
			return;
		}

		// shuffle the rooms to give a chance to other instances to process other rooms
		rooms.sort(() => Math.random() - 0.5);

		// not we try to process one room at a time
		for await (const roomId of rooms) {
			// TODO change this to call stagingAreaService directly (line above)
			this.stagingAreaQueue.enqueue(roomId);

			// wait a bit before processing the next room to also give a chance to other instances
			await new Promise((resolve) => setTimeout(resolve, 5000));
		}
	}

	async getStateIds(roomId: string, eventId: EventID): Promise<{ pdu_ids: string[]; auth_chain_ids: string[] }> {
		try {
			// Ensure the event exists and belongs to the requested room
			const event = await this.stateService.getEvent(eventId);
			if (!event || event.roomId !== roomId) {
				throw new Error('M_NOT_FOUND');
			}

			const state = await this.stateService.getStateBeforeEvent(event);

			const pduIds: EventID[] = state
				.values()
				.map((e) => e.eventId)
				.toArray();
			const authChainIds = new Set<string>();

			// Get the event store
			const store = this.stateService._getStore(event.version);

			// Extract state event IDs and collect auth chain IDs
			for await (const [, event] of state.entries()) {
				// Get the complete auth chain for this event
				try {
					const authChain = await getAuthChain(event, store);
					for (const authEventId of authChain) {
						authChainIds.add(authEventId);
					}
				} catch (error) {
					this.logger.warn({
						msg: `Failed to get auth chain for event ${event.eventId}:`,
						err: error,
					});
				}
			}

			return {
				pdu_ids: pduIds,
				auth_chain_ids: Array.from(authChainIds),
			};
		} catch (error) {
			this.logger.error({
				msg: `Failed to get state IDs for room ${roomId}:`,
				err: error,
			});
			throw error;
		}
	}

	async getState(
		roomId: RoomID,
		eventId: EventID,
	): Promise<{
		pdus: Record<string, unknown>[];
		auth_chain: Record<string, unknown>[];
	}> {
		try {
			// Ensure the event exists and belongs to the requested room
			const event = await this.stateService.getEvent(eventId);
			if (!event || event.event.room_id !== roomId) {
				throw new Error('M_NOT_FOUND');
			}

			// Get state at a specific event
			const state = await this.stateService.getStateBeforeEvent(event);

			const pdus: Record<string, unknown>[] = [];
			const authChainIds = new Set<EventID>();

			// Get room version for the store
			const roomVersion = await this.stateService.getRoomVersion(roomId);
			if (!roomVersion) {
				throw new Error('Room version not found');
			}

			// Get the event store
			const store = this.stateService._getStore(roomVersion);
			// Extract state event objects and collect auth chain IDs
			for await (const [, event] of state.entries()) {
				// PersistentEventBase has an event getter that contains the actual event data
				pdus.push(event.event);

				// Get the complete auth chain for this event
				try {
					const authChain = await getAuthChain(event, store);
					for (const authEventId of authChain) {
						authChainIds.add(authEventId);
					}
				} catch (error) {
					this.logger.warn({
						msg: `Failed to get auth chain for event ${event.eventId}:`,
						err: error,
					});
				}
			}

			// Fetch the actual auth event objects
			const authChain: Record<string, unknown>[] = [];
			if (authChainIds.size > 0) {
				try {
					const authEvents = await store.getEvents(Array.from(authChainIds));
					for (const authEvent of authEvents) {
						authChain.push(authEvent.event);
					}
				} catch (error) {
					this.logger.warn({
						msg: 'Failed to fetch auth event objects:',
						err: error,
					});
				}
			}

			return {
				pdus,
				auth_chain: authChain,
			};
		} catch (error) {
			this.logger.error({
				msg: `Failed to get state for room ${roomId}:`,
				err: error,
			});
			throw error;
		}
	}

	/**
	 * A transaction containing the PDUs that preceded the given event(s), including the given event(s), up to the given limit.
	 *
	 * Note: Though the PDU definitions require that prev_events and auth_events be limited in number, the response of backfill MUST NOT be validated on these specific restrictions.
	 *
	 * Due to historical reasons, it is possible that events which were previously accepted would now be rejected by these limitations. The events should be rejected per usual by the /send, /get_missing_events, and remaining endpoints.

	 */
	async getBackfillEvents(
		roomId: string,
		eventIds: EventID[],
		limit: number,
	): Promise<{
		origin: string;
		origin_server_ts: number;
		pdus: Array<Pdu>;
	}> {
		try {
			const parsedLimit = Math.min(Math.max(1, limit), 100);

			const newestRef = await this.eventRepository.findNewestEventForBackfill(roomId, eventIds);
			if (!newestRef) {
				throw new Error('No newest event found');
			}

			const events = await this.eventRepository
				.findEventsForBackfill(roomId, newestRef.event.depth, newestRef.event.origin_server_ts, parsedLimit)
				.toArray();

			const pdus = events.map((eventStore) => eventStore.event);

			return {
				origin: this.configService.serverName,
				origin_server_ts: Date.now(),
				pdus,
			};
		} catch (error) {
			this.logger.error({
				msg: `Failed to get backfill for room ${roomId}:`,
				err: error,
			});
			throw error;
		}
	}

	// single entry point for the staging-area hot path: authorize/persist the
	// event through the state graph, then notify listeners. Without `receivedAt`
	// the event is never sticky
	async authorizeAndPersist(event: PersistentEventBase, receivedAt?: number): Promise<void> {
		const state = await this.stateService.persistPdu(event);
		const expiresAt = receivedAt === undefined ? undefined : await this.stickyEventService.markSticky(event, receivedAt);
		await this.stickyEventService.endStickinessOfRedacted(event);
		await this.eventNotifierService.notify(event, { state, sticky: expiresAt === undefined ? undefined : { expiresAt } });
		void this.stickyEventService.catchUpIfNewServer(event);
	}
}
