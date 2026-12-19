import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { HttpException } from '@nestjs/common';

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

import { HttpException } from '@nestjs/common';
import {
  MediaJobLifecycleService,
  MAX_EXTRA_ARTIFACT_BATCH_ATTEMPTS,
  UnknownCompletionError,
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
    extraArtifactsJson: null,
    extraBatchPending: false,
    postCompletionState: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as AIMediaJob;
}

function makeService() {
  const jobs = new Map<string, AIMediaJob>();
  let created = 0;
  const createJob = async (data: Record<string, unknown>) => {
    const id =
      typeof data.id === 'string' && data.id
        ? data.id
        : `created-${++created}`;
    const job = makeJob({ ...(data as Partial<AIMediaJob>), id, artifactUrl: null });
    jobs.set(job.id, job);
    return job;
  };
  const aiSettings = {
    createMediaJob: vi.fn(createJob),
    createMediaJobWithinVideoExportLimit: vi.fn(createJob),
    updateMediaJob: vi.fn().mockImplementation(async (_orgId: string, id: string, data: Partial<AIMediaJob>) => {
      const job = {
        ...(jobs.get(id) || makeJob({ id })),
        ...data,
        ...(data.status === 'failed' ? { postCompletionState: null } : {}),
      };
      jobs.set(id, job as AIMediaJob);
      return job;
    }),
    getMediaJobById: vi.fn().mockImplementation(async (_orgId: string, id: string) => jobs.get(id) || null),
    getMediaJobByIdUnscoped: vi.fn().mockImplementation(async (id: string) => jobs.get(id) || null),
    getPendingMediaJobs: vi.fn().mockResolvedValue([]),
    // §6.2 crash-recovery: outstanding extra-artifact batches, CAS state advance, and clear.
    getPendingExtraArtifactBatches: vi.fn().mockImplementation(async (limit = 20) =>
      [...jobs.values()]
        .filter((job) => job.extraBatchPending && job.status === 'completed')
        .slice(0, limit),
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
    // KAN-2530: durable post-completion side-effect reconciliation.
    getPendingPostCompletionJobs: vi.fn().mockImplementation(async (limit = 20) =>
      [...jobs.values()]
        .filter((job) => job.status === 'completed' && !!job.postCompletionState)
        .slice(0, limit),
    ),
    claimPostCompletionState: vi.fn().mockImplementation(
      async (_orgId: string, id: string, expectedState: string, nextState: string) => {
        const job = jobs.get(id);
        if (!job || job.postCompletionState !== expectedState) return false;
        job.postCompletionState = nextState;
        jobs.set(id, job);
        return true;
      },
    ),
    clearPostCompletionState: vi.fn().mockImplementation(async (_orgId: string, id: string) => {
      const job = jobs.get(id);
      if (!job || job.postCompletionState == null) return 0;
      job.postCompletionState = null;
      jobs.set(id, job);
      return 1;
    }),
    // §3.1: atomic CAS on status. Mutates the shared job object synchronously (no await
    // between read and write) so it faithfully models the DB's conditional updateMany —
    // exactly one of two concurrent claimants sees the row still in `from`.
    claimMediaJobStatus: vi.fn().mockImplementation(
      async (
        _orgId: string,
        id: string,
        from: string[],
        to: string,
        patch?: Partial<AIMediaJob>,
      ) => {
        const job = jobs.get(id);
        if (!job || !from.includes(job.status)) return 0;
        job.status = to as AIMediaJob['status'];
        if (patch) Object.assign(job, patch);
        if (to === 'failed') job.postCompletionState = null;
        jobs.set(id, job);
        return 1;
      },
    ),
    // §3.1 crash-recovery: default no-op (no stranded rows) for the sweep pre-pass.
    getStaleLandingJobs: vi.fn().mockResolvedValue([]),
    // Atomic completion from a persisted artifact (stale-landing recovery AND the live
    // buffer completion's terminal transition). Mutates only when still in `from`,
    // mirroring the DB's conditional updateMany.
    completeMediaJobFromArtifact: vi.fn().mockImplementation(
      async (
        _orgId: string,
        id: string,
        from: string[],
        artifactUrl: string,
        patch?: {
          extraArtifactsJson?: string;
          extraBatchPending?: boolean;
          postCompletionState?: string;
        },
      ) => {
        const job = jobs.get(id);
        // Recovery specs often model only the row passed to the sweep; a missing
        // fixture is treated as the default successful CAS.
        if (!job) return 1;
        if (!from.includes(job.status)) return 0;
        job.status = 'completed';
        job.artifactUrl = artifactUrl;
        job.error = null;
        if (patch?.extraArtifactsJson) job.extraArtifactsJson = patch.extraArtifactsJson;
        if (patch?.extraBatchPending !== undefined) job.extraBatchPending = patch.extraBatchPending;
        if (patch?.postCompletionState !== undefined) {
          job.postCompletionState = patch.postCompletionState;
        }
        jobs.set(id, job);
        return 1;
      },
    ),
    // Atomic failure of an unrecoverable landing row (e.g. a merge whose payload is gone).
    failMediaJobFromStatuses: vi.fn().mockResolvedValue(1),
    // KAN-1067: durable credit-debt flag cleared once the job-scoped credit commits.
    clearMediaJobCreditDue: vi.fn().mockResolvedValue(1),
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

  const storageAdapter = {
    writeBuffer: vi.fn().mockResolvedValue('/uploads/org-1/artifact.mp4'),
    removeFile: vi.fn().mockResolvedValue(undefined),
  };
  const storageService = {
    getAdapter: vi.fn().mockResolvedValue(storageAdapter),
    getLocalAdapterForOrg: vi.fn().mockResolvedValue(storageAdapter),
    assertWithinProviderQuota: vi.fn().mockResolvedValue(undefined),
    // KAN-1724: artefact landing admits the hosted storage meter before the write.
    assertWithinQuota: vi.fn().mockResolvedValue(undefined),
    normalizeStorageProviderId: vi
      .fn()
      .mockImplementation((_orgId: string, id: string | null) => Promise.resolve(id ?? null)),
  };

  // Model the FileService contract the completion compensation relies on:
  // saveGeneratedMedia creates a row, deleteFile removes the stored object and
  // then the row. Tests can therefore assert both halves of the cleanup.
  const storedFiles = new Map<
    string,
    {
      id: string;
      organizationId: string;
      path: string;
      metadata: Record<string, unknown>;
      createdAt: Date;
    }
  >();
  let mediaSequence = 0;
  let claimSequence = 0;
  const READY_NOTICE_CLAIM_STALE_MS = 10 * 60 * 1000;
  const mediaRepository = {
    saveGeneratedMedia: vi.fn().mockImplementation(
      async (
        orgId: string,
        data: { path: string; metadata?: Record<string, unknown> },
      ) => {
        const file = {
          id: `media-${++mediaSequence}`,
          organizationId: orgId,
          path: data.path,
          metadata: { ...(data.metadata ?? {}) },
          createdAt: new Date(),
        };
        storedFiles.set(file.id, file);
        return file;
      },
    ),
    deleteFile: vi.fn().mockImplementation(async (_orgId: string, id: string) => {
      const file = storedFiles.get(id);
      if (!file) throw new Error('File not found');
      await storageAdapter.removeFile(file.path);
      storedFiles.delete(id);
      return { id };
    }),
    getFileById: vi.fn().mockResolvedValue({ metadata: {} }),
    saveMediaInformation: vi.fn().mockResolvedValue(undefined),
    saveRenderedVideoPoster: vi.fn().mockResolvedValue(undefined),
    // Crash-recovery lookup for a File an interrupted completion already wrote.
    // null = nothing stored yet.
    findGeneratedMediaByJobId: vi.fn().mockResolvedValue(null),
    findGeneratedMediaPendingReadyNotice: vi.fn().mockImplementation(
      async (limit = 100) =>
        [...storedFiles.values()]
          .filter((file) => {
            const marker = file.metadata.readyNoticePending;
            return (
              marker === true ||
              (typeof marker === 'string' && marker.startsWith('claimed:'))
            );
          })
          .slice(0, limit)
          .map((file) => ({
            id: file.id,
            organizationId: file.organizationId,
            path: file.path,
            type: 'video',
            metadata: file.metadata,
            createdAt: file.createdAt,
          })),
    ),
    claimGeneratedMediaReadyNoticePending: vi.fn().mockImplementation(
      async (orgId: string, fileId: string) => {
        const file = storedFiles.get(fileId);
        if (!file || file.organizationId !== orgId) {
          return { claimed: false, state: 'missing' };
        }
        const marker = file.metadata.readyNoticePending;
        const isClaim =
          typeof marker === 'string' && marker.startsWith('claimed:');
        if (marker === true || isClaim) {
          if (isClaim) {
            const claimedAt = Number(marker.split(':')[1]);
            if (
              Number.isFinite(claimedAt) &&
              Date.now() - claimedAt < READY_NOTICE_CLAIM_STALE_MS
            ) {
              return { claimed: false, state: 'busy' };
            }
          }
          const token = `claimed:${Date.now()}:${++claimSequence}`;
          file.metadata = { ...file.metadata, readyNoticePending: token };
          return { claimed: true, token, state: 'claimed' };
        }
        if (marker === false || marker === 'delivered') {
          return { claimed: false, state: 'done' };
        }
        return { claimed: false, state: 'missing' };
      },
    ),
    releaseGeneratedMediaReadyNotice: vi.fn().mockImplementation(
      async (orgId: string, fileId: string, token: string) => {
        const file = storedFiles.get(fileId);
        if (!file || file.organizationId !== orgId) return false;
        if (file.metadata.readyNoticePending !== token) return false;
        file.metadata = {
          ...file.metadata,
          readyNoticePending: true,
          readyNoticePendingAt: Date.now(),
        };
        return true;
      },
    ),
    finalizeGeneratedMediaReadyNotice: vi.fn().mockImplementation(
      async (orgId: string, fileId: string, token: string) => {
        const file = storedFiles.get(fileId);
        if (!file || file.organizationId !== orgId) return false;
        if (file.metadata.readyNoticePending !== token) return false;
        file.metadata = { ...file.metadata, readyNoticePending: false };
        delete file.metadata.readyNoticePendingAt;
        return true;
      },
    ),
    clearGeneratedMediaReadyNoticePending: vi.fn().mockImplementation(
      async (orgId: string, fileId: string) => {
        const file = storedFiles.get(fileId);
        if (!file || file.organizationId !== orgId) return null;
        delete file.metadata.readyNoticePending;
        delete file.metadata.readyNoticePendingAt;
        return file;
      },
    ),
    // 1.3 (orchestrator): _writeToTenantStorage validates a client folderId's ownership;
    // null = not owned → fall through to standard folder resolution (default behaviour).
    resolveOwnedFolderId: vi.fn().mockResolvedValue(null),
    // 1.3 (orchestrator): _writeToTenantStorage honours a client folderId only
    // when it is owned AND on the same backend the artifact was written to;
    // null = fall through to standard folder resolution (default behaviour).
    resolveFolderOnStorage: vi.fn().mockResolvedValue(undefined),
  };

  const notificationService = {
    notify: vi.fn().mockResolvedValue(undefined),
    notifyMediaProviderQuota: vi.fn().mockResolvedValue(undefined),
  };

  const videoThumbnailService = { enqueueGenerate: vi.fn() };
  const retryCounts = new Map<string, number>();
  const redis = {
    client: {
      set: vi.fn().mockResolvedValue('OK'),
      incr: vi.fn().mockImplementation(async (key: string) => {
        const attempts = (retryCounts.get(key) ?? 0) + 1;
        retryCounts.set(key, attempts);
        return attempts;
      }),
      expire: vi.fn().mockResolvedValue(1),
    },
  };
  const organizationService = {
    getOrgById: vi.fn().mockResolvedValue({ id: 'org-1' }),
  };
  const subscriptionService = {
    recordCredit: vi.fn().mockResolvedValue(undefined),
  };
  const budget = { creditSpend: vi.fn().mockResolvedValue(true) };

  const createService = () =>
    new MediaJobLifecycleService(
      aiSettings as never,
      orgSettings as never,
      resolution as never,
      storageService as never,
      mediaRepository as never,
      notificationService as never,
      videoThumbnailService as never,
      redis as never,
      organizationService as never,
      subscriptionService as never,
      budget as never,
    );
  const service = createService();

  return {
    service,
    createService,
    jobs,
    aiSettings,
    pollJob,
    resolution,
    orgSettings,
    storageAdapter,
    storageService,
    storedFiles,
    mediaRepository,
    notificationService,
    videoThumbnailService,
    redis,
    organizationService,
    subscriptionService,
    budget,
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

    it('creates charged video exports through the atomic quota admission', async () => {
      const { service, aiSettings } = makeService();
      await service.createPendingJob({
        organizationId: 'org-1',
        provider: 'chromium-ffmpeg',
        operation: 'video',
        creditType: 'video_export',
        idempotencyKey: 'render-attempt-1',
      });
      expect(aiSettings.createMediaJobWithinVideoExportLimit).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'pending',
          provider: 'chromium-ffmpeg',
          operation: 'video',
          creditType: 'video_export',
          idempotencyKey: 'render-attempt-1',
        }),
      );
      expect(aiSettings.createMediaJob).not.toHaveBeenCalled();
    });

    it('persists the owning design and serialized clip target', async () => {
      const { service, aiSettings } = makeService();
      await service.createPendingJob({
        organizationId: 'org-1',
        provider: 'luma',
        operation: 'video',
        designId: 'design-1',
        designTarget: {
          kind: 'segment',
          outputIndex: 1,
          trackId: 'track-1',
          clipId: 'clip-1',
          sourceFingerprint: '0123456789abcdef',
          sourceSrc: '/uploads/clip.mp4',
          sourceFileId: 'file-1',
        },
      });
      expect(aiSettings.createMediaJob).toHaveBeenCalledWith(
        expect.objectContaining({
          designId: 'design-1',
          designTarget: JSON.stringify({
            kind: 'segment',
            outputIndex: 1,
            trackId: 'track-1',
            clipId: 'clip-1',
            sourceFingerprint: '0123456789abcdef',
            sourceSrc: '/uploads/clip.mp4',
            sourceFileId: 'file-1',
          }),
        }),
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
      expect(aiSettings.claimMediaJobStatus).toHaveBeenLastCalledWith(
        'org-1',
        'old-1',
        ['landing'],
        'failed',
        expect.objectContaining({ error: expect.stringContaining('timed out') }),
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

    it('KAN-2579: polls an STT job with the stt operation and stores the transcript text', async () => {
      const { service, jobs, pollJob, orgSettings, storageAdapter, mediaRepository, notificationService } =
        makeService();
      jobs.set('job-stt', makeJob({
        id: 'job-stt',
        operation: 'stt',
        provider: 'replicate',
        artifactUrl: 'pending://pred-stt',
      }));
      orgSettings.getConfigForProvider.mockResolvedValue({
        credentials: { apiKey: 'replicate-key' },
        storageProviderId: null,
        storageRootFolderId: 'root-1',
        version: 'v1',
      });
      pollJob.mockResolvedValue({
        status: 'completed',
        text: 'hello from the transcript',
        segments: [{ text: 'hello from the transcript', start: 0, end: 2 }],
        metadata: { provider: 'replicate' },
      });

      expect(await service.processJob('job-stt')).toBe('completed');

      expect(pollJob).toHaveBeenCalledWith('pred-stt', {
        credentials: { apiKey: 'replicate-key' },
        operation: 'stt',
      });
      expect(storageAdapter.writeBuffer).toHaveBeenCalledWith(
        Buffer.from('hello from the transcript', 'utf-8'),
        'text/plain',
      );
      expect(orgSettings.getStandardFolderId).toHaveBeenCalledWith('org-1', 'root-1', 'documents');
      expect(mediaRepository.saveGeneratedMedia).toHaveBeenCalledWith(
        'org-1',
        expect.objectContaining({
          type: 'document',
          metadata: expect.objectContaining({
            provider: 'replicate',
            source: 'stt',
            mime: 'text/plain',
            segments: [{ text: 'hello from the transcript', start: 0, end: 2 }],
          }),
        }),
      );
      expect(jobs.get('job-stt')!.status).toBe('completed');
      expect(jobs.get('job-stt')!.artifactUrl).toBe('/uploads/org-1/artifact.mp4');
      expect(notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Transcript ready',
          message: 'Your transcript is ready in Files.',
          targetUserIds: ['user-1'],
        }),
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
          targetUserIds: ['user-1'],
          inAppTargetUserId: 'user-1',
          channels: { email: false, push: false, inApp: true },
        })
      );
      // no artifact to link to on a failure
      expect(notificationService.notify.mock.calls[0][0].link).toBeUndefined();
    });

    it('does not fan a failure notice out to the org when the job has no initiating user', async () => {
      const { service, notificationService } = makeService();

      await service.failJob(makeJob({ userId: null }), 'provider down');

      expect(notificationService.notify).not.toHaveBeenCalled();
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
          targetUserIds: ['user-1'],
          inAppTargetUserId: 'user-1',
          channels: { email: false, push: false, inApp: true },
        })
      );
      // the notification's View link opens the finished artifact itself
      expect(notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({ link: '/files?highlight=media-1' })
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

    it('treats the synthetic __virtual_local__ id as the local/base adapter', async () => {
      const { service, jobs, pollJob, orgSettings, storageService, mediaRepository } = makeService();
      jobs.set('job-1', makeJob());
      orgSettings.getConfigForProvider.mockResolvedValue({
        credentials: { apiKey: 'k' },
        storageProviderId: '__virtual_local__',
        storageRootFolderId: null,
        version: 'v1',
      });
      pollJob.mockResolvedValue({ status: 'completed', artifactUrl: 'data:video/mp4;base64,AAAA' });

      expect(await service.processJob('job-1')).toBe('completed');
      expect(storageService.getLocalAdapterForOrg).toHaveBeenCalledWith('org-1', true);
      expect(storageService.getAdapter).not.toHaveBeenCalled();
      expect(mediaRepository.saveGeneratedMedia).toHaveBeenCalledWith(
        'org-1',
        expect.objectContaining({
          metadata: expect.objectContaining({ storageProviderId: null }),
        }),
      );
      expect(jobs.get('job-1')!.status).toBe('completed');
    });

    describe('destination quota enforcement before write', () => {
      it('checks the BYO provider quota before writing bytes', async () => {
        const { service, jobs, pollJob, orgSettings, storageAdapter, storageService, mediaRepository } =
          makeService();
        jobs.set('job-1', makeJob());
        orgSettings.getConfigForProvider.mockResolvedValue({
          credentials: { apiKey: 'k' },
          storageProviderId: 'sp-1',
          storageRootFolderId: null,
          version: 'v1',
        });
        pollJob.mockResolvedValue({ status: 'completed', artifactUrl: 'data:video/mp4;base64,AAAA' });
        storageService.assertWithinProviderQuota.mockRejectedValueOnce(
          new Error('Storage quota exceeded for this provider'),
        );

        expect(await service.processJob('job-1')).toBe('pending');

        expect(storageService.assertWithinProviderQuota).toHaveBeenCalledWith(
          storageAdapter,
          'org-1',
          3,
          'sp-1',
        );
        expect(storageAdapter.writeBuffer).not.toHaveBeenCalled();
        expect(storageAdapter.removeFile).not.toHaveBeenCalled();
        expect(mediaRepository.saveGeneratedMedia).not.toHaveBeenCalled();
        expect(jobs.get('job-1')!.status).toBe('processing');
      });

      it('also enforces the hosted meter for a BYO destination when the waiver does not apply', async () => {
        const { service, jobs, pollJob, orgSettings, storageAdapter, storageService } = makeService();
        jobs.set('job-1', makeJob());
        orgSettings.getConfigForProvider.mockResolvedValue({
          credentials: { apiKey: 'k' },
          storageProviderId: 'sp-1',
          storageRootFolderId: null,
          version: 'v1',
        });
        pollJob.mockResolvedValue({ status: 'completed', artifactUrl: 'data:video/mp4;base64,AAAA' });
        storageService.assertWithinQuota.mockRejectedValueOnce(
          new Error('Hosted storage limit reached'),
        );

        expect(await service.processJob('job-1')).toBe('pending');

        expect(storageService.assertWithinQuota).toHaveBeenCalledWith('org-1', 3, 'sp-1');
        expect(storageAdapter.writeBuffer).not.toHaveBeenCalled();
      });

      it('checks the hosted quota before writing to platform/local storage', async () => {
        const { service, jobs, pollJob, storageAdapter, storageService } = makeService();
        jobs.set('job-1', makeJob());
        pollJob.mockResolvedValue({ status: 'completed', artifactUrl: 'data:video/mp4;base64,AAAA' });

        expect(await service.processJob('job-1')).toBe('completed');

        expect(storageService.assertWithinProviderQuota).toHaveBeenCalledWith(
          storageAdapter,
          'org-1',
          3,
          null,
        );
        expect(storageService.assertWithinProviderQuota.mock.invocationCallOrder[0]).toBeLessThan(
          storageAdapter.writeBuffer.mock.invocationCallOrder[0],
        );
      });

      it('removes the written object when the File row cannot be persisted', async () => {
        const { service, jobs, pollJob, storageAdapter, mediaRepository } = makeService();
        jobs.set('job-1', makeJob());
        pollJob.mockResolvedValue({ status: 'completed', artifactUrl: 'data:video/mp4;base64,AAAA' });
        mediaRepository.saveGeneratedMedia.mockRejectedValueOnce(new Error('db unavailable'));

        expect(await service.processJob('job-1')).toBe('pending');

        expect(storageAdapter.writeBuffer).toHaveBeenCalled();
        expect(storageAdapter.removeFile).toHaveBeenCalledWith('/uploads/org-1/artifact.mp4');
        expect(jobs.get('job-1')!.status).toBe('processing');
      });

      it('surfaces the original save failure when cleanup itself fails', async () => {
        const { service, jobs, storageAdapter, mediaRepository } = makeService();
        const job = makeJob({ status: 'processing' });
        jobs.set('job-1', job);
        mediaRepository.saveGeneratedMedia.mockRejectedValueOnce(new Error('db unavailable'));
        storageAdapter.removeFile.mockRejectedValueOnce(new Error('storage offline'));

        const ok = await service.completeJobWithBuffer(job, Buffer.from('vid'), 'video/mp4');

        expect(ok).toBe('failed');
        expect(jobs.get('job-1')!.status).toBe('failed');
        expect(jobs.get('job-1')!.error).toContain('db unavailable');
        expect(jobs.get('job-1')!.error).not.toContain('storage offline');
      });
    });

    it('falls back to base storage when the provider has no binding (e.g. after unmount)', async () => {
      const { service, jobs, pollJob, orgSettings, storageService, mediaRepository } = makeService();
      jobs.set('job-1', makeJob());
      orgSettings.getConfigForProvider.mockResolvedValue({
        credentials: { apiKey: 'k' },
        storageProviderId: null,
        storageRootFolderId: null,
        version: 'v1',
      });
      pollJob.mockResolvedValue({ status: 'completed', artifactUrl: 'data:video/mp4;base64,AAAA' });

      await service.processJob('job-1');

      expect(storageService.getLocalAdapterForOrg).toHaveBeenCalledWith('org-1', true);
      expect(storageService.getAdapter).not.toHaveBeenCalled();
      expect(mediaRepository.saveGeneratedMedia).toHaveBeenCalledWith(
        'org-1',
        expect.objectContaining({ storageProviderId: null }),
      );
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

    it('fails the job when the artifact is gone (terminal 404)', async () => {
      const { service, jobs, pollJob } = makeService();
      jobs.set('job-1', makeJob());
      pollJob.mockResolvedValue({ status: 'completed', artifactUrl: 'https://provider.example.com/gone.mp4' });
      mockSafeFetch.mockResolvedValue({ ok: false, status: 404, headers: new Headers() });

      expect(await service.processJob('job-1')).toBe('failed');
      expect(jobs.get('job-1')!.status).toBe('failed');
      expect(jobs.get('job-1')!.artifactUrl).toBeNull();
      expect(jobs.get('job-1')!.error).toContain('Failed to store generated artifact');
    });

    it('keeps the provider reference when the artifact download is transiently unavailable', async () => {
      const { service, jobs, pollJob, notificationService } = makeService();
      jobs.set('job-1', makeJob());
      pollJob.mockResolvedValue({ status: 'completed', artifactUrl: 'https://provider.example.com/out.mp4' });
      mockSafeFetch.mockResolvedValue({ ok: false, status: 503, headers: new Headers() });

      expect(await service.processJob('job-1')).toBe('pending');

      const job = jobs.get('job-1')!;
      expect(job.status).toBe('processing');
      expect(job.artifactUrl).toBe('pending://luma-ext-1');
      expect(job.error).toBeNull();
      // The user is not told the generation failed while it is still recoverable.
      expect(notificationService.notify).not.toHaveBeenCalled();
    });

    it('keeps the job retryable when the artifact fetch throws (network interruption)', async () => {
      const { service, jobs, pollJob } = makeService();
      jobs.set('job-1', makeJob());
      pollJob.mockResolvedValue({ status: 'completed', artifactUrl: 'https://provider.example.com/out.mp4' });
      mockSafeFetch.mockRejectedValue(new Error('ECONNRESET'));

      expect(await service.processJob('job-1')).toBe('pending');
      expect(jobs.get('job-1')!.status).toBe('processing');
      expect(jobs.get('job-1')!.artifactUrl).toBe('pending://luma-ext-1');
    });

    it('retries a deferred artifact download on the next sweep and completes it', async () => {
      const { service, jobs, pollJob, storageAdapter, notificationService } = makeService();
      jobs.set('job-1', makeJob());
      pollJob.mockResolvedValue({ status: 'completed', artifactUrl: 'https://provider.example.com/out.mp4' });
      mockSafeFetch.mockResolvedValueOnce({ ok: false, status: 503, headers: new Headers() });
      expect(await service.processJob('job-1')).toBe('pending');

      mockSafeFetch.mockResolvedValueOnce({
        ok: true,
        headers: new Headers({ 'content-type': 'video/mp4', 'content-length': '4' }),
        arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
      });
      expect(await service.processJob('job-1')).toBe('completed');

      expect(jobs.get('job-1')!.status).toBe('completed');
      expect(jobs.get('job-1')!.artifactUrl).toBe('/uploads/org-1/artifact.mp4');
      expect(storageAdapter.writeBuffer).toHaveBeenCalledTimes(1);
      expect(notificationService.notify).toHaveBeenCalled();
    });

    it('keeps the job retryable when persisting the artifact fails (storage outage)', async () => {
      const { service, jobs, pollJob, storageAdapter } = makeService();
      jobs.set('job-1', makeJob());
      pollJob.mockResolvedValue({ status: 'completed', artifactUrl: 'https://provider.example.com/out.mp4' });
      mockSafeFetch.mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'video/mp4', 'content-length': '4' }),
        arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
      });
      storageAdapter.writeBuffer.mockRejectedValueOnce(new Error('storage unavailable'));

      expect(await service.processJob('job-1')).toBe('pending');
      expect(jobs.get('job-1')!.status).toBe('processing');
      expect(jobs.get('job-1')!.artifactUrl).toBe('pending://luma-ext-1');

      expect(await service.processJob('job-1')).toBe('completed');
      expect(jobs.get('job-1')!.status).toBe('completed');
    });

    it('deletes the first stored artifact when the completion database write fails, then retries cleanly', async () => {
      const { service, jobs, pollJob, aiSettings, mediaRepository, storageAdapter, storedFiles } = makeService();
      jobs.set('job-1', makeJob());
      pollJob.mockResolvedValue({ status: 'completed', artifactUrl: 'https://provider.example.com/out.mp4' });
      mockSafeFetch.mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'video/mp4', 'content-length': '4' }),
        arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
      });
      // Fail the terminal `completed` write once; the deferral write must still land.
      aiSettings.updateMediaJob.mockRejectedValueOnce(new Error('database unavailable'));

      expect(await service.processJob('job-1')).toBe('pending');
      expect(jobs.get('job-1')!.status).toBe('processing');
      expect(jobs.get('job-1')!.artifactUrl).toBe('pending://luma-ext-1');

      // The deferred attempt's File row and stored object must not survive: the
      // retry stores the artifact again and would otherwise leave two copies.
      expect(mediaRepository.deleteFile).toHaveBeenCalledWith('org-1', 'media-1');
      expect(storageAdapter.removeFile).toHaveBeenCalledWith('/uploads/org-1/artifact.mp4');
      expect(storedFiles.size).toBe(0);

      expect(await service.processJob('job-1')).toBe('completed');
      expect(jobs.get('job-1')!.status).toBe('completed');
      expect(mediaRepository.saveGeneratedMedia).toHaveBeenCalledTimes(2);
      // Only the retry's artifact remains in the library.
      expect(storedFiles.size).toBe(1);
      expect(storedFiles.has('media-2')).toBe(true);
    });

    it('keeps the artifact when the completion write committed before it threw', async () => {
      const { service, jobs, aiSettings, mediaRepository, storageAdapter, storedFiles, notificationService } = makeService();
      const job = makeJob({ status: 'processing' });
      jobs.set('job-1', job);
      mockSafeFetch.mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'video/mp4', 'content-length': '4' }),
        arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
      });
      // The update commits, then the connection drops before the reply arrives.
      const applyUpdate = aiSettings.updateMediaJob.getMockImplementation()!;
      aiSettings.updateMediaJob.mockImplementationOnce(async (...args: Parameters<typeof applyUpdate>) => {
        await applyUpdate(...args);
        throw new Error('connection dropped after commit');
      });

      const ok = await service.completeJob(
        job,
        'https://provider.example.com/out.mp4',
        undefined,
        undefined,
        { retryable: true },
      );

      expect(ok).toBe(true);
      expect(jobs.get('job-1')!.status).toBe('completed');
      expect(jobs.get('job-1')!.artifactUrl).toBe('/uploads/org-1/artifact.mp4');
      expect(mediaRepository.deleteFile).not.toHaveBeenCalled();
      expect(storageAdapter.removeFile).not.toHaveBeenCalled();
      expect(storedFiles.size).toBe(1);
      expect(notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({ title: expect.stringContaining('ready') }),
      );
    });

    it('delivers the ready notice when a committed completion write throws and the first confirmation read fails', async () => {
      const { service, jobs, aiSettings, mediaRepository, storageAdapter, storedFiles, notificationService, budget } = makeService();
      const job = makeJob({ status: 'processing' });
      jobs.set('job-1', job);
      mockSafeFetch.mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'video/mp4', 'content-length': '4' }),
        arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
      });
      const applyUpdate = aiSettings.updateMediaJob.getMockImplementation()!;
      aiSettings.updateMediaJob.mockImplementationOnce(async (...args: Parameters<typeof applyUpdate>) => {
        await applyUpdate(...args);
        throw new Error('connection dropped after commit');
      });
      aiSettings.getMediaJobById.mockRejectedValueOnce(new Error('database read unavailable'));

      const ok = await service.completeJob(job, 'https://provider.example.com/out.mp4');

      expect(ok).toBe(true);
      expect(jobs.get('job-1')!.status).toBe('completed');
      expect(jobs.get('job-1')!.artifactUrl).toBe('/uploads/org-1/artifact.mp4');
      expect(mediaRepository.deleteFile).not.toHaveBeenCalled();
      expect(storageAdapter.removeFile).not.toHaveBeenCalled();
      expect(storedFiles.size).toBe(1);
      expect(notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({ title: expect.stringContaining('ready') }),
      );
      expect(notificationService.notify).not.toHaveBeenCalledWith(
        expect.objectContaining({ title: expect.stringContaining('failed') }),
      );
      expect(budget.creditSpend).not.toHaveBeenCalled();
    });

    it('delivers the ready notice when confirmation reads stay unavailable after a committed completion', async () => {
      const { service, jobs, aiSettings, mediaRepository, storageAdapter, storedFiles, notificationService } = makeService();
      const job = makeJob({ status: 'processing' });
      jobs.set('job-1', job);
      mockSafeFetch.mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'video/mp4', 'content-length': '4' }),
        arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
      });
      const applyUpdate = aiSettings.updateMediaJob.getMockImplementation()!;
      aiSettings.updateMediaJob.mockImplementationOnce(async (...args: Parameters<typeof applyUpdate>) => {
        await applyUpdate(...args);
        throw new Error('connection dropped after commit');
      });
      aiSettings.getMediaJobById.mockRejectedValue(new Error('database read unavailable'));

      const ok = await service.completeJob(job, 'https://provider.example.com/out.mp4');

      expect(ok).toBe(true);
      expect(jobs.get('job-1')!.status).toBe('completed');
      expect(jobs.get('job-1')!.artifactUrl).toBe('/uploads/org-1/artifact.mp4');
      expect(mediaRepository.deleteFile).not.toHaveBeenCalled();
      expect(storageAdapter.removeFile).not.toHaveBeenCalled();
      expect(storedFiles.size).toBe(1);
      expect(notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({ title: expect.stringContaining('ready') }),
      );
      expect(notificationService.notify).not.toHaveBeenCalledWith(
        expect.objectContaining({ title: expect.stringContaining('failed') }),
      );
    });

    it('delivers the ready notice when the committed completion write throws, reads fail, and recovery finalize also fails', async () => {
      const { service, jobs, aiSettings, mediaRepository, storageAdapter, storedFiles, notificationService } = makeService();
      const job = makeJob({ status: 'processing' });
      jobs.set('job-1', job);
      mockSafeFetch.mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'video/mp4', 'content-length': '4' }),
        arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
      });
      const applyUpdate = aiSettings.updateMediaJob.getMockImplementation()!;
      aiSettings.updateMediaJob.mockImplementationOnce(async (...args: Parameters<typeof applyUpdate>) => {
        await applyUpdate(...args);
        throw new Error('connection dropped after commit');
      });
      aiSettings.getMediaJobById.mockRejectedValue(new Error('database read unavailable'));
      aiSettings.completeMediaJobFromArtifact.mockRejectedValueOnce(new Error('database write unavailable'));

      const ok = await service.completeJob(job, 'https://provider.example.com/out.mp4');

      expect(ok).toBe(true);
      expect(jobs.get('job-1')!.status).toBe('completed');
      expect(jobs.get('job-1')!.artifactUrl).toBe('/uploads/org-1/artifact.mp4');
      expect(mediaRepository.deleteFile).not.toHaveBeenCalled();
      expect(storageAdapter.removeFile).not.toHaveBeenCalled();
      expect(storedFiles.size).toBe(1);
      expect(notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({ title: expect.stringContaining('ready') }),
      );
    });

    it('parks a direct completion with an unresolved unknown state in landing so recovery delivers its ready notice', async () => {
      const { service, jobs, aiSettings, mediaRepository, storageAdapter, storedFiles, notificationService } = makeService();
      const job = makeJob({ status: 'pending', artifactUrl: null });
      jobs.set('job-1', job);
      mockSafeFetch.mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'audio/mpeg', 'content-length': '3' }),
        arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
      });
      aiSettings.updateMediaJob.mockRejectedValueOnce(new Error('database unavailable before commit'));
      aiSettings.getMediaJobById.mockRejectedValue(new Error('database read unavailable'));
      aiSettings.completeMediaJobFromArtifact.mockRejectedValueOnce(new Error('database write unavailable'));

      await expect(
        service.completeJob(job, 'https://provider.example.com/out.mp3'),
      ).rejects.toBeInstanceOf(UnknownCompletionError);

      expect(jobs.get('job-1')!.status).toBe('landing');
      expect(mediaRepository.deleteFile).not.toHaveBeenCalled();
      expect(storageAdapter.removeFile).not.toHaveBeenCalled();
      expect(storedFiles.size).toBe(1);

      // Stale-landing recovery finalizes the preserved artifact and sends the notice.
      aiSettings.getStaleLandingJobs.mockResolvedValue([{ ...jobs.get('job-1')!, updatedAt: new Date(Date.now() - 60 * 60 * 1000) }]);
      mediaRepository.findGeneratedMediaByJobId.mockResolvedValue({
        id: 'media-1',
        path: '/uploads/org-1/artifact.mp4',
        type: 'audio',
        metadata: { source: 'ai-media', mediaJobId: 'job-1' },
      });
      await service.reclaimStaleLandingJobs();

      expect(jobs.get('job-1')!.status).toBe('completed');
      expect(notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({ title: expect.stringContaining('ready') }),
      );
    });

    it('recovers a direct pending row with a stored artifact after the parking write also fails', async () => {
      const { service, jobs, aiSettings, mediaRepository, storageAdapter, storedFiles, notificationService } = makeService();
      const job = makeJob({ status: 'pending', artifactUrl: null });
      jobs.set('job-1', job);
      mockSafeFetch.mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'audio/mpeg', 'content-length': '3' }),
        arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
      });
      aiSettings.updateMediaJob.mockRejectedValueOnce(new Error('database unavailable before commit'));
      aiSettings.getMediaJobById.mockRejectedValue(new Error('database read unavailable'));
      aiSettings.completeMediaJobFromArtifact.mockRejectedValueOnce(new Error('database write unavailable'));
      aiSettings.claimMediaJobStatus.mockRejectedValue(new Error('park write unavailable'));

      await expect(
        service.completeJob(job, 'https://provider.example.com/out.mp3'),
      ).rejects.toBeInstanceOf(UnknownCompletionError);

      expect(jobs.get('job-1')!.status).toBe('pending');
      expect(mediaRepository.deleteFile).not.toHaveBeenCalled();
      expect(storageAdapter.removeFile).not.toHaveBeenCalled();
      expect(storedFiles.size).toBe(1);
      expect(notificationService.notify).not.toHaveBeenCalled();

      // The sweep discovers the preserved stored artifact and finalizes the row.
      await service.reclaimStaleLandingJobs();

      expect(jobs.get('job-1')!.status).toBe('completed');
      expect(notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({ title: expect.stringContaining('ready') }),
      );
    });

    it('does not let the ready-notice sweep finalize a live completion with a fresh marker', async () => {
      const { service, createService, jobs, mediaRepository, notificationService, storedFiles } =
        makeService();
      const job = makeJob({ status: 'processing', artifactUrl: 'pending://luma-ext-1' });
      jobs.set('job-1', job);
      mockSafeFetch.mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'video/mp4', 'content-length': '4' }),
        arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
      });
      const stored = await service.storeArtifact({
        organizationId: 'org-1',
        provider: 'luma',
        operation: 'video',
        jobId: 'job-1',
        artifactUrl: 'https://provider.example.com/out.mp4',
        folderId: null,
      });
      expect(storedFiles.get(stored.mediaId)!.metadata.readyNoticePending).toBe(true);

      // A second instance's sweep sees the fresh marker while the live owner is
      // still between storage and its terminal write: leave the row to the owner.
      const sweeper = createService();
      await sweeper.reclaimStaleLandingJobs();

      expect(jobs.get('job-1')!.status).toBe('processing');
      expect(notificationService.notify).not.toHaveBeenCalled();
      expect(mediaRepository.saveMediaInformation).not.toHaveBeenCalled();
    });

    it('finalizes a stale ready-notice marker once across two sweep instances', async () => {
      const {
        service,
        createService,
        jobs,
        videoThumbnailService,
        notificationService,
        storedFiles,
      } = makeService();
      const job = makeJob({ status: 'processing', artifactUrl: 'pending://luma-ext-1' });
      jobs.set('job-1', job);
      mockSafeFetch.mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'video/mp4', 'content-length': '4' }),
        arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
      });
      const stored = await service.storeArtifact({
        organizationId: 'org-1',
        provider: 'luma',
        operation: 'video',
        jobId: 'job-1',
        artifactUrl: 'https://provider.example.com/out.mp4',
        folderId: null,
      });
      storedFiles.get(stored.mediaId)!.metadata.readyNoticePendingAt =
        Date.now() - 60 * 60 * 1000;

      const sweeper = createService();
      await Promise.all([
        service.reclaimStaleLandingJobs(),
        sweeper.reclaimStaleLandingJobs(),
      ]);

      expect(jobs.get('job-1')!.status).toBe('completed');
      expect(notificationService.notify).toHaveBeenCalledTimes(1);
      expect(notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({ title: expect.stringContaining('ready') }),
      );
      expect(videoThumbnailService.enqueueGenerate).toHaveBeenCalledTimes(1);
    });

    it('omits the durable ready-notice marker for notify:false and keeps a restart sweep silent', async () => {
      const {
        service,
        createService,
        jobs,
        aiSettings,
        storedFiles,
        notificationService,
      } = makeService();
      const job = makeJob({ status: 'pending', artifactUrl: null });
      jobs.set('job-1', job);
      mockSafeFetch.mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'audio/mpeg', 'content-length': '3' }),
        arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
      });
      aiSettings.updateMediaJob.mockRejectedValueOnce(new Error('database unavailable before commit'));
      aiSettings.getMediaJobById.mockRejectedValue(new Error('database read unavailable'));
      aiSettings.completeMediaJobFromArtifact.mockRejectedValueOnce(new Error('database write unavailable'));
      aiSettings.claimMediaJobStatus.mockRejectedValue(new Error('park write unavailable'));

      await expect(
        service.completeJob(job, 'https://provider.example.com/out.mp3', undefined, undefined, {
          notify: false,
        }),
      ).rejects.toBeInstanceOf(UnknownCompletionError);

      const stored = [...storedFiles.values()][0];
      expect(stored).toBeDefined();
      expect(stored.metadata.readyNoticePending).toBeUndefined();
      expect(stored.metadata.readyNoticePendingAt).toBeUndefined();
      expect(notificationService.notify).not.toHaveBeenCalled();

      // A restarted instance's sweep must not emit an individual notice for a
      // notify:false sibling; the aggregate batch path owns that notice.
      await createService().reclaimStaleLandingJobs();
      expect(notificationService.notify).not.toHaveBeenCalled();
    });

    it('clears an orphaned ready-notice marker whose media job row is missing', async () => {
      const { createService, storedFiles, mediaRepository, notificationService } = makeService();
      storedFiles.set('media-orphan', {
        id: 'media-orphan',
        organizationId: 'org-1',
        path: '/uploads/org-1/orphan.png',
        metadata: {
          mediaJobId: 'missing-job',
          readyNoticePending: true,
          readyNoticePendingAt: Date.now(),
        },
        createdAt: new Date(),
      });

      await createService().reclaimStaleLandingJobs();

      expect(storedFiles.get('media-orphan')!.metadata.readyNoticePending).toBeUndefined();
      expect(mediaRepository.clearGeneratedMediaReadyNoticePending).toHaveBeenCalledWith(
        'org-1',
        'media-orphan',
      );
      expect(notificationService.notify).not.toHaveBeenCalled();
    });

    it('clears an orphaned ready-notice marker that has no media job id', async () => {
      const { createService, storedFiles, mediaRepository, notificationService } = makeService();
      storedFiles.set('media-no-job', {
        id: 'media-no-job',
        organizationId: 'org-1',
        path: '/uploads/org-1/no-job.png',
        metadata: { readyNoticePending: true, readyNoticePendingAt: Date.now() },
        createdAt: new Date(),
      });

      await createService().reclaimStaleLandingJobs();

      expect(storedFiles.get('media-no-job')!.metadata.readyNoticePending).toBeUndefined();
      expect(mediaRepository.clearGeneratedMediaReadyNoticePending).toHaveBeenCalledWith(
        'org-1',
        'media-no-job',
      );
      expect(notificationService.notify).not.toHaveBeenCalled();
    });

    it('clears a foreign marker with the file org when its media job belongs to another org', async () => {
      const { createService, jobs, storedFiles, mediaRepository, notificationService } =
        makeService();
      jobs.set('job-foreign', makeJob({ id: 'job-foreign', organizationId: 'org-1', status: 'completed' }));
      storedFiles.set('media-imported', {
        id: 'media-imported',
        organizationId: 'org-2',
        path: '/uploads/org-2/imported.png',
        metadata: {
          mediaJobId: 'job-foreign',
          readyNoticePending: true,
          readyNoticePendingAt: Date.now(),
        },
        createdAt: new Date(),
      });

      await createService().reclaimStaleLandingJobs();

      expect(storedFiles.get('media-imported')!.metadata.readyNoticePending).toBeUndefined();
      expect(mediaRepository.clearGeneratedMediaReadyNoticePending).toHaveBeenCalledWith(
        'org-2',
        'media-imported',
      );
      expect(notificationService.notify).not.toHaveBeenCalled();
    });

    it('keeps a completed job completed when reading its File row fails afterwards', async () => {
      const { service, jobs, pollJob, mediaRepository, notificationService, storedFiles } = makeService();
      jobs.set('job-1', makeJob());
      pollJob.mockResolvedValue({ status: 'completed', artifactUrl: 'https://provider.example.com/out.mp4' });
      mockSafeFetch.mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'video/mp4', 'content-length': '4' }),
        arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
      });
      // The terminal write already succeeded; a later metadata read failing must
      // not flip the job to failed or discard the artifact it now owns.
      mediaRepository.getFileById.mockRejectedValueOnce(new Error('database read unavailable'));

      expect(await service.processJob('job-1')).toBe('completed');
      expect(jobs.get('job-1')!.status).toBe('completed');
      expect(jobs.get('job-1')!.artifactUrl).toBe('/uploads/org-1/artifact.mp4');
      expect(mediaRepository.deleteFile).not.toHaveBeenCalled();
      expect(storedFiles.size).toBe(1);
      // The user still gets the success notification.
      expect(notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({ title: expect.stringContaining('ready') }),
      );
      expect(notificationService.notify).not.toHaveBeenCalledWith(
        expect.objectContaining({ title: expect.stringContaining('failed') }),
      );
    });

    it('fails a non-retryable completion write and still discards its stored artifact', async () => {
      const { service, jobs, aiSettings, mediaRepository, storageAdapter, storedFiles } = makeService();
      const job = makeJob({ status: 'processing' });
      jobs.set('job-1', job);
      mockSafeFetch.mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'video/mp4', 'content-length': '4' }),
        arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
      });
      aiSettings.updateMediaJob.mockRejectedValueOnce(new Error('database unavailable'));

      const ok = await service.completeJob(job, 'https://provider.example.com/out.mp4');

      expect(ok).toBe(false);
      expect(jobs.get('job-1')!.status).toBe('failed');
      expect(mediaRepository.deleteFile).toHaveBeenCalledWith('org-1', 'media-1');
      expect(storageAdapter.removeFile).toHaveBeenCalledWith('/uploads/org-1/artifact.mp4');
      expect(storedFiles.size).toBe(0);
    });

    it('fails the job after the retry budget is spent on a persistent storage error', async () => {
      const { service, jobs, pollJob, storageAdapter, redis, notificationService } = makeService();
      jobs.set('job-1', makeJob());
      pollJob.mockResolvedValue({ status: 'completed', artifactUrl: 'https://provider.example.com/out.mp4' });
      mockSafeFetch.mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'text/html', 'content-length': '4' }),
        arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
      });
      storageAdapter.writeBuffer.mockRejectedValue(
        new Error('Unsupported stored artifact type: text/html'),
      );

      for (let attempt = 0; attempt < 5; attempt++) {
        expect(await service.processJob('job-1')).toBe('pending');
        expect(jobs.get('job-1')!.status).toBe('processing');
        expect(jobs.get('job-1')!.artifactUrl).toBe('pending://luma-ext-1');
      }

      expect(await service.processJob('job-1')).toBe('failed');
      expect(jobs.get('job-1')!.status).toBe('failed');
      expect(jobs.get('job-1')!.artifactUrl).toBeNull();
      expect(jobs.get('job-1')!.error).toContain('Unsupported stored artifact type');
      expect(storageAdapter.writeBuffer).toHaveBeenCalledTimes(6);
      expect(redis.client.expire).toHaveBeenCalledTimes(1);
      expect(notificationService.notify).toHaveBeenCalledTimes(1);
    });

    it('stays retryable when the retry counter itself is unavailable', async () => {
      const { service, jobs, pollJob, redis } = makeService();
      jobs.set('job-1', makeJob());
      pollJob.mockResolvedValue({ status: 'completed', artifactUrl: 'https://provider.example.com/out.mp4' });
      mockSafeFetch.mockResolvedValue({ ok: false, status: 503, headers: new Headers() });
      redis.client.incr.mockRejectedValueOnce(new Error('redis unavailable'));

      expect(await service.processJob('job-1')).toBe('pending');
      expect(jobs.get('job-1')!.status).toBe('processing');
      expect(jobs.get('job-1')!.artifactUrl).toBe('pending://luma-ext-1');
    });

    it('fails the job when the artifact exceeds the size limit (terminal)', async () => {
      const { service, jobs, pollJob } = makeService();
      jobs.set('job-1', makeJob());
      pollJob.mockResolvedValue({ status: 'completed', artifactUrl: 'https://provider.example.com/huge.mp4' });
      mockSafeFetch.mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'video/mp4', 'content-length': String(600 * 1024 * 1024) }),
        arrayBuffer: async () => new ArrayBuffer(0),
      });

      expect(await service.processJob('job-1')).toBe('failed');
      expect(jobs.get('job-1')!.artifactUrl).toBeNull();
      expect(jobs.get('job-1')!.error).toContain('Artifact exceeds the size limit');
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

  describe('artifact landing storage admission (KAN-1724)', () => {
    function refusableCtx() {
      const ctx = makeService();
      ctx.jobs.set('job-1', makeJob());
      ctx.pollJob.mockResolvedValue({
        status: 'completed',
        artifactUrl: 'https://provider.example.com/out.mp4',
      });
      mockSafeFetch.mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'video/mp4', 'content-length': '4' }),
        arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
      });
      return ctx;
    }

    it('checks the hosted quota before the artifact bytes are written', async () => {
      const { service, storageService, storageAdapter } = refusableCtx();

      expect(await service.processJob('job-1')).toBe('completed');

      expect(storageService.assertWithinQuota).toHaveBeenCalledWith('org-1', 4, null);
      expect(storageService.assertWithinQuota.mock.invocationCallOrder[0]).toBeLessThan(
        storageAdapter.writeBuffer.mock.invocationCallOrder[0],
      );
    });

    it('writes nothing and fails the job when the quota refuses the artifact up front', async () => {
      const { service, jobs, storageService, storageAdapter, mediaRepository } = refusableCtx();
      storageService.assertWithinQuota.mockRejectedValue(
        new HttpException(
          'Hosted storage limit reached. Buy a storage add-on or upgrade your plan.',
          402,
        ),
      );

      // A non-terminal storage error consumes the retry budget before failing.
      for (let attempt = 0; attempt < 5; attempt++) {
        expect(await service.processJob('job-1')).toBe('pending');
        expect(jobs.get('job-1')!.status).toBe('processing');
      }
      expect(await service.processJob('job-1')).toBe('failed');

      // The paid artifact must not be committed just to be refused afterwards.
      expect(storageAdapter.writeBuffer).not.toHaveBeenCalled();
      expect(storageAdapter.removeFile).not.toHaveBeenCalled();
      expect(mediaRepository.saveGeneratedMedia).not.toHaveBeenCalled();
      expect(jobs.get('job-1')!.status).toBe('failed');
      expect(jobs.get('job-1')!.error).toContain('Failed to store generated artifact');
    });

    it('removes the stored object when the save is refused between the gate and the insert', async () => {
      const { service, jobs, storageAdapter, mediaRepository } = refusableCtx();
      // The headroom can be consumed by a concurrent write after the pre-write
      // gate; the insert-time refusal must not leave the object behind.
      mediaRepository.saveGeneratedMedia.mockRejectedValue(
        new HttpException(
          'Hosted storage limit reached. Buy a storage add-on or upgrade your plan.',
          402,
        ),
      );

      for (let attempt = 0; attempt < 5; attempt++) {
        expect(await service.processJob('job-1')).toBe('pending');
      }
      expect(await service.processJob('job-1')).toBe('failed');

      expect(storageAdapter.writeBuffer).toHaveBeenCalledTimes(6);
      expect(storageAdapter.removeFile).toHaveBeenCalledTimes(6);
      expect(storageAdapter.removeFile).toHaveBeenCalledWith('/uploads/org-1/artifact.mp4');
      expect(jobs.get('job-1')!.status).toBe('failed');
    });

    it('keeps the original refusal when the orphan cleanup itself fails', async () => {
      const { service, jobs, storageAdapter, mediaRepository } = refusableCtx();
      mediaRepository.saveGeneratedMedia.mockRejectedValue(new Error('File row insert failed'));
      storageAdapter.removeFile.mockRejectedValue(new Error('S3 unreachable'));

      // Cleanup is best-effort: the failure still surfaces as the job failure,
      // not as an unhandled cleanup error.
      for (let attempt = 0; attempt < 5; attempt++) {
        expect(await service.processJob('job-1')).toBe('pending');
      }
      expect(await service.processJob('job-1')).toBe('failed');

      expect(storageAdapter.removeFile).toHaveBeenCalledWith('/uploads/org-1/artifact.mp4');
      expect(jobs.get('job-1')!.error).toContain('File row insert failed');
    });
  });

  describe('spend reversal (KAN-1549)', () => {
    it('reverses the charge when the provider reports failure', async () => {
      const { service, jobs, pollJob, budget } = makeService();
      jobs.set('job-1', makeJob());
      pollJob.mockResolvedValue({ status: 'failed', error: 'NSFW rejected' });

      expect(await service.processJob('job-1')).toBe('failed');

      expect(budget.creditSpend).toHaveBeenCalledTimes(1);
      expect(budget.creditSpend).toHaveBeenCalledWith({
        organizationId: 'org-1',
        chargeId: 'media-charge-job-1',
        idempotencyKey: 'media-refund-job-1',
      });
    });

    it('reverses the charge when the job times out', async () => {
      const { service, jobs, budget } = makeService();
      jobs.set(
        'old-1',
        makeJob({ id: 'old-1', createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000) }),
      );

      expect(await service.processJob('old-1')).toBe('failed');

      expect(budget.creditSpend).toHaveBeenCalledTimes(1);
      expect(budget.creditSpend).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: 'org-1',
          chargeId: 'media-charge-old-1',
          idempotencyKey: 'media-refund-old-1',
        }),
      );
    });

    it('keeps the charge when storage fails after the provider completed', async () => {
      const { service, jobs, pollJob, budget } = makeService();
      jobs.set('job-1', makeJob());
      pollJob.mockResolvedValue({
        status: 'completed',
        artifactUrl: 'https://provider.example.com/gone.mp4',
      });
      mockSafeFetch.mockResolvedValue({ ok: false, status: 404, headers: new Headers() });

      expect(await service.processJob('job-1')).toBe('failed');

      expect(budget.creditSpend).not.toHaveBeenCalled();
    });

    it('reverses a replayed failure only once', async () => {
      const { service, jobs, pollJob, budget } = makeService();
      jobs.set('job-1', makeJob());
      pollJob.mockResolvedValue({ status: 'failed', error: 'NSFW rejected' });

      expect(await service.processJob('job-1')).toBe('failed');
      // A webhook replay / next sweep sees a terminal row and short-circuits.
      expect(await service.processJob('job-1')).toBe('skipped');

      expect(budget.creditSpend).toHaveBeenCalledTimes(1);
    });

    it('retries against the same ledger key so the credit is idempotent', async () => {
      const { service, jobs, budget } = makeService();
      budget.creditSpend.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      const job = makeJob();
      jobs.set(job.id, job);

      await service.failJob(job, 'provider down', { notify: false });
      await service.failJob(job, 'provider down', { notify: false });

      expect(budget.creditSpend).toHaveBeenCalledTimes(2);
      expect(budget.creditSpend.mock.calls[0][0].idempotencyKey).toBe(
        budget.creditSpend.mock.calls[1][0].idempotencyKey,
      );
    });

    it('keys the reversal to the job charge row even for providers that never charged', async () => {
      const { service, jobs, budget } = makeService();
      // Replicate Studio writes `costUsd` on its job row without a spend row;
      // the budget service skips the refund because `media-charge-<id>` is absent.
      budget.creditSpend.mockResolvedValue(false);
      const job = makeJob({ provider: 'replicate', operation: 'image', costUsd: 0.05 });
      jobs.set(job.id, job);

      await service.failJob(job, 'prediction failed', { notify: false });

      expect(budget.creditSpend).toHaveBeenCalledWith({
        organizationId: 'org-1',
        chargeId: 'media-charge-job-1',
        idempotencyKey: 'media-refund-job-1',
      });
    });

    it('does not let a failed compensation block the terminal state', async () => {
      const { service, jobs, budget, aiSettings } = makeService();
      budget.creditSpend.mockRejectedValue(new Error('ledger down'));
      const job = makeJob();
      jobs.set(job.id, job);

      await expect(service.failJob(job, 'provider down', { notify: false })).resolves.toBeUndefined();

      expect(aiSettings.claimMediaJobStatus).toHaveBeenCalledWith(
        'org-1',
        'job-1',
        ['pending'],
        'failed',
        expect.objectContaining({ error: 'provider down' }),
      );
      expect(jobs.get('job-1')!.status).toBe('failed');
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

    it('delivers the ready notice when a committed slideshow write throws and the confirmation read fails', async () => {
      const { service, jobs, aiSettings, mediaRepository, storageAdapter, storedFiles, notificationService } = slideshowCtx();
      const applyUpdate = aiSettings.updateMediaJob.getMockImplementation()!;
      aiSettings.updateMediaJob.mockImplementationOnce(async (...args: Parameters<typeof applyUpdate>) => {
        await applyUpdate(...args);
        throw new Error('connection dropped after commit');
      });
      aiSettings.getMediaJobById.mockRejectedValueOnce(new Error('database read unavailable'));

      expect(await service.processJob('job-1')).toBe('completed');

      expect(jobs.get('job-1')!.status).toBe('completed');
      expect(jobs.get('job-1')!.artifactUrl).toBe('/uploads/org-1/artifact.mp4');
      expect(mediaRepository.deleteFile).not.toHaveBeenCalled();
      expect(storageAdapter.removeFile).not.toHaveBeenCalled();
      expect(storedFiles.size).toBe(1);
      expect(notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({ title: expect.stringContaining('ready') }),
      );
    });

    it('delivers the slideshow ready notice when reads fail and the recovery finalize write also fails', async () => {
      const { service, jobs, aiSettings, mediaRepository, storageAdapter, storedFiles, notificationService } = slideshowCtx();
      const applyUpdate = aiSettings.updateMediaJob.getMockImplementation()!;
      aiSettings.updateMediaJob.mockImplementationOnce(async (...args: Parameters<typeof applyUpdate>) => {
        await applyUpdate(...args);
        throw new Error('connection dropped after commit');
      });
      aiSettings.getMediaJobById.mockRejectedValue(new Error('database read unavailable'));
      aiSettings.completeMediaJobFromArtifact.mockRejectedValueOnce(new Error('database write unavailable'));

      expect(await service.processJob('job-1')).toBe('completed');

      expect(jobs.get('job-1')!.status).toBe('completed');
      expect(mediaRepository.deleteFile).not.toHaveBeenCalled();
      expect(storageAdapter.removeFile).not.toHaveBeenCalled();
      expect(storedFiles.size).toBe(1);
      expect(notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({ title: expect.stringContaining('ready') }),
      );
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

    it('keeps a slideshow retryable when storing the MP4 fails transiently', async () => {
      const { service, jobs, storageAdapter, notificationService } = slideshowCtx();
      storageAdapter.writeBuffer.mockRejectedValueOnce(new Error('storage unavailable'));

      expect(await service.processJob('job-1')).toBe('pending');
      expect(jobs.get('job-1')!.status).toBe('processing');
      expect(jobs.get('job-1')!.artifactUrl).toBe('pending://luma-ext-1');
      expect(notificationService.notify).not.toHaveBeenCalled();

      expect(await service.processJob('job-1')).toBe('completed');
      expect(jobs.get('job-1')!.status).toBe('completed');
      expect(jobs.get('job-1')!.artifactUrl).toBe('/uploads/org-1/artifact.mp4');
    });

    it('deletes the stored MP4 when the slideshow completion write fails, then retries cleanly', async () => {
      const { service, jobs, aiSettings, mediaRepository, storageAdapter, storedFiles } = slideshowCtx();
      // Fail only the terminal `completed` write; the status claim and the
      // deferral/retry writes must still succeed.
      aiSettings.updateMediaJob.mockRejectedValueOnce(new Error('database unavailable'));

      expect(await service.processJob('job-1')).toBe('pending');
      expect(jobs.get('job-1')!.status).toBe('processing');
      expect(jobs.get('job-1')!.artifactUrl).toBe('pending://luma-ext-1');
      expect(mediaRepository.deleteFile).toHaveBeenCalledWith('org-1', 'media-1');
      expect(storageAdapter.removeFile).toHaveBeenCalledWith('/uploads/org-1/artifact.mp4');
      expect(storedFiles.size).toBe(0);

      expect(await service.processJob('job-1')).toBe('completed');
      expect(jobs.get('job-1')!.status).toBe('completed');
      expect(mediaRepository.saveGeneratedMedia).toHaveBeenCalledTimes(2);
      expect(storedFiles.size).toBe(1);
    });

    it('fails conversion errors with redacted details and creates no files or siblings', async () => {
      const { service, jobs, aiSettings, mediaRepository, redis } = slideshowCtx();
      mockTransformReelFarmSlideshow.mockRejectedValueOnce(
        new Error('download failed: https://slides.reel.farm/a.jpg?token=fixture-secret'),
      );
      // Retry budget already spent: the real conversion error must surface.
      redis.client.incr.mockResolvedValueOnce(6);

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

    it('caps the extra-artifact fan-out at 8 siblings (§6.2)', async () => {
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
      // …but the notice still accounts for the full paid batch: 12 extras + primary.
      // primary success + batch-ready notice for the 8 landed extras + capped-loss notice.
      expect(notificationService.notify).toHaveBeenCalledTimes(3);
      const cappedNotice = notificationService.notify.mock.calls[2][0];
      expect(cappedNotice.title).toBe('4 generated audio clips were not saved');
      expect(cappedNotice.message).toContain('9 of 13 audio clips from suno');
      expect(cappedNotice.message).toContain('exceeded the 8-extra-artifact limit');
      expect(cappedNotice.metadata).toMatchObject({
        attemptedArtifacts: 13,
        savedArtifacts: 9,
        droppedArtifacts: 4,
      });
    });

    it('notifies per batch, not per sibling — primary "ready" plus one aggregate extras notice', async () => {
      const { service, notificationService } = audioCompleteWithExtras();

      expect(await service.processJob('job-1')).toBe('completed');
      // primary success + one aggregate notice for the extra clip(s); siblings themselves
      // complete with notify:false so a large batch cannot spam one notification each.
      expect(notificationService.notify).toHaveBeenCalledTimes(2);
      expect(notificationService.notify).toHaveBeenLastCalledWith({
        orgId: 'org-1',
        category: 'media',
        title: 'AI audio batch ready',
        message: '1 extra audio file from this batch was saved to the media library, alongside the first.',
        link: '/files',
        metadata: { extraCount: 1, batchPrimaryJobId: 'job-1', mediaJobId: 'job-1', operation: 'audio' },
        targetUserIds: ['user-1'],
        inAppTargetUserId: 'user-1',
        channels: { email: false, push: false, inApp: true },
      });
    });

    it('reports a dropped extra clip after the primary succeeds (async poll path)', async () => {
      const ctx = audioCompleteWithExtras();
      ctx.mediaRepository.saveGeneratedMedia
        .mockResolvedValueOnce({ id: 'media-1', path: '/uploads/org-1/a.mp3' })
        .mockRejectedValueOnce(
          new Error('Hosted storage limit reached. Buy a storage add-on or upgrade your plan.'),
        );

      expect(await ctx.service.processJob('job-1')).toBe('completed');

      // primary "ready" + one aggregated dropped-artifact notice for the batched extra clip
      expect(ctx.notificationService.notify).toHaveBeenCalledTimes(2);
      const droppedNotice = ctx.notificationService.notify.mock.calls[1][0];
      expect(droppedNotice.title).toBe('1 generated audio clip was not saved');
      expect(droppedNotice.message).toContain('1 of 2 audio clips from suno');
      expect(droppedNotice.metadata).toMatchObject({ droppedArtifacts: 1, attemptedArtifacts: 2 });
    });

    it('does not repeat the batch notice on a second sweep of the completed primary', async () => {
      const { service, notificationService } = audioCompleteWithExtras();

      expect(await service.processJob('job-1')).toBe('completed');
      expect(await service.processJob('job-1')).toBe('skipped');
      // the claim short-circuit means the batch notice is emitted exactly once
      expect(notificationService.notify).toHaveBeenCalledTimes(2);
    });

    it('recovers every paid extra from primary File metadata when completion state stays unknown', async () => {
      const ctx = audioCompleteWithExtras();
      const applyUpdate = ctx.aiSettings.updateMediaJob.getMockImplementation()!;
      const applyGet = ctx.aiSettings.getMediaJobById.getMockImplementation()!;
      ctx.aiSettings.updateMediaJob.mockImplementationOnce(
        async (...args: Parameters<typeof applyUpdate>) => {
          const data = args[2] as { status?: string };
          if (data.status === 'completed') {
            throw new Error('database unavailable before commit');
          }
          return applyUpdate(...args);
        },
      );
      // The independent row-level plan write also fails; the File metadata must
      // keep the paid extras durable through the database outage.
      ctx.aiSettings.updateMediaJob.mockImplementationOnce(async () => {
        throw new Error('database write unavailable');
      });
      ctx.aiSettings.getMediaJobById.mockRejectedValue(
        new Error('database read unavailable'),
      );
      ctx.aiSettings.completeMediaJobFromArtifact.mockRejectedValueOnce(
        new Error('database write unavailable'),
      );

      expect(await ctx.service.processJob('job-1')).toBe('pending');
      expect(ctx.jobs.get('job-1')!.status).toBe('landing');
      expect(JSON.parse(ctx.jobs.get('job-1')!.extraArtifactsJson!)).toMatchObject({
        urls: ['https://cdn.suno/b.mp3'],
        total: 1,
      });
      expect(ctx.jobs.get('job-1')!.extraBatchPending).toBe(false);
      expect(ctx.mediaRepository.deleteFile).not.toHaveBeenCalled();
      expect(ctx.storedFiles.size).toBe(1);
      const stored = [...ctx.storedFiles.values()][0];
      expect(JSON.parse(String(stored.metadata.extraArtifactBatchPlan))).toEqual({
        urls: ['https://cdn.suno/b.mp3'],
        total: 1,
        metadata: { mime: 'audio/mpeg' },
      });

      // A landing primary must not resume its batch before stale reclaim finalizes it.
      await expect(ctx.service.resumePendingExtraArtifactBatches()).resolves.toBe(0);
      expect(ctx.aiSettings.createMediaJob).not.toHaveBeenCalled();
      expect(ctx.notificationService.notify).not.toHaveBeenCalled();

      // Simulate loss of the row-level landing plan: stale-landing recovery must
      // recover the metadata-stamped plan when it finalizes the primary.
      ctx.jobs.get('job-1')!.extraArtifactsJson = null;
      // Database recovers; stale-landing recovery finalizes the primary from the
      // preserved File and persists the metadata-recovered plan atomically, so the
      // next resume lands and notifies the paid extra exactly once.
      ctx.aiSettings.getMediaJobById.mockImplementation(applyGet);
      ctx.jobs.get('job-1')!.updatedAt = new Date(Date.now() - 60 * 60 * 1000);
      ctx.aiSettings.getStaleLandingJobs.mockResolvedValue([ctx.jobs.get('job-1')!]);
      ctx.mediaRepository.findGeneratedMediaByJobId.mockImplementation(
        async (_orgId: string, jobId: string) => {
          const file = [...ctx.storedFiles.values()].find(
            (candidate) =>
              candidate.metadata.mediaJobId === jobId &&
              candidate.metadata.source === 'ai-media',
          );
          return file
            ? { id: file.id, path: file.path, type: 'audio', metadata: file.metadata }
            : null;
        },
      );

      await ctx.service.reclaimStaleLandingJobs();
      expect(ctx.jobs.get('job-1')!.status).toBe('completed');
      // The metadata-recovered plan is persisted atomically in the completion CAS.
      const metadataCompletion = ctx.aiSettings.completeMediaJobFromArtifact.mock.calls.find(
        ([, id, , , patch]) =>
          id === 'job-1' &&
          (patch as { extraArtifactsJson?: string } | undefined)?.extraArtifactsJson,
      );
      expect(metadataCompletion).toBeTruthy();
      const metadataPatch = metadataCompletion![4] as {
        extraArtifactsJson?: string;
        extraBatchPending?: boolean;
      };
      expect(JSON.parse(metadataPatch.extraArtifactsJson!)).toMatchObject({
        urls: ['https://cdn.suno/b.mp3'],
        total: 1,
      });
      expect(metadataPatch.extraBatchPending).toBe(true);

      await ctx.service.resumePendingExtraArtifactBatches();

      expect(ctx.jobs.get('job-1-x0')!.status).toBe('completed');
      expect(ctx.mediaRepository.saveGeneratedMedia).toHaveBeenCalledTimes(2);
      const batchNotices = ctx.notificationService.notify.mock.calls.filter(
        ([payload]) => payload.title === 'AI audio batch ready',
      );
      expect(batchNotices).toHaveLength(1);
    });

    it('persists the metadata-only extra plan atomically with stale-landing completion despite a follow-up write outage', async () => {
      const ctx = makeService();
      const storedPlan = JSON.stringify({
        urls: ['https://cdn.suno/b.mp3'],
        total: 1,
        metadata: { mime: 'audio/mpeg' },
      });
      ctx.jobs.set(
        'job-1',
        makeJob({
          provider: 'suno',
          operation: 'audio',
          status: 'landing',
          artifactUrl: null,
          updatedAt: new Date(Date.now() - 60 * 60 * 1000),
        }),
      );
      const file = {
        id: 'primary-media-1',
        organizationId: 'org-1',
        path: '/uploads/org-1/artifact.mp3',
        metadata: {
          source: 'ai-media',
          mediaJobId: 'job-1',
          extraArtifactBatchPlan: storedPlan,
          readyNoticePending: true,
        },
        createdAt: new Date(),
      };
      ctx.storedFiles.set(file.id, file);
      ctx.mediaRepository.findGeneratedMediaByJobId.mockImplementation(
        async (_orgId: string, jobId: string) =>
          jobId === 'job-1'
            ? {
                id: file.id,
                path: file.path,
                type: 'audio',
                metadata: file.metadata,
              }
            : null,
      );
      ctx.aiSettings.getStaleLandingJobs.mockResolvedValue([ctx.jobs.get('job-1')!]);
      const applyUpdate = ctx.aiSettings.updateMediaJob.getMockImplementation()!;
      ctx.aiSettings.updateMediaJob.mockImplementation(
        async (orgId: string, id: string, data: Partial<AIMediaJob>) => {
          if (id === 'job-1') {
            throw new Error('database write unavailable');
          }
          return applyUpdate(orgId, id, data);
        },
      );
      mockSafeFetch.mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'audio/mpeg', 'content-length': '3' }),
        arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
      });

      await ctx.service.reclaimStaleLandingJobs();

      expect(ctx.jobs.get('job-1')!.status).toBe('completed');
      // The metadata-only plan is persisted atomically in the completion CAS.
      const metadataCompletion = ctx.aiSettings.completeMediaJobFromArtifact.mock.calls.find(
        ([, id, , , patch]) =>
          id === 'job-1' &&
          (patch as { extraArtifactsJson?: string } | undefined)?.extraArtifactsJson,
      );
      expect(metadataCompletion).toBeTruthy();
      const metadataPatch = metadataCompletion![4] as {
        extraArtifactsJson?: string;
        extraBatchPending?: boolean;
      };
      expect(JSON.parse(metadataPatch.extraArtifactsJson!)).toMatchObject({
        urls: ['https://cdn.suno/b.mp3'],
        total: 1,
      });
      expect(metadataPatch.extraBatchPending).toBe(true);

      ctx.aiSettings.updateMediaJob.mockImplementation(applyUpdate);
      await ctx.service.resumePendingExtraArtifactBatches();

      expect(ctx.jobs.get('job-1-x0')!.status).toBe('completed');
      expect(ctx.storedFiles.size).toBe(2);
      expect(ctx.notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'AI audio batch ready' }),
      );
    });

    it('parks a direct multi-image unknown completion in landing and recovers its extras from File metadata', async () => {
      const ctx = makeService();
      ctx.jobs.set(
        'job-direct',
        makeJob({
          id: 'job-direct',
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
      const applyUpdate = ctx.aiSettings.updateMediaJob.getMockImplementation()!;
      const applyGet = ctx.aiSettings.getMediaJobById.getMockImplementation()!;
      ctx.aiSettings.updateMediaJob.mockImplementationOnce(
        async (...args: Parameters<typeof applyUpdate>) => {
          const data = args[2] as { status?: string };
          if (data.status === 'completed') {
            throw new Error('database unavailable before commit');
          }
          return applyUpdate(...args);
        },
      );
      ctx.aiSettings.getMediaJobById.mockRejectedValue(
        new Error('database read unavailable'),
      );
      ctx.aiSettings.completeMediaJobFromArtifact.mockRejectedValueOnce(
        new Error('database write unavailable'),
      );

      await expect(
        ctx.service.completeJob(
          ctx.jobs.get('job-direct')!,
          'https://cdn.test/primary.png',
          { mime: 'image/png' },
          null,
          { extraArtifactUrls: ['https://cdn.test/extra.png'] },
        ),
      ).rejects.toBeInstanceOf(UnknownCompletionError);

      expect(ctx.jobs.get('job-direct')!.status).toBe('landing');
      expect(ctx.mediaRepository.deleteFile).not.toHaveBeenCalled();
      expect(ctx.storedFiles.size).toBe(1);
      const stored = [...ctx.storedFiles.values()][0];
      expect(JSON.parse(String(stored.metadata.extraArtifactBatchPlan))).toMatchObject({
        urls: ['https://cdn.test/extra.png'],
        total: 1,
      });

      ctx.aiSettings.getMediaJobById.mockImplementation(applyGet);
      ctx.jobs.get('job-direct')!.updatedAt = new Date(Date.now() - 60 * 60 * 1000);
      ctx.aiSettings.getStaleLandingJobs.mockResolvedValue([ctx.jobs.get('job-direct')!]);
      ctx.mediaRepository.findGeneratedMediaByJobId.mockImplementation(
        async (_orgId: string, jobId: string) => {
          const file = [...ctx.storedFiles.values()].find(
            (candidate) =>
              candidate.metadata.mediaJobId === jobId &&
              candidate.metadata.source === 'ai-media',
          );
          return file
            ? { id: file.id, path: file.path, type: 'image', metadata: file.metadata }
            : null;
        },
      );

      await ctx.service.reclaimStaleLandingJobs();
      await ctx.service.resumePendingExtraArtifactBatches();

      expect(ctx.jobs.get('job-direct')!.status).toBe('completed');
      expect(ctx.jobs.get('job-direct-x0')!.status).toBe('completed');
      expect(ctx.mediaRepository.saveGeneratedMedia).toHaveBeenCalledTimes(2);
      expect(ctx.notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'AI image batch ready' }),
      );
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
      // The sibling completes silently, but the batch gets one persistent notice so the
      // extra paid image is not left for the user to discover in Files.
      expect(ctx.notificationService.notify).toHaveBeenCalledTimes(1);
      expect(ctx.notificationService.notify).toHaveBeenCalledWith({
        orgId: 'org-1',
        category: 'media',
        title: 'AI image batch ready',
        message: '1 extra image file from this batch was saved to the media library, alongside the first.',
        link: '/files',
        metadata: { extraCount: 1, batchPrimaryJobId: 'job-1', mediaJobId: 'job-1', operation: 'image' },
        targetUserIds: ['user-1'],
        inAppTargetUserId: 'user-1',
        channels: { email: false, push: false, inApp: true },
      });
    });

    it('caps the fan-out at 8 siblings but reports every over-cap artifact as dropped (§6.2)', async () => {
      const { ctx, primary } = imagePrimary();
      await ctx.service.landExtraArtifacts(
        primary,
        Array.from({ length: 12 }, (_, i) => `https://cdn.test/extra-${i}.png`),
      );

      // 12 extras offered, only 8 attempted; the other 4 are never fetched or stored.
      expect(ctx.aiSettings.createMediaJob).toHaveBeenCalledTimes(8);
      expect(ctx.mediaRepository.saveGeneratedMedia).toHaveBeenCalledTimes(8);

      // A capped batch that saved every attempted sibling must still warn: 4 paid images lost.
      // Batch-ready notice for the landed extras, then one aggregate capped-loss notice.
      expect(ctx.notificationService.notify).toHaveBeenCalledTimes(2);
      const payload = ctx.notificationService.notify.mock.calls[1][0];
      expect(payload.title).toBe('4 generated images were not saved');
      expect(payload.message).toContain('9 of 13 images from ideogram');
      expect(payload.message).toContain('exceeded the 8-extra-artifact limit');
      expect(payload.metadata).toMatchObject({
        attemptedArtifacts: 13,
        savedArtifacts: 9,
        droppedArtifacts: 4,
      });
    });

    it('counts both storage drops and cap overflow in one batch notice', async () => {
      const { ctx, primary } = imagePrimary();
      // 10 extras → 8 attempted (2 over cap); the first attempted sibling fails to store.
      ctx.mediaRepository.saveGeneratedMedia.mockRejectedValueOnce(
        new Error('Hosted storage limit reached. Buy a storage add-on or upgrade your plan.'),
      );

      await ctx.service.landExtraArtifacts(
        primary,
        Array.from({ length: 10 }, (_, i) => `https://cdn.test/extra-${i}.png`),
      );

      expect(ctx.aiSettings.createMediaJob).toHaveBeenCalledTimes(8);
      // Batch-ready notice for the 7 landed extras, then one aggregate loss notice.
      expect(ctx.notificationService.notify).toHaveBeenCalledTimes(2);
      const payload = ctx.notificationService.notify.mock.calls[1][0];
      // 11 billed artifacts: primary + 7 stored extras = 8 saved; 1 storage drop + 2 capped.
      expect(payload.title).toBe('3 generated images were not saved');
      expect(payload.message).toContain('8 of 11 images from ideogram');
      // The storage failure stays the first, actionable reason even with cap overflow present,
      // and the over-cap artifacts are still called out instead of attributed to storage.
      expect(payload.message).toContain('Hosted storage limit reached');
      expect(payload.message).toContain('2 more exceeded the 8-extra-artifact limit');
      expect(payload.message.indexOf('Hosted storage limit reached')).toBeLessThan(
        payload.message.indexOf('exceeded the 8-extra-artifact limit'),
      );
      expect(payload.metadata).toMatchObject({
        attemptedArtifacts: 11,
        savedArtifacts: 8,
        droppedArtifacts: 3,
      });
    });

    it('reports artifacts skipped by the 8-sibling cap as dropped in one notice', async () => {
      const { ctx, primary } = imagePrimary();
      await ctx.service.landExtraArtifacts(
        primary,
        Array.from({ length: 10 }, (_, i) => `https://cdn.test/extra-${i}.png`),
      );

      expect(ctx.aiSettings.createMediaJob).toHaveBeenCalledTimes(8);
      const dropCall = ctx.notificationService.notify.mock.calls.find(([payload]) =>
        payload.title === '2 generated images were not saved',
      );
      expect(dropCall).toBeTruthy();
      expect(dropCall![0]).toMatchObject({
        orgId: 'org-1',
        category: 'media',
        link: '/media/queue?job=job-1',
        channels: { email: false, push: false, inApp: true },
        metadata: {
          attemptedArtifacts: 11,
          savedArtifacts: 9,
          droppedArtifacts: 2,
        },
      });
      expect(dropCall![0].message).toContain('9 of 11 images from ideogram');
      expect(dropCall![0].message).toContain('the batch exceeded the 8-extra-artifact limit');
    });

    it('is a no-op for an empty url list', async () => {
      const { ctx, primary } = imagePrimary();
      await expect(ctx.service.landExtraArtifacts(primary, [])).resolves.toBe(0);
      expect(ctx.aiSettings.createMediaJob).not.toHaveBeenCalled();
      expect(ctx.notificationService.notify).not.toHaveBeenCalled();
    });

    it('a failed sibling is logged and does not abort the rest of the fan-out', async () => {
      const { ctx, primary } = imagePrimary();
      ctx.mediaRepository.saveGeneratedMedia
        .mockRejectedValueOnce(new Error('storage down'))
        .mockResolvedValue({ id: 'media-2', path: '/uploads/org-1/b.png' });

      await expect(
        ctx.service.landExtraArtifacts(primary, ['https://cdn.test/a.png', 'https://cdn.test/b.png']),
      ).resolves.toBe(1);

      expect(ctx.aiSettings.createMediaJob).toHaveBeenCalledTimes(2);
      // Only successfully stored extras are counted in the batch notice.
      expect(ctx.notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({
          message: '1 extra image file from this batch was saved to the media library, alongside the first.',
          metadata: expect.objectContaining({ extraCount: 1 }),
        }),
      );
    });

    it('sends no batch-ready notice when every extra fails to land, but reports the drop', async () => {
      const { ctx, primary } = imagePrimary();
      ctx.mediaRepository.saveGeneratedMedia.mockRejectedValue(new Error('storage down'));

      await expect(
        ctx.service.landExtraArtifacts(primary, ['https://cdn.test/a.png']),
      ).resolves.toBe(0);
      expect(ctx.notificationService.notify).toHaveBeenCalledTimes(1);
      const payload = ctx.notificationService.notify.mock.calls[0][0];
      expect(payload.title).toBe('1 generated image was not saved');
      expect(payload.message).toContain('1 of 2 images from ideogram');
    });

    it('reports an extra image dropped by the storage refusal in one persistent media notification', async () => {
      const { ctx, primary } = imagePrimary();
      ctx.mediaRepository.saveGeneratedMedia
        .mockRejectedValueOnce(
          new Error('Hosted storage limit reached. Buy a storage add-on or upgrade your plan.'),
        )
        .mockResolvedValue({ id: 'media-2', path: '/uploads/org-1/b.png' });

      await ctx.service.landExtraArtifacts(primary, [
        'https://cdn.test/a.png',
        'https://cdn.test/b.png',
      ]);

      expect(ctx.notificationService.notify).toHaveBeenCalledTimes(2);
      expect(ctx.notificationService.notify.mock.calls[0][0].message).toContain(
        '1 extra image file from this batch was saved to the media library, alongside the first.',
      );
      const payload = ctx.notificationService.notify.mock.calls[1][0];
      expect(payload).toMatchObject({
        orgId: 'org-1',
        category: 'media',
        title: '1 generated image was not saved',
        link: '/media/queue?job=job-1',
        channels: { email: false, push: false, inApp: true },
        metadata: {
          mediaJobId: 'job-1',
          provider: 'ideogram',
          operation: 'image',
          attemptedArtifacts: 3,
          savedArtifacts: 2,
          droppedArtifacts: 1,
        },
      });
      expect(payload.message).toContain('2 of 3 images from ideogram');
      expect(payload.message).toContain('Hosted storage limit reached');
    });

    it('aggregates every dropped sibling into a single notification', async () => {
      const { ctx, primary } = imagePrimary();
      ctx.mediaRepository.saveGeneratedMedia
        .mockRejectedValueOnce(new Error('Hosted storage limit reached. Buy a storage add-on or upgrade your plan.'))
        .mockRejectedValueOnce(new Error('Hosted storage limit reached. Buy a storage add-on or upgrade your plan.'))
        .mockResolvedValue({ id: 'media-3', path: '/uploads/org-1/c.png' });

      await ctx.service.landExtraArtifacts(primary, [
        'https://cdn.test/a.png',
        'https://cdn.test/b.png',
        'https://cdn.test/c.png',
        'https://cdn.test/d.png',
      ]);

      expect(ctx.notificationService.notify).toHaveBeenCalledTimes(2);
      expect(ctx.notificationService.notify.mock.calls[0][0].message).toContain(
        '2 extra image files from this batch were saved to the media library, alongside the first.',
      );
      const payload = ctx.notificationService.notify.mock.calls[1][0];
      expect(payload.title).toBe('2 generated images were not saved');
      expect(payload.message).toContain('3 of 5 images from ideogram');
      expect(payload.metadata).toMatchObject({ droppedArtifacts: 2, savedArtifacts: 3 });
    });

    it('reports a sibling whose row could not be created at all', async () => {
      const { ctx, primary } = imagePrimary();
      // Make the fallback plan write fail so this exercises the non-durable live fan-out.
      ctx.aiSettings.updateMediaJob.mockRejectedValueOnce(new Error('plan write refused'));
      ctx.aiSettings.createMediaJob.mockRejectedValueOnce(new Error('database unavailable'));

      await ctx.service.landExtraArtifacts(primary, ['https://cdn.test/a.png']);

      expect(ctx.notificationService.notify).toHaveBeenCalledTimes(1);
      const payload = ctx.notificationService.notify.mock.calls[0][0];
      expect(payload.title).toBe('1 generated image was not saved');
      expect(payload.message).toContain('database unavailable');
    });

    it('reports a sibling whose post-failure re-read rejects instead of counting it as saved', async () => {
      const { ctx, primary } = imagePrimary();
      // Make the fallback plan write fail so this exercises the non-durable live fan-out.
      ctx.aiSettings.updateMediaJob.mockRejectedValueOnce(new Error('plan write refused'));
      ctx.mediaRepository.saveGeneratedMedia.mockRejectedValueOnce(
        new Error('Hosted storage limit reached. Buy a storage add-on or upgrade your plan.'),
      );
      // completeJob returned false, and the org-scoped re-read rejects (including the retry).
      ctx.aiSettings.getMediaJobById.mockRejectedValue(new Error('database read failed'));

      await ctx.service.landExtraArtifacts(primary, ['https://cdn.test/a.png']);

      expect(ctx.notificationService.notify).toHaveBeenCalledTimes(1);
      const payload = ctx.notificationService.notify.mock.calls[0][0];
      expect(payload.title).toBe('1 generated image was not saved');
      expect(payload.message).toContain('1 of 2 images from ideogram');
      expect(payload.metadata).toMatchObject({
        attemptedArtifacts: 2,
        savedArtifacts: 1,
        droppedArtifacts: 1,
      });
    });

    it('reports a sibling whose post-failure re-read returns no row', async () => {
      const { ctx, primary } = imagePrimary();
      // Make the fallback plan write fail so this exercises the non-durable live fan-out.
      ctx.aiSettings.updateMediaJob.mockRejectedValueOnce(new Error('plan write refused'));
      ctx.mediaRepository.saveGeneratedMedia.mockRejectedValueOnce(new Error('storage down'));
      const readJob = ctx.aiSettings.getMediaJobById.getMockImplementation()!;
      ctx.aiSettings.getMediaJobById.mockImplementation(async (orgId: string, id: string) => {
        if (id === 'job-1-x0') return null;
        return readJob(orgId, id);
      });

      await ctx.service.landExtraArtifacts(primary, ['https://cdn.test/a.png']);

      expect(ctx.notificationService.notify).toHaveBeenCalledTimes(1);
      const payload = ctx.notificationService.notify.mock.calls[0][0];
      expect(payload.message).toContain('1 of 2 images from ideogram');
      expect(payload.message).toContain('an unexpected storage error');
      expect(payload.metadata).toMatchObject({ savedArtifacts: 1, droppedArtifacts: 1 });
    });

    it('derives saved counts from successful completions in a mixed batch', async () => {
      const { ctx, primary } = imagePrimary();
      // Make the fallback plan write fail so this exercises the non-durable live fan-out.
      ctx.aiSettings.updateMediaJob.mockRejectedValueOnce(new Error('plan write refused'));
      ctx.mediaRepository.saveGeneratedMedia
        .mockRejectedValueOnce(new Error('Hosted storage limit reached. Buy a storage add-on or upgrade your plan.'))
        .mockRejectedValueOnce(new Error('Hosted storage limit reached. Buy a storage add-on or upgrade your plan.'));
      // First dropped sibling's re-read rejects (twice: initial + retry); the second sibling's
      // re-read falls back to the recorded `failed` row.
      ctx.aiSettings.getMediaJobById
        .mockRejectedValueOnce(new Error('database read failed'))
        .mockRejectedValueOnce(new Error('database read failed'));

      await ctx.service.landExtraArtifacts(primary, [
        'https://cdn.test/a.png',
        'https://cdn.test/b.png',
      ]);

      expect(ctx.notificationService.notify).toHaveBeenCalledTimes(1);
      const payload = ctx.notificationService.notify.mock.calls[0][0];
      expect(payload.title).toBe('2 generated images were not saved');
      expect(payload.message).toContain('1 of 3 images from ideogram');
      expect(payload.metadata).toMatchObject({
        attemptedArtifacts: 3,
        savedArtifacts: 1,
        droppedArtifacts: 2,
      });
    });

    it('does not report a sibling that is still retryable after a failed completion', async () => {
      const { ctx, primary } = imagePrimary();
      // completeJob fails to store, but the sibling row is still processing (e.g. another
      // worker holds the completion claim), so the next sweep may still land it.
      ctx.mediaRepository.saveGeneratedMedia.mockRejectedValueOnce(new Error('storage down'));
      ctx.aiSettings.getMediaJobById.mockResolvedValue(
        makeJob({ id: 'created-1', status: 'processing' }),
      );

      await ctx.service.landExtraArtifacts(primary, ['https://cdn.test/a.png']);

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
        ([, id, data]) =>
          id === 'job-1' && (data as { status?: string }).status === 'completed',
      );
      expect(completion).toBeTruthy();
      const data = completion![2] as {
        extraArtifactsJson?: string;
        extraBatchPending?: boolean;
      };
      expect(data.extraBatchPending).toBe(true);
      expect(JSON.parse(data.extraArtifactsJson!)).toEqual({
        urls: ['https://cdn.test/a.png', 'https://cdn.test/b.png'],
        total: 2,
        metadata: { mime: 'image/png' },
      });
      // the durable record exists BEFORE the fan-out creates its first sibling
      const completionOrder =
        ctx.aiSettings.updateMediaJob.mock.invocationCallOrder[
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
        makeJob({
          id: 'job-1-x0',
          provider: 'ideogram',
          operation: 'image',
          status: 'completed',
        }),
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
      // the aggregate batch notice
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
        makeJob({
          id: 'job-1-x1',
          provider: 'ideogram',
          operation: 'image',
          status: 'landing',
        }),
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

    it('resets a stale landing sibling referenced by the plan to pending without failing or notifying', async () => {
      const { ctx } = batchPrimary({
        extraArtifactsJson: JSON.stringify({
          urls: ['https://cdn.test/a.png'],
          total: 1,
          metadata: { mime: 'image/png' },
        }),
      });
      const sibling = makeJob({
        id: 'job-1-x0',
        provider: 'ideogram',
        operation: 'image',
        status: 'landing',
        artifactUrl: null,
      });
      ctx.jobs.set(sibling.id, sibling);
      ctx.aiSettings.getStaleLandingJobs.mockResolvedValue([sibling]);

      await expect(ctx.service.reclaimStaleLandingJobs()).resolves.toBe(1);

      expect(ctx.jobs.get('job-1-x0')!.status).toBe('pending');
      expect(ctx.aiSettings.failMediaJobFromStatuses).not.toHaveBeenCalled();
      expect(ctx.aiSettings.completeMediaJobFromArtifact).not.toHaveBeenCalled();
      expect(ctx.mediaRepository.findGeneratedMediaByJobId).not.toHaveBeenCalled();
      expect(ctx.notificationService.notify).not.toHaveBeenCalled();
      expect(ctx.subscriptionService.recordCredit).not.toHaveBeenCalled();
    });

    it('resumes a stale landing sibling from the plan in the sweep and sends one batch notice', async () => {
      const { ctx } = batchPrimary({
        extraArtifactsJson: JSON.stringify({
          urls: ['https://cdn.test/a.png'],
          total: 1,
          metadata: { mime: 'image/png' },
        }),
      });
      const sibling = makeJob({
        id: 'job-1-x0',
        provider: 'ideogram',
        operation: 'image',
        status: 'landing',
        artifactUrl: null,
      });
      ctx.jobs.set(sibling.id, sibling);
      ctx.aiSettings.getStaleLandingJobs.mockResolvedValue([sibling]);

      await ctx.service.processPendingJobs();

      expect(ctx.jobs.get('job-1-x0')!.status).toBe('completed');
      expect(ctx.mediaRepository.saveGeneratedMedia).toHaveBeenCalledTimes(1);
      expect(ctx.notificationService.notify).toHaveBeenCalledTimes(1);
      expect(ctx.notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'AI image batch ready',
          message:
            '1 extra image file from this batch was saved to the media library, alongside the first.',
        }),
      );
      expect(ctx.jobs.get('job-1')!.extraBatchPending).toBe(false);
    });

    it('reuses a stored File on a stale landing sibling instead of re-downloading it', async () => {
      const { ctx } = batchPrimary({
        extraArtifactsJson: JSON.stringify({
          urls: ['https://cdn.test/a.png'],
          total: 1,
          metadata: { mime: 'image/png' },
        }),
      });
      const sibling = makeJob({
        id: 'job-1-x0',
        provider: 'ideogram',
        operation: 'image',
        status: 'landing',
        artifactUrl: null,
      });
      ctx.jobs.set(sibling.id, sibling);
      ctx.mediaRepository.findGeneratedMediaByJobId.mockResolvedValue({
        id: 'media-existing',
        path: '/uploads/org-1/image-job-1-x0.png',
        type: 'image',
        metadata: { source: 'ai-media', mediaJobId: 'job-1-x0' },
      });
      ctx.aiSettings.getStaleLandingJobs.mockResolvedValue([sibling]);

      await ctx.service.processPendingJobs();

      expect(ctx.jobs.get('job-1-x0')!.status).toBe('completed');
      expect(ctx.jobs.get('job-1-x0')!.artifactUrl).toBe('/uploads/org-1/image-job-1-x0.png');
      expect(ctx.mediaRepository.saveGeneratedMedia).not.toHaveBeenCalled();
      expect(mockSafeFetch).not.toHaveBeenCalled();
      expect(ctx.notificationService.notify).toHaveBeenCalledTimes(1);
      expect(ctx.notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'AI image batch ready',
          message:
            '1 extra image file from this batch was saved to the media library, alongside the first.',
        }),
      );
      expect(ctx.jobs.get('job-1')!.extraBatchPending).toBe(false);
    });

    it('falls back to generic recovery for a sibling id with no outstanding plan', async () => {
      const { ctx } = batchPrimary({
        extraArtifactsJson: null,
        extraBatchPending: false,
      });
      const sibling = makeJob({
        id: 'job-1-x0',
        provider: 'ideogram',
        operation: 'image',
        status: 'landing',
        artifactUrl: null,
      });
      ctx.jobs.set(sibling.id, sibling);
      ctx.aiSettings.getStaleLandingJobs.mockResolvedValue([sibling]);

      await expect(ctx.service.reclaimStaleLandingJobs()).resolves.toBe(1);

      expect(ctx.aiSettings.claimMediaJobStatus).toHaveBeenCalledWith(
        'org-1',
        'job-1-x0',
        ['landing'],
        'failed',
      );
      expect(ctx.jobs.get('job-1-x0')!.status).toBe('failed');
      expect(ctx.aiSettings.failMediaJobFromStatuses).not.toHaveBeenCalled();
    });

    it('keeps the plan when the notice fails, and retries it', async () => {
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

    it('bounds replay retries when a finalizing batch sibling row cannot be read', async () => {
      const { ctx } = batchPrimary({
        extraArtifactsJson: JSON.stringify({
          urls: ['https://cdn.test/a.png'],
          total: 1,
          metadata: { mime: 'image/png' },
          finalizing: true,
        }),
      });
      const readJob = ctx.aiSettings.getMediaJobById.getMockImplementation()!;
      ctx.aiSettings.getMediaJobById.mockImplementation(async (orgId: string, id: string) => {
        if (id === 'job-1-x0') throw new Error('connection pool timeout');
        return readJob(orgId, id);
      });

      for (let pass = 0; pass < MAX_EXTRA_ARTIFACT_BATCH_ATTEMPTS; pass++) {
        await expect(ctx.service.resumePendingExtraArtifactBatches()).resolves.toBe(1);
        expect(ctx.notificationService.notify).not.toHaveBeenCalled();
        expect(ctx.jobs.get('job-1')!.extraBatchPending).toBe(true);
      }
      expect(JSON.parse(ctx.jobs.get('job-1')!.extraArtifactsJson!)).toMatchObject({
        attempts: MAX_EXTRA_ARTIFACT_BATCH_ATTEMPTS,
        finalizing: true,
      });

      await expect(ctx.service.resumePendingExtraArtifactBatches()).resolves.toBe(1);
      expect(ctx.notificationService.notify).toHaveBeenCalledTimes(1);
      expect(ctx.notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({
          title: '1 generated image was not saved',
          message: expect.stringContaining('connection pool timeout'),
        }),
      );
      expect(ctx.jobs.get('job-1')!.extraBatchPending).toBe(false);
      expect(ctx.jobs.get('job-1')!.extraArtifactsJson).toBeNull();
    });

    it('reports the full paid batch (cap overflow included) after a resume', async () => {
      const urls = Array.from({ length: 8 }, (_, i) => `https://cdn.test/extra-${i}.png`);
      const { ctx } = batchPrimary({
        extraArtifactsJson: JSON.stringify({
          urls,
          total: 12,
          metadata: { mime: 'image/png' },
        }),
      });

      await expect(ctx.service.resumePendingExtraArtifactBatches()).resolves.toBe(1);

      expect(ctx.aiSettings.createMediaJob).toHaveBeenCalledTimes(8);
      expect(ctx.notificationService.notify).toHaveBeenCalledTimes(2);
      const droppedNotice = ctx.notificationService.notify.mock.calls[1][0];
      expect(droppedNotice.title).toBe('4 generated images were not saved');
      expect(droppedNotice.message).toContain('9 of 13 images from ideogram');
      expect(droppedNotice.message).toContain('the batch exceeded the 8-extra-artifact limit');
      expect(droppedNotice.metadata).toMatchObject({
        attemptedArtifacts: 13,
        savedArtifacts: 9,
        droppedArtifacts: 4,
      });
    });

    it('records a durable plan for direct callers before landing', async () => {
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

      await ctx.service.landExtraArtifacts(primary, ['https://cdn.test/a.png']);

      const planWrite = ctx.aiSettings.updateMediaJob.mock.calls.find(
        ([, id, data]) =>
          id === 'job-9' &&
          (data as { extraArtifactsJson?: string }).extraArtifactsJson,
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
        if (id === 'job-1-x0' && failures-- > 0) {
          throw new Error('connection pool timeout');
        }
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

      // The retry lands the extra and sends the aggregate batch notice.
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
          title: '1 generated image was not saved',
          message: expect.stringContaining('connection pool timeout'),
        }),
      );
      expect(ctx.jobs.get('job-1')!.extraBatchPending).toBe(false);
      expect(ctx.jobs.get('job-1')!.extraArtifactsJson).toBeNull();
    });

    it('resumes pending extra-artifact batches from the polling sweep', async () => {
      const { ctx } = batchPrimary();
      const resumed = vi.spyOn(ctx.service, 'resumePendingExtraArtifactBatches');

      await ctx.service.processPendingJobs();

      expect(resumed).toHaveBeenCalledTimes(1);
      expect(ctx.aiSettings.getPendingExtraArtifactBatches).toHaveBeenCalledWith(20);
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
    it('refuses to overwrite a completed job with failed or reverse its spend', async () => {
      const { service, jobs, aiSettings, budget, notificationService } = makeService();
      jobs.set(
        'job-1',
        makeJob({ status: 'completed', artifactUrl: '/uploads/org-1/artifact.mp4' }),
      );

      await service.failJob(makeJob({ status: 'processing' }), 'late failure');

      expect(jobs.get('job-1')!.status).toBe('completed');
      expect(jobs.get('job-1')!.artifactUrl).toBe('/uploads/org-1/artifact.mp4');
      expect(aiSettings.claimMediaJobStatus).not.toHaveBeenCalled();
      expect(aiSettings.updateMediaJob).not.toHaveBeenCalled();
      expect(budget.creditSpend).not.toHaveBeenCalled();
      expect(notificationService.notify).not.toHaveBeenCalled();
    });

    it('leaves a landing job untouched when the fresh state read fails', async () => {
      const { service, jobs, aiSettings, budget } = makeService();
      jobs.set('job-1', makeJob({ status: 'landing' }));
      aiSettings.getMediaJobById.mockRejectedValueOnce(new Error('database read unavailable'));

      await service.failJob(makeJob({ status: 'landing' }), 'storage failed');

      expect(jobs.get('job-1')!.status).toBe('landing');
      expect(aiSettings.claimMediaJobStatus).not.toHaveBeenCalled();
      expect(aiSettings.updateMediaJob).not.toHaveBeenCalled();
      expect(budget.creditSpend).not.toHaveBeenCalled();
    });

    it('does not fail a job that completes between the fresh read and conditional write', async () => {
      const { service, jobs, aiSettings, budget, notificationService } = makeService();
      const job = makeJob({ status: 'landing' });
      jobs.set('job-1', job);
      aiSettings.claimMediaJobStatus.mockImplementationOnce(async () => {
        job.status = 'completed';
        jobs.set('job-1', job);
        return 0;
      });

      await service.failJob(job, 'storage failed');

      expect(jobs.get('job-1')!.status).toBe('completed');
      expect(budget.creditSpend).not.toHaveBeenCalled();
      expect(notificationService.notify).not.toHaveBeenCalled();
    });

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

    it('sends a persistent in-app notice linking to Files', async () => {
      // The synchronous STT caller may have navigated away before the response,
      // so the stored transcript must not be left as a silent Files row.
      const { service, orgSettings, notificationService } = makeService();
      orgSettings.getConfigForProvider.mockResolvedValue({
        credentials: { apiKey: 'k' },
        storageProviderId: null,
        storageRootFolderId: 'root-1',
        version: 'v1',
      });

      await service.storeTranscript({
        organizationId: 'org-1',
        provider: 'deepgram',
        text: 'hello world',
        userId: 'user-1',
      });

      expect(notificationService.notify).toHaveBeenCalledWith({
        orgId: 'org-1',
        category: 'media',
        title: 'Transcript ready',
        message: 'Your transcript is ready in Files.',
        link: '/files',
        metadata: {
          mediaId: 'media-1',
          path: '/uploads/org-1/artifact.mp4',
          provider: 'deepgram',
          operation: 'stt',
        },
        targetUserIds: ['user-1'],
        inAppTargetUserId: 'user-1',
        channels: { email: false, push: false, inApp: true },
      });
    });

    it('keeps the stored transcript when the notice cannot be sent', async () => {
      const { service, orgSettings, notificationService } = makeService();
      orgSettings.getConfigForProvider.mockResolvedValue({
        credentials: { apiKey: 'k' },
        storageProviderId: null,
        storageRootFolderId: 'root-1',
        version: 'v1',
      });
      notificationService.notify.mockRejectedValue(new Error('notification down'));

      const result = await service.storeTranscript({
        organizationId: 'org-1',
        provider: 'deepgram',
        text: 'hello world',
        userId: 'user-1',
      });

      expect(result.mediaId).toBe('media-1');
    });

    it('does not notify when the transcript could not be stored', async () => {
      const { service, orgSettings, storageAdapter, notificationService } = makeService();
      orgSettings.getConfigForProvider.mockResolvedValue({
        credentials: { apiKey: 'k' },
        storageProviderId: null,
        storageRootFolderId: 'root-1',
        version: 'v1',
      });
      storageAdapter.writeBuffer.mockRejectedValue(new Error('storage down'));

      await expect(
        service.storeTranscript({
          organizationId: 'org-1',
          provider: 'deepgram',
          text: 'hello world',
        }),
      ).rejects.toThrow('storage down');

      expect(notificationService.notify).not.toHaveBeenCalled();
    });
  });

  describe('storeInputArtifact', () => {
    it('stamps the intermediate input as internal so it stays out of the library', async () => {
      const { service, mediaRepository } = makeService();

      const result = await service.storeInputArtifact({
        organizationId: 'org-1',
        buffer: tinyMp4,
        mime: 'video/mp4',
        baseName: 'segment-123',
      });

      expect(mediaRepository.saveGeneratedMedia).toHaveBeenCalledWith('org-1', expect.objectContaining({
        type: 'video',
        name: 'segment-123.mp4',
        metadata: expect.objectContaining({
          provider: 'segment-input',
          source: 'ai-media-input',
          internal: 'segment-input',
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

      expect(aiSettings.getStaleLandingJobs).toHaveBeenCalledTimes(1);
      // Reclaim cutoff is in the past (only rows stuck since before it are inspected).
      const cutoff = aiSettings.getStaleLandingJobs.mock.calls[0][0] as Date;
      expect(cutoff.getTime()).toBeLessThan(Date.now());
    });

    it('finalizes a stale local landing job from the artifact its completion already stored', async () => {
      const { service, aiSettings, mediaRepository, videoThumbnailService, notificationService } =
        makeService();
      const job = makeJob({
        id: 'render-1',
        provider: 'chromium-ffmpeg',
        operation: 'video',
        status: 'landing',
        artifactUrl: null,
      });
      aiSettings.getStaleLandingJobs.mockResolvedValue([job]);
      aiSettings.getPendingMediaJobs.mockResolvedValue([]);
      mediaRepository.findGeneratedMediaByJobId.mockImplementation(
        async (_org: string, _jobId: string, source: string) =>
          source === 'ai-media'
            ? { id: 'media-1', path: '/uploads/org-1/render.mp4', type: 'video', metadata: { source: 'ai-media' } }
            : null,
      );

      const reclaimed = await service.reclaimStaleLandingJobs();

      expect(reclaimed).toBe(1);
      expect(aiSettings.completeMediaJobFromArtifact).toHaveBeenCalledWith(
        'org-1',
        'render-1',
        ['landing'],
        '/uploads/org-1/render.mp4',
      );
      // No re-render, no duplicate File row: the stored artifact is reused.
      expect(mediaRepository.saveGeneratedMedia).not.toHaveBeenCalled();
      // Video without a stored thumbnail → generate one; the user still gets told.
      expect(videoThumbnailService.enqueueGenerate).toHaveBeenCalledWith('org-1', 'media-1');
      expect(notificationService.notify).toHaveBeenCalled();
      // The job never enters the provider-poll/pending path.
      expect(aiSettings.claimMediaJobStatus).not.toHaveBeenCalled();
    });

    it('records exactly one video_export credit for a recovered local render', async () => {
      const { service, aiSettings, mediaRepository, subscriptionService, organizationService } =
        makeService();
      const job = makeJob({
        id: 'render-credit-1',
        provider: 'chromium-ffmpeg',
        operation: 'video',
        status: 'landing',
        artifactUrl: null,
        creditType: 'video_export',
      });
      aiSettings.getStaleLandingJobs.mockResolvedValue([job]);
      aiSettings.getPendingMediaJobs.mockResolvedValue([]);
      mediaRepository.findGeneratedMediaByJobId.mockImplementation(
        async (_org: string, _jobId: string, source: string) =>
          source === 'ai-media'
            ? {
                id: 'media-1',
                path: '/uploads/org-1/render.mp4',
                type: 'video',
                metadata: { source: 'ai-media' },
              }
            : null,
      );

      const reclaimed = await service.reclaimStaleLandingJobs();

      expect(reclaimed).toBe(1);
      expect(organizationService.getOrgById).toHaveBeenCalledWith('org-1');
      expect(subscriptionService.recordCredit).toHaveBeenCalledTimes(1);
      expect(subscriptionService.recordCredit).toHaveBeenCalledWith(
        { id: 'org-1' },
        'video_export',
        'render-credit-1',
      );
      expect(aiSettings.clearMediaJobCreditDue).toHaveBeenCalledWith('org-1', 'render-credit-1');
    });

    it('does not charge again when another sweeper already completed the recovery', async () => {
      const { service, aiSettings, mediaRepository, subscriptionService } = makeService();
      const job = makeJob({
        id: 'render-credit-2',
        provider: 'chromium-ffmpeg',
        operation: 'video',
        status: 'landing',
        artifactUrl: null,
        creditType: 'video_export',
      });
      aiSettings.getStaleLandingJobs.mockResolvedValue([job]);
      aiSettings.getPendingMediaJobs.mockResolvedValue([]);
      mediaRepository.findGeneratedMediaByJobId.mockResolvedValue({
        id: 'media-1',
        path: '/uploads/org-1/render.mp4',
        type: 'video',
        metadata: { source: 'ai-media' },
      });
      // Only the sweeper whose compare-and-set updated the row may charge.
      aiSettings.completeMediaJobFromArtifact
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(0);

      expect(await service.reclaimStaleLandingJobs()).toBe(1);
      expect(await service.reclaimStaleLandingJobs()).toBe(0);
      expect(subscriptionService.recordCredit).toHaveBeenCalledTimes(1);
    });

    it('charges a recovered merge render but not a NO_CREDIT preview', async () => {
      const { service, aiSettings, mediaRepository, subscriptionService } = makeService();
      const merge = makeJob({
        id: 'merge-credit-1',
        provider: 'replicate',
        model: 'local/ffmpeg-merge',
        operation: 'video',
        status: 'landing',
        artifactUrl: null,
        creditType: null,
      });
      const preview = makeJob({
        id: 'preview-credit-1',
        provider: 'chromium-ffmpeg',
        operation: 'video',
        status: 'landing',
        artifactUrl: null,
        creditType: 'none',
      });
      aiSettings.getStaleLandingJobs.mockResolvedValue([merge, preview]);
      aiSettings.getPendingMediaJobs.mockResolvedValue([]);
      mediaRepository.findGeneratedMediaByJobId.mockImplementation(
        async (_org: string, jobId: string, source: string) =>
          source === 'ai-media'
            ? {
                id: `media-${jobId}`,
                path: `/uploads/org-1/${jobId}.mp4`,
                type: 'video',
                metadata: { source: 'ai-media' },
              }
            : null,
      );

      expect(await service.reclaimStaleLandingJobs()).toBe(2);
      expect(subscriptionService.recordCredit).toHaveBeenCalledTimes(1);
      expect(subscriptionService.recordCredit).toHaveBeenCalledWith(
        { id: 'org-1' },
        'video_export',
        'merge-credit-1',
      );
    });

    it('does not charge a recovered provider job', async () => {
      const { service, aiSettings, mediaRepository, subscriptionService } = makeService();
      const job = makeJob({
        id: 'poll-credit-1',
        provider: 'luma',
        operation: 'video',
        status: 'landing',
        artifactUrl: null,
      });
      aiSettings.getStaleLandingJobs.mockResolvedValue([job]);
      aiSettings.getPendingMediaJobs.mockResolvedValue([]);
      mediaRepository.findGeneratedMediaByJobId.mockResolvedValue({
        id: 'media-1',
        path: '/uploads/org-1/luma.mp4',
        type: 'video',
        metadata: { source: 'ai-media' },
      });

      expect(await service.reclaimStaleLandingJobs()).toBe(1);
      expect(subscriptionService.recordCredit).not.toHaveBeenCalled();
    });

    it('resumes a stale local landing job with no stored artifact as pending, not processing', async () => {
      const { service, aiSettings, mediaRepository, jobs } = makeService();
      const job = makeJob({
        id: 'render-2',
        provider: 'chromium-ffmpeg',
        operation: 'video',
        status: 'landing',
        artifactUrl: null,
      });
      jobs.set(job.id, job);
      aiSettings.getStaleLandingJobs.mockResolvedValue([job]);
      aiSettings.getPendingMediaJobs.mockResolvedValue([]);
      mediaRepository.findGeneratedMediaByJobId.mockResolvedValue(null);

      const reclaimed = await service.reclaimStaleLandingJobs();

      expect(reclaimed).toBe(1);
      // pending lets processRenderJob re-render from the surviving Redis payload.
      expect(aiSettings.claimMediaJobStatus).toHaveBeenCalledWith(
        'org-1',
        'render-2',
        ['landing'],
        'pending',
      );
      expect(aiSettings.completeMediaJobFromArtifact).not.toHaveBeenCalled();
    });

    it('returns a stale provider landing job to processing for the poller', async () => {
      const { service, aiSettings, mediaRepository, jobs } = makeService();
      const job = makeJob({ id: 'poll-1', provider: 'luma', status: 'landing' });
      jobs.set(job.id, job);
      aiSettings.getStaleLandingJobs.mockResolvedValue([job]);
      aiSettings.getPendingMediaJobs.mockResolvedValue([]);
      mediaRepository.findGeneratedMediaByJobId.mockResolvedValue(null);

      const reclaimed = await service.reclaimStaleLandingJobs();

      expect(reclaimed).toBe(1);
      expect(aiSettings.claimMediaJobStatus).toHaveBeenCalledWith(
        'org-1',
        'poll-1',
        ['landing'],
        'processing',
      );
    });

    it('fails a stale merge landing job with no artifact instead of resetting it to pending', async () => {
      const { service, aiSettings, mediaRepository, notificationService } = makeService();
      const job = makeJob({
        id: 'merge-1',
        provider: 'replicate',
        model: 'local/ffmpeg-merge',
        operation: 'video',
        status: 'landing',
        artifactUrl: null,
      });
      aiSettings.getStaleLandingJobs.mockResolvedValue([job]);
      aiSettings.getPendingMediaJobs.mockResolvedValue([]);
      mediaRepository.findGeneratedMediaByJobId.mockResolvedValue(null);

      const reclaimed = await service.reclaimStaleLandingJobs();

      expect(reclaimed).toBe(1);
      // The merge payload was consumed by GETDEL at claim time — a pending reset
      // cannot re-render it, so fail it atomically with an actionable message.
      expect(aiSettings.failMediaJobFromStatuses).toHaveBeenCalledWith(
        'org-1',
        'merge-1',
        ['landing'],
        expect.stringContaining('interrupted while saving'),
      );
      expect(aiSettings.claimMediaJobStatus).not.toHaveBeenCalled();
      expect(notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'AI video failed' }),
      );
    });

    it('leaves a stale merge landing job in landing when the artifact lookup throws', async () => {
      const { service, aiSettings, mediaRepository, notificationService } = makeService();
      const job = makeJob({
        id: 'merge-lookup-1',
        provider: 'replicate',
        model: 'local/ffmpeg-merge',
        operation: 'video',
        status: 'landing',
        artifactUrl: null,
      });
      aiSettings.getStaleLandingJobs.mockResolvedValue([job]);
      aiSettings.getPendingMediaJobs.mockResolvedValue([]);
      // A failed lookup is not proof the saved output is gone: retry on the next sweep
      // instead of failing a merge whose File may already exist.
      mediaRepository.findGeneratedMediaByJobId.mockRejectedValue(new Error('db unavailable'));

      const reclaimed = await service.reclaimStaleLandingJobs();

      expect(reclaimed).toBe(0);
      expect(aiSettings.failMediaJobFromStatuses).not.toHaveBeenCalled();
      expect(aiSettings.claimMediaJobStatus).not.toHaveBeenCalled();
      expect(aiSettings.completeMediaJobFromArtifact).not.toHaveBeenCalled();
      expect(notificationService.notify).not.toHaveBeenCalled();
    });

    it('fails a stale buffer job with no stored artifact and no provider reference promptly', async () => {
      const { service, aiSettings, mediaRepository, jobs, notificationService } = makeService();
      const job = makeJob({
        id: 'slide-1',
        provider: 'replicate',
        operation: 'slide',
        status: 'landing',
        artifactUrl: null,
      });
      jobs.set(job.id, job);
      aiSettings.getStaleLandingJobs.mockResolvedValue([job]);
      aiSettings.getPendingMediaJobs.mockResolvedValue([]);
      mediaRepository.findGeneratedMediaByJobId.mockResolvedValue(null);

      const reclaimed = await service.reclaimStaleLandingJobs();

      expect(reclaimed).toBe(1);
      // No poll path exists (artifactUrl is null), so parking it in processing would
      // strand it until the 24h timeout with a misleading provider error.
      expect(aiSettings.claimMediaJobStatus).toHaveBeenCalledWith(
        'org-1',
        'slide-1',
        ['landing'],
        'failed',
      );
      expect(jobs.get('slide-1')!.status).toBe('failed');
      expect(jobs.get('slide-1')!.error).toContain('lost before it could be saved');
      expect(notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({ metadata: expect.objectContaining({ mediaJobId: 'slide-1' }) }),
      );
    });

    it('keeps a stale buffer job in landing when the artifact lookup fails', async () => {
      const { service, aiSettings, mediaRepository, jobs, notificationService } = makeService();
      const job = makeJob({
        id: 'slide-2',
        provider: 'replicate',
        operation: 'slide',
        status: 'landing',
        artifactUrl: null,
      });
      jobs.set(job.id, job);
      aiSettings.getStaleLandingJobs.mockResolvedValue([job]);
      aiSettings.getPendingMediaJobs.mockResolvedValue([]);
      mediaRepository.findGeneratedMediaByJobId.mockRejectedValue(new Error('db unavailable'));

      const reclaimed = await service.reclaimStaleLandingJobs();

      // A failed lookup is not proof the output is gone; the row must stay in landing
      // so the next sweep retries it instead of failing a job whose File may exist.
      expect(reclaimed).toBe(0);
      expect(aiSettings.claimMediaJobStatus).not.toHaveBeenCalled();
      expect(jobs.get('slide-2')!.status).toBe('landing');
      expect(notificationService.notify).not.toHaveBeenCalled();
    });

    it('keeps the chosen poster on a recovered Designer export', async () => {
      const { service, aiSettings, mediaRepository, videoThumbnailService, notificationService } =
        makeService();
      const job = makeJob({
        id: 'render-4',
        provider: 'chromium-ffmpeg',
        operation: 'video',
        status: 'landing',
        artifactUrl: null,
      });
      aiSettings.getStaleLandingJobs.mockResolvedValue([job]);
      aiSettings.getPendingMediaJobs.mockResolvedValue([]);
      mediaRepository.findGeneratedMediaByJobId.mockImplementation(
        async (_org: string, _jobId: string, source: string) => {
          if (source === 'ai-media') {
            return {
              id: 'media-1',
              path: '/uploads/org-1/render.mp4',
              type: 'video',
              metadata: {
                source: 'ai-media',
                posterCustomPath: '/uploads/org-1/custom.jpg',
                posterTimestamp: 1250,
              },
            };
          }
          if (source === 'ai-media-thumbnail') {
            return {
              id: 'thumb-1',
              path: '/uploads/org-1/generated-frame.jpg',
              type: 'image',
              metadata: { source: 'ai-media-thumbnail' },
            };
          }
          return null;
        },
      );

      const reclaimed = await service.reclaimStaleLandingJobs();

      expect(reclaimed).toBe(1);
      expect(mediaRepository.saveRenderedVideoPoster).toHaveBeenCalledWith('org-1', {
        id: 'media-1',
        generatedPosterUrl: '/uploads/org-1/generated-frame.jpg',
        thumbnail: '/uploads/org-1/custom.jpg',
        thumbnailTimestamp: 1250,
        alt: '',
      });
      expect(mediaRepository.saveMediaInformation).not.toHaveBeenCalled();
      expect(videoThumbnailService.enqueueGenerate).not.toHaveBeenCalled();
      expect(notificationService.notify).toHaveBeenCalled();
    });

    it('preserves a custom poster even when the generated thumbnail was never written', async () => {
      const { service, aiSettings, mediaRepository, videoThumbnailService } = makeService();
      const job = makeJob({
        id: 'render-5',
        provider: 'chromium-ffmpeg',
        operation: 'video',
        status: 'landing',
        artifactUrl: null,
      });
      aiSettings.getStaleLandingJobs.mockResolvedValue([job]);
      aiSettings.getPendingMediaJobs.mockResolvedValue([]);
      mediaRepository.findGeneratedMediaByJobId.mockImplementation(
        async (_org: string, _jobId: string, source: string) =>
          source === 'ai-media'
            ? {
                id: 'media-1',
                path: '/uploads/org-1/render.mp4',
                type: 'video',
                metadata: {
                  source: 'ai-media',
                  posterCustomPath: '/uploads/org-1/custom.jpg',
                  posterTimestamp: 900,
                },
              }
            : null,
      );

      const reclaimed = await service.reclaimStaleLandingJobs();

      expect(reclaimed).toBe(1);
      expect(mediaRepository.saveMediaInformation).toHaveBeenCalledWith('org-1', {
        id: 'media-1',
        thumbnail: '/uploads/org-1/custom.jpg',
        alt: '',
        thumbnailTimestamp: 900,
      });
      expect(videoThumbnailService.enqueueGenerate).not.toHaveBeenCalled();
    });

    it('leaves a row another sweeper already resumed untouched', async () => {
      const { service, aiSettings, mediaRepository, jobs } = makeService();
      const job = makeJob({ id: 'render-3', provider: 'chromium-ffmpeg', status: 'landing' });
      jobs.set(job.id, job);
      aiSettings.getStaleLandingJobs.mockResolvedValue([job]);
      aiSettings.getPendingMediaJobs.mockResolvedValue([]);
      mediaRepository.findGeneratedMediaByJobId.mockResolvedValue(null);
      aiSettings.claimMediaJobStatus.mockResolvedValueOnce(0);

      const reclaimed = await service.reclaimStaleLandingJobs();

      expect(reclaimed).toBe(0);
    });
  });

  describe('completeJob storage-quota propagation', () => {
    it('rethrows the 402 for the sync studio path and marks the job failed', async () => {
      const { service, jobs, mediaRepository } = makeService();
      const job = makeJob({ operation: 'image' });
      jobs.set(job.id, job);
      const quota = new HttpException(
        'Hosted storage limit reached. Buy a storage add-on or upgrade your plan.',
        402
      );
      mediaRepository.saveGeneratedMedia.mockRejectedValueOnce(quota);

      await expect(
        service.completeJob(
          job,
          `data:image/png;base64,${tinyJpeg.toString('base64')}`,
          undefined,
          null,
          { rethrowStorageQuota: true }
        )
      ).rejects.toBe(quota);

      expect(jobs.get('job-1')!.status).toBe('failed');
      expect(jobs.get('job-1')!.error).toContain('Hosted storage limit reached');
    });

    it('keeps the boolean contract for async callers that do not opt in', async () => {
      const { service, jobs, mediaRepository } = makeService();
      const job = makeJob({ operation: 'image' });
      jobs.set(job.id, job);
      mediaRepository.saveGeneratedMedia.mockRejectedValueOnce(
        new HttpException('Hosted storage limit reached.', 402)
      );

      const ok = await service.completeJob(
        job,
        `data:image/png;base64,${tinyJpeg.toString('base64')}`,
        undefined,
        null
      );

      expect(ok).toBe(false);
      expect(jobs.get('job-1')!.status).toBe('failed');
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

      expect(ok).toBe('completed');
      expect(jobs.get('job-1')!.status).toBe('completed');
      expect(jobs.get('job-1')!.artifactUrl).toBe('/uploads/org-1/artifact.mp4');
      expect(mediaRepository.saveGeneratedMedia).toHaveBeenCalledWith(
        'org-1',
        expect.objectContaining({
          type: 'video',
          metadata: expect.objectContaining({ model: 'test', source: 'ai-media' }),
        }),
      );
      expect(notificationService.notify).toHaveBeenCalled();
    });

    it('keeps the artifact when the completion write committed before it threw', async () => {
      const { service, job, jobs, aiSettings, mediaRepository, storageAdapter, notificationService } = bufferCtx();
      // The update commits, then the connection drops before the reply arrives.
      const applyUpdate = aiSettings.updateMediaJob.getMockImplementation()!;
      aiSettings.updateMediaJob.mockImplementationOnce(
        async (...args: Parameters<typeof applyUpdate>) => {
          await applyUpdate(...args);
          throw new Error('connection dropped after commit');
        },
      );

      const ok = await service.completeJobWithBuffer(job, Buffer.from('vid'), 'video/mp4');

      expect(ok).toBe('completed');
      expect(jobs.get('job-1')!.status).toBe('completed');
      expect(jobs.get('job-1')!.artifactUrl).toBe('/uploads/org-1/artifact.mp4');
      expect(jobs.get('job-1')!.error).toBeNull();
      expect(mediaRepository.saveGeneratedMedia).toHaveBeenCalledTimes(1);
      // The completed row owns the artifact: it must not be discarded before
      // the completion-landed check runs.
      expect(mediaRepository.deleteFile).not.toHaveBeenCalled();
      expect(storageAdapter.removeFile).not.toHaveBeenCalled();
      expect(notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({ title: expect.stringContaining('ready') }),
      );
    });

    it('preserves explicit caller provenance', async () => {
      const { service, job, mediaRepository } = bufferCtx();

      const ok = await service.completeJobWithBuffer(
        job,
        Buffer.from('vid'),
        'video/mp4',
        { provider: 'chromium-ffmpeg', source: 'designer' },
      );

      expect(ok).toBe('completed');
      expect(mediaRepository.saveGeneratedMedia).toHaveBeenCalledWith(
        'org-1',
        expect.objectContaining({
          metadata: expect.objectContaining({
            provider: 'chromium-ffmpeg',
            source: 'designer',
          }),
        }),
      );
    });

    it('is idempotent: reports the job was already completed without re-writing', async () => {
      const { service, job, jobs, mediaRepository, notificationService } = bufferCtx();
      jobs.set('job-1', { ...job, status: 'completed', artifactUrl: '/uploads/org-1/done.mp4' });

      const ok = await service.completeJobWithBuffer(job, Buffer.from('vid'), 'video/mp4');

      expect(ok).toBe('lost');
      expect(mediaRepository.saveGeneratedMedia).not.toHaveBeenCalled();
      expect(notificationService.notify).not.toHaveBeenCalled();
    });

    it('KAN-2579: reverses the charge when a paid STT transcript cannot be stored', async () => {
      const { service, job, jobs, storageService, budget, storageAdapter, mediaRepository } =
        bufferCtx({ operation: 'stt' });
      storageService.assertWithinQuota.mockRejectedValue(
        new HttpException('Hosted storage limit reached.', 402),
      );

      const ok = await service.completeJobWithBuffer(
        job,
        Buffer.from('hello world', 'utf-8'),
        'text/plain',
        { provider: 'replicate', source: 'stt', mime: 'text/plain' },
        undefined,
        job.folderId,
      );

      expect(ok).toBe('failed');
      expect(jobs.get('job-1')!.status).toBe('failed');
      expect(jobs.get('job-1')!.error).toContain('Hosted storage limit reached.');
      expect(storageAdapter.writeBuffer).not.toHaveBeenCalled();
      expect(mediaRepository.saveGeneratedMedia).not.toHaveBeenCalled();
      expect(budget.creditSpend).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: 'org-1',
          chargeId: 'media-charge-job-1',
          idempotencyKey: 'media-refund-job-1',
        }),
      );
    });

    it('fails the job and reports failure when storage throws', async () => {
      const { service, job, jobs, mediaRepository } = bufferCtx();
      mediaRepository.saveGeneratedMedia.mockRejectedValue(new Error('disk full'));

      const ok = await service.completeJobWithBuffer(job, Buffer.from('vid'), 'video/mp4');

      expect(ok).toBe('failed');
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
      await expect(completing).resolves.toBe('completed');
      expect(jobs.get('job-1')!.status).toBe('completed');
      expect(mediaRepository.saveRenderedVideoPoster).toHaveBeenCalledWith('org-1', {
        id: 'media-1',
        generatedPosterUrl: '/uploads/org-1/artifact.mp4',
        thumbnail: '/uploads/org-1/custom.jpg',
        thumbnailTimestamp: 1250,
        alt: '',
      });
      // The poster choice is persisted on the artifact so crash recovery can
      // re-apply it even if the process dies before saveRenderedVideoPoster.
      expect(mediaRepository.saveGeneratedMedia).toHaveBeenCalledWith(
        'org-1',
        expect.objectContaining({
          metadata: expect.objectContaining({
            posterCustomPath: '/uploads/org-1/custom.jpg',
            posterTimestamp: 1250,
          }),
        }),
      );
      expect(notificationService.notify).toHaveBeenCalled();
    });

    it('does not expose a successful job when poster finalization fails', async () => {
      const { service, job, jobs, mediaRepository } = bufferCtx();
      mediaRepository.saveGeneratedMedia
        .mockResolvedValueOnce({ id: 'media-1', path: '/uploads/org-1/artifact.mp4' })
        .mockResolvedValueOnce({ id: 'media-2', path: '/uploads/org-1/thumb.jpg' });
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

      expect(ok).toBe('failed');
      expect(jobs.get('job-1')!.status).toBe('failed');
      expect(jobs.get('job-1')!.error).toContain('poster write failed');
      // Both File rows written by this attempt (artifact + thumbnail) are
      // removed, thumbnail first, so the failed job owns no library media.
      expect(mediaRepository.deleteFile).toHaveBeenCalledTimes(2);
      expect(mediaRepository.deleteFile).toHaveBeenNthCalledWith(1, 'org-1', 'media-2');
      expect(mediaRepository.deleteFile).toHaveBeenNthCalledWith(2, 'org-1', 'media-1');
    });

    it('removes the stored object when the File row cannot be persisted', async () => {
      const { service, job, jobs, mediaRepository, storageAdapter } = bufferCtx();
      mediaRepository.saveGeneratedMedia.mockRejectedValue(new Error('quota exceeded'));

      const ok = await service.completeJobWithBuffer(job, Buffer.from('vid'), 'video/mp4');

      expect(ok).toBe('failed');
      expect(jobs.get('job-1')!.status).toBe('failed');
      expect(jobs.get('job-1')!.error).toContain('quota exceeded');
      expect(storageAdapter.removeFile).toHaveBeenCalledWith('/uploads/org-1/artifact.mp4');
      expect(mediaRepository.deleteFile).not.toHaveBeenCalled();
    });

    it('removes the main artifact when thumbnail storage fails', async () => {
      const { service, job, jobs, mediaRepository, storageAdapter } = bufferCtx();
      mediaRepository.saveGeneratedMedia
        .mockResolvedValueOnce({ id: 'media-1', path: '/uploads/org-1/artifact.mp4' })
        .mockRejectedValueOnce(new Error('thumbnail disk full'));

      const ok = await service.completeJobWithBuffer(
        job,
        Buffer.from('vid'),
        'video/mp4',
        undefined,
        tinyJpeg,
      );

      expect(ok).toBe('failed');
      expect(jobs.get('job-1')!.status).toBe('failed');
      expect(jobs.get('job-1')!.error).toContain('thumbnail disk full');
      expect(mediaRepository.deleteFile).toHaveBeenCalledTimes(1);
      expect(mediaRepository.deleteFile).toHaveBeenCalledWith('org-1', 'media-1');
      // The thumbnail object itself was never persisted as a File row, so the
      // write-failure compensation removes it from storage directly.
      expect(storageAdapter.removeFile).toHaveBeenCalledWith('/uploads/org-1/artifact.mp4');
    });

    it('still reaches the failed state when cleanup itself fails', async () => {
      const { service, job, jobs, mediaRepository } = bufferCtx();
      mediaRepository.saveRenderedVideoPoster.mockRejectedValue(new Error('poster write failed'));
      mediaRepository.deleteFile.mockRejectedValue(new Error('cleanup failed'));

      const ok = await service.completeJobWithBuffer(
        job,
        Buffer.from('vid'),
        'video/mp4',
        undefined,
        tinyJpeg,
        undefined,
        { poster: { customPath: '/uploads/org-1/custom.jpg', timestamp: 1250 } },
      );

      expect(ok).toBe('failed');
      expect(jobs.get('job-1')!.status).toBe('failed');
      expect(jobs.get('job-1')!.error).toContain('poster write failed');
      // Both File rows written by this attempt (artifact + thumbnail) are
      // removed, thumbnail first, so the failed job owns no library media.
      expect(mediaRepository.deleteFile).toHaveBeenCalledTimes(2);
      expect(mediaRepository.deleteFile).toHaveBeenNthCalledWith(1, 'org-1', 'media-2');
      expect(mediaRepository.deleteFile).toHaveBeenNthCalledWith(2, 'org-1', 'media-1');
    });

    it('delivers the ready notice when the first confirmation read fails and the fallback sees the completed row', async () => {
      const { service, job, jobs, aiSettings, mediaRepository, storageAdapter, storedFiles, notificationService } = bufferCtx();
      const applyComplete = aiSettings.completeMediaJobFromArtifact.getMockImplementation()!;
      aiSettings.completeMediaJobFromArtifact.mockImplementationOnce(
        async (...args: Parameters<typeof applyComplete>) => {
          await applyComplete(...args);
          throw new Error('connection dropped after commit');
        },
      );
      const readJob = aiSettings.getMediaJobById.getMockImplementation()!;
      let reads = 0;
      aiSettings.getMediaJobById.mockImplementation(async (orgId: string, id: string) => {
        reads++;
        if (reads === 2) throw new Error('database read unavailable');
        return readJob(orgId, id);
      });

      const result = await service.completeJobWithBuffer(job, Buffer.from('vid'), 'video/mp4');

      expect(result).toBe('completed');
      expect(jobs.get('job-1')!.status).toBe('completed');
      expect(jobs.get('job-1')!.artifactUrl).toBe('/uploads/org-1/artifact.mp4');
      expect(mediaRepository.deleteFile).not.toHaveBeenCalled();
      expect(storageAdapter.removeFile).not.toHaveBeenCalled();
      expect(storedFiles.size).toBe(1);
      expect(notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({ title: expect.stringContaining('ready') }),
      );
    });

    it('delivers the ready notice when both buffer confirmation reads fail after a committed completion', async () => {
      const { service, job, jobs, aiSettings, mediaRepository, storageAdapter, storedFiles, notificationService } = bufferCtx();
      const applyComplete = aiSettings.completeMediaJobFromArtifact.getMockImplementation()!;
      aiSettings.completeMediaJobFromArtifact.mockImplementationOnce(
        async (...args: Parameters<typeof applyComplete>) => {
          await applyComplete(...args);
          throw new Error('connection dropped after commit');
        },
      );
      const readJob = aiSettings.getMediaJobById.getMockImplementation()!;
      let reads = 0;
      aiSettings.getMediaJobById.mockImplementation(async (orgId: string, id: string) => {
        reads++;
        if (reads >= 2) throw new Error('database read unavailable');
        return readJob(orgId, id);
      });

      const result = await service.completeJobWithBuffer(job, Buffer.from('vid'), 'video/mp4');

      expect(result).toBe('completed');
      expect(jobs.get('job-1')!.status).toBe('completed');
      expect(jobs.get('job-1')!.artifactUrl).toBe('/uploads/org-1/artifact.mp4');
      expect(mediaRepository.deleteFile).not.toHaveBeenCalled();
      expect(storageAdapter.removeFile).not.toHaveBeenCalled();
      expect(storedFiles.size).toBe(1);
      expect(notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({ title: expect.stringContaining('ready') }),
      );
    });

    it('delivers the buffer ready notice when reads fail and the recovery finalize write also fails', async () => {
      const { service, job, jobs, aiSettings, mediaRepository, storageAdapter, storedFiles, notificationService } = bufferCtx();
      const applyComplete = aiSettings.completeMediaJobFromArtifact.getMockImplementation()!;
      let calls = 0;
      aiSettings.completeMediaJobFromArtifact.mockImplementation(
        async (...args: Parameters<typeof applyComplete>) => {
          calls++;
          if (calls === 1) {
            await applyComplete(...args);
            throw new Error('connection dropped after commit');
          }
          throw new Error('database write unavailable');
        },
      );
      const readJob = aiSettings.getMediaJobById.getMockImplementation()!;
      let reads = 0;
      aiSettings.getMediaJobById.mockImplementation(async (orgId: string, id: string) => {
        reads++;
        if (reads >= 2) throw new Error('database read unavailable');
        return readJob(orgId, id);
      });

      const result = await service.completeJobWithBuffer(job, Buffer.from('vid'), 'video/mp4');

      expect(result).toBe('completed');
      expect(jobs.get('job-1')!.status).toBe('completed');
      expect(jobs.get('job-1')!.artifactUrl).toBe('/uploads/org-1/artifact.mp4');
      expect(mediaRepository.deleteFile).not.toHaveBeenCalled();
      expect(storageAdapter.removeFile).not.toHaveBeenCalled();
      expect(storedFiles.size).toBe(1);
      expect(notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({ title: expect.stringContaining('ready') }),
      );
    });

    it('does not notify when the stale-landing sweep wins the terminal compare-and-set', async () => {
      const { service, job, jobs, aiSettings, notificationService } = bufferCtx();
      // The sweep recovers the just-written artifact and flips landing → completed
      // while this live run is finishing its poster/thumbnail work.
      aiSettings.completeMediaJobFromArtifact.mockImplementation(async () => {
        const current = jobs.get('job-1')!;
        current.status = 'completed';
        current.artifactUrl = '/uploads/org-1/recovered.mp4';
        jobs.set('job-1', current);
        return 0;
      });

      const result = await service.completeJobWithBuffer(
        job,
        Buffer.from('vid'),
        'video/mp4',
      );

      expect(result).toBe('lost');
      expect(jobs.get('job-1')!.status).toBe('completed');
      // The sweep owns the success notification (and its recovery charge).
      expect(notificationService.notify).not.toHaveBeenCalled();
    });

    it.each(['pending', 'processing', 'failed'])(
      'still completes when the sweep moved a slow upload out of landing to %s',
      async (sweptStatus) => {
        const { service, job, jobs, mediaRepository, notificationService } = bufferCtx();
        // A main upload that outlives the stale window: the sweep sees no artifact
        // and moves the row out of `landing` before the live run reaches its terminal
        // write. The live run must still land the finished artifact from that state.
        mediaRepository.saveGeneratedMedia.mockImplementationOnce(async () => {
          const current = jobs.get('job-1')!;
          current.status = sweptStatus as AIMediaJob['status'];
          jobs.set('job-1', current);
          return { id: 'media-1', path: '/uploads/org-1/artifact.mp4' };
        });

        const result = await service.completeJobWithBuffer(
          job,
          Buffer.from('vid'),
          'video/mp4',
        );

        expect(result).toBe('completed');
        expect(jobs.get('job-1')!.status).toBe('completed');
        expect(notificationService.notify).toHaveBeenCalledTimes(1);
      },
    );

    it('two concurrent completions produce exactly one file row and one notification', async () => {
      const { service, job, mediaRepository, notificationService } = bufferCtx();

      const [a, b] = await Promise.all([
        service.completeJobWithBuffer(job, Buffer.from('vid'), 'video/mp4'),
        service.completeJobWithBuffer(job, Buffer.from('vid'), 'video/mp4'),
      ]);

      // Exactly one worker wins the atomic claim and completes; the loser observes
      // the job in `landing` mid-completion and reports `lost`. A later retry sees
      // `completed` and also reports `lost` idempotently.
      expect([a, b].filter((r) => r === 'completed')).toHaveLength(1);
      expect([a, b].filter((r) => r === 'lost')).toHaveLength(1);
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

// KAN-1696: the save-time hosted-quota check must not run AFTER the artifact has
// already been written to the tenant bucket. A near-cap org refuses the save but
// used to keep an unreferenced (paid) object in storage forever.
describe('MediaJobLifecycleService artifact quota refusal (KAN-1696)', () => {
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

  function completedVideoJob() {
    const ctx = makeService();
    ctx.jobs.set('job-1', makeJob());
    ctx.pollJob.mockResolvedValue({
      status: 'completed',
      artifactUrl: 'https://provider.example.com/out.mp4',
      metadata: {},
    });
    mockSafeFetch.mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-type': 'video/mp4', 'content-length': '4' }),
      arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
    });
    return ctx;
  }

  const quotaRefusal = () =>
    new HttpException(
      'Hosted storage limit reached. Buy a storage add-on or upgrade your plan.',
      402,
    );

  it('refuses before writing when the hosted quota is already exhausted', async () => {
    const { service, jobs, redis, storageService, storageAdapter, mediaRepository } =
      completedVideoJob();
    storageService.assertWithinQuota.mockRejectedValue(quotaRefusal());

    // KAN-1241's retry contract defers a storage refusal while the artifact retry
    // budget remains, without writing any bytes.
    expect(await service.processJob('job-1')).toBe('pending');
    expect(storageService.assertWithinQuota).toHaveBeenCalledWith('org-1', 4, null);
    expect(storageAdapter.writeBuffer).not.toHaveBeenCalled();
    expect(mediaRepository.saveGeneratedMedia).not.toHaveBeenCalled();

    // Once the retry budget is spent, the job fails with the original refusal.
    redis.client.incr.mockResolvedValue(6);
    expect(await service.processJob('job-1')).toBe('failed');

    // No paid bytes land in the bucket at all.
    expect(storageAdapter.writeBuffer).not.toHaveBeenCalled();
    expect(mediaRepository.saveGeneratedMedia).not.toHaveBeenCalled();
    expect(jobs.get('job-1')!.status).toBe('failed');
    expect(jobs.get('job-1')!.error).toContain('storage limit');
  });

  it('deletes the just-written object when the save is refused after the write', async () => {
    // Headroom can be consumed between the pre-write gate and the save (another
    // job in the same org) — the post-write refusal must clean up after itself.
    const { service, jobs, redis, storageAdapter, mediaRepository } = completedVideoJob();
    mediaRepository.saveGeneratedMedia.mockRejectedValue(quotaRefusal());
    redis.client.incr.mockResolvedValue(6);

    expect(await service.processJob('job-1')).toBe('failed');

    expect(storageAdapter.writeBuffer).toHaveBeenCalled();
    expect(storageAdapter.removeFile).toHaveBeenCalledWith('/uploads/org-1/artifact.mp4');
    expect(jobs.get('job-1')!.status).toBe('failed');
    expect(jobs.get('job-1')!.error).toContain('storage limit');
  });

  it('surfaces the original refusal when orphan cleanup also fails', async () => {
    const { service, jobs, redis, storageAdapter, mediaRepository } = completedVideoJob();
    mediaRepository.saveGeneratedMedia.mockRejectedValue(quotaRefusal());
    storageAdapter.removeFile.mockRejectedValue(new Error('bucket unavailable'));
    redis.client.incr.mockResolvedValue(6);

    expect(await service.processJob('job-1')).toBe('failed');

    // The cleanup failure is warn-only: the job failure and its message survive.
    expect(jobs.get('job-1')!.status).toBe('failed');
    expect(jobs.get('job-1')!.error).toContain('storage limit');
  });
});

describe('MediaJobLifecycleService — storage provenance (KAN-1171)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSafeFetch.mockReset();
    process.env.JWT_SECRET = 'test-secret';
    process.env.NEXT_PUBLIC_BACKEND_URL = 'https://api.example.com';
  });

  function completedJob(ctx: ReturnType<typeof makeService>) {
    ctx.jobs.set('job-1', makeJob());
    ctx.orgSettings.getConfigForProvider.mockResolvedValue({
      credentials: { apiKey: 'luma-key' },
      storageProviderId: 'r2-1',
      storageRootFolderId: 'root-1',
      version: 'v1',
    });
    ctx.pollJob.mockResolvedValue({
      status: 'completed',
      artifactUrl: 'https://provider.example.com/out.mp4',
      metadata: {},
    });
    mockSafeFetch.mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-type': 'video/mp4', 'content-length': '4' }),
      arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
    });
  }

  it('writes to the provider backend and stamps it on the File row', async () => {
    const ctx = makeService();
    completedJob(ctx);
    ctx.mediaRepository.resolveFolderOnStorage.mockResolvedValue(undefined);

    expect(await ctx.service.processJob('job-1')).toBe('completed');

    expect(ctx.mediaRepository.resolveFolderOnStorage).toHaveBeenCalledWith(
      'org-1',
      undefined,
      'r2-1'
    );
    expect(ctx.mediaRepository.saveGeneratedMedia).toHaveBeenCalledWith(
      'org-1',
      expect.objectContaining({ folderId: 'folder-video-1', storageProviderId: 'r2-1' })
    );
  });

  it('honours a client folder that resolves to the same backend', async () => {
    const ctx = makeService();
    completedJob(ctx);
    ctx.jobs.set('job-1', makeJob({ folderId: 'client-folder' } as never));
    ctx.mediaRepository.resolveFolderOnStorage.mockResolvedValue('client-folder');

    expect(await ctx.service.processJob('job-1')).toBe('completed');

    expect(ctx.mediaRepository.saveGeneratedMedia).toHaveBeenCalledWith(
      'org-1',
      expect.objectContaining({ folderId: 'client-folder', storageProviderId: 'r2-1' })
    );
    expect(ctx.orgSettings.getStandardFolderId).not.toHaveBeenCalled();
  });

  it('normalizes a LOCAL config binding to platform provenance and keeps platform folders', async () => {
    const ctx = makeService();
    completedJob(ctx);
    ctx.orgSettings.getConfigForProvider.mockResolvedValue({
      credentials: { apiKey: 'luma-key' },
      storageProviderId: 'local-1',
      storageRootFolderId: null,
      version: 'v1',
    });
    ctx.storageService.normalizeStorageProviderId.mockResolvedValue(null);
    ctx.mediaRepository.resolveFolderOnStorage.mockResolvedValue('platform-folder');

    expect(await ctx.service.processJob('job-1')).toBe('completed');

    expect(ctx.mediaRepository.resolveFolderOnStorage).toHaveBeenCalledWith(
      'org-1',
      undefined,
      null
    );
    expect(ctx.mediaRepository.saveGeneratedMedia).toHaveBeenCalledWith(
      'org-1',
      expect.objectContaining({
        folderId: 'platform-folder',
        storageProviderId: null,
      })
    );
  });
});

