import 'reflect-metadata';
import { BadRequestException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { RagController } from './rag.controller';
import { REQUIRE_PERMISSION_KEY } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { SuperAdminGuard } from '@postmill-ai/backend/services/auth/rbac/super-admin.guard';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import {
  SaveRagSettingsBodyDto,
  TestRagConnectionBodyDto,
} from '@postmill-ai/backend/dtos/rag/rag-settings.dto';

const PIPE = { whitelist: true, forbidNonWhitelisted: true } as const;

const ragService = {
  getStatus: vi.fn(),
  indexContent: vi.fn(),
  getItems: vi.fn(),
  deleteItem: vi.fn(),
  search: vi.fn(),
  backfill: vi.fn(),
  setOrgRagEnabled: vi.fn(),
  testConnection: vi.fn(),
  refreshSettings: vi.fn(),
};
const settingsManager = {
  getSettings: vi.fn().mockResolvedValue({ ragSettings: { enabled: true } }),
  refreshCache: vi.fn(),
};
const settingsService = { upsertSystemSettings: vi.fn() };
const controller = new RagController(
  ragService as any,
  settingsManager as any,
  settingsService as any,
);
const org = { id: 'org-1' } as any;
const user = { id: 'user-1' } as any;
const superAdmin = { id: 'root', isSuperAdmin: true } as any;

describe('RagController Brand Kit contract', () => {
  it('gates brand reads/writes and deployment settings separately', () => {
    expect(Reflect.getMetadata(REQUIRE_PERMISSION_KEY, controller.indexContent)).toEqual({ resource: 'brands', action: 'update' });
    expect(Reflect.getMetadata(REQUIRE_PERMISSION_KEY, controller.search)).toEqual({ resource: 'brands', action: 'read' });
    expect(Reflect.getMetadata(REQUIRE_PERMISSION_KEY, controller.setEnabled)).toEqual({ resource: 'ai-config', action: 'update' });
    for (const handler of [controller.getSettings, controller.saveSettings, controller.testConnection]) {
      expect(Reflect.getMetadata(REQUIRE_PERMISSION_KEY, handler)).toEqual({ resource: 'ai-config', action: 'update' });
      expect(Reflect.getMetadata(GUARDS_METADATA, handler)).toContain(SuperAdminGuard);
    }
  });

  it('passes the selected brand through indexing and search', async () => {
    await controller.indexContent(org, user, { sourceType: 'text', sourceId: 'source-1', content: 'Fact', brandId: 'brand-1' });
    expect(ragService.indexContent).toHaveBeenCalledWith({
      organizationId: 'org-1', sourceType: 'text', sourceId: 'source-1', content: 'Fact', brandProfileId: 'brand-1',
    });
    await controller.search(org, { query: 'Fact', brandId: 'brand-1' });
    expect(ragService.search).toHaveBeenCalledWith({ organizationId: 'org-1', query: 'Fact', limit: 10, brandProfileId: 'brand-1' });
    await controller.triggerBackfill(org, user, { brandId: 'brand-1' });
    expect(ragService.backfill).toHaveBeenCalledWith('org-1', 'user-1', 'brand-1');
  });

  it('passes the explicit legacy scope through list and delete', async () => {
    await controller.listItems(org, '0', '20', undefined, undefined, 'unassigned');
    expect(ragService.getItems).toHaveBeenCalledWith('org-1', expect.objectContaining({ unassigned: true }));
    await controller.deleteItem(org, 'text', 'legacy-1', undefined, 'unassigned');
    expect(ragService.deleteItem).toHaveBeenCalledWith('org-1', 'text', 'legacy-1', undefined, true);
  });

  it('rejects platform settings for an org admin and allows a super-admin', async () => {
    await expect(controller.saveSettings(user, { enabled: true })).rejects.toMatchObject({ status: 403 });
    expect(settingsService.upsertSystemSettings).not.toHaveBeenCalled();
    await controller.saveSettings(superAdmin, { enabled: true });
    expect(settingsService.upsertSystemSettings).toHaveBeenCalledWith(expect.objectContaining({
      ragSettings: expect.objectContaining({ enabled: true }),
    }));
    expect(ragService.refreshSettings).toHaveBeenCalled();
  });

  it('returns settings without legacy auto-index fields', async () => {
    settingsManager.getSettings.mockResolvedValueOnce({
      ragSettings: {
        enabled: true,
        vectorStore: 'qdrant',
        qdrantUrl: 'https://qdrant.example.test',
        qdrantCollection: 'knowledge',
        embeddingDimension: 1536,
        chunkSize: 600,
        chunkOverlap: 125,
        autoIndex: true,
        autoIndexSources: ['https://example.test/blog/*'],
      },
    });
    ragService.getStatus.mockResolvedValueOnce({ enabled: true, organizationEnabled: true });

    const result = await controller.getSettings(org, superAdmin);

    expect(result).toMatchObject({
      enabled: true,
      vectorStore: 'qdrant',
      qdrantUrl: 'https://qdrant.example.test',
      qdrantCollection: 'knowledge',
      embeddingDimension: 1536,
      chunkSize: 600,
      chunkOverlap: 125,
    });
    expect(result).not.toHaveProperty('autoIndex');
    expect(result).not.toHaveProperty('autoIndexSources');
  });

  it('returns the configured RAG embedding model', async () => {
    settingsManager.getSettings.mockResolvedValueOnce({
      ragSettings: { enabled: true, embeddingModel: 'text-embedding-3-large' },
    });
    ragService.getStatus.mockResolvedValueOnce({ enabled: true, organizationEnabled: true });

    const result = await controller.getSettings(org, superAdmin);

    expect(result).toMatchObject({ embeddingModel: 'text-embedding-3-large' });
  });

  it('exposes an empty embedding model when the override is unset', async () => {
    settingsManager.getSettings.mockResolvedValueOnce({
      ragSettings: { enabled: true },
    });
    ragService.getStatus.mockResolvedValueOnce({ enabled: true, organizationEnabled: true });

    const result = await controller.getSettings(org, superAdmin);

    expect(result).toMatchObject({ embeddingModel: '' });
  });

  it('persists a trimmed embedding model override and clears it on empty', async () => {
    await controller.saveSettings(superAdmin, { embeddingModel: '  text-embedding-3-small  ' });
    expect(settingsService.upsertSystemSettings.mock.calls.at(-1)[0].ragSettings).toMatchObject({
      embeddingModel: 'text-embedding-3-small',
    });

    await controller.saveSettings(superAdmin, { embeddingModel: '   ' });
    expect(settingsService.upsertSystemSettings.mock.calls.at(-1)[0].ragSettings).not.toHaveProperty(
      'embeddingModel',
    );
  });

  it('clears an existing embedding model override when null is supplied', async () => {
    settingsManager.getSettings.mockResolvedValueOnce({
      ragSettings: { enabled: true, embeddingModel: 'text-embedding-3-large' },
    });

    await controller.saveSettings(superAdmin, { embeddingModel: null });

    const saved = settingsService.upsertSystemSettings.mock.calls.at(-1)[0];
    expect(saved.ragSettings).not.toHaveProperty('embeddingModel');
  });

  it('does not throw on a non-string embedding model if validation is bypassed', async () => {
    await expect(
      controller.saveSettings(superAdmin, { embeddingModel: 123 as any }),
    ).resolves.toEqual({ success: true });
  });

  it('does not persist auto-index fields when saving settings', async () => {
    await controller.saveSettings(superAdmin, {
      enabled: true,
      autoIndex: true,
      autoIndexSources: ['https://example.test/blog/*'],
    } as any);

    const saved = settingsService.upsertSystemSettings.mock.calls.at(-1)[0];
    expect(saved.ragSettings).not.toHaveProperty('autoIndex');
    expect(saved.ragSettings).not.toHaveProperty('autoIndexSources');
  });

  it('preserves a disabled Knowledge response as a client error', async () => {
    ragService.indexContent.mockRejectedValueOnce(new BadRequestException('RAG is not enabled for this organization'));
    await expect(controller.indexContent(org, user, { sourceType: 'text', content: 'Fact' }))
      .rejects.toMatchObject({ status: 400 });
  });

  it('persists false as false, not inherit', async () => {
    await controller.setEnabled(org, { enabled: false });
    expect(ragService.setOrgRagEnabled).toHaveBeenCalledWith('org-1', false);
  });

  it('clears a stored vector-store secret when an empty string is supplied', async () => {
    settingsManager.getSettings.mockResolvedValueOnce({
      secretSettings: { qdrantApiKey: 'old-key', pgUrl: 'old-url', pineconeApiKey: 'old-key' },
    });

    await controller.saveSettings(superAdmin, {
      enabled: true,
      qdrantApiKey: '',
      pgUrl: '',
      pineconeApiKey: '',
    });

    const saved = settingsService.upsertSystemSettings.mock.calls.at(-1)[0];
    expect(saved.secretSettings).toMatchObject({
      qdrantApiKey: '',
      pgUrl: '',
      pineconeApiKey: '',
    });
  });

  it('leaves secrets unchanged when they are omitted', async () => {
    settingsManager.getSettings.mockResolvedValueOnce({
      secretSettings: { qdrantApiKey: 'old-key', pgUrl: 'old-url', pineconeApiKey: 'old-key' },
    });

    await controller.saveSettings(superAdmin, { enabled: true });

    const saved = settingsService.upsertSystemSettings.mock.calls.at(-1)[0];
    expect(saved.secretSettings).toMatchObject({
      qdrantApiKey: 'old-key',
      pgUrl: 'old-url',
      pineconeApiKey: 'old-key',
    });
  });

  it('clears only the supplied secret and preserves the rest of the secret blob', async () => {
    settingsManager.getSettings.mockResolvedValueOnce({
      ragSettings: { enabled: true, qdrantApiKey: 'legacy-key' },
      secretSettings: {
        qdrantApiKey: 'old-key',
        pgUrl: 'old-url',
        pineconeApiKey: 'old-key',
        otelHeaders: 'Bearer token',
      },
    });

    await controller.saveSettings(superAdmin, { enabled: true, qdrantApiKey: '' });

    const saved = settingsService.upsertSystemSettings.mock.calls.at(-1)[0];
    expect(saved.secretSettings).toEqual({
      qdrantApiKey: '',
      pgUrl: 'old-url',
      pineconeApiKey: 'old-key',
      otelHeaders: 'Bearer token',
    });
    // A clear must not resurrect a secret from the legacy plaintext blob.
    expect(saved.ragSettings).not.toHaveProperty('qdrantApiKey');
  });

  it('clears stored secrets supplied as null', async () => {
    settingsManager.getSettings.mockResolvedValueOnce({
      secretSettings: { qdrantApiKey: 'old-key', pgUrl: 'old-url', pineconeApiKey: 'old-key' },
    });

    await controller.saveSettings(superAdmin, {
      enabled: true,
      qdrantApiKey: null,
      pgUrl: null,
      pineconeApiKey: null,
    });

    const saved = settingsService.upsertSystemSettings.mock.calls.at(-1)[0];
    expect(saved.secretSettings).toMatchObject({
      qdrantApiKey: '',
      pgUrl: '',
      pineconeApiKey: '',
    });
  });

  it('tests the connection with explicitly cleared secrets instead of the stored ones', async () => {
    settingsManager.getSettings.mockResolvedValueOnce({
      secretSettings: {
        qdrantApiKey: 'stored-key',
        pgUrl: 'postgres://stored',
        pineconeApiKey: 'stored-pine',
      },
    });

    await controller.testConnection(superAdmin, {
      vectorStore: 'qdrant',
      qdrantApiKey: '',
      pgUrl: '',
      pineconeApiKey: '',
    });

    expect(ragService.testConnection.mock.calls.at(-1)[0]).toMatchObject({
      qdrantApiKey: '',
      pgUrl: '',
      pineconeApiKey: '',
    });
  });

  it('falls back to stored secrets when the connection test omits them', async () => {
    settingsManager.getSettings.mockResolvedValueOnce({
      secretSettings: {
        qdrantApiKey: 'stored-key',
        pgUrl: 'postgres://stored',
        pineconeApiKey: 'stored-pine',
      },
    });

    await controller.testConnection(superAdmin, { vectorStore: 'qdrant' });

    expect(ragService.testConnection.mock.calls.at(-1)[0]).toMatchObject({
      qdrantApiKey: 'stored-key',
      pgUrl: 'postgres://stored',
      pineconeApiKey: 'stored-pine',
    });
  });

  it('treats null connection-test secrets as cleared', async () => {
    settingsManager.getSettings.mockResolvedValueOnce({
      secretSettings: {
        qdrantApiKey: 'stored-key',
        pgUrl: 'postgres://stored',
        pineconeApiKey: 'stored-pine',
      },
    });

    await controller.testConnection(superAdmin, {
      vectorStore: 'qdrant',
      qdrantApiKey: null,
      pgUrl: null,
      pineconeApiKey: null,
    });

    expect(ragService.testConnection.mock.calls.at(-1)[0]).toMatchObject({
      qdrantApiKey: '',
      pgUrl: '',
      pineconeApiKey: '',
    });
  });

  it('migrates a legacy plaintext-only secret into the encrypted blob before stripping it', async () => {
    settingsManager.getSettings.mockResolvedValueOnce({
      ragSettings: {
        enabled: true,
        vectorStore: 'qdrant',
        qdrantUrl: 'https://qdrant.example.test',
        qdrantApiKey: 'legacy-qdrant-key',
        pgUrl: 'postgres://user:pass@db.example.test:5432/postmill',
        pineconeApiKey: 'legacy-pinecone-key',
      },
    });

    await controller.saveSettings(superAdmin, { enabled: true });

    const saved = settingsService.upsertSystemSettings.mock.calls.at(-1)[0];
    expect(saved.secretSettings).toEqual({
      qdrantApiKey: 'legacy-qdrant-key',
      pgUrl: 'postgres://user:pass@db.example.test:5432/postmill',
      pineconeApiKey: 'legacy-pinecone-key',
    });
    for (const field of ['qdrantApiKey', 'pgUrl', 'pineconeApiKey']) {
      expect(saved.ragSettings).not.toHaveProperty(field);
    }
  });

  it('keeps the encrypted copy when a legacy plaintext secret also exists', async () => {
    settingsManager.getSettings.mockResolvedValueOnce({
      ragSettings: { enabled: true, qdrantApiKey: 'legacy-key' },
      secretSettings: { qdrantApiKey: 'encrypted-key' },
    });

    await controller.saveSettings(superAdmin, { enabled: true });

    const saved = settingsService.upsertSystemSettings.mock.calls.at(-1)[0];
    expect(saved.secretSettings.qdrantApiKey).toBe('encrypted-key');
    expect(saved.ragSettings).not.toHaveProperty('qdrantApiKey');
  });

  it('replaces a legacy plaintext secret with a newly supplied one', async () => {
    settingsManager.getSettings.mockResolvedValueOnce({
      ragSettings: { enabled: true, pgUrl: 'postgres://legacy@db.example.test/postmill' },
    });

    await controller.saveSettings(superAdmin, { enabled: true, pgUrl: 'postgres://new@db.example.test/postmill' });

    const saved = settingsService.upsertSystemSettings.mock.calls.at(-1)[0];
    expect(saved.secretSettings.pgUrl).toBe('postgres://new@db.example.test/postmill');
    expect(saved.ragSettings).not.toHaveProperty('pgUrl');
  });

  it('does not resurrect a cleared legacy plaintext secret', async () => {
    settingsManager.getSettings.mockResolvedValueOnce({
      ragSettings: { enabled: true, pineconeApiKey: 'legacy-key' },
    });

    await controller.saveSettings(superAdmin, { enabled: true, pineconeApiKey: '' });

    const saved = settingsService.upsertSystemSettings.mock.calls.at(-1)[0];
    expect(saved.secretSettings.pineconeApiKey).toBe('');
    expect(saved.ragSettings).not.toHaveProperty('pineconeApiKey');
  });

  it('tests with a legacy plaintext secret that runtime indexing still uses', async () => {
    settingsManager.getSettings.mockResolvedValueOnce({
      ragSettings: {
        enabled: true,
        vectorStore: 'qdrant',
        qdrantUrl: 'http://qdrant:6333',
        qdrantApiKey: 'legacy-key',
        pgUrl: 'postgres://legacy',
        pineconeApiKey: 'legacy-pine',
      },
    });

    await controller.testConnection(superAdmin, { vectorStore: 'qdrant' });

    expect(ragService.testConnection.mock.calls.at(-1)[0]).toMatchObject({
      qdrantApiKey: 'legacy-key',
      pgUrl: 'postgres://legacy',
      pineconeApiKey: 'legacy-pine',
    });
  });

  it('prefers encrypted stored secrets over legacy plaintext ones', async () => {
    settingsManager.getSettings.mockResolvedValueOnce({
      secretSettings: {
        qdrantApiKey: 'encrypted-key',
        pgUrl: 'postgres://encrypted',
        pineconeApiKey: 'encrypted-pine',
      },
      ragSettings: {
        enabled: true,
        vectorStore: 'qdrant',
        qdrantUrl: 'http://qdrant:6333',
        qdrantApiKey: 'legacy-key',
        pgUrl: 'postgres://legacy',
        pineconeApiKey: 'legacy-pine',
      },
    });

    await controller.testConnection(superAdmin, { vectorStore: 'qdrant' });

    expect(ragService.testConnection.mock.calls.at(-1)[0]).toMatchObject({
      qdrantApiKey: 'encrypted-key',
      pgUrl: 'postgres://encrypted',
      pineconeApiKey: 'encrypted-pine',
    });
  });

  it('uses a secret supplied for this test over either stored source', async () => {
    settingsManager.getSettings.mockResolvedValueOnce({
      secretSettings: { qdrantApiKey: 'encrypted-key' },
      ragSettings: { enabled: true, qdrantApiKey: 'legacy-key' },
    });

    await controller.testConnection(superAdmin, {
      vectorStore: 'qdrant',
      qdrantApiKey: 'candidate-key',
    });

    expect(ragService.testConnection.mock.calls.at(-1)[0]).toMatchObject({
      qdrantApiKey: 'candidate-key',
    });
  });

  it('preserves unrelated encrypted settings while migrating missing legacy secrets', async () => {
    settingsManager.getSettings.mockResolvedValueOnce({
      ragSettings: {
        enabled: true,
        qdrantApiKey: 'legacy-qdrant-key',
        pgUrl: 'postgres://legacy@db.example.test/postmill',
      },
      secretSettings: {
        qdrantApiKey: 'encrypted-qdrant-key',
        otelHeaders: '{"x-api-key":"secret"}',
      },
    });

    await controller.saveSettings(superAdmin, { enabled: true });

    const saved = settingsService.upsertSystemSettings.mock.calls.at(-1)[0];
    expect(saved.secretSettings).toEqual({
      qdrantApiKey: 'encrypted-qdrant-key',
      otelHeaders: '{"x-api-key":"secret"}',
      pgUrl: 'postgres://legacy@db.example.test/postmill',
    });
    expect(saved.ragSettings).not.toHaveProperty('qdrantApiKey');
    expect(saved.ragSettings).not.toHaveProperty('pgUrl');
  });
});

describe('Rag settings DTO validation', () => {
  it('accepts a string or null embeddingModel and rejects a number', async () => {
    const withString = plainToInstance(SaveRagSettingsBodyDto, {
      embeddingModel: 'text-embedding-3-small',
    });
    expect(await validate(withString, PIPE)).toHaveLength(0);

    const withNull = plainToInstance(SaveRagSettingsBodyDto, { embeddingModel: null });
    expect(await validate(withNull, PIPE)).toHaveLength(0);

    const withNumber = plainToInstance(SaveRagSettingsBodyDto, { embeddingModel: 123 });
    const errors = await validate(withNumber, PIPE);
    expect(errors.some((error) => error.property === 'embeddingModel')).toBe(true);
  });

  it('rejects unknown fields on save and connection-test bodies', async () => {
    const saveBody = plainToInstance(SaveRagSettingsBodyDto, { bogusField: 'x' });
    const saveErrors = await validate(saveBody, PIPE);
    expect(saveErrors.some((error) => error.property === 'bogusField')).toBe(true);

    const testBody = plainToInstance(TestRagConnectionBodyDto, {
      vectorStore: 'qdrant',
      bogusField: 'x',
    });
    const testErrors = await validate(testBody, PIPE);
    expect(testErrors.some((error) => error.property === 'bogusField')).toBe(true);
  });

  it('validates connection-test fields including nullable secrets', async () => {
    const valid = plainToInstance(TestRagConnectionBodyDto, {
      vectorStore: 'qdrant',
      qdrantApiKey: null,
      pgUrl: null,
      pineconeApiKey: null,
      embeddingDimension: 1536,
    });
    expect(await validate(valid, PIPE)).toHaveLength(0);

    const invalid = plainToInstance(TestRagConnectionBodyDto, {
      vectorStore: 'qdrant',
      qdrantApiKey: 123,
      embeddingDimension: '1536',
    });
    const errors = await validate(invalid, PIPE);
    expect(errors.map((error) => error.property).sort()).toEqual([
      'embeddingDimension',
      'qdrantApiKey',
    ]);
  });
});
