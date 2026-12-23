import type { EventBase, BaseEDU } from '@rocket.chat/federation-core';
import { createLogger } from '@rocket.chat/federation-core';
import { EventID, Pdu, PersistentEventBase, PersistentEventFactory, type State, extractDomainFromId } from '@rocket.chat/federation-room';
import type { ClientSession, Db } from 'mongodb';
import { singleton } from 'tsyringe';

import { ConfigService } from './config.service';
import { FederationRequestService } from './federation-request.service';
import { FederationSenderService } from './federation-sender.service';
import { StateService } from './state.service';
import type { AdmissionReceipt } from '../repositories/event.repository';
import { FederationEndpoints, type MakeJoinResponse, type SendJoinResponse, type Version } from '../specs/federation-api';

export type EncryptedAdmission = AdmissionReceipt & {
	peers: string[];
	verificationRecipient?: string;
	authorize: (state: State, session: ClientSession, db: Db) => Promise<void>;
};

@singleton()
export class FederationService {
	private readonly logger = createLogger('FederationService');

	constructor(
		private readonly configService: ConfigService,
		private readonly requestService: FederationRequestService,
		private readonly stateService: StateService,
		private readonly federationSenderService: FederationSenderService,
	) {}

	/**
	 * Get a make_join template for a room and user
	 */
	async makeJoin(domain: string, roomId: string, userId: string, version?: string): Promise<MakeJoinResponse> {
		try {
			const uri = FederationEndpoints.makeJoin(roomId, userId);
			const queryParams: Record<string, string | string[]> = {};

			if (version) {
				queryParams.ver = version;
			} else {
				queryParams.ver = PersistentEventFactory.supportedRoomVersions;
			}

			return await this.requestService.get<MakeJoinResponse>(domain, uri, queryParams);
		} catch (error: any) {
			this.logger.error({ msg: 'makeJoin failed', err: error });
			throw error;
		}
	}

	/**
	 * Send a join event to a remote server
	 */
	async sendJoin(joinEvent: PersistentEventBase, residentServer: string, omitMembers = false): Promise<SendJoinResponse> {
		try {
			const uri = FederationEndpoints.sendJoinV2(joinEvent.roomId, joinEvent.eventId);
			const queryParams = omitMembers ? { omit_members: 'true' } : undefined;

			return await this.requestService.put<SendJoinResponse>(residentServer, uri, undefined, queryParams, joinEvent.event);
		} catch (error: any) {
			this.logger.error({ msg: 'sendJoin failed', err: error });
			throw error;
		}
	}

	async makeLeave(domain: string, roomId: string, userId: string): Promise<{ event: Pdu; room_version: string }> {
		try {
			const uri = FederationEndpoints.makeLeave(roomId, userId);
			return await this.requestService.get<{
				event: Pdu;
				room_version: string;
			}>(domain, uri);
		} catch (error: any) {
			this.logger.error({ msg: 'makeLeave failed', err: error });
			throw error;
		}
	}

	async sendLeave(leaveEvent: PersistentEventBase, residentServer: string): Promise<void> {
		try {
			const uri = FederationEndpoints.sendLeave(leaveEvent.roomId, leaveEvent.eventId);

			await this.requestService.put<void>(residentServer, uri, leaveEvent.event);
		} catch (error: any) {
			this.logger.error({ msg: 'sendLeave failed', err: error });
			throw error;
		}
	}

	/**
	 * Get events from a remote server
	 */
	async getEvent(domain: string, eventId: string): Promise<Pdu> {
		try {
			const uri = FederationEndpoints.getEvent(eventId);
			return await this.requestService.get<Pdu>(domain, uri);
		} catch (error: any) {
			this.logger.error({ msg: 'getEvent failed', err: error });
			throw error;
		}
	}

	/**
	 * Get events from a remote server
	 */
	async getMissingEvents(
		domain: string,
		roomId: string,
		earliestEvents: EventID[],
		latestEvents: EventID[],
		limit = 10,
		minDepth = 0,
	): Promise<{ events: Pdu[] }> {
		try {
			const uri = FederationEndpoints.getMissingEvents(roomId);
			return await this.requestService.post<{ events: Pdu[] }>(domain, uri, {
				earliest_events: earliestEvents,
				latest_events: latestEvents,
				limit,
				min_depth: minDepth,
			});
		} catch (error: any) {
			this.logger.error({ msg: 'getEvent failed', err: error });
			throw error;
		}
	}

