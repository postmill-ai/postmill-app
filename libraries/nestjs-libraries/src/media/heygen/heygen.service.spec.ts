import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HeyGenService } from './heygen.service';
import { UnknownCompletionError } from '@postmill-ai/nestjs-libraries/database/prisma/media-providers/media-job-lifecycle.service';

const { mockSubmitHeyGenTts, mockSafeFetch, mockRedisGet, mockRedisSet } = vi.hoisted(() => ({
  mockSubmitHeyGenTts: vi.fn(),
  mockSafeFetch: vi.fn(),
  mockRedisGet: vi.fn(),
  mockRedisSet: vi.fn(),
}));

vi.mock('@postmill-ai/provider-heygen/v1', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@postmill-ai/provider-heygen/v1')>()),
  submitHeyGenTts: (...args: any[]) => mockSubmitHeyGenTts(...args),
}));

vi.mock('@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch', () => ({
  safeFetch: (...args: any[]) => mockSafeFetch(...args),
}));

vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: { get: mockRedisGet, set: mockRedisSet },
}));

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeService() {
  let jobNumber = 0;
  const job = {
    id: 'job-1',
    organizationId: 'org-1',
    provider: 'heygen',
    operation: 'avatar',
    folderId: 'folder-1',
  };
  const orgMediaProviderSettings = {
    getConfigForProvider: vi.fn().mockResolvedValue({ credentials: { apiKey: 'heygen-key' }, version: 'v1' }),
  };
  const lifecycle = {
    createPendingJob: vi.fn().mockImplementation(async (input) => ({
      ...job,
      id: `job-${++jobNumber}`,
      operation: input.operation,
      folderId: input.folderId,
    })),
    completeJob: vi.fn().mockResolvedValue(true),
    attachProviderJob: vi.fn().mockResolvedValue(undefined),
    webhookUrlFor: vi.fn().mockImplementation((jobId: string) => `https://postmill.example/media-jobs/webhook/${jobId}/token`),
    failJob: vi.fn().mockResolvedValue(undefined),
  };
  const fileService = {
    getFileById: vi.fn().mockImplementation(async (_orgId: string, fileId: string) => ({
      id: fileId,
      path: fileId === 'photo-1' ? 'photo.png' : 'video.mp4',
      folderId: null,
    })),
  };
  const storageAdapter = {
    readFile: vi.fn().mockResolvedValue(Buffer.from('image-bytes')),
    getFileUrl: vi.fn().mockReturnValue('https://cdn.postmill.example/source.mp4'),
  };
  const storage = {
    getLocalAdapterForOrg: vi.fn().mockResolvedValue(storageAdapter),
    resolveAdapterForFolder: vi.fn(),
    resolveAdapterForFile: vi.fn().mockResolvedValue({ adapter: storageAdapter, configId: null }),
  };
  const aiSettings = {
    updateMediaJob: vi.fn().mockResolvedValue(undefined),
  };
  const budget = {
    checkBudget: vi.fn().mockResolvedValue({ allowed: true, reservationId: 'res-heygen' }),
    recordSpend: vi.fn().mockResolvedValue(undefined),
    releaseReservation: vi.fn().mockResolvedValue(undefined),
  };
  const service = new HeyGenService(
    orgMediaProviderSettings as never,
    lifecycle as never,
    aiSettings as never,
    storage as never,
    fileService as never,
    budget as never,
  );
  return { service, lifecycle, fileService, storageAdapter, aiSettings, budget };
}

