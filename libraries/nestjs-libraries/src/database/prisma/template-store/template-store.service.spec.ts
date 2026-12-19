import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  redis: {
    data: new Map<string, string>(),
    set: vi.fn(async (key: string, value: string, ...args: (string | number)[]) => {
      if (args.includes('NX') && mocks.redis.data.has(key)) return null;
      mocks.redis.data.set(key, value);
      return 'OK';
    }),
    getdel: vi.fn(async (key: string) => {
      const value = mocks.redis.data.get(key) || null;
      mocks.redis.data.delete(key);
      return value;
    }),
    get: vi.fn(async (key: string) => mocks.redis.data.get(key) || null),
    del: vi.fn(async (key: string) => { mocks.redis.data.delete(key); return 1; }),
    eval: vi.fn(async (_script: string, _numKeys: number, key: string, token: string) => {
      if (mocks.redis.data.get(key) !== token) return 0;
      mocks.redis.data.delete(key);
      return 1;
    }),
  },
}));

vi.mock('@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch', () => ({
  safeFetch: mocks.fetch,
}));
vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: mocks.redis,
}));

import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import { TemplateStoreService, TEMPLATE_STORE_ORG_MISMATCH_DESCRIPTION, TEMPLATE_STORE_PAIRING_SCOPES, TEMPLATE_STORE_REGISTRATION_SCOPES } from './template-store.service';

const org = { id: 'org-1', name: 'Acme Studio' } as any;
const user = { id: 'user-1' } as any;
const registration = {
  id: 'registration-1',
  storeOrigin: 'https://templates.postmill.ai',
  issuer: 'https://templates.postmill.ai/api',
  apiBase: 'https://templates.postmill.ai/api/v1',
  authorizationEndpoint: 'https://templates.postmill.ai/oauth/authorize',
  tokenEndpoint: 'https://templates.postmill.ai/api/oauth/token',
  revocationEndpoint: 'https://templates.postmill.ai/api/oauth/revoke',
  registrationEndpoint: 'https://templates.postmill.ai/api/oauth/register',
  clientId: 'ptc_client',
  clientSecretEnc: 'v2:client-secret',
  registrationTokenEnc: 'v2:registration-token',
  registrationClientUri: 'https://templates.postmill.ai/api/oauth/register/ptc_client',
  redirectUri: 'https://app.example.com/settings/templates/callback',
  scopes: TEMPLATE_STORE_REGISTRATION_SCOPES.join(' '),
  softwareVersion: '1.6.0',
};
const pairing = {
  organizationId: org.id,
  storeOrigin: 'https://templates.postmill.ai',
  storeAccountId: 'store-org-1',
  storeAccountName: 'Acme Store',
  scopes: 'profile:read templates:publish',
  accessTokenEnc: 'v2:access',
  refreshTokenEnc: 'v2:refresh',
  accessTokenExpiresAt: new Date(Date.now() + 3600_000),
  rotationVersion: 2,
  needsRepair: false,
  repairReason: null,
  createdAt: new Date('2026-01-01'),
};

const response = (body: unknown, ok = true, status = ok ? 200 : 400) => ({
  ok,
  status,
  json: vi.fn(async () => body),
});

