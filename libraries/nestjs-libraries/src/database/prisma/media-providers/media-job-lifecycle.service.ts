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
// returned. Over-cap artifacts are reported as dropped with this reason so the batch notice
// always covers the full paid set instead of only the attempted prefix.
const EXTRA_ARTIFACTS_CAP_REASON = `the batch exceeded the ${MAX_EXTRA_ARTIFACTS}-extra-artifact limit.`;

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

// 'stt' jobs are created already-complete (transcript stored inline via
// completeJobWithBuffer), so they never enter the async poll path — but the type must
// admit them so the Deepgram studio can record transcript history as media jobs.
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
      const ok = await this.completeJob(job, poll.artifactUrl, poll.metadata, job.folderId);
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
  // §6.2 fan-out cap in one place.
  async landExtraArtifacts(
    primary: AIMediaJob,
    urls: string[],
    metadata?: MediaArtifactMetadata,
  ): Promise<void> {
    if (!urls.length) return;
    // Pass the whole batch through: the private fan-out applies the cap but still needs the
    // original length so the dropped-artifact notice can account for every billed artifact.
    await this._landExtraArtifacts(primary, urls, metadata);
  }

  // Land extra artifacts from a single provider job (e.g. a music provider returning multiple
  // takes) as independent sibling jobs, each already completed, so every clip becomes its own
  // File row + render-queue card. Best-effort: a failed sibling is logged and never fails the
  // primary job's completion — but the whole batch was billed, so a dropped sibling (or an
  // artifact beyond the §6.2 fan-out cap) is reported to the user through one persistent media
  // notification naming how many artifacts were lost and why.
  private async _landExtraArtifacts(
    primary: AIMediaJob,
    urls: string[],
    metadata?: MediaArtifactMetadata,
  ): Promise<void> {
    // The primary landed before the fan-out; every sibling counts as saved only when its
    // completion returned true. Never derive saved from `attempted - dropped`: a sibling
    // that failed completion but could not be re-read would otherwise be counted as saved.
    let saved = 1;
    const dropped: string[] = [];
    // §6.2 still bounds downloads + File rows, but only the prefix is attempted. The batch was
    // billed in full, so remember the overflow and report it rather than letting the slice make
    // it disappear from the notice counts.
    const attemptable = urls.slice(0, MAX_EXTRA_ARTIFACTS);
    const overCap = urls.length - attemptable.length;
    for (const url of attemptable) {
      try {
        const sibling = await this.createPendingJob({
          organizationId: primary.organizationId,
          userId: primary.userId ?? undefined,
          provider: primary.provider,
          operation: primary.operation as AsyncOperation,
          folderId: primary.folderId,
          model: primary.model,
          version: primary.version,
          inputJson: primary.inputJson,
        });
        const ok = await this.completeJob(sibling, url, metadata, primary.folderId, { notify: false });
        if (ok) {
          saved += 1;
          continue;
        }
        // completeJob swallows the failure and records it on the sibling row. Only a row that
        // reached the terminal `failed` state is a dropped artifact — a row left pending or
        // processing is still retryable (e.g. the transient-artifact retry path). A re-read
        // that rejects or finds no row cannot prove retryability, so retry once and then count
        // the artifact as dropped: completeJob already returned false, so silence would hide
        // a paid image the user never received.
        let failed: AIMediaJob | null = null;
        try {
          failed = await this.getJob(sibling.id, primary.organizationId);
        } catch {
          failed = await this.getJob(sibling.id, primary.organizationId).catch(() => null);
        }
        if (
          failed?.status === 'pending' ||
          failed?.status === 'processing' ||
          failed?.status === 'landing'
        ) {
          continue;
        }
        const reason =
          failed?.status === 'failed'
            ? userFacingFailureReason(failed.error)
            : userFacingFailureReason(null);
        dropped.push(reason);
        this._logger.warn(
          `Dropped extra artifact for job ${primary.id} (sibling ${sibling.id}): ${reason}`,
        );
      } catch (err) {
        dropped.push(userFacingFailureReason((err as Error).message));
        this._logger.warn(
          `Failed to land extra artifact for job ${primary.id}: ${(err as Error).message}`,
        );
      }
    }

    // Keep the cap as a count instead of one `dropped` entry per over-cap URL: a runaway
    // provider response must not grow this list without bound, and a real storage failure
    // should remain the first (shown) reason.
    if (overCap > 0) {
      this._logger.warn(
        `Batch for job ${primary.id} returned ${urls.length} extra artifacts; ` +
          `${overCap} exceeded the ${MAX_EXTRA_ARTIFACTS}-artifact fan-out cap and were not landed`,
      );
    }

    if (dropped.length > 0 || overCap > 0) {
      // Attempted covers the primary plus every extra the provider returned, so the notice
      // reads as a batch outcome ("2 of 3 images …") rather than an opaque extras fraction.
      await this._notifyDroppedArtifacts(primary, urls.length + 1, saved, dropped, overCap);
    }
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
  ): Promise<void> {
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
    } catch (err) {
      this._logger.warn(
        `Media dropped-artifact notification failed job=${primary.id}: ${(err as Error).message}`,
      );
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
    options?: { notify?: boolean },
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
      return await this._finishJobCompletion(job, stored, options);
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
    options?: { notify?: boolean },
  ): Promise<boolean> {
    await this._aiSettings.updateMediaJob(job.organizationId, job.id, {
      status: 'completed',
      artifactUrl: stored.path,
      error: null,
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

  private async _notify(
    job: AIMediaJob,
    type: 'success' | 'fail',
    subject: string,
    message: string,
  ): Promise<void> {
    try {
      await this._notificationService.notify({
        orgId: job.organizationId,
        category: 'media',
        title: subject,
        message,
        metadata: { mediaJobId: job.id, operation: job.operation },
        channels: { email: false, push: false, inApp: true },
      });
    } catch (err) {
      this._logger.warn(`Media job notification failed: ${(err as Error).message}`);
    }
  }
}
