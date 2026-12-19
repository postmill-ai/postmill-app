import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({ enabled: true, send: vi.fn() }));

vi.mock('@postmill-ai/nestjs-libraries/inngest/inngest.client', () => ({
  inngest: { send: (...args: any[]) => h.send(...args) },
  isInngestEnabled: () => h.enabled,
}));

const redisMock = vi.hoisted(() => ({ get: vi.fn().mockResolvedValue(null) }));

vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: {
    get: redisMock.get,
    set: vi.fn().mockResolvedValue('OK'),
    del: vi.fn().mockResolvedValue(1),
  },
}));

import { MediaJobsActivity } from './media-jobs.activity';

function makeActivity(opts: {
  pending?: any[];
  jobsById?: Record<string, any>;
}) {
  const lifecycle = {
    reclaimStaleLandingJobs: vi.fn().mockResolvedValue(0),
    reconcilePendingPostCompletions: vi.fn().mockResolvedValue(0),
    resumePendingExtraArtifactBatches: vi.fn().mockResolvedValue(0),
    processJob: vi.fn().mockResolvedValue('pending'),
  };
  const aiSettings = {
    getPendingMediaJobs: vi.fn().mockResolvedValue(opts.pending ?? []),
    getMediaJobById: vi.fn(async (_orgId: string, id: string) => opts.jobsById?.[id]),
    getMediaJobByIdUnscoped: vi.fn(async (id: string) => opts.jobsById?.[id]),
    updateMediaJob: vi.fn(async () => undefined),
    getUnmeteredCompletedRenderJobs: vi.fn().mockResolvedValue([]),
    markMediaJobCreditDue: vi.fn(async (id: string) => {
      const job = opts.jobsById?.[id];
      if (job?.status === 'pending') job.creditDueAt = new Date();
    }),
    clearMediaJobCreditDue: vi.fn(async (_orgId: string, id: string) => {
      const job = opts.jobsById?.[id];
      if (job) job.creditDueAt = null;
    }),
    // Mirrors the repository's conditional update: only an eligible row flips.
    claimMediaJobStatus: vi.fn(
      async (
        _orgId: string,
        id: string,
        from: string[],
        to: string,
        patch?: Record<string, unknown>
      ) => {
        const job = opts.jobsById?.[id] ?? (opts.pending ?? []).find((p) => p.id === id);
        if (!job || !from.includes(job.status)) return 0;
        job.status = to;
        Object.assign(job, patch ?? {});
        return 1;
      }
    ),
  };
  const videoRender = {
    // A successful render transitions the job pending→completed (so the after-read passes).
    // Failure tests override these to resolve without flipping the status.
    processVideoRender: vi.fn(async (id: string) => {
      if (opts.jobsById?.[id]) opts.jobsById[id].status = 'completed';
      return true;
    }),
    processMergeRender: vi.fn(async (id: string) => {
      if (opts.jobsById?.[id]) opts.jobsById[id].status = 'completed';
      return true;
    }),
  };
  const subscriptionService = {
    recordCredit: vi.fn(async (_org: unknown, _type: string, _jobId?: string) => undefined),
  };
  const organizationService = {
    getOrgById: vi.fn(async (_orgId: string) => ({ id: _orgId, name: 'Test Org' })),
  };
  const designExportActivity = {
    // The sweep's inline fallback must go through the activity so it branches
    // by operation (`.pdesign` export vs Bulk Create) instead of treating every
    // `provider: design-export` job as a bundle export.
    processExportJob: vi.fn(async (id: string) => {
      if (opts.jobsById?.[id]) opts.jobsById[id].status = 'completed';
    }),
    notifyExportFailed: vi.fn(async () => undefined),
    discardArtifact: vi.fn(async () => undefined),
  };
  const designBulkCreate = {
    failStuckBulkCreate: vi.fn(async () => true),
    resumeStuckBulkCreateCleanups: vi.fn(async () => 0),
  };
  const activity = new MediaJobsActivity(
    lifecycle as any,
    aiSettings as any,
    videoRender as any,
    subscriptionService as any,
    organizationService as any,
    designExportActivity as any,
    designBulkCreate as any,
    { generateForFile: vi.fn() } as any,
  );
  return { activity, lifecycle, aiSettings, videoRender, subscriptionService, organizationService, designExportActivity, designBulkCreate };
}

