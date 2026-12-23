import { type EventID, type PersistentEventBase, RoomState, type State, type StateID } from '@rocket.chat/federation-room';
import * as z from 'zod';

const device = z.string().regex(/^[A-Za-z0-9._~+\/=:-]{1,255}$/);
const digest = z.string().regex(/^[A-Za-z0-9+/]{43}=?$/);
const methods = z
	.array(z.enum(['m.sas.v1', 'm.qr_code.scan.v1', 'm.qr_code.show.v1', 'm.reciprocate.v1']))
	.max(8)
	.refine((list) => list.includes('m.sas.v1'));
const relation = { 'm.relates_to': z.strictObject({ rel_type: z.literal('m.reference'), event_id: z.string().regex(/^\$\S{1,254}$/) }) };
const protocol = z.enum(['curve25519-hkdf-sha256', 'curve25519']);
const mac = z.enum(['hkdf-hmac-sha256.v2', 'org.matrix.msc3783.hkdf-hmac-sha256', 'hkdf-hmac-sha256', 'hmac-sha256']);
const sas = z
	.array(z.enum(['emoji', 'decimal']))
	.min(1)
	.max(2);
const code = z.enum([
	'm.user',
	'm.timeout',
	'm.unknown_transaction',
	'm.unknown_method',
	'm.unexpected_message',
	'm.key_mismatch',
	'm.user_mismatch',
	'm.invalid_message',
	'm.accepted',
	'm.mismatched_commitment',
	'm.mismatched_sas',
]);
const request = z.object({
	'msgtype': z.literal('m.key.verification.request'),
	'from_device': device,
	methods,
	'to': z.string(),
	'body': z.string(),
	'm.relates_to': z.never().optional(),
});
const followups: Record<string, z.ZodType<Record<string, unknown> & { 'm.relates_to': { event_id: string } }>> = {
	'm.key.verification.ready': z.object({ ...relation, from_device: device, methods }),
	// The commitment covers the complete canonical start. Reject unsupported fields instead of altering the transcript.
	'm.key.verification.start': z.strictObject({
		...relation,
		from_device: device,
		method: z.literal('m.sas.v1'),
		key_agreement_protocols: z.array(protocol).min(1).max(2),
		hashes: z.array(z.literal('sha256')).length(1),
		message_authentication_codes: z.array(mac).min(1).max(4),
		short_authentication_string: sas,
	}),
	'm.key.verification.accept': z.object({
		...relation,
		method: z.literal('m.sas.v1').optional(),
		key_agreement_protocol: protocol,
		hash: z.literal('sha256'),
		message_authentication_code: mac,
		short_authentication_string: sas,
		commitment: digest,
	}),
	'm.key.verification.key': z.object({ ...relation, key: digest }),
	'm.key.verification.mac': z.object({
		...relation,
		keys: digest,
		mac: z.record(z.string().regex(/^ed25519:[A-Za-z0-9._~+\/=:-]{1,255}$/), digest).refine((value) => {
			const size = Object.keys(value).length;
			return size > 0 && size <= 2;
		}),
	}),
	'm.key.verification.done': z.object(relation),
	'm.key.verification.cancel': z.object({ ...relation, code, reason: z.string() }).transform(({ code, ...rest }) => ({
		...rest,
		code,
		reason: 'Verification cancelled',
	})),
};

/** Do not expose a plaintext message or a sender-supplied cancellation reason to the client. */
export function verificationControl(
	type: string,
	raw: unknown,
	userId: string,
): { content: Record<string, unknown>; root?: EventID } | undefined {
	if (!raw || typeof raw !== 'object' || 'transaction_id' in raw) return;
	if (type === 'm.room.message') {
		const result = request.safeParse(raw);
		if (!result.success || result.data.to !== userId) return;
		return { content: { ...result.data, body: 'Key verification request' } };
	}
	if (!Object.hasOwn(followups, type)) return;
	const result = followups[type].safeParse(raw);
	if (!result.success) return;
	return { content: result.data, root: result.data['m.relates_to'].event_id as EventID };
}

/** A verification counterpart must be unambiguous in the resolved encrypted DM. */
export function verificationPeer(state: State, sender: string): string | undefined {
	const encryption = state.get('m.room.encryption:')?.getContent();
	if (!encryption || !('algorithm' in encryption) || encryption.algorithm !== 'm.megolm.v1.aes-sha2') return;
	const room = new RoomState(state);
	if (!room.isInviteOnly() || !room.isUserInRoom(sender)) return;
	let peer: string | undefined;
	for (const event of state.values()) {
		if (!event.isMembershipEvent() || event.stateKey === sender || event.getMembership() !== 'join') continue;
		if (peer) return;
		peer = event.stateKey;
	}
	return peer;
}

/** Identify the direct invite that entitled the recipient to see this request in the pre-request state. */
export function invitedVerificationRequest(event: PersistentEventBase, state: State, recipient: string): EventID | undefined {
	if (event.type !== 'm.room.message' || !event.isTimelineEvent()) return;
	if (!verificationControl(event.type, event.getContent(), recipient)) return;

	const room = new RoomState(state);
	if (!room.isInviteOnly() || !room.isUserInRoom(event.sender)) return;
	if (state.get('m.room.encryption:')?.getContent().algorithm !== 'm.megolm.v1.aes-sha2') return;
	const visibility = state.get('m.room.history_visibility:')?.getContent().history_visibility ?? 'shared';
	if (visibility !== 'shared' && visibility !== 'invited' && visibility !== 'world_readable') return;

	let invite: PersistentEventBase | undefined;
	for (const member of state.values()) {
		if (!member.isMembershipEvent() || member.stateKey === event.sender) continue;
		const membership = member.getMembership();
		if (membership === 'leave' || membership === 'ban') continue;
		if (invite || membership !== 'invite' || member.stateKey !== recipient) return;
		if (member.sender !== event.sender || member.getContent().is_direct !== true) return;
		invite = member;
	}
	return invite?.eventId;
}

export function pendingCancellation(event: PersistentEventBase): EventID | undefined {
	const { type }: { type: string } = event;
	if (type !== 'm.key.verification.cancel' || !event.isTimelineEvent()) return;
	return verificationControl(type, event.getContent(), event.sender)?.root;
}

export type VerificationAdmission = { stateId: StateID } & (
	| { recipient: string; inviteId?: never }
	| { inviteId: EventID; recipient?: never }
);

/** Only the matching direct invitation can defer delivery of a first-contact request. */
export function verificationAdmission(event: PersistentEventBase, state: State, stateId: StateID): VerificationAdmission | undefined {
	const { type, content }: { type: string; content: object } = event.event;
	if (type === 'm.room.message') {
		if (!('msgtype' in content) || content.msgtype !== 'm.key.verification.request') return;
	} else if (!Object.hasOwn(followups, type)) return;
	if (!event.isTimelineEvent()) return;
	const recipient = verificationPeer(state, event.sender);
	if (recipient) return verificationControl(type, content, recipient) ? { stateId, recipient } : undefined;
	if (type !== 'm.room.message' || !('to' in content) || typeof content.to !== 'string') return;
	const inviteId = invitedVerificationRequest(event, state, content.to);
	if (inviteId) return { stateId, inviteId };
}
