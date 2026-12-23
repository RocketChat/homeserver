import {
	EventBase,
	RoomPowerLevelsEvent,
	SignedEvent,
	createLogger,
	ForbiddenError,
	HttpException,
	HttpStatus,
	logger,
} from '@rocket.chat/federation-core';
import {
	type EventID,
	PduForType,
	PduJoinRuleEventContent,
	PersistentEventBase,
	PersistentEventFactory,
	EventStore as RoomEventStore,
	RoomID,
	RoomState,
	RoomVersion,
	UserID,
	extractDomainFromId,
	getStateByMapKey,
} from '@rocket.chat/federation-room';
import { delay, inject, singleton } from 'tsyringe';

import { ConfigService } from './config.service';
import { DirectoryService } from './directory.service';
import { EventAuthorizationService } from './event-authorization.service';
import { EventEmitterService } from './event-emitter.service';
import { EventFetcherService } from './event-fetcher.service';
import { EventNotifierService } from './event-notifier.service';
import { EventService } from './event.service';
import { FederationValidationService } from './federation-validation.service';
import { FederationService } from './federation.service';
import { InviteService } from './invite.service';
import { ProfilesService } from './profiles.service';
import { StateService, UnknownRoomError } from './state.service';
import { StagingAreaQueue } from '../queues/staging-area.queue';
import { EventStagingRepository } from '../repositories/event-staging.repository';
import { EventRepository } from '../repositories/event.repository';
import { LOCK_TIMEOUT_MS, LockRepository } from '../repositories/lock.repository';
import { RoomRepository } from '../repositories/room.repository';
import { canReadHistoryAtEvent } from '../utils/history-visibility';

const ROOM_LOCK_RETRY_MS = 200;

// what rooms created here allow beyond the protocol defaults
const DEFAULT_EVENT_POWER_LEVELS = {
	// any member may publish their own MatrixRTC call membership, so anyone can join a call
	'org.matrix.msc3401.call.member': 0,
};

@singleton()
export class RoomService {
	private readonly logger = createLogger('RoomService');

	constructor(
		private readonly eventService: EventService,
		private readonly configService: ConfigService,
		private readonly federationService: FederationService,
		private readonly stateService: StateService,
		private readonly inviteService: InviteService,
		private readonly eventEmitterService: EventEmitterService,
		private readonly eventFetcherService: EventFetcherService,
		private readonly profilesService: ProfilesService,
		@inject(delay(() => RoomRepository))
		private readonly roomRepository: RoomRepository,
		@inject(delay(() => EventRepository))
		private readonly eventRepository: EventRepository,
		@inject(delay(() => EventStagingRepository))
		private readonly eventStagingRepository: EventStagingRepository,
		@inject(delay(() => LockRepository))
		private readonly lockRepository: LockRepository,
		private readonly federationValidationService: FederationValidationService,
		private readonly directoryService: DirectoryService,
		private readonly eventNotifierService: EventNotifierService,
		private readonly stagingAreaQueue: StagingAreaQueue,
	) {}

	/** privileged creators are left out, the auth rules reject power levels that list them */
	private powerLevelUsersForNewRoom(
		createEvent: PersistentEventBase<RoomVersion, 'm.room.create'>,
		users: Record<string, number>,
	): Record<string, number> {
		if (!createEvent.capabilities.privilegedCreators) {
			return users;
		}

		const creators = createEvent.getCreators();

		return Object.fromEntries(Object.entries(users).filter(([userId]) => !creators.has(userId as UserID)));
	}

	private validatePowerLevelChange(
		roomState: RoomState,
		currentPowerLevelsContent: PduForType<'m.room.power_levels'>['content'],
		senderId: string,
		targetUserId: string,
		newPowerLevel: number,
	): void {
		if (roomState.privilegedCreators.has(targetUserId as UserID)) {
			throw new HttpException("A room creator's power level cannot be changed.", HttpStatus.FORBIDDEN);
		}

		const senderPower = roomState.getUserPowerLevel(senderId);

		// 1. Check if sender can modify m.room.power_levels event itself
		const requiredLevelToModifyEvent =
			currentPowerLevelsContent.events?.['m.room.power_levels'] ?? currentPowerLevelsContent.state_default ?? 100;

		if (senderPower < requiredLevelToModifyEvent) {
			logger.warn(
				`Sender ${senderId} (power ${senderPower}) lacks global permission (needs ${requiredLevelToModifyEvent}) to modify power levels event.`,
			);
			throw new HttpException("You don't have permission to change power levels events.", HttpStatus.FORBIDDEN);
		}

		// 2. Specific checks when changing another user's power level
		if (senderId !== targetUserId) {
			const targetUserCurrentPower = roomState.getUserPowerLevel(targetUserId);

			// Rule: Cannot set another user's power level higher than one's own.
			if (newPowerLevel > senderPower) {
				logger.warn(
					`Sender ${senderId} (power ${senderPower}) cannot set user ${targetUserId}'s power to ${newPowerLevel} (higher than own).`,
				);
				throw new HttpException("You cannot set another user's power level higher than your own.", HttpStatus.FORBIDDEN);
			}

			// Rule: Cannot change power level of a user whose current power is >= sender's power.
			if (targetUserCurrentPower >= senderPower) {
				logger.warn(
					`Sender ${senderId} (power ${senderPower}) cannot change power level of user ${targetUserId} (current power ${targetUserCurrentPower}).`,
				);
				throw new HttpException(
					'You cannot change the power level of a user with equal or greater power than yourself.',
					HttpStatus.FORBIDDEN,
				);
			}
		}
	}

	private validateKickPermission(
		roomState: RoomState,
		currentPowerLevelsContent: RoomPowerLevelsEvent['content'],
		senderId: string,
		kickedUserId: string,
	): void {
		const senderPower = roomState.getUserPowerLevel(senderId);
		const kickedUserPower = roomState.getUserPowerLevel(kickedUserId);
		const kickLevel = currentPowerLevelsContent.kick ?? 50; // Default kick level if not specified

		if (senderPower < kickLevel) {
			logger.warn(`Sender ${senderId} (power ${senderPower}) does not meet required power level (${kickLevel}) to kick users.`);
			throw new HttpException("You don't have permission to kick users from this room.", HttpStatus.FORBIDDEN);
		}

		if (kickedUserPower >= senderPower) {
			logger.warn(
				`Sender ${senderId} (power ${senderPower}) cannot kick user ${kickedUserId} (power ${kickedUserPower}) who has equal or greater power.`,
			);
			throw new HttpException('You cannot kick a user with power greater than or equal to your own.', HttpStatus.FORBIDDEN);
		}
	}

	private validateBanPermission(
		roomState: RoomState,
		currentPowerLevelsContent: RoomPowerLevelsEvent['content'],
		senderId: string,
		bannedUserId: string,
	): void {
		const senderPower = roomState.getUserPowerLevel(senderId);
		const bannedUserPower = roomState.getUserPowerLevel(bannedUserId);
		const banLevel = currentPowerLevelsContent.ban ?? 50; // Default ban level if not specified

		if (senderPower < banLevel) {
			logger.warn(`Sender ${senderId} (power ${senderPower}) does not meet required power level (${banLevel}) to ban users.`);
			throw new HttpException("You don't have permission to ban users from this room.", HttpStatus.FORBIDDEN);
		}

		if (bannedUserPower >= senderPower) {
			logger.warn(
				`Sender ${senderId} (power ${senderPower}) cannot ban user ${bannedUserId} (power ${bannedUserPower}) who has equal or greater power.`,
			);
			throw new HttpException('You cannot ban a user with power greater than or equal to your own.', HttpStatus.FORBIDDEN);
		}
	}

