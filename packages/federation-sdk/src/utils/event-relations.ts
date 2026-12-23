import { extractDomainFromId, RoomState } from '@rocket.chat/federation-room';
import type { EventID, Pdu, PersistentEventBase, State, UserID } from '@rocket.chat/federation-room';
import * as z from 'zod';

export const encryptedReplacement = z.object({
	'algorithm': z.literal('m.megolm.v1.aes-sha2'),
	'ciphertext': z.string().min(1),
	'session_id': z.string().min(1),
	'sender_key': z.string().optional(),
	'device_id': z.string().optional(),
	'm.relates_to': z.strictObject({ rel_type: z.literal('m.replace'), event_id: z.string().startsWith('$').min(2) }),
});

// Never publish extra cleartext fields supplied by a local caller.
export const localEncryptedReplacement = encryptedReplacement.strict();

const replyEventId = z
	.string()
	.regex(/^\$[A-Za-z0-9_.:+/-]{1,254}$/)
	.brand('EventID');
const inReplyTo = z.strictObject({ event_id: replyEventId });

export const encryptedReply = localEncryptedReplacement.extend({
	'm.relates_to': z.strictObject({ 'm.in_reply_to': inReplyTo }),
});

export const encryptedThread = localEncryptedReplacement.extend({
	'm.relates_to': z.strictObject({
		'rel_type': z.literal('m.thread'),
		'event_id': replyEventId,
		'is_falling_back': z.boolean().optional(),
		'm.in_reply_to': inReplyTo.optional(),
	}),
});

/** The room data the relation checks read; the state service provides it. */
export interface EventLookup {
	getEvent(eventId: EventID): Promise<PersistentEventBase | null>;
	getStateBeforeEvent(event: PersistentEventBase): Promise<State>;
}

/** Whether `value` is a JSON object, rather than null, an array or a primitive. */
export function isJsonObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getRelation(event: Readonly<Pdu>) {
	if (event.type === 'm.room.message' || event.type === 'm.room.encrypted') {
		return event.content['m.relates_to'];
	}
}

/**
 * Whether `replacement`, an `m.replace` edit, may replace `original` under the spec's validity rules
 * for replacement events: same room, sender and event type, neither of them a state event, and the
 * original not itself an edit.
 */
export function isValidReplacement(replacement: PersistentEventBase, original: PersistentEventBase | null): boolean {
	if (!original || original.rejected) {
		return false;
	}

	if (original.roomId !== replacement.roomId || original.sender !== replacement.sender || original.type !== replacement.type) {
		return false;
	}

	if (original.isState() || replacement.isState()) {
		return false;
	}

	if (getRelation(original.event)?.rel_type === 'm.replace') {
		return false;
	}

	if (original.type === 'm.room.encrypted') {
		const content = original.getContent();
		return !replacement.rejected && 'ciphertext' in content && !!content.ciphertext;
	}

	// encrypted edits carry their new content inside the ciphertext
	const edit = replacement.event;
	return edit.type !== 'm.room.message' || isJsonObject(edit.content['m.new_content']);
}

/**
 * Whether listeners may hear of `event`: anything but an edit, or an edit that is a valid
 * replacement of an event we know.
 */
export async function isNotifiableEdit(event: PersistentEventBase, lookup: EventLookup): Promise<boolean> {
	const relation = getRelation(event.event);
	if (relation?.rel_type !== 'm.replace') {
		return true;
	}

	if (event.type === 'm.room.encrypted' && !encryptedReplacement.safeParse(event.getContent()).success) return false;
	const original = relation.event_id ? await lookup.getEvent(relation.event_id) : null;
	return isValidReplacement(event, original);
}

/**
 * Whether `redaction` may remove `target`: it must come from the same room, and from the target
 * sender's homeserver or from someone holding the room's redact power level before the redaction.
 * A homeserver is trusted to police redactions among its own users, as the spec requires.
 */
export async function isRedactionAllowed(
	redaction: PersistentEventBase,
	target: PersistentEventBase,
	lookup: Pick<EventLookup, 'getStateBeforeEvent'>,
): Promise<boolean> {
	if (target.type === 'm.room.encrypted' && (redaction.isState() || redaction.rejected || target.rejected)) return false;
	if (target.roomId !== redaction.roomId || target.isCreateEvent()) {
		return false;
	}

	if (extractDomainFromId(target.sender) === extractDomainFromId(redaction.sender)) {
		return true;
	}

	const stateBeforeRedaction = await lookup.getStateBeforeEvent(redaction);
	const powerLevelsEvent = stateBeforeRedaction.get('m.room.power_levels:');
	if (!powerLevelsEvent) {
		return new RoomState(stateBeforeRedaction).creators.has(redaction.sender as UserID);
	}

	const powerLevels = powerLevelsEvent.toPowerLevelEvent();
	const senderLevel = powerLevels.getPowerLevelForUser(redaction.sender, stateBeforeRedaction.get('m.room.create:'));

	return senderLevel >= powerLevels.getRequiredPowerForRedact();
}

/** The event a redaction removes, when its sender is allowed to remove it. */
export async function findAllowedRedactionTarget(redaction: PersistentEventBase, lookup: EventLookup): Promise<EventID | undefined> {
	const redacts = redaction.getRedacts();
	const target = redacts ? await lookup.getEvent(redacts) : null;

	if (redacts && target && (await isRedactionAllowed(redaction, target, lookup))) {
		return redacts;
	}
}