function makeService() {
  const repository = {
    findRegistration: vi.fn(async () => registration),
    createRegistration: vi.fn(async () => registration),
    updateRegistration: vi.fn(async () => registration),
    findPairing: vi.fn(async () => pairing),
    upsertPairing: vi.fn(async () => pairing),
    rotateTokens: vi.fn(async () => ({ count: 1 })),
    markRepair: vi.fn(async () => ({ count: 1 })),
    deletePairing: vi.fn(async () => ({ count: 1 })),
  };
  const encryption = {
    encrypt: vi.fn((value: string) => `v2:${value}`),
    decrypt: vi.fn((value: string) => value.replace(/^v2:/, '')),
  };
  const federation = { trustedRedirectUris: vi.fn(() => ['https://templates.postmill.ai/auth/callback/postmill']) };
  const service = new TemplateStoreService(repository as any, encryption as any, federation as any);
  return { service, repository, encryption, federation };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.fetch.mockReset();
  mocks.redis.data.clear();
  process.env.FRONTEND_URL = 'https://app.example.com';
  process.env.NEXT_PUBLIC_VERSION = '1.6.0';
  process.env.REDIS_URL = 'redis://localhost:6379';
  delete process.env.TEMPLATE_STORE_URL;
  vi.spyOn(AuthService, 'fixedEncryption').mockImplementation((value) => `v2:${value}`);
  vi.spyOn(AuthService, 'fixedDecryption').mockImplementation((value) => value.replace(/^v2:/, ''));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('TemplateStoreService pairing', () => {
  it('registers all seven scopes but asks consent for only profile and publish, with explicit org identity', async () => {
    const { service, repository } = makeService();
    repository.findRegistration
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValue(registration);
    mocks.fetch
      .mockResolvedValueOnce(response({
        issuer: registration.issuer,
        authorization_endpoint: registration.authorizationEndpoint,
        token_endpoint: registration.tokenEndpoint,
        revocation_endpoint: registration.revocationEndpoint,
        registration_endpoint: registration.registrationEndpoint,
      }))
      .mockResolvedValueOnce(response({ resource: registration.apiBase }))
      .mockResolvedValueOnce(response({
        client_id: registration.clientId,
        client_secret: 'client-secret',
        registration_access_token: 'registration-token',
        registration_client_uri: registration.registrationClientUri,
      }));

    const started = await service.start(org, user);
    const registerCall = mocks.fetch.mock.calls[2];
    const metadata = JSON.parse(registerCall[1].body);

    expect(metadata.scope.split(' ')).toEqual(TEMPLATE_STORE_REGISTRATION_SCOPES);
    expect(repository.createRegistration).toHaveBeenCalledWith(expect.objectContaining({
      scopes: TEMPLATE_STORE_REGISTRATION_SCOPES.join(' '),
      clientSecretEnc: 'v2:client-secret',
      registrationTokenEnc: 'v2:registration-token',
    }));
    const url = new URL(started.url);
    expect(url.searchParams.get('scope')).toBe(TEMPLATE_STORE_PAIRING_SCOPES.join(' '));
    expect(url.searchParams.get('org_id')).toBe(org.id);
    expect(url.searchParams.get('org_name')).toBe(org.name);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  });

  it('omits the optional client URI for a loopback install and scopes HTTP to the configured store', async () => {
    const { service, repository } = makeService();
    repository.findRegistration.mockResolvedValue(null);
    process.env.FRONTEND_URL = 'http://localhost:4300';
    process.env.TEMPLATE_STORE_URL = 'http://localhost:4200';
    mocks.fetch
      .mockResolvedValueOnce(response({
        issuer: registration.issuer,
        authorization_endpoint: registration.authorizationEndpoint,
        token_endpoint: registration.tokenEndpoint,
        revocation_endpoint: registration.revocationEndpoint,
        registration_endpoint: registration.registrationEndpoint,
      }))
      .mockResolvedValueOnce(response({ resource: registration.apiBase }))
      .mockResolvedValueOnce(response({
        client_id: registration.clientId,
        client_secret: 'client-secret',
        registration_access_token: 'registration-token',
        registration_client_uri: registration.registrationClientUri,
      }));

    await (service as any).register('http://localhost:4200');
    const metadata = JSON.parse(mocks.fetch.mock.calls[2][1].body);
    expect(metadata.client_uri).toBeUndefined();
    for (const call of mocks.fetch.mock.calls) expect(call[1].allowLoopbackHttp).toBe(true);
  });

  it('does not enable loopback HTTP for the public store', async () => {
    const { service } = makeService();
    mocks.fetch.mockResolvedValue(response({ terms: [] }));

    await service.request(org.id, '/templates/terms');

    expect(mocks.fetch).toHaveBeenCalledWith(
      'https://templates.postmill.ai/api/v1/templates/terms',
      expect.objectContaining({ allowLoopbackHttp: false })
    );
  });

  it('makes concurrent first registration single-winner in one process', async () => {
    const { service, repository } = makeService();
    repository.findRegistration.mockResolvedValue(null);
    mocks.fetch
      .mockResolvedValueOnce(response({
        issuer: registration.issuer,
        authorization_endpoint: registration.authorizationEndpoint,
        token_endpoint: registration.tokenEndpoint,
        revocation_endpoint: registration.revocationEndpoint,
        registration_endpoint: registration.registrationEndpoint,
      }))
      .mockResolvedValueOnce(response({ resource: registration.apiBase }))
      .mockResolvedValueOnce(response({
        client_id: registration.clientId,
        client_secret: 'client-secret',
        registration_access_token: 'registration-token',
        registration_client_uri: registration.registrationClientUri,
      }));

    await Promise.all([service.start(org, user), service.start({ ...org, id: 'org-2' }, user)]);
    expect(repository.createRegistration).toHaveBeenCalledTimes(1);
    expect(mocks.fetch).toHaveBeenCalledTimes(3);
  });

  it('exchanges a one-time state, verifies /me, and persists only encrypted grant tokens', async () => {
    const { service, repository } = makeService();
    const started = await service.start(org, user);
    const state = new URL(started.url).searchParams.get('state')!;
    mocks.fetch
      .mockResolvedValueOnce(response({
        access_token: 'access-token',
        refresh_token: 'refresh-token',
        expires_in: 3600,
        scope: 'profile:read templates:publish',
      }))
      .mockResolvedValueOnce(response({
        id: 'store-org-1',
        name: 'Acme Store',
        pairing: { orgId: org.id },
      }));

    const completed = await service.complete(org, user, { state, code: 'code-1' });
    expect(completed.paired).toBe(true);
    expect(repository.upsertPairing).toHaveBeenCalledWith(expect.objectContaining({
      accessTokenEnc: 'v2:access-token',
      refreshTokenEnc: 'v2:refresh-token',
    }));
    await expect(service.complete(org, user, { state, code: 'code-1' })).rejects.toThrow('expired');
  });

  it('recognizes the current wrong-organization description and falls back to plain denial for other prose', async () => {
    const { service } = makeService();
    const attempt = async (description: string) => {
      const started = await service.start(org, user);
      return service.complete(org, user, {
        state: new URL(started.url).searchParams.get('state')!,
        error: 'access_denied',
        errorDescription: description,
      });
    };

    expect((await attempt(TEMPLATE_STORE_ORG_MISMATCH_DESCRIPTION)).reason).toBe('organization_mismatch');
    expect((await attempt('The user reworded this response')).reason).toBe('access_denied');
  });

  it('keeps OAuth return targets on the install origin', async () => {
    const { service } = makeService();
    for (const input of ['https://attacker.example/steal', '/.//evil.example.com/x', '/..//evil.example.com', '/media/designer?id=1#x']) {
      const started = await service.start(org, user, input);
      const state = new URL(started.url).searchParams.get('state')!;
      const stored = JSON.parse([...mocks.redis.data.entries()].find(([key]) => key.endsWith(state))![1]);
      expect(stored.returnTo).toBe(input === '/media/designer?id=1#x' ? input : '/settings/templates');
    }
  });

  it('does not expose encrypted pairing fields in status', async () => {
    const { service } = makeService();
    const status = await service.status(org);
    const serialized = JSON.stringify(status);
    expect(status.pairing?.accountName).toBe('Acme Store');
    expect(serialized).not.toContain('accessTokenEnc');
    expect(serialized).not.toContain('refreshTokenEnc');
    expect(serialized).not.toContain('v2:access');
  });

  it('releases a failed registration lock for an immediate retry', async () => {
    const { service, repository } = makeService();
    repository.findRegistration.mockResolvedValue(null);
    mocks.fetch.mockImplementation(async () => response({}, false, 502));

    await expect(service.start(org, user)).rejects.toThrow('discovery documents');
    await expect(service.start(org, user)).rejects.toThrow('discovery documents');
    expect(mocks.fetch).toHaveBeenCalledTimes(4);
  });

  it('does not report or send a pairing to a different store origin', async () => {
    const { service } = makeService();
    process.env.TEMPLATE_STORE_URL = 'https://other-store.example.com';
    expect((await service.status(org)).pairing).toBeNull();
    await expect(service.request(org.id, '/templates/terms')).rejects.toMatchObject({ response: { error: 'pairing_repair_required' } });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('refuses to send a request when the current pairing no longer matches the expected destination', async () => {
    const { service } = makeService();
    await expect(service.request(org.id, '/templates/terms', {}, {
      storeOrigin: pairing.storeOrigin,
      storeAccountId: 'different-account',
    })).rejects.toMatchObject({ response: { error: 'destination_mismatch' } });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('sends a request when the current pairing still matches the expected destination', async () => {
    const { service } = makeService();
    mocks.fetch.mockResolvedValue(response({ terms: [] }));

    const result = await service.request(org.id, '/templates/terms', {}, {
      storeOrigin: pairing.storeOrigin,
      storeAccountId: pairing.storeAccountId,
    });

    expect(result.status).toBe(200);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  it('rejects when a refreshed token comes from a different pairing row', async () => {
    const { service, repository } = makeService();
    repository.findPairing
      .mockResolvedValueOnce({ ...pairing, accessTokenExpiresAt: new Date(Date.now() + 10_000) })
      .mockResolvedValue({
        ...pairing,
        storeAccountId: 'other-account',
        accessTokenEnc: 'v2:other-access',
        rotationVersion: pairing.rotationVersion + 1,
      });

    await expect(service.request(org.id, '/templates/terms', {}, {
      storeOrigin: pairing.storeOrigin,
      storeAccountId: pairing.storeAccountId,
    })).rejects.toMatchObject({ response: { error: 'destination_mismatch' } });

    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it.each([
    [429, null],
    [502, 'refresh_unknown'],
    [503, 'refresh_unknown'],
  ])('classifies refresh HTTP %s without destroying a healthy grant', async (status, repair) => {
    const { service, repository } = makeService();
    repository.findPairing.mockResolvedValue({ ...pairing, accessTokenExpiresAt: new Date(Date.now() - 1000) });
    mocks.fetch.mockResolvedValue(response({ error: 'temporarily_unavailable' }, false, status));

    await expect(service.request(org.id, '/templates/terms')).rejects.toThrow();
    if (repair) expect(repository.markRepair).toHaveBeenCalledWith(org.id, repair);
    else expect(repository.markRepair).not.toHaveBeenCalled();
  });

  it('marks only a definitive invalid grant as invalid_grant', async () => {
    const { service, repository } = makeService();
    repository.findPairing.mockResolvedValue({ ...pairing, accessTokenExpiresAt: new Date(Date.now() - 1000) });
    mocks.fetch.mockResolvedValue(response({ error: 'invalid_grant' }, false, 400));

    await expect(service.request(org.id, '/templates/terms')).rejects.toMatchObject({ response: { error: 'pairing_repair_required' } });
    expect(repository.markRepair).toHaveBeenCalledWith(org.id, 'invalid_grant');
  });

  it('marks an unread refresh outcome as needing repair rather than retrying', async () => {
    const { service, repository } = makeService();
    repository.findPairing.mockResolvedValue({ ...pairing, accessTokenExpiresAt: new Date(Date.now() - 1000) });
    mocks.fetch.mockRejectedValue(new Error('connection reset'));

    await expect(service.request(org.id, '/templates/terms')).rejects.toThrow('unknown outcome');
    expect(repository.markRepair).toHaveBeenCalledWith(org.id, 'refresh_unknown');
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  it('uses a fresh healthy token persisted by another refresh worker', async () => {
    const { service, repository, encryption } = makeService();
    repository.findPairing
      .mockResolvedValueOnce({ ...pairing, accessTokenExpiresAt: new Date(Date.now() - 1000) })
      .mockResolvedValueOnce({
        ...pairing,
        accessTokenEnc: 'v2:winning-access',
        refreshTokenEnc: 'v2:winning-refresh',
        rotationVersion: pairing.rotationVersion + 1,
      });
    mocks.fetch.mockResolvedValue(response({ terms: [] }));

    const result = await service.request(org.id, '/templates/terms');

    expect(result.status).toBe(200);
    expect(encryption.decrypt).toHaveBeenCalledWith('v2:winning-access');
    expect(repository.rotateTokens).not.toHaveBeenCalled();
    expect(repository.markRepair).not.toHaveBeenCalled();
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.fetch).toHaveBeenCalledWith(
      'https://templates.postmill.ai/api/v1/templates/terms',
      expect.objectContaining({
        headers: expect.objectContaining({ authorization: 'Bearer winning-access' }),
      })
    );
  });

  it.each([
    ['expired', { accessTokenExpiresAt: new Date(Date.now() - 1000) }],
    ['marked for repair', { needsRepair: true, repairReason: 'refresh_race' }],
  ])('requires repair when the rotated pairing is %s', async (_state, changes) => {
    const { service, repository } = makeService();
    repository.findPairing
      .mockResolvedValueOnce({ ...pairing, accessTokenExpiresAt: new Date(Date.now() - 1000) })
      .mockResolvedValueOnce({
        ...pairing,
        ...changes,
        rotationVersion: pairing.rotationVersion + 1,
      });

    await expect(service.request(org.id, '/templates/terms')).rejects.toMatchObject({
      response: { error: 'pairing_repair_required' },
    });
    expect(repository.rotateTokens).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('persists a rotated refresh token with the expected version', async () => {
    const { service, repository } = makeService();
    repository.findPairing.mockResolvedValue({ ...pairing, accessTokenExpiresAt: new Date(Date.now() - 1000) });
    mocks.fetch.mockResolvedValue(response({
      access_token: 'new-access',
      refresh_token: 'new-refresh',
      expires_in: 3600,
      scope: pairing.scopes,
    }));
    const result = await service.request(org.id, '/templates/terms');

    expect(repository.rotateTokens).toHaveBeenCalledWith(expect.objectContaining({
      orgId: org.id,
      expectedVersion: pairing.rotationVersion,
      accessTokenEnc: 'v2:new-access',
      refreshTokenEnc: 'v2:new-refresh',
    }));
    expect(result.status).toBe(200);
  });
});
