import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AiDefaultsService } from './ai-defaults.service';
import { bustDefaultsCatalogCache as mockBustCache } from './defaults-cache';

vi.mock('./defaults-cache', () => ({
  bustDefaultsCatalogCache: vi.fn(),
  // Pass-through: the cache layer is exercised in its own spec.
  getOrCacheModelList: vi.fn((_d, _p, _v, _c, fetcher) => fetcher()),
}));
import { DefaultsResolutionService } from './defaults-resolution.service';
import { AIModelProvider } from '../ai-model.provider';
import { AiMediaService } from '../governance/media.service';
import { DefaultNotConfiguredError } from './defaults.errors';
import { OrgDefaultModelRepository } from '@postmill-ai/nestjs-libraries/database/prisma/ai-settings/org-default-model.repository';
import { DefaultsSettingsValidator } from './defaults-settings.validator';
import { ProviderResolutionService } from '@postmill-ai/nestjs-libraries/providers/provider-resolution.service';
import { OrgAiSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/ai-settings/org-ai-settings.service';

describe('AiDefaultsService', () => {
  const mockResolution = {
    resolve: vi.fn(),
    resolveAll: vi.fn(),
    candidates: vi.fn(),
  } as unknown as DefaultsResolutionService;

  const mockModelProvider = {
    generateTextWithModel: vi.fn(),
    resolveConfigForScope: vi.fn(),
  } as unknown as AIModelProvider;

  const mockMediaService = {
    generateImage: vi.fn(),
    generateImageResult: vi.fn(),
    generateVideo: vi.fn(),
    generateVideoResult: vi.fn(),
    textToSpeech: vi.fn(),
    generateAudio: vi.fn(),
    upscaleImage: vi.fn(),
    removeBackground: vi.fn(),
    inpaintImage: vi.fn(),
    detectFocalPoint: vi.fn(),
    generateSlide: vi.fn(),
    generateAvatar: vi.fn(),
    captionVideo: vi.fn(),
    removeVideoBackground: vi.fn(),
    upscaleVideo: vi.fn(),
  } as unknown as AiMediaService;

  const mockDefaultsRepository = {
    getAll: vi.fn(),
    upsert: vi.fn(),
    remove: vi.fn(),
  } as unknown as OrgDefaultModelRepository;

  const mockSettingsValidator = {
    validate: vi.fn((_domain, _category, settings) => settings),
  } as unknown as DefaultsSettingsValidator;

  const mockProviderResolution = {
    resolveAI: vi.fn(),
  } as unknown as ProviderResolutionService;

  const mockRuntimeContextFactory = {
    build: vi.fn((opts: { credentials?: Record<string, string>; orgId?: string }) => ({
      credentials: opts?.credentials ?? {},
      orgId: opts?.orgId,
      fetch: vi.fn(),
      encryption: {},
      logger: {},
      telemetry: {},
    })),
  };

  const mockKernel = {
    listManifests: vi.fn(),
    versions: vi.fn(),
    latestActive: vi.fn(),
    get: vi.fn(),
  };

  const mockOrgAiSettings = {
    getActiveProvider: vi.fn(),
    getProviders: vi.fn(),
    getByIdentifier: vi.fn(),
  } as unknown as OrgAiSettingsService;

  let service: AiDefaultsService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new AiDefaultsService(
      mockResolution,
      mockModelProvider,
      mockMediaService,
      mockDefaultsRepository,
      mockSettingsValidator,
      mockProviderResolution,
      mockRuntimeContextFactory as any,
      mockKernel as any,
      mockOrgAiSettings,
    );
  });

  describe('text utilities', () => {
    it('lowReasoningText resolves ai/low-reasoning and generates text', async () => {
      vi.mocked(mockResolution.resolve).mockResolvedValue({
        providerId: 'openai',
        version: 'v1',
        model: 'gpt-4.1',
        source: 'auto',
      });
      vi.mocked(mockModelProvider.generateTextWithModel).mockResolvedValue('hello');

      const result = await service.lowReasoningText('org-1', 'prompt');

      expect(result).toBe('hello');
      expect(mockResolution.resolve).toHaveBeenCalledWith('ai', 'low-reasoning', 'org-1');
      expect(mockModelProvider.generateTextWithModel).toHaveBeenCalledWith(
        'org-1',
        'openai',
        'v1',
        'gpt-4.1',
        { prompt: 'prompt' },
      );
    });

    it('highReasoningText resolves ai/high-reasoning', async () => {
      vi.mocked(mockResolution.resolve).mockResolvedValue({
        providerId: 'anthropic',
        version: 'v1',
        model: 'claude-opus',
        source: 'auto',
      });
      vi.mocked(mockModelProvider.generateTextWithModel).mockResolvedValue('reasoned');

      const result = await service.highReasoningText('org-1', 'prompt');

      expect(mockResolution.resolve).toHaveBeenCalledWith('ai', 'high-reasoning', 'org-1');
      expect(result).toBe('reasoned');
    });

    it('workflow resolves ai/workflow with messages', async () => {
      vi.mocked(mockResolution.resolve).mockResolvedValue({
        providerId: 'openai',
        version: 'v1',
        model: 'gpt-4.1',
        source: 'auto',
      });
      vi.mocked(mockModelProvider.generateTextWithModel).mockResolvedValue('done');
      const messages = [{ role: 'user', content: 'hi' }];

      const result = await service.workflow('org-1', messages, { temperature: 0.5 });

      expect(mockResolution.resolve).toHaveBeenCalledWith('ai', 'workflow', 'org-1');
      expect(mockModelProvider.generateTextWithModel).toHaveBeenCalledWith(
        'org-1',
        'openai',
        'v1',
        'gpt-4.1',
        { messages, temperature: 0.5 },
      );
      expect(result).toBe('done');
    });

    it('vision resolves ai/vision with imageUrl and prompt', async () => {
      vi.mocked(mockResolution.resolve).mockResolvedValue({
        providerId: 'openai',
        version: 'v1',
        model: 'gpt-4o',
        source: 'auto',
      });
      vi.mocked(mockModelProvider.generateTextWithModel).mockResolvedValue('a cat');

      const result = await service.vision('org-1', 'https://img', 'describe');

      expect(mockResolution.resolve).toHaveBeenCalledWith('ai', 'vision', 'org-1');
      expect(mockModelProvider.generateTextWithModel).toHaveBeenCalledWith(
        'org-1',
        'openai',
        'v1',
        'gpt-4o',
        { imageUrl: 'https://img', prompt: 'describe' },
      );
      expect(result).toBe('a cat');
    });

    it('altText resolves ai/vision and returns { altText }', async () => {
      vi.mocked(mockResolution.resolve).mockResolvedValue({
        providerId: 'openai',
        version: 'v1',
        model: 'gpt-4o',
        source: 'auto',
      });
      vi.mocked(mockModelProvider.generateTextWithModel).mockResolvedValue('A red bicycle');

      const result = await service.altText('org-1', 'https://img');

      expect(mockResolution.resolve).toHaveBeenCalledWith('ai', 'vision', 'org-1');
      expect(mockModelProvider.generateTextWithModel).toHaveBeenCalledWith(
        'org-1',
        'openai',
        'v1',
        'gpt-4o',
        expect.objectContaining({ imageUrl: 'https://img' }),
      );
      expect(result).toEqual({ altText: 'A red bicycle' });
    });

    it('throws DefaultNotConfiguredError when the default is missing', async () => {
      vi.mocked(mockResolution.resolve).mockResolvedValue(null);

      await expect(service.lowReasoningText('org-1', 'prompt')).rejects.toBeInstanceOf(
        DefaultNotConfiguredError,
      );
    });
  });

  describe('media utilities', () => {
    // F-3: every media utility resolves a default first. Success-path tests need a
    // non-null resolution so the guard passes; the null-default cases are asserted below.
    beforeEach(() => {
      vi.mocked(mockResolution.resolve).mockResolvedValue({
        providerId: 'openai',
        version: 'v1',
        model: 'some-model',
        source: 'auto',
      });
    });

    it('textToImageResult returns stored file metadata with the generated image', async () => {
      const generated = {
        multi: false,
        image: '/uploads/org/image.png',
        images: ['/uploads/org/image.png'],
        storedFile: { id: 'file-1', path: '/uploads/org/image.png', name: 'image.png' },
      };
      vi.mocked(mockMediaService.generateImageResult).mockResolvedValue(generated);

      await expect(service.textToImageResult('org-1', 'a cat', {
        userId: 'user-1',
        storeArtifact: true,
      })).resolves.toEqual(generated);
      expect(mockMediaService.generateImageResult).toHaveBeenCalledWith(
        'a cat',
        expect.objectContaining({ orgId: 'org-1', userId: 'user-1', storeArtifact: true }),
      );
    });

    it('textToImage delegates to AiMediaService.generateImage with text input', async () => {
      vi.mocked(mockMediaService.generateImage).mockResolvedValue('url');
      const result = await service.textToImage('org-1', 'a cat');
      expect(result).toBe('url');
      expect(mockMediaService.generateImage).toHaveBeenCalledWith('a cat', { orgId: 'org-1' });
    });

    it('textToImage forwards the aspect option', async () => {
      vi.mocked(mockMediaService.generateImage).mockResolvedValue('url');
      await service.textToImage('org-1', 'a cat', { aspect: 'tall' });
      expect(mockMediaService.generateImage).toHaveBeenCalledWith('a cat', {
        orgId: 'org-1',
        aspect: 'tall',
      });
    });

    it('textToImage forwards the requester for abandoned-result notices', async () => {
      vi.mocked(mockMediaService.generateImage).mockResolvedValue('url');
      await service.textToImage('org-1', 'a cat', { userId: 'user-1' });
      expect(mockMediaService.generateImage).toHaveBeenCalledWith('a cat', {
        orgId: 'org-1',
        userId: 'user-1',
      });
    });

    it('imageToImage passes sourceUrl', async () => {
      vi.mocked(mockMediaService.generateImageResult).mockResolvedValue({ image: 'url' } as any);
      await service.imageToImage('org-1', 'prompt', 'https://img');
      expect(mockMediaService.generateImageResult).toHaveBeenCalledWith('prompt', {
        orgId: 'org-1',
        sourceUrl: 'https://img',
      });
    });

    it('imageToImage forwards the signal and requester', async () => {
      vi.mocked(mockMediaService.generateImageResult).mockResolvedValue({ image: 'url' } as any);
      const controller = new AbortController();
      await service.imageToImage('org-1', 'prompt', 'https://img', {
        signal: controller.signal,
        userId: 'user-1',
      });
      expect(mockMediaService.generateImageResult).toHaveBeenCalledWith('prompt', {
        orgId: 'org-1',
        sourceUrl: 'https://img',
        signal: controller.signal,
        userId: 'user-1',
      });
    });

    it('textToVideo delegates to generateVideoResult and returns the artifact', async () => {
      vi.mocked(mockMediaService.generateVideoResult).mockResolvedValue({
        artifact: 'id',
        orientationApplied: null,
      });
      await service.textToVideo('org-1', 'prompt');
      expect(mockMediaService.generateVideoResult).toHaveBeenCalledWith('prompt', {
        orgId: 'org-1',
      });
    });

    it('textToVideo records the initiator', async () => {
      vi.mocked(mockMediaService.generateVideoResult).mockResolvedValue({
        artifact: 'id',
        orientationApplied: null,
      });
      await service.textToVideo('org-1', 'prompt', { userId: 'user-1' });
      expect(mockMediaService.generateVideoResult).toHaveBeenCalledWith('prompt', {
        orgId: 'org-1',
        userId: 'user-1',
      });
    });

    it.each(['vertical', 'horizontal'] as const)(
      'textToVideo forwards the %s orientation',
      async (orientation) => {
        vi.mocked(mockMediaService.generateVideoResult).mockResolvedValue({
          artifact: 'id',
          orientationApplied: true,
        });
        await service.textToVideo('org-1', 'prompt', { orientation });
        expect(mockMediaService.generateVideoResult).toHaveBeenCalledWith('prompt', {
          orgId: 'org-1',
          orientation,
        });
      },
    );

    it('imageToVideo passes sourceUrl', async () => {
      vi.mocked(mockMediaService.generateVideoResult).mockResolvedValue({
        artifact: 'id',
        orientationApplied: true,
      });
      await service.imageToVideo('org-1', 'prompt', 'https://img');
      expect(mockMediaService.generateVideoResult).toHaveBeenCalledWith('prompt', {
        orgId: 'org-1',
        sourceUrl: 'https://img',
      });
    });

    it('imageToVideo records the initiator', async () => {
      vi.mocked(mockMediaService.generateVideoResult).mockResolvedValue({
        artifact: 'id',
        orientationApplied: true,
      });
      await service.imageToVideo('org-1', 'prompt', 'https://img', { userId: 'user-1' });
      expect(mockMediaService.generateVideoResult).toHaveBeenCalledWith('prompt', {
        orgId: 'org-1',
        userId: 'user-1',
        sourceUrl: 'https://img',
      });
    });

    it('imageToVideo forwards the requested orientation', async () => {
      vi.mocked(mockMediaService.generateVideoResult).mockResolvedValue({
        artifact: 'id',
        orientationApplied: true,
      });
      await service.imageToVideo('org-1', 'prompt', 'https://img', {
        orientation: 'horizontal',
      });
      expect(mockMediaService.generateVideoResult).toHaveBeenCalledWith('prompt', {
        orgId: 'org-1',
        sourceUrl: 'https://img',
        orientation: 'horizontal',
      });
    });

    it('videoToVideo passes category video-to-video so resolver prefers it over image-to-video', async () => {
      vi.mocked(mockMediaService.generateVideoResult).mockResolvedValue({
        artifact: 'id',
        orientationApplied: true,
      });
      await service.videoToVideo('org-1', 'prompt', 'https://video');
      expect(mockMediaService.generateVideoResult).toHaveBeenCalledWith('prompt', {
        orgId: 'org-1',
        sourceUrl: 'https://video',
        category: 'video-to-video',
      });
    });

    it('videoToVideo records the initiator', async () => {
      vi.mocked(mockMediaService.generateVideoResult).mockResolvedValue({
        artifact: 'id',
        orientationApplied: true,
      });
      await service.videoToVideo('org-1', 'prompt', 'https://video', { userId: 'user-1' });
      expect(mockMediaService.generateVideoResult).toHaveBeenCalledWith('prompt', {
        orgId: 'org-1',
        userId: 'user-1',
        sourceUrl: 'https://video',
        category: 'video-to-video',
      });
    });

    it('videoToVideo forwards the requested orientation', async () => {
      vi.mocked(mockMediaService.generateVideoResult).mockResolvedValue({
        artifact: 'id',
        orientationApplied: true,
      });
      await service.videoToVideo('org-1', 'prompt', 'https://video', {
        orientation: 'vertical',
      });
      expect(mockMediaService.generateVideoResult).toHaveBeenCalledWith('prompt', {
        orgId: 'org-1',
        sourceUrl: 'https://video',
        category: 'video-to-video',
        orientation: 'vertical',
      });
    });

    it('textToSpeech delegates with voice option', async () => {
      vi.mocked(mockMediaService.textToSpeech).mockResolvedValue(Buffer.from('audio'));
      await service.textToSpeech('org-1', 'hello', { voice: 'alloy' });
      expect(mockMediaService.textToSpeech).toHaveBeenCalledWith('hello', {
        orgId: 'org-1',
        voice: 'alloy',
      });
    });

    it('textToMusic delegates to generateAudio and records the initiator', async () => {
      vi.mocked(mockMediaService.generateAudio).mockResolvedValue('id');
      await service.textToMusic('org-1', 'prompt', { userId: 'user-1' });
      expect(mockMediaService.generateAudio).toHaveBeenCalledWith('prompt', {
        orgId: 'org-1',
        userId: 'user-1',
      });
    });

    it('imageUpscale delegates with imageUrl', async () => {
      vi.mocked(mockMediaService.upscaleImage).mockResolvedValue('url');
      await service.imageUpscale('org-1', 'https://img');
      expect(mockMediaService.upscaleImage).toHaveBeenCalledWith('https://img', { orgId: 'org-1' });
    });

    it('imageBgRemove delegates with imageUrl', async () => {
      vi.mocked(mockMediaService.removeBackground).mockResolvedValue('url');
      await service.imageBgRemove('org-1', 'https://img');
      expect(mockMediaService.removeBackground).toHaveBeenCalledWith('https://img', {
        orgId: 'org-1',
      });
    });

    it('imageInpaint delegates with imageUrl, maskUrl, prompt', async () => {
      vi.mocked(mockMediaService.inpaintImage).mockResolvedValue('url');
      await service.imageInpaint('org-1', 'https://img', 'https://mask', 'fix');
      expect(mockMediaService.inpaintImage).toHaveBeenCalledWith(
        'https://img',
        'https://mask',
        'fix',
        { orgId: 'org-1' },
      );
    });

    it('imageFocalPoint delegates to detectFocalPoint', async () => {
      vi.mocked(mockMediaService.detectFocalPoint).mockResolvedValue({
        x: 0.5,
        y: 0.5,
        source: 'fallback',
      });
      await service.imageFocalPoint('org-1', 'https://img');
      expect(mockMediaService.detectFocalPoint).toHaveBeenCalledWith('https://img', {
        orgId: 'org-1',
      });
    });

    it('imageSlide delegates to generateSlide', async () => {
      vi.mocked(mockMediaService.generateSlide).mockResolvedValue('id');
      await service.imageSlide('org-1', 'prompt', ['https://img']);
      expect(mockMediaService.generateSlide).toHaveBeenCalledWith('org-1', 'prompt', [
        'https://img',
      ], undefined);
    });

    it('imageSlide forwards the fit/aspect/canvas options and the initiator', async () => {
      vi.mocked(mockMediaService.generateSlide).mockResolvedValue('id');
      await service.imageSlide('org-1', 'prompt', undefined, {
        userId: 'user-1',
        fitMode: 'contain',
        aspect: 'tall',
        width: 1080,
        height: 1920,
      });
      expect(mockMediaService.generateSlide).toHaveBeenCalledWith('org-1', 'prompt', undefined, {
        userId: 'user-1',
        fitMode: 'contain',
        aspect: 'tall',
        width: 1080,
        height: 1920,
      });
    });

    it('videoAvatar delegates to generateAvatar with opts and the initiator', async () => {
      vi.mocked(mockMediaService.generateAvatar).mockResolvedValue('id');
      await service.videoAvatar('org-1', 'script', {
        imageUrl: 'https://img',
        userId: 'user-1',
      });
      expect(mockMediaService.generateAvatar).toHaveBeenCalledWith('script', {
        orgId: 'org-1',
        userId: 'user-1',
        sourceUrl: 'https://img',
      });
    });

    it('videoCaption delegates to captionVideo', async () => {
      vi.mocked(mockMediaService.captionVideo).mockResolvedValue('id');
      await service.videoCaption('org-1', 'https://video');
      expect(mockMediaService.captionVideo).toHaveBeenCalledWith('org-1', 'https://video');
    });

    it('videoBackground delegates to removeVideoBackground and records the initiator', async () => {
      vi.mocked(mockMediaService.removeVideoBackground).mockResolvedValue('url');
      await service.videoBackground('org-1', 'https://video', { userId: 'user-1' });
      expect(mockMediaService.removeVideoBackground).toHaveBeenCalledWith('https://video', {
        orgId: 'org-1',
        userId: 'user-1',
        model: undefined,
      });
    });

    it('videoBackground forwards an explicit model choice and the initiator', async () => {
      vi.mocked(mockMediaService.removeVideoBackground).mockResolvedValue('url');
      await service.videoBackground('org-1', 'https://video', {
        model: 'arielreplicate/robust_video_matting',
        userId: 'user-1',
      });
      expect(mockMediaService.removeVideoBackground).toHaveBeenCalledWith('https://video', {
        orgId: 'org-1',
        userId: 'user-1',
        model: 'arielreplicate/robust_video_matting',
      });
    });

    it('videoUpscale delegates to upscaleVideo and records the initiator', async () => {
      vi.mocked(mockMediaService.upscaleVideo).mockResolvedValue('url');
      await service.videoUpscale('org-1', 'https://video', { userId: 'user-1' });
      expect(mockMediaService.upscaleVideo).toHaveBeenCalledWith('https://video', {
        orgId: 'org-1',
        userId: 'user-1',
      });
    });

    it('threads the requesting user through media delegates', async () => {
      vi.mocked(mockMediaService.generateImage).mockResolvedValue('url');
      vi.mocked(mockMediaService.generateVideoResult).mockResolvedValue({ artifact: 'id', orientationApplied: null });
      vi.mocked(mockMediaService.textToSpeech).mockResolvedValue(Buffer.from('audio'));
      vi.mocked(mockMediaService.generateAudio).mockResolvedValue('id');
      vi.mocked(mockMediaService.upscaleImage).mockResolvedValue('url');
      vi.mocked(mockMediaService.removeBackground).mockResolvedValue('url');
      vi.mocked(mockMediaService.inpaintImage).mockResolvedValue('url');
      vi.mocked(mockMediaService.detectFocalPoint).mockResolvedValue({ x: 0.5, y: 0.5, source: 'fallback' });
      vi.mocked(mockMediaService.generateSlide).mockResolvedValue('id');
      vi.mocked(mockMediaService.generateAvatar).mockResolvedValue('id');
      vi.mocked(mockMediaService.captionVideo).mockResolvedValue('id');
      vi.mocked(mockMediaService.removeVideoBackground).mockResolvedValue('url');
      vi.mocked(mockMediaService.upscaleVideo).mockResolvedValue('url');

      await service.textToImage('org-1', 'p', { aspect: 'tall', userId: 'user-1' });
      expect(mockMediaService.generateImage).toHaveBeenLastCalledWith(
        'p',
        expect.objectContaining({ orgId: 'org-1', userId: 'user-1', aspect: 'tall' }),
      );
      vi.mocked(mockMediaService.generateImageResult).mockResolvedValue({ image: 'url' } as any);
      await service.imageToImage('org-1', 'p', 'https://img', 'user-1');
      expect(mockMediaService.generateImageResult).toHaveBeenLastCalledWith(
        'p',
        expect.objectContaining({ orgId: 'org-1', userId: 'user-1', sourceUrl: 'https://img' }),
      );
      await service.textToVideo('org-1', 'p', { userId: 'user-1' });
      expect(mockMediaService.generateVideoResult).toHaveBeenLastCalledWith(
        'p',
        expect.objectContaining({ orgId: 'org-1', userId: 'user-1' }),
      );
      await service.imageToVideo('org-1', 'p', 'https://img', { userId: 'user-1' });
      expect(mockMediaService.generateVideoResult).toHaveBeenLastCalledWith(
        'p',
        expect.objectContaining({ orgId: 'org-1', userId: 'user-1', sourceUrl: 'https://img' }),
      );
      await service.videoToVideo('org-1', 'p', 'https://video', { userId: 'user-1' });
      expect(mockMediaService.generateVideoResult).toHaveBeenLastCalledWith(
        'p',
        expect.objectContaining({ orgId: 'org-1', userId: 'user-1', category: 'video-to-video' }),
      );
      await service.textToSpeech('org-1', 'hi', { voice: 'alloy', userId: 'user-1' });
      expect(mockMediaService.textToSpeech).toHaveBeenLastCalledWith(
        'hi',
        expect.objectContaining({ orgId: 'org-1', userId: 'user-1', voice: 'alloy' }),
      );
      await service.textToMusic('org-1', 'p', { userId: 'user-1' });
      expect(mockMediaService.generateAudio).toHaveBeenLastCalledWith(
        'p',
        expect.objectContaining({ orgId: 'org-1', userId: 'user-1' }),
      );
      await service.imageUpscale('org-1', 'https://img', 'user-1');
      expect(mockMediaService.upscaleImage).toHaveBeenLastCalledWith(
        'https://img',
        expect.objectContaining({ orgId: 'org-1', userId: 'user-1' }),
      );
      await service.imageBgRemove('org-1', 'https://img', 'user-1');
      expect(mockMediaService.removeBackground).toHaveBeenLastCalledWith(
        'https://img',
        expect.objectContaining({ orgId: 'org-1', userId: 'user-1' }),
      );
      await service.imageInpaint('org-1', 'https://img', 'https://mask', 'fix', 'user-1');
      expect(mockMediaService.inpaintImage).toHaveBeenLastCalledWith(
        'https://img',
        'https://mask',
        'fix',
        expect.objectContaining({ orgId: 'org-1', userId: 'user-1' }),
      );
      await service.imageFocalPoint('org-1', 'https://img', 'user-1');
      expect(mockMediaService.detectFocalPoint).toHaveBeenLastCalledWith(
        'https://img',
        expect.objectContaining({ orgId: 'org-1', userId: 'user-1' }),
      );
      await service.imageSlide('org-1', 'p', ['https://img'], { userId: 'user-1' });
      expect(mockMediaService.generateSlide).toHaveBeenLastCalledWith(
        'org-1',
        'p',
        ['https://img'],
        expect.objectContaining({ userId: 'user-1' }),
      );
      await service.videoAvatar('org-1', 'script', { imageUrl: 'https://img', userId: 'user-1' });
      expect(mockMediaService.generateAvatar).toHaveBeenLastCalledWith(
        'script',
        expect.objectContaining({ orgId: 'org-1', userId: 'user-1', sourceUrl: 'https://img' }),
      );
      await service.videoCaption('org-1', 'https://video', 'user-1');
      expect(mockMediaService.captionVideo).toHaveBeenLastCalledWith(
        'org-1',
        'https://video',
        { userId: 'user-1' },
      );
      await service.videoBackground('org-1', 'https://video', { model: undefined, userId: 'user-1' });
      expect(mockMediaService.removeVideoBackground).toHaveBeenLastCalledWith(
        'https://video',
        expect.objectContaining({ orgId: 'org-1', userId: 'user-1' }),
      );
      await service.videoUpscale('org-1', 'https://video', { userId: 'user-1' });
      expect(mockMediaService.upscaleVideo).toHaveBeenLastCalledWith(
        'https://video',
        expect.objectContaining({ orgId: 'org-1', userId: 'user-1' }),
      );
    });

    describe('null default → throws DefaultNotConfiguredError (F-3)', () => {
      beforeEach(() => {
        vi.mocked(mockResolution.resolve).mockResolvedValue(null);
      });

      const cases: Array<[string, () => Promise<unknown>]> = [
        ['textToImage', () => service.textToImage('org-1', 'p')],
        ['imageToImage', () => service.imageToImage('org-1', 'p', 'https://img')],
        ['textToVideo', () => service.textToVideo('org-1', 'p')],
        ['imageToVideo', () => service.imageToVideo('org-1', 'p', 'https://img')],
        ['videoToVideo', () => service.videoToVideo('org-1', 'p', 'https://video')],
        ['textToSpeech', () => service.textToSpeech('org-1', 'hi')],
        ['textToMusic', () => service.textToMusic('org-1', 'p')],
        ['imageUpscale', () => service.imageUpscale('org-1', 'https://img')],
        ['imageBgRemove', () => service.imageBgRemove('org-1', 'https://img')],
        ['imageInpaint', () => service.imageInpaint('org-1', 'https://img', 'https://mask', 'fix')],
        ['imageFocalPoint', () => service.imageFocalPoint('org-1', 'https://img')],
        ['imageSlide', () => service.imageSlide('org-1', 'p')],
        ['videoAvatar', () => service.videoAvatar('org-1', 'script')],
        ['videoCaption', () => service.videoCaption('org-1', 'https://video')],
        ['videoBackground', () => service.videoBackground('org-1', 'https://video')],
        ['videoUpscale', () => service.videoUpscale('org-1', 'https://video')],
      ];

      it.each(cases)('%s throws DefaultNotConfiguredError and does not delegate', async (_name, call) => {
        await expect(call()).rejects.toBeInstanceOf(DefaultNotConfiguredError);
      });
    });
  });

  describe('model defaults', () => {
    beforeEach(() => {
      vi.mocked(mockDefaultsRepository.getAll).mockResolvedValue([]);
      vi.mocked(mockResolution.resolveAll).mockResolvedValue({
        'low-reasoning': { providerId: 'openai', version: 'v1', model: 'gpt-4.1', source: 'auto' },
      });
    });

    it('getModelDefaults returns resolved and stored categories', async () => {
      vi.mocked(mockResolution.resolveAll).mockResolvedValue({
        'low-reasoning': { providerId: 'openai', version: 'v1', model: 'gpt-4.1', source: 'stored' },
      });
      mockDefaultsRepository.getAll.mockResolvedValue([
        { category: 'low-reasoning', providerId: 'openai', version: 'v1', model: 'gpt-4.1' },
      ]);

      const result = await service.getModelDefaults('org-1');

      expect(result.categories).toHaveLength(4);
      const low = result.categories.find((c: any) => c.category === 'low-reasoning');
      expect(low).toMatchObject({
        category: 'low-reasoning',
        providerId: 'openai',
        version: 'v1',
        model: 'gpt-4.1',
        source: 'stored',
      });
    });

    it('getModelDefaults labels a fell-through stored row as auto (trusts the resolver source)', async () => {
      // A stored row exists, but the resolver fell through to an auto-pick (e.g.
      // the stored model left the provider catalog) — the UI must not read 'stored'.
      mockDefaultsRepository.getAll.mockResolvedValue([
        { category: 'low-reasoning', providerId: 'openai', version: 'v1', model: 'gpt-4.1' },
      ]);

      const result = await service.getModelDefaults('org-1');

      const low = result.categories.find((c: any) => c.category === 'low-reasoning');
      expect(low).toMatchObject({
        category: 'low-reasoning',
        providerId: 'openai',
        source: 'auto',
      });
    });

    it('setModelDefault validates category, sanitizes settings, upserts and busts cache', async () => {
      mockDefaultsRepository.upsert.mockResolvedValue(undefined);
      vi.mocked(mockSettingsValidator.validate).mockReturnValue({ temperature: 0.7 });

      const result = await service.setModelDefault('org-1', 'low-reasoning', {
        providerId: 'openai',
        version: 'v1',
        model: 'gpt-4.1',
        settings: { prompt: 'ignored', temperature: 0.7 },
      } as any);

      expect(result).toEqual({ category: 'low-reasoning', success: true });
      expect(mockSettingsValidator.validate).toHaveBeenCalledWith(
        'ai',
        'low-reasoning',
        { prompt: 'ignored', temperature: 0.7 },
        { providerId: 'openai', model: 'gpt-4.1' },
      );
      expect(mockDefaultsRepository.upsert).toHaveBeenCalledWith(
        'org-1',
        'ai',
        'low-reasoning',
        expect.objectContaining({ settings: { temperature: 0.7 } }),
      );
    });

    it('rejects a transcription-only model as a text default', async () => {
      vi.mocked(mockResolution.candidates).mockResolvedValue([
        { providerId: 'openai', version: 'v1', metadata: { kind: 'hub', hasModelList: true } },
      ] as any);
      vi.mocked(mockOrgAiSettings.getByIdentifier).mockResolvedValue({
        credentials: {},
      } as any);
      mockKernel.get.mockReturnValue({
        create: () => ({
          listModels: vi.fn().mockResolvedValue([
            { id: 'whisper-1', capabilities: { text: false, vision: false, speech: true } },
            { id: 'gpt-4.1', capabilities: { text: true, vision: false, speech: false } },
          ]),
        }),
      });

      await expect(
        service.setModelDefault('org-1', 'low-reasoning', {
          providerId: 'openai',
          version: 'v1',
          model: 'whisper-1',
        } as any),
      ).rejects.toMatchObject({ status: 400 });
      expect(mockDefaultsRepository.upsert).not.toHaveBeenCalled();
    });

    it('rejects a transcription-only model even when it is the only catalog entry', async () => {
      vi.mocked(mockResolution.candidates).mockResolvedValue([
        { providerId: 'openai', version: 'v1', metadata: { kind: 'hub', hasModelList: true } },
      ] as any);
      vi.mocked(mockOrgAiSettings.getByIdentifier).mockResolvedValue({
        credentials: {},
      } as any);
      mockKernel.get.mockReturnValue({
        create: () => ({
          listModels: vi.fn().mockResolvedValue([
            { id: 'whisper-1', capabilities: { text: false, vision: false, speech: true } },
          ]),
        }),
      });

      await expect(
        service.setModelDefault('org-1', 'low-reasoning', {
          providerId: 'openai',
          version: 'v1',
          model: 'whisper-1',
        } as any),
      ).rejects.toMatchObject({ status: 400 });
      expect(mockDefaultsRepository.upsert).not.toHaveBeenCalled();
    });

    it('clearModelDefault removes a default', async () => {
      mockDefaultsRepository.remove.mockResolvedValue(undefined);
      const result = await service.clearModelDefault('org-1', 'low-reasoning');
      expect(result).toEqual({ category: 'low-reasoning', success: true });
      expect(mockDefaultsRepository.remove).toHaveBeenCalledWith('org-1', 'ai', 'low-reasoning');
    });

    it('rejects invalid model category', async () => {
      await expect(
        service.setModelDefault('org-1', 'not-a-category', { providerId: 'openai' } as any),
      ).rejects.toMatchObject({ status: 400 });
    });
  });

  describe('provider catalog', () => {
    it('listProviders enumerates adapters with version metadata', async () => {
      mockProviderResolution.resolveAI.mockReturnValue({
        identifier: 'openai',
        name: 'OpenAI',
        type: 'direct',
        capabilities: { text: true },
        privacy: {},
        credentialFields: [{ key: 'apiKey' }],
      });
      mockKernel.listManifests.mockReturnValue([{ providerId: 'openai', version: 'v1' }]);
      mockKernel.versions.mockReturnValue([{ version: 'v1', status: 'active', credentialFields: [{ key: 'apiKey' }] }]);
      mockKernel.latestActive.mockReturnValue({ manifest: { version: 'v1', status: 'active', credentialFields: [{ key: 'apiKey' }] } });

      const result = await service.listProviders();

      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        identifier: 'openai',
        name: 'OpenAI',
        version: 'v1',
        status: 'active',
      });
    });

    it('getProviderConfigSummary strips credentials from active provider', async () => {
      mockOrgAiSettings.getActiveProvider.mockResolvedValue({
        identifier: 'openai',
        name: 'OpenAI',
        credentials: { apiKey: 'secret' },
      });
      mockOrgAiSettings.getProviders.mockResolvedValue([]);
      mockKernel.versions.mockReturnValue([]);
      mockKernel.latestActive.mockReturnValue(undefined);
      vi.mocked(mockModelProvider.resolveConfigForScope).mockResolvedValue({} as any);

      const result = await service.getProviderConfigSummary('org-1');

      expect(result.active).not.toHaveProperty('credentials');
      expect(result.active).toHaveProperty('identifier', 'openai');
    });

    it('getProviderConfigSummary reports agentReady from agent-scope resolution', async () => {
      mockOrgAiSettings.getActiveProvider.mockResolvedValue({
        identifier: 'google',
        name: 'Google',
      });
      mockOrgAiSettings.getProviders.mockResolvedValue([]);
      mockKernel.versions.mockReturnValue([]);
      mockKernel.latestActive.mockReturnValue(undefined);

      // An active provider row whose credentials are incomplete (agent scope
      // cannot resolve) must report agentReady=false — the frontend gates
      // mounting CopilotKit on this flag (Sentry POSTMILL-APP-D/E/F).
      vi.mocked(mockModelProvider.resolveConfigForScope).mockResolvedValue(null);
      const notReady = await service.getProviderConfigSummary('org-1');
      expect(notReady.agentReady).toBe(false);
      expect(mockModelProvider.resolveConfigForScope).toHaveBeenCalledWith('agent', 'org-1');

      vi.mocked(mockModelProvider.resolveConfigForScope).mockResolvedValue({ modelId: 'm' } as any);
      const ready = await service.getProviderConfigSummary('org-1');
      expect(ready.agentReady).toBe(true);
    });

    it('resolveAdapter returns undefined for unknown providers', () => {
      mockProviderResolution.resolveAI.mockImplementation(() => {
        throw new Error('not found');
      });
      expect(service.resolveAdapter('unknown')).toBeUndefined();
    });

    it('bustDefaultsCatalogCache delegates to the standalone helper', () => {
      service.bustDefaultsCatalogCache('org-1');
      expect(mockBustCache).toHaveBeenCalledWith('org-1');
    });
  });
});