	async upsertRoom(roomId: string, state: EventBase[]) {
		logger.info(`Upserting room ${roomId} with ${state.length} state events`);

		// Find the create event to determine room version
		const createEvent = state.find((event) => event.type === 'm.room.create');
		if (createEvent) {
			logger.info(`Found create event for room ${roomId}`);
		}

		// Find power levels
		const powerLevelsEvent = state.find((event) => event.type === 'm.room.power_levels');
		if (powerLevelsEvent) {
			logger.info(`Found power levels event for room ${roomId}`);
		}

		// Count member events
		const memberEvents = state.filter((event) => event.type === 'm.room.member');
		logger.info(`Room ${roomId} has ${memberEvents.length} member events`);

		try {
			await this.roomRepository.upsert(roomId, state);
			logger.info({ msg: 'Successfully upserted room', roomId });
		} catch (error) {
			logger.error({ msg: 'Failed to upsert room', roomId, err: error });
			throw error;
		}
	}

	async createRoomV2(data: {
		name: string;
		owner: UserID;
		joinRule: PduJoinRuleEventContent['join_rule'];
		powersLevels?: {
			users?: Record<UserID, number>;
			events?: Record<string, number>;
		};
		alias?: string;
	}) {
		const { name, owner: username, joinRule, powersLevels: powers = {}, alias } = data;

		logger.debug(`Creating room for ${username} with ${name} join_rule: ${joinRule}`);

		const roomCreateEvent = PersistentEventFactory.newCreateEvent(username, this.configService.defaultRoomVersion);

		const { stateService } = this;

		// Reserve the alias up front: the claim is atomic (no check-then-set race)
		// and a conflict fails fast, before any room state is persisted, so we never
		// leave an orphaned room behind.
		if (alias) {
			const reserved = await this.directoryService.reserveAlias(alias, roomCreateEvent.roomId);
			if (!reserved) {
				throw new Error(`Alias ${alias} already exists, cannot create room with this alias.`);
			}
		}

		try {
			await stateService.signEvent(roomCreateEvent);

			await stateService.handlePdu(roomCreateEvent);

			const profile = await this.profilesService.queryProfile(username);

			const creatorMembershipEvent = await stateService.buildEvent<'m.room.member'>(
				{
					type: 'm.room.member',
					content: {
						membership: 'join',
						...(profile?.displayname && { displayname: profile.displayname }),
						...(profile?.avatar_url && { avatar_url: profile.avatar_url }),
					},
					room_id: roomCreateEvent.roomId,
					state_key: username,
					auth_events: [],
					depth: 0,
					prev_events: [],
					origin_server_ts: Date.now(),
					sender: username,
				},
				roomCreateEvent.version,
			);

			await stateService.handlePdu(creatorMembershipEvent);

			const roomNameEvent = await stateService.buildEvent<'m.room.name'>(
				{
					type: 'm.room.name',
					content: { name },
					room_id: roomCreateEvent.roomId,
					state_key: '',
					auth_events: [],
					depth: 0,
					prev_events: [],
					origin_server_ts: Date.now(),
					sender: username,
				},
				roomCreateEvent.version,
			);

			await stateService.handlePdu(roomNameEvent);

			const powerLevelEvent = await stateService.buildEvent<'m.room.power_levels'>(
				{
					type: 'm.room.power_levels',
					content: {
						users: this.powerLevelUsersForNewRoom(roomCreateEvent, {
							...powers.users,
							[username]: 100,
						}),
						users_default: 0,
						events: {
							...DEFAULT_EVENT_POWER_LEVELS,
							...powers.events,
						},
						events_default: 0,
						state_default: 50,
						ban: 50,
						kick: 50,
						redact: 50,
						invite: 50,
					},
					room_id: roomCreateEvent.roomId,
					state_key: '',
					auth_events: [],
					depth: 0,
					prev_events: [],
					origin_server_ts: Date.now(),
					sender: username,
				},
				roomCreateEvent.version,
			);

			await stateService.handlePdu(powerLevelEvent);

			const joinRuleEvent = await stateService.buildEvent<'m.room.join_rules'>(
				{
					type: 'm.room.join_rules',
					content: { join_rule: joinRule },
					room_id: roomCreateEvent.roomId,
					state_key: '',
					auth_events: [],
					depth: 0,
					prev_events: [],
					origin_server_ts: Date.now(),
					sender: username,
				},
				roomCreateEvent.version,
			);

			await stateService.handlePdu(joinRuleEvent);

			// A private display name is not a directory entry. Clients reopen the room by its canonical alias if present.
			if (!alias && joinRule === 'invite') {
				return { room_id: roomCreateEvent.roomId, event_id: roomCreateEvent.eventId };
			}

			const canonicalAliasEvent = await stateService.buildEvent<'m.room.canonical_alias'>(
				{
					type: 'm.room.canonical_alias',
					content: {
						alias: `#${alias || name}:${this.configService.serverName}`,
						alt_aliases: [],
					},
					room_id: roomCreateEvent.roomId,
					state_key: '',
					auth_events: [],
					depth: 0,
					prev_events: [],
					origin_server_ts: Date.now(),
					sender: username,
				},
				roomCreateEvent.version,
			);

			await stateService.handlePdu(canonicalAliasEvent);

			return {
				room_id: roomCreateEvent.roomId,
				event_id: roomCreateEvent.eventId,
			};
		} catch (error) {
			if (alias) {
				// Release the alias we reserved so a failed create doesn't leak it.
				// Scope the delete to this room so we never clobber a mapping a
				// concurrent op may have written for the same alias, and isolate
				// cleanup failures so they don't mask the original error.
				try {
					await this.directoryService.removeAlias(alias, roomCreateEvent.roomId);
				} catch (cleanupError) {
					logger.error({
						msg: 'Failed to release reserved alias after room creation failure',
						alias,
						roomId: roomCreateEvent.roomId,
						err: cleanupError,
					});
				}
			}
			throw error;
		}
	}

	/**
	 * Create a new room with the given sender and username
	 */
	async createRoom(
		username: UserID,
		name: string,
		joinRule: PduJoinRuleEventContent['join_rule'],
		powers: {
			users?: Record<UserID, number>;
			events?: Record<string, number>;
		} = {
			users: {},
			events: {},
		},
	) {
		return this.createRoomV2({
			name,
			owner: username,
			joinRule,
			powersLevels: powers,
		});
	}

