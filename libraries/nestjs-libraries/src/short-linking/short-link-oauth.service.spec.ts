import { describe, it, expect, vi, beforeEach } from 'vitest';

const redisStore = new Map<string, string>();
vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: {
    get: vi.fn(async (key: string) => redisStore.get(key) ?? null),
    set: vi.fn(async (key: string, value: string) => {
      redisStore.set(key, value);
      return 'OK';
    }),
    del: vi.fn(async (key: string) => {
      redisStore.delete(key);
      return 1;
    }),
  },
}));

// The callback validates the redirect against FRONTEND_URL / the allowlist at
// module load; this spec is about fingerprints, so accept the test redirect.
vi.mock('@postmill-ai/nestjs-libraries/security/return-url.validator', () => ({
  isAllowedReturnUrl: () => true,
}));

import { ShortLinkOAuthService } from './short-link-oauth.service';
import { OrgShortLinkSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/short-links/org-shortlink-settings.service';
import { OrgShortLinkSettingsRepository } from '@postmill-ai/nestjs-libraries/database/prisma/short-links/org-shortlink-settings.repository';
import { EncryptionService } from '@postmill-ai/nestjs-libraries/encryption/encryption.service';
import { ProviderResolutionService } from '@postmill-ai/nestjs-libraries/providers/provider-resolution.service';
import { ProviderKernel } from '@postmill-ai/provider-kernel';
import type { ShortLinkAdapter } from '@postmill-ai/nestjs-libraries/short-linking/short-link.interface';
import { shortLinkAccountFingerprint } from '@postmill-ai/nestjs-libraries/utils/account-fingerprint';

const ORG = 'org-1';
const IDENTIFIER = 'bitly';
const REDIRECT_URI = 'https://app.example.com/settings/shortlinks';
const CREDENTIALS = { accessToken: 'new-token', groupGuid: 'group-1' };

const adapter: ShortLinkAdapter = {
  identifier: IDENTIFIER,
  name: 'Bitly',
  authType: 'oauth2',
  capabilities: {
    create: true,
    expand: true,
    statistics: true,
    bulkStatistics: true,
    customDomain: true,
  },
  credentialFields: [
    { key: 'accessToken', label: 'Access Token', type: 'password', required: true },
  ],
  resolveDomain: () => 'bit.ly',
  validateCredentials: vi.fn().mockResolvedValue({ ok: true }),
  createShortLink: vi.fn().mockResolvedValue({ shortUrl: 'https://bit.ly/abc' }),
  oauth: {
    authorizeUrl: vi.fn().mockReturnValue('https://bit.ly/oauth'),
    exchangeCode: vi.fn().mockResolvedValue(CREDENTIALS),
  },
};

function storedConfig(overrides?: Record<string, unknown>) {
  return {
    id: 'cfg-1',
    organizationId: ORG,
    identifier: IDENTIFIER,
    name: 'Bitly',
    credentials: `encrypted:${JSON.stringify({ accessToken: 'old-token' })}`,
    customDomain: 'go.acme.com',
    extraConfig: null,
    enabled: true,
    isActive: true,
    version: 'v1',
    accountFingerprint: 'old-fingerprint',
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

describe('ShortLinkOAuthService', () => {
  let settings: OrgShortLinkSettingsService;
  let oauth: ShortLinkOAuthService;
  let repository: any;
  let encryption: any;
  let resolution: any;
  let kernel: any;

  const stageState = (state = 'state-1') => {
    redisStore.set(
      `shortlink:oauth:${ORG}:${state}`,
      JSON.stringify({
        codeVerifier: 'verifier',
        redirectUri: REDIRECT_URI,
        identifier: IDENTIFIER,
      }),
    );
    return state;
  };

  beforeEach(() => {
    redisStore.clear();
    vi.clearAllMocks();
    (adapter.oauth!.exchangeCode as any).mockResolvedValue(CREDENTIALS);

    repository = {
      getByOrg: vi.fn().mockResolvedValue([]),
      getByIdentifier: vi.fn().mockResolvedValue(null),
      getActiveByIdentifier: vi.fn().mockResolvedValue(null),
      getById: vi.fn().mockResolvedValue(null),
      getActive: vi.fn().mockResolvedValue(null),
      upsert: vi.fn().mockResolvedValue({}),
      updateById: vi.fn().mockResolvedValue({}),
      setActive: vi.fn().mockResolvedValue({}),
    };

    encryption = {
      encrypt: vi.fn((value: string) => `encrypted:${value}`),
      decrypt: vi.fn((value: string) => {
        if (typeof value !== 'string' || !value.startsWith('encrypted:')) {
          throw new Error('Not encrypted');
        }
        return value.slice('encrypted:'.length);
      }),
    };

    resolution = {
      resolveShortLink: vi.fn().mockReturnValue(adapter),
      latestActiveVersion: vi.fn().mockReturnValue('v1'),
      resolveWriteVersion: vi.fn((_domain: string, _provider: string, version?: string) => version ?? 'v1'),
      invalidate: vi.fn(),
    };

    kernel = { listManifests: vi.fn().mockReturnValue([]) };

    settings = new OrgShortLinkSettingsService(
      repository as OrgShortLinkSettingsRepository,
      encryption as EncryptionService,
      resolution as ProviderResolutionService,
      kernel as ProviderKernel,
    );
    oauth = new ShortLinkOAuthService(settings);
  });

  it('persists the same fingerprint on an OAuth reconnect as a manual save', async () => {
    const existing = storedConfig();
    repository.getActiveByIdentifier.mockResolvedValue(existing);
    repository.getByIdentifier.mockResolvedValue(existing);
    repository.getById.mockResolvedValue(existing);

    // Manual save (includes the custom domain).
    await settings.upsertConfig(ORG, IDENTIFIER, {
      credentials: CREDENTIALS,
      customDomain: 'go.acme.com',
    });
    const manualFingerprint = repository.updateById.mock.calls[0][2].accountFingerprint;

    // OAuth reconnect of the same config (only tokens change).
    repository.updateById.mockClear();
    const state = stageState();
    await oauth.oauthCallback(ORG, IDENTIFIER, 'code', state, REDIRECT_URI, 'v1');
    const oauthFingerprint = repository.updateById.mock.calls[0][2].accountFingerprint;

    expect(manualFingerprint).toBe(
      shortLinkAccountFingerprint(IDENTIFIER, CREDENTIALS, 'go.acme.com'),
    );
    expect(oauthFingerprint).toBe(manualFingerprint);
  });

  it('sets the fingerprint on a first-ever OAuth connect', async () => {
    const state = stageState();

    await oauth.oauthCallback(ORG, IDENTIFIER, 'code', state, REDIRECT_URI, 'v1');

    expect(repository.upsert).toHaveBeenCalledWith(
      ORG,
      IDENTIFIER,
      expect.objectContaining({
        enabled: true,
        credentials: expect.stringContaining('encrypted:'),
        accountFingerprint: shortLinkAccountFingerprint(IDENTIFIER, CREDENTIALS),
        version: 'v1',
      }),
    );
  });
});
