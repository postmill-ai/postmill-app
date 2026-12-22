import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { BadRequestException, HttpException } from '@nestjs/common';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { BudgetExceeded, CapabilityNotAvailable } from './errors';
import { ProviderUpstreamError } from '@postmill-ai/provider-kernel';
import { UnknownCompletionError } from '@postmill-ai/nestjs-libraries/database/prisma/media-providers/media-job-lifecycle.service';
import {
  GENERATED_IMAGE_SOURCE_MAX_BYTES,
  IMAGE_SOURCE_MAX_BYTES,
} from '@postmill-ai/nestjs-libraries/media/image-source.limits';
import { OPERATION_COST_USD } from '@postmill-ai/nestjs-libraries/media/media-operation-cost';

const mockImageModelGenerate = vi.fn().mockResolvedValue('https://cdn.example.com/image.png');
const mockImageModelGenerateWithMetadata = vi.fn().mockResolvedValue({
  image: 'https://cdn.example.com/image.png',
  providerId: 'openai',
  modelId: 'dall-e-3',
});
const mockImageModel = vi.fn().mockResolvedValue({
  generate: mockImageModelGenerate,
  generateWithMetadata: mockImageModelGenerateWithMetadata,
});
const mockGenerateTextWithModel = vi.fn().mockResolvedValue('{"x":0.5,"y":0.5}');
const mockResolveConfigForScope = vi.fn().mockResolvedValue({
  providerId: 'openai',
  modelId: 'dall-e-3',
});

vi.mock('@postmill-ai/nestjs-libraries/ai/ai-model.provider', () => ({
  AIModelProvider: class MockProvider {
    imageModel = mockImageModel;
    generateTextWithModel = mockGenerateTextWithModel;
    resolveConfigForScope = mockResolveConfigForScope;
  },
}));

const mockCreateMediaJob = vi.fn().mockResolvedValue({ id: 'job-1' });
const mockUpdateMediaJob = vi.fn().mockResolvedValue({ id: 'job-1' });
const mockCreateSpendLog = vi.fn();

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/ai-settings/ai-settings.service', () => ({
  AiSettingsService: class MockAiSettings {
    createMediaJob = mockCreateMediaJob;
    updateMediaJob = mockUpdateMediaJob;
    createSpendLog = mockCreateSpendLog;
  },
}));

const mockRecordSpend = vi.fn();
const mockCheckBudget = vi.fn().mockResolvedValue({ allowed: true });
const mockReleaseReservation = vi.fn();
vi.mock('@postmill-ai/nestjs-libraries/ai/governance/budget.service', () => ({
  BudgetService: class MockBudget {
    recordSpend = mockRecordSpend;
    checkBudget = mockCheckBudget;
    releaseReservation = mockReleaseReservation;
  },
}));

const mockGetSettings = vi.fn().mockResolvedValue(null);

vi.mock('@postmill-ai/nestjs-libraries/ai/ai-settings.manager', () => ({
  AiSettingsManager: class MockManager {
    getSettings = mockGetSettings;
  },
}));

// ── media-pipeline infra packages (§2.4) ──
const mockCharge = vi.fn().mockResolvedValue(undefined);
vi.mock('@reaatech/media-pipeline-mcp-cost', () => ({
  InMemoryCostLedger: class MockLedger {
    charge = mockCharge;
  },
}));

const mockSign = vi.fn().mockResolvedValue({ signedArtifactId: 'signed-1', manifestUri: 'c2pa:manifest-1' });
vi.mock('@reaatech/media-pipeline-mcp-provenance', () => ({
  ProvenanceSigner: class MockSigner {
    constructor(_config?: unknown) {}
    sign = mockSign;
  },
}));