	async updateRoomName(roomId: RoomID, name: string, senderId: UserID) {
		logger.info(`Updating room name for ${roomId} to \"${name}\" by ${senderId}`);

		const roomversion = await this.stateService.getRoomVersion(roomId);
		if (!roomversion) {
			throw new Error('Room version not found');
		}
		const { stateService } = this;

		const roomNameEvent = await stateService.buildEvent<'m.room.name'>(
			{
				type: 'm.room.name',
				content: { name },
				room_id: roomId,
				state_key: '',
				auth_events: [],
				depth: 0,
				prev_events: [],
				origin_server_ts: Date.now(),
				sender: senderId,
			},
			roomversion,
		);

		await this.federationService.sendEventToAllServersInRoom(roomNameEvent);

		return roomNameEvent;
	}

	async setRoomTopic(roomId: RoomID, sender: UserID, topic: string) {
		const roomVersion = await this.stateService.getRoomVersion(roomId);
		if (!roomVersion) {
			throw new Error('Room version not found while setting room topic');
		}

		const topicEvent = await this.stateService.buildEvent<'m.room.topic'>(
			{
				type: 'm.room.topic',
				content: { topic },
				room_id: roomId,
				state_key: '',
				auth_events: [],
				depth: 0,
				prev_events: [],
				origin_server_ts: Date.now(),
				sender,
			},
			roomVersion,
		);

		await this.federationService.sendEventToAllServersInRoom(topicEvent);

		if (topicEvent.rejected) {
			throw new Error(topicEvent.rejectReason);
		}

		return topicEvent;
	}

	async updateUserPowerLevel(roomId: RoomID, userId: UserID, powerLevel: number, senderId: UserID): Promise<string> {
		logger.info(`Updating power level for user ${userId} in room ${roomId} to ${powerLevel} by ${senderId}`);

		const roomState = await this.stateService.getLatestRoomState2(roomId);

		const currentPowerLevels = roomState.powerLevels;
		if (!currentPowerLevels) {
			logger.error(`No m.room.power_levels event found for room ${roomId}`);
			throw new HttpException('Room power levels not found, cannot update.', HttpStatus.NOT_FOUND);
		}

		if (!roomState.isUserInRoom(senderId)) {
			throw new HttpException('You are not a member of this room.', HttpStatus.FORBIDDEN);
		}

		this.validatePowerLevelChange(roomState, currentPowerLevels, senderId, userId, powerLevel);

		const lastEventStore = await this.eventService.getLastEventForRoom(roomId);
		if (!lastEventStore) {
			logger.error(`No last event found for room ${roomId}`);
			throw new HttpException('Room has no history, cannot update power levels', HttpStatus.BAD_REQUEST);
		}

		const event = await this.stateService.buildEvent<'m.room.power_levels'>(
			{
				type: 'm.room.power_levels',
				content: {
					...currentPowerLevels,
					users: {
						...currentPowerLevels.users,
						[userId]: powerLevel,
					},
				},
				room_id: roomId,
				state_key: '',
				auth_events: [],
				depth: 0,
				prev_events: [],
				origin_server_ts: Date.now(),
				sender: senderId,
			},
			roomState.version,
		);

		await this.federationService.sendEventToAllServersInRoom(event);

		logger.info(`Successfully created and stored m.room.power_levels event ${event.eventId} for room ${roomId}`);

		return event.eventId;
	}

	async makeLeave(
		roomId: RoomID,
		senderId: UserID,
		origin: string,
	): Promise<{
		event: PduForType<'m.room.member'>;
		room_version: RoomVersion;
	}> {
		if (extractDomainFromId(senderId) !== origin) {
			throw new ForbiddenError(`User ${senderId} does not belong to ${origin}`);
		}

		const roomVersion = await this.stateService.getRoomVersion(roomId);
		const leaveEvent = await this.stateService.buildEvent<'m.room.member'>(
			{
				type: 'm.room.member',
				content: { membership: 'leave' },
				room_id: roomId,
				state_key: senderId,
				auth_events: [],
				depth: 0,
				prev_events: [],
				origin_server_ts: Date.now(),
				sender: senderId,
			},
			roomVersion,
		);

		return {
			event: leaveEvent.event,
			room_version: roomVersion,
		};
	}

	async sendLeave(roomId: RoomID, eventId: EventID, event: PduForType<'m.room.member'>, origin: string) {
		// auth rules can't tell which server relayed the leave, and make_leave signs it with our key, so origin is the only guard
		if (extractDomainFromId(event.sender) !== origin) {
			throw new ForbiddenError(`Leave sender ${event.sender} does not belong to ${origin}`);
		}

		if (event.state_key !== event.sender) {
			throw new Error('Leave state_key must match its sender');
		}

		const roomVersion = await this.stateService.getRoomVersion(roomId);

		const leaveEvent = PersistentEventFactory.createFromRawEvent<'m.room.member'>(event, roomVersion);
		if (leaveEvent.eventId !== eventId) {
			throw new Error(`Invalid eventId ${eventId}`);
		}

		// any resident server can take a leave: invitees reject through the inviting server
		const serversInRoom = await this.stateService.getServerSetInRoom(roomId);
		if (!serversInRoom.has(this.configService.serverName)) {
			throw new Error(`Server ${this.configService.serverName} is not resident in room ${roomId}`);
		}

		await this.federationService.sendEventToAllServersInRoom(leaveEvent);
		if (leaveEvent.rejected) {
			throw new Error(leaveEvent.rejectReason);
		}

		await this.eventEmitterService.emit('homeserver.matrix.membership', {
			event_id: leaveEvent.eventId,
			event: leaveEvent.event,
		});
		await this.eventEmitterService.emit('homeserver.matrix.event', {
			event_id: leaveEvent.eventId,
			room_id: leaveEvent.roomId,
			event: leaveEvent.event,
		});

		return leaveEvent;
	}

	async leaveRoom(roomId: RoomID, senderId: UserID): Promise<EventID> {
		logger.info(`User ${senderId} leaving room ${roomId}`);

		const state = await this.stateService.getLatestRoomState(roomId);

		// If the sender’s current membership state is not join, reject.
		const senderMembership = getStateByMapKey(state, {
			type: 'm.room.member',
			state_key: senderId,
		});
		if (!['join', 'invite'].includes(senderMembership?.getMembership() ?? '')) {
			throw new HttpException("You don't have permission to leave this room.", HttpStatus.FORBIDDEN);
		}

		const makeLeaveResponse = await this.makeLeave(roomId, senderId, this.configService.serverName);
		const leaveEvent = PersistentEventFactory.createFromRawEvent(makeLeaveResponse.event, makeLeaveResponse.room_version);

		await this.federationService.sendEventToAllServersInRoom(leaveEvent);

		logger.info(`Successfully created and stored m.room.member (leave) event ${leaveEvent.eventId} for user ${senderId} in room ${roomId}`);

		return leaveEvent.eventId;
	}

