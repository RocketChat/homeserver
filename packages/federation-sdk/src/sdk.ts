import {
	type AppServiceRegistration,
	BridgeQueryService,
	NamespaceMatcherService,
	PingService,
	RegistrationService,
	TransactionSenderService,
} from '@rocket.chat/appservice';
import type { EventStore } from '@rocket.chat/federation-core';
import type { EventID, Pdu, PduForType, PduType, PersistentEventBase, RoomID, State, UserID } from '@rocket.chat/federation-room';
import { delay, inject, singleton } from 'tsyringe';

import { type DeliveryPage, DeliveryStatsRepository } from './repositories/delivery-stats.repository';
import { UserRepository } from './repositories/user.repository';
import { AppServiceRoomService } from './services/appservice-room.service';
import { AppConfig, ConfigService } from './services/config.service';
import { DirectoryService } from './services/directory.service';
import { E2EEService } from './services/e2ee.service';
import { EduService } from './services/edu.service';
import { EventAuthorizationService } from './services/event-authorization.service';
import { EventEmitterService } from './services/event-emitter.service';
import { EventSenderService } from './services/event-sender.service';
import { EventService } from './services/event.service';
import { FederationRequestService } from './services/federation-request.service';
import { FederationValidationService } from './services/federation-validation.service';
import { type EncryptedAdmission, FederationService } from './services/federation.service';
import { InviteService } from './services/invite.service';
import { MediaService } from './services/media.service';
import { MessageService } from './services/message.service';
import { ProfilesService } from './services/profiles.service';
import { RoomService } from './services/room.service';
import { SendJoinService } from './services/send-join.service';
import { ServerService } from './services/server.service';
import { StateService } from './services/state.service';
import { StickyEventService } from './services/sticky-event.service';
import { WellKnownService } from './services/well-known.service';

// create a federation sdk class to export
@singleton()
export class FederationSDK {
	constructor(
		private readonly roomService: RoomService,
		private readonly messageService: MessageService,
		private readonly eventSenderService: EventSenderService,
		private readonly inviteService: InviteService,
		private readonly eventService: EventService,
		private readonly eduService: EduService,
		public readonly e2ee: E2EEService,
		private readonly serverService: ServerService,
		private readonly configService: ConfigService,
		private readonly eventAuthorizationService: EventAuthorizationService,
		private readonly stateService: StateService,
		private readonly mediaService: MediaService,
		private readonly profilesService: ProfilesService,
		private readonly sendJoinService: SendJoinService,
		private readonly wellKnownService: WellKnownService,
		private readonly federationRequestService: FederationRequestService,
		private readonly federationService: FederationService,
		public readonly eventEmitterService: EventEmitterService,
		private readonly federationValidationService: FederationValidationService,
		private readonly registrationService: RegistrationService,
		private readonly bridgeQueryService: BridgeQueryService,
		private readonly namespaceMatcherService: NamespaceMatcherService,
		private readonly pingService: PingService,
		private readonly transactionSenderService: TransactionSenderService,
		public readonly directoryService: DirectoryService,
		private readonly appServiceRoomService: AppServiceRoomService,
		private readonly stickyEventService: StickyEventService,
		@inject(delay(() => UserRepository))
		private readonly userRepository: UserRepository,
		@inject(delay(() => DeliveryStatsRepository))
		private readonly deliveryStats: DeliveryStatsRepository,
	) {}

	private requireDeliveryOrigin() {
		const origin = this.configService.serverName;
		if (!origin) throw new Error('Matrix delivery origin unavailable');
		return origin;
	}

	async getDeliveryStats() {
		return this.deliveryStats.snapshot(this.requireDeliveryOrigin());
	}

	async getDeliveryDestinations(page: DeliveryPage) {
		return this.deliveryStats.destinations(this.requireDeliveryOrigin(), page);
	}

	/**
	 * Ensure the bot user (`sender_localpart`) backing an appservice
	 * exists. Called from every path that brings a registration into the
	 * cache so the bot user is always materialised — load from YAML,
	 * admin-API register, and boot-time rehydrate from the DB.
	 */
	private async ensureSenderUser(registration: AppServiceRegistration): Promise<void> {
		await this.userRepository.ensureSenderUser(registration.senderLocalpart, this.configService.serverName, registration._id);
	}

