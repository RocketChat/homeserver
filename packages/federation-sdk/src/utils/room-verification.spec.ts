import { describe, expect, it } from 'bun:test';

import { PersistentEventFactory, roomIdSchema, userIdSchema } from '@rocket.chat/federation-room';
import type { PduWithHashesAndSignaturesOptional, State } from '@rocket.chat/federation-room';

import { invitedVerificationRequest, verificationControl, verificationPeer } from './room-verification';

const sender = userIdSchema.parse('@sender:one.test');
const recipient = userIdSchema.parse('@recipient:two.test');
const other = userIdSchema.parse('@other:two.test');
const common = {
	room_id: roomIdSchema.parse('!room:one.test'),
	sender,
	depth: 5,
	auth_events: [],
	prev_events: [],
	origin_server_ts: 1000,
};
const request = { msgtype: 'm.key.verification.request', to: recipient, from_device: 'DEVICE', methods: ['m.sas.v1'], body: 'Fallback' };

// Verification events are not part of the room package's typed message union.
function event(type: string, content: object, state_key?: string, author = sender) {
	return PersistentEventFactory.createFromRawEvent(
		{ ...common, sender: author, type, content, state_key } as PduWithHashesAndSignaturesOptional,
		'10',
	);
}

const message = event('m.room.message', request);
const invite = event('m.room.member', { membership: 'invite', is_direct: true }, recipient);

function invitedRoom(): State {
	const state: State = new Map();
	state.set('m.room.encryption:', event('m.room.encryption', { algorithm: 'm.megolm.v1.aes-sha2' }, ''));
	state.set('m.room.join_rules:', event('m.room.join_rules', { join_rule: 'invite' }, ''));
	state.set(`m.room.member:${sender}`, event('m.room.member', { membership: 'join' }, sender));
	state.set(`m.room.member:${recipient}`, invite);
	return state;
}

describe('in-room SAS verification', () => {
	const relation = { 'm.relates_to': { rel_type: 'm.reference', event_id: message.eventId } };
	const accept = {
		...relation,
		key_agreement_protocol: 'curve25519-hkdf-sha256',
		hash: 'sha256',
		message_authentication_code: 'hkdf-hmac-sha256.v2',
		short_authentication_string: ['emoji'],
		commitment: 'A'.repeat(43),
	};

	it('preserves accepts with and without the legacy SAS method', () => {
		for (const content of [accept, { ...accept, method: 'm.sas.v1' }]) {
			expect(verificationControl('m.key.verification.accept', content, recipient)).toStrictEqual({ content, root: message.eventId });
		}
	});

	it('rejects other accept methods and still requires the commitment', () => {
		for (const content of [
			{ ...accept, method: 'm.reciprocate.v1' },
			{ ...accept, method: null },
			{ ...accept, commitment: undefined },
		]) {
			expect(verificationControl('m.key.verification.accept', content, recipient)).toBeUndefined();
		}
	});

	it('requires the SAS method on start', () => {
		const start = {
			...relation,
			from_device: request.from_device,
			key_agreement_protocols: [accept.key_agreement_protocol],
			hashes: [accept.hash],
			message_authentication_codes: [accept.message_authentication_code],
			short_authentication_string: accept.short_authentication_string,
		};
		expect(verificationControl('m.key.verification.start', start, recipient)).toBeUndefined();
		expect(verificationControl('m.key.verification.start', { ...start, method: 'm.sas.v1' }, recipient)?.root).toBe(message.eventId);
	});
});

