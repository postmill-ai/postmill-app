import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockSafeFetch = vi.fn();
vi.mock('@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch', () => ({
  safeFetch: (url: string, init?: RequestInit) => mockSafeFetch(url, init),
}));

// The outro fade is unit-tested in audio-outro-fade.spec.ts; here it is mocked
// (identity by default) so these specs pin only the WIRING: which operations
// get faded, and that a fade failure never loses the artifact.
const mockApplyAudioOutroFade = vi.fn((buffer: Buffer) => Promise.resolve(buffer));
vi.mock('@postmill-ai/nestjs-libraries/media/audio-outro-fade', () => ({
  applyAudioOutroFade: (buffer: Buffer, mime: string, durationSeconds?: number) =>
    mockApplyAudioOutroFade(buffer, mime, durationSeconds),
}));

const mockPrepareVideoArtifact = vi.fn((buffer: Buffer) => Promise.resolve({ buffer }));
vi.mock('@postmill-ai/nestjs-libraries/media/video-artifact', () => ({
  prepareVideoArtifact: (buffer: Buffer, mime: string) =>
    mockPrepareVideoArtifact(buffer, mime),
}));

const mockTransformReelFarmSlideshow = vi.fn((slides: string[], _options: unknown) =>
  Promise.resolve({
    buffer: Buffer.from(`mp4:${slides.join(',')}`),
    mime: 'video/mp4' as const,
    metadata: { durationSeconds: slides.length * 4 },
  }),
);
const mockReelFarmSlideshowOptions = vi.fn(() => ({
  aspectRatio: '4:5',
  durationSeconds: 4,
  fitMode: 'cover',
}));
vi.mock('@postmill-ai/nestjs-libraries/media/reelfarm-slideshow-completion', () => ({
  transformReelFarmSlideshow: (slides: string[], options: unknown) =>
    mockTransformReelFarmSlideshow(slides, options),
  reelFarmSlideshowOptions: (inputJson?: string | null) =>
    mockReelFarmSlideshowOptions(inputJson),
}));

import {
  MediaJobLifecycleService,
  MAX_EXTRA_ARTIFACT_BATCH_ATTEMPTS,
} from './media-job-lifecycle.service';
import { AIMediaJob } from '@prisma/client';

const tinyJpeg = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46,
  0x49, 0x46, 0x00, 0x01, 0x01, 0x01, 0x00, 0x48,
]);
const tinyMp4 = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
  0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
  0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32,
  0x6d, 0x70, 0x34, 0x31,
]);