	/**
	 * @deprecated use createDirectMessage instead
	 */
	createDirectMessageRoom(...args: Parameters<typeof this.roomService.createDirectMessageRoom>) {
		return this.roomService.createDirectMessageRoom(...args);
	}

	createDirectMessage(...args: Parameters<typeof this.roomService.createDirectMessage>) {
		return this.roomService.createDirectMessage(...args);
	}

	createRoom(...args: Parameters<typeof this.roomService.createRoom>) {
		return this.roomService.createRoom(...args);
	}

	createRoomV2(...args: Parameters<typeof this.roomService.createRoomV2>) {
		return this.roomService.createRoomV2(...args);
	}

	inviteUserToRoom(...args: Parameters<typeof this.inviteService.inviteUserToRoom>) {
		return this.inviteService.inviteUserToRoom(...args);
	}

	sendFileMessage(...args: Parameters<typeof this.messageService.sendFileMessage>) {
		return this.messageService.sendFileMessage(...args);
	}

	sendMessage(...args: Parameters<typeof this.messageService.sendMessage>) {
		return this.messageService.sendMessage(...args);
	}

	sendCustomEvent(...args: Parameters<typeof this.eventSenderService.sendCustomEvent>) {
		return this.eventSenderService.sendCustomEvent(...args);
	}

	sendVerificationEvent(
		roomId: string,
		sender: string,
		deviceId: string,
		peer: string,
		type: string,
		content: Record<string, unknown>,
		revision: string,
		authorize: (state: State) => Promise<void>,
	): Promise<string> {
		return this.e2ee.sendVerificationEvent(this.eventSenderService, roomId, sender, deviceId, peer, type, content, revision, authorize);
	}

	getLatestEncryptedReplacement(roomId: string, originalEventId: string, sender: string) {
		return this.stateService.getLatestEncryptedReplacement(roomId, originalEventId, sender);
	}

	getEncryptedEventReceipt(id: string, digest: string) {
		return this.stateService.getEncryptedEventReceipt(id, digest);
	}

	admitEncryptedEvent(
		roomId: RoomID,
		content: Record<string, unknown>,
		sender: UserID,
		admission: Omit<EncryptedAdmission, 'verificationRecipient'> & { deviceId: string; revision: string },
	) {
		const { id, digest, deviceId, peers, revision, authorize } = admission;
		return this.eventSenderService.admitEncryptedEvent(roomId, content, sender, {
			id,
			digest,
			peers,
			authorize: async (state, session, db) => {
				await authorize(state, session, db);
				await this.e2ee.fenceSend(session, sender, deviceId, peers, revision);
			},
		});
	}

	sendStateEvent(roomId: RoomID, eventType: string, stateKey: string, content: Record<string, unknown>, senderUserId: UserID) {
		return this.eventSenderService.sendStateEvent(roomId, eventType, stateKey, content, senderUserId);
	}

	sendStickyEvent(roomId: RoomID, eventType: string, content: Record<string, unknown>, senderUserId: UserID, durationMs: number) {
		return this.eventSenderService.sendStickyEvent(roomId, eventType, content, senderUserId, durationMs);
	}

	redactMessage(...args: Parameters<typeof this.messageService.redactMessage>) {
		return this.messageService.redactMessage(...args);
	}

	sendReaction(...args: Parameters<typeof this.messageService.sendReaction>) {
		return this.messageService.sendReaction(...args);
	}

	unsetReaction(...args: Parameters<typeof this.messageService.unsetReaction>) {
		return this.messageService.unsetReaction(...args);
	}

	getEventById<T extends PduType, P extends EventStore<PduForType<T>>>(
		...args: Parameters<typeof this.eventService.getEventById>
	): Promise<P | null> {
		return this.eventService.getEventById(...args);
	}

	/** Only after authenticating the requesting server and approving access with canAccessResource. */
	getEventForFederation(eventId: EventID, serverName: string): Promise<Pdu | null> {
		return this.eventService.getEventForFederation(eventId, serverName);
	}

	getRedactionTarget(...args: Parameters<typeof this.eventService.getRedactionTarget>) {
		return this.eventService.getRedactionTarget(...args);
	}