describe('MediaJobsActivity', () => {
  beforeEach(() => {
    h.enabled = true;
    h.send.mockReset();
    redisMock.get.mockReset().mockResolvedValue(null);
  });

  it('reclaims stale landing jobs at the start of the sweep', async () => {
    const { activity, lifecycle } = makeActivity({ pending: [] });

    await activity.processPendingMediaJobs();

    expect(lifecycle.reclaimStaleLandingJobs).toHaveBeenCalled();
  });

  it('reconciles outstanding post-completion side effects on the sweep', async () => {
    const { activity, lifecycle } = makeActivity({ pending: [] });
    lifecycle.reconcilePendingPostCompletions.mockResolvedValue(1);

    const result = await activity.processPendingMediaJobs();

    expect(lifecycle.reconcilePendingPostCompletions).toHaveBeenCalledTimes(1);
    expect(result.processed).toBe(1);
    expect(result.completed).toBe(1);
  });

  it('resumes unfinished extra-artifact batches whose primary already completed', async () => {
    const { activity, lifecycle } = makeActivity({ pending: [] });

    await activity.processPendingMediaJobs();

    expect(lifecycle.resumePendingExtraArtifactBatches).toHaveBeenCalledTimes(1);
  });

  it('retries queued Bulk Create cleanup without letting a failure abort the sweep', async () => {
    const { activity, designBulkCreate, lifecycle, aiSettings } = makeActivity({ pending: [] });
    designBulkCreate.resumeStuckBulkCreateCleanups.mockRejectedValueOnce(new Error('cleanup boom'));

    await expect(activity.processPendingMediaJobs()).resolves.toMatchObject({ processed: 0 });

    expect(designBulkCreate.resumeStuckBulkCreateCleanups).toHaveBeenCalled();
    expect(lifecycle.reclaimStaleLandingJobs).toHaveBeenCalled();
    expect(aiSettings.getPendingMediaJobs).toHaveBeenCalled();
  });

  it('fans out one media/poll-job event per non-local pending job', async () => {
    // Pin the clock so the expected minute bucket cannot roll while the awaited
    // sweep dispatches its events (the previous flake).
    const now = Date.UTC(2026, 0, 1, 0, 0, 30);
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
    const { activity, lifecycle, videoRender } = makeActivity({
      pending: [
        { id: 'p1', provider: 'replicate', model: 'video' },
        { id: 'p2', provider: 'fal', model: 'image' },
        { id: 'd1', provider: 'chromium-ffmpeg', model: null, updatedAt: new Date(now - 5_000) },
      ],
    });

    await activity.processPendingMediaJobs().finally(() => nowSpy.mockRestore());

    const bucket = Math.floor(now / 60000);
    expect(h.send).toHaveBeenCalledWith({
      name: 'media/poll-job',
      id: `media-poll-p1-${bucket}`,
      data: { jobId: 'p1' },
    });
    expect(h.send).toHaveBeenCalledWith({
      name: 'media/poll-job',
      id: `media-poll-p2-${bucket}`,
      data: { jobId: 'p2' },
    });
    expect(h.send).toHaveBeenCalledTimes(2);
    expect(lifecycle.processJob).not.toHaveBeenCalled();
    expect(videoRender.processVideoRender).not.toHaveBeenCalled();
  });

  it('re-enqueues only STALE pending local renders, leaving freshly-queued ones alone', async () => {
    // Pinned clock: `now` feeds the staleness window and the expected event bucket.
    const now = Date.UTC(2026, 0, 1, 0, 0, 30);
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
    const { activity } = makeActivity({
      pending: [
        { id: 'fresh', provider: 'chromium-ffmpeg', model: null, updatedAt: new Date(now - 5_000) },
        { id: 'stale', provider: 'chromium-ffmpeg', model: null, updatedAt: new Date(now - 300_000) },
      ],
    });

    await activity.processPendingMediaJobs().finally(() => nowSpy.mockRestore());

    const bucket = Math.floor(now / 60000);
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.send).toHaveBeenCalledWith({
      name: 'media/render',
      id: `media-render-stale-${bucket}`,
      data: { jobId: 'stale', op: 'design' },
    });
  });

  it('re-enqueues stale merge jobs with the merge op', async () => {
    const now = Date.UTC(2026, 0, 1, 0, 0, 30);
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
    const { activity } = makeActivity({
      pending: [
        { id: 'm1', provider: 'replicate', model: 'local/ffmpeg-merge', updatedAt: new Date(now - 300_000) },
      ],
    });

    await activity.processPendingMediaJobs().finally(() => nowSpy.mockRestore());

    const bucket = Math.floor(now / 60000);
    expect(h.send).toHaveBeenCalledWith({
      name: 'media/render',
      id: `media-render-m1-${bucket}`,
      data: { jobId: 'm1', op: 'merge' },
    });
  });

  it('does not send events when Inngest is disabled (inline fallback counted as processed)', async () => {
    h.enabled = false;
    const { activity, videoRender } = makeActivity({
      pending: [{ id: 'd1', provider: 'chromium-ffmpeg', model: null, updatedAt: new Date(Date.now() - 300_000) }],
      jobsById: { d1: { id: 'd1', provider: 'chromium-ffmpeg', model: null, status: 'pending' } },
    });

    const result = await activity.processPendingMediaJobs();

    expect(h.send).not.toHaveBeenCalled();
    expect(videoRender.processVideoRender).toHaveBeenCalledWith('d1');
    expect(result.processed).toBe(1);
    expect(result.completed).toBe(1);
  });

  it('bounds inline local renders with a per-job timeout', async () => {
    h.enabled = false;
    const { activity, videoRender } = makeActivity({
      pending: [{ id: 'd1', provider: 'chromium-ffmpeg', model: null, updatedAt: new Date(Date.now() - 300_000) }],
      jobsById: { d1: { id: 'd1', provider: 'chromium-ffmpeg', model: null, status: 'pending' } },
    });
    vi.mocked(videoRender.processVideoRender).mockImplementation(
      () => new Promise(() => {})
    );
    (activity as any)._inlineRenderTimeoutMs = 50;

    const result = await activity.processPendingMediaJobs();

    expect(result.processed).toBe(1);
    expect(result.completed).toBe(0);
    expect(result.failed).toBe(1);
  });

  it('fans out stale pending design-export jobs via media/design-export, never media/poll-job', async () => {
    // Pin the clock: the export id and the poll id are both minute-bucketed.
    const now = Date.UTC(2026, 0, 1, 0, 0, 30);
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
    const { activity, lifecycle } = makeActivity({
      pending: [
        { id: 'x1', provider: 'design-export', model: null, updatedAt: new Date(now - 300_000) },
        { id: 'p1', provider: 'replicate', model: 'video' },
      ],
    });

    await activity.processPendingMediaJobs().finally(() => nowSpy.mockRestore());

    const bucket = Math.floor(now / 60000);
    expect(h.send).toHaveBeenCalledWith({
      name: 'media/design-export',
      id: `design-export-x1-${bucket}`,
      data: { jobId: 'x1' },
    });
    // The export job must NOT enter the provider-poll path.
    expect(h.send).not.toHaveBeenCalledWith(
      expect.objectContaining({ name: 'media/poll-job', data: { jobId: 'x1' } })
    );
    expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ name: 'media/poll-job', data: { jobId: 'p1' } }));
    expect(lifecycle.processJob).not.toHaveBeenCalled();
  });

  it('runs export jobs inline when Inngest is disabled', async () => {
    h.enabled = false;
    const { activity, designExportActivity } = makeActivity({
      pending: [{ id: 'x1', provider: 'design-export', model: null, updatedAt: new Date(Date.now() - 300_000) }],
      jobsById: { x1: { id: 'x1', provider: 'design-export', model: null, status: 'pending' } },
    });

    const result = await activity.processPendingMediaJobs();

    expect(h.send).not.toHaveBeenCalled();
    expect(designExportActivity.processExportJob).toHaveBeenCalledWith('x1');
    expect(result.processed).toBe(1);
  });

  it('runs a stale Bulk Create job inline through the design-export activity, not as an export payload', async () => {
    h.enabled = false;
    const { activity, designExportActivity, aiSettings } = makeActivity({
      pending: [
        {
          id: 'b1',
          provider: 'design-export',
          model: null,
          operation: 'design-bulk-create',
          updatedAt: new Date(Date.now() - 300_000),
        },
      ],
      jobsById: {
        b1: {
          id: 'b1',
          provider: 'design-export',
          operation: 'design-bulk-create',
          status: 'pending',
        },
      },
    });

    const result = await activity.processPendingMediaJobs();

    // The activity branches by operation, so the Bulk Create payload is read
    // from its own Redis key instead of being failed as an expired export.
    expect(designExportActivity.processExportJob).toHaveBeenCalledWith('b1');
    expect(result.processed).toBe(1);
    expect(result.completed).toBe(1);
    expect(aiSettings.updateMediaJob).not.toHaveBeenCalledWith(
      'org-1',
      'b1',
      expect.objectContaining({ status: 'failed' }),
    );
  });

  it('fails a design-export job stuck in processing past the export budget + grace', async () => {
    const { activity, aiSettings, designExportActivity } = makeActivity({
      pending: [
        {
          id: 'x1',
          provider: 'design-export',
          model: null,
          status: 'processing',
          organizationId: 'org-1',
          userId: 'user-1',
          updatedAt: new Date(Date.now() - 20 * 60 * 1000),
        },
      ],
    });

    const result = await activity.processPendingMediaJobs();

    // Atomic confirm-and-fail: only a row that is STILL processing is failed.
    expect(aiSettings.claimMediaJobStatus).toHaveBeenCalledWith('org-1', 'x1', ['processing'], 'failed', {
      error: 'Export exceeded its wall-clock budget with no live runner',
      artifactUrl: null,
    });
    expect(designExportActivity.discardArtifact).toHaveBeenCalledWith('org-1', 'x1');
    expect(aiSettings.updateMediaJob).not.toHaveBeenCalled();
    // The initiator's poll is long gone; the sweep must deliver the notice.
    expect(designExportActivity.notifyExportFailed).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'x1', organizationId: 'org-1', userId: 'user-1' }),
      'Export exceeded its wall-clock budget with no live runner'
    );
    expect(result.failed).toBe(1);
  });

  it('keeps a stuck export alive through the grace margin past the budget', async () => {
    const { activity, aiSettings } = makeActivity({
      pending: [
        {
          id: 'x1',
          provider: 'design-export',
          model: null,
          status: 'processing',
          organizationId: 'org-1',
          // Past DESIGN_EXPORT_TIMEOUT_MS (15 min) but inside the 60s grace.
          updatedAt: new Date(Date.now() - (15 * 60 * 1000 + 30_000)),
        },
      ],
    });

    const result = await activity.processPendingMediaJobs();

    expect(aiSettings.claimMediaJobStatus).not.toHaveBeenCalled();
    expect(result.failed).toBe(0);
  });

  it('leaves an export that completed after the sweep sampled it alone', async () => {
    // The pending read saw `processing`; by the time the stuck loop runs the
    // runner has finished. The conditional claim loses and nothing is rewritten.
    const { activity, aiSettings, designExportActivity } = makeActivity({
      pending: [
        {
          id: 'x1',
          provider: 'design-export',
          model: null,
          status: 'processing',
          organizationId: 'org-1',
          updatedAt: new Date(Date.now() - 20 * 60 * 1000),
        },
      ],
      jobsById: { x1: { id: 'x1', organizationId: 'org-1', provider: 'design-export', status: 'completed' } },
    });

    const result = await activity.processPendingMediaJobs();

    expect(aiSettings.claimMediaJobStatus).toHaveBeenCalledWith(
      'org-1', 'x1', ['processing'], 'failed', expect.anything()
    );
    expect(aiSettings.updateMediaJob).not.toHaveBeenCalled();
    expect(designExportActivity.notifyExportFailed).not.toHaveBeenCalled();
    expect(result.failed).toBe(0);
  });

  it('keeps a stuck export alive through the grace margin past the budget', async () => {
    const { activity, aiSettings } = makeActivity({
      pending: [
        {
          id: 'x1',
          provider: 'design-export',
          model: null,
          status: 'processing',
          organizationId: 'org-1',
          // Past DESIGN_EXPORT_TIMEOUT_MS (15 min) but inside the 60s grace.
          updatedAt: new Date(Date.now() - (15 * 60 * 1000 + 30_000)),
        },
      ],
    });

    const result = await activity.processPendingMediaJobs();

    expect(aiSettings.claimMediaJobStatus).not.toHaveBeenCalled();
    expect(result.failed).toBe(0);
  });

  it('leaves an export that completed after the sweep sampled it alone', async () => {
    // The pending read saw `processing`; by the time the stuck loop runs the
    // runner has finished. The conditional claim loses and nothing is rewritten.
    const { activity, aiSettings } = makeActivity({
      pending: [
        {
          id: 'x1',
          provider: 'design-export',
          model: null,
          status: 'processing',
          organizationId: 'org-1',
          updatedAt: new Date(Date.now() - 20 * 60 * 1000),
        },
      ],
      jobsById: { x1: { id: 'x1', organizationId: 'org-1', provider: 'design-export', status: 'completed' } },
    });

    const result = await activity.processPendingMediaJobs();

    expect(aiSettings.claimMediaJobStatus).toHaveBeenCalledWith(
      'org-1', 'x1', ['processing'], 'failed', expect.anything()
    );
    expect(aiSettings.updateMediaJob).not.toHaveBeenCalled();
    expect(result.failed).toBe(0);
  });

  it('still offers cleanup when the failure write throws after it may have committed', async () => {
    const { activity, aiSettings, designExportActivity } = makeActivity({
      pending: [
        {
          id: 'x1',
          provider: 'design-export',
          model: null,
          status: 'processing',
          organizationId: 'org-1',
          updatedAt: new Date(Date.now() - 20 * 60 * 1000),
        },
      ],
    });
    aiSettings.claimMediaJobStatus.mockRejectedValueOnce(new Error('database down'));

    const result = await activity.processPendingMediaJobs();

    // discardArtifact re-reads the row: a failure that did not commit leaves it
    // processing (no deletion, next sweep retries), while a committed-then-threw
    // failure is cleaned in this pass.
    expect(designExportActivity.discardArtifact).toHaveBeenCalledWith('org-1', 'x1');
    expect(designExportActivity.notifyExportFailed).not.toHaveBeenCalled();
    expect(result.failed).toBe(0);
  });

  it('routes a stuck Bulk Create export through its recovery path and not the export notice', async () => {
    const { activity, aiSettings, designExportActivity, designBulkCreate } = makeActivity({
      pending: [
        {
          id: 'bc1',
          provider: 'design-export',
          model: null,
          status: 'processing',
          organizationId: 'org-1',
          userId: 'user-1',
          operation: 'design-bulk-create',
          updatedAt: new Date(Date.now() - 20 * 60 * 1000),
        },
      ],
    });

    const result = await activity.processPendingMediaJobs();

    expect(designBulkCreate.failStuckBulkCreate).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'bc1', organizationId: 'org-1' }),
      'Export exceeded its wall-clock budget with no live runner',
    );
    expect(aiSettings.claimMediaJobStatus).not.toHaveBeenCalled();
    expect(designExportActivity.notifyExportFailed).not.toHaveBeenCalled();
    expect(result.failed).toBe(1);
  });


  it('fails a stuck Bulk Create export through its recovery path so the initiator is notified', async () => {
    const { activity, aiSettings, designBulkCreate } = makeActivity({
      pending: [
        {
          id: 'b1',
          provider: 'design-export',
          model: null,
          status: 'processing',
          operation: 'design-bulk-create',
          organizationId: 'org-1',
          userId: 'user-1',
          updatedAt: new Date(Date.now() - 20 * 60 * 1000),
        },
      ],
    });

    const result = await activity.processPendingMediaJobs();

    expect(designBulkCreate.failStuckBulkCreate).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'b1', organizationId: 'org-1' }),
      'Export exceeded its wall-clock budget with no live runner',
    );
    expect(aiSettings.updateMediaJob).not.toHaveBeenCalled();
    expect(result.failed).toBe(1);
  });

  it('does not count a Bulk Create sweep that lost the claim as failed', async () => {
    const { activity, designBulkCreate } = makeActivity({
      pending: [
        {
          id: 'b1',
          provider: 'design-export',
          model: null,
          status: 'processing',
          operation: 'design-bulk-create',
          organizationId: 'org-1',
          userId: 'user-1',
          updatedAt: new Date(Date.now() - 20 * 60 * 1000),
        },
      ],
    });
    designBulkCreate.failStuckBulkCreate.mockResolvedValueOnce(false);

    const result = await activity.processPendingMediaJobs();

    expect(result.processed).toBe(1);
    expect(result.failed).toBe(0);
  });

  it('processPollJob delegates to lifecycle.processJob', async () => {    const { activity, lifecycle } = makeActivity({});

    await activity.processPollJob('job-1');

    expect(lifecycle.processJob).toHaveBeenCalledWith('job-1');
  });

  it('processRenderJob dispatches design vs merge by job shape and charges one video_export credit', async () => {
    const { activity, videoRender, subscriptionService, aiSettings } = makeActivity({
      jobsById: {
        d1: { id: 'd1', provider: 'chromium-ffmpeg', model: null, organizationId: 'org-1', status: 'pending' },
        m1: { id: 'm1', provider: 'replicate', model: 'local/ffmpeg-merge', organizationId: 'org-1', status: 'pending' },
      },
    });

    await activity.processRenderJob('d1');
    await activity.processRenderJob('m1');

    expect(videoRender.processVideoRender).toHaveBeenCalledWith('d1');
    expect(videoRender.processMergeRender).toHaveBeenCalledWith('m1');
    expect(aiSettings.markMediaJobCreditDue).toHaveBeenCalledWith('d1');
    expect(aiSettings.markMediaJobCreditDue).toHaveBeenCalledWith('m1');
    expect(subscriptionService.recordCredit).toHaveBeenCalledTimes(2);
    expect(subscriptionService.recordCredit).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'org-1' }),
      'video_export',
      'd1',
    );
    expect(subscriptionService.recordCredit).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'org-1' }),
      'video_export',
      'm1',
    );
  });

  it('reconciles completed renders whose credit insert never committed', async () => {
    const { activity, aiSettings, subscriptionService } = makeActivity({});
    aiSettings.getUnmeteredCompletedRenderJobs.mockResolvedValue([
      { id: 'lost', organizationId: 'org-1', creditDueAt: new Date() },
    ]);

    await activity.processPendingMediaJobs();

    expect(subscriptionService.recordCredit).toHaveBeenCalledWith(
      'org-1',
      'video_export',
      'lost',
    );
    expect(aiSettings.clearMediaJobCreditDue).toHaveBeenCalledWith('org-1', 'lost');
  });

  it('charges once when the same completed render job is processed again', async () => {
    const { activity, videoRender, subscriptionService } = makeActivity({
      jobsById: {
        d1: { id: 'd1', provider: 'chromium-ffmpeg', model: null, organizationId: 'org-1', status: 'pending' },
      },
    });

    await activity.processRenderJob('d1');
    await activity.processRenderJob('d1');

    expect(videoRender.processVideoRender).toHaveBeenCalledTimes(1);
    expect(subscriptionService.recordCredit).toHaveBeenCalledTimes(1);
    expect(subscriptionService.recordCredit).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'org-1' }),
      'video_export',
      'd1',
    );
  });

  it('processRenderJob does not charge when the render reports it lost the completion to the sweep', async () => {
    const jobsById = {
      // The sweep already finalized the artifact, so the job is completed when the
      // live render returns — but this render did not own the terminal transition.
      d1: { id: 'd1', provider: 'chromium-ffmpeg', model: null, organizationId: 'org-1', status: 'pending' },
    };
    const { activity, videoRender, subscriptionService } = makeActivity({ jobsById });
    videoRender.processVideoRender.mockImplementationOnce(async () => {
      jobsById.d1.status = 'completed';
      return false;
    });

    await expect(activity.processRenderJob('d1')).resolves.toBeUndefined();

    expect(videoRender.processVideoRender).toHaveBeenCalledWith('d1');
    expect(subscriptionService.recordCredit).not.toHaveBeenCalled();
  });

  it('processRenderJob does not charge when the render does not reach completed', async () => {
    const { activity, videoRender, subscriptionService } = makeActivity({
      jobsById: {
        d1: { id: 'd1', provider: 'chromium-ffmpeg', model: null, organizationId: 'org-1', status: 'pending' },
      },
    });
    // Render runs but does not transition the job to completed.
    videoRender.processVideoRender.mockResolvedValue(undefined);

    await expect(activity.processRenderJob('d1')).rejects.toThrow('did not complete');

    expect(videoRender.processVideoRender).toHaveBeenCalledWith('d1');
    expect(subscriptionService.recordCredit).not.toHaveBeenCalled();
  });

  it('processRenderJob returns cleanly (no throw, no charge) when the job is already terminal failed', async () => {
    const jobsById = {
      d1: { id: 'd1', provider: 'chromium-ffmpeg', model: null, organizationId: 'org-1', status: 'pending' },
    };
    const { activity, videoRender, subscriptionService } = makeActivity({ jobsById });
    // The render itself records the failure (its own catch sets status failed).
    videoRender.processVideoRender.mockImplementation(async () => {
      jobsById.d1.status = 'failed';
    });

    // A throw here would burn every Inngest retry on a job that can never
    // complete — the retry no-ops at the pending guard and lands back here.
    await expect(activity.processRenderJob('d1')).resolves.toBeUndefined();

    expect(videoRender.processVideoRender).toHaveBeenCalledWith('d1');
    expect(subscriptionService.recordCredit).not.toHaveBeenCalled();
  });

  it('fails a local render stuck in processing beyond its budget + grace, leaving fresh ones alone', async () => {
    const now = Date.now();
    const { activity, aiSettings, videoRender } = makeActivity({
      pending: [
        { id: 'stuck', provider: 'chromium-ffmpeg', model: null, organizationId: 'org-1', status: 'processing', updatedAt: new Date(now - 10 * 60_000) },
        { id: 'fresh', provider: 'chromium-ffmpeg', model: null, organizationId: 'org-1', status: 'processing', updatedAt: new Date(now - 5_000) },
      ],
    });

    const result = await activity.processPendingMediaJobs();

    // No payload in Redis (redisMock.get → null) → the 120s env floor + 60s grace.
    expect(aiSettings.claimMediaJobStatus).toHaveBeenCalledWith(
      'org-1',
      'stuck',
      ['processing'],
      'failed',
      expect.objectContaining({ error: expect.stringContaining('wall-clock budget') }),
    );
    expect(aiSettings.claimMediaJobStatus).not.toHaveBeenCalledWith(
      'org-1',
      'fresh',
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
    expect(aiSettings.updateMediaJob).not.toHaveBeenCalled();
    // A stuck job is failed, never re-dispatched or re-rendered.
    expect(h.send).not.toHaveBeenCalled();
    expect(videoRender.processVideoRender).not.toHaveBeenCalled();
    expect(result.failed).toBe(1);
  });

  it('keeps a stuck processing job alive while it is still within the payload-derived budget', async () => {
    const now = Date.now();
    // 60s @ 30fps, no dims in the payload (1 MP fallback) → 450s budget (+ 60s
    // grace): a 200s-old job is still inside it, even though it is past the bare
    // 120s env floor.
    redisMock.get.mockResolvedValueOnce(
      JSON.stringify({ organizationId: 'org-1', composition: { durationMs: 60_000, fps: 30 } }),
    );
    const { activity, aiSettings } = makeActivity({
      pending: [
        { id: 'long', provider: 'chromium-ffmpeg', model: null, organizationId: 'org-1', status: 'processing', updatedAt: new Date(now - 200_000) },
      ],
    });

    const result = await activity.processPendingMediaJobs();

    expect(aiSettings.updateMediaJob).not.toHaveBeenCalled();
    expect(result.failed).toBe(0);
  });

  it('does not overwrite a local render that completed after the sweep sampled it', async () => {
    const now = Date.now();
    const { activity, aiSettings } = makeActivity({
      // The pending-row read sampled this job as `processing`...
      pending: [
        { id: 'done', provider: 'chromium-ffmpeg', model: null, organizationId: 'org-1', status: 'processing', updatedAt: new Date(now - 10 * 60_000) },
      ],
      // ...but it completed while the sweep was reading its wall-clock budget.
      jobsById: {
        done: { id: 'done', provider: 'chromium-ffmpeg', organizationId: 'org-1', status: 'completed' },
      },
    });

    const result = await activity.processPendingMediaJobs();

    // Stomping `completed` with `failed` would leave a failed job pointing at a
    // live artifact — the same contradiction KAN-1804 fixed for exports.
    expect(aiSettings.updateMediaJob).not.toHaveBeenCalled();
    expect(result.failed).toBe(0);
  });
});
