import { Injectable, Logger } from '@nestjs/common';
import { AIMediaJob } from '@prisma/client';
import { AiSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/ai-settings/ai-settings.service';
import { OrgMediaProviderSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/media-providers/org-media-provider-settings.service';
import { ProviderResolutionService } from '@postmill-ai/nestjs-libraries/providers/provider-resolution.service';
import { MediaArtifactMetadata } from '@postmill-ai/nestjs-libraries/media/media-provider-adapter.interface';
import { mediaJobWebhookToken } from '@postmill-ai/nestjs-libraries/media/media-job-token';
import { StorageService } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service';
import { FileService } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.service';
import { NotificationService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification.service';
import { RedisService } from '@postmill-ai/nestjs-libraries/redis/redis.service';
import { safeFetch } from '@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch';
import {
  redactError,
  upstreamKindFromText,
  type UpstreamErrorKind,
} from '@postmill-ai/provider-kernel';
import { readResponseCapped } from '@postmill-ai/nestjs-libraries/utils/capped-stream';
import { applyAudioOutroFade } from '@postmill-ai/nestjs-libraries/media/audio-outro-fade';
import { VideoThumbnailService } from '@postmill-ai/nestjs-libraries/media/video-thumbnail.service';
import { fromBuffer } from '@postmill-ai/nestjs-libraries/upload/file-type.compat';
import { prepareVideoArtifact } from '@postmill-ai/nestjs-libraries/media/video-artifact';
import {
  reelFarmSlideshowOptions,
  transformReelFarmSlideshow,
} from '@postmill-ai/nestjs-libraries/media/reelfarm-slideshow-completion';

// AIMediaJob has no dedicated provider-job-id column; while a job is pending the
// provider's external reference is stored in `artifactUrl` under this scheme and is
// replaced by the final stored-artifact URL on completion.
const PENDING_REF_PREFIX = 'pending://';

// Async jobs run 3–30 minutes (§11.2); anything older than this is dead.
const JOB_TIMEOUT_MS = 24 * 60 * 60 * 1000;

// §3.1 crash-recovery: a job sits in the transient `landing` state only for the duration of
// one completeJob (a bounded download + storage write — seconds to ~1 min). If it's still
// `landing` after this, the worker that claimed it crashed mid-completion; reclaim it. Set
// well beyond the worst-case completeJob so a slow-but-live completion is never reclaimed.
const LANDING_STALE_MS = 10 * 60 * 1000;

// Defensive cap when downloading provider artifacts.
const MAX_ARTIFACT_BYTES = 512 * 1024 * 1024;

// §6.2: bound the sibling fan-out for a single provider job (e.g. a music provider
// returning many takes) so a runaway/malicious `extraArtifactUrls` can't spawn an
// unbounded set of sibling downloads + File rows.
const MAX_EXTRA_ARTIFACTS = 8;

// The cap bounds storage work, not billing: the provider charges for every artifact it
// returned. Over-cap artifacts are reported as not saved with this reason so the batch
// notice accounts for the full paid set instead of only the attempted prefix.
const EXTRA_ARTIFACTS_CAP_REASON = `the batch exceeded the ${MAX_EXTRA_ARTIFACTS}-extra-artifact limit.`;

// §6.2 crash-recovery: how many resume passes may treat an unknown-state sibling error (a thrown
// read/create/claim) as retryable before the batch is reported with that reason and released.
// Bounds a permanently failing batch so it cannot occupy the sweep forever.
export const MAX_EXTRA_ARTIFACT_BATCH_ATTEMPTS = 5;

function canonicalTerminalMessage(error: string): string {
  return redactError(error, 900)
    .replace(/\{[\s\S]*\}/g, '[provider JSON omitted]')
    .replace(/\[\s*(?:\{|"|-?\d|true\b|false\b|null\b)[\s\S]*\]/g, '[provider JSON omitted]')
    .replace(
      /((?:api[_-]?key|authorization|access[_-]?token|secret|password)\s*[:=]\s*)[^\s,;]+/gi,
      '$1[REDACTED]',
    )
    .replace(/((?<!invalid\s)(?<!\.)\b(?:prompt|request body)\s*[:=]\s*)[\s\S]*/gi, '$1[REDACTED]');
}

// Turn a stored sibling error (plain text, or the structured `{ message, kind, settingsUrl }`
// envelope from a quota failure) into a short sentence safe to show in a notification. The
// lifecycle records storage failures on the sibling row; without quoting it back the batch
// notice can only say a paid extra disappeared.
function extraArtifactFailureReason(raw?: string | null): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) return 'an unexpected storage error';
  let message = trimmed;
  try {
    const parsed = JSON.parse(trimmed) as { message?: unknown };
    if (parsed && typeof parsed.message === 'string' && parsed.message.trim()) {
      message = parsed.message;
    }
  } catch {
    // Plain-text error, use as-is.
  }
  // Reuse the terminal-failure canonicalizer: it redacts credentials/URL signatures and
  // strips provider JSON or prompts before the text reaches a notification.
  const canonical = canonicalTerminalMessage(
    message.replace(/^Failed to store generated artifact:\s*/i, ''),
  )
    .slice(0, 200)
    .trim();
  return canonical || 'an unexpected storage error';
}

// 'stt' jobs are created already-complete (transcript stored inline via
// completeJobWithBuffer), so they never enter the async poll path — but the type must
// admit them so the Deepgram studio can record transcript history as media jobs.
type AsyncOperation = 'video' | 'audio' | 'avatar' | 'image' | 'stt' | 'slide' | 'caption' | 'video-bg' | 'video-upscale' | 'design-export' | 'design-bulk-create';

// §6.2 crash-recovery: the durable extra-artifact fan-out plan stored on the completed PRIMARY
// job (`AIMediaJob.extraArtifactsJson`). `urls` is the attemptable prefix (bounded by the cap)
// and `total` is the full provider-returned batch, so a resumed sweep reports the same counts
// as the process that first completed the primary. `finalizing` is the compare-and-swap
// tombstone that elects one notifier after every sibling has reached a terminal state.
interface ExtraArtifactBatchPlan {
  urls: string[];
  total: number;
  metadata?: MediaArtifactMetadata;
  finalizing?: boolean;
  // Resume passes that ended on an unknown-state sibling error (a thrown read/create/claim).
  // Bounded by MAX_EXTRA_ARTIFACT_BATCH_ATTEMPTS so a permanently failing batch is eventually
  // reported instead of being retried forever.
  attempts?: number;
}

function serializeExtraArtifactBatch(
  urls: string[],
  metadata?: MediaArtifactMetadata,
): string {
  const plan: ExtraArtifactBatchPlan = {
    urls: urls.slice(0, MAX_EXTRA_ARTIFACTS),
    total: urls.length,
    ...(metadata ? { metadata } : {}),
  };
  try {
    return JSON.stringify(plan);
  } catch {
    // Metadata that cannot be serialized must never fail the primary's completion — the plan
    // (URLs + count) is what makes the batch recoverable.
    return JSON.stringify({ urls: plan.urls, total: plan.total });
  }
}

function parseExtraArtifactBatch(raw?: string | null): ExtraArtifactBatchPlan | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ExtraArtifactBatchPlan> | null;
    if (!parsed || !Array.isArray(parsed.urls)) return null;
    const urls = parsed.urls.filter((url): url is string => typeof url === 'string' && !!url);
    const total = typeof parsed.total === 'number' && parsed.total >= urls.length
      ? parsed.total
      : urls.length;
    return {
      urls: urls.slice(0, MAX_EXTRA_ARTIFACTS),
      total,
      ...(parsed.metadata && typeof parsed.metadata === 'object'
        ? { metadata: parsed.metadata as MediaArtifactMetadata }
        : {}),
      ...(parsed.finalizing === true ? { finalizing: true } : {}),
      ...(typeof parsed.attempts === 'number' &&
      Number.isFinite(parsed.attempts) &&
      parsed.attempts > 0
        ? { attempts: Math.floor(parsed.attempts) }
        : {}),
    };
  } catch {
    return null;
  }
}

// Deterministic sibling id: a resume/replay of the same primary must address the SAME row for
// each extra index, so a crash between creating and completing a sibling can neither duplicate
// a File row nor orphan a pending job.
function extraArtifactSiblingId(primaryId: string, index: number): string {
  return `${primaryId}-x${index}`;
}

const OPERATION_FOLDER: Record<string, string> = {
  image: 'images',
  video: 'video',
  avatar: 'video',
  audio: 'audio',
  tts: 'audio',
  document: 'documents',
  stt: 'documents',
  slide: 'video',
  caption: 'video',
  'video-bg': 'video',
  'video-upscale': 'video',
};

const OPERATION_MEDIA_TYPE: Record<string, string> = {
  image: 'image',
  video: 'video',
  avatar: 'video',
  audio: 'audio',
  tts: 'audio',
  stt: 'document',
  slide: 'video',
  caption: 'video',
  'video-bg': 'video',
  'video-upscale': 'video',
};

const MIME_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'video/x-m4v': 'm4v',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/wav': 'wav',
  'text/plain': 'txt',
  'application/json': 'json',
};

function classifyStoredMedia(mime: string, operation: string): string {
  const operationType = OPERATION_MEDIA_TYPE[operation] || 'other';
  // GIF/WebP remain in their operation category so Designer/video jobs keep
  // their existing thumbnail and playback behavior.
  if (mime === 'image/gif' || mime === 'image/webp') return operationType;
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('text/') || mime.startsWith('application/')) {
    return mime === 'application/octet-stream' ? operationType : 'document';
  }
  return operationType;
}

// The storage adapters sniff magic bytes and name the stored object
// `<id>.<sniffed-ext>`. When the detected/supplied MIME_EXT lookup misses
// (providers often serve artifacts as application/octet-stream), take the
// extension from the adapter's final path so the File name matches the stored
// URL (`.mp4`, not `.bin`).
function extFromStoredPath(path: string): string | null {
  const fileName = (path.split('?')[0].split('#')[0].split('/').pop() || '');
  const match = /\.([a-z0-9]{2,5})$/i.exec(fileName);
  return match ? match[1].toLowerCase() : null;
}

export interface StoredArtifact {
  mediaId: string;
  path: string;
  fileSize: number;
  mediaType: string;
}

@Injectable()
export class MediaJobLifecycleService {
  private readonly _logger = new Logger(MediaJobLifecycleService.name);

  constructor(
    private _aiSettings: AiSettingsService,
    private _orgMediaProviderSettings: OrgMediaProviderSettingsService,
    private _resolution: ProviderResolutionService,
    private _storageService: StorageService,
    private _fileService: FileService,
    private _notificationService: NotificationService,
    private _videoThumbnailService: VideoThumbnailService,
    private _redis: RedisService,
  ) {}

  // ── Job creation / provider-reference tracking ──

  async createPendingJob(params: {
    id?: string;
    organizationId: string;
    userId?: string;
    provider: string;
    operation: AsyncOperation;
    costUsd?: number;
    creditType?: string;
    folderId?: string | null;
    model?: string | null;
    version?: string | null;
    inputJson?: string | null;
  }): Promise<AIMediaJob> {
    return this._aiSettings.createMediaJob({
      id: params.id,
      organizationId: params.organizationId,
      userId: params.userId,
      provider: params.provider,
      operation: params.operation,
      status: 'pending',
      costUsd: params.costUsd,
      creditType: params.creditType,
      folderId: params.folderId,
      model: params.model,
      version: params.version ?? 'v1',
      inputJson: params.inputJson,
    });
  }

  // Webhook completion URL (§11.2) — unguessable (HMAC token) and org-bound.
  // Returns undefined when no backend base URL is configured (polling still covers it).
  // Only a public HTTPS base produces a webhook: providers (e.g. Replicate) reject
  // non-HTTPS webhook URLs with a 422, and a webhook pointed at http/localhost can
  // never be delivered anyway. For those bases we omit the webhook and let the
  // polling sweep / per-request poll complete the job.
  webhookUrlFor(jobId: string, organizationId: string): string | undefined {
    const base = process.env.NEXT_PUBLIC_BACKEND_URL;
    if (!base) return undefined;
    let parsed: URL;
    try {
      parsed = new URL(base);
    } catch {
      return undefined;
    }
    if (parsed.protocol !== 'https:') return undefined;
    try {
      const token = mediaJobWebhookToken(jobId, organizationId);
      return `${base.replace(/\/+$/, '')}/media-jobs/webhook/${jobId}/${token}`;
    } catch {
      return undefined;
    }
  }

  async attachProviderJob(
    jobId: string,
    providerJobId: string,
    organizationId: string,
  ): Promise<void> {
    await this._aiSettings.updateMediaJob(organizationId, jobId, {
      artifactUrl: `${PENDING_REF_PREFIX}${providerJobId}`,
    });
  }

  providerJobRef(job: AIMediaJob): string | null {
    if (job.artifactUrl?.startsWith(PENDING_REF_PREFIX)) {
      return job.artifactUrl.slice(PENDING_REF_PREFIX.length);
    }
    return null;
  }

  getJob(jobId: string, organizationId: string): Promise<AIMediaJob | null> {
    return this._aiSettings.getMediaJobById(organizationId, jobId);
  }

  // Unscoped lookup used only by the webhook controller to obtain the organizationId
  // bound to the HMAC token. The caller must verify the token before acting on the row.
  getJobUnscoped(jobId: string): Promise<AIMediaJob | null> {
    return this._aiSettings.getMediaJobByIdUnscoped(jobId);
  }

  // ── Completion paths ──

  // Single completion driver, used by both the webhook endpoint (as a trigger — the
  // webhook body is never trusted for the artifact; the provider's status API is the
  // source of truth) and the polling sweep.
  async processJob(jobId: string): Promise<'pending' | 'completed' | 'failed' | 'skipped'> {
    // Initial unscoped read: this entry point only has a job id. Ownership is enforced
    // by the webhook HMAC token upstream, or by the row's organizationId for every
    // downstream update. All other reads use the scoped `getMediaJobById`.
    const job = await this._aiSettings.getMediaJobByIdUnscoped(jobId);
    if (!job || (job.status !== 'pending' && job.status !== 'processing')) return 'skipped';

    if (Date.now() - job.createdAt.getTime() > JOB_TIMEOUT_MS) {
      if (!(await this._claimForCompletion(job.id, job.organizationId))) return 'skipped';
      await this.failJob(job, 'Job timed out waiting for the provider');
      return 'failed';
    }

    const providerJobId = this.providerJobRef(job);
    if (!providerJobId) return 'skipped';

    // includeDisabled: an in-flight render submitted while the provider was
    // enabled must COMPLETE even if the org disables the provider mid-render —
    // polling/downloading costs nothing new, and failing would discard paid work.
    // New generations are blocked at the entry points (studio/HeyGen/chat-tool),
    // so this cannot start fresh spend. Null here = row genuinely gone.
    const config = await this._orgMediaProviderSettings.getConfigForProvider(
      job.organizationId,
      job.provider,
      undefined,
      { includeDisabled: true },
    );
    if (!config) {
      if (!(await this._claimForCompletion(job.id, job.organizationId))) return 'skipped';
      await this.failJob(job, `Provider "${job.provider}" is no longer configured`);
      return 'failed';
    }

    let adapter;
    try {
      adapter = this._resolution.resolveMedia(job.provider, {
        // 4.10: an in-flight render must be polled through the version it was
        // CREATED under (pinned on the job row) — not the config's current
        // version, which may have been upgraded mid-render and parse the
        // namespaced `<op>:<id>` provider ref differently.
        version: job.version ?? config.version ?? 'v1',
        credentials: config.credentials,
        orgId: job.organizationId,
      });
    } catch (err) {
      // Unknown/retired provider version throws — fail the job cleanly instead of
      // leaving it pending until the 24h timeout (and 500-ing the webhook path).
      if (!(await this._claimForCompletion(job.id, job.organizationId))) return 'skipped';
      await this.failJob(
        job,
        `Provider "${job.provider}" could not be resolved: ${(err as Error).message}`,
      );
      return 'failed';
    }
    if (!adapter?.pollJob) {
      if (!(await this._claimForCompletion(job.id, job.organizationId))) return 'skipped';
      await this.failJob(job, `Provider "${job.provider}" cannot report job status`);
      return 'failed';
    }

    let poll;
    try {
      poll = await adapter.pollJob(providerJobId, { credentials: config.credentials });
    } catch (err) {
      // Transient polling errors leave the job pending — the next sweep retries
      // until the 24h timeout fails it.
      this._logger.warn(`Polling ${job.provider} job ${jobId} failed: ${(err as Error).message}`);
      return 'pending';
    }

    if (poll.status === 'failed') {
      if (!(await this._claimForCompletion(job.id, job.organizationId))) return 'skipped';
      const errorText = poll.error || 'Provider reported failure';
      // Recover the kind from the adapter's attributed failure text so a
      // poll-time quota/billing failure keeps the structured envelope (the
      // render queue then links Settings) instead of degrading to a bare
      // string. Unstructured errors stay plain.
      await this.failJob(job, errorText, { kind: upstreamKindFromText(errorText) });
      return 'failed';
    }
    if (poll.status === 'completed' && poll.slideshow) {
      if (!(await this._claimForCompletion(job.id, job.organizationId))) return 'skipped';
      const ok = await this._completeSlideshowJob(job, poll.slideshow.slides, poll.metadata);
      return ok ? 'completed' : 'failed';
    }
    if (poll.status === 'completed' && poll.artifactUrl) {
      // §3.1: atomically claim the terminal transition before doing any work. Two
      // concurrent invocations both see `completed`; only the one that flips the row
      // out of pending/processing downloads/stores/notifies — the loser short-circuits.
      if (!(await this._claimForCompletion(job.id, job.organizationId))) return 'skipped';
      // §6.2 crash-recovery: the extra-artifact plan is persisted atomically with the primary's
      // terminal write, BEFORE any sibling lands. A process death between the primary completing
      // and the fan-out (or mid-fan-out) therefore leaves a durable record the sweep can finish,
      // instead of paid extras discoverable only as File rows with no batch notice.
      const ok = await this.completeJob(job, poll.artifactUrl, poll.metadata, job.folderId, {
        extraArtifactUrls: poll.extraArtifactUrls,
      });
      // Land any additional artifacts from the SAME generation (e.g. Suno returns 2 clips) as
      // sibling completed jobs. Done after the primary completes: the atomic claim above already
      // guarantees a single winner, so siblings are created exactly once. (Primary-first ordering
      // means a mid-fan-out crash loses an extra clip rather than duplicating the set on retry.)
      if (ok && poll.extraArtifactUrls?.length) {
        await this.landExtraArtifacts(job, poll.extraArtifactUrls, poll.metadata);
      }
      return ok ? 'completed' : 'failed';
    }

    // §3.1: guard the pending→processing write so a slow poller can't regress a job
    // a webhook already completed — the conditional update no-ops unless still pending.
    if (job.status === 'pending') {
      await this._aiSettings.claimMediaJobStatus(job.organizationId, job.id, ['pending'], 'processing');
    }
    return 'pending';
  }

  // §3.1: atomically claim a job for terminal handling (complete or fail). Returns true
  // only for the single caller that flips it out of pending/processing into the transient
  // `landing` state; concurrent callers that lose the claim must not re-download/re-notify.
  private async _claimForCompletion(
    jobId: string,
    organizationId: string,
  ): Promise<boolean> {
    const count = await this._aiSettings.claimMediaJobStatus(
      organizationId,
      jobId,
      ['pending', 'processing'],
      'landing',
    );
    return count === 1;
  }

  // Land extra artifacts from a single generation as independent sibling completed jobs.
  // Public entry point shared by the async poll path (extraArtifactUrls) and the sync
  // studio path (a multi-image generateImage returns the full set inline); applies the
  // §6.2 fan-out cap in one place. Returns the number of extras actually saved and sends one
  // aggregate notice for the batch — see `_landExtraArtifactBatch`.
  //
  // Crash-safe: the durable plan lives on the primary row (`extraArtifactsJson`), written by
  // `completeJob` in the same update that marks the primary completed. A process death before
  // or during this loop therefore leaves an outstanding plan that `resumePendingExtraArtifactBatches`
  // finishes on the next sweep — the already-landed extras get their batch notice, and the
  // paid extras the dead process never attempted are still downloaded instead of being lost
  // behind the primary's completed claim.
  async landExtraArtifacts(
    primary: AIMediaJob,
    urls: string[],
    metadata?: MediaArtifactMetadata,
  ): Promise<number> {
    if (!urls.length) return 0;
    // Re-read the row: `completeJob` persists the plan atomically with the completion, but the
    // caller's `primary` object predates that write. A caller that completed the primary without
    // passing `extraArtifactUrls` (or a direct call) records the plan here, before any sibling.
    let plan: ExtraArtifactBatchPlan | null = null;
    // Provenance of the plan above: only a plan the database actually holds may be CAS'd and
    // cleared. A locally built plan whose best-effort write failed still has to notify — see
    // `_notifyExtraArtifactBatch`.
    let durable = false;
    try {
      const current = await this.getJob(primary.id, primary.organizationId);
      plan = parseExtraArtifactBatch(current?.extraArtifactsJson);
      durable = !!plan;
    } catch (err) {
      this._logger.warn(
        `Could not read the extra-artifact plan for job ${primary.id}: ${(err as Error).message}`,
      );
    }
    if (!plan) {
      plan = {
        urls: urls.slice(0, MAX_EXTRA_ARTIFACTS),
        total: urls.length,
        ...(metadata ? { metadata } : {}),
      };
      try {
        await this._aiSettings.updateMediaJob(primary.organizationId, primary.id, {
          extraArtifactsJson: JSON.stringify(plan),
          extraBatchPending: true,
        });
        durable = true;
      } catch (err) {
        // Best-effort durability: the fan-out still runs (the artifacts are paid for), it just
        // cannot be resumed if this process dies before finishing. The aggregate notice below
        // must still fire: a fan-out that landed paid extras without a durable plan would
        // otherwise strand them with no notice and nothing for the sweep to discover.
        this._logger.warn(
          `Could not persist the extra-artifact plan for job ${primary.id}: ${(err as Error).message}`,
        );
      }
    }
    const outcome = await this._landExtraArtifactBatch(primary, plan, durable, durable);
    return outcome.saved;
  }

  // §6.2 crash-recovery: finish every outstanding batch whose fan-out never completed. Called by
  // the media-jobs sweep; bounded so one sweep cannot spend unbounded time downloading.
  async resumePendingExtraArtifactBatches(limit = 20): Promise<number> {
    let batches: AIMediaJob[] = [];
    try {
      batches = await this._aiSettings.getPendingExtraArtifactBatches(limit);
    } catch (err) {
      this._logger.warn(`Extra-artifact batch lookup failed: ${(err as Error).message}`);
      return 0;
    }
    let resumed = 0;
    for (const primary of batches) {
      const plan = parseExtraArtifactBatch(primary.extraArtifactsJson);
      if (!plan) {
        // The plan is unreadable (or empty): drop it so the sweep stops selecting the row.
        await this._clearExtraArtifactBatch(primary);
        continue;
      }
      // A sibling read/create/claim that throws leaves the sibling in an UNKNOWN state, not a
      // confirmed loss: its row may already exist and be completed by the next pass. Retry it
      // (the plan stays outstanding) until the bounded attempt count is reached; only then report
      // it as dropped, so a paid extra is never cleared away on a transient infrastructure error.
      const exhausted =
        !plan.finalizing &&
        (plan.attempts ?? 0) >= MAX_EXTRA_ARTIFACT_BATCH_ATTEMPTS;
      try {
        const outcome = await this._landExtraArtifactBatch(primary, plan, true, !exhausted);
        if (outcome.retryable > 0 && !exhausted && !plan.finalizing) {
          await this._recordExtraArtifactAttempt(primary, plan);
        }
        resumed++;
      } catch (err) {
        // One broken batch never fails the sweep; its plan stays for the next pass.
        this._logger.warn(
          `Extra-artifact batch resume failed for job ${primary.id}: ${(err as Error).message}`,
        );
      }
    }
    if (resumed > 0) {
      this._logger.warn(`Resumed ${resumed} unfinished extra-artifact batch(es)`);
    }
    return resumed;
  }

  // Bring one durable batch to a terminal state: create/land the missing siblings idempotently,
  // then elect exactly one notifier. A sibling still in flight (another worker mid-completion,
  // or one waiting for the stale-`landing` reclaim) keeps the plan outstanding for the next
  // sweep rather than being reported as lost.
  //
  // `durable` says whether `plan` is the database's copy: false only when this call built the
  // plan locally and could not persist it. A durable plan is finalized through the CAS/clear
  // path; a non-durable one has nothing to claim or clear, but the extras it landed still need
  // the aggregate notice.
  //
  // `retryUnknownErrors` keeps a thrown sibling read/create/claim retryable: the plan stays
  // outstanding and the next sweep tries that sibling again. It is false for a non-durable live
  // fan-out (no persisted plan to retry from, so the landed extras must be reported now) and for
  // a durable batch that has exhausted its bounded attempts (report the unknown state as lost).
  private async _landExtraArtifactBatch(
    primary: AIMediaJob,
    plan: ExtraArtifactBatchPlan,
    durable: boolean,
    retryUnknownErrors: boolean,
  ): Promise<{ saved: number; retryable: number }> {
    if (plan.finalizing) {
      // A previous finalizer claimed the notice and died before clearing the plan: send it from
      // the persisted sibling rows instead of leaving the batch silently unnotified.
      const outcome = await this._tallyExtraArtifactBatch(primary, plan);
      if (outcome.pending > 0) return { saved: outcome.saved, retryable: 0 };
      return {
        saved: await this._notifyExtraArtifactBatch(primary, plan, outcome, true),
        retryable: 0,
      };
    }
    const outcome = await this._landAttemptableExtraArtifacts(
      primary,
      plan,
      retryUnknownErrors,
    );
    if (outcome.pending > 0 && durable) {
      return { saved: outcome.saved, retryable: outcome.retryable };
    }
    if (!durable && outcome.pending > 0) {
      // There is no persisted plan for the sweep to retry from, so any sibling we could not
      // confirm as saved must be reported now instead of silently withholding the notice.
      outcome.reasons.push(
        ...Array.from(
          { length: outcome.pending },
          () => 'the extra artifact could not be confirmed as saved',
        ),
      );
      outcome.pending = 0;
    }
    return {
      saved: await this._notifyExtraArtifactBatch(primary, plan, outcome, durable),
      retryable: outcome.retryable,
    };
  }

  // Create/complete each attemptable sibling exactly once. Sibling ids are derived from the
  // primary id + index, so a resumed or concurrent fan-out addresses the same rows: a crash
  // between create and complete leaves a pending sibling the next pass lands, and a crash after
  // complete but before the notice cannot duplicate the File row.
  private async _landAttemptableExtraArtifacts(
    primary: AIMediaJob,
    plan: ExtraArtifactBatchPlan,
    retryUnknownErrors: boolean,
  ): Promise<{ saved: number; reasons: string[]; pending: number; retryable: number }> {
    let saved = 0;
    const reasons: string[] = [];
    let pending = 0;
    let retryable = 0;
    for (let index = 0; index < plan.urls.length; index++) {
      const url = plan.urls[index];
      try {
        const sibling = await this._getOrCreateExtraArtifactSibling(primary, plan, index);
        if (sibling.status === 'completed') {
          saved++;
          continue;
        }
        if (sibling.status === 'failed') {
          reasons.push(extraArtifactFailureReason(sibling.error));
          continue;
        }
        // Claim the terminal transition so a live fan-out racing the sweep cannot download and
        // store the same sibling twice. A loser re-reads: completed counts as saved, failed as
        // dropped, and anything else stays pending for the next pass.
        if (!(await this._claimForCompletion(sibling.id, sibling.organizationId))) {
          let reReadError: unknown;
          const after = await this.getJob(sibling.id, sibling.organizationId).catch((err) => {
            reReadError = err;
            return null;
          });
          if (after?.status === 'completed') {
            saved++;
          } else if (after?.status === 'failed') {
            reasons.push(extraArtifactFailureReason(after.error));
          } else if (!after && !retryUnknownErrors) {
            // No durable retry is available, so surface the unconfirmed sibling as not saved.
            reasons.push(
              extraArtifactFailureReason((reReadError as Error | undefined)?.message),
            );
          } else {
            pending++;
            // The re-read itself failed: unknown state, so count it as retryable.
            if (!after) retryable++;
          }
          continue;
        }
        if (await this.completeJob(sibling, url, plan.metadata, primary.folderId, { notify: false })) {
          saved++;
          continue;
        }
        // completeJob records the failure on the sibling row and returns false. Re-read it to
        // quote the redacted reason; a row still pending/processing/landing is retryable and
        // must not be reported as finally lost.
        let reReadError: unknown;
        const after = await this.getJob(sibling.id, primary.organizationId).catch((err) => {
          reReadError = err;
          return null;
        });
        if (after?.status === 'completed') {
          saved++;
        } else if (after?.status === 'failed') {
          reasons.push(extraArtifactFailureReason(after.error));
        } else if (!after && !retryUnknownErrors) {
          // No durable retry is available, so surface the unconfirmed sibling as not saved.
          reasons.push(
            extraArtifactFailureReason((reReadError as Error | undefined)?.message),
          );
        } else {
          pending++;
          // The re-read itself failed: unknown state, so count it as retryable.
          if (!after) retryable++;
        }
      } catch (err) {
        const message = (err as Error).message;
        if (retryUnknownErrors) {
          // Unknown state, not a confirmed loss: the sibling read/create/claim threw, so the row
          // may exist (and even be completed) by the next pass. Keep the plan outstanding so the
          // sweep retries the sibling instead of reporting the paid extra as finally dropped.
          pending++;
          retryable++;
          this._logger.warn(
            `Extra artifact for job ${primary.id} could not be landed yet; will retry: ${message}`,
          );
        } else {
          reasons.push(extraArtifactFailureReason(message));
          this._logger.warn(
            `Failed to land extra artifact for job ${primary.id}: ${message}`,
          );
        }
      }
    }
    return { saved, reasons, pending, retryable };
  }

  private async _getOrCreateExtraArtifactSibling(
    primary: AIMediaJob,
    plan: ExtraArtifactBatchPlan,
    index: number,
  ): Promise<AIMediaJob> {
    const siblingId = extraArtifactSiblingId(primary.id, index);
    const existing = await this.getJob(siblingId, primary.organizationId);
    if (existing) return existing;
    try {
      return await this.createPendingJob({
        id: siblingId,
        organizationId: primary.organizationId,
        userId: primary.userId ?? undefined,
        provider: primary.provider,
        operation: primary.operation as AsyncOperation,
        folderId: primary.folderId,
        model: primary.model,
        version: primary.version,
        inputJson: primary.inputJson,
      });
    } catch (err) {
      // Lost a create race to a concurrent fan-out: its row is the one to drive.
      const raced = await this.getJob(siblingId, primary.organizationId).catch(() => null);
      if (raced) return raced;
      throw err;
    }
  }

  // Best-effort tally from the persisted sibling rows, used only to replay a finalized batch
  // whose notifier died before sending. A row that no longer exists is reported as dropped.
  private async _tallyExtraArtifactBatch(
    primary: AIMediaJob,
    plan: ExtraArtifactBatchPlan,
  ): Promise<{ saved: number; reasons: string[]; pending: number }> {
    let saved = 0;
    const reasons: string[] = [];
    let pending = 0;
    for (let index = 0; index < plan.urls.length; index++) {
      const siblingId = extraArtifactSiblingId(primary.id, index);
      let sibling: AIMediaJob | null = null;
      try {
        sibling = await this.getJob(siblingId, primary.organizationId);
      } catch {
        pending++;
        continue;
      }
      if (!sibling) {
        reasons.push('the extra artifact record is no longer available');
      } else if (sibling.status === 'completed') {
        saved++;
      } else if (sibling.status === 'failed') {
        reasons.push(extraArtifactFailureReason(sibling.error));
      } else {
        pending++;
      }
    }
    return { saved, reasons, pending };
  }

  // Elect one notifier with a CAS on the plan, then send the aggregate notice. The plan moves to
  // its `finalizing` tombstone first so a live completion racing the sweep cannot fire a second
  // notice; it is cleared only after `notify()` reports success, so a crashed/failed notification
  // is retried by the sweep instead of vanishing. At-least-once: a crash between the notification
  // insert and the clear can re-send the same notice — losing it is the failure mode this fixes.
  //
  // `durable` false means this pass built the plan locally and its best-effort persistence write
  // failed. There is no persisted state to CAS or clear (and the sweep cannot discover the
  // batch), yet the extras already landed — so send the aggregate notice directly rather than
  // leaving paid files reachable only by browsing the library.
  private async _notifyExtraArtifactBatch(
    primary: AIMediaJob,
    plan: ExtraArtifactBatchPlan,
    outcome: { saved: number; reasons: string[]; pending: number },
    durable: boolean,
  ): Promise<number> {
    if (!plan.finalizing) {
      if (!durable) {
        await this._sendExtraArtifactBatchNotice(primary, plan, outcome);
        return outcome.saved;
      }
      const current = await this.getJob(primary.id, primary.organizationId).catch(() => null);
      const expected = current?.extraArtifactsJson;
      if (!expected) return outcome.saved;
      // Another worker claimed finalization while our fan-out pass was running. It owns the
      // notice — do not replay it and duplicate the notification.
      if (parseExtraArtifactBatch(expected)?.finalizing) return outcome.saved;
      const claimed = await this._aiSettings
        .claimExtraArtifactBatchState(
          primary.organizationId,
          primary.id,
          expected,
          JSON.stringify({ ...plan, finalizing: true }),
        )
        .catch(() => false);
      if (!claimed) return outcome.saved;
    }
    const notified = await this._sendExtraArtifactBatchNotice(primary, plan, outcome);
    if (notified) await this._clearExtraArtifactBatch(primary);
    return outcome.saved;
  }

  // Count an attempt that ended on an unknown-state sibling error. Persisted via CAS from the
  // current snapshot so a concurrent finalizer (which owns the notice) can never be overwritten;
  // best-effort because failing to record the attempt must not fail the sweep — the batch simply
  // gets another retry. Bounded by MAX_EXTRA_ARTIFACT_BATCH_ATTEMPTS.
  private async _recordExtraArtifactAttempt(
    primary: AIMediaJob,
    plan: ExtraArtifactBatchPlan,
  ): Promise<ExtraArtifactBatchPlan | null> {
    try {
      const current = await this.getJob(primary.id, primary.organizationId);
      const expected = current?.extraArtifactsJson;
      if (!expected) return null;
      const persisted = parseExtraArtifactBatch(expected);
      if (!persisted || persisted.finalizing) return null;
      const attempts =
        Math.max(persisted.attempts ?? 0, plan.attempts ?? 0) + 1;
      const next: ExtraArtifactBatchPlan = { ...persisted, attempts };
      const claimed = await this._aiSettings.claimExtraArtifactBatchState(
        primary.organizationId,
        primary.id,
        expected,
        JSON.stringify(next),
      );
      return claimed ? next : null;
    } catch (err) {
      this._logger.warn(
        `Could not record the extra-artifact attempt for job ${primary.id}: ${(err as Error).message}`,
      );
      return null;
    }
  }

  private async _clearExtraArtifactBatch(primary: AIMediaJob): Promise<void> {
    try {
      await this._aiSettings.clearExtraArtifactBatch(primary.organizationId, primary.id);
    } catch (err) {
      this._logger.warn(
        `Could not clear the extra-artifact plan for job ${primary.id}: ${(err as Error).message}`,
      );
    }
  }

  // Siblings land with notify:false so a batch does not fire one notice per extra, but the
  // primary's single "ready" notice does not mention them either. One aggregate notice tells
  // the user what landed and — when the cap or a storage failure dropped paid extras — what
  // did not, instead of leaving the loss discoverable only in Files or the logs.
  private async _sendExtraArtifactBatchNotice(
    primary: AIMediaJob,
    plan: ExtraArtifactBatchPlan,
    outcome: { saved: number; reasons: string[]; pending: number },
  ): Promise<boolean> {
    const { saved, reasons } = outcome;
    const attempted = plan.total;
    const overCap = Math.max(0, attempted - plan.urls.length);
    const dropped = reasons.length + overCap;
    if (dropped === 0) {
      if (saved === 0) return true;
      return this._notify(
        primary,
        'success',
        `AI ${primary.operation} batch ready`,
        `${saved} extra ${primary.operation} file${saved === 1 ? '' : 's'} from this batch ${
          saved === 1 ? 'was' : 'were'
        } saved to the media library, alongside the first.`,
        {
          link: '/files',
          metadata: { extraCount: saved, batchPrimaryJobId: primary.id },
        },
      );
    }

    const files = `extra ${primary.operation} file${attempted === 1 ? '' : 's'}`;
    const message = saved > 0
      ? `${saved} of ${attempted} ${files} from this batch ${
          saved === 1 ? 'was' : 'were'
        } saved to the media library. ${dropped} ${
          dropped === 1 ? 'was' : 'were'
        } not saved: ${this._extraArtifactLossReason(reasons, overCap)}`
      : `None of the ${attempted} ${files} from this batch could be saved: ${this._extraArtifactLossReason(
          reasons,
          overCap,
        )}`;
    return this._notify(
      primary,
      'success',
      `AI ${primary.operation} batch ${saved > 0 ? 'partly saved' : 'not saved'}`,
      message,
      {
        link: `/media/queue?job=${primary.id}`,
        metadata: {
          extraCount: saved,
          batchPrimaryJobId: primary.id,
          attemptedExtras: attempted,
          savedExtras: saved,
          droppedExtras: dropped,
          overCapExtras: overCap,
        },
      },
    );
  }

  // Borrow a bounded, de-duplicated reason for the batch notice. A real storage failure stays
  // first (it is actionable); the cap is appended as a second reason when both apply. The list
  // is bounded so a runaway provider response cannot grow the notice.
  private _extraArtifactLossReason(reasons: string[], overCap: number): string {
    const unique = [...new Set(reasons)];
    // Reserve the second slot for the cap when the batch overflowed: those losses are counted
    // in the notice, so they must be explained even when several distinct storage failures
    // occurred. The additional failures stay in the logs and the dropped count.
    if (overCap > 0) {
      return unique.length
        ? `${unique[0]}; ${EXTRA_ARTIFACTS_CAP_REASON}`
        : EXTRA_ARTIFACTS_CAP_REASON;
    }
    return unique.slice(0, 2).join('; ');
  }


  // Download the artifact (provider URLs expire), land it in tenant storage under the
  // provider root's typed folder, persist metadata, mark completed and notify (§11.2/11.5/11.7).
  /**
   * Complete a job where the artifact is already a local Buffer (e.g. the
   * chromium-ffmpeg render pipeline). Stores the buffer in tenant storage,
   * persists metadata, and notifies the org.
   */
  async completeJobWithBuffer(
    job: AIMediaJob,
    buffer: Buffer,
    mime: string,
    metadata?: MediaArtifactMetadata,
    thumbnailBuffer?: Buffer,
    folderId?: string,
    options?: {
      notify?: boolean;
      poster?: { customPath?: string; timestamp: number };
    },
  ): Promise<boolean> {
    // M-06: idempotent, crash-safe completion for buffer-based jobs (local render,
    // slide, caption, transcript). These jobs have no provider poll path, so we must
    // guard the terminal transition ourselves. Claim the job into the transient
    // `landing` state before any storage writes; a crash after storage leaves the job
    // in `landing`, and reclaimStaleLandingJobs resets it to `processing` for retry.
    const current = await this.getJob(job.id, job.organizationId);
    if (!current) return false;
    if (current.status === 'completed') return true;

    if (!(await this._claimForCompletion(current.id, current.organizationId))) {
      // Lost the race: re-read once to see if another worker completed it.
      const winner = await this.getJob(job.id, job.organizationId);
      return winner?.status === 'completed';
    }

    try {
      const stored = await this._writeToTenantStorage({
        organizationId: current.organizationId,
        provider: current.provider,
        operation: current.operation,
        baseName: `${current.operation}-${current.id}`,
        buffer,
        mime,
        folderId,
        metadata: {
          ...metadata,
          mediaJobId: current.id,
          provider: metadata?.provider || current.provider,
          mime,
          source: 'ai-media',
        },
      });

      let thumbnailPath: string | undefined;
      if (thumbnailBuffer) {
        const thumbStored = await this._writeToTenantStorage({
          organizationId: current.organizationId,
          provider: current.provider,
          operation: 'image',
          baseName: `${current.operation}-${current.id}-thumb`,
          buffer: thumbnailBuffer,
          mime: 'image/jpeg',
          folderId,
          metadata: {
            provider: current.provider,
            mime: 'image/jpeg',
            source: 'ai-media-thumbnail',
          },
        });
        thumbnailPath = thumbStored.path;
      }

      if (thumbnailPath) {
        if (options?.poster) {
          await this._fileService.saveRenderedVideoPoster(current.organizationId, {
            id: stored.mediaId,
            generatedPosterUrl: thumbnailPath,
            thumbnail: options.poster.customPath || thumbnailPath,
            thumbnailTimestamp: options.poster.timestamp,
            alt: '',
          });
        } else {
          await this._fileService.saveMediaInformation(current.organizationId, {
            id: stored.mediaId,
            thumbnail: thumbnailPath,
            alt: '',
            thumbnailTimestamp: 0,
          });
        }
      }

      await this._aiSettings.updateMediaJob(current.organizationId, current.id, {
        status: 'completed',
        artifactUrl: stored.path,
        error: null,
      });

      if (options?.notify !== false) {
        await this._notify(
          current,
          'success',
          `AI ${current.operation} ready`,
          `Your generated ${current.operation} is ready in the media library.`,
        );
      }
      return true;
    } catch (err) {
      await this.failJob(current, `Failed to store generated artifact: ${(err as Error).message}`, {
        notify: options?.notify,
      });
      return false;
    }
  }

  async completeJob(
    job: AIMediaJob,
    artifactUrl: string,
    metadata?: MediaArtifactMetadata,
    folderId?: string | null,
    options?: { notify?: boolean; extraArtifactUrls?: string[] },
  ): Promise<boolean> {
    try {
      const stored = await this.storeArtifact({
        organizationId: job.organizationId,
        provider: job.provider,
        operation: job.operation,
        jobId: job.id,
        artifactUrl,
        metadata,
        folderId,
      });
      return await this._finishJobCompletion(job, stored, {
        notify: options?.notify,
        // §6.2 crash-recovery: persist the extra-artifact plan in the SAME update that marks the
        // primary completed, so a crash between completion and the fan-out is recoverable.
        extraArtifactsJson: options?.extraArtifactUrls?.length
          ? serializeExtraArtifactBatch(options.extraArtifactUrls, metadata)
          : undefined,
      });
    } catch (err) {
      await this.failJob(job, `Failed to store generated artifact: ${redactError((err as Error).message, 800)}`, {
        notify: options?.notify,
      });
      return false;
    }
  }

  private async _completeSlideshowJob(
    job: AIMediaJob,
    slides: string[],
    metadata?: MediaArtifactMetadata,
  ): Promise<boolean> {
    try {
      const transformed = await transformReelFarmSlideshow(
        slides,
        reelFarmSlideshowOptions(job.inputJson),
      );
      const stored = await this._storeBufferArtifact({
        organizationId: job.organizationId,
        provider: job.provider,
        operation: job.operation,
        jobId: job.id,
        buffer: transformed.buffer,
        mime: transformed.mime,
        metadata: { ...metadata, ...transformed.metadata },
        folderId: job.folderId,
      });
      return await this._finishJobCompletion(job, stored);
    } catch (err) {
      await this.failJob(
        job,
        `Failed to store generated artifact: ${redactError((err as Error).message, 800)}`,
      );
      return false;
    }
  }

  private async _finishJobCompletion(
    job: AIMediaJob,
    stored: StoredArtifact,
    options?: { notify?: boolean; extraArtifactsJson?: string },
  ): Promise<boolean> {
    await this._aiSettings.updateMediaJob(job.organizationId, job.id, {
      status: 'completed',
      artifactUrl: stored.path,
      error: null,
      // §6.2 crash-recovery: the batch plan is part of the terminal transition, never a later
      // second write — otherwise a crash in between would still lose the paid extras.
      ...(options?.extraArtifactsJson
        ? { extraArtifactsJson: options.extraArtifactsJson, extraBatchPending: true }
        : {}),
    });

    if (stored.mediaType === 'video') {
      const file = await this._fileService.getFileById(job.organizationId, stored.mediaId);
      const metadata = file?.metadata && typeof file.metadata === 'object' && !Array.isArray(file.metadata)
        ? file.metadata as Record<string, unknown>
        : {};
      if (metadata.internal !== 'design-submission') {
        this._videoThumbnailService.enqueueGenerate(job.organizationId, stored.mediaId);
      }
    }

    // §6.2: siblings (extra takes) pass notify:false — the primary already told the
    // user "ready", and a sibling that fails between create and complete must not
    // fire a spurious failure notification for a take the user never asked for.
    if (options?.notify !== false) {
      await this._notify(
        job,
        'success',
        `AI ${job.operation} ready`,
        `Your generated ${job.operation} is ready in the media library.`,
      );
    }
    return true;
  }

  async failJob(
    job: AIMediaJob,
    error: string,
    options?: { notify?: boolean; kind?: UpstreamErrorKind },
  ): Promise<void> {
    const attributedKind = options?.kind ?? upstreamKindFromText(error);
    const kind = attributedKind ?? 'unknown';
    const canonicalMessage = canonicalTerminalMessage(error);
    this._logger.warn(
      `Media job terminal failure provider=${job.provider} job=${job.id} operation=${job.operation} kind=${kind} message=${canonicalMessage}`,
    );
    const stored = attributedKind
      ? JSON.stringify({
          message: canonicalMessage,
          kind: attributedKind,
          settingsUrl: '/settings/content/ai-media',
        })
      : error;
    await this._aiSettings.updateMediaJob(job.organizationId, job.id, {
      status: 'failed',
      error: stored.slice(0, 1000),
      ...(this.providerJobRef(job) ? { artifactUrl: null } : {}),
    });
    if (kind === 'quota') await this._notifyQuotaOwners(job);
    if (options?.notify === false) return;
    await this._notify(
      job,
      'fail',
      `AI ${job.operation} failed`,
      `Your ${job.operation} generation with ${job.provider} failed: ${canonicalMessage.slice(0, 200)}`,
    );
  }

  private async _notifyQuotaOwners(job: AIMediaJob): Promise<void> {
    try {
      const claimed = await this._redis.client.set(
        `media:quota-owner-alert:${job.organizationId}:${job.provider}`,
        '1',
        'EX',
        24 * 60 * 60,
        'NX',
      );
      if (claimed !== 'OK') return;
      await this._notificationService.notifyMediaProviderQuota(job.organizationId, job.provider);
    } catch {
      this._logger.warn(
        `Media quota owner alert failed provider=${job.provider} job=${job.id} operation=${job.operation}`,
      );
    }
  }

  // ── Artifact / transcript storage (§11.5) ──

  // Store an intermediate INPUT artifact (e.g. an ffmpeg-trimmed segment that a
  // video-to-video provider must fetch by URL) in tenant storage. No AIMediaJob
  // row and no notification — the transform itself creates its own job. Lands
  // under the org's local/default storage (no provider binding exists yet) as a
  // media-library File so the URL is fetchable exactly like a clip src.
  async storeInputArtifact(params: {
    organizationId: string;
    buffer: Buffer;
    mime: string;
    baseName: string;
    operation?: string;
  }): Promise<StoredArtifact> {
    return this._writeToTenantStorage({
      organizationId: params.organizationId,
      provider: 'segment-input',
      operation: params.operation ?? 'video',
      baseName: params.baseName,
      buffer: params.buffer,
      mime: params.mime,
      metadata: {
        provider: 'segment-input',
        mime: params.mime,
        source: 'ai-media-input',
      },
    });
  }

  async storeArtifact(params: {
    organizationId: string;
    provider: string;
    operation: string;
    jobId: string;
    artifactUrl: string;
    metadata?: MediaArtifactMetadata;
    folderId?: string | null;
  }): Promise<StoredArtifact> {
    const downloaded = await this._download(params.artifactUrl, params.metadata?.mime);
    let buffer = downloaded.buffer;
    const mime = downloaded.mime;
    if (params.operation === 'audio') {
      // Generated music stops dead at the last sample (an audible end click) —
      // bake a short outro fade into the stored bytes. Guarded twice over (the
      // helper returns the original on failure AND here): a failed fade must
      // never lose a paid artifact.
      try {
        buffer = await applyAudioOutroFade(buffer, mime, params.metadata?.durationSeconds);
      } catch (err) {
        this._logger.warn(
          `Audio outro fade failed for job ${params.jobId}; storing the original: ${(err as Error).message}`,
        );
      }
    }
    return this._storeBufferArtifact({ ...params, buffer, mime });
  }

  private async _storeBufferArtifact(params: {
    organizationId: string;
    provider: string;
    operation: string;
    jobId: string;
    buffer: Buffer;
    mime: string;
    metadata?: MediaArtifactMetadata;
    folderId?: string | null;
  }): Promise<StoredArtifact> {
    const detected = await fromBuffer(params.buffer).catch(() => undefined);
    const storedMime = detected?.mime || params.mime;
    const prepared = await prepareVideoArtifact(params.buffer, storedMime);
    const metadata: Record<string, unknown> = {
      ...params.metadata,
      ...prepared.metadata,
      provider: params.metadata?.provider || params.provider,
      mime: storedMime,
      source: 'ai-media',
    };
    return this._writeToTenantStorage({
      organizationId: params.organizationId,
      provider: params.provider,
      operation: params.operation,
      baseName: `${params.operation}-${params.jobId}`,
      buffer: prepared.buffer,
      mime: storedMime,
      folderId: params.folderId,
      metadata,
    });
  }

  // §11.1: STT output is a transcript document under documents/ with the source and
  // segments captured in Media.metadata.
  async storeTranscript(params: {
    organizationId: string;
    provider: string;
    text: string;
    segments?: { start: number; end: number; text: string }[];
  }): Promise<StoredArtifact> {
    const metadata: Record<string, unknown> = {
      provider: params.provider,
      mime: 'text/plain',
      source: 'stt',
      ...(params.segments ? { segments: params.segments } : {}),
    };
    return this._writeToTenantStorage({
      organizationId: params.organizationId,
      provider: params.provider,
      operation: 'stt',
      baseName: `transcript-${Date.now()}`,
      buffer: Buffer.from(params.text, 'utf-8'),
      mime: 'text/plain',
      metadata,
    });
  }

  // ── Polling sweep entrypoint (Temporal activity) ──

  // §3.1 crash-recovery: recover jobs stranded mid-completion (stuck in `landing`) before
  // the sweep runs, so the reclaimed rows are re-driven in this same pass. The cutoff is
  // far beyond the worst-case completeJob (bounded download + storage write), so a job on
  // the normal fast path is never reclaimed.
  async reclaimStaleLandingJobs(): Promise<number> {
    try {
      const reclaimed = await this._aiSettings.reclaimStaleLandingJobs(
        new Date(Date.now() - LANDING_STALE_MS),
      );
      if (reclaimed > 0) {
        this._logger.warn(`Reclaimed ${reclaimed} media job(s) stranded in 'landing'`);
      }
      return reclaimed;
    } catch (err) {
      this._logger.warn(`Stale-landing reclaim failed: ${(err as Error).message}`);
      return 0;
    }
  }

  async processPendingJobs(limit = 100): Promise<{ processed: number; completed: number; failed: number }> {
    await this.reclaimStaleLandingJobs();
    // §6.2 crash-recovery: finish extra-artifact batches whose fan-out died mid-loop. Their
    // primary is already `completed`, so the pending/processing sweep below can never see them.
    await this.resumePendingExtraArtifactBatches();

    const jobs = await this._aiSettings.getPendingMediaJobs(limit);
    let completed = 0;
    let failed = 0;
    for (const job of jobs) {
      try {
        const result = await this.processJob(job.id);
        if (result === 'completed') completed++;
        if (result === 'failed') failed++;
      } catch (err) {
        // One broken job never crashes the sweep.
        this._logger.warn(`Media job sweep error for ${job.id}: ${(err as Error).message}`);
      }
    }
    return { processed: jobs.length, completed, failed };
  }

  // ── internals ──

  private async _download(
    artifactUrl: string,
    mimeHint?: string,
  ): Promise<{ buffer: Buffer; mime: string }> {
    if (artifactUrl.startsWith('data:')) {
      const commaIdx = artifactUrl.indexOf(',');
      if (commaIdx === -1) throw new Error('Invalid data URI artifact');
      const header = artifactUrl.slice(5, commaIdx);
      const payload = artifactUrl.slice(commaIdx + 1);
      const isBase64 = header.endsWith(';base64');
      const mime = (isBase64 ? header.slice(0, -7) : header) || mimeHint || 'application/octet-stream';
      const buffer = isBase64
        ? Buffer.from(payload, 'base64')
        : Buffer.from(decodeURIComponent(payload), 'utf-8');
      if (buffer.length > MAX_ARTIFACT_BYTES) throw new Error('Artifact exceeds the size limit');
      return { buffer, mime };
    }

    const res = await safeFetch(artifactUrl);
    if (!res.ok) throw new Error(`Artifact download failed (${res.status})`);
    const contentLength = Number(res.headers.get('content-length') || 0);
    if (contentLength > MAX_ARTIFACT_BYTES) throw new Error('Artifact exceeds the size limit');
    // 1.6: stream with a running byte cap — content-length is advisory, so we
    // abort mid-transfer instead of buffering a multi-GB body into heap.
    const buffer = await readResponseCapped(
      res,
      MAX_ARTIFACT_BYTES,
      'Artifact exceeds the size limit',
    );
    const mime = res.headers.get('content-type')?.split(';')[0] || mimeHint || 'application/octet-stream';
    return { buffer, mime };
  }

  private async _writeToTenantStorage(params: {
    organizationId: string;
    provider: string;
    operation: string;
    baseName: string;
    buffer: Buffer;
    mime: string;
    folderId?: string;
    metadata: Record<string, unknown>;
  }): Promise<StoredArtifact> {
    // includeDisabled: landing a finished artifact must honor the row's storage
    // binding even if the provider was disabled mid-render (else the file would
    // silently divert to local storage instead of the org's configured bucket).
    const config = await this._orgMediaProviderSettings.getConfigForProvider(
      params.organizationId,
      params.provider,
      undefined,
      { includeDisabled: true },
    );

    const adapter = config?.storageProviderId
      ? await this._storageService.getAdapter(config.storageProviderId, params.organizationId)
      : await this._storageService.getLocalAdapterForOrg(params.organizationId, true);

    const detected = await fromBuffer(params.buffer).catch(() => undefined);
    const mime = detected?.mime || params.mime;
    const mediaType = classifyStoredMedia(mime, params.operation);
    const path = await adapter.writeBuffer(params.buffer, mime);

    // 1.3: the folderId originates from a client (studio/heygen generate DTO);
    // only honour it when the caller's org owns it, else fall through to the
    // org's standard folder resolution below.
    const ownedFolderId = await this._fileService.resolveOwnedFolderId(
      params.organizationId,
      params.folderId,
    );

    const folderName = OPERATION_FOLDER[mediaType] || 'other';
    const folderId =
      ownedFolderId ??
      (config?.storageRootFolderId
        ? await this._orgMediaProviderSettings.getStandardFolderId(
            params.organizationId,
            config.storageRootFolderId,
            folderName,
          )
        : null);

    const ext = MIME_EXT[mime] || extFromStoredPath(path) || 'bin';
    const media = await this._fileService.saveGeneratedMedia(params.organizationId, {
      name: `${params.baseName}.${ext}`,
      path,
      type: mediaType,
      folderId,
      fileSize: params.buffer.length,
      metadata: { ...params.metadata, mime, storageProviderId: config?.storageProviderId || null },
    });

    return { mediaId: media.id, path, fileSize: params.buffer.length, mediaType };
  }

  // Returns whether the notice was actually persisted. The batch finalizer relies on this: it
  // only clears the durable plan after a successful insert, so a failed notification is retried
  // by the sweep instead of being silently dropped.
  private async _notify(
    job: AIMediaJob,
    type: 'success' | 'fail',
    subject: string,
    message: string,
    extra?: { link?: string; metadata?: Record<string, unknown> },
  ): Promise<boolean> {
    try {
      await this._notificationService.notify({
        orgId: job.organizationId,
        category: 'media',
        title: subject,
        message,
        ...(extra?.link ? { link: extra.link } : {}),
        metadata: { ...extra?.metadata, mediaJobId: job.id, operation: job.operation },
        channels: { email: false, push: false, inApp: true },
      });
      return true;
    } catch (err) {
      this._logger.warn(`Media job notification failed: ${(err as Error).message}`);
      return false;
    }
  }
}