	async kickUser(roomId: RoomID, kickedUserId: UserID, senderId: UserID, reason?: string): Promise<EventID> {
		logger.info(`User ${senderId} kicking user ${kickedUserId} from room ${roomId}. Reason: ${reason || 'No reason specified'}`);

		// Use resolved room state for power level (same state used when building the kick event's auth_events).
		const state = await this.stateService.getLatestRoomState(roomId);
		const powerLevelsEvent = getStateByMapKey(state, { type: 'm.room.power_levels' });
		if (!powerLevelsEvent?.isPowerLevelEvent?.()) {
			logger.warn(`No power_levels event found for room ${roomId}, cannot verify permission to kick.`);
			throw new HttpException('Cannot verify permission to kick user.', HttpStatus.FORBIDDEN);
		}

		this.validateKickPermission(new RoomState(state), powerLevelsEvent.getContent(), senderId, kickedUserId);

		const kickEvent = await this.stateService.buildEvent<'m.room.member'>({
			type: 'm.room.member',
			content: {
				membership: 'leave',
				reason,
			},
			room_id: roomId,
			state_key: kickedUserId,
			auth_events: [],
			depth: 0,
			prev_events: [],
			origin_server_ts: Date.now(),
			sender: senderId,
		});

		await this.federationService.sendEventToAllServersInRoom(kickEvent);

		logger.info(
			`Successfully created and stored m.room.member (kick) event ${kickEvent.eventId} for user ${kickedUserId} in room ${roomId}`,
		);

		return kickEvent.eventId;
	}

	async banUser(roomId: RoomID, bannedUserId: UserID, senderId: UserID, reason?: string): Promise<EventID> {
		logger.info(`User ${senderId} banning user ${bannedUserId} from room ${roomId}. Reason: ${reason || 'No reason specified'}`);

		// Use resolved room state for power level (same state used when building the ban event's auth_events).
		const state = await this.stateService.getLatestRoomState(roomId);
		const powerLevelsEvent = getStateByMapKey(state, { type: 'm.room.power_levels' });

		if (!powerLevelsEvent?.isPowerLevelEvent?.()) {
			logger.warn(`No power_levels event found for room ${roomId}, cannot verify permission to ban.`);
			throw new HttpException('Cannot verify permission to ban user.', HttpStatus.FORBIDDEN);
		}

		this.validateBanPermission(new RoomState(state), powerLevelsEvent.getContent(), senderId, bannedUserId);

		const banEvent = await this.stateService.buildEvent<'m.room.member'>({
			type: 'm.room.member',
			content: {
				membership: 'ban',
				reason,
			},
			room_id: roomId,
			state_key: bannedUserId,
			auth_events: [],
			depth: 0,
			prev_events: [],
			origin_server_ts: Date.now(),
			sender: senderId,
		});

		await this.federationService.sendEventToAllServersInRoom(banEvent);

		logger.info(`Successfully created and stored m.room.member (ban) event ${banEvent.eventId} for user ${bannedUserId} in room ${roomId}`);

		return banEvent.eventId;
	}

	/**
	 * the server to join a room through. before v12 the room id names it; from v12 it is only known
	 * when we hold the room's create event, otherwise the user has to be invited and the inviting
	 * server is asked instead
	 */
	private async resolveJoinServer(roomId: RoomID, userId: UserID): Promise<string> {
		const roomOriginServer = await this.stateService.getRoomOriginServer(roomId);
		if (roomOriginServer) {
			return roomOriginServer;
		}

		const invite = await this.eventRepository.findInviteEventsByRoomIdAndUserId(roomId, userId);
		if (invite) {
			return extractDomainFromId(invite.event.sender);
		}

		throw new Error(`Cannot join room ${roomId}: its server is unknown and ${userId} has no invite to it`);
	}

	// if local room, add the user to the room if allowed.
	// if remote room, run through the join process
	async joinUser(roomId: RoomID, userId: UserID) {
		const { configService } = this;
		const { stateService } = this;
		const { federationService } = this;

		// where the room is hosted at
		const residentServer = await this.resolveJoinServer(roomId, userId);

		// our own room, we can validate the join event by ourselves
		// once done, emit the event to all participating servers
		if (residentServer === configService.serverName) {
			const room = await stateService.getLatestRoomState(roomId);

			const createEvent = room.get('m.room.create:');

			if (!createEvent) {
				throw new Error('Room create event not found when trying to join a room');
			}

			const profile = await this.profilesService.queryProfile(userId);

			const content = {
				membership: 'join' as const,
				...(profile?.displayname && { displayname: profile.displayname }),
				...(profile?.avatar_url && { avatar_url: profile.avatar_url }),
			};

			const membershipEvent = await stateService.buildEvent<'m.room.member'>(
				{
					type: 'm.room.member',
					content,
					room_id: roomId,
					state_key: userId,
					auth_events: [],
					depth: 0,
					prev_events: [],
					origin_server_ts: Date.now(),
					sender: userId,
				},
				createEvent.version,
			);

			await federationService.sendEventToAllServersInRoom(membershipEvent);

			if (membershipEvent.rejected) {
				throw new Error(membershipEvent.rejectReason);
			}

			await this.eventEmitterService.emit('homeserver.matrix.membership', {
				event_id: membershipEvent.eventId,
				event: membershipEvent.event,
			});

			return membershipEvent.eventId;
		}

		// Resident server is remote, need to do join flow.
		// no version argument, so the request advertises every version we support and the
		// resident server answers with the room's actual version
		const makeJoinResponse = await federationService.makeJoin(residentServer, roomId, userId);

		// after receiving the join event we need to populate with local user profile
		const profile = await this.profilesService.queryProfile(userId);

		const { event: template } = makeJoinResponse;

		template.content = {
			...template.content,
			...(profile?.avatar_url && { avatar_url: profile.avatar_url }),
			...(profile?.displayname && { displayname: profile.displayname }),
		};

		// ^ have the template for the join event now

		const joinEvent = PersistentEventFactory.createFromRawEvent(template, makeJoinResponse.room_version);

		await stateService.signEvent(joinEvent);

		const { state, event } = await this.sendJoinAndStoreState(roomId, joinEvent, residentServer).catch((error) => {
			// the staging area skipped this room while the join held its lock, and the success path's re-staging won't run
			this.stagingAreaQueue.enqueue(roomId);
			throw error;
		});

		const joinEventFinal = PersistentEventFactory.createFromRawEvent(event, makeJoinResponse.room_version);

		// FIXME: this should be here, but since using join event to walk and repopulate missing message, there is no gurantee the check will pass

		// with the state we have, run auth check
		// const room = await stateService.getLatestRoomState(roomId);

		// try {
		// 	await checkEventAuthWithState(
		// 		joinEventFinal,
		// 		room,
		// 		stateService._getStore(roomVersion),
		// 	);
		// } catch (error) {
		// 	this.logger.error(
		// 		{ error, roomId, eventId: joinEventFinal.eventId },
		// 		'failed to join room, join event did not pass auth check',
		// 	);

		// 	throw error;
		// }

		logger.info({
			msg: 'Persisting join event',
			eventId: joinEventFinal.eventId,
			event: joinEventFinal.event,
		});

		// try to persist the join event now, should succeed with state in place
		// processInitialState already stored the create event, which from v12 has no room_id to be processed under.
		// runs after the room lock is released, since staging this enqueues the room for processing
		void this.eventService.processIncomingPDUs(residentServer || joinEventFinal.origin, [
			...state.filter((pdu) => pdu.room_id !== undefined),
			joinEventFinal.event,
		]);

		return joinEventFinal.eventId;
	}

