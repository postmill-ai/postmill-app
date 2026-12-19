import { forwardRef, HttpException, HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { AIMediaJob, StorageProviderType } from '@prisma/client';
import { AiSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/ai-settings/ai-settings.service';
import { OrgMediaProviderSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/media-providers/org-media-provider-settings.service';
import { ProviderResolutionService } from '@postmill-ai/nestjs-libraries/providers/provider-resolution.service';
import { MediaArtifactMetadata } from '@postmill-ai/nestjs-libraries/media/media-provider-adapter.interface';
import { mediaJobWebhookToken } from '@postmill-ai/nestjs-libraries/media/media-job-token';
import {
  StorageService,
  VIRTUAL_LOCAL_STORAGE_PROVIDER_ID,
} from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service';
import { FileService } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.service';
import { NotificationService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification.service';
import { OrganizationService } from '@postmill-ai/nestjs-libraries/database/prisma/organizations/organization.service';
import { SubscriptionService } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/subscription.service';
import { BudgetService } from '@postmill-ai/nestjs-libraries/ai/governance/budget.service';
import { RedisService } from '@postmill-ai/nestjs-libraries/redis/redis.service';
import { safeFetch } from '@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch';
import {
  redactError,
  upstreamKindFromText,
  type UpstreamErrorKind,
} from '@postmill-ai/provider-kernel';
import { readResponseCapped } from '@postmill-ai/nestjs-libraries/utils/capped-stream';
import { applyAudioOutroFade } from '@postmill-ai/nestjs-libraries/media/audio-outro-fade';
import { NO_CREDIT } from '@postmill-ai/nestjs-libraries/media/design-render/render-credit';
import { VideoThumbnailService } from '@postmill-ai/nestjs-libraries/media/video-thumbnail.service';
import { fromBuffer } from '@postmill-ai/nestjs-libraries/upload/file-type.compat';
import { prepareVideoArtifact } from '@postmill-ai/nestjs-libraries/media/video-artifact';
import {
  reelFarmSlideshowOptions,
  transformReelFarmSlideshow,
} from '@postmill-ai/nestjs-libraries/media/reelfarm-slideshow-completion';
import {
  serializeTimelineDesignTarget,
  type TimelineDesignTarget,
} from '@postmill-ai/nestjs-libraries/media/timeline-job-context';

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

// The two local-compute render kinds (Designer timeline render + clip merge). They have
// no provider poll path: a crashed completion must be re-driven through the render
// worker, never handed to the provider sweep as a pollable job.
export function isLocalRenderJob(job: { provider: string; model?: string | null }): boolean {
  return job.provider === 'chromium-ffmpeg' || job.model === 'local/ffmpeg-merge';
}

// Outcome of a buffer completion:
//  - `completed` — this caller performed the terminal completion transition from a
//    non-completed state (and so owns the success notification and the `video_export`
//    charge);
//  - `lost` — another caller (normally the stale-landing sweep) already finalized the
//    row; this caller must not notify, charge, or overwrite the terminal state;
//  - `failed` — the artifact could not be stored and the job was failed.
export type BufferCompletionResult = 'completed' | 'lost' | 'failed';

// §6.2: bound the sibling fan-out for a single provider job (e.g. a music provider
// returning many takes) so a runaway/malicious `extraArtifactUrls` can't spawn an
// unbounded set of sibling downloads + File rows.
const MAX_EXTRA_ARTIFACTS = 8;

// The cap bounds storage work, not billing: the provider charges for every artifact it
// returned. Over-cap artifacts are reported as dropped with this reason so the batch notice
// always covers the full paid set instead of only the attempted prefix.
const EXTRA_ARTIFACTS_CAP_REASON = `the batch exceeded the ${MAX_EXTRA_ARTIFACTS}-extra-artifact limit.`;

// §6.2 crash-recovery: how many resume passes may treat an unknown-state sibling error (a thrown
// read/create/claim) as retryable before the batch is reported with that reason and released.
// Bounds a permanently failing batch so it cannot occupy the sweep forever.
export const MAX_EXTRA_ARTIFACT_BATCH_ATTEMPTS = 5;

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

const EXTRA_ARTIFACT_PLAN_METADATA_KEY = 'extraArtifactBatchPlan';

// Recover the batch plan persisted alongside the primary artifact. Writing the plan into the
// stored File's metadata before the terminal completion update makes the paid extras durable
// even when every database write after artifact storage fails (terminal update, confirmation
// read, independent plan write, and retry deferral).
function extraArtifactBatchPlanFromMetadata(metadata: unknown): ExtraArtifactBatchPlan | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const raw = (metadata as Record<string, unknown>)[EXTRA_ARTIFACT_PLAN_METADATA_KEY];
  return typeof raw === 'string' ? parseExtraArtifactBatch(raw) : null;
}

// KAN-2530: durable post-completion reconciliation plan. `notify: true` means the ready
// notice is still owed (false for extra-artifact siblings whose batch notice is delivered
// separately, and after the notice has been sent); `thumbnailDone` records that video
// thumbnail setup was enqueued or intentionally skipped. `mediaId`/`path`/`mediaType` let
// a later sweep deliver outstanding side effects without depending on a successful
// immediate read. `finalizing` is the CAS tombstone that elects one notifier; it is
// replayed if the notifier died before clearing the state.
interface PostCompletionPlan {
  notify: boolean;
  mediaId?: string;
  path?: string;
  mediaType?: string;
  thumbnailDone?: boolean;
  finalizing?: boolean;
}

function serializePostCompletionPlan(plan: PostCompletionPlan): string {
  const ordered: PostCompletionPlan = {
    notify: plan.notify !== false,
    ...(plan.mediaId ? { mediaId: plan.mediaId } : {}),
    ...(plan.path ? { path: plan.path } : {}),
    ...(plan.mediaType ? { mediaType: plan.mediaType } : {}),
    ...(plan.thumbnailDone === true ? { thumbnailDone: true } : {}),
    ...(plan.finalizing === true ? { finalizing: true } : {}),
  };
  return JSON.stringify(ordered);
}

function parsePostCompletionPlan(raw?: string | null): PostCompletionPlan | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PostCompletionPlan> | null;
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      notify: parsed.notify !== false,
      ...(typeof parsed.mediaId === 'string' && parsed.mediaId
        ? { mediaId: parsed.mediaId }
        : {}),
      ...(typeof parsed.path === 'string' && parsed.path ? { path: parsed.path } : {}),
      ...(typeof parsed.mediaType === 'string' && parsed.mediaType
        ? { mediaType: parsed.mediaType }
        : {}),
      ...(parsed.thumbnailDone === true ? { thumbnailDone: true } : {}),
      ...(parsed.finalizing === true ? { finalizing: true } : {}),
    };
  } catch {
    return null;
  }
}

function buildPostCompletionPlan(
  stored: { mediaId?: string; path?: string; mediaType?: string },
  notify: boolean,
  finalizing = false,
): PostCompletionPlan {
  return {
    notify,
    ...(stored.mediaId ? { mediaId: stored.mediaId } : {}),
    ...(stored.path ? { path: stored.path } : {}),
    ...(stored.mediaType ? { mediaType: stored.mediaType } : {}),
    ...(finalizing ? { finalizing: true } : {}),
  };
}

// Deterministic sibling id: a resume/replay of the same primary must address the SAME row for
// each extra index, so a crash between creating and completing a sibling can neither duplicate
// a File row nor orphan a pending job.
function extraArtifactSiblingId(primaryId: string, index: number): string {
  return `${primaryId}-x${index}`;
}

// A completed render whose artifact cannot be retrieved/stored is retried, but a
// failure that never clears (a provider CDN serving an unsupported type, a storage
// config deleted mid-render) must not be re-driven forever by the one-minute sweep.
// Bound those retries; the 24h job timeout is only the outer safety net.
const MAX_ARTIFACT_RETRIES = 5;

// Artifact retrieval can fail for reasons that will not resolve by retrying
// (the provider URL expired, points at nothing, or is too large). Everything
// else — network errors, 5xx/408/429 responses, storage and database outages —
// is transient: the paid render already succeeded upstream, so the job must
// stay retryable with its provider reference intact rather than be failed.
export class TerminalArtifactError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TerminalArtifactError';
  }
}

export class TransientArtifactError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TransientArtifactError';
  }
}

// A terminal completion write ended in an ambiguous state (the write threw or
// the fresh confirmation read failed). The row may already own the stored
// artifact or still be recoverable from it, so direct callers must not run their
// normal failure path (failJob / status overwrite) on this error.
export class UnknownCompletionError extends Error {
  constructor(readonly originalError: unknown) {
    super(originalError instanceof Error ? originalError.message : String(originalError));
    this.name = 'UnknownCompletionError';
  }
}

function isTransientHttpStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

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

// User-facing noun for a generation's artifacts, pluralized for the dropped-artifact notice.
function artifactsNoun(operation: string, count: number): string {
  const singular =
    operation === 'image'
      ? 'image'
      : operation === 'audio'
        ? 'audio clip'
        : operation === 'video' || operation === 'avatar'
          ? 'video'
          : 'file';
  return count === 1 ? singular : `${singular}s`;
}