	makeLeave(...args: Parameters<typeof this.roomService.makeLeave>) {
		return this.roomService.makeLeave(...args);
	}

	sendLeave(...args: Parameters<typeof this.roomService.sendLeave>) {
		return this.roomService.sendLeave(...args);
	}

	leaveRoom(...args: Parameters<typeof this.roomService.leaveRoom>) {
		return this.roomService.leaveRoom(...args);
	}

	kickUser(...args: Parameters<typeof this.roomService.kickUser>) {
		return this.roomService.kickUser(...args);
	}

	banUser(...args: Parameters<typeof this.roomService.banUser>) {
		return this.roomService.banUser(...args);
	}

	updateMessage(...args: Parameters<typeof this.messageService.updateMessage>) {
		return this.messageService.updateMessage(...args);
	}

	updateRoomName(...args: Parameters<typeof this.roomService.updateRoomName>) {
		return this.roomService.updateRoomName(...args);
	}

	setRoomTopic(...args: Parameters<typeof this.roomService.setRoomTopic>) {
		return this.roomService.setRoomTopic(...args);
	}

	setPowerLevelForUser(...args: Parameters<typeof this.roomService.setPowerLevelForUser>) {
		return this.roomService.setPowerLevelForUser(...args);
	}

	sendTypingNotification(...args: Parameters<typeof this.eduService.sendTypingNotification>) {
		return this.eduService.sendTypingNotification(...args);
	}

	getSignedServerKey(...args: Parameters<typeof this.serverService.getSignedServerKey>) {
		return this.serverService.getSignedServerKey(...args);
	}

	getConfig<K extends keyof AppConfig>(config: K): AppConfig[K] {
		return this.configService.getConfig(config);
	}

	getDefaultRoomVersion() {
		return this.configService.defaultRoomVersion;
	}

	processInvite(...args: Parameters<typeof this.inviteService.processInvite>) {
		return this.inviteService.processInvite(...args);
	}

	verifyRequestSignature(...args: Parameters<typeof this.eventAuthorizationService.verifyRequestSignature>) {
		return this.eventAuthorizationService.verifyRequestSignature(...args);
	}

	acceptInvite(...args: Parameters<typeof this.roomService.acceptInvite>) {
		return this.roomService.acceptInvite(...args);
	}

	rejectInvite(...args: Parameters<typeof this.roomService.rejectInvite>) {
		return this.roomService.rejectInvite(...args);
	}

	updateUserProfile(...args: Parameters<typeof this.roomService.updateUserProfile>) {
		return this.roomService.updateUserProfile(...args);
	}

	getLatestRoomState2(...args: Parameters<typeof this.stateService.getLatestRoomState2>) {
		return this.stateService.getLatestRoomState2(...args);
	}

	downloadFromRemoteServer(...args: Parameters<typeof this.mediaService.downloadFromRemoteServer>) {
		return this.mediaService.downloadFromRemoteServer(...args);
	}

	queryProfile(...args: Parameters<typeof this.profilesService.queryProfile>) {
		return this.profilesService.queryProfile(...args);
	}

	getAllPublicRoomIdsAndNames(...args: Parameters<typeof this.stateService.getAllPublicRoomIdsAndNames>) {
		return this.stateService.getAllPublicRoomIdsAndNames(...args);
	}

	sendJoin(...args: Parameters<typeof this.sendJoinService.sendJoin>) {
		return this.sendJoinService.sendJoin(...args);
	}

	processIncomingTransaction(...args: Parameters<typeof this.eventService.processIncomingTransaction>) {
		return this.eventService.processIncomingTransaction(...args);
	}

	getStateIds(...args: Parameters<typeof this.eventService.getStateIds>) {
		return this.eventService.getStateIds(...args);
	}

	getState(...args: Parameters<typeof this.eventService.getState>) {
		return this.eventService.getState(...args);
	}

	getBackfillEvents(...args: Parameters<typeof this.eventService.getBackfillEvents>) {
		return this.eventService.getBackfillEvents(...args);
	}

	canAccessResource(...args: Parameters<typeof this.eventAuthorizationService.canAccessResource>) {
		return this.eventAuthorizationService.canAccessResource(...args);
	}

