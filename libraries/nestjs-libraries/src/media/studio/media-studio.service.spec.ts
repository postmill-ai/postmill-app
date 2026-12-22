import { describe, it, expect, vi, beforeEach } from 'vitest';
import { HttpException } from '@nestjs/common';
import { MediaStudioService, StudioGenerateParams } from './media-studio.service';
import { UnknownCompletionError } from '@postmill-ai/nestjs-libraries/database/prisma/media-providers/media-job-lifecycle.service';
import { ProviderUpstreamError } from '@postmill-ai/provider-kernel';

function makeService() {
  const orgSettings = {
    getConfigForProvider: vi.fn().mockImplementation((_orgId: string, _provider: string, version?: string) =>
      Promise.resolve({
        credentials: { apiKey: 'test-key' },
        storageProviderId: null,
        storageRootFolderId: null,
        version: version ?? 'v1',
      })
    ),
    getProviders: vi.fn().mockResolvedValue([]),
    isProviderEnabledForOperation: vi.fn().mockResolvedValue(true),
  };

  const lifecycle = {
    createPendingJob: vi.fn().mockResolvedValue({ id: 'job-1' }),
    completeJob: vi.fn().mockResolvedValue(true),
    landExtraArtifacts: vi.fn().mockResolvedValue(0),
    attachProviderJob: vi.fn().mockResolvedValue(undefined),
    failJob: vi.fn().mockResolvedValue(undefined),
    webhookUrlFor: vi.fn().mockReturnValue('https://api.example.com/webhook/job-1'),
    processJob: vi.fn().mockResolvedValue('completed'),
    getJob: vi.fn().mockResolvedValue(null),
  };

  const aiSettings = {
    getMediaJobsByProvider: vi.fn().mockResolvedValue([]),
    updateMediaJob: vi.fn().mockResolvedValue(undefined),
  };

  const adapter = {
    identifier: 'test-provider',
    capabilities: { image: true, video: true, audio: false, avatar: false, tts: false, stt: false, upscale: false, bgRemove: false, inpaint: false, outpaint: false },
    generateImage: vi.fn(),
    generateVideo: vi.fn(),
    generateAudio: vi.fn(),
    listModels: vi.fn(),
  };
  const resolution = {
    resolveMedia: vi.fn().mockReturnValue(adapter),
  };

  const kernel = {
    getMetadata: vi.fn().mockReturnValue(undefined),
  };

  const storage = {
    resolveAdapterForFolder: vi.fn(),
    resolveAdapterForFile: vi.fn(),
    getLocalAdapterForOrg: vi.fn(),
    assertHostedStorageHeadroom: vi.fn().mockResolvedValue(undefined),
  };

  const fileService = {
    getFileById: vi.fn(),
    getFileByPath: vi.fn(),
    getFilesByPaths: vi.fn().mockResolvedValue([]),
  };

  const redis = {
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue('OK'),
  };

  const budget = {
    checkBudget: vi.fn().mockResolvedValue({ allowed: true }),
    recordSpend: vi.fn().mockResolvedValue(undefined),
    releaseReservation: vi.fn().mockResolvedValue(undefined),
  };

  const service = new MediaStudioService(
    orgSettings as never,
    lifecycle as never,
    aiSettings as never,
    resolution as never,
    kernel as never,
    storage as never,
    fileService as never,
    redis as never,
    budget as never,
  );

  return {
    service,
    orgSettings,
    lifecycle,
    aiSettings,
    adapter,
    resolution,
    kernel,
    storage,
    fileService,
    redis,
    budget,
  };
}

