import { beforeEach, describe, expect, it, spyOn, test } from 'bun:test';

import { type EventStore } from '@rocket.chat/federation-core';
import type {
	State,
	EventID,
	PduCreateEventContent,
	PduJoinRuleEventContent,
	PduPowerLevelsEventContent,
	PduRoomNameEventContent,
	PersistentEventBase,
	RoomID,
	RoomVersion,
} from '@rocket.chat/federation-room';
import * as room from '@rocket.chat/federation-room';
import { PersistentEventFactory, RejectCodes } from '@rocket.chat/federation-room';
import { type WithId } from 'mongodb';

import { type ConfigService } from './config.service';
import { DatabaseConnectionService } from './database-connection.service';
import type { EventNotifierService } from './event-notifier.service';
import { MissingAuthorizationEventsError, StateService, UnknownRoomError } from './state.service';
import { EventRepository } from '../repositories/event.repository';
import { StateGraphRepository } from '../repositories/state-graph.repository';
import type { StateGraphStore } from '../repositories/state-graph.repository';

function getDefaultFields() {
	return {
		auth_events: [],
		prev_events: [],
		origin_server_ts: Date.now(),
		depth: 0,
	};
}

function copyEventAndTransform<T extends PersistentEventBase>(e: T, fn: (obj: PersistentEventBase['event']) => typeof obj): T {
	const { event } = e;

	return PersistentEventFactory.createFromRawEvent(fn(event), e.version) as T;
}

function stripPreviousEvents<T extends PersistentEventBase>(e: T): T {
	return copyEventAndTransform(e, (obj) => {
		const modify = JSON.parse(JSON.stringify(obj));
		modify.prev_events = [];

		return modify;
	});
}

function stripPreviousAndAuthEvents<T extends PersistentEventBase>(e: T): T {
	return copyEventAndTransform(e, (obj) => {
		const modify = JSON.parse(JSON.stringify(obj));
		modify.prev_events = [];
		modify.auth_events = [];

		return modify;
	});
}

function compareStates(state1: State, state2: typeof state1) {
	// convert to an object with eventy.eventId
	const s1 = Object.entries(Object.fromEntries(state1.entries())).reduce((acc, [key, event]) => {
		acc[key] = event.eventId;
		return acc;
	}, {} as Record<string, EventID>);

	const s2 = Object.entries(Object.fromEntries(state2.entries())).reduce((acc, [key, event]) => {
		acc[key] = event.eventId;
		return acc;
	}, {} as Record<string, EventID>);

	expect(s1).toEqual(s2);
}

let stateService: StateService;

async function copyDepth<F extends PersistentEventBase, T extends PersistentEventBase>(from: F, to: T): Promise<T> {
	const store = stateService._getStore(from.version);

	const previousEvents = await store.getEvents(from.getPreviousEventIds());

	const toStripped = stripPreviousAndAuthEvents(to);

	toStripped.addPrevEvents(previousEvents);

	const state = await stateService.getStateAtEvent(from);

	for (const key of to.getAuthEventStateKeys()) {
		const event = state.get(key);
		if (event) {
			toStripped.authedBy(event);
		}
	}

	(toStripped as any).rawEvent.depth = from.depth;

	return toStripped;
}