describe('MediaJobLifecycleService.notifyMediaJob', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('posts a persistent in-app media notice that names the artifact and where it landed', async () => {
    const { service, notificationService } = makeService();

    await service.notifyMediaJob(
      makeJob({ operation: 'design-export' }),
      'Design export ready',
      'Your design export "Hero" is ready in the media library.',
      '/files',
    );

    expect(notificationService.notify).toHaveBeenCalledWith({
      orgId: 'org-1',
      category: 'media',
      title: 'Design export ready',
      message: 'Your design export "Hero" is ready in the media library.',
      link: '/files',
      metadata: { mediaJobId: 'job-1', operation: 'design-export' },
      targetUserIds: ['user-1'],
      inAppTargetUserId: 'user-1',
      channels: { email: false, push: false, inApp: true },
    });
  });

  it('restricts delivery to the initiator and merges caller metadata when asked', async () => {
    const { service, notificationService } = makeService();

    await service.notifyMediaJob(
      makeJob({ operation: 'design-bulk-create' }),
      'Bulk Create ready',
      'Your batch is ready.',
      {
        link: '/files/Brand%20assets',
        targetUserIds: ['user-1'],
        metadata: { batchId: 'batch-1', designCount: 2 },
      },
    );

    expect(notificationService.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        targetUserIds: ['user-1'],
        link: '/files/Brand%20assets',
        metadata: {
          mediaJobId: 'job-1',
          operation: 'design-bulk-create',
          batchId: 'batch-1',
          designCount: 2,
        },
        channels: { email: false, push: false, inApp: true },
      }),
    );
  });

  it('swallows notification failures so a landed artifact is never reported as failed', async () => {
    const { service, notificationService } = makeService();
    notificationService.notify.mockRejectedValueOnce(new Error('notification transport down'));

    await expect(
      service.notifyMediaJob(makeJob(), 'Bulk Create ready', 'Your batch is ready.')
    ).resolves.toBeUndefined();
  });
});

