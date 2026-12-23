export type MatrixErrorCode =
	| 'M_INVALID_PARAM'
	| 'M_INVALID_REMOTE_RESPONSE'
	| 'M_FORBIDDEN'
	| 'M_INACTIVE_DEVICE'
	| 'M_STALE_REVISION'
	| 'M_INVALID_SENDER'
	| 'M_RECEIPT_CONFLICT'
	| 'M_TRANSACTION_CONFLICT'
	| 'M_TRANSACTION_CANCELLED';

// The caller and the federation adapter can load separate copies of the SDK.
const brand = Symbol.for('@rocket.chat/federation-sdk/MatrixError');

export class MatrixError extends Error {
	readonly [brand] = true;

	constructor(readonly code: MatrixErrorCode, message: string) {
		super(message);
	}
}

export function isMatrixError(error: unknown): error is MatrixError {
	return error instanceof Error && brand in error && error[brand] === true;
}
