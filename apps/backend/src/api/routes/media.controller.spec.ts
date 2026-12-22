import 'reflect-metadata';
import { describe, it, expect, vi, afterEach } from 'vitest';

// The controller module imports the shared ioRedis client at load time; stub it so
// importing the controller never opens a real Redis connection.
vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: { get: vi.fn(), set: vi.fn(), keys: vi.fn(), del: vi.fn() },
}));

// The STT routes fetch the audio URL before paying for a transcription. Stub it
// so the budget-refusal test reaches AiMediaService without a network call.
vi.mock('@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch', () => ({
  safeFetch: vi.fn(async () => ({
    ok: true,
    headers: { get: () => null },
    arrayBuffer: async () => new ArrayBuffer(8),
  })),
}));

import { BadRequestException, HttpException, HttpStatus } from '@nestjs/common';
import { EXCEPTION_FILTERS_METADATA } from '@nestjs/common/constants';
import { CHECK_POLICIES_KEY } from '@postmill-ai/backend/services/auth/permissions/permissions.ability';
import { REQUIRE_PERMISSION_KEY } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';
import {
  AuthorizationActions,
  Sections,
} from '@postmill-ai/backend/services/auth/permissions/permission.exception.class';
import { MediaController } from './media.controller';
import { MediaCapabilityFilter } from './media-capability.filter';
import { MediaBudgetFilter } from './media-budget.filter';
// Import from the SAME module the controller catches against so `instanceof` holds.
import { BudgetExceeded } from '@postmill-ai/nestjs-libraries/ai/governance/errors';
import { DefaultNotConfiguredError } from '@postmill-ai/nestjs-libraries/ai/defaults/ai-defaults.service';

const org = { id: 'org-1' } as any;
const user = { id: 'user-1' } as any;