	/**
	 * Get state for a room from remote server
	 */
	async getState(domain: string, roomId: string, eventId: string): Promise<EventBase> {
		try {
			const uri = FederationEndpoints.getState(roomId);
			const queryParams = { event_id: eventId };

			return await this.requestService.get<EventBase>(domain, uri, queryParams);
		} catch (error: any) {
			this.logger.error({ msg: 'getState failed', err: error });
			throw error;
		}
	}

	/**
	 * Get state IDs for a room from remote server
	 */
	async getStateIds(domain: string, roomId: string): Promise<EventBase[]> {
		try {
			const uri = FederationEndpoints.getStateIds(roomId);
			return await this.requestService.get<EventBase[]>(domain, uri);
		} catch (error: any) {
			this.logger.error({ msg: 'getStateIds failed', err: error });
			throw error;
		}
	}

	/**
	 * Get server version information
	 */
	async getVersion(domain: string): Promise<Version> {
		try {
			return await this.requestService.get<Version>(domain, FederationEndpoints.version);
		} catch (error: any) {
			this.logger.error({ msg: 'getVersion failed', err: error });
			throw error;
		}
	}

	// invite user from another homeserver to our homeserver
	async inviteUser(inviteEvent: PersistentEventBase, roomVersion: string) {
		const uri = FederationEndpoints.inviteV2(inviteEvent.roomId, inviteEvent.eventId);

		if (!inviteEvent.stateKey) {
			this.logger.debug({ msg: 'invalid state_key', event: inviteEvent.event });
			throw new Error('failed to send invite request, invite has invalid state_key');
		}

		const residentServer = inviteEvent.stateKey.split(':').pop();

		if (!residentServer) {
			throw new Error(`invalid state_key ${inviteEvent.stateKey}, no domain found, failed to send invite`);
		}

		return this.requestService.put<any>(residentServer, uri, {
			event: inviteEvent.event,
			room_version: roomVersion,
			invite_room_state: await this.stateService.getStrippedRoomState(inviteEvent.roomId),
		});
	}

	/** Do not expose a room event until its complete, signed fan-out is recoverable. */
	async sendEventToAllServersInRoom(
		event: PersistentEventBase,
		omitDestinations: string[] = [],
		admission?: EncryptedAdmission,
	): Promise<void> {
		await this.stateService.signEvent(event);
		await this.federationSenderService.admitPDU(
			event.event,
			async (session, db) => {
				const receipt = admission && { id: admission.id, digest: admission.digest };
				const state = await this.stateService.persistPdu(event, {
					session,
					receipt,
					verificationRecipient: admission?.verificationRecipient,
				});
				if (!state) return [];
				if (admission) await admission.authorize(state, session, db);

				const servers = await this.stateService.getServerSetInRoom(event.roomId, state);
				// Invitations go to joined servers only. A departure must reach even the last member's server.
				if (event.isMembershipEvent() && event.stateKey && event.getMembership() !== 'invite') {
					servers.add(extractDomainFromId(event.stateKey));
				}
				servers.delete(event.origin);
				servers.delete(this.configService.serverName);
				for (const server of omitDestinations) servers.delete(server);
				return Array.from(servers);
			},
			admission?.peers,
		);
	}

	async sendEDUToServers(edus: BaseEDU[], servers: string[]): Promise<void> {
		// Filter out local server
		const destinations = servers.filter((server) => server !== this.configService.serverName);

		if (destinations.length === 0) {
			this.logger.debug('No destinations to send EDUs');
			return;
		}

		this.logger.info(`Queueing ${edus.length} EDUs for ${destinations.length} destinations`);

		// Queue EDUs for all destinations
		// The per-destination queue will handle batching and retry logic
		await this.federationSenderService.sendEDUToMultiple(destinations, edus);
	}

	retryDelivery(...args: Parameters<typeof this.federationSenderService.retryDelivery>) {
		return this.federationSenderService.retryDelivery(...args);
	}

	/**
	 * Notify that a remote server is back online.
	 * This clears backoff and triggers immediate retry for pending events.
	 * Should be called when receiving an incoming request from the remote server.
	 */
	notifyRemoteServerUp(serverName: string): void {
		void this.federationSenderService.notifyRemoteServerUp(serverName);
	}
}