	getWellKnownHostData(...args: Parameters<typeof this.wellKnownService.getWellKnownHostData>) {
		return this.wellKnownService.getWellKnownHostData(...args);
	}

	validateOutboundUser(...args: Parameters<typeof this.federationValidationService.validateOutboundUser>) {
		return this.federationValidationService.validateOutboundUser(...args);
	}

	updateUserPowerLevel(...args: Parameters<typeof this.roomService.updateUserPowerLevel>) {
		return this.roomService.updateUserPowerLevel(...args);
	}

	getEncryptedHistoryAbsences(roomId: string, userId: string, eventIds: string[]) {
		return this.stateService.getEncryptedHistoryAbsences(roomId, userId, eventIds);
	}

	findStateAtEvent(...args: Parameters<typeof this.stateService.findStateAtEvent>) {
		return this.stateService.findStateAtEvent(...args);
	}

	getLatestRoomState(...args: Parameters<typeof this.stateService.getLatestRoomState>) {
		return this.stateService.getLatestRoomState(...args);
	}

	/**
	 * Whether the user is joined to the room per its current state. Resolves to
	 * false for a room this server does not know.
	 */
	isUserJoined(roomId: RoomID, userId: UserID) {
		return this.stateService.isUserJoined(roomId, userId);
	}

	/**
	 * The servers that have at least one user joined to the room per its current
	 * state, this server included when it has joined users. Resolves to an empty
	 * list for a room this server does not know.
	 */
	getJoinedServers(roomId: RoomID) {
		return this.stateService.getJoinedServers(roomId);
	}

	/**
	 * The sticky events (MSC4354) of a room that have not expired yet, from any
	 * sender, oldest first; optionally only those of one event type.
	 */
	getActiveStickyEvents(roomId: RoomID, options?: { type?: string; now?: number }) {
		return this.stickyEventService.getActiveStickyEvents(roomId, options);
	}

	handlePdu(...args: Parameters<typeof this.stateService.handlePdu>) {
		return this.stateService.handlePdu(...args);
	}

	markRoomAsTombstone(...args: Parameters<typeof this.roomService.markRoomAsTombstone>) {
		return this.roomService.markRoomAsTombstone(...args);
	}

	getAllRoomIds(...args: Parameters<typeof this.stateService.getAllRoomIds>) {
		return this.stateService.getAllRoomIds(...args);
	}

	makeSignedRequest(...args: Parameters<typeof this.federationRequestService.makeSignedRequest>) {
		return this.federationRequestService.makeSignedRequest(...args);
	}

	queryProfileRemote<T>({ homeserverUrl, userId }: { homeserverUrl: string; userId: string }) {
		return this.federationRequestService.get<T>(homeserverUrl, '/_matrix/federation/v1/query/profile', { user_id: userId });
	}

	buildEvent<T extends PduType>(...args: Parameters<typeof this.stateService.buildEvent<T>>) {
		return this.stateService.buildEvent<T>(...args);
	}

	sendEventToAllServersInRoom(event: PersistentEventBase, omitDestinations?: string[]) {
		return this.federationService.sendEventToAllServersInRoom(event, omitDestinations);
	}

	makeJoin(...args: Parameters<typeof this.profilesService.makeJoin>) {
		return this.profilesService.makeJoin(...args);
	}

	getMissingEvents(...args: Parameters<typeof this.eventService.getMissingEvents>) {
		return this.eventService.getMissingEvents(...args);
	}

	eventAuth(...args: Parameters<typeof this.profilesService.eventAuth>) {
		return this.profilesService.eventAuth(...args);
	}

	setConfig(...args: Parameters<typeof this.configService.setConfig>) {
		this.configService.setConfig(...args);
	}

	queryKeys(...args: Parameters<typeof this.profilesService.queryKeys>) {
		return this.profilesService.queryKeys(...args);
	}

	sendPresenceUpdateToRooms(...args: Parameters<typeof this.eduService.sendPresenceUpdateToRooms>) {
		return this.eduService.sendPresenceUpdateToRooms(...args);
	}

	sendReadReceipt(...args: Parameters<typeof this.eduService.sendReadReceipt>) {
		return this.eduService.sendReadReceipt(...args);
	}

