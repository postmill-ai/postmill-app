import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BadRequestException, NotFoundException } from '@nestjs/common';

const mockRepo = {
  upsert: vi.fn(),
  getActive: vi.fn(),
  getStoredPrimary: vi.fn(),
  getByOrg: vi.fn(),
  getByIdentifier: vi.fn(),
  // 1.2: _getPinnedVersion now reads version-agnostically. Delegate to
  // getByIdentifier so per-test `getByIdentifier.mockResolvedValue(...)` covers both.
  findAnyByIdentifier: vi.fn((orgId: string, id: string) =>
    mockRepo.getByIdentifier(orgId, id),
  ),
  setActive: vi.fn(),
  delete: vi.fn(),
  getBudget: vi.fn(),
  upsertBudget: vi.fn(),
};

const mockEncryption = {
  encrypt: vi.fn((v: string) => `enc:${v}`),
  decrypt: vi.fn((v: string) => v.replace(/^enc:/, '')),
};

const mockResolution = {
  resolveAI: vi.fn(),
  resolveWriteVersion: vi.fn((_domain: string, _id: string, version?: string) => version ?? 'v1'),
  latestActiveVersion: vi.fn().mockReturnValue('v1'),
  invalidate: vi.fn(),
};

const mockKernel = {
  listManifests: vi.fn(),
  latestActive: vi.fn(),
};

const mockDefaultsSeed = {
  seedUnset: vi.fn().mockResolvedValue(undefined),
};

const mockAiSettings = {
  createAuditLog: vi.fn().mockResolvedValue(undefined),
  getOrgBudget: vi.fn().mockResolvedValue(null),
  updateOrgBudget: vi.fn().mockResolvedValue({ monthlyCap: null, dailyCap: null, alertThresholdPct: null }),
};

vi.mock('./org-ai-settings.repository', () => ({
  OrgAiSettingsRepository: vi.fn(() => mockRepo),
}));

vi.mock('@postmill-ai/nestjs-libraries/ai/defaults/defaults-cache', () => ({
  bustDefaultsCatalogCache: vi.fn(),
}));

vi.mock('@postmill-ai/nestjs-libraries/ai/defaults/defaults-seed.service', () => ({
  DefaultsSeedService: vi.fn(() => mockDefaultsSeed),
}));

vi.mock('@postmill-ai/nestjs-libraries/dtos/webhooks/webhook.url.validator', () => ({
  isSafePublicHttpsUrl: vi.fn().mockResolvedValue(true),
}));

vi.mock('@postmill-ai/nestjs-libraries/encryption/encryption.service', () => ({
  EncryptionService: vi.fn(() => mockEncryption),
}));

vi.mock('@postmill-ai/nestjs-libraries/providers/provider-resolution.service', () => ({
  ProviderResolutionService: vi.fn(() => mockResolution),
}));

vi.mock('@postmill-ai/nestjs-libraries/providers/providers.module', () => ({
  PROVIDER_KERNEL: 'PROVIDER_KERNEL',
}));

vi.mock('@postmill-ai/provider-kernel', () => ({
  ProviderKernel: vi.fn(),
  DEFAULT_VERSION: 'v1',
}));

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/media-providers/provider-credential-link.service', () => ({
  ProviderCredentialLinkService: vi.fn(),
}));

import { OrgAiSettingsService } from './org-ai-settings.service';
import { bustDefaultsCatalogCache as mockBustCache } from '@postmill-ai/nestjs-libraries/ai/defaults/defaults-cache';

