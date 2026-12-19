import { Injectable, Logger, Optional } from '@nestjs/common';
import { MediaJobLifecycleService, isLocalRenderJob } from '@postmill-ai/nestjs-libraries/database/prisma/media-providers/media-job-lifecycle.service';
import { AiSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/ai-settings/ai-settings.service';
import { VideoRenderService, NO_CREDIT, computeRenderTimeoutMs } from '@postmill-ai/nestjs-libraries/media/design-render/video-render.service';
import { SubscriptionService } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/subscription.service';
import { OrganizationService } from '@postmill-ai/nestjs-libraries/database/prisma/organizations/organization.service';
import { inngest, isInngestEnabled } from '@postmill-ai/nestjs-libraries/inngest/inngest.client';
import { getRenderConcurrency, getRenderTimeoutMs } from '@postmill-ai/nestjs-libraries/media/design-render/render-config';
import { renderPayloadKey } from '@postmill-ai/nestjs-libraries/media/design-render/render-progress';
import {
  DESIGN_EXPORT_PROVIDER,
  DESIGN_EXPORT_EVENT,
  DESIGN_EXPORT_TIMEOUT_MS,
  designExportEventId,
} from '@postmill-ai/nestjs-libraries/media/design-export/design-export.service';
import { DesignExportActivity } from '@postmill-ai/nestjs-libraries/inngest/activities/design-export.activity';
import { ioRedis } from '@postmill-ai/nestjs-libraries/redis/redis.service';
import { mapWithConcurrency } from '@postmill-ai/nestjs-libraries/utils/concurrency';
import { VideoThumbnailService } from '@postmill-ai/nestjs-libraries/media/video-thumbnail.service';
import { TemplateStoreSubmissionService } from '@postmill-ai/nestjs-libraries/database/prisma/template-store/template-store-submission.service';
import { Organization } from '@prisma/client';
import {
  DESIGN_BULK_CREATE_OPERATION,
  DesignBulkCreateService,
} from '@postmill-ai/nestjs-libraries/media/design-render/design-bulk-create.service';

// Polling fallback for async media generations (§11.2): the sweep selects pending
// jobs and fans them out via `media/poll-job` Inngest events; local renders are
// re-enqueued to the concurrency-capped `media/render` function. Never throws — a
// sweep failure must not crash the workflow.
@Injectable()
export class MediaJobsActivity {
  private readonly logger = new Logger(MediaJobsActivity.name);
  private _inlineRenderTimeoutMs = MediaJobsActivity.INLINE_RENDER_TIMEOUT_MS;

  constructor(
    private _lifecycle: MediaJobLifecycleService,
    private _aiSettings: AiSettingsService,
    private _videoRenderService: VideoRenderService,
    private _subscriptionService: SubscriptionService,
    private _organizationService: OrganizationService,
    private _designExportActivity: DesignExportActivity,
    private _designBulkCreateService: DesignBulkCreateService,
    private _videoThumbnailService: VideoThumbnailService,
    @Optional() private _templateStoreSubmissions?: TemplateStoreSubmissionService,
  ) {}

  /**
   * A still-pending local render is only re-enqueued once it has been pending longer than this
   * (its original `media/render` event was likely lost). Freshly-enqueued jobs — including ones
   * legitimately waiting behind the `concurrency:3` cap — are left alone, so the sweep does not
   * stack a duplicate run for every job every minute.
   */
  private static readonly STALE_RENDER_MS = 90_000;

  /** Cap the inline fallback so one hanging render cannot freeze the sweep. */
  private static readonly INLINE_RENDER_TIMEOUT_MS = 5 * 60 * 1000;

  /** Grace on top of a render's own wall-clock budget before a stuck `processing` job is declared dead. */
  private static readonly STUCK_PROCESSING_GRACE_MS = 60_000;

  /** True once a still-pending local render has waited past STALE_RENDER_MS. */
  private isStaleRender(job: { updatedAt?: Date | string | null; createdAt?: Date | string | null }): boolean {
    const ts = job.updatedAt ?? job.createdAt;
    if (!ts) return true;
    return Date.now() - new Date(ts).getTime() > MediaJobsActivity.STALE_RENDER_MS;
  }

  /**
   * Wall-clock budget for a local render sitting in `processing`: the same
   * computeRenderTimeoutMs the runner enforces (derived from the surviving
   * Redis payload), or the env floor when the payload is already gone.
   */
  private async stuckRenderBudgetMs(job: { id: string; model?: string | null }): Promise<number> {
    if (job.model !== 'local/ffmpeg-merge') {
      try {
        const raw = await ioRedis.get(renderPayloadKey(job.id));
        if (raw) {
          const input = JSON.parse(raw);
          const composition = input.composition || {};
          return computeRenderTimeoutMs(
            composition.durationMs || 10000,
            input.fps || composition.fps || 30,
            typeof input.scale === 'number' && input.scale > 0 ? input.scale : 1,
            composition.width || 0,
            composition.height || 0,
          );
        }
      } catch {
        /* fall through to the env floor */
      }
    }
    return getRenderTimeoutMs();
  }

  /**
   * Generate + persist a video file's thumbnail (invoked by the
   * `media/video-thumbnail.generate` Inngest handler). Fail-soft — a video
   * that cannot be decoded keeps a null thumbnail; the preview self-heal
   * path can retry on demand.
   */
  async generateVideoThumbnail(
    organizationId: string,
    fileId: string
  ): Promise<void> {
    await this._videoThumbnailService.generateForFile(organizationId, fileId);
  }

  /**
   * Poll a single pending media job (invoked by the `media/poll-job` Inngest handler).
   */
  async processPollJob(jobId: string): Promise<void> {
    try {
      await this._lifecycle.processJob(jobId);
    } catch (err) {
      // Non-fatal: the next sweep / poll will retry until the job times out.
      this.logger.warn(`Media poll-job error for ${jobId}: ${(err as Error).message}`);
    }
  }

  /**
   * Process one local render job (invoked by the concurrency-limited `media-render`
   * Inngest function). Renders only a `pending` job; a `completed` job that still
   * carries `creditDueAt` is metered idempotently so a retry after a failed credit
   * insert repairs the missing credit instead of returning at a pending-only guard.
   */
  async processRenderJob(jobId: string): Promise<void> {
    const job = await this._aiSettings.getMediaJobByIdUnscoped(jobId);
    if (!job || !isLocalRenderJob(job)) return;

    const org = await this._organizationService.getOrgById(job.organizationId);
    if (!org) {
      this.logger.warn(`Render ${jobId}: organization ${job.organizationId} not found`);
      return;
    }

    // A retried/re-dispatched job that already completed still needs to be metered:
    // the completion write happens before the credit insert, so a failed insert (or
    // a crash in that window) leaves the job `completed` with `creditDueAt` set. The
    // insert is keyed by job id, so an already-metered job resolves to its existing
    // credit row. Legacy jobs completed by an earlier build never carry the flag.
    if (job.status === 'completed') {
      await this.chargeCompletedRender(org, job);
      return;
    }

    // A job that is processing (another runner owns it) or terminal-failed must not
    // render or charge here.
    if (job.status !== 'pending') {
      return;
    }

    // Set the durable debt before the render can complete. If the credit insert then
    // fails (or the process dies in that window), the job stays `completed` with the
    // flag set, so a retry or the minutely sweep repairs the missing credit.
    if (job.creditType !== NO_CREDIT) {
      await this._aiSettings.markMediaJobCreditDue(jobId);
    }

    let completionOwned = false;
    if (job.model === 'local/ffmpeg-merge') {
      completionOwned = (await this._videoRenderService.processMergeRender(jobId)) === true;
    } else if (job.provider === 'chromium-ffmpeg') {
      completionOwned = (await this._videoRenderService.processVideoRender(jobId)) === true;
    }

    const after = await this._aiSettings.getMediaJobByIdUnscoped(jobId);
    // Already terminal-failed (the render recorded its own error): return
    // cleanly. Throwing here would burn every Inngest retry on a job whose
    // retry cannot render (the render gates on pending).
    if (after?.status === 'failed') {
      return;
    }
    if (!after || after.status !== 'completed') {
      throw new Error(
        `Render ${jobId} did not complete (status: ${after?.status ?? 'missing'})`
      );
    }

    // Only the caller that performed the terminal `landing → completed` compare-and-set
    // charges. If the stale-landing sweep recovered this artifact while the live render
    // was finishing, the render reports `completionOwned === false` and the sweep's
    // recovery charge is the only one.
    if (completionOwned) {
      await this.chargeCompletedRender(org, after);
    }
  }

  /**
   * Charge one video_export credit for a confirmed-completed render, then clear the
   * credit-due flag. The insert is a plain write (NOT the $transaction-wrapped
   * useCredit: an interactive transaction's ~5s timeout would abort a multi-second/
   * minute render and roll the charge back). Idempotency comes from the Credits
   * `(jobId, type)` unique key: a retry that races or follows a committed insert
   * returns the existing row instead of charging twice. Clearing after the insert
   * keeps the reconciliation sweep selecting the job until the credit is durably
   * present.
   *
   * A job without `creditDueAt` was already metered or was completed by a legacy
   * build, so it is never charged retroactively. `creditType: 'none'` (NO_CREDIT —
   * template animated previews) is never charged. The sentinel exists because every
   * other local render (design exports and merges, both `video_export`) IS charged:
   * a null-means-free rule would silently unmeter them.
   */
  private async chargeCompletedRender(
    org: Organization,
    job: { id: string; creditType?: string | null; creditDueAt?: Date | null },
  ): Promise<void> {
    if (job.creditType === NO_CREDIT || !job.creditDueAt) return;
    await this._subscriptionService.recordCredit(org, 'video_export', job.id);
    await this._aiSettings.clearMediaJobCreditDue(org.id, job.id);
  }

  async processPendingMediaJobs(): Promise<{ processed: number; completed: number; failed: number }> {
    const result = { processed: 0, completed: 0, failed: 0 };

    // §3.1 crash-recovery: reclaim any jobs stranded in the transient `landing` state.
    try {
      await this._lifecycle.reclaimStaleLandingJobs();
    } catch (err) {
      this.logger.warn(`Stale-landing reclaim failed: ${(err as Error).message}`);
    }

    // KAN-2530: deliver ready notices/thumbnails for completed jobs whose post-completion
    // state was persisted but never confirmed delivered (failed read or worker restart).
    try {
      const reconciled = await this._lifecycle.reconcilePendingPostCompletions();
      result.processed += reconciled;
      result.completed += reconciled;
    } catch (err) {
      this.logger.warn(`Post-completion reconciliation failed: ${(err as Error).message}`);
    }

    // §6.2 crash-recovery: finish extra-artifact batches whose fan-out died mid-loop. The
    // primary is already `completed`, so the pending/processing pass below never sees them.
    try {
      await this._lifecycle.resumePendingExtraArtifactBatches();
    } catch (err) {
      this.logger.warn(`Extra-artifact batch resume failed: ${(err as Error).message}`);
    }

    // Failed Bulk Create jobs whose rollback lease was still held when the
    // bounded sweep wait expired are retried here without blocking this pass.
    try {
      const resume = (
        this._designBulkCreateService as unknown as {
          resumeStuckBulkCreateCleanups?: () => Promise<number>;
        }
      ).resumeStuckBulkCreateCleanups;
      if (typeof resume === 'function') {
        await resume.call(this._designBulkCreateService);
      }
    } catch (err) {
      this.logger.warn(`Bulk Create cleanup retry failed: ${(err as Error).message}`);
    }

    try {
      const pending = await this._aiSettings.getPendingMediaJobs(100);
      const localJobs: typeof pending = [];
      const pollJobs: typeof pending = [];
      const stuckJobs: typeof pending = [];
      const exportJobs: typeof pending = [];
      const stuckExportJobs: typeof pending = [];

      for (const job of pending) {
        // `.pdesign` exports are local-compute too, but through their own
        // event/activity — they must never land in pollJobs (the provider-kernel
        // poll path would fail them as an unknown provider).
        if (job.provider === DESIGN_EXPORT_PROVIDER) {
          if (job.status === 'processing') {
            stuckExportJobs.push(job);
          } else if (this.isStaleRender(job)) {
            exportJobs.push(job);
          }
        } else if (isLocalRenderJob(job)) {
          if (job.status === 'processing') {
            stuckJobs.push(job);
          } else if (this.isStaleRender(job)) {
            localJobs.push(job);
          }
        } else {
          pollJobs.push(job);
        }
      }

      // A runner that crashed mid-render leaves the job `processing` forever —
      // its own catch never ran to fail it, and processRenderJob only renders
      // `pending` jobs, so the status poller would wait indefinitely. The
      // render itself is wall-clock capped, so anything past that budget +
      // grace is dead: fail it so the user sees the failure and can retry.
      //
      // Confirm-and-fail in one conditional write: the job sampled above may
      // have completed (or been failed) since, and an unconditional update
      // would overwrite a finished render — leaving a `failed` row pointing at
      // a live artifact while the member was just told it is ready.
      for (const job of stuckJobs) {
        const since = new Date(job.updatedAt ?? job.createdAt ?? 0).getTime();
        const budgetMs =
          (await this.stuckRenderBudgetMs(job)) +
          MediaJobsActivity.STUCK_PROCESSING_GRACE_MS;
        if (Date.now() - since <= budgetMs) continue;
        try {
          const failed = await this._aiSettings.claimMediaJobStatus(
            job.organizationId,
            job.id,
            ['processing'],
            'failed',
            { error: 'Render exceeded its wall-clock budget with no live runner' },
          );
          if (failed !== 1) {
            this.logger.log(
              `Render ${job.id} finished before the sweep could fail it; leaving its outcome alone`,
            );
            continue;
          }
          result.processed++;
          result.failed++;
          this.logger.warn(
            `Render ${job.id} failed: stuck in processing beyond ${budgetMs}ms`,
          );
        } catch (err) {
          this.logger.warn(
            `Failing stuck render ${job.id} failed: ${(err as Error).message}`,
          );
        }
      }

      // A crashed export runner strands the job in `processing` the same way —
      // fail it past the fixed export budget (no payload-derived budget here:
      // exports are storage-I/O bound, not frame-scaled). The extra grace margin
      // keeps a live-but-large export (or one that finished between this sweep's
      // pending-row read and here) from being declared dead on the bare budget.
      for (const job of stuckExportJobs) {
        const since = new Date(job.updatedAt ?? job.createdAt ?? 0).getTime();
        const budgetMs =
          DESIGN_EXPORT_TIMEOUT_MS + MediaJobsActivity.STUCK_PROCESSING_GRACE_MS;
        if (Date.now() - since <= budgetMs) continue;
        try {
          const error = 'Export exceeded its wall-clock budget with no live runner';
          if (job.operation === DESIGN_BULK_CREATE_OPERATION) {
            // A Bulk Create runner that died owns designs/files written before
            // the crash and never reaches its own catch. Fail the row and tell
            // the initiator what is left in Files (KAN-1805); the dialog poll
            // stopped with the runner. A lost claim means it finished (or was
            // failed) while the sweep was deciding — do not overwrite that.
            const failed =
              await this._designBulkCreateService.failStuckBulkCreate(
                job,
                error
              );
            result.processed++;
            if (failed) {
              result.failed++;
              this.logger.warn(`Design export ${job.id} failed: stuck in processing`);
            }
            continue;
          }
          // Atomic confirm-and-fail: the sampled row may have completed (or been
          // failed by another sweep) since the pending read, so only a job that is
          // STILL `processing` is dead. A conditional write — not a separate read
          // then update — closes the race against a runner finishing right now, so
          // the member gets exactly one outcome.
          let claimedCleanup = false;
          try {
            const failed = await this._aiSettings.claimMediaJobStatus(
              job.organizationId,
              job.id,
              ['processing'],
              'failed',
              { error, artifactUrl: null },
            );
            if (failed !== 1) {
              this.logger.log(
                `Design export ${job.id} finished before the sweep could fail it; leaving its outcome alone`,
              );
              continue;
            }
            claimedCleanup = true;
            // The initiating member's poll is long gone by now; the sweep owns
            // the user-facing outcome for a dead runner.
            await this._designExportActivity.notifyExportFailed(job, error);
            result.processed++;
            result.failed++;
            this.logger.warn(`Design export ${job.id} failed: stuck in processing`);
          } catch (err) {
            // The conditional write may have committed before the client threw;
            // cleanup re-reads the row, so it only removes a genuinely failed job.
            claimedCleanup = true;
            this.logger.warn(`Failing stuck export ${job.id} failed: ${(err as Error).message}`);
          }
          if (claimedCleanup) {
            await this._designExportActivity.discardArtifact(
              job.organizationId,
              job.id,
            );
          }
        } catch (err) {
          this.logger.warn(
            `Failing stuck export ${job.id} failed: ${(err as Error).message}`,
          );
        }
      }

      // Still-pending exports: re-enqueue via their own event (idempotent — the
      // activity no-ops once status != pending), or run inline through the same
      // concurrency knob when Inngest is off. Route through DesignExportActivity
      // even inline: it branches by operation, so a `design-bulk-create` job is
      // processed from its own payload instead of being failed as an expired
      // `.pdesign` export by `DesignExportService.processExport`.
      if (exportJobs.length > 0) {
        if (isInngestEnabled()) {
          for (const job of exportJobs) {
            await inngest.send({
              name: DESIGN_EXPORT_EVENT,
              id: designExportEventId(job.id),
              data: { jobId: job.id },
            });
          }
          result.processed += exportJobs.length;
        } else {
          await mapWithConcurrency(exportJobs, getRenderConcurrency(), async (job) => {
            try {
              await this._withTimeout(
                this._designExportActivity.processExportJob(job.id),
                DESIGN_EXPORT_TIMEOUT_MS,
                `Inline export timeout for ${job.id}`,
              );
              result.processed++;
              result.completed++;
            } catch (err) {
              result.processed++;
              result.failed++;
              this.logger.warn(`Inline export error for ${job.id}: ${(err as Error).message}`);
            }
          });
        }
      }

      // Fan out external-provider polling via events.
      if (pollJobs.length > 0) {
        if (isInngestEnabled()) {
          for (const job of pollJobs) {
            await inngest.send({
              name: 'media/poll-job',
              // Deterministic id dedupes against other sweeps within the same minute.
              id: `media-poll-${job.id}-${Math.floor(Date.now() / 60000)}`,
              data: { jobId: job.id },
            });
          }
        }
        result.processed += pollJobs.length;
      }

      // Local renders are processed by the concurrency-limited `media/render` Inngest
      // function. This sweep is a safety net: re-enqueue any still-pending local render
      // (idempotent — processRenderJob no-ops once status != pending). When Inngest is off
      // there is no event consumer, so render inline through a host semaphore that holds the
      // same 3-concurrent cap, with a per-job timeout so a hanging render cannot freeze the sweep.
      if (localJobs.length > 0) {
        if (isInngestEnabled()) {
          for (const job of localJobs) {
            await inngest.send({
              name: 'media/render',
              id: `media-render-${job.id}-${Math.floor(Date.now() / 60000)}`,
              data: {
                jobId: job.id,
                op: job.model === 'local/ffmpeg-merge' ? 'merge' : 'design',
              },
            });
          }
          result.processed += localJobs.length;
        } else {
          await mapWithConcurrency(localJobs, getRenderConcurrency(), async (job) => {
            try {
              await this._withTimeout(
                this.processRenderJob(job.id),
                this._inlineRenderTimeoutMs,
                `Inline render timeout for ${job.id}`,
              );
              result.processed++;
              result.completed++;
            } catch (err) {
              result.processed++;
              result.failed++;
              this.logger.warn(
                `Inline render error for ${job.id}: ${(err as Error).message}`,
              );
            }
          });
        }
      }

      // Repair completed renders whose post-completion credit insert failed. This is
      // the durable backstop for a retry whose event was lost/exhausted; the credit-due
      // flag keeps only genuinely unmetered jobs in the set, and the per-job unique key
      // makes the insert a no-op for an already-metered job.
      await this.reconcileCompletedRenderMetering();

      if (this._templateStoreSubmissions) {
        await this._templateStoreSubmissions.processPending();
      }

      if (result.processed > 0) {
        this.logger.log(
          `media jobs sweep: processed=${result.processed} completed=${result.completed} failed=${result.failed}`,
        );
      }
    } catch (err) {
      this.logger.warn(`media jobs sweep failed: ${(err as Error).message}`);
    }

    return result;
  }

  /**
   * Charge completed chargeable renders that still carry `creditDueAt`. Never throws:
   * a reconciliation failure must not crash the sweep, and the next minute retries.
   */
  private async reconcileCompletedRenderMetering(): Promise<void> {
    let jobs: Array<{ id: string; organizationId: string }>;
    try {
      jobs = await this._aiSettings.getUnmeteredCompletedRenderJobs(100);
    } catch (err) {
      this.logger.warn(
        `Unmetered completed render lookup failed: ${(err as Error).message}`,
      );
      return;
    }

    for (const job of jobs) {
      try {
        await this._subscriptionService.recordCredit(
          job.organizationId,
          'video_export',
          job.id,
        );
        await this._aiSettings.clearMediaJobCreditDue(job.organizationId, job.id);
        this.logger.warn(
          `Recorded missing video_export credit for completed render ${job.id}`,
        );
      } catch (err) {
        this.logger.warn(
          `Reconciling video_export credit for ${job.id} failed: ${(err as Error).message}`,
        );
      }
    }
  }

  private _withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
    const timeout = new Promise<never>((_, reject) => {
      const timer = setTimeout(() => reject(new Error(message)), ms);
      if (timer.unref) timer.unref();
    });
    return Promise.race([promise, timeout]);
  }
}