function makeJob(overrides: Partial<AIMediaJob> = {}): AIMediaJob {
  return {
    id: 'job-1',
    organizationId: 'org-1',
    userId: 'user-1',
    provider: 'luma',
    operation: 'video',
    status: 'pending',
    artifactUrl: 'pending://luma-ext-1',
    provenance: null,
    costUsd: 0.5,
    creditType: 'ai_videos',
    error: null,
    inputJson: null,
    folderId: null,
    model: null,
    version: 'v1',
    extraArtifactsJson: null,
    extraBatchPending: false,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as AIMediaJob;
}

function makeService() {
  const jobs = new Map<string, AIMediaJob>();
  let created = 0;
  const aiSettings = {
    createMediaJob: vi.fn().mockImplementation(async (data: Record<string, unknown>) => {
      const id = typeof data.id === 'string' && data.id ? data.id : `created-${++created}`;
      const job = makeJob({ ...(data as Partial<AIMediaJob>), id, artifactUrl: null });
      jobs.set(job.id, job);
      return job;
    }),
    updateMediaJob: vi.fn().mockImplementation(async (_orgId: string, id: string, data: Partial<AIMediaJob>) => {
      const job = { ...(jobs.get(id) || makeJob({ id })), ...data };
      jobs.set(id, job as AIMediaJob);
      return job;
    }),
    getMediaJobById: vi.fn().mockImplementation(async (_orgId: string, id: string) => jobs.get(id) || null),
    getMediaJobByIdUnscoped: vi.fn().mockImplementation(async (id: string) => jobs.get(id) || null),
    getPendingMediaJobs: vi.fn().mockResolvedValue([]),
    // §6.2 crash-recovery: outstanding extra-artifact batches, CAS state advance, and clear.
    getPendingExtraArtifactBatches: vi.fn().mockImplementation(async (limit = 20) =>
      [...jobs.values()].filter((job) => job.extraBatchPending).slice(0, limit),
    ),
    claimExtraArtifactBatchState: vi.fn().mockImplementation(
      async (_orgId: string, id: string, expectedJson: string, nextJson: string) => {
        const job = jobs.get(id);
        if (!job || job.extraArtifactsJson !== expectedJson) return false;
        job.extraArtifactsJson = nextJson;
        jobs.set(id, job);
        return true;
      },
    ),
    clearExtraArtifactBatch: vi.fn().mockImplementation(async (_orgId: string, id: string) => {
      const job = jobs.get(id);
      if (!job || !job.extraBatchPending) return 0;
      job.extraArtifactsJson = null;
      job.extraBatchPending = false;
      jobs.set(id, job);
      return 1;
    }),
    // §3.1: atomic CAS on status. Mutates the shared job object synchronously (no await
    // between read and write) so it faithfully models the DB's conditional updateMany —
    // exactly one of two concurrent claimants sees the row still in `from`.
    claimMediaJobStatus: vi.fn().mockImplementation(async (_orgId: string, id: string, from: string[], to: string) => {
      const job = jobs.get(id);
      if (!job || !from.includes(job.status)) return 0;
      job.status = to as AIMediaJob['status'];
      jobs.set(id, job);
      return 1;
    }),
    // §3.1 crash-recovery: default no-op (no stranded rows) for the sweep pre-pass.
    reclaimStaleLandingJobs: vi.fn().mockResolvedValue(0),
  };

  const pollJob = vi.fn();
  const adapter = { identifier: 'luma', pollJob };
  const resolution = { resolveMedia: vi.fn().mockReturnValue(adapter) };

  const orgSettings = {
    getConfigForProvider: vi.fn().mockResolvedValue({
      credentials: { apiKey: 'luma-key' },
      storageProviderId: null,
      storageRootFolderId: null,
      version: 'v1',
    }),
    getStandardFolderId: vi.fn().mockResolvedValue('folder-video-1'),
  };

  const storageAdapter = { writeBuffer: vi.fn().mockResolvedValue('/uploads/org-1/artifact.mp4') };
  const storageService = {
    getAdapter: vi.fn().mockResolvedValue(storageAdapter),
    getLocalAdapterForOrg: vi.fn().mockResolvedValue(storageAdapter),
  };

  const mediaRepository = {
    saveGeneratedMedia: vi.fn().mockResolvedValue({ id: 'media-1', path: '/uploads/org-1/artifact.mp4' }),
    getFileById: vi.fn().mockResolvedValue({ metadata: {} }),
    saveMediaInformation: vi.fn().mockResolvedValue(undefined),
    saveRenderedVideoPoster: vi.fn().mockResolvedValue(undefined),
    // 1.3 (orchestrator): _writeToTenantStorage validates a client folderId's ownership;
    // null = not owned → fall through to standard folder resolution (default behaviour).
    resolveOwnedFolderId: vi.fn().mockResolvedValue(null),
  };

  const notificationService = {
    notify: vi.fn().mockResolvedValue(undefined),
    notifyMediaProviderQuota: vi.fn().mockResolvedValue(undefined),
  };

  const videoThumbnailService = { enqueueGenerate: vi.fn() };
  const redis = { client: { set: vi.fn().mockResolvedValue('OK') } };

  const service = new MediaJobLifecycleService(
    aiSettings as never,
    orgSettings as never,
    resolution as never,
    storageService as never,
    mediaRepository as never,
    notificationService as never,
    videoThumbnailService as never,
    redis as never,
  );

  return {
    service,
    jobs,
    aiSettings,
    pollJob,
    resolution,
    orgSettings,
    storageAdapter,
    storageService,
    mediaRepository,
    notificationService,
    videoThumbnailService,
    redis,
  };
}

describe('MediaJobLifecycleService (§11.2 async job lifecycle)', () => {
  const originalBackendUrl = process.env.NEXT_PUBLIC_BACKEND_URL;
  const originalJwt = process.env.JWT_SECRET;

  beforeEach(() => {
    vi.clearAllMocks();
    mockSafeFetch.mockReset();
    process.env.JWT_SECRET = 'test-secret';
    process.env.NEXT_PUBLIC_BACKEND_URL = 'https://api.example.com';
  });

  afterEach(() => {
    if (originalBackendUrl === undefined) delete process.env.NEXT_PUBLIC_BACKEND_URL;
    else process.env.NEXT_PUBLIC_BACKEND_URL = originalBackendUrl;
    if (originalJwt === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalJwt;
  });

  describe('job creation + provider reference', () => {
    it('creates a pending AIMediaJob row', async () => {
      const { service, aiSettings } = makeService();
      const job = await service.createPendingJob({
        organizationId: 'org-1',
        userId: 'user-1',
        provider: 'luma',
        operation: 'video',
        costUsd: 0.5,
        creditType: 'ai_videos',
      });
      expect(job.id).toBe('created-1');
      expect(aiSettings.createMediaJob).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'pending', provider: 'luma', operation: 'video' }),
      );
    });

    it('stores the provider job reference under the pending:// scheme', async () => {
      const { service, aiSettings } = makeService();
      await service.attachProviderJob('job-1', 'ext-99', 'org-1');
      expect(aiSettings.updateMediaJob).toHaveBeenCalledWith('org-1', 'job-1', { artifactUrl: 'pending://ext-99' });
    });

    it('extracts the provider job ref only from pending:// values', () => {
      const { service } = makeService();
      expect(service.providerJobRef(makeJob({ artifactUrl: 'pending://abc' }))).toBe('abc');
      expect(service.providerJobRef(makeJob({ artifactUrl: 'https://real/url.mp4' }))).toBeNull();
      expect(service.providerJobRef(makeJob({ artifactUrl: null }))).toBeNull();
    });

    it('builds an org-bound webhook URL and omits it when no base URL is set', () => {
      const { service } = makeService();
      const url = service.webhookUrlFor('job-1', 'org-1');
      expect(url).toMatch(/^https:\/\/api\.example\.com\/media-jobs\/webhook\/job-1\/[0-9a-f]{64}$/);

      delete process.env.NEXT_PUBLIC_BACKEND_URL;
      expect(service.webhookUrlFor('job-1', 'org-1')).toBeUndefined();
    });

    it('omits the webhook for a non-HTTPS base (providers reject http/localhost)', () => {
      const { service } = makeService();
      const prev = process.env.NEXT_PUBLIC_BACKEND_URL;
      process.env.NEXT_PUBLIC_BACKEND_URL = 'http://localhost:3000';
      expect(service.webhookUrlFor('job-1', 'org-1')).toBeUndefined();
      process.env.NEXT_PUBLIC_BACKEND_URL = prev;
    });
  });

  describe('processJob', () => {
    it('skips unknown or already-finished jobs', async () => {
      const { service, jobs } = makeService();
      expect(await service.processJob('nope')).toBe('skipped');

      jobs.set('done-1', makeJob({ id: 'done-1', status: 'completed' }));
      expect(await service.processJob('done-1')).toBe('skipped');
    });

    it('fails jobs that exceeded the 24h timeout', async () => {
      const { service, jobs, aiSettings, notificationService } = makeService();
      jobs.set('old-1', makeJob({ id: 'old-1', createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000) }));

      expect(await service.processJob('old-1')).toBe('failed');
      expect(aiSettings.updateMediaJob).toHaveBeenCalledWith(
        'org-1',
        'old-1',
        expect.objectContaining({ status: 'failed' }),
      );
      expect(notificationService.notify).toHaveBeenCalled();
    });

    it('stays pending while the provider is still working (and marks processing)', async () => {
      const { service, jobs, pollJob, aiSettings } = makeService();
      jobs.set('job-1', makeJob());
      pollJob.mockResolvedValue({ status: 'pending' });

      expect(await service.processJob('job-1')).toBe('pending');
      expect(pollJob).toHaveBeenCalledWith('luma-ext-1', { credentials: { apiKey: 'luma-key' } });
      // §3.1: the pending→processing write is now a guarded conditional claim.
      expect(aiSettings.claimMediaJobStatus).toHaveBeenCalledWith('org-1', 'job-1', ['pending'], 'processing');
    });

    it('polls through the version pinned on the job, not the config current version (4.10)', async () => {
      const { service, jobs, pollJob, resolution, orgSettings } = makeService();
      // job was created under v1; the org config has since been upgraded to v2.
      jobs.set('job-1', makeJob({ version: 'v1' }));
      orgSettings.getConfigForProvider.mockResolvedValue({
        credentials: { apiKey: 'luma-key' },
        storageProviderId: null,
        storageRootFolderId: null,
        version: 'v2',
      });
      pollJob.mockResolvedValue({ status: 'pending' });

      await service.processJob('job-1');

      expect(resolution.resolveMedia).toHaveBeenCalledWith(
        'luma',
        expect.objectContaining({ version: 'v1' }),
      );
    });

    it('a job created without a version stores v1 and polls through the v1 adapter (replicate community-model regression)', async () => {
      const { service, aiSettings, resolution, pollJob } = makeService();
      // Replicate community-model jobs carry a model VERSION HASH at dispatch
      // time; if that hash lands on the job row, resolveMedia looks up
      // media/replicate@<hash> and the job can never complete (prod job
      // cmvfpl5mr001xsyaew7n678pg).
      const job = await service.createPendingJob({
        organizationId: 'org-1',
        userId: 'user-1',
        provider: 'replicate',
        operation: 'video',
        model: 'arielreplicate/robust_video_matting',
      });
      expect(aiSettings.createMediaJob).toHaveBeenCalledWith(
        expect.objectContaining({ version: 'v1' }),
      );

      await service.attachProviderJob(job.id, 'pred-1', 'org-1');
      pollJob.mockResolvedValue({ status: 'pending' });

      await service.processJob(job.id);

      expect(resolution.resolveMedia).toHaveBeenCalledWith(
        'replicate',
        expect.objectContaining({ version: 'v1' }),
      );
    });

    it('treats transient poll errors as pending (retried next sweep)', async () => {
      const { service, jobs, pollJob } = makeService();
      jobs.set('job-1', makeJob());
      pollJob.mockRejectedValue(new Error('network blip'));

      expect(await service.processJob('job-1')).toBe('pending');
    });

    it('fails the job when the provider reports failure', async () => {
      const { service, jobs, pollJob, notificationService } = makeService();
      jobs.set('job-1', makeJob());
      pollJob.mockResolvedValue({ status: 'failed', error: 'NSFW rejected' });

      expect(await service.processJob('job-1')).toBe('failed');
      expect(jobs.get('job-1')!.status).toBe('failed');
      expect(jobs.get('job-1')!.error).toContain('NSFW rejected');
      expect(notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({
          orgId: 'org-1',
          category: 'media',
          title: expect.stringContaining('failed'),
          message: expect.stringContaining('failed'),
          channels: { email: false, push: false, inApp: true },
        })
      );
    });

    it('stores the structured envelope (kind + settingsUrl) for a provider-attributed poll failure', async () => {
      // A poll-time quota failure must keep the 502-envelope information so the
      // render queue can link Settings — the bare string rendered verbatim
      // looked like a generic crash (B7).
      const { service, jobs, pollJob, notificationService } = makeService();
      jobs.set('job-1', makeJob());
      const attributed =
        "Replicate reports the account's quota or billing limit was reached (HTTP 402): insufficient credits";
      pollJob.mockResolvedValue({ status: 'failed', error: attributed });

      expect(await service.processJob('job-1')).toBe('failed');
      const stored = JSON.parse(jobs.get('job-1')!.error!);
      expect(stored).toEqual({
        message: attributed,
        kind: 'quota',
        settingsUrl: '/settings/content/ai-media',
      });
      // The notification keeps the PLAIN text, not the JSON envelope.
      expect(notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('quota or billing limit'),
        })
      );
      const notifyMessage = notificationService.notify.mock.calls[0][0].message as string;
      expect(notifyMessage.startsWith('{')).toBe(false);
    });

    it('downloads, stores under the typed folder, completes, and notifies on success', async () => {
      const { service, jobs, pollJob, orgSettings, storageAdapter, mediaRepository, notificationService, videoThumbnailService } =
        makeService();
      jobs.set('job-1', makeJob());
      orgSettings.getConfigForProvider.mockResolvedValue({
        credentials: { apiKey: 'luma-key' },
        storageProviderId: null,
        storageRootFolderId: 'root-1',
        version: 'v1',
      });
      pollJob.mockResolvedValue({
        status: 'completed',
        artifactUrl: 'https://provider.example.com/out.mp4',
        metadata: { durationSeconds: 5, model: 'dream-machine' },
      });
      mockSafeFetch.mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'video/mp4', 'content-length': '4' }),
        arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
      });

      expect(await service.processJob('job-1')).toBe('completed');

      // artifact downloaded via safeFetch (provider URLs expire)
      expect(mockSafeFetch).toHaveBeenCalledWith('https://provider.example.com/out.mp4', undefined);
      // written into tenant storage
      expect(storageAdapter.writeBuffer).toHaveBeenCalledWith(expect.any(Buffer), 'video/mp4');
      // typed folder under the provider root (video operation → video/)
      expect(orgSettings.getStandardFolderId).toHaveBeenCalledWith('org-1', 'root-1', 'video');
      // Media row with extracted metadata
      expect(mediaRepository.saveGeneratedMedia).toHaveBeenCalledWith('org-1', expect.objectContaining({
        type: 'video',
        folderId: 'folder-video-1',
        fileSize: 4,
        metadata: expect.objectContaining({
          durationSeconds: 5,
          model: 'dream-machine',
          provider: 'luma',
          mime: 'video/mp4',
        }),
      }));
      // job completed with the stored (tenant) URL, not the provider URL
      expect(jobs.get('job-1')!.status).toBe('completed');
      expect(jobs.get('job-1')!.artifactUrl).toBe('/uploads/org-1/artifact.mp4');
      // user notified
      expect(notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({
          orgId: 'org-1',
          category: 'media',
          title: expect.stringContaining('ready'),
          message: expect.stringContaining('ready'),
          channels: { email: false, push: false, inApp: true },
        })
      );
      // URL-landed video artifact → async thumbnail generation enqueued
      expect(videoThumbnailService.enqueueGenerate).toHaveBeenCalledWith('org-1', 'media-1');
    });

    it('does not enqueue a thumbnail for an internal design-submission video', async () => {
      const { service, jobs, pollJob, mediaRepository, videoThumbnailService } = makeService();
      jobs.set('job-1', makeJob());
      mediaRepository.getFileById.mockResolvedValue({ metadata: { internal: 'design-submission' } });
      pollJob.mockResolvedValue({ status: 'completed', artifactUrl: 'https://provider.example.com/out.mp4', metadata: {} });
      mockSafeFetch.mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'video/mp4', 'content-length': '4' }),
        arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
      });

      expect(await service.processJob('job-1')).toBe('completed');
      expect(mediaRepository.getFileById).toHaveBeenCalledWith('org-1', 'media-1');
      expect(videoThumbnailService.enqueueGenerate).not.toHaveBeenCalled();
    });

    it.each([
      ['ordinary', {}],
      ['design-preview', { internal: 'design-preview' }],
    ])('enqueues a thumbnail for the %s video', async (_label, metadata) => {
      const { service, jobs, pollJob, mediaRepository, videoThumbnailService } = makeService();
      jobs.set('job-1', makeJob());
      mediaRepository.getFileById.mockResolvedValue({ metadata });
      pollJob.mockResolvedValue({
        status: 'completed',
        artifactUrl: 'https://provider.example.com/out.mp4',
        metadata: {},
      });
      mockSafeFetch.mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'video/mp4', 'content-length': '4' }),
        arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
      });

      expect(await service.processJob('job-1')).toBe('completed');
      expect(mediaRepository.getFileById).toHaveBeenCalledWith('org-1', 'media-1');
      expect(videoThumbnailService.enqueueGenerate).toHaveBeenCalledWith('org-1', 'media-1');
    });

    it('does not enqueue a video thumbnail for non-video operations', async () => {
      const { service, jobs, pollJob, videoThumbnailService } = makeService();
      jobs.set('job-1', makeJob({ operation: 'image' }));
      pollJob.mockResolvedValue({
        status: 'completed',
        artifactUrl: 'https://provider.example.com/out.png',
        metadata: {},
      });
      mockSafeFetch.mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'image/png', 'content-length': '4' }),
        arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
      });

      expect(await service.processJob('job-1')).toBe('completed');
      expect(videoThumbnailService.enqueueGenerate).not.toHaveBeenCalled();
    });

    it('stores actual JPEG slide bytes as an image and skips video thumbnail generation', async () => {
      const { service, jobs, pollJob, orgSettings, storageAdapter, mediaRepository, videoThumbnailService } = makeService();
      jobs.set('job-1', makeJob({ operation: 'slide' }));
      orgSettings.getConfigForProvider.mockResolvedValue({
        credentials: { apiKey: 'k' },
        storageProviderId: null,
        storageRootFolderId: 'root-1',
        version: 'v1',
      });
      pollJob.mockResolvedValue({
        status: 'completed',
        artifactUrl: 'https://provider.example.com/slide',
      });
      mockSafeFetch.mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'video/mp4' }),
        arrayBuffer: async () => tinyJpeg.buffer.slice(
          tinyJpeg.byteOffset,
          tinyJpeg.byteOffset + tinyJpeg.byteLength,
        ),
      });

      expect(await service.processJob('job-1')).toBe('completed');

      expect(mockPrepareVideoArtifact).toHaveBeenCalledWith(tinyJpeg, 'image/jpeg');
      expect(storageAdapter.writeBuffer).toHaveBeenCalledWith(tinyJpeg, 'image/jpeg');
      expect(orgSettings.getStandardFolderId).toHaveBeenCalledWith('org-1', 'root-1', 'images');
      expect(mediaRepository.saveGeneratedMedia).toHaveBeenCalledWith('org-1', expect.objectContaining({
        name: 'slide-job-1.jpg',
        type: 'image',
        metadata: expect.objectContaining({ mime: 'image/jpeg' }),
      }));
      expect(videoThumbnailService.enqueueGenerate).not.toHaveBeenCalled();
    });

    it.each([
      ['image/gif', Buffer.from('GIF89a'), 'gif'],
      ['image/webp', Buffer.concat([Buffer.from('RIFF'), Buffer.from([4, 0, 0, 0]), Buffer.from('WEBP')]), 'webp'],
    ])('preserves the slide operation category for %s', async (mime, bytes, ext) => {
      const { service, jobs, pollJob, mediaRepository, videoThumbnailService } = makeService();
      jobs.set('job-1', makeJob({ operation: 'slide' }));
      pollJob.mockResolvedValue({
        status: 'completed',
        artifactUrl: `data:${mime};base64,${bytes.toString('base64')}`,
      });

      expect(await service.processJob('job-1')).toBe('completed');

      expect(mediaRepository.saveGeneratedMedia).toHaveBeenCalledWith('org-1', expect.objectContaining({
        name: `slide-job-1.${ext}`,
        type: 'video',
        metadata: expect.objectContaining({ mime }),
      }));
      expect(videoThumbnailService.enqueueGenerate).toHaveBeenCalledWith('org-1', 'media-1');
    });

    it('detects a normal MP4 from bytes when the response MIME is octet-stream', async () => {
      const { service, jobs, pollJob, storageAdapter, mediaRepository, videoThumbnailService } = makeService();
      jobs.set('job-1', makeJob());
      pollJob.mockResolvedValue({
        status: 'completed',
        artifactUrl: `data:application/octet-stream;base64,${tinyMp4.toString('base64')}`,
      });

      expect(await service.processJob('job-1')).toBe('completed');

      expect(storageAdapter.writeBuffer).toHaveBeenCalledWith(tinyMp4, 'video/mp4');
      expect(mediaRepository.saveGeneratedMedia).toHaveBeenCalledWith('org-1', expect.objectContaining({
        name: 'video-job-1.mp4',
        type: 'video',
        metadata: expect.objectContaining({ mime: 'video/mp4' }),
      }));
      expect(videoThumbnailService.enqueueGenerate).toHaveBeenCalledWith('org-1', 'media-1');
    });

    it('stores remuxed video bytes and canonical actual metadata without dropping provider provenance', async () => {
      const { service, jobs, pollJob, storageAdapter, mediaRepository } = makeService();
      const remuxed = Buffer.from('remuxed-video');
      jobs.set('job-1', makeJob());
      pollJob.mockResolvedValue({
        status: 'completed',
        artifactUrl: `data:application/octet-stream;base64,${tinyMp4.toString('base64')}`,
        metadata: {
          provider: 'provider-reported-name',
          model: 'dream-machine',
          durationSeconds: 99,
          mime: 'application/octet-stream',
        },
      });
      mockPrepareVideoArtifact.mockResolvedValueOnce({
        buffer: remuxed,
        metadata: {
          dimensions: { width: 1280, height: 720 },
          durationMs: 5234,
        },
      });

      expect(await service.processJob('job-1')).toBe('completed');

      expect(mockPrepareVideoArtifact).toHaveBeenCalledWith(tinyMp4, 'video/mp4');
      expect(storageAdapter.writeBuffer).toHaveBeenCalledWith(remuxed, 'video/mp4');
      expect(mediaRepository.saveGeneratedMedia).toHaveBeenCalledWith(
        'org-1',
        expect.objectContaining({
          fileSize: remuxed.length,
          metadata: expect.objectContaining({
            provider: 'provider-reported-name',
            model: 'dream-machine',
            durationSeconds: 99,
            dimensions: { width: 1280, height: 720 },
            durationMs: 5234,
            mime: 'video/mp4',
            source: 'ai-media',
          }),
        }),
      );
    });

    it('uses the bound storage provider adapter when configured', async () => {
      const { service, jobs, pollJob, orgSettings, storageService } = makeService();
      jobs.set('job-1', makeJob());
      orgSettings.getConfigForProvider.mockResolvedValue({
        credentials: { apiKey: 'k' },
        storageProviderId: 'sp-1',
        storageRootFolderId: null,
        version: 'v1',
      });
      pollJob.mockResolvedValue({ status: 'completed', artifactUrl: 'data:video/mp4;base64,AAAA' });

      await service.processJob('job-1');
      expect(storageService.getAdapter).toHaveBeenCalledWith('sp-1', 'org-1');
      expect(storageService.getLocalAdapterForOrg).not.toHaveBeenCalled();
    });

    it('decodes data: URI artifacts without fetching', async () => {
      const { service, jobs, pollJob, storageAdapter } = makeService();
      jobs.set('job-1', makeJob());
      pollJob.mockResolvedValue({
        status: 'completed',
        artifactUrl: `data:video/mp4;base64,${Buffer.from('vid').toString('base64')}`,
      });

      expect(await service.processJob('job-1')).toBe('completed');
      expect(mockSafeFetch).not.toHaveBeenCalled();
      expect(storageAdapter.writeBuffer).toHaveBeenCalledWith(expect.any(Buffer), 'video/mp4');
    });

    it('fails the job when the artifact download fails', async () => {
      const { service, jobs, pollJob } = makeService();
      jobs.set('job-1', makeJob());
      pollJob.mockResolvedValue({ status: 'completed', artifactUrl: 'https://provider.example.com/gone.mp4' });
      mockSafeFetch.mockResolvedValue({ ok: false, status: 404, headers: new Headers() });

      expect(await service.processJob('job-1')).toBe('failed');
      expect(jobs.get('job-1')!.error).toContain('Failed to store generated artifact');
    });

    it('fails jobs whose adapter cannot poll', async () => {
      const { service, jobs, resolution } = makeService();
      jobs.set('job-1', makeJob());
      resolution.resolveMedia.mockReturnValue({ identifier: 'x' }); // no pollJob

      expect(await service.processJob('job-1')).toBe('failed');
    });

    it('fails jobs whose provider config is gone', async () => {
      const { service, jobs, orgSettings } = makeService();
      jobs.set('job-1', makeJob());
      orgSettings.getConfigForProvider.mockResolvedValue(null);

      expect(await service.processJob('job-1')).toBe('failed');
    });
  });

  describe('processJob Reel.Farm slideshow completion', () => {
    function slideshowCtx() {
      const ctx = makeService();
      const inputJson = JSON.stringify({
        operation: 'video',
        input: { aspect_ratio: '9:16', keep_original_aspect_ratio: true, duration: 6 },
      });
      ctx.jobs.set('job-1', makeJob({ provider: 'reelfarm', inputJson }));
      ctx.pollJob.mockResolvedValue({
        status: 'completed',
        slideshow: {
          slides: [
            'https://slides.reel.farm/slide-0.jpg',
            'https://slides.reel.farm/slide-1.jpg',
          ],
        },
        metadata: { provider: 'reelfarm' },
      });
      return ctx;
    }

    it('transforms ordered slides into one MP4 on the original job without JPEG siblings', async () => {
      const { service, jobs, aiSettings, mediaRepository, storageAdapter, notificationService, videoThumbnailService } = slideshowCtx();

      expect(await service.processJob('job-1')).toBe('completed');

      expect(mockReelFarmSlideshowOptions).toHaveBeenCalledWith(jobs.get('job-1')!.inputJson);
      expect(mockTransformReelFarmSlideshow).toHaveBeenCalledWith([
        'https://slides.reel.farm/slide-0.jpg',
        'https://slides.reel.farm/slide-1.jpg',
      ], expect.any(Object));
      expect(mockSafeFetch).not.toHaveBeenCalled();
      expect(aiSettings.createMediaJob).not.toHaveBeenCalled();
      expect(storageAdapter.writeBuffer).toHaveBeenCalledTimes(1);
      expect(storageAdapter.writeBuffer).toHaveBeenCalledWith(expect.any(Buffer), 'video/mp4');
      expect(mediaRepository.saveGeneratedMedia).toHaveBeenCalledTimes(1);
      expect(mediaRepository.saveGeneratedMedia).toHaveBeenCalledWith('org-1', expect.objectContaining({
        name: 'video-job-1.mp4',
        type: 'video',
        metadata: expect.objectContaining({ provider: 'reelfarm', durationSeconds: 8 }),
      }));
      expect(jobs.get('job-1')!.status).toBe('completed');
      expect(jobs.get('job-1')!.artifactUrl).toBe('/uploads/org-1/artifact.mp4');
      expect(notificationService.notify).toHaveBeenCalledTimes(1);
      expect(videoThumbnailService.enqueueGenerate).toHaveBeenCalledWith('org-1', 'media-1');
    });

    it('is claim-idempotent under concurrent completion', async () => {
      const { service, mediaRepository, notificationService } = slideshowCtx();

      const results = await Promise.all([service.processJob('job-1'), service.processJob('job-1')]);

      expect(results.filter((result) => result === 'completed')).toHaveLength(1);
      expect(results.filter((result) => result === 'skipped')).toHaveLength(1);
      expect(mockTransformReelFarmSlideshow).toHaveBeenCalledTimes(1);
      expect(mediaRepository.saveGeneratedMedia).toHaveBeenCalledTimes(1);
      expect(notificationService.notify).toHaveBeenCalledTimes(1);
    });

    it('fails conversion errors with redacted details and creates no files or siblings', async () => {
      const { service, jobs, aiSettings, mediaRepository } = slideshowCtx();
      mockTransformReelFarmSlideshow.mockRejectedValueOnce(
        new Error('download failed: https://slides.reel.farm/a.jpg?token=fixture-secret'),
      );

      expect(await service.processJob('job-1')).toBe('failed');

      expect(jobs.get('job-1')!.status).toBe('failed');
      expect(jobs.get('job-1')!.error).toContain('token=[REDACTED]');
      expect(jobs.get('job-1')!.error).not.toContain('fixture-secret');
      expect(aiSettings.createMediaJob).not.toHaveBeenCalled();
      expect(mediaRepository.saveGeneratedMedia).not.toHaveBeenCalled();
    });
  });

  describe('processJob multi-artifact (extraArtifactUrls)', () => {
    function audioCompleteWithExtras() {
      const ctx = makeService();
      ctx.jobs.set('job-1', makeJob({ provider: 'suno', operation: 'audio' }));
      ctx.orgSettings.getConfigForProvider.mockResolvedValue({
        credentials: { apiKey: 'suno-key' },
        storageProviderId: null,
        storageRootFolderId: 'root-1',
        version: 'v1',
      });
      ctx.pollJob.mockResolvedValue({
        status: 'completed',
        artifactUrl: 'https://cdn.suno/a.mp3',
        extraArtifactUrls: ['https://cdn.suno/b.mp3'],
        metadata: { mime: 'audio/mpeg' },
      });
      mockSafeFetch.mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'audio/mpeg', 'content-length': '3' }),
        arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
      });
      return ctx;
    }

    it('lands the primary artifact AND a sibling completed job per extra URL', async () => {
      const { service, aiSettings, mediaRepository } = audioCompleteWithExtras();

      expect(await service.processJob('job-1')).toBe('completed');

      // one sibling job created for the single extra clip, same provider/operation as the primary
      expect(aiSettings.createMediaJob).toHaveBeenCalledTimes(1);
      expect(aiSettings.createMediaJob).toHaveBeenCalledWith(
        expect.objectContaining({ provider: 'suno', operation: 'audio', status: 'pending' }),
      );
      // both clips stored (primary + sibling)
      expect(mediaRepository.saveGeneratedMedia).toHaveBeenCalledTimes(2);
      // the sibling was completed with the stored tenant path
      expect(aiSettings.updateMediaJob).toHaveBeenCalledWith(
        'org-1',
        'job-1-x0',
        expect.objectContaining({ status: 'completed' }),
      );
    });

    it('is idempotent: a second sweep on the now-completed primary creates no more siblings', async () => {
      const { service, aiSettings } = audioCompleteWithExtras();

      expect(await service.processJob('job-1')).toBe('completed');
      expect(aiSettings.createMediaJob).toHaveBeenCalledTimes(1);

      // primary is now `completed` → processJob short-circuits to 'skipped', no new siblings
      expect(await service.processJob('job-1')).toBe('skipped');
      expect(aiSettings.createMediaJob).toHaveBeenCalledTimes(1);
    });

    it('caps the extra-artifact fan-out at 8 siblings (§6.2) and reports the overflow', async () => {
      const { service, jobs, orgSettings, pollJob, aiSettings, notificationService } = makeService();
      jobs.set('job-1', makeJob({ provider: 'suno', operation: 'audio' }));
      orgSettings.getConfigForProvider.mockResolvedValue({
        credentials: { apiKey: 'suno-key' },
        storageProviderId: null,
        storageRootFolderId: 'root-1',
        version: 'v1',
      });
      pollJob.mockResolvedValue({
        status: 'completed',
        artifactUrl: 'https://cdn.suno/primary.mp3',
        extraArtifactUrls: Array.from({ length: 12 }, (_, i) => `https://cdn.suno/extra-${i}.mp3`),
        metadata: { mime: 'audio/mpeg' },
      });
      mockSafeFetch.mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'audio/mpeg', 'content-length': '3' }),
        arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
      });

      expect(await service.processJob('job-1')).toBe('completed');
      // 12 extras offered, only 8 siblings created (one createMediaJob per sibling).
      expect(aiSettings.createMediaJob).toHaveBeenCalledTimes(8);
      // the primary "ready" notice plus one batch notice that names the four over-cap extras
      expect(notificationService.notify).toHaveBeenCalledTimes(2);
      expect(notificationService.notify).toHaveBeenLastCalledWith(
        expect.objectContaining({
          title: 'AI audio batch partly saved',
          message:
            '8 of 12 extra audio files from this batch were saved to the media library. ' +
            '4 were not saved: the batch exceeded the 8-extra-artifact limit.',
          metadata: expect.objectContaining({ savedExtras: 8, droppedExtras: 4 }),
        }),
      );
    });

    it('notifies once for the primary and once for the batch of extra takes', async () => {
      const { service, notificationService } = audioCompleteWithExtras();

      expect(await service.processJob('job-1')).toBe('completed');
      // The primary fires its "ready" notice; the sibling itself completes with notify:false
      // and one aggregate batch notice names the extra take so it is not Files-only.
      expect(notificationService.notify).toHaveBeenCalledTimes(2);
      expect(notificationService.notify).toHaveBeenLastCalledWith({
        orgId: 'org-1',
        category: 'media',
        title: 'AI audio batch ready',
        message: '1 extra audio file from this batch was saved to the media library, alongside the first.',
        link: '/files',
        metadata: { extraCount: 1, batchPrimaryJobId: 'job-1', mediaJobId: 'job-1', operation: 'audio' },
        channels: { email: false, push: false, inApp: true },
      });
    });

    it('does not repeat the batch notice on a second sweep of the completed primary', async () => {
      const { service, notificationService } = audioCompleteWithExtras();

      expect(await service.processJob('job-1')).toBe('completed');
      expect(await service.processJob('job-1')).toBe('skipped');
      // the claim short-circuit means the batch notice is emitted exactly once
      expect(notificationService.notify).toHaveBeenCalledTimes(2);
    });
  });

  describe('landExtraArtifacts (sync fan-out entry point)', () => {
    function imagePrimary() {
      const ctx = makeService();
      const primary = makeJob({ provider: 'ideogram', operation: 'image', status: 'completed' });
      ctx.orgSettings.getConfigForProvider.mockResolvedValue({
        credentials: { apiKey: 'ideogram-key' },
        storageProviderId: null,
        storageRootFolderId: 'root-1',
        version: 'v1',
      });
      mockSafeFetch.mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'image/png', 'content-length': '3' }),
        arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
      });
      return { ctx, primary };
    }

    it('lands each extra URL as its own sibling completed job on the primary provider/operation', async () => {
      const { ctx, primary } = imagePrimary();
      await ctx.service.landExtraArtifacts(primary, ['https://cdn.test/b.png'], { mime: 'image/png' });

      expect(ctx.aiSettings.createMediaJob).toHaveBeenCalledTimes(1);
      expect(ctx.aiSettings.createMediaJob).toHaveBeenCalledWith(
        expect.objectContaining({ provider: 'ideogram', operation: 'image', status: 'pending' }),
      );
      expect(ctx.mediaRepository.saveGeneratedMedia).toHaveBeenCalledTimes(1);
      expect(ctx.aiSettings.updateMediaJob).toHaveBeenCalledWith(
        'org-1',
        'job-1-x0',
        expect.objectContaining({ status: 'completed' }),
      );
      // the sibling itself completes silently, but the saved extra is named by one
      // persistent in-app batch notice instead of being discoverable only in Files
      expect(ctx.notificationService.notify).toHaveBeenCalledTimes(1);
      expect(ctx.notificationService.notify).toHaveBeenCalledWith({
        orgId: 'org-1',
        category: 'media',
        title: 'AI image batch ready',
        message: '1 extra image file from this batch was saved to the media library, alongside the first.',
        link: '/files',
        metadata: { extraCount: 1, batchPrimaryJobId: 'job-1', mediaJobId: 'job-1', operation: 'image' },
        channels: { email: false, push: false, inApp: true },
      });
    });

    it('reports the over-cap extras instead of claiming the capped batch is complete (§6.2)', async () => {
      const { ctx, primary } = imagePrimary();
      await expect(
        ctx.service.landExtraArtifacts(
          primary,
          Array.from({ length: 12 }, (_, i) => `https://cdn.test/extra-${i}.png`),
        ),
      ).resolves.toBe(8);
      expect(ctx.aiSettings.createMediaJob).toHaveBeenCalledTimes(8);
      // one aggregate notice for the whole batch, not one per extra
      expect(ctx.notificationService.notify).toHaveBeenCalledTimes(1);
      expect(ctx.notificationService.notify).toHaveBeenCalledWith({
        orgId: 'org-1',
        category: 'media',
        title: 'AI image batch partly saved',
        message:
          '8 of 12 extra image files from this batch were saved to the media library. ' +
          '4 were not saved: the batch exceeded the 8-extra-artifact limit.',
        link: '/media/queue?job=job-1',
        metadata: {
          extraCount: 8,
          batchPrimaryJobId: 'job-1',
          attemptedExtras: 12,
          savedExtras: 8,
          droppedExtras: 4,
          overCapExtras: 4,
          mediaJobId: 'job-1',
          operation: 'image',
        },
        channels: { email: false, push: false, inApp: true },
      });
    });

    it('keeps the cap reason when several distinct storage failures also drop extras', async () => {
      const { ctx, primary } = imagePrimary();
      // 12 extras: 8 attempted, two fail for different reasons, six land, four are over cap.
      ctx.storageAdapter.writeBuffer
        .mockRejectedValueOnce(new Error('disk A down'))
        .mockRejectedValueOnce(new Error('disk B down'))
        .mockResolvedValue('/uploads/org-1/extra.png');

      await expect(
        ctx.service.landExtraArtifacts(
          primary,
          Array.from({ length: 12 }, (_, i) => `https://cdn.test/extra-${i}.png`),
        ),
      ).resolves.toBe(6);

      expect(ctx.aiSettings.createMediaJob).toHaveBeenCalledTimes(8);
      const notice = ctx.notificationService.notify.mock.calls[0][0];
      expect(notice.title).toBe('AI image batch partly saved');
      // The cap reason must survive the bounded reason list: the four over-cap losses are
      // counted in the notice and would otherwise be unexplained.
      expect(notice.message).toBe(
        '6 of 12 extra image files from this batch were saved to the media library. ' +
          '6 were not saved: disk A down; the batch exceeded the 8-extra-artifact limit.',
      );
      expect(notice.metadata).toEqual(
        expect.objectContaining({
          savedExtras: 6,
          droppedExtras: 6,
          overCapExtras: 4,
        }),
      );
    });

    it('is a no-op for an empty url list', async () => {
      const { ctx, primary } = imagePrimary();
      await expect(ctx.service.landExtraArtifacts(primary, [])).resolves.toBe(0);
      expect(ctx.aiSettings.createMediaJob).not.toHaveBeenCalled();
      expect(ctx.notificationService.notify).not.toHaveBeenCalled();
    });

    it('reports a failed sibling with the landed/dropped counts and redacted reason', async () => {
      const { ctx, primary } = imagePrimary();
      ctx.storageAdapter.writeBuffer
        .mockRejectedValueOnce(
          new Error(
            'hosted storage refused: https://s3.example/x?X-Amz-Signature=topsecret {"error":"provider secret"}',
          ),
        )
        .mockResolvedValue('/uploads/org-1/b.png');

      await expect(
        ctx.service.landExtraArtifacts(primary, ['https://cdn.test/a.png', 'https://cdn.test/b.png']),
      ).resolves.toBe(1);

      expect(ctx.aiSettings.createMediaJob).toHaveBeenCalledTimes(2);
      const notice = ctx.notificationService.notify.mock.calls[0][0];
      expect(notice.title).toBe('AI image batch partly saved');
      expect(notice.message).toContain(
        '1 of 2 extra image files from this batch was saved to the media library. ' +
          '1 was not saved: hosted storage refused: https://s3.example/x?X-Amz-Signature=[REDACTED]',
      );
      // provider JSON and signed-token values never reach the notification row
      expect(notice.message).not.toContain('topsecret');
      expect(notice.message).not.toContain('provider secret');
      expect(notice.message).toContain('[provider JSON omitted]');
      expect(notice.metadata).toEqual(
        expect.objectContaining({
          extraCount: 1,
          attemptedExtras: 2,
          savedExtras: 1,
          droppedExtras: 1,
          overCapExtras: 0,
        }),
      );
    });

    it('reports a batch where no extra lands instead of staying silent', async () => {
      const { ctx, primary } = imagePrimary();
      ctx.mediaRepository.saveGeneratedMedia.mockRejectedValue(new Error('storage down'));

      await expect(
        ctx.service.landExtraArtifacts(primary, ['https://cdn.test/a.png']),
      ).resolves.toBe(0);
      expect(ctx.notificationService.notify).toHaveBeenCalledTimes(1);
      expect(ctx.notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'AI image batch not saved',
          message:
            'None of the 1 extra image file from this batch could be saved: storage down',
          metadata: expect.objectContaining({
            extraCount: 0,
            savedExtras: 0,
            droppedExtras: 1,
          }),
        }),
      );
    });

    it('does not report a sibling that is still retryable', async () => {
      const { ctx, primary } = imagePrimary();
      // completeJob false while the row stays pending models the transient-artifact retry path;
      // it is not a terminal loss, so the batch notice must not fire.
      vi.spyOn(ctx.service, 'completeJob').mockResolvedValueOnce(false);

      await expect(
        ctx.service.landExtraArtifacts(primary, ['https://cdn.test/a.png']),
      ).resolves.toBe(0);
      expect(ctx.notificationService.notify).not.toHaveBeenCalled();
    });
  });

  describe('§6.2 extra-artifact batch crash recovery', () => {
    function batchPrimary(overrides: Partial<AIMediaJob> = {}) {
      const ctx = makeService();
      ctx.orgSettings.getConfigForProvider.mockResolvedValue({
        credentials: { apiKey: 'ideogram-key' },
        storageProviderId: null,
        storageRootFolderId: 'root-1',
        version: 'v1',
      });
      mockSafeFetch.mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'image/png', 'content-length': '3' }),
        arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
      });
      const primary = makeJob({
        id: 'job-1',
        provider: 'ideogram',
        operation: 'image',
        status: 'completed',
        extraArtifactsJson: JSON.stringify({
          urls: ['https://cdn.test/a.png', 'https://cdn.test/b.png', 'https://cdn.test/c.png'],
          total: 3,
          metadata: { mime: 'image/png' },
        }),
        extraBatchPending: true,
        ...overrides,
      });
      ctx.jobs.set('job-1', primary);
      return { ctx, primary };
    }

    it('persists the plan in the same write that completes the primary, before any sibling', async () => {
      const ctx = makeService();
      ctx.jobs.set('job-1', makeJob({ provider: 'ideogram', operation: 'image' }));
      ctx.orgSettings.getConfigForProvider.mockResolvedValue({
        credentials: { apiKey: 'ideogram-key' },
        storageProviderId: null,
        storageRootFolderId: 'root-1',
        version: 'v1',
      });
      ctx.pollJob.mockResolvedValue({
        status: 'completed',
        artifactUrl: 'https://cdn.test/primary.png',
        extraArtifactUrls: ['https://cdn.test/a.png', 'https://cdn.test/b.png'],
        metadata: { mime: 'image/png' },
      });
      mockSafeFetch.mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'image/png', 'content-length': '3' }),
        arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
      });

      expect(await ctx.service.processJob('job-1')).toBe('completed');

      const completion = ctx.aiSettings.updateMediaJob.mock.calls.find(
        ([, id, data]) => id === 'job-1' && (data as { status?: string }).status === 'completed',
      );
      expect(completion).toBeTruthy();
      const data = completion![2] as { extraArtifactsJson?: string; extraBatchPending?: boolean };
      expect(data.extraBatchPending).toBe(true);
      expect(JSON.parse(data.extraArtifactsJson!)).toEqual({
        urls: ['https://cdn.test/a.png', 'https://cdn.test/b.png'],
        total: 2,
        metadata: { mime: 'image/png' },
      });
      // the durable record exists BEFORE the fan-out creates its first sibling
      const completionOrder = ctx.aiSettings.updateMediaJob.mock.invocationCallOrder[
        ctx.aiSettings.updateMediaJob.mock.calls.indexOf(completion!)
      ];
      expect(completionOrder).toBeLessThan(
        ctx.aiSettings.createMediaJob.mock.invocationCallOrder[0],
      );
    });

    it('resumes a fan-out that died after the first sibling landed', async () => {
      const { ctx } = batchPrimary();
      // x0 landed before the process died; x1/x2 were never attempted.
      ctx.jobs.set(
        'job-1-x0',
        makeJob({ id: 'job-1-x0', provider: 'ideogram', operation: 'image', status: 'completed' }),
      );

      await expect(ctx.service.resumePendingExtraArtifactBatches()).resolves.toBe(1);

      // the two paid extras the dead process never attempted are now landed
      expect(ctx.aiSettings.createMediaJob).toHaveBeenCalledTimes(2);
      expect(ctx.aiSettings.createMediaJob).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'job-1-x1', status: 'pending' }),
      );
      expect(ctx.aiSettings.createMediaJob).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'job-1-x2', status: 'pending' }),
      );
      expect(ctx.mediaRepository.saveGeneratedMedia).toHaveBeenCalledTimes(2);
      // the already-landed sibling is counted, not re-downloaded
      expect(mockSafeFetch).toHaveBeenCalledTimes(2);
      // every completed extra — including the one that landed before the crash — is covered by
      // one persistent batch notice
      expect(ctx.notificationService.notify).toHaveBeenCalledTimes(1);
      expect(ctx.notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'AI image batch ready',
          message:
            '3 extra image files from this batch were saved to the media library, alongside the first.',
          link: '/files',
        }),
      );
      // the plan is consumed so the sweep stops selecting it
      expect(ctx.jobs.get('job-1')!.extraBatchPending).toBe(false);
      expect(ctx.jobs.get('job-1')!.extraArtifactsJson).toBeNull();
    });

    it('resumes a batch whose primary completed but no sibling was attempted', async () => {
      const { ctx } = batchPrimary({
        extraArtifactsJson: JSON.stringify({
          urls: ['https://cdn.test/a.png'],
          total: 1,
          metadata: { mime: 'image/png' },
        }),
      });

      await expect(ctx.service.resumePendingExtraArtifactBatches()).resolves.toBe(1);

      expect(ctx.aiSettings.createMediaJob).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'job-1-x0' }),
      );
      expect(ctx.mediaRepository.saveGeneratedMedia).toHaveBeenCalledTimes(1);
      expect(ctx.notificationService.notify).toHaveBeenCalledTimes(1);
      expect(ctx.jobs.get('job-1')!.extraBatchPending).toBe(false);
    });

    it('is idempotent: a second resume neither duplicates a File nor repeats the notice', async () => {
      const { ctx } = batchPrimary();

      await ctx.service.resumePendingExtraArtifactBatches();
      const createsAfterFirst = ctx.aiSettings.createMediaJob.mock.calls.length;
      const noticesAfterFirst = ctx.notificationService.notify.mock.calls.length;

      await expect(ctx.service.resumePendingExtraArtifactBatches()).resolves.toBe(0);

      expect(ctx.aiSettings.createMediaJob).toHaveBeenCalledTimes(createsAfterFirst);
      expect(ctx.mediaRepository.saveGeneratedMedia).toHaveBeenCalledTimes(3);
      expect(ctx.notificationService.notify).toHaveBeenCalledTimes(noticesAfterFirst);
    });

    it('keeps the plan outstanding while a sibling is still landing, then finishes it', async () => {
      const { ctx } = batchPrimary();
      ctx.jobs.set(
        'job-1-x1',
        makeJob({ id: 'job-1-x1', provider: 'ideogram', operation: 'image', status: 'landing' }),
      );

      await expect(ctx.service.resumePendingExtraArtifactBatches()).resolves.toBe(1);

      // x0 landed, x2 landed, x1 is another worker's in-flight completion: no notice yet
      expect(ctx.notificationService.notify).not.toHaveBeenCalled();
      expect(ctx.jobs.get('job-1')!.extraBatchPending).toBe(true);

      // the stale-landing reclaim resets x1 to processing; the next sweep lands it and notifies
      ctx.jobs.get('job-1-x1')!.status = 'processing';
      await expect(ctx.service.resumePendingExtraArtifactBatches()).resolves.toBe(1);
      expect(ctx.notificationService.notify).toHaveBeenCalledTimes(1);
      expect(ctx.jobs.get('job-1')!.extraBatchPending).toBe(false);
    });

    it('keeps the plan when the notice cannot be persisted, and retries it', async () => {
      const { ctx } = batchPrimary({
        extraArtifactsJson: JSON.stringify({
          urls: ['https://cdn.test/a.png'],
          total: 1,
          metadata: { mime: 'image/png' },
        }),
      });
      ctx.notificationService.notify.mockRejectedValueOnce(new Error('notification db down'));

      await expect(ctx.service.resumePendingExtraArtifactBatches()).resolves.toBe(1);
      expect(ctx.jobs.get('job-1')!.extraBatchPending).toBe(true);

      await expect(ctx.service.resumePendingExtraArtifactBatches()).resolves.toBe(1);
      expect(ctx.notificationService.notify).toHaveBeenCalledTimes(2);
      expect(ctx.jobs.get('job-1')!.extraBatchPending).toBe(false);
    });

    it('replays the notice when the finalizer died after claiming the batch', async () => {
      const { ctx } = batchPrimary({
        extraArtifactsJson: JSON.stringify({
          urls: ['https://cdn.test/a.png', 'https://cdn.test/b.png'],
          total: 2,
          metadata: { mime: 'image/png' },
          finalizing: true,
        }),
      });
      ctx.jobs.set(
        'job-1-x0',
        makeJob({ id: 'job-1-x0', provider: 'ideogram', operation: 'image', status: 'completed' }),
      );
      ctx.jobs.set(
        'job-1-x1',
        makeJob({ id: 'job-1-x1', provider: 'ideogram', operation: 'image', status: 'completed' }),
      );

      await expect(ctx.service.resumePendingExtraArtifactBatches()).resolves.toBe(1);

      expect(ctx.aiSettings.createMediaJob).not.toHaveBeenCalled();
      expect(ctx.notificationService.notify).toHaveBeenCalledTimes(1);
      expect(ctx.jobs.get('job-1')!.extraBatchPending).toBe(false);
    });

    it('reports the full paid batch (cap overflow included) after a resume', async () => {
      const urls = Array.from({ length: 8 }, (_, i) => `https://cdn.test/extra-${i}.png`);
      const { ctx } = batchPrimary({
        extraArtifactsJson: JSON.stringify({ urls, total: 12, metadata: { mime: 'image/png' } }),
      });

      await expect(ctx.service.resumePendingExtraArtifactBatches()).resolves.toBe(1);

      expect(ctx.aiSettings.createMediaJob).toHaveBeenCalledTimes(8);
      expect(ctx.notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'AI image batch partly saved',
          message:
            '8 of 12 extra image files from this batch were saved to the media library. ' +
            '4 were not saved: the batch exceeded the 8-extra-artifact limit.',
          metadata: expect.objectContaining({
            attemptedExtras: 12,
            savedExtras: 8,
            droppedExtras: 4,
            overCapExtras: 4,
          }),
        }),
      );
    });

    it('sends exactly one notice when a live fan-out races the sweep on the same batch', async () => {
      const { ctx, primary } = batchPrimary({
        extraArtifactsJson: JSON.stringify({
          urls: ['https://cdn.test/a.png', 'https://cdn.test/b.png'],
          total: 2,
          metadata: { mime: 'image/png' },
        }),
      });

      await Promise.all([
        ctx.service.landExtraArtifacts(primary, ['https://cdn.test/a.png', 'https://cdn.test/b.png']),
        ctx.service.resumePendingExtraArtifactBatches(),
      ]);

      // Neither concurrent pass may report a *loss* while the other is landing a sibling; a
      // later sweep finalizes once the rows are terminal — exactly one notice for the batch.
      await ctx.service.resumePendingExtraArtifactBatches();
      expect(ctx.notificationService.notify).toHaveBeenCalledTimes(1);
      expect(ctx.mediaRepository.saveGeneratedMedia).toHaveBeenCalledTimes(2);
    });

    it('records a durable plan for direct callers before landing', async () => {
      const ctx = makeService();
      const primary = makeJob({
        id: 'job-9',
        provider: 'ideogram',
        operation: 'image',
        status: 'completed',
        extraArtifactsJson: null,
      });
      ctx.orgSettings.getConfigForProvider.mockResolvedValue({
        credentials: { apiKey: 'ideogram-key' },
        storageProviderId: null,
        storageRootFolderId: 'root-1',
        version: 'v1',
      });
      mockSafeFetch.mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'image/png', 'content-length': '3' }),
        arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
      });

      await ctx.service.landExtraArtifacts(primary, ['https://cdn.test/a.png']);

      const planWrite = ctx.aiSettings.updateMediaJob.mock.calls.find(
        ([, id, data]) => id === 'job-9' && (data as { extraArtifactsJson?: string }).extraArtifactsJson,
      );
      expect(planWrite).toBeTruthy();
      expect(
        ctx.aiSettings.updateMediaJob.mock.invocationCallOrder[
          ctx.aiSettings.updateMediaJob.mock.calls.indexOf(planWrite!)
        ],
      ).toBeLessThan(ctx.aiSettings.createMediaJob.mock.invocationCallOrder[0]);
      expect(ctx.jobs.get('job-9')!.extraBatchPending).toBe(false);
    });

    it('still sends the aggregate notice when the fallback plan write fails', async () => {
      const ctx = makeService();
      const primary = makeJob({
        id: 'job-9',
        provider: 'ideogram',
        operation: 'image',
        status: 'completed',
        extraArtifactsJson: null,
        extraBatchPending: false,
      });
      ctx.jobs.set('job-9', primary);
      ctx.orgSettings.getConfigForProvider.mockResolvedValue({
        credentials: { apiKey: 'ideogram-key' },
        storageProviderId: null,
        storageRootFolderId: 'root-1',
        version: 'v1',
      });
      mockSafeFetch.mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'image/png', 'content-length': '3' }),
        arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
      });
      // A direct caller completed the primary without a plan; persisting the fallback plan fails.
      ctx.aiSettings.updateMediaJob.mockRejectedValueOnce(new Error('plan write refused'));

      await expect(
        ctx.service.landExtraArtifacts(primary, ['https://cdn.test/a.png']),
      ).resolves.toBe(1);

      // the paid extra still lands, and is announced even though nothing durable was recorded
      expect(ctx.mediaRepository.saveGeneratedMedia).toHaveBeenCalledTimes(1);
      expect(ctx.notificationService.notify).toHaveBeenCalledTimes(1);
      expect(ctx.notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'AI image batch ready',
          message:
            '1 extra image file from this batch was saved to the media library, alongside the first.',
        }),
      );
      // nothing was persisted, so there is no CAS to claim and no plan to clear
      expect(ctx.aiSettings.claimExtraArtifactBatchState).not.toHaveBeenCalled();
      expect(ctx.aiSettings.clearExtraArtifactBatch).not.toHaveBeenCalled();
      expect(ctx.jobs.get('job-9')!.extraArtifactsJson).toBeNull();
      expect(ctx.jobs.get('job-9')!.extraBatchPending).toBe(false);
    });

    it('reports landed extras and an unknown sibling when a non-durable fan-out read throws', async () => {
      const ctx = makeService();
      const primary = makeJob({
        id: 'job-9',
        provider: 'ideogram',
        operation: 'image',
        status: 'completed',
        extraArtifactsJson: null,
        extraBatchPending: false,
      });
      ctx.jobs.set('job-9', primary);
      ctx.orgSettings.getConfigForProvider.mockResolvedValue({
        credentials: { apiKey: 'ideogram-key' },
        storageProviderId: null,
        storageRootFolderId: 'root-1',
        version: 'v1',
      });
      mockSafeFetch.mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'image/png', 'content-length': '3' }),
        arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
      });
      // No persisted plan: the fallback plan write fails, so there is nothing to resume from.
      ctx.aiSettings.updateMediaJob.mockRejectedValueOnce(new Error('plan write refused'));
      const readJob = ctx.aiSettings.getMediaJobById.getMockImplementation()!;
      ctx.aiSettings.getMediaJobById.mockImplementation(async (orgId: string, id: string) => {
        if (id === 'job-9-x1') throw new Error('connection pool timeout');
        return readJob(orgId, id);
      });

      await expect(
        ctx.service.landExtraArtifacts(primary, [
          'https://cdn.test/a.png',
          'https://cdn.test/b.png',
        ]),
      ).resolves.toBe(1);

      expect(ctx.mediaRepository.saveGeneratedMedia).toHaveBeenCalledTimes(1);
      expect(ctx.notificationService.notify).toHaveBeenCalledTimes(1);
      expect(ctx.notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'AI image batch partly saved',
          message:
            '1 of 2 extra image files from this batch was saved to the media library. ' +
            '1 was not saved: connection pool timeout',
          metadata: expect.objectContaining({
            attemptedExtras: 2,
            savedExtras: 1,
            droppedExtras: 1,
          }),
        }),
      );
      expect(ctx.aiSettings.claimExtraArtifactBatchState).not.toHaveBeenCalled();
      expect(ctx.aiSettings.clearExtraArtifactBatch).not.toHaveBeenCalled();
    });

    it('reports an unconfirmed non-durable sibling when its post-claim re-read fails', async () => {
      const ctx = makeService();
      const primary = makeJob({
        id: 'job-9',
        provider: 'ideogram',
        operation: 'image',
        status: 'completed',
        extraArtifactsJson: null,
        extraBatchPending: false,
      });
      ctx.jobs.set('job-9', primary);
      ctx.jobs.set(
        'job-9-x1',
        makeJob({
          id: 'job-9-x1',
          provider: 'ideogram',
          operation: 'image',
          status: 'pending',
          artifactUrl: null,
        }),
      );
      ctx.orgSettings.getConfigForProvider.mockResolvedValue({
        credentials: { apiKey: 'ideogram-key' },
        storageProviderId: null,
        storageRootFolderId: 'root-1',
        version: 'v1',
      });
      mockSafeFetch.mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'image/png', 'content-length': '3' }),
        arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
      });
      ctx.aiSettings.updateMediaJob.mockRejectedValueOnce(new Error('plan write refused'));
      const readJob = ctx.aiSettings.getMediaJobById.getMockImplementation()!;
      let x1Reads = 0;
      ctx.aiSettings.getMediaJobById.mockImplementation(async (orgId: string, id: string) => {
        if (id === 'job-9-x1' && ++x1Reads > 1) throw new Error('connection pool timeout');
        return readJob(orgId, id);
      });
      const claimStatus = ctx.aiSettings.claimMediaJobStatus.getMockImplementation()!;
      ctx.aiSettings.claimMediaJobStatus.mockImplementation(
        async (orgId: string, id: string, from: string[], to: string) => {
          if (id === 'job-9-x1') return 0;
          return claimStatus(orgId, id, from, to);
        },
      );

      await expect(
        ctx.service.landExtraArtifacts(primary, [
          'https://cdn.test/a.png',
          'https://cdn.test/b.png',
        ]),
      ).resolves.toBe(1);

      expect(ctx.mediaRepository.saveGeneratedMedia).toHaveBeenCalledTimes(1);
      expect(ctx.notificationService.notify).toHaveBeenCalledTimes(1);
      expect(ctx.notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'AI image batch partly saved',
          message:
            '1 of 2 extra image files from this batch was saved to the media library. ' +
            '1 was not saved: connection pool timeout',
          metadata: expect.objectContaining({
            attemptedExtras: 2,
            savedExtras: 1,
            droppedExtras: 1,
          }),
        }),
      );
      expect(ctx.aiSettings.clearExtraArtifactBatch).not.toHaveBeenCalled();
    });

    it('retries an unknown-state sibling read instead of reporting and clearing the batch', async () => {
      const { ctx } = batchPrimary({
        extraArtifactsJson: JSON.stringify({
          urls: ['https://cdn.test/a.png'],
          total: 1,
          metadata: { mime: 'image/png' },
        }),
      });
      const readJob = ctx.aiSettings.getMediaJobById.getMockImplementation()!;
      let failures = 1;
      ctx.aiSettings.getMediaJobById.mockImplementation(async (orgId: string, id: string) => {
        if (id === 'job-1-x0' && failures-- > 0) throw new Error('connection pool timeout');
        return readJob(orgId, id);
      });

      await expect(ctx.service.resumePendingExtraArtifactBatches()).resolves.toBe(1);

      // The sibling read threw: that is an UNKNOWN state, not a confirmed loss. The plan must
      // stay outstanding so the next sweep retries the paid extra instead of reporting it lost.
      expect(ctx.notificationService.notify).not.toHaveBeenCalled();
      expect(ctx.aiSettings.clearExtraArtifactBatch).not.toHaveBeenCalled();
      expect(ctx.jobs.get('job-1')!.extraBatchPending).toBe(true);
      expect(JSON.parse(ctx.jobs.get('job-1')!.extraArtifactsJson!)).toMatchObject({
        attempts: 1,
      });

      await expect(ctx.service.resumePendingExtraArtifactBatches()).resolves.toBe(1);

      // The retry lands the extra and sends the single aggregate notice.
      expect(ctx.mediaRepository.saveGeneratedMedia).toHaveBeenCalledTimes(1);
      expect(ctx.notificationService.notify).toHaveBeenCalledTimes(1);
      expect(ctx.notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'AI image batch ready' }),
      );
      expect(ctx.jobs.get('job-1')!.extraBatchPending).toBe(false);
      expect(ctx.jobs.get('job-1')!.extraArtifactsJson).toBeNull();
    });

    it('reports an unknown-state sibling and releases the plan after the bounded retries', async () => {
      const { ctx } = batchPrimary({
        extraArtifactsJson: JSON.stringify({
          urls: ['https://cdn.test/a.png'],
          total: 1,
          metadata: { mime: 'image/png' },
        }),
      });
      const readJob = ctx.aiSettings.getMediaJobById.getMockImplementation()!;
      ctx.aiSettings.getMediaJobById.mockImplementation(async (orgId: string, id: string) => {
        if (id === 'job-1-x0') throw new Error('connection pool timeout');
        return readJob(orgId, id);
      });

      // Each pass records one attempt and keeps the plan outstanding.
      for (let pass = 0; pass < MAX_EXTRA_ARTIFACT_BATCH_ATTEMPTS; pass++) {
        await expect(ctx.service.resumePendingExtraArtifactBatches()).resolves.toBe(1);
        expect(ctx.notificationService.notify).not.toHaveBeenCalled();
        expect(ctx.jobs.get('job-1')!.extraBatchPending).toBe(true);
      }

      // The bounded guard stops retrying forever: the unknown state is reported once and the
      // plan is released so the sweep stops selecting the batch.
      await expect(ctx.service.resumePendingExtraArtifactBatches()).resolves.toBe(1);
      expect(ctx.notificationService.notify).toHaveBeenCalledTimes(1);
      expect(ctx.notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'AI image batch not saved',
          message:
            'None of the 1 extra image file from this batch could be saved: connection pool timeout',
        }),
      );
      expect(ctx.jobs.get('job-1')!.extraBatchPending).toBe(false);
      expect(ctx.jobs.get('job-1')!.extraArtifactsJson).toBeNull();
    });
  });

  describe('processJob atomic completion claim (§3.1)', () => {
    function completedJob() {
      const ctx = makeService();
      ctx.jobs.set('job-1', makeJob());
      ctx.orgSettings.getConfigForProvider.mockResolvedValue({
        credentials: { apiKey: 'luma-key' },
        storageProviderId: null,
        storageRootFolderId: 'root-1',
        version: 'v1',
      });
      ctx.pollJob.mockResolvedValue({
        status: 'completed',
        artifactUrl: 'https://provider.example.com/out.mp4',
        metadata: { model: 'dream-machine' },
      });
      mockSafeFetch.mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'video/mp4', 'content-length': '4' }),
        arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
      });
      return ctx;
    }

    it('two concurrent processJob on one completed job → exactly one download/File/notification', async () => {
      const { service, mediaRepository, notificationService, jobs } = completedJob();

      const [a, b] = await Promise.all([service.processJob('job-1'), service.processJob('job-1')]);

      // exactly one winner; the loser short-circuits to 'skipped'
      expect([a, b].filter((r) => r === 'completed')).toHaveLength(1);
      expect([a, b].filter((r) => r === 'skipped')).toHaveLength(1);
      // single download, single File row, single notification
      expect(mockSafeFetch).toHaveBeenCalledTimes(1);
      expect(mediaRepository.saveGeneratedMedia).toHaveBeenCalledTimes(1);
      expect(notificationService.notify).toHaveBeenCalledTimes(1);
      expect(jobs.get('job-1')!.status).toBe('completed');
    });

    it('a lost claim on the failure path does not double-notify', async () => {
      const { service, jobs, pollJob, notificationService } = makeService();
      jobs.set('job-1', makeJob());
      pollJob.mockResolvedValue({ status: 'failed', error: 'NSFW rejected' });

      const results = await Promise.all([service.processJob('job-1'), service.processJob('job-1')]);
      expect(results.filter((r) => r === 'failed')).toHaveLength(1);
      expect(results.filter((r) => r === 'skipped')).toHaveLength(1);
      expect(notificationService.notify).toHaveBeenCalledTimes(1);
    });
  });

  describe('audio outro fade on completion (music crackle guard)', () => {
    function audioCompletion(metadata?: Record<string, unknown>) {
      const ctx = makeService();
      ctx.jobs.set('job-1', makeJob({ provider: 'suno', operation: 'audio' }));
      ctx.pollJob.mockResolvedValue({
        status: 'completed',
        artifactUrl: 'https://cdn.suno/track.mp3',
        metadata: { mime: 'audio/mpeg', ...metadata },
      });
      mockSafeFetch.mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'audio/mpeg', 'content-length': '3' }),
        arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
      });
      return ctx;
    }

    it('fades the downloaded audio bytes BEFORE storing, threading the metadata duration', async () => {
      const { service, storageAdapter } = audioCompletion({ durationSeconds: 5 });
      mockApplyAudioOutroFade.mockResolvedValueOnce(Buffer.from('faded'));

      expect(await service.processJob('job-1')).toBe('completed');

      expect(mockApplyAudioOutroFade).toHaveBeenCalledWith(Buffer.from([1, 2, 3]), 'audio/mpeg', 5);
      // The FADED bytes are what land in tenant storage.
      expect(storageAdapter.writeBuffer).toHaveBeenCalledWith(Buffer.from('faded'), 'audio/mpeg');
    });

    it('a failed fade never loses the artifact — the original bytes are stored', async () => {
      const { service, storageAdapter } = audioCompletion();
      mockApplyAudioOutroFade.mockRejectedValueOnce(new Error('ffmpeg exploded'));

      expect(await service.processJob('job-1')).toBe('completed');
      expect(storageAdapter.writeBuffer).toHaveBeenCalledWith(Buffer.from([1, 2, 3]), 'audio/mpeg');
    });

    it('does not fade non-audio operations', async () => {
      const { service, jobs, pollJob } = makeService();
      jobs.set('job-1', makeJob());
      pollJob.mockResolvedValue({ status: 'completed', artifactUrl: 'https://provider.example.com/out.mp4' });
      mockSafeFetch.mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'video/mp4', 'content-length': '4' }),
        arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
      });

      expect(await service.processJob('job-1')).toBe('completed');
      expect(mockApplyAudioOutroFade).not.toHaveBeenCalled();
    });
  });

  describe('failJob terminal handling', () => {
    it('suppresses ordinary and owner notifications for a non-quota notify=false failure', async () => {
      const { service, jobs, notificationService, redis } = makeService();
      jobs.set('job-1', makeJob());
      await service.failJob(makeJob(), 'provider down', { notify: false });
      expect(notificationService.notify).not.toHaveBeenCalled();
      expect(notificationService.notifyMediaProviderQuota).not.toHaveBeenCalled();
      expect(redis.client.set).not.toHaveBeenCalled();
    });

    it('alerts owners for quota even when ordinary notify=false, using a 24h org+provider NX claim', async () => {
      const { service, notificationService, redis } = makeService();
      await service.failJob(makeJob({ provider: 'replicate' }), 'insufficient credits', {
        notify: false,
        kind: 'quota',
      });

      expect(redis.client.set).toHaveBeenCalledWith(
        'media:quota-owner-alert:org-1:replicate',
        '1',
        'EX',
        86400,
        'NX',
      );
      expect(notificationService.notifyMediaProviderQuota).toHaveBeenCalledWith('org-1', 'replicate');
      expect(notificationService.notify).not.toHaveBeenCalled();
    });

    it('infers attributed quota failures from custom provider submission paths', async () => {
      const { service, jobs, notificationService } = makeService();
      jobs.set('job-1', makeJob({ provider: 'heygen' }));
      const message = "HeyGen reports the account's quota or billing limit was reached (HTTP 402): insufficient credits";

      await service.failJob(makeJob({ provider: 'heygen' }), message, { notify: false });

      expect(notificationService.notifyMediaProviderQuota).toHaveBeenCalledWith('org-1', 'heygen');
      expect(JSON.parse(jobs.get('job-1')!.error!)).toMatchObject({
        message,
        kind: 'quota',
        settingsUrl: '/settings/content/ai-media',
      });
      expect(notificationService.notify).not.toHaveBeenCalled();
    });

    it('throttles repeated provider failures and isolates different providers', async () => {
      const { service, notificationService, redis } = makeService();
      redis.client.set
        .mockResolvedValueOnce('OK')
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce('OK');

      await service.failJob(makeJob({ id: 'job-1', provider: 'fal' }), 'quota', { notify: false, kind: 'quota' });
      await service.failJob(makeJob({ id: 'job-2', provider: 'fal' }), 'quota', { notify: false, kind: 'quota' });
      await service.failJob(makeJob({ id: 'job-3', provider: 'minimax' }), 'quota', { notify: false, kind: 'quota' });

      expect(notificationService.notifyMediaProviderQuota).toHaveBeenCalledTimes(2);
      expect(notificationService.notifyMediaProviderQuota).toHaveBeenNthCalledWith(1, 'org-1', 'fal');
      expect(notificationService.notifyMediaProviderQuota).toHaveBeenNthCalledWith(2, 'org-1', 'minimax');
    });

    it('keeps the terminal job result when owner notification or Redis fails', async () => {
      const first = makeService();
      first.notificationService.notifyMediaProviderQuota.mockRejectedValue(new Error('mail transport failed'));
      await expect(first.service.failJob(makeJob(), 'quota', { notify: false, kind: 'quota' })).resolves.toBeUndefined();

      const second = makeService();
      second.redis.client.set.mockRejectedValue(new Error('redis offline'));
      await expect(second.service.failJob(makeJob(), 'quota', { notify: false, kind: 'quota' })).resolves.toBeUndefined();
      expect(second.notificationService.notifyMediaProviderQuota).not.toHaveBeenCalled();
    });

    it('logs only canonical fields and a redacted message, never the raw provider body', async () => {
      const { service } = makeService();
      const warn = vi.spyOn((service as any)._logger, 'warn').mockImplementation(() => {});
      const raw = 'Replicate quota exhausted; download https://provider.test/out?token=fixture-secret; prompt: private user text; {"apiKey":"sk-secret"}';
      await service.failJob(makeJob({ provider: 'replicate' }), raw, { notify: false, kind: 'quota' });

      const terminal = warn.mock.calls.map(([line]) => line).find((line) => line.includes('terminal failure'))!;
      expect(terminal).toContain('provider=replicate');
      expect(terminal).toContain('job=job-1');
      expect(terminal).toContain('operation=video');
      expect(terminal).toContain('kind=quota');
      expect(terminal).toContain('token=[REDACTED]');
      expect(terminal).not.toContain('fixture-secret');
      expect(terminal).not.toContain('sk-secret');
      expect(terminal).not.toContain('private user text');

      await service.failJob(
        makeJob({ id: 'job-2', provider: 'reelfarm' }),
        'Failed to store generated artifact: https://slides.reel.farm/a.jpg?token=[REDACTED]',
        { notify: false },
      );
      const redacted = warn.mock.calls.map(([line]) => line).find((line) => line.includes('job=job-2'))!;
      expect(redacted).toContain('token=[REDACTED]');
      expect(redacted).not.toContain('JSON omitted');
    });

    it.each([
      'Replicate rejected the request (HTTP 422): Invalid input: width must be divisible by 16',
      '- input.prompt: field required',
      'Invalid prompt: your prompt was flagged',
    ])('preserves actionable provider validation: %s', async (message) => {
      const { service } = makeService();
      const warn = vi.spyOn((service as any)._logger, 'warn').mockImplementation(() => {});

      await service.failJob(makeJob(), message, { notify: false, kind: 'quota' });

      const terminal = warn.mock.calls.map(([line]) => line).find((line) => line.includes('terminal failure'))!;
      expect(terminal).toContain(message);
      expect(terminal).not.toContain('[REDACTED]');
    });
  });

  describe('storeTranscript (§11.1)', () => {
    it('stores the transcript as a text document under documents/ with stt metadata', async () => {
      const { service, orgSettings, storageAdapter, mediaRepository } = makeService();
      orgSettings.getConfigForProvider.mockResolvedValue({
        credentials: { apiKey: 'k' },
        storageProviderId: null,
        storageRootFolderId: 'root-1',
        version: 'v1',
      });

      const result = await service.storeTranscript({
        organizationId: 'org-1',
        provider: 'deepgram',
        text: 'hello world',
        segments: [{ start: 0, end: 1.5, text: 'hello world' }],
      });

      expect(storageAdapter.writeBuffer).toHaveBeenCalledWith(expect.any(Buffer), 'text/plain');
      expect(orgSettings.getStandardFolderId).toHaveBeenCalledWith('org-1', 'root-1', 'documents');
      expect(mediaRepository.saveGeneratedMedia).toHaveBeenCalledWith('org-1', expect.objectContaining({
        type: 'document',
        name: expect.stringMatching(/^transcript-\d+\.txt$/),
        metadata: expect.objectContaining({
          source: 'stt',
          provider: 'deepgram',
          segments: [{ start: 0, end: 1.5, text: 'hello world' }],
        }),
      }));
      expect(result.mediaId).toBe('media-1');
    });
  });

  describe('processPendingJobs (polling sweep)', () => {
    it('processes each pending job and never throws on individual failures', async () => {
      const { service, jobs, aiSettings, pollJob } = makeService();
      jobs.set('a', makeJob({ id: 'a' }));
      jobs.set('b', makeJob({ id: 'b' }));
      aiSettings.getPendingMediaJobs.mockResolvedValue([jobs.get('a'), jobs.get('b')]);
      pollJob
        .mockResolvedValueOnce({ status: 'failed', error: 'x' })
        .mockResolvedValueOnce({ status: 'pending' });

      const result = await service.processPendingJobs();
      expect(result).toEqual({ processed: 2, completed: 0, failed: 1 });
    });

    it('reclaims stranded `landing` jobs before fetching the pending set (§3.1 crash-recovery)', async () => {
      const { service, aiSettings } = makeService();
      aiSettings.getPendingMediaJobs.mockResolvedValue([]);

      await service.processPendingJobs();

      expect(aiSettings.reclaimStaleLandingJobs).toHaveBeenCalledTimes(1);
      // Reclaim cutoff is in the past (only rows stuck since before it are reset).
      const cutoff = aiSettings.reclaimStaleLandingJobs.mock.calls[0][0] as Date;
      expect(cutoff.getTime()).toBeLessThan(Date.now());
    });
  });

  describe('completeJobWithBuffer (M-06)', () => {
    function bufferCtx(jobOverrides: Partial<AIMediaJob> = {}) {
      const ctx = makeService();
      const job = makeJob({
        status: 'processing',
        artifactUrl: null,
        operation: 'video',
        ...jobOverrides,
      });
      ctx.jobs.set(job.id, job);
      ctx.orgSettings.getConfigForProvider.mockResolvedValue({
        credentials: { apiKey: 'k' },
        storageProviderId: null,
        storageRootFolderId: 'root-1',
        version: 'v1',
      });
      return { ...ctx, job };
    }

    it('claims the job, stores the buffer, completes, and notifies', async () => {
      const { service, job, jobs, mediaRepository, notificationService } = bufferCtx();

      const ok = await service.completeJobWithBuffer(
        job,
        Buffer.from('vid'),
        'video/mp4',
        { model: 'test' },
      );

      expect(ok).toBe(true);
      expect(jobs.get('job-1')!.status).toBe('completed');
      expect(jobs.get('job-1')!.artifactUrl).toBe('/uploads/org-1/artifact.mp4');
      expect(mediaRepository.saveGeneratedMedia).toHaveBeenCalledWith(
        'org-1',
        expect.objectContaining({ type: 'video', metadata: expect.objectContaining({ model: 'test' }) }),
      );
      expect(notificationService.notify).toHaveBeenCalled();
    });

    it('is idempotent: returns true without re-writing when the job is already completed', async () => {
      const { service, job, jobs, mediaRepository, notificationService } = bufferCtx();
      jobs.set('job-1', { ...job, status: 'completed', artifactUrl: '/uploads/org-1/done.mp4' });

      const ok = await service.completeJobWithBuffer(job, Buffer.from('vid'), 'video/mp4');

      expect(ok).toBe(true);
      expect(mediaRepository.saveGeneratedMedia).not.toHaveBeenCalled();
      expect(notificationService.notify).not.toHaveBeenCalled();
    });

    it('fails the job and returns false when storage throws', async () => {
      const { service, job, jobs, mediaRepository } = bufferCtx();
      mediaRepository.saveGeneratedMedia.mockRejectedValue(new Error('disk full'));

      const ok = await service.completeJobWithBuffer(job, Buffer.from('vid'), 'video/mp4');

      expect(ok).toBe(false);
      expect(jobs.get('job-1')!.status).toBe('failed');
      expect(jobs.get('job-1')!.error).toContain('disk full');
    });

    it('keeps the job non-terminal until poster metadata is fully saved', async () => {
      const { service, job, jobs, mediaRepository, notificationService } = bufferCtx();
      let resolvePoster!: () => void;
      mediaRepository.saveRenderedVideoPoster.mockReturnValue(
        new Promise<void>((resolve) => { resolvePoster = resolve; })
      );

      const completing = service.completeJobWithBuffer(
        job,
        Buffer.from('vid'),
        'video/mp4',
        undefined,
        tinyJpeg,
        undefined,
        { poster: { customPath: '/uploads/org-1/custom.jpg', timestamp: 1250 } },
      );
      await vi.waitFor(() => expect(mediaRepository.saveRenderedVideoPoster).toHaveBeenCalled());
      expect(jobs.get('job-1')!.status).toBe('landing');
      expect(notificationService.notify).not.toHaveBeenCalled();

      resolvePoster();
      await expect(completing).resolves.toBe(true);
      expect(jobs.get('job-1')!.status).toBe('completed');
      expect(mediaRepository.saveRenderedVideoPoster).toHaveBeenCalledWith('org-1', {
        id: 'media-1',
        generatedPosterUrl: '/uploads/org-1/artifact.mp4',
        thumbnail: '/uploads/org-1/custom.jpg',
        thumbnailTimestamp: 1250,
        alt: '',
      });
      expect(notificationService.notify).toHaveBeenCalled();
    });

    it('does not expose a successful job when poster finalization fails', async () => {
      const { service, job, jobs, mediaRepository } = bufferCtx();
      mediaRepository.saveRenderedVideoPoster.mockRejectedValue(new Error('poster write failed'));

      const ok = await service.completeJobWithBuffer(
        job,
        Buffer.from('vid'),
        'video/mp4',
        undefined,
        tinyJpeg,
        undefined,
        { poster: { customPath: '/uploads/org-1/custom.jpg', timestamp: 1250 } },
      );

      expect(ok).toBe(false);
      expect(jobs.get('job-1')!.status).toBe('failed');
      expect(jobs.get('job-1')!.error).toContain('poster write failed');
    });

    it('two concurrent completions produce exactly one file row and one notification', async () => {
      const { service, job, mediaRepository, notificationService } = bufferCtx();

      const [a, b] = await Promise.all([
        service.completeJobWithBuffer(job, Buffer.from('vid'), 'video/mp4'),
        service.completeJobWithBuffer(job, Buffer.from('vid'), 'video/mp4'),
      ]);

      // Exactly one worker wins the atomic claim and completes; the loser observes
      // the job in `landing` mid-completion and returns false. A later retry sees
      // `completed` and returns true idempotently.
      expect([a, b].filter(Boolean)).toHaveLength(1);
      expect(mediaRepository.saveGeneratedMedia).toHaveBeenCalledTimes(1);
      expect(notificationService.notify).toHaveBeenCalledTimes(1);
    });
  });
});