describe('MediaStudioService', () => {
  beforeEach(() => vi.clearAllMocks());

  describe('listModels', () => {
    it('resolves the adapter through ProviderKernel with stored version/credentials/org', async () => {
      const { service, orgSettings, resolution, adapter, redis } = makeService();
      adapter.listModels.mockResolvedValue([{ id: 'm1', label: 'M1' }]);

      const models = await service.listModels('org-1', 'test-provider', 'image');

      expect(redis.get).toHaveBeenCalledWith('studio:models:test-provider:image:org-1:default');
      expect(orgSettings.getConfigForProvider).toHaveBeenCalledWith('org-1', 'test-provider', undefined);
      expect(resolution.resolveMedia).toHaveBeenCalledWith('test-provider', {
        version: 'v1',
        credentials: { apiKey: 'test-key' },
        orgId: 'org-1',
      });
      expect(models).toEqual([{ id: 'm1', label: 'M1' }]);
    });

    it('passes explicit version query to config resolution', async () => {
      const { service, orgSettings, resolution, adapter, redis } = makeService();
      adapter.listModels.mockResolvedValue([{ id: 'm2', label: 'M2' }]);

      const models = await service.listModels('org-1', 'test-provider', 'image', 'v2');

      expect(redis.get).toHaveBeenCalledWith('studio:models:test-provider:image:org-1:v2');
      expect(orgSettings.getConfigForProvider).toHaveBeenCalledWith('org-1', 'test-provider', 'v2');
      expect(resolution.resolveMedia).toHaveBeenCalledWith('test-provider', {
        version: 'v2',
        credentials: { apiKey: 'test-key' },
        orgId: 'org-1',
      });
      expect(models).toEqual([{ id: 'm2', label: 'M2' }]);
    });

    it('returns [] when the org has no credentials', async () => {
      const { service, orgSettings, resolution } = makeService();
      orgSettings.getConfigForProvider.mockResolvedValue({
        credentials: {},
        storageProviderId: null,
        storageRootFolderId: null,
        version: 'v1',
      });

      const models = await service.listModels('org-1', 'test-provider', 'image');
      expect(models).toEqual([]);
      expect(resolution.resolveMedia).not.toHaveBeenCalled();
    });

    it('falls back to static metadata models when the live catalog is empty', async () => {
      const { service, kernel, adapter, redis } = makeService();
      adapter.listModels.mockResolvedValue([]);
      kernel.getMetadata.mockReturnValue({
        mediaModels: {
          'text-to-image': [
            { id: 'model-a', label: 'Model A', fields: [] },
            { id: 'model-b', label: 'Model B', fields: [] },
          ],
        },
      });

      const models = await service.listModels('org-1', 'test-provider', 'image');

      expect(models).toEqual([
        { id: 'model-a', label: 'Model A' },
        { id: 'model-b', label: 'Model B' },
      ]);
      expect(redis.set).toHaveBeenCalledWith(
        'studio:models:test-provider:image:org-1:default',
        JSON.stringify([
          { id: 'model-a', label: 'Model A' },
          { id: 'model-b', label: 'Model B' },
        ]),
        60,
      );
    });

    it('falls back to static metadata models when the adapter has no listModels', async () => {
      const { service, kernel, adapter } = makeService();
      adapter.listModels = undefined;
      kernel.getMetadata.mockReturnValue({
        mediaModels: {
          'text-to-video': [{ id: 'vid-1', label: 'Vid 1', fields: [] }],
        },
      });

      const models = await service.listModels('org-1', 'test-provider', 'video');

      expect(models).toEqual([{ id: 'vid-1', label: 'Vid 1' }]);
    });
  });

  describe('generate', () => {
    it('creates a pending job tagged with the stored version and resolves the adapter via ProviderKernel', async () => {
      const { service, orgSettings, resolution, lifecycle, adapter } = makeService();
      adapter.generateImage.mockResolvedValue({ multi: false, image: 'https://provider.test/out.png' });

      const params: StudioGenerateParams = {
        operation: 'image',
        input: { prompt: 'a cat' },
      };

      const result = await service.generate('org-1', 'user-1', 'test-provider', params);

      expect(result).toEqual({ jobId: 'job-1' });
      expect(lifecycle.createPendingJob).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: 'org-1',
          provider: 'test-provider',
          operation: 'image',
          version: 'v1',
        }),
      );
      expect(orgSettings.getConfigForProvider).toHaveBeenCalledWith('org-1', 'test-provider', undefined);
      expect(resolution.resolveMedia).toHaveBeenCalledWith('test-provider', {
        version: 'v1',
        credentials: { apiKey: 'test-key' },
        orgId: 'org-1',
      });
      expect(adapter.generateImage).toHaveBeenCalledWith('a cat', expect.objectContaining({
        credentials: { apiKey: 'test-key' },
        webhookUrl: 'https://api.example.com/webhook/job-1',
      }));
      expect(lifecycle.completeJob).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'job-1' }),
        'https://provider.test/out.png',
        undefined,
        undefined,
        { rethrowStorageQuota: true },
      );
    });

    it('passes explicit version query to config resolution and job ledger', async () => {
      const { service, orgSettings, resolution, lifecycle, adapter } = makeService();
      adapter.generateImage.mockResolvedValue({ multi: false, image: 'https://provider.test/out.png' });

      const params: StudioGenerateParams = {
        operation: 'image',
        input: { prompt: 'a cat' },
        version: 'v2',
      };

      const result = await service.generate('org-1', 'user-1', 'test-provider', params);

      expect(result).toEqual({ jobId: 'job-1' });
      expect(lifecycle.createPendingJob).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: 'org-1',
          provider: 'test-provider',
          operation: 'image',
          version: 'v2',
        }),
      );
      expect(orgSettings.getConfigForProvider).toHaveBeenCalledWith('org-1', 'test-provider', 'v2');
      expect(resolution.resolveMedia).toHaveBeenCalledWith('test-provider', {
        version: 'v2',
        credentials: { apiKey: 'test-key' },
        orgId: 'org-1',
      });
    });

    // Sentry POSTMILL-APP-P: the provider's failure must (a) be stored on the
    // job in its attributed form for the render queue and (b) propagate as the
    // same typed error so the HTTP layer answers 502, not a Postmill 500.
    it('marks the job failed with the attributed provider message and rethrows the typed error', async () => {
      const { service, adapter, lifecycle } = makeService();
      const upstream = new ProviderUpstreamError(
        { domain: 'media', providerId: 'test-provider', providerName: 'Test Provider', operation: 'image' },
        'quota',
        'You exceeded your current quota',
        429,
      );
      adapter.generateImage.mockRejectedValue(upstream);

      await expect(
        service.generate('org-1', 'user-1', 'test-provider', {
          operation: 'image',
          input: { prompt: 'a cat' },
        }),
      ).rejects.toBe(upstream);

      expect(lifecycle.failJob).toHaveBeenCalledWith(
        { id: 'job-1' },
        "Test Provider reports the account's quota or billing limit was reached (HTTP 429): You exceeded your current quota",
        { notify: false, kind: 'quota', reverseSpend: true },
      );
    });

    it('normalizes an unstructured exhausted-balance failure and rethrows the typed error', async () => {
      const { service, adapter, lifecycle } = makeService();
      adapter.generateVideo.mockRejectedValue(new Error('Account balance is insufficient'));

      await expect(
        service.generate('org-1', 'user-1', 'test-provider', {
          operation: 'video',
          input: { prompt: 'a cat' },
        }),
      ).rejects.toMatchObject({ name: 'ProviderUpstreamError', kind: 'quota' });

      expect(lifecycle.failJob).toHaveBeenCalledWith(
        { id: 'job-1' },
        expect.stringContaining('quota or billing limit'),
        { notify: false, kind: 'quota', reverseSpend: true },
      );
    });

    it('rethrows a storage-quota 402 from completion instead of turning it into a generic 500', async () => {
      const { service, adapter, lifecycle } = makeService();
      const quota = new HttpException(
        'Hosted storage limit reached. Buy a storage add-on or upgrade your plan.',
        402
      );
      adapter.generateImage.mockResolvedValue({ image: 'https://provider.test/out.png' });
      lifecycle.completeJob.mockRejectedValueOnce(quota);

      await expect(
        service.generate('org-1', 'user-1', 'test-provider', {
          operation: 'image',
          input: { prompt: 'a cat' },
        }),
      ).rejects.toBe(quota);

      // completeJob already marked the job failed before rethrowing.
      expect(lifecycle.failJob).not.toHaveBeenCalled();
    });

    it('does not fail a studio job whose completion state is unknown', async () => {
      const { service, adapter, lifecycle } = makeService();
      adapter.generateImage.mockResolvedValue({ image: 'https://provider.test/out.png' });
      lifecycle.completeJob.mockRejectedValueOnce(
        new UnknownCompletionError(new Error('database read unavailable')),
      );

      await expect(
        service.generate('org-1', 'user-1', 'test-provider', {
          operation: 'image',
          input: { prompt: 'a cat' },
        }),
      ).resolves.toEqual({ jobId: 'job-1' });

      expect(lifecycle.failJob).not.toHaveBeenCalled();
      expect(lifecycle.landExtraArtifacts).not.toHaveBeenCalled();
    });

    it('rejects when the provider is not configured', async () => {
      const { service, orgSettings } = makeService();
      orgSettings.getConfigForProvider.mockResolvedValue({
        credentials: {},
        storageProviderId: null,
        storageRootFolderId: null,
        version: 'v1',
      });

      await expect(
        service.generate('org-1', 'user-1', 'test-provider', {
          operation: 'image',
          input: { prompt: 'a cat' },
        }),
      ).rejects.toThrow('not configured');
    });

    it('blocks generation for a disabled provider before resolving credentials (1.7)', async () => {
      const { service, orgSettings, resolution } = makeService();
      orgSettings.isProviderEnabledForOperation.mockResolvedValue(false);

      await expect(
        service.generate('org-1', 'user-1', 'test-provider', {
          operation: 'image',
          input: { prompt: 'a cat' },
        }),
      ).rejects.toThrow('disabled');
      // never reaches credential resolution / adapter dispatch
      expect(orgSettings.getConfigForProvider).not.toHaveBeenCalled();
      expect(resolution.resolveMedia).not.toHaveBeenCalled();
    });
  });

  describe('generate budget admission and spend (KAN-1621/KAN-1633)', () => {
    it('refuses a non-Replicate descriptor studio before creating a job when the org cap is exhausted', async () => {
      const { service, adapter, lifecycle, budget } = makeService();
      budget.checkBudget.mockResolvedValue({ allowed: false, reason: 'org_budget_exceeded' });

      await expect(
        service.generate('org-1', 'user-1', 'runway', {
          operation: 'image',
          model: 'gen4_image',
          input: { prompt: 'a cat' },
        }),
      ).rejects.toMatchObject({
        name: 'BudgetExceeded',
        message: 'org_budget_exceeded',
        scope: 'media',
        organizationId: 'org-1',
      });

      expect(budget.checkBudget).toHaveBeenCalledWith('media', 'org-1', 'runway', {
        reservationUsd: 0.04,
      });
      expect(lifecycle.createPendingJob).not.toHaveBeenCalled();
      expect(adapter.generateImage).not.toHaveBeenCalled();
      expect(budget.recordSpend).not.toHaveBeenCalled();
      expect(budget.releaseReservation).not.toHaveBeenCalled();
    });

    it('charges an accepted non-Replicate image run with the per-operation estimate', async () => {
      const { service, adapter, lifecycle, aiSettings, budget } = makeService();
      adapter.generateImage.mockResolvedValue({ image: 'https://provider.test/out.png' });
      budget.checkBudget.mockResolvedValue({ allowed: true, reservationId: 'res-generic' });

      const result = await service.generate('org-1', 'user-1', 'runway', {
        operation: 'image',
        model: 'gen4_image',
        input: { prompt: 'a cat' },
      });

      expect(result).toEqual({ jobId: 'job-1' });
      expect(budget.checkBudget).toHaveBeenCalledWith('media', 'org-1', 'runway', {
        reservationUsd: 0.04,
      });
      expect(budget.recordSpend).toHaveBeenCalledWith({
        id: 'media-charge-job-1',
        scope: 'media',
        organizationId: 'org-1',
        userId: 'user-1',
        provider: 'runway',
        model: 'gen4_image',
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0.04,
        reservationId: 'res-generic',
      });
      expect(aiSettings.updateMediaJob).toHaveBeenCalledWith('org-1', 'job-1', {
        costUsd: 0.04,
      });
      expect(budget.releaseReservation).toHaveBeenCalledWith('res-generic');
      expect(lifecycle.completeJob).toHaveBeenCalled();
    });

    it('charges an accepted non-Replicate video run with the per-operation estimate', async () => {
      const { service, adapter, budget, lifecycle } = makeService();
      adapter.generateVideo.mockResolvedValue({ jobId: 'upstream-1' });
      budget.checkBudget.mockResolvedValue({ allowed: true, reservationId: 'res-video' });

      await service.generate('org-1', 'user-1', 'kling', {
        operation: 'video',
        model: 'kling-v2',
        input: { prompt: 'a cat' },
      });

      expect(budget.checkBudget).toHaveBeenCalledWith('media', 'org-1', 'kling', {
        reservationUsd: 0.5,
      });
      expect(budget.recordSpend).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'media-charge-job-1',
          provider: 'kling',
          model: 'kling-v2',
          costUsd: 0.5,
          reservationId: 'res-video',
        }),
      );
      expect(lifecycle.attachProviderJob).toHaveBeenCalledWith('job-1', 'upstream-1', 'org-1');
      expect(lifecycle.attachProviderJob.mock.invocationCallOrder[0]).toBeLessThan(
        budget.recordSpend.mock.invocationCallOrder[0],
      );
    });

    it('leaves a failed attach uncharged and fails the job for reversal (KAN-2359)', async () => {
      const { service, adapter, lifecycle, aiSettings, budget } = makeService();
      adapter.generateVideo.mockResolvedValue({ jobId: 'upstream-1' });
      lifecycle.attachProviderJob.mockRejectedValueOnce(new Error('media job update failed'));
      budget.checkBudget.mockResolvedValue({ allowed: true, reservationId: 'res-attach' });

      await expect(
        service.generate('org-1', 'user-1', 'kling', {
          operation: 'video',
          model: 'kling-v2',
          input: { prompt: 'a cat' },
        }),
      ).rejects.toThrow('media job update failed');

      expect(budget.recordSpend).not.toHaveBeenCalled();
      expect(aiSettings.updateMediaJob).not.toHaveBeenCalled();
      expect(budget.releaseReservation).toHaveBeenCalledWith('res-attach');
      expect(lifecycle.failJob).toHaveBeenCalledWith(
        { id: 'job-1' },
        'media job update failed',
        expect.objectContaining({ notify: false, reverseSpend: true }),
      );
    });

    it('records no spend when a non-Replicate provider rejects the submission, and releases the lease', async () => {
      const { service, adapter, lifecycle, aiSettings, budget } = makeService();
      const upstream = new ProviderUpstreamError(
        { domain: 'media', providerId: 'runway', providerName: 'Runway', operation: 'image' },
        'quota',
        'payment required',
        402,
      );
      adapter.generateImage.mockRejectedValue(upstream);
      budget.checkBudget.mockResolvedValue({ allowed: true, reservationId: 'res-generic-3' });

      await expect(
        service.generate('org-1', 'user-1', 'runway', {
          operation: 'image',
          model: 'gen4_image',
          input: { prompt: 'a cat' },
        }),
      ).rejects.toBe(upstream);

      expect(budget.recordSpend).not.toHaveBeenCalled();
      expect(aiSettings.updateMediaJob).not.toHaveBeenCalled();
      expect(budget.releaseReservation).toHaveBeenCalledWith('res-generic-3');
      expect(lifecycle.failJob).toHaveBeenCalledWith(
        { id: 'job-1' },
        expect.any(String),
        expect.objectContaining({ reverseSpend: true }),
      );
    });

    it('refuses a Replicate run before creating a job when the org cap is exhausted', async () => {
      const { service, adapter, lifecycle, budget } = makeService();
      budget.checkBudget.mockResolvedValue({ allowed: false, reason: 'org_budget_exceeded' });

      await expect(
        service.generate('org-1', 'user-1', 'replicate', {
          operation: 'image',
          model: 'black-forest-labs/flux-dev',
          input: { prompt: 'a cat' },
        }),
      ).rejects.toMatchObject({
        name: 'BudgetExceeded',
        message: 'org_budget_exceeded',
        scope: 'media',
        organizationId: 'org-1',
      });

      expect(budget.checkBudget).toHaveBeenCalledWith('media', 'org-1', 'replicate', {
        reservationUsd: 0.025,
      });
      expect(lifecycle.createPendingJob).not.toHaveBeenCalled();
      expect(adapter.generateImage).not.toHaveBeenCalled();
      expect(budget.recordSpend).not.toHaveBeenCalled();
      expect(budget.releaseReservation).not.toHaveBeenCalled();
    });

    it('charges an accepted Replicate image run under the job-keyed id and settles the reservation', async () => {
      const { service, adapter, lifecycle, aiSettings, budget } = makeService();
      adapter.generateImage.mockResolvedValue({ image: 'https://provider.test/out.png' });
      budget.checkBudget.mockResolvedValue({ allowed: true, reservationId: 'res-1' });

      const result = await service.generate('org-1', 'user-1', 'replicate', {
        operation: 'image',
        model: 'black-forest-labs/flux-dev',
        input: { prompt: 'a cat' },
      });

      expect(result).toEqual({ jobId: 'job-1' });
      expect(budget.checkBudget).toHaveBeenCalledWith('media', 'org-1', 'replicate', {
        reservationUsd: 0.025,
      });
      expect(budget.recordSpend).toHaveBeenCalledWith({
        id: 'media-charge-job-1',
        scope: 'media',
        organizationId: 'org-1',
        userId: 'user-1',
        provider: 'replicate',
        model: 'black-forest-labs/flux-dev',
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0.025,
        reservationId: 'res-1',
      });
      expect(aiSettings.updateMediaJob).toHaveBeenCalledWith('org-1', 'job-1', {
        costUsd: 0.025,
      });
      expect(budget.releaseReservation).toHaveBeenCalledWith('res-1');
      expect(lifecycle.completeJob).toHaveBeenCalled();
    });

    it('charges a duration-priced Replicate video run using the resolved duration', async () => {
      const { service, adapter, budget } = makeService();
      adapter.generateVideo.mockResolvedValue({ jobId: 'pred-1' });
      budget.checkBudget.mockResolvedValue({ allowed: true, reservationId: 'res-2' });

      await service.generate('org-1', 'user-1', 'replicate', {
        operation: 'video',
        model: 'bytedance/seedance-1-pro',
        input: { prompt: 'a cat', duration: 10 },
      });

      expect(budget.checkBudget).toHaveBeenCalledWith('media', 'org-1', 'replicate', {
        reservationUsd: 4,
      });
      expect(budget.recordSpend).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'media-charge-job-1',
          provider: 'replicate',
          model: 'bytedance/seedance-1-pro',
          costUsd: 4,
          reservationId: 'res-2',
        }),
      );
    });

    it('reserves and charges the per-operation fallback for an unpriced Replicate model', async () => {
      const { service, adapter, budget } = makeService();
      adapter.generateAudio.mockResolvedValue({ jobId: 'pred-audio' });
      budget.checkBudget.mockResolvedValue({ allowed: true, reservationId: 'res-5' });

      await service.generate('org-1', 'user-1', 'replicate', {
        operation: 'audio',
        model: 'meta/musicgen',
        input: { prompt: 'ambient' },
      });

      expect(budget.checkBudget).toHaveBeenCalledWith('media', 'org-1', 'replicate', {
        reservationUsd: 0.1,
      });
      expect(budget.recordSpend).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'media-charge-job-1',
          model: 'meta/musicgen',
          costUsd: 0.1,
          reservationId: 'res-5',
        }),
      );
    });

    it('records no spend when the provider rejects the Replicate submission, and releases the lease', async () => {
      const { service, adapter, lifecycle, aiSettings, budget } = makeService();
      const upstream = new ProviderUpstreamError(
        { domain: 'media', providerId: 'replicate', providerName: 'Replicate', operation: 'image' },
        'quota',
        'payment required',
        402,
      );
      adapter.generateImage.mockRejectedValue(upstream);
      budget.checkBudget.mockResolvedValue({ allowed: true, reservationId: 'res-3' });

      await expect(
        service.generate('org-1', 'user-1', 'replicate', {
          operation: 'image',
          model: 'black-forest-labs/flux-dev',
          input: { prompt: 'a cat' },
        }),
      ).rejects.toBe(upstream);

      expect(budget.recordSpend).not.toHaveBeenCalled();
      expect(aiSettings.updateMediaJob).not.toHaveBeenCalled();
      expect(budget.releaseReservation).toHaveBeenCalledWith('res-3');
      expect(lifecycle.failJob).toHaveBeenCalledWith(
        { id: 'job-1' },
        expect.any(String),
        expect.objectContaining({ reverseSpend: true }),
      );
    });

    it('keeps the charge when the provider delivered but local storage failed', async () => {
      const { service, adapter, lifecycle, budget } = makeService();
      adapter.generateImage.mockResolvedValue({ image: 'https://provider.test/out.png' });
      lifecycle.completeJob.mockResolvedValue(false);
      budget.checkBudget.mockResolvedValue({ allowed: true, reservationId: 'res-4' });

      await expect(
        service.generate('org-1', 'user-1', 'replicate', {
          operation: 'image',
          model: 'black-forest-labs/flux-dev',
          input: { prompt: 'a cat' },
        }),
      ).rejects.toThrow('Failed to store generated image');

      expect(budget.recordSpend).toHaveBeenCalledTimes(1);
      expect(lifecycle.failJob).toHaveBeenCalledWith(
        { id: 'job-1' },
        'Failed to store generated image',
        expect.objectContaining({ reverseSpend: false }),
      );
    });

    it('retries a transient spend-log failure on an accepted async video run', async () => {
      const { service, adapter, lifecycle, aiSettings, budget } = makeService();
      adapter.generateVideo.mockResolvedValue({ jobId: 'upstream-1' });
      budget.checkBudget.mockResolvedValue({ allowed: true, reservationId: 'res-video' });
      budget.recordSpend
        .mockRejectedValueOnce(new Error('ledger connection reset'))
        .mockResolvedValueOnce(undefined);

      await expect(
        service.generate('org-1', 'user-1', 'kling', {
          operation: 'video',
          model: 'kling-v2',
          input: { prompt: 'a cat' },
        }),
      ).resolves.toEqual({ jobId: 'job-1' });

      expect(budget.recordSpend).toHaveBeenCalledTimes(2);
      expect(aiSettings.updateMediaJob).toHaveBeenCalledWith('org-1', 'job-1', { costUsd: 0.5 });
      expect(lifecycle.attachProviderJob).toHaveBeenCalledWith('job-1', 'upstream-1', 'org-1');
      expect(budget.releaseReservation).toHaveBeenCalledWith('res-video');
    });

    it('keeps the reservation lease when an accepted image run cannot record spend', async () => {
      const { service, adapter, lifecycle, aiSettings, budget } = makeService();
      adapter.generateImage.mockResolvedValue({ image: 'https://provider.test/out.png' });
      budget.checkBudget.mockResolvedValue({ allowed: true, reservationId: 'res-image' });
      budget.recordSpend.mockRejectedValue(new Error('ledger down'));

      await expect(
        service.generate('org-1', 'user-1', 'runway', {
          operation: 'image',
          model: 'gen4_image',
          input: { prompt: 'a cat' },
        }),
      ).resolves.toEqual({ jobId: 'job-1' });

      expect(budget.recordSpend).toHaveBeenCalledTimes(3);
      expect(aiSettings.updateMediaJob).not.toHaveBeenCalled();
      expect(lifecycle.completeJob).toHaveBeenCalled();
      expect(budget.releaseReservation).not.toHaveBeenCalled();
    });

    it('keeps the reservation lease when an accepted async video run cannot record spend', async () => {
      const { service, adapter, lifecycle, aiSettings, budget } = makeService();
      adapter.generateVideo.mockResolvedValue({ jobId: 'upstream-1' });
      budget.checkBudget.mockResolvedValue({ allowed: true, reservationId: 'res-video' });
      budget.recordSpend.mockRejectedValue(new Error('ledger down'));

      await expect(
        service.generate('org-1', 'user-1', 'kling', {
          operation: 'video',
          model: 'kling-v2',
          input: { prompt: 'a cat' },
        }),
      ).resolves.toEqual({ jobId: 'job-1' });

      expect(budget.recordSpend).toHaveBeenCalledTimes(3);
      expect(aiSettings.updateMediaJob).not.toHaveBeenCalled();
      expect(lifecycle.attachProviderJob).toHaveBeenCalledWith('job-1', 'upstream-1', 'org-1');
      expect(budget.releaseReservation).not.toHaveBeenCalled();
    });
  });

  describe('generate sync image multi-artifact fan-out', () => {
    it('lands every extra image from result.images as a sibling job after the primary completes', async () => {
      const { service, lifecycle, adapter } = makeService();
      const metadata = { provider: 'test-provider', model: 'm1' };
      adapter.generateImage.mockResolvedValue({
        multi: true,
        image: 'https://provider.test/a.png',
        images: ['https://provider.test/a.png', 'https://provider.test/b.png', 'https://provider.test/c.png'],
        metadata,
      });

      const result = await service.generate('org-1', 'user-1', 'test-provider', {
        operation: 'image',
        input: { prompt: 'a cat' },
      });

      expect(result).toEqual({ jobId: 'job-1' });
      expect(lifecycle.completeJob).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'job-1' }),
        'https://provider.test/a.png',
        metadata,
        undefined,
        {
          rethrowStorageQuota: true,
          extraArtifactUrls: [
            'https://provider.test/b.png',
            'https://provider.test/c.png',
          ],
        },
      );
      expect(lifecycle.landExtraArtifacts).toHaveBeenCalledTimes(1);
      expect(lifecycle.landExtraArtifacts).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'job-1' }),
        ['https://provider.test/b.png', 'https://provider.test/c.png'],
        metadata,
      );
      // primary-first: the extra fan-out only runs after the primary completed
      expect(lifecycle.completeJob.mock.invocationCallOrder[0]).toBeLessThan(
        lifecycle.landExtraArtifacts.mock.invocationCallOrder[0],
      );
    });

    it('does not fan out when the provider returns a single image', async () => {
      const { service, lifecycle, adapter } = makeService();
      adapter.generateImage.mockResolvedValue({
        multi: false,
        image: 'https://provider.test/a.png',
        images: ['https://provider.test/a.png'],
      });

      await service.generate('org-1', 'user-1', 'test-provider', {
        operation: 'image',
        input: { prompt: 'a cat' },
      });

      expect(lifecycle.landExtraArtifacts).not.toHaveBeenCalled();
    });

    it('does not fan out extras when the primary completion fails', async () => {
      const { service, lifecycle, adapter } = makeService();
      lifecycle.completeJob.mockResolvedValue(false);
      adapter.generateImage.mockResolvedValue({
        multi: true,
        image: 'https://provider.test/a.png',
        images: ['https://provider.test/a.png', 'https://provider.test/b.png'],
      });

      await expect(
        service.generate('org-1', 'user-1', 'test-provider', {
          operation: 'image',
          input: { prompt: 'a cat' },
        }),
      ).rejects.toThrow('Failed to store generated image');
      expect(lifecycle.landExtraArtifacts).not.toHaveBeenCalled();
    });
  });

  describe('generate model validation', () => {
    const staticCatalog = {
      hasModelList: false,
      mediaModels: {
        'text-to-video': [
          { id: 'fal-ai/kling-video/v2.5-turbo/pro/text-to-video', label: 'Kling 2.5 Turbo Pro', fields: [] },
          { id: 'fal-ai/kling-video/v2.6/pro/text-to-video', label: 'Kling 2.6 Pro', fields: [] },
        ],
      },
    };

    it('rejects a model from another provider before creating the job (stale cross-provider model)', async () => {
      const { service, kernel, lifecycle, adapter } = makeService();
      kernel.getMetadata.mockReturnValue(staticCatalog);

      await expect(
        service.generate('org-1', 'user-1', 'test-provider', {
          operation: 'video',
          model: 'veo-3.1-generate-001',
          input: { prompt: 'a rocket' },
        }),
      ).rejects.toThrow(
        'Model "veo-3.1-generate-001" is not available for media provider "test-provider"',
      );

      expect(lifecycle.createPendingJob).not.toHaveBeenCalled();
      expect(adapter.generateVideo).not.toHaveBeenCalled();
    });

    it('accepts a model from the provider static catalog', async () => {
      const { service, kernel, lifecycle, adapter } = makeService();
      kernel.getMetadata.mockReturnValue(staticCatalog);
      adapter.generateVideo.mockResolvedValue({ jobId: 'upstream-1' });

      const result = await service.generate('org-1', 'user-1', 'test-provider', {
        operation: 'video',
        model: 'fal-ai/kling-video/v2.6/pro/text-to-video',
        input: { prompt: 'a rocket' },
      });

      expect(result).toEqual({ jobId: 'job-1' });
      expect(adapter.generateVideo).toHaveBeenCalledWith(
        'a rocket',
        expect.objectContaining({ model: 'fal-ai/kling-video/v2.6/pro/text-to-video' }),
      );
      expect(lifecycle.attachProviderJob).toHaveBeenCalledWith('job-1', 'upstream-1', 'org-1');
    });

    it('skips validation when the provider declares no static model list', async () => {
      const { service, kernel, adapter } = makeService();
      kernel.getMetadata.mockReturnValue({ hasModelList: false });
      adapter.generateVideo.mockResolvedValue({ jobId: 'upstream-1' });

      const result = await service.generate('org-1', 'user-1', 'test-provider', {
        operation: 'video',
        model: 'any-free-form-model-id',
        input: { prompt: 'a rocket' },
      });

      expect(result).toEqual({ jobId: 'job-1' });
      expect(adapter.generateVideo).toHaveBeenCalled();
    });

    it('skips validation for hub providers with a live catalog (hasModelList), whose static list is only a fallback', async () => {
      const { service, kernel, adapter } = makeService();
      kernel.getMetadata.mockReturnValue({ ...staticCatalog, hasModelList: true });
      adapter.generateVideo.mockResolvedValue({ jobId: 'upstream-1' });

      const result = await service.generate('org-1', 'user-1', 'test-provider', {
        operation: 'video',
        model: 'some-live-catalog-model',
        input: { prompt: 'a rocket' },
      });

      expect(result).toEqual({ jobId: 'job-1' });
      expect(adapter.generateVideo).toHaveBeenCalled();
    });

    it('skips validation when no model is requested', async () => {
      const { service, kernel, adapter } = makeService();
      kernel.getMetadata.mockReturnValue(staticCatalog);
      adapter.generateVideo.mockResolvedValue({ jobId: 'upstream-1' });

      const result = await service.generate('org-1', 'user-1', 'test-provider', {
        operation: 'video',
        input: { prompt: 'a rocket' },
      });

      expect(result).toEqual({ jobId: 'job-1' });
      expect(adapter.generateVideo).toHaveBeenCalled();
    });
  });

  describe('generate mediaInputs resolution', () => {
    it('resolves a media-library file id to its provider-reachable URL', async () => {
      const { service, fileService, adapter } = makeService();
      fileService.getFileById.mockResolvedValue({
        id: 'file-1',
        path: 'https://cdn.test/cat.png',
        folderId: null,
      });
      adapter.generateImage.mockResolvedValue({ multi: false, image: 'https://provider.test/out.png' });

      const result = await service.generate('org-1', 'user-1', 'test-provider', {
        operation: 'image',
        input: { prompt: 'make it night' },
        mediaInputs: { image: 'file-1' },
      });

      expect(result).toEqual({ jobId: 'job-1' });
      expect(adapter.generateImage).toHaveBeenCalledWith(
        'make it night',
        expect.objectContaining({ input: { image: 'https://cdn.test/cat.png' } }),
      );
    });

    it('accepts an artifact URL that matches an org File row (agents hand over URLs, not ids)', async () => {
      const { service, fileService, adapter } = makeService();
      const url = 'https://app.example.com/uploads/org-1/cat.png';
      fileService.getFileById.mockRejectedValue(new Error('File not found'));
      fileService.getFilesByPaths.mockResolvedValue([{ path: url, id: 'file-1' }]);
      adapter.generateImage.mockResolvedValue({ multi: false, image: 'https://provider.test/out.png' });

      const result = await service.generate('org-1', 'user-1', 'test-provider', {
        operation: 'image',
        input: { prompt: 'make it night' },
        mediaInputs: { image: url },
      });

      expect(result).toEqual({ jobId: 'job-1' });
      expect(fileService.getFilesByPaths).toHaveBeenCalledWith('org-1', [url]);
      expect(adapter.generateImage).toHaveBeenCalledWith(
        'make it night',
        expect.objectContaining({ input: { image: url } }),
      );
    });

    it('rejects an unknown external URL instead of passing it through to the provider', async () => {
      const { service, fileService, adapter } = makeService();
      fileService.getFileById.mockRejectedValue(new Error('File not found'));
      fileService.getFilesByPaths.mockResolvedValue([]);

      await expect(
        service.generate('org-1', 'user-1', 'test-provider', {
          operation: 'image',
          input: { prompt: 'make it night' },
          mediaInputs: { image: 'https://evil.test/spy.png' },
        }),
      ).rejects.toThrow('File not found');
      expect(adapter.generateImage).not.toHaveBeenCalled();
    });
  });

  describe('listJobs drive-on-read fan-out (§3.3)', () => {
    it('bounds concurrent processJob calls to the drive-concurrency limit (≤3) with 20 pending', async () => {
      const { service, aiSettings, lifecycle } = makeService();
      const pending = Array.from({ length: 20 }, (_, i) => ({
        id: `job-${i}`,
        status: 'pending',
        operation: 'video',
        artifactUrl: null,
        error: null,
        createdAt: new Date(),
      }));
      aiSettings.getMediaJobsByProvider.mockResolvedValue(pending);

      let inFlight = 0;
      let maxInFlight = 0;
      lifecycle.processJob.mockImplementation(async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 0));
        inFlight--;
        return 'pending';
      });

      await service.listJobs('org-1', 'test-provider');

      // every pending job is driven, but never more than the concurrency cap at once
      expect(lifecycle.processJob).toHaveBeenCalledTimes(20);
      expect(maxInFlight).toBeLessThanOrEqual(3);
    });
  });

  describe('getJob single-job polling', () => {
    it('drives a pending job on read and returns the completed file id without a webhook', async () => {
      const { service, lifecycle, fileService } = makeService();
      const pending = {
        id: 'job-1',
        organizationId: 'org-1',
        status: 'pending',
        operation: 'image',
        model: 'model-a',
        artifactUrl: 'pending://upstream-1',
        error: null,
        createdAt: new Date(),
      };
      const completed = {
        ...pending,
        status: 'completed',
        artifactUrl: '/uploads/org-1/generated.png',
      };
      lifecycle.getJob
        .mockResolvedValueOnce(pending)
        .mockResolvedValueOnce(completed);
      lifecycle.processJob.mockResolvedValue('completed');
      fileService.getFilesByPaths.mockResolvedValue([
        { id: 'file-1', path: '/uploads/org-1/generated.png', type: 'image' },
      ]);

      const result = await service.getJob('org-1', 'job-1');

      expect(lifecycle.getJob).toHaveBeenNthCalledWith(1, 'job-1', 'org-1');
      expect(lifecycle.processJob).toHaveBeenCalledWith('job-1');
      expect(lifecycle.getJob).toHaveBeenNthCalledWith(2, 'job-1', 'org-1');
      expect(fileService.getFilesByPaths).toHaveBeenCalledWith('org-1', [
        '/uploads/org-1/generated.png',
      ]);
      expect(result).toEqual(
        expect.objectContaining({
          id: 'job-1',
          operation: 'image',
          status: 'completed',
          artifactUrl: '/uploads/org-1/generated.png',
          fileId: 'file-1',
          fileType: 'image',
          error: null,
        }),
      );
    });

    it('returns the resolved file id for an already completed job without driving it', async () => {
      const { service, lifecycle, fileService } = makeService();
      lifecycle.getJob.mockResolvedValue({
        id: 'job-2',
        organizationId: 'org-1',
        status: 'completed',
        operation: 'video',
        model: 'model-v',
        artifactUrl: '/uploads/org-1/generated.mp4',
        error: null,
        createdAt: new Date(),
      });
      fileService.getFilesByPaths.mockResolvedValue([
        { id: 'file-2', path: '/uploads/org-1/generated.mp4', type: 'video' },
      ]);

      const result = await service.getJob('org-1', 'job-2');

      expect(lifecycle.processJob).not.toHaveBeenCalled();
      expect(lifecycle.getJob).toHaveBeenCalledTimes(1);
      expect(result).toEqual(
        expect.objectContaining({
          id: 'job-2',
          status: 'completed',
          fileId: 'file-2',
          fileType: 'video',
        }),
      );
    });

    it('returns null for a missing or foreign-org job without driving it', async () => {
      const { service, lifecycle, fileService } = makeService();
      lifecycle.getJob.mockResolvedValue(null);

      const result = await service.getJob('org-1', 'job-foreign');

      expect(lifecycle.getJob).toHaveBeenCalledWith('job-foreign', 'org-1');
      expect(lifecycle.processJob).not.toHaveBeenCalled();
      expect(fileService.getFilesByPaths).not.toHaveBeenCalled();
      expect(result).toBeNull();
    });

    it('still returns the refreshed status when driving a pending job fails transiently', async () => {
      const { service, lifecycle } = makeService();
      const processing = {
        id: 'job-3',
        organizationId: 'org-1',
        status: 'processing',
        operation: 'audio',
        model: null,
        artifactUrl: 'pending://upstream-3',
        error: null,
        createdAt: new Date(),
      };
      lifecycle.getJob
        .mockResolvedValueOnce(processing)
        .mockResolvedValueOnce(processing);
      lifecycle.processJob.mockRejectedValue(new Error('transient poll failure'));

      const result = await service.getJob('org-1', 'job-3');

      expect(lifecycle.processJob).toHaveBeenCalledWith('job-3');
      expect(result).toEqual(
        expect.objectContaining({
          id: 'job-3',
          status: 'processing',
          artifactUrl: null,
          fileId: null,
        }),
      );
    });
  });

  describe('listModels enabled gate (1.7)', () => {
    it('returns [] for a disabled provider without resolving the adapter', async () => {
      const { service, orgSettings, resolution } = makeService();
      orgSettings.isProviderEnabledForOperation.mockResolvedValue(false);

      const models = await service.listModels('org-1', 'test-provider', 'image');
      expect(models).toEqual([]);
      expect(orgSettings.getConfigForProvider).not.toHaveBeenCalled();
      expect(resolution.resolveMedia).not.toHaveBeenCalled();
    });
  });

  describe('generate storage admission', () => {
    it('refuses a platform/no-binding generation before the billable provider call when the hosted meter is full', async () => {
      const { service, orgSettings, storage, adapter, lifecycle } = makeService();
      orgSettings.getConfigForProvider.mockResolvedValue({
        credentials: { apiKey: 'test-key' },
        storageProviderId: null,
        storageRootFolderId: null,
        version: 'v1',
      });
      const refusal = new Error(
        'Hosted storage limit reached. Buy a storage add-on or upgrade your plan.',
      );
      // Full hosted meter: destination-aware preflight refuses a platform write.
      storage.assertHostedStorageHeadroom.mockImplementation(
        async (_orgId: string, configId?: string | null) => {
          if (!configId) throw refusal;
        },
      );
      adapter.generateImage.mockResolvedValue({
        image: 'https://provider.test/out.png',
      });

      await expect(
        service.generate('org-1', 'user-1', 'test-provider', {
          operation: 'image',
          input: { prompt: 'a cat' },
        }),
      ).rejects.toBe(refusal);

      // The admission check runs before the job ledger row and the provider
      // call: a full org is refused without spending a paid generation.
      expect(storage.assertHostedStorageHeadroom).toHaveBeenCalledWith('org-1', null);
      expect(lifecycle.createPendingJob).not.toHaveBeenCalled();
      expect(adapter.generateImage).not.toHaveBeenCalled();
    });

    it('admits a generation bound to an entitled BYO destination when the hosted meter is full', async () => {
      const { service, orgSettings, storage, adapter, lifecycle } = makeService();
      orgSettings.getConfigForProvider.mockResolvedValue({
        credentials: { apiKey: 'test-key' },
        storageProviderId: 's3-1',
        storageRootFolderId: null,
        version: 'v1',
      });
      // Full hosted meter: only an entitled BYO destination is waived.
      storage.assertHostedStorageHeadroom.mockImplementation(
        async (_orgId: string, configId?: string | null) => {
          if (!configId) {
            throw new Error(
              'Hosted storage limit reached. Buy a storage add-on or upgrade your plan.',
            );
          }
        },
      );
      adapter.generateImage.mockResolvedValue({
        image: 'https://provider.test/out.png',
      });

      await expect(
        service.generate('org-1', 'user-1', 'test-provider', {
          operation: 'image',
          input: { prompt: 'a cat' },
        }),
      ).resolves.toEqual({ jobId: 'job-1' });

      expect(storage.assertHostedStorageHeadroom).toHaveBeenCalledWith('org-1', 's3-1');
      expect(lifecycle.createPendingJob).toHaveBeenCalled();
      expect(adapter.generateImage).toHaveBeenCalled();
    });

    it('treats the synthetic virtual-local binding as a platform destination', async () => {
      const { service, orgSettings, storage, adapter } = makeService();
      orgSettings.getConfigForProvider.mockResolvedValue({
        credentials: { apiKey: 'test-key' },
        storageProviderId: '__virtual_local__',
        storageRootFolderId: null,
        version: 'v1',
      });
      adapter.generateImage.mockResolvedValue({
        image: 'https://provider.test/out.png',
      });

      await service.generate('org-1', 'user-1', 'test-provider', {
        operation: 'image',
        input: { prompt: 'a cat' },
      });

      expect(storage.assertHostedStorageHeadroom).toHaveBeenCalledWith('org-1', null);
    });
  });

  describe('listJobs file lookup (M-03)', () => {
    it('issues a single batched findMany for all completed artifact paths', async () => {
      const { service, aiSettings, fileService, lifecycle } = makeService();
      const completedJobs = [
        {
          id: 'job-1',
          status: 'completed',
          operation: 'image',
          model: 'model-a',
          artifactUrl: '/uploads/org-1/a.png',
          error: null,
          createdAt: new Date(),
        },
        {
          id: 'job-2',
          status: 'completed',
          operation: 'image',
          artifactUrl: '/uploads/org-1/b.png',
          error: null,
          createdAt: new Date(),
        },
      ];
      aiSettings.getMediaJobsByProvider.mockResolvedValue(completedJobs);
      fileService.getFilesByPaths.mockResolvedValue([
        { id: 'file-1', path: '/uploads/org-1/a.png', type: 'image' },
        { id: 'file-2', path: '/uploads/org-1/b.png', type: 'image' },
      ]);

      const result = await service.listJobs('org-1', 'test-provider');

      expect(lifecycle.processJob).not.toHaveBeenCalled();
      expect(fileService.getFilesByPaths).toHaveBeenCalledTimes(1);
      expect(fileService.getFilesByPaths).toHaveBeenCalledWith('org-1', [
        '/uploads/org-1/a.png',
        '/uploads/org-1/b.png',
      ]);
      expect(fileService.getFileByPath).not.toHaveBeenCalled();
      expect(result).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'job-1', model: 'model-a', fileId: 'file-1', fileType: 'image' }),
          expect.objectContaining({ id: 'job-2', fileId: 'file-2', fileType: 'image' }),
        ]),
      );
    });

    it('marks only expiring queue files for promotion', async () => {
      const { service, aiSettings, fileService } = makeService();
      aiSettings.getMediaJobsByProvider.mockResolvedValue([
        {
          id: 'job-permanent', status: 'completed', operation: 'video',
          artifactUrl: '/uploads/org-1/permanent.mp4', error: null, createdAt: new Date(),
        },
        {
          id: 'job-queue', status: 'completed', operation: 'image',
          artifactUrl: '/uploads/org-1/queue.png', error: null, createdAt: new Date(),
        },
      ]);
      fileService.getFilesByPaths.mockResolvedValue([
        { id: 'file-permanent', path: '/uploads/org-1/permanent.mp4', type: 'video', queueArtifactExpiresAt: null },
        { id: 'file-queue', path: '/uploads/org-1/queue.png', type: 'image', queueArtifactExpiresAt: new Date() },
      ]);

      const result = await service.listJobs('org-1', 'test-provider');

      expect(result.find((job) => job.id === 'job-permanent')?.queueArtifact).toBe(false);
      expect(result.find((job) => job.id === 'job-queue')?.queueArtifact).toBe(true);
    });

    it('exposes only safe canonical video metadata from the batched file rows', async () => {
      const { service, aiSettings, fileService } = makeService();
      aiSettings.getMediaJobsByProvider.mockResolvedValue([
        {
          id: 'job-video',
          status: 'completed',
          operation: 'video',
          artifactUrl: '/uploads/org-1/a.mp4',
          error: null,
          createdAt: new Date(),
        },
      ]);
      fileService.getFilesByPaths.mockResolvedValue([
        {
          id: 'file-video',
          path: '/uploads/org-1/a.mp4',
          type: 'video',
          metadata: {
            dimensions: { width: 1920, height: 1080 },
            durationMs: 6250,
            mime: 'video/mp4',
            prompt: 'private prompt',
            provenance: 'internal provenance',
          },
        },
      ]);

      const result = await service.listJobs('org-1', 'test-provider');

      expect(fileService.getFileByPath).not.toHaveBeenCalled();
      expect(result).toEqual([
        expect.objectContaining({
          id: 'job-video',
          metadata: {
            dimensions: { width: 1920, height: 1080 },
            durationMs: 6250,
            mime: 'video/mp4',
          },
        }),
      ]);
      expect(result[0].metadata).not.toHaveProperty('prompt');
      expect(result[0].metadata).not.toHaveProperty('provenance');
    });

    it('uses batched canonical metadata without another query and returns null for pending jobs', async () => {
      const { service, aiSettings, fileService } = makeService();
      aiSettings.getMediaJobsByProvider.mockResolvedValue([
        {
          id: 'job-video',
          status: 'completed',
          operation: 'video',
          artifactUrl: '/uploads/org-1/a.mp4',
          error: null,
          createdAt: new Date(),
        },
        {
          id: 'job-pending',
          status: 'pending',
          operation: 'video',
          artifactUrl: 'pending://upstream',
          error: null,
          createdAt: new Date(),
        },
      ]);
      fileService.getFilesByPaths.mockResolvedValue([
        {
          id: 'file-video',
          path: '/uploads/org-1/a.mp4',
          type: 'video',
          metadata: { durationMs: 1000 },
        },
      ]);

      const result = await service.listJobs('org-1', 'test-provider');

      expect(fileService.getFileByPath).not.toHaveBeenCalled();
      expect(result.find((job) => job.id === 'job-video')?.metadata).toEqual({
        durationMs: 1000,
      });
      expect(result.find((job) => job.id === 'job-pending')).toEqual(
        expect.objectContaining({ artifactUrl: null, metadata: null }),
      );
    });
  });
});
