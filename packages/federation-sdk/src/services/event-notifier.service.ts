import { createLogger } from '@rocket.chat/federation-core';
import type { PduForType, PersistentEventBase, State, UserID } from '@rocket.chat/federation-room';
import { RoomState } from '@rocket.chat/federation-room';
import { singleton } from 'tsyringe';

import { E2EEService } from './e2ee.service';
import { EventEmitterService } from './event-emitter.service';
import { StateService } from './state.service';
import { findAllowedRedactionTarget, isNotifiableEdit } from '../utils/event-relations';

function isVerificationCandidate(event: PersistentEventBase) {
	if (event.type !== 'm.room.message') return event.type.startsWith('m.key.verification.');
	const { msgtype }: Record<string, unknown> = event.getContent();
	return typeof msgtype === 'string' && msgtype.startsWith('m.key.verification.');
}

@singleton()
export class EventNotifierService {
	private readonly logger = createLogger('EventNotifierService');

	constructor(
		private readonly eventEmitterService: EventEmitterService,
		private readonly stateService: StateService,
		private readonly e2ee: E2EEService,
	) {}

	private isNotifiableEncryptedRelation(event: PersistentEventBase) {
		if (event.event.unsigned?.redacted_because) return false;
		const content = event.getContent<PduForType<'m.room.encrypted'>['content']>();
		if (content['m.relates_to']?.rel_type === 'm.thread') return this.stateService.isValidEncryptedThread(event);
		return isNotifiableEdit(event, this.stateService);
	}