	private async acquireRoomLock(roomId: RoomID) {
		// by then a lock that isn't being refreshed is stale and gets taken over, so waiting longer is pointless
		const deadline = Date.now() + LOCK_TIMEOUT_MS;

		for (;;) {
			// eslint-disable-next-line no-await-in-loop
			const lock = await this.lockRepository.lock(roomId, this.configService.instanceId, { keepAlive: true });
			if (lock.success) {
				return lock;
			}

			if (Date.now() >= deadline) {
				throw new Error(`Timed out waiting for the processing lock of room ${roomId}`);
			}

			// eslint-disable-next-line no-await-in-loop
			await new Promise((resolve) => setTimeout(resolve, ROOM_LOCK_RETRY_MS));
		}
	}

	/**
	 * holds the room lock the staging area processes under: the resident server sends our join back in a
	 * transaction, and processing it before the state is complete builds it on a partial state for good
	 */
	private async sendJoinAndStoreState(roomId: RoomID, joinEvent: PersistentEventBase, residentServer: string) {
		const { stateService, federationService } = this;

		// eslint-disable-next-line prettier/prettier
		await using lock = await this.acquireRoomLock(roomId);

		// currently makeSignedRequest does the signing
		const sendJoinResponse = await federationService.sendJoin(joinEvent, residentServer);
		const { state, auth_chain: authChain, servers_in_room: serversInRoom = [] } = sendJoinResponse;

		// TODO: validate hash and sig (item 2)

		// run through state res
		// validate all auth chain events
		// Always process initial state, even for existing rooms (re-join after leave).
		// When a user leaves and re-joins, the room exists locally but we may have missed
		// events sent while the user was away. processInitialState stores the new state/auth_chain
		// from send_join and calls notify() for each event, which is how Rocket.Chat learns about
		// the join. Without this, events go through the staging area where they get stuck on
		// missing prev_events and are eventually silently dropped after MAX_EVENT_RETRY.
		try {
			await stateService.getRoomVersion(roomId);
			this.logger.info({ roomId }, 'state already exists, updating with new state from send_join (re-join)');
		} catch (error) {
			if (!(error instanceof UnknownRoomError)) {
				throw error;
			}
			this.logger.info({ roomId }, 'room not found, processing initial state');
		}

		await stateService.processInitialState(state, authChain, this.eventNotifierService);

		if (await stateService.isRoomStatePartial(roomId)) {
			this.logger.info({ roomId }, 'received incomplete graph of state from send_join, completing state before processing join');

			const partialEvents = await stateService.getPartialEvents(roomId);

			this.logger.info({ roomId, partialEventIds: partialEvents.map((e) => e.eventId) }, 'events with incomplete states');

			for await (const event of partialEvents) {
				this.logger.info({ roomId, eventId: event.eventId }, 'walking branch');

				const missingBranchEvents = (
					await this._fetchFullBranch(event.getPreviousEventIds(), residentServer, serversInRoom, { event })
				).sort((e1, e2) => {
					if (e1.depth !== e2.depth) {
						return e1.depth - e2.depth;
					}

					if (e1.originServerTs !== e2.originServerTs) {
						return e1.originServerTs - e2.originServerTs;
					}

					return e1.eventId.localeCompare(e2.eventId);
				});

				for await (const missingEvent of missingBranchEvents) {
					this.logger.info(
						{
							eventId: event.eventId,
							depth: event.depth,
							previous: event.getPreviousEventIds(),
							roomId,
						},
						'processing state at event',
					);
					await stateService._resolveStateAtEvent(missingEvent);
					// A predecessor can complete the graph without being part of our chat history.
					if (missingEvent.isTimelineEvent()) {
						const atEvent = await stateService.getStateAtEvent(missingEvent);
						if (!canReadHistoryAtEvent(atEvent, this.configService.serverName)) {
							continue;
						}
					}
					await this.eventStagingRepository.create(missingEvent.eventId, residentServer, missingEvent.event, 'join');
				}

				// if partial, join event will also be partial
				await stateService._resolveStateAtEvent(event);
			}

			if (await stateService.isRoomStatePartial(roomId)) {
				throw new Error(`${roomId} still in partial state after processing all branches`);
			}
		} else {
			this.logger.info({ roomId }, 'received complete graph of state from send_join, nothing to do');
		}

		return sendJoinResponse;
	}

	async acceptInvite(roomId: RoomID, userId: UserID) {
		const inviteEventStore = await this.eventService.findInviteEvent(roomId, userId);
		if (!inviteEventStore) {
			throw new Error(`Invite event not found for user ${userId} in room ${roomId}`);
		}

		return this.joinUser(roomId, userId);
	}

	async rejectInvite(roomId: RoomID, userId: UserID) {
		const inviteEventStore = await this.eventService.findInviteEvent(roomId, userId);
		if (!inviteEventStore) {
			throw new Error(`Invite event not found for user ${userId} in room ${roomId}`);
		}

		const invitingServer = extractDomainFromId(inviteEventStore.event.sender);
		if (!invitingServer) {
			throw new Error(`Invalid sender in invite event: ${inviteEventStore.event.sender}`);
		}

		// if inviting server is our own, we can handle the leave event ourselves
		// otherwise, we need to send the leave event to the inviting server
		if (invitingServer === this.configService.serverName) {
			const eventId = await this.leaveRoom(roomId, userId);
			const localLeaveEvent = await this.stateService.getEvent(eventId);
			if (!localLeaveEvent) {
				throw new Error(`Leave event ${eventId} not found after rejecting invite for user ${userId} in room ${roomId}`);
			}
			return localLeaveEvent;
		}

		// important to note that on rejections from remote servers, we might not have the room state yet,
		// that's why we handle it manually instead of calling this.leaveRoom
		const { event: leaveTemplate, room_version } = await this.federationService.makeLeave(invitingServer, roomId, userId);

		// same as the make_join template: origin is not a PDU field, drop whatever the remote put
		// there instead of signing their hostname back as the origin of our own event
		const { origin: _origin, ...template } = leaveTemplate as PduForType<'m.room.member'> & { origin?: string };

		const leaveEvent = PersistentEventFactory.createFromRawEvent<'m.room.member'>(template, room_version);

		await this.stateService.signEvent(leaveEvent);

		await this.federationService.sendLeave(leaveEvent, invitingServer);
		await this.eventRepository.declineInvite(inviteEventStore._id);

		await this.eventEmitterService.emit('homeserver.matrix.membership', {
			event_id: leaveEvent.eventId,
			event: leaveEvent.event,
		});

		return leaveEvent;
	}

	/**
	 * Update user profile (displayname/avatar) in a room by sending a membership event
	 */
	async updateUserProfile(roomId: RoomID, userId: UserID, profile: { displayname?: string; avatar_url?: string }) {
		const state = await this.stateService.getLatestRoomState(roomId);
		const membershipEvent = state.get(`m.room.member:${userId}`);
		if (!membershipEvent || membershipEvent.getMembership() !== 'join') {
			throw new Error(`User ${userId} is not a member of room ${roomId}`);
		}

		const newMembershipEvent = await this.stateService.buildEvent<'m.room.member'>({
			type: 'm.room.member',
			content: {
				...membershipEvent.event.content,
				...profile,
			},
			room_id: roomId,
			state_key: userId,
			auth_events: [],
			depth: 0,
			prev_events: [],
			origin_server_ts: Date.now(),
			sender: userId,
		});

		await this.federationService.sendEventToAllServersInRoom(newMembershipEvent);

		if (newMembershipEvent.rejected) {
			throw new Error(newMembershipEvent.rejectReason);
		}

		this.eventEmitterService.emit('homeserver.matrix.membership', {
			event_id: newMembershipEvent.eventId,
			event: newMembershipEvent.event,
		});

		return newMembershipEvent;
	}

