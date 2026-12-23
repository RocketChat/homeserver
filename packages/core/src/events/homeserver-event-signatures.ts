import type { AnyPdu, EventID, PduForType, RoomID } from '@rocket.chat/federation-room';

export type HomeserverEventSignatures = {
	// every pdu accepted from federation and not rejected, whatever its type, so consumers can
	// handle types the homeserver has no dedicated notification for, except the invalid edits and
	// unauthorized redactions the typed notifications drop. Emitted after the typed notification
	// of the same pdu, if there is one.
	'homeserver.matrix.event': {
		event_id: EventID;
		event: AnyPdu;
		// set even for a v12+ create event, which has no room_id of its own
		room_id: RoomID;
		// present when the event is sticky (MSC4354): when its stickiness ends (epoch ms), as this server reckons it
		sticky?: {
			expiresAt: number;
		};
	};
	'homeserver.ping': {
		message: string;
	};
	'homeserver.matrix.typing': {
		room_id: string;
		user_id: string;
		typing: boolean;
		origin?: string;
	};
	'homeserver.matrix.presence': {
		user_id: string;
		presence: 'online' | 'offline' | 'unavailable';
		last_active_ago?: number;
		origin?: string;
	};
	'homeserver.matrix.receipt': {
		room_id: string;
		user_id: string;
		event_ids: string[];
		ts: number;
		thread_id?: string;
	};
	'homeserver.matrix.encryption': {
		event_id: EventID;
		event: PduForType<'m.room.encryption'>;
	};
	'homeserver.matrix.encrypted': {
		event_id: EventID;
		event: PduForType<'m.room.encrypted'>;
	};
	'homeserver.matrix.room.create': {
		event: PduForType<'m.room.create'>;
		event_id: EventID;
		// set even for a v12+ create event, which has no room_id of its own
		room_id: RoomID;
	};
	'homeserver.matrix.message': {
		event_id: EventID;
		event: PduForType<'m.room.message'>;
	};
	'homeserver.matrix.reaction': {
		event_id: EventID;
		event: PduForType<'m.reaction'>;
	};
	'homeserver.matrix.redaction': {
		event_id: EventID;
		event: PduForType<'m.room.redaction'>;
		// resolved for the room's version, since v11 moved the target from the top level into content
		redacts: EventID | undefined;
		// Redacting an encrypted edit changes which revision the original displays.
		replacementOf?: EventID;
	};
	'homeserver.matrix.membership': {
		event_id: EventID;
		event: PduForType<'m.room.member'>;
	};
	'homeserver.matrix.room.name': {
		event_id: EventID;
		event: PduForType<'m.room.name'>;
	};
	'homeserver.matrix.room.topic': {
		event_id: EventID;
		event: PduForType<'m.room.topic'>;
	};
	'homeserver.matrix.room.server_acl': {
		event_id: EventID;
		event: PduForType<'m.room.server_acl'>;
	};
	'homeserver.matrix.room.power_levels': {
		event_id: EventID;
		event: PduForType<'m.room.power_levels'>;
	};
	'homeserver.matrix.room.role': {
		sender_id: string;
		user_id: string;
		room_id: string;
		role: 'moderator' | 'owner' | 'user';
	};
	'homeserver.matrix.membership.rejected': {
		event: PduForType<'m.room.member'>;
		reason: string;
	};
};