describe('StateService', async () => {
	if (!process.env.RUN_MONGO_TESTS) {
		console.warn('Skipping tests that require a database');
		return;
	}

	const databaseConfig = {
		uri: process.env.MONGO_URI || 'mongodb://localhost:27017?directConnection=true',
		name: 'matrix_test',
		poolSize: 100,
	};

	const configServiceInstance = {
		getSigningKey: async () => {
			/* noop */
		},
		serverName: 'example.com',
	} as unknown as ConfigService;

	const database = new DatabaseConnectionService(databaseConfig);

	const eventCollection = (await database.getDb()).collection<WithId<EventStore>>('events_test');
	const stateGraphCollection = (await database.getDb()).collection<StateGraphStore>('state_graph_test');

	beforeEach(async () => {
		await Promise.all([eventCollection.deleteMany({}), stateGraphCollection.deleteMany({})]);
	});

	const eventRepository = new EventRepository(eventCollection);
	const stateGraphRepository = new StateGraphRepository(stateGraphCollection);

	// TODO: use IStateService
	stateService = new StateService(stateGraphRepository, eventRepository, configServiceInstance);

	const notifierStub = {
		notify: () => Promise.resolve(),
	} as unknown as EventNotifierService;

	const createRoom = async (
		joinRule: PduJoinRuleEventContent['join_rule'],
		userPowers: PduPowerLevelsEventContent['users'] = {},
		eventsPowers: PduPowerLevelsEventContent['events'] = {},
	) => {
		const username = '@alice:example.com';
		const name = 'Test Room';

		const roomCreateEvent = PersistentEventFactory.newCreateEvent(username as room.UserID, '10');
		await stateService.handlePdu(roomCreateEvent);

		const roomVersion: RoomVersion = roomCreateEvent.getContent<PduCreateEventContent>().room_version;

		const creatorMembershipEvent = await stateService.buildEvent<'m.room.member'>(
			{
				type: 'm.room.member',
				room_id: roomCreateEvent.roomId,
				sender: username as room.UserID,
				state_key: username as room.UserID,
				content: { membership: 'join' },
				...getDefaultFields(),
			},
			roomVersion,
		);

		await stateService.handlePdu(creatorMembershipEvent);

		const roomNameEvent = await stateService.buildEvent<'m.room.name'>(
			{
				room_id: roomCreateEvent.roomId,
				sender: username as room.UserID,
				content: { name },
				state_key: '',
				type: 'm.room.name',
				...getDefaultFields(),
			},
			roomVersion,
		);

		await stateService.handlePdu(roomNameEvent);

		const powerLevelEvent = await stateService.buildEvent<'m.room.power_levels'>(
			{
				type: 'm.room.power_levels',
				room_id: roomCreateEvent.roomId,
				sender: username as room.UserID,
				state_key: '',
				content: {
					users: {
						[username]: 100,
						...userPowers,
					},
					users_default: 0,
					events: {
						...eventsPowers,
					},
					events_default: 0,
					state_default: 50,
					ban: 50,
					kick: 50,
					redact: 50,
					invite: 50,
				},
				...getDefaultFields(),
			},
			roomVersion,
		);

		await stateService.handlePdu(powerLevelEvent);

		const joinRuleEvent = await stateService.buildEvent<'m.room.join_rules'>(
			{
				room_id: roomCreateEvent.roomId,
				sender: username as room.UserID,
				content: { join_rule: joinRule },
				type: 'm.room.join_rules',
				state_key: '',
				...getDefaultFields(),
			},
			roomVersion,
		);

		await stateService.handlePdu(joinRuleEvent);

		return {
			roomCreateEvent,
			joinRuleEvent,
			powerLevelEvent,
			creatorMembershipEvent,
			roomNameEvent,
		};
	};

	const getStore = (cache: Map<EventID, PersistentEventBase>): room.EventStore => ({
		getEvents: (eventIds: EventID[]) => {
			return Promise.resolve(eventIds.map((eid) => cache.get(eid)!));
		},
	});

	const partialStateEvents = await Promise.all([
		async () => {
			const username = '@alice:anotherserver.com' as room.UserID;
			const name = 'Test Partial State Room';

			const roomCreateEvent = PersistentEventFactory.newCreateEvent(username as room.UserID, '10');

			const roomVersion = roomCreateEvent.version;

			const creatorMembershipEvent = await stateService.buildEvent<'m.room.member'>(
				{
					type: 'm.room.member',
					room_id: roomCreateEvent.roomId,
					sender: username as room.UserID,
					state_key: username as room.UserID,
					content: { membership: 'join' },
					...getDefaultFields(),
					prev_events: [roomCreateEvent.eventId],
					auth_events: [roomCreateEvent.eventId],
					depth: 1,
				},
				roomVersion,
			);

			// insert a random message event to make the tree incomplete
			const messageEvent = await stateService.buildEvent<'m.room.message'>(
				{
					room_id: roomCreateEvent.roomId,
					sender: username,
					content: { body: 'hello world', msgtype: 'm.text' },
					type: 'm.room.message',
					...getDefaultFields(),
					prev_events: [creatorMembershipEvent.eventId],
					auth_events: [creatorMembershipEvent.eventId, roomCreateEvent.eventId],
					depth: 2,
				},
				roomVersion,
			);

			const roomNameEvent = await stateService.buildEvent<'m.room.name'>(
				{
					room_id: roomCreateEvent.roomId,
					sender: username as room.UserID,
					content: { name },
					state_key: '',
					type: 'm.room.name',
					...getDefaultFields(),
					prev_events: [messageEvent.eventId],
					auth_events: [creatorMembershipEvent.eventId, roomCreateEvent.eventId],
					depth: 3,
				},
				roomVersion,
			);

			const joinRuleEvent = await stateService.buildEvent<'m.room.join_rules'>(
				{
					room_id: roomCreateEvent.roomId,
					sender: username as room.UserID,
					content: { join_rule: 'public' },
					type: 'm.room.join_rules',
					state_key: '',
					...getDefaultFields(),
					prev_events: [roomNameEvent.eventId],
					auth_events: [roomCreateEvent.eventId, creatorMembershipEvent.eventId],
					depth: 4,
				},
				roomVersion,
			);

			const powerLevelEvent = await stateService.buildEvent<'m.room.power_levels'>(
				{
					type: 'm.room.power_levels',
					room_id: roomCreateEvent.roomId,
					sender: username as room.UserID,
					state_key: '',
					content: {
						users: {
							[username]: 100,
						},
						users_default: 0,
						events: {},
						events_default: 0,
						state_default: 50,
						ban: 50,
						kick: 50,
						redact: 50,
						invite: 50,
					},
					...getDefaultFields(),
					prev_events: [joinRuleEvent.eventId],
					auth_events: [roomCreateEvent.eventId, creatorMembershipEvent.eventId, joinRuleEvent.eventId],
					depth: 5,
				},
				roomVersion,
			);

			const ourUserJoinEvent = await stateService.buildEvent<'m.room.member'>(
				{
					type: 'm.room.member',
					room_id: roomCreateEvent.roomId,
					sender: '@us:example.com' as room.UserID,
					state_key: '@us:example.com' as room.UserID,
					content: { membership: 'join' },
					...getDefaultFields(),
					prev_events: [powerLevelEvent.eventId],
					auth_events: [roomCreateEvent.eventId, powerLevelEvent.eventId, joinRuleEvent.eventId],
					depth: 6,
				},
				roomVersion,
			);
			const state = {
				roomCreateEvent,
				powerLevelEvent,
				creatorMembershipEvent,
				roomNameEvent,
				ourUserJoinEvent,
				joinRuleEvent,
			};

			const map = new Map<EventID, PersistentEventBase>();
			const authChainSet = new Set<EventID>();
			for (const event of Object.values(state)) {
				map.set(event.eventId, event);
			}

			const store = getStore(map);

			for await (const event of Object.values(state)) {
				for (const eventId of await room.getAuthChain(event, store)) {
					authChainSet.add(eventId);
				}
			}

			const authChain = Array.from(authChainSet.values()).map((eid) => map.get(eid)!);

			return {
				state,
				authChain,
				missingEvents: [messageEvent] as PersistentEventBase[],
			};
		},
		// multiple missing in the middle
		async () => {
			const username = '@alice:anotherserver.com' as room.UserID;
			const name = 'Test Partial State Room';

			const roomCreateEvent = PersistentEventFactory.newCreateEvent(username as room.UserID, '10');

			const roomVersion = roomCreateEvent.version;

			const creatorMembershipEvent = await stateService.buildEvent<'m.room.member'>(
				{
					type: 'm.room.member',
					room_id: roomCreateEvent.roomId,
					sender: username as room.UserID,
					state_key: username as room.UserID,
					content: { membership: 'join' },
					...getDefaultFields(),
					prev_events: [roomCreateEvent.eventId],
					auth_events: [roomCreateEvent.eventId],
					depth: 1,
				},
				roomVersion,
			);

			// insert a random message event to make the tree incomplete
			const messageEvent = await stateService.buildEvent<'m.room.message'>(
				{
					room_id: roomCreateEvent.roomId,
					sender: username,
					content: { body: 'hello world', msgtype: 'm.text' },
					type: 'm.room.message',
					...getDefaultFields(),
					prev_events: [creatorMembershipEvent.eventId],
					auth_events: [creatorMembershipEvent.eventId, roomCreateEvent.eventId],
					depth: 2,
				},
				roomVersion,
			);

			// this should become an extremity now since no known event will point to this
			const roomNameEvent = await stateService.buildEvent<'m.room.name'>(
				{
					room_id: roomCreateEvent.roomId,
					sender: username as room.UserID,
					content: { name },
					state_key: '',
					type: 'm.room.name',
					...getDefaultFields(),
					prev_events: [messageEvent.eventId],
					auth_events: [creatorMembershipEvent.eventId, roomCreateEvent.eventId],
					depth: 3,
				},
				roomVersion,
			);

			// insert another random message event to make the tree incomplete
			const messageEvent2 = await stateService.buildEvent<'m.room.message'>(
				{
					room_id: roomCreateEvent.roomId,
					sender: username,
					content: { body: 'hello world', msgtype: 'm.text' },
					type: 'm.room.message',
					...getDefaultFields(),
					prev_events: [roomNameEvent.eventId],
					auth_events: [creatorMembershipEvent.eventId, roomCreateEvent.eventId],
					depth: 4,
				},
				roomVersion,
			);

			const joinRuleEvent = await stateService.buildEvent<'m.room.join_rules'>(
				{
					room_id: roomCreateEvent.roomId,
					sender: username as room.UserID,
					content: { join_rule: 'public' },
					type: 'm.room.join_rules',
					state_key: '',
					...getDefaultFields(),
					prev_events: [messageEvent2.eventId],
					auth_events: [roomCreateEvent.eventId, creatorMembershipEvent.eventId],
					depth: 5,
				},
				roomVersion,
			);

			const powerLevelEvent = await stateService.buildEvent<'m.room.power_levels'>(
				{
					type: 'm.room.power_levels',
					room_id: roomCreateEvent.roomId,
					sender: username as room.UserID,
					state_key: '',
					content: {
						users: {
							[username]: 100,
						},
						users_default: 0,
						events: {},
						events_default: 0,
						state_default: 50,
						ban: 50,
						kick: 50,
						redact: 50,
						invite: 50,
					},
					...getDefaultFields(),
					prev_events: [joinRuleEvent.eventId],
					auth_events: [roomCreateEvent.eventId, creatorMembershipEvent.eventId, joinRuleEvent.eventId],
					depth: 6,
				},
				roomVersion,
			);

			const ourUserJoinEvent = await stateService.buildEvent<'m.room.member'>(
				{
					type: 'm.room.member',
					room_id: roomCreateEvent.roomId,
					sender: '@us:example.com' as room.UserID,
					state_key: '@us:example.com' as room.UserID,
					content: { membership: 'join' },
					...getDefaultFields(),
					prev_events: [powerLevelEvent.eventId],
					auth_events: [roomCreateEvent.eventId, powerLevelEvent.eventId, joinRuleEvent.eventId],
					depth: 7,
				},
				roomVersion,
			);

			const state = {
				roomCreateEvent,
				powerLevelEvent,
				creatorMembershipEvent,
				roomNameEvent,
				ourUserJoinEvent,
				joinRuleEvent,
			};

			const map = new Map<EventID, PersistentEventBase>();
			const authChainSet = new Set<EventID>();
			for (const event of Object.values(state)) {
				map.set(event.eventId, event);
			}

			const store = getStore(map);

			for await (const event of Object.values(state)) {
				for (const eventId of await room.getAuthChain(event, store)) {
					authChainSet.add(eventId);
				}
			}

			const authChain = Array.from(authChainSet.values()).map((eid) => map.get(eid)!);

			return {
				state,
				authChain,

				missingEvents: [messageEvent, messageEvent2] as PersistentEventBase[],
			};
		},
		async () => {
			const creator = '@alice:anotherserver.com' as room.UserID;
			const name = 'Test Partial State Room';

			const roomCreateEvent = PersistentEventFactory.newCreateEvent(creator as room.UserID, '10');

			const roomVersion = roomCreateEvent.version;

			const creatorMembershipEvent = await stateService.buildEvent<'m.room.member'>(
				{
					type: 'm.room.member',
					room_id: roomCreateEvent.roomId,
					sender: creator as room.UserID,
					state_key: creator as room.UserID,
					content: { membership: 'join' },
					...getDefaultFields(),
					prev_events: [roomCreateEvent.eventId],
					auth_events: [roomCreateEvent.eventId],
					depth: 1,
				},
				roomVersion,
			);

			// insert a random message event to make the tree incomplete
			const messageEvent = await stateService.buildEvent<'m.room.message'>(
				{
					room_id: roomCreateEvent.roomId,
					sender: creator,
					content: { body: 'hello world', msgtype: 'm.text' },
					type: 'm.room.message',
					...getDefaultFields(),
					prev_events: [creatorMembershipEvent.eventId],
					auth_events: [creatorMembershipEvent.eventId, roomCreateEvent.eventId],
					depth: 2,
				},
				roomVersion,
			);

			// this should become an extremity now since no known event will point to this
			const roomNameEvent = await stateService.buildEvent<'m.room.name'>(
				{
					room_id: roomCreateEvent.roomId,
					sender: creator as room.UserID,
					content: { name },
					state_key: '',
					type: 'm.room.name',
					...getDefaultFields(),
					prev_events: [messageEvent.eventId],
					auth_events: [creatorMembershipEvent.eventId, roomCreateEvent.eventId],
					depth: 3,
				},
				roomVersion,
			);

			// insert another random message event to make the tree incomplete
			const messageEvent2 = await stateService.buildEvent<'m.room.message'>(
				{
					room_id: roomCreateEvent.roomId,
					sender: creator,
					content: { body: 'hello world', msgtype: 'm.text' },
					type: 'm.room.message',
					...getDefaultFields(),
					prev_events: [roomNameEvent.eventId],
					auth_events: [creatorMembershipEvent.eventId, roomCreateEvent.eventId],
					depth: 4,
				},
				roomVersion,
			);

			const joinRuleEvent = await stateService.buildEvent<'m.room.join_rules'>(
				{
					room_id: roomCreateEvent.roomId,
					sender: creator as room.UserID,
					content: { join_rule: 'invite' },
					type: 'm.room.join_rules',
					state_key: '',
					...getDefaultFields(),
					prev_events: [messageEvent2.eventId],
					auth_events: [roomCreateEvent.eventId, creatorMembershipEvent.eventId],
					depth: 5,
				},
				roomVersion,
			);

			const powerLevelEvent = await stateService.buildEvent<'m.room.power_levels'>(
				{
					type: 'm.room.power_levels',
					room_id: roomCreateEvent.roomId,
					sender: creator as room.UserID,
					state_key: '',
					content: {
						users: {
							[creator]: 100,
						},
						users_default: 0,
						events: {},
						events_default: 0,
						state_default: 50,
						ban: 50,
						kick: 50,
						redact: 50,
						invite: 50,
					},
					...getDefaultFields(),
					prev_events: [joinRuleEvent.eventId],
					auth_events: [roomCreateEvent.eventId, creatorMembershipEvent.eventId, joinRuleEvent.eventId],
					depth: 6,
				},
				roomVersion,
			);

			const ourUserInviteEvent = await stateService.buildEvent<'m.room.member'>(
				{
					type: 'm.room.member',
					room_id: roomCreateEvent.roomId,
					sender: creator,
					state_key: '@us:example.com' as room.UserID,
					content: { membership: 'invite' },
					...getDefaultFields(),
					prev_events: [powerLevelEvent.eventId],
					auth_events: [roomCreateEvent.eventId, powerLevelEvent.eventId, joinRuleEvent.eventId, creatorMembershipEvent.eventId],
					depth: 7,
				},
				roomVersion,
			);

			const ourUserJoinEvent = await stateService.buildEvent<'m.room.member'>(
				{
					type: 'm.room.member',
					room_id: roomCreateEvent.roomId,
					sender: '@us:example.com' as room.UserID,
					state_key: '@us:example.com' as room.UserID,
					content: { membership: 'join' },
					...getDefaultFields(),
					prev_events: [ourUserInviteEvent.eventId],
					auth_events: [roomCreateEvent.eventId, powerLevelEvent.eventId, joinRuleEvent.eventId, ourUserInviteEvent.eventId],
					depth: 8,
				},
				roomVersion,
			);

			const state = {
				roomCreateEvent,
				powerLevelEvent,
				creatorMembershipEvent,
				roomNameEvent,
				ourUserJoinEvent,
				ourUserInviteEvent,
				joinRuleEvent,
			};

			const map = new Map<EventID, PersistentEventBase>();
			const authChainSet = new Set<EventID>();
			for (const event of Object.values(state)) {
				map.set(event.eventId, event);
			}

			const store = getStore(map);

			for await (const event of Object.values(state)) {
				for (const eventId of await room.getAuthChain(event, store)) {
					authChainSet.add(eventId);
				}
			}

			const authChain = Array.from(authChainSet.values()).map((eid) => map.get(eid)!);

			return {
				state,
				authChain,

				missingEvents: [messageEvent, messageEvent2] as PersistentEventBase[],
			};
		},
	]);

	const joinUser = async (roomId: string, userId: string) => {
		return _setUserMembership(roomId, userId, 'join');
	};

	const banUser = async (roomId: string, userId: string, sender: string) => {
		return _setUserMembership(roomId, userId, 'ban', sender);
	};

	const leaveUser = async (roomId: string, userId: string) => {
		return _setUserMembership(roomId, userId, 'leave');
	};

	const inviteUser = async (roomId: string, userId: string, sender: string) => {
		return _setUserMembership(roomId, userId, 'invite', sender);
	};

	const _setUserMembership = async (
		roomId: string,
		userId: string,
		membership: room.PduMembershipEventContent['membership'],
		sender?: string,
	) => {
		const roomVersion = await stateService.getRoomVersion(roomId);
		const membershipEvent = await stateService.buildEvent<'m.room.member'>(
			{
				type: 'm.room.member',
				room_id: roomId as room.RoomID,
				sender: (sender || userId) as room.UserID,
				state_key: userId as room.UserID,
				content: { membership },
				...getDefaultFields(),
			},
			roomVersion,
		);

		await stateService.handlePdu(membershipEvent);

		return membershipEvent;
	};

	it('001 should correctly calculate state through linear changes', async () => {
		const { roomCreateEvent, roomNameEvent, joinRuleEvent, powerLevelEvent, creatorMembershipEvent } = await createRoom('public');

		const stateAtEvent = new Map<EventID, State>();

		const { roomId } = roomCreateEvent;
		const creator = roomCreateEvent.getCreator() as room.UserID;

		const state = await stateService.getLatestRoomState(roomId);

		// check each event
		expect(state.get(roomCreateEvent.getUniqueStateIdentifier())).toHaveProperty('eventId', roomCreateEvent.eventId);
		expect(state.get(roomNameEvent.getUniqueStateIdentifier())).toHaveProperty('eventId', roomNameEvent.eventId);
		expect(state.get(joinRuleEvent.getUniqueStateIdentifier())).toHaveProperty('eventId', joinRuleEvent.eventId);
		expect(state.get(powerLevelEvent.getUniqueStateIdentifier())).toHaveProperty('eventId', powerLevelEvent.eventId);
		expect(state.get(creatorMembershipEvent.getUniqueStateIdentifier())).toHaveProperty('eventId', creatorMembershipEvent.eventId);

		expect(state.size).toBe(5);

		const bob = '@bob:example.com';
		const bobJoinEvent = await joinUser(roomId, bob);

		const state2 = await stateService.getLatestRoomState(roomId);
		expect(state2.size).toBe(6);
		expect(state2.get(bobJoinEvent.getUniqueStateIdentifier())).toHaveProperty('eventId', bobJoinEvent.eventId);

		stateAtEvent.set(bobJoinEvent.eventId, state2);

		const bobLeaveEvent = await leaveUser(roomId, bob);
		const state3 = await stateService.getLatestRoomState(roomId);

		expect(state3.size).toBe(6); // same as before
		expect(state3.get(bobLeaveEvent.getUniqueStateIdentifier())).toHaveProperty('eventId', bobLeaveEvent.eventId);

		stateAtEvent.set(bobLeaveEvent.eventId, state3);

		// do same for random1 and random2
		const random1 = '@random1:example.com';
		const random1JoinEvent = await joinUser(roomId, random1);
		const state4 = await stateService.getLatestRoomState(roomId);
		expect(state4.size).toBe(7);
		expect(state4.get(random1JoinEvent.getUniqueStateIdentifier())).toHaveProperty('eventId', random1JoinEvent.eventId);
		const random2 = '@random2:example.com';
		const random2JoinEvent = await joinUser(roomId, random2);
		const state5 = await stateService.getLatestRoomState(roomId);
		expect(state5.size).toBe(8);
		expect(state5.get(random2JoinEvent.getUniqueStateIdentifier())).toHaveProperty('eventId', random2JoinEvent.eventId);

		stateAtEvent.set(random1JoinEvent.eventId, state4);
		stateAtEvent.set(random2JoinEvent.eventId, state5);

		// change room name now
		const newRoomName = 'New Room Name';
		const roomNameEvent2 = await stateService.buildEvent<'m.room.name'>(
			{
				room_id: roomId,
				sender: roomCreateEvent.getCreator() as room.UserID,
				content: { name: newRoomName },
				state_key: '',
				type: 'm.room.name',
				...getDefaultFields(),
			},
			roomCreateEvent.getContent().room_version,
		);
		await stateService.handlePdu(roomNameEvent2);
		const state6 = await stateService.getLatestRoomState(roomId);
		expect(state6.size).toBe(8); // same as before, overwriting existing name
		expect(state6.get(roomNameEvent2.getUniqueStateIdentifier())).toHaveProperty('eventId', roomNameEvent2.eventId);

		stateAtEvent.set(roomNameEvent2.eventId, state6);

		// ban random3
		const random3 = '@random3:example.com';
		const banRandom1Event = await banUser(roomId, random3, creator);
		const state7 = await stateService.getLatestRoomState(roomId);
		expect(state7.size).toBe(9);
		expect(state7.get(banRandom1Event.getUniqueStateIdentifier())).toHaveProperty('eventId', banRandom1Event.eventId);

		stateAtEvent.set(banRandom1Event.eventId, state7);

		// have random3 change the name of the room
		const roomNameEvent3 = await stateService.buildEvent<'m.room.name'>(
			{
				room_id: roomId,
				sender: random3 as room.UserID,
				content: { name: 'Hacked Name' },
				state_key: '',
				type: 'm.room.name',
				...getDefaultFields(),
			},
			roomCreateEvent.getContent().room_version,
		);
		await expect(stateService.handlePdu(roomNameEvent3)).rejects.toThrow();
		const state8 = await stateService.getLatestRoomState(roomId);
		expect(state8.size).toBe(9); // same as before, bob was banned can't change name
		compareStates(state7, state8);

		const stateShouldBe6 = await stateService.getStateAtEvent(roomNameEvent2);
		compareStates(stateAtEvent.get(roomNameEvent2.eventId)!, stateShouldBe6);

		// send a message
		const message = await stateService.buildEvent<'m.room.message'>(
			{
				type: 'm.room.message',
				room_id: roomId,
				sender: creator,
				content: { msgtype: 'm.text', body: '' },
				...getDefaultFields(),
			},
			roomCreateEvent.version,
		);

		await stateService.handlePdu(message);

		const state9 = await stateService.getLatestRoomState(roomId);
		compareStates(state9, state8); // shouldn't change state

		const stateAtMessage = await stateService.getStateAtEvent(message);
		compareStates(stateAtMessage, state9);
	});

	it('01 should return the create event wrapper for room id', async () => {
		await expect(stateService.getCreateEvent('abcd' as RoomID)).rejects.toThrowError(UnknownRoomError);

		const { roomCreateEvent } = await createRoom('public');

		const createEvent = await stateService.getCreateEvent(roomCreateEvent.roomId);

		expect(createEvent.eventId).toBe(roomCreateEvent.eventId);
		expect(createEvent.version).toBe(roomCreateEvent.version);
		// the accessor resolves the creator per version, callers never read content.creator
		expect(createEvent.getCreator()).toBe(roomCreateEvent.getCreator());
	});

	it('02 should get the correct room version', async () => {
		const { roomCreateEvent } = await createRoom('public');

		const roomVersion = await stateService.getRoomVersion(roomCreateEvent.roomId);

		expect(roomVersion).toBe(roomCreateEvent.getContent<PduCreateEventContent>().room_version as RoomVersion);

		await expect(stateService.getRoomVersion('roomId' as RoomID)).rejects.toThrowError(UnknownRoomError);
	});

	it('03 should find the correct state at an event', async () => {
		const { roomCreateEvent } = await createRoom('public');

		const events = await Promise.all([
			joinUser(roomCreateEvent.roomId, '@bob:example.com'),
			joinUser(roomCreateEvent.roomId, '@charlie:example.com'),
			// random1
			joinUser(roomCreateEvent.roomId, '@random1:example.com'),
			joinUser(roomCreateEvent.roomId, '@random2:example.com'),
		]);

		// at each event the corresponding user should be in state

		for await (const event of events) {
			const stateAtEvent = await stateService.getStateAtEvent(event);
			expect(stateAtEvent.get(event.getUniqueStateIdentifier())?.getContent()).toHaveProperty('membership', 'join');
		}
	});

	// NOTE: need state_id implementation and correlate with synapse to confirm the behavior
	// challenge is if we get a duplicate and drop it from state, but is still part of prev_events as new events come in, how are we supposed to behave then?
	// at the same time if we send out a duplicate, it will be dropped by the other side, but we will continue to
	// add it in prev_events.
	// idempotency both ways is important, at the same time need to be able to handle non idempotent requests
	test.failing('should make idempotent state changes', async () => {
		const { roomCreateEvent } = await createRoom('public');

		const newUser = '@bob:example.com';

		const joinEvent1 = await joinUser(roomCreateEvent.roomId, newUser);

		const state1 = await stateService.getLatestRoomState(roomCreateEvent.roomId);
		expect(state1.get(joinEvent1.getUniqueStateIdentifier())).toHaveProperty('eventId', joinEvent1.eventId);

		const joinEvent2 = await joinUser(roomCreateEvent.roomId, newUser);

		expect(joinEvent1.eventId).not.toBe(joinEvent2.eventId);

		const state2 = await stateService.getLatestRoomState(roomCreateEvent.roomId);
		expect(state2.get(joinEvent2.getUniqueStateIdentifier())).toHaveProperty(
			'eventId',
			joinEvent1.eventId, // same as old eventid
		);
	});

	it('05 should create a room successfully', async () => {
		const {
			roomCreateEvent: { roomId },
		} = await createRoom('public');
		expect(roomId).toBeDefined();
		return expect(stateService.getLatestRoomState2(roomId)).resolves.toBeDefined();
	});

	it('06 should successfully have a user join the room', async () => {
		const { roomCreateEvent } = await createRoom('public');

		const newUser = '@bob:example.com';

		await joinUser(roomCreateEvent.roomId, newUser);

		const state = await stateService.getLatestRoomState2(roomCreateEvent.roomId);
		expect(state.isUserInRoom(newUser)).toBe(true);
	});

	it('07 should have a user leave the room successfully', async () => {
		const { roomCreateEvent } = await createRoom('public');
		const newUser = '@bob:example.com';

		await joinUser(roomCreateEvent.roomId, newUser);

		await leaveUser(roomCreateEvent.roomId, newUser);

		const state = await stateService.getLatestRoomState2(roomCreateEvent.roomId);
		expect(state.getUserMembership(newUser)).toBe('leave');
	});

	it('08 should not allow joining if room is imenvite only', async () => {
		const { roomCreateEvent } = await createRoom('invite');
		const newUser = '@bob:example.com' as room.UserID;
		const membershipEvent = await stateService.buildEvent<'m.room.member'>(
			{
				type: 'm.room.member',
				room_id: roomCreateEvent.roomId,
				sender: newUser,
				state_key: newUser,
				content: { membership: 'join' },
				...getDefaultFields(),
			},
			roomCreateEvent.getContent<PduCreateEventContent>().room_version,
		);

		await expect(stateService.handlePdu(membershipEvent)).rejects.toThrow();

		expect(membershipEvent.rejected).toBeTrue();
		expect(membershipEvent.rejectCode).toBe(RejectCodes.AuthError);
	});

	it('08b should keep rejecting a join stored as rejected when it is handled again', async () => {
		const { roomCreateEvent } = await createRoom('invite');
		const newUser = '@bob:example.com' as room.UserID;
		const roomVersion = roomCreateEvent.getContent<PduCreateEventContent>().room_version;
		const membershipEvent = await stateService.buildEvent<'m.room.member'>(
			{
				type: 'm.room.member',
				room_id: roomCreateEvent.roomId,
				sender: newUser,
				state_key: newUser,
				content: { membership: 'join' },
				...getDefaultFields(),
			},
			roomVersion,
		);
		await expect(stateService.handlePdu(membershipEvent)).rejects.toThrow();

		const again = PersistentEventFactory.createFromRawEvent(membershipEvent.event, roomVersion);

		await expect(stateService.handlePdu(again)).rejects.toBeInstanceOf(room.StateResolverAuthorizationError);
		expect(again.rejected).toBeTrue();
		expect(again.rejectCode).toBe(RejectCodes.AuthError);
	});

	it('09 should allow joining if invited in invite only room', async () => {
		const { roomCreateEvent } = await createRoom('invite');
		const newUser = '@bob:example.com' as room.UserID;

		await inviteUser(roomCreateEvent.roomId, newUser, roomCreateEvent.getCreator());

		expect((await stateService.getLatestRoomState2(roomCreateEvent.roomId)).isUserInvited(newUser)).toBeTrue();

		await joinUser(roomCreateEvent.roomId, newUser);

		const state = await stateService.getLatestRoomState2(roomCreateEvent.roomId);
		expect(state.isUserInRoom(newUser)).toBe(true);
	});

	it('09b should postpone, not reject, a join whose auth events are not stored yet', async () => {
		const { roomCreateEvent, joinRuleEvent } = await createRoom('invite');
		const newUser = '@bob:example.com' as room.UserID;

		await inviteUser(roomCreateEvent.roomId, newUser, roomCreateEvent.getCreator());

		const membershipEvent = await stateService.buildEvent<'m.room.member'>(
			{
				type: 'm.room.member',
				room_id: roomCreateEvent.roomId,
				sender: newUser,
				state_key: newUser,
				content: { membership: 'join' },
				...getDefaultFields(),
			},
			roomCreateEvent.version,
		);
		expect(membershipEvent.getAuthEventIds()).toContain(joinRuleEvent.eventId);

		// the join rules are still being written by another flow, like send_join's initial state
		const joinRuleRecord = await eventCollection.findOne({ _id: joinRuleEvent.eventId });
		await eventCollection.deleteOne({ _id: joinRuleEvent.eventId });

		await expect(stateService.handlePdu(membershipEvent)).rejects.toBeInstanceOf(MissingAuthorizationEventsError);
		expect(membershipEvent.rejected).toBeFalse();
		expect(await eventRepository.findById(membershipEvent.eventId)).toBeNull();

		await eventCollection.insertOne(joinRuleRecord!);

		await stateService.handlePdu(membershipEvent);

		expect((await stateService.getLatestRoomState2(roomCreateEvent.roomId)).isUserInRoom(newUser)).toBeTrue();
	});

	it('10 should not allow joining if banned', async () => {
		const { roomCreateEvent } = await createRoom('public');
		const newUser = '@bob:example.com' as room.UserID;
		// join first
		await joinUser(roomCreateEvent.roomId, newUser);

		expect((await stateService.getLatestRoomState2(roomCreateEvent.roomId)).isUserInRoom(newUser)).toBeTrue();

		await banUser(roomCreateEvent.roomId, newUser, roomCreateEvent.getCreator());

		expect((await stateService.getLatestRoomState2(roomCreateEvent.roomId)).getUserMembership(newUser)).toBe('ban');

		const membershipEventJoin2 = await stateService.buildEvent<'m.room.member'>(
			{
				type: 'm.room.member',
				room_id: roomCreateEvent.roomId,
				sender: newUser,
				state_key: newUser,
				content: { membership: 'join' },
				...getDefaultFields(),
			},
			roomCreateEvent.getContent<PduCreateEventContent>().room_version,
		);

		await expect(stateService.handlePdu(membershipEventJoin2)).rejects.toThrow();
		expect(membershipEventJoin2.rejected).toBeTrue();
		expect(membershipEventJoin2.rejectCode).toBe(RejectCodes.AuthError);
	});

	it('11 should soft fail events', async () => {
		const { roomCreateEvent } = await createRoom('public');

		// add a user
		const bob = '@bob:example.com' as room.UserID;
		await joinUser(roomCreateEvent.roomId, bob);
		// ban bob now
		const banBobEvent = await banUser(roomCreateEvent.roomId, bob, roomCreateEvent.getCreator());

		const state1 = await stateService.getLatestRoomState2(roomCreateEvent.roomId);
		expect(state1.getUserMembership(bob)).toBe('ban');

		// now we try to make bob "leave", but set the depth manually to be before he was banned
		// leave is a state event
		const bobLeaveEvent = stripPreviousAndAuthEvents(
			await stateService.buildEvent<'m.room.member'>(
				{
					type: 'm.room.member',
					room_id: roomCreateEvent.roomId,
					sender: bob,
					state_key: bob,
					content: { membership: 'leave' },
					...getDefaultFields(),
				},
				roomCreateEvent.getContent<PduCreateEventContent>().room_version,
			),
		);

		const store = stateService._getStore(roomCreateEvent.getContent<PduCreateEventContent>().room_version as RoomVersion);

		const eventsBeforeBobWasBanned = await store.getEvents(banBobEvent.getPreviousEventIds());

		const authEventsForBobBan = await store.getEvents(banBobEvent.getAuthEventIds()); // should be the same for bob

		bobLeaveEvent.addPrevEvents(eventsBeforeBobWasBanned);

		// biome-ignore lint/complexity/noForEach: <explanation>
		authEventsForBobBan.forEach((e) => bobLeaveEvent.authedBy(e));

		await expect(stateService.handlePdu(bobLeaveEvent)).rejects.toThrow();
		expect(bobLeaveEvent.rejected).toBeTrue();
		expect(bobLeaveEvent.rejectCode).toBe(RejectCodes.AuthError);
	});
	it('should reject event if the power level is not high enough', async () => {
		const { roomCreateEvent } = await createRoom('public', {}, { 'rc.message': 70 });
		const joinEvent = await joinUser(roomCreateEvent.roomId, '@bob:example.com');

		const messageEvent = await stateService.buildEvent(
			{
				// @ts-expect-error - testing unknown event type
				type: 'rc.message',
				room_id: roomCreateEvent.roomId,
				sender: joinEvent.sender,
				content: { body: 'hello world', msgtype: 'm.text' },
				...getDefaultFields(),
			},
			roomCreateEvent.getContent<PduCreateEventContent>().room_version,
		);

		await expect(() => stateService.handlePdu(messageEvent)).toThrow(RejectCodes.AuthError);
	});

	it('should allow event if the power level is high enough', async () => {
		const { roomCreateEvent, creatorMembershipEvent } = await createRoom('public', {}, { 'rc.message': 70 });

		const messageEvent = await stateService.buildEvent(
			{
				// @ts-expect-error - testing unknown event type
				type: 'rc.message',
				room_id: roomCreateEvent.roomId,
				sender: creatorMembershipEvent.sender,
				content: { body: 'hello world', msgtype: 'm.text' },
				...getDefaultFields(),
			},
			roomCreateEvent.getContent<PduCreateEventContent>().room_version,
		);

		await stateService.handlePdu(messageEvent);
		expect(messageEvent.rejected).toBeFalsy();
	});

	it('12 should save unknown and custom events to database without throwing errors', async () => {
		const { roomCreateEvent } = await createRoom('public');
		const { roomId } = roomCreateEvent;
		const roomVersion = roomCreateEvent.getContent<PduCreateEventContent>().room_version;

		// add a user with power to send events (events_default is 0 by default)
		const bob = '@bob:example.com' as room.UserID;
		await joinUser(roomId, bob);

		// test 1: custom application event as timeline event (io.rocketchat.*)
		const customEvent = await stateService.buildEvent(
			{
				// @ts-expect-error - testing unknown event type
				type: 'io.rocketchat.custom',
				room_id: roomId,
				sender: bob,
				// @ts-expect-error - testing unknown event type
				content: { custom_field: 'test_value' },
				...getDefaultFields(),
			},
			roomVersion,
		);

		// should not throw when processing custom event
		await stateService.handlePdu(customEvent);
		expect(customEvent.rejected).toBeFalsy();

		// verify custom event is saved in database
		const savedCustomEvent = await eventRepository.findById(customEvent.eventId);
		expect(savedCustomEvent).toBeDefined();
		// @ts-expect-error - testing unknown event type
		expect(savedCustomEvent?.event.type).toBe('io.rocketchat.custom');

		// test 2: unknown Matrix standard event as timeline event (m.poll.start)
		const unknownMatrixEvent = await stateService.buildEvent(
			{
				// @ts-expect-error - testing unknown event type
				type: 'm.poll.start',
				room_id: roomId,
				sender: bob,
				// @ts-expect-error - testing unknown event type
				content: { question: 'Test poll?' },
				...getDefaultFields(),
			},
			roomVersion,
		);

		// should not throw when processing unknown Matrix event
		await stateService.handlePdu(unknownMatrixEvent);
		expect(unknownMatrixEvent.rejected).toBeFalsy();

		// verify unknown Matrix event is saved in database
		const savedUnknownEvent = await eventRepository.findById(unknownMatrixEvent.eventId);
		expect(savedUnknownEvent).toBeDefined();
		// @ts-expect-error - testing unknown event type
		expect(savedUnknownEvent?.event.type).toBe('m.poll.start');

		// test 3: custom event as timeline event (com.example.*)
		const anotherCustomEvent = await stateService.buildEvent(
			{
				// @ts-expect-error - testing unknown event type
				type: 'com.example.test',
				room_id: roomId,
				sender: bob,
				// @ts-expect-error - testing unknown event type
				content: { data: 'example' },
				...getDefaultFields(),
			},
			roomVersion,
		);

		await stateService.handlePdu(anotherCustomEvent);
		expect(anotherCustomEvent.rejected).toBeFalsy();

		// verify it's saved
		const savedExampleEvent = await eventRepository.findById(anotherCustomEvent.eventId);
		expect(savedExampleEvent).toBeDefined();
		// @ts-expect-error - testing unknown event type
		expect(savedExampleEvent?.event.type).toBe('com.example.test');
	});

	it('01#arriving_late should fix state in case of older event arriving late', async () => {
		const { roomCreateEvent, powerLevelEvent, roomNameEvent } = await createRoom('public');

		const { roomId } = roomCreateEvent;

		// add a user
		const bob = '@bob:example.com' as room.UserID;
		await joinUser(roomCreateEvent.roomId, bob);

		const powerLevelContent = structuredClone(powerLevelEvent.getContent());

		// we increase bob to 50 allowing room name change

		powerLevelContent.users[bob] = 50;

		const newPowerLevelEvent = await stateService.buildEvent<'m.room.power_levels'>(
			{
				type: 'm.room.power_levels',
				room_id: roomCreateEvent.roomId,
				sender: roomCreateEvent.getCreator() as room.UserID,
				state_key: '',
				content: powerLevelContent,
				...getDefaultFields(),
			},
			'10',
		);

		await stateService.handlePdu(newPowerLevelEvent);

		const state1 = await stateService.getLatestRoomState2(roomCreateEvent.roomId);
		expect(state1.powerLevels?.users[bob]).toBe(50);

		// now we make bob change the room name, this should work
		const newRoomName = 'New Room Name';
		const roomNameEventByBob = await stateService.buildEvent<'m.room.name'>(
			{
				room_id: roomCreateEvent.roomId,
				sender: bob,
				content: { name: newRoomName },
				state_key: '',
				type: 'm.room.name',
				...getDefaultFields(),
			},
			'10',
		);

		await stateService.handlePdu(roomNameEventByBob);

		expect((await stateService.getLatestRoomState2(roomId)).name).toBe(newRoomName);

		// add another delta so both events point to the same state
		const state2 = await stateService.getLatestRoomState2(roomCreateEvent.roomId);
		expect(state2.name).toBe(newRoomName);

		// we now mimick sending a ban event for bob, but before the power level event was sent
		const banBobEvent = stripPreviousAndAuthEvents(
			await stateService.buildEvent<'m.room.member'>(
				{
					type: 'm.room.member',
					room_id: roomCreateEvent.roomId,
					sender: roomCreateEvent.getCreator() as room.UserID,
					state_key: bob,
					content: { membership: 'ban' },
					...getDefaultFields(),
				},
				roomCreateEvent.getContent<PduCreateEventContent>().room_version as RoomVersion,
			),
		);

		const store = stateService._getStore(roomCreateEvent.getContent<PduCreateEventContent>().room_version as RoomVersion);

		const eventsBeforePowerLevel = await store.getEvents(newPowerLevelEvent.getPreviousEventIds());

		banBobEvent.addPrevEvents(eventsBeforePowerLevel);

		const stateBeforePowerLevelEvent = await stateService.getStateBeforeEvent(powerLevelEvent);

		for (const requiredAuthEvent of banBobEvent.getAuthEventStateKeys()) {
			const authEvent = stateBeforePowerLevelEvent.get(requiredAuthEvent);
			if (authEvent) {
				banBobEvent.authedBy(authEvent);
			}
		}

		await stateService.handlePdu(banBobEvent);

		const state3 = await stateService.getLatestRoomState2(roomCreateEvent.roomId);

		// console.log((stte3 as any).stateMap);

		expect(state3.name).toBe(roomNameEvent.getContent<PduRoomNameEventContent>().name); // should set the state to right versions
	});

	it('02#arriving_late should fix state in case of older event arriving late', async () => {
		const { roomCreateEvent } = await createRoom('public');

		// add a user
		const bob = '@bob:example.com' as room.UserID;
		await joinUser(roomCreateEvent.roomId, bob);

		const diego = '@diego:example.com';
		await joinUser(roomCreateEvent.roomId, diego);

		const joinRuleInvite = stripPreviousAndAuthEvents(
			await stateService.buildEvent<'m.room.join_rules'>(
				{
					room_id: roomCreateEvent.roomId,
					sender: roomCreateEvent.getCreator() as room.UserID,
					content: { join_rule: 'invite' },
					type: 'm.room.join_rules',
					state_key: '',
					...getDefaultFields(),
				},
				'10',
			),
		);

		// we will NOT fill or send the event yet.

		const randomUser1 = '@random1:example.com';
		const randomUserJoinEvent = await joinUser(roomCreateEvent.roomId, randomUser1);

		const randomUser2 = '@random2:example.com';
		await joinUser(roomCreateEvent.roomId, randomUser2);

		const state1 = await stateService.getLatestRoomState2(roomCreateEvent.roomId);

		expect(state1.isUserInRoom(randomUser1)).toBe(true);
		expect(state1.isUserInRoom(randomUser2)).toBe(true);

		// join rule was changed before randomuser joined
		const store = stateService._getStore(state1.version);

		const previousEventIdsForJoinRule = randomUserJoinEvent.getPreviousEventIds();
		const previousEventsForJoinRule = await store.getEvents(previousEventIdsForJoinRule);
		joinRuleInvite.addPrevEvents(previousEventsForJoinRule);

		// while the join doesn't affect the auth events for joinrule, still doing it this way as an example for the correct way
		const stateBeforeRandomUserJoin = await stateService.getStateBeforeEvent(randomUserJoinEvent);
		for (const requiredAuthEvent of joinRuleInvite.getAuthEventStateKeys()) {
			const authEvent = stateBeforeRandomUserJoin.get(requiredAuthEvent);
			if (authEvent) {
				joinRuleInvite.authedBy(authEvent);
			}
		}

		await stateService.handlePdu(joinRuleInvite);

		// const _state2 = await stateService.findStateAtEvent(joinRuleInvite.eventId);

		// const state2 = new RoomState(_state2);

		// console.log('state', [..._state2.entries()]);

		const state2 = await stateService.getLatestRoomState2(roomCreateEvent.roomId);

		expect(state2.isUserInRoom(randomUser1)).toBe(false);
		expect(state2.isUserInRoom(randomUser2)).toBe(false);
	});

	// it('should minimize amount of required state resolutions', async () => {
	// 	const spy = spyOn(room, 'resolveStateV2Plus');
	// 	// once an old event gets to us, we run state res.
	// 	// assume the state res stored new deltas randomly, would cause forward extremeties to behave the same way.
	// 	// the next new event we will receive, should be pointing to the latest state, for that to happenm
	// 	// we must make sure we associate latest state with the latest event we could have at that time.
	// 	// ---
	// 	// create a room
	// 	// do stuff
	// 	// send an out of order event
	// 	// now send a normal event
	// 	// see if it triggered stat res or not
	// 	// ---
	// 	const { roomCreateEvent, powerLevelEvent } = await createRoom('public');

	// 	// add a user
	// 	const bob = '@bob:example.com';
	// 	await joinUser(roomCreateEvent.roomId, bob);

	// 	const powerLevelContent = structuredClone(
	// 		powerLevelEvent.getContent<PduPowerLevelsEventContent>(),
	// 	);

	// 	// we increase bob to 50 allowing room name change

	// 	powerLevelContent.users[bob] = 50;

	// 	const newPowerLevelEvent = PersistentEventFactory.newPowerLevelEvent(
	// 		roomCreateEvent.roomId,
	// 		roomCreateEvent.getCreator(),
	// 		powerLevelContent,
	// 		'10',
	// 	);

	// 	await Promise.all([
	// 		stateService.addAuthEvents(newPowerLevelEvent),
	// 		stateService.addPrevEvents(newPowerLevelEvent),
	// 	]);

	// 	// to test the out of order saving, and state res being triggered, we need to force multiple state deltas to be created.
	// 	// one will be the current one that triggers a new delta.
	// 	// we'll also need an event that is supposed to be valid but was rejected previouysly
	// 	// trhe power level event is supposed to "allow" bob to change the room name
	// 	// but we processed/received the name change first.

	// 	// increase the graph
	// 	await Promise.all([
	// 		joinUser(roomCreateEvent.roomId, '@random1:example.com'),
	// 		joinUser(roomCreateEvent.roomId, '@random2:example.com'),
	// 		joinUser(roomCreateEvent.roomId, '@random3:example.com'),
	// 		joinUser(roomCreateEvent.roomId, '@random4:example.com'),
	// 		joinUser(roomCreateEvent.roomId, '@random5:example.com'),
	// 		joinUser(roomCreateEvent.roomId, '@random6:example.com'),
	// 		joinUser(roomCreateEvent.roomId, '@random7:example.com'),
	// 		joinUser(roomCreateEvent.roomId, '@random8:example.com'),
	// 		joinUser(roomCreateEvent.roomId, '@random9:example.com'),
	// 	]);

	// 	// bob tries to change the room name, but at this point the power level event has not been "sent" yet

	// 	const bobChangeNameEvent = PersistentEventFactory.newRoomNameEvent(
	// 		roomCreateEvent.roomId,
	// 		bob,
	// 		'Bob Changed Name',
	// 		'10',
	// 	);

	// 	await Promise.all([
	// 		stateService.addAuthEvents(bobChangeNameEvent),
	// 		stateService.addPrevEvents(bobChangeNameEvent),
	// 	]);

	// 	await stateService.handlePdu(bobChangeNameEvent);

	// 	expect(bobChangeNameEvent.rejected).toBeTrue();
	// 	expect(bobChangeNameEvent.rejectCode).toBe(RejectReason.AuthError);
	// 	expect(bobChangeNameEvent.rejectedBy).toBe(powerLevelEvent.eventId);

	// 	// ^ rejected event, will not participate in graph, thus nextEventId stays the same (for our immplementatioon)

	// 	// since name change event was rejected, it did not create a new state delta
	// 	// need to send another to now create one
	// });

	it('should list correct servers for a room', async () => {
		const { roomCreateEvent } = await createRoom('public');

		// add a user
		const bob = '@bob:example.com';
		await joinUser(roomCreateEvent.roomId, bob);

		const diego = '@diego:example.com';
		await joinUser(roomCreateEvent.roomId, diego);

		const servers = await stateService.getServerSetInRoom(roomCreateEvent.roomId);
		expect(servers.has('example.com')).toBe(true);
		expect(servers.size).toBe(1);

		const remoteUser = '@alice:remote.com';
		await joinUser(roomCreateEvent.roomId, remoteUser);

		const servers2 = await stateService.getServerSetInRoom(roomCreateEvent.roomId);
		expect(servers2.has('example.com')).toBe(true);
		expect(servers2.has('remote.com')).toBe(true);
		expect(servers2.size).toBe(2);

		// now leave the remote user
		await leaveUser(roomCreateEvent.roomId, remoteUser);

		const servers3 = await stateService.getServerSetInRoom(roomCreateEvent.roomId);
		expect(servers3.has('example.com')).toBe(true);
		expect(servers3.size).toBe(1);

		// now add her again
		await joinUser(roomCreateEvent.roomId, remoteUser);

		const servers4 = await stateService.getServerSetInRoom(roomCreateEvent.roomId);
		expect(servers4.has('example.com')).toBe(true);
		expect(servers4.has('remote.com')).toBe(true);
		expect(servers4.size).toBe(2);
	});

	it('should tell whether a user is joined to a room', async () => {
		const { roomCreateEvent } = await createRoom('invite');
		const { roomId } = roomCreateEvent;
		const creator = roomCreateEvent.getCreator() as room.UserID;

		const bob = '@bob:example.com' as room.UserID;
		const remoteUser = '@alice:remote.com' as room.UserID;

		expect(await stateService.isUserJoined(roomId, creator)).toBe(true);
		expect(await stateService.isUserJoined(roomId, bob)).toBe(false);

		await inviteUser(roomId, bob, creator);
		expect(await stateService.isUserJoined(roomId, bob)).toBe(false);

		await joinUser(roomId, bob);
		expect(await stateService.isUserJoined(roomId, bob)).toBe(true);

		await leaveUser(roomId, bob);
		expect(await stateService.isUserJoined(roomId, bob)).toBe(false);

		await inviteUser(roomId, remoteUser, creator);
		await joinUser(roomId, remoteUser);
		expect(await stateService.isUserJoined(roomId, remoteUser)).toBe(true);
	});

	it('should tell nobody is joined to an unknown room', async () => {
		expect(await stateService.isUserJoined('!unknown:example.com' as RoomID, '@alice:example.com' as room.UserID)).toBe(false);
	});

	it('should list the servers with users joined to a room', async () => {
		const { roomCreateEvent } = await createRoom('public');
		const { roomId } = roomCreateEvent;

		expect(await stateService.getJoinedServers(roomId)).toEqual(['example.com']);

		await joinUser(roomId, '@alice:remote.com');
		expect((await stateService.getJoinedServers(roomId)).sort()).toEqual(['example.com', 'remote.com']);

		await leaveUser(roomId, '@alice:remote.com');
		expect(await stateService.getJoinedServers(roomId)).toEqual(['example.com']);
	});

	it('should list no servers for an unknown room', async () => {
		expect(await stateService.getJoinedServers('!unknown:example.com' as RoomID)).toEqual([]);
	});

	it('should allow previously rejected events through multiple state resolutions', async () => {
		const { roomCreateEvent } = await createRoom('public');
		const { roomId } = roomCreateEvent;
		const roomVersion = roomCreateEvent.getContent().room_version;
		const creator = roomCreateEvent.getCreator() as room.UserID;

		const referenceDepthEvent = await joinUser(roomId, '@dummy:example.com');

		// try to join
		const bob = '@bob:example.com';
		const bobJoinEvent = await joinUser(roomId, bob);
		expect(bobJoinEvent.rejected).toBeFalse();

		const joinRuleEvent = await copyDepth(
			referenceDepthEvent,
			await stateService.buildEvent<'m.room.join_rules'>(
				{
					type: 'm.room.join_rules',
					content: { join_rule: 'invite' },
					room_id: roomId,
					state_key: '',
					sender: creator,
					...getDefaultFields(),
				},
				roomVersion,
			),
		);

		await stateService.handlePdu(joinRuleEvent);

		// should have triggered a state res, causing bob to no longer be part of the room
		const state1 = await stateService.getLatestRoomState2(roomId);

		expect(state1.isUserInRoom(bob)).toBeFalse();

		// but what if join rule were to be immediately switched back?
		const joinRulePublicEvent = await copyDepth(
			joinRuleEvent,
			await stateService.buildEvent<'m.room.join_rules'>(
				{
					type: 'm.room.join_rules',
					sender: creator,
					state_key: '',
					room_id: roomId,
					content: { join_rule: 'public' },
					...getDefaultFields(),
				},
				roomVersion,
			),
		);

		await stateService.handlePdu(joinRulePublicEvent);

		const state2 = await stateService.getLatestRoomState2(roomId);

		expect(state2.isPublic()).toBeTrue();
		expect(state2.isUserInRoom(bob)).toBeTrue();
	});

	it('should consider previously rejected event as part of state if new out of order event allows it', async () => {
		const { roomCreateEvent } = await createRoom('public');
		const { roomId } = roomCreateEvent;
		const creator = roomCreateEvent.getCreator() as room.UserID;
		const roomVersion = roomCreateEvent.version;

		// make bob join
		const bob = '@bob:example.com';
		const bobJoinEvent = await joinUser(roomId, bob);
		const state1 = await stateService.getLatestRoomState2(roomId);
		expect(state1.isUserInRoom(bob)).toBeTrue();

		// change join rule to private
		const joinRuleInvite = await copyDepth(
			bobJoinEvent,
			await stateService.buildEvent<'m.room.join_rules'>(
				{
					type: 'm.room.join_rules',
					sender: creator,
					state_key: '',
					room_id: roomId,
					content: { join_rule: 'invite' },
					...getDefaultFields(),
				},
				roomVersion,
			),
		);

		await stateService.handlePdu(joinRuleInvite);

		// bob not in room
		const state2 = await stateService.getLatestRoomState2(roomId);
		expect(state2.isInviteOnly()).toBeTrue();
		expect(state2.isUserInRoom(bob)).toBeFalse();
		// ....

		const joinRulePublic = await copyDepth(
			bobJoinEvent,
			await stateService.buildEvent<'m.room.join_rules'>(
				{
					type: 'm.room.join_rules',
					sender: creator,
					state_key: '',
					room_id: roomId,
					content: { join_rule: 'public' },
					...getDefaultFields(),
				},
				roomVersion,
			),
		);

		// bob allowed to be in room again
		await stateService.handlePdu(joinRulePublic);
		//
		const state3 = await stateService.getLatestRoomState2(roomId);
		expect(state3.isPublic()).toBeTrue();
		expect(state3.isUserInRoom(bob)).toBeTrue();
	});

	it('should build the correct latest state even if event is not accepted', async () => {
		const don = '@don:example.com' as room.UserID;

		const { roomCreateEvent, roomNameEvent } = await createRoom('public', {
			[don]: 50,
		});

		const { roomId } = roomCreateEvent;
		const roomVersion = roomCreateEvent.version;
		const creator = roomCreateEvent.getCreator() as room.UserID;

		await joinUser(roomId, don);

		// prepare a room name event
		const roomName = stripPreviousEvents(
			// auth events stay the same
			await stateService.buildEvent<'m.room.name'>(
				{
					type: 'm.room.name',
					sender: don,
					state_key: '',
					content: { name: 'new name' },
					room_id: roomId,
					...getDefaultFields(),
				},
				roomVersion,
			),
		);

		const stateResSpy = spyOn(room, 'resolveStateV2Plus');

		// two state events creating two chains
		// 1. normal join EVent
		const bob = '@bob:example.com';
		const bobJoin = await joinUser(roomId, bob);

		expect(stateResSpy).toHaveBeenCalledTimes(0);

		// 2. another normal join event but same depth
		const donBan = await copyDepth(
			bobJoin,
			await stateService.buildEvent<'m.room.member'>(
				{
					type: 'm.room.member',
					sender: creator,
					state_key: don,
					content: { membership: 'ban' },
					room_id: roomId,
					...getDefaultFields(),
				},
				roomVersion,
			),
		);

		await stateService.handlePdu(donBan);

		expect(stateResSpy).toHaveBeenCalledTimes(1); // soft fail check

		// stateResSpy.mockReset();

		const state1 = await stateService.getLatestRoomState2(roomId);
		expect(state1.isUserInRoom(bob)).toBeTrue();
		expect(state1.getUserMembership(don)).toBe('ban');

		// a new event that
		roomName.addPrevEvents([bobJoin, donBan]);

		await expect(stateService.handlePdu(roomName)).rejects.toThrowError();

		const state2 = await stateService.getStateAtEvent(roomName);
		// must not be new name
		expect(state2.get(roomName.getUniqueStateIdentifier())).toHaveProperty('eventId', roomNameEvent.eventId);
	});

	// removing bias from own code
	it('should fetch the right state ids', async () => {
		const toEventBase = (pdu: room.Pdu) => {
			return PersistentEventFactory.createFromRawEvent(pdu, '10');
		};

		const createEvent = {
			type: 'm.room.create',
			state_key: '',
			content: {
				room_version: '10',
				creator: '@debdut:rc1.tunnel.dev.rocket.chat',
			},
			sender: '@debdut:rc1.tunnel.dev.rocket.chat' as room.UserID,
			origin_server_ts: 1759757583361,
			room_id: '!xZbhusWZ:rc1.tunnel.dev.rocket.chat' as room.RoomID,
			prev_events: [],
			auth_events: [],
			depth: 0,
			hashes: {
				sha256: 'FIP9UiTEzoBmUJDr6wX5e2N6Xl0pg68xC8OSFXfbNac',
			},
			signatures: {
				'rc1.tunnel.dev.rocket.chat': {
					'ed25519:0': 'lMv8+0wXgFSGRtHgBNhu8T8xkcCc6SLZfJwcLGjFIgaXAdAxMjx7HiZNv+JuDWl8qEbgdisuTkPzUTmdsgxgDQ',
				},
			},
			unsigned: {},
		} satisfies room.Pdu;

		await stateService.handlePdu(toEventBase(createEvent));

		const memberEvent = {
			type: 'm.room.member',
			content: {
				membership: 'join',
			},
			room_id: '!xZbhusWZ:rc1.tunnel.dev.rocket.chat' as room.RoomID,
			state_key: '@debdut:rc1.tunnel.dev.rocket.chat' as room.UserID,
			auth_events: ['$N6KEZQ-ClhVa9P4_MgGmtnR32zZk-W-y7IebNjdoKqI'] as EventID[],
			depth: 1,
			prev_events: ['$N6KEZQ-ClhVa9P4_MgGmtnR32zZk-W-y7IebNjdoKqI'] as EventID[],
			origin_server_ts: 1759757583403,
			sender: '@debdut:rc1.tunnel.dev.rocket.chat' as room.UserID,
			hashes: {
				sha256: 'xxHM8Wz5s70Z24XGVlQuQlP6wu4WKHKrWJkX+VZsN7Y',
			},
			signatures: {
				'rc1.tunnel.dev.rocket.chat': {
					'ed25519:0': 'LCl4QANTD9cSDpIrXj3bv7nJxs9x7QA4y6tZl49//C3CJJiGzZUfjGG3dH11RcSD2esTNSYJwQAbKqNGiWe4Ag',
				},
			},
			unsigned: {},
		} satisfies room.Pdu;

		await stateService.handlePdu(toEventBase(memberEvent));

		const name = {
			type: 'm.room.name',
			content: {
				name: 'a',
			},
			room_id: '!xZbhusWZ:rc1.tunnel.dev.rocket.chat' as room.RoomID,
			state_key: '',
			auth_events: ['$_YhqI7eEy5XRK2FEtU1QjWAStEVfDhBiKbUmVh_ML_U', '$N6KEZQ-ClhVa9P4_MgGmtnR32zZk-W-y7IebNjdoKqI'] as EventID[],
			depth: 2,
			prev_events: ['$_YhqI7eEy5XRK2FEtU1QjWAStEVfDhBiKbUmVh_ML_U'] as EventID[],
			origin_server_ts: 1759757583427,
			sender: '@debdut:rc1.tunnel.dev.rocket.chat' as room.UserID,
			hashes: {
				sha256: 'kSKUQ1qEW1kMBFFT8T738BJRpgKQaZoeX9K/RcgOxx8',
			},
			signatures: {
				'rc1.tunnel.dev.rocket.chat': {
					'ed25519:0': 'GSgPxsTF7VnbtGEGmwhH7F/Ets4R15BJpl1NjWi+SdwkVp7nvcQm/hKUNY803QlBNYur5OcLIi47DkxJ2Cg1Cw',
				},
			},
			unsigned: {},
		} satisfies room.Pdu;

		await stateService.handlePdu(toEventBase(name));

		const powerLevel = {
			type: 'm.room.power_levels',
			content: {
				users: {
					'@debdut:rc1.tunnel.dev.rocket.chat': 100,
				},
				users_default: 0,
				events: {},
				events_default: 0,
				state_default: 50,
				ban: 50,
				kick: 50,
				redact: 50,
				invite: 50,
			},
			room_id: '!xZbhusWZ:rc1.tunnel.dev.rocket.chat' as room.RoomID,
			state_key: '',
			auth_events: ['$_YhqI7eEy5XRK2FEtU1QjWAStEVfDhBiKbUmVh_ML_U', '$N6KEZQ-ClhVa9P4_MgGmtnR32zZk-W-y7IebNjdoKqI'] as EventID[],
			depth: 3,
			prev_events: ['$yvGHQAk_VvuInS5WsW3_w-mi5zLSC_ZWz724wSla_z4'] as EventID[],
			origin_server_ts: 1759757583446,
			sender: '@debdut:rc1.tunnel.dev.rocket.chat' as room.UserID,
			hashes: {
				sha256: 'tyTsDppTjJWviE4U2dU5SIhofkWOg1mM50m43dmJUWk',
			},
			signatures: {
				'rc1.tunnel.dev.rocket.chat': {
					'ed25519:0': 'Tftd0/LAn8NaEcrGYb5nXp69nbSyVBNqlDuqSfq3XbAOlWSRZIiP7/Zm4RZmrdZ6zZgjvDABD+TrCiRFccxdDg',
				},
			},
			unsigned: {},
		} satisfies room.Pdu;

		await stateService.handlePdu(toEventBase(powerLevel));

		const joinRule = {
			type: 'm.room.join_rules',
			content: {
				join_rule: 'public',
			},
			room_id: '!xZbhusWZ:rc1.tunnel.dev.rocket.chat' as room.RoomID,
			state_key: '',
			auth_events: [
				'$gmoi4PDtLFJO_M4zHK0rGm-1zJePpApcfyNnXwSf5zM',
				'$_YhqI7eEy5XRK2FEtU1QjWAStEVfDhBiKbUmVh_ML_U',
				'$N6KEZQ-ClhVa9P4_MgGmtnR32zZk-W-y7IebNjdoKqI',
			] as EventID[],
			depth: 4,
			prev_events: ['$gmoi4PDtLFJO_M4zHK0rGm-1zJePpApcfyNnXwSf5zM'] as EventID[],
			origin_server_ts: 1759757583461,
			sender: '@debdut:rc1.tunnel.dev.rocket.chat' as room.UserID,
			hashes: {
				sha256: 'jt3bItyFElVVoEOJWaqtNf93dzpWi4D8kx6+ApABA6c',
			},
			signatures: {
				'rc1.tunnel.dev.rocket.chat': {
					'ed25519:0': '4yNSSn29xebrwW2LpM+P7qGgHhpNFbmIFrvKQw7sN0qRHNaLIx7mlwiFyfm2P4gdHaiIV+6WyeueH+QtPJejAA',
				},
			},
			unsigned: {},
		} satisfies room.Pdu;

		await stateService.handlePdu(toEventBase(joinRule));

		const alias = {
			type: 'm.room.canonical_alias',
			content: {
				alias: '#a:rc1.tunnel.dev.rocket.chat',
				alt_aliases: [],
			},
			room_id: '!xZbhusWZ:rc1.tunnel.dev.rocket.chat' as room.RoomID,
			state_key: '',
			auth_events: [
				'$gmoi4PDtLFJO_M4zHK0rGm-1zJePpApcfyNnXwSf5zM',
				'$_YhqI7eEy5XRK2FEtU1QjWAStEVfDhBiKbUmVh_ML_U',
				'$N6KEZQ-ClhVa9P4_MgGmtnR32zZk-W-y7IebNjdoKqI',
			] as EventID[],
			depth: 5,
			prev_events: ['$wWJBjUdHzAds-ZjpgwLQdDKpA3lQQLPkJuQCq-yUHQc'] as EventID[],
			origin_server_ts: 1759757583476,
			sender: '@debdut:rc1.tunnel.dev.rocket.chat' as room.UserID,
			hashes: {
				sha256: 'hvUo6j/yFIjhst7AJSgeMFKGtk4MuPAROKDdDv/Eb5c',
			},
			signatures: {
				'rc1.tunnel.dev.rocket.chat': {
					'ed25519:0': 'HwCvEEM4l7HQDiHVyoNQOgsPuKR4Q7ZCfaD025XZ+rv9AG2Gu8rTGJ9Bvtq8oKSCgtqvNrPplLdk/KVow7ZXCA',
				},
			},
			unsigned: {},
		} satisfies room.Pdu;

		await stateService.handlePdu(toEventBase(alias));

		const invite = {
			type: 'm.room.member',
			content: {
				membership: 'invite',
			},
			room_id: '!xZbhusWZ:rc1.tunnel.dev.rocket.chat' as room.RoomID,
			state_key: '@ah:syn1.tunnel.dev.rocket.chat' as room.UserID,
			auth_events: [
				'$gmoi4PDtLFJO_M4zHK0rGm-1zJePpApcfyNnXwSf5zM',
				'$_YhqI7eEy5XRK2FEtU1QjWAStEVfDhBiKbUmVh_ML_U',
				'$N6KEZQ-ClhVa9P4_MgGmtnR32zZk-W-y7IebNjdoKqI',
				'$wWJBjUdHzAds-ZjpgwLQdDKpA3lQQLPkJuQCq-yUHQc',
			] as EventID[],
			depth: 6,
			prev_events: ['$3Ttw6n2x6EALDnf4Cm5BKtYrIfzlyuE0VMmfXI2j680'] as EventID[],
			origin_server_ts: 1759757778902,
			sender: '@debdut:rc1.tunnel.dev.rocket.chat' as room.UserID,
			hashes: {
				sha256: 'fcw6kOo6W9yufNeeLB9QI+WLz78ED/QvMNbSut0sXMM',
			},
			signatures: {
				'rc1.tunnel.dev.rocket.chat': {
					'ed25519:0': 'hoNC177zwdlYHURCAsavTPVYsBJJMINeuVCsbZjFiBFuO4SEaMEmTU/5Ht0KADE/XwHCOeGg4xB9sD9L+yeWDQ',
				},
				'syn1.tunnel.dev.rocket.chat': {
					'ed25519:a_FAET': 'hpFY8m5g1e4s/0VrV8fEP3hIsvn1sh68ZfXaUrV5wpMSFwAzZaC5wW5UxwHAopUTDNfNRnR1lANti6a9ddUFBw',
				},
			},
			unsigned: {
				invite_room_state: [
					{
						content: {
							alias: '#a:rc1.tunnel.dev.rocket.chat',
							alt_aliases: [],
						},
						sender: '@debdut:rc1.tunnel.dev.rocket.chat',
						state_key: '',
						type: 'm.room.canonical_alias',
					},
					{
						content: {
							join_rule: 'public',
						},
						sender: '@debdut:rc1.tunnel.dev.rocket.chat',
						state_key: '',
						type: 'm.room.join_rules',
					},
					{
						content: {
							users: {
								'@debdut:rc1.tunnel.dev.rocket.chat': 100,
							},
							users_default: 0,
							events: {},
							events_default: 0,
							state_default: 50,
							ban: 50,
							kick: 50,
							redact: 50,
							invite: 50,
						},
						sender: '@debdut:rc1.tunnel.dev.rocket.chat',
						state_key: '',
						type: 'm.room.power_levels',
					},
					{
						content: {
							name: 'a',
						},
						sender: '@debdut:rc1.tunnel.dev.rocket.chat',
						state_key: '',
						type: 'm.room.name',
					},
					{
						content: {
							membership: 'join',
						},
						sender: '@debdut:rc1.tunnel.dev.rocket.chat',
						state_key: '@debdut:rc1.tunnel.dev.rocket.chat',
						type: 'm.room.member',
					},
					{
						content: {
							room_version: '10',
							creator: '@debdut:rc1.tunnel.dev.rocket.chat',
						},
						sender: '@debdut:rc1.tunnel.dev.rocket.chat',
						state_key: '',
						type: 'm.room.create',
					},
				],
			},
		} satisfies room.Pdu;

		await stateService.handlePdu(toEventBase(invite));
		// join ecebnt
		const ahJoin = {
			type: 'm.room.member',
			content: {
				membership: 'join',
				displayname: 'ah',
				avatar_url: null as unknown as undefined,
			},
			sender: '@ah:syn1.tunnel.dev.rocket.chat' as room.UserID,
			room_id: '!xZbhusWZ:rc1.tunnel.dev.rocket.chat' as room.RoomID,
			origin_server_ts: 1759757909955,
			depth: 7,
			prev_events: ['$Ka58p5BSdnjjmCPN22Erj6piAXRHIm9hQjXv1g5DeXw'] as EventID[],
			auth_events: [
				'$gmoi4PDtLFJO_M4zHK0rGm-1zJePpApcfyNnXwSf5zM',
				'$Ka58p5BSdnjjmCPN22Erj6piAXRHIm9hQjXv1g5DeXw',
				'$N6KEZQ-ClhVa9P4_MgGmtnR32zZk-W-y7IebNjdoKqI',
				'$wWJBjUdHzAds-ZjpgwLQdDKpA3lQQLPkJuQCq-yUHQc',
			] as EventID[],
			// @ts-expect-error --- IGNORE ---
			origin: 'syn1.tunnel.dev.rocket.chat',
			unsigned: {
				age: 2,
			},
			state_key: '@ah:syn1.tunnel.dev.rocket.chat' as room.UserID,
			hashes: {
				sha256: 'Hm9e72/DXfNsXJHoS/rGhIyBuNBnp3KcCEtuukMUrUk',
			},
			signatures: {
				'rc1.tunnel.dev.rocket.chat': {
					'ed25519:0': '5IyCqACOVFJ9h5HGbXWNOwuNpn2hdCRpDWMgmfnH11epIjCCGKNHLftaBPdiOLTSO9RyBixEtplphmgBazWCDQ',
				},
				'syn1.tunnel.dev.rocket.chat': {
					'ed25519:a_FAET': 'c6SYtgr3UoFu3OfxjF5Da+Sk2VgEBQxK3StPxC0CzXWrVg2AUkJyqL4RfbfAhMnRm3eDRFTHLZ1+WzllFJv6BA',
				},
			},
		} satisfies room.Pdu;
		await stateService.handlePdu(toEventBase(ahJoin));
		const state = await stateService.getStateBeforeEvent(toEventBase(ahJoin));
		const pduIds = Array.from(state.values())
			.map((e) => e.eventId)
			.sort();
		const expected = {
			pdu_ids: [
				'$3Ttw6n2x6EALDnf4Cm5BKtYrIfzlyuE0VMmfXI2j680',
				'$N6KEZQ-ClhVa9P4_MgGmtnR32zZk-W-y7IebNjdoKqI',
				'$wWJBjUdHzAds-ZjpgwLQdDKpA3lQQLPkJuQCq-yUHQc',
				'$yvGHQAk_VvuInS5WsW3_w-mi5zLSC_ZWz724wSla_z4',
				'$gmoi4PDtLFJO_M4zHK0rGm-1zJePpApcfyNnXwSf5zM',
				'$Ka58p5BSdnjjmCPN22Erj6piAXRHIm9hQjXv1g5DeXw',
				'$_YhqI7eEy5XRK2FEtU1QjWAStEVfDhBiKbUmVh_ML_U',
			].sort() as EventID[],
			auth_chain_ids: [
				'$wWJBjUdHzAds-ZjpgwLQdDKpA3lQQLPkJuQCq-yUHQc',
				'$gmoi4PDtLFJO_M4zHK0rGm-1zJePpApcfyNnXwSf5zM',
				'$_YhqI7eEy5XRK2FEtU1QjWAStEVfDhBiKbUmVh_ML_U',
				'$N6KEZQ-ClhVa9P4_MgGmtnR32zZk-W-y7IebNjdoKqI',
			],
		};
		expect(pduIds).toStrictEqual(expected.pdu_ids);
		const expectedAfterMessageSent = {
			pdu_ids: [
				'$3Ttw6n2x6EALDnf4Cm5BKtYrIfzlyuE0VMmfXI2j680',
				'$N6KEZQ-ClhVa9P4_MgGmtnR32zZk-W-y7IebNjdoKqI',
				'$wWJBjUdHzAds-ZjpgwLQdDKpA3lQQLPkJuQCq-yUHQc',
				'$yvGHQAk_VvuInS5WsW3_w-mi5zLSC_ZWz724wSla_z4',
				'$gmoi4PDtLFJO_M4zHK0rGm-1zJePpApcfyNnXwSf5zM',
				'$-C1Tf8UTaSZPEGcwVAUD1xGnKVS64HG_DxiEQVbIJBg',
				'$_YhqI7eEy5XRK2FEtU1QjWAStEVfDhBiKbUmVh_ML_U',
			].sort() as EventID[],
			auth_chain_ids: [
				'$wWJBjUdHzAds-ZjpgwLQdDKpA3lQQLPkJuQCq-yUHQc',
				'$_YhqI7eEy5XRK2FEtU1QjWAStEVfDhBiKbUmVh_ML_U',
				'$gmoi4PDtLFJO_M4zHK0rGm-1zJePpApcfyNnXwSf5zM',
				'$Ka58p5BSdnjjmCPN22Erj6piAXRHIm9hQjXv1g5DeXw',
				'$N6KEZQ-ClhVa9P4_MgGmtnR32zZk-W-y7IebNjdoKqI',
			],
		};
		const message = {
			type: 'm.room.message',
			content: {
				'body': '1',
				// @ts-expect-error --- IGNORE ---
				'm.mentions': {},
				'msgtype': 'm.text',
			},
			sender: '@ah:syn1.tunnel.dev.rocket.chat' as room.UserID,
			room_id: '!xZbhusWZ:rc1.tunnel.dev.rocket.chat' as room.RoomID,
			origin_server_ts: 1759760138291,
			depth: 8,
			prev_events: ['$-C1Tf8UTaSZPEGcwVAUD1xGnKVS64HG_DxiEQVbIJBg'] as EventID[],
			auth_events: [
				'$-C1Tf8UTaSZPEGcwVAUD1xGnKVS64HG_DxiEQVbIJBg',
				'$N6KEZQ-ClhVa9P4_MgGmtnR32zZk-W-y7IebNjdoKqI',
				'$gmoi4PDtLFJO_M4zHK0rGm-1zJePpApcfyNnXwSf5zM',
			] as EventID[],
			origin: 'syn1.tunnel.dev.rocket.chat',
			unsigned: {
				age_ts: 1759760138291,
			},
			hashes: {
				sha256: 'hmapBX++nvDz12pTvdDRzt62kuAeyMqw5h0Mta3YH/I',
			},
			signatures: {
				'syn1.tunnel.dev.rocket.chat': {
					'ed25519:a_FAET': 'enVzK6E2K5gC11j4+G5Z+8aezriR2/2P2qqWI7/S8Qhs03ON3vkj9owszdN+bPNBklGQC5YMFCKQRf+TXp+eDw',
				},
			},
		} satisfies room.Pdu;
		await stateService.handlePdu(toEventBase(message));
		const stateAfterMessage = await stateService.getStateBeforeEvent(toEventBase(message));
		const newPduIds = Array.from(stateAfterMessage.values())
			.map((e) => e.eventId)
			.sort();
		expect(newPduIds).toStrictEqual(expectedAfterMessageSent.pdu_ids);
	});

	it('does not persist an event whose auth events are unknown', async () => {
		const { roomCreateEvent } = await createRoom('public');
		const { roomId } = roomCreateEvent;
		const version = roomCreateEvent.getContent().room_version;

		const built = await stateService.buildEvent<'m.room.message'>(
			{
				type: 'm.room.message',
				sender: roomCreateEvent.sender,
				content: { msgtype: 'm.text', body: 'hello world' },
				room_id: roomId,
				...getDefaultFields(),
			},
			version,
		);
		const message = PersistentEventFactory.createFromRawEvent<'m.room.message'>(
			{ ...built.event, auth_events: [...built.event.auth_events, '$unknown' as room.EventID] },
			version,
		);

		await expect(stateService.handlePdu(message)).rejects.toBeInstanceOf(MissingAuthorizationEventsError);
		expect(await stateService.getEvent(message.eventId)).toBeNull();
	});

	it('should handle concurrent joins fairly and build correct final state', async () => {
		const users = [];
		for (let i = 0; i < 20; i++) {
			users.push(`@user${i}:example.com`);
		}

		const { roomCreateEvent } = await createRoom('public');
		const { roomId } = roomCreateEvent;
		const version = roomCreateEvent.getContent().room_version;

		await Promise.all(users.map((u) => joinUser(roomId, u)));

		const state = await stateService.getLatestRoomState2(roomId);

		for (const user of users) {
			expect(state.isUserInRoom(user)).toBeTrue();
		}

		// all users should also be able to send a message
		for await (const user of users) {
			const message = await stateService.buildEvent<'m.room.message'>(
				{
					type: 'm.room.message',
					sender: user as room.UserID,
					content: { msgtype: 'm.text', body: 'hello world' },
					room_id: roomId,
					...getDefaultFields(),
				},
				version,
			);

			await stateService.handlePdu(message);

			const event = await stateService.getEvent(message.eventId);

			expect(event?.isAuthRejected()).toBeFalse();
		}
	});

	const label = (label: string, i: number) => {
		return `[${i}] ${label}`;
	};

	for (let i = 1; i <= partialStateEvents.length; i++) {
		// eslint-disable-next-line no-loop-func
		describe(label('partial states', i), () => {
			it(label('should not be able to complete the chain', i), async () => {
				const { state } = await partialStateEvents[i - 1]();
				const eventMap = new Map<EventID, PersistentEventBase>();
				const events = Object.values(state);

				for (const event of events) {
					eventMap.set(event.eventId, event);
				}

				const hasNoPartial = events.every((event) => event.getPreviousEventIds().every((prev) => eventMap.has(prev)));

				expect(hasNoPartial).toBeFalse();
			});

			it(label('should be able to save partial states', i), async () => {
				const { state, authChain } = await partialStateEvents[i - 1]();
				const events = Object.values(state);

				const stateId = await stateService.processInitialState(
					events.map((e) => e.event),
					authChain.map((e) => e.event),
					notifierStub,
				);

				console.log(state.ourUserJoinEvent.eventId);

				expect(stateId).toBeString();

				const event = await stateService.getEvent(state.ourUserJoinEvent.eventId);
				expect(event?.isPartial()).toBeTrue();
			});

			it(label('should be able to save and detect partial states', i), async () => {
				const { state, authChain } = await partialStateEvents[i - 1]();
				const events = Object.values(state);

				await stateService.processInitialState(
					events.map((e) => e.event),
					authChain.map((e) => e.event),
					notifierStub,
				);

				expect(stateService.isRoomStatePartial(events[0].roomId)).resolves.toBeTrue();
			});

			it(label('should complete the state as missing events get filled', i), async () => {
				const { state, authChain, missingEvents } = await partialStateEvents[i - 1]();

				await stateService.processInitialState(
					Object.values(state).map((e) => e.event),
					authChain.map((e) => e.event),
					notifierStub,
				);

				expect(stateService.isRoomStatePartial(state.roomCreateEvent.roomId)).resolves.toBeTrue();

				const eventStore = new Map<EventID, PersistentEventBase>();
				for (const e of (Object.values(state) as PersistentEventBase[]).concat(missingEvents)) {
					eventStore.set(e.eventId, e);
				}

				const eventsToWalk = await stateService.getPartialEvents(state.creatorMembershipEvent.roomId);

				const store = stateService._getStore(state.roomCreateEvent.version);

				const remoteFetch = async (eventIds: EventID[]) => {
					return eventIds.map((e) => eventStore.get(e));
				};

				const walk = async (event: PersistentEventBase) => {
					// for each previous event, walk
					const previousEventsInStore = await store.getEvents(event.getPreviousEventIds());
					if (previousEventsInStore.length === event.getPreviousEventIds().length) {
						console.log(`All previous events found in store ${event.eventId}`);
						// start processing this event now
						await stateService._resolveStateAtEvent(event);
						return;
					}

					const eventIdsToFind = [] as EventID[];
					for (const previousEventId of event.getPreviousEventIds()) {
						if (!previousEventsInStore.map((p) => p.eventId).includes(previousEventId)) {
							eventIdsToFind.push(previousEventId);
						}
					}

					console.log(`Events to find ${eventIdsToFind}`);

					const previousEvents = (await remoteFetch(eventIdsToFind)) as PersistentEventBase[];

					expect(previousEvents.length).toBe(event.getPreviousEventIds().length);

					previousEvents
						.sort((e1, e2) => {
							if (e1.depth !== e2.depth) {
								return e1.depth - e2.depth;
							}

							if (e1.originServerTs !== e2.originServerTs) {
								return e1.originServerTs - e2.originServerTs;
							}

							return e1.eventId.localeCompare(e2.eventId);
						})
						.reverse();

					for await (const previousEvent of previousEvents) {
						console.log(`Waling ${previousEvent.eventId}`);
						await walk(previousEvent);
					}

					console.log(`Finishing saving ${event.eventId}, all [${event.getPreviousEventIds().join(', ')}] events has been saved`);

					// once all previous events have been walked we process this event
					await stateService._resolveStateAtEvent(event);
				};

				for await (const event of eventsToWalk) {
					console.log(`Starting walking ${event.eventId}`);
					await walk(event).catch(console.error);
				}

				// now room should state to not be in partial state
				expect(stateService.isRoomStatePartial(state.roomCreateEvent.roomId)).resolves.toBeFalse();
			});
		});
	}

	describe('getServerSetInRoom', () => {
		it('should return servers with joined members', async () => {
			const { roomCreateEvent } = await createRoom('public');

			const alice = '@alice:example.com';
			const bob = '@bob:remote.com';
			const charlie = '@charlie:another.com';

			await joinUser(roomCreateEvent.roomId, alice);
			await joinUser(roomCreateEvent.roomId, bob);
			await joinUser(roomCreateEvent.roomId, charlie);

			const servers = await stateService.getServerSetInRoom(roomCreateEvent.roomId);

			expect(servers.has('example.com')).toBe(true);
			expect(servers.has('remote.com')).toBe(true);
			expect(servers.has('another.com')).toBe(true);
			expect(servers.size).toBe(3);
		});

		it('should deduplicate servers with multiple users from same domain', async () => {
			const { roomCreateEvent } = await createRoom('public');

			const alice = '@alice:example.com';
			const bob = '@bob:example.com';
			const charlie = '@charlie:example.com';

			await joinUser(roomCreateEvent.roomId, alice);
			await joinUser(roomCreateEvent.roomId, bob);
			await joinUser(roomCreateEvent.roomId, charlie);

			const servers = await stateService.getServerSetInRoom(roomCreateEvent.roomId);

			expect(servers.has('example.com')).toBe(true);
			expect(servers.size).toBe(1);
		});

		it('should include servers with banned or invited members but exclude left', async () => {
			const { roomCreateEvent } = await createRoom('public');

			const creator = '@alice:example.com'; // Room creator with admin permissions
			const joined = '@joined:joined.com';
			const left = '@left:left.com';
			const banned = '@banned:banned.com';
			const invited = '@invited:invited.com';

			await joinUser(roomCreateEvent.roomId, joined);
			await joinUser(roomCreateEvent.roomId, left);
			await joinUser(roomCreateEvent.roomId, banned);

			// Change memberships - use creator for moderation actions
			await leaveUser(roomCreateEvent.roomId, left);
			await banUser(roomCreateEvent.roomId, banned, creator);
			await inviteUser(roomCreateEvent.roomId, invited, creator);

			const servers = await stateService.getServerSetInRoom(roomCreateEvent.roomId);

			expect(servers.has('joined.com')).toBe(true);
			expect(servers.has('left.com')).toBe(false);
			expect(servers.has('banned.com')).toBe(true);
			expect(servers.has('invited.com')).toBe(true);
			expect(servers.size).toBe(4); // example.com (creator) + joined.com + banned.com + invited.com
		});

		it('should return creator server for room with only creator', async () => {
			const { roomCreateEvent } = await createRoom('public');

			const servers = await stateService.getServerSetInRoom(roomCreateEvent.roomId);

			// Only the room creator from createRoom should be present
			expect(servers.has('example.com')).toBe(true);
			expect(servers.size).toBe(1);
		});

		it('should handle multiple servers with different user counts', async () => {
			const { roomCreateEvent } = await createRoom('public');

			// Server 1: 3 users
			await joinUser(roomCreateEvent.roomId, '@user1:server1.com');
			await joinUser(roomCreateEvent.roomId, '@user2:server1.com');
			await joinUser(roomCreateEvent.roomId, '@user3:server1.com');

			// Server 2: 2 users
			await joinUser(roomCreateEvent.roomId, '@alice:server2.com');
			await joinUser(roomCreateEvent.roomId, '@bob:server2.com');

			// Server 3: 1 user
			await joinUser(roomCreateEvent.roomId, '@charlie:server3.com');

			const servers = await stateService.getServerSetInRoom(roomCreateEvent.roomId);

			expect(servers.has('example.com')).toBe(true);
			expect(servers.has('server1.com')).toBe(true);
			expect(servers.has('server2.com')).toBe(true);
			expect(servers.has('server3.com')).toBe(true);
			expect(servers.size).toBe(4);
		});
	});

	describe('room v12', () => {
		const alice = '@alice:remote.com' as room.UserID;

		// the room as a v12 resident server would describe it in a send_join response
		function remoteV12Room() {
			const create = PersistentEventFactory.newCreateEvent(alice, '12');
			const { roomId } = create;

			const event = <T extends room.PduType>(
				type: T,
				content: Record<string, unknown>,
				depth: number,
				prev: PersistentEventBase,
				auth: PersistentEventBase[],
				stateKey = '',
			) =>
				PersistentEventFactory.createFromRawEvent<T>(
					{
						type,
						room_id: roomId,
						sender: alice,
						state_key: stateKey,
						content,
						origin_server_ts: depth,
						depth,
						prev_events: [prev.eventId],
						auth_events: auth.map((e) => e.eventId),
					} as never,
					'12',
				);

			const join = event('m.room.member', { membership: 'join' }, 2, create, [], alice);
			const powerLevels = event('m.room.power_levels', { users: {}, users_default: 0 }, 3, join, [join]);
			const joinRules = event('m.room.join_rules', { join_rule: 'public' }, 4, powerLevels, [powerLevels, join]);

			return { create, roomId, join, powerLevels, joinRules };
		}

		it('saves a send_join state whose auth chain never reaches the create event', async () => {
			const { create, roomId, join, powerLevels, joinRules } = remoteV12Room();

			const stateId = await stateService.processInitialState(
				[create, join, powerLevels, joinRules].map((e) => e.event as room.Pdu),
				[join, powerLevels].map((e) => e.event as room.Pdu),
				notifierStub,
			);

			expect(stateId).toBeString();
			expect(await stateService.getRoomVersion(roomId)).toBe('12');

			const state = await stateService.getLatestRoomState(roomId);
			expect(state.get('m.room.create:')?.eventId).toBe(create.eventId);
			expect(state.get('m.room.join_rules:')?.eventId).toBe(joinRules.eventId);
		});

		it('refuses a send_join state without any create event', async () => {
			const { join, powerLevels, joinRules } = remoteV12Room();

			await expect(
				stateService.processInitialState(
					[join, powerLevels, joinRules].map((e) => e.event as room.Pdu),
					[join, powerLevels].map((e) => e.event as room.Pdu),
					notifierStub,
				),
			).rejects.toThrow('No create event found');
		});

		it('refuses a send_join state whose create event fails authorization', async () => {
			const create = PersistentEventFactory.newCreateEvent(alice, '12', { additionalCreators: ['@bob:bad host' as room.UserID] });

			await expect(stateService.processInitialState([create.event as room.Pdu], [], notifierStub)).rejects.toThrow(
				room.StateResolverAuthorizationError,
			);
			expect(await eventCollection.countDocuments()).toBe(0);
		});

		it('refuses a send_join state whose create event lists auth_events', async () => {
			const { join } = remoteV12Room();
			const create = PersistentEventFactory.createFromRawEvent(
				{ ...PersistentEventFactory.newCreateEvent(alice, '12').event, auth_events: [join.eventId] },
				'12',
			);

			await expect(stateService.processInitialState([create.event as room.Pdu], [], notifierStub)).rejects.toThrow(
				room.StateResolverAuthorizationError,
			);
			expect(await eventCollection.countDocuments()).toBe(0);
		});

		it('reports the creator server as the origin of a v12 room it holds', async () => {
			const { create, roomId, join, powerLevels, joinRules } = remoteV12Room();

			expect(await stateService.getRoomOriginServer(roomId)).toBeUndefined();

			await stateService.processInitialState(
				[create, join, powerLevels, joinRules].map((e) => e.event as room.Pdu),
				[join, powerLevels].map((e) => e.event as room.Pdu),
				notifierStub,
			);

			expect(await stateService.getRoomOriginServer(roomId)).toBe('remote.com');
			expect(await stateService.getRoomOriginServer('!abc:legacy.com' as RoomID)).toBe('legacy.com');
		});
	});
});