describe('invitedVerificationRequest', () => {
	it('returns the exact direct invite under default history without admitting the invitee as a joined peer', () => {
		const state = invitedRoom();
		expect(invitedVerificationRequest(message, state, recipient)).toBe(invite.eventId);
		expect(verificationPeer(state, sender)).toBeUndefined();
	});

	it.each(['invited', 'shared', 'world_readable'])('allows %s history', (history_visibility) => {
		const state = invitedRoom();
		state.set('m.room.history_visibility:', event('m.room.history_visibility', { history_visibility }, ''));
		expect(invitedVerificationRequest(message, state, recipient)).toBe(invite.eventId);
	});

	it('rejects joined-only history at request time', () => {
		const state = invitedRoom();
		state.set('m.room.history_visibility:', event('m.room.history_visibility', { history_visibility: 'joined' }, ''));
		expect(invitedVerificationRequest(message, state, recipient)).toBeUndefined();
	});

	it('requires explicit invite-only access and Megolm encryption', () => {
		const state = invitedRoom();
		state.delete('m.room.join_rules:');
		expect(invitedVerificationRequest(message, state, recipient)).toBeUndefined();
		state.set('m.room.join_rules:', event('m.room.join_rules', { join_rule: 'public' }, ''));
		expect(invitedVerificationRequest(message, state, recipient)).toBeUndefined();
		const unencrypted = invitedRoom();
		unencrypted.delete('m.room.encryption:');
		expect(invitedVerificationRequest(message, unencrypted, recipient)).toBeUndefined();
		unencrypted.set('m.room.encryption:', event('m.room.encryption', { algorithm: 'other' }, ''));
		expect(invitedVerificationRequest(message, unencrypted, recipient)).toBeUndefined();
	});

	it('requires the sender to be joined and the recipient to have a direct invitation from that sender', () => {
		const state = invitedRoom();
		state.delete(`m.room.member:${recipient}`);
		expect(invitedVerificationRequest(message, state, recipient)).toBeUndefined();
		for (const replacement of [
			event('m.room.member', { membership: 'invite' }, recipient),
			event('m.room.member', { membership: 'invite', is_direct: false }, recipient),
			event('m.room.member', { membership: 'invite', is_direct: true }, recipient, other),
			event('m.room.member', { membership: 'join', is_direct: true }, recipient, recipient),
		]) {
			state.set(`m.room.member:${recipient}`, replacement);
			expect(invitedVerificationRequest(message, state, recipient)).toBeUndefined();
		}
		state.set(`m.room.member:${recipient}`, invite);
		state.delete(`m.room.member:${sender}`);
		expect(invitedVerificationRequest(message, state, recipient)).toBeUndefined();
	});

	it.each(['join', 'invite', 'knock'])('rejects a third active party (%s)', (membership) => {
		const state = invitedRoom();
		state.set(`m.room.member:${other}`, event('m.room.member', { membership }, other));
		expect(invitedVerificationRequest(message, state, recipient)).toBeUndefined();
	});

	it.each(['leave', 'ban'])('ignores inactive membership (%s)', (membership) => {
		const state = invitedRoom();
		state.set(`m.room.member:${other}`, event('m.room.member', { membership }, other));
		expect(invitedVerificationRequest(message, state, recipient)).toBe(invite.eventId);
	});

	it('only accepts an addressed timeline SAS request, not state, other controls or ordinary messages', () => {
		const state = invitedRoom();
		const relation = { 'm.relates_to': { rel_type: 'm.reference', event_id: message.eventId } };
		for (const invalid of [
			event('m.room.message', request, ''),
			event('m.key.verification.request', request),
			event('m.key.verification.done', relation),
			event('m.room.message', { ...request, msgtype: 'm.text' }),
			event('m.room.message', { ...request, to: other }),
			event('m.room.message', { ...request, methods: ['m.qr_code.scan.v1'] }),
			event('m.room.message', { ...request, transaction_id: 'device' }),
			event('m.room.message', { ...request, ...relation }),
		]) {
			expect(invitedVerificationRequest(invalid, state, recipient)).toBeUndefined();
		}
		expect(invitedVerificationRequest(event('m.room.message', { ...request, to: other }), state, other)).toBeUndefined();
	});

	it('keeps sender-supplied fallback and extra fields out of the sanitized request', () => {
		const content = { ...request, formatted_body: 'HTML' };
		expect(invitedVerificationRequest(event('m.room.message', content), invitedRoom(), recipient)).toBe(invite.eventId);
		expect(verificationControl('m.room.message', content, recipient)?.content).toEqual({ ...request, body: 'Key verification request' });
	});
});
