import { describe, expect, it } from 'bun:test';

import { PduSchema } from './v3-11';

const base = {
	room_id: '!dm:hs1',
	sender: '@alice:hs1',
	depth: 4,
	origin_server_ts: 1733107418719,
	prev_events: [],
	auth_events: [],
	hashes: { sha256: 'hash' },
	signatures: {},
};

const algorithm = 'm.megolm.v1.aes-sha2';

describe('encrypted rooms', () => {
	it('preserves rotation settings on encryption state without requiring a message', () => {
		const content = { algorithm, rotation_period_ms: 604800000, rotation_period_msgs: 100 };
		const state = { ...base, type: 'm.room.encryption', state_key: '', content };
		expect(PduSchema.parse(state)).toEqual(state);
	});

	it('keeps unsupported encryption state visible so consumers cannot mistake it for cleartext', () => {
		const content = { algorithm: 'org.example.unrecognized' };
		expect(PduSchema.parse({ ...base, type: 'm.room.encryption', state_key: '', content }).content).toEqual(content);
	});

	it('still requires ciphertext on a timeline event and retains its session identifier', () => {
		const event = { ...base, type: 'm.room.encrypted', content: { algorithm, session_id: 'session' } };
		expect(PduSchema.safeParse(event).success).toBe(false);
		const content = { ...event.content, ciphertext: 'encrypted' };
		expect(PduSchema.parse({ ...event, content }).content).toEqual(content);
	});
});
