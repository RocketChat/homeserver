import type { EventStore } from '@rocket.chat/federation-core';
import { isDomainlessRoomId } from '@rocket.chat/federation-room';
import type { Pdu, PduForType, PduType, RejectCode, RoomID, StateID, EventID } from '@rocket.chat/federation-room';
import type { ClientSession, Collection, Filter, FindCursor, InsertOneResult, MongoClient, UpdateResult, WithId } from 'mongodb';
import { inject, singleton } from 'tsyringe';

import { EventRoomIdLayout, type EventStoreLayout, TopLevelRoomIdLayout } from './event-store-layout';
import { MatrixError } from '../matrix-error';
import type { VerificationAdmission } from '../utils/room-verification';

export type AdmissionReceipt = { id: string; digest: string };
export type EventAdmission = { session: ClientSession; receipt?: AdmissionReceipt; verificationRecipient?: string };

const replacementOrder = { 'event.origin_server_ts': -1, '_id': -1 } as const;
const verificationOrder = { 'event.origin_server_ts': -1, 'event.depth': -1, '_id': -1 } as const;
const admitted = {
	'rejectCode': { $exists: false },
	'outlier': { $ne: true },
	'partial': { $ne: true },
	'stateId': { $exists: true, $ne: '' as StateID },
	'event.state_key': { $exists: false },
	'event.unsigned.redacted_because': { $exists: false },
};
const boundVerification = { $expr: { $eq: ['$verification.stateId', '$stateId'] } };

function clearRequest(sender: string, recipient: string) {
	return {
		...boundVerification,
		'verification.recipient': recipient,
		'event.sender': sender,
		'event.type': 'm.room.message',
		'event.content.msgtype': 'm.key.verification.request',
		'event.content.to': recipient,
	};
}

/** the room a stored event belongs to, whichever layout stored it */
export function getStoredRoomId(stored: Pick<EventStore, 'roomId' | 'event'>): RoomID {
	const roomId = stored.roomId ?? stored.event.room_id;
	if (!roomId) {
		throw new Error(`Stored event ${stored.event.type} has no room id`);
	}
	return roomId;
}

