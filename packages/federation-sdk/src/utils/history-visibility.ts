import { type State, extractDomainFromId } from '@rocket.chat/federation-room';

/** Timeline visibility for a server already authorized to access the room. */
export function canReadHistoryAtEvent(state: State, serverName: string): boolean {
	const visibility = state.get('m.room.history_visibility:')?.getContent().history_visibility ?? 'shared';
	if (visibility === 'shared' || visibility === 'world_readable') return true;

	for (const event of state.values()) {
		if (!event.isMembershipEvent() || !event.stateKey || extractDomainFromId(event.stateKey) !== serverName) continue;
		const membership = event.getMembership();
		if (membership === 'join' || (visibility === 'invited' && membership === 'invite')) return true;
	}
	return false;
}
