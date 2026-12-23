import type { KeyGrant } from './repositories/transaction.repository';

type Empty = Record<string, never>;
type Operation<Body, Result = Empty> = { body: Body; result: Result };
type ByDevice<T> = Record<string, Record<string, T>>;
type Signatures = Record<string, Record<string, string>>;
type Signed = { signatures: Signatures };
type DeviceKeys = {
	user_id: string;
	device_id: string;
	keys: Record<string, string>;
	algorithms?: string[];
	signatures?: Signatures;
	unsigned?: { device_display_name?: string };
	dehydrated?: boolean;
};
type SigningKey<Usage extends 'master' | 'self_signing' | 'user_signing'> = {
	user_id: string;
	usage: [Usage];
	keys: Record<string, string>;
	signatures?: Signatures;
};
type SigningChain = {
	master_key: SigningKey<'master'> & Signed;
	self_signing_key: SigningKey<'self_signing'> & Signed;
	user_signing_key?: SigningKey<'user_signing'> & Signed;
};
type Directory = {
	device_keys: ByDevice<DeviceKeys>;
	master_keys: Record<string, SigningKey<'master'>>;
	self_signing_keys: Record<string, SigningKey<'self_signing'> & Signed>;
	user_signing_keys?: Record<string, SigningKey<'user_signing'> & Signed>;
};
type DeviceList = {
	userId: string;
	currentDeviceId: string;
	primaryDeviceId?: string;
	devices: { deviceId: string; displayName?: string; fingerprint: string; status: 'active' | 'pending' }[];
	keys: Directory;
	notificationPending: boolean;
	recoveryEnabled: boolean;
	backupVersion?: string;
};
type Key = { key: string; signatures?: Signatures; fallback?: true };
type Upload = {
	device_keys?: DeviceKeys & { dehydrated?: false };
	initial_device_display_name?: string;
	one_time_keys?: Record<string, Key>;
	fallback_keys?: Record<string, Key & { fallback: true }>;
};
type DeviceSignatures = ByDevice<DeviceKeys & Signed>;
type Accepted = { failures: Empty };
type QueryResult = Accepted & Pick<Directory, 'device_keys'> & Partial<Omit<Directory, 'device_keys'>>;

type Olm = {
	algorithm: 'm.olm.v1.curve25519-aes-sha2';
	sender_key: string;
	ciphertext: Record<string, { type: 0 | 1; body: string }>;
};
type RoomOlm = Olm & { 'org.matrix.msgid'?: string };
type Session = { algorithm: 'm.megolm.v1.aes-sha2'; room_id: string; session_id: string; sender_key: string };
type Withheld = Session & {
	from_device?: string;
	code: 'm.blacklisted' | 'm.unverified' | 'm.unauthorised' | 'm.unavailable';
};
type EncryptedEvent = { type: 'm.room.encrypted'; sender: string; content: RoomOlm };
type Sync = {
	next_batch: string;
	tracked_users: string[];
	limited: boolean;
	to_device: { events: (EncryptedEvent | { type: 'm.room_key.withheld'; sender: string; content: Withheld; received_at: number })[] };
	device_lists: { changed: string[]; left: string[] };
	device_one_time_keys_count: Record<string, number>;
	device_unused_fallback_key_types: string[];
};

type Flow = { transaction_id: string };
type Start = Flow & { from_device: string };
type RequestId = { requesting_device_id: string; request_id: string };
type Request<T> = RequestId & ({ action: 'request_cancellation' } | ({ action: 'request' } & T));
type Secret = 'm.cross_signing.master' | 'm.cross_signing.self_signing' | 'm.cross_signing.user_signing' | 'm.megolm_backup.v1';
type Control = {
	'm.room.encrypted': Olm;
	'm.secret.request': Request<{ name: Secret }>;
	'm.room_key_request': Request<{ body: Session }>;
	'm.key.verification.request': Start & { methods: string[]; timestamp: number };
	'm.key.verification.ready': Start & { methods: string[] };
	'm.key.verification.start': Start &
		(
			| { method: 'm.reciprocate.v1'; secret: string }
			| {
					method: 'm.sas.v1';
					key_agreement_protocols: string[];
					hashes: string[];
					message_authentication_codes: string[];
					short_authentication_string: string[];
			  }
		);
	'm.key.verification.accept': Flow & {
		method?: 'm.sas.v1';
		key_agreement_protocol: string;
		hash: string;
		message_authentication_code: string;
		short_authentication_string: string[];
		commitment: string;
	};
	'm.key.verification.key': Flow & { key: string };
	'm.key.verification.mac': Flow & { keys: string; mac: Record<string, string> };
	'm.key.verification.done': Flow;
	'm.key.verification.cancel': Flow & { code: string; reason: string };
};
type ControlSend = { [K in keyof Control]: { type: K; txnId: string; messages: ByDevice<Control[K]> } }[keyof Control];
type ControlEvent = { [K in keyof Control]: { type: K; sender: string; content: Control[K] } }[keyof Control];

