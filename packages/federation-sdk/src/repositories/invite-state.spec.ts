import { expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';

import type { EventStore } from '@rocket.chat/federation-core';
import type { RoomID, Pdu, EventID, StateID } from '@rocket.chat/federation-room';
import { MongoClient } from 'mongodb';

import { EventRepository } from './event.repository';

it.if(process.env.RUN_MONGO_TESTS)('resolves encryption before a stripped invite has been promoted into the graph', async () => {
	const client = new MongoClient(process.env.MONGO_URL ?? 'mongodb://127.0.0.1:27017', { maxPoolSize: 1 });
	const db = client.db(`encrypted_invite_${randomUUID()}`);
	try {
		const repo = new EventRepository(db.collection<EventStore>('events'));
		const room = '!private:hs1' as RoomID;
		const invite = {
			type: 'm.room.member',
			room_id: room,
			sender: '@alice:hs1',
			state_key: '@user:rc1',
			content: { membership: 'invite', is_direct: true },
			depth: 8,
			origin_server_ts: Date.now(),
			unsigned: {
				invite_room_state: [
					{ type: 'm.room.join_rules', state_key: '', content: { join_rule: 'invite' } },
					{ type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
				],
			},
		} as Pdu;
		const encryption = { type: 'm.room.encryption', room_id: room, content: { algorithm: 'm.megolm.v1.aes-sha2' }, depth: 6 } as Pdu;
		await repo.insertOutlierEvent(room, '$invite' as EventID, invite, 'hs1');
		expect(await repo.pendingInviteRecipients('@alice:hs1', ['@user:rc1', '@other:rc1'], [], [])).toEqual(['@user:rc1']);
		expect(await repo.pendingInviteRecipients('@other:hs1', ['@user:rc1'], [], [])).toEqual([]);
		await repo.insertOrUpdateEventWithStateId(room, '$encryption' as EventID, encryption, 'encrypted' as StateID);
		expect((await repo.findLatestEvents(room)).map((event) => event.stateId)).toEqual(['encrypted']);
		await repo.insertOrUpdateEventWithStateId(room, '$invite' as EventID, invite, 'invited' as StateID);
		await repo.updateNextEventReferences('$invite' as EventID, ['$encryption' as EventID]);
		expect(await repo.pendingInviteRecipients('@alice:hs1', ['@user:rc1'], [], [])).toEqual([]);
		expect(await repo.pendingInviteRecipients('@alice:hs1', ['@user:rc1'], [room], ['$invite' as EventID])).toEqual(['@user:rc1']);
		await repo.declineInvite('$invite' as EventID);
		expect(await repo.pendingInviteRecipients('@alice:hs1', ['@user:rc1'], [room], ['$invite' as EventID])).toEqual([]);
		expect((await repo.findLatestEvents(room)).map((event) => event.stateId)).toEqual(['invited']);
	} finally {
		await db.dropDatabase();
		await client.close();
	}
});
