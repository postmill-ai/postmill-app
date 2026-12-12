import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { AuthProviderManager } from './auth-provider.manager';

const ORIGINAL_ENV = { ...process.env };

// Every env var the getProviders env fallback can key on. Fallback tests must
// start from a clean slate so developer-machine / CI env cannot leak providers
// into the advertised list.
const PROVIDER_ENV_VARS = [
  'IS_GENERAL',
  'POSTMILL_GENERIC_OAUTH',
  'POSTMILL_OAUTH_CLIENT_ID',
  'POSTMILL_OAUTH_CLIENT_SECRET',
  'POSTMILL_OAUTH_AUTH_URL',
  'POSTMILL_OAUTH_TOKEN_URL',
  'POSTMILL_OAUTH_USERINFO_URL',
  'NEXT_PUBLIC_POSTMILL_OAUTH_DISPLAY_NAME',
  'YOUTUBE_CLIENT_ID',
  'YOUTUBE_CLIENT_SECRET',
  'GITHUB_CLIENT_ID',
  'GITHUB_CLIENT_SECRET',
  'NEYNAR_CLIENT_ID',
  'NEYNAR_SECRET_KEY',
  'STRIPE_PUBLISHABLE_KEY',
  'FACEBOOK_SSO_ENABLED',
  'FACEBOOK_APP_ID',
  'FACEBOOK_APP_SECRET',
  'X_SSO_ENABLED',
  'X_API_KEY',
  'X_API_SECRET',
  'X_CLIENT_ID',
  'X_CLIENT_SECRET',
  'LINKEDIN_SSO_ENABLED',
  'LINKEDIN_CLIENT_ID',
  'LINKEDIN_CLIENT_SECRET',
  'APPLE_SSO_ENABLED',
  'APPLE_CLIENT_ID',
  'APPLE_TEAM_ID',
  'APPLE_KEY_ID',
  'APPLE_PRIVATE_KEY',
];

function clearProviderEnv() {
  for (const key of PROVIDER_ENV_VARS) {
    delete process.env[key];
  }
}

function setGenericOauthEnv() {
  process.env.POSTMILL_OAUTH_CLIENT_ID = 'oidc-id';
  process.env.POSTMILL_OAUTH_CLIENT_SECRET = 'oidc-secret';
  process.env.POSTMILL_OAUTH_AUTH_URL = 'https://idp.example.com/authorize';
  process.env.POSTMILL_OAUTH_TOKEN_URL = 'https://idp.example.com/token';
  process.env.POSTMILL_OAUTH_USERINFO_URL = 'https://idp.example.com/userinfo';
}