describe('OrgAiSettingsService.upsert auto-activation', () => {
  let service: OrgAiSettingsService;

  beforeEach(() => {
    vi.clearAllMocks();
    mockResolution.resolveAI.mockReturnValue({
      identifier: 'openai',
      credentialFields: [{ key: 'apiKey', required: true }],
    });
    service = new OrgAiSettingsService(
      mockRepo as any,
      mockEncryption as any,
      mockResolution as any,
      mockKernel as any,
      mockDefaultsSeed as any,
      mockAiSettings as any,
    );
  });

  it('auto-activates the org first-ever LLM provider (no configs yet)', async () => {
    mockRepo.getByOrg.mockResolvedValue([]); // no provider configured before this write
    mockRepo.upsert.mockResolvedValue({ id: 'cfg-1', identifier: 'openai', version: 'v1' });
    mockRepo.getByIdentifier.mockResolvedValue({
      id: 'cfg-1',
      identifier: 'openai',
      version: 'v1',
      credentials: 'enc:{"apiKey":"sk-test"}',
    });
    mockResolution.resolveAI.mockReturnValue({
      identifier: 'openai',
      credentialFields: [{ key: 'apiKey', required: true }],
    });

    await service.upsert('org-1', 'openai', { credentials: { apiKey: 'sk-test' } });

    expect(mockRepo.setActive).toHaveBeenCalledWith('org-1', 'openai', 'v1');
  });

  it('pins the resolveWriteVersion result and invalidates the cache on upsert (1.1/1.3a)', async () => {
    mockRepo.getByOrg.mockResolvedValue([{ id: 'cfg-1', identifier: 'openai' }]);
    mockRepo.upsert.mockResolvedValue({ id: 'cfg-1' });
    mockResolution.resolveWriteVersion.mockReturnValueOnce('v2');

    await service.upsert('org-1', 'openai', { credentials: { apiKey: 'sk' }, version: 'v2' });

    expect(mockResolution.resolveWriteVersion).toHaveBeenCalledWith('ai', 'openai', 'v2');
    // 3rd positional arg is the payload; 4th is the validated version
    expect(mockRepo.upsert.mock.calls[0][3]).toBe('v2');
    expect(mockResolution.invalidate).toHaveBeenCalledWith('ai', 'openai', 'org-1');
  });

  it('propagates a rejected write version (deprecated/retired/unknown) from resolveWriteVersion (1.1)', async () => {
    mockResolution.resolveWriteVersion.mockImplementationOnce(() => {
      throw new Error('deprecated version rejects new writes');
    });
    await expect(
      service.upsert('org-1', 'openai', { credentials: { apiKey: 'sk' }, version: 'v0' }),
    ).rejects.toThrow('deprecated');
    expect(mockRepo.upsert).not.toHaveBeenCalled();
  });

  it('does not auto-activate on an established org (already has a configured provider)', async () => {
    // Anti-surprise: an org with any existing config (even none active) must never have a
    // Settings-flow re-save silently flip activation on.
    mockRepo.getByOrg.mockResolvedValue([
      { id: 'cfg-1', identifier: 'openai', isActive: false },
    ]);
    mockRepo.upsert.mockResolvedValue({ id: 'cfg-1', identifier: 'openai', version: 'v1' });
    mockResolution.resolveAI.mockReturnValue({
      identifier: 'openai',
      credentialFields: [{ key: 'apiKey', required: true }],
    });

    await service.upsert('org-1', 'openai', { credentials: { apiKey: 'sk-new' } });

    expect(mockRepo.setActive).not.toHaveBeenCalled();
  });

  it('does not steal primary when an active provider already exists', async () => {
    mockRepo.getByOrg.mockResolvedValue([
      { id: 'cfg-1', identifier: 'openai', isActive: true },
    ]);
    mockRepo.upsert.mockResolvedValue({ id: 'cfg-2', identifier: 'anthropic', version: 'v1' });

    await service.upsert('org-1', 'anthropic', { credentials: { apiKey: 'sk-test' } });

    expect(mockRepo.setActive).not.toHaveBeenCalled();
  });

  it('serializes an object extraConfig and skips encryption when no credentials', async () => {
    mockRepo.getByOrg.mockResolvedValue([{ id: 'x', identifier: 'openai' }]);
    mockRepo.upsert.mockResolvedValue({ id: 'x' });

    await service.upsert('org-1', 'openai', {
      enabled: true,
      extraConfig: { region: 'us' },
    });

    // 3rd positional arg to repo.upsert is the payload
    const payload = mockRepo.upsert.mock.calls[0][2];
    expect(payload.credentials).toBeUndefined();
    expect(payload.extraConfig).toBe(JSON.stringify({ region: 'us' }));
    expect(mockEncryption.encrypt).not.toHaveBeenCalled();
  });

  it('passes a string extraConfig through unchanged', async () => {
    mockRepo.getByOrg.mockResolvedValue([{ id: 'x', identifier: 'openai' }]);
    mockRepo.upsert.mockResolvedValue({ id: 'x' });

    await service.upsert('org-1', 'openai', { extraConfig: 'raw-string' });

    const payload = mockRepo.upsert.mock.calls[0][2];
    expect(payload.extraConfig).toBe('raw-string');
  });

  it('does not auto-activate a first provider that is missing required credentials', async () => {
    mockRepo.getByOrg.mockResolvedValue([]);
    mockRepo.upsert.mockResolvedValue({ id: 'x' });
    mockResolution.resolveAI.mockReturnValue({
      identifier: 'openai',
      credentialFields: [{ key: 'apiKey', required: true }],
    });

    // credentials present (so isFirstProvider true) but the required apiKey is blank
    await service.upsert('org-1', 'openai', { credentials: { apiKey: '   ' } });

    expect(mockRepo.setActive).not.toHaveBeenCalled();
  });

  it('swallows an auto-activation failure of the first provider', async () => {
    mockRepo.getByOrg.mockResolvedValue([]);
    mockRepo.upsert.mockResolvedValue({ id: 'x' });
    mockRepo.getByIdentifier.mockResolvedValue({
      identifier: 'openai',
      version: 'v1',
      credentials: 'enc:{"apiKey":"sk"}',
    });
    mockResolution.resolveAI.mockReturnValue({
      identifier: 'openai',
      credentialFields: [{ key: 'apiKey', required: true }],
    });
    mockRepo.setActive.mockRejectedValue(new Error('db down'));

    // Should not throw despite the setActive rejection.
    await expect(
      service.upsert('org-1', 'openai', { credentials: { apiKey: 'sk' } }),
    ).resolves.toEqual({ id: 'x' });
  });

  it('rejects an unknown provider at upsert (A-22)', async () => {
    mockResolution.resolveAI.mockReturnValue(null);

    await expect(
      service.upsert('org-1', 'ghost', { credentials: { apiKey: 'sk' } }),
    ).rejects.toThrow('Unknown provider');
    expect(mockRepo.upsert).not.toHaveBeenCalled();
  });

  it('rejects a non-public baseURL at upsert (A-22)', async () => {
    const { isSafePublicHttpsUrl } = await import(
      '@postmill-ai/nestjs-libraries/dtos/webhooks/webhook.url.validator'
    );
    (isSafePublicHttpsUrl as any).mockResolvedValueOnce(false);

    await expect(
      service.upsert('org-1', 'openai', {
        credentials: { apiKey: 'sk', baseURL: 'http://localhost:3000' },
      }),
    ).rejects.toThrow('Base URL must be a public HTTPS URL');
    expect(mockRepo.upsert).not.toHaveBeenCalled();
  });

  it('rejects an Azure resourceName that is not a DNS label at upsert', async () => {
    mockRepo.getByOrg.mockResolvedValue([]);
    mockResolution.resolveAI.mockReturnValue({
      identifier: 'azure',
      credentialFields: [
        { key: 'apiKey', required: true },
        {
          key: 'resourceName',
          label: 'Azure Resource Name',
          required: true,
          pattern: '^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$',
        },
      ],
    });

    for (const resourceName of ['127.0.0.1:8443/x#', 'evil.com/x', 'user@host', 'bad.name', 'a/b']) {
      await expect(
        service.upsert('org-1', 'azure', { credentials: { apiKey: 'sk', resourceName } }),
      ).rejects.toBeInstanceOf(BadRequestException);
    }
    expect(mockRepo.upsert).not.toHaveBeenCalled();
  });

  it('persists a valid Azure resourceName', async () => {
    mockRepo.getByOrg.mockResolvedValue([{ id: 'cfg-1', identifier: 'azure' }]);
    mockRepo.getByIdentifier.mockResolvedValue(null);
    mockRepo.upsert.mockResolvedValue({ id: 'cfg-1', identifier: 'azure', version: 'v1' });
    mockResolution.resolveAI.mockReturnValue({
      identifier: 'azure',
      credentialFields: [
        { key: 'apiKey', required: true },
        {
          key: 'resourceName',
          label: 'Azure Resource Name',
          required: true,
          pattern: '^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$',
        },
      ],
    });

    await service.upsert('org-1', 'azure', {
      credentials: { apiKey: 'sk', resourceName: 'my-openai-resource' },
    });

    expect(mockRepo.upsert).toHaveBeenCalled();
  });

  it('seeds defaults and busts catalog cache after upsert (A-22)', async () => {
    mockRepo.getByOrg.mockResolvedValue([{ id: 'cfg-1', identifier: 'openai' }]);
    mockRepo.upsert.mockResolvedValue({ id: 'cfg-1' });

    await service.upsert('org-1', 'openai', { enabled: false });

    expect(mockDefaultsSeed.seedUnset).toHaveBeenCalledWith('org-1');
    expect(mockBustCache).toHaveBeenCalledWith('org-1');
  });
});