type DehydratedDevice = {
	device_id: string;
	device_data: { algorithm: 'org.matrix.msc3814.v2'; nonce: string; device_pickle: string };
};
type DehydratedUpload = DehydratedDevice & {
	backup_version: string;
	previous_device_id: string | null;
	next_batch?: string;
	initial_device_display_name?: string;
	device_keys: DeviceKeys & Signed & { dehydrated: true; algorithms: ['m.olm.v1.curve25519-aes-sha2', 'm.megolm.v1.aes-sha2'] };
	one_time_keys: Record<string, { key: string } & Signed>;
	fallback_keys: Record<string, { key: string; fallback: true } & Signed>;
};
type Version = { version: string };
type Receipt = { count: number; etag: string };
type Sealed = { encrypted: Record<string, { iv: string; ciphertext: string; mac: string }> };
type Recovery = {
	accountData: Record<Secret, Sealed> & {
		'm.secret_storage.default_key': { key: string };
		[key: `m.secret_storage.key.${string}`]: { algorithm: 'm.secret_storage.v1.aes-hmac-sha2'; iv: string; mac: string };
		'org.matrix.msc3814'?: Sealed;
	};
	backup: Version & {
		algorithm: 'm.megolm_backup.v1.curve25519-aes-sha2';
		auth_data: { public_key: string } & Signed;
	};
};
type BackupSession = {
	first_message_index: number;
	forwarded_count: number;
	is_verified: boolean;
	session_data: { ciphertext: string; ephemeral: string; mac: string; proof: { iv: string; ciphertext: string } };
};
type Rooms = Record<string, { sessions: Record<string, BackupSession> }>;
type Backup = Operation<Version & { rooms: Rooms }, Receipt>;
type Restore = Version & { after?: string };
type Sessions = { rooms: Rooms; earlier?: Rooms };
type Page = Sessions & { next?: string };

/** Wire objects exchanged by the authenticated device client, before host-specific routing. */
export type MatrixOperations = {
	upload: Operation<Upload, { one_time_key_counts: Record<string, number> }>;
	devices: Operation<Empty, DeviceList>;
	renameDevice: Operation<{ deviceId: string; displayName: string }>;
	revoke: Operation<{ deviceId: string }>;
	signing: Operation<SigningChain>;
	signatures: Operation<DeviceSignatures | { signing: Required<SigningChain>; signatures: DeviceSignatures }, Accepted>;
	recover: Operation<DeviceSignatures, Accepted>;
	resetIdentity: Operation<{ previousMaster: string; signing: Required<SigningChain>; signatures: DeviceSignatures }>;
	sync: Operation<{ since?: string }, Sync>;
	query: Operation<{ device_keys: Record<string, string[]>; timeout?: number; token?: string }, QueryResult>;
	claim: Operation<
		{ one_time_keys: ByDevice<'signed_curve25519'>; timeout?: number },
		Accepted & { one_time_keys: ByDevice<Record<string, Key>> }
	>;
	send: Operation<{ type: 'm.room.encrypted'; txnId: string; revision: string; audience?: string; messages: ByDevice<RoomOlm> }>;
	controlSend: Operation<ControlSend>;
	controlSync: Operation<{ peer: string }, { events: ControlEvent[]; ids: string[] }>;
	controlAck: Operation<{ ids: string[] }>;
	trustQuery: Operation<{ peer: string }, Omit<QueryResult, 'user_signing_keys'>>;
	trustSign: Operation<{ signatures: ByDevice<SigningKey<'master'> & Signed> }, Accepted>;
	getDehydratedDevice: Operation<Empty, DehydratedDevice | { device_id?: never; device_data?: never }>;
	dehydratedEvents: Operation<{ device_id: string; next_batch?: string }, { events: EncryptedEvent[]; next_batch: string }>;
	putDehydratedDevice: Operation<DehydratedUpload, { device_id: string }>;
	setupRecovery: Operation<Recovery>;
	getRecovery: Operation<Empty, Recovery | { accountData?: never; backup?: never }>;
	backupKeys: Backup;
	restoreKeys: Operation<Restore, Page>;
	restoreSession: Operation<Version & { roomId: string; sessionId: string }, Sessions>;
	backupStatus: Operation<Version, Version & Receipt & { digest: string }>;
	beginRotation: Operation<Recovery & { previousVersion: string; previousEtag: string }, Version>;
	stageKeys: Backup;
	readStage: Operation<Restore, Page & Receipt>;
	commitRotation: Operation<Version & Receipt & { dehydrated_device?: DehydratedUpload }, Version>;
	cancelRotation: Operation<Version>;
};

/** A dynamic operation must travel with the body selected by that same operation. */
export type MatrixOperationArgs<Op extends keyof MatrixOperations = keyof MatrixOperations> = {
	[K in Op]: [
		op: K,
		body: MatrixOperations[K]['body'],
		peers: string[],
		authorizeDelivery?: () => Promise<void>,
		binding?: Pick<KeyGrant, 'uid' | 'rid'>,
	];
}[Op];