	private async _fetchFullBranch(
		eventIds: EventID[],
		residentServer: string,
		serverList: string[],
		context: { event: PersistentEventBase },
	) {
		if (eventIds.length === 0) {
			return [];
		}

		const previousEvents = [] as PersistentEventBase[];
		const { roomId } = context.event;
		const roomVersion = context.event.version;
		const store = this.stateService._getStore(roomVersion);

		let missing = [] as EventID[];

		const { events, missing: stillMissing } = await this._fetchMissingEvents(eventIds, roomVersion, store, residentServer);

		missing = stillMissing;
		previousEvents.push(...events);

		if (missing.length === 0) {
			previousEvents.push(
				...(await this._fetchFullBranch(
					previousEvents.flatMap((e) => e.getPreviousEventIds()),
					residentServer,
					serverList,
					context,
				)),
			);

			return previousEvents;
		}

		this.logger.info({
			msg: 'failed to fetch and process some events',
			roomId,
			branchEventId: context.event.eventId,
			missing,
		});

		if (serverList.length === 0) {
			this.logger.warn({
				msg: 'not enough servers participating in the room to retry missing events',
				roomId,
				branchEventId: context.event.eventId,
				missing,
			});

			throw new Error('Unable to complete room history for the join');
		}

		for await (const askingServer of serverList) {
			if (missing.length === 0) {
				break;
			}

			this.logger.warn({
				msg: 'attempting to fetch events from participating server',
				askingServer,
				roomId,
				branchEventId: context.event.eventId,
				missing,
			});

			const { events, missing: stillMissing } = await this._fetchMissingEvents(missing, roomVersion, store, askingServer);

			missing = stillMissing;
			previousEvents.push(...events);
		}

		if (missing.length > 0) {
			this.logger.error({
				msg: 'server list exhausted, we still have missing events',
				roomId,
				branchEventId: context.event.eventId,
				missing,
			});

			throw new Error('Unable to complete room history for the join');
		}

		// all found
		previousEvents.push(
			...(await this._fetchFullBranch(
				previousEvents.flatMap((e) => e.getPreviousEventIds()),
				residentServer,
				serverList,
				context,
			)),
		);

		return previousEvents;
	}

	private async _fetchMissingEvents(eventIds: EventID[], roomVersion: RoomVersion, store: RoomEventStore, askedServerName: string) {
		const seenEvents = await store.getEvents(eventIds);

		if (seenEvents.length === eventIds.length) {
			return { missing: [], events: [] };
		}

		const needsFetching = new Set(eventIds)
			.difference(new Set(seenEvents.map((e) => e.eventId)))
			.values()
			.toArray();

		const remotePdus = await this.eventFetcherService.fetchEventsFromFederation(needsFetching, askedServerName);

		const cache = new Map<EventID, PersistentEventBase>();
		for (const pdu of remotePdus) {
			const base = PersistentEventFactory.createFromRawEvent(pdu, roomVersion);
			cache.set(base.eventId, base);
		}

		const stillMissing = needsFetching.filter((id) => !cache.has(id));

		return { missing: stillMissing, events: cache.values() };
	}

	async markRoomAsTombstone(
		roomId: RoomID,
		sender: UserID,
		reason = 'This room has been deleted',
		replacementRoomId?: RoomID,
	): Promise<SignedEvent<PduForType<'m.room.tombstone'>>> {
		logger.debug(`Marking room ${roomId} as tombstone by ${sender}`);
		const { serverName } = this.configService;

		const room = await this.roomRepository.findOneById(roomId);
		if (!room) {
			throw new HttpException('Room not found', HttpStatus.NOT_FOUND);
		}
		const isTombstoned = await this.isRoomTombstoned(roomId);
		if (isTombstoned) {
			logger.warn(`Attempted to delete an already tombstoned room: ${roomId}`);
			throw new ForbiddenError('Cannot delete an already tombstoned room');
		}
		if (sender.split(':').pop() !== serverName) {
			throw new HttpException('Invalid sender', HttpStatus.BAD_REQUEST);
		}

		const powerLevelsEvent = await this.eventRepository.findPowerLevelsEventByRoomId(roomId);
		if (!powerLevelsEvent) {
			throw new HttpException('Cannot delete room without power levels', HttpStatus.FORBIDDEN);
		}

		const roomState = await this.stateService.getLatestRoomState2(roomId);

		this.validatePowerLevelForTombstone(roomState, powerLevelsEvent.event, sender);

		const latestEvent = await this.eventService.getLastEventForRoom(roomId);
		const currentDepth = latestEvent?.event?.depth ?? 0;
		const depth = currentDepth + 1;

		const prevEvents = latestEvent ? [latestEvent._id] : [];

		const roomVersion = await this.stateService.getRoomVersion(roomId);

		const event = await this.stateService.buildEvent<'m.room.tombstone'>(
			{
				room_id: roomId,
				sender,
				content: {
					body: reason,
					replacement_room: replacementRoomId,
				},
				// left for buildEvent to select, it knows whether the room version lists the create event
				auth_events: [],
				prev_events: prevEvents,
				depth,
				origin_server_ts: Date.now(),
				unsigned: { age_ts: Date.now() },
				hashes: { sha256: '' },
				signatures: {},
				type: 'm.room.tombstone',
			},
			roomVersion,
		);

		await this.federationService.sendEventToAllServersInRoom(event);

		await this.roomRepository.markRoomAsDeleted(roomId, event.eventId);

		logger.info(`Successfully marked room ${roomId} as tombstone`);

		const { event: eventToReturn } = event;

		return {
			...eventToReturn,
			event_id: event.eventId,
		};
	}

	public async isRoomTombstoned(roomId: RoomID): Promise<boolean> {
		try {
			const room = await this.roomRepository.findOneById(roomId);
			if (room?.room.deleted) {
				logger.debug(`Room ${roomId} is marked as deleted in the room repository`);
				return true;
			}

			const tombstoneEvents = this.eventRepository.findTombstoneEventsByRoomId(roomId);
			return (await tombstoneEvents.toArray()).length > 0;
		} catch (error) {
			logger.error({
				msg: 'Error checking if room is tombstoned',
				roomId,
				err: error,
			});
			return false;
		}
	}

	private validatePowerLevelForTombstone(roomState: RoomState, powerLevels: PduForType<'m.room.power_levels'>, sender: UserID): void {
		const userPowerLevel = roomState.getUserPowerLevel(sender);
		const requiredPowerLevel = powerLevels.content.state_default ?? 50;

		if (userPowerLevel < requiredPowerLevel) {
			throw new HttpException('Insufficient power level to delete room', HttpStatus.FORBIDDEN);
		}
	}