describe('HeyGenService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSafeFetch.mockReset();
    mockRedisGet.mockResolvedValue(null);
    mockRedisSet.mockResolvedValue('OK');
    mockSubmitHeyGenTts.mockResolvedValue({
      artifactUrl: 'https://cdn.heygen/voice.mp3',
      durationSeconds: 2.5,
    });
  });

  it('completes voiceover directly from the v3 speech API audio URL', async () => {
    const { service, lifecycle } = makeService();

    await expect(service.textToSpeech('org-1', 'user-1', {
      voiceId: 'voice-1',
      text: 'Fresh coffee, beautifully brewed.',
      folderId: 'folder-1',
    })).resolves.toEqual({ jobId: 'job-1' });

    expect(mockSubmitHeyGenTts).toHaveBeenCalledWith(expect.any(Function), {
      apiKey: 'heygen-key',
      voiceId: 'voice-1',
      text: 'Fresh coffee, beautifully brewed.',
    });
    expect(lifecycle.completeJob).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'job-1' }),
      'https://cdn.heygen/voice.mp3',
      { provider: 'heygen', mime: 'audio/mpeg', durationSeconds: 2.5 },
      'folder-1',
    );
    expect(lifecycle.attachProviderJob).not.toHaveBeenCalled();
    expect(lifecycle.failJob).not.toHaveBeenCalled();
  });

  it('maps v3 avatar looks into the existing picker response and caches it', async () => {
    const { service } = makeService();
    mockSafeFetch.mockResolvedValue(json({
      data: [{ id: 'look-1', name: 'Ann', gender: 'female', preview_image_url: 'https://cdn.heygen/ann.jpg', status: 'completed' }],
      has_more: false,
    }));

    await expect(service.listAvatars('org-1')).resolves.toEqual({
      avatars: [{ avatarId: 'look-1', name: 'Ann', gender: 'female', previewImageUrl: 'https://cdn.heygen/ann.jpg' }],
      talkingPhotos: [],
    });
    expect(mockSafeFetch).toHaveBeenCalledWith(
      'https://api.heygen.com/v3/avatars/looks?limit=50',
      expect.objectContaining({ timeoutMs: 120_000 }),
    );
    expect(mockRedisSet).toHaveBeenCalledWith('heygen:v3:avatars:org-1', expect.any(String), 'EX', 3600);
  });

  it('maps active private and public v3 voices into the existing picker response', async () => {
    const { service } = makeService();
    mockSafeFetch.mockImplementation((url) => {
      const type = new URL(String(url)).searchParams.get('type');
      return Promise.resolve(json({
        data: [{
          voice_id: type === 'private' ? 'voice-private' : 'voice-public',
          name: type === 'private' ? 'Private voice' : 'Public voice',
          language: 'en',
          status: 'ACTIVE',
          preview_audio_url: 'https://cdn.heygen/preview.wav',
        }],
        has_more: false,
      }));
    });

    const result = await service.listVoices('org-1');

    expect(result.voices).toEqual([
      {
        voiceId: 'voice-private',
        name: 'Private voice',
        language: 'en',
        gender: null,
        previewAudio: 'https://cdn.heygen/preview.wav',
        supportPause: false,
        emotionSupport: false,
      },
      expect.objectContaining({ voiceId: 'voice-public', name: 'Public voice' }),
    ]);
    expect(mockSafeFetch).toHaveBeenCalledTimes(2);
    expect(mockRedisGet).not.toHaveBeenCalled();
    expect(mockRedisSet).not.toHaveBeenCalled();
  });

  it('submits a v3 studio storyboard with mapped scenes, backgrounds, output, and callback', async () => {
    const { service, lifecycle } = makeService();
    mockSafeFetch.mockResolvedValue(json({ data: { video_id: 'video-1', status: 'pending' } }));

    await expect(service.createAvatarVideo('org-1', 'user-1', {
      title: 'Launch',
      dimension: { width: 720, height: 1280 },
      folderId: 'folder-1',
      scenes: [
        {
          avatarId: 'look-1',
          voiceId: 'voice-1',
          inputText: 'Scene one',
          background: { type: 'color', color: '#112233' },
        },
        {
          avatarId: 'look-2',
          voiceId: 'voice-2',
          inputText: 'Scene two',
          background: { type: 'image', fileId: 'background-1' },
        },
      ],
    })).resolves.toEqual({ jobId: 'job-1' });

    expect(mockSafeFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockSafeFetch.mock.calls[0];
    expect(url).toBe('https://api.heygen.com/v3/videos');
    expect(JSON.parse(init.body)).toEqual({
      type: 'studio',
      scenes: [
        {
          type: 'avatar_video',
          input: {
            type: 'avatar',
            avatar_id: 'look-1',
            script: 'Scene one',
            voice_id: 'voice-1',
            background: { type: 'color', color: '#112233' },
          },
        },
        {
          type: 'avatar_video',
          input: {
            type: 'avatar',
            avatar_id: 'look-2',
            script: 'Scene two',
            voice_id: 'voice-2',
            background: { type: 'image', source: { type: 'url', url: 'https://cdn.postmill.example/source.mp4' } },
          },
        },
      ],
      aspect_ratio: '9:16',
      resolution: '720p',
      title: 'Launch',
      callback_url: 'https://postmill.example/media-jobs/webhook/job-1/token',
      callback_id: 'job-1',
    });
    expect(lifecycle.createPendingJob).toHaveBeenCalledTimes(1);
    expect(lifecycle.attachProviderJob).toHaveBeenCalledWith('job-1', 'video:video-1', 'org-1');
  });

  it('maps supported storyboard speed into v3 voice_settings', async () => {
    const { service } = makeService();
    mockSafeFetch.mockResolvedValue(json({ data: { video_id: 'video-speed', status: 'pending' } }));

    await service.createAvatarVideo('org-1', 'user-1', {
      scenes: [{ avatarId: 'look-1', voiceId: 'voice-1', inputText: 'Hello', speed: 1.2 }],
    });

    expect(JSON.parse(mockSafeFetch.mock.calls[0][1].body).scenes[0].input).toMatchObject({
      voice_settings: { speed: 1.2 },
    });
  });

  it('uploads a talking photo as a v3 multipart asset and creates exactly one image video job', async () => {
    const { service, lifecycle, storageAdapter } = makeService();
    mockSafeFetch
      .mockResolvedValueOnce(json({ data: { asset_id: 'asset-1', url: 'https://cdn.heygen/asset', mime_type: 'image/png', size_bytes: 11 } }))
      .mockResolvedValueOnce(json({ data: { video_id: 'video-photo', status: 'pending' } }));

    await expect(service.createTalkingPhotoVideo('org-1', 'user-1', {
      fileId: 'photo-1',
      voiceId: 'voice-1',
      inputText: 'Hello from a photo',
      dimension: { width: 1080, height: 1080 },
      folderId: 'folder-1',
    })).resolves.toEqual({ jobId: 'job-1' });

    expect(storageAdapter.readFile).toHaveBeenCalledWith('photo.png');
    const [uploadUrl, uploadInit] = mockSafeFetch.mock.calls[0];
    expect(uploadUrl).toBe('https://api.heygen.com/v3/assets');
    expect(uploadInit.headers).toEqual({ accept: 'application/json', 'x-api-key': 'heygen-key' });
    expect(uploadInit.body).toBeInstanceOf(FormData);
    expect(uploadInit.body.get('file')).toBeInstanceOf(Blob);

    const [videoUrl, videoInit] = mockSafeFetch.mock.calls[1];
    expect(videoUrl).toBe('https://api.heygen.com/v3/videos');
    expect(JSON.parse(videoInit.body)).toEqual({
      type: 'image',
      image: { type: 'asset_id', asset_id: 'asset-1' },
      script: 'Hello from a photo',
      voice_id: 'voice-1',
      aspect_ratio: '1:1',
      resolution: '1080p',
      callback_url: 'https://postmill.example/media-jobs/webhook/job-1/token',
      callback_id: 'job-1',
    });
    expect(lifecycle.createPendingJob).toHaveBeenCalledTimes(1);
    expect(lifecycle.attachProviderJob).toHaveBeenCalledWith('job-1', 'video:video-photo', 'org-1');
  });

  it('does not create a talking-photo ledger job when asset upload fails', async () => {
    const { service, lifecycle } = makeService();
    mockSafeFetch.mockResolvedValue(json({ error: { message: 'invalid image' } }, 400));

    await expect(service.createTalkingPhotoVideo('org-1', 'user-1', {
      fileId: 'photo-1',
      voiceId: 'voice-1',
      inputText: 'Hello',
    })).rejects.toThrow('upload failed (400)');
    expect(lifecycle.createPendingJob).not.toHaveBeenCalled();
  });

  it.each(['webp', 'gif', 'avif', 'bmp', 'tiff', ''])('rejects unsupported portrait format %s before any HeyGen upload call', async (ext) => {
    const { service, fileService } = makeService();
    fileService.getFileById.mockResolvedValue({ id: 'photo-unsupported', path: ext ? `portrait.${ext}` : 'portrait', folderId: null });

    await expect(service.createTalkingPhotoVideo('org-1', 'user-1', {
      fileId: 'photo-unsupported',
      voiceId: 'voice-1',
      inputText: 'Hello',
    })).rejects.toThrow('supports PNG and JPEG');
    expect(mockSafeFetch).not.toHaveBeenCalled();
  });

  it('uploads a JPEG portrait with the JPEG content type and filename', async () => {
    const { service, fileService } = makeService();
    fileService.getFileById.mockResolvedValue({ id: 'photo-jpg', path: 'portrait.jpg', folderId: null });
    mockSafeFetch
      .mockResolvedValueOnce(json({ data: { asset_id: 'asset-jpg' } }))
      .mockResolvedValueOnce(json({ data: { video_id: 'video-jpg' } }));

    await service.createTalkingPhotoVideo('org-1', 'user-1', {
      fileId: 'photo-jpg',
      voiceId: 'voice-1',
      inputText: 'Hello from JPEG',
    });

    const form = mockSafeFetch.mock.calls[0][1].body as FormData;
    const file = form.get('file') as File;
    expect(file.type).toBe('image/jpeg');
    expect(file.name).toBe('talking-photo.jpeg');
  });

  it('uses only translation languages available on the current plan when supplied', async () => {
    const { service } = makeService();
    mockSafeFetch.mockResolvedValue(json({
      data: { languages: ['English', 'Hindi (India)'], available_on_current_plan: ['English'] },
    }));

    await expect(service.listTranslateLanguages('org-1')).resolves.toEqual({ languages: ['English'] });
    expect(mockSafeFetch.mock.calls[0][0]).toBe('https://api.heygen.com/v3/video-translations/languages');
  });

  it('maps one v3 translation id per language and preserves separate Postmill jobs', async () => {
    const { service, lifecycle } = makeService();
    mockSafeFetch.mockImplementation((_url, init) => {
      const language = JSON.parse(init.body).output_languages[0];
      return Promise.resolve(json({ data: { video_translation_ids: [language === 'Spanish' ? 'tr-es' : 'tr-fr'] } }));
    });

    await expect(service.translateVideo('org-1', 'user-1', {
      fileId: 'video-1',
      languages: ['Spanish', 'French'],
      folderId: 'folder-1',
    })).resolves.toEqual({
      jobs: [{ language: 'Spanish', jobId: 'job-1' }, { language: 'French', jobId: 'job-2' }],
      refusedLanguages: [],
    });

    expect(mockSafeFetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(mockSafeFetch.mock.calls[0][1].body)).toEqual({
      video: { type: 'url', url: 'https://cdn.postmill.example/source.mp4' },
      output_languages: ['Spanish'],
      title: 'translate-Spanish',
      callback_url: 'https://postmill.example/media-jobs/webhook/job-1/token',
      callback_id: 'job-1',
    });
    expect(lifecycle.attachProviderJob).toHaveBeenNthCalledWith(1, 'job-1', 'translate:tr-es', 'org-1');
    expect(lifecycle.attachProviderJob).toHaveBeenNthCalledWith(2, 'job-2', 'translate:tr-fr', 'org-1');
  });

  it('redacts the source URL before persisting translation job inputJson', async () => {
    const { service, lifecycle } = makeService();
    mockSafeFetch.mockResolvedValue(json({ data: { video_translation_ids: ['tr-es'] } }));
    const signedUrl =
      'https://signed-user:signed-pass@cdn.example.com:8443/private/video.mp4?X-Amz-Signature=secret-signature&X-Amz-Credential=secret-credential#secret-fragment';

    await expect(service.translateVideo('org-1', 'user-1', {
      url: signedUrl,
      languages: ['Spanish'],
      folderId: 'folder-1',
    })).resolves.toEqual({ jobs: [{ language: 'Spanish', jobId: 'job-1' }], refusedLanguages: [] });

    const inputJson = lifecycle.createPendingJob.mock.calls[0][0].inputJson as string;
    expect(JSON.parse(inputJson)).toEqual({ source: 'https://cdn.example.com:8443', language: 'Spanish' });
    expect(inputJson).not.toContain('signed-user');
    expect(inputJson).not.toContain('signed-pass');
    expect(inputJson).not.toContain('/private/video.mp4');
    expect(inputJson).not.toContain('secret-signature');
    expect(inputJson).not.toContain('secret-credential');
    expect(inputJson).not.toContain('secret-fragment');
    // HeyGen itself still receives the full URL so it can fetch the source.
    expect(JSON.parse(mockSafeFetch.mock.calls[0][1].body).video.url).toBe(signedUrl);
  });

  it('redacts resolved file source URLs in translation job inputJson', async () => {
    const { service, lifecycle } = makeService();
    mockSafeFetch.mockImplementation((_url, init) => {
      const language = JSON.parse(init.body).output_languages[0];
      return Promise.resolve(json({ data: { video_translation_ids: [language === 'Spanish' ? 'tr-es' : 'tr-fr'] } }));
    });

    await expect(service.translateVideo('org-1', 'user-1', {
      fileId: 'video-1',
      languages: ['Spanish', 'French'],
    })).resolves.toEqual({
      jobs: [{ language: 'Spanish', jobId: 'job-1' }, { language: 'French', jobId: 'job-2' }],
      refusedLanguages: [],
    });

    expect(lifecycle.createPendingJob).toHaveBeenCalledTimes(2);
    expect(JSON.parse(lifecycle.createPendingJob.mock.calls[0][0].inputJson)).toEqual({
      source: 'https://cdn.postmill.example',
      language: 'Spanish',
    });
    expect(JSON.parse(lifecycle.createPendingJob.mock.calls[1][0].inputJson)).toEqual({
      source: 'https://cdn.postmill.example',
      language: 'French',
    });
    expect(lifecycle.createPendingJob.mock.calls[0][0].inputJson).not.toContain('/source.mp4');
  });

  it('retains successful translation jobs when another language fails to start', async () => {
    const { service, lifecycle } = makeService();
    mockSafeFetch
      .mockResolvedValueOnce(json({ error: { message: 'unsupported' } }, 400))
      .mockResolvedValueOnce(json({ data: { video_translation_ids: ['tr-fr'] } }));

    await expect(service.translateVideo('org-1', 'user-1', {
      url: 'https://cdn.postmill.example/source.mp4',
      languages: ['Spanish', 'French'],
    })).resolves.toEqual({ jobs: [{ language: 'French', jobId: 'job-2' }], refusedLanguages: [] });
    expect(lifecycle.failJob).toHaveBeenCalledTimes(1);
    expect(lifecycle.attachProviderJob).toHaveBeenCalledWith('job-2', 'translate:tr-fr', 'org-1');
  });

  describe('paid-run budget admission and spend (KAN-1635)', () => {
    it('refuses an avatar video before creating a job when the org cap is exhausted', async () => {
      const { service, lifecycle, budget } = makeService();
      budget.checkBudget.mockResolvedValue({ allowed: false, reason: 'org_budget_exceeded' });

      await expect(service.createAvatarVideo('org-1', 'user-1', {
        scenes: [{ avatarId: 'look-1', voiceId: 'voice-1', inputText: 'Hello' }],
      })).rejects.toMatchObject({
        name: 'BudgetExceeded',
        message: 'org_budget_exceeded',
        scope: 'media',
        organizationId: 'org-1',
      });

      expect(budget.checkBudget).toHaveBeenCalledWith('media', 'org-1', 'heygen', {
        reservationUsd: 0.5,
      });
      expect(lifecycle.createPendingJob).not.toHaveBeenCalled();
      expect(mockSafeFetch).not.toHaveBeenCalled();
      expect(budget.recordSpend).not.toHaveBeenCalled();
      expect(budget.releaseReservation).not.toHaveBeenCalled();
    });

    it('charges the avatar estimate only after the provider accepts the run', async () => {
      const { service, lifecycle, aiSettings, budget } = makeService();
      mockSafeFetch.mockResolvedValue(json({ data: { video_id: 'video-1', status: 'pending' } }));

      await expect(service.createAvatarVideo('org-1', 'user-1', {
        scenes: [{ avatarId: 'look-1', voiceId: 'voice-1', inputText: 'Hello' }],
      })).resolves.toEqual({ jobId: 'job-1' });

      expect(budget.checkBudget).toHaveBeenCalledWith('media', 'org-1', 'heygen', {
        reservationUsd: 0.5,
      });
      expect(budget.recordSpend).toHaveBeenCalledWith({
        id: 'media-charge-job-1',
        scope: 'media',
        organizationId: 'org-1',
        userId: 'user-1',
        provider: 'heygen',
        model: 'heygen',
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0.5,
        reservationId: 'res-heygen',
      });
      expect(aiSettings.updateMediaJob).toHaveBeenCalledWith('org-1', 'job-1', {
        costUsd: 0.5,
      });
      expect(budget.releaseReservation).toHaveBeenCalledWith('res-heygen');
      expect(lifecycle.attachProviderJob).toHaveBeenCalledWith('job-1', 'video:video-1', 'org-1');
    });

    it('does not charge a rejected avatar submission and releases the lease', async () => {
      const { service, lifecycle, budget } = makeService();
      mockSafeFetch.mockResolvedValue(json({ error: { message: 'invalid scene' } }, 400));

      await expect(service.createAvatarVideo('org-1', 'user-1', {
        scenes: [{ avatarId: 'look-1', voiceId: 'voice-1', inputText: 'Hello' }],
      })).rejects.toThrow('HeyGen video generation failed');

      expect(budget.recordSpend).not.toHaveBeenCalled();
      expect(lifecycle.failJob).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'job-1' }),
        expect.stringContaining('HeyGen video generation failed'),
        { notify: false },
      );
      expect(budget.releaseReservation).toHaveBeenCalledWith('res-heygen');
    });

    it('reverses an accepted avatar run that fails to attach through the lifecycle refund path', async () => {
      const { service, lifecycle, budget } = makeService();
      mockSafeFetch.mockResolvedValue(json({ data: { video_id: 'video-1', status: 'pending' } }));
      lifecycle.attachProviderJob.mockRejectedValue(new Error('attach failed'));

      await expect(service.createAvatarVideo('org-1', 'user-1', {
        scenes: [{ avatarId: 'look-1', voiceId: 'voice-1', inputText: 'Hello' }],
      })).rejects.toThrow('attach failed');

      expect(budget.recordSpend).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'media-charge-job-1', costUsd: 0.5 }),
      );
      // No reverseSpend:false — the lifecycle refunds the job-keyed charge.
      expect(lifecycle.failJob).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'job-1' }),
        'attach failed',
        { notify: false },
      );
    });

    it('refuses a talking photo before the provider asset upload', async () => {
      const { service, lifecycle, storageAdapter, budget } = makeService();
      budget.checkBudget.mockResolvedValue({ allowed: false, reason: 'org_budget_exceeded' });

      await expect(service.createTalkingPhotoVideo('org-1', 'user-1', {
        fileId: 'photo-1',
        voiceId: 'voice-1',
        inputText: 'Hello',
      })).rejects.toMatchObject({ name: 'BudgetExceeded', message: 'org_budget_exceeded' });

      expect(storageAdapter.readFile).not.toHaveBeenCalled();
      expect(mockSafeFetch).not.toHaveBeenCalled();
      expect(lifecycle.createPendingJob).not.toHaveBeenCalled();
      expect(budget.recordSpend).not.toHaveBeenCalled();
    });

    it('refuses voiceover before the provider call when the org cap is exhausted', async () => {
      const { service, lifecycle, budget } = makeService();
      budget.checkBudget.mockResolvedValue({ allowed: false, reason: 'org_budget_exceeded' });

      await expect(service.textToSpeech('org-1', 'user-1', {
        voiceId: 'voice-1',
        text: 'Hello',
      })).rejects.toMatchObject({ name: 'BudgetExceeded', message: 'org_budget_exceeded' });

      expect(budget.checkBudget).toHaveBeenCalledWith('media', 'org-1', 'heygen', {
        reservationUsd: 0.1,
      });
      expect(mockSubmitHeyGenTts).not.toHaveBeenCalled();
      expect(lifecycle.createPendingJob).not.toHaveBeenCalled();
      expect(budget.recordSpend).not.toHaveBeenCalled();
    });

    it('charges the voiceover estimate after the provider returns audio', async () => {
      const { service, lifecycle, aiSettings, budget } = makeService();

      await service.textToSpeech('org-1', 'user-1', {
        voiceId: 'voice-1',
        text: 'Hello',
      });

      expect(budget.recordSpend).toHaveBeenCalledWith({
        id: 'media-charge-job-1',
        scope: 'media',
        organizationId: 'org-1',
        userId: 'user-1',
        provider: 'heygen',
        model: 'heygen',
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0.1,
        reservationId: 'res-heygen',
      });
      expect(aiSettings.updateMediaJob).toHaveBeenCalledWith('org-1', 'job-1', {
        costUsd: 0.1,
      });
      expect(lifecycle.completeJob).toHaveBeenCalled();
      expect(budget.releaseReservation).toHaveBeenCalledWith('res-heygen');
    });

    it('does not charge a failed voiceover call and releases the lease', async () => {
      const { service, lifecycle, budget } = makeService();
      mockSubmitHeyGenTts.mockRejectedValue(new Error('speech upstream down'));

      await expect(service.textToSpeech('org-1', 'user-1', {
        voiceId: 'voice-1',
        text: 'Hello',
      })).rejects.toThrow('speech upstream down');

      expect(budget.recordSpend).not.toHaveBeenCalled();
      expect(lifecycle.failJob).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'job-1' }),
        'speech upstream down',
        { notify: false },
      );
      expect(budget.releaseReservation).toHaveBeenCalledWith('res-heygen');
    });

    it('keeps the voiceover charge when storage fails after HeyGen delivered audio', async () => {
      const { service, lifecycle, budget } = makeService();
      lifecycle.completeJob.mockRejectedValue(new Error('storage down'));

      await expect(service.textToSpeech('org-1', 'user-1', {
        voiceId: 'voice-1',
        text: 'Hello',
      })).rejects.toThrow('storage down');

      expect(budget.recordSpend).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'media-charge-job-1', costUsd: 0.1 }),
      );
      expect(lifecycle.failJob).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'job-1' }),
        'storage down',
        { notify: false, reverseSpend: false },
      );
    });

    it('does not fail or refund a voiceover whose completion state is unknown', async () => {
      const { service, lifecycle, budget } = makeService();
      mockSubmitHeyGenTts.mockResolvedValue({
        artifactUrl: 'https://cdn.heygen.test/audio.mp3',
        durationSeconds: 3,
      });
      lifecycle.completeJob.mockRejectedValueOnce(
        new UnknownCompletionError(new Error('database read unavailable')),
      );

      await expect(
        service.textToSpeech('org-1', 'user-1', {
          voiceId: 'voice-1',
          text: 'Hello',
        }),
      ).resolves.toEqual({ jobId: 'job-1' });

      expect(budget.recordSpend).toHaveBeenCalled();
      expect(lifecycle.failJob).not.toHaveBeenCalled();
    });

    it('refuses translation before any provider call when the org cap is exhausted', async () => {
      const { service, lifecycle, budget } = makeService();
      budget.checkBudget.mockResolvedValue({ allowed: false, reason: 'org_budget_exceeded' });

      await expect(service.translateVideo('org-1', 'user-1', {
        url: 'https://cdn.postmill.example/source.mp4',
        languages: ['Spanish', 'French'],
      })).rejects.toMatchObject({ name: 'BudgetExceeded', message: 'org_budget_exceeded' });

      expect(budget.checkBudget).toHaveBeenCalledWith('media', 'org-1', 'heygen', {
        reservationUsd: 0.5,
      });
      expect(lifecycle.createPendingJob).not.toHaveBeenCalled();
      expect(mockSafeFetch).not.toHaveBeenCalled();
      expect(budget.recordSpend).not.toHaveBeenCalled();
    });

    it('keeps translations accepted before the cap is reached and reports the refused language', async () => {
      const { service, lifecycle, aiSettings, budget } = makeService();
      budget.checkBudget
        .mockResolvedValueOnce({ allowed: true, reservationId: 'res-es' })
        .mockResolvedValueOnce({ allowed: false, reason: 'org_budget_exceeded' });
      mockSafeFetch.mockResolvedValue(json({ data: { video_translation_ids: ['tr-es'] } }));

      await expect(service.translateVideo('org-1', 'user-1', {
        url: 'https://cdn.postmill.example/source.mp4',
        languages: ['Spanish', 'French'],
      })).resolves.toEqual({
        jobs: [{ language: 'Spanish', jobId: 'job-1' }],
        refusedLanguages: ['French'],
      });

      expect(budget.checkBudget).toHaveBeenCalledTimes(2);
      expect(mockSafeFetch).toHaveBeenCalledTimes(1);
      // Only the language HeyGen accepted is charged and priced on its job.
      expect(budget.recordSpend).toHaveBeenCalledTimes(1);
      expect(budget.recordSpend).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'media-charge-job-1', costUsd: 0.5, reservationId: 'res-es' }),
      );
      expect(aiSettings.updateMediaJob).toHaveBeenCalledTimes(1);
      expect(aiSettings.updateMediaJob).toHaveBeenCalledWith('org-1', 'job-1', {
        costUsd: 0.5,
      });
      expect(lifecycle.attachProviderJob).toHaveBeenCalledWith('job-1', 'translate:tr-es', 'org-1');
      expect(budget.releaseReservation).toHaveBeenCalledTimes(1);
      expect(budget.releaseReservation).toHaveBeenCalledWith('res-es');
    });

    it('reports every remaining language as refused when the cap stops a multi-language batch', async () => {
      const { service, budget } = makeService();
      budget.checkBudget
        .mockResolvedValueOnce({ allowed: true, reservationId: 'res-es' })
        .mockResolvedValueOnce({ allowed: false, reason: 'org_budget_exceeded' });
      mockSafeFetch.mockResolvedValue(json({ data: { video_translation_ids: ['tr-es'] } }));

      await expect(service.translateVideo('org-1', 'user-1', {
        url: 'https://cdn.postmill.example/source.mp4',
        languages: ['Spanish', 'French', 'German'],
      })).resolves.toEqual({
        jobs: [{ language: 'Spanish', jobId: 'job-1' }],
        refusedLanguages: ['French', 'German'],
      });

      expect(budget.checkBudget).toHaveBeenCalledTimes(2);
      expect(mockSafeFetch).toHaveBeenCalledTimes(1);
    });

    it('retries a transient spend-log failure and still charges the accepted avatar run', async () => {
      const { service, lifecycle, aiSettings, budget } = makeService();
      mockSafeFetch.mockResolvedValue(json({ data: { video_id: 'video-1', status: 'pending' } }));
      budget.recordSpend
        .mockRejectedValueOnce(new Error('ledger connection reset'))
        .mockResolvedValueOnce(undefined);

      await expect(service.createAvatarVideo('org-1', 'user-1', {
        scenes: [{ avatarId: 'look-1', voiceId: 'voice-1', inputText: 'Hello' }],
      })).resolves.toEqual({ jobId: 'job-1' });

      expect(budget.recordSpend).toHaveBeenCalledTimes(2);
      expect(aiSettings.updateMediaJob).toHaveBeenCalledWith('org-1', 'job-1', { costUsd: 0.5 });
      expect(lifecycle.attachProviderJob).toHaveBeenCalledWith('job-1', 'video:video-1', 'org-1');
      expect(budget.releaseReservation).toHaveBeenCalledWith('res-heygen');
    });

    it('keeps the admission lease as a backstop when spend recording keeps failing', async () => {
      const { service, lifecycle, aiSettings, budget } = makeService();
      mockSafeFetch.mockResolvedValue(json({ data: { video_id: 'video-1', status: 'pending' } }));
      budget.recordSpend.mockRejectedValue(new Error('ledger down'));

      await expect(service.createAvatarVideo('org-1', 'user-1', {
        scenes: [{ avatarId: 'look-1', voiceId: 'voice-1', inputText: 'Hello' }],
      })).resolves.toEqual({ jobId: 'job-1' });

      expect(budget.recordSpend).toHaveBeenCalledTimes(3);
      expect(aiSettings.updateMediaJob).not.toHaveBeenCalled();
      expect(lifecycle.attachProviderJob).toHaveBeenCalledWith('job-1', 'video:video-1', 'org-1');
      expect(lifecycle.failJob).not.toHaveBeenCalled();
      expect(budget.releaseReservation).not.toHaveBeenCalled();
    });

    it('keeps the voiceover lease as a backstop when spend recording keeps failing', async () => {
      const { service, lifecycle, aiSettings, budget } = makeService();
      budget.recordSpend.mockRejectedValue(new Error('ledger down'));

      await expect(service.textToSpeech('org-1', 'user-1', {
        voiceId: 'voice-1',
        text: 'Hello',
      })).resolves.toEqual({ jobId: 'job-1' });

      expect(budget.recordSpend).toHaveBeenCalledTimes(3);
      expect(aiSettings.updateMediaJob).not.toHaveBeenCalled();
      expect(lifecycle.completeJob).toHaveBeenCalled();
      expect(budget.releaseReservation).not.toHaveBeenCalled();
    });

    it('keeps the translation lease as a backstop when spend recording keeps failing', async () => {
      const { service, lifecycle, budget } = makeService();
      mockSafeFetch.mockResolvedValue(json({ data: { video_translation_ids: ['tr-es'] } }));
      budget.recordSpend.mockRejectedValue(new Error('ledger down'));

      await expect(service.translateVideo('org-1', 'user-1', {
        url: 'https://cdn.postmill.example/source.mp4',
        languages: ['Spanish'],
      })).resolves.toEqual({ jobs: [{ language: 'Spanish', jobId: 'job-1' }], refusedLanguages: [] });

      expect(lifecycle.attachProviderJob).toHaveBeenCalledWith('job-1', 'translate:tr-es', 'org-1');
      expect(budget.releaseReservation).not.toHaveBeenCalled();
    });
  });
});