function makeManager(overrides: {
  kernel?: Partial<{
    latestActive: (...args: any[]) => any;
    versions: (...args: any[]) => any;
    resolveForRead: (...args: any[]) => any;
  }>;
  repo?: Partial<{ list: (...args: any[]) => any }>;
  runtimeContext?: Partial<{ build: (...args: any[]) => any }>;
}) {
  const kernel = {
    latestActive: vi.fn().mockReturnValue(undefined),
    versions: vi.fn().mockReturnValue([]),
    resolveForRead: vi.fn().mockReturnValue({
      create: vi.fn().mockReturnValue({ mocked: 'provider' }),
    }),
    ...overrides.kernel,
  };

  const repo = {
    list: vi.fn().mockResolvedValue([]),
    ...overrides.repo,
  };

  const runtimeContext = {
    build: vi.fn().mockReturnValue({ mocked: 'ctx' }),
    ...overrides.runtimeContext,
  };

  const manager = new AuthProviderManager(
    kernel as any,
    runtimeContext as any,
    repo as any
  );

  return { manager, kernel, repo, runtimeContext };
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe('AuthProviderManager', () => {
  describe('getProviders', () => {
    it('overlays enabled DB providers onto the env list (LOCAL always present)', async () => {
      clearProviderEnv();
      const { manager, kernel, repo } = makeManager({
        repo: {
          list: vi.fn().mockResolvedValue([
            {
              provider: 'GOOGLE',
              enabled: true,
              displayName: 'Workspace SSO',
            },
            { provider: 'GITHUB', enabled: false, displayName: null },
            { provider: 'GENERIC', enabled: true, displayName: null },
          ]),
        },
        kernel: {
          latestActive: vi.fn().mockReturnValue({
            manifest: { version: 'v2', status: 'active' },
          }),
        },
      });

      const result = await manager.getProviders();

      expect(repo.list).toHaveBeenCalled();
      expect(result.providers).toEqual([
        { provider: 'LOCAL', displayName: 'Email', version: 'v2', status: 'active' },
        { provider: 'GOOGLE', displayName: 'Workspace SSO', version: 'v2', status: 'active' },
        { provider: 'GENERIC', displayName: 'OIDC', version: 'v2', status: 'active' },
      ]);
    });

    it('merges DB rows with env providers: DB wins per provider, env-only providers stay listed', async () => {
      clearProviderEnv();
      process.env.YOUTUBE_CLIENT_ID = 'yt-id';
      process.env.YOUTUBE_CLIENT_SECRET = 'yt-secret';
      process.env.FACEBOOK_SSO_ENABLED = 'true';
      process.env.FACEBOOK_APP_ID = 'fb-app-id';
      process.env.FACEBOOK_APP_SECRET = 'fb-app-secret';
      const { manager } = makeManager({
        repo: {
          list: vi.fn().mockResolvedValue([
            {
              provider: 'GOOGLE',
              enabled: true,
              displayName: 'Workspace SSO',
            },
            { provider: 'X', enabled: true, displayName: null },
          ]),
        },
      });

      const result = await manager.getProviders();

      expect(result.providers).toEqual([
        { provider: 'LOCAL', displayName: 'Email', version: 'v1', status: 'active' },
        // DB row wins over the env-derived GOOGLE entry (DB displayName preferred)
        { provider: 'GOOGLE', displayName: 'Workspace SSO', version: 'v1', status: 'active' },
        // env-only provider stays listed
        { provider: 'FACEBOOK', displayName: 'Facebook', version: 'v1', status: 'active' },
        // DB-only provider is appended
        { provider: 'X', displayName: 'X', version: 'v1', status: 'active' },
      ]);
    });

    it('falls back to LOCAL only when no DB config and no platform env credentials exist', async () => {
      clearProviderEnv();
      const { manager } = makeManager({});

      const result = await manager.getProviders();

      expect(result.providers).toEqual([
        { provider: 'LOCAL', displayName: 'Email', version: 'v1', status: 'active' },
      ]);
    });

    it('never keys on IS_GENERAL: the hosted flag without credentials still yields LOCAL only', async () => {
      clearProviderEnv();
      process.env.IS_GENERAL = 'true';
      const { manager } = makeManager({});

      const result = await manager.getProviders();

      expect(result.providers.map((p: any) => p.provider)).toEqual(['LOCAL']);
    });

    it('does not advertise GOOGLE when only YOUTUBE_CLIENT_ID is set without its secret (half-config)', async () => {
      clearProviderEnv();
      process.env.YOUTUBE_CLIENT_ID = 'yt-id';
      const { manager } = makeManager({});

      const result = await manager.getProviders();

      expect(result.providers.map((p: any) => p.provider)).toEqual(['LOCAL']);
    });

    it('advertises GOOGLE when both YOUTUBE_CLIENT_ID and YOUTUBE_CLIENT_SECRET are set', async () => {
      clearProviderEnv();
      process.env.YOUTUBE_CLIENT_ID = 'yt-id';
      process.env.YOUTUBE_CLIENT_SECRET = 'yt-secret';
      const { manager } = makeManager({});

      const result = await manager.getProviders();

      expect(result.providers.map((p: any) => p.provider)).toEqual([
        'LOCAL',
        'GOOGLE',
      ]);
    });

    it('advertises GITHUB when both GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET are set', async () => {
      clearProviderEnv();
      process.env.GITHUB_CLIENT_ID = 'gh-id';
      process.env.GITHUB_CLIENT_SECRET = 'gh-secret';
      const { manager } = makeManager({});

      const result = await manager.getProviders();

      expect(result.providers.map((p: any) => p.provider)).toEqual([
        'LOCAL',
        'GITHUB',
      ]);
    });

    it('does not advertise GITHUB when only GITHUB_CLIENT_ID is set without its secret (half-config)', async () => {
      clearProviderEnv();
      process.env.GITHUB_CLIENT_ID = 'gh-id';
      const { manager } = makeManager({});

      const result = await manager.getProviders();

      expect(result.providers.map((p: any) => p.provider)).toEqual(['LOCAL']);
    });

    it('does not advertise GENERIC when POSTMILL_GENERIC_OAUTH is the shipped string "false"', async () => {
      clearProviderEnv();
      // .env.example ships POSTMILL_GENERIC_OAUTH="false" — a truthy string
      // that must still disable OIDC, even with the POSTMILL_OAUTH_* set present.
      process.env.POSTMILL_GENERIC_OAUTH = 'false';
      setGenericOauthEnv();
      const { manager } = makeManager({});

      const result = await manager.getProviders();

      expect(result.providers.map((p: any) => p.provider)).toEqual(['LOCAL']);
    });

    it('does not advertise GENERIC when the toggle is "true" but the POSTMILL_OAUTH_* set is incomplete', async () => {
      clearProviderEnv();
      process.env.POSTMILL_GENERIC_OAUTH = 'true';
      process.env.POSTMILL_OAUTH_CLIENT_ID = 'oidc-id';
      // missing POSTMILL_OAUTH_CLIENT_SECRET / AUTH_URL / TOKEN_URL / USERINFO_URL
      const { manager } = makeManager({});

      const result = await manager.getProviders();

      expect(result.providers.map((p: any) => p.provider)).toEqual(['LOCAL']);
    });

    it('advertises GENERIC when the toggle is "true" and the full POSTMILL_OAUTH_* set is present', async () => {
      clearProviderEnv();
      process.env.POSTMILL_GENERIC_OAUTH = 'true';
      setGenericOauthEnv();
      const { manager } = makeManager({});

      const result = await manager.getProviders();

      expect(result.providers).toEqual([
        { provider: 'LOCAL', displayName: 'Email', version: 'v1', status: 'active' },
        { provider: 'GENERIC', displayName: 'OIDC', version: 'v1', status: 'active' },
      ]);
    });

    it('keeps the Farcaster/Wallet env gates (NEYNAR_CLIENT_ID + NEYNAR_SECRET_KEY / STRIPE_PUBLISHABLE_KEY)', async () => {
      clearProviderEnv();
      process.env.NEYNAR_CLIENT_ID = 'neynar-id';
      process.env.NEYNAR_SECRET_KEY = 'neynar-key';
      process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
      const { manager } = makeManager({});

      const result = await manager.getProviders();

      expect(result.providers.map((p: any) => p.provider)).toEqual([
        'LOCAL',
        'FARCASTER',
        'WALLET',
      ]);
    });

    it('does not advertise FARCASTER on the channel client id alone (no backend secret, KAN-1499)', async () => {
      clearProviderEnv();
      process.env.NEYNAR_CLIENT_ID = 'neynar-id';
      const { manager } = makeManager({});

      const result = await manager.getProviders();

      expect(result.providers.map((p: any) => p.provider)).toEqual(['LOCAL']);
    });

    it('does not advertise FARCASTER on the backend secret alone (no frontend client id, KAN-1499)', async () => {
      clearProviderEnv();
      process.env.NEYNAR_SECRET_KEY = 'neynar-key';
      const { manager } = makeManager({});

      const result = await manager.getProviders();

      expect(result.providers.map((p: any) => p.provider)).toEqual(['LOCAL']);
    });

    it('does not advertise FACEBOOK/X/LINKEDIN when the SSO flags are off, even with channel creds set', async () => {
      clearProviderEnv();
      process.env.FACEBOOK_APP_ID = 'fb-app-id';
      process.env.FACEBOOK_APP_SECRET = 'fb-app-secret';
      process.env.X_API_KEY = 'x-key';
      process.env.X_API_SECRET = 'x-secret';
      process.env.LINKEDIN_CLIENT_ID = 'li-id';
      process.env.LINKEDIN_CLIENT_SECRET = 'li-secret';
      const { manager } = makeManager({});

      const result = await manager.getProviders();

      expect(result.providers.map((p: any) => p.provider)).toEqual(['LOCAL']);
    });

    it('does not advertise X on the flag + OAuth 1.0a channel keys alone — login needs the OAuth 2.0 client pair', async () => {
      clearProviderEnv();
      process.env.X_SSO_ENABLED = 'true';
      process.env.X_API_KEY = 'x-key';
      process.env.X_API_SECRET = 'x-secret';
      const { manager } = makeManager({});

      const result = await manager.getProviders();

      expect(result.providers.map((p: any) => p.provider)).toEqual(['LOCAL']);
    });

    it('does not advertise FACEBOOK when the flag is on but the secret is missing (half-config)', async () => {
      clearProviderEnv();
      process.env.FACEBOOK_SSO_ENABLED = 'true';
      process.env.FACEBOOK_APP_ID = 'fb-app-id';
      const { manager } = makeManager({});

      const result = await manager.getProviders();

      expect(result.providers.map((p: any) => p.provider)).toEqual(['LOCAL']);
    });

    it('advertises FACEBOOK, X and LINKEDIN when each SSO flag is on and its channel creds are present', async () => {
      clearProviderEnv();
      process.env.FACEBOOK_SSO_ENABLED = 'true';
      process.env.FACEBOOK_APP_ID = 'fb-app-id';
      process.env.FACEBOOK_APP_SECRET = 'fb-app-secret';
      process.env.X_SSO_ENABLED = 'true';
      process.env.X_CLIENT_ID = 'x-oauth2-id';
      process.env.X_CLIENT_SECRET = 'x-oauth2-secret';
      process.env.LINKEDIN_SSO_ENABLED = 'true';
      process.env.LINKEDIN_CLIENT_ID = 'li-id';
      process.env.LINKEDIN_CLIENT_SECRET = 'li-secret';
      const { manager } = makeManager({});

      const result = await manager.getProviders();

      expect(result.providers.map((p: any) => p.provider)).toEqual([
        'LOCAL',
        'FACEBOOK',
        'X',
        'LINKEDIN',
      ]);
    });

    it('does not advertise APPLE when the SSO flag is off, even with all creds set', async () => {
      clearProviderEnv();
      process.env.APPLE_CLIENT_ID = 'ai.postmill.app.auth';
      process.env.APPLE_TEAM_ID = 'TEAMID1234';
      process.env.APPLE_KEY_ID = 'KEYID5678';
      process.env.APPLE_PRIVATE_KEY = 'cDx8LWtleS1iNjQ=';
      const { manager } = makeManager({});

      const result = await manager.getProviders();

      expect(result.providers.map((p: any) => p.provider)).toEqual(['LOCAL']);
    });

    it('does not advertise APPLE when the flag is on but the credential set is incomplete', async () => {
      clearProviderEnv();
      process.env.APPLE_SSO_ENABLED = 'true';
      process.env.APPLE_CLIENT_ID = 'ai.postmill.app.auth';
      process.env.APPLE_TEAM_ID = 'TEAMID1234';
      // missing APPLE_KEY_ID / APPLE_PRIVATE_KEY
      const { manager } = makeManager({});

      const result = await manager.getProviders();

      expect(result.providers.map((p: any) => p.provider)).toEqual(['LOCAL']);
    });

    it('advertises APPLE when the SSO flag is on and the full credential set is present', async () => {
      clearProviderEnv();
      process.env.APPLE_SSO_ENABLED = 'true';
      process.env.APPLE_CLIENT_ID = 'ai.postmill.app.auth';
      process.env.APPLE_TEAM_ID = 'TEAMID1234';
      process.env.APPLE_KEY_ID = 'KEYID5678';
      process.env.APPLE_PRIVATE_KEY = 'cDx8LWtleS1iNjQ=';
      const { manager } = makeManager({});

      const result = await manager.getProviders();

      expect(result.providers.map((p: any) => p.provider)).toEqual([
        'LOCAL',
        'APPLE',
      ]);
    });

    it('uses DEFAULT_VERSION/active when the kernel has no manifest for a provider', async () => {
      clearProviderEnv();
      process.env.GITHUB_CLIENT_ID = 'gh-id';
      process.env.GITHUB_CLIENT_SECRET = 'gh-secret';
      const { manager } = makeManager({
        kernel: {
          latestActive: vi.fn().mockReturnValue(undefined),
          versions: vi.fn().mockReturnValue([]),
        },
      });

      const result = await manager.getProviders();

      expect(result.providers).toEqual([
        { provider: 'LOCAL', displayName: 'Email', version: 'v1', status: 'active' },
        { provider: 'GITHUB', displayName: 'GitHub', version: 'v1', status: 'active' },
      ]);
    });
  });

  describe('isConfigured', () => {
    it('always treats LOCAL as configured', async () => {
      clearProviderEnv();
      const { manager, repo } = makeManager({});

      await expect(manager.isConfigured('LOCAL')).resolves.toBe(true);
      expect(repo.list).not.toHaveBeenCalled();
    });

    it('refuses a provider with no env credentials and no enabled DB config (KAN-1332)', async () => {
      clearProviderEnv();
      const { manager } = makeManager({});

      await expect(manager.isConfigured('FARCASTER')).resolves.toBe(false);
      await expect(manager.isConfigured('WALLET')).resolves.toBe(false);
      await expect(manager.isConfigured('GITHUB')).resolves.toBe(false);
    });

    it('accepts a provider whose env credential gate is satisfied', async () => {
      clearProviderEnv();
      process.env.GITHUB_CLIENT_ID = 'gh-id';
      process.env.GITHUB_CLIENT_SECRET = 'gh-secret';
      const { manager } = makeManager({});

      await expect(manager.isConfigured('GITHUB')).resolves.toBe(true);
    });

    it('admits FARCASTER only when both Neynar credentials are present (KAN-1499)', async () => {
      clearProviderEnv();
      process.env.NEYNAR_CLIENT_ID = 'neynar-id';
      const clientIdOnly = makeManager({});
      await expect(clientIdOnly.manager.isConfigured('FARCASTER')).resolves.toBe(
        false
      );

      process.env.NEYNAR_SECRET_KEY = 'neynar-key';
      const both = makeManager({});
      await expect(both.manager.isConfigured('FARCASTER')).resolves.toBe(true);
    });

    it('accepts a provider with an enabled DB config, even without env credentials', async () => {
      clearProviderEnv();
      const { manager } = makeManager({
        repo: {
          list: vi.fn().mockResolvedValue([
            { provider: 'FARCASTER', enabled: true },
            { provider: 'GITHUB', enabled: false },
          ]),
        },
      });

      await expect(manager.isConfigured('FARCASTER')).resolves.toBe(true);
      await expect(manager.isConfigured('GITHUB')).resolves.toBe(false);
      await expect(manager.isConfigured('undefined-provider')).resolves.toBe(false);
    });
  });

  describe('getProvider', () => {
    it('resolves the kernel module, normalises the id to lowercase, and forwards repo + redis', () => {
      const { manager, kernel, runtimeContext, repo } = makeManager({});

      const provider = manager.getProvider('GITHUB');

      expect(kernel.resolveForRead).toHaveBeenCalledWith('auth', 'github', 'v1');
      expect(runtimeContext.build).toHaveBeenCalledWith({
        extras: { authProviderRepo: repo, redis: expect.anything() },
      });
      expect(provider).toEqual({ mocked: 'provider' });
    });

    it('respects an explicit version', () => {
      const { manager, kernel } = makeManager({});

      manager.getProvider('GOOGLE', 'v2');

      expect(kernel.resolveForRead).toHaveBeenCalledWith('auth', 'google', 'v2');
    });
  });
});
