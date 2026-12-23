import { IncompatibleRoomVersionError } from '@rocket.chat/federation-core';
import { EventID, extractDomainFromId, Pdu, PduForType, RoomID, RoomVersion, UserID } from '@rocket.chat/federation-room';
import { delay, inject, singleton } from 'tsyringe';

import { ConfigService } from './config.service';
import { StateService } from './state.service';
import { UserRepository } from '../repositories/user.repository';

@singleton()
export class ProfilesService {
	constructor(
		private readonly configService: ConfigService,
		private readonly stateService: StateService,
		@inject(delay(() => UserRepository))
		private readonly userRepository: UserRepository,
	) {}

	async queryProfile(userId: string): Promise<{
		avatar_url?: string;
		displayname: string;
	} | null> {
		const domain = extractDomainFromId(userId);
		if (domain !== this.configService.serverName) {
			return null;
		}

		// appservice bot users are stored with the full userId; local users with the
		// localpart only, so try the full id first and fall back to the localpart.
		const user =
			(await this.userRepository.findByUsername(userId)) ?? (await this.userRepository.findByUsername(userId.split(':')[0]?.slice(1)));

		if (!user) {
			// this.logger.debug(`Local user ${userId} not found in repository`);
			return null;
		}

		return {
			...(user.avatarETag && { avatar_url: `mxc://${this.configService.serverName}/${user.avatarETag}` }),
			displayname: user.name || user.username!, // username is guaranteed to be present if user is found
		};
	}

	async queryKeys(deviceKeys: Record<string, string>): Promise<{ device_keys: Record<string, string> }> {
		const keys = Object.keys(deviceKeys).reduce(
			(v, cur) => {
				v[cur] = 'unknown_key';
				return v;
			},

			{} as Record<string, string>,
		);

		return {
			device_keys: keys,
		};
	}

	async getDevices(userId: string): Promise<{
		user_id: string;
		stream_id: number;
		devices: {
			device_id: string;
			display_name: string;
			last_seen_ip: string;
		}[];
	}> {
		return {
			user_id: userId,
			stream_id: 1,
			devices: [],
		};
	}

	async makeJoin(
		roomId: RoomID,
		userId: UserID,
		versions: RoomVersion[], // asking server supports these
	): Promise<{
		event: PduForType<'m.room.member'>;
		room_version: RoomVersion;
	}> {
		const { stateService } = this;
		const roomVersion = await stateService.getRoomVersion(roomId);

		// SPEC: make_join answers a version the asking server cannot handle with
		// M_INCOMPATIBLE_ROOM_VERSION and the room's actual version, so it knows what it would need
		if (!versions.includes(roomVersion)) {
			throw new IncompatibleRoomVersionError('Your homeserver does not support the features required to join this room', {
				roomVersion,
			});
		}

		// The resident may already have committed send_join when the requesting server retries.
		const state = await stateService.getLatestRoomState2(roomId);
		if (!state.isUserInvited(userId) && !state.isUserInRoom(userId)) {
			throw new Error(`User ${userId} is not invited`);
		}

		const membershipEvent = await stateService.buildEvent<'m.room.member'>(
			{
				type: 'm.room.member',
				content: {
					membership: 'join',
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

		return {
			room_version: roomVersion,
			event: membershipEvent.event,
		};
	}

	async eventAuth(_roomId: RoomID, _eventId: EventID): Promise<{ auth_chain: Record<string, string>[] }> {
		return {
			auth_chain: [],
		};
	}
}