/** a user ID's server name is everything after the first colon */
function sentFromServer(serverName: string): RegExp {
	return new RegExp(`^[^:]*:${serverName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
}

@singleton()
export class EventRepository {
	private receiptIndex?: Promise<string>;

	private verificationIndex?: Promise<string>;

	private replacementIndex?: Promise<string>;

	constructor(
		@inject('EventCollection')
		private readonly collection: Collection<EventStore>,
		@inject(EventRoomIdLayout)
		private readonly eventRoomIdLayout: EventStoreLayout = new EventRoomIdLayout(),
		@inject(TopLevelRoomIdLayout)
		private readonly topLevelRoomIdLayout: EventStoreLayout = new TopLevelRoomIdLayout(),
	) {
		for (const layout of [eventRoomIdLayout, topLevelRoomIdLayout]) {
			for (const { key, ...options } of layout.indexes) {
				void this.collection.createIndex(key, options);
			}
		}

		void this.collection.createIndex(
			{ 'event.state_key': 1, 'event.room_id': 1 },
			{ partialFilterExpression: { 'event.type': 'm.room.member', 'event.content.membership': 'join' } },
		);

		void this.collection.createIndex({ pendingRedaction: 1 }, { sparse: true });
		void this.collection.createIndex({ 'verification.inviteId': 1 }, { sparse: true });

		// not bound to a room nor to a layout: every stored event has a sender
		void this.collection.createIndex(
			{ 'sticky.expiresAt': 1, 'event.sender': 1 },
			{ partialFilterExpression: { 'sticky.expiresAt': { $exists: true } } },
		);
	}

	/** the room id's shape is known before the room version is, so it is what picks the layout */
	private layoutFor(roomId: string): EventStoreLayout {
		return isDomainlessRoomId(roomId) ? this.topLevelRoomIdLayout : this.eventRoomIdLayout;
	}

	private roomFilter(roomId: string): Filter<EventStore> {
		return this.layoutFor(roomId).roomFilter(roomId);
	}

	async findById(eventId: EventID, session?: ClientSession): Promise<EventStore | null> {
		return this.collection.findOne({ _id: eventId }, { session });
	}

	async findAdmission(id: string) {
		this.receiptIndex ??= this.collection.createIndex({ 'admission.id': 1 }, { unique: true, sparse: true }).catch((error) => {
			this.receiptIndex = undefined;
			throw error;
		});
		await this.receiptIndex;
		return this.collection.findOne<{ _id: EventID; admission: AdmissionReceipt; event: { origin_server_ts: number } }>(
			{ 'admission.id': id },
			{ projection: { 'admission': 1, 'event.origin_server_ts': 1 }, readConcern: { level: 'majority' }, readPreference: 'primary' },
		);
	}

	async findByIdAndType<T extends PduType>(eventId: EventID, type: PduType): Promise<EventStore<PduForType<T>> | null> {
		return this.collection.findOne({
			'_id': eventId,
			'event.type': type,
		}) as unknown as EventStore<PduForType<T>> | null;
	}

	findAuthEvents(eventType: string, roomId: string, senderId: string): FindCursor<EventStore> {
		const baseQueries = {
			create: {
				query: { ...this.roomFilter(roomId), 'event.type': 'm.room.create' },
			},
			powerLevels: {
				query: {
					...this.roomFilter(roomId),
					'event.type': 'm.room.power_levels',
				},
			},
			membership: {
				query: {
					...this.roomFilter(roomId),
					'event.type': 'm.room.member',
					'event.state_key': senderId,
					'event.content.membership': 'join',
				},
			},
		};

		let queries: { query: Record<string, unknown> }[] = [];
		switch (eventType) {
			case 'm.room.create':
				queries = [baseQueries.create];
				break;

			case 'm.room.redaction':
				queries = [baseQueries.create, baseQueries.powerLevels];
				break;

			default:
				// for all other events (known and unknown), we need to fetch the create,
				// power levels, and membership events for proper authorization
				queries = [baseQueries.create, baseQueries.powerLevels, baseQueries.membership];
				break;
		}

		return this.collection.find({ $or: queries.map((q) => q.query) });
	}

	findByRoomId(roomId: string): FindCursor<EventStore> {
		return this.collection.find(this.roomFilter(roomId), { sort: { 'event.depth': 1 } });
	}

	async redactEvent(eventId: EventID, redactedEvent: Pdu, session?: ClientSession): Promise<void> {
		await this.collection.updateOne(
			{ _id: eventId },
			// Purposefully replacing the entire event; a redacted event is no longer sticky
			{ $set: { event: redactedEvent }, $unset: { sticky: '', verification: '' } },
			{ session },
		);
	}

	private encryptedTimeline(roomId: string, sender: string | { $type: 'string' }): Filter<EventStore> {
		return {
			...admitted,
			...this.roomFilter(roomId),
			'stateId': { $type: 'string', $ne: '' as StateID },
			'event.room_id': roomId as RoomID,
			'event.sender': sender,
			'event.type': 'm.room.encrypted',
			'event.content.algorithm': 'm.megolm.v1.aes-sha2',
			'event.content.ciphertext': { $type: 'string', $ne: '' },
			'event.content.session_id': { $type: 'string', $ne: '' },
			'verification': { $exists: false },
		};
	}

	private encryptedOriginal(
		roomId: string,
		original: EventID | { $in: EventID[] },
		sender: string | { $type: 'string' },
	): Filter<EventStore> {
		return {
			...this.encryptedTimeline(roomId, sender),
			_id: original,
			// Matrix uses a literal dot in this key, not a path through nested objects.
			$expr: {
				$let: {
					vars: { relation: { $getField: { field: 'm.relates_to', input: '$event.content' } } },
					in: { $ne: ['$$relation.rel_type', 'm.replace'] },
				},
			},
		};
	}

	encryptedOriginalStates(roomId: string, ids: EventID[]) {
		return this.collection
			.find<{ _id: EventID; stateId: StateID }>(this.encryptedOriginal(roomId, { $in: ids }, { $type: 'string' }), {
				projection: { stateId: 1 },
			})
			.toArray();
	}

	nonJoinedMembershipIds(roomId: string, userId: string, ids: EventID[]) {
		return this.collection
			.find(
				{
					...this.roomFilter(roomId),
					'_id': { $in: ids },
					'event.room_id': roomId as RoomID,
					'event.type': 'm.room.member',
					'event.state_key': userId,
					'event.unsigned.redacted_because': { $exists: false },
					'stateId': { $type: 'string', $ne: '' as StateID },
					'rejectCode': { $exists: false },
					'outlier': { $ne: true },
					'partial': { $ne: true },
					'$expr': { $in: ['$event.content.membership', ['leave', 'ban', 'invite', 'knock']] },
				},
				{ projection: { _id: 1 } },
			)
			.map(({ _id }) => _id)
			.toArray();
	}

	/** Local admission must conflict with a concurrent redaction of either thread target. */
	async encryptedThreadTarget(roomId: string, id: EventID, session?: ClientSession) {
		const filter = { ...this.encryptedTimeline(roomId, { $type: 'string' }), _id: id };
		const projection = { relation: { $getField: { field: 'm.relates_to', input: '$event.content' } } };
		const row = session
			? await this.collection.findOneAndUpdate(filter, { $inc: { threadFence: 1 } }, { session, projection })
			: await this.collection.findOne(filter, { projection });
		return row as { _id: EventID; relation?: unknown } | null;
	}

	/** A redaction concurrent with a local edit must conflict with the admission transaction. */
	async fenceEncryptedOriginal(session: ClientSession, roomId: string, original: EventID, sender: string) {
		const result = await this.collection.updateOne(
			this.encryptedOriginal(roomId, original, sender),
			{ $inc: { editFence: 1 } },
			{ session },
		);
		return result.matchedCount === 1;
	}

	/** Index the literal m.relates_to target only after final graph authorization. Keep it across redaction for replay. */
	async acceptEncryptedReplacement(id: EventID, target: EventID, session?: ClientSession) {
		await this.collection.updateOne(
			{ ...admitted, '_id': id, 'event.type': 'm.room.encrypted' },
			[{ $set: { replacementOf: { $literal: target }, replacementState: '$stateId' } }],
			{ session },
		);
	}

	async latestEncryptedReplacement(roomId: string, original: EventID, sender: string) {
		this.replacementIndex ??= this.collection
			.createIndex(
				{ 'replacementOf': 1, 'event.room_id': 1, 'event.sender': 1, ...replacementOrder },
				{ partialFilterExpression: { replacementOf: { $exists: true } }, collation: { locale: 'simple' } },
			)
			.catch((error) => {
				this.replacementIndex = undefined;
				throw error;
			});
		const row = await this.collection.findOne(
			{
				...this.encryptedTimeline(roomId, sender),
				replacementOf: original,
				$expr: { $eq: ['$replacementState', '$stateId'] },
			},
			{
				projection: { 'event.origin_server_ts': 1, 'event.content': 1 },
				sort: replacementOrder,
				collation: { locale: 'simple' },
				hint: await this.replacementIndex,
			},
		);
		if (!row) return;
		const root = await this.collection.findOne(this.encryptedOriginal(roomId, original, sender), { projection: { _id: 1 } });
		if (root) return row;
	}

	async encryptedReplacementTarget(id: EventID) {
		const row = await this.collection.findOne<{ replacementOf: EventID; event: { room_id: RoomID; sender: string } }>(
			{ '_id': id, 'event.type': 'm.room.encrypted', 'replacementOf': { $exists: true } },
			{ projection: { 'replacementOf': 1, 'event.room_id': 1, 'event.sender': 1 } },
		);
		if (!row) return;
		const root = await this.collection.findOne(this.encryptedOriginal(row.event.room_id, row.replacementOf, row.event.sender), {
			projection: { _id: 1 },
		});
		return root?._id;
	}

	async deferRedaction(id: EventID, target: EventID, session?: ClientSession) {
		await this.collection.updateOne({ ...admitted, _id: id }, { $set: { pendingRedaction: target } }, { session });
	}

	pendingRedactions(roomId: RoomID, target: EventID) {
		return this.collection.find({
			...admitted,
			...this.roomFilter(roomId),
			'event.type': 'm.room.redaction',
			'pendingRedaction': target,
		});
	}

	/** Only the final successful authorization may make a control visible to a client. */
	async acceptVerification(eventId: EventID, verification: VerificationAdmission, session?: ClientSession) {
		await this.collection.updateOne(
			{ ...admitted, '_id': eventId, 'stateId': verification.stateId, 'event.content': { $ne: {} } },
			{ $set: { verification } },
			{ session },
		);
	}

	/** Pending requests have no recipient in the verification inbox until this invitation is accepted. */
	async releaseInvitedVerification(roomId: RoomID, inviteId: EventID, sender: string, recipient: string, session?: ClientSession) {
		const now = Date.now();
		const since = now - 600_000;
		await this.collection.updateMany(
			{
				...admitted,
				...boundVerification,
				...this.roomFilter(roomId),
				'verification.inviteId': inviteId,
				'event.room_id': roomId,
				'event.sender': sender,
				'event.type': 'm.room.message',
				'event.content.msgtype': 'm.key.verification.request',
				'event.content.to': recipient,
				'event.origin_server_ts': { $gt: since, $lte: now },
				'createdAt': { $gt: new Date(since) },
			},
			{ $set: { 'verification.recipient': recipient }, $unset: { 'verification.inviteId': '' } },
			{ session },
		);
	}

	async cancelInvitedVerification(roomId: RoomID, root: EventID, sender: string, session?: ClientSession) {
		await this.collection.updateOne(
			{ ...this.roomFilter(roomId), '_id': root, 'event.sender': sender, 'verification.inviteId': { $exists: true } },
			{ $unset: { verification: '' } },
			{ session },
		);
	}

	private verificationWindow(roomId: string, recipient: string, sender: string, now: number) {
		const since = now - 600_000;
		return {
			...admitted,
			...boundVerification,
			...this.roomFilter(roomId),
			'event.room_id': roomId as RoomID,
			'verification.recipient': recipient,
			'event.sender': sender,
			'event.origin_server_ts': { $gt: since, $lte: now },
			'createdAt': { $gt: new Date(since) },
		};
	}

	/** Fence control redaction in the same transaction as the request and device checks. */
	async withVerificationReceipt(
		roomId: string,
		eventId: EventID,
		sender: string,
		peer: string,
		authorize: (pdu: Pdu, session: ClientSession) => Promise<void>,
	) {
		const { client } = this.collection as Collection<EventStore> & { client: MongoClient };
		await client.withSession((session) =>
			session.withTransaction(
				async () => {
					const row = await this.collection.findOneAndUpdate(
						{ ...this.verificationWindow(roomId, peer, sender, Date.now()), _id: eventId },
						{ $inc: { 'verification.fence': 1 } },
						{ session, projection: { event: 1 } },
					);
					if (!row) throw new MatrixError('M_FORBIDDEN', 'Expected an active Matrix verification control');
					await authorize(row.event, session);
				},
				{ readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' }, readPreference: 'primary' },
			),
		);
	}

	async recentVerification(roomId: string, recipient: string, sender: string, now: number, eventId?: EventID) {
		// Timeline PDUs carry room_id even in v12. Keep ordinary chat out of the polling index.
		if (!eventId) {
			this.verificationIndex ??= this.collection
				.createIndex(
					{ 'event.room_id': 1, 'verification.recipient': 1, 'event.sender': 1, ...verificationOrder },
					{ partialFilterExpression: { 'verification.recipient': { $exists: true } } },
				)
				.catch((error) => {
					this.verificationIndex = undefined;
					throw error;
				});
		}
		return this.collection
			.find(
				{ ...this.verificationWindow(roomId, recipient, sender, now), ...(eventId && { _id: eventId }) },
				{
					projection: { 'event.type': 1, 'event.sender': 1, 'event.origin_server_ts': 1, 'event.content': 1 },
					...(eventId ? { limit: 1 } : { sort: verificationOrder, hint: await this.verificationIndex, limit: 64 }),
				},
			)
			.toArray();
	}

	/** A redaction or a competing responder must conflict with the admission, not merely race a snapshot read. */
	async fenceVerificationRoot(
		session: ClientSession,
		roomId: string,
		root: EventID,
		sender: string,
		deviceId: string,
		peer: string,
		type: string,
	) {
		const now = Date.now();
		const since = now - 600_000;
		const ready = type === 'm.key.verification.ready';
		const canAnswer = ready || type === 'm.key.verification.cancel';
		const result = await this.collection.updateOne(
			{
				...admitted,
				...this.roomFilter(roomId),
				'_id': root,
				'event.room_id': roomId as RoomID,
				'event.origin_server_ts': { $gt: since, $lte: now },
				'createdAt': { $gt: new Date(since) },
				'$or': [
					...(!ready ? [{ ...clearRequest(sender, peer), 'event.content.from_device': deviceId }] : []),
					{
						...clearRequest(peer, sender),
						'verification.responder': canAnswer ? { $in: [null, deviceId] } : deviceId,
					},
				],
			},
			[
				{
					$set: {
						'verification.fence': { $add: [{ $ifNull: ['$verification.fence', 0] }, 1] },
						'verification.responder': { $cond: [{ $eq: ['$event.sender', peer] }, { $literal: deviceId }, '$verification.responder'] },
					},
				},
			],
			{ session },
		);
		if (!result.matchedCount) throw new MatrixError('M_FORBIDDEN', 'Expected an active Matrix verification request for this device');
	}

	/** Rust alone can decide whether an encrypted root is the request for its live transaction. */
	async verificationRoots(roomId: string, recipient: string, sender: string, ids: EventID[], now: number) {
		const since = now - 600_000;
		return this.collection
			.find(
				{
					...admitted,
					...this.roomFilter(roomId),
					'_id': { $in: ids },
					'event.room_id': roomId as RoomID,
					'event.origin_server_ts': { $gt: since, $lte: now },
					'createdAt': { $gt: new Date(since) },
					'$or': [
						clearRequest(sender, recipient),
						clearRequest(recipient, sender),
						{
							'event.sender': { $in: [recipient, sender] },
							'event.type': 'm.room.encrypted',
							'event.content.algorithm': 'm.megolm.v1.aes-sha2',
							'event.content.ciphertext': { $type: 'string', $ne: '' },
							'event.content.session_id': { $type: 'string', $ne: '' },
						},
					],
				},
				{ projection: { _id: 1 }, hint: '_id_' },
			)
			.map(({ _id }) => _id)
			.toArray();
	}

	/**
	 * keeps the first window recorded, and never makes a rejected event sticky.
	 * resolves to the window the event ends up with, if any
	 */
	async setSticky(eventId: EventID, sticky: NonNullable<EventStore['sticky']>): Promise<EventStore['sticky']> {
		const stored = await this.collection.findOneAndUpdate(
			{ _id: eventId, rejectCode: { $exists: false } },
			[{ $set: { sticky: { $ifNull: ['$sticky', { $literal: sticky }] } } }],
			{ returnDocument: 'after', projection: { sticky: 1 } },
		);

		return stored?.sticky;
	}

	async clearSticky(eventId: EventID): Promise<void> {
		await this.collection.updateOne({ _id: eventId, sticky: { $exists: true } }, { $unset: { sticky: '' } });
	}

	findActiveStickyByRoomId(
		roomId: RoomID,
		now: number,
		{ type, senderServer }: { type?: string; senderServer?: string } = {},
	): FindCursor<EventStore> {
		return this.collection
			.find({
				...this.roomFilter(roomId),
				'sticky.expiresAt': { $gt: now },
				'rejectCode': { $exists: false },
				...(type && { 'event.type': type }),
				...(senderServer && { 'event.sender': sentFromServer(senderServer) }),
			})
			.sort({ 'event.origin_server_ts': 1, '_id': 1 });
	}

	/**
	 * not bound to a room: only cheap because the partial { sticky.expiresAt, event.sender }
	 * index holds nothing but sticky events, and filters the sender before fetching
	 */
	findActiveStickyBySenderServer(senderServer: string, now: number): FindCursor<EventStore> {
		return this.collection
			.find({
				'sticky.expiresAt': { $gt: now },
				'event.sender': sentFromServer(senderServer),
				'rejectCode': { $exists: false },
			})
			.sort({ 'event.origin_server_ts': 1, '_id': 1 });
	}

	public async findPowerLevelsEventByRoomId(roomId: string): Promise<EventStore<PduForType<'m.room.power_levels'>> | null> {
		return this.collection.findOne({
			...this.roomFilter(roomId),
			'event.type': 'm.room.power_levels',
		}) as unknown as EventStore<PduForType<'m.room.power_levels'>> | null;
	}

	public async findAllJoinedMembersEventsByRoomId(roomId: string): Promise<EventStore<PduForType<'m.room.member'>>[]> {
		return this.collection
			.find({
				...this.roomFilter(roomId),
				'event.type': 'm.room.member',
				'event.content.membership': 'join',
			})
			.toArray() as Promise<EventStore<PduForType<'m.room.member'>>[]>;
	}

	async findLatestEventByRoomIdBeforeTimestampWithAssociatedState(roomId: string, timestamp: number): Promise<EventStore | null> {
		return this.collection.findOne(
			{
				...this.roomFilter(roomId),
				'event.origin_server_ts': { $lt: timestamp }, // events before passed timestamp
				'stateId': { $ne: '' as StateID },
			},
			{
				sort: {
					createdAt: -1, // but fetch latest one that was persisted
				},
			},
		);
	}

	findEventsByRoomIdAfterTimestamp(roomId: string, timestamp: number): FindCursor<EventStore> {
		return this.collection
			.find({
				...this.roomFilter(roomId),
				'event.origin_server_ts': { $gt: timestamp },
			})
			.sort({
				'event.origin_server_ts': 1,
			});
	}

	async updateStateId(eventId: EventID, stateId: StateID, session?: ClientSession): Promise<void> {
		await this.collection.updateOne({ _id: eventId }, { $set: { stateId } }, { session });
	}

	// finds events not yet referenced by other events
	// more on the respective adr
	async findLatestEvents(roomId: string, session?: ClientSession) {
		return this.collection
			.find(
				{
					nextEventId: '',
					...this.roomFilter(roomId),
					// A stripped invitation is not a graph head until it receives state during join.
					stateId: { $ne: '' as StateID },
					rejectCode: { $exists: false },
				},
				{ session, sort: { 'event.depth': 1, 'createdAt': 1 } },
			)
			.toArray();
	}

	/** A stripped invitation cannot override a resolved leave, ban or change of room privacy. */
	async pendingInviteRecipients(
		sender: string,
		recipients: string[],
		resolvedRooms: RoomID[],
		resolvedInvites: EventID[],
	): Promise<string[]> {
		const since = Date.now() - 3_600_000;
		return this.collection.distinct('event.state_key', {
			'event.type': 'm.room.member',
			'event.content.membership': 'invite',
			'event.sender': sender,
			'event.state_key': { $in: recipients },
			'event.origin_server_ts': { $gt: since },
			'createdAt': { $gt: new Date(since) },
			'rejectCode': { $exists: false },
			'inviteDeclined': { $ne: true },
			'$or': [
				{ _id: { $in: resolvedInvites } },
				{
					'outlier': true,
					'stateId': '' as StateID,
					'event.room_id': { $nin: resolvedRooms },
					'event.unsigned.invite_room_state': {
						$all: [
							{ $elemMatch: { 'type': 'm.room.join_rules', 'state_key': '', 'content.join_rule': 'invite' } },
							{ $elemMatch: { 'type': 'm.room.encryption', 'state_key': '', 'content.algorithm': 'm.megolm.v1.aes-sha2' } },
						],
					},
				},
			],
		});
	}

	/** A remote rejection can succeed before there is any local room state to update. */
	async declineInvite(eventId: EventID): Promise<void> {
		await this.collection.updateOne({ _id: eventId }, { $set: { inviteDeclined: true } });
	}

	/** Without a graph, an origin may withdraw only its own earlier invitations. */
	async withdrawPendingInvites(roomId: RoomID, recipient: string, origin: string, depth: number): Promise<void> {
		await this.collection.updateMany(
			{
				...this.roomFilter(roomId),
				'outlier': true,
				'stateId': '' as StateID,
				'event.type': 'm.room.member',
				'event.content.membership': 'invite',
				'event.state_key': recipient,
				'event.sender': sentFromServer(origin),
				'event.depth': { $lt: depth },
			},
			{ $set: { inviteDeclined: true } },
		);
	}

	/** Historical joins are candidates only; current membership comes from resolved state. */
	async findRoomIdsWithJoin(userIds: string[]): Promise<RoomID[]> {
		return this.collection
			.aggregate<{ _id: RoomID }>([
				{
					$match: {
						'event.type': 'm.room.member',
						'event.state_key': { $in: userIds },
						'event.content.membership': 'join',
						'stateId': { $exists: true, $ne: '' as StateID },
						'rejectCode': { $exists: false },
					},
				},
				{ $group: { _id: { $ifNull: ['$roomId', '$event.room_id'] } } },
			])
			.map(({ _id }) => _id)
			.toArray();
	}

	findMembershipEventsFromDirectMessageRooms(users: string[]): FindCursor<EventStore<PduForType<'m.room.member'>>> {
		return this.collection.find({
			'event.type': 'm.room.member',
			'event.state_key': { $in: users },
			'event.content.membership': { $in: ['join', 'invite'] },
			'event.content.is_direct': true,
		}) as FindCursor<EventStore<PduForType<'m.room.member'>>>;
	}

	findTombstoneEventsByRoomId(roomId: string): FindCursor<EventStore> {
		return this.collection.find({
			...this.roomFilter(roomId),
			'event.type': 'm.room.tombstone',
			'event.state_key': '',
		});
	}

	findByIds<T extends PduType>(eventIds: EventID[], session?: ClientSession): FindCursor<WithId<EventStore<PduForType<T>>>> {
		return this.collection.find(
			{
				_id: { $in: eventIds },
			},
			{ session, sort: { 'event.depth': -1, 'createdAt': -1 } },
		) as FindCursor<WithId<EventStore<PduForType<T>>>>;
	}

	findByIdsOrderedDescending<T extends PduType>(eventIds: EventID[]): FindCursor<WithId<EventStore<PduForType<T>>>> {
		return this.collection.find(
			{
				_id: { $in: eventIds },
			},
			{ sort: { 'event.depth': -1, 'createdAt': -1 } },
		) as FindCursor<WithId<EventStore<PduForType<T>>>>;
	}

	findByRoomIdAndTypes(roomId: string, eventTypes: string[]): FindCursor<EventStore> {
		return this.collection.find({
			...this.roomFilter(roomId),
			'event.type': { $in: eventTypes },
		});
	}

	async setMissingDependencies(eventId: EventID, missingDependencies: EventStore['missing_dependencies']): Promise<void> {
		await this.collection.updateOne({ _id: eventId }, { $set: { missing_dependencies: missingDependencies } });
	}

	findFromNonPublicRooms(eventIds: string[]): FindCursor<EventStore> {
		return this.collection.find({
			'eventId': { $in: eventIds },
			'event.content.join_rule': { $ne: 'public' },
		});
	}

	async findByRoomIdAndType<T extends PduType>(roomId: string, eventType: T): Promise<EventStore<PduForType<T>> | null> {
		return this.collection.findOne({
			...this.roomFilter(roomId),
			'event.type': eventType,
		}) as unknown as EventStore<PduForType<T>> | null;
	}

	findByRoomIdExcludingEventIds(roomId: string, eventIdsToExclude: EventID[], limit: number): FindCursor<EventStore> {
		return this.collection.find(
			{
				...this.roomFilter(roomId),
				_id: { $nin: eventIdsToExclude },
			},
			{
				limit,
			},
		);
	}

	async findInviteEventsByRoomIdAndUserId(roomId: string, userId: string): Promise<EventStore | null> {
		const result = this.collection.find(
			{
				...this.roomFilter(roomId),
				'event.type': 'm.room.member',
				'event.state_key': userId,
				'event.content.membership': 'invite',
			},
			{ limit: 1, sort: { 'event.origin_server_ts': -1 } },
		);
		return (await result.toArray())[0] ?? null;
	}

	async findLatestFromRoomId(roomId: string): Promise<EventStore | null> {
		return this.collection.findOne(this.roomFilter(roomId), { sort: { 'event.depth': -1 } });
	}

	findEventsByIdsWithDepth(roomId: string, eventIds: EventID[]): FindCursor<EventStore<Pick<Pdu, 'depth'>>> {
		return this.collection.find(
			{
				...this.roomFilter(roomId),
				_id: { $in: eventIds },
			},
			{ projection: { '_id': 1, 'event.depth': 1 } },
		);
	}

	findEventsByRoomAndDepth(
		roomId: string,
		minDepth: number,
		maxDepth: number,
		excludeEventIds: string[],
		limit: number,
	): FindCursor<EventStore<Pdu>> {
		return this.collection
			.find(
				{
					...this.roomFilter(roomId),
					'event.depth': { $gte: minDepth, $lte: maxDepth },
					'event_id': { $nin: excludeEventIds },
				},
				{
					projection: { event: 1 },
				},
			)
			.sort({ 'event.depth': -1 })
			.limit(limit);
	}

	async findNewestEventForBackfill(roomId: string, eventIds: EventID[]): Promise<EventStore | null> {
		return this.collection.findOne(
			{
				_id: { $in: eventIds },
				...this.roomFilter(roomId),
			},
			{
				sort: {
					'event.depth': -1,
					'event.origin_server_ts': -1,
				},
			},
		);
	}

	findEventsForBackfill(roomId: string, depth: number, originServerTs: number, limit: number) {
		return this.collection
			.find({
				...this.roomFilter(roomId),
				$or: [
					{ 'event.depth': { $lt: depth } },
					{
						'event.depth': depth,
						'event.origin_server_ts': {
							$lte: originServerTs,
						},
					},
				],
			})
			.sort({ 'event.depth': -1, 'event.origin_server_ts': -1 })
			.limit(limit);
	}

	// new ones
	// -------------------

	/** An explicit retry may finish a pre-outbox write, never an outlier, rejection or previous admission. */
	async claimStoredRelay(eventId: EventID, session: ClientSession) {
		return this.collection.findOneAndUpdate(
			{
				_id: eventId,
				stateId: { $exists: true, $ne: '' as StateID },
				partial: { $ne: true },
				outlier: { $ne: true },
				rejectCode: { $exists: false },
				admission: { $exists: false },
			},
			{ $set: { admission: { relayed: true } } },
			{ session, projection: { stateId: 1, event: 1 } },
		);
	}

	/** roomId is passed explicitly since a v12 create event has no room_id of its own */
	insertOrUpdateEventWithStateId(
		roomId: RoomID,
		eventId: EventID,
		event: Pdu,
		stateId: StateID,
		partial = false,
		admission?: EventAdmission,
	): Promise<UpdateResult> {
		return this.collection.updateOne(
			{ _id: eventId },
			{
				$setOnInsert: {
					...this.layoutFor(roomId).roomFields(roomId),
					...(admission && { admission: admission.receipt ?? { relayed: true } }),
					event,
					nextEventId: '',
					createdAt: new Date(),
				},
				$set: {
					stateId,
					partial,
				},
			},
			{ upsert: true, session: admission?.session },
		);
	}

	insertOutlierEvent(roomId: RoomID, eventId: EventID, event: Pdu, origin: string): Promise<InsertOneResult<EventStore>> {
		return this.collection.insertOne({
			...this.layoutFor(roomId).roomFields(roomId),
			_id: eventId,
			event,
			createdAt: new Date(),
			origin,
			stateId: '' as StateID,
			nextEventId: '',
			outlier: true,
			partial: false,
		});
	}

	async updateNextEventReferences(newEventId: EventID, previousEventIds: EventID[], session?: ClientSession): Promise<UpdateResult> {
		return this.collection.updateMany(
			{ _id: { $in: previousEventIds }, nextEventId: '' as EventID },
			{ $set: { nextEventId: newEventId } },
			{ session },
		);
	}

	async findStateIdByEventId(eventId: EventID, session?: ClientSession): Promise<StateID | undefined> {
		const result = await this.collection.findOne<Pick<EventStore, 'stateId'>>({ _id: eventId }, { session, projection: { stateId: 1 } });

		return result?.stateId;
	}

	async rejectEvent(
		roomId: RoomID,
		eventId: EventID,
		event: Pdu,
		stateId: StateID,
		code: RejectCode,
		reason: string,
		rejectedBy?: EventID,
	): Promise<UpdateResult> {
		return this.collection.updateOne(
			{
				_id: eventId,
			},
			{
				$setOnInsert: {
					...this.layoutFor(roomId).roomFields(roomId),
					event,
					stateId,
					nextEventId: '',
					partial: false,
				},
				$set: {
					rejectCode: code,
					rejectDetail: {
						reason,
						rejectedBy,
					},
				},
			},
			{ upsert: true },
		);
	}

	findStateIdsByEventIds(eventIds: EventID[], session?: ClientSession) {
		return this.collection.find<Pick<EventStore, 'stateId'>>(
			{ _id: { $in: eventIds }, stateId: { $ne: '' as StateID } },
			{ session, projection: { stateId: 1 } },
		);
	}

	findByType(type: PduType) {
		return this.collection.find({ 'event.type': type });
	}

	findPartialsByRoomId(roomId: RoomID) {
		return this.collection.find({ ...this.roomFilter(roomId), partial: true }, { sort: { 'event.depth': 1, 'createdAt': 1 } });
	}
}
