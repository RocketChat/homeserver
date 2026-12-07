import { describe, expect, it } from 'bun:test';

import type { FetchResponse } from '@rocket.chat/federation-core';
import type { UserID } from '@rocket.chat/federation-room';

import type { ConfigService } from './config.service';
import type { EventAuthorizationService } from './event-authorization.service';
import { FederationRequestError, type FederationRequestService } from './federation-request.service';
import { FederationValidationError, FederationValidationService } from './federation-validation.service';
import type { StateService } from './state.service';

const LOCAL = 'local.server.com';

type RemoteBehaviour = { reachable?: boolean; profileStatus?: number };

const makeService = (remotes: Record<string, RemoteBehaviour>) => {
	const calls: { domain: string; endpoint: string }[] = [];

	const federationRequestService = {
		async get(domain: string, endpoint: string) {
			calls.push({ domain, endpoint });
			const remote = remotes[domain] ?? { reachable: false };
			if (!remote.reachable) {
				throw new Error('ECONNREFUSED');
			}
			if (endpoint.includes('/query/profile') && remote.profileStatus && remote.profileStatus !== 200) {
				throw new FederationRequestError({ status: remote.profileStatus } as FetchResponse<unknown>, '{"errcode":"M_NOT_FOUND"}');
			}
			return {};
		},
	} as unknown as FederationRequestService;

	const configService = {
		serverName: LOCAL,
		getConfig: () => undefined,
	} as unknown as ConfigService;

	const service = new FederationValidationService(
		configService,
		federationRequestService,
		{} as StateService,
		{} as EventAuthorizationService,
	);

	return { service, calls };
};

const rejection = async (promise: Promise<unknown>) => {
	try {
		await promise;
	} catch (error) {
		return error as FederationValidationError;
	}
	throw new Error('expected a rejection');
};

describe('FederationValidationService.validateOutboundUsers', () => {
	it('accepts reachable remote users that exist and never queries local users', async () => {
		const { service, calls } = makeService({ 'remote.org': { reachable: true, profileStatus: 200 } });

		await service.validateOutboundUsers(['@bob:remote.org', `@alice:${LOCAL}`] as UserID[]);

		expect(calls.every(({ domain }) => domain === 'remote.org')).toBe(true);
	});

	it('checks each remote domain once however many of its users are given', async () => {
		const { service, calls } = makeService({ 'remote.org': { reachable: true, profileStatus: 200 } });

		await service.validateOutboundUsers(['@bob:remote.org', '@carol:remote.org'] as UserID[]);

		const versionChecks = calls.filter(({ endpoint }) => !endpoint.includes('/query/profile'));
		expect(versionChecks).toHaveLength(1);
	});

	it('reports a user the remote server does not know as USER_NOT_FOUND, naming the user', async () => {
		const { service } = makeService({ 'remote.org': { reachable: true, profileStatus: 404 } });

		const error = await rejection(service.validateOutboundUsers(['@bobb:remote.org'] as UserID[]));

		expect(error).toBeInstanceOf(FederationValidationError);
		expect(error.code).toBe('USER_NOT_FOUND');
		expect(error.details.userId).toBe('@bobb:remote.org' as UserID);
	});

	it('reports a profile lookup that fails for another reason as CONNECTION_FAILED', async () => {
		const { service } = makeService({ 'remote.org': { reachable: true, profileStatus: 502 } });

		const error = await rejection(service.validateOutboundUsers(['@bob:remote.org'] as UserID[]));

		expect(error.code).toBe('CONNECTION_FAILED');
		expect(error.details.userId).toBe('@bob:remote.org' as UserID);
	});

	it('reports an unreachable domain as CONNECTION_FAILED, naming the domain, without querying its users', async () => {
		const { service, calls } = makeService({});

		const error = await rejection(service.validateOutboundUsers(['@user:invalid-domain.xyz'] as UserID[]));

		expect(error.code).toBe('CONNECTION_FAILED');
		expect(error.details.domain).toBe('invalid-domain.xyz');
		expect(calls.some(({ endpoint }) => endpoint.includes('/query/profile'))).toBe(false);
	});

	it('reports the first failing member in the given order', async () => {
		const { service } = makeService({
			'a.org': { reachable: true, profileStatus: 404 },
			'b.org': { reachable: true, profileStatus: 404 },
		});

		const error = await rejection(service.validateOutboundUsers(['@x:b.org', '@y:a.org'] as UserID[]));

		expect(error.details.userId).toBe('@x:b.org' as UserID);
	});

	it('accepts a list with only local users without any request', async () => {
		const { service, calls } = makeService({});

		await service.validateOutboundUsers([`@alice:${LOCAL}`] as UserID[]);

		expect(calls).toHaveLength(0);
	});
});