describe('MediaJobLifecycleService durable post-completion reconciliation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reconciles a completed job with durable post-completion state on a later sweep', async () => {
    const { service, jobs, aiSettings, notificationService, videoThumbnailService } = makeService();
    const job = makeJob({
      status: 'completed',
      artifactUrl: '/uploads/org-1/artifact.mp4',
      postCompletionState: JSON.stringify({
        notify: true,
        mediaId: 'media-1',
        path: '/uploads/org-1/artifact.mp4',
        mediaType: 'video',
      }),
    });
    jobs.set('job-1', job);
    aiSettings.getPendingMediaJobs.mockResolvedValue([]);

    const result = await service.processPendingJobs();

    expect(result.completed).toBe(1);
    expect(jobs.get('job-1')!.postCompletionState).toBeNull();
    expect(notificationService.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        title: expect.stringContaining('ready'),
        targetUserIds: ['user-1'],
      }),
    );
    expect(videoThumbnailService.enqueueGenerate).toHaveBeenCalledWith('org-1', 'media-1');
  });

  it('replays a finalizing post-completion state once after a crash before clear', async () => {
    const { service, jobs, aiSettings, notificationService, videoThumbnailService } = makeService();
    jobs.set(
      'job-1',
      makeJob({
        status: 'completed',
        artifactUrl: '/uploads/org-1/artifact.mp4',
        postCompletionState: JSON.stringify({
          notify: true,
          mediaId: 'media-1',
          path: '/uploads/org-1/artifact.mp4',
          mediaType: 'video',
          finalizing: true,
        }),
      }),
    );

    expect(await service.reconcilePendingPostCompletions()).toBe(1);

    expect(jobs.get('job-1')!.postCompletionState).toBeNull();
    expect(notificationService.notify).toHaveBeenCalledTimes(1);
    expect(videoThumbnailService.enqueueGenerate).toHaveBeenCalledWith('org-1', 'media-1');
    expect(aiSettings.claimPostCompletionState).not.toHaveBeenCalled();
  });

  it('persists an extra-artifact plan before an unresolved completion so stale recovery lands the batch', async () => {
    const {
      service,
      jobs,
      aiSettings,
      mediaRepository,
      notificationService,
      pollJob,
    } = makeService();
    const job = makeJob({ provider: 'ideogram', operation: 'image' });
    jobs.set('job-1', job);
    aiSettings.getPendingMediaJobs.mockResolvedValue([job]);
    pollJob.mockResolvedValue({
      status: 'completed',
      artifactUrl: 'https://cdn.test/primary.png',
      extraArtifactUrls: ['https://cdn.test/a.png'],
      metadata: { mime: 'image/png' },
    });
    mockSafeFetch.mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-type': 'image/png', 'content-length': '3' }),
      arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
    });
    aiSettings.updateMediaJob.mockRejectedValueOnce(new Error('database write unavailable'));
    aiSettings.getMediaJobById
      .mockRejectedValueOnce(new Error('database read unavailable'))
      .mockRejectedValueOnce(new Error('database read unavailable'))
      .mockRejectedValueOnce(new Error('database read unavailable'));
    aiSettings.completeMediaJobFromArtifact.mockRejectedValueOnce(
      new Error('database write unavailable'),
    );

    await service.processPendingJobs();

    expect(jobs.get('job-1')!.status).toBe('landing');
    expect(JSON.parse(jobs.get('job-1')!.extraArtifactsJson!)).toMatchObject({
      urls: ['https://cdn.test/a.png'],
      total: 1,
    });
    expect(notificationService.notify).not.toHaveBeenCalled();

    aiSettings.getStaleLandingJobs.mockResolvedValue([jobs.get('job-1')!]);
    aiSettings.getPendingMediaJobs.mockResolvedValue([]);
    mediaRepository.findGeneratedMediaByJobId.mockImplementation(
      async (_org: string, _jobId: string, source: string) =>
        source === 'ai-media'
          ? {
              id: 'media-1',
              path: '/uploads/org-1/artifact.png',
              type: 'image',
              metadata: { source: 'ai-media' },
            }
          : null,
    );

    await service.reclaimStaleLandingJobs();

    expect(jobs.get('job-1')!.status).toBe('completed');
    expect(jobs.get('job-1-x0')).toBeTruthy();
    expect(jobs.get('job-1-x0')!.status).toBe('completed');
    expect(notificationService.notify).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'AI image batch ready' }),
    );
  });

  it('drops stale post-completion state on a non-completed row during reconciliation', async () => {
    const { service, jobs, aiSettings, notificationService, videoThumbnailService } =
      makeService();
    const failed = makeJob({
      status: 'failed',
      postCompletionState: JSON.stringify({
        notify: true,
        mediaId: 'media-1',
        path: '/uploads/org-1/artifact.mp4',
        mediaType: 'video',
      }),
    });
    jobs.set('job-1', failed);
    aiSettings.getPendingPostCompletionJobs.mockResolvedValueOnce([failed]);

    expect(await service.reconcilePendingPostCompletions()).toBe(0);
    expect(jobs.get('job-1')!.postCompletionState).toBeNull();
    expect(notificationService.notify).not.toHaveBeenCalled();
    expect(videoThumbnailService.enqueueGenerate).not.toHaveBeenCalled();
  });

  it('keeps post-completion state and does not resend the notice when video thumbnail setup fails transiently', async () => {
    const { service, jobs, mediaRepository, notificationService, videoThumbnailService } =
      makeService();
    jobs.set(
      'job-1',
      makeJob({
        status: 'completed',
        artifactUrl: '/uploads/org-1/artifact.mp4',
        postCompletionState: JSON.stringify({
          notify: true,
          mediaId: 'media-1',
          path: '/uploads/org-1/artifact.mp4',
          mediaType: 'video',
        }),
      }),
    );
    mediaRepository.getFileById.mockRejectedValueOnce(
      new Error('database read unavailable'),
    );

    expect(await service.reconcilePendingPostCompletions()).toBe(0);
    expect(jobs.get('job-1')!.postCompletionState).not.toBeNull();
    expect(JSON.parse(jobs.get('job-1')!.postCompletionState!)).toMatchObject({
      notify: false,
      finalizing: true,
    });
    expect(notificationService.notify).toHaveBeenCalledTimes(1);
    expect(notificationService.notify).toHaveBeenCalledWith(
      expect.objectContaining({ title: expect.stringContaining('ready') }),
    );
    expect(videoThumbnailService.enqueueGenerate).not.toHaveBeenCalled();

    expect(await service.reconcilePendingPostCompletions()).toBe(1);
    expect(jobs.get('job-1')!.postCompletionState).toBeNull();
    expect(notificationService.notify).toHaveBeenCalledTimes(1);
    expect(videoThumbnailService.enqueueGenerate).toHaveBeenCalledTimes(1);
    expect(videoThumbnailService.enqueueGenerate).toHaveBeenCalledWith('org-1', 'media-1');
  });

  it('retries video thumbnail enqueue when it throws transiently without resending the notice', async () => {
    const { service, jobs, notificationService, videoThumbnailService } = makeService();
    jobs.set(
      'job-1',
      makeJob({
        status: 'completed',
        artifactUrl: '/uploads/org-1/artifact.mp4',
        postCompletionState: JSON.stringify({
          notify: true,
          mediaId: 'media-1',
          path: '/uploads/org-1/artifact.mp4',
          mediaType: 'video',
        }),
      }),
    );
    videoThumbnailService.enqueueGenerate.mockImplementationOnce(() => {
      throw new Error('inngest unavailable');
    });

    expect(await service.reconcilePendingPostCompletions()).toBe(0);
    expect(jobs.get('job-1')!.postCompletionState).not.toBeNull();
    expect(notificationService.notify).toHaveBeenCalledTimes(1);

    expect(await service.reconcilePendingPostCompletions()).toBe(1);
    expect(jobs.get('job-1')!.postCompletionState).toBeNull();
    expect(notificationService.notify).toHaveBeenCalledTimes(1);
    expect(videoThumbnailService.enqueueGenerate).toHaveBeenCalledTimes(2);
  });

  it('reconciles an owed video thumbnail without resending the notice when its marker is already delivered', async () => {
    const { service, jobs, storedFiles, notificationService, videoThumbnailService } =
      makeService();
    storedFiles.set('media-1', {
      id: 'media-1',
      organizationId: 'org-1',
      path: '/uploads/org-1/artifact.mp4',
      metadata: { readyNoticePending: false },
      createdAt: new Date(),
    });
    jobs.set(
      'job-1',
      makeJob({
        status: 'completed',
        artifactUrl: '/uploads/org-1/artifact.mp4',
        postCompletionState: JSON.stringify({
          notify: true,
          mediaId: 'media-1',
          path: '/uploads/org-1/artifact.mp4',
          mediaType: 'video',
          finalizing: true,
        }),
      }),
    );

    expect(await service.reconcilePendingPostCompletions()).toBe(1);

    expect(jobs.get('job-1')!.postCompletionState).toBeNull();
    expect(notificationService.notify).not.toHaveBeenCalled();
    expect(videoThumbnailService.enqueueGenerate).toHaveBeenCalledTimes(1);
    expect(videoThumbnailService.enqueueGenerate).toHaveBeenCalledWith('org-1', 'media-1');
  });

  it('keeps durable state while another worker holds a fresh ready-notice claim and finishes after lease expiry', async () => {
    const { service, jobs, storedFiles, notificationService, videoThumbnailService } =
      makeService();
    const marker = `claimed:${Date.now()}:other-worker`;
    storedFiles.set('media-1', {
      id: 'media-1',
      organizationId: 'org-1',
      path: '/uploads/org-1/artifact.mp4',
      metadata: { readyNoticePending: marker },
      createdAt: new Date(),
    });
    jobs.set(
      'job-1',
      makeJob({
        status: 'completed',
        artifactUrl: '/uploads/org-1/artifact.mp4',
        postCompletionState: JSON.stringify({
          notify: true,
          mediaId: 'media-1',
          path: '/uploads/org-1/artifact.mp4',
          mediaType: 'video',
          finalizing: true,
        }),
      }),
    );

    expect(await service.reconcilePendingPostCompletions()).toBe(0);
    expect(jobs.get('job-1')!.postCompletionState).not.toBeNull();
    expect(notificationService.notify).not.toHaveBeenCalled();
    expect(videoThumbnailService.enqueueGenerate).not.toHaveBeenCalled();

    storedFiles.get('media-1')!.metadata.readyNoticePending =
      `claimed:${Date.now() - 11 * 60 * 1000}:expired-worker`;
    expect(await service.reconcilePendingPostCompletions()).toBe(1);

    expect(jobs.get('job-1')!.postCompletionState).toBeNull();
    expect(notificationService.notify).toHaveBeenCalledTimes(1);
    expect(videoThumbnailService.enqueueGenerate).toHaveBeenCalledTimes(1);
    expect(videoThumbnailService.enqueueGenerate).toHaveBeenCalledWith('org-1', 'media-1');
  });

  it('retries only the video thumbnail when the notice was sent but progress persistence failed', async () => {
    const {
      service,
      jobs,
      aiSettings,
      storedFiles,
      notificationService,
      videoThumbnailService,
    } = makeService();
    storedFiles.set('media-1', {
      id: 'media-1',
      organizationId: 'org-1',
      path: '/uploads/org-1/artifact.mp4',
      metadata: { readyNoticePending: true },
      createdAt: new Date(),
    });
    jobs.set(
      'job-1',
      makeJob({
        status: 'completed',
        artifactUrl: '/uploads/org-1/artifact.mp4',
        postCompletionState: JSON.stringify({
          notify: true,
          mediaId: 'media-1',
          path: '/uploads/org-1/artifact.mp4',
          mediaType: 'video',
          finalizing: true,
        }),
      }),
    );
    videoThumbnailService.enqueueGenerate.mockImplementationOnce(() => {
      throw new Error('inngest unavailable');
    });
    aiSettings.claimPostCompletionState.mockRejectedValueOnce(
      new Error('database write unavailable'),
    );

    expect(await service.reconcilePendingPostCompletions()).toBe(0);
    expect(jobs.get('job-1')!.postCompletionState).not.toBeNull();
    expect(JSON.parse(jobs.get('job-1')!.postCompletionState!)).toMatchObject({
      notify: true,
      finalizing: true,
    });
    expect(notificationService.notify).toHaveBeenCalledTimes(1);
    expect(storedFiles.get('media-1')!.metadata.readyNoticePending).toBe(false);
    expect(videoThumbnailService.enqueueGenerate).toHaveBeenCalledTimes(1);

    expect(await service.reconcilePendingPostCompletions()).toBe(1);

    expect(jobs.get('job-1')!.postCompletionState).toBeNull();
    expect(notificationService.notify).toHaveBeenCalledTimes(1);
    expect(videoThumbnailService.enqueueGenerate).toHaveBeenCalledTimes(2);
  });

  it('does not replay an already-delivered uncertain completion from the process-local fallback', async () => {
    const {
      service,
      jobs,
      aiSettings,
      mediaRepository,
      notificationService,
      videoThumbnailService,
      pollJob,
    } = makeService();
    const job = makeJob();
    jobs.set('job-1', job);
    aiSettings.getPendingMediaJobs.mockResolvedValueOnce([job]);
    pollJob.mockResolvedValue({
      status: 'completed',
      artifactUrl: 'https://provider.example.com/out.mp4',
    });
    mockSafeFetch.mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-type': 'video/mp4', 'content-length': '4' }),
      arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
    });
    aiSettings.updateMediaJob.mockRejectedValueOnce(new Error('database write unavailable'));
    aiSettings.getMediaJobById
      .mockRejectedValueOnce(new Error('database read unavailable'))
      .mockRejectedValueOnce(new Error('database read unavailable'));
    aiSettings.completeMediaJobFromArtifact.mockRejectedValueOnce(
      new Error('database write unavailable'),
    );

    await service.processPendingJobs();

    expect(jobs.get('job-1')!.status).toBe('landing');
    expect(notificationService.notify).not.toHaveBeenCalled();

    aiSettings.getStaleLandingJobs.mockResolvedValue([jobs.get('job-1')!]);
    mediaRepository.findGeneratedMediaByJobId.mockImplementation(
      async (_org: string, _jobId: string, source: string) =>
        source === 'ai-media'
          ? {
              id: 'media-1',
              path: '/uploads/org-1/artifact.mp4',
              type: 'video',
              metadata: { source: 'ai-media' },
            }
          : null,
    );

    await service.reclaimStaleLandingJobs();

    expect(jobs.get('job-1')!.status).toBe('completed');
    expect(jobs.get('job-1')!.postCompletionState).toBeNull();
    expect(notificationService.notify).toHaveBeenCalledTimes(1);
    expect(videoThumbnailService.enqueueGenerate).toHaveBeenCalledTimes(1);

    aiSettings.getStaleLandingJobs.mockResolvedValue([]);
    await service.reconcilePendingPostCompletions();

    expect(notificationService.notify).toHaveBeenCalledTimes(1);
    expect(videoThumbnailService.enqueueGenerate).toHaveBeenCalledTimes(1);
  });

  it('does not replay side effects when a concurrent sweep delivers and clears durable state during an unresolved completion', async () => {
    const {
      service,
      jobs,
      aiSettings,
      notificationService,
      videoThumbnailService,
      pollJob,
    } = makeService();
    const job = makeJob();
    jobs.set('job-1', job);
    aiSettings.getPendingMediaJobs.mockResolvedValueOnce([job]);
    pollJob.mockResolvedValue({
      status: 'completed',
      artifactUrl: 'https://provider.example.com/out.mp4',
    });
    mockSafeFetch.mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-type': 'video/mp4', 'content-length': '4' }),
      arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
    });
    const applyUpdate = aiSettings.updateMediaJob.getMockImplementation()!;
    aiSettings.updateMediaJob.mockImplementationOnce(
      async (...args: Parameters<typeof applyUpdate>) => {
        await applyUpdate(...args);
        throw new Error('connection dropped after commit');
      },
    );
    aiSettings.getMediaJobById
      .mockRejectedValueOnce(new Error('database read unavailable'))
      .mockRejectedValueOnce(new Error('database read unavailable'));
    aiSettings.completeMediaJobFromArtifact.mockImplementationOnce(async () => {
      expect(await service.reconcilePendingPostCompletions()).toBe(1);
      throw new Error('database write unavailable');
    });

    await service.processPendingJobs();

    expect(jobs.get('job-1')!.status).toBe('completed');
    expect(jobs.get('job-1')!.postCompletionState).toBeNull();
    expect(notificationService.notify).toHaveBeenCalledTimes(1);
    expect(notificationService.notify).toHaveBeenCalledWith(
      expect.objectContaining({ title: expect.stringContaining('ready') }),
    );
    expect(videoThumbnailService.enqueueGenerate).toHaveBeenCalledTimes(1);
    expect(videoThumbnailService.enqueueGenerate).toHaveBeenCalledWith('org-1', 'media-1');
  });

  it('preserves a landing row extra-artifact plan when stale ready-notice recovery runs after a restart', async () => {
    const {
      service,
      createService,
      jobs,
      aiSettings,
      storedFiles,
      notificationService,
    } = makeService();
    const job = makeJob({
      id: 'job-1',
      provider: 'ideogram',
      operation: 'image',
      status: 'landing',
      artifactUrl: 'pending://ideogram-ext-1',
      extraArtifactsJson: JSON.stringify({
        urls: ['https://cdn.test/a.png'],
        total: 1,
        metadata: { mime: 'image/png' },
      }),
    });
    jobs.set('job-1', job);
    mockSafeFetch.mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-type': 'image/png', 'content-length': '3' }),
      arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
    });
    const stored = await service.storeArtifact({
      organizationId: 'org-1',
      provider: 'ideogram',
      operation: 'image',
      jobId: 'job-1',
      artifactUrl: 'https://cdn.test/primary.png',
      metadata: { mime: 'image/png' },
      folderId: null,
    });
    storedFiles.get(stored.mediaId)!.metadata.readyNoticePendingAt =
      Date.now() - 60 * 60 * 1000;

    const sweeper = createService();
    await sweeper.reclaimStaleLandingJobs();

    expect(jobs.get('job-1')!.status).toBe('completed');
    expect(jobs.get('job-1-x0')).toBeTruthy();
    expect(jobs.get('job-1-x0')!.status).toBe('completed');
    expect(aiSettings.getPendingExtraArtifactBatches).toHaveBeenCalled();
    expect(notificationService.notify).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'AI image batch ready' }),
    );
  });

  it('keeps durable post-completion state when stale ready-notice recovery hits a transient thumbnail failure', async () => {
    const {
      service,
      createService,
      jobs,
      storedFiles,
      notificationService,
      videoThumbnailService,
    } = makeService();
    const job = makeJob({
      id: 'job-1',
      status: 'landing',
      operation: 'video',
      artifactUrl: 'pending://luma-ext-1',
    });
    jobs.set('job-1', job);
    mockSafeFetch.mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-type': 'video/mp4', 'content-length': '4' }),
      arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
    });
    const stored = await service.storeArtifact({
      organizationId: 'org-1',
      provider: 'luma',
      operation: 'video',
      jobId: 'job-1',
      artifactUrl: 'https://provider.example.com/out.mp4',
      folderId: null,
    });
    storedFiles.get(stored.mediaId)!.metadata.readyNoticePendingAt =
      Date.now() - 60 * 60 * 1000;
    videoThumbnailService.enqueueGenerate.mockImplementationOnce(() => {
      throw new Error('inngest unavailable');
    });

    const sweeper = createService();
    await sweeper.reclaimStaleLandingJobs();

    expect(jobs.get('job-1')!.status).toBe('completed');
    expect(jobs.get('job-1')!.postCompletionState).not.toBeNull();
    expect(notificationService.notify).toHaveBeenCalledTimes(1);
    expect(videoThumbnailService.enqueueGenerate).toHaveBeenCalledTimes(1);

    await sweeper.reconcilePendingPostCompletions();

    expect(jobs.get('job-1')!.postCompletionState).toBeNull();
    expect(notificationService.notify).toHaveBeenCalledTimes(1);
    expect(videoThumbnailService.enqueueGenerate).toHaveBeenCalledTimes(2);
  });

  it('uses the retained extra-artifact plan when unresolved recovery cannot read the latest row', async () => {
    const {
      service,
      jobs,
      aiSettings,
      notificationService,
      pollJob,
    } = makeService();
    const job = makeJob({ provider: 'ideogram', operation: 'image' });
    jobs.set('job-1', job);
    // The processJob snapshot predates the landing-row extra-artifact patch.
    aiSettings.getMediaJobByIdUnscoped.mockImplementationOnce(async () => ({
      ...jobs.get('job-1')!,
    }));
    aiSettings.getPendingMediaJobs.mockResolvedValueOnce([job]);
    pollJob.mockResolvedValue({
      status: 'completed',
      artifactUrl: 'https://cdn.test/primary.png',
      extraArtifactUrls: ['https://cdn.test/a.png'],
      metadata: { mime: 'image/png' },
    });
    mockSafeFetch.mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-type': 'image/png', 'content-length': '3' }),
      arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
    });
    aiSettings.updateMediaJob.mockRejectedValueOnce(new Error('database write unavailable'));
    aiSettings.getMediaJobById
      .mockRejectedValueOnce(new Error('database read unavailable'))
      .mockRejectedValueOnce(new Error('database read unavailable'))
      .mockRejectedValueOnce(new Error('database read unavailable'));
    aiSettings.completeMediaJobFromArtifact.mockRejectedValueOnce(
      new Error('database write unavailable'),
    );

    await service.processPendingJobs();

    expect(jobs.get('job-1')!.status).toBe('landing');
    expect(jobs.get('job-1')!.extraArtifactsJson).not.toBeNull();
    expect(notificationService.notify).not.toHaveBeenCalled();

    aiSettings.getStaleLandingJobs.mockResolvedValue([]);
    aiSettings.getPendingMediaJobs.mockResolvedValue([]);
    aiSettings.getMediaJobById
      .mockRejectedValueOnce(new Error('database read unavailable'))
      .mockRejectedValueOnce(new Error('database read unavailable'));

    await service.reclaimStaleLandingJobs();

    expect(jobs.get('job-1')!.status).toBe('completed');
    expect(jobs.get('job-1-x0')).toBeTruthy();
    expect(jobs.get('job-1-x0')!.status).toBe('completed');
    expect(notificationService.notify).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'AI image batch ready' }),
    );
  });
});
