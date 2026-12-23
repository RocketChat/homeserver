import { createHash } from 'node:crypto';

import { BSON, type Db } from 'mongodb';

const format = 1;
const marker = 'matrix_delivery_format';
const lanes = 'matrix_federation_destinations';
const protectedCollections = [
	marker,
	lanes,
	'matrix_federation_transactions',
	'matrix_device_lists',
	'matrix_device_keys',
	'matrix_device_mailboxes',
	'matrix_device_inbox',
	'matrix_control_inbox',
	'matrix_control_sequences',
	'matrix_recovery',
	'matrix_backup_sessions',
];
const options = { readPreference: 'primary', readConcern: { level: 'majority' }, writeConcern: { w: 'majority' } } as const;
type Fence = { _id: string; format: number; binding: string; checkpoint?: string };
type Approval = { target?: string; witness?: string; legacyWitness?: string };

/** Only calculate a checkpoint on a fenced database, never on a running sender. */
export async function deliveryWitness(db: Db) {
	const hash = createHash('sha256');
	const names = await db.listCollections({ name: /^matrix_/ }, { nameOnly: true }).toArray();
	/* eslint-disable no-await-in-loop -- The witness must hash each collection in order, indexes before documents. */
	for (const name of names.map(({ name }) => name).sort()) {
		const collection = db.collection(name, options);
		const indexes = await collection.indexes();
		hash.update(
			JSON.stringify([
				name,
				indexes
					.sort((a, b) => String(a.name).localeCompare(String(b.name), 'en'))
					.map(({ name, key, unique, sparse, expireAfterSeconds, partialFilterExpression }) => ({
						name,
						key,
						unique,
						sparse,
						expireAfterSeconds,
						partialFilterExpression,
					})),
			]),
		);
		for await (const document of collection.find({}, { sort: { _id: 1 } })) {
			hash.update(BSON.EJSON.stringify(document, { relaxed: true })).update('\n');
		}
	}
	/* eslint-enable no-await-in-loop */
	return hash.digest('hex');
}

/** Mongo preserves collection UUIDs across elections, but not a logical dump and restore. */
async function databaseBinding(db: Db, bootstrap: boolean) {
	const list = () => db.listCollections({ name: { $in: protectedCollections } }, { nameOnly: false }).toArray();
	let collections = await list();
	if (collections.length < protectedCollections.length && bootstrap) {
		for (const name of protectedCollections) {
			if (collections.some((entry) => entry.name === name)) continue;
			// eslint-disable-next-line no-await-in-loop -- Stop bootstrap at the first failed collection creation.
			await db.createCollection(name, options);
		}
		collections = await list();
	}
	if (collections.length !== protectedCollections.length) throw new Error('Incomplete Matrix restore');
	const ids = collections
		.map(({ name, info }) => {
			if (!info?.uuid) throw new Error('Incomplete Matrix restore');
			return `${name}:${info.uuid.toString('hex')}`;
		})
		.sort();
	return createHash('sha256')
		.update(JSON.stringify([db.databaseName, ids]))
		.digest('hex');
}

/** Run before registering repositories, callbacks or workers, including after a rollback. */
export async function assertDeliveryStartup(
	db: Db,
	{
		target = process.env.FEDERATION_RESTORE_TARGET,
		witness = process.env.FEDERATION_RESTORE_WITNESS,
		legacyWitness = process.env.FEDERATION_LEGACY_WITNESS,
	}: Approval = {},
) {
	const restoring = target !== undefined || witness !== undefined;
	if (restoring && (legacyWitness !== undefined || target !== db.databaseName || !/^[a-f0-9]{64}$/.test(witness ?? ''))) {
		throw new Error('Invalid Matrix restore target or missing witness');
	}
	const fences = db.collection<Fence>(marker, options);
	const _id = 'delivery';
	let fence = await fences.findOne({ _id });
	if (!fence) {
		if (restoring) throw new Error('Cannot restore unmarked Matrix state');
		if (legacyWitness !== undefined) {
			if (legacyWitness !== (await deliveryWitness(db))) throw new Error('Matrix legacy witness mismatch');
		} else {
			const existing = await db.listCollections({ name: /^matrix_/ }, { nameOnly: true }).toArray();
			/* eslint-disable no-await-in-loop -- Recheck the fence at the first nonempty collection and stop scanning. */
			for (const { name } of existing) {
				if (!(await db.collection(name, options).findOne({}, { projection: { _id: 1 } }))) continue;
				// A parallel first boot can complete while this worker checks for legacy data.
				fence = await fences.findOne({ _id });
				if (!fence) throw new Error('Cannot start with unmarked Matrix state');
				break;
			}
			/* eslint-enable no-await-in-loop */
		}
	}
	if (fence && fence.format !== format) throw new Error('Incompatible Matrix delivery format');
	const binding = await databaseBinding(db, !fence);
	if (!fence) {
		fence = await fences.findOneAndUpdate({ _id }, { $setOnInsert: { binding, format } }, { upsert: true, returnDocument: 'after' });
		if (!fence || fence.format !== format) throw new Error('Incompatible Matrix delivery format');
	}
	if (fence.binding !== binding || (restoring && fence.checkpoint !== witness)) {
		if (!restoring) throw new Error('Unapproved Matrix restore');
		if ((await deliveryWitness(db)) !== witness) throw new Error('Matrix restore checkpoint mismatch');
		const approved = await fences.updateOne({ _id, format, binding: fence.binding }, { $set: { binding, checkpoint: witness } });
		if (!approved.matchedCount) throw new Error('Matrix restore changed during approval');
	}
	const destinations = db.collection(lanes, options);
	if (
		await destinations.findOne(
			{
				$or: [
					{ blocked: { $exists: true, $nin: ['requires-client-retry', 'authorization-revoked', 'cancellation-refused'] } },
					{
						$expr: {
							$or: [
								{ $not: [{ $isNumber: '$head' }] },
								{ $not: [{ $isNumber: '$tail' }] },
								{ $lt: ['$head', 0] },
								{ $gt: ['$head', '$tail'] },
							],
						},
					},
				],
			},
			{ projection: { _id: 1 } },
		)
	)
		throw new Error('Incompatible Matrix delivery queue');
	await destinations.createIndex({ origin: 1, destination: 1 });
}
