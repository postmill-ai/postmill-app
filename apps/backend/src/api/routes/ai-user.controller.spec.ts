import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BadRequestException, HttpException, HttpStatus } from '@nestjs/common';
import { EXCEPTION_FILTERS_METADATA } from '@nestjs/common/constants';
import { ProviderUpstreamError } from '@postmill-ai/provider-kernel';

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/ai-settings/ai-settings.service', () => ({
  AiSettingsService: class {
    private _summaryCalls = 0;
    getSpendSummary = vi.fn().mockImplementation((_orgId?: string, since?: Date) => {
      this._summaryCalls += 1;
      if (!since) return Promise.resolve([{ _sum: { costUsd: 5 }, scope: 'generator' }]);
      return Promise.resolve([
        { _sum: { costUsd: this._summaryCalls === 2 ? 2 : 0.5 }, scope: 'generator' },
      ]);
    });
    getUsageSummary = vi.fn().mockResolvedValue({
      byScope: [{ _sum: { costUsd: 5 }, scope: 'generator' }],
      totalSpendUsd: 5,
      monthlySpendUsd: 2,
      dailySpendUsd: 0.5,
      budget: {
        monthlyCap: 10,
        dailyCap: 1,
        remainingMonthly: 8,
        remainingDaily: 0.5,
      },
    });
    upsertBrandProfile = vi.fn().mockImplementation((orgId: string, data: any) => ({ organizationId: orgId, ...data }));
    getBrandProfile = vi.fn().mockResolvedValue({ instructions: 'Be professional', language: 'en' });
    getPromptTemplates = vi.fn().mockResolvedValue([]);
    upsertPromptTemplate = vi.fn().mockResolvedValue({});
    deletePromptTemplate = vi.fn().mockResolvedValue({});
    getPromptLibraryItems = vi.fn().mockResolvedValue([]);
    createPromptLibraryItem = vi.fn().mockResolvedValue({});
    deletePromptLibraryItem = vi.fn().mockResolvedValue({});
  },
}));

vi.mock('@postmill-ai/nestjs-libraries/ai/ai-settings.manager', () => ({
  AiSettingsManager: class {
    getSettings = vi.fn().mockResolvedValue({ budgetSettings: { monthlyCap: 10, dailyCap: 1 } });
  },
}));

vi.mock('@postmill-ai/nestjs-libraries/ai/governance/media.service', () => ({
  AiMediaService: class {
    generateImage = vi.fn().mockResolvedValue('https://cdn/image.png');
    generateImageResult = vi.fn().mockResolvedValue({
      image: 'https://cdn/image.png',
      storedFile: { id: 'file-1', path: 'https://cdn/image.png', name: 'image.png' },
    });
    hasHostedStorageHeadroom = vi.fn().mockResolvedValue(true);
    upscaleImageResult = vi.fn().mockResolvedValue({
      url: 'https://cdn/upscaled.png',
      storedFile: { id: 'file-1', path: 'https://cdn/upscaled.png', name: 'upscaled.png' },
    });
    removeBackgroundResult = vi.fn().mockResolvedValue({
      url: 'https://cdn/nobg.png',
      storedFile: { id: 'file-1', path: 'https://cdn/nobg.png', name: 'nobg.png' },
    });
    inpaintImageResult = vi.fn().mockResolvedValue({
      url: 'https://cdn/inpainted.png',
      storedFile: { id: 'file-1', path: 'https://cdn/inpainted.png', name: 'inpainted.png' },
    });
    // Video is async: the service returns a media-job id, not a playable URL.
    generateVideo = vi.fn().mockResolvedValue('job-video-123');
    upscaleImage = vi.fn().mockResolvedValue('https://cdn/upscaled.png');
    removeBackground = vi.fn().mockResolvedValue('https://cdn/nobg.png');
    inpaintImage = vi.fn().mockResolvedValue('https://cdn/inpainted.png');
    textToSpeech = vi.fn().mockResolvedValue(Buffer.from('audio-bytes'));
    speechToText = vi.fn().mockResolvedValue('transcribed text');
    getMediaProviderSummary = vi.fn().mockResolvedValue([
      { operation: 'image', available: true, providers: [{ id: 'replicate', enabled: true, c2paAvailable: true }] },
      { operation: 'tts', available: false, providers: [] },
    ]);
  },
}));

vi.mock('@postmill-ai/nestjs-libraries/ai/governance/rag.service', () => ({
  RagService: class {
    search = vi.fn().mockRejectedValue(new Error('not wired'));
    searchBrandMemory = vi.fn().mockResolvedValue([]);
    indexTopPerformingPosts = vi.fn().mockResolvedValue({ indexed: 3 });
  },
}));