function build(
  defaultsOverride: Record<string, any> = {},
  serviceOverride: Record<string, any> = {},
  assistantOverride: Record<string, any> = {},
  notificationOverride: Record<string, any> = {}
) {
  const aiDefaults = {
    imageToImage: vi.fn().mockResolvedValue('https://cdn/out.png'),
    imageToImageResult: vi.fn().mockResolvedValue({
      image: 'https://cdn/out.png',
      storedFile: { id: 'file-1', path: 'https://cdn/out.png', name: 'out.png' },
    }),
    textToImageResult: vi.fn().mockResolvedValue({
      multi: false,
      image: 'https://cdn/gen.png',
      images: ['https://cdn/gen.png'],
    }),
    lowReasoningText: vi.fn().mockResolvedValue('a vivid cat'),
    textToVideo: vi.fn().mockResolvedValue('job-t2v'),
    imageToVideo: vi.fn().mockResolvedValue('job-i2v'),
    videoUpscale: vi.fn().mockResolvedValue('job-up'),
    videoBackground: vi.fn().mockResolvedValue('job-bg'),
    videoToVideo: vi.fn().mockResolvedValue('job-v2v'),
    textToMusic: vi.fn().mockResolvedValue('job-music'),
    videoAvatar: vi.fn().mockResolvedValue('job-avatar'),
    imageSlide: vi.fn().mockResolvedValue('https://cdn/slide.mp4'),
    ...defaultsOverride,
  };
  const aiMediaService: any = {
    urlToBase64Image: vi.fn().mockResolvedValue('data:image/png;base64,abc'),
    outpaintImage: vi.fn().mockResolvedValue('https://cdn/expanded.png'),
    outpaintPage: vi.fn().mockResolvedValue('https://cdn/expanded-page.png'),
    upscaleImage: vi.fn().mockResolvedValue('https://cdn/upscaled.png'),
    removeBackground: vi.fn().mockResolvedValue('https://cdn/nobg.png'),
    inpaintImage: vi.fn().mockResolvedValue('https://cdn/inpainted.png'),
    upscaleImageResult: vi.fn().mockResolvedValue({
      url: 'https://cdn/upscaled.png',
      storedFile: { id: 'file-1', path: 'https://cdn/upscaled.png', name: 'upscaled.png' },
    }),
    removeBackgroundResult: vi.fn().mockResolvedValue({
      url: 'https://cdn/nobg.png',
      storedFile: { id: 'file-1', path: 'https://cdn/nobg.png', name: 'nobg.png' },
    }),
    inpaintImageResult: vi.fn().mockResolvedValue({
      url: 'https://cdn/inpainted.png',
      storedFile: { id: 'file-1', path: 'https://cdn/inpainted.png', name: 'inpainted.png' },
    }),
    hasHostedStorageHeadroom: vi.fn().mockResolvedValue(true),
    saveUrlToFile: vi.fn().mockResolvedValue({
      id: 'file-1',
      path: 'http://localhost/uploads/file-1.png',
      name: 'generated-123.png',
    }),
    getJob: vi.fn(),
    magicGrab: vi.fn(),
    cleanupMagicGrab: vi.fn(),
    cleanupOutpaint: vi.fn(),
    ...serviceOverride,
  };
  const fileService = {
    getFileByPath: vi.fn().mockResolvedValue(null),
  };
  const designerAssistant = {
    generateCopy: vi.fn().mockResolvedValue({ variants: ['One', 'Two', 'Three'] }),
    getSuggestions: vi.fn().mockResolvedValue({ suggestions: [] }),
    ...assistantOverride,
  };
  const notificationService = {
    notify: vi.fn().mockResolvedValue(undefined),
    notifyGeneratedImageSaved: vi.fn().mockResolvedValue(undefined),
    notifyGeneratedImageNotSaved: vi.fn().mockResolvedValue(undefined),
    ...notificationOverride,
  };
  const storageService = {
    assertHostedStorageHeadroom: vi.fn().mockResolvedValue(undefined),
  };
  const permissionsService = {
    check: vi.fn().mockResolvedValue({ can: vi.fn().mockReturnValue(true) }),
  };
  const controller = new MediaController(
    aiDefaults as any,
    aiMediaService as any,
    {} as any, // _defaultsResolution
    fileService as any, // _fileService
    storageService as any,
    {} as any, // _stockMediaService
    {} as any, // _brandsService
    {} as any, // _videoSegmentTransform
    designerAssistant as any,
    notificationService as any,
    permissionsService as any
  );
  return { controller, aiDefaults, aiMediaService, fileService, designerAssistant, notificationService, storageService, permissionsService };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('MediaController — Designer AI-media routes', () => {
  describe('transform family', () => {
    it('image-to-image stores and returns the visible artifact id', async () => {
      const { controller, aiDefaults, aiMediaService } = build();
      const res = await controller.imageToImage(org, user, { imageUrl: 'https://x/a.png', prompt: 'make it blue' } as any);
      expect(aiDefaults.imageToImageResult).toHaveBeenCalledWith('org-1', 'make it blue', 'https://x/a.png', {
        userId: 'user-1',
        storeArtifact: true,
      });
      expect(res).toEqual({ url: 'https://cdn/out.png', fileId: 'file-1' });
      expect(aiMediaService.hasHostedStorageHeadroom).toHaveBeenCalledWith('org-1');
    });

    it('returns visible file ids for direct image edits', async () => {
      const { controller, aiMediaService, storageService } = build();

      await expect(controller.upscale(org, { imageUrl: '/source.png', scale: 4 } as any))
        .resolves.toEqual({ url: 'https://cdn/upscaled.png', fileId: 'file-1' });
      await expect(controller.removeBackground(org, { imageUrl: '/source.png' } as any))
        .resolves.toEqual({ url: 'https://cdn/nobg.png', fileId: 'file-1' });
      await expect(controller.inpaint(org, {
        imageUrl: '/source.png',
        maskUrl: '/mask.png',
        prompt: 'fill sky',
      } as any)).resolves.toEqual({ url: 'https://cdn/inpainted.png', fileId: 'file-1' });

      expect(aiMediaService.upscaleImageResult).toHaveBeenCalledWith('/source.png', {
        orgId: 'org-1',
        scale: 4,
        storeArtifact: true,
      });
      expect(aiMediaService.removeBackgroundResult).toHaveBeenCalledWith('/source.png', {
        orgId: 'org-1',
        storeArtifact: true,
      });
      expect(aiMediaService.inpaintImageResult).toHaveBeenCalledWith('/source.png', '/mask.png', 'fill sky', {
        orgId: 'org-1',
        storeArtifact: true,
      });
      expect(aiMediaService.hasHostedStorageHeadroom).toHaveBeenCalledTimes(3);
      expect(aiMediaService.hasHostedStorageHeadroom).toHaveBeenCalledWith('org-1');
    });

    it('keeps intermediate edit results out of the library', async () => {
      const { controller, aiMediaService, storageService } = build({}, {
        removeBackgroundResult: vi.fn().mockResolvedValue({ url: 'https://cdn/nobg.png' }),
      } as any);
      const res = await controller.removeBackground(org, {
        imageUrl: '/source.png',
        storeArtifact: false,
      } as any);

      expect(res).toEqual({ url: 'https://cdn/nobg.png' });
      expect(aiMediaService.removeBackgroundResult).toHaveBeenCalledWith('/source.png', {
        orgId: 'org-1',
        storeArtifact: false,
        persistJobArtifact: false,
      });
      expect(aiMediaService.hasHostedStorageHeadroom).not.toHaveBeenCalled();
    });

    it('keeps the provider result without a file id when hosted storage is full', async () => {
      const { controller, aiMediaService } = build({}, {
        removeBackgroundResult: vi.fn().mockResolvedValue({ url: 'https://cdn/nobg.png' }),
      } as any);
      aiMediaService.hasHostedStorageHeadroom.mockResolvedValue(false);

      await expect(controller.removeBackground(org, { imageUrl: '/source.png' } as any))
        .resolves.toEqual({ url: 'https://cdn/nobg.png' });
      expect(aiMediaService.removeBackgroundResult).toHaveBeenCalledWith('/source.png', {
        orgId: 'org-1',
        storeArtifact: false,
      });
    });

    it('keeps the edit available without a visible save when the storage plan is denied', async () => {
      const { controller, aiMediaService, permissionsService } = build({}, {
        removeBackgroundResult: vi.fn().mockResolvedValue({ url: 'https://cdn/nobg.png' }),
      } as any);
      permissionsService.check.mockResolvedValue({ can: vi.fn().mockReturnValue(false) });

      await expect(controller.removeBackground(org, { imageUrl: '/source.png' } as any))
        .resolves.toEqual({ url: 'https://cdn/nobg.png' });
      expect(aiMediaService.removeBackgroundResult).toHaveBeenCalledWith('/source.png', {
        orgId: 'org-1',
        storeArtifact: false,
      });
      expect(aiMediaService.hasHostedStorageHeadroom).not.toHaveBeenCalled();
    });

    it('does not report the source file when upscale falls back to its input', async () => {
      const { controller } = build({}, {
        upscaleImageResult: vi.fn().mockResolvedValue({ url: '/source.png' }),
      } as any);

      await expect(controller.upscale(org, {
        imageUrl: '/source.png',
        storeArtifact: true,
      } as any)).resolves.toEqual({ url: '/source.png' });
    });

    it('upscale-video delegates (org, videoUrl) and returns { id, status:pending }', async () => {
      const { controller, aiDefaults } = build();
      const res = await controller.upscaleVideo(org, user, { videoUrl: 'https://x/v.mp4' } as any);
      expect(aiDefaults.videoUpscale).toHaveBeenCalledWith('org-1', 'https://x/v.mp4', {
        userId: 'user-1',
      });
      expect(res).toEqual({ id: 'job-up', status: 'pending' });
    });

    it('remove-video-background delegates (org, videoUrl) and returns { id, status:pending }', async () => {
      const { controller, aiDefaults } = build();
      const res = await controller.removeVideoBackground(org, user, {
        videoUrl: 'https://x/v.mp4',
      } as any);
      expect(aiDefaults.videoBackground).toHaveBeenCalledWith('org-1', 'https://x/v.mp4', {
        model: undefined,
        userId: 'user-1',
      });
      expect(res).toEqual({ id: 'job-bg', status: 'pending' });
    });

    it('remove-video-background forwards an explicit model choice', async () => {
      const { controller, aiDefaults } = build();
      const res = await controller.removeVideoBackground(org, user, {
        videoUrl: 'https://x/v.mp4',
        model: 'lucataco/rembg-video',
      } as any);
      expect(aiDefaults.videoBackground).toHaveBeenCalledWith('org-1', 'https://x/v.mp4', {
        model: 'lucataco/rembg-video',
        userId: 'user-1',
      });
      expect(res).toEqual({ id: 'job-bg', status: 'pending' });
    });

    it('video-to-video delegates (org, prompt, videoUrl) and returns { id, status:pending }', async () => {
      const { controller, aiDefaults } = build();
      const res = await controller.videoToVideo(
        org,
        user,
        { videoUrl: 'https://x/v.mp4', prompt: 'noir' } as any,
      );
      expect(aiDefaults.videoToVideo).toHaveBeenCalledWith(
        'org-1',
        'noir',
        'https://x/v.mp4',
        { userId: 'user-1' },
      );
      expect(res).toEqual({ id: 'job-v2v', status: 'pending' });
    });

    it('video-segment-transform records the authenticated initiator', async () => {
      const { controller } = build();
      const transformSegment = vi.fn().mockResolvedValue('job-segment');
      (controller as any)._videoSegmentTransform = { transformSegment };
      const body = {
        videoUrl: 'https://x/v.mp4',
        prompt: 'noir',
        trimStartMs: 0,
        trimEndMs: 1000,
      };

      const res = await controller.videoSegmentTransform(org, user, body as any);

      expect(transformSegment).toHaveBeenCalledWith('org-1', { ...body, userId: 'user-1' });
      expect(res).toEqual({ id: 'job-segment', status: 'pending' });
    });

    it('maps DefaultNotConfiguredError to HTTP 409 CONFLICT', async () => {
      const { controller } = build({
        videoUpscale: vi.fn().mockRejectedValue(new DefaultNotConfiguredError('video-upscale')),
      });
      await expect(
        controller.upscaleVideo(org, user, { videoUrl: 'https://x/v.mp4' } as any)
      ).rejects.toMatchObject({ status: HttpStatus.CONFLICT });
    });
  });

  describe('designer assistant', () => {
    it('delegates copy generation with the org and bounded input', async () => {
      const { controller, designerAssistant } = build();
      const body = { kind: 'headline', prompt: 'Holiday sale', selectedText: 'Old headline' };
      await expect(controller.generateDesignerCopy(org, body as any)).resolves.toEqual({
        variants: ['One', 'Two', 'Three'],
      });
      expect(designerAssistant.generateCopy).toHaveBeenCalledWith('org-1', body);
    });

    it('delegates design suggestions with the org and context', async () => {
      const { controller, designerAssistant } = build();
      const body = { context: { type: 'text', text: 'Headline' } };
      await controller.getDesignerSuggestions(org, body as any);
      expect(designerAssistant.getSuggestions).toHaveBeenCalledWith('org-1', body);
    });
  });

  describe('generative family', () => {
    it('generate-video passes the original prompt unchanged when output is present', async () => {
      const { controller, aiDefaults } = build();
      const res = await controller.generateVideo(org, user, {
        prompt: 'a rocket launch',
        output: 'vertical',
      } as any);

      expect(aiDefaults.textToVideo).toHaveBeenCalledWith('org-1', 'a rocket launch', {
        userId: 'user-1',
      });
      expect(res).toEqual({ id: 'job-t2v', status: 'pending' });
    });

    it('generate-video forwards designer timeline ownership to the job', async () => {
      const { controller, aiDefaults } = build();
      const designTarget = {
        kind: 'clip' as const,
        outputIndex: 0,
        trackId: 'track-1',
        clipId: 'clip-1',
      };
      await controller.generateVideo(org, user, {
        prompt: 'a rocket launch',
        designId: 'design-1',
        designTarget,
      } as any);

      expect(aiDefaults.textToVideo).toHaveBeenCalledWith('org-1', 'a rocket launch', {
        designId: 'design-1',
        designTarget,
        userId: 'user-1',
      });
    });

    it('generate-video does not pad an image-to-video prompt with output aspect prose', async () => {
      const { controller, aiDefaults } = build();
      const res = await controller.generateVideo(org, user, {
        prompt: 'animate this scene',
        output: 'horizontal',
        imageUrl: 'https://x/first.png',
      } as any);

      expect(aiDefaults.imageToVideo).toHaveBeenCalledWith(
        'org-1',
        'animate this scene',
        'https://x/first.png',
        { userId: 'user-1' }
      );
      expect(res).toEqual({ id: 'job-i2v', status: 'pending' });
    });

    it('generate-music delegates (org, prompt) and returns { id, status:pending }', async () => {
      const { controller, aiDefaults } = build();
      const res = await controller.generateMusic(org, user, { prompt: 'lofi beat' } as any);
      expect(aiDefaults.textToMusic).toHaveBeenCalledWith('org-1', 'lofi beat', {
        userId: 'user-1',
      });
      expect(res).toEqual({ id: 'job-music', status: 'pending' });
    });

    it('generate-avatar delegates (org, script, { imageUrl }) and returns { id, status:pending }', async () => {
      const { controller, aiDefaults } = build();
      const res = await controller.generateAvatar(org, user, {
        script: 'hi there',
        imageUrl: 'https://x/p.png',
      } as any);
      expect(aiDefaults.videoAvatar).toHaveBeenCalledWith('org-1', 'hi there', {
        imageUrl: 'https://x/p.png',
        userId: 'user-1',
      });
      expect(res).toEqual({ id: 'job-avatar', status: 'pending' });
    });

    it('generate-slide delegates (org, prompt, imageUrls) and returns { id, status:pending }', async () => {
      const { controller, aiDefaults } = build();
      const res = await controller.generateSlide(org, user, {
        prompt: 'trip',
        imageUrls: ['https://x/1.png'],
      } as any);
      expect(aiDefaults.imageSlide).toHaveBeenCalledWith('org-1', 'trip', ['https://x/1.png'], {
        userId: 'user-1',
        fitMode: undefined,
        aspect: undefined,
        width: undefined,
        height: undefined,
      });
      expect(res).toEqual({ id: 'https://cdn/slide.mp4', status: 'pending' });
    });

    it('generate-slide forwards the fit/aspect/canvas fields', async () => {
      const { controller, aiDefaults } = build();
      const res = await controller.generateSlide(org, user, {
        prompt: 'trip',
        fitMode: 'contain',
        aspect: 'wide',
        width: 1920,
        height: 1080,
      } as any);
      expect(aiDefaults.imageSlide).toHaveBeenCalledWith('org-1', 'trip', undefined, {
        userId: 'user-1',
        fitMode: 'contain',
        aspect: 'wide',
        width: 1920,
        height: 1080,
      });
      expect(res).toEqual({ id: 'https://cdn/slide.mp4', status: 'pending' });
    });

    it('generate-slide substitutes a default topic for an images-only slideshow', async () => {
      const { controller, aiDefaults } = build();
      const res = await controller.generateSlide(org, user, {
        imageUrls: ['https://x/1.png'],
      } as any);
      expect(aiDefaults.imageSlide).toHaveBeenCalledWith(
        'org-1',
        'A short slideshow showcasing the provided images.',
        ['https://x/1.png'],
        {
          userId: 'user-1',
          fitMode: undefined,
          aspect: undefined,
          width: undefined,
          height: undefined,
        },
      );
      expect(res).toEqual({ id: 'https://cdn/slide.mp4', status: 'pending' });
    });

    it('generate-slide 400s when neither prompt nor images are given', async () => {
      const { controller, aiDefaults } = build();
      await expect(controller.generateSlide(org, user, {} as any)).rejects.toThrow(
        BadRequestException,
      );
      expect(aiDefaults.imageSlide).not.toHaveBeenCalled();
    });

    it('maps DefaultNotConfiguredError to HTTP 409 CONFLICT', async () => {
      const { controller } = build({
        imageSlide: vi.fn().mockRejectedValue(new DefaultNotConfiguredError('image-slide')),
      });
      await expect(
        controller.generateSlide(org, user, { prompt: 'x' } as any)
      ).rejects.toMatchObject({ status: HttpStatus.CONFLICT });
    });

    it('outpaint opts out of central storage for the caller-owned canvas flow', async () => {
      const { controller, aiMediaService } = build();
      const res = await controller.outpaint(org, {
        imageUrl: 'https://x/a.png',
        mode: 'zoom-2x',
        prompt: 'more sky',
      } as any);
      expect(aiMediaService.outpaintImage).toHaveBeenCalledWith(
        'https://x/a.png',
        'zoom-2x',
        'more sky',
        { orgId: 'org-1', storeArtifact: false, persistJobArtifact: false }
      );
      expect(res).toEqual({ url: 'https://cdn/expanded.png' });
    });

    it('whole-page outpaint delegates the mask and optional prompt without accepting a model', async () => {
      const { controller, aiMediaService } = build();
      const res = await controller.outpaintPage(org, {
        imageUrl: 'https://x/page.png',
        maskUrl: 'https://x/mask.png',
        prompt: 'more studio backdrop',
      });
      expect(aiMediaService.outpaintPage).toHaveBeenCalledWith(
        'https://x/page.png',
        'https://x/mask.png',
        'more studio backdrop',
        { orgId: 'org-1' }
      );
      expect(res).toEqual({ url: 'https://cdn/expanded-page.png' });
    });

    it('magic-grab returns the reconstructed background without persisting a subject copy', async () => {
      const { controller, aiMediaService } = build({}, {
        magicGrab: vi.fn().mockResolvedValue({
          background: { url: '/uploads/org/background.png', fileId: 'background-file' },
        }),
      });
      const res = await controller.magicGrab(org, user, {
        imageUrl: 'https://x/original.png',
        cutoutUrl: 'https://x/cutout.png',
        maskUrl: '/uploads/org/mask.png',
      });
      expect(aiMediaService.magicGrab).toHaveBeenCalledWith(
        'https://x/original.png',
        'https://x/cutout.png',
        '/uploads/org/mask.png',
        { orgId: 'org-1', userId: 'user-1' }
      );
      expect(res).toEqual({
        background: { url: '/uploads/org/background.png', fileId: 'background-file' },
      });
    });

    it('magic-grab cleanup delegates an org-scoped temporary background deletion', async () => {
      const { controller, aiMediaService } = build();

      await expect(controller.cleanupMagicGrab(org, { fileId: 'background-file' }))
        .resolves.toEqual({ success: true });
      expect(aiMediaService.cleanupMagicGrab).toHaveBeenCalledWith('background-file', 'org-1');
    });

    it('outpaint cleanup delegates an org-scoped internal asset deletion', async () => {
      const { controller, aiMediaService } = build();

      await expect(controller.cleanupOutpaint(org, { fileId: 'expansion-file' }))
        .resolves.toEqual({ success: true });
      expect(aiMediaService.cleanupOutpaint).toHaveBeenCalledWith('expansion-file', 'org-1');
    });

    it('generate-image returns { output: <base64 dataUrl> }', async () => {
      const { controller, aiDefaults, aiMediaService } = build();

      const res = await controller.generateImage(org, user, 'a cat');

      expect(aiDefaults.textToImageResult).toHaveBeenCalledWith('org-1', 'a cat', { userId: 'user-1' });
      expect(aiMediaService.urlToBase64Image).toHaveBeenCalledWith('https://cdn/gen.png', 'org-1');
      expect(res).toEqual({ output: 'data:image/png;base64,abc' });
    });

    it('generate-image-with-prompt persists and returns { id, path, name }', async () => {
      const { controller, aiMediaService, notificationService } = build();

      const res = await controller.generateImageFromText(org, user, 'a cat');

      expect(aiMediaService.saveUrlToFile).toHaveBeenCalledWith(
        'org-1',
        'data:image/png;base64,abc',
        'generated'
      );
      expect(notificationService.notifyGeneratedImageNotSaved).not.toHaveBeenCalled();
      expect(res).toEqual({
        id: 'file-1',
        path: 'http://localhost/uploads/file-1.png',
        name: 'generated-123.png',
      });
    });

    it('reuses the file stored by the media service without downloading or saving twice', async () => {
      const storedFile = {
        id: 'stored-file',
        path: 'http://localhost/uploads/stored.png',
        name: 'ai-image-1.png',
      };
      const { controller, aiMediaService, notificationService } = build({
        textToImageResult: vi.fn().mockResolvedValue({
          multi: false,
          image: storedFile.path,
          images: [storedFile.path],
          storedFile,
        }),
      });

      const res = await controller.generateImageFromText(org, user, 'a cat');

      expect(res).toEqual(storedFile);
      expect(aiMediaService.urlToBase64Image).not.toHaveBeenCalled();
      expect(aiMediaService.saveUrlToFile).not.toHaveBeenCalled();
      expect(notificationService.notifyGeneratedImageSaved).toHaveBeenCalledWith(
        'org-1',
        'user-1',
        storedFile,
      );
    });

    it('does not save a second copy when the first save outcome is uncertain', async () => {
      const { controller, aiMediaService, notificationService } = build({
        textToImageResult: vi.fn().mockResolvedValue({
          multi: false,
          image: 'https://cdn/gen.png',
          images: ['https://cdn/gen.png'],
          storageUncertain: true,
        }),
      });

      await expect(controller.generateImageFromText(org, user, 'a cat'))
        .rejects.toMatchObject({ status: HttpStatus.INTERNAL_SERVER_ERROR });
      expect(aiMediaService.urlToBase64Image).not.toHaveBeenCalled();
      expect(aiMediaService.saveUrlToFile).not.toHaveBeenCalled();
      expect(notificationService.notifyGeneratedImageNotSaved).toHaveBeenCalledWith(
        'org-1',
        'user-1',
        'save-failed',
      );
    });

    it('leaves a persistent in-app notification linking to the saved image', async () => {
      const { controller, notificationService } = build();

      await controller.generateImageFromText(org, user, 'a cat');

      expect(notificationService.notifyGeneratedImageSaved).toHaveBeenCalledWith(
        'org-1',
        'user-1',
        {
          id: 'file-1',
          path: 'http://localhost/uploads/file-1.png',
          name: 'generated-123.png',
        }
      );
    });

    it('still returns the saved image when the ready notification fails', async () => {
      const { controller } = build({}, {}, {}, {
        notifyGeneratedImageSaved: vi.fn().mockRejectedValue(new Error('notification down')),
      });

      const res = await controller.generateImageFromText(org, user, 'a cat');

      expect(res).toEqual({
        id: 'file-1',
        path: 'http://localhost/uploads/file-1.png',
        name: 'generated-123.png',
      });
    });

    it('records no success notice when saving the image to Files fails', async () => {
      const { controller, aiMediaService, notificationService } = build();
      aiMediaService.saveUrlToFile.mockRejectedValue(new Error('storage down'));

      await expect(
        controller.generateImageFromText(org, user, 'a cat')
      ).rejects.toThrow('storage down');

      expect(notificationService.notifyGeneratedImageSaved).not.toHaveBeenCalled();
    });

    it('leaves a requester-targeted notice when the paid image cannot be saved over quota', async () => {
      const { controller, notificationService } = build({}, {
        saveUrlToFile: vi.fn().mockRejectedValue(
          new HttpException('Hosted storage limit reached.', HttpStatus.PAYMENT_REQUIRED)
        ),
      });

      await expect(
        controller.generateImageFromText(org, user, 'a cat')
      ).rejects.toThrow('Hosted storage limit reached.');
      expect(notificationService.notifyGeneratedImageNotSaved).toHaveBeenCalledWith(
        'org-1',
        'user-1',
        'storage-quota'
      );
    });

    it('leaves the same notice when a save fails for a non-quota reason', async () => {
      const { controller, notificationService } = build({}, {
        saveUrlToFile: vi.fn().mockRejectedValue(new Error('storage down')),
      });

      await expect(
        controller.generateImageFromText(org, user, 'a cat')
      ).rejects.toThrow('storage down');
      expect(notificationService.notifyGeneratedImageNotSaved).toHaveBeenCalledWith(
        'org-1',
        'user-1',
        'save-failed'
      );
    });

    it('still surfaces the save error when the loss notice itself fails', async () => {
      const { controller } = build({}, {
        saveUrlToFile: vi.fn().mockRejectedValue(new Error('storage down')),
      }, {}, {
        notifyGeneratedImageNotSaved: vi.fn().mockRejectedValue(new Error('notifications down')),
      });

      await expect(
        controller.generateImageFromText(org, user, 'a cat')
      ).rejects.toThrow('storage down');
    });

    it('records no loss notice when generation is refused before it is billed', async () => {
      const { controller, notificationService } = build();
      vi.spyOn(controller as any, '_generateImageResult').mockRejectedValue(
        new Error('refused before billing')
      );

      await expect(
        controller.generateImageFromText(org, user, 'a cat')
      ).rejects.toThrow('refused before billing');
      expect(notificationService.notifyGeneratedImageNotSaved).not.toHaveBeenCalled();
    });

    it('rewrites a terse prompt but keeps the original request alongside', async () => {
      const { controller, aiDefaults } = build();

      await controller.generateImageFromText(org, user, 'a cat');

      expect(aiDefaults.lowReasoningText).toHaveBeenCalled();
      expect(aiDefaults.textToImageResult).toHaveBeenCalledWith(
        'org-1',
        'a vivid cat\nOriginal request: a cat',
        { userId: 'user-1', storeArtifact: true },
      );
    });

    it('skips the rewrite when the prompt is already detailed', async () => {
      const detailed =
        'A ginger cat wearing a tiny knitted sweater, sitting on a windowsill in warm evening light, shallow depth of field, photorealistic, 85mm lens';
      const { controller, aiDefaults } = build();

      await controller.generateImageFromText(org, user, detailed);

      expect(aiDefaults.lowReasoningText).not.toHaveBeenCalled();
      expect(aiDefaults.textToImageResult).toHaveBeenCalledWith(
        'org-1',
        detailed,
        { userId: 'user-1', storeArtifact: true },
      );
    });

    it('falls back to the original prompt when the rewrite fails', async () => {
      const { controller, aiDefaults } = build({
        lowReasoningText: vi.fn().mockRejectedValue(new DefaultNotConfiguredError('low-reasoning')),
      });

      const res = await controller.generateImageFromText(org, user, 'a cat');

      expect(aiDefaults.textToImageResult).toHaveBeenCalledWith(
        'org-1',
        'a cat',
        { userId: 'user-1', storeArtifact: true },
      );
      expect(res).toEqual(
        expect.objectContaining({ id: 'file-1', name: 'generated-123.png' })
      );
    });

    it('records a requester-targeted loss notice when the result download fails after billing', async () => {
      const { controller, aiMediaService, notificationService } = build({}, {
        urlToBase64Image: vi.fn().mockRejectedValue(new Error('Image download failed (502)')),
      });

      await expect(
        controller.generateImageFromText(org, user, 'a cat')
      ).rejects.toThrow('Image download failed (502)');

      expect(aiMediaService.saveUrlToFile).not.toHaveBeenCalled();
      expect(notificationService.notifyGeneratedImageNotSaved).toHaveBeenCalledWith(
        'org-1',
        'user-1',
        'download-failed'
      );
    });

    it('still surfaces the download failure when the loss notice cannot be persisted', async () => {
      const { controller, notificationService } = build({}, {
        urlToBase64Image: vi.fn().mockRejectedValue(new Error('Image download failed (502)')),
      });
      notificationService.notifyGeneratedImageNotSaved.mockRejectedValueOnce(new Error('notify down'));

      await expect(
        controller.generateImageFromText(org, user, 'a cat')
      ).rejects.toThrow('Image download failed (502)');
    });

    it('records a loss notice when saving the downloaded image fails', async () => {
      const { controller, notificationService } = build({}, {
        saveUrlToFile: vi.fn().mockRejectedValue(new Error('write failed')),
      });

      await expect(
        controller.generateImageFromText(org, user, 'a cat')
      ).rejects.toThrow('write failed');

      expect(notificationService.notifyGeneratedImageNotSaved).toHaveBeenCalledWith(
        'org-1',
        'user-1',
        'save-failed'
      );
    });

    it('does not record a loss notice when the provider call fails before billing', async () => {
      const { controller, notificationService } = build({
        textToImageResult: vi.fn().mockRejectedValue(new DefaultNotConfiguredError('text-to-image')),
      });

      await expect(
        controller.generateImageFromText(org, user, 'a cat')
      ).rejects.toMatchObject({ status: HttpStatus.CONFLICT });

      expect(notificationService.notifyGeneratedImageNotSaved).not.toHaveBeenCalled();
    });
  });

  describe('generate-image-with-prompt quota gate', () => {
    it('gates on hosted storage so a full org is refused before the provider runs', () => {
      const policies = Reflect.getMetadata(
        CHECK_POLICIES_KEY,
        MediaController.prototype.generateImageFromText
      );

      // The hosted-storage policy must be checked first: a full org gets a
      // storage-specific 402 instead of paying for an image it cannot save.
      expect(policies).toEqual([
        [AuthorizationActions.Create, Sections.STORAGE],
        [AuthorizationActions.Create, Sections.MEDIA],
      ]);
    });

    it('refuses an over-cap platform org before the provider call', async () => {
      const {
        controller,
        aiDefaults,
        aiMediaService,
        notificationService,
        storageService,
      } = build();
      storageService.assertHostedStorageHeadroom.mockRejectedValue(
        new HttpException('Hosted storage limit reached.', 402)
      );

      await expect(
        controller.generateImageFromText(org, user, 'a cat')
      ).rejects.toMatchObject({ status: 402 });

      expect(storageService.assertHostedStorageHeadroom).toHaveBeenCalledWith(
        'org-1',
        null
      );
      expect(aiDefaults.lowReasoningText).not.toHaveBeenCalled();
      expect(aiDefaults.textToImageResult).not.toHaveBeenCalled();
      expect(aiMediaService.saveUrlToFile).not.toHaveBeenCalled();
      expect(notificationService.notify).not.toHaveBeenCalled();
    });

    it('checks hosted headroom on the platform destination before billing', async () => {
      const { controller, aiDefaults, storageService } = build();

      await controller.generateImageFromText(org, user, 'a cat');

      expect(storageService.assertHostedStorageHeadroom).toHaveBeenCalledWith(
        'org-1',
        null
      );
      expect(aiDefaults.textToImageResult).toHaveBeenCalledTimes(1);
    });
  });

  describe('voiceover-script', () => {
    it('writes a script with the org low-reasoning default and returns { script }', async () => {
      const { controller, aiDefaults } = build();

      const res = await controller.voiceoverScript(org, { topic: 'our spring sale' } as any);

      expect(aiDefaults.lowReasoningText).toHaveBeenCalledWith(
        'org-1',
        expect.stringContaining('our spring sale')
      );
      expect(res).toEqual({ script: 'a vivid cat' });
    });

    it('maps DefaultNotConfiguredError to HTTP 409 CONFLICT', async () => {
      const { controller } = build({
        lowReasoningText: vi.fn().mockRejectedValue(new DefaultNotConfiguredError('low-reasoning')),
      });
      await expect(
        controller.voiceoverScript(org, { topic: 'x' } as any)
      ).rejects.toMatchObject({ status: HttpStatus.CONFLICT });
    });
  });

  describe('text-to-speech', () => {
    it('threads voice and instructions through to the service', async () => {
      const { controller, aiMediaService } = build();
      aiMediaService.textToSpeechAndSave = vi.fn().mockResolvedValue({ id: 'f1', path: '/u/f1.mp3', name: 'voiceover-1.mp3' });

      const res = await controller.textToSpeech(org, user, 'hello world', 'coral', 'warm and slow');

      expect(aiMediaService.textToSpeechAndSave).toHaveBeenCalledWith('hello world', {
        orgId: 'org-1',
        userId: 'user-1',
        voice: 'coral',
        instructions: 'warm and slow',
      });
      expect(res).toEqual({ id: 'f1', path: '/u/f1.mp3', name: 'voiceover-1.mp3' });
    });

    it('threads an optional provider pin through to the service', async () => {
      const { controller, aiMediaService } = build();
      aiMediaService.textToSpeechAndSave = vi.fn().mockResolvedValue({ id: 'f1', path: '/u/f1.mp3', name: 'voiceover-1.mp3' });

      await controller.textToSpeech(org, user, 'hello world', 'coral', undefined, 'elevenlabs');

      expect(aiMediaService.textToSpeechAndSave).toHaveBeenCalledWith('hello world', {
        orgId: 'org-1',
        userId: 'user-1',
        voice: 'coral',
        instructions: undefined,
        provider: 'elevenlabs',
      });
    });

    it('rejects an empty script', async () => {
      const { controller } = build();
      await expect(controller.textToSpeech(org, user, '   ')).rejects.toMatchObject({
        status: HttpStatus.BAD_REQUEST,
      });
    });
  });

  describe('generation-providers', () => {
    it('delegates a valid operation to the service and returns its shape', async () => {
      const { controller, aiMediaService } = build();
      aiMediaService.listGenerationProviders = vi.fn().mockResolvedValue({
        providers: [{ identifier: 'openai', name: 'OpenAI' }],
        default: { providerId: 'openai', model: 'gpt-image-1' },
      });

      const res = await controller.listGenerationProviders(org, 'image');

      expect(aiMediaService.listGenerationProviders).toHaveBeenCalledWith('org-1', 'image');
      expect(res).toEqual({
        providers: [{ identifier: 'openai', name: 'OpenAI' }],
        default: { providerId: 'openai', model: 'gpt-image-1' },
      });
    });

    it('rejects a missing or unknown operation with a 400', async () => {
      const { controller, aiMediaService } = build();
      aiMediaService.listGenerationProviders = vi.fn();

      await expect(controller.listGenerationProviders(org, undefined)).rejects.toMatchObject({
        status: HttpStatus.BAD_REQUEST,
      });
      await expect(controller.listGenerationProviders(org, 'stt')).rejects.toMatchObject({
        status: HttpStatus.BAD_REQUEST,
      });
      expect(aiMediaService.listGenerationProviders).not.toHaveBeenCalled();
    });
  });

  describe('getMediaJob', () => {
    it('requires media:read in addition to the MEDIA read billing policy', () => {
      expect(
        Reflect.getMetadata(REQUIRE_PERMISSION_KEY, MediaController.prototype.getMediaJob)
      ).toEqual({ resource: 'media', action: 'read' });
      expect(
        Reflect.getMetadata(CHECK_POLICIES_KEY, MediaController.prototype.getMediaJob)
      ).toEqual([[AuthorizationActions.Read, Sections.MEDIA]]);
    });

    it('returns the landed File id and safe canonical playback metadata', async () => {
      const { controller, aiMediaService, fileService } = build();
      aiMediaService.getJob.mockResolvedValue({
        id: 'job-1',
        organizationId: 'org-1',
        status: 'completed',
        artifactUrl: '/uploads/video-job-1.mp4',
        error: null,
      });
      fileService.getFileByPath.mockResolvedValue({
        id: 'file-9',
        path: '/uploads/video-job-1.mp4',
        type: 'video',
        metadata: {
          dimensions: { width: 1280, height: 720 },
          durationMs: 5000,
          mime: 'video/mp4',
          prompt: 'private prompt',
        },
      });

      const res = await controller.getMediaJob(org, 'job-1');

      expect(fileService.getFileByPath).toHaveBeenCalledWith(
        'org-1',
        '/uploads/video-job-1.mp4',
      );
      expect(res).toEqual({
        id: 'job-1',
        status: 'completed',
        artifactUrl: '/uploads/video-job-1.mp4',
        fileId: 'file-9',
        fileType: 'video',
        queueArtifact: false,
        metadata: {
          dimensions: { width: 1280, height: 720 },
          durationMs: 5000,
          mime: 'video/mp4',
        },
        error: null,
      });
    });

    it('does not look up files for a pending job (fileId null)', async () => {
      const { controller, aiMediaService, fileService } = build();
      aiMediaService.getJob.mockResolvedValue({
        id: 'job-2',
        organizationId: 'org-1',
        status: 'pending',
        artifactUrl: 'pending://pred-1',
        error: null,
      });

      const res = await controller.getMediaJob(org, 'job-2');

      expect(fileService.getFileByPath).not.toHaveBeenCalled();
      expect(res.fileId).toBeNull();
      expect(res.metadata).toBeNull();
    });

    it('404s for another org’s job', async () => {
      const { controller, aiMediaService } = build();
      aiMediaService.getJob.mockResolvedValue({
        id: 'job-3',
        organizationId: 'org-OTHER',
        status: 'completed',
        artifactUrl: '/uploads/x.mp4',
      });

      await expect(controller.getMediaJob(org, 'job-3')).rejects.toMatchObject({
        status: HttpStatus.NOT_FOUND,
      });
    });
  });
});

// KAN-1650: AiMediaService checks the budget before the adapter try/catch, so
// BudgetExceeded escapes the service. A classic media route that only carried
// MediaCapabilityFilter handed it to the global SentryReportFilter — a 500 and
// a Sentry issue. It must answer the same 429 BudgetExceeded envelope as the
// other budget-aware AI surfaces.
describe('MediaController — budget refusal wiring', () => {
  const makeHost = () => {
    const json = vi.fn();
    const status = vi.fn().mockReturnValue({ json });
    const response = { status, json };
    return {
      host: {
        switchToHttp: () => ({ getResponse: () => response }),
      } as any,
      status,
      json,
    };
  };

  it('attaches the budget-refusal filter to the controller', () => {
    const filters =
      Reflect.getMetadata(EXCEPTION_FILTERS_METADATA, MediaController) ?? [];

    expect(filters).toContain(MediaCapabilityFilter);
    expect(filters).toContain(MediaBudgetFilter);
  });

  it('answers a budget refusal from the classic STT route with 429', async () => {
    const refusal = new BudgetExceeded('org_budget_exceeded', 'media', 'org-1');
    const { controller } = build(
      {},
      { speechToText: vi.fn().mockRejectedValue(refusal) },
    );

    // The refusal escapes the handler untouched — no route-level wrapping — so
    // the registered filter is what decides the response.
    await expect(
      controller.speechToText(org, user, 'https://cdn.example/a.mp3'),
    ).rejects.toBe(refusal);

    const { host, status, json } = makeHost();
    new MediaBudgetFilter().catch(refusal, host);

    expect(status).toHaveBeenCalledWith(429);
    expect(json).toHaveBeenCalledWith({
      statusCode: 429,
      error: 'BudgetExceeded',
      message: 'org_budget_exceeded',
    });
  });
});
