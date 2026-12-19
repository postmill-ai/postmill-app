import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { clearCredentials, getOrgCredential } from './credentials';

const mockOrgProviderConfigService = {
  getDecryptedConfigs: vi.fn(),
};
const mockIoRedis = vi.hoisted(() => ({} as {
  duplicate?: ReturnType<typeof vi.fn>;
  publish?: ReturnType<typeof vi.fn>;
}));

vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: mockIoRedis,
}));

vi.mock(
  '@postmill-ai/nestjs-libraries/database/prisma/provider-configs/org-provider-config.service',
  () => ({
    OrgProviderConfigService: vi.fn(() => mockOrgProviderConfigService),
  })
);

import { OrgProviderConfigManager } from './org-provider-config.manager';

// Mirrors DecryptedOrgProviderConfig after OrgProviderConfigService decryption —
// additionalConfig arrives as a plaintext JSON string (whole-blob decrypt).
function makeConfig(overrides: Record<string, any> = {}) {
  return {
    id: 'cfg-1',
    organizationId: 'org-1',
    identifier: 'facebook',
    name: 'Facebook App',
    version: 'v1',
    enabled: true,
    clientId: 'app-123',
    clientSecret: 'secret',
    additionalConfig: undefined,
    redirectUri: undefined,
    scopes: undefined,
    setupNotes: undefined,
    vpnSelection: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

describe('OrgProviderConfigManager', () => {
  let manager: OrgProviderConfigManager;

  beforeEach(() => {
    vi.clearAllMocks();
    clearCredentials();
    mockOrgProviderConfigService.getDecryptedConfigs.mockResolvedValue([]);
    manager = new OrgProviderConfigManager(mockOrgProviderConfigService as any);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete mockIoRedis.duplicate;
    delete mockIoRedis.publish;
  });

  describe('getClientInfo', () => {
    it('returns the classic client info shape when additionalConfig is absent', async () => {
      mockOrgProviderConfigService.getDecryptedConfigs.mockResolvedValue([
        makeConfig(),
      ]);

      const info = await manager.getClientInfo('org-1', 'facebook');
      expect(info).toEqual({
        client_id: 'app-123',
        client_secret: 'secret',
        instanceUrl: '',
      });
    });

    it('populates configId from additionalConfig.configId (FBfB)', async () => {
      mockOrgProviderConfigService.getDecryptedConfigs.mockResolvedValue([
        makeConfig({
          additionalConfig: JSON.stringify({ configId: 'fb-config-789' }),
        }),
      ]);

      const info = await manager.getClientInfo('org-1', 'facebook');
      expect(info).toEqual({
        client_id: 'app-123',
        client_secret: 'secret',
        instanceUrl: '',
        configId: 'fb-config-789',
      });
    });

    it('keeps botToken parsing working alongside configId', async () => {
      mockOrgProviderConfigService.getDecryptedConfigs.mockResolvedValue([
        makeConfig({
          identifier: 'discord',
          additionalConfig: JSON.stringify({
            botToken: 'bot-token-1',
            configId: 'fb-config-789',
          }),
        }),
      ]);

      const info = await manager.getClientInfo('org-1', 'discord');
      expect(info?.token).toBe('bot-token-1');
      expect(info?.configId).toBe('fb-config-789');
    });

    it('tolerates invalid additionalConfig JSON', async () => {
      mockOrgProviderConfigService.getDecryptedConfigs.mockResolvedValue([
        makeConfig({ additionalConfig: 'not-valid-json' }),
      ]);

      const info = await manager.getClientInfo('org-1', 'facebook');
      expect(info).toEqual({
        client_id: 'app-123',
        client_secret: 'secret',
        instanceUrl: '',
      });
    });

    it('returns undefined for a disabled config', async () => {
      mockOrgProviderConfigService.getDecryptedConfigs.mockResolvedValue([
        makeConfig({ enabled: false }),
      ]);

      expect(await manager.getClientInfo('org-1', 'facebook')).toBeUndefined();
    });

    it('resolves an id-only OAuth config stored in clientId without a clientSecret', async () => {
      mockOrgProviderConfigService.getDecryptedConfigs.mockResolvedValue([
        makeConfig({
          identifier: 'whop',
          clientId: 'app_whop_id',
          clientSecret: undefined,
        }),
      ]);

      const info = await manager.getClientInfo('org-1', 'whop');
      expect(info).toEqual({
        client_id: 'app_whop_id',
        client_secret: '',
        instanceUrl: '',
      });
    });

    it('still rejects a two-credential OAuth config missing clientSecret', async () => {
      mockOrgProviderConfigService.getDecryptedConfigs.mockResolvedValue([
        makeConfig({
          identifier: 'facebook',
          clientId: 'app-123',
          clientSecret: undefined,
        }),
      ]);

      expect(await manager.getClientInfo('org-1', 'facebook')).toBeUndefined();
    });

    it('rejects an id-only config missing clientId', async () => {
      mockOrgProviderConfigService.getDecryptedConfigs.mockResolvedValue([
        makeConfig({
          identifier: 'vk',
          clientId: undefined,
          clientSecret: 'orphan-secret',
        }),
      ]);

      expect(await manager.getClientInfo('org-1', 'vk')).toBeUndefined();
    });
  });

  describe('getClientInfoById', () => {
    it('populates configId for a named config (even when disabled)', async () => {
      mockOrgProviderConfigService.getDecryptedConfigs.mockResolvedValue([
        makeConfig({
          id: 'cfg-9',
          enabled: false,
          additionalConfig: JSON.stringify({ configId: 'fb-config-789' }),
        }),
      ]);

      const info = await manager.getClientInfoById('org-1', 'cfg-9');
      expect(info?.configId).toBe('fb-config-789');
      expect(info?.client_id).toBe('app-123');
    });

    it('returns the stored bot token as client_id for a token-only named config', async () => {
      mockOrgProviderConfigService.getDecryptedConfigs.mockResolvedValue([
        makeConfig({
          id: 'cfg-line',
          identifier: 'line',
          enabled: false,
          clientId: 'line-channel-access-token',
          clientSecret: undefined,
        }),
      ]);

      const info = await manager.getClientInfoById('org-1', 'cfg-line');
      expect(info).toEqual({
        client_id: 'line-channel-access-token',
        client_secret: '',
        instanceUrl: '',
      });
    });

    it('returns the stored Application ID as client_id for an id-only named config', async () => {
      mockOrgProviderConfigService.getDecryptedConfigs.mockResolvedValue([
        makeConfig({
          id: 'cfg-vk',
          identifier: 'vk',
          enabled: false,
          clientId: 'vk-app-id',
          clientSecret: undefined,
        }),
      ]);

      const info = await manager.getClientInfoById('org-1', 'cfg-vk');
      expect(info).toEqual({
        client_id: 'vk-app-id',
        client_secret: '',
        instanceUrl: '',
      });
    });

    it('still rejects a two-credential OAuth named config missing clientSecret', async () => {
      mockOrgProviderConfigService.getDecryptedConfigs.mockResolvedValue([
        makeConfig({
          id: 'cfg-9',
          clientId: 'app-123',
          clientSecret: undefined,
        }),
      ]);

      expect(await manager.getClientInfoById('org-1', 'cfg-9')).toBeUndefined();
    });

    it('returns the named Discord bot token, not the org primary config token', async () => {
      mockOrgProviderConfigService.getDecryptedConfigs.mockResolvedValue([
        makeConfig({
          id: 'cfg-primary',
          identifier: 'discord',
          name: 'Primary Bot',
          additionalConfig: JSON.stringify({ botToken: 'primary-bot-token' }),
        }),
        makeConfig({
          id: 'cfg-second',
          identifier: 'discord',
          name: 'Second Bot',
          additionalConfig: JSON.stringify({ botToken: 'second-bot-token' }),
        }),
      ]);

      const primary = await manager.getClientInfo('org-1', 'discord');
      const second = await manager.getClientInfoById('org-1', 'cfg-second');

      expect(primary?.token).toBe('primary-bot-token');
      expect(second?.token).toBe('second-bot-token');
    });
  });

  describe('getOrgCredential cache population', () => {
    const ENV_KEYS = ['DISCORD_CLIENT_ID', 'DISCORD_CLIENT_SECRET', 'DISCORD_BOT_TOKEN'];
    const savedEnv: Record<string, string | undefined> = {};

    beforeEach(() => {
      for (const k of ENV_KEYS) {
        savedEnv[k] = process.env[k];
        delete process.env[k];
      }
    });

    afterEach(() => {
      for (const k of ENV_KEYS) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
      }
    });

    it('maps additionalConfig.botToken into the credential cache', async () => {
      mockOrgProviderConfigService.getDecryptedConfigs.mockResolvedValue([
        makeConfig({
          identifier: 'discord',
          additionalConfig: JSON.stringify({ botToken: 'org-bot-token' }),
        }),
      ]);

      await manager.ensureFresh('org-1');

      expect(getOrgCredential('org-1', 'discord', 'token')).toBe('org-bot-token');
    });

    it('fills the credential cache from the platform env app when the org has no config', async () => {
      process.env.DISCORD_CLIENT_ID = 'env-id';
      process.env.DISCORD_CLIENT_SECRET = 'env-secret';
      process.env.DISCORD_BOT_TOKEN = 'env-bot-token';

      await manager.ensureFresh('org-1');

      expect(getOrgCredential('org-1', 'discord', 'token')).toBe('env-bot-token');
      expect(getOrgCredential('org-1', 'discord', 'clientId')).toBe('env-id');
    });

    it('org config wins over the env app for the same identifier', async () => {
      process.env.DISCORD_CLIENT_ID = 'env-id';
      process.env.DISCORD_CLIENT_SECRET = 'env-secret';
      process.env.DISCORD_BOT_TOKEN = 'env-bot-token';
      mockOrgProviderConfigService.getDecryptedConfigs.mockResolvedValue([
        makeConfig({
          identifier: 'discord',
          additionalConfig: JSON.stringify({ botToken: 'org-bot-token' }),
        }),
      ]);

      await manager.ensureFresh('org-1');

      expect(getOrgCredential('org-1', 'discord', 'token')).toBe('org-bot-token');
    });

    it('does not populate env apps whose env vars are unset', async () => {
      await manager.ensureFresh('org-1');

      expect(getOrgCredential('org-1', 'discord', 'token')).toBeUndefined();
      expect(getOrgCredential('org-1', 'discord', 'clientId')).toBeUndefined();
    });
  });

  it('disconnects the duplicated connection when SUBSCRIBE is rejected', async () => {
    const subscriber = {
      on: vi.fn(),
      subscribe: vi.fn().mockRejectedValue(new Error('NOPERM')),
      disconnect: vi.fn(),
      unsubscribe: vi.fn().mockResolvedValue(1),
      quit: vi.fn().mockResolvedValue('OK'),
    };
    mockIoRedis.duplicate = vi.fn(() => subscriber);

    await manager.onModuleInit();

    await vi.waitFor(() => expect(subscriber.disconnect).toHaveBeenCalledTimes(1));

    await manager.onModuleDestroy();

    // The connection is already released; teardown must not try to quit it again.
    expect(subscriber.quit).not.toHaveBeenCalled();
  });

  it('returns the refreshed config when an invalidation lands mid-refresh', async () => {
    let resolveFirstRead: (configs: any[]) => void = () => {};
    const firstRead = new Promise<any[]>((resolve) => {
      resolveFirstRead = resolve;
    });
    let call = 0;
    mockOrgProviderConfigService.getDecryptedConfigs.mockImplementation(() => {
      call += 1;
      return call === 1
        ? firstRead
        : Promise.resolve([makeConfig({ enabled: true })]);
    });

    const read = manager.isEnabled('org-1', 'facebook');
    await vi.waitFor(() =>
      expect(mockOrgProviderConfigService.getDecryptedConfigs).toHaveBeenCalledTimes(1)
    );

    await manager.invalidateOrg('org-1');
    resolveFirstRead([makeConfig({ enabled: false })]);

    await expect(read).resolves.toBe(true);
    expect(await manager.getConfig('org-1', 'facebook')).toMatchObject({ enabled: true });
    expect(mockOrgProviderConfigService.getDecryptedConfigs).toHaveBeenCalledTimes(2);
  });

  it('re-reads on another manager after a write invalidates the shared channel', async () => {
    const messageHandlers = new Set<(channel: string, message: string) => void>();
    mockIoRedis.duplicate = vi.fn(() => ({
      on: vi.fn((event: string, handler: (channel: string, message: string) => void) => {
        if (event === 'message') messageHandlers.add(handler);
      }),
      subscribe: vi.fn().mockResolvedValue(1),
      unsubscribe: vi.fn().mockResolvedValue(1),
      quit: vi.fn().mockResolvedValue('OK'),
    }));
    mockIoRedis.publish = vi.fn(async (channel: string, message: string) => {
      for (const handler of messageHandlers) handler(channel, message);
      return messageHandlers.size;
    });

    let configs = [makeConfig({ enabled: false })];
    mockOrgProviderConfigService.getDecryptedConfigs.mockImplementation(
      async () => configs
    );
    const writer = new OrgProviderConfigManager(mockOrgProviderConfigService as any);
    const reader = new OrgProviderConfigManager(mockOrgProviderConfigService as any);

    try {
      await writer.onModuleInit();
      await reader.onModuleInit();

      expect(await reader.isEnabled('org-1', 'facebook')).toBe(false);
      expect(await reader.isEnabled('org-1', 'facebook')).toBe(false);
      expect(mockOrgProviderConfigService.getDecryptedConfigs).toHaveBeenCalledTimes(1);

      configs = [makeConfig({ enabled: true })];
      await writer.invalidateOrg('org-1');

      expect(await reader.isEnabled('org-1', 'facebook')).toBe(true);
      expect(mockOrgProviderConfigService.getDecryptedConfigs).toHaveBeenCalledTimes(2);
    } finally {
      await writer.onModuleDestroy();
      await reader.onModuleDestroy();
    }
  });
});