describe('OrgAiSettingsService reads/mutations', () => {
  let service: OrgAiSettingsService;

  const adapter = {
    identifier: 'openai',
    name: 'OpenAI',
    type: 'llm',
    capabilities: ['text'],
    credentialFields: [{ key: 'apiKey', required: true }],
    validateCredentials: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockResolution.resolveAI.mockReturnValue({
      identifier: 'openai',
      credentialFields: [{ key: 'apiKey', required: true }],
    });
    service = new OrgAiSettingsService(
      mockRepo as any,
      mockEncryption as any,
      mockResolution as any,
      mockKernel as any,
      mockDefaultsSeed as any,
      mockAiSettings as any,
    );
  });

  describe('getProviders', () => {
    it('maps each registered adapter, marking configured/enabled from db config', async () => {
      mockKernel.listManifests.mockReturnValue([
        { providerId: 'openai', version: 'v1' },
        { providerId: 'openai', version: 'v2' }, // duplicate providerId → deduped
      ]);
      mockResolution.resolveAI.mockReturnValue(adapter);
      mockRepo.getByOrg.mockResolvedValue([
        {
          identifier: 'openai',
          enabled: true,
          isActive: true,
          credentials: 'enc:{"apiKey":"sk-x"}',
          defaultModel: 'gpt-4',
          reasoningModel: 'o1',
          version: 'v1',
          createdAt: null,
          updatedAt: null,
        },
      ]);

      const res = await service.getProviders('org-1');
      expect(res).toHaveLength(1);
      expect(res[0]).toMatchObject({
        identifier: 'openai',
        enabled: true,
        isActive: true,
        isConfigured: true,
        defaultModel: 'gpt-4',
      });
    });

    it('returns only non-secret stored credential values for form prefill', async () => {
      mockKernel.listManifests.mockReturnValue([{ providerId: 'qwen', version: 'v1' }]);
      mockResolution.resolveAI.mockReturnValue({
        identifier: 'qwen',
        name: 'Qwen',
        type: 'direct',
        capabilities: ['text'],
        credentialFields: [
          { key: 'apiKey', type: 'password', required: true },
          { key: 'baseURL', type: 'string', required: false },
          { key: 'serviceJson', type: 'textarea', required: false },
        ],
        validateCredentials: vi.fn(),
      });
      mockRepo.getByOrg.mockResolvedValue([
        {
          identifier: 'qwen',
          enabled: true,
          isActive: false,
          credentials:
            'enc:{"apiKey":"sk-secret","baseURL":"https://token-plan.maas.qwencloudapi.com/compatible-mode/v1","serviceJson":"{\\"private_key\\":\\"x\\"}"}',
          version: 'v1',
        },
      ]);

      const res = await service.getProviders('org-1');
      // apiKey (password) and serviceJson (textarea) never leave the server;
      // baseURL (plain string) is returned for form prefill.
      expect(res[0].credentials).toEqual({
        baseURL: 'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1',
      });
    });

    it('returns empty credentials when the provider is not configured', async () => {
      mockKernel.listManifests.mockReturnValue([{ providerId: 'openai', version: 'v1' }]);
      mockResolution.resolveAI.mockReturnValue(adapter);
      mockRepo.getByOrg.mockResolvedValue([]);

      const res = await service.getProviders('org-1');
      expect(res[0].credentials).toEqual({});
    });

    it('defaults unset fields when there is no matching db config', async () => {
      mockKernel.listManifests.mockReturnValue([{ providerId: 'openai', version: 'v1' }]);
      mockResolution.resolveAI.mockReturnValue(adapter);
      mockRepo.getByOrg.mockResolvedValue([]);

      const res = await service.getProviders('org-1');
      expect(res[0]).toMatchObject({
        enabled: false,
        isActive: false,
        isConfigured: false,
        defaultModel: '',
        reasoningModel: '',
        version: 'v1',
        createdAt: null,
        updatedAt: null,
      });
    });

    it('skips manifests whose adapter fails to resolve', async () => {
      mockKernel.listManifests.mockReturnValue([{ providerId: 'ghost', version: 'v1' }]);
      mockResolution.resolveAI.mockImplementation(() => {
        throw new Error('unregistered');
      });
      mockRepo.getByOrg.mockResolvedValue([]);

      expect(await service.getProviders('org-1')).toHaveLength(0);
    });

    it('does not report a switched-off row as Primary', async () => {
      mockKernel.listManifests.mockReturnValue([{ providerId: 'openai', version: 'v1' }]);
      mockResolution.resolveAI.mockReturnValue(adapter);
      mockRepo.getByOrg.mockResolvedValue([
        {
          identifier: 'openai',
          enabled: false,
          isActive: true,
          credentials: 'enc:{"apiKey":"sk-x"}',
          version: 'v1',
        },
      ]);

      const res = await service.getProviders('org-1');
      expect(res[0]).toMatchObject({ enabled: false, isActive: false });
    });
  });

  describe('getActiveProvider', () => {
    it('returns null when no active config', async () => {
      mockRepo.getActive.mockResolvedValue(null);
      expect(await service.getActiveProvider('org-1')).toBeNull();
    });

    it('returns null when the active provider adapter is unknown', async () => {
      mockRepo.getActive.mockResolvedValue({ identifier: 'ghost', version: 'v1', credentials: null });
      mockResolution.resolveAI.mockImplementation(() => {
        throw new Error('unregistered');
      });
      expect(await service.getActiveProvider('org-1')).toBeNull();
    });

    it('returns the decrypted active provider', async () => {
      mockRepo.getActive.mockResolvedValue({
        identifier: 'openai',
        version: null,
        enabled: true,
        isActive: true,
        defaultModel: 'gpt-4',
        reasoningModel: 'o1',
        credentials: 'enc:{"apiKey":"sk-x"}',
      });
      mockResolution.resolveAI.mockReturnValue(adapter);

      const res = await service.getActiveProvider('org-1');
      expect(res).toMatchObject({
        identifier: 'openai',
        version: 'v1',
        name: 'OpenAI',
        credentials: { apiKey: 'sk-x' },
      });
    });

    it('returns null for a switched-off row that still has isActive set', async () => {
      mockRepo.getActive.mockResolvedValue({
        identifier: 'openai',
        version: 'v1',
        enabled: false,
        isActive: true,
        defaultModel: 'gpt-4',
        credentials: 'enc:{"apiKey":"sk-x"}',
      });
      mockResolution.resolveAI.mockReturnValue(adapter);

      expect(await service.getActiveProvider('org-1')).toBeNull();
    });
  });

  describe('getByIdentifier', () => {
    it('returns null when config missing', async () => {
      mockKernel.latestActive.mockReturnValue({ manifest: { version: 'v1' } });
      mockRepo.getByIdentifier.mockResolvedValue(null);
      expect(await service.getByIdentifier('org-1', 'openai')).toBeNull();
    });

    it('returns null when adapter missing', async () => {
      mockKernel.latestActive.mockReturnValue({ manifest: { version: 'v1' } });
      mockRepo.getByIdentifier.mockResolvedValue({ identifier: 'openai', version: 'v1', credentials: null });
      mockResolution.resolveAI.mockImplementation(() => {
        throw new Error('x');
      });
      expect(await service.getByIdentifier('org-1', 'openai')).toBeNull();
    });

    it('returns the decrypted config with defaulted models', async () => {
      mockRepo.getByIdentifier.mockResolvedValue({
        identifier: 'openai',
        version: 'v2',
        enabled: true,
        isActive: false,
        defaultModel: null,
        reasoningModel: null,
        credentials: 'enc:{"apiKey":"sk-x"}',
      });
      mockResolution.resolveAI.mockReturnValue(adapter);

      const res = await service.getByIdentifier('org-1', 'openai', 'v2');
      expect(res).toMatchObject({
        version: 'v2',
        defaultModel: '',
        reasoningModel: '',
        credentials: { apiKey: 'sk-x' },
      });
    });
  });

  describe('setActive', () => {
    it('throws NotFoundException when the provider is not configured', async () => {
      mockKernel.latestActive.mockReturnValue({ manifest: { version: 'v1' } });
      mockRepo.getByIdentifier.mockResolvedValue(null);
      await expect(service.setActive('org-1', 'openai')).rejects.toThrow(NotFoundException);
      await expect(service.setActive('org-1', 'openai')).rejects.toThrow(
        'Provider "openai" not configured for this organization',
      );
    });

    it('throws when the provider adapter is unknown', async () => {
      mockKernel.latestActive.mockReturnValue({ manifest: { version: 'v1' } });
      mockRepo.getByIdentifier.mockResolvedValue({ identifier: 'openai', version: 'v1', credentials: 'enc:{}' });
      mockResolution.resolveAI.mockImplementation(() => {
        throw new Error('x');
      });
      await expect(service.setActive('org-1', 'openai')).rejects.toThrow('Unknown provider');
    });

    it('throws when required credentials are missing', async () => {
      mockKernel.latestActive.mockReturnValue({ manifest: { version: 'v1' } });
      mockRepo.getByIdentifier.mockResolvedValue({ identifier: 'openai', version: 'v1', credentials: 'enc:{}' });
      mockResolution.resolveAI.mockReturnValue(adapter);
      await expect(service.setActive('org-1', 'openai')).rejects.toThrow('not fully configured');
    });

    it('activates when fully configured', async () => {
      mockKernel.latestActive.mockReturnValue({ manifest: { version: 'v1' } });
      mockRepo.getByIdentifier.mockResolvedValue({ identifier: 'openai', version: 'v1', credentials: 'enc:{"apiKey":"sk-x"}' });
      mockResolution.resolveAI.mockReturnValue(adapter);
      mockRepo.setActive.mockResolvedValue({ ok: true });
      await service.setActive('org-1', 'openai');
      expect(mockRepo.setActive).toHaveBeenCalledWith('org-1', 'openai', 'v1');
    });

    it('seeds defaults and busts catalog cache after setActive (A-22)', async () => {
      mockKernel.latestActive.mockReturnValue({ manifest: { version: 'v1' } });
      mockRepo.getByIdentifier.mockResolvedValue({ identifier: 'openai', version: 'v1', credentials: 'enc:{"apiKey":"sk-x"}' });
      mockResolution.resolveAI.mockReturnValue(adapter);
      mockRepo.setActive.mockResolvedValue({ ok: true });

      await service.setActive('org-1', 'openai');

      expect(mockDefaultsSeed.seedUnset).toHaveBeenCalledWith('org-1');
      expect(mockBustCache).toHaveBeenCalledWith('org-1');
    });
  });

  describe('testConnection', () => {
    it('throws NotFoundException when not configured and no inline credentials are supplied', async () => {
      mockRepo.getByIdentifier.mockResolvedValue(null);
      await expect(service.testConnection('org-1', 'openai')).rejects.toThrow(NotFoundException);
      await expect(service.testConnection('org-1', 'openai')).rejects.toThrow(
        'Provider "openai" not configured for this organization',
      );
    });

    it('throws when adapter unknown', async () => {
      mockRepo.getByIdentifier.mockResolvedValue({ identifier: 'openai', version: null, credentials: 'enc:{}' });
      mockResolution.resolveAI.mockImplementation(() => {
        throw new Error('x');
      });
      await expect(service.testConnection('org-1', 'openai')).rejects.toThrow('Unknown provider');
    });

    it('validates credentials with the resolved adapter', async () => {
      mockRepo.getByIdentifier.mockResolvedValue({ identifier: 'openai', version: 'v1', credentials: 'enc:{"apiKey":"sk-x"}' });
      const validate = vi.fn().mockResolvedValue({ valid: true });
      mockResolution.resolveAI.mockReturnValue({ ...adapter, validateCredentials: validate });
      const res = await service.testConnection('org-1', 'openai');
      expect(validate).toHaveBeenCalledWith({ apiKey: 'sk-x' });
      expect(res).toEqual({ valid: true });
    });

    it('validates candidate credentials when supplied (A-22)', async () => {
      const validate = vi.fn().mockResolvedValue({ valid: true });
      mockResolution.resolveAI.mockReturnValue({ ...adapter, validateCredentials: validate });

      const res = await service.testConnection('org-1', 'openai', {
        apiKey: 'candidate',
        baseURL: 'https://api.example.com',
      });

      expect(validate).toHaveBeenCalledWith({
        apiKey: 'candidate',
        baseURL: 'https://api.example.com',
      });
      expect(res).toEqual({ valid: true });
    });
  });

  describe('delete + budget pass-throughs', () => {
    it('delete resolves the pinned version, deletes that row, and invalidates the cache (1.4/1.3a)', async () => {
      mockRepo.getByIdentifier.mockResolvedValue({ identifier: 'openai', version: 'v2' });
      mockRepo.delete.mockResolvedValue({ ok: true });
      await service.delete('org-1', 'openai');
      expect(mockRepo.delete).toHaveBeenCalledWith('org-1', 'openai', 'v2');
      expect(mockResolution.invalidate).toHaveBeenCalledWith('ai', 'openai', 'org-1');
    });

    it('busts catalog cache after delete (A-22)', async () => {
      mockRepo.getByIdentifier.mockResolvedValue({ identifier: 'openai', version: 'v1' });
      mockRepo.delete.mockResolvedValue({ ok: true });
      await service.delete('org-1', 'openai');
      expect(mockBustCache).toHaveBeenCalledWith('org-1');
    });

    it('getBudget reads the org-wide ceiling from AiSettingsService', async () => {
      mockAiSettings.getOrgBudget.mockResolvedValue({ monthlyCap: 10, dailyCap: null, alertThresholdPct: null });
      expect(await service.getBudget('org-1')).toEqual({ monthlyCap: 10, dailyCap: null, alertThresholdPct: null });
      expect(mockAiSettings.getOrgBudget).toHaveBeenCalledWith('org-1');
    });

    it('updateBudget patches only the fields present, audits the change, and invalidates the gate cache', async () => {
      mockAiSettings.getOrgBudget.mockResolvedValue({ monthlyCap: 10, dailyCap: null, alertThresholdPct: null });
      mockAiSettings.updateOrgBudget.mockResolvedValue({ monthlyCap: 10, dailyCap: 5, alertThresholdPct: null });
      const budget = { invalidateOrgCaps: vi.fn(), invalidateProviderCaps: vi.fn() };
      const svc = new OrgAiSettingsService(
        mockRepo as any,
        mockEncryption as any,
        mockResolution as any,
        mockKernel as any,
        mockDefaultsSeed as any,
        mockAiSettings as any,
        undefined,
        budget as any,
      );

      const result = await svc.updateBudget('org-1', { dailyCap: 5 });

      expect(mockAiSettings.updateOrgBudget).toHaveBeenCalledWith('org-1', { dailyCap: 5 });
      expect(result).toEqual({ monthlyCap: 10, dailyCap: 5, alertThresholdPct: null });
      expect(mockAiSettings.createAuditLog).toHaveBeenCalledWith({
        action: 'org_budget_updated',
        detail: JSON.stringify({ organizationId: 'org-1', changes: { dailyCap: { old: null, new: 5 } } }),
      });
      expect(budget.invalidateOrgCaps).toHaveBeenCalledWith('org-1');
    });

    it('updateBudget with enabled:false clears all three caps', async () => {
      mockAiSettings.getOrgBudget.mockResolvedValue({ monthlyCap: 10, dailyCap: 5, alertThresholdPct: 0.5 });
      mockAiSettings.updateOrgBudget.mockResolvedValue({ monthlyCap: null, dailyCap: null, alertThresholdPct: null });

      await service.updateBudget('org-1', { enabled: false, monthlyCap: 99 });

      expect(mockAiSettings.updateOrgBudget).toHaveBeenCalledWith('org-1', {
        monthlyCap: null,
        dailyCap: null,
        alertThresholdPct: null,
      });
    });

    it('updateBudget writes no audit row when nothing changed', async () => {
      mockAiSettings.createAuditLog.mockClear();
      mockAiSettings.getOrgBudget.mockResolvedValue({ monthlyCap: 10, dailyCap: null, alertThresholdPct: null });
      mockAiSettings.updateOrgBudget.mockResolvedValue({ monthlyCap: 10, dailyCap: null, alertThresholdPct: null });

      await service.updateBudget('org-1', { monthlyCap: 10 });

      expect(mockAiSettings.createAuditLog).not.toHaveBeenCalled();
    });
  });

  describe('credential decryption', () => {
    it('treats undecryptable credentials as not configured', async () => {
      mockKernel.listManifests.mockReturnValue([{ providerId: 'openai', version: 'v1' }]);
      mockResolution.resolveAI.mockReturnValue(adapter);
      mockEncryption.decrypt.mockImplementationOnce(() => {
        throw new Error('bad key');
      });
      mockRepo.getByOrg.mockResolvedValue([{ identifier: 'openai', credentials: 'enc:garbage' }]);

      const res = await service.getProviders('org-1');
      expect(res[0].isConfigured).toBe(false);
    });

    it('_resolveVersion falls back to DEFAULT_VERSION when kernel has no active', async () => {
      mockKernel.latestActive.mockReturnValue(undefined);
      mockRepo.getByIdentifier.mockResolvedValue(null);
      // exercises the `latest?.manifest.version ?? DEFAULT_VERSION` fallback
      await service.getByIdentifier('org-1', 'openai');
      expect(mockRepo.getByIdentifier).toHaveBeenCalledWith('org-1', 'openai', 'v1');
    });
  });

  describe('budget fields', () => {
    it('persists budget columns through upsert', async () => {
      mockRepo.getByOrg.mockResolvedValue([{ id: 'cfg-1', identifier: 'openai' }]);
      mockRepo.getByIdentifier.mockResolvedValue({
        identifier: 'openai',
        version: 'v1',
        budgetMonthlyCap: null,
        budgetDailyCap: null,
        budgetAlertThresholdPct: null,
      });
      mockRepo.upsert.mockResolvedValue({ id: 'cfg-1' });

      await service.upsert('org-1', 'openai', {
        credentials: { apiKey: 'sk' },
        budgetMonthlyCap: 100,
        budgetDailyCap: 10,
        budgetAlertThresholdPct: 0.85,
      });

      const payload = mockRepo.upsert.mock.calls[0][2];
      expect(payload).toMatchObject({
        budgetMonthlyCap: 100,
        budgetDailyCap: 10,
        budgetAlertThresholdPct: 0.85,
      });
    });

    it('writes an audit log when a budget column changes', async () => {
      mockRepo.getByOrg.mockResolvedValue([{ id: 'cfg-1', identifier: 'openai' }]);
      mockRepo.getByIdentifier.mockResolvedValue({
        identifier: 'openai',
        version: 'v1',
        budgetMonthlyCap: 50,
        budgetDailyCap: 5,
        budgetAlertThresholdPct: 0.8,
      });
      mockRepo.upsert.mockResolvedValue({
        identifier: 'openai',
        version: 'v1',
        budgetMonthlyCap: 100,
        budgetDailyCap: 5,
        budgetAlertThresholdPct: 0.9,
      });

      await service.upsert('org-1', 'openai', {
        budgetMonthlyCap: 100,
        budgetAlertThresholdPct: 0.9,
      });

      expect(mockAiSettings.createAuditLog).toHaveBeenCalledTimes(1);
      const call = mockAiSettings.createAuditLog.mock.calls[0][0];
      expect(call.action).toBe('provider_budget_updated');
      const detail = JSON.parse(call.detail);
      expect(detail).toMatchObject({
        organizationId: 'org-1',
        identifier: 'openai',
        version: 'v1',
        changes: {
          budgetMonthlyCap: { old: 50, new: 100 },
          budgetAlertThresholdPct: { old: 0.8, new: 0.9 },
        },
      });
      // unchanged field must not appear in the audit
      expect(detail.changes).not.toHaveProperty('budgetDailyCap');
    });

    it('does not write an audit log when budget columns are unchanged', async () => {
      mockRepo.getByOrg.mockResolvedValue([{ id: 'cfg-1', identifier: 'openai' }]);
      mockRepo.getByIdentifier.mockResolvedValue({
        identifier: 'openai',
        version: 'v1',
        budgetMonthlyCap: 100,
        budgetDailyCap: 10,
        budgetAlertThresholdPct: 0.85,
      });
      mockRepo.upsert.mockResolvedValue({
        identifier: 'openai',
        version: 'v1',
        budgetMonthlyCap: 100,
        budgetDailyCap: 10,
        budgetAlertThresholdPct: 0.85,
      });

      await service.upsert('org-1', 'openai', {
        budgetMonthlyCap: 100,
      });

      expect(mockAiSettings.createAuditLog).not.toHaveBeenCalled();
    });

    it('setActive copies budget from the previously active row when target is null', async () => {
      mockKernel.latestActive.mockReturnValue({ manifest: { version: 'v1' } });
      mockRepo.getByIdentifier.mockResolvedValue({
        identifier: 'openai',
        version: 'v1',
        credentials: 'enc:{"apiKey":"sk-x"}',
        budgetMonthlyCap: null,
        budgetDailyCap: null,
        budgetAlertThresholdPct: null,
      });
      mockRepo.getStoredPrimary.mockResolvedValue({
        identifier: 'openai',
        version: 'v2',
        budgetMonthlyCap: 250,
        budgetDailyCap: 25,
        budgetAlertThresholdPct: 0.88,
      });
      mockRepo.upsert.mockResolvedValue({ ok: true });
      mockRepo.setActive.mockResolvedValue({ ok: true });

      await service.setActive('org-1', 'openai');

      expect(mockRepo.upsert).toHaveBeenCalledWith(
        'org-1',
        'openai',
        {
          budgetMonthlyCap: 250,
          budgetDailyCap: 25,
          budgetAlertThresholdPct: 0.88,
        },
        'v1',
      );
      expect(mockRepo.setActive).toHaveBeenCalledWith('org-1', 'openai', 'v1');
    });

    it('setActive does not overwrite budget already present on the target row', async () => {
      mockKernel.latestActive.mockReturnValue({ manifest: { version: 'v1' } });
      mockRepo.getByIdentifier.mockResolvedValue({
        identifier: 'openai',
        version: 'v1',
        credentials: 'enc:{"apiKey":"sk-x"}',
        budgetMonthlyCap: 75,
        budgetDailyCap: 7,
        budgetAlertThresholdPct: 0.75,
      });
      mockRepo.getStoredPrimary.mockResolvedValue({
        identifier: 'openai',
        version: 'v2',
        budgetMonthlyCap: 250,
        budgetDailyCap: 25,
        budgetAlertThresholdPct: 0.88,
      });
      mockRepo.setActive.mockResolvedValue({ ok: true });

      await service.setActive('org-1', 'openai');

      // No intermediate budget upsert because every column is already set.
      expect(mockRepo.upsert).not.toHaveBeenCalled();
      expect(mockRepo.setActive).toHaveBeenCalledWith('org-1', 'openai', 'v1');
    });

    it('carries the budget from a switched-off stored primary when another provider becomes primary', async () => {
      mockKernel.latestActive.mockReturnValue({ manifest: { version: 'v1' } });
      mockResolution.resolveAI.mockReturnValue({
        identifier: 'openai',
        credentialFields: [{ key: 'apiKey', required: true }],
      });
      mockRepo.getByIdentifier.mockResolvedValue({
        identifier: 'openai',
        version: 'v1',
        credentials: 'enc:{"apiKey":"sk-x"}',
        budgetMonthlyCap: null,
        budgetDailyCap: null,
        budgetAlertThresholdPct: null,
      });
      // Runtime-active lookup excludes the switched-off row...
      mockRepo.getActive.mockResolvedValue(null);
      // ...but its stored Primary flag still holds the org's cap.
      mockRepo.getStoredPrimary.mockResolvedValue({
        identifier: 'openai',
        version: 'v2',
        enabled: false,
        isActive: true,
        budgetMonthlyCap: 250,
        budgetDailyCap: 25,
        budgetAlertThresholdPct: 0.88,
      });
      mockRepo.upsert.mockResolvedValue({ ok: true });
      mockRepo.setActive.mockResolvedValue({ ok: true });

      await service.setActive('org-1', 'openai');

      expect(mockRepo.getStoredPrimary).toHaveBeenCalledWith('org-1');
      expect(mockRepo.upsert).toHaveBeenCalledWith(
        'org-1',
        'openai',
        {
          budgetMonthlyCap: 250,
          budgetDailyCap: 25,
          budgetAlertThresholdPct: 0.88,
        },
        'v1',
      );
    });

    it('exposes budget fields in getProviders', async () => {
      mockKernel.listManifests.mockReturnValue([{ providerId: 'openai', version: 'v1' }]);
      mockResolution.resolveAI.mockReturnValue(adapter);
      mockRepo.getByOrg.mockResolvedValue([
        {
          identifier: 'openai',
          enabled: true,
          isActive: true,
          credentials: 'enc:{"apiKey":"sk"}',
          defaultModel: 'gpt-4',
          reasoningModel: 'o1',
          version: 'v1',
          budgetMonthlyCap: 100,
          budgetDailyCap: 10,
          budgetAlertThresholdPct: 0.85,
          createdAt: null,
          updatedAt: null,
        },
      ]);

      const res = await service.getProviders('org-1');
      expect(res[0]).toMatchObject({
        budgetMonthlyCap: 100,
        budgetDailyCap: 10,
        budgetAlertThresholdPct: 0.85,
      });
    });
  });
});