	async notify(event: PersistentEventBase, { sticky, state }: { sticky?: { expiresAt: number }; state?: State } = {}) {
		const { eventId, roomId } = event;

		this.logger.debug(`Notifying clients about event ${eventId}`);

		// In encrypted rooms even the clear verification request's fallback body is control data, not chat.
		if (isVerificationCandidate(event) && (await this.e2ee.notifyVerification(event, state))) {
			return;
		}

		switch (true) {
			case event.event.type === 'm.room.create':
				await this.eventEmitterService.emit('homeserver.matrix.room.create', {
					event_id: eventId,
					room_id: roomId,
					event: event.event,
				});
				break;
			case event.event.type === 'm.room.message':
				if (!(await isNotifiableEdit(event, this.stateService))) {
					this.logger.warn({ eventId, sender: event.event.sender }, 'ignoring invalid replacement event');
					return;
				}
				await this.eventEmitterService.emit('homeserver.matrix.message', {
					event_id: eventId,
					event: event.event,
				});
				break;
			case event.event.type === 'm.room.encryption':
				await this.eventEmitterService.emit('homeserver.matrix.encryption', {
					event_id: eventId,
					event: event.event,
				});
				break;
			case event.event.type === 'm.room.encrypted':
				if (!(await this.isNotifiableEncryptedRelation(event))) {
					this.logger.warn({ eventId, sender: event.event.sender }, 'ignoring invalid encrypted relation');
					return;
				}
				await this.eventEmitterService.emit('homeserver.matrix.encrypted', {
					event_id: eventId,
					event: event.event,
				});
				break;
			case event.event.type === 'm.reaction': {
				await this.eventEmitterService.emit('homeserver.matrix.reaction', {
					event_id: eventId,
					event: event.event,
				});
				break;
			}
			case event.event.type === 'm.room.redaction': {
				const redacts = await findAllowedRedactionTarget(event, this.stateService);
				if (!redacts) {
					this.logger.warn({ eventId, sender: event.event.sender }, 'ignoring unauthorized redaction');
					return;
				}

				const replacementOf = await this.stateService.getEncryptedReplacementTarget(redacts);
				await this.eventEmitterService.emit('homeserver.matrix.redaction', {
					event_id: eventId,
					event: event.event,
					redacts,
					...(replacementOf && { replacementOf }),
				});
				break;
			}
			case event.event.type === 'm.room.member': {
				await this.eventEmitterService.emit('homeserver.matrix.membership', {
					event_id: eventId,
					event: event.event,
				});
				break;
			}
			case event.event.type === 'm.room.name': {
				await this.eventEmitterService.emit('homeserver.matrix.room.name', {
					event_id: eventId,
					event: event.event,
				});
				break;
			}
			case event.event.type === 'm.room.topic': {
				await this.eventEmitterService.emit('homeserver.matrix.room.topic', {
					event_id: eventId,
					event: event.event,
				});
				break;
			}
			case event.event.type === 'm.room.server_acl': {
				await this.eventEmitterService.emit('homeserver.matrix.room.server_acl', {
					event_id: eventId,
					event: event.event,
				});
				break;
			}
			case event.event.type === 'm.room.power_levels': {
				await this.eventEmitterService.emit('homeserver.matrix.room.power_levels', {
					event_id: eventId,
					event: event.event,
				});
				const getRole = (powerLevel: number) => {
					if (powerLevel === 100) {
						return 'owner';
					}
					if (powerLevel === 50) {
						return 'moderator';
					}

					return 'user';
				};

				const plEvent = await this.stateService.getEvent(eventId);
				if (!plEvent) {
					throw new Error(`Power level event ${eventId} not found in db`);
				}

				// at this point we potentially have the new power level event
				const oldRoomState = new RoomState(await this.stateService.getStateBeforeEvent(plEvent));

				const oldPowerLevels = oldRoomState.powerLevels?.users;

				const changedUserPowers = event.event.content.users;

				if (!changedUserPowers) {
					this.logger.debug('No changed user powers, resetting all powers');
					// everyone set to "user" except for the owners
					const owners = oldRoomState.creators;
					if (!oldPowerLevels) {
						this.logger.debug('No current power levels, skipping');
						break;
					}

					for await (const userId of Object.keys(oldPowerLevels)) {
						if (owners.has(userId as UserID)) {
							continue;
						}

						this.logger.debug(`Resetting power level for ${userId} to user`);

						await this.eventEmitterService.emit('homeserver.matrix.room.role', {
							sender_id: event.event.sender,
							user_id: userId,
							room_id: roomId,
							role: 'user', // since new power level reset all powers
						});
					}
				} else {
					this.logger.debug('Changed user powers, emitting events');
					if (!oldPowerLevels) {
						this.logger.debug('No current power levels, setting new ones');
						// no existing, set the new ones
						for await (const [userId, power] of Object.entries(changedUserPowers)) {
							this.logger.debug(`Setting power level for ${userId} to ${power}`);
							await this.eventEmitterService.emit('homeserver.matrix.room.role', {
								sender_id: event.event.sender,
								user_id: userId,
								room_id: roomId,
								role: getRole(power),
							});
						}

						break;
					}
					// need to know what changed
					const usersInOldPowerLevelEvent = Object.keys(oldPowerLevels);
					const usersInNewPowerLevelEvent = Object.keys(changedUserPowers);

					const setOrUnsetPowerLevels = new Set(usersInNewPowerLevelEvent).difference(new Set(usersInOldPowerLevelEvent));

					this.logger.debug(
						{
							difference: Array.from(setOrUnsetPowerLevels),
						},
						'Strong difference in power levels',
					);

					// for the difference only new power level content matters
					for await (const userId of setOrUnsetPowerLevels) {
						const newPowerLevel = changedUserPowers[userId]; // if unset, it's 0, if set, it's the power level
						this.logger.debug(`Emitting event for ${userId} with new power level ${newPowerLevel ?? 0}`);
						await this.eventEmitterService.emit('homeserver.matrix.room.role', {
							sender_id: event.event.sender,
							user_id: userId,
							room_id: roomId,
							role: getRole(newPowerLevel),
						});
					}

					this.logger.debug('Emitting events for changed user powers');

					// now use the new content
					for await (const [userId, power] of Object.entries(changedUserPowers)) {
						if (
							power === oldPowerLevels[userId] || // no change
							setOrUnsetPowerLevels.has(userId) // already handled
						) {
							continue;
						}

						this.logger.debug(`Emitting event for ${userId} with power level ${power}`);

						await this.eventEmitterService.emit('homeserver.matrix.room.role', {
							sender_id: event.event.sender,
							user_id: userId,
							room_id: roomId,
							role: getRole(power),
						});
					}
				}

				break;
			}
			default:
				this.logger.debug(`No typed notification for event type ${event.event.type}`);
				break;
		}

		await this.eventEmitterService.emit('homeserver.matrix.event', {
			event_id: eventId,
			room_id: roomId,
			event: event.event,
			...(sticky && { sticky }),
		});
	}
}