	async setPowerLevelForUser(roomId: RoomID, sender: UserID, userId: UserID, powerLevel: number) {
		const state = await this.stateService.getLatestRoomState2(roomId);

		const existing = state.powerLevels;

		if (!existing) {
			// TODO we should have one always for ours
			throw new Error('Power levels event not found while setting power level for user');
		}

		if (state.privilegedCreators.has(userId)) {
			throw new Error(`Cannot set the power level of room creator ${userId}, from room v12 creators are not listed in power levels`);
		}

		const clone = structuredClone(existing);

		if (!clone?.users) {
			clone.users = {};
		}

		clone.users[userId] = powerLevel;

		const event = await this.stateService.buildEvent<'m.room.power_levels'>(
			{
				type: 'm.room.power_levels',
				content: clone,
				room_id: roomId,
				state_key: '',
				auth_events: [],
				depth: 0,
				prev_events: [],
				origin_server_ts: Date.now(),
				sender,
			},
			state.version,
		);

		await this.federationService.sendEventToAllServersInRoom(event);

		if (event.rejected) {
			throw new Error(event.rejectReason);
		}

		return event;
	}

	async createDirectMessage({ creatorUserId, members, encrypted }: { creatorUserId: UserID; members: UserID[]; encrypted?: boolean }) {
		const roomCreateEvent = PersistentEventFactory.newCreateEvent(creatorUserId, this.configService.defaultRoomVersion);

		await this.stateService.signEvent(roomCreateEvent);

		await this.stateService.handlePdu(roomCreateEvent);

		const profile = await this.profilesService.queryProfile(creatorUserId);

		const creatorMembershipEvent = await this.stateService.buildEvent<'m.room.member'>(
			{
				type: 'm.room.member',
				auth_events: [],
				prev_events: [],
				sender: creatorUserId,
				content: {
					membership: 'join',
					is_direct: true,
					...(profile?.displayname && { displayname: profile.displayname }),
					...(profile?.avatar_url && { avatar_url: profile.avatar_url }),
				},
				depth: 2,
				room_id: roomCreateEvent.roomId,
				state_key: creatorUserId,
				origin_server_ts: Date.now(),
			},
			roomCreateEvent.version,
		);

		await this.stateService.handlePdu(creatorMembershipEvent);

		const powerLevelsEvent = await this.stateService.buildEvent<'m.room.power_levels'>(
			{
				type: 'm.room.power_levels',
				auth_events: [],
				prev_events: [],
				content: {
					users: this.powerLevelUsersForNewRoom(roomCreateEvent, {
						[creatorUserId]: 100,
						...(members.length === 1 ? { [members[0]]: 100 } : {}), // 1:1 DM both get 100 power level
					}),
					users_default: 0,
					events: {
						...DEFAULT_EVENT_POWER_LEVELS,
						'm.room.name': 50,
						'm.room.power_levels': 100,
						'm.room.history_visibility': 100,
						'm.room.canonical_alias': 50,
						'm.room.avatar': 50,
						'm.room.tombstone': 100,
						'm.room.server_acl': 100,
						'm.room.encryption': 100,
					},
					events_default: 0,
					state_default: 50,
					ban: 50,
					kick: 50,
					redact: 50,
					invite: 0,
					// historical: 100,
				},
				room_id: roomCreateEvent.roomId,
				state_key: '',
				depth: 3,
				origin_server_ts: Date.now(),
				sender: creatorUserId,
			},
			roomCreateEvent.version,
		);

		await this.stateService.handlePdu(powerLevelsEvent);

		const joinRulesEvent = await this.stateService.buildEvent<'m.room.join_rules'>(
			{
				type: 'm.room.join_rules',
				auth_events: [],
				prev_events: [],
				content: { join_rule: 'invite' },
				room_id: roomCreateEvent.roomId,
				state_key: '',
				depth: 4,
				origin_server_ts: Date.now(),
				sender: creatorUserId,
			},
			roomCreateEvent.version,
		);

		await this.stateService.handlePdu(joinRulesEvent);

		const historyVisibilityEvent = await this.stateService.buildEvent<'m.room.history_visibility'>(
			{
				type: 'm.room.history_visibility',
				content: { history_visibility: encrypted ? 'joined' : 'shared' },
				room_id: roomCreateEvent.roomId,
				state_key: '',
				auth_events: [],
				depth: 5,
				prev_events: [],
				origin_server_ts: Date.now(),
				sender: creatorUserId,
			},
			roomCreateEvent.version,
		);

		await this.stateService.handlePdu(historyVisibilityEvent);

		const guestAccessEvent = await this.stateService.buildEvent<'m.room.guest_access'>(
			{
				type: 'm.room.guest_access',
				content: { guest_access: 'forbidden' }, // synapse uses 'can_join' for DMs
				room_id: roomCreateEvent.roomId,
				state_key: '',
				auth_events: [],
				depth: 6,
				prev_events: [],
				origin_server_ts: Date.now(),
				sender: creatorUserId,
			},
			roomCreateEvent.version,
		);

		await this.stateService.handlePdu(guestAccessEvent);

		let nextDepth = 7;
		if (encrypted) {
			const encryptionEvent = await this.stateService.buildEvent<'m.room.encryption'>(
				{
					type: 'm.room.encryption',
					content: { algorithm: 'm.megolm.v1.aes-sha2' },
					room_id: roomCreateEvent.roomId,
					state_key: '',
					auth_events: [],
					depth: nextDepth++,
					prev_events: [],
					origin_server_ts: Date.now(),
					sender: creatorUserId,
				},
				roomCreateEvent.version,
			);
			await this.stateService.handlePdu(encryptionEvent);
		}

		for await (const member of members) {
			// TODO we need to query profile for each member to get displayname and avatar
			const targetMembershipEvent = await this.stateService.buildEvent<'m.room.member'>(
				{
					type: 'm.room.member',
					auth_events: [],
					prev_events: [],
					content: {
						membership: 'invite',
						displayname: member.split(':').shift()?.slice(1),
						...(members.length === 1 && { is_direct: true }), // synapse don't send is_direct on invites for group DMs
					},
					room_id: roomCreateEvent.roomId,
					state_key: member,
					depth: nextDepth++,
					origin_server_ts: Date.now(),
					sender: creatorUserId,
				},
				roomCreateEvent.version,
			);

			const targetServerName = extractDomainFromId(member);

			if (targetServerName !== this.configService.serverName) {
				// TODO this may not be the best place to do this validation
				await this.federationValidationService.validateOutboundInvite(member, roomCreateEvent.roomId);

				// get signed invite event
				const inviteResponse = await this.federationService.inviteUser(targetMembershipEvent, roomCreateEvent.version);

				// try to save
				// can only invite if already part of the room
				await this.stateService.handlePdu(PersistentEventFactory.createFromRawEvent(inviteResponse.event, roomCreateEvent.version));

				// void this.federationService.sendEventToAllServersInRoom(
				// 	targetMembershipEvent,
				// );
			} else {
				await this.stateService.handlePdu(targetMembershipEvent);
			}
		}

		return roomCreateEvent.roomId;
	}

