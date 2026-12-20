import { describe, it, expect, vi, beforeEach } from 'vitest';
import { OrgShortLinkSettingsService } from './org-shortlink-settings.service';
import { OrgShortLinkSettingsRepository } from './org-shortlink-settings.repository';
import { EncryptionService } from '@postmill-ai/nestjs-libraries/encryption/encryption.service';
import { ProviderKernel, ProviderNotFoundError } from '@postmill-ai/provider-kernel';
import type { ShortLinkAdapter, ShortLinkCapabilities, ShortLinkCredentialField } from '@postmill-ai/nestjs-libraries/short-linking/short-link.interface';
import { ProviderResolutionService } from '@postmill-ai/nestjs-libraries/providers/provider-resolution.service';
import { shortLinkAccountFingerprint } from '@postmill-ai/nestjs-libraries/utils/account-fingerprint';

const mockCapabilities: ShortLinkCapabilities = {
  create: true,
  expand: true,
  statistics: true,
  bulkStatistics: true,
  customDomain: false,
};

const credFields: ShortLinkCredentialField[] = [
  { key: 'accessToken', label: 'Access Token', type: 'password', required: true },
  { key: 'groupGuid', label: 'Group GUID', type: 'string', required: false, placeholder: 'Optional' },
];

const createMockAdapter = (id: string, opts?: {
  name?: string;
  caps?: Partial<ShortLinkCapabilities>;
  fields?: ShortLinkCredentialField[];
  authType?: 'none' | 'apiKey' | 'oauth2';
  defaultDomain?: string;
  setupNotes?: string;
}): ShortLinkAdapter => ({
  identifier: id,
  name: opts?.name ?? `Adapter ${id}`,
  credentialFields: opts?.fields ?? credFields,
  capabilities: { ...mockCapabilities, ...opts?.caps },
  authType: opts?.authType ?? 'apiKey',
  defaultDomain: opts?.defaultDomain,
  setupNotes: opts?.setupNotes,
  resolveDomain: () => opts?.defaultDomain ?? id,
  validateCredentials: vi.fn().mockResolvedValue({ ok: true }),
  createShortLink: async () => ({ shortUrl: `https://${id}/abc` }),
});

function dbConfig(identifier: string, overrides?: Record<string, unknown>) {
  return {
    organizationId: 'org-1',
    identifier,
    credentials: overrides?.credentials as string | null ?? null,
    customDomain: overrides?.customDomain as string | undefined ?? undefined,
    extraConfig: overrides?.extraConfig as string | undefined ?? undefined,
    enabled: (overrides?.enabled as boolean) ?? false,
    isActive: (overrides?.isActive as boolean) ?? false,
    createdAt: overrides?.createdAt as Date | undefined ?? new Date(),
    updatedAt: overrides?.updatedAt as Date | undefined ?? new Date(),
  };
}

