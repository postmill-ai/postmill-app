import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { OrgProviderConfigService } from './org-provider-config.service';

// F2(c): a channel credential create/rotate must emit a non-fatal `credential.rotated`
// audit event whose metadata carries ONLY the provider + config id — never the secret.
describe('OrgProviderConfigService audit (F2c)', () => {
  let record: ReturnType<typeof vi.fn>;
  let repository: any;
  let service: OrgProviderConfigService;
  let resolution: any;
  let telegramBotConflicts: any;

  beforeEach(() => {
    record = vi.fn().mockResolvedValue(undefined);
    repository = {
      create: vi.fn(),
      getById: vi.fn(),
      getByOrg: vi.fn(),
      updateById: vi.fn(),
    };
    const encryption = { encrypt: (v: string) => `enc:${v}`, decrypt: (v: string) => v } as any;
    const vpn = { listEnabledRegions: vi.fn().mockResolvedValue([]) } as any;
    resolution = {
      latestActiveVersion: vi.fn().mockReturnValue('v1'),
      // 1.1: write paths validate the version through this.
      resolveWriteVersion: vi.fn((_d: string, _p: string, v?: string) => v ?? 'v1'),
      // The direct-channel enable-guard escape reads the descriptor through this.
      resolveProvider: vi.fn().mockReturnValue(undefined),
      // 1.3a: cache invalidation on create/update/delete.
      invalidate: vi.fn(),
    } as any;
    telegramBotConflicts = {
      isTelegramChannelBotTokenUsedByComms: vi.fn().mockResolvedValue(false),
      isTelegramCommsBotTokenUsedByChannel: vi.fn().mockResolvedValue(false),
    };
    service = new OrgProviderConfigService(
      repository,
      encryption,
      vpn,
      resolution,
      { record } as any,
      telegramBotConflicts
    );
  });

  const baseRow = (over: Record<string, unknown> = {}) => ({
    id: 'cfg1',
    organizationId: 'o1',
    identifier: 'twitter',
    name: 'My Twitter App',
    version: 'v1',
    enabled: true,
    clientId: 'enc:cid',
    clientSecret: 'enc:csecret',
    additionalConfig: null,
    redirectUri: null,
    scopes: null,
    setupNotes: null,
    vpnSelection: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...over,
  });

  it('records credential.rotated on create with no secret in metadata', async () => {
    repository.create.mockResolvedValue(baseRow());

    await service.createConfig(
      'o1',
      {
        identifier: 'twitter',
        name: 'My Twitter App',
        enabled: true,
        clientId: 'super-secret-id',
        clientSecret: 'super-secret-value',
      },
      'u1'
    );

    expect(record).toHaveBeenCalledTimes(1);
    const arg = record.mock.calls[0][0];
    expect(arg.action).toBe('credential.rotated');
    expect(arg.orgId).toBe('o1');
    expect(arg.userId).toBe('u1');
    expect(arg.metadata).toEqual({ provider: 'twitter', configId: 'cfg1' });
    // The secret values must never appear anywhere in the audit payload.
    const serialized = JSON.stringify(arg);
    expect(serialized).not.toContain('super-secret-id');
    expect(serialized).not.toContain('super-secret-value');
    expect(serialized).not.toMatch(/secret|password/i);
  });

  it('records credential.rotated on update with only provider + config id', async () => {
    repository.getById.mockResolvedValue(baseRow());
    repository.updateById.mockResolvedValue(baseRow());

    await service.updateConfig(
      'o1',
      'cfg1',
      { clientSecret: 'rotated-secret' },
      'u1'
    );

    expect(record).toHaveBeenCalledTimes(1);
    const arg = record.mock.calls[0][0];
    expect(arg.action).toBe('credential.rotated');
    expect(arg.metadata).toEqual({ provider: 'twitter', configId: 'cfg1' });
    expect(JSON.stringify(arg)).not.toContain('rotated-secret');
  });

  it('is non-fatal when the audit write rejects', async () => {
    record.mockRejectedValue(new Error('audit down'));
    repository.create.mockResolvedValue(baseRow());

    await expect(
      service.createConfig(
        'o1',
        { identifier: 'twitter', name: 'App', enabled: false },
        'u1'
      )
    ).resolves.toBeDefined();
  });

  // 1.1: the pinned version is validated through resolveWriteVersion.
  it('validates the version through resolveWriteVersion on create', async () => {
    repository.create.mockResolvedValue(baseRow());
    await service.createConfig(
      'o1',
      { identifier: 'twitter', name: 'App', enabled: false, version: 'v2' },
      'u1'
    );
    // 1.4: create passes no `currentVersion` (a new pin), so the 4th arg is undefined.
    expect(resolution.resolveWriteVersion).toHaveBeenCalledWith('social', 'twitter', 'v2', undefined);
    expect(repository.create).toHaveBeenCalledWith(
      'o1',
      expect.objectContaining({ version: 'v2' })
    );
  });

  it('propagates a resolveWriteVersion rejection on create', async () => {
    resolution.resolveWriteVersion.mockImplementation(() => {
      throw new Error('version deprecated for write');
    });
    await expect(
      service.createConfig('o1', { identifier: 'twitter', name: 'App', enabled: false }, 'u1')
    ).rejects.toThrow('deprecated');
  });

  // 1.3a: kernel cache invalidation on create / update / delete.
  it('invalidates the resolution cache on create/update/delete', async () => {
    repository.create.mockResolvedValue(baseRow());
    await service.createConfig('o1', { identifier: 'twitter', name: 'App', enabled: false }, 'u1');
    expect(resolution.invalidate).toHaveBeenCalledWith('social', 'twitter', 'o1');

    resolution.invalidate.mockClear();
    repository.getById.mockResolvedValue(baseRow());
    repository.updateById.mockResolvedValue(baseRow());
    await service.updateConfig('o1', 'cfg1', { clientSecret: 'x' }, 'u1');
    expect(resolution.invalidate).toHaveBeenCalledWith('social', 'twitter', 'o1');

    resolution.invalidate.mockClear();
    repository.getById.mockResolvedValue(baseRow());
    repository.deleteById = vi.fn().mockResolvedValue(undefined);
    await service.deleteConfig('o1', 'cfg1', 'u1');
    expect(resolution.invalidate).toHaveBeenCalledWith('social', 'twitter', 'o1');
  });

  // 6.7: testConnection must not echo the decrypted OAuth clientId back.
  describe('testConnection (6.7 no clientId leak)', () => {
    it('returns only a boolean, never the decrypted clientId', async () => {
      repository.getById.mockResolvedValue(baseRow({ clientId: 'enc:super-secret-client-id' }));
      const result = await service.testConnection('o1', 'cfg1');
      expect(result).toEqual({ success: true });
      expect(result).not.toHaveProperty('authUrl');
      expect(JSON.stringify(result)).not.toContain('super-secret-client-id');
    });

    it('reports not-configured without a clientId', async () => {
      repository.getById.mockResolvedValue(baseRow({ clientId: null }));
      const result = await service.testConnection('o1', 'cfg1');
      expect(result).toEqual({ success: false, error: 'Client ID not configured' });
    });
  });

  describe('getDecryptedConfigs', () => {
    it('returns every org config with decrypted secrets and normalized fields', async () => {
      repository.getByOrg.mockResolvedValue([
        baseRow({
          id: 'cfg1',
          identifier: 'twitter',
          name: 'Twitter App',
          version: 'v2',
          enabled: true,
          clientId: 'client-id',
          clientSecret: 'client-secret',
          additionalConfig: '{"botToken":"token"}',
          redirectUri: 'https://example.com/cb',
          scopes: 'read,write',
          setupNotes: 'notes',
          vpnSelection: JSON.stringify({ enabled: true, identifier: 'nord', regionId: 'us' }),
        }),
        baseRow({
          id: 'cfg2',
          identifier: 'linkedin',
          name: 'LinkedIn App',
          version: null,
          enabled: false,
          clientId: null,
          clientSecret: null,
          additionalConfig: null,
          redirectUri: null,
          scopes: null,
          setupNotes: null,
          vpnSelection: null,
        }),
      ]);

      const result = await service.getDecryptedConfigs('o1');

      expect(repository.getByOrg).toHaveBeenCalledWith('o1');
      expect(result).toHaveLength(2);

      const [first, second] = result;
      expect(first.id).toBe('cfg1');
      expect(first.identifier).toBe('twitter');
      expect(first.version).toBe('v2');
      expect(first.enabled).toBe(true);
      expect(first.clientId).toBe('client-id');
      expect(first.clientSecret).toBe('client-secret');
      expect(first.additionalConfig).toBe('{"botToken":"token"}');
      expect(first.redirectUri).toBe('https://example.com/cb');
      expect(first.scopes).toBe('read,write');
      expect(first.setupNotes).toBe('notes');
      expect(first.vpnSelection).toEqual({ enabled: true, identifier: 'nord', regionId: 'us' });

      expect(second.id).toBe('cfg2');
      expect(second.version).toBe('v1');
      expect(second.enabled).toBe(false);
      expect(second.clientId).toBeUndefined();
      expect(second.clientSecret).toBeUndefined();
      expect(second.redirectUri).toBeUndefined();
      expect(second.scopes).toBeUndefined();
      expect(second.setupNotes).toBeUndefined();
      expect(second.vpnSelection).toBeNull();
    });
  });

  // A platform app in the deployment env supplies the OAuth credentials, so an
  // org config set may be enabled without its own keys — the enable guard must
  // consult the env mapping before rejecting.
  describe('platform-app enable guard', () => {
    const ENABLED_ERROR =
      'A provider must be configured with credentials before it can be enabled.';

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('rejects enabling without credentials when no platform app exists (create)', async () => {
      await expect(
        service.createConfig(
          'o1',
          { identifier: 'no-env-provider', name: 'App', enabled: true },
          'u1'
        )
      ).rejects.toThrow(ENABLED_ERROR);
      expect(repository.create).not.toHaveBeenCalled();
    });

    it('allows enabling without credentials when a platform app exists (create)', async () => {
      vi.stubEnv('X_API_KEY', 'env-key');
      vi.stubEnv('X_API_SECRET', 'env-secret');
      repository.create.mockResolvedValue(
        baseRow({ identifier: 'x', clientId: null, clientSecret: null })
      );

      await service.createConfig(
        'o1',
        { identifier: 'x', name: 'Platform X', enabled: true },
        'u1'
      );

      expect(repository.create).toHaveBeenCalledWith(
        'o1',
        expect.objectContaining({ identifier: 'x', enabled: true })
      );
    });

    it('rejects enabling a credential-less set when no platform app exists (update)', async () => {
      repository.getById.mockResolvedValue(
        baseRow({ identifier: 'no-env-provider', enabled: false, clientId: null, clientSecret: null })
      );
      await expect(
        service.updateConfig('o1', 'cfg1', { enabled: true }, 'u1')
      ).rejects.toThrow(ENABLED_ERROR);
      expect(repository.updateById).not.toHaveBeenCalled();
    });

    it('allows enabling a credential-less set when a platform app exists (update)', async () => {
      vi.stubEnv('X_API_KEY', 'env-key');
      vi.stubEnv('X_API_SECRET', 'env-secret');
      repository.getById.mockResolvedValue(
        baseRow({ identifier: 'x', enabled: false, clientId: null, clientSecret: null })
      );
      repository.updateById.mockResolvedValue(baseRow({ identifier: 'x' }));

      await service.updateConfig('o1', 'cfg1', { enabled: true }, 'u1');

      expect(repository.updateById).toHaveBeenCalledWith(
        'o1',
        'cfg1',
        expect.objectContaining({ enabled: true })
      );
    });

    // 'direct' channels (Bluesky & co.) have no developer app — the account
    // credentials live on the Integration — so their sets enable keyless.
    it('allows enabling a credential-less set for a direct channel (create)', async () => {
      resolution.resolveProvider.mockReturnValue({
        capability: { setupDescriptor: { authType: 'direct' } },
      });
      repository.create.mockResolvedValue(
        baseRow({ identifier: 'bluesky', clientId: null, clientSecret: null })
      );

      await service.createConfig(
        'o1',
        { identifier: 'bluesky', name: 'Bluesky Test', enabled: true },
        'u1'
      );

      expect(repository.create).toHaveBeenCalledWith(
        'o1',
        expect.objectContaining({ identifier: 'bluesky', enabled: true })
      );
    });

    it('allows enabling a credential-less set for a direct channel (update)', async () => {
      resolution.resolveProvider.mockReturnValue({
        capability: { setupDescriptor: { authType: 'direct' } },
      });
      repository.getById.mockResolvedValue(
        baseRow({ identifier: 'bluesky', enabled: false, clientId: null, clientSecret: null })
      );
      repository.updateById.mockResolvedValue(baseRow({ identifier: 'bluesky' }));

      await service.updateConfig('o1', 'cfg1', { enabled: true }, 'u1');

      expect(repository.updateById).toHaveBeenCalledWith(
        'o1',
        'cfg1',
        expect.objectContaining({ enabled: true })
      );
    });

    it('still rejects keyless enabling when resolution has no direct descriptor', async () => {
      resolution.resolveProvider.mockImplementation(() => {
        throw new Error('unknown provider');
      });
      await expect(
        service.createConfig(
          'o1',
          { identifier: 'no-env-provider', name: 'App', enabled: true },
          'u1'
        )
      ).rejects.toThrow(ENABLED_ERROR);
      expect(repository.create).not.toHaveBeenCalled();
    });
  });

  // The (org, identifier, name, version) unique index must surface as a
  // readable 400, not an opaque 500.
  describe('duplicate-name guard', () => {
    const p2002 = () =>
      Object.assign(new Error('Unique constraint failed'), {
        code: 'P2002',
        meta: { target: ['organizationId', 'identifier', 'name', 'version'] },
      });

    it('translates P2002 on create into a friendly BadRequest', async () => {
      repository.create.mockRejectedValue(p2002());
      await expect(
        service.createConfig('o1', { identifier: 'x', name: 'Dup', enabled: false }, 'u1')
      ).rejects.toThrow('A channel with this name already exists for this provider');
    });

    it('rethrows non-duplicate create errors unchanged', async () => {
      repository.create.mockRejectedValue(new Error('db down'));
      await expect(
        service.createConfig('o1', { identifier: 'x', name: 'App', enabled: false }, 'u1')
      ).rejects.toThrow('db down');
    });

    it('translates P2002 on rename into a friendly BadRequest', async () => {
      repository.getById.mockResolvedValue(baseRow());
      repository.updateById.mockRejectedValue(p2002());
      await expect(
        service.updateConfig('o1', 'cfg1', { name: 'Dup' }, 'u1')
      ).rejects.toThrow('A channel with this name already exists for this provider');
    });
  });

  // KAN-911: a Telegram bot token belongs to one purpose across the whole
  // installation. A new channel bot token must not match any org's chat bot.
  describe('Telegram cross-purpose conflict guard', () => {
    it('rejects a channel bot token that any org uses for chat', async () => {
      telegramBotConflicts.isTelegramCommsBotTokenUsedByChannel.mockResolvedValue(true);

      const error = await service
        .createConfig('o1', {
          identifier: 'telegram',
          name: 'My bot',
          enabled: true,
          clientId: 'chat-bot',
        })
        .catch((err) => err);

      expect(error.getStatus()).toBe(400);
      expect(error.getResponse()).toMatchObject({
        code: 'telegram_bot_in_use_by_comms',
      });
      expect(repository.create).not.toHaveBeenCalled();
    });

    it('rejects a rotated channel bot token that any org uses for chat', async () => {
      repository.getById.mockResolvedValue(
        baseRow({ identifier: 'telegram', clientId: 'enc:old-bot' })
      );
      telegramBotConflicts.isTelegramCommsBotTokenUsedByChannel.mockResolvedValue(true);

      const error = await service
        .updateConfig('o1', 'cfg1', { clientId: 'chat-bot' }, 'u1')
        .catch((err) => err);

      expect(error.getStatus()).toBe(400);
      expect(error.getResponse()).toMatchObject({
        code: 'telegram_bot_in_use_by_comms',
      });
      expect(repository.updateById).not.toHaveBeenCalled();
    });

    it('saves a channel bot token that no comms config uses', async () => {
      repository.create.mockResolvedValue(
        baseRow({ identifier: 'telegram', clientId: 'enc:fresh-bot' })
      );

      await service.createConfig('o1', {
        identifier: 'telegram',
        name: 'My bot',
        enabled: true,
        clientId: 'fresh-bot',
      });

      expect(
        telegramBotConflicts.isTelegramCommsBotTokenUsedByChannel,
      ).toHaveBeenCalledWith('fresh-bot');
      expect(repository.create).toHaveBeenCalled();
    });

    it('does not run the conflict lookup for non-Telegram providers', async () => {
      repository.create.mockResolvedValue(baseRow());

      await service.createConfig('o1', {
        identifier: 'twitter',
        name: 'X app',
        enabled: true,
        clientId: 'x-client',
      });

      expect(
        telegramBotConflicts.isTelegramCommsBotTokenUsedByChannel,
      ).not.toHaveBeenCalled();
    });
  });
});
