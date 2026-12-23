import { beforeEach, describe, expect, test } from 'bun:test';

import { type Pdu, PersistentEventFactory } from '@rocket.chat/federation-room';

import type { ConfigService } from './config.service';
import type { FederationRequestService } from './federation-request.service';
import type { FederationSenderService } from './federation-sender.service';
import { FederationService } from './federation.service';
import type { StateService } from './state.service';

const LOCAL_SERVER = 'local.example.com';
const ROOM_ID = `!room:${LOCAL_SERVER}`;
const ALICE = `@alice:${LOCAL_SERVER}`;

function stateEvent(type: string, stateKey: string, content: Record<string, unknown>) {
	return PersistentEventFactory.createFromRawEvent(
		{
			type,
			state_key: stateKey,
			content,
			room_id: ROOM_ID,
			sender: ALICE,
			origin_server_ts: 1700000000000,
			depth: 5,
			auth_events: [],
			prev_events: [],
		} as unknown as Pdu,
		'10',
	);
}

describe('FederationService.sendEventToAllServersInRoom', () => {
	let service: FederationService;
	let destinations: string[];

	beforeEach(() => {
		destinations = [];
		const configService = { serverName: LOCAL_SERVER } as unknown as ConfigService;
		const stateService = {
			persistPdu: async () => new Map(),
			getServerSetInRoom: async () => new Set([LOCAL_SERVER, 'joined.example.com']),
			signEvent: async (event: unknown) => event,
		} as unknown as StateService;
		const federationSenderService = {
			admitPDU: async (_pdu: Pdu, persist: () => Promise<string[]>) => {
				destinations = await persist();
			},
		} as unknown as FederationSenderService;

		service = new FederationService(configService, {} as FederationRequestService, stateService, federationSenderService);
	});

	test('does not send room transactions to a server with only an invitation', async () => {
		await service.sendEventToAllServersInRoom(stateEvent('m.room.member', '@bob:invited.example.com', { membership: 'invite' }));

		expect(destinations).toEqual(['joined.example.com']);
	});

	test('still sends the last member’s departure to their server', async () => {
		await service.sendEventToAllServersInRoom(stateEvent('m.room.member', '@bob:departed.example.com', { membership: 'leave' }));

		expect(destinations.sort()).toEqual(['departed.example.com', 'joined.example.com']);
	});

	test('sends a state event keyed by something other than a user id only to the servers in the room', async () => {
		await service.sendEventToAllServersInRoom(
			stateEvent('org.matrix.msc3401.call.member', `_${ALICE}_DEVICE_m.call`, { application: 'm.call' }),
		);

		expect(destinations).toEqual(['joined.example.com']);
	});

	test('sends a state event keyed by a user id that is not a membership only to the servers in the room', async () => {
		await service.sendEventToAllServersInRoom(stateEvent('org.example.profile', '@bob:elsewhere.example.com', {}));

		expect(destinations).toEqual(['joined.example.com']);
	});

	test('sends a state event whose key has no server part only to the servers in the room', async () => {
		await service.sendEventToAllServersInRoom(stateEvent('m.rtc.slot', 'm.call#ROOM', {}));

		expect(destinations).toEqual(['joined.example.com']);
	});

	test('sends a state event with an empty key only to the servers in the room', async () => {
		await service.sendEventToAllServersInRoom(stateEvent('m.room.topic', '', { topic: 'hello' }));

		expect(destinations).toEqual(['joined.example.com']);
	});
});