// Turn a stored job error (plain text, or the structured `{ message, kind, settingsUrl }`
// envelope from a quota failure) into a short sentence safe to show in a notification.
function userFacingFailureReason(raw?: string | null): string {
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

// 'stt' jobs are either created already-complete (Deepgram transcript history via
// completeJobWithBuffer) or accepted while still running (Replicate sync-wait timeout,
// polled for a text result and completed through the same buffer path — KAN-2579).
type AsyncOperation = 'video' | 'audio' | 'avatar' | 'image' | 'stt' | 'slide' | 'caption' | 'video-bg' | 'video-upscale' | 'design-export' | 'design-bulk-create';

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

interface ReadyNoticeClaim {
  owned: boolean;
  managed: boolean;
  // Why the claim was (or was not) granted. 'done' means the durable File marker
  // is already finalized (the ready notice was delivered); 'busy' means another
  // worker holds a live lease on the marker. Only 'owned' grants the notice and
  // ancillary side effects to this caller.
  outcome: 'owned' | 'done' | 'busy';
  token?: string;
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
  // Retryable completions whose row state could not be confirmed or finalized.
  // The post-failure result read reconciles the stored artifact and its ready
  // notice once the completed row becomes readable.
  private readonly _uncertainArtifacts = new WeakMap<AIMediaJob, StoredArtifact>();
  // Completions whose row could not be read/finalized or parked during a
  // database outage. The sweep retries these in-process entries and the durable
  // File marker (`readyNoticePending`) covers a process restart.
  private readonly _unresolvedMediaJobs = new Map<
    string,
    {
      job: AIMediaJob;
      stored: StoredArtifact;
      notify?: boolean;
      extraPlanPatch?: { extraArtifactsJson: string; extraBatchPending: boolean };
    }
  >();
  // A ready notice is idempotent per job/title within this process. This keeps
  // a fallback notice delivered after an ambiguous completion from being sent
  // again when sweep recovery later reconciles the same artifact.
  private readonly _readyNotices = new Set<string>();
  // Process-local fallback for mocks/older callers that do not expose the durable
  // post-completion repository methods; production reconciliation uses
  // AIMediaJob.postCompletionState so it survives a failed read or worker restart.
  private readonly _uncertainCompletions = new Map<
    string,
    { job: AIMediaJob; plan: PostCompletionPlan }
  >();

  constructor(
    private _aiSettings: AiSettingsService,
    private _orgMediaProviderSettings: OrgMediaProviderSettingsService,
    private _resolution: ProviderResolutionService,
    private _storageService: StorageService,
    private _fileService: FileService,
    private _notificationService: NotificationService,
    private _videoThumbnailService: VideoThumbnailService,
    private _redis: RedisService,
    private _organizationService: OrganizationService,
    // CommonJS require cycle (MediaJobLifecycle -> Subscription -> Integration ->
    // Autopost -> AiMediaService -> MediaJobLifecycle) leaves the class undefined
    // in decorator metadata when DatabaseModule loads SubscriptionService first.
    // forwardRef keeps the token lazy so AppModule can boot.
    @Inject(forwardRef(() => SubscriptionService))
    private _subscriptionService: SubscriptionService,
    private _budget: BudgetService,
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
    idempotencyKey?: string;
    designId?: string | null;
    designTarget?: TimelineDesignTarget | null;
  }): Promise<AIMediaJob> {
    const data = {
      ...(params.id ? { id: params.id } : {}),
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
      ...(params.designId ? { designId: params.designId } : {}),
      ...(params.designTarget
        ? { designTarget: serializeTimelineDesignTarget(params.designTarget) }
        : {}),
      idempotencyKey: params.idempotencyKey,
    };

    // Charged video exports are admitted atomically with their quota check. The
    // controller's entitlement gate is only a pre-check; the pending row created
    // here is the reservation that concurrent requests contend for.
    if (params.creditType === 'video_export') {
      return this._aiSettings.createMediaJobWithinVideoExportLimit(data);
    }

    return params.idempotencyKey
      ? this._aiSettings.createMediaJobIdempotently({ ...data, idempotencyKey: params.idempotencyKey })
      : this._aiSettings.createMediaJob(data);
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
    if (!providerJobId) return this._recoverStrandedUnreferencedJob(job);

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
      poll = await adapter.pollJob(providerJobId, {
        credentials: config.credentials,
        // STT status endpoints return transcript text rather than a media URL.
        ...(job.operation === 'stt' ? { operation: 'stt' } : {}),
      });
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
      // Same retry contract as the URL path: a transient slide download/storage
      // failure must keep the pending:// provider reference pollable.
      const ok = await this._completeSlideshowJob(job, poll.slideshow.slides, poll.metadata, {
        retryable: true,
      });
      return ok ? 'completed' : this._resultAfterFailedCompletion(job);
    }
    if (poll.status === 'completed' && poll.text !== undefined) {
      // Text results (STT transcripts) are stored inline as a documents/ file;
      // completeJobWithBuffer owns the atomic terminal claim.
      const completion = await this.completeJobWithBuffer(
        job,
        Buffer.from(poll.text, 'utf-8'),
        'text/plain',
        {
          provider: job.provider,
          source: 'stt',
          mime: 'text/plain',
          ...(poll.segments
            ? {
                segments: poll.segments.map((seg) => ({
                  text: seg.text,
                  start: seg.start ?? 0,
                  end: seg.end ?? 0,
                })),
              }
            : {}),
        },
        undefined,
        job.folderId,
      );
      if (completion === 'completed') return 'completed';
      const latest = await this.getJob(job.id, job.organizationId).catch(() => null);
      if (latest?.status === 'completed') return 'completed';
      if (latest?.status === 'failed') return 'failed';
      return 'pending';
    }
    if (poll.status === 'completed' && poll.artifactUrl) {
      // §3.1: atomically claim the terminal transition before doing any work. Two
      // concurrent invocations both see `completed`; only the one that flips the row
      // out of pending/processing downloads/stores/notifies — the loser short-circuits.
      // Persist the extra-artifact plan on the landing row as well: if the terminal
      // completion write fails before commit and its confirmation reads also fail, the
      // paid plan is already durable for stale-landing recovery to replay.
      const landingPatch = poll.extraArtifactUrls?.length
        ? {
            extraArtifactsJson: serializeExtraArtifactBatch(
              poll.extraArtifactUrls,
              poll.metadata,
            ),
          }
        : undefined;
      if (!(await this._claimForCompletion(job.id, job.organizationId, landingPatch))) {
        return 'skipped';
      }
      const ok = await this.completeJob(job, poll.artifactUrl, poll.metadata, job.folderId, {
        // A transient download/storage/database failure must leave the job (and its
        // pending:// provider reference) retryable instead of terminally failing it.
        retryable: true,
        // §6.2 crash-recovery: the extra-artifact plan is persisted atomically with the
        // primary's terminal write, BEFORE any sibling lands. A process death between the
        // primary completing and the fan-out (or mid-fan-out) therefore leaves a durable
        // record the sweep can finish instead of stranding paid extras behind the claim.
        extraArtifactUrls: poll.extraArtifactUrls,
      });
      // Land any additional artifacts from the SAME generation (e.g. Suno returns 2 clips) as
      // sibling completed jobs. Done after the primary completes: the atomic claim above already
      // guarantees a single winner, so siblings are created exactly once. (Primary-first ordering
      // means a mid-fan-out crash loses an extra clip rather than duplicating the set on retry.)
      if (ok && poll.extraArtifactUrls?.length) {
        await this.landExtraArtifacts(job, poll.extraArtifactUrls, poll.metadata);
      }
      if (ok) return 'completed';
      // completeJob defers transient failures back to `processing` with the provider
      // reference intact; only a terminal failure clears it and writes `failed`.
      return this._resultAfterFailedCompletion(job);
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
    patch?: { extraArtifactsJson?: string | null },
  ): Promise<boolean> {
    const count = patch
      ? await this._aiSettings.claimMediaJobStatus(
          organizationId,
          jobId,
          ['pending', 'processing'],
          'landing',
          patch,
        )
      : await this._aiSettings.claimMediaJobStatus(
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
  // §6.2 fan-out cap in one place and sends the aggregate batch notices for the extras
  // that landed / were dropped so paid siblings are not silent. Returns the number saved.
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
        // cannot be resumed if this process dies before finishing. The batch notices below
        // must still fire: a fan-out that landed paid extras without a durable plan would
        // otherwise strand them with no notice and nothing for the sweep to discover.
        this._logger.warn(
          `Could not persist the extra-artifact plan for job ${primary.id}: ${(err as Error).message}`,
        );
      }
    }
    const outcome = await this._landExtraArtifactBatch(
      primary,
      plan,
      durable,
      durable,
      false,
    );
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
        (plan.attempts ?? 0) >= MAX_EXTRA_ARTIFACT_BATCH_ATTEMPTS;
      try {
        const outcome = await this._landExtraArtifactBatch(
          primary,
          plan,
          true,
          !exhausted,
          true,
        );
        if (outcome.retryable > 0 && !exhausted) {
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
  // the aggregate notices.
  //
  // `retryUnknownErrors` keeps a thrown sibling read/create/claim retryable: the plan stays
  // outstanding and the next sweep tries that sibling again. It is false for a non-durable live
  // fan-out (no persisted plan to retry from, so the landed extras must be reported now) and for
  // a durable batch that has exhausted its bounded attempts (report the unknown state as lost).
  //
  // `reuseStoredArtifact` (the sweep path) checks for a File an interrupted sibling completion
  // already stored before downloading the plan URL again, so a crash after storage but before
  // the status write neither duplicates the File nor fails on an expired provider URL.
  private async _landExtraArtifactBatch(
    primary: AIMediaJob,
    plan: ExtraArtifactBatchPlan,
    durable: boolean,
    retryUnknownErrors: boolean,
    reuseStoredArtifact: boolean,
  ): Promise<{ saved: number; retryable: number }> {
    if (plan.finalizing) {
      // A previous finalizer claimed the notice and died before clearing the plan: send it from
      // the persisted sibling rows instead of leaving the batch silently unnotified. A thrown
      // sibling read is retried with the same bounded attempt budget as the landing path, so a
      // batch stuck on an unreadable row is eventually reported and released instead of
      // occupying the sweep forever.
      const outcome = await this._tallyExtraArtifactBatch(primary, plan, retryUnknownErrors);
      if (outcome.pending > 0) {
        return { saved: outcome.saved, retryable: outcome.retryable };
      }
      return {
        saved: await this._notifyExtraArtifactBatch(primary, plan, outcome, true),
        retryable: 0,
      };
    }
    const outcome = await this._landAttemptableExtraArtifacts(
      primary,
      plan,
      retryUnknownErrors,
      reuseStoredArtifact,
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
    reuseStoredArtifact: boolean,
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
          reasons.push(userFacingFailureReason(sibling.error));
          continue;
        }
        if (
          reuseStoredArtifact &&
          (sibling.status === 'pending' || sibling.status === 'processing')
        ) {
          let artifact: {
            id: string;
            path: string;
            type: string;
            metadata: unknown;
          } | null;
          try {
            artifact = await this._fileService.findGeneratedMediaByJobId(
              sibling.organizationId,
              sibling.id,
              'ai-media',
            );
          } catch (err) {
            // Unknown state: do not fall through and re-download, which would duplicate a File
            // the crashed completion may already have stored. Leave it for the next sweep.
            const message = (err as Error).message;
            if (retryUnknownErrors) {
              pending++;
              retryable++;
              this._logger.warn(
                `Extra artifact for job ${primary.id} could not be checked yet; will retry: ${message}`,
              );
            } else {
              reasons.push(userFacingFailureReason(message));
              this._logger.warn(
                `Failed to check extra artifact for job ${primary.id}: ${message}`,
              );
            }
            continue;
          }
          if (artifact) {
            const finalized = await this._aiSettings.completeMediaJobFromArtifact(
              sibling.organizationId,
              sibling.id,
              ['pending', 'processing'],
              artifact.path,
            );
            if (finalized === 1) {
              // Ancillary state only (e.g. video thumbnail); the batch resume sends the one
              // aggregate notice, never an individual per-sibling ready notice.
              await this._reconcileRecoveredArtifact(sibling, artifact, { notify: false });
              saved++;
              continue;
            }
            // Another worker claimed or completed the row while we checked: fall through to the
            // normal claim/re-read path, which counts it without downloading twice.
          }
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
            reasons.push(userFacingFailureReason(after.error));
          } else if (!after && !retryUnknownErrors) {
            // No durable retry is available, so surface the unconfirmed sibling as not saved.
            reasons.push(
              userFacingFailureReason((reReadError as Error | undefined)?.message),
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
          reasons.push(userFacingFailureReason(after.error));
        } else if (!after && !retryUnknownErrors) {
          // No durable retry is available, so surface the unconfirmed sibling as not saved.
          reasons.push(
            userFacingFailureReason((reReadError as Error | undefined)?.message),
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
          reasons.push(userFacingFailureReason(message));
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
    void plan;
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
  // A thrown read is an unknown state: retryable while the attempt budget remains, then reported
  // as dropped (and retryable stays 0 on the terminal pass).
  private async _tallyExtraArtifactBatch(
    primary: AIMediaJob,
    plan: ExtraArtifactBatchPlan,
    retryUnknownErrors: boolean,
  ): Promise<{ saved: number; reasons: string[]; pending: number; retryable: number }> {
    let saved = 0;
    const reasons: string[] = [];
    let pending = 0;
    let retryable = 0;
    for (let index = 0; index < plan.urls.length; index++) {
      const siblingId = extraArtifactSiblingId(primary.id, index);
      let sibling: AIMediaJob | null = null;
      try {
        sibling = await this.getJob(siblingId, primary.organizationId);
      } catch (err) {
        if (retryUnknownErrors) {
          pending++;
          retryable++;
        } else {
          reasons.push(userFacingFailureReason((err as Error).message));
        }
        continue;
      }
      if (!sibling) {
        reasons.push('the extra artifact record is no longer available');
      } else if (sibling.status === 'completed') {
        saved++;
      } else if (sibling.status === 'failed') {
        reasons.push(userFacingFailureReason(sibling.error));
      } else {
        pending++;
      }
    }
    return { saved, reasons, pending, retryable };
  }

  // Elect one notifier with a CAS on the plan, then send the aggregate notices. The plan moves
  // to its `finalizing` tombstone first so a live completion racing the sweep cannot fire a
  // second notice; it is cleared only after every notice succeeds, so a failed notification is
  // retried by the sweep instead of vanishing. At-least-once: a crash between the notification
  // insert and the clear can re-send the same notice — losing it is the failure mode this fixes.
  //
  // `durable` false means this pass built the plan locally and its best-effort persistence write
  // failed. There is no persisted state to CAS or clear (and the sweep cannot discover the
  // batch), yet the extras already landed — so send the aggregate notices directly rather than
  // leaving paid files reachable only by browsing the library.
  private async _notifyExtraArtifactBatch(
    primary: AIMediaJob,
    plan: ExtraArtifactBatchPlan,
    outcome: { saved: number; reasons: string[]; pending: number },
    durable: boolean,
  ): Promise<number> {
    if (!plan.finalizing) {
      if (!durable) {
        await this._sendExtraArtifactBatchNotices(primary, plan, outcome);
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
    const notified = await this._sendExtraArtifactBatchNotices(primary, plan, outcome);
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
      if (!persisted) return null;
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

  // Siblings land with notify:false so the batch does not fire one notice per extra, but the
  // primary's single "ready" notice does not mention them either. The existing separate notices
  // report the saved extras and (when the cap or a storage failure dropped paid extras) what did
  // not land. Returns false if any notice failed so the durable plan is retried by the sweep.
  private async _sendExtraArtifactBatchNotices(
    primary: AIMediaJob,
    plan: ExtraArtifactBatchPlan,
    outcome: { saved: number; reasons: string[]; pending: number },
  ): Promise<boolean> {
    const { saved, reasons } = outcome;
    const attemptedExtras = plan.total;
    const overCap = Math.max(0, attemptedExtras - plan.urls.length);
    let ok = true;
    if (saved > 0) {
      const notified = await this._notify(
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
      ok = notified && ok;
    }
    // Keep the cap as a count instead of one `dropped` entry per over-cap URL: a runaway
    // provider response must not grow this list without bound, and a real storage failure
    // should remain the first (shown) reason.
    if (overCap > 0) {
      this._logger.warn(
        `Batch for job ${primary.id} returned ${attemptedExtras} extra artifacts; ` +
          `${overCap} exceeded the ${MAX_EXTRA_ARTIFACTS}-artifact fan-out cap and were not landed`,
      );
    }
    if (reasons.length > 0 || overCap > 0) {
      const notified = await this._notifyDroppedArtifacts(
        primary,
        attemptedExtras + 1,
        saved + 1,
        reasons,
        overCap,
      );
      ok = notified && ok;
    }
    return ok;
  }

  // The generation already charged the user for every artifact the provider returned; a
  // storage refusal, other storage error, or the §6.2 cap must not leave the extra ones
  // silently missing. One aggregated in-app notice per generation (not per artifact) names
  // what was lost. `capped` counts over-cap artifacts, which have no stored error to quote.
  private async _notifyDroppedArtifacts(
    primary: AIMediaJob,
    attempted: number,
    saved: number,
    dropped: string[],
    capped = 0,
  ): Promise<boolean> {
    const lost = dropped.length + capped;
    const reason = dropped[0] ?? EXTRA_ARTIFACTS_CAP_REASON;
    // A mixed batch loses artifacts both to storage failures and to the fan-out cap. Keep
    // the first actionable storage reason first, then account for the capped overflow so
    // those artifacts are not attributed to the storage reason.
    const capReason =
      dropped.length > 0 && capped > 0
        ? ` ${capped} more exceeded the ${MAX_EXTRA_ARTIFACTS}-extra-artifact limit.`
        : '';
    const title = lost === 1
      ? `1 generated ${artifactsNoun(primary.operation, 1)} was not saved`
      : `${lost} generated ${artifactsNoun(primary.operation, lost)} were not saved`;
    try {
      await this._notificationService.notify({
        orgId: primary.organizationId,
        category: 'media',
        title,
        message:
          `${saved} of ${attempted} ${artifactsNoun(primary.operation, attempted)} from ` +
          `${primary.provider} made it to your media library. ${lost} could not be stored: ` +
          `${reason}${capReason} The provider may still charge for the full batch.`,
        link: `/media/queue?job=${primary.id}`,
        metadata: {
          mediaJobId: primary.id,
          operation: primary.operation,
          provider: primary.provider,
          attemptedArtifacts: attempted,
          savedArtifacts: saved,
          droppedArtifacts: lost,
        },
        channels: { email: false, push: false, inApp: true },
      });
      return true;
    } catch (err) {
      this._logger.warn(
        `Media dropped-artifact notification failed job=${primary.id}: ${(err as Error).message}`,
      );
      return false;
    }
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
      baseName?: string;
    },
  ): Promise<BufferCompletionResult> {
    // M-06: idempotent, crash-safe completion for buffer-based jobs (local render,
    // slide, caption, transcript). These jobs have no provider poll path, so we must
    // guard the terminal transition ourselves. Claim the job into the transient
    // `landing` state before any storage writes; a crash after storage leaves the job
    // in `landing`, where reclaimStaleLandingJobs reuses the stored artifact (or resets
    // a local render to `pending` for re-render) instead of failing it.
    const current = await this.getJob(job.id, job.organizationId);
    if (!current) return 'failed';
    if (current.status === 'completed') return 'lost';
    if (current.status === 'failed') return 'failed';

    if (!(await this._claimForCompletion(current.id, current.organizationId))) {
      // Another worker owns (or just finished) this completion; never report a
      // failure for a non-failed row, so a caller cannot overwrite the winner's
      // terminal state. A row that is already failed stays a failure.
      const latest = await this.getJob(job.id, job.organizationId);
      return latest?.status === 'failed' ? 'failed' : 'lost';
    }

    // Track every File row written by this attempt so a later failure in the
    // completion chain (poster metadata, terminal status write) can remove the
    // partial artifacts instead of leaving unowned media in the library.
    let stored: StoredArtifact | undefined;
    const createdMediaIds: string[] = [];
    try {
      stored = await this._writeToTenantStorage({
        organizationId: current.organizationId,
        provider: current.provider,
        operation: current.operation,
        baseName: options?.baseName || `${current.operation}-${current.id}`,
        buffer,
        mime,
        folderId,
        metadata: {
          ...metadata,
          mediaJobId: current.id,
          provider: metadata?.provider || current.provider,
          mime,
          source: metadata?.source || 'ai-media',
          // Durable sweep marker: cleared once the persistent ready notice is
          // delivered. Notify-suppressed artifacts (internal previews/siblings)
          // never carry it so a restart sweep cannot emit an individual notice.
          ...(options?.notify === false
            ? {}
            : {
                readyNoticePending: true,
                readyNoticePendingAt: Date.now(),
              }),
          // Crash-recovery: the poster choice is decided before the render and
          // must survive a crash between storing this artifact and
          // saveRenderedVideoPoster. `posterTimestamp` also marks that this job
          // used the designer poster path (0 is a valid timestamp).
          ...(options?.poster
            ? {
                posterCustomPath: options.poster.customPath ?? null,
                posterTimestamp: options.poster.timestamp,
              }
            : {}),
        },
      });
      createdMediaIds.push(stored.mediaId);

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
            mediaJobId: current.id,
          },
        });
        createdMediaIds.push(thumbStored.mediaId);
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

      // Finalize with a compare-and-set that lets this live run win from any
      // non-completed state. On the fast path the row is still `landing`; a slow
      // upload can outlive the stale window, so the sweep may have already moved it
      // out of `landing` to `pending` (design render), `processing` (buffer job) or
      // `failed` (merge). Completing from those states still lands the finished
      // output instead of orphaning it. Only `completed` is off-limits: the sweep
      // already recovered this artifact, so do not notify or overwrite its terminal
      // state. Whichever path wins this transition owns the notification and the
      // `video_export` charge.
      const finalized = await this._aiSettings.completeMediaJobFromArtifact(
        current.organizationId,
        current.id,
        ['landing', 'pending', 'processing', 'failed'],
        stored.path,
      );
      if (finalized !== 1) return 'lost';

      return this._afterBufferCompletion(current, options, stored?.mediaId);
    } catch (err) {
      // updateMediaJob / completeMediaJobFromArtifact can commit and still throw
      // (e.g. the connection drops before the reply arrives). Re-read the row: if
      // it points at this attempt's artifact, the completion landed — keep the
      // artifact and deliver the ready notice the completed row is owed.
      if (stored) {
        const state = await this._completionState(current, stored);
        if (state === 'landed') {
          return this._afterBufferCompletion(current, options, stored.mediaId);
        }
        if (state === 'completed_other') {
          // Another worker completed the row from a different artifact and owns
          // its notice; this attempt's unreferenced File rows are safe to remove.
          await this._discardStoredMedia(
            current.organizationId,
            current.id,
            createdMediaIds,
          );
          return 'lost';
        }
        if (state === 'unknown') {
          // The confirmation read failed. Retry it once and, if still unreadable,
          // conditionally finalize from the stored artifact so the completed paid
          // artifact still gets its persistent ready notice instead of being
          // reported lost without one.
          const recovered = await this._recoverUnknownCompletion(current, stored, {
            recordPostCompletion: false,
          });
          if (recovered === 'landed') {
            return this._afterBufferCompletion(current, options, stored.mediaId);
          }
          if (recovered === 'completed_other') {
            await this._discardStoredMedia(
              current.organizationId,
              current.id,
              createdMediaIds,
            );
            return 'lost';
          }
          if (recovered === 'unresolved') {
            const disposition = await this._resolveUnresolvedCompletion(current);
            if (disposition === 'notify') {
              // The row is not pending/landing: the terminal write committed
              // before throwing (the fallback read stayed unavailable), so the
              // stored artifact's ready notice is owed now.
              return this._afterBufferCompletion(current, options, stored.mediaId);
            }
            this._rememberUnresolvedCompletion(current, stored, options);
            this._logger.warn(
              `Could not confirm completion state for media job ${current.id} after a buffer completion; preserving its stored artifact for reconciliation: ${(err as Error).message}`,
            );
            throw new UnknownCompletionError(err);
          }
        }
      }
      // Compensation: the job is about to become terminally failed, so the
      // objects and File rows written above have no owning job and must not
      // keep consuming storage or appear in the media library.
      await this._discardStoredMedia(
        current.organizationId,
        current.id,
        createdMediaIds,
      );
      await this.failJob(current, `Failed to store generated artifact: ${(err as Error).message}`, {
        notify: options?.notify,
        // A paid STT transcript that could not be stored (e.g. a storage quota
        // refusal racing the admission gate) was never delivered, so refund its
        // charge instead of keeping it. Other artifact failures keep the charge
        // because the provider completed the work and the caller may retry.
        reverseSpend: current.operation === 'stt',
      });
      return 'failed';
    }
  }

  // Runs after the terminal `completed` write for a buffer job. The job already
  // reached success, so a notification failure must not flip it to failed.
  private async _afterBufferCompletion(
    job: AIMediaJob,
    options?: { notify?: boolean },
    fileId?: string,
  ): Promise<BufferCompletionResult> {
    const shouldNotify = options?.notify !== false;
    let claim: ReadyNoticeClaim = { owned: true, managed: false, outcome: 'owned' };
    if (shouldNotify && fileId) {
      claim = await this._claimReadyNotice(job.organizationId, fileId);
      if (!claim.owned) {
        // Another instance already owns this artifact's ready notice.
        return 'completed';
      }
    }
    let notified = true;
    if (shouldNotify) {
      const isTranscript = job.operation === 'stt';
      notified = await this._notifyMediaJobWithResult(
        job,
        isTranscript ? 'Transcript ready' : `AI ${job.operation} ready`,
        isTranscript
          ? 'Your transcript is ready in Files.'
          : `Your generated ${job.operation} is ready in the media library.`,
        fileId
          ? { link: `/files?highlight=${encodeURIComponent(fileId)}` }
          : undefined,
      );
    }
    if (notified) {
      await this._completeReadyNoticeClaim(job.organizationId, fileId, claim);
    } else {
      await this._abandonReadyNoticeClaim(job.organizationId, fileId, claim);
    }
    return 'completed';
  }

  async completeJob(
    job: AIMediaJob,
    artifactUrl: string,
    metadata?: MediaArtifactMetadata,
    folderId?: string | null,
    options?: {
      notify?: boolean;
      retryable?: boolean;
      rethrowStorageQuota?: boolean;
      extraArtifactUrls?: string[];
    },
  ): Promise<boolean> {
    let stored: StoredArtifact | undefined;
    try {
      const extraArtifactBatchPlan = options?.extraArtifactUrls?.length
        ? serializeExtraArtifactBatch(options.extraArtifactUrls, metadata)
        : undefined;
      stored = await this.storeArtifact({
        organizationId: job.organizationId,
        provider: job.provider,
        operation: job.operation,
        jobId: job.id,
        artifactUrl,
        metadata,
        folderId,
        notify: options?.notify,
        ...(extraArtifactBatchPlan ? { extraArtifactBatchPlan } : {}),
      });
      return await this._finishJobCompletion(job, stored, {
        ...options,
        extraArtifactMetadata: metadata,
      });
    } catch (err) {
      if (stored) {
        const state = await this._completionState(job, stored);
        // The update can commit and still throw (e.g. the connection drops before
        // the reply arrives). If the job row already points at this artifact, the
        // completion landed: keep the File row/object and deliver the ready notice.
        if (state === 'landed') {
          return this._afterJobCompletion(job, stored, options);
        }
        if (state === 'completed_other') {
          await this._discardStoredMedia(job.organizationId, job.id, [stored.mediaId]);
          return true;
        }
        if (state === 'unknown') {
          // The confirmation read failed. Never delete a possible paid artifact:
          // retry the read and conditionally finalize from the stored artifact so
          // its persistent ready notice is delivered rather than lost.
          const extraPlanPatch = this._extraArtifactPlanPatch(job, {
            extraArtifactUrls: options?.extraArtifactUrls,
            extraArtifactMetadata: metadata,
          });
          const recovered = await this._recoverUnknownCompletion(job, stored, {
            metadata,
            extraArtifactUrls: options?.extraArtifactUrls,
            notify: options?.notify !== false,
            recordPostCompletion: true,
            extraPlanPatch,
          });
          if (recovered === 'landed') {
            return this._afterJobCompletion(job, stored, options);
          }
          if (recovered === 'completed_other') {
            await this._discardStoredMedia(job.organizationId, job.id, [stored.mediaId]);
            return true;
          }
          if (recovered === 'unresolved') {
            const disposition = await this._resolveUnresolvedCompletion(job);
            if (disposition === 'notify') {
              return this._afterJobCompletion(job, stored, options);
            }
            this._uncertainCompletions.set(job.id, {
              job,
              plan: buildPostCompletionPlan(stored, options?.notify !== false),
            });
            await this._persistUnresolvedExtraArtifactPlan(
              job,
              metadata,
              options?.extraArtifactUrls,
            );
            this._rememberUnresolvedCompletion(
              job,
              stored,
              options,
              extraPlanPatch,
            );
            this._uncertainArtifacts.set(job, stored);
            if (options?.retryable) {
              this._logger.warn(
                `Media job ${job.id} completion state unknown; keeping its stored artifact for reconciliation`,
              );
              return false;
            }
            throw new UnknownCompletionError(err);
          }
        }
        // The artifact was written but the terminal completion did not land. A
        // retry will store the artifact again, so remove this attempt's File row
        // and storage object before deferring/failing — otherwise the retry
        // leaves a second, unowned copy in the library and quota.
        await this._discardStoredMedia(job.organizationId, job.id, [stored.mediaId]);
      }
      return this._handleCompletionFailure(job, err, options);
    }
  }

  // Terminal artifact failures (expired/gone URL, invalid payload, oversize) are
  // written to `failed` as before. A transient failure on a caller that has a
  // retry path (the async poll sweep) instead returns the job to a pollable state
  // without touching its provider reference, up to MAX_ARTIFACT_RETRIES. Once the
  // budget is spent the real error is preserved and the job fails normally.
  private async _handleCompletionFailure(
    job: AIMediaJob,
    err: unknown,
    options?: { notify?: boolean; retryable?: boolean; rethrowStorageQuota?: boolean },
  ): Promise<boolean> {
    const message = `Failed to store generated artifact: ${redactError((err as Error).message, 800)}`;
    if (
      options?.retryable &&
      !(err instanceof TerminalArtifactError) &&
      (await this._consumeArtifactRetry(job))
    ) {
      await this._deferJobForRetry(job, message);
      return false;
    }
    await this.failJob(job, message, { notify: options?.notify, reverseSpend: false });
    // The sync studio path has a live HTTP request to answer. A storage-quota
    // refusal there must reach the caller as the same storage-specific 402
    // (the billing dialog), not collapse into `false` → a generic 500. Async
    // poll/webhook callers keep the boolean contract.
    if (
      options?.rethrowStorageQuota &&
      err instanceof HttpException &&
      err.getStatus() === HttpStatus.PAYMENT_REQUIRED
    ) {
      throw err;
    }
    return false;
  }

  // Count one retry for this job. A Redis outage must not discard a paid render:
  // stay retryable and let the 24h job timeout bound it.
  private async _consumeArtifactRetry(job: AIMediaJob): Promise<boolean> {
    try {
      const key = `media:artifact-retry:${job.id}`;
      const attempts = await this._redis.client.incr(key);
      if (attempts === 1) await this._redis.client.expire(key, JOB_TIMEOUT_MS / 1000);
      return attempts <= MAX_ARTIFACT_RETRIES;
    } catch {
      return true;
    }
  }

  private async _deferJobForRetry(job: AIMediaJob, message: string): Promise<void> {
    this._logger.warn(
      `Media job completion deferred for retry provider=${job.provider} job=${job.id} operation=${job.operation} message=${message}`,
    );
    try {
      // Async completions were claimed into the transient `landing` state; put
      // them back in the pollable set. artifactUrl (the pending:// provider
      // reference) is deliberately left untouched.
      const moved = await this._aiSettings.claimMediaJobStatus(
        job.organizationId,
        job.id,
        ['landing', 'pending', 'processing'],
        'processing',
      );
      if (!moved) {
        this._logger.warn(
          `Media job ${job.id} could not be moved back to processing; stale-landing recovery will re-drive it.`,
        );
      }
    } catch (err) {
      // Database outage: leave the row in `landing`; reclaimStaleLandingJobs
      // re-drives it once the database is reachable again.
      this._logger.warn(`Failed to defer media job ${job.id} for retry: ${(err as Error).message}`);
    }
  }

  private async _latestJobOrNull(job: AIMediaJob): Promise<AIMediaJob | null> {
    try {
      return await this.getJob(job.id, job.organizationId);
    } catch {
      return null;
    }
  }

  // Map the post-failure row state to processJob's result: a deferred job stays
  // pending, a terminal failure is failed, and another worker may already have
  // completed it in the meantime. A completed row with durable post-completion
  // state still owes its ready notice/thumbnail, so reconcile it here.
  private async _resultAfterFailedCompletion(
    job: AIMediaJob,
  ): Promise<'pending' | 'completed' | 'failed'> {
    const key = `${job.organizationId}:${job.id}`;
    const latest = await this._latestJobOrNull(job);
    if (!latest || (latest.status !== 'failed' && this.providerJobRef(latest))) {
      return 'pending';
    }
    if (latest.status === 'completed') {
      this._unresolvedMediaJobs.delete(key);
      const stored = this._uncertainArtifacts.get(job);
      if (stored) this._uncertainArtifacts.delete(job);
      const uncertain = this._uncertainCompletions.get(job.id);
      this._uncertainCompletions.delete(job.id);
      if (latest.postCompletionState) {
        await this._reconcileCompletedJob(job, latest);
      } else if (this._hasDurablePostCompletion()) {
        // A completed row whose durable state is already null has had its side
        // effects delivered and cleared (possibly by a concurrent sweep), so
        // never replay a process-local plan.
      } else if (stored && (!latest.artifactUrl || latest.artifactUrl === stored.path)) {
        await this._afterJobCompletion(latest, stored);
      } else if (uncertain) {
        await this._reconcileCompletedJob(job, latest, uncertain.plan);
      }
      return 'completed';
    }
    if (latest.status === 'failed') {
      this._unresolvedMediaJobs.delete(key);
      this._uncertainCompletions.delete(job.id);
    }
    return 'failed';
  }

  private _hasDurablePostCompletion(): boolean {
    return (
      typeof this._aiSettings.getPendingPostCompletionJobs === 'function' &&
      typeof this._aiSettings.claimPostCompletionState === 'function'
    );
  }

  // Run the post-completion side effects (ready notice + video thumbnail enqueue)
  // for a completed row reached through an unknown completion. Prefer the durable
  // plan; fall back to the stored artifact lookup for legacy/mock rows.
  private async _reconcileCompletedJob(
    job: AIMediaJob,
    latest: AIMediaJob,
    fallbackPlan?: PostCompletionPlan,
  ): Promise<void> {
    if (latest.postCompletionState) {
      await this._reconcileOnePostCompletion(latest);
      return;
    }
    if (fallbackPlan) {
      const result = await this._runPostCompletionSideEffects(latest, fallbackPlan);
      if (result.complete) {
        await this._clearPostCompletionState(latest);
      } else {
        this._uncertainCompletions.set(job.id, { job, plan: result.plan });
      }
      return;
    }
    try {
      const artifact = await this._fileService.findGeneratedMediaByJobId(
        job.organizationId,
        job.id,
        'ai-media',
      );
      if (artifact && (!latest.artifactUrl || latest.artifactUrl === artifact.path)) {
        const plan = buildPostCompletionPlan(
          { mediaId: artifact.id, path: artifact.path, mediaType: artifact.type },
          true,
        );
        const result = await this._runPostCompletionSideEffects(latest, plan);
        if (!result.complete) {
          this._uncertainCompletions.set(job.id, { job, plan: result.plan });
        }
        return;
      }
    } catch (err) {
      this._logger.warn(
        `Could not reconcile completed media job ${job.id} from its artifact: ${(err as Error).message}`,
      );
    }
    // No artifact lookup was available; still deliver the ready notice the
    // completed row is owed (the thumbnail path already ran if the file exists).
    await this.notifyMediaJob(
      latest,
      `AI ${latest.operation} ready`,
      `Your generated ${latest.operation} is ready in the media library.`,
    );
  }

  private async _completeSlideshowJob(
    job: AIMediaJob,
    slides: string[],
    metadata?: MediaArtifactMetadata,
    options?: { retryable?: boolean },
  ): Promise<boolean> {
    let stored: StoredArtifact | undefined;
    try {
      const transformed = await transformReelFarmSlideshow(
        slides,
        reelFarmSlideshowOptions(job.inputJson),
      );
      stored = await this._storeBufferArtifact({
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
      if (stored) {
        const state = await this._completionState(job, stored);
        // Same commit-then-throw guard as the URL-artifact path: if the row
        // already points at this artifact, completion landed and still owes its
        // ready notice.
        if (state === 'landed') {
          return this._afterJobCompletion(job, stored);
        }
        if (state === 'completed_other') {
          await this._discardStoredMedia(job.organizationId, job.id, [stored.mediaId]);
          return true;
        }
        if (state === 'unknown') {
          const recovered = await this._recoverUnknownCompletion(job, stored, {
            metadata,
            notify: true,
            recordPostCompletion: true,
          });
          if (recovered === 'landed') {
            return this._afterJobCompletion(job, stored);
          }
          if (recovered === 'completed_other') {
            await this._discardStoredMedia(job.organizationId, job.id, [stored.mediaId]);
            return true;
          }
          if (recovered === 'unresolved') {
            const disposition = await this._resolveUnresolvedCompletion(job);
            if (disposition === 'notify') {
              return this._afterJobCompletion(job, stored);
            }
            this._uncertainCompletions.set(job.id, {
              job,
              plan: buildPostCompletionPlan(stored, true),
            });
            this._rememberUnresolvedCompletion(job, stored);
            this._uncertainArtifacts.set(job, stored);
            if (options?.retryable) {
              this._logger.warn(
                `Media job ${job.id} slideshow completion state unknown; keeping its stored artifact for reconciliation`,
              );
              return false;
            }
            throw new UnknownCompletionError(err);
          }
        }
        await this._discardStoredMedia(job.organizationId, job.id, [stored.mediaId]);
      }
      return this._handleCompletionFailure(job, err, options);
    }
  }

  private async _finishJobCompletion(
    job: AIMediaJob,
    stored: StoredArtifact,
    options?: {
      notify?: boolean;
      extraArtifactUrls?: string[];
      extraArtifactMetadata?: MediaArtifactMetadata;
    },
  ): Promise<boolean> {
    const extraArtifactsJson = options?.extraArtifactUrls?.length
      ? serializeExtraArtifactBatch(
          options.extraArtifactUrls,
          options.extraArtifactMetadata,
        )
      : undefined;
    await this._aiSettings.updateMediaJob(job.organizationId, job.id, {
      status: 'completed',
      artifactUrl: stored.path,
      error: null,
      // KAN-2530: the terminal write atomically records the outstanding post-completion
      // side effects so a failed confirmation read or worker restart can still deliver
      // the ready notice and video-thumbnail setup from the sweep.
      postCompletionState: serializePostCompletionPlan(
        buildPostCompletionPlan(stored, options?.notify !== false),
      ),
      // §6.2 crash-recovery: the batch plan is part of the terminal transition, never a later
      // second write — otherwise a crash in between would still lose the paid extras.
      ...(extraArtifactsJson
        ? { extraArtifactsJson, extraBatchPending: true }
        : {}),
    });

    return this._afterJobCompletion(job, stored, options);
  }

  // Runs after the terminal `completed` write. Must never throw: the job already
  // reached success, so a thumbnail or notification failure must not flip it to
  // failed or discard the artifact its row now points at. Also used when the
  // completed write committed but threw before replying.
  private async _afterJobCompletion(
    job: AIMediaJob,
    stored: StoredArtifact,
    options?: { notify?: boolean },
  ): Promise<boolean> {
    const plan = buildPostCompletionPlan(stored, options?.notify !== false);
    await this._deliverPostCompletion(job, plan);
    return true;
  }

  // Claim the durable post-completion state, deliver the notice/thumbnail, and clear
  // it only after every owed side effect has been delivered (or intentionally skipped).
  // When one side effect fails transiently, the delivered progress (e.g. notice sent,
  // thumbnail still pending) is persisted so the next sweep retries only what remains.
  // A claim failure (a concurrent sweep owns it) leaves the state for that owner; a
  // crash between send and clear replays at-least-once instead of losing the notice.
  private async _deliverPostCompletion(
    job: AIMediaJob,
    plan: PostCompletionPlan,
    expectedState?: string,
  ): Promise<boolean> {
    const expected = expectedState ?? serializePostCompletionPlan(plan);
    const finalizingPlan = plan.finalizing ? plan : { ...plan, finalizing: true };
    let expectedAfterClaim = expected;
    if (!plan.finalizing && typeof this._aiSettings.claimPostCompletionState === 'function') {
      const next = serializePostCompletionPlan(finalizingPlan);
      try {
        const claimed = await this._aiSettings.claimPostCompletionState(
          job.organizationId,
          job.id,
          expected,
          next,
        );
        if (!claimed) {
          this._uncertainCompletions.delete(job.id);
          return true;
        }
        this._uncertainCompletions.delete(job.id);
        expectedAfterClaim = next;
      } catch (err) {
        this._logger.warn(
          `Could not claim post-completion delivery for media job ${job.id}: ${(err as Error).message}`,
        );
        return true;
      }
    }
    const result = await this._runPostCompletionSideEffects(job, finalizingPlan);
    if (!result.complete) {
      await this._persistPostCompletionProgress(job, expectedAfterClaim, result.plan);
      return false;
    }
    await this._clearPostCompletionState(job);
    return true;
  }

  private needsPostCompletionThumbnail(plan: PostCompletionPlan): boolean {
    return plan.mediaType === 'video' && !!plan.mediaId && plan.thumbnailDone !== true;
  }

  private needsPostCompletionNotice(plan: PostCompletionPlan): boolean {
    return plan.notify !== false;
  }

  private async _reconcileVideoThumbnail(
    job: AIMediaJob,
    mediaId: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    if (metadata.internal === 'design-submission') return;
    const thumbnail = await this._fileService.findGeneratedMediaByJobId(
      job.organizationId,
      job.id,
      'ai-media-thumbnail',
    );
    const hasPoster = typeof metadata.posterTimestamp === 'number';
    const posterTimestamp = hasPoster ? (metadata.posterTimestamp as number) : 0;
    const customPosterPath =
      typeof metadata.posterCustomPath === 'string' && metadata.posterCustomPath.length > 0
        ? metadata.posterCustomPath
        : undefined;
    if (thumbnail) {
      if (hasPoster) {
        await this._fileService.saveRenderedVideoPoster(job.organizationId, {
          id: mediaId,
          generatedPosterUrl: thumbnail.path,
          thumbnail: customPosterPath || thumbnail.path,
          thumbnailTimestamp: posterTimestamp,
          alt: '',
        });
      } else {
        await this._fileService.saveMediaInformation(job.organizationId, {
          id: mediaId,
          thumbnail: thumbnail.path,
          alt: '',
          thumbnailTimestamp: 0,
        });
      }
    } else if (customPosterPath) {
      await this._fileService.saveMediaInformation(job.organizationId, {
        id: mediaId,
        thumbnail: customPosterPath,
        alt: '',
        thumbnailTimestamp: posterTimestamp,
      });
    } else {
      this._videoThumbnailService.enqueueGenerate(job.organizationId, mediaId);
    }
  }

  private async _runPostCompletionSideEffects(
    job: AIMediaJob,
    plan: PostCompletionPlan,
  ): Promise<{ plan: PostCompletionPlan; complete: boolean }> {
    const next: PostCompletionPlan = { ...plan };
    let claim: ReadyNoticeClaim = { owned: true, managed: false, outcome: 'owned' };
    if (this.needsPostCompletionNotice(plan) && plan.mediaId) {
      claim = await this._claimReadyNotice(job.organizationId, plan.mediaId);
      if (!claim.owned) {
        if (claim.outcome === 'busy') {
          // Another instance/sweep holds a live claim on this artifact's marker and
          // owns its remaining notice + ancillary setup. Leave the durable state
          // (including thumbnailDone) intact so that owner or a later sweep after
          // lease expiry finishes it instead of clearing it from under them.
          return { plan: next, complete: false };
        }
        // The marker is already finalized: the ready notice was delivered, so
        // suppress only the notice and still reconcile any owed video thumbnail.
        next.notify = false;
      }
    }
    if (this.needsPostCompletionThumbnail(plan)) {
      try {
        const file = await this._fileService.getFileById(job.organizationId, plan.mediaId!);
        const metadata = file?.metadata && typeof file.metadata === 'object' && !Array.isArray(file.metadata)
          ? file.metadata as Record<string, unknown>
          : {};
        await this._reconcileVideoThumbnail(job, plan.mediaId!, metadata);
        next.thumbnailDone = true;
      } catch (err) {
        this._logger.warn(
          `Post-completion thumbnail setup failed for job ${job.id}: ${(err as Error).message}`,
        );
      }
    }

    // §6.2: siblings (extra takes) pass notify:false — the batch's primary already told
    // the user "ready", and `_landExtraArtifacts` sends one aggregate notice for the saved
    // extras. A sibling that fails between create and complete must not fire a spurious
    // failure notification for a take the user never asked for.
    if (this.needsPostCompletionNotice(next)) {
      const notified = await this._notifyMediaJobWithResult(
        job,
        `AI ${job.operation} ready`,
        `Your generated ${job.operation} is ready in the media library.`,
        next.mediaId
          ? { link: `/files?highlight=${encodeURIComponent(next.mediaId)}` }
          : undefined,
      );
      if (notified) {
        next.notify = false;
        await this._completeReadyNoticeClaim(job.organizationId, next.mediaId, claim);
      } else {
        await this._abandonReadyNoticeClaim(job.organizationId, next.mediaId, claim);
      }
    }
    const complete =
      !this.needsPostCompletionThumbnail(next) && !this.needsPostCompletionNotice(next);
    return { plan: next, complete };
  }

  private async _persistPostCompletionProgress(
    job: AIMediaJob,
    expectedState: string,
    plan: PostCompletionPlan,
  ): Promise<boolean> {
    if (typeof this._aiSettings.claimPostCompletionState !== 'function') return false;
    try {
      const nextState = serializePostCompletionPlan(plan);
      if (nextState === expectedState) return true;
      const claimed = await this._aiSettings.claimPostCompletionState(
        job.organizationId,
        job.id,
        expectedState,
        nextState,
      );
      return claimed;
    } catch (err) {
      this._logger.warn(
        `Could not persist post-completion progress for media job ${job.id}: ${(err as Error).message}`,
      );
      return false;
    }
  }

  // Sweep entry: deliver every completed job whose durable post-completion side
  // effects have not been confirmed delivered. Safe across restarts and failed reads.
  async reconcilePendingPostCompletions(limit = 20): Promise<number> {
    const hasDurableLookup =
      typeof this._aiSettings.getPendingPostCompletionJobs === 'function';
    let jobs: AIMediaJob[] = [];
    if (hasDurableLookup) {
      try {
        jobs = (await this._aiSettings.getPendingPostCompletionJobs(limit)) ?? [];
      } catch (err) {
        this._logger.warn(
          `Post-completion reconciliation lookup failed: ${(err as Error).message}`,
        );
        jobs = [];
      }
    }
    let reconciled = 0;
    if (!hasDurableLookup && this._uncertainCompletions.size > 0) {
      // Defensive fallback for callers/mocks without the durable lookup: revisit the
      // process-local uncertain jobs and reconcile if their row is now completed.
      for (const [jobId, uncertain] of [...this._uncertainCompletions]) {
        try {
          const latest = await this.getJob(uncertain.job.id, uncertain.job.organizationId);
          if (latest?.status !== 'completed') continue;
          if (latest.postCompletionState) {
            jobs.push(latest);
            continue;
          }
          const result = await this._runPostCompletionSideEffects(
            latest,
            uncertain.plan,
          );
          if (result.complete) {
            await this._clearPostCompletionState(latest);
            this._uncertainCompletions.delete(jobId);
            reconciled++;
          } else {
            this._uncertainCompletions.set(jobId, {
              ...uncertain,
              plan: result.plan,
            });
          }
        } catch {
          // DB still unavailable: leave it for the next pass.
        }
      }
    }
    for (const job of jobs) {
      try {
        if (await this._reconcileOnePostCompletion(job)) reconciled++;
      } catch (err) {
        this._logger.warn(
          `Post-completion reconciliation failed for job ${job.id}: ${(err as Error).message}`,
        );
      }
    }
    return reconciled;
  }

  private async _reconcileOnePostCompletion(job: AIMediaJob): Promise<boolean> {
    if (job.status !== 'completed') {
      // A failed/landing row must never deliver success side effects; drop any stale
      // durable state that outlived its status transition.
      await this._clearPostCompletionState(job);
      return false;
    }
    const raw = job.postCompletionState;
    const plan = parsePostCompletionPlan(raw);
    if (!plan) {
      // Unreadable state would otherwise occupy the sweep forever; drop it.
      await this._clearPostCompletionState(job);
      return false;
    }
    let claimedPlan = plan;
    let expectedState = raw!;
    if (!plan.finalizing) {
      const next = serializePostCompletionPlan({ ...plan, finalizing: true });
      if (typeof this._aiSettings.claimPostCompletionState === 'function') {
        let claimed = false;
        try {
          claimed = await this._aiSettings.claimPostCompletionState(
            job.organizationId,
            job.id,
            raw!,
            next,
          );
        } catch (err) {
          this._logger.warn(
            `Could not claim post-completion job ${job.id}: ${(err as Error).message}`,
          );
          return false;
        }
        if (!claimed) return false;
        this._uncertainCompletions.delete(job.id);
        this._unresolvedMediaJobs.delete(`${job.organizationId}:${job.id}`);
        expectedState = next;
      }
      claimedPlan = { ...plan, finalizing: true };
    }
    const result = await this._runPostCompletionSideEffects(job, claimedPlan);
    if (!result.complete) {
      await this._persistPostCompletionProgress(job, expectedState, result.plan);
      return false;
    }
    await this._clearPostCompletionState(job);
    return true;
  }

  private async _clearPostCompletionState(job: AIMediaJob): Promise<void> {
    try {
      await this._aiSettings.clearPostCompletionState?.(job.organizationId, job.id);
    } catch (err) {
      this._logger.warn(
        `Could not clear post-completion state for media job ${job.id}: ${(err as Error).message}`,
      );
    }
    this._uncertainCompletions.delete(job.id);
    this._unresolvedMediaJobs.delete(`${job.organizationId}:${job.id}`);
  }

  // Persist the paid extra-artifact plan even when the terminal completion could not be
  // confirmed or conditionally finalized. `extraBatchPending` stays false until the
  // primary is actually completed, so the batch sweep never races ahead of the primary.
  private async _persistUnresolvedExtraArtifactPlan(
    job: AIMediaJob,
    metadata?: MediaArtifactMetadata,
    extraArtifactUrls?: string[],
  ): Promise<void> {
    if (!extraArtifactUrls?.length) return;
    const extraArtifactsJson = serializeExtraArtifactBatch(extraArtifactUrls, metadata);
    try {
      await this._aiSettings.updateMediaJob(job.organizationId, job.id, {
        extraArtifactsJson,
      });
    } catch (err) {
      this._logger.warn(
        `Could not persist the extra-artifact plan for unresolved media job ${job.id}: ${(err as Error).message}`,
      );
    }
  }

  async failJob(
    job: AIMediaJob,
    error: string,
    options?: { notify?: boolean; kind?: UpstreamErrorKind; reverseSpend?: boolean },
  ): Promise<void> {
    // Never overwrite a possible success with a failure. A completion update can
    // commit and still throw; callers' catch blocks then call failJob with a stale
    // job object. Read the row fresh first: a completed row is refused, and a
    // failed read leaves the row/artifact untouched for stale-landing recovery.
    let current: AIMediaJob | null;
    try {
      current = await this.getJob(job.id, job.organizationId);
    } catch (err) {
      this._logger.warn(
        `Could not confirm media job ${job.id} state before failing; preserving it for reconciliation: ${(err as Error).message}`,
      );
      return;
    }
    if (current?.status === 'completed') {
      this._logger.warn(
        `Refusing to fail media job ${job.id} because it is already completed`,
      );
      return;
    }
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
    const failurePatch = {
      error: stored.slice(0, 1000),
      ...(this.providerJobRef(job) ? { artifactUrl: null } : {}),
      // A failed row must not retain outstanding post-completion side effects:
      // a committed `completed` write can throw before replying and still be
      // followed by this terminal failure, which discards the stored artifact.
      postCompletionState: null,
    };
    if (current) {
      // Conditional transition from the freshly read status: if a concurrent
      // completion moved the row to `completed` after the read, count is 0 and we
      // leave that terminal success (and its charge/notification) untouched.
      const claimed = await this._aiSettings.claimMediaJobStatus(
        job.organizationId,
        job.id,
        [current.status],
        'failed',
        failurePatch,
      );
      if (claimed !== 1) {
        this._logger.warn(
          `Media job ${job.id} changed state while failing; preserving it for reconciliation`,
        );
        return;
      }
    } else {
      // No row was returned (e.g. a missing/legacy row in unit fakes); keep the
      // existing update contract so a real missing row still fails loudly.
      await this._aiSettings.updateMediaJob(job.organizationId, job.id, {
        status: 'failed',
        ...failurePatch,
      });
    }
    this._uncertainCompletions.delete(job.id);
    this._unresolvedMediaJobs.delete(`${job.organizationId}:${job.id}`);
    // An accepted job is charged when the provider takes the submission
    // (KAN-1440). If it then fails or times out, no artifact was delivered, so
    // give the spend back. Storage failures after provider completion pass
    // reverseSpend:false — the provider did the work and keeps the charge.
    if (options?.reverseSpend !== false) await this._reverseSpend(job);
    if (kind === 'quota') await this._notifyQuotaOwners(job);
    if (options?.notify === false) return;
    await this.notifyMediaJob(
      job,
      `AI ${job.operation} failed`,
      `Your ${job.operation} generation with ${job.provider} failed: ${canonicalMessage.slice(0, 200)}`,
    );
  }

  // Compensate the charge recorded when the provider accepted this job. The
  // charge row is the source of truth: the budget service only refunds it when
  // `media-charge-<jobId>` exists, so failures from jobs that were never
  // charged (caption/slide pipelines) leave the ledger untouched. The
  // deterministic refund id makes this idempotent per
  // job: a webhook replay or sweep re-run collides with the credit already
  // written and is a no-op.
  private async _reverseSpend(job: AIMediaJob): Promise<void> {
    try {
      const credited = await this._budget.creditSpend({
        organizationId: job.organizationId,
        chargeId: `media-charge-${job.id}`,
        idempotencyKey: `media-refund-${job.id}`,
      });
      if (credited) {
        this._logger.warn(`Reversed media spend for failed job ${job.id}`);
      }
    } catch (err) {
      // A failed compensation must never prevent the terminal job state.
      this._logger.warn(
        `Failed to reverse media spend for job ${job.id}: ${(err as Error).message}`,
      );
    }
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
  // File row so the URL is fetchable exactly like a clip src, but stamped
  // internal so the library visibility clauses never surface this transient
  // input as user content. Callers remove it if the follow-up transform fails.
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
        internal: 'segment-input',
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
    notify?: boolean;
    extraArtifactBatchPlan?: string;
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
    notify?: boolean;
    extraArtifactBatchPlan?: string;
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
      // Crash-recovery marker: lets a stale `landing` row be finalized from the
      // File its interrupted completion already wrote.
      mediaJobId: params.jobId,
      // Durable sweep marker: cleared once the persistent ready notice is
      // delivered. Notify-suppressed artifacts never carry it.
      ...(params.notify === false
        ? {}
        : {
            readyNoticePending: true,
            readyNoticePendingAt: Date.now(),
          }),
      // Durable extra-artifact plan: survives a later database outage that loses
      // the terminal completion update and every post-failure project write.
      ...(params.extraArtifactBatchPlan
        ? { [EXTRA_ARTIFACT_PLAN_METADATA_KEY]: params.extraArtifactBatchPlan }
        : {}),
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
  // segments captured in Media.metadata. Synchronous speech-to-text has no lifecycle
  // completion, so storing the document must also emit a persistent in-app notice:
  // the caller may navigate away before the HTTP response lands, and without this the
  // transcript is only a passive Files row the user has to discover manually.
  async storeTranscript(params: {
    organizationId: string;
    provider: string;
    text: string;
    segments?: { start: number; end: number; text: string }[];
    userId?: string;
  }): Promise<StoredArtifact> {
    const metadata: Record<string, unknown> = {
      provider: params.provider,
      mime: 'text/plain',
      source: 'stt',
      ...(params.segments ? { segments: params.segments } : {}),
    };
    const stored = await this._writeToTenantStorage({
      organizationId: params.organizationId,
      provider: params.provider,
      operation: 'stt',
      baseName: `transcript-${Date.now()}`,
      buffer: Buffer.from(params.text, 'utf-8'),
      mime: 'text/plain',
      metadata,
    });

    // Best-effort: a failed notice must never lose an already-stored transcript.
    // Personal artifact notices are addressed to the requester only — never the
    // whole organization; system-triggered stores without a requester stay silent.
    if (params.userId) {
      try {
        await this._notificationService.notify({
          orgId: params.organizationId,
          category: 'media',
          title: 'Transcript ready',
          message: 'Your transcript is ready in Files.',
          link: '/files',
          metadata: {
            mediaId: stored.mediaId,
            path: stored.path,
            provider: params.provider,
            operation: 'stt',
          },
          targetUserIds: [params.userId],
          inAppTargetUserId: params.userId,
          channels: { email: false, push: false, inApp: true },
        });
      } catch (err) {
        this._logger.warn(`Transcript notification failed: ${(err as Error).message}`);
      }
    }

    return stored;
  }

  // ── Polling sweep entrypoint (Temporal activity) ──

  // §3.1 crash-recovery: recover jobs stranded mid-completion (stuck in `landing`) before
  // the sweep runs, so the reclaimed rows are re-driven in this same pass. The cutoff is
  // far beyond the worst-case completeJob (bounded download + storage write), so a job on
  // the normal fast path is never reclaimed.
  async reclaimStaleLandingJobs(): Promise<number> {
    try {
      const stale = await this._aiSettings.getStaleLandingJobs(
        new Date(Date.now() - LANDING_STALE_MS),
      );
      let reclaimed = 0;
      // First retry completions whose row could not be read/finalized or parked
      // during the request, then reconcile any stored File whose durable ready
      // notice marker is still pending (covers process restarts and completed
      // rows the landing sweep can never select).
      reclaimed += await this._reclaimUnresolvedCompletions();
      reclaimed += await this._reclaimPendingReadyNotices();
      for (const job of stale) {
        try {
          if (await this._resumeStaleLandingJob(job)) reclaimed++;
        } catch (err) {
          // Best-effort: one unrecoverable row must never block the sweep, and the next
          // pass retries it (it is still `landing`).
          this._logger.warn(
            `Stale-landing recovery failed for job ${job.id}: ${(err as Error).message}`,
          );
        }
      }
      if (reclaimed > 0) {
        this._logger.warn(`Reclaimed ${reclaimed} media job(s) stranded in 'landing'`);
      }
      return reclaimed;
    } catch (err) {
      this._logger.warn(`Stale-landing reclaim failed: ${(err as Error).message}`);
      return 0;
    }
  }

  // Retry unresolved completions remembered from this process. Each entry also
  // has a durable File marker, so failure here is safe to retry next sweep.
  private async _reclaimUnresolvedCompletions(): Promise<number> {
    let reclaimed = 0;
    for (const [key, entry] of [...this._unresolvedMediaJobs.entries()]) {
      const { job, stored, notify, extraPlanPatch: rememberedExtraPlanPatch } = entry;
      try {
        const [found, latestBefore] = await Promise.all([
          this._fileService
            .findGeneratedMediaByJobId(job.organizationId, job.id, 'ai-media')
            .catch(() => null),
          this.getJob(job.id, job.organizationId).catch(() => null),
        ]);
        const sourceJob = latestBefore ?? job;
        // Prefer the plan persisted on the landing row or stamped on the primary
        // File metadata; fall back to the plan retained in memory when the row
        // read fails, so a paid extra batch is never completed without
        // `extraBatchPending`.
        const planPatch =
          this._extraArtifactPlanPatch(sourceJob, undefined, found?.metadata) ??
          rememberedExtraPlanPatch;
        const extraArtifactsJson =
          planPatch?.extraArtifactsJson ?? sourceJob.extraArtifactsJson ?? null;
        const extraPlan = parseExtraArtifactBatch(extraArtifactsJson);
        const hasProviderRef = !!this.providerJobRef(sourceJob);
        const patch: {
          extraArtifactsJson?: string;
          extraBatchPending?: boolean;
          postCompletionState?: string;
        } = {};
        if (extraPlan) {
          patch.extraArtifactsJson = extraArtifactsJson!;
          patch.extraBatchPending = true;
        }
        if (extraPlan || hasProviderRef) {
          patch.postCompletionState = serializePostCompletionPlan(
            buildPostCompletionPlan(stored, notify !== false),
          );
        }
        const finalized = Object.keys(patch).length
          ? await this._aiSettings.completeMediaJobFromArtifact(
              job.organizationId,
              job.id,
              ['landing', 'pending', 'processing'],
              stored.path,
              patch,
            )
          : await this._aiSettings.completeMediaJobFromArtifact(
              job.organizationId,
              job.id,
              ['landing', 'pending', 'processing'],
              stored.path,
            );
        if (finalized === 1) {
          await this._chargeRecoveredExport(sourceJob);
          if (patch.postCompletionState) {
            const updated =
              (await this.getJob(job.id, job.organizationId).catch(() => null)) ?? {
                ...sourceJob,
                status: 'completed',
                artifactUrl: stored.path,
                postCompletionState: patch.postCompletionState,
                ...(patch.extraArtifactsJson
                  ? { extraArtifactsJson: patch.extraArtifactsJson }
                  : {}),
                ...(patch.extraBatchPending !== undefined
                  ? { extraBatchPending: patch.extraBatchPending }
                  : {}),
              };
            await this._reconcileOnePostCompletion(updated);
          } else {
            const artifact =
              (await this._fileService
                .findGeneratedMediaByJobId(job.organizationId, job.id, 'ai-media')
                .catch(() => null)) ?? {
                id: stored.mediaId,
                path: stored.path,
                type: stored.mediaType,
                metadata: {},
              };
            await this._reconcileRecoveredArtifact(sourceJob, artifact, { notify });
          }
          if (extraPlan) {
            await this.resumePendingExtraArtifactBatches();
          }
          this._unresolvedMediaJobs.delete(key);
          this._uncertainArtifacts.delete(job);
          this._uncertainCompletions.delete(job.id);
          reclaimed++;
          continue;
        }
        const latest = await this.getJob(job.id, job.organizationId).catch(() => null);
        if (latest?.status === 'completed') {
          if (!latest.artifactUrl || latest.artifactUrl === stored.path) {
            if (latest.postCompletionState) {
              await this._reconcileOnePostCompletion(latest);
            } else {
              const artifact =
                (await this._fileService
                  .findGeneratedMediaByJobId(job.organizationId, job.id, 'ai-media')
                  .catch(() => null)) ?? {
                  id: stored.mediaId,
                  path: stored.path,
                  type: stored.mediaType,
                  metadata: {},
                };
              await this._reconcileRecoveredArtifact(latest, artifact, { notify });
            }
            if (latest.extraBatchPending) {
              await this.resumePendingExtraArtifactBatches();
            }
            reclaimed++;
          }
          this._unresolvedMediaJobs.delete(key);
          this._uncertainArtifacts.delete(job);
        } else if (latest?.status === 'failed') {
          this._unresolvedMediaJobs.delete(key);
          this._uncertainArtifacts.delete(job);
          this._uncertainCompletions.delete(job.id);
        }
      } catch (err) {
        this._logger.warn(
          `Unresolved completion recovery failed for job ${job.id}: ${(err as Error).message}`,
        );
      }
    }
    return reclaimed;
  }

  // Reconcile stored Files whose durable ready-notice marker was not cleared
  // (notification/DB outage, crash after storage, or a completed row whose
  // terminal write committed before the connection dropped).
  //
  // A non-completed row is owned by its live completion until the marker/row
  // has been stale for LANDING_STALE_MS; otherwise the minutely sweep could
  // finalize the row and notify while the live worker is still mid-completion,
  // producing a duplicate notice. Completed rows are reconciled immediately and
  // cross-instance ownership is serialized by the marker claim.
  private async _reclaimPendingReadyNotices(limit = 100): Promise<number> {
    const findPending = (
      this._fileService as unknown as {
        findGeneratedMediaPendingReadyNotice?: (
          limit?: number,
        ) => Promise<
          Array<{
            id: string;
            organizationId: string;
            path: string;
            type: string;
            metadata: unknown;
            createdAt?: Date | string | null;
          }>
        >;
      }
    ).findGeneratedMediaPendingReadyNotice;
    if (typeof findPending !== 'function') return 0;
    let files: Array<{
      id: string;
      organizationId: string;
      path: string;
      type: string;
      metadata: unknown;
      createdAt?: Date | string | null;
    }>;
    try {
      files = await findPending.call(this._fileService, limit);
    } catch (err) {
      this._logger.warn(`Pending ready-notice lookup failed: ${(err as Error).message}`);
      return 0;
    }
    let reclaimed = 0;
    for (const file of files) {
      const metadata =
        file.metadata && typeof file.metadata === 'object' && !Array.isArray(file.metadata)
          ? (file.metadata as Record<string, unknown>)
          : {};
      if (metadata.readyNoticePending === false) continue;
      const jobId = typeof metadata.mediaJobId === 'string' ? metadata.mediaJobId : null;
      if (!jobId) {
        // Orphaned marker (no job id): clear it so it cannot occupy the sweep's
        // oldest-first batch forever.
        await this._clearReadyNoticePending(file.organizationId, file.id);
        continue;
      }
      try {
        const job = await this._aiSettings.getMediaJobByIdUnscoped(jobId);
        if (!job || job.organizationId !== file.organizationId) {
          // A missing job row, or one belonging to another org (e.g. an
          // imported File retaining its original metadata.mediaJobId), cannot
          // own this File's notice. Clear the marker with the File's org so it
          // never starves real markers.
          await this._clearReadyNoticePending(file.organizationId, file.id);
          continue;
        }
        const key = `${job.organizationId}:${job.id}`;
        if (this._unresolvedMediaJobs.has(key)) continue;
        if (job.status === 'completed') {
          if (!job.artifactUrl || job.artifactUrl === file.path) {
            if (job.postCompletionState) {
              await this._reconcileOnePostCompletion(job);
            } else {
              await this._reconcileRecoveredArtifact(job, file);
            }
            reclaimed++;
          } else {
            await this._clearReadyNoticePending(file.organizationId, file.id);
          }
        } else if (
          job.status === 'landing' ||
          job.status === 'pending' ||
          job.status === 'processing'
        ) {
          if (!this._readyNoticeMarkerIsStale(metadata, file.createdAt, job.updatedAt)) {
            continue;
          }
          const planPatch = this._extraArtifactPlanPatch(job, undefined, file.metadata);
          const patch = this._buildRecoveredArtifactPatch(job, file, {
            forcePostCompletion: true,
          });
          if (planPatch) {
            patch.extraArtifactsJson = planPatch.extraArtifactsJson;
            patch.extraBatchPending = planPatch.extraBatchPending;
          }
          const extraPlan = parseExtraArtifactBatch(
            patch.extraArtifactsJson ?? job.extraArtifactsJson,
          );
          const finalized = await this._aiSettings
            .completeMediaJobFromArtifact(job.organizationId, job.id, [job.status], file.path, patch)
            .catch((err) => {
              this._logger.warn(
                `Could not finalize pending-notice job ${job.id}: ${(err as Error).message}`,
              );
              return 0;
            });
          if (finalized === 1) {
            await this._chargeRecoveredExport(job);
            const updated =
              (await this.getJob(job.id, job.organizationId).catch(() => null)) ?? {
                ...job,
                status: 'completed',
                artifactUrl: file.path,
                postCompletionState: patch.postCompletionState,
                ...(patch.extraArtifactsJson
                  ? { extraArtifactsJson: patch.extraArtifactsJson }
                  : {}),
                ...(patch.extraBatchPending !== undefined
                  ? { extraBatchPending: patch.extraBatchPending }
                  : {}),
              };
            // Durable post-completion state keeps video thumbnail retry alive
            // when the File marker is finalized, and preserves the paid
            // extra-artifact plan before resuming its batch below.
            await this._reconcileOnePostCompletion(updated);
            if (extraPlan) {
              await this.resumePendingExtraArtifactBatches();
            }
            reclaimed++;
          } else {
            const latest = await this.getJob(job.id, job.organizationId).catch(() => null);
            if (
              latest?.status === 'completed' &&
              (!latest.artifactUrl || latest.artifactUrl === file.path)
            ) {
              if (latest.postCompletionState) {
                await this._reconcileOnePostCompletion(latest);
              } else {
                await this._reconcileRecoveredArtifact(latest, file);
              }
              if (latest.extraBatchPending) {
                await this.resumePendingExtraArtifactBatches();
              }
              reclaimed++;
            } else if (latest?.status === 'failed') {
              await this._clearReadyNoticePending(file.organizationId, file.id);
            }
          }
        } else if (job.status === 'failed') {
          await this._clearReadyNoticePending(file.organizationId, file.id);
        }
      } catch (err) {
        this._logger.warn(
          `Ready-notice recovery failed for ${file.path}: ${(err as Error).message}`,
        );
      }
    }
    return reclaimed;
  }

  private _readyNoticeMarkerIsStale(
    metadata: Record<string, unknown>,
    fileCreatedAt: Date | string | null | undefined,
    jobUpdatedAt: Date | string | null | undefined,
  ): boolean {
    const toMillis = (value: unknown): number | null => {
      if (value instanceof Date) {
        const ms = value.getTime();
        return Number.isFinite(ms) ? ms : null;
      }
      if (typeof value === 'number' && Number.isFinite(value)) return value;
      if (typeof value === 'string') {
        const parsed = Date.parse(value);
        return Number.isFinite(parsed) ? parsed : null;
      }
      return null;
    };
    const markerAt =
      toMillis(metadata.readyNoticePendingAt) ??
      toMillis(fileCreatedAt) ??
      toMillis(jobUpdatedAt);
    // A marker with no persisted timestamp predates the marker fields; treat
    // it as stale so legacy artifacts still recover.
    if (markerAt === null) return true;
    return Date.now() - markerAt >= LANDING_STALE_MS;
  }

  // Build the durable completion patch used when finalizing a stale stored
  // artifact: preserve any persisted extra-artifact plan and record the
  // post-completion side effects plan so a transient thumbnail failure or
  // failed read can be retried by the reconciliation sweep.
  private _buildRecoveredArtifactPatch(
    job: AIMediaJob,
    artifact: { id: string; path: string; type: string },
    options?: { forcePostCompletion?: boolean },
  ): {
    extraArtifactsJson?: string;
    extraBatchPending?: boolean;
    postCompletionState?: string;
  } {
    const extraPlan = parseExtraArtifactBatch(job.extraArtifactsJson);
    const hasProviderRef = !!this.providerJobRef(job);
    const patch: {
      extraArtifactsJson?: string;
      extraBatchPending?: boolean;
      postCompletionState?: string;
    } = {};
    if (extraPlan) {
      patch.extraArtifactsJson = job.extraArtifactsJson!;
      patch.extraBatchPending = true;
    }
    if (extraPlan || hasProviderRef || options?.forcePostCompletion) {
      patch.postCompletionState = serializePostCompletionPlan(
        buildPostCompletionPlan(
          { mediaId: artifact.id, path: artifact.path, mediaType: artifact.type },
          true,
        ),
      );
    }
    return patch;
  }

  /**
   * §3.1 crash-recovery: resume one job the previous worker claimed into `landing`.
   * Whatever its completion already persisted is authoritative:
   *  - a stored artifact → finalize the job from it (reuse, never re-render/re-download);
   *  - no artifact + a design render → reset to `pending` so the render sweep re-enqueues
   *    it; its re-dispatch can break the crashed runner's stale claim;
   *  - no artifact + a merge render → fail: the merge payload is consumed by GETDEL at
   *    claim time, so there is nothing left to re-render from (unless the artifact
   *    lookup itself failed, in which case leave it in `landing` and retry);
   *  - no artifact + a provider job → `processing` for the normal poll path;
   *  - no artifact + no provider job reference (a synchronous buffer job whose in-memory
   *    output died with the worker) → fail now instead of waiting for the 24h timeout.
   */
  private async _resumeStaleLandingJob(
    job: AIMediaJob,
    preloadedArtifact?: NonNullable<
      Awaited<ReturnType<FileService['findGeneratedMediaByJobId']>>
    >,
  ): Promise<boolean> {
    // §6.2: an extra-artifact sibling referenced by an outstanding durable batch plan still
    // has its URL in that plan. Reset it to `pending` without notifying or reversing spend so
    // `resumePendingExtraArtifactBatches` re-downloads it from the plan URL; only siblings no
    // plan references go through the generic artifact/failure recovery below. A plan read
    // failure propagates so the row stays in `landing` for the next sweep instead of being
    // failed as a lost buffer job.
    if (await this._isPendingExtraArtifactSibling(job)) {
      return (
        (await this._aiSettings.claimMediaJobStatus(
          job.organizationId,
          job.id,
          ['landing'],
          'pending',
        )) === 1
      );
    }

    let lookupFailed = false;
    const artifact =
      preloadedArtifact ??
      (await this._fileService
        .findGeneratedMediaByJobId(job.organizationId, job.id, 'ai-media')
        .catch((err) => {
          this._logger.warn(
            `Artifact lookup failed for stranded job ${job.id}: ${(err as Error).message}`,
          );
          lookupFailed = true;
          return null;
        }));

    if (artifact) {
      const from = job.status === 'landing' ? ['landing'] : ['landing', 'pending', 'processing'];
      // §6.2: persist an extra-artifact plan recovered from the primary File's metadata (or
      // the landing row) in the SAME compare-and-set that finalizes the row. A failed
      // follow-up plan write would otherwise complete the primary with no outstanding plan
      // and permanently drop the paid extras; here a failure leaves the row in `landing`
      // for the next sweep.
      const planPatch = this._extraArtifactPlanPatch(job, undefined, artifact.metadata);
      const extraArtifactsJson = planPatch?.extraArtifactsJson ?? job.extraArtifactsJson;
      const extraPlan = parseExtraArtifactBatch(extraArtifactsJson);
      const hasProviderRef = !!this.providerJobRef(job);
      const patch: {
        extraArtifactsJson?: string;
        extraBatchPending?: boolean;
        postCompletionState?: string;
      } = {};
      if (extraPlan) {
        patch.extraArtifactsJson = extraArtifactsJson!;
        patch.extraBatchPending = true;
      }
      if (extraPlan || hasProviderRef) {
        patch.postCompletionState = serializePostCompletionPlan(
          buildPostCompletionPlan(
            { mediaId: artifact.id, path: artifact.path, mediaType: artifact.type },
            true,
          ),
        );
      }
      const claimed = Object.keys(patch).length
        ? await this._aiSettings.completeMediaJobFromArtifact(
            job.organizationId,
            job.id,
            from,
            artifact.path,
            patch,
          )
        : await this._aiSettings.completeMediaJobFromArtifact(
            job.organizationId,
            job.id,
            from,
            artifact.path,
          );
      if (claimed !== 1) return false;
      await this._chargeRecoveredExport(job);
      if (patch.postCompletionState) {
        const updated = (await this._latestJobOrNull(job)) ?? {
          ...job,
          status: 'completed',
          artifactUrl: artifact.path,
          postCompletionState: patch.postCompletionState,
          ...(patch.extraArtifactsJson
            ? { extraArtifactsJson: patch.extraArtifactsJson }
            : {}),
          ...(patch.extraBatchPending !== undefined
            ? { extraBatchPending: patch.extraBatchPending }
            : {}),
        };
        await this._reconcileOnePostCompletion(updated);
      } else {
        await this._reconcileRecoveredArtifact(job, artifact);
      }
      if (extraPlan) {
        await this.resumePendingExtraArtifactBatches();
      }
      return true;
    }

    // Only `landing` rows are re-driven/failed by the generic recovery below;
    // a pending/processing row without a stored artifact is still live.
    if (job.status !== 'landing') return false;

    if (job.model === 'local/ffmpeg-merge') {
      // A failed lookup is not proof the merge output is gone: the File may exist.
      // Leave the row in `landing` so the next sweep retries instead of failing it.
      if (lookupFailed) return false;
      const error = 'The merge was interrupted while saving; run it again.';
      const failed = await this._aiSettings.failMediaJobFromStatuses(
        job.organizationId,
        job.id,
        ['landing'],
        error,
      );
      if (failed !== 1) return false;
      await this.notifyMediaJob(
        job,
        `AI ${job.operation} failed`,
        `Your ${job.operation} generation with ${job.provider} failed: ${error}`,
      );
      return true;
    }

    if (isLocalRenderJob(job)) {
      return (
        (await this._aiSettings.claimMediaJobStatus(
          job.organizationId,
          job.id,
          ['landing'],
          'pending',
        )) === 1
      );
    }

    if (!this.providerJobRef(job)) {
      // A failed lookup is not proof the output is gone: leave the row in `landing`
      // so the next sweep retries instead of failing a job whose File may exist.
      if (lookupFailed) return false;
      // A synchronous buffer job (slide/caption/transcript) never externalized a
      // provider job, and its in-memory output died with the crashed process. There is
      // nothing to poll or resume, so report the loss now instead of parking the row in
      // `processing` until the generic 24h provider timeout.
      const claimed = await this._aiSettings.claimMediaJobStatus(
        job.organizationId,
        job.id,
        ['landing'],
        'failed',
      );
      if (claimed !== 1) return false;
      await this.failJob(
        job,
        'The generated output was lost before it could be saved. Please generate it again.',
      );
      return true;
    }

    return (
      (await this._aiSettings.claimMediaJobStatus(
        job.organizationId,
        job.id,
        ['landing'],
        'processing',
      )) === 1
    );
  }

  // §6.2: returns true when `job` is a deterministic extra-artifact sibling
  // (`<primaryId>-x<index>`) still referenced by its completed primary's outstanding durable
  // batch plan. A finalizing plan has already elected a notifier and must not be re-opened;
  // a missing/cleared plan falls back to the existing generic stale-landing recovery.
  private async _isPendingExtraArtifactSibling(job: AIMediaJob): Promise<boolean> {
    const match = /^(.*)-x(\d+)$/.exec(job.id);
    if (!match) return false;
    const index = Number(match[2]);
    if (!Number.isInteger(index) || index < 0 || index >= MAX_EXTRA_ARTIFACTS) return false;
    const primaryId = match[1];
    if (!primaryId) return false;
    const primary = await this.getJob(primaryId, job.organizationId);
    if (
      !primary ||
      primary.status !== 'completed' ||
      !primary.extraBatchPending ||
      primary.provider !== job.provider ||
      primary.operation !== job.operation
    ) {
      return false;
    }
    const plan = parseExtraArtifactBatch(primary.extraArtifactsJson);
    if (!plan || plan.finalizing) return false;
    return index < plan.urls.length;
  }

  /**
   * A render recovered from its stored artifact never reached
   * `processRenderJob`'s post-completion charge, so record its `video_export`
   * credit here. The compare-and-set above returned 1, so exactly one sweeper
   * reaches this point; the job-scoped `recordCredit` key makes a retry or
   * concurrent reconciliation idempotent, and clearing `creditDueAt` keeps the
   * completed-render reconciliation from selecting it again. Provider jobs are
   * metered elsewhere; `NO_CREDIT` template previews stay free, while merge jobs
   * (NULL creditType) are charged.
   */
  private async _chargeRecoveredExport(job: AIMediaJob): Promise<void> {
    if (!isLocalRenderJob(job) || job.creditType === NO_CREDIT) return;
    const org = await this._organizationService.getOrgById(job.organizationId);
    if (!org) {
      this._logger.warn(
        `Recovered export ${job.id}: organization ${job.organizationId} not found; not charging`,
      );
      return;
    }
    await this._subscriptionService.recordCredit(org, 'video_export', job.id);
    await this._aiSettings.clearMediaJobCreditDue(job.organizationId, job.id);
  }

  /**
   * Finish a recovered artifact's ancillary state: re-apply the stored poster/thumbnail
   * choice (or generate a frame for video) and send the success notification the crashed
   * completion never got to send. Internal previews/submissions stay silent, matching
   * their `notify: false` completion.
   */
  private async _reconcileRecoveredArtifact(
    job: AIMediaJob,
    artifact: { id: string; path: string; type: string; metadata: unknown },
    options?: { notify?: boolean },
  ): Promise<void> {
    const metadata =
      artifact.metadata && typeof artifact.metadata === 'object' && !Array.isArray(artifact.metadata)
        ? (artifact.metadata as Record<string, unknown>)
        : {};
    const internal = typeof metadata.internal === 'string' && metadata.internal.length > 0;

    const claim = await this._claimReadyNotice(job.organizationId, artifact.id);
    if (!claim.owned) return;

    if (artifact.type === 'video' && !internal) {
      try {
        const thumbnail = await this._fileService.findGeneratedMediaByJobId(
          job.organizationId,
          job.id,
          'ai-media-thumbnail',
        );
        // `posterTimestamp` marks a Designer export that went through
        // saveRenderedVideoPoster. Reproduce that split on recovery: the stored
        // thumbnail is the generated selected frame; the user's custom poster (if
        // any) stays the effective thumbnail.
        const hasPoster = typeof metadata.posterTimestamp === 'number';
        const posterTimestamp = hasPoster ? (metadata.posterTimestamp as number) : 0;
        const customPosterPath =
          typeof metadata.posterCustomPath === 'string' && metadata.posterCustomPath.length > 0
            ? metadata.posterCustomPath
            : undefined;

        if (thumbnail) {
          if (hasPoster) {
            await this._fileService.saveRenderedVideoPoster(job.organizationId, {
              id: artifact.id,
              generatedPosterUrl: thumbnail.path,
              thumbnail: customPosterPath || thumbnail.path,
              thumbnailTimestamp: posterTimestamp,
              alt: '',
            });
          } else {
            await this._fileService.saveMediaInformation(job.organizationId, {
              id: artifact.id,
              thumbnail: thumbnail.path,
              alt: '',
              thumbnailTimestamp: 0,
            });
          }
        } else if (customPosterPath) {
          // The generated thumbnail was never written, but the user's chosen
          // poster is still authoritative — never replace it with a fresh frame.
          await this._fileService.saveMediaInformation(job.organizationId, {
            id: artifact.id,
            thumbnail: customPosterPath,
            alt: '',
            thumbnailTimestamp: posterTimestamp,
          });
        } else {
          this._videoThumbnailService.enqueueGenerate(job.organizationId, artifact.id);
        }
      } catch (err) {
        this._logger.warn(
          `Thumbnail reconciliation failed for recovered job ${job.id}: ${(err as Error).message}`,
        );
      }
    }

    let notified = true;
    if (!internal && options?.notify !== false) {
      notified = await this._notifyMediaJobWithResult(
        job,
        `AI ${job.operation} ready`,
        `Your generated ${job.operation} is ready in the media library.`,
      );
    }
    if (notified) {
      await this._completeReadyNoticeClaim(job.organizationId, artifact.id, claim);
    } else {
      await this._abandonReadyNoticeClaim(job.organizationId, artifact.id, claim);
    }
  }

  // Claim ownership of the durable ready-notice marker before running the
  // persistent notice + ancillary side effects (thumbnail enqueue, poster
  // metadata). Only one app instance can own the notice per stored File.
  private async _claimReadyNotice(
    organizationId: string,
    fileId?: string,
  ): Promise<ReadyNoticeClaim> {
    if (!fileId) return { owned: true, managed: false, outcome: 'owned' };
    const claimPending = (
      this._fileService as unknown as {
        claimGeneratedMediaReadyNoticePending?: (
          org: string,
          id: string,
        ) => Promise<
          | boolean
          | { claimed: boolean; token?: string; state?: string }
        >;
      }
    ).claimGeneratedMediaReadyNoticePending;
    if (typeof claimPending === 'function') {
      try {
        const result = await claimPending.call(this._fileService, organizationId, fileId);
        if (typeof result === 'boolean') {
          // Legacy boolean contract cannot distinguish delivered from busy; false
          // historically meant "not pending" (already handled), so treat it as done
          // while still allowing outstanding thumbnail reconciliation.
          return result
            ? { owned: true, managed: true, outcome: 'owned' }
            : { owned: false, managed: true, outcome: 'done' };
        }
        if (!result) return { owned: true, managed: true, outcome: 'owned' };
        if (result.claimed) {
          return { owned: true, token: result.token, managed: true, outcome: 'owned' };
        }
        if (result.state === 'missing') {
          // Artifact stored before the durable marker existed: deliver once.
          return { owned: true, managed: true, outcome: 'owned' };
        }
        return {
          owned: false,
          managed: true,
          outcome: result.state === 'busy' ? 'busy' : 'done',
        };
      } catch (err) {
        this._logger.warn(
          `Failed to claim ready-notice ownership for media ${fileId}: ${(err as Error).message}`,
        );
        return { owned: true, managed: false, outcome: 'owned' };
      }
    }
    // Compatibility for lightweight FileService doubles that only implement the
    // original marker lookup/clear pair: if the marker is still pending for
    // this File, proceed; if it disappeared because another owner cleared it,
    // skip so the two owners cannot both notify.
    const findPending = (
      this._fileService as unknown as {
        findGeneratedMediaPendingReadyNotice?: (
          limit?: number,
        ) => Promise<Array<{ id: string }>>;
      }
    ).findGeneratedMediaPendingReadyNotice;
    if (typeof findPending === 'function') {
      try {
        const pending = await findPending.call(this._fileService, 1000);
        if (Array.isArray(pending)) {
          const stillPending = pending.some((file) => file.id === fileId);
          return {
            owned: stillPending,
            managed: false,
            outcome: stillPending ? 'owned' : 'done',
          };
        }
      } catch (err) {
        this._logger.warn(
          `Failed to inspect ready-notice marker for media ${fileId}: ${(err as Error).message}`,
        );
      }
    }
    return { owned: true, managed: false, outcome: 'owned' };
  }

  private async _completeReadyNoticeClaim(
    organizationId: string,
    fileId: string | undefined,
    claim: ReadyNoticeClaim,
  ): Promise<void> {
    if (!fileId) return;
    if (claim.managed) {
      if (!claim.token) return;
      const finalize = (
        this._fileService as unknown as {
          finalizeGeneratedMediaReadyNotice?: (
            org: string,
            id: string,
            token: string,
          ) => Promise<unknown>;
        }
      ).finalizeGeneratedMediaReadyNotice;
      if (typeof finalize === 'function') {
        try {
          await finalize.call(this._fileService, organizationId, fileId, claim.token);
          return;
        } catch (err) {
          this._logger.warn(
            `Failed to clear ready-notice marker on media ${fileId}: ${(err as Error).message}`,
          );
          return;
        }
      }
    }
    await this._clearReadyNoticePending(organizationId, fileId);
  }

  private async _abandonReadyNoticeClaim(
    organizationId: string,
    fileId: string | undefined,
    claim: ReadyNoticeClaim,
  ): Promise<void> {
    if (!fileId || !claim.managed || !claim.token) return;
    const release = (
      this._fileService as unknown as {
        releaseGeneratedMediaReadyNotice?: (
          org: string,
          id: string,
          token: string,
        ) => Promise<unknown>;
      }
    ).releaseGeneratedMediaReadyNotice;
    if (typeof release !== 'function') return;
    try {
      await release.call(this._fileService, organizationId, fileId, claim.token);
    } catch (err) {
      this._logger.warn(
        `Failed to release ready-notice claim on media ${fileId}: ${(err as Error).message}`,
      );
    }
  }

  // Clear the durable ready-notice marker on the stored File once the notice
  // has been delivered (or intentionally suppressed). Best-effort: the sweep
  // retries any marker left behind after a notification/database failure.
  private async _clearReadyNoticePending(
    organizationId: string,
    fileId?: string,
  ): Promise<void> {
    if (!fileId) return;
    const clear = (
      this._fileService as unknown as {
        clearGeneratedMediaReadyNoticePending?: (
          org: string,
          id: string,
        ) => Promise<unknown>;
      }
    ).clearGeneratedMediaReadyNoticePending;
    if (typeof clear !== 'function') return;
    try {
      await clear.call(this._fileService, organizationId, fileId);
    } catch (err) {
      this._logger.warn(
        `Failed to clear ready-notice marker on media ${fileId}: ${(err as Error).message}`,
      );
    }
  }

  async processPendingJobs(limit = 100): Promise<{ processed: number; completed: number; failed: number }> {
    await this.reclaimStaleLandingJobs();
    // KAN-2530: deliver ready notices/thumbnails for completed jobs whose post-completion
    // state was persisted but never confirmed delivered (failed read or worker restart).
    const reconciled = await this.reconcilePendingPostCompletions();
    // §6.2 crash-recovery: finish extra-artifact batches whose fan-out died mid-loop. Their
    // primary is already `completed`, so the pending/processing sweep below can never see them.
    await this.resumePendingExtraArtifactBatches();

    const jobs = await this._aiSettings.getPendingMediaJobs(limit);
    let completed = reconciled;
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
    return { processed: jobs.length + reconciled, completed, failed };
  }

  // ── internals ──

  private async _download(
    artifactUrl: string,
    mimeHint?: string,
  ): Promise<{ buffer: Buffer; mime: string }> {
    if (artifactUrl.startsWith('data:')) {
      const commaIdx = artifactUrl.indexOf(',');
      if (commaIdx === -1) throw new TerminalArtifactError('Invalid data URI artifact');
      const header = artifactUrl.slice(5, commaIdx);
      const payload = artifactUrl.slice(commaIdx + 1);
      const isBase64 = header.endsWith(';base64');
      const mime = (isBase64 ? header.slice(0, -7) : header) || mimeHint || 'application/octet-stream';
      const buffer = isBase64
        ? Buffer.from(payload, 'base64')
        : Buffer.from(decodeURIComponent(payload), 'utf-8');
      if (buffer.length > MAX_ARTIFACT_BYTES) {
        throw new TerminalArtifactError('Artifact exceeds the size limit');
      }
      return { buffer, mime };
    }

    let res: Response;
    try {
      res = await safeFetch(artifactUrl);
    } catch (err) {
      // Network/DNS/TLS/timeout: the artifact may still be retrievable.
      throw new TransientArtifactError(`Artifact download failed: ${(err as Error).message}`);
    }
    if (!res.ok) {
      const message = `Artifact download failed (${res.status})`;
      throw isTransientHttpStatus(res.status)
        ? new TransientArtifactError(message)
        : new TerminalArtifactError(message);
    }
    const contentLength = Number(res.headers.get('content-length') || 0);
    if (contentLength > MAX_ARTIFACT_BYTES) {
      throw new TerminalArtifactError('Artifact exceeds the size limit');
    }
    // 1.6: stream with a running byte cap — content-length is advisory, so we
    // abort mid-transfer instead of buffering a multi-GB body into heap.
    let buffer: Buffer;
    try {
      buffer = await readResponseCapped(
        res,
        MAX_ARTIFACT_BYTES,
        'Artifact exceeds the size limit',
      );
    } catch (err) {
      if ((err as Error).message === 'Artifact exceeds the size limit') {
        throw new TerminalArtifactError('Artifact exceeds the size limit');
      }
      // The connection dropped mid-transfer; retry while the provider still serves it.
      throw new TransientArtifactError(`Artifact download failed: ${(err as Error).message}`);
    }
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

    // A null binding means LOCAL. The synthetic `__virtual_local__` selection must also
    // land through the platform base adapter — it is not a real org-scoped storage row,
    // so getAdapter() would throw NotFound and turn completed paid work into a failed job.
    const boundStorageProviderId =
      config?.storageProviderId === VIRTUAL_LOCAL_STORAGE_PROVIDER_ID
        ? null
        : config?.storageProviderId ?? null;
    const adapter = boundStorageProviderId
      ? await this._storageService.getAdapter(boundStorageProviderId, params.organizationId)
      : await this._storageService.getLocalAdapterForOrg(params.organizationId, true);

    const detected = await fromBuffer(params.buffer).catch(() => undefined);
    const mime = detected?.mime || params.mime;
    const mediaType = classifyStoredMedia(mime, params.operation);

    // Enforce the quota of the ACTUAL destination before committing billable
    // bytes: the hosted meter for local/platform storage, the provider's
    // configured quota for a BYO bucket. This mirrors the upload paths
    // (FilesController/importFromUrl) and must run before writeBuffer, because
    // the bytes are billable the moment they land.
    const providerConfigId = config?.storageProviderId ?? null;
    await this._storageService.assertWithinProviderQuota(
      adapter,
      params.organizationId,
      params.buffer.length,
      providerConfigId,
    );
    // saveGeneratedMedia re-checks the hosted quota while persisting the File
    // row, so gate it before the paid write too. The entitlement waiver keeps
    // this a no-op for eligible BYO destinations.
    await this._storageService.assertWithinQuota(
      params.organizationId,
      params.buffer.length,
      providerConfigId,
    );

    // The folderId may target a BYO mount; only record provenance matching the
    // backend the bytes were written to, and drop a mismatched folder.
    const storageProviderId = await this._storageService.normalizeStorageProviderId(
      params.organizationId,
      boundStorageProviderId,
    );
    const ownedFolderId = await this._fileService.resolveFolderOnStorage(
      params.organizationId,
      params.folderId,
      storageProviderId,
    );

    const path = await adapter.writeBuffer(params.buffer, mime);

    try {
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
        storageProviderId,
        fileSize: params.buffer.length,
        metadata: { ...params.metadata, mime, storageProviderId },
        // The artifact may have been written to a BYO bucket: tell the hosted
        // meter the destination so only platform writes are charged against it.
        storageConfigId: boundStorageProviderId,
      });

      return { mediaId: media.id, path, fileSize: params.buffer.length, mediaType };
    } catch (err) {
      // The bytes are already committed but the File row was not persisted
      // (folder/meter/DB failure). Best-effort remove the object so a failed
      // generation cannot leak untracked artifact bytes outside File-based
      // usage accounting. Cleanup failure is logged, never rethrown — the
      // original error must reach failJob.
      try {
        await adapter.removeFile(path);
      } catch (cleanupErr) {
        this._logger.warn(
          `Failed to clean up stored artifact ${path} (${params.baseName}): ${(cleanupErr as Error).message}`,
        );
      }
      throw err;
    }
  }

  // Did the terminal `completed` write land? `updateMediaJob` can commit and
  // still throw, so a failed write is not proof the job did not complete. Re-read
  // the row and compare the artifact it points at with this attempt's artifact.
  // A failed read is UNKNOWN, not proof of non-completion: callers must preserve
  // the stored artifact instead of discarding bytes a completed row may own.
  private async _completionState(
    job: AIMediaJob,
    stored: StoredArtifact,
  ): Promise<'landed' | 'completed_other' | 'not_landed' | 'unknown'> {
    let latest: AIMediaJob | null;
    try {
      latest = await this.getJob(job.id, job.organizationId);
    } catch (err) {
      this._logger.warn(
        `Could not confirm completion state for media job ${job.id}; preserving its stored artifact: ${(err as Error).message}`,
      );
      return 'unknown';
    }
    if (!latest) return 'unknown';
    if (latest.status !== 'completed') return 'not_landed';
    return latest.artifactUrl === stored.path ? 'landed' : 'completed_other';
  }

  // Recover a completion whose confirmation read failed: retry the read once,
  // then conditionally finalize the row from the stored artifact so its ready
  // notice and post-completion side effects still run. Returning `unresolved`
  // means neither the read nor the conditional write could be confirmed; the
  // stored artifact is preserved for stale-landing/post-failure reconciliation.
  private async _recoverUnknownCompletion(
    job: AIMediaJob,
    stored: StoredArtifact,
    options?: {
      metadata?: MediaArtifactMetadata;
      extraArtifactUrls?: string[];
      notify?: boolean;
      recordPostCompletion?: boolean;
      extraPlanPatch?: { extraArtifactsJson: string; extraBatchPending: boolean };
    },
  ): Promise<'landed' | 'completed_other' | 'not_landed' | 'unresolved'> {
    const retried = await this._completionState(job, stored);
    if (retried !== 'unknown') return retried;

    const extraPlanPatch =
      options?.extraPlanPatch ??
      this._extraArtifactPlanPatch(job, {
        extraArtifactUrls: options?.extraArtifactUrls,
        extraArtifactMetadata: options?.metadata,
      });
    const extraArtifactsJson =
      extraPlanPatch?.extraArtifactsJson ??
      (options?.extraArtifactUrls?.length
        ? serializeExtraArtifactBatch(options.extraArtifactUrls, options.metadata)
        : undefined);
    const patch: {
      extraArtifactsJson?: string;
      extraBatchPending?: boolean;
      postCompletionState?: string;
    } = {};
    if (extraPlanPatch) {
      patch.extraArtifactsJson = extraPlanPatch.extraArtifactsJson;
      patch.extraBatchPending = extraPlanPatch.extraBatchPending;
    } else if (extraArtifactsJson) {
      patch.extraArtifactsJson = extraArtifactsJson;
      patch.extraBatchPending = true;
    }
    if (options?.recordPostCompletion !== false) {
      patch.postCompletionState = serializePostCompletionPlan(
        buildPostCompletionPlan(stored, options?.notify !== false),
      );
    }

    try {
      const finalized = Object.keys(patch).length
        ? await this._aiSettings.completeMediaJobFromArtifact(
            job.organizationId,
            job.id,
            ['landing', 'pending', 'processing'],
            stored.path,
            patch,
          )
        : await this._aiSettings.completeMediaJobFromArtifact(
            job.organizationId,
            job.id,
            ['landing', 'pending', 'processing'],
            stored.path,
          );
      if (finalized === 1) return 'landed';
      // The row was not in a non-completed state; it may already be the completed
      // row our terminal write committed before throwing. If it still cannot be
      // read, treat this attempt's artifact as landed so the user gets the ready
      // notice instead of discovering the completed row manually.
      const latest = await this._latestJobOrNull(job);
      if (!latest) return 'landed';
      if (latest.status !== 'completed') return 'not_landed';
      return latest.artifactUrl === stored.path ? 'landed' : 'completed_other';
    } catch (err) {
      this._logger.warn(
        `Could not finalize uncertain media job ${job.id} from its stored artifact: ${(err as Error).message}`,
      );
      // The conditional finalize failed. Try a post-failure row read: it may
      // now see the terminal write that committed before throwing. A readable
      // non-completed row is still preserved for parking/recovery (never
      // discarded on a failed recovery write).
      let latest: AIMediaJob | null | undefined;
      try {
        latest = await this.getJob(job.id, job.organizationId);
      } catch {
        latest = undefined;
      }
      if (latest) {
        if (latest.status === 'completed') {
          return latest.artifactUrl === stored.path ? 'landed' : 'completed_other';
        }
        if (latest.status === 'failed') return 'not_landed';
      }
      await this._persistUnresolvedExtraArtifactPlan(
        job,
        options?.metadata,
        options?.extraArtifactUrls,
      );
      return 'unresolved';
    }
  }

  // An unresolved completion could not be read or conditionally finalized.
  // Decide whether it is already durably parked in `landing` (the sweep will
  // finalize + notify), not pending at all (a committed completed row whose
  // terminal write threw — deliver its ready notice now), or still unreadable.
  private async _resolveUnresolvedCompletion(
    job: AIMediaJob,
  ): Promise<'landing' | 'notify' | 'unknown'> {
    let parked: number | null = null;
    // Retry the conditional park once: a single dropped connection during the
    // terminal write is the common ambiguous case, and parking makes the
    // stored artifact durably recoverable by the sweep.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        parked = await this._aiSettings.claimMediaJobStatus(
          job.organizationId,
          job.id,
          ['pending', 'processing'],
          'landing',
        );
        break;
      } catch (err) {
        this._logger.warn(
          `Could not park media job ${job.id} in landing after an unknown completion: ${(err as Error).message}`,
        );
        parked = null;
      }
    }
    if (parked === 1) {
      this._logger.warn(
        `Parked media job ${job.id} in landing after an unknown completion for stale-landing recovery`,
      );
      return 'landing';
    }
    if (parked !== 0) return 'unknown';

    // The row is not pending/processing. It may still be sitting in `landing`
    // (an async completion claimed it before the terminal write), where the
    // sweep already has a durable recovery marker; otherwise the terminal
    // `completed` write committed before throwing and the ready notice is owed.
    try {
      const landing = await this._aiSettings.claimMediaJobStatus(
        job.organizationId,
        job.id,
        ['landing'],
        'landing',
      );
      if (landing === 1) return 'landing';
      return 'notify';
    } catch (err) {
      this._logger.warn(
        `Could not probe landing state for media job ${job.id}: ${(err as Error).message}`,
      );
      return 'unknown';
    }
  }

  // Remember an unresolved completion for the in-process sweep. The stored
  // File also carries the durable `readyNoticePending` marker and, for a
  // multi-artifact batch, the extra-artifact plan, so a restart cannot lose
  // either the notice or the paid extras.
  private _rememberUnresolvedCompletion(
    job: AIMediaJob,
    stored: StoredArtifact,
    options?: { notify?: boolean },
    extraPlanPatch?: { extraArtifactsJson: string; extraBatchPending: boolean },
  ): void {
    this._unresolvedMediaJobs.set(`${job.organizationId}:${job.id}`, {
      job,
      stored,
      notify: options?.notify,
      ...(extraPlanPatch ? { extraPlanPatch } : {}),
    });
  }

  // Compute the durable extra-artifact plan patch for a completion/finalize
  // compare-and-set: prefer the job row's existing plan, else recover the plan
  // from the primary stored File's metadata, else build it from the live
  // completion options. Returns undefined when the row already has an
  // outstanding plan (no follow-up write needed) or the batch has no extras.
  private _extraArtifactPlanPatch(
    job: Pick<AIMediaJob, 'extraArtifactsJson' | 'extraBatchPending'>,
    options?: {
      extraArtifactUrls?: string[];
      extraArtifactMetadata?: MediaArtifactMetadata;
    },
    artifactMetadata?: unknown,
  ): { extraArtifactsJson: string; extraBatchPending: boolean } | undefined {
    const existingPlan = parseExtraArtifactBatch(job.extraArtifactsJson);
    let recoveredPlan =
      existingPlan ?? extraArtifactBatchPlanFromMetadata(artifactMetadata);
    if (!recoveredPlan && options?.extraArtifactUrls?.length) {
      recoveredPlan = parseExtraArtifactBatch(
        serializeExtraArtifactBatch(
          options.extraArtifactUrls,
          options.extraArtifactMetadata,
        ),
      );
    }
    if (!recoveredPlan) return undefined;
    if (existingPlan && job.extraBatchPending) return undefined;
    return {
      extraArtifactsJson: JSON.stringify(recoveredPlan),
      extraBatchPending: true,
    };
  }

  // A direct URL completion row has no provider reference. If its terminal
  // write, confirmation read, and landing park all failed under the same
  // database outage, the pending sweep would otherwise skip it until the 24h
  // timeout. Once the row is older than the landing-stale window (so a live
  // completion cannot still be racing), move it into `landing` and resume it
  // from its stored artifact.
  private async _recoverStrandedUnreferencedJob(
    job: AIMediaJob,
  ): Promise<'pending' | 'completed' | 'failed' | 'skipped'> {
    if (Date.now() - job.updatedAt.getTime() < LANDING_STALE_MS) return 'skipped';
    let artifact: Awaited<ReturnType<FileService['findGeneratedMediaByJobId']>>;
    try {
      artifact = await this._fileService.findGeneratedMediaByJobId(
        job.organizationId,
        job.id,
        'ai-media',
      );
    } catch (err) {
      this._logger.warn(
        `Stranded direct job ${job.id} artifact lookup failed; will retry: ${(err as Error).message}`,
      );
      return 'skipped';
    }
    if (!artifact) return 'skipped';
    let parked = 0;
    try {
      parked = await this._aiSettings.claimMediaJobStatus(
        job.organizationId,
        job.id,
        ['pending', 'processing'],
        'landing',
      );
    } catch (err) {
      this._logger.warn(
        `Could not park stranded direct job ${job.id} in landing; will retry: ${(err as Error).message}`,
      );
      return 'skipped';
    }
    if (parked !== 1) return 'skipped';
    try {
      const recovered = await this._resumeStaleLandingJob(
        { ...job, status: 'landing' } as AIMediaJob,
        artifact,
      );
      return recovered ? 'completed' : 'skipped';
    } catch (err) {
      this._logger.warn(
        `Stranded direct job ${job.id} recovery failed; will retry: ${(err as Error).message}`,
      );
      return 'skipped';
    }
  }

  /**
   * Best-effort compensation for a failed completion: delete the File rows (and
   * their storage objects) written by this attempt. Never throws — the job must
   * still reach its terminal `failed` state.
   */
  private async _discardStoredMedia(
    organizationId: string,
    jobId: string,
    mediaIds: string[],
  ): Promise<void> {
    for (const mediaId of [...mediaIds].reverse()) {
      try {
        await this._fileService.deleteFile(organizationId, mediaId);
      } catch (err) {
        this._logger.warn(
          `Failed to discard media ${mediaId} for failed job ${jobId}: ${(err as Error).message}`,
        );
      }
    }
    // The artifact these side effects refer to is gone; never deliver a ready
    // notice or thumbnail setup for discarded media.
    try {
      await this._aiSettings.clearPostCompletionState?.(organizationId, jobId);
    } catch (err) {
      this._logger.warn(
        `Could not clear post-completion state for discarded job ${jobId}: ${(err as Error).message}`,
      );
    }
    this._uncertainCompletions.delete(jobId);
    this._unresolvedMediaJobs.delete(`${organizationId}:${jobId}`);
  }

  /**
   * Best-effort, in-app only media-category notice for a job outcome. Provider
   * jobs use it for their completed/failed transitions. Never throws: a failed
   * notification must not change the job outcome.
   */
  async notifyMediaJob(
    job: Pick<AIMediaJob, 'id' | 'organizationId' | 'operation'> & {
      userId?: string | null;
    },
    title: string,
    message: string,
    linkOrExtra?:
      | string
      | {
          link?: string;
          targetUserIds?: string[];
          metadata?: Record<string, unknown>;
        },
  ): Promise<void> {
    await this._notifyMediaJobWithResult(job, title, message, linkOrExtra);
  }

  private async _notifyMediaJobWithResult(
    job: Pick<AIMediaJob, 'id' | 'organizationId' | 'operation'> & {
      userId?: string | null;
    },
    title: string,
    message: string,
    linkOrExtra?:
      | string
      | {
          link?: string;
          targetUserIds?: string[];
          metadata?: Record<string, unknown>;
        },
  ): Promise<boolean> {
    const extra =
      typeof linkOrExtra === 'string' ? { link: linkOrExtra } : linkOrExtra;
    const readyKey = title.endsWith(' ready')
      ? `${job.organizationId}:${job.id}:${title}:${message}`
      : null;
    if (readyKey && this._readyNotices.has(readyKey)) return true;
    const delivered = await this._notify(
      job as AIMediaJob,
      'success',
      title,
      message,
      extra,
    );
    if (readyKey && delivered) this._readyNotices.add(readyKey);
    return delivered;
  }

  private async _notify(
    job: AIMediaJob,
    type: 'success' | 'fail',
    subject: string,
    message: string,
    extra?: {
      link?: string;
      targetUserIds?: string[];
      metadata?: Record<string, unknown>;
    },
  ): Promise<boolean> {
    // The ready/failure notice belongs to the member who started the job (and,
    // for failures, can name the operation, provider and provider error). A job
    // with no initiating user — e.g. a system-triggered render — has no safe
    // recipient, so never fall back to an org-wide fan-out.
    const targets = extra?.targetUserIds?.length
      ? extra.targetUserIds
      : job.userId
        ? [job.userId]
        : null;
    if (!targets) return true;
    try {
      await this._notificationService.notify({
        orgId: job.organizationId,
        category: 'media',
        title: subject,
        message,
        ...(extra?.link ? { link: extra.link } : {}),
        metadata: { ...extra?.metadata, mediaJobId: job.id, operation: job.operation },
        targetUserIds: targets,
        ...(targets.length === 1 ? { inAppTargetUserId: targets[0] } : {}),
        channels: { email: false, push: false, inApp: true },
      });
      return true;
    } catch (err) {
      this._logger.warn(`Media job notification failed: ${(err as Error).message}`);
      return false;
    }
  }
}
