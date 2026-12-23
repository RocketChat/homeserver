import type { EventStagingStore } from '@rocket.chat/federation-core';
import type { EventStore } from '@rocket.chat/federation-room';
import type { Collection } from 'mongodb';
import { container } from 'tsyringe';

import { StagingAreaListener } from './listeners/staging-area.listener';
import { assertDeliveryStartup } from './repositories/delivery-startup.repository';
import { DeliveryStatsRepository } from './repositories/delivery-stats.repository';
import { E2EERepository } from './repositories/e2ee.repository';
import type { Key } from './repositories/key.repository';
import type { Lock } from './repositories/lock.repository';
import type { Room } from './repositories/room.repository';
import type { Server } from './repositories/server.repository';
import type { StateGraphStore } from './repositories/state-graph.repository';
import { TransactionRepository } from './repositories/transaction.repository';
import type { Upload } from './repositories/upload.repository';
import { DatabaseConnectionService } from './services/database-connection.service';
import { E2EEService } from './services/e2ee.service';
import { FederationSenderService } from './services/federation-sender.service';
// import { EventService } from './services/event.service';

export async function init({
	dbConfig,
}: {
	dbConfig: {
		uri: string;
		poolSize: number;
	};
}) {
	const dbConnection = new DatabaseConnectionService(dbConfig);
	const db = await dbConnection.getDb();
	try {
		await assertDeliveryStartup(db);
	} catch (error) {
		await dbConnection.disconnect();
		throw error;
	}

	container.registerInstance(DeliveryStatsRepository, new DeliveryStatsRepository(db));

	container.registerInstance(E2EERepository, new E2EERepository(db));
	container.registerInstance(TransactionRepository, new TransactionRepository(db));

	container.register<Collection<EventStore>>('EventCollection', {
		useValue: db.collection<EventStore>('rocketchat_federation_events'),
	});

	container.register<Collection<EventStagingStore>>('EventStagingCollection', {
		useValue: db.collection<EventStagingStore>('rocketchat_federation_events_staging'),
	});

	container.register<Collection<Key>>('KeyCollection', {
		useValue: db.collection<Key>('rocketchat_federation_keys'),
	});

	container.register<Collection<Lock>>('LockCollection', {
		useValue: db.collection<Lock>('rocketchat_federation_locks'),
	});

	container.register<Collection<Room>>('RoomCollection', {
		useValue: db.collection<Room>('rocketchat_federation_rooms'),
	});

	container.register<Collection<Server>>('ServerCollection', {
		useValue: db.collection<Server>('rocketchat_federation_servers'),
	});

	container.register<Collection<Upload>>('UploadCollection', {
		useValue: db.collection<Upload>('rocketchat_uploads'),
	});

	container.register<Collection<StateGraphStore>>('StateGraphCollection', {
		useValue: db.collection<StateGraphStore>('rocketchat_federation_state_graphs'),
	});
	// this is required to initialize the listener and register the queue handler
	container.resolve(StagingAreaListener);
	void container.resolve(E2EEService).start();
	void container.resolve(FederationSenderService).start();

	// once the db is initialized we look for old staged events and try to process them
	// setTimeout(async () => {
	// 	const eventService = container.resolve(EventService);
	// 	await eventService.processOldStagedEvents();
	// }, 5000);
}