vi.mock('@postmill-ai/nestjs-libraries/ai/ai-model.provider', () => ({
  AIModelProvider: class {
    generateText = vi.fn().mockResolvedValue('Suggested reply from AI');
    generateObject = vi.fn().mockImplementation((_scope: string, _prompt: string, schema: any) => {
      if (schema?.shape?.variants) return { variants: [{ tone: 'casual', content: 'Variant 1' }] };
      if (schema?.shape?.translations) return { translations: [{ locale: 'fr', text: 'Bonjour' }] };
      return { platforms: [{ platform: 'twitter', content: 'Test tweet' }] };
    });
  },
}));

vi.mock('@postmill-ai/nestjs-libraries/ai/governance/guardrail.service', () => ({
  GuardrailService: class { },
}));

vi.mock('@postmill-ai/nestjs-libraries/ai/governance/budget.service', () => ({
  BudgetService: class { },
}));

vi.mock('@postmill-ai/nestjs-libraries/analytics/analytics.service', () => ({
  AnalyticsService: class {
    getBestTimeAnalyticsContext = vi.fn().mockResolvedValue({
      integrations: [{ id: 'int-1', name: 'Twitter', providerIdentifier: 'x', picture: null }],
      posts: [{ id: 'p-1', publishDate: new Date('2024-06-01T09:00:00Z'), integrationId: 'int-1', lastViews: 100, lastLikes: 10, lastComments: 3 }],
      snapshots: [{ id: 's-1', organizationId: 'org-1', integrationId: 'int-1', metric: 'likes', value: 5, date: new Date('2024-06-01') }],
    });
  },
}));

