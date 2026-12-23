import type { FetchResponse, MultipartResult, SigningKey } from '@rocket.chat/federation-core';
import {
	EncryptionValidAlgorithm,
	authorizationHeaders,
	computeAndMergeHash,
	createLogger,
	extractURIfromURL,
	fetch,
	signJson,
} from '@rocket.chat/federation-core';
import { singleton } from 'tsyringe';
import * as nacl from 'tweetnacl';

import { ConfigService } from './config.service';
import { getHomeserverFinalAddress } from '../server-discovery/discovery';

interface SignedRequest {
	encrypted?: boolean;
	beforeSend?: () => Promise<void>;
	signal?: AbortSignal;
	maxResponseBytes?: number;
	method: string;
	domain: string;
	uri: string;
	body?: Record<string, unknown>;
	signedBody?: Record<string, unknown>;
	queryString?: string;
}

type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';
export class FederationRequestError extends Error {
	constructor(readonly response: FetchResponse<unknown>, errorText: string) {
		let errorDetail = errorText;
		try {
			errorDetail = JSON.stringify(JSON.parse(errorText || ''));
		} catch {
			/* use raw text if parsing fails */
		}
		super(`Federation request failed: ${response.status} ${errorDetail}`);
	}
}

/** Delivery failures must not expose peer headers or error bodies. */
export class FederationTransactionError extends Error {
	constructor(readonly status: number | undefined) {
		super(`Federation transaction failed: ${status ?? 'no response'}`);
	}
}

export class SelfServerFetchError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'SelfServerFetchError';
	}
}

@singleton()
export class FederationRequestService {
	private readonly logger = createLogger('FederationRequestService');

	private deliveryPolicy?: (encrypted: boolean) => boolean;

	constructor(private readonly configService: ConfigService) {}

	setDeliveryPolicy(enabled: (encrypted: boolean) => boolean) {
		this.deliveryPolicy = enabled;
	}

	private checkDelivery(encrypted: boolean) {
		if (this.deliveryPolicy && !this.deliveryPolicy(encrypted)) throw new Error('Matrix delivery paused');
	}

	async makeSignedRequest<T>({
		encrypted = false,
		method,
		domain,
		uri,
		body,
		signedBody,
		queryString,
		maxResponseBytes,
		beforeSend,
		signal,
	}: SignedRequest): Promise<FetchResponse<T>> {
		this.checkDelivery(encrypted);
		const serverName = this.configService.getConfig('serverName');
		const signingKeyBase64 = await this.configService.getSigningKeyBase64();
		const signingKeyId = await this.configService.getSigningKeyId();
		const privateKeyBytes = Buffer.from(signingKeyBase64, 'base64');
		const keyPair = nacl.sign.keyPair.fromSecretKey(privateKeyBytes);

		const signingKey: SigningKey = {
			algorithm: EncryptionValidAlgorithm.ed25519,
			version: signingKeyId.split(':')[1] || '1',
			privateKey: keyPair.secretKey,
			publicKey: keyPair.publicKey,
			sign: async (data: Uint8Array) => nacl.sign.detached(data, keyPair.secretKey),
		};

		const [address, discoveryHeaders] = await getHomeserverFinalAddress(domain, this.logger);

		const url = new URL(`${address}${uri}`);
		if (queryString) {
			url.search = queryString;
		}

		this.logger.debug(`Making ${method} request to ${url.toString()}`);

		// if we got a body but not a signed body, sign the body
		if (body && !signedBody) {
			signedBody = await signJson(body.hashes ? body : computeAndMergeHash({ ...body, signatures: {} }), signingKey, serverName);
		}

		const auth = await authorizationHeaders(serverName, signingKey, domain, method, extractURIfromURL(url), signedBody);

		const headers = {
			Authorization: auth,
			...discoveryHeaders,
			...(signedBody && { 'Content-Type': 'application/json' }),
		};

		signal?.throwIfAborted();
		this.checkDelivery(encrypted);
		if (beforeSend) {
			await beforeSend();
			this.checkDelivery(encrypted);
		}
		signal?.throwIfAborted();
		const response = await fetch<T>(url, {
			...(signal && { signal }),
			...(maxResponseBytes !== undefined && { maxResponseBytes }),
			method,
			...(signedBody && { body: JSON.stringify(signedBody) }),
			headers,
		});

		if (!response.ok) {
			if (beforeSend) throw new FederationTransactionError(response.status);
			// A bounded directory lookup needs only the transport outcome, never the peer's error body.
			const errorText = signal ? '' : await response.text();
			const error = new FederationRequestError(response, errorText);
			this.logger.error({ msg: 'Federation request failed', method, status: response.status });

			throw error;
		}

		return response;
	}

	async request<T>(
		method: HttpMethod,
		targetServer: string,
		endpoint: string,
		body?: Record<string, unknown>,
		queryParams?: Record<string, string | string[]>,
		signedBody?: Record<string, unknown>,
		signal?: AbortSignal,
	) {
		let queryString = '';

		if (targetServer === this.configService.getConfig('serverName')) {
			throw new SelfServerFetchError('Cannot make federation request to self server');
		}

		if (queryParams) {
			const params = new URLSearchParams();
			for (const [key, value] of Object.entries(queryParams)) {
				if (Array.isArray(value)) {
					for (const v of value) {
						params.append(key, v);
					}
					continue;
				}
				params.append(key, value);
			}
			queryString = params.toString();
		}

		return (
			await this.makeSignedRequest<T>({
				method,
				domain: targetServer,
				uri: endpoint,
				body,
				signedBody,
				queryString,
				...(signal && { signal }),
			})
		).json();
	}

	async get<T>(targetServer: string, endpoint: string, queryParams?: Record<string, string | string[]>, signal?: AbortSignal): Promise<T> {
		return this.request<T>('GET', targetServer, endpoint, undefined, queryParams, undefined, signal);
	}

	// TODO convert to object params so body and signedBody can be mutually exclusive in the type system
	async put<T>(
		targetServer: string,
		endpoint: string,
		body?: Record<string, unknown>,
		queryParams?: Record<string, string>,
		signedBody?: Record<string, unknown>,
	): Promise<T> {
		return this.request<T>('PUT', targetServer, endpoint, body, queryParams, signedBody);
	}

	async post<T>(
		targetServer: string,
		endpoint: string,
		body?: Record<string, unknown>,
		queryParams?: Record<string, string>,
		signedBody?: Record<string, unknown>,
		signal?: AbortSignal,
	): Promise<T> {
		return this.request<T>('POST', targetServer, endpoint, body, queryParams, signedBody, signal);
	}

	async requestBinaryData(
		method: string,
		targetServer: string,
		endpoint: string,
		queryParams?: Record<string, string>,
		maxBytes?: number,
	): Promise<MultipartResult> {
		if (targetServer === this.configService.getConfig('serverName')) {
			throw new SelfServerFetchError('Cannot make federation request to self server');
		}
		const response = await this.makeSignedRequest({
			method,
			domain: targetServer,
			uri: endpoint,
			queryString: queryParams ? new URLSearchParams(queryParams).toString() : '',
			// Allow bounded multipart framing in addition to the file limit.
			...(maxBytes !== undefined && { maxResponseBytes: maxBytes + 65536 }),
		});

		return response.multipart(maxBytes);
	}
}