describe('OrgShortLinkSettingsService', () => {
  let service: OrgShortLinkSettingsService;
  let repository: OrgShortLinkSettingsRepository;
  let encryption: EncryptionService;
  let kernel: ProviderKernel;
  let resolution: ProviderResolutionService;

  // Fake provider registry: adapters are resolved through the kernel manifests +
  // ProviderResolutionService.resolveShortLink now that the in-memory registry
  // is gone. `register()` mirrors the old `register()` test helper.
  const registered = new Map<string, ShortLinkAdapter>();
  const register = (adapter: ShortLinkAdapter) => registered.set(adapter.identifier, adapter);

  const orgId = 'org-1';

  beforeEach(() => {
    registered.clear();
    repository = {
      getByOrg: vi.fn().mockResolvedValue([]),
      getByIdentifier: vi.fn().mockResolvedValue(null),
      getActiveByIdentifier: vi.fn().mockResolvedValue(null),
      getById: vi.fn().mockResolvedValue(null),
      getActive: vi.fn().mockResolvedValue(null),
      upsert: vi.fn().mockResolvedValue({}),
      updateById: vi.fn().mockResolvedValue({}),
      delete: vi.fn().mockResolvedValue({}),
      deleteById: vi.fn().mockResolvedValue({}),
      setActive: vi.fn().mockResolvedValue({}),
      recordLink: vi.fn(),
      findLinkByShortUrl: vi.fn(),
      getLinksForOrg: vi.fn(),
      upsertSnapshotFull: vi.fn(),
      getSnapshotsForLinks: vi.fn(),
      pruneSnapshots: vi.fn(),
      getAggregatedClicks: vi.fn(),
    } as any;

    encryption = {
      encrypt: vi.fn((val: string) => `encrypted:${val}`),
      decrypt: vi.fn((val: string) => {
        if (typeof val !== 'string' || !val.startsWith('encrypted:')) {
          throw new Error('Not encrypted');
        }
        return val.slice('encrypted:'.length);
      }),
      encryptDeterministic: vi.fn(),
    } as any;

    kernel = {
      listManifests: (domain: string) =>
        domain === 'shortlink'
          ? [...registered.keys()].map((providerId) => ({
              domain: 'shortlink',
              providerId,
              version: 'v1',
            }))
          : [],
    } as unknown as ProviderKernel;

    resolution = {
      resolveShortLink: vi.fn((identifier: string) => {
        const adapter = registered.get(identifier);
        if (!adapter) {
          throw new ProviderNotFoundError({
            domain: 'shortlink',
            providerId: identifier,
            version: 'v1',
          });
        }
        return adapter;
      }),
      latestActiveVersion: vi.fn().mockReturnValue('v1'),
      // 1.1: write paths now validate + resolve the version through this.
      resolveWriteVersion: vi.fn((_d: string, _p: string, v?: string) => v ?? 'v1'),
      // 1.3a: cache invalidation on upsert/delete.
      invalidate: vi.fn(),
    } as any;

    service = new OrgShortLinkSettingsService(
      repository as OrgShortLinkSettingsRepository,
      encryption as EncryptionService,
      resolution as ProviderResolutionService,
      kernel,
    );
  });

  describe('getProviders', () => {
    it('returns an empty list when no adapters are registered', async () => {
      const result = await service.getProviders(orgId);
      expect(result).toEqual([]);
    });

    it('merges registry adapters with DB configs', async () => {
      const adapter = createMockAdapter('bitly', {
        name: 'Bitly',
        defaultDomain: 'bit.ly',
        authType: 'oauth2',
      });
      register(adapter);
      (repository.getByOrg as any).mockResolvedValue([
        dbConfig('bitly', { enabled: true, isActive: false, customDomain: 'my.com' }),
      ]);

      const result = await service.getProviders(orgId);
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        identifier: 'bitly',
        name: 'Bitly',
        enabled: true,
        isActive: false,
        isConfigured: false,
        customDomain: 'my.com',
        authType: 'oauth2',
        defaultDomain: 'bit.ly',
      });
    });

    it('returns isConfigured: true when all required credential fields are present', async () => {
      const adapter = createMockAdapter('bitly', { name: 'Bitly' });
      register(adapter);
      const creds = JSON.stringify({ accessToken: 'token123' });
      (repository.getByOrg as any).mockResolvedValue([
        dbConfig('bitly', { enabled: true, credentials: `encrypted:${creds}` }),
      ]);

      const result = await service.getProviders(orgId);
      expect(result[0].isConfigured).toBe(true);
    });

    it('returns isConfigured: false when required credential is empty', async () => {
      const adapter = createMockAdapter('bitly', { name: 'Bitly' });
      register(adapter);
      const creds = JSON.stringify({ accessToken: '  ' });
      (repository.getByOrg as any).mockResolvedValue([
        dbConfig('bitly', { credentials: `encrypted:${creds}` }),
      ]);

      const result = await service.getProviders(orgId);
      expect(result[0].isConfigured).toBe(false);
    });

    it('returns isConfigured: false when no DB config exists for adapter', async () => {
      register(createMockAdapter('bitly'));
      (repository.getByOrg as any).mockResolvedValue([]);

      const result = await service.getProviders(orgId);
      expect(result[0].isConfigured).toBe(false);
    });

    it('exposes saved OAuth client settings (not the secret) before an access token exists', async () => {
      const adapter = createMockAdapter('bitly', { name: 'Bitly', authType: 'oauth2' });
      register(adapter);
      const extraConfig = JSON.stringify({
        clientId: 'saved-client-id',
        clientSecret: 'saved-client-secret',
      });
      (repository.getByOrg as any).mockResolvedValue([
        dbConfig('bitly', { credentials: null, extraConfig: `encrypted:${extraConfig}` }),
      ]);

      const result = await service.getProviders(orgId);

      expect(result[0]).toMatchObject({
        // The access token required credential is still absent.
        isConfigured: false,
        oauthClientId: 'saved-client-id',
        oauthClientSecretConfigured: true,
        oauthClientConfigured: true,
      });
      // The client secret must never leave the server.
      expect(JSON.stringify(result)).not.toContain('saved-client-secret');
    });

    it('does not report OAuth client settings as usable when either half is missing', async () => {
      register(createMockAdapter('bitly', { name: 'Bitly', authType: 'oauth2' }));
      (repository.getByOrg as any).mockResolvedValue([
        dbConfig('bitly', {
          extraConfig: `encrypted:${JSON.stringify({ clientId: 'only-id' })}`,
        }),
      ]);

      const result = await service.getProviders(orgId);
      expect(result[0]).toMatchObject({
        oauthClientId: 'only-id',
        oauthClientSecretConfigured: false,
        oauthClientConfigured: false,
      });
    });

    it('recognises legacy plaintext OAuth extraConfig', async () => {
      register(createMockAdapter('bitly', { name: 'Bitly', authType: 'oauth2' }));
      (repository.getByOrg as any).mockResolvedValue([
        dbConfig('bitly', {
          extraConfig: JSON.stringify({ clientId: 'legacy-id', clientSecret: 'legacy-secret' }),
        }),
      ]);

      const result = await service.getProviders(orgId);
      expect(result[0]).toMatchObject({
        oauthClientId: 'legacy-id',
        oauthClientSecretConfigured: true,
        oauthClientConfigured: true,
      });
    });

    it('handles multiple adapters with mixed configs', async () => {
      register(createMockAdapter('bitly', { name: 'Bitly' }));
      register(createMockAdapter('dub', { name: 'Dub.co' }));
      (repository.getByOrg as any).mockResolvedValue([
        dbConfig('bitly', { enabled: true, isActive: true }),
      ]);

      const result = await service.getProviders(orgId);
      expect(result).toHaveLength(2);
      const bitly = result.find((r) => r.identifier === 'bitly');
      const dub = result.find((r) => r.identifier === 'dub');
      expect(bitly?.enabled).toBe(true);
      expect(bitly?.isActive).toBe(true);
      expect(dub?.enabled).toBe(false);
      expect(dub?.isActive).toBe(false);
    });

    it('keeps an existing config visible for a provider that cannot create links', async () => {
      register(createMockAdapter('owly', {
        name: 'Ow.ly',
        caps: { create: false, expand: false, statistics: false, bulkStatistics: false },
        fields: [{ key: 'hootsuiteToken', label: 'Hootsuite Token', type: 'password', required: true }],
      }));
      (repository.getByOrg as any).mockResolvedValue([
        dbConfig('owly', {
          enabled: true,
          isActive: true,
          credentials: `encrypted:${JSON.stringify({ hootsuiteToken: 'token' })}`,
        }),
      ]);

      const result = await service.getProviders(orgId);
      expect(result[0]).toMatchObject({
        identifier: 'owly',
        enabled: true,
        isActive: true,
        isConfigured: true,
        capabilities: expect.objectContaining({ create: false }),
      });
    });
  });

  describe('getActiveProvider', () => {
    it('returns null when no active config exists', async () => {
      (repository.getActive as any).mockResolvedValue(null);
      const result = await service.getActiveProvider(orgId);
      expect(result).toBeNull();
    });

    it('returns null when adapter is not in registry', async () => {
      (repository.getActive as any).mockResolvedValue(dbConfig('missing'));
      const result = await service.getActiveProvider(orgId);
      expect(result).toBeNull();
    });

    it('returns decrypted active provider with credentials', async () => {
      register(createMockAdapter('bitly', { name: 'Bitly' }));
      const creds = JSON.stringify({ accessToken: 'secret-token' });
      (repository.getActive as any).mockResolvedValue(
        dbConfig('bitly', {
          enabled: true,
          isActive: true,
          credentials: `encrypted:${creds}`,
          customDomain: 'my.link',
        }),
      );

      const result = await service.getActiveProvider(orgId);
      expect(result).toMatchObject({
        identifier: 'bitly',
        name: 'Bitly',
        customDomain: 'my.link',
        version: 'v1',
      });
      expect(result?.credentials).toEqual({ accessToken: 'secret-token' });
    });

    it('returns null for a disabled-but-isActive row without resolving an adapter', async () => {
      register(createMockAdapter('bitly', { name: 'Bitly' }));
      (repository.getActive as any).mockResolvedValue(
        dbConfig('bitly', { enabled: false, isActive: true }),
      );

      const result = await service.getActiveProvider(orgId);
      expect(result).toBeNull();
      expect(resolution.resolveShortLink).not.toHaveBeenCalled();
    });

    it('returns empty credentials object when credentials is null', async () => {
      register(createMockAdapter('bitly', { name: 'Bitly' }));
      (repository.getActive as any).mockResolvedValue(
        dbConfig('bitly', { enabled: true, isActive: true, credentials: null }),
      );

      const result = await service.getActiveProvider(orgId);
      expect(result?.credentials).toEqual({});
    });

    it('returns empty credentials on decrypt failure', async () => {
      register(createMockAdapter('bitly', { name: 'Bitly' }));
      (encryption.decrypt as any).mockImplementation(() => 'not-valid-json');
      (repository.getActive as any).mockResolvedValue(
        dbConfig('bitly', { enabled: true, isActive: true, credentials: 'bad-data' }),
      );

      const result = await service.getActiveProvider(orgId);
      expect(result?.credentials).toEqual({});
    });
  });

  describe('getCollectionConfigs', () => {
    it('returns every stored config with decrypted credentials', async () => {
      (repository.getByOrg as any).mockResolvedValue([
        dbConfig('bitly', {
          credentials: `encrypted:${JSON.stringify({ accessToken: 'bitly-token' })}`,
          customDomain: 'bit.ly.my',
          isActive: false,
        }),
        {
          ...dbConfig('rebrandly', {
            credentials: `encrypted:${JSON.stringify({ apiKey: 'rebrandly-key' })}`,
            isActive: true,
          }),
          version: 'v2',
        },
      ]);

      const result = await service.getCollectionConfigs(orgId);

      expect(result).toEqual([
        {
          identifier: 'bitly',
          version: 'v1',
          credentials: { accessToken: 'bitly-token' },
          customDomain: 'bit.ly.my',
          isActive: false,
        },
        {
          identifier: 'rebrandly',
          version: 'v2',
          credentials: { apiKey: 'rebrandly-key' },
          customDomain: undefined,
          isActive: true,
        },
      ]);
    });

    it('returns an empty list when the org has no stored configs', async () => {
      (repository.getByOrg as any).mockResolvedValue([]);

      await expect(service.getCollectionConfigs(orgId)).resolves.toEqual([]);
    });

    it('falls back to v1 and empty credentials for incomplete rows', async () => {
      (repository.getByOrg as any).mockResolvedValue([
        {
          ...dbConfig('bitly', { credentials: null }),
          version: null,
        },
      ]);

      await expect(service.getCollectionConfigs(orgId)).resolves.toEqual([
        {
          identifier: 'bitly',
          version: 'v1',
          credentials: {},
          customDomain: undefined,
          isActive: false,
        },
      ]);
    });
  });

  describe('upsert', () => {
    it('encrypts credentials before passing to repository', async () => {
      await service.upsert(orgId, 'bitly', {
        enabled: true,
        credentials: { accessToken: 'token123', groupGuid: 'g1' },
      });

      expect(encryption.encrypt).toHaveBeenCalledWith(
        JSON.stringify({ accessToken: 'token123', groupGuid: 'g1' }),
      );
      expect(repository.upsert).toHaveBeenCalledWith(
        orgId,
        'bitly',
        expect.objectContaining({
          enabled: true,
          credentials: expect.stringContaining('encrypted:'),
          version: 'v1',
        }),
      );
    });

    it('resolves the pin through resolveWriteVersion when no explicit version is provided', async () => {
      (resolution.resolveWriteVersion as any).mockReturnValue('v2');
      await service.upsert(orgId, 'bitly', {
        enabled: true,
        credentials: { accessToken: 'token123' },
      });

      expect(resolution.resolveWriteVersion).toHaveBeenCalledWith('shortlink', 'bitly', undefined);
      expect(repository.upsert).toHaveBeenCalledWith(
        orgId,
        'bitly',
        expect.objectContaining({ version: 'v2' }),
      );
    });

    it('validates the explicit body.version through resolveWriteVersion', async () => {
      await service.upsert(orgId, 'bitly', {
        enabled: true,
        credentials: { accessToken: 'token123' },
        version: 'v3',
      });

      expect(resolution.resolveWriteVersion).toHaveBeenCalledWith('shortlink', 'bitly', 'v3');
      expect(repository.upsert).toHaveBeenCalledWith(
        orgId,
        'bitly',
        expect.objectContaining({ version: 'v3' }),
      );
    });

    // 1.1: a deprecated/retired/unknown version rejects the write.
    it('propagates resolveWriteVersion rejection (deprecated/unknown version)', async () => {
      (resolution.resolveWriteVersion as any).mockImplementation(() => {
        throw new Error('version deprecated for write');
      });
      await expect(
        service.upsert(orgId, 'bitly', { credentials: { accessToken: 't' }, version: 'v9' }),
      ).rejects.toThrow('deprecated');
    });

    // 1.3a: the cache is invalidated so a later resolve rebuilds with fresh creds.
    it('invalidates the resolution cache after upsert', async () => {
      await service.upsert(orgId, 'bitly', { credentials: { accessToken: 'token123' } });
      expect(resolution.invalidate).toHaveBeenCalledWith('shortlink', 'bitly', orgId);
    });

    it('does not encrypt credentials when not provided', async () => {
      await service.upsert(orgId, 'bitly', { enabled: false, customDomain: 'my.link' });

      expect(encryption.encrypt).not.toHaveBeenCalled();
      expect(repository.upsert).toHaveBeenCalledWith(orgId, 'bitly', expect.objectContaining({
        enabled: false,
        customDomain: 'my.link',
        credentials: undefined,
      }));
    });

    it('encrypts extraConfig when provided as object', async () => {
      await service.upsert(orgId, 'bitly', {
        extraConfig: { clientId: 'cid', clientSecret: 'cs' },
      });

      expect(encryption.encrypt).toHaveBeenCalledWith(
        JSON.stringify({ clientId: 'cid', clientSecret: 'cs' }),
      );
      expect(repository.upsert).toHaveBeenCalledWith(orgId, 'bitly', expect.objectContaining({
        extraConfig: expect.stringContaining('encrypted:'),
      }));
    });

    it('does not encrypt extraConfig when not provided', async () => {
      await service.upsert(orgId, 'bitly', { enabled: true });

      expect(repository.upsert).toHaveBeenCalledWith(orgId, 'bitly', expect.objectContaining({
        extraConfig: undefined,
      }));
    });
  });

  describe('update fingerprints', () => {
    const storedCredentials = { accessToken: 'stored-token', groupGuid: 'group-1' };

    beforeEach(() => {
      register(createMockAdapter('bitly'));
      (repository.getById as any).mockResolvedValue({
        ...dbConfig('bitly', {
          credentials: `encrypted:${JSON.stringify(storedCredentials)}`,
          customDomain: 'old.link',
        }),
        id: 'cfg-1',
        version: 'v1',
      });
    });

    it.each([
      { action: 'changed', customDomain: 'new.link' },
      { action: 'cleared', customDomain: '' },
    ])('recomputes when the domain is $action using stored credentials', async ({ customDomain }) => {
      await service.updateConfigById(orgId, 'cfg-1', 'bitly', { customDomain });

      expect(encryption.decrypt).toHaveBeenCalledWith(
        `encrypted:${JSON.stringify(storedCredentials)}`,
      );
      expect(repository.updateById).toHaveBeenCalledWith(orgId, 'cfg-1', {
        enabled: true,
        customDomain,
        accountFingerprint: shortLinkAccountFingerprint(
          'bitly',
          storedCredentials,
          customDomain,
        ),
        version: 'v1',
      });
    });

    it('keeps the stored domain when only credentials change', async () => {
      const credentials = { accessToken: 'rotated-token', groupGuid: 'group-1' };

      await service.updateById(orgId, 'cfg-1', { credentials }, 'bitly');

      expect(repository.updateById).toHaveBeenCalledWith(orgId, 'cfg-1', {
        enabled: true,
        credentials: `encrypted:${JSON.stringify(credentials)}`,
        accountFingerprint: shortLinkAccountFingerprint(
          'bitly',
          credentials,
          'old.link',
        ),
        version: 'v1',
      });
    });
  });

  describe('updateById partial credential merge (KAN-1184)', () => {
    const existingRow = (overrides: Record<string, unknown> = {}) => ({
      id: 'cfg-1',
      organizationId: orgId,
      identifier: 'shortio',
      version: 'v1',
      credentials: `encrypted:${JSON.stringify({
        secretKey: 'old-secret',
        domain: 'go.example',
      })}`,
      customDomain: 'links.example',
      extraConfig: `encrypted:${JSON.stringify({
        clientId: 'old-client',
        clientSecret: 'old-client-secret',
      })}`,
      ...overrides,
    });

    const updateArgs = () =>
      (repository.updateById as any).mock.calls.at(-1)[2] as Record<string, any>;

    const decrypt = (value: string) =>
      JSON.parse(value.slice('encrypted:'.length));

    beforeEach(() => {
      register(createMockAdapter('shortio', { name: 'Short.io' }));
      (repository.getById as any).mockResolvedValue(existingRow());
    });

    it('keeps stored credential fields that the partial save omitted', async () => {
      await service.updateById(
        orgId,
        'cfg-1',
        { credentials: { secretKey: 'new-secret' } },
        'shortio',
      );

      const update = updateArgs();
      expect(decrypt(update.credentials)).toEqual({
        secretKey: 'new-secret',
        domain: 'go.example',
      });
      // Fingerprint describes the merged credential set and the stored domain,
      // not the submitted subset.
      expect(update.accountFingerprint).toBe(
        shortLinkAccountFingerprint(
          'shortio',
          { secretKey: 'new-secret', domain: 'go.example' },
          'links.example',
        ),
      );
    });

    it('recomputes from stored credentials when only the custom domain changes', async () => {
      await service.updateById(
        orgId,
        'cfg-1',
        { customDomain: 'new.example' },
        'shortio',
      );

      const update = updateArgs();
      expect(update).not.toHaveProperty('credentials');
      expect(update.customDomain).toBe('new.example');
      expect(update.accountFingerprint).toBe(
        shortLinkAccountFingerprint(
          'shortio',
          { secretKey: 'old-secret', domain: 'go.example' },
          'new.example',
        ),
      );
    });

    it('keeps stored extraConfig fields that the partial OAuth save omitted', async () => {
      await service.updateById(
        orgId,
        'cfg-1',
        { extraConfig: { clientId: 'new-client' } },
        'shortio',
      );

      expect(decrypt(updateArgs().extraConfig)).toEqual({
        clientId: 'new-client',
        clientSecret: 'old-client-secret',
      });
    });

    it('keeps the stored value of a field submitted blank', async () => {
      await service.updateById(
        orgId,
        'cfg-1',
        {
          credentials: { secretKey: 'new-secret', domain: '' },
          extraConfig: { clientSecret: '' },
        },
        'shortio',
      );

      const update = updateArgs();
      expect(decrypt(update.credentials)).toEqual({
        secretKey: 'new-secret',
        domain: 'go.example',
      });
      expect(decrypt(update.extraConfig)).toEqual({
        clientId: 'old-client',
        clientSecret: 'old-client-secret',
      });
    });

    it('leaves both maps and the fingerprint untouched when no map is supplied', async () => {
      await service.updateById(orgId, 'cfg-1', { name: 'Renamed' }, 'shortio');

      const update = updateArgs();
      expect(update).not.toHaveProperty('credentials');
      expect(update).not.toHaveProperty('extraConfig');
      expect(update).not.toHaveProperty('accountFingerprint');
      expect(update.name).toBe('Renamed');
    });

    it('keeps stored credentials and fingerprint when every submitted value is blank', async () => {
      await service.updateById(
        orgId,
        'cfg-1',
        { credentials: { secretKey: '', domain: '' } },
        'shortio',
      );

      const update = updateArgs();
      expect(decrypt(update.credentials)).toEqual({
        secretKey: 'old-secret',
        domain: 'go.example',
      });
      expect(update.accountFingerprint).toBe(
        shortLinkAccountFingerprint(
          'shortio',
          { secretKey: 'old-secret', domain: 'go.example' },
          'links.example',
        ),
      );
    });

    it('merges into legacy plaintext extraConfig and re-encrypts the result', async () => {
      (repository.getById as any).mockResolvedValue(
        existingRow({
          extraConfig: JSON.stringify({
            clientId: 'legacy-client',
            clientSecret: 'legacy-secret',
          }),
        }),
      );

      await service.updateById(
        orgId,
        'cfg-1',
        { extraConfig: { clientId: 'new-client' } },
        'shortio',
      );

      expect(decrypt(updateArgs().extraConfig)).toEqual({
        clientId: 'new-client',
        clientSecret: 'legacy-secret',
      });
    });

    it('treats an empty submitted map as a no-op for the stored values', async () => {
      await service.updateById(
        orgId,
        'cfg-1',
        { credentials: {}, extraConfig: {} },
        'shortio',
      );

      const update = updateArgs();
      expect(decrypt(update.credentials)).toEqual({
        secretKey: 'old-secret',
        domain: 'go.example',
      });
      expect(decrypt(update.extraConfig)).toEqual({
        clientId: 'old-client',
        clientSecret: 'old-client-secret',
      });
    });

    it('applies the same merge through the identifier upsert route', async () => {
      (repository.getActiveByIdentifier as any).mockResolvedValue({ id: 'cfg-1' });

      await service.upsertConfig(orgId, 'shortio', {
        credentials: { secretKey: 'new-secret' },
      });

      const update = updateArgs();
      expect(decrypt(update.credentials)).toEqual({
        secretKey: 'new-secret',
        domain: 'go.example',
      });
      expect(update.accountFingerprint).toBe(
        shortLinkAccountFingerprint(
          'shortio',
          { secretKey: 'new-secret', domain: 'go.example' },
          'links.example',
        ),
      );
    });

    it('applies the same merge through the by-id update route', async () => {
      (repository.getById as any).mockResolvedValue(existingRow());

      await service.updateConfigById(orgId, 'cfg-1', 'shortio', {
        credentials: { secretKey: 'new-secret' },
      });

      expect(decrypt(updateArgs().credentials)).toEqual({
        secretKey: 'new-secret',
        domain: 'go.example',
      });
    });
  });

  describe('setActive', () => {
    it('throws when config does not exist for the org', async () => {
      (repository.getByIdentifier as any).mockResolvedValue(null);
      await expect(service.setActive(orgId, 'bitly'))
        .rejects.toMatchObject({ status: 400, message: expect.stringContaining('not configured for this organization') });
    });

    it('throws when adapter is not in the registry', async () => {
      (repository.getByIdentifier as any).mockResolvedValue(dbConfig('bitly', {
        credentials: `encrypted:${JSON.stringify({ accessToken: 't' })}`,
      }));
      await expect(service.setActive(orgId, 'bitly'))
        .rejects.toThrow('Unknown short-link provider');
    });

    it('throws when required credentials are missing', async () => {
      register(createMockAdapter('bitly', { name: 'Bitly' }));
      (repository.getByIdentifier as any).mockResolvedValue(dbConfig('bitly', {
        credentials: `encrypted:${JSON.stringify({ accessToken: '  ' })}`,
      }));
      await expect(service.setActive(orgId, 'bitly'))
        .rejects.toThrow('not fully configured');
    });

    it('rejects a provider that cannot create short links even with valid credentials', async () => {
      register(createMockAdapter('owly', {
        name: 'Ow.ly',
        caps: { create: false, expand: false, statistics: false, bulkStatistics: false },
      }));
      (repository.getByIdentifier as any).mockResolvedValue(dbConfig('owly', {
        credentials: `encrypted:${JSON.stringify({ accessToken: 'valid-token' })}`,
      }));

      await expect(service.setActive(orgId, 'owly'))
        .rejects.toMatchObject({
          status: 400,
          message: expect.stringContaining('cannot create short links'),
        });
      expect(repository.setActive).not.toHaveBeenCalled();
    });

    it('calls repository.setActive when validation passes', async () => {
      register(createMockAdapter('bitly', { name: 'Bitly' }));
      (repository.getByIdentifier as any).mockResolvedValue(dbConfig('bitly', {
        credentials: `encrypted:${JSON.stringify({ accessToken: 'valid-token' })}`,
      }));
      await service.setActive(orgId, 'bitly');
      expect(repository.setActive).toHaveBeenCalledWith(orgId, 'bitly', 'v1');
    });

    it('pins kernel.latestActive version on setActive when no explicit version is provided', async () => {
      register(createMockAdapter('bitly', { name: 'Bitly' }));
      (resolution.latestActiveVersion as any).mockReturnValue('v2');
      (repository.getByIdentifier as any).mockResolvedValue(dbConfig('bitly', {
        credentials: `encrypted:${JSON.stringify({ accessToken: 'valid-token' })}`,
      }));
      await service.setActive(orgId, 'bitly');
      expect(resolution.latestActiveVersion).toHaveBeenCalledWith('shortlink', 'bitly');
      expect(repository.setActive).toHaveBeenCalledWith(orgId, 'bitly', 'v2');
    });

    it('uses explicit version on setActive when provided', async () => {
      register(createMockAdapter('bitly', { name: 'Bitly' }));
      (repository.getByIdentifier as any).mockResolvedValue(dbConfig('bitly', {
        credentials: `encrypted:${JSON.stringify({ accessToken: 'valid-token' })}`,
      }));
      await service.setActive(orgId, 'bitly', 'v3');
      expect(resolution.latestActiveVersion).not.toHaveBeenCalled();
      expect(repository.setActive).toHaveBeenCalledWith(orgId, 'bitly', 'v3');
    });
  });

  describe('delete', () => {
    it('delegates to repository.delete', async () => {
      await service.delete(orgId, 'bitly');
      expect(repository.delete).toHaveBeenCalledWith(orgId, 'bitly');
    });

    // 1.3a: cache invalidation on delete.
    it('invalidates the resolution cache after delete', async () => {
      await service.delete(orgId, 'bitly');
      expect(resolution.invalidate).toHaveBeenCalledWith('shortlink', 'bitly', orgId);
    });
  });

  // 1.4: getPinnedVersion (the reference implementation) resolves the stored
  // row's version, else latestActive, else v1 — never a hardcoded v1.
  describe('getPinnedVersion (1.4)', () => {
    it('returns the stored config version when present', async () => {
      (repository.getByIdentifier as any).mockResolvedValue(dbConfig('bitly', { version: 'v2' } as any));
      // dbConfig doesn't set version by default; inject it explicitly.
      (repository.getByIdentifier as any).mockResolvedValue({ ...dbConfig('bitly'), version: 'v2' });
      expect(await service.getPinnedVersion(orgId, 'bitly')).toBe('v2');
      expect(resolution.latestActiveVersion).not.toHaveBeenCalled();
    });

    it('falls back to latestActive when the row has no version', async () => {
      (resolution.latestActiveVersion as any).mockReturnValue('v5');
      (repository.getByIdentifier as any).mockResolvedValue({ ...dbConfig('bitly'), version: null });
      expect(await service.getPinnedVersion(orgId, 'bitly')).toBe('v5');
      expect(resolution.latestActiveVersion).toHaveBeenCalledWith('shortlink', 'bitly');
    });

    it('falls back to v1 when no row and no active version', async () => {
      (resolution.latestActiveVersion as any).mockReturnValue(undefined);
      (repository.getByIdentifier as any).mockResolvedValue(null);
      expect(await service.getPinnedVersion(orgId, 'bitly')).toBe('v1');
    });
  });

  describe('testConnection', () => {
    it('throws when config does not exist', async () => {
      (repository.getByIdentifier as any).mockResolvedValue(null);
      await expect(service.testConnection(orgId, 'bitly'))
        .rejects.toMatchObject({ status: 400, message: expect.stringContaining('not configured for this organization') });
    });

    it('throws when adapter is not in registry', async () => {
      (repository.getByIdentifier as any).mockResolvedValue(dbConfig('bitly'));
      await expect(service.testConnection(orgId, 'bitly'))
        .rejects.toThrow('Unknown short-link provider');
    });

    it('calls adapter.validateCredentials with decrypted credentials', async () => {
      const adapter = createMockAdapter('bitly', { name: 'Bitly' });
      register(adapter);
      const creds = JSON.stringify({ accessToken: 'test-token' });
      (repository.getByIdentifier as any).mockResolvedValue(dbConfig('bitly', {
        credentials: `encrypted:${creds}`,
        customDomain: 'my.link',
        extraConfig: `encrypted:${JSON.stringify({ feature: 'enabled' })}`,
      }));

      const result = await service.testConnection(orgId, 'bitly');
      expect(result).toEqual({ ok: true });
      expect(adapter.validateCredentials).toHaveBeenCalledWith({
        orgId,
        credentials: { accessToken: 'test-token' },
        customDomain: 'my.link',
        extraConfig: { feature: 'enabled' },
      });
    });

    it('returns ok: false from adapter', async () => {
      const adapter = createMockAdapter('bitly', { name: 'Bitly' });
      adapter.validateCredentials = vi.fn().mockResolvedValue({ ok: false, error: 'Auth failed' });
      register(adapter);
      (repository.getByIdentifier as any).mockResolvedValue(dbConfig('bitly', {
        credentials: `encrypted:${JSON.stringify({ accessToken: 'bad' })}`,
      }));

      const result = await service.testConnection(orgId, 'bitly');
      expect(result).toEqual({ ok: false, error: 'Auth failed' });
    });

    it('handles missing extraConfig gracefully', async () => {
      const adapter = createMockAdapter('bitly', { name: 'Bitly' });
      register(adapter);
      (repository.getByIdentifier as any).mockResolvedValue(dbConfig('bitly', {
        credentials: `encrypted:${JSON.stringify({ accessToken: 'tok' })}`,
      }));

      await service.testConnection(orgId, 'bitly');
      expect(adapter.validateCredentials).toHaveBeenCalledWith(
        expect.objectContaining({ extraConfig: {} }),
      );
    });

    it('uses the stored configuration when an empty credentials object is supplied', async () => {
      const adapter = createMockAdapter('bitly', { name: 'Bitly' });
      register(adapter);
      (repository.getByIdentifier as any).mockResolvedValue(dbConfig('bitly', {
        credentials: `encrypted:${JSON.stringify({ accessToken: 'stored-token' })}`,
        customDomain: 'my.link',
        extraConfig: `encrypted:${JSON.stringify({ clientId: 'cid', clientSecret: 'cs' })}`,
      }));

      const result = await service.testConnection(orgId, 'bitly', {});

      expect(result).toEqual({ ok: true });
      expect(adapter.validateCredentials).toHaveBeenCalledWith({
        orgId,
        credentials: { accessToken: 'stored-token' },
        customDomain: 'my.link',
        extraConfig: { clientId: 'cid', clientSecret: 'cs' },
      });
    });

    it('uses the stored configuration when every supplied value is blank', async () => {
      const adapter = createMockAdapter('bitly', { name: 'Bitly' });
      register(adapter);
      (repository.getByIdentifier as any).mockResolvedValue(dbConfig('bitly', {
        credentials: `encrypted:${JSON.stringify({ accessToken: 'stored-token' })}`,
        customDomain: 'my.link',
      }));

      await service.testConnection(orgId, 'bitly', { accessToken: '   ' });

      expect(repository.getByIdentifier).toHaveBeenCalledWith(orgId, 'bitly');
      expect(adapter.validateCredentials).toHaveBeenCalledWith(
        expect.objectContaining({ credentials: { accessToken: 'stored-token' } }),
      );
    });

    it('uses supplied credentials as-is when nothing is stored yet', async () => {
      const adapter = createMockAdapter('bitly', { name: 'Bitly' });
      register(adapter);
      (repository.getByIdentifier as any).mockResolvedValue(null);

      const result = await service.testConnection(
        orgId,
        'bitly',
        { accessToken: 'new-token' },
        'typed.link',
      );

      expect(result).toEqual({ ok: true });
      expect(adapter.validateCredentials).toHaveBeenCalledWith({
        orgId,
        credentials: { accessToken: 'new-token' },
        customDomain: 'typed.link',
      });
    });

    it('merges edited fields over the stored credentials', async () => {
      const adapter = createMockAdapter('bitly', { name: 'Bitly' });
      register(adapter);
      (repository.getByIdentifier as any).mockResolvedValue(
        dbConfig('bitly', {
          credentials: `encrypted:${JSON.stringify({ apiKey: 'stored-key', workspace: 'w1' })}`,
          customDomain: 'my.link',
          extraConfig: `encrypted:${JSON.stringify({ clientId: 'cid' })}`,
        }),
      );

      const result = await service.testConnection(orgId, 'bitly', {
        apiKey: '',
        workspace: 'w2',
      });

      expect(result).toEqual({ ok: true });
      expect(adapter.validateCredentials).toHaveBeenCalledWith({
        orgId,
        credentials: { apiKey: 'stored-key', workspace: 'w2' },
        customDomain: 'my.link',
        extraConfig: { clientId: 'cid' },
      });
    });
  });

  describe('getConfigForProvider', () => {
    it('returns null when no config exists', async () => {
      (repository.getByIdentifier as any).mockResolvedValue(null);

      const result = await service.getConfigForProvider(orgId, 'bitly');
      expect(result).toBeNull();
    });

    it('returns decrypted credentials and parsed extraConfig', async () => {
      const creds = JSON.stringify({ accessToken: 'tok' });
      (repository.getByIdentifier as any).mockResolvedValue(
        dbConfig('bitly', {
          credentials: `encrypted:${creds}`,
          extraConfig: `encrypted:${JSON.stringify({ clientId: 'cid', clientSecret: 'cs' })}`,
        }),
      );

      const result = await service.getConfigForProvider(orgId, 'bitly');
      expect(result).toEqual({
        credentials: { accessToken: 'tok' },
        extraConfig: { clientId: 'cid', clientSecret: 'cs' },
      });
    });

    it('handles legacy plaintext extraConfig', async () => {
      const creds = JSON.stringify({ accessToken: 'tok' });
      (repository.getByIdentifier as any).mockResolvedValue(
        dbConfig('bitly', {
          credentials: `encrypted:${creds}`,
          extraConfig: JSON.stringify({ clientId: 'cid' }),
        }),
      );

      const result = await service.getConfigForProvider(orgId, 'bitly');
      expect(result?.extraConfig).toEqual({ clientId: 'cid' });
    });

    it('returns empty extraConfig on invalid JSON', async () => {
      (repository.getByIdentifier as any).mockResolvedValue(
        dbConfig('bitly', {
          credentials: `encrypted:${JSON.stringify({ accessToken: 'tok' })}`,
          extraConfig: 'not-json-at-all',
        }),
      );

      const result = await service.getConfigForProvider(orgId, 'bitly');
      expect(result?.extraConfig).toEqual({});
    });
  });

  describe('isConfigured helper', () => {
    it('returns false when no DB config', async () => {
      register(createMockAdapter('bitly'));
      (repository.getByOrg as any).mockResolvedValue([]);

      const result = await service.getProviders(orgId);
      expect(result[0].isConfigured).toBe(false);
    });

    it('returns false when credentials are null', async () => {
      register(createMockAdapter('bitly'));
      (repository.getByOrg as any).mockResolvedValue([dbConfig('bitly', { credentials: null })]);

      const result = await service.getProviders(orgId);
      expect(result[0].isConfigured).toBe(false);
    });

    it('returns false when a required field has empty value', async () => {
      register(createMockAdapter('bitly'));
      (repository.getByOrg as any).mockResolvedValue([
        dbConfig('bitly', { credentials: `encrypted:${JSON.stringify({ accessToken: '' })}` }),
      ]);

      const result = await service.getProviders(orgId);
      expect(result[0].isConfigured).toBe(false);
    });

    it('returns true when all required fields have non-empty values', async () => {
      register(createMockAdapter('bitly'));
      (repository.getByOrg as any).mockResolvedValue([
        dbConfig('bitly', { credentials: `encrypted:${JSON.stringify({ accessToken: 'valid' })}` }),
      ]);

      const result = await service.getProviders(orgId);
      expect(result[0].isConfigured).toBe(true);
    });

    it('returns true when adapter has no required credential fields', async () => {
      const adapter = createMockAdapter('simple', {
        name: 'Simple',
        fields: [{ key: 'note', label: 'Note', type: 'string', required: false }],
      });
      register(adapter);
      (repository.getByOrg as any).mockResolvedValue([dbConfig('simple')]);

      const result = await service.getProviders(orgId);
      expect(result[0].isConfigured).toBe(true);
    });
  });
});