import { AiUserController } from './ai-user.controller';
import { AiSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/ai-settings/ai-settings.service';
import { AiSettingsManager } from '@postmill-ai/nestjs-libraries/ai/ai-settings.manager';
import { AiMediaService } from '@postmill-ai/nestjs-libraries/ai/governance/media.service';
import { RagService } from '@postmill-ai/nestjs-libraries/ai/governance/rag.service';
import { AIModelProvider } from '@postmill-ai/nestjs-libraries/ai/ai-model.provider';
import { GuardrailService } from '@postmill-ai/nestjs-libraries/ai/governance/guardrail.service';
import { BudgetService } from '@postmill-ai/nestjs-libraries/ai/governance/budget.service';
import { AnalyticsService } from '@postmill-ai/nestjs-libraries/analytics/analytics.service';
import { CapabilityNotAvailable, AiConfigurationError, BudgetExceeded, GuardrailViolation } from '@postmill-ai/nestjs-libraries/ai/governance/errors';
import { AiDefaultsService, DefaultNotConfiguredError } from '@postmill-ai/nestjs-libraries/ai/defaults/ai-defaults.service';
import { MediaCapabilityFilter } from './media-capability.filter';

const AI_NOT_CONFIGURED_MESSAGE =
  'AI is not configured for this organization. Go to Settings → AI to configure a provider.';

const mockOrg = { id: 'org-1', name: 'Test Org' } as any;
const mockUser = { id: 'user-1', email: 'u@test.com' } as any;

describe('AiUserController', () => {
  let controller: AiUserController;
  let aiSettings: AiSettingsService;
  let settingsManager: AiSettingsManager;
  let mediaService: AiMediaService;
  let ragService: RagService;
  let aiModelProvider: AIModelProvider;
  let aiDefaults: AiDefaultsService;
  let permissionsService: any;
  let rolesService: any;

  beforeEach(() => {
    vi.clearAllMocks();
    aiSettings = new (AiSettingsService as any)();
    settingsManager = new (AiSettingsManager as any)();
    mediaService = new (AiMediaService as any)();
    ragService = new (RagService as any)();
    aiModelProvider = new (AIModelProvider as any)();
    aiDefaults = { altText: vi.fn().mockResolvedValue({ altText: 'A cat' }) } as any;
    permissionsService = {
      check: vi.fn().mockResolvedValue({ can: vi.fn().mockReturnValue(true) }),
    };
    rolesService = {
      getEffectivePermissions: vi.fn().mockResolvedValue({ permissions: ['media:create'] }),
    };
    controller = new AiUserController(
      aiSettings as any,
      settingsManager as any,
      mediaService as any,
      ragService as any,
      aiModelProvider as any,
      {} as GuardrailService,
      {} as BudgetService,
      new (AnalyticsService as any)(),
      aiDefaults as any,
      permissionsService,
      rolesService,
    );
  });

  describe('getUsage', () => {
    it('returns the usage summary from the service', async () => {
      const result = await controller.getUsage(mockOrg);
      expect(result).toEqual({
        byScope: [{ _sum: { costUsd: 5 }, scope: 'generator' }],
        totalSpendUsd: 5,
        monthlySpendUsd: 2,
        dailySpendUsd: 0.5,
        budget: {
          monthlyCap: 10,
          dailyCap: 1,
          remainingMonthly: 8,
          remainingDaily: 0.5,
        },
      });
      expect(aiSettings.getUsageSummary).toHaveBeenCalledWith(mockOrg.id);
    });
  });

  describe('getMediaProviders (4F)', () => {
    it('returns the credential-free media provider summary', async () => {
      const result = await controller.getMediaProviders(mockOrg);
      expect(mediaService.getMediaProviderSummary).toHaveBeenCalledTimes(1);
      expect(mediaService.getMediaProviderSummary).toHaveBeenCalledWith(mockOrg.id);
      expect(result).toEqual([
        { operation: 'image', available: true, providers: [{ id: 'replicate', enabled: true, c2paAvailable: true }] },
        { operation: 'tts', available: false, providers: [] },
      ]);
      expect(JSON.stringify(result)).not.toContain('credentials');
    });
  });

  describe('brand-profile', () => {
    it('upserts brand profile', async () => {
      const result = await controller.upsertBrandProfile(mockOrg, { instructions: 'Be funny' });
      expect(result.organizationId).toBe('org-1');
      expect(result.instructions).toBe('Be funny');
    });

    it('gets brand profile', async () => {
      const result: any = await controller.getBrandProfile(mockOrg);
      expect(result.instructions).toBe('Be professional');
    });
  });

  describe('prompt-templates', () => {
    it('lists templates', async () => {
      const result = await controller.getPromptTemplates(mockOrg);
      expect(Array.isArray(result)).toBe(true);
    });

    it('upserts a template', async () => {
      const result = await controller.upsertPromptTemplate(mockOrg, { key: 'utility.generatePosts', content: 'Write in French' });
      expect(result).toBeDefined();
    });
  });

  describe('prompt-library', () => {
    it('lists library items', async () => {
      const result = await controller.getPromptLibrary(mockOrg);
      expect(Array.isArray(result)).toBe(true);
    });
  });

  describe('comment-reply', () => {
    it('returns a drafted reply', async () => {
      const result = await controller.draftCommentReply(mockOrg, { commentId: 'c-1', postContent: 'Great post!' });
      expect(result).toHaveProperty('suggestion');
    });

    it('passes the inbox brand through so the draft uses that brand voice', async () => {
      await controller.draftCommentReply(mockOrg, {
        commentId: 'c-1',
        postContent: 'Great post!',
        brandId: 'brand-1',
      });

      expect(aiModelProvider.generateText).toHaveBeenCalledWith(
        'agent',
        expect.stringContaining('Great post!'),
        expect.objectContaining({ orgId: 'org-1', brandId: 'brand-1' })
      );
    });

    it('separates original post and parent comment context in the prompt', async () => {
      await controller.draftCommentReply(mockOrg, {
        commentId: 'c-1',
        postContent: 'Original post',
        commentContent: 'Question about the post',
      });

      expect(aiModelProvider.generateText).toHaveBeenCalledWith(
        'agent',
        expect.stringMatching(/Original post content:[\s\S]*"Original post"[\s\S]*Comment to reply to:[\s\S]*"Question about the post"/),
        expect.any(Object),
      );
    });
  });

  describe('best-time', () => {
    it('returns suggestion with analytics data', async () => {
      const result: any = await controller.bestTimeToPost(mockOrg);
      expect(result).toHaveProperty('suggestion');
      expect(result.hasAnalyticsData).toBe(true);
    });
  });

  describe('repurpose', () => {
    it('returns repurposed content for platforms', async () => {
      const result: any = await controller.repurposeContent(mockOrg, { content: 'Hello world', platforms: ['twitter', 'linkedin'] });
      expect(result).toHaveProperty('platforms');
      expect(Array.isArray(result.platforms)).toBe(true);
    });
  });

  describe('translate', () => {
    it('returns translated content', async () => {
      const result: any = await controller.translateContent(mockOrg, { content: 'Hello', locales: ['fr', 'es'] });
      expect(result).toHaveProperty('translations');
      expect(Array.isArray(result.translations)).toBe(true);
    });
  });

  describe('variants', () => {
    it('returns content variants with tones', async () => {
      const result: any = await controller.generateVariants(mockOrg, { content: 'Buy now', count: 2 });
      expect(result).toHaveProperty('variants');
      expect(Array.isArray(result.variants)).toBe(true);
    });
  });

  describe('media job', () => {
    it('image → generateImage returns url', async () => {
      const result: any = await controller.createMediaJob(mockOrg, mockUser, {
        operation: 'image',
        prompt: 'a cat',
        size: '1024x1024',
      });
      expect(result).toEqual({ url: 'https://cdn/image.png', fileId: 'file-1' });
      expect(mediaService.generateImageResult).toHaveBeenCalledWith('a cat', {
        size: '1024x1024',
        orgId: 'org-1',
        userId: 'user-1',
        storeArtifact: true, persistJobArtifact: true,
      });
      expect(mediaService.hasHostedStorageHeadroom).toHaveBeenCalledWith('org-1');
    });

    it('video → generateVideo returns jobId', async () => {
      const result: any = await controller.createMediaJob(mockOrg, mockUser, {
        operation: 'video',
        prompt: 'a dog running',
      });
      expect(result).toEqual({ jobId: 'job-video-123' });
      expect(mediaService.generateVideo).toHaveBeenCalledWith('a dog running', {
        orgId: 'org-1',
        userId: 'user-1',
      });
    });

    it('upscale → upscaleImage returns url', async () => {
      const result: any = await controller.createMediaJob(mockOrg, mockUser, {
        operation: 'upscale',
        imageUrl: 'https://cdn/in.png',
      });
      expect(result).toEqual({ url: 'https://cdn/upscaled.png', fileId: 'file-1' });
      expect(mediaService.upscaleImageResult).toHaveBeenCalledWith('https://cdn/in.png', {
        orgId: 'org-1',
        userId: 'user-1',
        storeArtifact: true, persistJobArtifact: true,
      });
      expect(mediaService.hasHostedStorageHeadroom).toHaveBeenCalledWith('org-1');
    });

    it('bg-remove → removeBackground returns url', async () => {
      const result: any = await controller.createMediaJob(mockOrg, mockUser, {
        operation: 'bg-remove',
        imageUrl: 'https://cdn/in.png',
      });
      expect(result).toEqual({ url: 'https://cdn/nobg.png', fileId: 'file-1' });
      expect(mediaService.removeBackgroundResult).toHaveBeenCalledWith('https://cdn/in.png', {
        orgId: 'org-1',
        userId: 'user-1',
        storeArtifact: true, persistJobArtifact: true,
      });
      expect(mediaService.hasHostedStorageHeadroom).toHaveBeenCalledWith('org-1');
    });

    it('bg-remove keeps the provider URL without a file id when storage is full', async () => {
      (mediaService.hasHostedStorageHeadroom as any).mockResolvedValue(false);
      (mediaService.removeBackgroundResult as any).mockResolvedValue({ url: 'https://cdn/nobg.png' });

      const result: any = await controller.createMediaJob(mockOrg, mockUser, {
        operation: 'bg-remove',
        imageUrl: 'https://cdn/in.png',
      });

      expect(result).toEqual({ url: 'https://cdn/nobg.png' });
      expect(mediaService.removeBackgroundResult).toHaveBeenCalledWith('https://cdn/in.png', {
        orgId: 'org-1',
        userId: 'user-1',
        storeArtifact: false, persistJobArtifact: false,
      });
    });

    it('bg-remove skips only the visible save when the member lacks media:create', async () => {
      rolesService.getEffectivePermissions.mockResolvedValue({ permissions: ['posts:update'] });
      (mediaService.removeBackgroundResult as any).mockResolvedValue({ url: 'https://cdn/nobg.png' });

      const result: any = await controller.createMediaJob(mockOrg, mockUser, {
        operation: 'bg-remove',
        imageUrl: 'https://cdn/in.png',
      });

      expect(result).toEqual({ url: 'https://cdn/nobg.png' });
      expect(mediaService.removeBackgroundResult).toHaveBeenCalledWith('https://cdn/in.png', {
        orgId: 'org-1',
        userId: 'user-1',
        storeArtifact: false, persistJobArtifact: false,
      });
      expect(permissionsService.check).not.toHaveBeenCalled();
    });

    it('bg-remove skips only the visible save when the storage plan is denied', async () => {
      permissionsService.check.mockResolvedValue({ can: vi.fn().mockReturnValue(false) });
      (mediaService.removeBackgroundResult as any).mockResolvedValue({ url: 'https://cdn/nobg.png' });

      const result: any = await controller.createMediaJob(mockOrg, mockUser, {
        operation: 'bg-remove',
        imageUrl: 'https://cdn/in.png',
      });

      expect(result).toEqual({ url: 'https://cdn/nobg.png' });
      expect(mediaService.removeBackgroundResult).toHaveBeenCalledWith('https://cdn/in.png', {
        orgId: 'org-1',
        userId: 'user-1',
        storeArtifact: false, persistJobArtifact: false,
      });
      expect(mediaService.hasHostedStorageHeadroom).not.toHaveBeenCalled();
    });

    it('inpaint → inpaintImage returns url', async () => {
      const result: any = await controller.createMediaJob(mockOrg, mockUser, {
        operation: 'inpaint',
        imageUrl: 'https://cdn/in.png',
        maskUrl: 'https://cdn/mask.png',
        prompt: 'add a hat',
      });
      expect(result).toEqual({ url: 'https://cdn/inpainted.png', fileId: 'file-1' });
      expect(mediaService.inpaintImageResult).toHaveBeenCalledWith(
        'https://cdn/in.png',
        'https://cdn/mask.png',
        'add a hat',
        { orgId: 'org-1', userId: 'user-1', storeArtifact: true, persistJobArtifact: true },
      );
      expect(mediaService.hasHostedStorageHeadroom).toHaveBeenCalledWith('org-1');
    });

    it('tts → textToSpeech returns base64 audio', async () => {
      const result: any = await controller.createMediaJob(mockOrg, mockUser, {
        operation: 'tts',
        text: 'hello world',
        voice: 'alloy',
      });
      expect(result).toEqual({ audio: Buffer.from('audio-bytes').toString('base64') });
      expect(mediaService.textToSpeech).toHaveBeenCalledWith('hello world', {
        voice: 'alloy',
        orgId: 'org-1',
        userId: 'user-1',
      });
    });

    it('stt → speechToText returns text', async () => {
      const audioB64 = Buffer.from('raw-audio').toString('base64');
      const result: any = await controller.createMediaJob(mockOrg, mockUser, {
        operation: 'stt',
        audio: audioB64,
      });
      expect(result).toEqual({ text: 'transcribed text' });
      const callArgs = (mediaService.speechToText as any).mock.calls[0];
      expect(Buffer.isBuffer(callArgs[0])).toBe(true);
      expect(callArgs[0].toString()).toBe('raw-audio');
      expect(callArgs[1]).toEqual({ orgId: 'org-1', userId: 'user-1', persistTranscript: true });
    });

    it('unknown operation → 400', async () => {
      await expect(
        controller.createMediaJob(mockOrg, mockUser, { operation: 'bogus' } as any),
      ).rejects.toThrow(
        expect.objectContaining({ status: HttpStatus.BAD_REQUEST }),
      );
    });

    it('lets CapabilityNotAvailable reach MediaCapabilityFilter (409), not a 5xx', async () => {
      const refusal = new CapabilityNotAvailable(
        'Image generation is not available',
        'image',
      );
      (mediaService.generateImageResult as any).mockRejectedValueOnce(refusal);
      // The route maps it to 409 through MediaCapabilityFilter; wrapping it in an
      // HttpException here would make it a 5xx and send it to Sentry.
      await expect(
        controller.createMediaJob(mockOrg, mockUser, { operation: 'image', prompt: 'x' }),
      ).rejects.toBe(refusal);
    });

    it('lets DefaultNotConfiguredError reach MediaCapabilityFilter (409), not a 500', async () => {
      const refusal = new DefaultNotConfiguredError('vision');
      (aiDefaults.altText as any).mockRejectedValueOnce(refusal);
      await expect(
        controller.createMediaJob(mockOrg, mockUser, {
          operation: 'alt-text',
          imageUrl: 'https://cdn/in.png',
        }),
      ).rejects.toBe(refusal);
    });

    it('alt-text returns the generated description', async () => {
      const result: any = await controller.createMediaJob(mockOrg, mockUser, {
        operation: 'alt-text',
        imageUrl: 'https://cdn/in.png',
      });
      expect(result).toEqual({ altText: 'A cat' });
      expect(aiDefaults.altText).toHaveBeenCalledWith('org-1', 'https://cdn/in.png');
    });

    it('attaches MediaCapabilityFilter to the route so those refusals answer 409', () => {
      const filters = Reflect.getMetadata(
        EXCEPTION_FILTERS_METADATA,
        AiUserController.prototype.createMediaJob,
      );
      // `toContain` alone passes on undefined, so without this assertion removing
      // @UseFilters survived the suite. The metadata must exist as an array first.
      expect(Array.isArray(filters)).toBe(true);
      expect(filters).toContain(MediaCapabilityFilter);
    });

    it('maps BudgetExceeded → 429 with the envelope the AI error display recognises', async () => {
      (mediaService.generateImageResult as any).mockRejectedValueOnce(
        new BudgetExceeded('org_budget_exceeded', 'media', mockOrg.id),
      );
      await expect(
        controller.createMediaJob(mockOrg, mockUser, { operation: 'image', prompt: 'x' }),
      ).rejects.toMatchObject({
        status: HttpStatus.TOO_MANY_REQUESTS,
        response: {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          error: 'BudgetExceeded',
          message: 'org_budget_exceeded',
        },
      });
    });

    it('maps unexpected error → 500', async () => {
      (mediaService.generateVideo as any).mockRejectedValueOnce(new Error('boom'));
      await expect(
        controller.createMediaJob(mockOrg, mockUser, { operation: 'video', prompt: 'x' }),
      ).rejects.toThrow(
        expect.objectContaining({ status: HttpStatus.INTERNAL_SERVER_ERROR }),
      );
    });
  });

  describe('search', () => {
    it('answers 500 (with cause) for an unexpected search failure', async () => {
      await expect(controller.search(mockOrg, { query: 'test' })).rejects.toThrow(
        expect.objectContaining({ status: HttpStatus.INTERNAL_SERVER_ERROR }),
      );
    });

    it('keeps a deliberate RAG-disabled 400', async () => {
      (ragService as any).search = vi
        .fn()
        .mockRejectedValueOnce(
          new BadRequestException('RAG is not enabled for this organization'),
        );
      await expect(controller.search(mockOrg, { query: 'test' })).rejects.toThrow(
        expect.objectContaining({ status: HttpStatus.BAD_REQUEST }),
      );
    });
  });

  describe('coverage of remaining handlers', () => {
    it('deletePromptTemplate delegates to the service', async () => {
      const result = await controller.deletePromptTemplate(mockOrg, 'utility.generatePosts');
      expect(aiSettings.deletePromptTemplate).toHaveBeenCalledWith(mockOrg.id, 'utility.generatePosts');
      expect(result).toEqual({ success: true });
    });

    it('createPromptLibraryItem delegates to the service', async () => {
      const result = await controller.createPromptLibraryItem(mockOrg, {
        title: 'Test',
        content: 'Content',
      });
      expect(aiSettings.createPromptLibraryItem).toHaveBeenCalledWith({
        organizationId: mockOrg.id,
        title: 'Test',
        content: 'Content',
      });
      expect(result).toBeDefined();
    });

    // An upstream provider failure must escape the "temporarily unavailable"
    // catch-all so the global filter answers 502 with the provider named.
    it('generateHashtags rethrows ProviderUpstreamError instead of a generic 500', async () => {
      const upstream = new ProviderUpstreamError(
        { domain: 'ai', providerId: 'openai', providerName: 'OpenAI' },
        'auth',
        'Incorrect API key',
        401,
      );
      (aiModelProvider as any).generateObject = vi.fn().mockRejectedValueOnce(upstream);
      await expect(
        controller.generateHashtags(mockOrg, { content: 'Hello world', platform: 'twitter' }),
      ).rejects.toBe(upstream);
    });

    it('createMediaJob rethrows ProviderUpstreamError (not a 500 with the raw message)', async () => {
      const upstream = new ProviderUpstreamError(
        { domain: 'media', providerId: 'google', providerName: 'Google AI Studio' },
        'quota',
        'quota exceeded',
        429,
      );
      (mediaService.generateVideo as any).mockRejectedValueOnce(upstream);
      await expect(
        controller.createMediaJob(mockOrg, mockUser, { operation: 'video', prompt: 'x' }),
      ).rejects.toBe(upstream);
    });

    it('generateHashtags returns hashtags from the model', async () => {
      (aiModelProvider as any).generateObject = vi.fn().mockResolvedValueOnce({
        hashtags: ['#hello', '#world'],
      });
      const result: any = await controller.generateHashtags(mockOrg, {
        content: 'Hello world',
        platform: 'twitter',
      });
      expect(result.hashtags).toEqual(['#hello', '#world']);
    });

    it('checkCompliance returns compliance result', async () => {
      (aiModelProvider as any).generateObject = vi.fn().mockResolvedValueOnce({
        passed: true,
        violations: [],
        suggestions: ['Keep it up'],
      });
      const result: any = await controller.checkCompliance(mockOrg, {
        content: 'Nice post',
        platform: 'x',
      });
      expect(result.passed).toBe(true);
    });

    it('draftCommentReply returns sentiment analysis', async () => {
      (aiModelProvider as any).generateObject = vi.fn().mockResolvedValueOnce({
        comments: [{ content: 'Nice', sentiment: 'positive', confidence: 0.9 }],
        overallSentiment: 'positive',
      });
      const result: any = await controller.draftCommentReply(mockOrg, {
        commentId: 'c-1',
        postContent: 'Great post!',
        action: 'sentiment',
      });
      expect(result.overallSentiment).toBe('positive');
    });

    it('draftCommentReply returns summary analysis', async () => {
      (aiModelProvider as any).generateObject = vi.fn().mockResolvedValueOnce({
        summary: 'A summary',
        keyPoints: ['Point 1'],
        actionItems: ['Action 1'],
      });
      const result: any = await controller.draftCommentReply(mockOrg, {
        commentId: 'c-1',
        postContent: 'Great post!',
        action: 'summary',
      });
      expect(result.summary).toBe('A summary');
    });

    it('indexBrandMemory returns indexing result', async () => {
      const result = await controller.indexBrandMemory(mockOrg, mockUser);
      expect(result).toEqual({ indexed: 3 });
    });

    it('searchBrandMemory returns hits', async () => {
      const result = await controller.searchBrandMemory(mockOrg, { prompt: 'campaign' } as any);
      expect(result).toEqual({ hits: [] });
    });
  });

  describe('error mapping for user-facing AI routes', () => {
    const invoke = (kind: 'hashtags' | 'brand-memory') =>
      kind === 'hashtags'
        ? () =>
            controller.generateHashtags(mockOrg, {
              content: 'Hello world',
              platform: 'twitter',
            })
        : () => controller.indexBrandMemory(mockOrg, mockUser);

    const rejection = async (
      kind: 'hashtags' | 'brand-memory',
      error: unknown,
    ): Promise<HttpException> => {
      if (kind === 'hashtags') {
        (aiModelProvider as any).generateObject = vi
          .fn()
          .mockRejectedValueOnce(error);
      } else {
        (ragService as any).indexTopPerformingPosts = vi
          .fn()
          .mockRejectedValueOnce(error);
      }

      try {
        await invoke(kind)();
      } catch (err) {
        expect(err).toBeInstanceOf(HttpException);
        return err as HttpException;
      }
      throw new Error(`expected ${kind} to reject`);
    };

    const cases: Array<[string, () => unknown, number]> = [
      [
        'BadRequestException',
        () => new BadRequestException('RAG is not enabled for this organization'),
        HttpStatus.BAD_REQUEST,
      ],
      [
        'AiConfigurationError',
        () => new AiConfigurationError(AI_NOT_CONFIGURED_MESSAGE),
        HttpStatus.UNPROCESSABLE_ENTITY,
      ],
      [
        'BudgetExceeded',
        () => new BudgetExceeded('Monthly cap exceeded', 'utility', mockOrg.id),
        HttpStatus.TOO_MANY_REQUESTS,
      ],
      [
        'CapabilityNotAvailable',
        () => new CapabilityNotAvailable('Embeddings are not available', 'embedding'),
        HttpStatus.CONFLICT,
      ],
      [
        'GuardrailViolation',
        () => new GuardrailViolation('Blocked by policy', 'pii', 'block'),
        HttpStatus.FORBIDDEN,
      ],
    ];

    it.each(cases)(
      'generateHashtags maps %s to the deliberate status',
      async (_name, makeError, status) => {
        const err = await rejection('hashtags', makeError());
        expect(err.getStatus()).toBe(status);
      },
    );

    it.each(cases)(
      'indexBrandMemory maps %s to the deliberate status',
      async (_name, makeError, status) => {
        const err = await rejection('brand-memory', makeError());
        expect(err.getStatus()).toBe(status);
      },
    );

    it('returns the settings message (not "temporarily unavailable") when AI is not configured', async () => {
      const err = await rejection('hashtags', new AiConfigurationError(AI_NOT_CONFIGURED_MESSAGE));
      expect(err.message).toBe(AI_NOT_CONFIGURED_MESSAGE);
    });

    it('tags BudgetExceeded the way the frontend recognises it', async () => {
      const err = await rejection(
        'hashtags',
        new BudgetExceeded('Monthly cap exceeded', 'utility', mockOrg.id),
      );
      expect(err.getResponse()).toMatchObject({
        error: 'BudgetExceeded',
        message: 'Monthly cap exceeded',
      });
    });

    it.each(['hashtags', 'brand-memory'] as const)(
      'only a plain %s failure is a 500 — and it carries the cause',
      async (kind) => {
        const rootCause = new Error('boom');
        const err = await rejection(kind, rootCause);

        expect(err.getStatus()).toBe(HttpStatus.INTERNAL_SERVER_ERROR);
        expect(err.cause).toBe(rootCause);
      },
    );
  });

  describe('suggestCompletion', () => {
    const prefix = 'Our new summer drop lands Friday and it is';

    it('returns the completion for a long-enough draft', async () => {
      const result = await controller.suggestCompletion(mockOrg, mockUser, {
        prefix,
      } as any);
      expect(result).toEqual({ suggestion: 'Suggested reply from AI' });
    });

    it('passes the composer brand and platform through to the model', async () => {
      // Without these the completion silently uses the org's DEFAULT brand,
      // which is the whole point of the feature.
      await controller.suggestCompletion(mockOrg, mockUser, {
        prefix,
        platform: 'linkedin',
        brandId: 'brand-1',
      } as any);

      expect(aiModelProvider.generateText).toHaveBeenCalledWith(
        'utility',
        expect.stringContaining(prefix),
        expect.objectContaining({
          orgId: 'org-1',
          userId: 'user-1',
          platform: 'linkedin',
          brandId: 'brand-1',
        }),
      );
    });

    it('never asks the model for a draft too short to continue', async () => {
      const result = await controller.suggestCompletion(mockOrg, mockUser, {
        prefix: 'Dogs',
      } as any);
      expect(result).toEqual({ suggestion: '' });
      expect(aiModelProvider.generateText).not.toHaveBeenCalled();
    });

    it('accepts a short real opening — the composer must not out-gate the server', async () => {
      // The composer's MIN_PREFIX_CHARS and this route's AI_SUGGEST_MIN_PREFIX
      // have to agree; when this was the higher of the two, every suggestion
      // for a normal mid-sentence pause came back empty.
      const result = await controller.suggestCompletion(mockOrg, mockUser, {
        prefix: 'Dogs love going',
      } as any);
      expect(result).toEqual({ suggestion: 'Suggested reply from AI' });
    });

    it('sends only the tail of a long draft', async () => {
      await controller.suggestCompletion(mockOrg, mockUser, {
        prefix: `${'x'.repeat(3000)} the ending matters`,
      } as any);

      const sentPrompt = (aiModelProvider.generateText as any).mock.calls[0][1];
      expect(sentPrompt).toContain('the ending matters');
      expect(sentPrompt.length).toBeLessThan(1500);
    });

    it('resolves empty instead of throwing when the provider fails', async () => {
      // This route is fired by typing. A thrown error would reach the frontend's
      // afterRequest, which turns non-2xx into toasts, billing dialogs or a
      // logout redirect — mid-sentence.
      (aiModelProvider.generateText as any).mockRejectedValueOnce(
        new Error('AI is not configured for this organization'),
      );

      await expect(
        controller.suggestCompletion(mockOrg, mockUser, { prefix } as any),
      ).resolves.toEqual({ suggestion: '' });
    });

    it('resolves empty when the budget is exhausted', async () => {
      (aiModelProvider.generateText as any).mockRejectedValueOnce(
        new Error('Budget exceeded'),
      );

      await expect(
        controller.suggestCompletion(mockOrg, mockUser, { prefix } as any),
      ).resolves.toEqual({ suggestion: '' });
    });

    it('caps an over-long model response', async () => {
      (aiModelProvider.generateText as any).mockResolvedValueOnce('y'.repeat(900));

      const result = await controller.suggestCompletion(mockOrg, mockUser, {
        prefix,
      } as any);
      expect(result.suggestion).toHaveLength(200);
    });

    it('tolerates an empty model response', async () => {
      (aiModelProvider.generateText as any).mockResolvedValueOnce('');

      await expect(
        controller.suggestCompletion(mockOrg, mockUser, { prefix } as any),
      ).resolves.toEqual({ suggestion: '' });
    });
  });
});
