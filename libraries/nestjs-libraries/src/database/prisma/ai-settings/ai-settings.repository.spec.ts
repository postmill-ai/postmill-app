import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/prisma.service', () => ({
  PrismaRepository: vi.fn(function() { return { model: {} }; }),
  PrismaTransaction: vi.fn(function() { return { model: {} }; }),
}));

import { PrismaRepository, PrismaTransaction } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { AiSettingsRepository } from './ai-settings.repository';
import { QuotaExceededException } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/quota.exception';
import { getBillingMonthStart } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/quota.limits';

const mockTx = {
  organization: { findUnique: vi.fn() },
  credits: { aggregate: vi.fn() },
  aIMediaJob: { count: vi.fn(), create: vi.fn(), findUnique: vi.fn() },
  $queryRaw: vi.fn().mockResolvedValue([]),
};

describe('AiSettingsRepository', () => {
  let repository: AiSettingsRepository;

  let mockSystemSettings: Record<string, ReturnType<typeof vi.fn>>;
  let mockSpendLog: Record<string, ReturnType<typeof vi.fn>>;
  let mockAudit: Record<string, ReturnType<typeof vi.fn>>;
  let mockBrandProfile: Record<string, ReturnType<typeof vi.fn>>;
  let mockPromptTemplate: Record<string, ReturnType<typeof vi.fn>>;
  let mockMediaJob: Record<string, ReturnType<typeof vi.fn>>;
  let mockPromptLibraryItem: Record<string, ReturnType<typeof vi.fn>>;
  let mockContentIndex: Record<string, ReturnType<typeof vi.fn>>;
  let mockOrgProviderConfig: Record<string, ReturnType<typeof vi.fn>>;
  let mockMediaJobQueryRaw: ReturnType<typeof vi.fn>;

  function makeRepoMock(modelName: string, methods: Record<string, ReturnType<typeof vi.fn>>) {
    const repo = new (PrismaRepository as any)();
    repo.model = { [modelName]: methods };
    return repo;
  }

  beforeEach(() => {
    vi.clearAllMocks();

    mockSystemSettings = {
      findUnique: vi.fn().mockResolvedValue(null),
      upsert: vi.fn().mockResolvedValue({}),
    };
    mockSpendLog = {
      findMany: vi.fn().mockResolvedValue([]),
      create: vi.fn().mockResolvedValue({}),
      groupBy: vi.fn().mockResolvedValue([]),
    };
    mockAudit = {
      findMany: vi.fn().mockResolvedValue([]),
      create: vi.fn().mockResolvedValue({}),
    };
    mockBrandProfile = {
      findFirst: vi.fn().mockResolvedValue(null),
      findUnique: vi.fn().mockResolvedValue(null),
      upsert: vi.fn().mockResolvedValue({}),
      update: vi.fn().mockResolvedValue({}),
      create: vi.fn().mockResolvedValue({}),
      findMany: vi.fn().mockResolvedValue([]),
      count: vi.fn().mockResolvedValue(0),
      delete: vi.fn().mockResolvedValue({}),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    };
    mockPromptTemplate = {
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn().mockResolvedValue(null),
      upsert: vi.fn().mockResolvedValue({}),
      delete: vi.fn().mockResolvedValue({}),
    };
    mockMediaJob = {
      create: vi.fn().mockResolvedValue({}),
      update: vi.fn().mockResolvedValue({}),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn().mockResolvedValue(null),
      count: vi.fn().mockResolvedValue(0),
    };
    mockPromptLibraryItem = {
      findMany: vi.fn().mockResolvedValue([]),
      create: vi.fn().mockResolvedValue({}),
      findUnique: vi.fn().mockResolvedValue(null),
      delete: vi.fn().mockResolvedValue({}),
      deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
    };
    mockContentIndex = {
      findMany: vi.fn().mockResolvedValue([]),
      create: vi.fn().mockResolvedValue({}),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      upsert: vi.fn().mockResolvedValue({}),
    };
    mockOrgProviderConfig = {
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn().mockResolvedValue(null),
      upsert: vi.fn().mockResolvedValue({}),
      delete: vi.fn().mockResolvedValue({}),
    };

    const mediaJobRepo = makeRepoMock('aIMediaJob', mockMediaJob);
    mockMediaJobQueryRaw = vi.fn().mockResolvedValue([]);
    (mediaJobRepo as any).$queryRaw = mockMediaJobQueryRaw;
    const transactionRepo = new (PrismaTransaction as any)();
    transactionRepo.model = {
      $transaction: vi.fn(async (callback: (client: typeof mockTx) => unknown) =>
        callback(mockTx)
      ),
    };

    repository = new AiSettingsRepository(
      makeRepoMock('aISystemSettings', mockSystemSettings),
      makeRepoMock('aISpendLog', mockSpendLog),
      makeRepoMock('aISettingsAudit', mockAudit),
      makeRepoMock('aIBrandProfile', mockBrandProfile),
      makeRepoMock('aIPromptTemplate', mockPromptTemplate),
      mediaJobRepo,
      makeRepoMock('aIPromptLibraryItem', mockPromptLibraryItem),
      makeRepoMock('aIContentIndex', mockContentIndex),
      makeRepoMock('aIOrgProviderConfig', mockOrgProviderConfig),
      makeRepoMock('organization', {}),
      transactionRepo,
    );
  });

  afterEach(() => {
    delete process.env.STRIPE_PUBLISHABLE_KEY;
  });

  // ── AISystemSettings ──

  describe('getSystemSettings', () => {
    it('fetches the singleton row by id', async () => {
      const settings = { id: 'singleton', fallbackProvider: null };
      mockSystemSettings.findUnique.mockResolvedValue(settings);

      const result = await repository.getSystemSettings();

      expect(mockSystemSettings.findUnique).toHaveBeenCalledWith({
        where: { id: 'singleton' },
      });
      expect(result).toEqual(settings);
    });

    it('returns null when no singleton exists', async () => {
      mockSystemSettings.findUnique.mockResolvedValue(null);
      const result = await repository.getSystemSettings();
      expect(result).toBeNull();
    });
  });

  describe('upsertSystemSettings', () => {
    it('upserts with id=singleton, merging create and update', async () => {
      const data = { fallbackProvider: 'openai@v1', budgetSettings: '{}' };
      const upserted = { id: 'singleton', ...data };
      mockSystemSettings.upsert.mockResolvedValue(upserted);

      const result = await repository.upsertSystemSettings(data);

      expect(mockSystemSettings.upsert).toHaveBeenCalledWith({
        where: { id: 'singleton' },
        create: { id: 'singleton', ...data },
        update: data,
      });
      expect(result).toEqual(upserted);
    });
  });

  // ── AISpendLog ──

  describe('createSpendLog', () => {
    it('creates a spend log entry', async () => {
      const data = {
        organizationId: 'org1',
        userId: 'u1',
        provider: 'openai',
        model: 'gpt-4',
        scope: 'chat',
        inputTokens: 100,
        outputTokens: 50,
        costUsd: 0.01,
      };
      const created = { id: 's1', ...data };
      mockSpendLog.create.mockResolvedValue(created);

      const result = await repository.createSpendLog(data);

      expect(mockSpendLog.create).toHaveBeenCalledWith({ data });
      expect(result).toEqual(created);
    });
  });

  describe('getSpendSummary', () => {
    it('aggregates cost and tokens grouped by scope and provider for a given org', async () => {
      const summary = [
        { scope: 'chat', provider: 'openai', _sum: { costUsd: 0.05, inputTokens: 300, outputTokens: 150 } },
      ];
      mockSpendLog.groupBy.mockResolvedValue(summary);

      const result = await repository.getSpendSummary('org1');

      expect(mockSpendLog.groupBy).toHaveBeenCalledWith({
        by: ['scope', 'provider'],
        where: { organizationId: 'org1' },
        _sum: { costUsd: true, inputTokens: true, outputTokens: true },
      });
      expect(result).toEqual(summary);
    });

    it('falls back to empty where when orgId is undefined', async () => {
      await repository.getSpendSummary(undefined);

      expect(mockSpendLog.groupBy).toHaveBeenCalledWith({
        by: ['scope', 'provider'],
        where: {},
        _sum: { costUsd: true, inputTokens: true, outputTokens: true },
      });
    });
  });

  // ── AISettingsAudit ──

  describe('getAuditLogs', () => {
    it('returns paginated audit logs with defaults', async () => {
      await repository.getAuditLogs();

      expect(mockAudit.findMany).toHaveBeenCalledWith({
        orderBy: { createdAt: 'desc' },
        take: 100,
        skip: 0,
      });
    });

    it('respects custom limit and offset', async () => {
      await repository.getAuditLogs(20, 10);

      expect(mockAudit.findMany).toHaveBeenCalledWith({
        orderBy: { createdAt: 'desc' },
        take: 20,
        skip: 10,
      });
    });
  });

  describe('createAuditLog', () => {
    it('creates an audit entry', async () => {
      const data = {
        userId: 'u1',
        action: 'provider.upsert',
        detail: '{"identifier":"openai"}',
      };
      const created = { id: 'a1', ...data };
      mockAudit.create.mockResolvedValue(created);

      const result = await repository.createAuditLog(data);

      expect(mockAudit.create).toHaveBeenCalledWith({ data });
      expect(result).toEqual(created);
    });

    it('creates entry with optional fields omitted', async () => {
      await repository.createAuditLog({ action: 'config.delete' });

      expect(mockAudit.create).toHaveBeenCalledWith({
        data: { action: 'config.delete' },
      });
    });
  });

  // ── AIBrandProfile ──

  describe('getBrandProfile', () => {
    it('fetches default brand for org', async () => {
      const profile = { organizationId: 'org1', instructions: 'Be concise', isDefault: true };
      mockBrandProfile.findFirst.mockResolvedValue(profile);

      const result = await repository.getBrandProfile('org1');

      expect(mockBrandProfile.findFirst).toHaveBeenCalledWith({
        where: { organizationId: 'org1', isDefault: true },
      });
      expect(result).toEqual(profile);
    });

    it('fetches specific brand when brandId is provided', async () => {
      const profile = { id: 'brand-2', organizationId: 'org1', instructions: 'Be funny', isDefault: false };
      mockBrandProfile.findFirst.mockResolvedValue(profile);

      const result = await repository.getBrandProfile('org1', 'brand-2');

      expect(mockBrandProfile.findFirst).toHaveBeenCalledWith({
        where: { id: 'brand-2', organizationId: 'org1' },
      });
      expect(result).toEqual(profile);
    });

    it('returns null when none exists', async () => {
      mockBrandProfile.findFirst.mockResolvedValue(null);
      expect(await repository.getBrandProfile('unknown')).toBeNull();
    });
  });

  describe('upsertBrandProfile', () => {
    it('updates existing default brand scoped by org', async () => {
      const existing = { id: 'brand-1', organizationId: 'org1', name: 'Default' };
      mockBrandProfile.findFirst.mockResolvedValue(existing);
      mockBrandProfile.updateMany.mockResolvedValue({ count: 1 });

      const data = { instructions: 'Be helpful', language: 'en', enabled: true };
      const result = await repository.upsertBrandProfile('org1', data);

      expect(mockBrandProfile.findFirst).toHaveBeenCalledWith({
        where: { organizationId: 'org1', isDefault: true },
      });
      expect(mockBrandProfile.updateMany).toHaveBeenCalledWith({
        where: { id: 'brand-1', organizationId: 'org1' },
        data,
      });
      expect(result.instructions).toBe('Be helpful');
    });

    it('creates new brand when no default exists', async () => {
      mockBrandProfile.findFirst.mockResolvedValue(null);
      const created = { id: 'brand-new', organizationId: 'org1', name: 'Default Brand', isDefault: true };
      mockBrandProfile.create.mockResolvedValue(created);

      const data = { instructions: 'Be concise', language: 'en', enabled: true };
      const result = await repository.upsertBrandProfile('org1', data);

      expect(mockBrandProfile.findFirst).toHaveBeenCalledWith({
        where: { organizationId: 'org1', isDefault: true },
      });
      expect(mockBrandProfile.create).toHaveBeenCalledWith({
        data: { organizationId: 'org1', ...data, isDefault: true, name: 'Default Brand' },
      });
      expect(result).toEqual(created);
    });
  });

  // ── AIPromptTemplate ──

  describe('getPromptTemplates', () => {
    it('filters to a specific org when organizationId is a string', async () => {
      await repository.getPromptTemplates('org1');

      expect(mockPromptTemplate.findMany).toHaveBeenCalledWith({
        where: { organizationId: 'org1' },
      });
    });

    it('filters to global (null) when organizationId is null', async () => {
      await repository.getPromptTemplates(null);

      expect(mockPromptTemplate.findMany).toHaveBeenCalledWith({
        where: { organizationId: null },
      });
    });

    it('applies no filter when organizationId is undefined', async () => {
      await repository.getPromptTemplates(undefined);

      expect(mockPromptTemplate.findMany).toHaveBeenCalledWith({ where: {} });
    });
  });

  describe('getPromptTemplatesForResolution', () => {
    it('fetches templates for org OR global (null)', async () => {
      await repository.getPromptTemplatesForResolution('org1');

      expect(mockPromptTemplate.findMany).toHaveBeenCalledWith({
        where: {
          OR: [
            { organizationId: 'org1' },
            { organizationId: null },
          ],
        },
      });
    });
  });

  describe('getPromptTemplate', () => {
    it('fetches by composite key (organizationId, key)', async () => {
      const template = { organizationId: 'org1', key: 'greeting', content: 'Hello' };
      mockPromptTemplate.findUnique.mockResolvedValue(template);

      const result = await repository.getPromptTemplate('org1', 'greeting');

      expect(mockPromptTemplate.findUnique).toHaveBeenCalledWith({
        where: { organizationId_key: { organizationId: 'org1', key: 'greeting' } },
      });
      expect(result).toEqual(template);
    });

    it('fetches global templates by globalKey', async () => {
      const template = { organizationId: null, globalKey: 'system', key: 'system', content: 'System' };
      mockPromptTemplate.findUnique.mockResolvedValue(template);

      const result = await repository.getPromptTemplate(null, 'system');

      expect(mockPromptTemplate.findUnique).toHaveBeenCalledWith({
        where: { globalKey: 'system' },
      });
      expect(result).toEqual(template);
    });
  });

  describe('upsertPromptTemplate', () => {
    it('upserts by composite key, updating only content', async () => {
      const upserted = { organizationId: 'org1', key: 'greeting', content: 'Hi' };
      mockPromptTemplate.upsert.mockResolvedValue(upserted);

      const result = await repository.upsertPromptTemplate('org1', 'greeting', 'Hi');

      expect(mockPromptTemplate.upsert).toHaveBeenCalledWith({
        where: { organizationId_key: { organizationId: 'org1', key: 'greeting' } },
        create: { organizationId: 'org1', globalKey: null, key: 'greeting', content: 'Hi' },
        update: { content: 'Hi', globalKey: null },
      });
      expect(result).toEqual(upserted);
    });

    it('handles null organizationId (global template)', async () => {
      await repository.upsertPromptTemplate(null, 'system', 'System prompt');

      expect(mockPromptTemplate.upsert).toHaveBeenCalledWith({
        where: { globalKey: 'system' },
        create: { organizationId: null, globalKey: 'system', key: 'system', content: 'System prompt' },
        update: { content: 'System prompt', globalKey: 'system' },
      });
    });
  });

  describe('deletePromptTemplate', () => {
    it('deletes by composite key', async () => {
      const deleted = { organizationId: 'org1', key: 'greeting', content: 'Hello' };
      mockPromptTemplate.delete.mockResolvedValue(deleted);

      const result = await repository.deletePromptTemplate('org1', 'greeting');

      expect(mockPromptTemplate.delete).toHaveBeenCalledWith({
        where: { organizationId_key: { organizationId: 'org1', key: 'greeting' } },
      });
      expect(result).toEqual(deleted);
    });

    it('deletes global templates by globalKey', async () => {
      const deleted = { organizationId: null, globalKey: 'system', key: 'system', content: 'Hello' };
      mockPromptTemplate.delete.mockResolvedValue(deleted);

      const result = await repository.deletePromptTemplate(null, 'system');

      expect(mockPromptTemplate.delete).toHaveBeenCalledWith({
        where: { globalKey: 'system' },
      });
      expect(result).toEqual(deleted);
    });
  });

  // ── AIMediaJob ──

  describe('createMediaJob', () => {
    it('creates a media job with all fields', async () => {
      const data = {
        organizationId: 'org1',
        userId: 'u1',
        provider: 'openai',
        operation: 'generate_image',
        status: 'pending',
        artifactUrl: 'https://cdn.example.com/img.png',
        provenance: 'dalle-3',
        costUsd: 0.02,
        creditType: 'image',
        error: undefined,
      };
      const created = { id: 'mj1', ...data };
      mockMediaJob.create.mockResolvedValue(created);

      const result = await repository.createMediaJob(data);

      expect(mockMediaJob.create).toHaveBeenCalledWith({ data });
      expect(result).toEqual(created);
    });

    it('persists new Replicate columns (folderId, model, version, inputJson, operation image)', async () => {
      const data = {
        organizationId: 'org1',
        provider: 'replicate',
        operation: 'image',
        status: 'pending',
        folderId: 'folder-1',
        model: 'black-forest-labs/flux-schnell',
        version: 'v1',
        inputJson: JSON.stringify({ prompt: 'cat' }),
      };
      const created = { id: 'mj2', ...data };
      mockMediaJob.create.mockResolvedValue(created);

      const result = await repository.createMediaJob(data);

      expect(mockMediaJob.create).toHaveBeenCalledWith({ data });
      expect(result).toEqual(created);
    });
  });

  describe('createMediaJobIdempotently', () => {
    it('returns the existing org-scoped job after a unique-key race', async () => {
      const data = {
        organizationId: 'org1',
        provider: 'chromium-ffmpeg',
        operation: 'video',
        creditType: 'video_export',
        idempotencyKey: 'attempt-1',
      };
      const existing = { id: 'job-1', ...data };
      mockMediaJob.create.mockRejectedValue({ code: 'P2002' });
      mockMediaJob.findUnique.mockResolvedValue(existing);

      await expect(repository.createMediaJobIdempotently(data)).resolves.toEqual(existing);
      expect(mockMediaJob.findUnique).toHaveBeenCalledWith({
        where: {
          organizationId_idempotencyKey: {
            organizationId: 'org1',
            idempotencyKey: 'attempt-1',
          },
        },
      });
    });

    it('does not hide unrelated database failures behind a replay', async () => {
      mockMediaJob.create.mockRejectedValue(new Error('database unavailable'));

      await expect(repository.createMediaJobIdempotently({
        organizationId: 'org1',
        provider: 'chromium-ffmpeg',
        operation: 'video',
        idempotencyKey: 'attempt-1',
      })).rejects.toThrow('database unavailable');
      expect(mockMediaJob.findUnique).not.toHaveBeenCalled();
    });
  });

  describe('updateMediaJob', () => {
    it('updates a media job scoped by org', async () => {
      const updated = { id: 'mj1', status: 'completed', artifactUrl: 'https://cdn.example.com/img.png' };
      mockMediaJob.update.mockResolvedValue(updated);

      const result = await repository.updateMediaJob('org-1', 'mj1', {
        status: 'completed',
        artifactUrl: 'https://cdn.example.com/img.png',
      });

      expect(mockMediaJob.update).toHaveBeenCalledWith({
        where: { id: 'mj1', organizationId: 'org-1' },
        data: { status: 'completed', artifactUrl: 'https://cdn.example.com/img.png' },
      });
      expect(result).toEqual(updated);
    });

    it('clears outstanding post-completion state when failing a job', async () => {
      mockMediaJob.update.mockResolvedValue({ id: 'mj1', status: 'failed' });

      await repository.updateMediaJob('org-1', 'mj1', {
        status: 'failed',
        error: 'provider failed',
      });

      expect(mockMediaJob.update).toHaveBeenCalledWith({
        where: { id: 'mj1', organizationId: 'org-1' },
        data: {
          status: 'failed',
          error: 'provider failed',
          postCompletionState: null,
        },
      });
    });
  });

  describe('claimMediaJobStatus (§3.1)', () => {
    it('conditionally transitions status scoped by org and returns the updated count', async () => {
      mockMediaJob.updateMany.mockResolvedValue({ count: 1 });

      const count = await repository.claimMediaJobStatus('org-1', 'mj1', ['pending', 'processing'], 'landing');

      expect(mockMediaJob.updateMany).toHaveBeenCalledWith({
        where: { id: 'mj1', organizationId: 'org-1', status: { in: ['pending', 'processing'] } },
        data: { status: 'landing', updatedAt: expect.any(Date) },
      });
      expect(count).toBe(1);
    });

    it('returns 0 when the row is no longer in an eligible status (lost claim)', async () => {
      mockMediaJob.updateMany.mockResolvedValue({ count: 0 });
      expect(await repository.claimMediaJobStatus('org-1', 'mj1', ['pending'], 'processing')).toBe(0);
    });

    it('applies an error patch when expiring a pending job', async () => {
      mockMediaJob.updateMany.mockResolvedValue({ count: 1 });

      await repository.claimMediaJobStatus('org-1', 'mj1', ['pending'], 'failed', {
        error: 'Bulk Create payload expired — please start the batch again',
      });

      expect(mockMediaJob.updateMany).toHaveBeenCalledWith({
        where: { id: 'mj1', organizationId: 'org-1', status: { in: ['pending'] } },
        data: {
          status: 'failed',
          error: 'Bulk Create payload expired — please start the batch again',
          postCompletionState: null,
          updatedAt: expect.any(Date),
        },
      });
    });

    it('applies the outcome patch in the same conditional write', async () => {
      mockMediaJob.updateMany.mockResolvedValue({ count: 1 });

      await repository.claimMediaJobStatus('org-1', 'mj1', ['processing'], 'completed', {
        artifactUrl: 'https://cdn.example.com/x.zip',
        error: null,
      });

      expect(mockMediaJob.updateMany).toHaveBeenCalledWith({
        where: { id: 'mj1', organizationId: 'org-1', status: { in: ['processing'] } },
        data: { status: 'completed', artifactUrl: 'https://cdn.example.com/x.zip', error: null, updatedAt: expect.any(Date) },
      });
    });
  });

  describe('getPendingExtraArtifactBatches (§6.2 crash-recovery)', () => {
    it('selects outstanding extra-artifact plans oldest-first with the requested limit', async () => {
      mockMediaJob.findMany.mockResolvedValue([{ id: 'primary-1' }]);

      const rows = await repository.getPendingExtraArtifactBatches(15);

      expect(mockMediaJob.findMany).toHaveBeenCalledWith({
        where: { extraBatchPending: true, status: 'completed' },
        orderBy: { updatedAt: 'asc' },
        take: 15,
      });
      expect(rows).toEqual([{ id: 'primary-1' }]);
    });

    it('defaults to a bounded page of 20 outstanding plans', async () => {
      await repository.getPendingExtraArtifactBatches();

      expect(mockMediaJob.findMany).toHaveBeenCalledWith({
        where: { extraBatchPending: true, status: 'completed' },
        orderBy: { updatedAt: 'asc' },
        take: 20,
      });
    });

    it('excludes non-completed primaries so landing batches cannot resume early', async () => {
      mockMediaJob.findMany.mockResolvedValue([]);

      await repository.getPendingExtraArtifactBatches();

      const query = mockMediaJob.findMany.mock.calls[0][0];
      expect(query.where).toEqual({ extraBatchPending: true, status: 'completed' });
      expect(query.where.status).not.toBeUndefined();
    });
  });

  describe('claimExtraArtifactBatchState (§6.2 crash-recovery)', () => {
    it('compare-and-swaps the plan only when the expected snapshot still matches', async () => {
      mockMediaJob.updateMany.mockResolvedValue({ count: 1 });

      const claimed = await repository.claimExtraArtifactBatchState(
        'org-1',
        'primary-1',
        '{"urls":[],"total":0}',
        '{"urls":[],"total":0,"finalizing":true}',
      );

      expect(mockMediaJob.updateMany).toHaveBeenCalledWith({
        where: {
          id: 'primary-1',
          organizationId: 'org-1',
          extraBatchPending: true,
          extraArtifactsJson: '{"urls":[],"total":0}',
        },
        data: { extraArtifactsJson: '{"urls":[],"total":0,"finalizing":true}' },
      });
      expect(claimed).toBe(true);
    });

    it('returns false when another worker already advanced the plan', async () => {
      mockMediaJob.updateMany.mockResolvedValue({ count: 0 });

      expect(
        await repository.claimExtraArtifactBatchState('org-1', 'primary-1', 'old', 'next'),
      ).toBe(false);
    });
  });

  describe('clearExtraArtifactBatch (§6.2 crash-recovery)', () => {
    it('clears the plan and pending flag while the batch is still outstanding', async () => {
      mockMediaJob.updateMany.mockResolvedValue({ count: 1 });

      const count = await repository.clearExtraArtifactBatch('org-1', 'primary-1');

      expect(mockMediaJob.updateMany).toHaveBeenCalledWith({
        where: { id: 'primary-1', organizationId: 'org-1', extraBatchPending: true },
        data: { extraArtifactsJson: null, extraBatchPending: false },
      });
      expect(count).toBe(1);
    });
  });

  describe('post-completion reconciliation state (KAN-2530)', () => {
    it('selects jobs with outstanding post-completion work oldest-first', async () => {
      mockMediaJob.findMany.mockResolvedValue([{ id: 'mj1' }]);

      const rows = await repository.getPendingPostCompletionJobs(15);

      expect(mockMediaJob.findMany).toHaveBeenCalledWith({
        where: { status: 'completed', postCompletionState: { not: null } },
        orderBy: { updatedAt: 'asc' },
        take: 15,
      });
      expect(rows).toEqual([{ id: 'mj1' }]);
    });

    it('compare-and-swaps the post-completion state only on the expected snapshot', async () => {
      mockMediaJob.updateMany.mockResolvedValue({ count: 1 });

      const claimed = await repository.claimPostCompletionState(
        'org-1',
        'mj1',
        '{"notify":true}',
        '{"notify":true,"finalizing":true}',
      );

      expect(mockMediaJob.updateMany).toHaveBeenCalledWith({
        where: {
          id: 'mj1',
          organizationId: 'org-1',
          postCompletionState: '{"notify":true}',
        },
        data: { postCompletionState: '{"notify":true,"finalizing":true}' },
      });
      expect(claimed).toBe(true);
    });

    it('returns false when another worker already claimed the state', async () => {
      mockMediaJob.updateMany.mockResolvedValue({ count: 0 });
      expect(
        await repository.claimPostCompletionState('org-1', 'mj1', 'old', 'next'),
      ).toBe(false);
    });

    it('clears the post-completion state after delivery', async () => {
      mockMediaJob.updateMany.mockResolvedValue({ count: 1 });

      const count = await repository.clearPostCompletionState('org-1', 'mj1');

      expect(mockMediaJob.updateMany).toHaveBeenCalledWith({
        where: { id: 'mj1', organizationId: 'org-1', postCompletionState: { not: null } },
        data: { postCompletionState: null },
      });
      expect(count).toBe(1);
    });
  });

  describe('getStaleLandingJobs (§3.1 crash-recovery)', () => {
    it('lists only `landing` rows older than the cutoff, oldest first', async () => {
      mockMediaJob.findMany.mockResolvedValue([{ id: 'mj1' }]);
      const cutoff = new Date('2026-07-05T00:00:00.000Z');

      const rows = await repository.getStaleLandingJobs(cutoff, 25);

      expect(mockMediaJob.findMany).toHaveBeenCalledWith({
        where: { status: 'landing', updatedAt: { lt: cutoff } },
        orderBy: { updatedAt: 'asc' },
        take: 25,
      });
      expect(rows).toHaveLength(1);
    });
  });

  describe('completeMediaJobFromArtifact (§3.1 crash-recovery)', () => {
    it('atomically completes a stale landing row with the reused artifact path', async () => {
      mockMediaJob.updateMany.mockResolvedValue({ count: 1 });

      const count = await repository.completeMediaJobFromArtifact(
        'org-1',
        'mj1',
        ['landing'],
        '/uploads/org-1/render.mp4',
      );

      expect(mockMediaJob.updateMany).toHaveBeenCalledWith({
        where: { id: 'mj1', organizationId: 'org-1', status: { in: ['landing'] } },
        data: { status: 'completed', artifactUrl: '/uploads/org-1/render.mp4', error: null },
      });
      expect(count).toBe(1);
    });

    it('includes a recovered extra-artifact plan when supplied', async () => {
      mockMediaJob.updateMany.mockResolvedValue({ count: 1 });

      await repository.completeMediaJobFromArtifact(
        'org-1',
        'mj1',
        ['landing'],
        '/uploads/org-1/render.mp4',
        { extraArtifactsJson: '{"urls":["u2"],"total":2}', extraBatchPending: true },
      );

      expect(mockMediaJob.updateMany).toHaveBeenCalledWith({
        where: { id: 'mj1', organizationId: 'org-1', status: { in: ['landing'] } },
        data: {
          status: 'completed',
          artifactUrl: '/uploads/org-1/render.mp4',
          error: null,
          extraArtifactsJson: '{"urls":["u2"],"total":2}',
          extraBatchPending: true,
        },
      });
    });

    it('returns 0 when another sweeper already resumed the row', async () => {
      mockMediaJob.updateMany.mockResolvedValue({ count: 0 });
      expect(
        await repository.completeMediaJobFromArtifact('org-1', 'mj1', ['landing'], '/x.mp4'),
      ).toBe(0);
    });

    it('writes the durable post-completion state with the terminal transition', async () => {
      mockMediaJob.updateMany.mockResolvedValue({ count: 1 });

      await repository.completeMediaJobFromArtifact(
        'org-1',
        'mj1',
        ['landing'],
        '/uploads/org-1/render.mp4',
        { postCompletionState: '{"notify":true,"mediaId":"m1"}' },
      );

      expect(mockMediaJob.updateMany).toHaveBeenCalledWith({
        where: { id: 'mj1', organizationId: 'org-1', status: { in: ['landing'] } },
        data: {
          status: 'completed',
          artifactUrl: '/uploads/org-1/render.mp4',
          error: null,
          postCompletionState: '{"notify":true,"mediaId":"m1"}',
        },
      });
    });

    it('writes an optional extra-artifact plan with the terminal transition', async () => {
      mockMediaJob.updateMany.mockResolvedValue({ count: 1 });

      await repository.completeMediaJobFromArtifact(
        'org-1',
        'mj1',
        ['landing', 'processing'],
        '/uploads/org-1/render.mp4',
        { extraArtifactsJson: '{"urls":["https://cdn.test/a.png"]}', extraBatchPending: true },
      );

      expect(mockMediaJob.updateMany).toHaveBeenCalledWith({
        where: { id: 'mj1', organizationId: 'org-1', status: { in: ['landing', 'processing'] } },
        data: {
          status: 'completed',
          artifactUrl: '/uploads/org-1/render.mp4',
          error: null,
          extraArtifactsJson: '{"urls":["https://cdn.test/a.png"]}',
          extraBatchPending: true,
        },
      });
    });
  });

  describe('failMediaJobFromStatuses (§3.1 crash-recovery)', () => {
    it('atomically fails a stale landing row with the actionable error', async () => {
      mockMediaJob.updateMany.mockResolvedValue({ count: 1 });

      const count = await repository.failMediaJobFromStatuses(
        'org-1',
        'mj1',
        ['landing'],
        'The merge was interrupted while saving; run it again.',
      );

      expect(mockMediaJob.updateMany).toHaveBeenCalledWith({
        where: { id: 'mj1', organizationId: 'org-1', status: { in: ['landing'] } },
        data: {
          status: 'failed',
          error: 'The merge was interrupted while saving; run it again.',
          postCompletionState: null,
        },
      });
      expect(count).toBe(1);
    });

    it('returns 0 when another sweeper already resumed or failed the row', async () => {
      mockMediaJob.updateMany.mockResolvedValue({ count: 0 });
      expect(
        await repository.failMediaJobFromStatuses('org-1', 'mj1', ['landing'], 'x'),
      ).toBe(0);
    });
  });

  describe('getPendingMediaJobs (fair sweep §6.2)', () => {
    it('ranks the full queue per organization with reserved slots ahead of overflow', async () => {
      mockMediaJobQueryRaw.mockResolvedValue([{ id: 'b0' }]);
      mockMediaJob.findMany.mockResolvedValue([
        { id: 'b0', organizationId: 'orgB', createdAt: new Date(2) },
      ]);

      await repository.getPendingMediaJobs(10);

      const [sql, perOrgCap, limit] = mockMediaJobQueryRaw.mock.calls[0];
      // per-org cap = ceil(10/5); the LIMIT bounds the sweep, not the candidate scan.
      expect(perOrgCap).toBe(2);
      expect(limit).toBe(10);
      expect(sql.join(' ')).toContain('ROW_NUMBER() OVER');
      expect(sql.join(' ')).toContain('PARTITION BY "organizationId"');
      expect(sql.join(' ')).toContain(`"status" IN ('pending', 'processing')`);
      // Rank 1 for every org sorts before rank 2, which sorts before overflow
      // (rank > cap), so the LIMIT cannot displace an organization's reserved slot.
      expect(sql.join(' ').replace(/\s+/g, ' ')).toContain(
        'ORDER BY LEAST(ranked."rowNumber", '
      );
      expect(mockMediaJob.findMany).toHaveBeenCalledWith({
        where: { id: { in: ['b0'] } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
    });

    it('fills capped levels and oldest overflow in one ranked query', async () => {
      const selectedIds = Array.from({ length: 20 }, (_, i) => ({ id: `a${i}` }));
      mockMediaJobQueryRaw.mockResolvedValue(selectedIds);
      mockMediaJob.findMany.mockResolvedValue(
        selectedIds.map((job) => ({ ...job, organizationId: 'orgA' }))
      );

      const selected = await repository.getPendingMediaJobs(20);

      expect(selected).toHaveLength(20);
      expect(mockMediaJobQueryRaw).toHaveBeenCalledTimes(1);
      expect(mockMediaJob.findMany).toHaveBeenCalledTimes(1);
      expect(mockMediaJob.findMany).toHaveBeenCalledWith({
        where: { id: { in: selectedIds.map((job) => job.id) } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
    });

    it('never issues a second leftover query after the ranked sweep', async () => {
      const selectedIds = Array.from({ length: 5 }, (_, i) => ({ id: `j${i}` }));
      mockMediaJobQueryRaw.mockResolvedValue(selectedIds);
      mockMediaJob.findMany.mockResolvedValue(selectedIds.map((job) => ({ ...job })));

      const selected = await repository.getPendingMediaJobs(5);

      expect(selected).toHaveLength(5);
      expect(mockMediaJob.findMany).toHaveBeenCalledTimes(1);
    });

    it('returns an empty selection without fetching rows when the queue is empty', async () => {
      const selected = await repository.getPendingMediaJobs(100);

      expect(selected).toEqual([]);
      expect(mockMediaJob.findMany).not.toHaveBeenCalled();
    });
  });

  describe('getMediaJobs', () => {
    it('fetches media jobs for an organization with default limit', async () => {
      await repository.getMediaJobs('org1');

      expect(mockMediaJob.findMany).toHaveBeenCalledWith({
        where: { organizationId: 'org1' },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 50,
      });
    });

    it('respects custom limit', async () => {
      await repository.getMediaJobs('org1', 10);

      expect(mockMediaJob.findMany).toHaveBeenCalledWith({
        where: { organizationId: 'org1' },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 10,
      });
    });

    it('filters by status and provider', async () => {
      await repository.getMediaJobs('org1', 10, { status: 'failed', provider: 'runway' });

      expect(mockMediaJob.findMany).toHaveBeenCalledWith({
        where: { organizationId: 'org1', status: 'failed', provider: 'runway' },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 10,
      });
    });

    it('filters by design id so a timeline only sees its own jobs', async () => {
      await repository.getMediaJobs('org1', 100, { designId: 'design-1' });

      expect(mockMediaJob.findMany).toHaveBeenCalledWith({
        where: { organizationId: 'org1', designId: 'design-1' },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 100,
      });
    });

    it("matches both spellings of finished when filtering by 'completed'", async () => {
      await repository.getMediaJobs('org1', 10, { status: 'completed' });

      expect(mockMediaJob.findMany).toHaveBeenCalledWith({
        where: { organizationId: 'org1', status: { in: ['completed', 'done'] } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 10,
      });
    });

    it('anchors the next page on the cursor job createdAt/id keyset (no cursor+skip)', async () => {
      const cursorCreatedAt = new Date('2026-01-01T00:00:00.000Z');
      mockMediaJob.findUnique.mockResolvedValue({ createdAt: cursorCreatedAt });

      await repository.getMediaJobs('org1', 10, { cursor: 'job-9' });

      expect(mockMediaJob.findUnique).toHaveBeenCalledWith({
        where: { id: 'job-9', organizationId: 'org1' },
        select: { createdAt: true },
      });
      expect(mockMediaJob.findMany).toHaveBeenCalledWith({
        where: {
          organizationId: 'org1',
          AND: [
            {
              OR: [
                { createdAt: { lt: cursorCreatedAt } },
                { createdAt: cursorCreatedAt, id: { lt: 'job-9' } },
              ],
            },
          ],
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 10,
      });
    });

    it('keeps the status/provider filter when paging with a cursor', async () => {
      const cursorCreatedAt = new Date('2026-01-02T00:00:00.000Z');
      mockMediaJob.findUnique.mockResolvedValue({ createdAt: cursorCreatedAt });

      await repository.getMediaJobs('org1', 10, {
        status: 'pending',
        provider: 'runway',
        cursor: 'job-9',
      });

      expect(mockMediaJob.findMany).toHaveBeenCalledWith({
        where: {
          organizationId: 'org1',
          status: 'pending',
          provider: 'runway',
          AND: [
            {
              OR: [
                { createdAt: { lt: cursorCreatedAt } },
                { createdAt: cursorCreatedAt, id: { lt: 'job-9' } },
              ],
            },
          ],
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 10,
      });
    });

    it('falls back to the first page when the cursor row no longer exists', async () => {
      mockMediaJob.findUnique.mockResolvedValue(null);
      mockMediaJob.findMany.mockResolvedValue([{ id: 'job-1' }]);

      const result = await repository.getMediaJobs('org1', 10, { cursor: 'gone' });

      expect(mockMediaJob.findMany).toHaveBeenCalledTimes(1);
      expect(mockMediaJob.findMany).toHaveBeenCalledWith({
        where: { organizationId: 'org1' },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 10,
      });
      expect(result).toEqual([{ id: 'job-1' }]);
    });

    it('rethrows when the failure is not cursor-related', async () => {
      mockMediaJob.findMany.mockRejectedValueOnce(new Error('connection lost'));

      await expect(repository.getMediaJobs('org1', 10)).rejects.toThrow('connection lost');
    });
  });

  describe('countInFlightVideoExports (F4)', () => {
    it('counts non-terminal video_export jobs in the window, excluding stale processing rows', async () => {
      mockMediaJob.count.mockResolvedValue(3);
      const from = new Date('2026-07-01T00:00:00.000Z');

      const result = await repository.countInFlightVideoExports('org-1', from);

      expect(result).toBe(3);
      const where = mockMediaJob.count.mock.calls[0][0].where;
      expect(where.organizationId).toBe('org-1');
      expect(where.creditType).toBe('video_export');
      expect(where.createdAt).toEqual({ gte: from });
      // Non-terminal rows (pending/landing/…) count in full...
      expect(where.OR).toHaveLength(2);
      expect(where.OR[0]).toEqual({
        status: { notIn: ['completed', 'failed', 'processing'] },
      });
      // ...but a `processing` row only counts while it is fresh — a row stale
      // past the job timeout was stranded by a crash and must not hold a slot.
      expect(where.OR[1].status).toBe('processing');
      expect(where.OR[1].updatedAt.gte).toBeInstanceOf(Date);
      expect(where.OR[1].updatedAt.gte.getTime()).toBeLessThanOrEqual(Date.now());
    });
  });

  describe('createMediaJobWithinVideoExportLimit (KAN-1111)', () => {
    const data = {
      organizationId: 'org-1',
      provider: 'chromium-ffmpeg',
      operation: 'video',
      status: 'pending',
      creditType: 'video_export',
    };

    beforeEach(() => {
      process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
      mockTx.organization.findUnique.mockResolvedValue({
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        subscription: {
          subscriptionTier: 'STARTER',
          extraVideoExports: 0,
        },
      });
      mockTx.credits.aggregate.mockResolvedValue({ _sum: { credits: 0 } });
      mockTx.aIMediaJob.count.mockResolvedValue(0);
      mockTx.aIMediaJob.create.mockResolvedValue({ id: 'job-1' });
      mockTx.aIMediaJob.findUnique.mockResolvedValue(null);
    });

    it('re-reads credits and in-flight jobs under the org lock, then inserts the job', async () => {
      const result = await repository.createMediaJobWithinVideoExportLimit(data);

      expect(result).toEqual({ id: 'job-1' });
      expect(mockTx.$queryRaw).toHaveBeenCalled();
      expect(mockTx.credits.aggregate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            organizationId: 'org-1',
            type: 'video_export',
          }),
        })
      );
      expect(mockTx.aIMediaJob.count).toHaveBeenCalled();
      expect(mockTx.aIMediaJob.create).toHaveBeenCalledWith({ data });
    });

    it('refuses admission when recorded credits plus in-flight jobs fill the cap', async () => {
      mockTx.credits.aggregate.mockResolvedValue({ _sum: { credits: 14 } });
      mockTx.aIMediaJob.count.mockResolvedValue(1);

      await expect(
        repository.createMediaJobWithinVideoExportLimit(data)
      ).rejects.toBeInstanceOf(QuotaExceededException);
      expect(mockTx.aIMediaJob.create).not.toHaveBeenCalled();
    });

    it('anchors the billing window on a live subscription', async () => {
      const subscriptionCreatedAt = new Date('2026-06-15T00:00:00.000Z');
      mockTx.organization.findUnique.mockResolvedValue({
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        subscription: {
          subscriptionTier: 'STARTER',
          extraVideoExports: 0,
          createdAt: subscriptionCreatedAt,
        },
      });

      await repository.createMediaJobWithinVideoExportLimit(data);

      expect(mockTx.credits.aggregate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            createdAt: { gte: getBillingMonthStart(subscriptionCreatedAt).toDate() },
          }),
        })
      );
    });

    it('anchors a grace-lapsed subscription on the organization createdAt', async () => {
      const organizationCreatedAt = new Date('2026-01-01T00:00:00.000Z');
      mockTx.organization.findUnique.mockResolvedValue({
        createdAt: organizationCreatedAt,
        subscription: {
          subscriptionTier: 'STARTER',
          extraVideoExports: 0,
          createdAt: new Date('2026-06-15T00:00:00.000Z'),
          gracePeriodEnd: new Date('2000-01-01T00:00:00.000Z'),
        },
      });

      await repository.createMediaJobWithinVideoExportLimit(data);

      expect(mockTx.credits.aggregate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            createdAt: { gte: getBillingMonthStart(organizationCreatedAt).toDate() },
          }),
        })
      );
    });

    it('anchors a cancelAt-lapsed subscription on the organization createdAt', async () => {
      const organizationCreatedAt = new Date('2026-01-01T00:00:00.000Z');
      mockTx.organization.findUnique.mockResolvedValue({
        createdAt: organizationCreatedAt,
        subscription: {
          subscriptionTier: 'STARTER',
          extraVideoExports: 0,
          createdAt: new Date('2026-06-15T00:00:00.000Z'),
          cancelAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000),
        },
      });

      await repository.createMediaJobWithinVideoExportLimit(data);

      expect(mockTx.credits.aggregate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            createdAt: { gte: getBillingMonthStart(organizationCreatedAt).toDate() },
          }),
        })
      );
    });

    it('keeps the subscription anchor while cancelAt is within the 24h slack', async () => {
      const subscriptionCreatedAt = new Date('2026-06-15T00:00:00.000Z');
      const organizationCreatedAt = new Date('2026-01-01T00:00:00.000Z');
      mockTx.organization.findUnique.mockResolvedValue({
        createdAt: organizationCreatedAt,
        subscription: {
          subscriptionTier: 'STARTER',
          extraVideoExports: 0,
          createdAt: subscriptionCreatedAt,
          cancelAt: new Date(Date.now() - 60 * 60 * 1000),
        },
      });

      await repository.createMediaJobWithinVideoExportLimit(data);

      expect(mockTx.credits.aggregate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            createdAt: { gte: getBillingMonthStart(subscriptionCreatedAt).toDate() },
          }),
        })
      );
    });

    it('returns an existing org-scoped job for an idempotency key before admission below the cap', async () => {
      const existing = { id: 'job-existing', ...data, idempotencyKey: 'attempt-1' };
      mockTx.aIMediaJob.findUnique.mockResolvedValue(existing);

      const result = await repository.createMediaJobWithinVideoExportLimit({
        ...data,
        idempotencyKey: 'attempt-1',
      });

      expect(result).toEqual(existing);
      expect(mockTx.aIMediaJob.findUnique).toHaveBeenCalledWith({
        where: {
          organizationId_idempotencyKey: {
            organizationId: 'org-1',
            idempotencyKey: 'attempt-1',
          },
        },
      });
      expect(mockTx.credits.aggregate).not.toHaveBeenCalled();
      expect(mockTx.aIMediaJob.count).not.toHaveBeenCalled();
      expect(mockTx.aIMediaJob.create).not.toHaveBeenCalled();
    });

    it('replays the existing job at the cap instead of returning 402', async () => {
      const existing = { id: 'job-existing', ...data, idempotencyKey: 'attempt-1' };
      mockTx.aIMediaJob.findUnique.mockResolvedValue(existing);
      mockTx.credits.aggregate.mockResolvedValue({ _sum: { credits: 14 } });
      mockTx.aIMediaJob.count.mockResolvedValue(1);

      const result = await repository.createMediaJobWithinVideoExportLimit({
        ...data,
        idempotencyKey: 'attempt-1',
      });

      expect(result).toEqual(existing);
      expect(mockTx.aIMediaJob.create).not.toHaveBeenCalled();
    });

    it('resolves a P2002 unique-key race to the existing org-scoped job', async () => {
      const existing = { id: 'job-existing', ...data, idempotencyKey: 'attempt-1' };
      mockTx.aIMediaJob.findUnique.mockResolvedValue(null);
      mockTx.aIMediaJob.create.mockRejectedValue({ code: 'P2002' });
      mockMediaJob.findUnique.mockResolvedValue(existing);

      const result = await repository.createMediaJobWithinVideoExportLimit({
        ...data,
        idempotencyKey: 'attempt-1',
      });

      expect(result).toEqual(existing);
      expect(mockMediaJob.findUnique).toHaveBeenCalledWith({
        where: {
          organizationId_idempotencyKey: {
            organizationId: 'org-1',
            idempotencyKey: 'attempt-1',
          },
        },
      });
    });

    it('rethrows P2002 when no job exists for the idempotency key', async () => {
      const error = { code: 'P2002' };
      mockTx.aIMediaJob.findUnique.mockResolvedValue(null);
      mockTx.aIMediaJob.create.mockRejectedValue(error);
      mockMediaJob.findUnique.mockResolvedValue(null);

      await expect(
        repository.createMediaJobWithinVideoExportLimit({ ...data, idempotencyKey: 'attempt-1' })
      ).rejects.toBe(error);
    });

    it('creates directly without a lock when billing is disabled', async () => {
      delete process.env.STRIPE_PUBLISHABLE_KEY;
      mockMediaJob.create.mockResolvedValue({ id: 'job-direct' });

      const result = await repository.createMediaJobWithinVideoExportLimit(data);

      expect(result).toEqual({ id: 'job-direct' });
      expect(mockMediaJob.create).toHaveBeenCalledWith({ data });
      expect(mockTx.$queryRaw).not.toHaveBeenCalled();
    });

    it('replays an existing idempotency-key job with billing disabled', async () => {
      delete process.env.STRIPE_PUBLISHABLE_KEY;
      const existing = { id: 'job-existing', ...data, idempotencyKey: 'attempt-1' };
      mockMediaJob.create.mockRejectedValue({ code: 'P2002' });
      mockMediaJob.findUnique.mockResolvedValue(existing);

      const result = await repository.createMediaJobWithinVideoExportLimit({
        ...data,
        idempotencyKey: 'attempt-1',
      });

      expect(result).toEqual(existing);
      expect(mockMediaJob.create).toHaveBeenCalledWith({
        data: { ...data, idempotencyKey: 'attempt-1' },
      });
      expect(mockMediaJob.findUnique).toHaveBeenCalledWith({
        where: {
          organizationId_idempotencyKey: {
            organizationId: 'org-1',
            idempotencyKey: 'attempt-1',
          },
        },
      });
      expect(mockTx.$queryRaw).not.toHaveBeenCalled();
    });
  });

  // ── AIPromptLibraryItem ──

  describe('getPromptLibraryItems', () => {
    it('fetches library items ordered by createdAt desc', async () => {
      const items = [{ id: '1', organizationId: 'org1', title: 'My Prompt', content: '...' }];
      mockPromptLibraryItem.findMany.mockResolvedValue(items);

      const result = await repository.getPromptLibraryItems('org1');

      expect(mockPromptLibraryItem.findMany).toHaveBeenCalledWith({
        where: { organizationId: 'org1' },
        orderBy: { createdAt: 'desc' },
      });
      expect(result).toEqual(items);
    });

    it('returns empty when no items exist', async () => {
      mockPromptLibraryItem.findMany.mockResolvedValue([]);
      const result = await repository.getPromptLibraryItems('org1');
      expect(result).toEqual([]);
    });
  });

  describe('createPromptLibraryItem', () => {
    it('creates an item', async () => {
      const data = { organizationId: 'org1', title: 'My Prompt', content: 'Act as...' };
      const created = { id: 'li1', ...data };
      mockPromptLibraryItem.create.mockResolvedValue(created);

      const result = await repository.createPromptLibraryItem(data);

      expect(mockPromptLibraryItem.create).toHaveBeenCalledWith({ data });
      expect(result).toEqual(created);
    });
  });

  describe('deletePromptLibraryItem', () => {
    it('deletes scoped by id and organizationId', async () => {
      mockPromptLibraryItem.deleteMany.mockResolvedValue({ count: 1 });

      const result = await repository.deletePromptLibraryItem('li1', 'org1');

      expect(mockPromptLibraryItem.deleteMany).toHaveBeenCalledWith({
        where: { id: 'li1', organizationId: 'org1' },
      });
      expect(result).toEqual({ count: 1 });
    });

    it('returns count 0 when item does not belong to the org', async () => {
      mockPromptLibraryItem.deleteMany.mockResolvedValue({ count: 0 });

      const result = await repository.deletePromptLibraryItem('li1', 'org1');

      expect(result).toEqual({ count: 0 });
    });
  });

  // ── AIContentIndex ──

  describe('getContentIndexEntries', () => {
    it('fetches by org + sourceType + sourceId', async () => {
      const rows = [{ organizationId: 'org1', sourceType: 'file', sourceId: 'doc1', chunkIndex: 0 }];
      mockContentIndex.findMany.mockResolvedValue(rows);

      const result = await repository.getContentIndexEntries('org1', 'file', 'doc1');

      expect(mockContentIndex.findMany).toHaveBeenCalledWith({
        where: { organizationId: 'org1', sourceType: 'file', sourceId: 'doc1' },
      });
      expect(result).toEqual(rows);
    });
  });

  describe('createContentIndex', () => {
    it('creates a content index entry', async () => {
      const data = {
        organizationId: 'org1',
        sourceType: 'file',
        sourceId: 'doc1',
        chunkIndex: 0,
        contentHash: 'abc12345',
        chunk: 'Hello world',
      };
      const created = { id: 'ci1', ...data };
      mockContentIndex.create.mockResolvedValue(created);

      const result = await repository.createContentIndex(data);

      expect(mockContentIndex.create).toHaveBeenCalledWith({ data });
      expect(result).toEqual(created);
    });
  });

  describe('deleteContentIndexEntries', () => {
    it('deleteMany by org + sourceType + sourceId', async () => {
      mockContentIndex.deleteMany.mockResolvedValue({ count: 3 });

      const result = await repository.deleteContentIndexEntries('org1', 'file', 'doc1');

      expect(mockContentIndex.deleteMany).toHaveBeenCalledWith({
        where: { organizationId: 'org1', sourceType: 'file', sourceId: 'doc1' },
      });
      expect(result).toEqual({ count: 3 });
    });
  });

  describe('upsertContentIndex', () => {
    it('upserts by composite unique key', async () => {
      const data = {
        organizationId: 'org1',
        sourceType: 'file',
        sourceId: 'doc1',
        chunkIndex: 2,
        contentHash: 'def67890',
        chunk: 'Some content',
      };
      const upserted = { id: 'ci2', ...data };
      mockContentIndex.upsert.mockResolvedValue(upserted);

      const result = await repository.upsertContentIndex(data);

      expect(mockContentIndex.upsert).toHaveBeenCalledWith({
        where: {
          organizationId_sourceType_sourceId_chunkIndex: {
            organizationId: 'org1',
            sourceType: 'file',
            sourceId: 'doc1',
            chunkIndex: 2,
          },
        },
        create: data,
        update: { contentHash: 'def67890', chunk: 'Some content' },
      });
      expect(result).toEqual(upserted);
    });

    it('does not include key fields in the update payload', async () => {
      const data = {
        organizationId: 'org1',
        sourceType: 'page',
        sourceId: 'p1',
        chunkIndex: 0,
        contentHash: 'aaa11111',
      };

      await repository.upsertContentIndex(data);

      const call = mockContentIndex.upsert.mock.calls[0][0];
      expect(call.update).not.toHaveProperty('organizationId');
      expect(call.update).not.toHaveProperty('sourceType');
      expect(call.update).not.toHaveProperty('sourceId');
      expect(call.update).not.toHaveProperty('chunkIndex');
      expect(call.update).toEqual({ contentHash: 'aaa11111' });
    });
  });

  // ── AIOrgProviderConfig ──

  describe('getOrgProviderConfigs', () => {
    it('fetches configs for an organization', async () => {
      const configs = [
        { id: '1', organizationId: 'org1', identifier: 'openai', enabled: true },
      ];
      mockOrgProviderConfig.findMany.mockResolvedValue(configs);

      const result = await repository.getOrgProviderConfigs('org1');

      expect(mockOrgProviderConfig.findMany).toHaveBeenCalledWith({
        where: { organizationId: 'org1' },
      });
      expect(result).toEqual(configs);
    });

    it('returns empty when org has no configs', async () => {
      mockOrgProviderConfig.findMany.mockResolvedValue([]);
      const result = await repository.getOrgProviderConfigs('org1');
      expect(result).toEqual([]);
    });
  });

  describe('getOrgProviderConfig', () => {
    it('fetches by composite key', async () => {
      const config = { organizationId: 'org1', identifier: 'openai', enabled: true };
      mockOrgProviderConfig.findUnique.mockResolvedValue(config);

      const result = await repository.getOrgProviderConfig('org1', 'openai');

      expect(mockOrgProviderConfig.findUnique).toHaveBeenCalledWith({
        where: { organizationId_identifier_version: { organizationId: 'org1', identifier: 'openai', version: 'v1' } },
      });
      expect(result).toEqual(config);
    });

    it('returns null when not found', async () => {
      mockOrgProviderConfig.findUnique.mockResolvedValue(null);
      expect(await repository.getOrgProviderConfig('org1', 'unknown')).toBeNull();
    });
  });

  describe('upsertOrgProviderConfig', () => {
    it('upserts by composite key', async () => {
      const data = { enabled: true, credentials: 'enc', defaultModel: 'gpt-4' };
      const upserted = { id: '1', organizationId: 'org1', identifier: 'openai', ...data };
      mockOrgProviderConfig.upsert.mockResolvedValue(upserted);

      const result = await repository.upsertOrgProviderConfig('org1', 'openai', data);

      expect(mockOrgProviderConfig.upsert).toHaveBeenCalledWith({
        where: { organizationId_identifier_version: { organizationId: 'org1', identifier: 'openai', version: 'v1' } },
        create: { organizationId: 'org1', identifier: 'openai', version: 'v1', ...data },
        update: data,
      });
      expect(result).toEqual(upserted);
    });
  });

  describe('deleteOrgProviderConfig', () => {
    it('deletes by composite key', async () => {
      const deleted = { organizationId: 'org1', identifier: 'openai' };
      mockOrgProviderConfig.delete.mockResolvedValue(deleted);

      const result = await repository.deleteOrgProviderConfig('org1', 'openai');

      expect(mockOrgProviderConfig.delete).toHaveBeenCalledWith({
        where: { organizationId_identifier_version: { organizationId: 'org1', identifier: 'openai', version: 'v1' } },
      });
      expect(result).toEqual(deleted);
    });
  });
});