	/**
	 * @deprecated Use createDirectMessage instead
	 */
	async createDirectMessageRoom(creatorUserId: UserID, targetUserId: UserID): Promise<RoomID> {
		logger.debug(`Creating direct message room between ${creatorUserId} and ${targetUserId}`);

		const existingRoomId = await this.findExistingDirectMessageRoom(creatorUserId, targetUserId);
		if (existingRoomId) {
			logger.debug(`Found existing DM room ${existingRoomId} between users`);
			return existingRoomId;
		}

		const targetServerName = targetUserId.split(':')[1];
		const localServerName = this.configService.serverName;
		const isExternalUser = targetServerName !== localServerName;

		const { stateService } = this;

		const roomCreateEvent = PersistentEventFactory.newCreateEvent(creatorUserId, this.configService.defaultRoomVersion);

		await stateService.signEvent(roomCreateEvent);

		await stateService.handlePdu(roomCreateEvent);

		// Extract displayname from userId for direct messages
		const creatorDisplayname = creatorUserId.split(':').shift()?.slice(1);
		const profile = await this.profilesService.queryProfile(creatorUserId);

		const creatorMembershipEvent = await stateService.buildEvent<'m.room.member'>(
			{
				type: 'm.room.member',
				content: {
					membership: 'join',
					is_direct: true,
					displayname: creatorDisplayname,
					...(profile?.avatar_url && { avatar_url: profile.avatar_url }),
				},
				room_id: roomCreateEvent.roomId,
				state_key: creatorUserId,
				auth_events: [],
				depth: 0,
				prev_events: [],
				origin_server_ts: Date.now(),
				sender: creatorUserId,
			},
			roomCreateEvent.version,
		);

		await stateService.handlePdu(creatorMembershipEvent);

		const powerLevelsEvent = await stateService.buildEvent<'m.room.power_levels'>(
			{
				type: 'm.room.power_levels',
				content: {
					users: this.powerLevelUsersForNewRoom(roomCreateEvent, {
						[creatorUserId]: 50,
						[targetUserId]: 50,
					}),
					users_default: 0,
					events: { ...DEFAULT_EVENT_POWER_LEVELS },
					events_default: 0,
					state_default: 50,
					ban: 50,
					kick: 50,
					redact: 50,
					invite: 50,
				},
				room_id: roomCreateEvent.roomId,
				state_key: '',
				auth_events: [],
				depth: 0,
				prev_events: [],
				origin_server_ts: Date.now(),
				sender: creatorUserId,
			},
			roomCreateEvent.version,
		);

		await stateService.handlePdu(powerLevelsEvent);

		const joinRulesEvent = await stateService.buildEvent<'m.room.join_rules'>(
			{
				type: 'm.room.join_rules',
				content: { join_rule: 'invite' },
				room_id: roomCreateEvent.roomId,
				state_key: '',
				auth_events: [],
				depth: 0,
				prev_events: [],
				origin_server_ts: Date.now(),
				sender: creatorUserId,
			},
			roomCreateEvent.version,
		);

		await stateService.handlePdu(joinRulesEvent);

		const historyVisibilityEvent = await stateService.buildEvent<'m.room.history_visibility'>(
			{
				type: 'm.room.history_visibility',
				content: { history_visibility: 'shared' },
				room_id: roomCreateEvent.roomId,
				state_key: '',
				auth_events: [],
				depth: 0,
				prev_events: [],
				origin_server_ts: Date.now(),
				sender: creatorUserId,
			},
			roomCreateEvent.version,
		);

		await stateService.handlePdu(historyVisibilityEvent);

		const guestAccessEvent = await stateService.buildEvent<'m.room.guest_access'>(
			{
				type: 'm.room.guest_access',
				content: { guest_access: 'forbidden' },
				room_id: roomCreateEvent.roomId,
				state_key: '',
				auth_events: [],
				depth: 0,
				prev_events: [],
				origin_server_ts: Date.now(),
				sender: creatorUserId,
			},
			roomCreateEvent.version,
		);

		await stateService.handlePdu(guestAccessEvent);

		if (isExternalUser) {
			await this.federationValidationService.validateOutboundInvite(targetUserId, roomCreateEvent.roomId);

			await this.inviteService.inviteUserToRoom(
				targetUserId,
				roomCreateEvent.roomId,
				creatorUserId,
				true, // isDirectMessage
			);
		} else {
			// Extract displayname from userId for direct messages
			// TODO get displayname from profile service instead
			const displayname = targetUserId.split(':').shift()?.slice(1);
			const profile = await this.profilesService.queryProfile(targetUserId);

			const targetMembershipEvent = await stateService.buildEvent<'m.room.member'>(
				{
					type: 'm.room.member',
					content: {
						membership: 'join',
						is_direct: true,
						displayname,
						...(profile?.avatar_url && { avatar_url: profile.avatar_url }),
					},
					room_id: roomCreateEvent.roomId,
					state_key: targetUserId,
					auth_events: [],
					depth: 0,
					prev_events: [],
					origin_server_ts: Date.now(),
					sender: creatorUserId,
				},
				roomCreateEvent.version,
			);

			await stateService.handlePdu(targetMembershipEvent);
		}

		return roomCreateEvent.roomId;
	}

	private async findExistingDirectMessageRoom(userId1: UserID, userId2: UserID): Promise<RoomID | null> {
		try {
			const membershipEvents = await this.eventRepository.findMembershipEventsFromDirectMessageRooms([userId1, userId2]).toArray();

			const roomMemberCounts = new Map<RoomID, Set<string>>();

			for (const event of membershipEvents) {
				const roomId = event.event.room_id;
				const stateKey = event.event.state_key;

				if (!stateKey) continue;

				if (!roomMemberCounts.has(roomId)) {
					roomMemberCounts.set(roomId, new Set());
				}
				const roomMembers = roomMemberCounts.get(roomId);
				if (roomMembers) {
					roomMembers.add(stateKey);
				}
			}

			for await (const [roomId, members] of roomMemberCounts) {
				if (members.size === 2 && members.has(userId1) && members.has(userId2)) {
					const currentMembers = await this.eventRepository.findAllJoinedMembersEventsByRoomId(roomId);
					const currentUserIds = currentMembers.map((m) => m.event.state_key).filter(Boolean);

					if (currentUserIds.length === 2 && currentUserIds.includes(userId1) && currentUserIds.includes(userId2)) {
						return roomId;
					}
				}
			}

			return null;
		} catch (error) {
			logger.error({
				msg: 'Error finding existing DM room between users',
				userId1,
				userId2,
				err: error,
			});
			return null;
		}
	}

	async updateRoomMembership({
		roomId,
		userId,
		membership,
		content,
	}: {
		roomId: RoomID;
		userId: UserID;
		membership: 'join' | 'leave' | 'ban';
		content?: PduForType<'m.room.member'>['content'];
	}) {
		const roomVersion = await this.stateService.getRoomVersion(roomId);

		const membershipEvent = await this.stateService.buildEvent<'m.room.member'>(
			{
				type: 'm.room.member',
				content: {
					membership,
					...content,
				},
				room_id: roomId,
				state_key: userId,
				auth_events: [],
				depth: 0,
				prev_events: [],
				origin_server_ts: Date.now(),
				sender: userId,
			},
			roomVersion,
		);

		await this.federationService.sendEventToAllServersInRoom(membershipEvent);

		if (membershipEvent.rejected) {
			throw new Error(`Failed to update room membership: ${membershipEvent.rejectReason}`);
		}

		return membershipEvent.eventId;
	}
}