	async retryDelivery(...args: Parameters<typeof this.federationService.retryDelivery>) {
		this.requireDeliveryOrigin();
		return this.federationService.retryDelivery(...args);
	}

	notifyRemoteServerUp(...args: Parameters<typeof this.federationService.notifyRemoteServerUp>) {
		return this.federationService.notifyRemoteServerUp(...args);
	}

	updateRoomMembership(...args: Parameters<typeof this.roomService.updateRoomMembership>) {
		return this.roomService.updateRoomMembership(...args);
	}

	// --- Application Service ---

	getAllRegistrations(...args: Parameters<typeof this.registrationService.getAll>) {
		return this.registrationService.getAll(...args);
	}

	getRegistrationById(...args: Parameters<typeof this.registrationService.getById>) {
		return this.registrationService.getById(...args);
	}

	getRegistrationByAsToken(...args: Parameters<typeof this.registrationService.getByAsToken>) {
		return this.registrationService.getByAsToken(...args);
	}

	/**
	 * Register (or update) an appservice at runtime. Materialises its bot user and
	 * resumes recovery if the appservice is persisted as down from a previous run.
	 */
	async registerAppService(registration: AppServiceRegistration) {
		const cached = await this.registrationService.register(registration);
		await this.ensureSenderUser(registration);
		await this.transactionSenderService.startRecoverersForDownServices([cached]);
		return cached;
	}

	/**
	 * Remove an appservice registration and its persisted state/queued transactions.
	 * Any running recoverer self-terminates on its next iteration once the
	 * registration is gone. Returns whether the registration existed.
	 */
	unregisterAppService(...args: Parameters<typeof this.registrationService.unregister>) {
		return this.registrationService.unregister(...args);
	}

	getAllProtocols(...args: Parameters<typeof this.bridgeQueryService.getAllProtocols>) {
		return this.bridgeQueryService.getAllProtocols(...args);
	}

	queryThirdPartyProtocol(...args: Parameters<typeof this.bridgeQueryService.queryThirdPartyProtocol>) {
		return this.bridgeQueryService.queryThirdPartyProtocol(...args);
	}

	queryThirdPartyUser(...args: Parameters<typeof this.bridgeQueryService.queryThirdPartyUser>) {
		return this.bridgeQueryService.queryThirdPartyUser(...args);
	}

	queryThirdPartyLocation(...args: Parameters<typeof this.bridgeQueryService.queryThirdPartyLocation>) {
		return this.bridgeQueryService.queryThirdPartyLocation(...args);
	}

	/**
	 * Ask the owning appservice whether it claims `userId`. On a positive
	 * response the bridge registers the ghost via the register endpoint
	 * asynchronously, so callers must resolve the local user afterwards
	 * rather than assume it exists synchronously. Pair with
	 * `getAppServiceForUser` to find the owning `asId` first.
	 */
	queryUser(...args: Parameters<typeof this.bridgeQueryService.queryUser>) {
		return this.bridgeQueryService.queryUser(...args);
	}

	isExclusiveNamespace(...args: Parameters<typeof this.namespaceMatcherService.isExclusive>) {
		return this.namespaceMatcherService.isExclusive(...args);
	}

	isUserInAppServiceNamespace(...args: Parameters<typeof this.namespaceMatcherService.isUserInNamespace>) {
		return this.namespaceMatcherService.isUserInNamespace(...args);
	}

	getAppServiceForUser(...args: Parameters<typeof this.namespaceMatcherService.getAppServiceForUser>) {
		return this.namespaceMatcherService.getAppServiceForUser(...args);
	}

	pingAppService(...args: Parameters<typeof this.pingService.ping>) {
		return this.pingService.ping(...args);
	}

	forceRetryAppService(...args: Parameters<typeof this.transactionSenderService.forceRetry>) {
		return this.transactionSenderService.forceRetry(...args);
	}

	getAppServiceState(...args: Parameters<typeof this.registrationService.getState>) {
		return this.registrationService.getState(...args);
	}

	joinUser(...args: Parameters<typeof this.roomService.joinUser>) {
		return this.roomService.joinUser(...args);
	}

	joinAppServiceRoom(...args: Parameters<typeof this.appServiceRoomService.joinAppServiceRoom>) {
		return this.appServiceRoomService.joinAppServiceRoom(...args);
	}
}