import { AiMediaService } from './media.service';
import { AIModelProvider } from '@postmill-ai/nestjs-libraries/ai/ai-model.provider';
import { AiSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/ai-settings/ai-settings.service';
import { AiSettingsManager } from '@postmill-ai/nestjs-libraries/ai/ai-settings.manager';
import {
  MediaProviderAdapter,
  MediaProviderCapabilities,
} from '@postmill-ai/nestjs-libraries/media/media-provider-adapter.interface';
import { BudgetService } from '@postmill-ai/nestjs-libraries/ai/governance/budget.service';

const NO_CAPS: MediaProviderCapabilities = {
  image: false,
  video: false,
  audio: false,
  avatar: false,
  tts: false,
  stt: false,
  upscale: false,
  bgRemove: false,
  inpaint: false,
  outpaint: false,
};

function makeAdapter(
  identifier: string,
  caps: Partial<MediaProviderCapabilities>,
  overrides: Partial<MediaProviderAdapter> = {},
): MediaProviderAdapter {
  return {
    identifier,
    name: identifier,
    capabilities: { ...NO_CAPS, ...caps },
    generateImage: vi.fn().mockResolvedValue({
      multi: false,
      image: `https://provider.example.com/${identifier}.png`,
      images: [`https://provider.example.com/${identifier}.png`],
      metadata: { provider: identifier, model: 'test-model' },
    }),
    generateVideo: vi.fn().mockResolvedValue({ jobId: `${identifier}-job-1` }),
    generateAudio: vi.fn().mockResolvedValue({ jobId: `${identifier}-audio-1` }),
    generateAvatar: vi.fn().mockResolvedValue({ jobId: `${identifier}-avatar-1` }),
    ...overrides,
  };
}

interface TestSetup {
  resolution: { resolveMedia: (id: string) => MediaProviderAdapter | undefined };
  orgSettings: {
    getEnabledProviders: ReturnType<typeof vi.fn>;
    getConfigForProvider: ReturnType<typeof vi.fn>;
    isProviderEnabledForOperation: ReturnType<typeof vi.fn>;
  };
  lifecycle: {
    createPendingJob: ReturnType<typeof vi.fn>;
    webhookUrlFor: ReturnType<typeof vi.fn>;
    attachProviderJob: ReturnType<typeof vi.fn>;
    completeJob: ReturnType<typeof vi.fn>;
    failJob: ReturnType<typeof vi.fn>;
    getJob: ReturnType<typeof vi.fn>;
    storeTranscript: ReturnType<typeof vi.fn>;
  };
}

function setup(
  adapters: MediaProviderAdapter[],
  enabledIdentifiers?: string[],
  defaultsResolution?: {
    resolve: ReturnType<typeof vi.fn>;
    candidates?: ReturnType<typeof vi.fn>;
    resolveCategoryModel?: ReturnType<typeof vi.fn>;
  },
  budget = new (BudgetService as never)(),
  storage?: { getLocalAdapterForOrg: ReturnType<typeof vi.fn> },
  fileService?: { saveFile: ReturnType<typeof vi.fn> },
  notification?: { notify: ReturnType<typeof vi.fn> },
): TestSetup & {
  service: AiMediaService;
  budget: BudgetService;
  notification?: { notify: ReturnType<typeof vi.fn> };
} {
  const map = new Map(adapters.map((a) => [a.identifier, a]));
  const enabled = (enabledIdentifiers ?? adapters.map((a) => a.identifier)).map((identifier) => ({
    identifier,
    storageProviderId: null,
    storageRootFolderId: null,
    extraConfig: {},
  }));

  const resolution = { resolveMedia: (id: string) => map.get(id) };
  const orgSettings = {
    getEnabledProviders: vi.fn().mockResolvedValue(enabled),
    getConfigForProvider: vi.fn().mockImplementation(async (_orgId: string, id: string) => ({
      credentials: { apiKey: `${id}-key` },
      storageProviderId: null,
      storageRootFolderId: null,
    })),
    isProviderEnabledForOperation: vi.fn().mockResolvedValue(true),
  };
  const lifecycle = {
    createPendingJob: vi.fn().mockResolvedValue({ id: 'tracked-job-1' }),
    webhookUrlFor: vi.fn().mockReturnValue('https://backend.example.com/media-jobs/webhook/tracked-job-1/tok'),
    attachProviderJob: vi.fn().mockResolvedValue(undefined),
    completeJob: vi.fn().mockResolvedValue(undefined),
    failJob: vi.fn().mockResolvedValue(undefined),
    getJob: vi.fn().mockResolvedValue({ id: 'tracked-job-1', artifactUrl: '/uploads/stored.mp4', status: 'completed' }),
    storeTranscript: vi.fn().mockResolvedValue({ mediaId: 'm-1', path: '/uploads/t.txt', fileSize: 3 }),
  };

  const service = new AiMediaService(
    new (AiSettingsService as never)(),
    new (AIModelProvider as never)(),
    new (AiSettingsManager as never)(),
    resolution as never,
    defaultsResolution as never,
    orgSettings as never,
    lifecycle as never,
    undefined as never,
    undefined as never,
    undefined as never,
    budget,
    storage as never,
    fileService as never,
    undefined as never,
    notification as never,
  );

  return { service, resolution, orgSettings, lifecycle, budget, notification };
}

function bareService() {
  return new AiMediaService(
    new (AiSettingsService as never)(),
    new (AIModelProvider as never)(),
    new (AiSettingsManager as never)(),
    { resolveMedia: () => undefined } as never,
    undefined,
  );
}

describe('AiMediaService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockImageModelGenerate.mockResolvedValue('https://cdn.example.com/image.png');
    mockImageModelGenerateWithMetadata.mockResolvedValue({
      image: 'https://cdn.example.com/image.png',
      providerId: 'openai',
      modelId: 'dall-e-3',
    });
    mockImageModel.mockResolvedValue({
      generate: mockImageModelGenerate,
      generateWithMetadata: mockImageModelGenerateWithMetadata,
    });
    mockGenerateTextWithModel.mockResolvedValue('{"x":0.5,"y":0.5}');
    mockGetSettings.mockResolvedValue(null);
    mockCreateMediaJob.mockResolvedValue({ id: 'job-1' });
    mockCheckBudget.mockResolvedValue({ allowed: true });
  });

  // ── Image: facade fallback (no media providers — today's behaviour) ──

  describe('generateImage without media providers (facade fallback)', () => {
    it('returns an image URL string from the AI facade', async () => {
      const service = bareService();
      const result = await service.generateImage('a cat wearing a hat');
      expect(result).toBe('https://cdn.example.com/image.png');
      expect(mockImageModel).toHaveBeenCalledWith('utility', undefined);
    });

    it('passes size option through to the facade model', async () => {
      const service = bareService();
      await service.generateImage('a cat', { size: '512x512' });
      expect(mockImageModelGenerateWithMetadata).toHaveBeenCalledWith('a cat', { size: '512x512' });
    });

    it('maps the aspect hint to a gpt-image size on the facade model', async () => {
      const service = bareService();
      await service.generateImage('a cat', { aspect: 'wide' });
      expect(mockImageModelGenerateWithMetadata).toHaveBeenCalledWith('a cat', { size: '1536x1024' });

      await service.generateImage('a cat', { aspect: 'tall' });
      expect(mockImageModelGenerateWithMetadata).toHaveBeenCalledWith('a cat', { size: '1024x1536' });
    });

    it('lets an explicit size win over the aspect hint on the facade model', async () => {
      const service = bareService();
      await service.generateImage('a cat', { size: '512x512', aspect: 'wide' });
      expect(mockImageModelGenerateWithMetadata).toHaveBeenCalledWith('a cat', { size: '512x512' });
    });

    it('records a media job with cost + creditType when orgId is provided', async () => {
      const service = bareService();
      await service.generateImage('a cat', { orgId: 'org-123', userId: 'user-1' });
      expect(mockCreateMediaJob).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: 'org-123',
          userId: 'user-1',
          provider: 'openai',
          operation: 'image',
          status: 'done',
          artifactUrl: 'https://cdn.example.com/image.png',
          creditType: undefined,
        }),
      );
      const job = mockCreateMediaJob.mock.calls[0][0];
      expect(typeof job.costUsd).toBe('number');
      expect(job.costUsd).toBeGreaterThan(0);
      expect(mockCharge).toHaveBeenCalled();
    });

    it('does not record a media job when orgId is not provided', async () => {
      const service = bareService();
      await service.generateImage('a cat');
      expect(mockCreateMediaJob).not.toHaveBeenCalled();
    });

    it('attributes the job, cost ledger and provenance to the provider that actually served a fallback image', async () => {
      // The facade selected the configured image fallback (the org's active
      // provider is text-only). Re-resolving the active config here would
      // label the fallback artifact as the active provider — the bug this
      // covers — so the service must use the generation metadata instead.
      mockResolveConfigForScope.mockResolvedValueOnce({
        providerId: 'anthropic',
        modelId: 'claude-sonnet-4-20250514',
      });
      mockImageModelGenerateWithMetadata.mockResolvedValueOnce({
        image: 'https://cdn.example.com/fallback.png',
        providerId: 'openai',
        modelId: 'gpt-image-1',
      });
      mockGetSettings.mockResolvedValue({
        ragSettings: {
          provenance: {
            enabled: true,
            signingKey: { source: { kind: 'pem-inline', privateKey: 'k', certificate: 'c' }, algorithm: 'es256' },
          },
        },
      });

      const service = bareService();
      await service.generateImage('a cat', { orgId: 'org-123', userId: 'user-1' });

      expect(mockResolveConfigForScope).not.toHaveBeenCalled();
      expect(mockCreateMediaJob).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: 'openai',
          artifactUrl: 'https://cdn.example.com/fallback.png',
        }),
      );
      expect(mockCharge).toHaveBeenCalledWith(
        expect.objectContaining({ provider: 'openai', modelId: 'gpt-image-1' }),
      );
      expect(mockSign).toHaveBeenCalledWith(
        'https://cdn.example.com/fallback.png',
        expect.objectContaining({
          assertions: expect.arrayContaining([
            expect.objectContaining({ kind: 'c2pa.model', providerId: 'openai', modelId: 'gpt-image-1' }),
          ]),
        }),
      );
    });

    it('records media generation spend in the AI budget ledger when orgId is provided', async () => {
      const budget = new (BudgetService as never)();
      const { service } = setup([], [], undefined, budget);

      await service.generateImage('a cat', { orgId: 'org-123' });

      expect(budget.recordSpend).toHaveBeenCalledWith(
        expect.objectContaining({
          scope: 'media',
          organizationId: 'org-123',
          provider: 'openai',
          model: 'dall-e-3',
          costUsd: 0.04,
          inputTokens: 0,
          outputTokens: 0,
        }),
      );
    });

    it('signs C2PA provenance when enabled in settings', async () => {
      mockGetSettings.mockResolvedValue({
        ragSettings: {
          provenance: {
            enabled: true,
            signingKey: { source: { kind: 'pem-inline', privateKey: 'k', certificate: 'c' }, algorithm: 'es256' },
          },
        },
      });
      const service = bareService();
      await service.generateImage('a cat', { orgId: 'org-123' });
      expect(mockSign).toHaveBeenCalled();
      expect(mockCreateMediaJob.mock.calls[0][0].provenance).toBe('c2pa:manifest-1');
    });

    it('throws CapabilityNotAvailable when the facade image model is null', async () => {
      mockImageModel.mockResolvedValueOnce(null);
      const service = bareService();
      await expect(service.generateImage('a cat')).rejects.toThrow(CapabilityNotAvailable);
    });

    it('passes through the model error when generate fails', async () => {
      mockImageModelGenerateWithMetadata.mockRejectedValueOnce(new Error('API rate limit exceeded'));
      const service = bareService();
      await expect(service.generateImage('a cat')).rejects.toThrow('API rate limit exceeded');
    });
  });

  // ── Image: capability-driven adapter resolution (§11.2) ──

  describe('generateImage with org media providers', () => {
    it('uses an org-configured image-capable adapter with decrypted credentials', async () => {
      const adapter = makeAdapter('openai', { image: true });
      const { service, orgSettings } = setup([adapter]);

      const result = await service.generateImage('a cat', { orgId: 'org-1' });

      expect(result).toBe('https://provider.example.com/openai.png');
      expect(orgSettings.getConfigForProvider).toHaveBeenCalledWith('org-1', 'openai');
      expect(adapter.generateImage).toHaveBeenCalledWith('a cat', {
        credentials: { apiKey: 'openai-key' },
        size: undefined,
      });
      expect(mockImageModel).not.toHaveBeenCalled();
      expect(mockCreateMediaJob).toHaveBeenCalledWith(
        expect.objectContaining({ provider: 'openai', operation: 'image' }),
      );
    });

    it('keeps the first provider result when the job-history write fails after it was charged', async () => {
      const firstSubmit = vi.fn().mockResolvedValue({
        multi: false,
        image: 'https://provider.example.com/fal.png',
        images: ['https://provider.example.com/fal.png'],
      });
      const secondSubmit = vi.fn().mockResolvedValue({
        multi: false,
        image: 'https://provider.example.com/replicate.png',
        images: ['https://provider.example.com/replicate.png'],
      });
      const first = makeAdapter('fal', { image: true }, { generateImage: firstSubmit });
      const second = makeAdapter('replicate', { image: true }, { generateImage: secondSubmit });
      const { service } = setup([first, second]);
      mockCreateMediaJob.mockRejectedValueOnce(new Error('db down'));

      const result = await service.generateImage('a cat', { orgId: 'org-1' });

      expect(result).toBe('https://provider.example.com/fal.png');
      expect(firstSubmit).toHaveBeenCalledTimes(1);
      expect(secondSubmit).not.toHaveBeenCalled();
      expect(mockCharge).toHaveBeenCalledTimes(1);
      expect(mockRecordSpend).toHaveBeenCalledTimes(1);
    });

    it('strips settings keys outside the image bucket before spreading into the adapter input', async () => {
      // A stale org default row carrying an audio-only key ('response_format')
      // must not reach the image adapter — it 400s on image APIs. Image-bucket
      // keys pass through untouched; the stored row is not rewritten.
      const adapter = makeAdapter('openai', { image: true });
      const defaultsResolution = {
        resolve: vi.fn().mockResolvedValue({
          providerId: 'openai',
          version: 'v1',
          model: 'gpt-image-1',
          settings: { quality: 'high', response_format: 'mp3' },
        }),
      };
      const { service } = setup([adapter], [], defaultsResolution);

      await service.generateImage('a cat', { orgId: 'org-1' });

      expect(adapter.generateImage).toHaveBeenCalledWith(
        'a cat',
        expect.objectContaining({
          model: 'gpt-image-1',
          input: { quality: 'high' },
        }),
      );
    });

    it('forwards the aspect hint to the adapter (per-provider size mapping lives there)', async () => {
      const adapter = makeAdapter('openai', { image: true });
      const { service } = setup([adapter]);

      await service.generateImage('a cat', { orgId: 'org-1', aspect: 'tall' });

      expect(adapter.generateImage).toHaveBeenCalledWith(
        'a cat',
        expect.objectContaining({ aspect: 'tall' }),
      );
    });

    it('returns the standardized result shape from generateImageResult', async () => {
      const adapter = makeAdapter('fal', { image: true }, {
        generateImage: vi.fn().mockResolvedValue({
          multi: true,
          image: 'https://x/1.png',
          images: ['https://x/1.png', 'https://x/2.png'],
        }),
      });
      const { service } = setup([adapter]);

      const result = await service.generateImageResult('two cats', { orgId: 'org-1', storeArtifact: true });
      expect(result).toEqual({
        multi: true,
        image: 'https://x/1.png',
        images: ['https://x/1.png', 'https://x/2.png'],
        metadata: undefined,
      });
    });

    it('resolves adapters deterministically (alphabetical) and falls through on failure', async () => {
      const failing = makeAdapter('fal', { image: true }, {
        generateImage: vi.fn().mockRejectedValue(new Error('fal down')),
      });
      const working = makeAdapter('openai', { image: true });
      const { service } = setup([working, failing]);

      const result = await service.generateImage('a cat', { orgId: 'org-1' });

      // 'fal' sorts before 'openai' and is tried first.
      expect(failing.generateImage).toHaveBeenCalled();
      expect(result).toBe('https://provider.example.com/openai.png');
    });

    it('releases the failed candidate lease and settles the successful one by id', async () => {
      const failing = makeAdapter('fal', { image: true }, {
        generateImage: vi.fn().mockRejectedValue(new Error('fal down')),
      });
      const working = makeAdapter('openai', { image: true });
      const { service } = setup([working, failing]);
      mockCheckBudget
        .mockResolvedValueOnce({ allowed: true, reservationId: 'lease-fal' })
        .mockResolvedValueOnce({ allowed: true, reservationId: 'lease-openai' });

      await service.generateImage('a cat', { orgId: 'org-1' });

      expect(mockReleaseReservation).toHaveBeenCalledWith('lease-fal');
      expect(mockRecordSpend).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: 'org-1',
          provider: 'openai',
          reservationId: 'lease-openai',
        }),
      );
    });

    it('skips adapters that do not declare the image capability', async () => {
      const videoOnly = makeAdapter('luma', { video: true });
      const { service } = setup([videoOnly]);

      const result = await service.generateImage('a cat', { orgId: 'org-1' });

      expect(videoOnly.generateImage).not.toHaveBeenCalled();
      expect(result).toBe('https://cdn.example.com/image.png'); // facade fallback
    });

    it('honours extraConfig.operations gating', async () => {
      const adapter = makeAdapter('replicate', { image: true, upscale: true });
      const { service, orgSettings } = setup([adapter]);
      orgSettings.getEnabledProviders.mockResolvedValue([
        {
          identifier: 'replicate',
          storageProviderId: null,
          storageRootFolderId: null,
          extraConfig: { operations: ['upscale'] },
        },
      ]);

      const result = await service.generateImage('a cat', { orgId: 'org-1' });
      expect(adapter.generateImage).not.toHaveBeenCalled();
      expect(result).toBe('https://cdn.example.com/image.png');
    });

    it('skips providers whose credentials are empty', async () => {
      const adapter = makeAdapter('openai', { image: true });
      const { service, orgSettings } = setup([adapter]);
      orgSettings.getConfigForProvider.mockResolvedValue({
        credentials: {},
        storageProviderId: null,
        storageRootFolderId: null,
      });

      const result = await service.generateImage('a cat', { orgId: 'org-1' });
      expect(adapter.generateImage).not.toHaveBeenCalled();
      expect(result).toBe('https://cdn.example.com/image.png');
    });
  });

  describe('cancelled/timed-out image generation (KAN-2056)', () => {
    it('notifies the requesting user with the completed media job when the signal aborted', async () => {
      const controller = new AbortController();
      const adapter = makeAdapter('openai', { image: true });
      adapter.generateImage = vi.fn().mockImplementation(async () => {
        controller.abort();
        return {
          multi: false,
          image: 'https://provider.example.com/late.png',
          images: ['https://provider.example.com/late.png'],
        };
      });
      const notification = { notify: vi.fn().mockResolvedValue(undefined) };
      const { service } = setup(
        [adapter],
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        notification,
      );

      const result = await service.generateImage('a cat', {
        orgId: 'org-1',
        userId: 'user-1',
        signal: controller.signal,
      });

      // The paid artifact is still returned (the adapter cannot be interrupted),
      // but the user is told where it landed instead of discovering it later.
      expect(result).toBe('https://provider.example.com/late.png');
      expect(mockCreateMediaJob).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'user-1', artifactUrl: 'https://provider.example.com/late.png' }),
      );
      expect(notification.notify).toHaveBeenCalledWith(
        expect.objectContaining({
          orgId: 'org-1',
          category: 'media',
          title: 'AI image ready',
          link: '/media/queue?job=job-1',
          targetUserIds: ['user-1'],
          inAppTargetUserId: 'user-1',
          metadata: expect.objectContaining({
            mediaJobId: 'job-1',
            operation: 'image',
            reason: 'abandoned',
          }),
          channels: { email: false, push: false, inApp: true, comms: false },
        }),
      );
      // The URL stays on the job row; the org-shared notification must not
      // carry it.
      expect(notification.notify.mock.calls[0][0].metadata).not.toHaveProperty('artifactUrl');
    });

    it('does not copy an inline data: artifact into the organization-shared notice', async () => {
      const controller = new AbortController();
      const inlineArtifact = `data:image/png;base64,${'A'.repeat(4000)}`;
      const adapter = makeAdapter('openrouter', { image: true });
      adapter.generateImage = vi.fn().mockImplementation(async () => {
        controller.abort();
        return { multi: false, image: inlineArtifact, images: [inlineArtifact] };
      });
      const notification = { notify: vi.fn().mockResolvedValue(undefined) };
      const { service } = setup(
        [adapter],
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        notification,
      );

      const result = await service.generateImage('a cat', {
        orgId: 'org-1',
        userId: 'user-1',
        signal: controller.signal,
      });

      // The generation still completes: its artifact reaches the caller and
      // the job row (the queue's disclosure path).
      expect(result).toBe(inlineArtifact);
      expect(mockCreateMediaJob).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'user-1', artifactUrl: inlineArtifact }),
      );

      const notice = notification.notify.mock.calls[0][0];
      expect(notice.link).toBe('/media/queue?job=job-1');
      expect(notice.metadata).toEqual({
        mediaJobId: 'job-1',
        operation: 'image',
        reason: 'abandoned',
      });
      expect(JSON.stringify(notice)).not.toContain('base64');
    });

    it('does not notify when the caller still holds the result', async () => {
      const adapter = makeAdapter('openai', { image: true });
      const notification = { notify: vi.fn().mockResolvedValue(undefined) };
      const { service } = setup(
        [adapter],
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        notification,
      );

      await service.generateImage('a cat', { orgId: 'org-1', userId: 'user-1' });

      expect(notification.notify).not.toHaveBeenCalled();
    });

    it('returns the artifact when the notification store fails', async () => {
      const controller = new AbortController();
      const adapter = makeAdapter('openai', { image: true });
      adapter.generateImage = vi.fn().mockImplementation(async () => {
        controller.abort();
        return {
          multi: false,
          image: 'https://provider.example.com/late.png',
          images: ['https://provider.example.com/late.png'],
        };
      });
      const notification = {
        notify: vi.fn().mockRejectedValue(new Error('notification store down')),
      };
      const { service } = setup(
        [adapter],
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        notification,
      );

      await expect(
        service.generateImage('a cat', {
          orgId: 'org-1',
          userId: 'user-1',
          signal: controller.signal,
        }),
      ).resolves.toBe('https://provider.example.com/late.png');
    });
  });

  // ── Async generation (§11.2) ──

  describe('generateVideo', () => {
    it('throws CapabilityNotAvailable when no video provider is configured', async () => {
      const service = bareService();
      await expect(service.generateVideo('a sunset')).rejects.toThrow(CapabilityNotAvailable);
      expect(mockImageModel).not.toHaveBeenCalled();
    });

    it('creates a tracked AIMediaJob, passes the webhook URL, and returns the job id', async () => {
      const adapter = makeAdapter('luma', { video: true });
      const { service, lifecycle } = setup([adapter]);

      const result = await service.generateVideo('a sunset', { orgId: 'org-1', userId: 'u-1' });

      expect(lifecycle.createPendingJob).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: 'org-1',
          userId: 'u-1',
          provider: 'luma',
          operation: 'video',
          creditType: undefined,
        }),
      );
      expect(adapter.generateVideo).toHaveBeenCalledWith('a sunset', expect.objectContaining({
        credentials: { apiKey: 'luma-key' },
        webhookUrl: 'https://backend.example.com/media-jobs/webhook/tracked-job-1/tok',
      }));
      expect(lifecycle.attachProviderJob).toHaveBeenCalledWith('tracked-job-1', 'luma-job-1', 'org-1');
      expect(result).toBe('tracked-job-1');
    });

    it.each([
      ['vertical', { aspect: 'tall', aspectRatio: '9:16' }],
      ['horizontal', { aspect: 'wide', aspectRatio: '16:9' }],
    ] as const)(
      'forwards the %s output orientation to the provider submission',
      async (orientation, expected) => {
        const adapter = makeAdapter('luma', { video: true });
        const { service } = setup([adapter]);

        await service.generateVideo('a sunset', { orgId: 'org-1', orientation });

        expect(adapter.generateVideo).toHaveBeenCalledWith(
          'a sunset',
          expect.objectContaining(expected),
        );
      },
    );

    it('omits orientation settings when the caller does not request one', async () => {
      const adapter = makeAdapter('luma', { video: true });
      const { service } = setup([adapter]);

      await service.generateVideo('a sunset', { orgId: 'org-1' });

      const options = vi.mocked(adapter.generateVideo).mock.calls[0][1];
      expect(options).not.toHaveProperty('aspect');
      expect(options).not.toHaveProperty('aspectRatio');
    });

    it('reports the orientation decision and records it on the job', async () => {
      const adapter = makeAdapter('luma', { video: true });
      const { service, lifecycle } = setup([adapter]);

      const result = await service.generateVideoResult('a sunset', {
        orgId: 'org-1',
        orientation: 'vertical',
      });

      expect(result).toEqual({
        artifact: 'tracked-job-1',
        orientationApplied: true,
      });
      expect(lifecycle.createPendingJob).toHaveBeenCalledWith(
        expect.objectContaining({
          inputJson: JSON.stringify({
            operation: 'video',
            prompt: 'a sunset',
            input: {},
            orientation: 'vertical',
            orientationApplied: true,
          }),
        }),
      );
    });

    it('stores the org default settings in inputJson.input on the tracked job', async () => {
      // The studio path creates its job with `input: rest`; the defaults path
      // must record the same resolved settings so completion-time work (the
      // Reel.Farm local MP4 conversion in particular) applies the org's saved
      // aspect/fit/duration instead of the adapter's built-ins.
      const adapter = makeAdapter('reelfarm', { video: true });
      const settings = {
        aspect_ratio: '9:16',
        keep_original_aspect_ratio: true,
        duration: 6,
      };
      const defaultsResolution = {
        resolve: vi.fn().mockResolvedValue({
          providerId: 'reelfarm',
          version: 'v1',
          settings,
        }),
      };
      const { service, lifecycle } = setup([adapter], [], defaultsResolution);

      await service.generateVideo('a sunset', { orgId: 'org-1' });

      expect(adapter.generateVideo).toHaveBeenCalledWith(
        'a sunset',
        expect.objectContaining({ input: settings }),
      );
      const createdJob = lifecycle.createPendingJob.mock.calls[0][0];
      expect(JSON.parse(createdJob.inputJson)).toEqual({
        operation: 'video',
        prompt: 'a sunset',
        input: settings,
      });
    });

    it('flags and skips orientation options for adapters with a fixed frame', async () => {
      const adapter = makeAdapter('did', {
        video: true,
        videoOrientation: false,
      });
      const { service } = setup([adapter]);

      const result = await service.generateVideoResult('a sunset', {
        orgId: 'org-1',
        orientation: 'vertical',
      });

      expect(result.orientationApplied).toBe(false);
      const options = vi.mocked(adapter.generateVideo).mock.calls[0][1];
      expect(options).not.toHaveProperty('aspect');
      expect(options).not.toHaveProperty('aspectRatio');
    });

    it('flags and skips orientation options when the adapter rejects it for this model/operation', async () => {
      const applies = vi.fn().mockReturnValue(false);
      const adapter = makeAdapter('kling', { video: true }, {
        videoOrientationApplies: applies,
      });
      const defaultsResolution = {
        resolve: vi.fn().mockResolvedValue(null),
        candidates: vi.fn().mockImplementation(async (_domain: string, category: string) =>
          category === 'image-to-video' ? [{ providerId: 'kling', version: 'v1' }] : [],
        ),
        resolveCategoryModel: vi.fn().mockResolvedValue(undefined),
      };
      const { service, lifecycle } = setup([adapter], undefined, defaultsResolution);

      const result = await service.generateVideoResult('a sunset', {
        orgId: 'org-1',
        orientation: 'vertical',
        sourceUrl: 'https://cdn.example/first.png',
      });

      expect(result.orientationApplied).toBe(false);
      expect(applies).toHaveBeenCalledWith(
        expect.objectContaining({
          sourceUrl: 'https://cdn.example/first.png',
        }),
      );
      const options = vi.mocked(adapter.generateVideo).mock.calls[0][1];
      expect(options).not.toHaveProperty('aspect');
      expect(options).not.toHaveProperty('aspectRatio');
      expect(lifecycle.createPendingJob).toHaveBeenCalledWith(
        expect.objectContaining({
          inputJson: JSON.stringify({
            operation: 'video',
            prompt: 'a sunset',
            input: {},
            orientation: 'vertical',
            orientationApplied: false,
          }),
        }),
      );
    });

    it('passes designer timeline ownership into the tracked job', async () => {
      const adapter = makeAdapter('luma', { video: true });
      const { service, lifecycle } = setup([adapter]);
      const designTarget = {
        kind: 'clip' as const,
        outputIndex: 0,
        trackId: 'track-1',
        clipId: 'clip-1',
        sourceFingerprint: '0123456789abcdef',
        sourceSrc: '/uploads/clip.mp4',
        sourceFileId: 'file-1',
      };

      await service.generateVideo('a sunset', {
        orgId: 'org-1',
        designId: 'design-1',
        designTarget,
      });

      expect(lifecycle.createPendingJob).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: 'org-1',
          designId: 'design-1',
          designTarget,
        }),
      );
    });

    it('completes inline submissions immediately and returns the stored artifact URL', async () => {
      const adapter = makeAdapter('stability-ai', { video: true }, {
        generateVideo: vi.fn().mockResolvedValue({
          jobId: 'inline-1',
          artifactUrl: 'data:video/mp4;base64,AAA',
          metadata: { mime: 'video/mp4' },
        }),
      });
      const { service, lifecycle } = setup([adapter]);

      const result = await service.generateVideo('a sunset', { orgId: 'org-1' });

      expect(lifecycle.completeJob).toHaveBeenCalledWith(
        { id: 'tracked-job-1' },
        'data:video/mp4;base64,AAA',
        { mime: 'video/mp4' },
      );
      expect(result).toBe('/uploads/stored.mp4');
    });

    it('returns the job id without failing or falling back when completion state is unknown', async () => {
      const adapter = makeAdapter('alpha-media', { video: true }, {
        generateVideo: vi.fn().mockResolvedValue({
          jobId: 'inline-1',
          artifactUrl: 'data:video/mp4;base64,AAA',
          metadata: { mime: 'video/mp4' },
        }),
      });
      const fallback = makeAdapter('zeta-media', { video: true });
      const { service, lifecycle } = setup([adapter, fallback]);
      lifecycle.completeJob.mockRejectedValueOnce(
        new UnknownCompletionError(new Error('database unavailable')),
      );

      const result = await service.generateVideo('a sunset', { orgId: 'org-1' });

      expect(result).toBe('tracked-job-1');
      expect(lifecycle.failJob).not.toHaveBeenCalled();
      expect(fallback.generateVideo).not.toHaveBeenCalled();
    });

    it('marks the job failed (without notifying) and tries the next provider', async () => {
      const failing = makeAdapter('heygen', { video: true }, {
        generateVideo: vi.fn().mockRejectedValue(new Error('heygen down')),
      });
      const working = makeAdapter('luma', { video: true });
      const { service, lifecycle } = setup([failing, working]);

      const result = await service.generateVideo('a sunset', { orgId: 'org-1' });

      expect(lifecycle.failJob).toHaveBeenCalledWith(
        { id: 'tracked-job-1' },
        'heygen down',
        { notify: false },
      );
      expect(result).toBe('tracked-job-1');
      expect(working.generateVideo).toHaveBeenCalled();
    });

    it('throws when every provider fails', async () => {
      const failing = makeAdapter('luma', { video: true }, {
        generateVideo: vi.fn().mockRejectedValue(new Error('down')),
      });
      const { service } = setup([failing]);

      await expect(service.generateVideo('a sunset', { orgId: 'org-1' })).rejects.toThrow('down');
    });

    it('charges only the provider that accepts the job when an earlier candidate fails', async () => {
      const failing = makeAdapter('heygen', { video: true }, {
        generateVideo: vi.fn().mockRejectedValue(new Error('heygen down')),
      });
      const working = makeAdapter('luma', { video: true });
      const { service } = setup([failing, working]);

      await service.generateVideo('a sunset', { orgId: 'org-1', userId: 'u-1' });

      // One accepted submission -> exactly one ledger charge and one spend row.
      expect(mockCharge).toHaveBeenCalledTimes(1);
      expect(mockCharge.mock.calls[0][0]).toMatchObject({
        tenantId: 'org-1',
        provider: 'luma',
        operation: 'video',
      });
      expect(mockRecordSpend).toHaveBeenCalledTimes(1);
      expect(mockRecordSpend.mock.calls[0][0]).toMatchObject({
        id: 'media-charge-tracked-job-1',
        organizationId: 'org-1',
        provider: 'luma',
        scope: 'media',
      });
      expect(mockUpdateMediaJob).toHaveBeenCalledWith('org-1', 'tracked-job-1', {
        costUsd: 0.5,
      });
    });

    it('keeps the tracked job and provider reference when the cost-row update fails', async () => {
      const adapter = makeAdapter('luma', { video: true });
      const { service, lifecycle } = setup([adapter]);
      const warn = vi.spyOn((service as any)._logger, 'warn').mockImplementation(() => undefined);
      mockUpdateMediaJob.mockRejectedValueOnce(
        new Error('db down at https://db.example.com/cost?token=secret'),
      );

      const result = await service.generateVideo('a sunset', { orgId: 'org-1', userId: 'u-1' });

      expect(result).toBe('tracked-job-1');
      expect(lifecycle.attachProviderJob).toHaveBeenCalledWith('tracked-job-1', 'luma-job-1', 'org-1');
      expect(lifecycle.attachProviderJob.mock.invocationCallOrder[0]).toBeLessThan(
        mockRecordSpend.mock.invocationCallOrder[0],
      );
      expect(mockUpdateMediaJob).toHaveBeenCalledWith('org-1', 'tracked-job-1', { costUsd: 0.5 });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Media job cost write failed'));
      expect(warn.mock.calls[0][0]).not.toContain('token=secret');
      warn.mockRestore();
    });

    it('does not charge when every candidate rejects the submission', async () => {
      const first = makeAdapter('heygen', { video: true }, {
        generateVideo: vi.fn().mockRejectedValue(new Error('heygen down')),
      });
      const second = makeAdapter('luma', { video: true }, {
        generateVideo: vi.fn().mockRejectedValue(new Error('luma down')),
      });
      const { service, lifecycle } = setup([first, second]);

      await expect(service.generateVideo('a sunset', { orgId: 'org-1' })).rejects.toThrow('luma down');

      expect(lifecycle.failJob).toHaveBeenCalledTimes(2);
      expect(mockCharge).not.toHaveBeenCalled();
      expect(mockRecordSpend).not.toHaveBeenCalled();
      expect(mockUpdateMediaJob).not.toHaveBeenCalled();
    });

    it('still blocks before submitting when the remaining budget headroom is exhausted', async () => {
      const adapter = makeAdapter('luma', { video: true });
      const { service, lifecycle } = setup([adapter]);
      mockCheckBudget.mockResolvedValueOnce({
        allowed: false,
        reason: 'org_budget_exceeded',
      });

      await expect(service.generateVideo('a sunset', { orgId: 'org-1' })).rejects.toThrow(
        BudgetExceeded,
      );

      expect(adapter.generateVideo).not.toHaveBeenCalled();
      expect(lifecycle.createPendingJob).not.toHaveBeenCalled();
      expect(mockCharge).not.toHaveBeenCalled();
      expect(mockRecordSpend).not.toHaveBeenCalled();
    });

    it('throws CapabilityNotAvailable when there is no org context', async () => {
      const adapter = makeAdapter('luma', { video: true });
      const { service, lifecycle, orgSettings } = setup([adapter]);
      // _resolveForOperation requires an orgId — without one there are no candidates.
      await expect(service.generateVideo('a sunset')).rejects.toThrow(CapabilityNotAvailable);
      expect(orgSettings.getEnabledProviders).not.toHaveBeenCalled();
      expect(lifecycle.createPendingJob).not.toHaveBeenCalled();
      expect(mockImageModel).not.toHaveBeenCalled();
    });

    it('never falls back to a text-to-video-only provider when a source image is supplied', async () => {
      const ltx = makeAdapter('ltx', { video: true }, {
        generateVideo: vi.fn().mockRejectedValue(new Error('ltx key rejected')),
      });
      // Google advertises text-to-video only and ignores sourceUrl.
      const google = makeAdapter('google', { video: true });
      const defaultsResolution = {
        resolve: vi.fn().mockImplementation(async (_domain: string, category: string) =>
          category === 'image-to-video'
            ? { providerId: 'ltx', version: 'v1', model: 'ltx-2-3-pro' }
            : null,
        ),
        candidates: vi.fn().mockImplementation(async (_domain: string, category: string) =>
          category === 'image-to-video'
            ? [{ providerId: 'ltx', version: 'v1' }]
            : [],
        ),
        resolveCategoryModel: vi.fn().mockResolvedValue(undefined),
      };
      const { service } = setup([ltx, google], undefined, defaultsResolution);

      await expect(service.generateVideo('animate this', {
        orgId: 'org-1',
        sourceUrl: 'https://cdn.example.test/source.png',
      })).rejects.toThrow('ltx key rejected');

      expect(ltx.generateVideo).toHaveBeenCalled();
      expect(google.generateVideo).not.toHaveBeenCalled();
    });

    it('falls back to an image-to-video provider with the source image and that category model', async () => {
      const ltx = makeAdapter('ltx', { video: true }, {
        generateVideo: vi.fn().mockRejectedValue(new Error('ltx down')),
      });
      const kling = makeAdapter('kling', { video: true });
      const defaultsResolution = {
        resolve: vi.fn().mockImplementation(async (_domain: string, category: string) =>
          category === 'image-to-video'
            ? { providerId: 'ltx', version: 'v1', model: 'ltx-2-3-pro' }
            : null,
        ),
        candidates: vi.fn().mockImplementation(async (_domain: string, category: string) =>
          category === 'image-to-video'
            ? [
                { providerId: 'ltx', version: 'v1' },
                { providerId: 'kling', version: 'v1' },
              ]
            : [],
        ),
        resolveCategoryModel: vi.fn().mockResolvedValue('kling-i2v'),
      };
      const { service } = setup([ltx, kling], undefined, defaultsResolution);

      const result = await service.generateVideo('animate this', {
        orgId: 'org-1',
        sourceUrl: 'https://cdn.example.test/source.png',
      });

      expect(result).toBe('tracked-job-1');
      expect(defaultsResolution.resolveCategoryModel).toHaveBeenCalledWith(
        'media',
        'image-to-video',
        'kling',
        'v1',
        'org-1',
      );
      expect(kling.generateVideo).toHaveBeenCalledWith(
        'animate this',
        expect.objectContaining({
          sourceUrl: 'https://cdn.example.test/source.png',
          model: 'kling-i2v',
        }),
      );
    });

    it('keeps only video-to-video fallbacks for an explicit video-to-video request', async () => {
      const ltx = makeAdapter('ltx', { video: true }, {
        generateVideo: vi.fn().mockRejectedValue(new Error('ltx down')),
      });
      const google = makeAdapter('google', { video: true });
      const defaultsResolution = {
        resolve: vi.fn().mockResolvedValue({
          providerId: 'ltx',
          version: 'v1',
          model: 'ltx-2-3-pro',
        }),
        candidates: vi.fn().mockImplementation(async (_domain: string, category: string) =>
          category === 'video-to-video'
            ? [{ providerId: 'ltx', version: 'v1' }]
            : [],
        ),
        resolveCategoryModel: vi.fn().mockResolvedValue(undefined),
      };
      const { service } = setup([ltx, google], undefined, defaultsResolution);

      await expect(service.generateVideo('restyle this', {
        orgId: 'org-1',
        sourceUrl: 'https://cdn.example.test/source.mp4',
        category: 'video-to-video',
      })).rejects.toThrow('ltx down');

      expect(defaultsResolution.candidates).toHaveBeenCalledWith(
        'media',
        'video-to-video',
        'org-1',
      );
      expect(defaultsResolution.candidates).not.toHaveBeenCalledWith(
        'media',
        'image-to-video',
        'org-1',
      );
      expect(google.generateVideo).not.toHaveBeenCalled();
    });
  });

  describe('generateAudio / generateAvatar', () => {
    it('throws CapabilityNotAvailable when no audio provider is configured', async () => {
      const service = bareService();
      await expect(service.generateAudio('a jingle', { orgId: 'org-1' })).rejects.toThrow(CapabilityNotAvailable);
    });

    it('tracks an avatar job via the lifecycle', async () => {
      const adapter = makeAdapter('heygen', { avatar: true });
      const { service, lifecycle } = setup([adapter]);

      const result = await service.generateAvatar('hello world', { orgId: 'org-1' });

      expect(lifecycle.createPendingJob).toHaveBeenCalledWith(
        expect.objectContaining({ provider: 'heygen', operation: 'avatar', creditType: undefined }),
      );
      expect(adapter.generateAvatar).toHaveBeenCalled();
      expect(result).toBe('tracked-job-1');
    });

    it('tracks an audio job via the lifecycle', async () => {
      const adapter = makeAdapter('fal', { audio: true });
      const { service, lifecycle } = setup([adapter]);

      const result = await service.generateAudio('a jingle', { orgId: 'org-1' });

      expect(lifecycle.createPendingJob).toHaveBeenCalledWith(
        expect.objectContaining({ provider: 'fal', operation: 'audio' }),
      );
      expect(result).toBe('tracked-job-1');
    });
  });

  // ── Speech ──

  describe('textToSpeech', () => {
    it('throws CapabilityNotAvailable when no TTS provider configured', async () => {
      const service = bareService();
      await expect(service.textToSpeech('hello world')).rejects.toThrow(CapabilityNotAvailable);
      await expect(service.textToSpeech('hello world')).rejects.toThrow('Text-to-speech is not available');
    });

    it('uses a TTS-capable adapter and returns a Buffer', async () => {
      const adapter = makeAdapter('elevenlabs', { tts: true }, {
        textToSpeech: vi.fn().mockResolvedValue(Buffer.from('audio-bytes')),
      });
      const { service } = setup([adapter]);

      const result = await service.textToSpeech('hello', { orgId: 'org-1', voice: 'adam' });

      expect(Buffer.isBuffer(result)).toBe(true);
      expect(result.toString()).toBe('audio-bytes');
      expect(adapter.textToSpeech).toHaveBeenCalledWith('hello', {
        credentials: { apiKey: 'elevenlabs-key' },
        voice: 'adam',
      });
      expect(mockCreateMediaJob).toHaveBeenCalledWith(
        expect.objectContaining({ provider: 'elevenlabs', operation: 'tts' }),
      );
    });

    it('decodes base64 string results', async () => {
      const adapter = makeAdapter('openai', { tts: true }, {
        textToSpeech: vi.fn().mockResolvedValue(Buffer.from('raw').toString('base64')),
      });
      const { service } = setup([adapter]);

      const result = await service.textToSpeech('hello', { orgId: 'org-1' });
      expect(result.toString()).toBe('raw');
    });

    it('rethrows the provider error when a resolved candidate fails (no bogus "not available" 409)', async () => {
      // Prod case (Postmill QA, generate-slide): the org's default OpenAI TTS
      // provider resolved fine but the upstream call hit the safeFetch timeout —
      // the caller must see the real error, not CapabilityNotAvailable claiming
      // no TTS provider is configured (mirrors _startAsyncJob's lastError rethrow).
      const adapter = makeAdapter('openai', { tts: true }, {
        textToSpeech: vi.fn().mockRejectedValue(new Error('safeFetch request timed out after 30000ms')),
      });
      const { service } = setup([adapter]);

      await expect(service.textToSpeech('hello', { orgId: 'org-1' })).rejects.toThrow(
        'safeFetch request timed out after 30000ms',
      );
      await expect(service.textToSpeech('hello', { orgId: 'org-1' })).rejects.not.toThrow(
        CapabilityNotAvailable,
      );
    });
  });

  describe('textToSpeechAndSave', () => {
    const storage = () => ({
      getLocalAdapterForOrg: vi.fn().mockResolvedValue({
        writeBuffer: vi.fn().mockResolvedValue('/uploads/voiceover.mp3'),
        removeFile: vi.fn().mockResolvedValue(undefined),
      }),
      assertWithinQuota: vi.fn().mockResolvedValue(undefined),
    });
    const fileService = () => ({
      saveFile: vi.fn().mockResolvedValue({
        id: 'file-1',
        path: '/uploads/voiceover.mp3',
        name: 'voiceover-1.mp3',
      }),
    });

    it('records a persistent in-app notification addressed to the requester after saving the audio', async () => {
      const adapter = makeAdapter('elevenlabs', { tts: true }, {
        textToSpeech: vi.fn().mockResolvedValue(Buffer.from('audio-bytes')),
      });
      const notification = { notify: vi.fn().mockResolvedValue(undefined) };
      const { service } = setup(
        [adapter],
        undefined,
        undefined,
        undefined,
        storage(),
        fileService(),
        notification,
      );

      const result = await service.textToSpeechAndSave('hello', { orgId: 'org-1', userId: 'user-1' });

      expect(result).toEqual({
        id: 'file-1',
        path: '/uploads/voiceover.mp3',
        name: 'voiceover-1.mp3',
      });
      expect(notification.notify).toHaveBeenCalledWith(
        expect.objectContaining({
          orgId: 'org-1',
          category: 'media',
          title: 'Voiceover ready',
          message: 'Your generated voiceover is ready in Files.',
          link: '/files',
          metadata: {
            fileId: 'file-1',
            path: '/uploads/voiceover.mp3',
            operation: 'tts',
          },
          targetUserIds: ['user-1'],
          inAppTargetUserId: 'user-1',
          channels: { email: false, push: false, inApp: true },
        }),
      );
    });

    it('skips the notice rather than creating an org-wide row when no requester is known', async () => {
      const adapter = makeAdapter('elevenlabs', { tts: true }, {
        textToSpeech: vi.fn().mockResolvedValue(Buffer.from('audio-bytes')),
      });
      const notification = { notify: vi.fn().mockResolvedValue(undefined) };
      const { service } = setup(
        [adapter],
        undefined,
        undefined,
        undefined,
        storage(),
        fileService(),
        notification,
      );

      await expect(
        service.textToSpeechAndSave('hello', { orgId: 'org-1' }),
      ).resolves.toEqual({
        id: 'file-1',
        path: '/uploads/voiceover.mp3',
        name: 'voiceover-1.mp3',
      });
      expect(notification.notify).not.toHaveBeenCalled();
    });

    it('still returns the saved file when the notification fails', async () => {
      const adapter = makeAdapter('elevenlabs', { tts: true }, {
        textToSpeech: vi.fn().mockResolvedValue(Buffer.from('audio-bytes')),
      });
      const notification = {
        notify: vi.fn().mockRejectedValue(new Error('notification store down')),
      };
      const { service } = setup(
        [adapter],
        undefined,
        undefined,
        undefined,
        storage(),
        fileService(),
        notification,
      );

      await expect(
        service.textToSpeechAndSave('hello', { orgId: 'org-1', userId: 'user-1' }),
      ).resolves.toEqual({
        id: 'file-1',
        path: '/uploads/voiceover.mp3',
        name: 'voiceover-1.mp3',
      });
    });

    function voiceoverService(audio: Buffer | string) {
      const service = bareService();
      const events: string[] = [];
      const assertWithinQuota = vi.fn().mockImplementation(async () => {
        events.push('quota');
      });
      const writtenPath = 'https://cdn.example.com/uploads/org-1/voiceover.mp3';
      const writeBuffer = vi.fn().mockImplementation(async () => {
        events.push('write');
        return writtenPath;
      });
      const removeFile = vi.fn().mockResolvedValue(undefined);
      const saveFile = vi.fn().mockImplementation(async () => {
        events.push('save');
        return { id: 'voice-1', path: writtenPath, name: 'voiceover-1.mp3' };
      });
      (service as any)._storageService = {
        getLocalAdapterForOrg: vi.fn().mockResolvedValue({ writeBuffer, removeFile }),
        assertWithinQuota,
      };
      (service as any)._fileService = { saveFile };
      vi.spyOn(service, 'textToSpeech').mockResolvedValue(audio as never);
      return { service, events, assertWithinQuota, writeBuffer, removeFile, saveFile, writtenPath };
    }

    it('checks quota against the voiceover bytes before writing and records the size', async () => {
      const audio = Buffer.from('voiceover-mp3-bytes');
      const { service, events, assertWithinQuota, writeBuffer, saveFile } = voiceoverService(audio);

      await expect(service.textToSpeechAndSave('hello', { orgId: 'org-1' })).resolves.toEqual({
        id: 'voice-1',
        path: 'https://cdn.example.com/uploads/org-1/voiceover.mp3',
        name: 'voiceover-1.mp3',
      });

      expect(assertWithinQuota).toHaveBeenCalledWith('org-1', audio.length);
      expect(writeBuffer).toHaveBeenCalledWith(audio, 'audio/mpeg');
      expect(saveFile.mock.calls[0][5]).toBe(audio.length);
      expect(events).toEqual(['quota', 'write', 'save']);
    });

    it('sizes a base64 provider result by the decoded bytes', async () => {
      const decoded = Buffer.from('decoded-audio');
      const { service, assertWithinQuota, writeBuffer, saveFile } = voiceoverService(
        decoded.toString('base64'),
      );

      await service.textToSpeechAndSave('hello', { orgId: 'org-1' });

      expect(writeBuffer).toHaveBeenCalledWith(decoded, 'audio/mpeg');
      expect(assertWithinQuota).toHaveBeenCalledWith('org-1', decoded.length);
      expect(saveFile.mock.calls[0][5]).toBe(decoded.length);
    });

    it('rejects an over-quota voiceover before writing anything', async () => {
      const { service, assertWithinQuota, writeBuffer, saveFile } = voiceoverService(
        Buffer.from('audio'),
      );
      assertWithinQuota.mockRejectedValue(
        new HttpException('Hosted storage limit reached', 402),
      );

      await expect(
        service.textToSpeechAndSave('hello', { orgId: 'org-1' }),
      ).rejects.toThrow('Hosted storage limit reached');
      expect(writeBuffer).not.toHaveBeenCalled();
      expect(saveFile).not.toHaveBeenCalled();
    });

    it('removes the written object when the file row fails to save', async () => {
      const saveError = new Error('db down');
      const { service, removeFile, saveFile, writtenPath } = voiceoverService(
        Buffer.from('audio'),
      );
      saveFile.mockRejectedValue(saveError);

      await expect(
        service.textToSpeechAndSave('hello', { orgId: 'org-1' }),
      ).rejects.toBe(saveError);
      expect(removeFile).toHaveBeenCalledWith(writtenPath);
    });

    it('rethrows the save error even when orphan cleanup fails', async () => {
      const saveError = new Error('db down');
      const { service, removeFile, saveFile } = voiceoverService(Buffer.from('audio'));
      saveFile.mockRejectedValue(saveError);
      removeFile.mockRejectedValue(new Error('storage down'));

      await expect(
        service.textToSpeechAndSave('hello', { orgId: 'org-1' }),
      ).rejects.toBe(saveError);
    });
  });

  describe('listVoices default resolution', () => {
    it('uses the configured default provider before fallback providers', async () => {
      const openai = makeAdapter('openai', { tts: true }, {
        listVoices: vi.fn().mockResolvedValue([{ id: 'alloy', label: 'Alloy' }]),
      });
      const heygen = makeAdapter('heygen', { tts: true }, {
        listVoices: vi.fn().mockResolvedValue([{ id: 'heygen-voice', label: 'HeyGen voice' }]),
      });
      const defaultsResolution = {
        resolve: vi.fn().mockResolvedValue({
          providerId: 'openai',
          model: 'gpt-4o-mini-tts',
          version: 'v1',
          settings: {},
        }),
      };
      const { service } = setup([openai, heygen], undefined, defaultsResolution);

      await expect(service.listVoices('org-1')).resolves.toEqual([{ id: 'alloy', label: 'Alloy' }]);
      expect(openai.listVoices).toHaveBeenCalledWith({ credentials: { apiKey: 'openai-key' } });
      expect(heygen.listVoices).not.toHaveBeenCalled();
    });

    it('rejects instead of loading fallback voices for a default provider without listVoices', async () => {
      const togetherai = makeAdapter('togetherai', { tts: true });
      const heygen = makeAdapter('heygen', { tts: true }, {
        listVoices: vi.fn().mockResolvedValue([{ id: 'heygen-voice', label: 'HeyGen voice' }]),
      });
      const defaultsResolution = {
        resolve: vi.fn().mockResolvedValue({
          providerId: 'togetherai',
          model: 'default-tts',
          version: 'v1',
          settings: {},
        }),
      };
      const { service } = setup([togetherai, heygen], undefined, defaultsResolution);

      await expect(service.listVoices('org-1')).rejects.toThrow(CapabilityNotAvailable);
      expect(heygen.listVoices).not.toHaveBeenCalled();
    });
  });

  describe('textToSpeech provider pin', () => {
    const ttsAdapter = (id: string, result: unknown = Buffer.from(`${id}-audio`)) =>
      makeAdapter(id, { tts: true }, {
        textToSpeech: vi.fn().mockResolvedValue(result),
      });

    it('attempts only the pinned provider', async () => {
      const elevenlabs = ttsAdapter('elevenlabs');
      const openai = ttsAdapter('openai');
      const { service, orgSettings } = setup([elevenlabs, openai]);

      const result = await service.textToSpeech('hello', { orgId: 'org-1', provider: 'openai' });

      expect(result.toString()).toBe('openai-audio');
      expect(openai.textToSpeech).toHaveBeenCalledTimes(1);
      expect(elevenlabs.textToSpeech).not.toHaveBeenCalled();
      expect(orgSettings.isProviderEnabledForOperation).toHaveBeenCalledWith('org-1', 'openai', 'tts');
      expect(mockCreateMediaJob).toHaveBeenCalledWith(
        expect.objectContaining({ provider: 'openai', operation: 'tts' }),
      );
    });

    it('rejects an unknown provider with a 400', async () => {
      const { service } = setup([]);
      await expect(
        service.textToSpeech('hello', { orgId: 'org-1', provider: 'nope' }),
      ).rejects.toThrow(BadRequestException);
      await expect(
        service.textToSpeech('hello', { orgId: 'org-1', provider: 'nope' }),
      ).rejects.toThrow('Unknown media provider "nope"');
    });

    it('rejects a provider without the tts capability with a 400', async () => {
      const imageOnly = makeAdapter('replicate', { image: true });
      const { service } = setup([imageOnly]);
      await expect(
        service.textToSpeech('hello', { orgId: 'org-1', provider: 'replicate' }),
      ).rejects.toThrow('does not support tts');
    });

    it('rejects a provider disabled for the org with a 400', async () => {
      const elevenlabs = ttsAdapter('elevenlabs');
      const { service, orgSettings } = setup([elevenlabs]);
      orgSettings.isProviderEnabledForOperation.mockResolvedValue(false);

      await expect(
        service.textToSpeech('hello', { orgId: 'org-1', provider: 'elevenlabs' }),
      ).rejects.toThrow('not enabled for this organization');
      expect(elevenlabs.textToSpeech).not.toHaveBeenCalled();
    });

    it('rejects an enabled provider with no credentials with a 400', async () => {
      const elevenlabs = ttsAdapter('elevenlabs');
      const { service, orgSettings } = setup([elevenlabs]);
      orgSettings.getConfigForProvider.mockResolvedValue(null);

      await expect(
        service.textToSpeech('hello', { orgId: 'org-1', provider: 'elevenlabs' }),
      ).rejects.toThrow('not configured for this organization');
      expect(elevenlabs.textToSpeech).not.toHaveBeenCalled();
    });

    it('propagates a pinned failure without falling back to another provider', async () => {
      const elevenlabs = makeAdapter('elevenlabs', { tts: true }, {
        textToSpeech: vi.fn().mockRejectedValue(new Error('elevenlabs down')),
      });
      const openai = ttsAdapter('openai');
      const { service } = setup([elevenlabs, openai]);

      await expect(
        service.textToSpeech('hello', { orgId: 'org-1', provider: 'elevenlabs' }),
      ).rejects.toThrow('elevenlabs down');
      expect(openai.textToSpeech).not.toHaveBeenCalled();
    });

    it('still falls back across candidates when no provider is pinned', async () => {
      const elevenlabs = makeAdapter('elevenlabs', { tts: true }, {
        textToSpeech: vi.fn().mockRejectedValue(new Error('elevenlabs down')),
      });
      const openai = ttsAdapter('openai');
      const { service } = setup([elevenlabs, openai]);

      const result = await service.textToSpeech('hello', { orgId: 'org-1' });

      expect(result.toString()).toBe('openai-audio');
      expect(elevenlabs.textToSpeech).toHaveBeenCalled();
      expect(openai.textToSpeech).toHaveBeenCalled();
    });
  });

  describe('speechToText', () => {
    it('throws CapabilityNotAvailable when no STT provider configured', async () => {
      const service = bareService();
      await expect(service.speechToText(Buffer.from('audio'))).rejects.toThrow(CapabilityNotAvailable);
    });

    it('does not persist a transcript document unless the caller asks (§11.1)', async () => {
      const adapter = makeAdapter('deepgram', { stt: true }, {
        speechToText: vi.fn().mockResolvedValue('the transcript'),
      });
      const { service, lifecycle } = setup([adapter]);

      const result = await service.speechToText(Buffer.from('audio'), {
        orgId: 'org-1',
        userId: 'user-1',
      });

      expect(result).toBe('the transcript');
      expect(lifecycle.storeTranscript).not.toHaveBeenCalled();
      expect(mockCreateMediaJob).toHaveBeenCalledWith(
        expect.objectContaining({ provider: 'deepgram', operation: 'stt' }),
      );
      expect(mockCreateMediaJob.mock.calls[0][0].artifactUrl).toBeUndefined();
    });

    it('stores the transcript document when persistence is requested (§11.1)', async () => {
      const adapter = makeAdapter('deepgram', { stt: true }, {
        speechToText: vi.fn().mockResolvedValue('the transcript'),
      });
      const { service, lifecycle } = setup([adapter]);

      const result = await service.speechToText(Buffer.from('audio'), {
        orgId: 'org-1',
        persistTranscript: true,
        userId: 'user-1',
      });

      expect(result).toBe('the transcript');
      expect(lifecycle.storeTranscript).toHaveBeenCalledWith({
        organizationId: 'org-1',
        provider: 'deepgram',
        text: 'the transcript',
        userId: 'user-1',
      });
      // The completed queue row must reference the stored document, or its Copy /
      // To composer actions fetch nothing and warn "Could not load transcript".
      expect(mockCreateMediaJob).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: 'deepgram',
          operation: 'stt',
          artifactUrl: '/uploads/t.txt',
        }),
      );
    });

    it('still returns the transcript when storing the document fails', async () => {
      const adapter = makeAdapter('deepgram', { stt: true }, {
        speechToText: vi.fn().mockResolvedValue('text'),
      });
      const { service, lifecycle } = setup([adapter]);
      lifecycle.storeTranscript.mockRejectedValue(new Error('storage down'));

      const result = await service.speechToText(Buffer.from('audio'), {
        orgId: 'org-1',
        persistTranscript: true,
      });
      expect(result).toBe('text');
      // No document to point at: the row is persisted artifact-less and the queue
      // hides the transcript actions for it.
      expect(mockCreateMediaJob.mock.calls[0][0].artifactUrl).toBeUndefined();
    });

    it('does not retry another provider or store a duplicate transcript when the job row write fails', async () => {
      const deepgram = makeAdapter('deepgram', { stt: true }, {
        speechToText: vi.fn().mockResolvedValue('first transcript'),
      });
      const openai = makeAdapter('openai', { stt: true }, {
        speechToText: vi.fn().mockResolvedValue('second transcript'),
      });
      const { service, lifecycle } = setup([deepgram, openai]);
      mockCreateMediaJob.mockRejectedValueOnce(new Error('database down'));

      const result = await service.speechToText(Buffer.from('audio'), {
        orgId: 'org-1',
        persistTranscript: true,
      });

      // The provider already produced (and charged for) the text: a failed
      // history write is non-fatal, so the first result is returned unchanged.
      expect(result).toBe('first transcript');
      expect(deepgram.speechToText).toHaveBeenCalledTimes(1);
      expect(openai.speechToText).not.toHaveBeenCalled();
      expect(lifecycle.storeTranscript).toHaveBeenCalledTimes(1);
      expect(mockCreateMediaJob).toHaveBeenCalledTimes(1);
    });

    it('returns the transcript when the job row write fails and no fallback provider exists', async () => {
      const deepgram = makeAdapter('deepgram', { stt: true }, {
        speechToText: vi.fn().mockResolvedValue('only transcript'),
      });
      const { service } = setup([deepgram]);
      mockCreateMediaJob.mockRejectedValueOnce(new Error('database down'));

      const result = await service.speechToText(Buffer.from('audio'), { orgId: 'org-1' });

      expect(result).toBe('only transcript');
    });

    it('surfaces the real provider failure instead of claiming STT is unavailable', async () => {
      const adapter = makeAdapter('deepgram', { stt: true }, {
        speechToText: vi.fn().mockRejectedValue(new Error('deepgram rejected the credentials')),
      });
      const { service } = setup([adapter]);

      await expect(
        service.speechToText(Buffer.from('audio'), { orgId: 'org-1' }),
      ).rejects.toThrow('deepgram rejected the credentials');
    });

  });

  describe('speechToTextWords', () => {
    it('returns the words without falling back to plain STT when the job-history write fails', async () => {
      const transcript = {
        text: 'hello world',
        words: [
          { word: 'hello', start: 0, end: 0.5 },
          { word: 'world', start: 0.5, end: 1 },
        ],
      };
      const adapter = makeAdapter('deepgram', { stt: true }, {
        speechToTextWords: vi.fn().mockResolvedValue(transcript),
        speechToText: vi.fn().mockResolvedValue('fallback transcript'),
      });
      const { service } = setup([adapter]);
      mockCreateMediaJob.mockRejectedValueOnce(new Error('database unavailable'));

      const result = await service.speechToTextWords(Buffer.from('audio'), { orgId: 'org-1' });

      expect(result).toEqual(transcript);
      expect(adapter.speechToTextWords).toHaveBeenCalledTimes(1);
      expect(adapter.speechToText).not.toHaveBeenCalled();
    });
  });

  describe('speechToTextWords', () => {
    it('falls back to plain STT without saving a transcript document (§11.1)', async () => {
      // Auto-caption needs timings, not a Files entry: the fallback below must
      // never persist a transcript the user never asked for.
      const adapter = makeAdapter('deepgram', { stt: true }, {
        speechToText: vi.fn().mockResolvedValue('one two three'),
      });
      const { service, lifecycle } = setup([adapter]);

      const result = await service.speechToTextWords(Buffer.from('audio'), { orgId: 'org-1' });

      expect(result.text).toBe('one two three');
      expect(result.words).toHaveLength(3);
      expect(lifecycle.storeTranscript).not.toHaveBeenCalled();
    });

    it('does not persist a transcript when the word-capable adapter succeeds', async () => {
      const adapter = makeAdapter('deepgram', { stt: true }, {
        speechToTextWords: vi.fn().mockResolvedValue({
          text: 'hi there',
          words: [
            { word: 'hi', start: 0, end: 0.5 },
            { word: 'there', start: 0.5, end: 1 },
          ],
        }),
      });
      const { service, lifecycle } = setup([adapter]);

      await service.speechToTextWords(Buffer.from('audio'), { orgId: 'org-1' });

      expect(lifecycle.storeTranscript).not.toHaveBeenCalled();
    });
  });

  describe('synchronous image artifact storage (KAN-2837)', () => {
    const stored = {
      id: 'stored-file-1',
      path: '/uploads/org-1/stored.png',
      name: 'stored.png',
    };

    function mockArtifactStorage(service: AiMediaService) {
      (service as any)._storageService = {};
      (service as any)._fileService = {};
      return vi.spyOn(service as any, '_saveImageBatchToFiles').mockResolvedValue([stored]);
    }

    it('records an adapter-generated job before storing its visible library artifact', async () => {
      const adapter = makeAdapter('replicate', { image: true });
      const { service } = setup([adapter]);
      const save = mockArtifactStorage(service);

      const result = await service.generateImageResult('a cat', { orgId: 'org-1', storeArtifact: true });

      expect(save).toHaveBeenCalledWith(
        'org-1',
        [{ url: 'https://provider.example.com/replicate.png', namePrefix: 'ai-image' }],
        { source: 'ai-media', maxBytes: GENERATED_IMAGE_SOURCE_MAX_BYTES, jobId: 'job-1' },
      );
      expect(mockCreateMediaJob.mock.invocationCallOrder[0]).toBeLessThan(
        save.mock.invocationCallOrder[0],
      );
      expect(mockCreateMediaJob).toHaveBeenCalledWith(
        expect.objectContaining({ artifactUrl: 'https://provider.example.com/replicate.png' }),
      );
      expect(mockUpdateMediaJob).toHaveBeenCalledWith('org-1', 'job-1', {
        artifactUrl: stored.path,
      });
      expect(result.image).toBe(stored.path);
      expect(result.images).toEqual([stored.path]);
    });

    it('records a facade-generated job before storing its visible library artifact', async () => {
      const service = bareService();
      const save = mockArtifactStorage(service);

      const result = await service.generateImageResult('a cat', { orgId: 'org-1', storeArtifact: true });

      expect(save).toHaveBeenCalledWith(
        'org-1',
        [{ url: 'https://cdn.example.com/image.png', namePrefix: 'ai-image' }],
        { source: 'ai-media', maxBytes: GENERATED_IMAGE_SOURCE_MAX_BYTES, jobId: 'job-1' },
      );
      expect(mockCreateMediaJob.mock.invocationCallOrder[0]).toBeLessThan(
        save.mock.invocationCallOrder[0],
      );
      expect(mockUpdateMediaJob).toHaveBeenCalledWith('org-1', 'job-1', {
        artifactUrl: stored.path,
      });
      expect(result).toEqual({
        multi: false,
        image: stored.path,
        images: [stored.path],
        storedFile: stored,
        storedFiles: [stored],
      });
    });

    it('wraps raw facade base64 before storing it', async () => {
      mockImageModelGenerateWithMetadata.mockResolvedValue({
        image: 'aGVsbG8=',
        providerId: 'openai',
        modelId: 'gpt-image-1',
      });
      const service = bareService();
      const save = mockArtifactStorage(service);

      await service.generateImageResult('a cat', { orgId: 'org-1', storeArtifact: true });

      expect(save).toHaveBeenCalledWith(
        'org-1',
        [{ url: 'data:image/png;base64,aGVsbG8=', namePrefix: 'ai-image' }],
        { source: 'ai-media', maxBytes: GENERATED_IMAGE_SOURCE_MAX_BYTES, jobId: 'job-1' },
      );
    });

    it('detects raw JPEG facade base64 instead of treating it as a storage path', async () => {
      const sharp = (await import('sharp')).default;
      const jpeg = await sharp({
        create: {
          width: 1,
          height: 1,
          channels: 3,
          background: { r: 20, g: 40, b: 60 },
        },
      }).jpeg().toBuffer();
      const image = jpeg.toString('base64');
      expect(image.startsWith('/9j/')).toBe(true);
      mockImageModelGenerateWithMetadata.mockResolvedValue({
        image,
        providerId: 'openai',
        modelId: 'gpt-image-1',
      });
      const service = bareService();
      const save = mockArtifactStorage(service);

      await service.generateImageResult('a cat', { orgId: 'org-1', storeArtifact: true });

      expect(save).toHaveBeenCalledWith(
        'org-1',
        [{ url: `data:image/jpeg;base64,${image}`, namePrefix: 'ai-image' }],
        { source: 'ai-media', maxBytes: GENERATED_IMAGE_SOURCE_MAX_BYTES, jobId: 'job-1' },
      );
    });

    it('base64-encodes a Uint8Array facade image before storing it', async () => {
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
      mockImageModelGenerateWithMetadata.mockResolvedValue({
        image: new Uint8Array(png),
        providerId: 'openai',
        modelId: 'gpt-image-1',
      });
      const service = bareService();
      const save = mockArtifactStorage(service);

      await service.generateImageResult('a cat', { orgId: 'org-1', storeArtifact: true });

      expect(save).toHaveBeenCalledWith(
        'org-1',
        [{ url: `data:image/png;base64,${png.toString('base64')}`, namePrefix: 'ai-image' }],
        { source: 'ai-media', maxBytes: GENERATED_IMAGE_SOURCE_MAX_BYTES, jobId: 'job-1' },
      );
    });

    it('rejects an empty facade image instead of storing zero bytes', async () => {
      mockImageModelGenerateWithMetadata.mockResolvedValue({
        image: '',
        providerId: 'openai',
        modelId: 'gpt-image-1',
      });
      const service = bareService();
      const save = mockArtifactStorage(service);

      await expect(service.generateImageResult('a cat', {
        orgId: 'org-1',
        storeArtifact: true,
      })).rejects.toThrow('Image provider returned an empty image');
      expect(save).not.toHaveBeenCalled();
      expect(mockCreateMediaJob).not.toHaveBeenCalled();
    });

    it('stores an expiring queue copy without creating a visible library file by default', async () => {
      const adapter = makeAdapter('replicate', { image: true });
      const { service } = setup([adapter]);
      const save = mockArtifactStorage(service);

      const result = await service.generateImageResult('a cat', { orgId: 'org-1' });

      expect(save).toHaveBeenCalledWith(
        'org-1',
        [{ url: 'https://provider.example.com/replicate.png', namePrefix: 'ai-image-queue-0' }],
        expect.objectContaining({
          source: 'ai-media-queue',
          internal: 'media-job-artifact',
          jobId: 'job-1',
          queueArtifactExpiresAt: expect.any(Date),
        }),
      );
      expect(result.image).toBe('https://provider.example.com/replicate.png');
      expect(result.storedFile).toBeUndefined();
      expect(mockUpdateMediaJob).toHaveBeenCalledWith('org-1', 'job-1', {
        artifactUrl: stored.path,
      });
    });

    it('retains a queue copy when the visible save is refused', async () => {
      const adapter = makeAdapter('replicate', { image: true });
      const { service } = setup([adapter]);
      const queueFile = { id: 'queue-id', path: '/uploads/org-1/queue.png', name: 'queue.png' };
      mockArtifactStorage(service)
        .mockResolvedValueOnce([null])
        .mockResolvedValueOnce([queueFile]);

      const result = await service.generateImageResult('a cat', {
        orgId: 'org-1',
        storeArtifact: true,
      });

      expect(result.image).toBe('https://provider.example.com/replicate.png');
      expect(result.storedFile).toBeUndefined();
      expect(mockUpdateMediaJob).toHaveBeenCalledWith('org-1', 'job-1', {
        artifactUrl: queueFile.path,
      });
    });

    it('keeps the provider primary and stores only that image visibly', async () => {
      const adapter = makeAdapter('replicate', { image: true }, {
        generateImage: vi.fn().mockResolvedValue({
          multi: true,
          image: 'https://replicate.delivery/not-in-the-image-list.png',
          images: [
            'https://replicate.delivery/first.png',
            'https://replicate.delivery/second.png',
          ],
        }),
      });
      const { service } = setup([adapter]);
      const storedPrimary = { id: 'primary-id', path: '/uploads/org-1/primary.png', name: 'primary.png' };
      const queueExtra = { id: 'extra-id', path: '/uploads/org-1/extra.png', name: 'extra.png' };
      const save = mockArtifactStorage(service)
        .mockResolvedValueOnce([storedPrimary])
        .mockResolvedValueOnce([queueExtra]);

      const result = await service.generateImageResult('two cats', { orgId: 'org-1', storeArtifact: true });

      expect(save).toHaveBeenCalledWith(
        'org-1',
        [{ url: 'https://replicate.delivery/not-in-the-image-list.png', namePrefix: 'ai-image' }],
        { source: 'ai-media', maxBytes: GENERATED_IMAGE_SOURCE_MAX_BYTES, jobId: 'job-1' },
      );
      expect(result.image).toBe(storedPrimary.path);
      expect(result.images).toEqual([
        storedPrimary.path,
        'https://replicate.delivery/second.png',
      ]);
      expect(result.storedFiles).toEqual([storedPrimary]);
      expect(save).toHaveBeenCalledWith(
        'org-1',
        [{ url: 'https://replicate.delivery/second.png', namePrefix: 'ai-image-queue-1' }],
        expect.objectContaining({
          internal: 'media-job-artifact',
          jobId: 'job-1',
          queueArtifactExpiresAt: expect.any(Date),
        }),
      );
      expect(mockUpdateMediaJob).toHaveBeenCalledWith('org-1', 'job-1', {
        artifactUrl: storedPrimary.path,
        extraArtifactsJson: JSON.stringify({
          urls: [queueExtra.path],
          total: 1,
        }),
      });
    });

    it('admits combined batch bytes and writes each image sequentially', async () => {
      const service = bareService();
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
      const url = `data:image/png;base64,${png.toString('base64')}`;
      const assertWithinQuota = vi.fn().mockResolvedValue(undefined);
      const writeBuffer = vi.fn().mockResolvedValue('/uploads/org-1/object.png');
      (service as any)._storageService = {
        getLocalAdapterForOrg: vi.fn().mockResolvedValue({ writeBuffer }),
        assertWithinQuota,
      };
      let releaseFirst!: () => void;
      const firstSave = new Promise<void>((resolve) => { releaseFirst = resolve; });
      const saveFile = vi.fn()
        .mockImplementationOnce(async (_orgId, name) => {
          await firstSave;
          return { id: 'first-id', path: `/uploads/org-1/${name}`, name };
        })
        .mockImplementationOnce(async (_orgId, name) => ({
          id: 'second-id', path: `/uploads/org-1/${name}`, name,
        }));
      (service as any)._fileService = {
        saveFile,
        findBySaveAttemptKey: vi.fn().mockResolvedValue(null),
      };

      const pending = (service as any)._saveImageBatchToFiles('org-1', [
        { url, namePrefix: 'ai-image' },
        { url, namePrefix: 'ai-image-2' },
      ], { maxBytes: GENERATED_IMAGE_SOURCE_MAX_BYTES });
      await vi.waitFor(() => expect(saveFile).toHaveBeenCalledTimes(1));
      expect(writeBuffer).toHaveBeenCalledTimes(1);
      releaseFirst();
      const result = await pending;

      expect(assertWithinQuota).toHaveBeenCalledWith('org-1', png.length * 2);
      expect(assertWithinQuota.mock.invocationCallOrder[0]).toBeLessThan(
        writeBuffer.mock.invocationCallOrder[0],
      );
      expect(writeBuffer).toHaveBeenCalledTimes(2);
      expect(saveFile).toHaveBeenCalledTimes(2);
      expect(result.map((file) => file?.id)).toEqual(['first-id', 'second-id']);
    });

    it('uploads queue bytes before taking the capacity lock and inserts through its transaction', async () => {
      const service = bareService();
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
      const url = `data:image/png;base64,${png.toString('base64')}`;
      const tx = { file: {} };
      const writeBuffer = vi.fn().mockResolvedValue('/uploads/org-1/queue.png');
      const withMediaQueueArtifactCapacity = vi.fn().mockImplementation(
        async (_orgId, _bytes, write: (tx: unknown) => Promise<unknown>) => write(tx)
      );
      (service as any)._storageService = {
        getLocalAdapterForOrg: vi.fn().mockResolvedValue({ writeBuffer }),
        withMediaQueueArtifactCapacity,
      };
      const saveFile = vi.fn().mockResolvedValue({
        id: 'queue-id', path: '/uploads/org-1/queue.png', name: 'queue.png',
      });
      (service as any)._fileService = { saveFile };

      await expect((service as any)._saveImageBatchToFiles('org-1', [
        { url, namePrefix: 'ai-image-queue-0' },
      ], {
        internal: 'media-job-artifact', queueArtifactExpiresAt: new Date('2026-12-29T00:00:00Z'),
      })).resolves.toEqual([{ id: 'queue-id', path: '/uploads/org-1/queue.png', name: 'queue.png' }]);

      expect(writeBuffer.mock.invocationCallOrder[0]).toBeLessThan(
        withMediaQueueArtifactCapacity.mock.invocationCallOrder[0]
      );
      expect(saveFile.mock.calls[0][7]).toBe(tx);
    });

    it('removes a queue object when capacity refuses it before the row insert', async () => {
      const service = bareService();
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
      const removeFile = vi.fn().mockResolvedValue(undefined);
      (service as any)._storageService = {
        getLocalAdapterForOrg: vi.fn().mockResolvedValue({
          writeBuffer: vi.fn().mockResolvedValue('/uploads/org-1/queue.png'), removeFile,
        }),
        withMediaQueueArtifactCapacity: vi.fn().mockRejectedValue(new Error('queue full')),
      };
      const saveFile = vi.fn();
      (service as any)._fileService = { saveFile };

      const result = await (service as any)._saveImageBatchToFiles('org-1', [
        { url: `data:image/png;base64,${png.toString('base64')}`, namePrefix: 'queue' },
      ], { queueArtifactExpiresAt: new Date('2026-12-29T00:00:00Z') });

      expect(result).toEqual([null]);
      expect(removeFile).toHaveBeenCalledWith('/uploads/org-1/queue.png');
      expect(saveFile).not.toHaveBeenCalled();
    });

    it('discards a queue object when the transaction fails after saving without a committed row', async () => {
      const service = bareService();
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
      const removeFile = vi.fn().mockResolvedValue(undefined);
      const commitError = new Error('commit failed');
      (service as any)._storageService = {
        getLocalAdapterForOrg: vi.fn().mockResolvedValue({
          writeBuffer: vi.fn().mockResolvedValue('/uploads/org-1/queue.png'),
          removeFile,
        }),
        withMediaQueueArtifactCapacity: vi.fn().mockImplementation(
          async (_orgId, _bytes, write: (tx: unknown) => Promise<unknown>) => {
            await write({ file: {} });
            throw commitError;
          }
        ),
      };
      const saveFile = vi.fn().mockResolvedValue({
        id: 'queue-id', path: '/uploads/org-1/queue.png', name: 'queue.png',
      });
      const findBySaveAttemptKey = vi.fn().mockResolvedValue(null);
      (service as any)._fileService = { saveFile, findBySaveAttemptKey };

      await expect((service as any)._saveImageBatchToFiles('org-1', [
        { url: `data:image/png;base64,${png.toString('base64')}`, namePrefix: 'queue' },
      ], { queueArtifactExpiresAt: new Date('2026-12-29T00:00:00Z') })).resolves.toEqual([null]);

      expect(findBySaveAttemptKey).toHaveBeenCalledWith('org-1', saveFile.mock.calls[0][6].saveAttemptKey);
      expect(removeFile).toHaveBeenCalledWith('/uploads/org-1/queue.png');
    });

    it('returns a queue row that committed despite a transaction response failure', async () => {
      const service = bareService();
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
      const removeFile = vi.fn().mockResolvedValue(undefined);
      const committed = { id: 'queue-id', path: '/uploads/org-1/queue.png', name: 'queue.png' };
      (service as any)._storageService = {
        getLocalAdapterForOrg: vi.fn().mockResolvedValue({
          writeBuffer: vi.fn().mockResolvedValue(committed.path),
          removeFile,
        }),
        withMediaQueueArtifactCapacity: vi.fn().mockImplementation(
          async (_orgId, _bytes, write: (tx: unknown) => Promise<unknown>) => {
            await write({ file: {} });
            throw new Error('commit response lost');
          }
        ),
      };
      const saveFile = vi.fn().mockResolvedValue(committed);
      const findBySaveAttemptKey = vi.fn().mockResolvedValue(committed);
      (service as any)._fileService = { saveFile, findBySaveAttemptKey };

      await expect((service as any)._saveImageBatchToFiles('org-1', [
        { url: `data:image/png;base64,${png.toString('base64')}`, namePrefix: 'queue' },
      ], { queueArtifactExpiresAt: new Date('2026-12-29T00:00:00Z') })).resolves.toEqual([committed]);

      expect(removeFile).not.toHaveBeenCalled();
    });

    it('treats a storage headroom probe failure as no visible storage', async () => {
      const service = bareService();
      (service as any)._storageService = {
        hasHostedStorageHeadroom: vi.fn().mockRejectedValue(new Error('meter down')),
      };

      await expect(service.hasHostedStorageHeadroom('org-1')).resolves.toBe(false);
    });

    it('signs provenance from the provider artifact before replacing it with a storage path', async () => {
      const adapter = makeAdapter('replicate', { image: true });
      const { service } = setup([adapter]);
      mockArtifactStorage(service);
      const sign = vi.spyOn(service as any, '_signProvenance').mockResolvedValue(undefined);

      await service.generateImageResult('a cat', { orgId: 'org-1' });

      expect(sign).toHaveBeenCalledWith(
        'image',
        'replicate',
        'test-model',
        'https://provider.example.com/replicate.png',
      );
    });

    it('stores a generated image larger than the ordinary 20 MB input cap', async () => {
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
      const largePng = Buffer.concat([png, Buffer.alloc(IMAGE_SOURCE_MAX_BYTES)]);
      const artifact = `data:image/png;base64,${largePng.toString('base64')}`;
      const adapter = makeAdapter('replicate', { image: true }, {
        generateImage: vi.fn().mockResolvedValue({
          multi: false,
          image: artifact,
          images: [artifact],
        }),
      });
      const { service } = setup([adapter]);
      const writeBuffer = vi.fn().mockResolvedValue('/uploads/org-1/large.png');
      (service as any)._storageService = {
        getLocalAdapterForOrg: vi.fn().mockResolvedValue({ writeBuffer }),
        assertWithinQuota: vi.fn().mockResolvedValue(undefined),
      };
      (service as any)._fileService = {
        saveFile: vi.fn().mockResolvedValue({
          id: 'large-file',
          path: '/uploads/org-1/large.png',
          name: 'large.png',
        }),
      };

      const result = await service.generateImageResult('a large image', { orgId: 'org-1', storeArtifact: true });

      expect(result.image).toBe('/uploads/org-1/large.png');
      expect(writeBuffer.mock.calls[0][0]).toHaveLength(largePng.length);
      expect(writeBuffer.mock.calls[0][0].equals(largePng)).toBe(true);
      expect(writeBuffer.mock.calls[0][1]).toBe('image/png');
      expect(mockUpdateMediaJob).toHaveBeenCalledWith('org-1', 'job-1', {
        artifactUrl: '/uploads/org-1/large.png',
      });
    }, 20_000);

    it('records and announces the stored result when the caller aborts during storage', async () => {
      const controller = new AbortController();
      const adapter = makeAdapter('replicate', { image: true });
      const notification = { notify: vi.fn().mockResolvedValue(undefined) };
      const { service } = setup(
        [adapter],
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        notification,
      );
      mockArtifactStorage(service).mockImplementation(async () => {
        controller.abort();
        return [stored];
      });

      const result = await service.generateImageResult('a cat', {
        orgId: 'org-1',
        userId: 'user-1',
        storeArtifact: true,
        signal: controller.signal,
      });

      expect(result.image).toBe(stored.path);
      expect(mockUpdateMediaJob).toHaveBeenCalledWith('org-1', 'job-1', {
        artifactUrl: stored.path,
      });
      expect(notification.notify).toHaveBeenCalledWith(
        expect.objectContaining({
          targetUserIds: ['user-1'],
          metadata: expect.objectContaining({ mediaJobId: 'job-1', reason: 'abandoned' }),
        }),
      );
    });

    const editCases = [
      {
        operation: 'upscale',
        capabilities: { upscale: true },
        method: 'upscaleImage',
        run: (service: AiMediaService) =>
          service.upscaleImage('https://x/source.png', { orgId: 'org-1', storeArtifact: true }),
      },
      {
        operation: 'bg-remove',
        capabilities: { bgRemove: true },
        method: 'removeBackground',
        run: (service: AiMediaService) =>
          service.removeBackground('https://x/source.png', { orgId: 'org-1', storeArtifact: true }),
      },
      {
        operation: 'inpaint',
        capabilities: { inpaint: true },
        method: 'inpaintImage',
        run: (service: AiMediaService) =>
          service.inpaintImage('https://x/source.png', 'https://x/mask.png', 'fill sky', {
            orgId: 'org-1',
            storeArtifact: true,
          }),
      },
      {
        operation: 'outpaint',
        capabilities: { outpaint: true },
        method: 'outpaintImage',
        run: (service: AiMediaService) =>
          service.outpaintImage('https://x/source.png', 'left', 'more ocean', {
            orgId: 'org-1',
            storeArtifact: true,
          }),
      },
    ] as const;

    it.each(editCases)('stores a synchronous $operation result and returns the stored URL', async (testCase) => {
      const edit = vi.fn().mockResolvedValue(`https://replicate.delivery/${testCase.operation}.png`);
      const adapter = makeAdapter('replicate', testCase.capabilities, {
        [testCase.method]: edit,
      });
      const { service } = setup([adapter]);
      const save = mockArtifactStorage(service);

      await expect(testCase.run(service)).resolves.toBe(stored.path);

      expect(save).toHaveBeenCalledWith(
        'org-1',
        [{
          url: `https://replicate.delivery/${testCase.operation}.png`,
          namePrefix: `ai-${testCase.operation}`,
        }],
        {
          source: 'ai-media',
          maxBytes: GENERATED_IMAGE_SOURCE_MAX_BYTES,
          jobId: 'job-1',
        },
      );
      expect(mockCreateMediaJob.mock.invocationCallOrder[0]).toBeLessThan(
        save.mock.invocationCallOrder[0],
      );
      expect(mockCreateMediaJob).toHaveBeenCalledWith(
        expect.objectContaining({
          operation: testCase.operation,
          artifactUrl: `https://replicate.delivery/${testCase.operation}.png`,
        }),
      );
      expect(mockUpdateMediaJob).toHaveBeenCalledWith('org-1', 'job-1', {
        artifactUrl: stored.path,
      });
    });

    it('skips queue copies for caller-owned outpaint intermediates', async () => {
      const adapter = makeAdapter('replicate', { outpaint: true, inpaint: true }, {
        outpaintImage: vi.fn().mockResolvedValue('https://replicate.delivery/element.png'),
        inpaintImage: vi.fn().mockResolvedValue('https://replicate.delivery/page.png'),
      });
      const { service } = setup([adapter]);
      const save = mockArtifactStorage(service);

      await expect(service.outpaintImage('https://x/source.png', 'left', 'more ocean', {
        orgId: 'org-1',
        storeArtifact: false,
        persistJobArtifact: false,
      })).resolves.toBe('https://replicate.delivery/element.png');
      await expect(service.outpaintPage('https://x/page.png', 'https://x/mask.png', undefined, {
        orgId: 'org-1',
      })).resolves.toBe('https://replicate.delivery/page.png');

      expect(save).not.toHaveBeenCalled();
      expect(mockCreateMediaJob).toHaveBeenCalledTimes(2);
      expect(mockCreateMediaJob).toHaveBeenCalledWith(
        expect.objectContaining({ artifactUrl: 'https://replicate.delivery/element.png' }),
      );
      expect(mockCreateMediaJob).toHaveBeenCalledWith(
        expect.objectContaining({ artifactUrl: 'https://replicate.delivery/page.png' }),
      );
      expect(mockUpdateMediaJob).not.toHaveBeenCalled();
    });

    it('marks internal inpaint results as temporary design assets', async () => {
      const adapter = makeAdapter('replicate', { inpaint: true }, {
        inpaintImage: vi.fn().mockResolvedValue('https://replicate.delivery/inpaint.png'),
      });
      const { service } = setup([adapter]);
      const save = mockArtifactStorage(service);

      await service.inpaintImage('https://x/source.png', 'https://x/mask.png', 'fill sky', {
        orgId: 'org-1',
        internal: 'design-asset',
        storeArtifact: true,
      });

      expect(save).toHaveBeenCalledWith(
        'org-1',
        [{ url: 'https://replicate.delivery/inpaint.png', namePrefix: 'ai-inpaint' }],
        {
          source: 'ai-media',
          maxBytes: GENERATED_IMAGE_SOURCE_MAX_BYTES,
          internal: 'design-asset',
          jobId: 'job-1',
        },
      );
    });

    it('skips visible storage for the Magic Grab inpaint intermediate and retains only its queue copy', async () => {
      const adapter = makeAdapter('replicate', { inpaint: true }, {
        inpaintImage: vi.fn().mockResolvedValue('https://replicate.delivery/inpaint.png'),
      });
      const { service } = setup([adapter]);
      const save = mockArtifactStorage(service);

      await expect(service.inpaintImage(
        'https://x/source.png',
        'https://x/mask.png',
        'fill sky',
        { orgId: 'org-1', internal: 'design-asset', storeArtifact: false },
      )).resolves.toBe('https://replicate.delivery/inpaint.png');

      expect(save).toHaveBeenCalledWith(
        'org-1',
        [{ url: 'https://replicate.delivery/inpaint.png', namePrefix: 'ai-inpaint-queue-0' }],
        expect.objectContaining({ internal: 'media-job-artifact', queueArtifactExpiresAt: expect.any(Date) }),
      );
      expect(mockCreateMediaJob).toHaveBeenCalledWith(
        expect.objectContaining({ artifactUrl: 'https://replicate.delivery/inpaint.png' }),
      );
      expect(mockUpdateMediaJob).toHaveBeenCalledWith('org-1', 'job-1', {
        artifactUrl: stored.path,
      });
    });

    it('reports an uncertain storage outcome without a stored file or fallback URL change', async () => {
      const adapter = makeAdapter('replicate', { image: true });
      const { service } = setup([adapter]);
      mockArtifactStorage(service).mockResolvedValue(['unknown']);

      const result = await service.generateImageResult('a cat', {
        orgId: 'org-1',
        storeArtifact: true,
      });

      expect(result.storageUncertain).toBe(true);
      expect(result.image).toBe('https://provider.example.com/replicate.png');
      expect(result.storedFile).toBeUndefined();
    });

    it('keeps the provider result and records the charged job when storage fails', async () => {
      const firstEdit = vi.fn().mockResolvedValue('https://replicate.delivery/first.png');
      const secondEdit = vi.fn().mockResolvedValue('https://replicate.delivery/second.png');
      const first = makeAdapter('fal', { bgRemove: true }, { removeBackground: firstEdit });
      const second = makeAdapter('replicate', { bgRemove: true }, { removeBackground: secondEdit });
      const { service } = setup([first, second]);
      const storageError = new Error('storage down');
      mockArtifactStorage(service).mockRejectedValue(storageError);

      await expect(
        service.removeBackground('https://x/source.png', { orgId: 'org-1', storeArtifact: true }),
      ).resolves.toBe('https://replicate.delivery/first.png');

      expect(firstEdit).toHaveBeenCalledOnce();
      expect(secondEdit).not.toHaveBeenCalled();
      expect(mockRecordSpend).toHaveBeenCalledOnce();
      expect(mockCreateMediaJob).toHaveBeenCalledWith(
        expect.objectContaining({
          operation: 'bg-remove',
          artifactUrl: 'https://replicate.delivery/first.png',
        }),
      );
    });
  });

  // ── Image edits ──

  describe('upscaleImage', () => {
    it('returns the original image URL when no upscale provider configured', async () => {
      const service = bareService();
      const url = 'https://cdn.example.com/low-res.png';
      expect(await service.upscaleImage(url)).toBe(url);
      expect(await service.upscaleImage(url, { orgId: 'org-1' })).toBe(url);
      await expect(service.upscaleImageResult(url, {
        orgId: 'org-1',
        storeArtifact: true,
      })).resolves.toEqual({ url });
    });

    it('uses an upscale-capable adapter', async () => {
      const adapter = makeAdapter('replicate', { upscale: true }, {
        upscaleImage: vi.fn().mockResolvedValue('https://x/upscaled.png'),
      });
      const { service } = setup([adapter]);

      const result = await service.upscaleImage('https://x/low.png', { orgId: 'org-1' });
      expect(result).toBe('https://x/upscaled.png');
    });

    it('returns the original when the adapter fails', async () => {
      const adapter = makeAdapter('replicate', { upscale: true }, {
        upscaleImage: vi.fn().mockRejectedValue(new Error('boom')),
      });
      const { service } = setup([adapter]);

      const url = 'https://x/low.png';
      expect(await service.upscaleImage(url, { orgId: 'org-1' })).toBe(url);
    });
  });

  describe('removeBackground', () => {
    it('throws CapabilityNotAvailable when no provider configured', async () => {
      const service = bareService();
      await expect(service.removeBackground('https://x/img.png')).rejects.toThrow(CapabilityNotAvailable);
      await expect(service.removeBackground('https://x/img.png', { orgId: 'org-1' })).rejects.toThrow(
        'Background removal is not available',
      );
    });

    it('uses a bgRemove-capable adapter', async () => {
      const adapter = makeAdapter('replicate', { bgRemove: true }, {
        removeBackground: vi.fn().mockResolvedValue('https://x/nobg.png'),
      });
      const { service } = setup([adapter]);

      const result = await service.removeBackground('https://x/img.png', { orgId: 'org-1' });
      expect(result).toBe('https://x/nobg.png');
    });

    it('propagates the typed upstream error when a configured provider fails (→ 502, not 409)', async () => {
      const upstream = new ProviderUpstreamError(
        { domain: 'media', providerId: 'replicate', providerName: 'Replicate', operation: 'bg-remove' },
        'invalid_request',
        'The requested resource could not be found',
        404,
      );
      const adapter = makeAdapter('replicate', { bgRemove: true }, {
        removeBackground: vi.fn().mockRejectedValue(upstream),
      });
      const { service } = setup([adapter]);

      await expect(service.removeBackground('https://x/img.png', { orgId: 'org-1' })).rejects.toBe(upstream);
    });

    it('propagates a plain adapter failure too (configured-but-failed is never 409)', async () => {
      const adapter = makeAdapter('replicate', { bgRemove: true }, {
        removeBackground: vi.fn().mockRejectedValue(new Error('boom')),
      });
      const { service } = setup([adapter]);

      await expect(service.removeBackground('https://x/img.png', { orgId: 'org-1' })).rejects.toThrow('boom');
      await expect(service.removeBackground('https://x/img.png', { orgId: 'org-1' })).rejects.not.toThrow(
        CapabilityNotAvailable,
      );
    });
  });

  describe('video edit job attribution', () => {
    it('forwards the requesting user into pending upscale and background-removal jobs', async () => {
      const adapter = makeAdapter(
        'replicate',
        { video: true, videoBg: true, videoUpscale: true },
        {
          upscaleVideo: vi.fn().mockResolvedValue({ jobId: 'up-job-1' }),
          removeVideoBackground: vi.fn().mockResolvedValue({ jobId: 'bg-job-1' }),
        },
      );
      const { service, lifecycle } = setup([adapter]);

      await service.upscaleVideo('https://x/clip.mp4', { orgId: 'org-1', userId: 'user-1' });
      expect(lifecycle.createPendingJob).toHaveBeenLastCalledWith(
        expect.objectContaining({ organizationId: 'org-1', userId: 'user-1', operation: 'video-upscale' }),
      );

      await service.removeVideoBackground('https://x/clip.mp4', { orgId: 'org-1', userId: 'user-1' });
      expect(lifecycle.createPendingJob).toHaveBeenLastCalledWith(
        expect.objectContaining({ organizationId: 'org-1', userId: 'user-1', operation: 'video-bg' }),
      );
    });
  });

  describe('removeVideoBackground model override', () => {
    const videoBgAdapter = (removeVideoBackground: ReturnType<typeof vi.fn>) =>
      makeAdapter('replicate', { video: true, videoBg: true }, { removeVideoBackground });

    it.each(['lucataco/rembg-video', 'arielreplicate/robust_video_matting'])(
      'forwards the allowlisted explicit model %s to the adapter',
      async (model) => {
        const removeVideoBackground = vi.fn().mockResolvedValue({ jobId: 'rep-job-1' });
        const { service } = setup([videoBgAdapter(removeVideoBackground)]);

        const result = await service.removeVideoBackground('https://x/clip.mp4', {
          orgId: 'org-1',
          model,
        });

        expect(result).toBe('tracked-job-1');
        expect(removeVideoBackground).toHaveBeenCalledWith(
          'https://x/clip.mp4',
          expect.objectContaining({ model }),
        );
      },
    );

    it('leaves the model unset when no override is passed (auto / org default)', async () => {
      const removeVideoBackground = vi.fn().mockResolvedValue({ jobId: 'rep-job-1' });
      const { service } = setup([videoBgAdapter(removeVideoBackground)]);

      await service.removeVideoBackground('https://x/clip.mp4', { orgId: 'org-1' });

      expect(removeVideoBackground).toHaveBeenCalledWith(
        'https://x/clip.mp4',
        expect.objectContaining({ model: undefined }),
      );
    });

    it('charges with a job-derived ledger id so a later failure can reverse it', async () => {
      const removeVideoBackground = vi.fn().mockResolvedValue({ jobId: 'rep-job-1' });
      const { service, lifecycle } = setup([videoBgAdapter(removeVideoBackground)]);

      await service.removeVideoBackground('https://x/clip.mp4', { orgId: 'org-1' });

      // The job row exists before the charge, so the charge id can carry its id.
      expect(lifecycle.createPendingJob.mock.invocationCallOrder[0]).toBeLessThan(
        mockRecordSpend.mock.invocationCallOrder[0],
      );
      expect(mockRecordSpend).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'media-charge-tracked-job-1', costUsd: 0.5 }),
      );
      expect(mockUpdateMediaJob).toHaveBeenCalledWith('org-1', 'tracked-job-1', { costUsd: 0.5 });
    });

    it('rejects a model outside the video-background allowlist with 400 before any adapter call', async () => {
      const removeVideoBackground = vi.fn().mockResolvedValue({ jobId: 'rep-job-1' });
      const { service } = setup([videoBgAdapter(removeVideoBackground)]);

      await expect(
        service.removeVideoBackground('https://x/clip.mp4', { orgId: 'org-1', model: 'evil/anything' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(removeVideoBackground).not.toHaveBeenCalled();
    });

    it('rejects a bad model as 400 even when no provider is configured (validation precedes resolution)', async () => {
      const service = bareService();
      await expect(
        service.removeVideoBackground('https://x/clip.mp4', { orgId: 'org-1', model: 'nope/model' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('video edit job tracking', () => {
    it('creates the upscale job before submitting and never charges a second provider when attach fails', async () => {
      const firstSubmit = vi.fn().mockResolvedValue({ jobId: 'fal-job-1' });
      const secondSubmit = vi.fn().mockResolvedValue({ jobId: 'replicate-job-1' });
      const first = makeAdapter('fal', { videoUpscale: true }, { upscaleVideo: firstSubmit });
      const second = makeAdapter('replicate', { videoUpscale: true }, { upscaleVideo: secondSubmit });
      const { service, lifecycle } = setup([first, second]);
      lifecycle.createPendingJob.mockImplementationOnce(async () => {
        expect(firstSubmit).not.toHaveBeenCalled();
        return { id: 'tracked-job-1' };
      });
      lifecycle.attachProviderJob.mockRejectedValueOnce(new Error('db down'));

      await expect(
        service.upscaleVideo('https://x/clip.mp4', { orgId: 'org-1' }),
      ).rejects.toThrow('db down');

      expect(lifecycle.createPendingJob).toHaveBeenCalledTimes(1);
      expect(firstSubmit).toHaveBeenCalledTimes(1);
      expect(secondSubmit).not.toHaveBeenCalled();
      expect(mockCharge).not.toHaveBeenCalled();
      expect(mockRecordSpend).not.toHaveBeenCalled();
    });

    it('keeps the upscale job tracked when the cost-row update fails', async () => {
      const adapter = makeAdapter(
        'fal',
        { videoUpscale: true },
        { upscaleVideo: vi.fn().mockResolvedValue({ jobId: 'fal-job-1' }) },
      );
      const { service, lifecycle } = setup([adapter]);
      mockUpdateMediaJob.mockRejectedValueOnce(new Error('db down'));

      const result = await service.upscaleVideo('https://x/clip.mp4', { orgId: 'org-1' });

      expect(result).toBe('tracked-job-1');
      expect(lifecycle.attachProviderJob).toHaveBeenCalledWith(
        'tracked-job-1',
        'fal-job-1',
        'org-1',
      );
      expect(lifecycle.attachProviderJob.mock.invocationCallOrder[0]).toBeLessThan(
        mockRecordSpend.mock.invocationCallOrder[0],
      );
      expect(mockUpdateMediaJob).toHaveBeenCalledWith('org-1', 'tracked-job-1', { costUsd: 0.5 });
    });

    it('creates the background-removal job before submitting and never charges a second provider when attach fails', async () => {
      const firstSubmit = vi.fn().mockResolvedValue({ jobId: 'fal-job-1' });
      const secondSubmit = vi.fn().mockResolvedValue({ jobId: 'replicate-job-1' });
      const first = makeAdapter('fal', { videoBg: true }, { removeVideoBackground: firstSubmit });
      const second = makeAdapter('replicate', { videoBg: true }, { removeVideoBackground: secondSubmit });
      const { service, lifecycle } = setup([first, second]);
      lifecycle.createPendingJob.mockImplementationOnce(async () => {
        expect(firstSubmit).not.toHaveBeenCalled();
        return { id: 'tracked-job-1' };
      });
      lifecycle.attachProviderJob.mockRejectedValueOnce(new Error('db down'));

      await expect(
        service.removeVideoBackground('https://x/clip.mp4', { orgId: 'org-1' }),
      ).rejects.toThrow('db down');

      expect(lifecycle.createPendingJob).toHaveBeenCalledTimes(1);
      expect(firstSubmit).toHaveBeenCalledTimes(1);
      expect(secondSubmit).not.toHaveBeenCalled();
      expect(mockCharge).not.toHaveBeenCalled();
      expect(mockRecordSpend).not.toHaveBeenCalled();
    });

    it('keeps the background-removal job tracked when the cost-row update fails', async () => {
      const adapter = makeAdapter(
        'fal',
        { videoBg: true },
        { removeVideoBackground: vi.fn().mockResolvedValue({ jobId: 'fal-bg-1' }) },
      );
      const { service, lifecycle } = setup([adapter]);
      mockUpdateMediaJob.mockRejectedValueOnce(new Error('db down'));

      const result = await service.removeVideoBackground('https://x/clip.mp4', { orgId: 'org-1' });

      expect(result).toBe('tracked-job-1');
      expect(lifecycle.attachProviderJob).toHaveBeenCalledWith(
        'tracked-job-1',
        'fal-bg-1',
        'org-1',
      );
      expect(lifecycle.attachProviderJob.mock.invocationCallOrder[0]).toBeLessThan(
        mockRecordSpend.mock.invocationCallOrder[0],
      );
      expect(mockUpdateMediaJob).toHaveBeenCalledWith('org-1', 'tracked-job-1', { costUsd: 0.5 });
    });

    it('still falls back to the next upscale provider when submission fails before any charge', async () => {
      const firstSubmit = vi.fn().mockRejectedValue(new Error('fal down'));
      const secondSubmit = vi.fn().mockResolvedValue({ jobId: 'replicate-job-1' });
      const first = makeAdapter('fal', { videoUpscale: true }, { upscaleVideo: firstSubmit });
      const second = makeAdapter('replicate', { videoUpscale: true }, { upscaleVideo: secondSubmit });
      const { service, lifecycle } = setup([first, second]);

      const result = await service.upscaleVideo('https://x/clip.mp4', { orgId: 'org-1' });

      expect(result).toBe('tracked-job-1');
      expect(firstSubmit).toHaveBeenCalledTimes(1);
      expect(secondSubmit).toHaveBeenCalledTimes(1);
      expect(lifecycle.failJob).toHaveBeenCalledWith(
        { id: 'tracked-job-1' },
        'fal down',
        { notify: false },
      );
      expect(mockCharge).toHaveBeenCalledTimes(1);
      expect(mockCharge.mock.calls[0][0]).toMatchObject({
        operation: 'video-upscale',
        provider: 'replicate',
      });
    });
  });

  describe('async video edit initiator', () => {
    it('records the initiator on a video-upscale job', async () => {
      const adapter = makeAdapter('replicate', { videoUpscale: true }, {
        upscaleVideo: vi.fn().mockResolvedValue({ jobId: 'rep-upscale-1' }),
      });
      const { service, lifecycle } = setup([adapter]);

      const result = await service.upscaleVideo('https://x/clip.mp4', {
        orgId: 'org-1',
        userId: 'user-1',
        scale: 2,
      });

      expect(result).toBe('tracked-job-1');
      expect(lifecycle.createPendingJob).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: 'org-1',
          userId: 'user-1',
          operation: 'video-upscale',
        }),
      );
    });

    it('records the initiator on a video-background job', async () => {
      const adapter = makeAdapter('replicate', { videoBg: true }, {
        removeVideoBackground: vi.fn().mockResolvedValue({ jobId: 'rep-bg-1' }),
      });
      const { service, lifecycle } = setup([adapter]);

      const result = await service.removeVideoBackground('https://x/clip.mp4', {
        orgId: 'org-1',
        userId: 'user-1',
      });

      expect(result).toBe('tracked-job-1');
      expect(lifecycle.createPendingJob).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: 'org-1',
          userId: 'user-1',
          operation: 'video-bg',
        }),
      );
    });
  });

  describe('stored image reads', () => {
    it('reads a managed localhost image through its storage adapter', async () => {
      const service = bareService();
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
      const file = { id: 'file-1', path: '/uploads/org/image.png' };
      const readFile = vi.fn().mockResolvedValue(png);
      (service as any)._fileService = {
        getFileByPath: vi.fn().mockResolvedValue(file),
      };
      (service as any)._storageService = {
        resolveAdapterForFile: vi.fn().mockResolvedValue({ adapter: { readFile } }),
      };

      const result = await service.urlToBase64Image(
        'http://localhost:4200/uploads/org/image.png',
        'org-1',
      );

      expect(result).toBe(`data:image/png;base64,${png.toString('base64')}`);
      expect(readFile).toHaveBeenCalledWith('/uploads/org/image.png');
    });

    it('falls back when the storage adapter cannot resolve or read a file', async () => {
      const service = bareService();
      const file = { id: 'file-1', path: '/uploads/org/image.png', fileSize: 100 };
      (service as any)._fileService = {
        getFileByPath: vi.fn().mockResolvedValue(file),
      };
      (service as any)._storageService = {
        resolveAdapterForFile: vi.fn().mockRejectedValue(new Error('rotated config')),
      };

      await expect(service.readStoredImage(
        'http://localhost:4200/uploads/org/image.png',
        'org-1',
      )).resolves.toBeNull();
    });

    it('uses the recorded file size to avoid reading an oversized object', async () => {
      const service = bareService();
      const resolveAdapterForFile = vi.fn();
      (service as any)._fileService = {
        getFileByPath: vi.fn().mockResolvedValue({
          id: 'file-1',
          path: '/uploads/org/image.png',
          fileSize: IMAGE_SOURCE_MAX_BYTES + 1,
        }),
      };
      (service as any)._storageService = { resolveAdapterForFile };

      await expect(service.readStoredImage('/uploads/org/image.png', 'org-1'))
        .resolves.toBeNull();
      expect(resolveAdapterForFile).not.toHaveBeenCalled();
    });
  });

  describe('saveUrlToFile image validation', () => {
    const configureStorage = (service: AiMediaService) => {
      const writeBuffer = vi.fn().mockResolvedValue('/uploads/org/image.png');
      const saveFile = vi.fn().mockResolvedValue({ id: 'image-file', path: '/uploads/org/image.png', name: 'image.png' });
      (service as any)._storageService = {
        getLocalAdapterForOrg: vi.fn().mockResolvedValue({ writeBuffer }),
        assertWithinQuota: vi.fn().mockResolvedValue(undefined),
      };
      (service as any)._fileService = {
        saveFile,
        findBySaveAttemptKey: vi.fn().mockResolvedValue(null),
      };
      return { writeBuffer, saveFile };
    };

    it('rejects an HTML response instead of storing it as a PNG', async () => {
      const service = bareService();
      const { writeBuffer, saveFile } = configureStorage(service);

      await expect(service.saveUrlToFile(
        'org-1', 'data:text/html;base64,PGh0bWw+PC9odG1sPg==', 'bulk-create'
      )).rejects.toThrow(/supported PNG, JPEG, or WebP/);

      expect(writeBuffer).not.toHaveBeenCalled();
      expect(saveFile).not.toHaveBeenCalled();
    });

    it('rejects an oversized inline image before decoding or persistence', async () => {
      const service = bareService();
      const { writeBuffer, saveFile } = configureStorage(service);
      const payload = 'A'.repeat(4 * Math.ceil(IMAGE_SOURCE_MAX_BYTES / 3) + 4);

      await expect(service.saveUrlToFile(
        'org-1', `data:image/png;base64,${payload}`, 'bulk-create'
      )).rejects.toThrow(/20 MB/);

      expect(writeBuffer).not.toHaveBeenCalled();
      expect(saveFile).not.toHaveBeenCalled();
    });

    it('persists detected PNG bytes', async () => {
      const service = bareService();
      const { writeBuffer, saveFile } = configureStorage(service);
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

      await expect(service.saveUrlToFile(
        'org-1', `data:image/png;base64,${png.toString('base64')}`, 'bulk-create'
      )).resolves.toEqual({ id: 'image-file', path: '/uploads/org/image.png', name: 'image.png' });

      expect(writeBuffer).toHaveBeenCalledWith(png, 'image/png');
      expect(saveFile).toHaveBeenCalledOnce();
      expect(saveFile.mock.calls[0][6]).toEqual({
        internal: undefined,
        saveAttemptKey: expect.any(String),
      });
    });

    it('stamps only callers that explicitly persist a Designer working asset', async () => {
      const service = bareService();
      const { saveFile } = configureStorage(service);
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

      await service.saveUrlToFile(
        'org-1',
        `data:image/png;base64,${png.toString('base64')}`,
        'magic-grab-background',
        { internal: 'design-asset' },
      );

      expect(saveFile.mock.calls[0][6]).toEqual({
        internal: 'design-asset',
        saveAttemptKey: expect.any(String),
      });
    });

    it('passes Bulk Create source and job id provenance to the saved file', async () => {
      const service = bareService();
      const { saveFile } = configureStorage(service);
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

      await service.saveUrlToFile(
        'org-1',
        `data:image/png;base64,${png.toString('base64')}`,
        'bulk-create',
        { source: 'design-bulk-create', jobId: 'job-1' },
      );

      expect(saveFile.mock.calls[0][6]).toEqual({
        internal: undefined,
        source: 'design-bulk-create',
        jobId: 'job-1',
        saveAttemptKey: expect.any(String),
      });
    });

    it('serializes the paid write and row insert through the caller write guard', async () => {
      const service = bareService();
      const { writeBuffer, saveFile } = configureStorage(service);
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
      const guard = vi.fn(async (write: () => Promise<any>) => write());

      await expect(service.saveUrlToFile(
        'org-1',
        `data:image/png;base64,${png.toString('base64')}`,
        'bulk-create',
        { source: 'design-bulk-create', jobId: 'job-1', writeGuard: guard },
      )).resolves.toEqual({ id: 'image-file', path: '/uploads/org/image.png', name: 'image.png' });

      expect(guard).toHaveBeenCalledOnce();
      expect(writeBuffer).toHaveBeenCalledOnce();
      expect(saveFile).toHaveBeenCalledOnce();
    });

    it('does not write or save when the write guard rejects', async () => {
      const service = bareService();
      const { writeBuffer, saveFile } = configureStorage(service);
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

      await expect(service.saveUrlToFile(
        'org-1',
        `data:image/png;base64,${png.toString('base64')}`,
        'bulk-create',
        { jobId: 'job-1', writeGuard: async () => { throw new Error('cancelled'); } },
      )).rejects.toThrow('cancelled');

      expect(writeBuffer).not.toHaveBeenCalled();
      expect(saveFile).not.toHaveBeenCalled();
    });
  });

  describe('saveUrlToFile storage accounting', () => {
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    );

    function configureStorage(service: AiMediaService) {
      const events: string[] = [];
      const assertWithinQuota = vi.fn().mockImplementation(async () => {
        events.push('quota');
      });
      const writeBuffer = vi.fn().mockImplementation(async () => {
        events.push('write');
        return '/uploads/org/image.png';
      });
      const removeFile = vi.fn().mockResolvedValue(undefined);
      const saveFile = vi.fn().mockImplementation(async () => {
        events.push('save');
        return { id: 'image-file', path: '/uploads/org/image.png', name: 'generated-1.png' };
      });
      (service as any)._storageService = {
        getLocalAdapterForOrg: vi.fn().mockResolvedValue({ writeBuffer, removeFile }),
        assertWithinQuota,
      };
      const findBySaveAttemptKey = vi.fn().mockResolvedValue(null);
      (service as any)._fileService = { saveFile, findBySaveAttemptKey };
      return { events, assertWithinQuota, writeBuffer, removeFile, saveFile, findBySaveAttemptKey };
    }

    it('checks the quota against the image bytes before writing and records the size', async () => {
      const service = bareService();
      const { events, assertWithinQuota, writeBuffer, saveFile } = configureStorage(service);

      await expect(
        service.saveUrlToFile('org-1', `data:image/png;base64,${png.toString('base64')}`, 'generated'),
      ).resolves.toEqual({ id: 'image-file', path: '/uploads/org/image.png', name: 'generated-1.png' });

      expect(assertWithinQuota).toHaveBeenCalledWith('org-1', png.length);
      expect(writeBuffer).toHaveBeenCalledWith(png, 'image/png');
      expect(saveFile.mock.calls[0][5]).toBe(png.length);
      expect(events).toEqual(['quota', 'write', 'save']);
    });

    it('rejects an over-quota image before writing anything', async () => {
      const service = bareService();
      const { assertWithinQuota, writeBuffer, saveFile } = configureStorage(service);
      assertWithinQuota.mockRejectedValue(
        new HttpException('Hosted storage limit reached', 402),
      );

      await expect(
        service.saveUrlToFile('org-1', `data:image/png;base64,${png.toString('base64')}`, 'generated'),
      ).rejects.toThrow('Hosted storage limit reached');
      expect(writeBuffer).not.toHaveBeenCalled();
      expect(saveFile).not.toHaveBeenCalled();
    });

    it('removes the written object when the file row fails to save', async () => {
      const service = bareService();
      const { removeFile, saveFile } = configureStorage(service);
      const saveError = new Error('db down');
      saveFile.mockRejectedValue(saveError);

      await expect(
        service.saveUrlToFile('org-1', `data:image/png;base64,${png.toString('base64')}`, 'generated'),
      ).rejects.toBe(saveError);
      expect(removeFile).toHaveBeenCalledWith('/uploads/org/image.png');
    });

    it('rethrows the save error even when orphan cleanup fails', async () => {
      const service = bareService();
      const { removeFile, saveFile } = configureStorage(service);
      const saveError = new Error('db down');
      saveFile.mockRejectedValue(saveError);
      removeFile.mockRejectedValue(new Error('storage down'));
      const warn = vi.spyOn((service as any)._logger, 'warn').mockImplementation(() => {});

      await expect(
        service.saveUrlToFile('org-1', `data:image/png;base64,${png.toString('base64')}`, 'generated'),
      ).rejects.toBe(saveError);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('/uploads/org/image.png'));
    });

    it('returns a committed row instead of deleting its object after a lost save response', async () => {
      const service = bareService();
      const { removeFile, saveFile, findBySaveAttemptKey } = configureStorage(service);
      const committed = { id: 'committed-file', path: '/uploads/org/image.png', name: 'generated-1.png' };
      saveFile.mockRejectedValue(new Error('response lost'));
      findBySaveAttemptKey.mockResolvedValue(committed);

      await expect(
        service.saveUrlToFile('org-1', `data:image/png;base64,${png.toString('base64')}`, 'generated'),
      ).resolves.toEqual(committed);
      expect(removeFile).not.toHaveBeenCalled();
    });

    it('preserves the object when save reconciliation is inconclusive', async () => {
      const service = bareService();
      const { removeFile, saveFile, findBySaveAttemptKey } = configureStorage(service);
      const saveError = new Error('response lost');
      saveFile.mockRejectedValue(saveError);
      findBySaveAttemptKey.mockRejectedValue(new Error('lookup unavailable'));

      await expect(
        service.saveUrlToFile('org-1', `data:image/png;base64,${png.toString('base64')}`, 'generated'),
      ).rejects.toThrow('Stored image save outcome could not be reconciled');
      expect(removeFile).not.toHaveBeenCalled();

      await expect((service as any)._saveImageBatchToFiles('org-1', [
        { url: `data:image/png;base64,${png.toString('base64')}`, namePrefix: 'generated' },
      ], {})).resolves.toEqual(['unknown']);
    });

    it('keeps the written object when the file row is persisted', async () => {
      const service = bareService();
      const { removeFile } = configureStorage(service);

      await service.saveUrlToFile('org-1', `data:image/png;base64,${png.toString('base64')}`, 'generated');

      expect(removeFile).not.toHaveBeenCalled();
    });
  });

  describe('textToSpeechAndSave storage accounting', () => {
    const voiceoverUrl = 'https://cdn.example.com/uploads/voiceover.mp3';

    const setupTts = (bytes: Buffer) => {
      const service = bareService();
      vi.spyOn(service, 'textToSpeech').mockResolvedValue(bytes);
      const writeBuffer = vi.fn().mockResolvedValue(voiceoverUrl);
      const removeFile = vi.fn().mockResolvedValue(undefined);
      const assertWithinQuota = vi.fn().mockResolvedValue(undefined);
      const saveFile = vi.fn().mockResolvedValue({
        id: 'audio-file',
        path: voiceoverUrl,
        name: 'voiceover.mp3',
      });
      (service as any)._storageService = {
        getLocalAdapterForOrg: vi.fn().mockResolvedValue({ writeBuffer, removeFile }),
        assertWithinQuota,
      };
      (service as any)._fileService = { saveFile };
      return { service, writeBuffer, removeFile, assertWithinQuota, saveFile };
    };

    it('checks the hosted quota with the voiceover bytes before writing and records them', async () => {
      const bytes = Buffer.from('voiceover-bytes');
      const { service, writeBuffer, removeFile, assertWithinQuota, saveFile } = setupTts(bytes);

      await expect(service.textToSpeechAndSave('hello there', { orgId: 'org-1' })).resolves.toEqual({
        id: 'audio-file',
        path: voiceoverUrl,
        name: 'voiceover.mp3',
      });

      expect(assertWithinQuota).toHaveBeenCalledWith('org-1', bytes.length);
      expect(assertWithinQuota.mock.invocationCallOrder[0]).toBeLessThan(
        writeBuffer.mock.invocationCallOrder[0],
      );
      expect(writeBuffer).toHaveBeenCalledWith(bytes, 'audio/mpeg');
      // The byte count is passed so a cloud URL — which cannot be stat()-ed —
      // still lands with a non-zero fileSize.
      expect(saveFile).toHaveBeenCalledWith(
        'org-1',
        expect.stringMatching(/^voiceover-\d+\.mp3$/),
        voiceoverUrl,
        expect.stringMatching(/^voiceover-\d+\.mp3$/),
        undefined,
        bytes.length,
      );
      expect(removeFile).not.toHaveBeenCalled();
    });

    it('refuses an over-quota voiceover before writing it', async () => {
      const { service, writeBuffer, saveFile, assertWithinQuota } = setupTts(Buffer.from('bytes'));
      assertWithinQuota.mockRejectedValue(new HttpException('Hosted storage limit reached.', 402));

      await expect(service.textToSpeechAndSave('hi', { orgId: 'org-1' })).rejects.toMatchObject({
        status: 402,
      });
      expect(writeBuffer).not.toHaveBeenCalled();
      expect(saveFile).not.toHaveBeenCalled();
    });

    it('removes the written object when the file row cannot be saved', async () => {
      const { service, removeFile, saveFile } = setupTts(Buffer.from('bytes'));
      saveFile.mockRejectedValue(new Error('db down'));

      await expect(service.textToSpeechAndSave('hi', { orgId: 'org-1' })).rejects.toThrow('db down');
      expect(removeFile).toHaveBeenCalledWith(voiceoverUrl);
    });

    it('rethrows the save error even when cleanup also fails', async () => {
      const { service, removeFile, saveFile } = setupTts(Buffer.from('bytes'));
      saveFile.mockRejectedValue(new Error('db down'));
      removeFile.mockRejectedValue(new Error('unlink failed'));

      await expect(service.textToSpeechAndSave('hi', { orgId: 'org-1' })).rejects.toThrow('db down');
    });
  });

  describe('image-edit inputs arriving as data URIs (persist hop)', () => {
    const tinyPngDataUri = `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64')}`;
    const mintedUrl = 'https://uploads.example.com/uploads/org-1/2026/10/21/abc.png';
    const storageWith = (writeBuffer: ReturnType<typeof vi.fn>) => ({
      getLocalAdapterForOrg: vi.fn().mockResolvedValue({
        writeBuffer,
        removeFile: vi.fn().mockResolvedValue(undefined),
      }),
      assertWithinQuota: vi.fn().mockResolvedValue(undefined),
    });
    const persistGeneratedAsIs = (service: AiMediaService) =>
      vi.spyOn(service, 'saveUrlToFile').mockImplementation(async (_orgId, url, name) => ({
        id: 'generated-file',
        path: url,
        name,
      }));

    it('persists a data-URI input and hands the provider the minted upload URL', async () => {
      const writeBuffer = vi.fn().mockResolvedValue(mintedUrl);
      const adapter = makeAdapter('replicate', { bgRemove: true }, {
        removeBackground: vi.fn().mockResolvedValue('https://x/nobg.png'),
      });
      const { service } = setup([adapter], undefined, undefined, undefined, storageWith(writeBuffer));

      const result = await service.removeBackground(tinyPngDataUri, { orgId: 'org-1' });
      expect(result).toBe('https://x/nobg.png');
      expect(writeBuffer).toHaveBeenCalledWith(expect.any(Buffer), 'image/png');
      expect(adapter.removeBackground).toHaveBeenCalledWith(mintedUrl, expect.anything());
    });

    it('persists both image and mask for inpaint', async () => {
      const writeBuffer = vi.fn()
        .mockResolvedValueOnce('https://uploads.example.com/uploads/org-1/img.png')
        .mockResolvedValueOnce('https://uploads.example.com/uploads/org-1/mask.png');
      const adapter = makeAdapter('replicate', { inpaint: true }, {
        inpaintImage: vi.fn().mockResolvedValue('https://x/inpainted.png'),
      });
      const { service } = setup([adapter], undefined, undefined, undefined, storageWith(writeBuffer));

      await service.inpaintImage(tinyPngDataUri, tinyPngDataUri, 'fill sky', { orgId: 'org-1' });
      expect(writeBuffer).toHaveBeenCalledTimes(2);
      expect(adapter.inpaintImage).toHaveBeenCalledWith(
        'https://uploads.example.com/uploads/org-1/img.png',
        'https://uploads.example.com/uploads/org-1/mask.png',
        'fill sky',
        expect.anything(),
      );
    });

    it('persists a data-URI sourceUrl for image-to-image generation', async () => {
      const writeBuffer = vi.fn().mockResolvedValue(mintedUrl);
      const adapter = makeAdapter('replicate', { image: true });
      const defaultsResolution = {
        resolve: vi.fn().mockResolvedValue({ providerId: 'replicate', version: 'v1', model: 'flux' }),
      };
      const { service } = setup([adapter], undefined, defaultsResolution, undefined, storageWith(writeBuffer));
      const fileService = {
        saveFile: vi.fn().mockResolvedValue({ id: 'inline-source', path: mintedUrl }),
        deleteFile: vi.fn().mockResolvedValue(undefined),
      };
      (service as any)._fileService = fileService;
      persistGeneratedAsIs(service);

      await service.generateImage('make it pop', { orgId: 'org-1', sourceUrl: tinyPngDataUri });
      expect(defaultsResolution.resolve).toHaveBeenCalledWith('media', 'image-to-image', 'org-1');
      expect(writeBuffer).toHaveBeenCalledWith(expect.any(Buffer), 'image/png');
      expect(adapter.generateImage).toHaveBeenCalledWith(
        'make it pop',
        expect.objectContaining({ sourceUrl: mintedUrl }),
      );
      expect(fileService.deleteFile).toHaveBeenCalledWith('org-1', 'inline-source');
    });

    it('meters a transient edit input as a File row and removes it after the provider call', async () => {
      const writeBuffer = vi.fn().mockResolvedValue(mintedUrl);
      const adapter = makeAdapter('replicate', { bgRemove: true }, {
        removeBackground: vi.fn().mockResolvedValue('https://x/nobg.png'),
      });
      const { service } = setup([adapter], undefined, undefined, undefined, storageWith(writeBuffer));
      const fileService = {
        saveFile: vi.fn().mockResolvedValue({ id: 'inline-input-1', path: mintedUrl }),
        deleteFile: vi.fn().mockResolvedValue(undefined),
      };
      (service as any)._fileService = fileService;
      persistGeneratedAsIs(service);

      await service.removeBackground(tinyPngDataUri, { orgId: 'org-1' });

      expect(fileService.saveFile).toHaveBeenCalledWith(
        'org-1',
        expect.stringMatching(/^inline-edit-input-.*\.png$/),
        mintedUrl,
        expect.stringMatching(/^inline-edit-input-.*\.png$/),
        undefined,
        4,
        { internal: 'design-asset', source: 'media-inline-edit-input' },
      );
      expect(fileService.deleteFile).toHaveBeenCalledWith('org-1', 'inline-input-1');
    });

    it('removes the transient File row even when the provider call fails', async () => {
      const writeBuffer = vi.fn().mockResolvedValue(mintedUrl);
      const adapter = makeAdapter('replicate', { bgRemove: true }, {
        removeBackground: vi.fn().mockRejectedValue(new Error('provider down')),
      });
      const { service } = setup([adapter], undefined, undefined, undefined, storageWith(writeBuffer));
      const fileService = {
        saveFile: vi.fn().mockResolvedValue({ id: 'inline-input-2', path: mintedUrl }),
        deleteFile: vi.fn().mockResolvedValue(undefined),
      };
      (service as any)._fileService = fileService;

      await expect(service.removeBackground(tinyPngDataUri, { orgId: 'org-1' })).rejects.toThrow('provider down');

      expect(fileService.deleteFile).toHaveBeenCalledWith('org-1', 'inline-input-2');
    });

    it('removes both transient File rows after an inpaint call', async () => {
      const writeBuffer = vi.fn()
        .mockResolvedValueOnce('https://uploads.example.com/uploads/org-1/img.png')
        .mockResolvedValueOnce('https://uploads.example.com/uploads/org-1/mask.png');
      const adapter = makeAdapter('replicate', { inpaint: true }, {
        inpaintImage: vi.fn().mockResolvedValue('https://x/inpainted.png'),
      });
      const { service } = setup([adapter], undefined, undefined, undefined, storageWith(writeBuffer));
      const fileService = {
        saveFile: vi.fn()
          .mockResolvedValueOnce({ id: 'inline-image', path: 'https://uploads.example.com/uploads/org-1/img.png' })
          .mockResolvedValueOnce({ id: 'inline-mask', path: 'https://uploads.example.com/uploads/org-1/mask.png' }),
        deleteFile: vi.fn().mockResolvedValue(undefined),
      };
      (service as any)._fileService = fileService;
      persistGeneratedAsIs(service);

      await service.inpaintImage(tinyPngDataUri, tinyPngDataUri, 'fill sky', { orgId: 'org-1' });

      expect(fileService.deleteFile).toHaveBeenCalledTimes(2);
      expect(fileService.deleteFile).toHaveBeenCalledWith('org-1', 'inline-image');
      expect(fileService.deleteFile).toHaveBeenCalledWith('org-1', 'inline-mask');
    });

    it('removes the raw stored object when no File service is available', async () => {
      const writeBuffer = vi.fn().mockResolvedValue(mintedUrl);
      const removeFile = vi.fn().mockResolvedValue(undefined);
      const storage = { getLocalAdapterForOrg: vi.fn().mockResolvedValue({ writeBuffer, removeFile }) };
      const adapter = makeAdapter('replicate', { bgRemove: true }, {
        removeBackground: vi.fn().mockResolvedValue('https://x/nobg.png'),
      });
      const { service } = setup([adapter], undefined, undefined, undefined, storage);

      await service.removeBackground(tinyPngDataUri, { orgId: 'org-1' });

      expect(removeFile).toHaveBeenCalledWith(mintedUrl);
    });

    it('removes the raw stored object when the File row cannot be created', async () => {
      const writeBuffer = vi.fn().mockResolvedValue(mintedUrl);
      const removeFile = vi.fn().mockResolvedValue(undefined);
      const storage = { getLocalAdapterForOrg: vi.fn().mockResolvedValue({ writeBuffer, removeFile }) };
      const adapter = makeAdapter('replicate', { bgRemove: true }, {
        removeBackground: vi.fn().mockResolvedValue('https://x/nobg.png'),
      });
      const { service } = setup([adapter], undefined, undefined, undefined, storage);
      (service as any)._fileService = {
        saveFile: vi.fn().mockRejectedValue(new Error('quota exceeded')),
        deleteFile: vi.fn(),
      };
      persistGeneratedAsIs(service);

      const result = await service.removeBackground(tinyPngDataUri, { orgId: 'org-1' });

      expect(result).toBe('https://x/nobg.png');
      expect(removeFile).toHaveBeenCalledWith(mintedUrl);
      expect(adapter.removeBackground).toHaveBeenCalledWith(tinyPngDataUri, expect.anything());
    });

    it('never degrades image-to-image to a generic adapter or the text-only facade', async () => {
      const adapter = makeAdapter('openai', { image: true });
      const defaultsResolution = { resolve: vi.fn().mockResolvedValue(null) };
      const { service } = setup([adapter], undefined, defaultsResolution);

      await expect(service.generateImage('make it pop', {
        orgId: 'org-1',
        sourceUrl: 'https://cdn.example.test/source.png',
      })).rejects.toThrow(CapabilityNotAvailable);
      expect(adapter.generateImage).not.toHaveBeenCalled();
      expect(mockImageModel).not.toHaveBeenCalled();
    });

    it('falls back to passing the data URI through when persistence fails', async () => {
      const storage = { getLocalAdapterForOrg: vi.fn().mockRejectedValue(new Error('no storage')) };
      const adapter = makeAdapter('replicate', { bgRemove: true }, {
        removeBackground: vi.fn().mockResolvedValue('https://x/nobg.png'),
      });
      const { service } = setup([adapter], undefined, undefined, undefined, storage);

      const result = await service.removeBackground(tinyPngDataUri, { orgId: 'org-1' });
      expect(result).toBe('https://x/nobg.png');
      expect(adapter.removeBackground).toHaveBeenCalledWith(tinyPngDataUri, expect.anything());
    });

    it('never attempts persistence without an orgId (no org scope, no candidates)', async () => {
      const writeBuffer = vi.fn().mockResolvedValue(mintedUrl);
      const adapter = makeAdapter('replicate', { bgRemove: true }, {
        removeBackground: vi.fn().mockResolvedValue('https://x/nobg.png'),
      });
      const { service } = setup([adapter], undefined, undefined, undefined, storageWith(writeBuffer));

      await expect(service.removeBackground(tinyPngDataUri)).rejects.toThrow(CapabilityNotAvailable);
      expect(writeBuffer).not.toHaveBeenCalled();
    });
  });

  describe('inpaintImage', () => {
    it('throws CapabilityNotAvailable when no provider configured', async () => {
      const service = bareService();
      await expect(service.inpaintImage('img.png', 'mask.png', 'fill')).rejects.toThrow(CapabilityNotAvailable);
    });

    it('uses an inpaint-capable adapter', async () => {
      const adapter = makeAdapter('replicate', { inpaint: true }, {
        inpaintImage: vi.fn().mockResolvedValue('https://x/inpainted.png'),
      });
      const { service } = setup([adapter]);

      const result = await service.inpaintImage('img.png', 'mask.png', 'fill sky', { orgId: 'org-1' });
      expect(result).toBe('https://x/inpainted.png');
      expect(adapter.inpaintImage).toHaveBeenCalledWith('img.png', 'mask.png', 'fill sky', {
        credentials: { apiKey: 'replicate-key' },
      });
    });

    it('merges operation-specific inpaint input with saved model settings', async () => {
      const adapter = makeAdapter('replicate', { inpaint: true }, {
        inpaintImage: vi.fn().mockResolvedValue('https://x/inpainted.png'),
      });
      const defaultsResolution = {
        resolve: vi.fn().mockResolvedValue({
          providerId: 'replicate',
          version: 'v1',
          model: 'stability-ai/stable-diffusion-inpainting',
          settings: { guidance_scale: 7, negative_prompt: 'saved default' },
        }),
      };
      const { service } = setup([adapter], undefined, defaultsResolution);

      await service.inpaintImage('img.png', 'mask.png', 'fill sky', {
        orgId: 'org-1',
        input: { negative_prompt: 'foreground subject' },
      });

      expect(adapter.inpaintImage).toHaveBeenCalledWith('img.png', 'mask.png', 'fill sky', {
        credentials: { apiKey: 'replicate-key' },
        model: 'stability-ai/stable-diffusion-inpainting',
        input: { guidance_scale: 7, negative_prompt: 'foreground subject' },
      });
    });

    it('applies an operation-specific model only to its named provider', async () => {
      const adapter = makeAdapter('replicate', { inpaint: true }, {
        inpaintImage: vi.fn().mockResolvedValue('https://x/inpainted.png'),
      });
      const { service } = setup([adapter]);

      await service.inpaintImage('img.png', 'mask.png', 'fill sky', {
        orgId: 'org-1',
        modelByProvider: {
          replicate: 'black-forest-labs/flux-fill-pro',
          other: 'other-provider-model',
        },
      });

      expect(adapter.inpaintImage).toHaveBeenCalledWith('img.png', 'mask.png', 'fill sky', {
        credentials: { apiKey: 'replicate-key' },
        model: 'black-forest-labs/flux-fill-pro',
      });
    });

    it('propagates the typed upstream error when a configured provider fails (→ 502, not 409)', async () => {
      const upstream = new ProviderUpstreamError(
        { domain: 'media', providerId: 'replicate', providerName: 'Replicate', operation: 'inpaint' },
        'unavailable',
        'upstream 503',
        503,
      );
      const adapter = makeAdapter('replicate', { inpaint: true }, {
        inpaintImage: vi.fn().mockRejectedValue(upstream),
      });
      const { service } = setup([adapter]);

      await expect(service.inpaintImage('img.png', 'mask.png', 'fill', { orgId: 'org-1' })).rejects.toBe(upstream);
    });
  });

  describe('magicGrab', () => {
    it('uses expanded background-only masked inpainting and cleans all temporary artifacts', async () => {
      const service = bareService();
      const generate = vi.spyOn(service, 'generateImage');
      vi.spyOn(service as any, '_prepareMagicGrabMask').mockResolvedValue('/expanded-mask.png');
      const inpaint = vi.spyOn(service, 'inpaintImage').mockResolvedValue('/uploads/org/generated-background.png');
      const composite = vi.spyOn(service as any, '_compositeMagicGrab')
        .mockResolvedValue('data:image/png;base64,Y29tcG9zaXRlZA==');
      const save = vi.spyOn(service, 'saveUrlToFile')
        .mockResolvedValue({ id: 'background-file', path: '/uploads/org/background.png', name: 'magic-grab-background-1.png' });
      const fileService = {
        getFileByPath: vi.fn().mockImplementation((_orgId, url) => Promise.resolve({
          id: url === '/expanded-mask.png'
            ? 'expanded-mask-file'
            : url === '/uploads/org/generated-background.png'
              ? 'generated-background-file'
              : 'mask-file',
          path: url,
          metadata: { internal: 'design-asset' },
        })),
        deleteFile: vi.fn().mockResolvedValue(undefined),
      };
      (service as any)._fileService = fileService;

      const result = await service.magicGrab('/original.png', '/cutout.png', '/mask.png', { orgId: 'org-1' });

      expect(generate).not.toHaveBeenCalled();
      expect(inpaint).toHaveBeenCalledWith(
        '/original.png',
        '/expanded-mask.png',
        expect.stringContaining('Do not create a replacement subject'),
        {
          orgId: 'org-1',
          internal: 'design-asset',
          storeArtifact: false,
          persistJobArtifact: false,
          modelByProvider: { replicate: 'bria/eraser' },
          input: { negative_prompt: expect.stringContaining('chair') },
        },
      );
      expect(composite).toHaveBeenCalledWith('/original.png', '/uploads/org/generated-background.png', '/expanded-mask.png', 'org-1');
      expect(save).toHaveBeenCalledOnce();
      expect(save).toHaveBeenCalledWith(
        'org-1',
        'data:image/png;base64,Y29tcG9zaXRlZA==',
        'magic-grab-background',
        { internal: 'design-asset' },
      );
      expect(result).toEqual({
        background: { url: '/uploads/org/background.png', fileId: 'background-file' },
      });
      expect(fileService.deleteFile).toHaveBeenCalledWith('org-1', 'mask-file');
      expect(fileService.deleteFile).toHaveBeenCalledWith('org-1', 'expanded-mask-file');
      expect(fileService.deleteFile).toHaveBeenCalledWith('org-1', 'generated-background-file');
    });

    it('expands the reconstruction mask beyond the subject edge', async () => {
      const sharp = (await import('sharp')).default;
      const pixels = Buffer.alloc(9 * 9 * 4);
      for (let index = 0; index < pixels.length; index += 4) pixels[index + 3] = 255;
      const center = (4 * 9 + 4) * 4;
      pixels[center] = 255;
      pixels[center + 1] = 255;
      pixels[center + 2] = 255;
      const mask = await sharp(pixels, { raw: { width: 9, height: 9, channels: 4 } }).png().toBuffer();
      const service = bareService();
      const save = vi.spyOn(service, 'saveUrlToFile').mockResolvedValue({
        id: 'expanded-mask-file',
        path: '/uploads/org/expanded-mask.png',
        name: 'magic-grab-reconstruction-mask-1.png',
      });

      const result = await (service as any)._prepareMagicGrabMask(
        `data:image/png;base64,${mask.toString('base64')}`,
        'org-1'
      );

      expect(result).toBe('/uploads/org/expanded-mask.png');
      expect(save).toHaveBeenCalledOnce();
      const savedUrl = save.mock.calls[0][1];
      const expanded = Buffer.from(savedUrl.split(',')[1], 'base64');
      const expandedPixels = await sharp(expanded).ensureAlpha().raw().toBuffer();
      expect([...expandedPixels.slice(center, center + 3)]).toEqual([255, 255, 255]);
      const neighbor = (4 * 9 + 5) * 4;
      expect([...expandedPixels.slice(neighbor, neighbor + 3)]).toEqual([255, 255, 255]);
      const corner = 0;
      expect([...expandedPixels.slice(corner, corner + 3)]).toEqual([0, 0, 0]);
      expect(save.mock.calls[0][2]).toBe('magic-grab-reconstruction-mask');
      expect(save.mock.calls[0][3]).toEqual({ internal: 'design-asset' });
    });

    it('persists the reconstructed empty background without the original chair or changes to unrelated pixels', async () => {
      const sharp = (await import('sharp')).default;
      const originalPixels = Buffer.from([
        30, 90, 180, 255,
        240, 220, 190, 255,
      ]);
      const generatedPixels = Buffer.from([
        200, 180, 150, 255,
        1, 2, 3, 255,
      ]);
      const encode = (data: Buffer) => sharp(data, {
        raw: { width: 2, height: 1, channels: 4 },
      }).png().toBuffer();
      const dataUri = (data: Buffer) => `data:image/png;base64,${data.toString('base64')}`;
      const [original, generated, mask] = await Promise.all([
        encode(originalPixels),
        encode(generatedPixels),
        encode(Buffer.from([255, 255, 255, 255, 0, 0, 0, 255])),
      ]);
      const service = bareService();
      vi.spyOn(service as any, '_prepareMagicGrabMask').mockResolvedValue(dataUri(mask));
      vi.spyOn(service, 'inpaintImage').mockResolvedValue(dataUri(generated));
      const save = vi.spyOn(service, 'saveUrlToFile').mockResolvedValue({
        id: 'background-file',
        path: '/uploads/org/background.png',
        name: 'magic-grab-background-1.png',
      });

      await service.magicGrab(dataUri(original), '/cutout.png', dataUri(mask), { orgId: 'org-1' });

      const savedUrl = save.mock.calls[0][1];
      const composited = Buffer.from(savedUrl.split(',')[1], 'base64');
      const pixels = await sharp(composited).ensureAlpha().raw().toBuffer();
      expect([...pixels]).toEqual([...generatedPixels.slice(0, 4), ...originalPixels.slice(4, 8)]);
      expect([...pixels.slice(0, 4)]).not.toEqual([...originalPixels.slice(0, 4)]);
    });

    it('propagates masked inpainting failures without unmasked generation and still cleans the mask', async () => {
      const service = bareService();
      const upstream = new Error('masked provider failed');
      const generate = vi.spyOn(service, 'generateImage');
      vi.spyOn(service as any, '_prepareMagicGrabMask').mockResolvedValue('/expanded-mask.png');
      vi.spyOn(service, 'inpaintImage').mockRejectedValue(upstream);
      const fileService = {
        getFileByPath: vi.fn().mockImplementation((_orgId, url) => Promise.resolve({
          id: `${url}-file`,
          path: url,
          metadata: { internal: 'design-asset' },
        })),
        deleteFile: vi.fn().mockResolvedValue(undefined),
      };
      (service as any)._fileService = fileService;

      await expect(service.magicGrab('/original.png', '/cutout.png', '/mask.png', { orgId: 'org-1' }))
        .rejects.toBe(upstream);

      expect(generate).not.toHaveBeenCalled();
      expect(fileService.deleteFile).toHaveBeenCalledWith('org-1', '/mask.png-file');
      expect(fileService.deleteFile).toHaveBeenCalledWith('org-1', '/expanded-mask.png-file');
    });

    it('never deletes an ordinary user file supplied as the source mask', async () => {
      const service = bareService();
      const upstream = new Error('mask preparation failed');
      vi.spyOn(service as any, '_prepareMagicGrabMask').mockRejectedValue(upstream);
      const fileService = {
        getFileByPath: vi.fn().mockResolvedValue({
          id: 'user-mask-file',
          path: '/user-mask.png',
          metadata: { source: 'upload' },
        }),
        deleteFile: vi.fn().mockResolvedValue(undefined),
      };
      (service as any)._fileService = fileService;

      await expect(service.magicGrab('/original.png', '/cutout.png', '/user-mask.png', { orgId: 'org-1' }))
        .rejects.toBe(upstream);

      expect(fileService.getFileByPath).toHaveBeenCalledWith('org-1', '/user-mask.png');
      expect(fileService.deleteFile).not.toHaveBeenCalled();
    });

    it('leaves a requester-targeted notice when the paid background cannot be saved', async () => {
      const service = bareService();
      vi.spyOn(service as any, '_prepareMagicGrabMask').mockResolvedValue('/expanded-mask.png');
      vi.spyOn(service, 'inpaintImage').mockResolvedValue('https://x/background.png');
      vi.spyOn(service as any, '_compositeMagicGrab')
        .mockResolvedValue('data:image/png;base64,Y29tcG9zaXRlZA==');
      const saveError = new Error('storage down');
      vi.spyOn(service, 'saveUrlToFile').mockRejectedValue(saveError);
      const notify = vi.fn().mockResolvedValue(undefined);
      (service as any)._notificationService = { notifyMagicGrabBackgroundNotSaved: notify };

      await expect(service.magicGrab('/original.png', '/cutout.png', '/mask.png', {
        orgId: 'org-1',
        userId: 'user-1',
      })).rejects.toBe(saveError);

      expect(notify).toHaveBeenCalledWith('org-1', 'user-1', 'save-failed');
    });

    it('records a storage-quota reason when the background save is refused by the quota', async () => {
      const service = bareService();
      vi.spyOn(service as any, '_prepareMagicGrabMask').mockResolvedValue('/expanded-mask.png');
      vi.spyOn(service, 'inpaintImage').mockResolvedValue('https://x/background.png');
      vi.spyOn(service as any, '_compositeMagicGrab')
        .mockResolvedValue('data:image/png;base64,Y29tcG9zaXRlZA==');
      const saveError = new HttpException('Hosted storage limit reached.', 402);
      vi.spyOn(service, 'saveUrlToFile').mockRejectedValue(saveError);
      const notify = vi.fn().mockResolvedValue(undefined);
      (service as any)._notificationService = { notifyMagicGrabBackgroundNotSaved: notify };

      await expect(service.magicGrab('/original.png', '/cutout.png', '/mask.png', {
        orgId: 'org-1',
        userId: 'user-1',
      })).rejects.toBe(saveError);

      expect(notify).toHaveBeenCalledWith('org-1', 'user-1', 'storage-quota');
    });

    it('still surfaces the save error when the loss notice itself fails', async () => {
      const service = bareService();
      vi.spyOn(service as any, '_prepareMagicGrabMask').mockResolvedValue('/expanded-mask.png');
      vi.spyOn(service, 'inpaintImage').mockResolvedValue('https://x/background.png');
      vi.spyOn(service as any, '_compositeMagicGrab')
        .mockResolvedValue('data:image/png;base64,Y29tcG9zaXRlZA==');
      const saveError = new Error('storage down');
      vi.spyOn(service, 'saveUrlToFile').mockRejectedValue(saveError);
      (service as any)._notificationService = {
        notifyMagicGrabBackgroundNotSaved: vi.fn().mockRejectedValue(new Error('notifications down')),
      };

      await expect(service.magicGrab('/original.png', '/cutout.png', '/mask.png', {
        orgId: 'org-1',
        userId: 'user-1',
      })).rejects.toBe(saveError);
    });

    it('records no loss notice when the mask cannot be prepared before billing', async () => {
      const service = bareService();
      vi.spyOn(service as any, '_prepareMagicGrabMask')
        .mockRejectedValue(new HttpException('Hosted storage limit reached.', 402));
      const notify = vi.fn().mockResolvedValue(undefined);
      (service as any)._notificationService = { notifyMagicGrabBackgroundNotSaved: notify };

      await expect(service.magicGrab('/original.png', '/cutout.png', '/mask.png', {
        orgId: 'org-1',
        userId: 'user-1',
      })).rejects.toThrow('Hosted storage limit reached.');

      expect(notify).not.toHaveBeenCalled();
    });

    it('records no loss notice when the paid inpaint itself fails', async () => {
      const service = bareService();
      vi.spyOn(service as any, '_prepareMagicGrabMask').mockResolvedValue('/expanded-mask.png');
      vi.spyOn(service, 'inpaintImage').mockRejectedValue(new Error('provider down'));
      const notify = vi.fn().mockResolvedValue(undefined);
      (service as any)._notificationService = { notifyMagicGrabBackgroundNotSaved: notify };

      await expect(service.magicGrab('/original.png', '/cutout.png', '/mask.png', {
        orgId: 'org-1',
        userId: 'user-1',
      })).rejects.toThrow('provider down');

      expect(notify).not.toHaveBeenCalled();
    });

    it('leaves a requester-targeted notice when composition fails after the paid inpaint', async () => {
      const service = bareService();
      vi.spyOn(service as any, '_prepareMagicGrabMask').mockResolvedValue('/expanded-mask.png');
      const inpaint = vi.spyOn(service, 'inpaintImage').mockResolvedValue('https://x/background.png');
      const compositeError = new Error('composite failed');
      vi.spyOn(service as any, '_compositeMagicGrab').mockRejectedValue(compositeError);
      const save = vi.spyOn(service, 'saveUrlToFile');
      const notify = vi.fn().mockResolvedValue(undefined);
      (service as any)._notificationService = { notifyMagicGrabBackgroundNotSaved: notify };

      await expect(service.magicGrab('/original.png', '/cutout.png', '/mask.png', {
        orgId: 'org-1',
        userId: 'user-1',
      })).rejects.toBe(compositeError);

      expect(inpaint).toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
      expect(notify).toHaveBeenCalledWith('org-1', 'user-1', 'save-failed');
    });

    it('still surfaces the composition error when the loss notice itself fails', async () => {
      const service = bareService();
      vi.spyOn(service as any, '_prepareMagicGrabMask').mockResolvedValue('/expanded-mask.png');
      vi.spyOn(service, 'inpaintImage').mockResolvedValue('https://x/background.png');
      const compositeError = new Error('composite failed');
      vi.spyOn(service as any, '_compositeMagicGrab').mockRejectedValue(compositeError);
      (service as any)._notificationService = {
        notifyMagicGrabBackgroundNotSaved: vi.fn().mockRejectedValue(new Error('notifications down')),
      };

      await expect(service.magicGrab('/original.png', '/cutout.png', '/mask.png', {
        orgId: 'org-1',
        userId: 'user-1',
      })).rejects.toBe(compositeError);
    });

    it('cleans up only internal Magic Grab background files owned by the org', async () => {
      const service = bareService();
      const fileService = {
        getFileById: vi.fn()
          .mockResolvedValueOnce({
            id: 'background-file',
            name: 'magic-grab-background-1.png',
            metadata: { internal: 'design-asset' },
          })
          .mockResolvedValueOnce({ id: 'other-file', name: 'user-photo.png', metadata: {} })
          .mockResolvedValueOnce({
            id: 'legacy-file',
            name: 'magic-grab-background-legacy.png',
            metadata: {},
          })
          .mockResolvedValueOnce({
            id: 'preview-file',
            name: 'magic-grab-background-preview.png',
            metadata: { internal: 'design-preview' },
          })
          .mockResolvedValueOnce(null),
        deleteFile: vi.fn().mockResolvedValue(undefined),
      };
      (service as any)._fileService = fileService;

      await service.cleanupMagicGrab('background-file', 'org-1');
      await service.cleanupMagicGrab('other-file', 'org-1');
      await service.cleanupMagicGrab('legacy-file', 'org-1');
      await service.cleanupMagicGrab('preview-file', 'org-1');
      await service.cleanupMagicGrab('missing-file', 'org-1');

      expect(fileService.getFileById).toHaveBeenCalledTimes(5);
      expect(fileService.getFileById).toHaveBeenNthCalledWith(1, 'org-1', 'background-file');
      expect(fileService.deleteFile).toHaveBeenCalledOnce();
      expect(fileService.deleteFile).toHaveBeenCalledWith('org-1', 'background-file');
    });
  });

  describe('outpaint cleanup', () => {
    it('deletes only org-owned internal expansion assets', async () => {
      const service = bareService();
      const fileService = {
        getFileById: vi.fn()
          .mockResolvedValueOnce({ id: 'expansion-file', metadata: { internal: 'design-asset' } })
          .mockResolvedValueOnce({ id: 'preview-file', metadata: { internal: 'design-preview' } })
          .mockResolvedValueOnce({ id: 'user-file', metadata: {} })
          .mockResolvedValueOnce(null),
        deleteFile: vi.fn().mockResolvedValue(undefined),
      };
      (service as any)._fileService = fileService;

      await service.cleanupOutpaint('expansion-file', 'org-1');
      await service.cleanupOutpaint('preview-file', 'org-1');
      await service.cleanupOutpaint('user-file', 'org-1');
      await service.cleanupOutpaint('missing-file', 'org-1');

      expect(fileService.getFileById).toHaveBeenCalledTimes(4);
      expect(fileService.getFileById).toHaveBeenNthCalledWith(1, 'org-1', 'expansion-file');
      expect(fileService.deleteFile).toHaveBeenCalledOnce();
      expect(fileService.deleteFile).toHaveBeenCalledWith('org-1', 'expansion-file');
    });
  });

  describe('outpaintPage', () => {
    it('uses background-only Flux Fill inpainting and appends custom guidance', async () => {
      const service = bareService();
      const inpaint = vi.spyOn(service, 'inpaintImage').mockResolvedValue('https://x/expanded-page.png');
      const generate = vi.spyOn(service, 'generateImage');

      await expect(service.outpaintPage('/page.png', '/mask.png', ' more burgundy gradient ', { orgId: 'org-1' }))
        .resolves.toBe('https://x/expanded-page.png');

      expect(inpaint).toHaveBeenCalledWith(
        '/page.png',
        '/mask.png',
        expect.stringMatching(/^Extend only the existing background[\s\S]*Additional guidance for the new background only: more burgundy gradient$/),
        {
          orgId: 'org-1',
          storeArtifact: false,
          persistJobArtifact: false,
          modelByProvider: { replicate: 'black-forest-labs/flux-fill-pro' },
          input: { prompt_upsampling: false },
        },
      );
      const prompt = inpaint.mock.calls[0][2];
      expect(prompt).toContain('do not add text, letters, logos, watermarks');
      expect(generate).not.toHaveBeenCalled();
    });

    it('propagates masked provider failures without an unmasked fallback', async () => {
      const service = bareService();
      const upstream = new Error('masked expansion failed');
      vi.spyOn(service, 'inpaintImage').mockRejectedValue(upstream);
      const generate = vi.spyOn(service, 'generateImage');

      await expect(service.outpaintPage('/page.png', '/mask.png', undefined, { orgId: 'org-1' }))
        .rejects.toBe(upstream);
      expect(generate).not.toHaveBeenCalled();
    });
  });

  describe('outpaintImage', () => {
    it('throws CapabilityNotAvailable when no provider configured', async () => {
      const service = bareService();
      await expect(service.outpaintImage('img.png', 'zoom-2x')).rejects.toThrow(CapabilityNotAvailable);
      await expect(service.outpaintImage('img.png', 'zoom-2x', undefined, { orgId: 'org-1' })).rejects.toThrow(
        'Image expansion is not available',
      );
    });

    it('uses an outpaint-capable adapter and forwards mode/prompt', async () => {
      const adapter = makeAdapter('replicate', { outpaint: true }, {
        outpaintImage: vi.fn().mockResolvedValue('https://x/expanded.png'),
      });
      const { service } = setup([adapter]);

      const result = await service.outpaintImage('img.png', 'left', 'more ocean', { orgId: 'org-1' });
      expect(result).toBe('https://x/expanded.png');
      expect(adapter.outpaintImage).toHaveBeenCalledWith('img.png', 'left', 'more ocean', {
        credentials: { apiKey: 'replicate-key' },
      });
    });

    it('propagates the typed upstream error when a configured provider fails (→ 502, not 409)', async () => {
      const upstream = new ProviderUpstreamError(
        { domain: 'media', providerId: 'replicate', providerName: 'Replicate', operation: 'outpaint' },
        'unavailable',
        'upstream 503',
        503,
      );
      const adapter = makeAdapter('replicate', { outpaint: true }, {
        outpaintImage: vi.fn().mockRejectedValue(upstream),
      });
      const { service } = setup([adapter]);

      await expect(service.outpaintImage('img.png', 'make-square', undefined, { orgId: 'org-1' })).rejects.toBe(upstream);
    });

    it('propagates a plain adapter failure too (configured-but-failed is never 409)', async () => {
      const adapter = makeAdapter('replicate', { outpaint: true }, {
        outpaintImage: vi.fn().mockRejectedValue(new Error('boom')),
      });
      const { service } = setup([adapter]);

      await expect(service.outpaintImage('img.png', 'top', undefined, { orgId: 'org-1' })).rejects.toThrow('boom');
      await expect(service.outpaintImage('img.png', 'top', undefined, { orgId: 'org-1' })).rejects.not.toThrow(
        CapabilityNotAvailable,
      );
    });

    it('skips providers that resolved for the operation but lack outpaintImage', async () => {
      const capable = makeAdapter('replicate', { outpaint: true }, {
        outpaintImage: vi.fn().mockResolvedValue('https://x/expanded.png'),
      });
      // Capability flag on, method missing — defensive guard parity with inpaint.
      const noMethod = makeAdapter('other', { outpaint: true });
      const { service } = setup([noMethod, capable]);

      const result = await service.outpaintImage('img.png', 'zoom-1.5x', undefined, { orgId: 'org-1' });
      expect(result).toBe('https://x/expanded.png');
    });
  });

  // ── Audio (music) candidate filtering ──

  describe('generateAudio TTS exclusion', () => {
    it('never routes a music prompt to a TTS-only adapter (audio:true + tts:true)', async () => {
      // openai sorts before replicate in the candidate list — without the
      // exclusion it would swallow the music prompt as speech.
      const ttsOnly = makeAdapter('openai', { audio: true, tts: true });
      const music = makeAdapter('replicate', { audio: true, tts: false });
      const { service } = setup([ttsOnly, music]);

      await service.generateAudio('epic orchestral score', { orgId: 'org-1' });

      expect(ttsOnly.generateAudio).not.toHaveBeenCalled();
      expect(music.generateAudio).toHaveBeenCalled();
    });

    it('is CapabilityNotAvailable when every audio provider is TTS-only', async () => {
      const ttsOnly = makeAdapter('elevenlabs', { audio: true, tts: true });
      const { service } = setup([ttsOnly]);

      await expect(service.generateAudio('a jingle', { orgId: 'org-1' })).rejects.toThrow(
        CapabilityNotAvailable,
      );
      expect(ttsOnly.generateAudio).not.toHaveBeenCalled();
    });
  });

  // ── Tool status: slideshow gating ──

  describe('getToolStatus image-slide gating', () => {
    const slideDefaults = (overrides: Record<string, unknown> = {}) => ({
      resolve: vi.fn().mockImplementation(async (domain: string, category: string) => {
        const key = `${domain}/${category}`;
        if (key in overrides) return overrides[key];
        return null;
      }),
    });
    const slideDefault = {
      providerId: 'replicate',
      version: 'v1',
      model: 'black-forest-labs/flux-1.1-pro',
      source: 'org',
    };
    const reasoningDefault = { providerId: 'openai', version: 'v1', model: 'gpt-4.1', source: 'auto' };
    // The TTS leg of the slideshow gate follows the tts OPERATION availability
    // (the same capability-driven resolution as POST /media/text-to-speech), so
    // the fixture needs a TTS-capable adapter, not a 'media/text-to-speech'
    // defaults-catalog row.
    const ttsAdapter = () =>
      makeAdapter('openai', { tts: true }, {
        textToSpeech: vi.fn().mockResolvedValue(Buffer.from('audio')),
      });

    it('marks image-slide available when frames, TTS and reasoning all resolve', async () => {
      const adapter = makeAdapter('replicate', { image: true });
      const defaultsResolution = slideDefaults({
        'media/image-slide': slideDefault,
        'ai/high-reasoning': reasoningDefault,
      });
      const { service } = setup([adapter, ttsAdapter()], undefined, defaultsResolution);

      const status = await service.getToolStatus('org-1');

      expect(status.tools['image-slide'].available).toBe(true);
    });

    it('marks image-slide unavailable and names the missing text-to-speech provider', async () => {
      const adapter = makeAdapter('replicate', { image: true });
      const defaultsResolution = slideDefaults({
        'media/image-slide': slideDefault,
        'ai/high-reasoning': reasoningDefault,
      });
      // No TTS-capable adapter enabled → the tts operation is unavailable even
      // though the image and reasoning defaults resolve.
      const { service } = setup([adapter], undefined, defaultsResolution);

      const status = await service.getToolStatus('org-1');

      expect(status.tools['image-slide'].available).toBe(false);
      expect(status.tools['image-slide'].reason).toContain('text-to-speech');
    });

    it('marks image-slide unavailable and names the missing high-reasoning default', async () => {
      const adapter = makeAdapter('replicate', { image: true });
      const defaultsResolution = slideDefaults({
        'media/image-slide': slideDefault,
      });
      const { service } = setup([adapter, ttsAdapter()], undefined, defaultsResolution);

      const status = await service.getToolStatus('org-1');

      expect(status.tools['image-slide'].available).toBe(false);
      expect(status.tools['image-slide'].reason).toContain('high-reasoning');
    });
  });

  // ── Image edits: provider-reachable URLs ──

  describe('image-edit URL resolution', () => {
    let uploadDir: string;
    let previousUploadDirectory: string | undefined;
    let previousFrontendUrl: string | undefined;

    beforeEach(() => {
      previousUploadDirectory = process.env.UPLOAD_DIRECTORY;
      previousFrontendUrl = process.env.FRONTEND_URL;
      uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edit-uploads-'));
      process.env.UPLOAD_DIRECTORY = uploadDir;
      process.env.FRONTEND_URL = 'http://localhost:4200';
      // A 1x1 PNG so the type sniffer has something real to read.
      fs.writeFileSync(
        path.join(uploadDir, 'photo.png'),
        Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
          'base64',
        ),
      );
    });

    afterEach(() => {
      if (previousUploadDirectory === undefined) delete process.env.UPLOAD_DIRECTORY;
      else process.env.UPLOAD_DIRECTORY = previousUploadDirectory;
      if (previousFrontendUrl === undefined) delete process.env.FRONTEND_URL;
      else process.env.FRONTEND_URL = previousFrontendUrl;
    });

    it('inlines a local upload as a data URI before calling the bg-remove provider', async () => {
      // Replicate downloads the image from ITS infrastructure — a
      // localhost/uploads URL is unreachable and failed 100% of the time.
      const adapter = makeAdapter('replicate', { bgRemove: true }, {
        removeBackground: vi.fn().mockResolvedValue('https://x/nobg.png'),
      });
      const { service } = setup([adapter]);

      await service.removeBackground('http://localhost:4200/uploads/photo.png', { orgId: 'org-1' });

      const passed = (adapter.removeBackground as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(passed.startsWith('data:image/png;base64,')).toBe(true);
      expect(passed).not.toContain('localhost');
    });

    it('inlines local image AND mask for inpaint', async () => {
      const adapter = makeAdapter('replicate', { inpaint: true }, {
        inpaintImage: vi.fn().mockResolvedValue('https://x/inpainted.png'),
      });
      const { service } = setup([adapter]);

      await service.inpaintImage(
        'http://localhost:4200/uploads/photo.png',
        'http://localhost:4200/uploads/photo.png',
        'fill sky',
        { orgId: 'org-1' },
      );

      const calls = (adapter.inpaintImage as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(calls[0].startsWith('data:image/png;base64,')).toBe(true);
      expect(calls[1].startsWith('data:image/png;base64,')).toBe(true);
    });

    it('passes a remote URL through unchanged', async () => {
      const adapter = makeAdapter('replicate', { outpaint: true }, {
        outpaintImage: vi.fn().mockResolvedValue('https://x/expanded.png'),
      });
      const { service } = setup([adapter]);

      await service.outpaintImage('https://cdn.example.com/photo.png', 'zoom-2x', undefined, { orgId: 'org-1' });

      expect((adapter.outpaintImage as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe(
        'https://cdn.example.com/photo.png',
      );
    });

    it('rejects a local upload it cannot read instead of handing the provider a dead URL', async () => {
      const adapter = makeAdapter('replicate', { bgRemove: true }, {
        removeBackground: vi.fn().mockResolvedValue('https://x/nobg.png'),
      });
      const { service } = setup([adapter]);

      await expect(
        service.removeBackground('http://localhost:4200/uploads/missing.png', { orgId: 'org-1' }),
      ).rejects.toThrow('could not be read');
      expect(adapter.removeBackground).not.toHaveBeenCalled();
    });
  });

  // ── Focal point ──

  describe('detectFocalPoint', () => {
    it('returns clamped coordinates from the vision default model', async () => {
      mockGenerateTextWithModel.mockResolvedValueOnce('{"x":1.5,"y":-0.2}');
      const defaultsResolution = {
        resolve: vi.fn().mockResolvedValue({
          providerId: 'openai',
          version: 'v1',
          model: 'gpt-4o',
          source: 'auto',
        }),
      };
      const { service } = setup([], [], defaultsResolution);

      const result = await service.detectFocalPoint('https://cdn.example.com/photo.jpg', { orgId: 'org-1' });

      expect(result).toEqual({ x: 1, y: 0, source: 'provider' });
      expect(defaultsResolution.resolve).toHaveBeenCalledWith('ai', 'vision', 'org-1');
      expect(mockGenerateTextWithModel).toHaveBeenCalledWith(
        'org-1',
        'openai',
        'v1',
        'gpt-4o',
        expect.objectContaining({ imageUrl: 'https://cdn.example.com/photo.jpg' }),
      );
    });

    it('falls back to center when no vision default is configured', async () => {
      const defaultsResolution = { resolve: vi.fn().mockResolvedValue(null) };
      const { service } = setup([], [], defaultsResolution);

      const result = await service.detectFocalPoint('https://cdn.example.com/photo.jpg', { orgId: 'org-1' });

      expect(result).toEqual({ x: 0.5, y: 0.5, source: 'fallback' });
      expect(mockGenerateTextWithModel).not.toHaveBeenCalled();
    });

    // Round 8 C1: the vision provider downloads the image from ITS OWN
    // infrastructure, so a URL on this instance's storage host is unreachable —
    // every lookup failed with "Error while downloading
    // http://localhost:4200/uploads/…". The vision critic already inlined those
    // as data URIs; the detector did not, and now shares the helper.
    describe('local upload resolution', () => {
      let uploadDir: string;
      let previousUploadDirectory: string | undefined;
      let previousFrontendUrl: string | undefined;

      const visionDefaults = () => ({
        resolve: vi.fn().mockResolvedValue({
          providerId: 'openai',
          version: 'v1',
          model: 'gpt-4o',
          source: 'auto',
        }),
      });

      beforeEach(() => {
        previousUploadDirectory = process.env.UPLOAD_DIRECTORY;
        previousFrontendUrl = process.env.FRONTEND_URL;
        uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'focal-uploads-'));
        process.env.UPLOAD_DIRECTORY = uploadDir;
        process.env.FRONTEND_URL = 'http://localhost:4200';
      });

      const restoreEnv = () => {
        if (previousUploadDirectory === undefined) delete process.env.UPLOAD_DIRECTORY;
        else process.env.UPLOAD_DIRECTORY = previousUploadDirectory;
        if (previousFrontendUrl === undefined) delete process.env.FRONTEND_URL;
        else process.env.FRONTEND_URL = previousFrontendUrl;
      };

      it('inlines a local upload as a data URI instead of a localhost URL', async () => {
        // A 1x1 PNG so the type sniffer has something real to read.
        fs.writeFileSync(
          path.join(uploadDir, 'photo.png'),
          Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
            'base64',
          ),
        );
        mockGenerateTextWithModel.mockResolvedValueOnce('{"x":0.3,"y":0.7}');
        const { service } = setup([], [], visionDefaults());

        const result = await service.detectFocalPoint(
          'http://localhost:4200/uploads/photo.png',
          { orgId: 'org-1' },
        );

        expect(result).toEqual({ x: 0.3, y: 0.7, source: 'provider' });
        const passed = mockGenerateTextWithModel.mock.calls.at(-1)![4].imageUrl;
        expect(passed.startsWith('data:image/png;base64,')).toBe(true);
        expect(passed).not.toContain('localhost');
        restoreEnv();
      });

      it('passes a remote URL through unchanged', async () => {
        mockGenerateTextWithModel.mockResolvedValueOnce('{"x":0.5,"y":0.5}');
        const { service } = setup([], [], visionDefaults());

        await service.detectFocalPoint('https://cdn.example.com/photo.jpg', {
          orgId: 'org-1',
        });

        expect(mockGenerateTextWithModel.mock.calls.at(-1)![4].imageUrl).toBe(
          'https://cdn.example.com/photo.jpg',
        );
        restoreEnv();
      });

      it('returns the centred fallback for a local upload it cannot read', async () => {
        // No file written — the provider could never have fetched it either.
        const { service } = setup([], [], visionDefaults());

        const result = await service.detectFocalPoint(
          'http://localhost:4200/uploads/missing.png',
          { orgId: 'org-1' },
        );

        expect(result).toEqual({ x: 0.5, y: 0.5, source: 'fallback' });
        expect(mockGenerateTextWithModel).not.toHaveBeenCalled();
        restoreEnv();
      });

      it('refuses a traversal attempt out of the upload root', async () => {
        const { service } = setup([], [], visionDefaults());

        const result = await service.detectFocalPoint(
          'http://localhost:4200/uploads/..%2F..%2Fetc%2Fpasswd',
          { orgId: 'org-1' },
        );

        expect(result).toEqual({ x: 0.5, y: 0.5, source: 'fallback' });
        expect(mockGenerateTextWithModel).not.toHaveBeenCalled();
        restoreEnv();
      });
    });
  });

  // ── 4F summary ──

  describe('getMediaProviderSummary (4F)', () => {
    it('returns one entry per media operation, all unavailable without an org', async () => {
      const service = bareService();
      const summary = await service.getMediaProviderSummary();

      expect(summary.map((e) => e.operation)).toEqual([
        'image',
        'video',
        'audio',
        'avatar',
        'tts',
        'stt',
        'upscale',
        'bg-remove',
        'inpaint',
        'outpaint',
        'focal-point',
        'slide',
        'caption',
        'video-bg',
        'video-upscale',
      ]);
      expect(summary.every((e) => e.available === false)).toBe(true);
      expect(summary.every((e) => e.providers.length === 0)).toBe(true);
    });

    it('marks operations available per adapter capability and never leaks credentials', async () => {
      const adapter = makeAdapter('replicate', { image: true, upscale: true });
      const { service, orgSettings } = setup([adapter]);
      orgSettings.getEnabledProviders.mockResolvedValue([
        {
          identifier: 'replicate',
          storageProviderId: null,
          storageRootFolderId: null,
          extraConfig: { c2paAvailable: true },
        },
      ]);

      const summary = await service.getMediaProviderSummary('org-1');
      const image = summary.find((e) => e.operation === 'image')!;
      const video = summary.find((e) => e.operation === 'video')!;

      expect(image.available).toBe(true);
      expect(image.providers).toEqual([{ id: 'replicate', enabled: true, c2paAvailable: true }]);
      expect(video.available).toBe(false);

      const serialized = JSON.stringify(summary);
      expect(serialized).not.toContain('credentials');
      expect(serialized).not.toContain('replicate-key');
    });

    it('honours extraConfig.operations gating in the summary', async () => {
      const adapter = makeAdapter('replicate', { image: true, upscale: true });
      const { service, orgSettings } = setup([adapter]);
      orgSettings.getEnabledProviders.mockResolvedValue([
        {
          identifier: 'replicate',
          storageProviderId: null,
          storageRootFolderId: null,
          extraConfig: { operations: ['upscale'] },
        },
      ]);

      const summary = await service.getMediaProviderSummary('org-1');
      expect(summary.find((e) => e.operation === 'image')!.available).toBe(false);
      expect(summary.find((e) => e.operation === 'upscale')!.available).toBe(true);
    });
  });

  describe('listGenerationProviders', () => {
    it('excludes avatar-only HeyGen from ordinary video and retains it for avatar generation', async () => {
      const heygen = makeAdapter('heygen', { avatar: true });
      const { service } = setup([heygen]);

      const video = await service.listGenerationProviders('org-1', 'video');
      const avatar = await service.listGenerationProviders('org-1', 'avatar');

      expect(video.providers).toEqual([]);
      expect(avatar.providers).toEqual([{ identifier: 'heygen', name: 'heygen' }]);
    });

    it('filters candidates by operation capability (a video-only provider is not listed for image)', async () => {
      const openai = makeAdapter('openai', { image: true });
      const runway = makeAdapter('runway', { video: true });
      const { service } = setup([openai, runway]);

      const imageList = await service.listGenerationProviders('org-1', 'image');
      const videoList = await service.listGenerationProviders('org-1', 'video');

      expect(imageList.providers.map((p) => p.identifier)).toEqual(['openai']);
      expect(videoList.providers.map((p) => p.identifier)).toEqual(['runway']);
    });

    it('maps each candidate to identifier + display name and leaks nothing else', async () => {
      const openai = makeAdapter('openai', { image: true }, { name: 'OpenAI' });
      const { service } = setup([openai]);

      const result = await service.listGenerationProviders('org-1', 'image');

      expect(result.providers).toEqual([{ identifier: 'openai', name: 'OpenAI' }]);
      expect(JSON.stringify(result)).not.toContain('openai-key');
    });

    it('excludes providers that are not enabled for the org', async () => {
      const openai = makeAdapter('openai', { image: true });
      const disabled = makeAdapter('replicate', { image: true });
      // Only openai comes back from getEnabledProviders — replicate's row is off.
      const { service } = setup([openai, disabled], ['openai']);

      const result = await service.listGenerationProviders('org-1', 'image');

      expect(result.providers.map((p) => p.identifier)).toEqual(['openai']);
    });

    it('excludes enabled providers whose credentials resolve empty', async () => {
      const openai = makeAdapter('openai', { image: true });
      const replicate = makeAdapter('replicate', { image: true });
      const { service, orgSettings } = setup([openai, replicate]);
      orgSettings.getConfigForProvider.mockImplementation(async (_orgId: string, id: string) => ({
        credentials: id === 'replicate' ? {} : { apiKey: `${id}-key` },
        storageProviderId: null,
        storageRootFolderId: null,
      }));

      const result = await service.listGenerationProviders('org-1', 'image');

      expect(result.providers.map((p) => p.identifier)).toEqual(['openai']);
    });

    it('honours extraConfig.operations gating', async () => {
      const replicate = makeAdapter('replicate', { image: true, upscale: true });
      const { service, orgSettings } = setup([replicate]);
      orgSettings.getEnabledProviders.mockResolvedValue([
        {
          identifier: 'replicate',
          storageProviderId: null,
          storageRootFolderId: null,
          extraConfig: { operations: ['upscale'] },
        },
      ]);

      const result = await service.listGenerationProviders('org-1', 'image');

      expect(result.providers).toEqual([]);
    });

    it('never lists a TTS-flagged adapter for the audio (music) operation', async () => {
      const speechHub = makeAdapter('openai', { audio: true, tts: true });
      const music = makeAdapter('suno', { audio: true, tts: false });
      const { service } = setup([speechHub, music]);

      const result = await service.listGenerationProviders('org-1', 'audio');

      expect(result.providers.map((p) => p.identifier)).toEqual(['suno']);
    });

    it('returns the org resolved default (providerId + model) for the operation category', async () => {
      const openai = makeAdapter('openai', { image: true });
      const defaultsResolution = {
        resolve: vi.fn().mockResolvedValue({
          providerId: 'openai',
          version: 'v1',
          model: 'gpt-image-1',
          source: 'org',
        }),
      };
      const { service } = setup([openai], undefined, defaultsResolution);

      const result = await service.listGenerationProviders('org-1', 'image');

      expect(result.default).toEqual({ providerId: 'openai', model: 'gpt-image-1' });
      // image with no sourceUrl resolves the text-to-image category.
      expect(defaultsResolution.resolve).toHaveBeenCalledWith('media', 'text-to-image', 'org-1');
    });

    it('maps a model-less resolved default to model: null', async () => {
      const openai = makeAdapter('openai', { tts: true });
      const defaultsResolution = {
        resolve: vi.fn().mockResolvedValue({ providerId: 'openai', version: 'v1', source: 'auto' }),
      };
      const { service } = setup([openai], undefined, defaultsResolution);

      const result = await service.listGenerationProviders('org-1', 'tts');

      expect(result.default).toEqual({ providerId: 'openai', model: null });
      expect(defaultsResolution.resolve).toHaveBeenCalledWith('media', 'text-to-speech', 'org-1');
    });

    it('returns default: null when nothing is configured', async () => {
      const openai = makeAdapter('openai', { image: true });
      const defaultsResolution = { resolve: vi.fn().mockResolvedValue(null) };
      const { service } = setup([openai], undefined, defaultsResolution);

      const result = await service.listGenerationProviders('org-1', 'image');

      expect(result.default).toBeNull();
      expect(result.providers.map((p) => p.identifier)).toEqual(['openai']);
    });
  });

  describe('invalidateProviderCache', () => {
    it('clears the lazy infra singletons without throwing', () => {
      const service = bareService();
      expect(() => service.invalidateProviderCache()).not.toThrow();
    });
  });

  describe('untracked async path (no lifecycle service wired)', () => {
    it('submits and returns the raw provider job id', async () => {
      const adapter = makeAdapter('luma', { video: true });
      const map = new Map([[adapter.identifier, adapter]]);
      const orgSettings = {
        getEnabledProviders: vi.fn().mockResolvedValue([
          { identifier: 'luma', storageProviderId: null, storageRootFolderId: null, extraConfig: {} },
        ]),
        getConfigForProvider: vi.fn().mockResolvedValue({
          credentials: { apiKey: 'k' },
          storageProviderId: null,
          storageRootFolderId: null,
        }),
      };
      const service = new AiMediaService(
        new (AiSettingsService as never)(),
        new (AIModelProvider as never)(),
        new (AiSettingsManager as never)(),
        { resolveMedia: (id: string) => map.get(id) } as never,
        undefined as never,
        orgSettings as never,
        // no lifecycle
      );

      const result = await service.generateVideo('a sunset', { orgId: 'org-1' });
      expect(result).toBe('luma-job-1');
      expect(mockCreateMediaJob).toHaveBeenCalledWith(
        expect.objectContaining({ provider: 'luma', operation: 'video' }),
      );
    });

    it('throws CapabilityNotAvailable when org media settings are unavailable (audio path)', async () => {
      const adapter = makeAdapter('fal', { audio: true }, {
        generateAudio: vi.fn().mockRejectedValue(new Error('down')),
      });
      const map = new Map([[adapter.identifier, adapter]]);
      const orgSettings = {
        getEnabledProviders: vi.fn().mockResolvedValue([
          { identifier: 'fal', storageProviderId: null, storageRootFolderId: null, extraConfig: {} },
        ]),
        getConfigForProvider: vi.fn().mockResolvedValue({
          credentials: { apiKey: 'k' },
          storageProviderId: null,
          storageRootFolderId: null,
        }),
      };
      // Note: orgSettings is passed as _defaultsResolution here; _orgMediaProviderSettings
      // stays undefined, so resolution returns no candidates before any adapter is called.
      const service = new AiMediaService(
        new (AiSettingsService as never)(),
        new (AIModelProvider as never)(),
        new (AiSettingsManager as never)(),
        { resolveMedia: (id: string) => map.get(id) } as never,
        orgSettings as never,
      );

      await expect(service.generateAudio('a jingle', { orgId: 'org-1' })).rejects.toThrow(
        CapabilityNotAvailable,
      );
    });

    it('tolerates a failing org-settings lookup (resolution returns empty)', async () => {
      const orgSettings = {
        getEnabledProviders: vi.fn().mockRejectedValue(new Error('db down')),
        getConfigForProvider: vi.fn(),
      };
      const service = new AiMediaService(
        new (AiSettingsService as never)(),
        new (AIModelProvider as never)(),
        new (AiSettingsManager as never)(),
        { resolveMedia: () => undefined } as never,
        orgSettings as never,
      );
      const result = await service.generateImage('a cat', { orgId: 'org-1' });
      expect(result).toBe('https://cdn.example.com/image.png');
    });
  });

  describe('media budget admission reservations (KAN-2724)', () => {
    it('leases the operation cost for every media operation', async () => {
      const adapter = makeAdapter('openai', { image: true });
      const { service } = setup([adapter]);
      mockCheckBudget.mockResolvedValue({ allowed: true, reservationId: 'lease-1' });

      for (const [operation, costUsd] of Object.entries(OPERATION_COST_USD)) {
        mockCheckBudget.mockClear();
        await (service as any)._assertMediaBudget('org-1', 'openai', operation);
        expect(mockCheckBudget).toHaveBeenCalledWith('media', 'org-1', 'openai', {
          reservationUsd: costUsd,
        });
      }
    });

    it('admits parallel media calls whose combined leases fit under the cap', async () => {
      // With 0.10 USD of headroom the old 1 USD default let the first call lease
      // all headroom and rejected the second. Two 0.04 USD image calls fit.
      const cap = 0.1;
      const buffer = 0.001;
      const activeLeases = new Map<string, number>();
      let reserved = 0;
      let sequence = 0;
      const budget = {
        checkBudget: vi.fn(async (_scope: string, _orgId: string, _provider: string, options?: { reservationUsd?: number }) => {
          if (reserved >= cap - buffer) {
            return { allowed: false, reason: 'org_budget_exceeded' };
          }
          // Mirror _admitWithReservation: lease at most the remaining headroom.
          const leaseUsd = Math.min(options?.reservationUsd ?? 1, cap - reserved);
          const reservationId = `lease-${++sequence}`;
          activeLeases.set(reservationId, leaseUsd);
          reserved += leaseUsd;
          return { allowed: true, reservationId };
        }),
        recordSpend: vi.fn(async (data: { reservationId?: string }) => {
          const leaseUsd = data.reservationId ? activeLeases.get(data.reservationId) : undefined;
          if (leaseUsd !== undefined) {
            reserved -= leaseUsd;
            activeLeases.delete(data.reservationId!);
          }
        }),
        releaseReservation: vi.fn(async (reservationId?: string) => {
          const leaseUsd = reservationId ? activeLeases.get(reservationId) : undefined;
          if (leaseUsd !== undefined) {
            reserved -= leaseUsd;
            activeLeases.delete(reservationId!);
          }
        }),
      };
      const adapter = makeAdapter('openai', { image: true });
      const { service } = setup([adapter], undefined, undefined, budget as any);

      const results = await Promise.all([
        service.generateImage('a cat', { orgId: 'org-1' }),
        service.generateImage('a dog', { orgId: 'org-1' }),
      ]);

      expect(results).toEqual([
        'https://provider.example.com/openai.png',
        'https://provider.example.com/openai.png',
      ]);
      expect(adapter.generateImage).toHaveBeenCalledTimes(2);
      expect(budget.checkBudget).toHaveBeenCalledTimes(2);
      for (const call of budget.checkBudget.mock.calls) {
        expect(call[3]).toEqual({ reservationUsd: OPERATION_COST_USD.image });
      }
    });
  });

  describe('media spend recording failures (KAN-2396)', () => {
    it('retries a transient spend-log failure on an accepted image run', async () => {
      const adapter = makeAdapter('openai', { image: true });
      const { service } = setup([adapter]);
      mockCheckBudget.mockResolvedValue({ allowed: true, reservationId: 'lease-img' });
      mockRecordSpend
        .mockRejectedValueOnce(new Error('ledger connection reset'))
        .mockResolvedValueOnce(undefined);

      const result = await service.generateImage('a cat', { orgId: 'org-1' });

      expect(result).toBe('https://provider.example.com/openai.png');
      expect(mockRecordSpend).toHaveBeenCalledTimes(2);
      const ids = mockRecordSpend.mock.calls.map(([arg]) => arg.id);
      expect(ids[0]).toEqual(expect.stringMatching(/^media-charge-/));
      expect(new Set(ids).size).toBe(1);
      expect(mockReleaseReservation).toHaveBeenCalledWith('lease-img');
    });

    it('reuses one charge id across retries after a post-commit spend failure', async () => {
      const adapter = makeAdapter('openai', { image: true });
      const { service } = setup([adapter]);
      mockCheckBudget.mockResolvedValue({ allowed: true, reservationId: 'lease-post-commit' });
      const committedIds = new Set<string>();
      mockRecordSpend.mockImplementation(async (data: { id?: string }) => {
        // Model AISpendLog: a missing id would get a fresh cuid per insert,
        // while a repeated explicit id hits the primary key (P2002).
        const key = data.id ?? `auto-${committedIds.size}`;
        if (!committedIds.has(key)) {
          committedIds.add(key);
          throw new Error('ledger post-commit failure');
        }
        throw Object.assign(new Error('duplicate charge id'), { code: 'P2002' });
      });

      const result = await service.generateImage('a cat', { orgId: 'org-1' });

      expect(result).toBe('https://provider.example.com/openai.png');
      expect(committedIds.size).toBe(1);
      expect(mockRecordSpend).toHaveBeenCalledTimes(2);
      const ids = mockRecordSpend.mock.calls.map(([arg]) => arg.id);
      expect(ids[0]).toEqual(expect.stringMatching(/^media-charge-/));
      expect(ids[1]).toBe(ids[0]);
      expect(mockReleaseReservation).toHaveBeenCalledWith('lease-post-commit');
    });

    it('keeps the reservation lease when an accepted image run cannot record spend', async () => {
      const adapter = makeAdapter('openai', { image: true });
      const { service } = setup([adapter]);
      mockCheckBudget.mockResolvedValue({ allowed: true, reservationId: 'lease-img-fail' });
      mockRecordSpend
        .mockRejectedValueOnce(new Error('ledger down'))
        .mockRejectedValueOnce(new Error('ledger down'))
        .mockRejectedValueOnce(new Error('ledger down'));

      const result = await service.generateImage('a cat', { orgId: 'org-1' });

      expect(result).toBe('https://provider.example.com/openai.png');
      expect(mockRecordSpend).toHaveBeenCalledTimes(3);
      const ids = mockRecordSpend.mock.calls.map(([arg]) => arg.id);
      expect(ids[0]).toEqual(expect.stringMatching(/^media-charge-/));
      expect(new Set(ids).size).toBe(1);
      expect(mockReleaseReservation).not.toHaveBeenCalled();
      expect(mockCreateMediaJob.mock.calls[0][0].costUsd).toBeUndefined();
    });

    it('keeps the reservation lease when an accepted async video run cannot record spend', async () => {
      const adapter = makeAdapter('luma', { video: true });
      const { service, lifecycle } = setup([adapter]);
      mockCheckBudget.mockResolvedValue({ allowed: true, reservationId: 'lease-video-fail' });
      mockRecordSpend
        .mockRejectedValueOnce(new Error('ledger down'))
        .mockRejectedValueOnce(new Error('ledger down'))
        .mockRejectedValueOnce(new Error('ledger down'));

      const result = await service.generateVideo('a sunset', { orgId: 'org-1' });

      expect(result).toBe('tracked-job-1');
      expect(mockRecordSpend).toHaveBeenCalledTimes(3);
      expect(lifecycle.attachProviderJob).toHaveBeenCalledWith('tracked-job-1', 'luma-job-1', 'org-1');
      expect(mockUpdateMediaJob).not.toHaveBeenCalled();
      expect(mockReleaseReservation).not.toHaveBeenCalled();
    });

    it('keeps the reservation lease when an accepted TTS run cannot record spend', async () => {
      const adapter = makeAdapter('elevenlabs', { tts: true }, {
        textToSpeech: vi.fn().mockResolvedValue(Buffer.from('audio-bytes')),
      });
      const { service } = setup([adapter]);
      mockCheckBudget.mockResolvedValue({ allowed: true, reservationId: 'lease-tts-fail' });
      mockRecordSpend
        .mockRejectedValueOnce(new Error('ledger down'))
        .mockRejectedValueOnce(new Error('ledger down'))
        .mockRejectedValueOnce(new Error('ledger down'));

      const result = await service.textToSpeech('hello', { orgId: 'org-1' });

      expect(result.toString()).toBe('audio-bytes');
      expect(mockRecordSpend).toHaveBeenCalledTimes(3);
      expect(mockReleaseReservation).not.toHaveBeenCalled();
      expect(mockCreateMediaJob.mock.calls[0][0].costUsd).toBeUndefined();
    });

    it('keeps the reservation lease when an accepted STT run cannot record spend', async () => {
      const adapter = makeAdapter('openai', { stt: true }, {
        speechToText: vi.fn().mockResolvedValue('hello world'),
      });
      const { service } = setup([adapter]);
      mockCheckBudget.mockResolvedValue({ allowed: true, reservationId: 'lease-stt-fail' });
      mockRecordSpend
        .mockRejectedValueOnce(new Error('ledger down'))
        .mockRejectedValueOnce(new Error('ledger down'))
        .mockRejectedValueOnce(new Error('ledger down'));

      const result = await service.speechToText(Buffer.from('audio'), { orgId: 'org-1' });

      expect(result).toBe('hello world');
      expect(mockRecordSpend).toHaveBeenCalledTimes(3);
      expect(mockReleaseReservation).not.toHaveBeenCalled();
    });

    it('keeps the reservation lease when an accepted image edit cannot record spend', async () => {
      const adapter = makeAdapter('replicate', { upscale: true }, {
        upscaleImage: vi.fn().mockResolvedValue('https://x/upscaled.png'),
      });
      const { service } = setup([adapter]);
      mockCheckBudget.mockResolvedValue({ allowed: true, reservationId: 'lease-edit-fail' });
      mockRecordSpend
        .mockRejectedValueOnce(new Error('ledger down'))
        .mockRejectedValueOnce(new Error('ledger down'))
        .mockRejectedValueOnce(new Error('ledger down'));

      const result = await service.upscaleImage('https://x/low.png', { orgId: 'org-1' });

      expect(result).toBe('https://x/upscaled.png');
      expect(mockRecordSpend).toHaveBeenCalledTimes(3);
      expect(mockReleaseReservation).not.toHaveBeenCalled();
    });
  });
});