describe('MediaJobLifecycleService artifact extension hardening', () => {
  const originalBackendUrl = process.env.NEXT_PUBLIC_BACKEND_URL;
  const originalJwt = process.env.JWT_SECRET;

  beforeEach(() => {
    vi.clearAllMocks();
    mockSafeFetch.mockReset();
    process.env.JWT_SECRET = 'test-secret';
    process.env.NEXT_PUBLIC_BACKEND_URL = 'https://api.example.com';
  });

  afterEach(() => {
    if (originalBackendUrl === undefined) delete process.env.NEXT_PUBLIC_BACKEND_URL;
    else process.env.NEXT_PUBLIC_BACKEND_URL = originalBackendUrl;
    if (originalJwt === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalJwt;
  });

  function completedVideoJob(contentType: string, storedPath: string) {
    const ctx = makeService();
    ctx.jobs.set('job-1', makeJob());
    ctx.pollJob.mockResolvedValue({
      status: 'completed',
      artifactUrl: 'https://provider.example.com/out',
    });
    mockSafeFetch.mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-type': contentType, 'content-length': '4' }),
      arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
    });
    // The storage adapters sniff magic bytes and name the stored object
    // `<id>.<sniffed-ext>` — mock that final path here.
    ctx.storageAdapter.writeBuffer.mockResolvedValue(storedPath);
    return ctx;
  }

  it('names the File with the sniffed extension from the stored path when the Content-Type is unknown', async () => {
    // Prod: providers often serve artifacts as application/octet-stream, which
    // mapped to `.bin` even though the adapter stored `<id>.mp4`.
    const { service, mediaRepository } = completedVideoJob(
      'application/octet-stream',
      '/uploads/org-1/2026/10/22/abc123.mp4',
    );

    expect(await service.processJob('job-1')).toBe('completed');
    expect(mediaRepository.saveGeneratedMedia).toHaveBeenCalledWith(
      'org-1',
      expect.objectContaining({ name: 'video-job-1.mp4', path: '/uploads/org-1/2026/10/22/abc123.mp4' }),
    );
  });

  it('maps video/quicktime to .mov', async () => {
    const { service, storageAdapter, mediaRepository } = completedVideoJob(
      'video/quicktime',
      '/uploads/org-1/artifact.mov',
    );

    expect(await service.processJob('job-1')).toBe('completed');
    expect(storageAdapter.writeBuffer).toHaveBeenCalledWith(expect.any(Buffer), 'video/quicktime');
    expect(mediaRepository.saveGeneratedMedia).toHaveBeenCalledWith(
      'org-1',
      expect.objectContaining({ name: 'video-job-1.mov' }),
    );
  });

  it('keeps the Content-Type-derived extension when known, and falls back to .bin only with no sniffed ext', async () => {
    const { service, mediaRepository } = completedVideoJob('video/mp4', '/uploads/org-1/artifact.mp4');
    expect(await service.processJob('job-1')).toBe('completed');
    expect(mediaRepository.saveGeneratedMedia).toHaveBeenCalledWith(
      'org-1',
      expect.objectContaining({ name: 'video-job-1.mp4' }),
    );

    const ctx = completedVideoJob('application/octet-stream', '/uploads/org-1/noextension');
    expect(await ctx.service.processJob('job-1')).toBe('completed');
    expect(ctx.mediaRepository.saveGeneratedMedia).toHaveBeenCalledWith(
      'org-1',
      expect.objectContaining({ name: 'video-job-1.bin' }),
    );
  });
});
