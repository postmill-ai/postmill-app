import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BadRequestException } from '@nestjs/common';

const { redis } = vi.hoisted(() => ({
  redis: {
    set: vi.fn().mockResolvedValue('OK'),
    get: vi.fn(),
    del: vi.fn().mockResolvedValue(1),
  },
}));

vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: redis,
}));

vi.mock('@postmill-ai/nestjs-libraries/security/return-url.validator', () => ({
  isAllowedReturnUrl: () => true,
}));

import { ShortLinkOAuthService } from './short-link-oauth.service';
import { OrgShortLinkSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/short-links/org-shortlink-settings.service';

const redirectUri = 'https://app.example.com/settings?tab=shortlinks';

function setup() {
  const adapter = {
    oauth: {
      authorizeUrl: vi.fn(
        () => 'https://bitly.com/oauth/authorize?client_id=saved-client-id',
      ),
      exchangeCode: vi.fn().mockResolvedValue({ accessToken: 'token' }),
    },
  };
  const org = {
    requireAdapter: vi.fn(() => adapter),
    getPinnedVersion: vi.fn().mockResolvedValue('v1'),
    getConfigForProvider: vi.fn(),
    getExistingConfigId: vi.fn().mockResolvedValue(null),
    updateById: vi.fn(),
    upsert: vi.fn().mockResolvedValue({}),
    computeAccountFingerprint: vi.fn().mockReturnValue('fingerprint'),
  };
  const service = new ShortLinkOAuthService(
    org as unknown as OrgShortLinkSettingsService,
  );
  return { service, adapter, org };
}

describe('ShortLinkOAuthService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('getOAuthUrl', () => {
    it('rejects a provider that has no saved OAuth client settings', async () => {
      const { service, adapter, org } = setup();
      org.getConfigForProvider.mockResolvedValue({
        credentials: {},
        extraConfig: {},
      });

      await expect(service.getOAuthUrl('org-1', 'bitly', redirectUri)).rejects.toThrow(
        BadRequestException,
      );
      expect(adapter.oauth.authorizeUrl).not.toHaveBeenCalled();
      // No transient OAuth state should be minted for a URL we refuse to build.
      expect(redis.set).not.toHaveBeenCalled();
    });

    it('rejects when the saved client secret is missing', async () => {
      const { service, org } = setup();
      org.getConfigForProvider.mockResolvedValue({
        credentials: {},
        extraConfig: { clientId: 'saved-client-id' },
      });

      await expect(service.getOAuthUrl('org-1', 'bitly', redirectUri)).rejects.toThrow(
        /client secret/i,
      );
    });

    it('builds the authorize URL from the saved client settings', async () => {
      const { service, adapter, org } = setup();
      org.getConfigForProvider.mockResolvedValue({
        credentials: {},
        extraConfig: { clientId: 'saved-client-id', clientSecret: 'saved-secret' },
      });

      const result = await service.getOAuthUrl('org-1', 'bitly', redirectUri);

      expect(result.url).toContain('client_id=saved-client-id');
      expect(adapter.oauth.authorizeUrl).toHaveBeenCalledWith(
        {
          orgId: 'org-1',
          credentials: {},
          extraConfig: {
            clientId: 'saved-client-id',
            clientSecret: 'saved-secret',
          },
        },
        expect.any(String),
        redirectUri,
        expect.any(String),
      );
      expect(redis.set).toHaveBeenCalledWith(
        expect.stringContaining('shortlink:oauth:org-1:'),
        expect.any(String),
        'EX',
        600,
      );
    });
  });

  describe('oauthCallback', () => {
    it('refuses to exchange a code when the saved client settings are gone', async () => {
      const { service, adapter, org } = setup();
      redis.get.mockResolvedValue(
        JSON.stringify({
          codeVerifier: 'verifier',
          redirectUri,
          identifier: 'bitly',
        }),
      );
      org.getConfigForProvider.mockResolvedValue({
        credentials: {},
        extraConfig: {},
      });

      await expect(
        service.oauthCallback('org-1', 'bitly', 'code', 'state', redirectUri),
      ).rejects.toThrow(BadRequestException);
      expect(adapter.oauth.exchangeCode).not.toHaveBeenCalled();
    });
  });
});
