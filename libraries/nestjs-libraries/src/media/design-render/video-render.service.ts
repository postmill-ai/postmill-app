import { BadRequestException, ConflictException, Injectable, Logger } from '@nestjs/common';
import * as Sentry from '@sentry/nestjs';
import { MediaJobLifecycleService, UnknownCompletionError } from '@postmill-ai/nestjs-libraries/database/prisma/media-providers/media-job-lifecycle.service';
import { AiSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/ai-settings/ai-settings.service';
import {
  FfmpegVideoEncoderService,
  posterCaptureFrameNumber,
  posterSeekSeconds,
} from './ffmpeg-video-encoder.service';
import { PodmanRenderService } from './podman-render.service';
import { ioRedis } from '@postmill-ai/nestjs-libraries/redis/redis.service';
import { inngest, isInngestEnabled } from '@postmill-ai/nestjs-libraries/inngest/inngest.client';
import { mediaJobWebhookToken } from '@postmill-ai/nestjs-libraries/media/media-job-token';
import { redactErrorForTelemetry } from '@postmill-ai/helpers/utils/url-redaction';
import { isPodmanRenderEnabled, getRenderTimeoutMs } from './render-config';
import { NO_CREDIT } from './render-credit';
import { DesignRenderJobSpec, MergeRenderJobSpec, renderWorkDir, renderOutputName } from './render-job-spec';
import {
  RENDER_MISCONFIGURED_FINGERPRINT,
  RENDER_UNAVAILABLE_MESSAGE,
  RenderMisconfiguredError,
} from './render-misconfigured.error';
import {
  renderPayloadKey,
  renderProgressKey,
  readRenderProgress,
  writeRenderProgress,
} from './render-progress';
import type { RenderProgress } from './render-progress';
import { createThrottledProgressWriter } from './render-progress-throttle';
import { mergeLocalFiles } from '@postmill-ai/nestjs-libraries/media/replicate-studio/video-merge';
import {
  MAX_DIMENSION,
  MAX_TRACKS,
  MAX_CLIPS_PER_TRACK,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.limits';
import { capCompositionDuration } from '@postmill-ai/nestjs-libraries/media/designer-doc/composition-cap';
import { sanitizeDownloadName } from '@postmill-ai/nestjs-libraries/media/designer-doc/postmill-file';
import {
  MAX_SPEED,
  MIN_SPEED,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/speed-curve';
import { preloadRenderMedia } from './render-assets';
import { resolveCompositionFileSources } from './composition-file-sources';
import { runWithRenderDeadline } from './render-deadline';
import { FileService } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.service';
import { DesignService } from '@postmill-ai/nestjs-libraries/database/prisma/design/design.service';
import * as fs from 'fs';
import * as path from 'path';

// Lockstep with MAX_VIDEO_DURATION_MS (media/designer-doc/designer-doc.limits.ts) and
// the frontend store clamp — the designer-doc drift spec enforces they stay equal.
const MAX_DURATION_MS = 180_000;
const MAX_FPS = 240;
const RENDER_PAYLOAD_TTL_SECONDS = 24 * 60 * 60;

/**
 * Animated template previews: only the opening seconds, at reduced fps and
 * half resolution — a background nicety, so it must stay far cheaper than a
 * real export (3000 ms × 12 fps = 36 frames at 0.5×).
 */
export const TEMPLATE_PREVIEW_DURATION_MS = 3000;
export const TEMPLATE_PREVIEW_FPS = 12;
export const TEMPLATE_PREVIEW_SCALE = 0.5;

/**
 * Credit sentinel for renders that must never consume a `video_export`
 * credit (template previews). Kept distinct from NULL on purpose:
 * `processRenderJob` charges every job whose creditType is not this sentinel,
 * so a null-means-free rule would silently unmeter any null-credit render.
 * The VIDEO_EXPORTS in-flight gate counts only `creditType: 'video_export'`
 * rows, so 'none' jobs never hold a slot either. Defined in ./render-credit so
 * crash-recovery code can import the sentinel without a circular dependency.
 */
export { NO_CREDIT };

/**
 * Per-frame wall-clock budget per megapixel for scaling the render timeout. The
 * capture loop (chromium-frame-capture.service.ts) does one page.evaluate + one
 * PNG screenshot per frame, and its cost scales with frame area, not just frame
 * count. Measured on the production host (single capture page): ~480 ms/frame at
 * 1080×1920 (2.07 MP) vs ~280 ms/frame at 1080×1080 (1.17 MP) — i.e. ~230–250 ms
 * per megapixel per frame, so the budget is calibrated at 250 ms/MP. A flat
 * per-frame budget under-provisions tall social formats (a 10 s 1080×1920 @ 30 fps
 * Reel needs ~145 s to capture against the 120 s env floor — observed in
 * production). Parallel capture spreads the work across pages; the budget stays
 * conservative either way. Exported for unit testing.
 */
export const PER_FRAME_MP_CAPTURE_BUDGET_MS = 250;

/** Fallback frame area when the composition's dimensions are unavailable (~1080×1080 class). */
const FALLBACK_FRAME_MEGAPIXELS = 1;

/**
 * Wall-clock budget for one render:
 * max(env floor, ceil(frames × 250ms × megapixels × scale²)).
 * megapixels = (width × height) / 1e6 of the UNSCALED canvas; scale² because a 2×
 * export rasterizes and PNG-encodes 4× the pixels per frame.
 */
export function computeRenderTimeoutMs(
  durationMs: number,
  fps: number,
  scale = 1,
  width = 0,
  height = 0,
): number {
  const frames = Math.max(1, Math.ceil((durationMs / 1000) * fps));
  const megapixels =
    Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0
      ? (width * height) / 1e6
      : FALLBACK_FRAME_MEGAPIXELS;
  return Math.max(
    getRenderTimeoutMs(),
    Math.ceil(frames * PER_FRAME_MP_CAPTURE_BUDGET_MS * megapixels * scale * scale),
  );
}

/** Exactly-once claim marker (SET NX) for a render job — the payload key itself must survive the render. */
function claimKey(jobId: string): string {
  return `video-render:claim:${jobId}`;
}

/**
 * A claim holder counts as a live runner only if it reported render progress
 * within this window (the throttled writer lands at least every 2 s while
 * capturing). Past it, a held claim is treated as a crashed runner's leftover.
 */
const LIVE_RUNNER_PROGRESS_WINDOW_MS = 60_000;

function mergePayloadKey(jobId: string): string {
  return `video-render:merge:${jobId}`;
}

/**
 * Short-lived single-winner marker for a merge. It only needs to outlive the
 * window between the winner's `GETDEL` and its `processing` write: once the job
 * is processing, a duplicate is rejected by the initial status check. If the
 * winner dies before writing, the marker expires so the pending-job sweep can
 * re-render instead of the job staying stuck until the payload's 24 h TTL.
 */
const MERGE_CLAIM_TTL_SECONDS = Math.ceil(LIVE_RUNNER_PROGRESS_WINDOW_MS / 1000);

function mergeClaimKey(jobId: string): string {
  return `video-render:merge-claim:${jobId}`;
}

/** Deterministic media/render event id so a re-dispatch inside the same minute dedups. */
function renderEventId(jobId: string): string {
  return `media-render-${jobId}-${Math.floor(Date.now() / 60000)}`;
}

/**
 * A clip speed is either the freeze hold sentinel (0 — the Freeze Frame feature
 * writes it) or a normal playback rate in the document schema's 0.1–10 range.
 * Anything else (negative, non-finite, or coerced from a non-number) must never
 * reach the FFmpeg atempo chain: negative/Infinite tempos cannot converge.
 */
function isValidClipSpeed(speed: unknown): boolean {
  return (
    typeof speed === 'number' &&
    Number.isFinite(speed) &&
    (speed === 0 || (speed >= MIN_SPEED && speed <= MAX_SPEED))
  );
}

function isValidSpeedCurvePointSpeed(speed: unknown): boolean {
  return (
    typeof speed === 'number' &&
    Number.isFinite(speed) &&
    speed >= MIN_SPEED &&
    speed <= MAX_SPEED
  );
}

/**
 * Bound-check an attacker-controlled video composition before it drives Puppeteer/FFmpeg.
 * Rejects out-of-range dims/fps/track/clip counts (a `100000x100000` viewport or `fps:100000`
 * exhausts memory / produces millions of screenshots — a resource DoS) and invalid clip
 * speeds (a negative/Infinite tempo makes the audio atempo chain grow without bound).
 * Mirrors the bounds in designer-doc.schema.ts (StrictVideoOutputSchema) without full
 * strict-parsing so legitimate extra fields on the composition are not rejected.
 */
function validateVideoComposition(composition: any): void {
  const width = composition?.width;
  const height = composition?.height;
  const fps = composition?.fps ?? 30;

  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width < 1 ||
    height < 1 ||
    width > MAX_DIMENSION ||
    height > MAX_DIMENSION
  ) {
    throw new BadRequestException(
      `Composition dimensions ${width}x${height} are out of range (1..${MAX_DIMENSION})`,
    );
  }
  if (!Number.isFinite(fps) || fps < 1 || fps > MAX_FPS) {
    throw new BadRequestException(`Composition fps ${fps} is out of range (1..${MAX_FPS})`);
  }

  const tracks = Array.isArray(composition?.tracks) ? composition.tracks : [];
  if (tracks.length > MAX_TRACKS) {
    throw new BadRequestException(`Composition has ${tracks.length} tracks (max ${MAX_TRACKS})`);
  }
  for (const track of tracks) {
    const clips = Array.isArray(track?.clips) ? track.clips : [];
    if (clips.length > MAX_CLIPS_PER_TRACK) {
      throw new BadRequestException(
        `Composition track has ${clips.length} clips (max ${MAX_CLIPS_PER_TRACK})`,
      );
    }
    for (const clip of clips) {
      if (clip?.speed !== undefined && !isValidClipSpeed(clip.speed)) {
        throw new BadRequestException(
          `Clip ${clip?.id ?? '<unknown>'} speed ${String(clip.speed)} is invalid ` +
            `(expected 0 for a freeze hold or ${MIN_SPEED}..${MAX_SPEED})`,
        );
      }
      const curve = Array.isArray(clip?.speedCurve) ? clip.speedCurve : [];
      for (const point of curve) {
        if (
          point?.speed !== undefined &&
          !isValidSpeedCurvePointSpeed(point.speed)
        ) {
          throw new BadRequestException(
            `Clip ${clip?.id ?? '<unknown>'} speed curve point speed ${String(point.speed)} is invalid ` +
              `(expected ${MIN_SPEED}..${MAX_SPEED})`,
          );
        }
      }
    }
  }
}

function baseUrl(): string {
  return (
    process.env.NEXT_PUBLIC_BACKEND_URL ||
    process.env.FRONTEND_URL ||
    'http://localhost:3000'
  ).replace(/\/$/, '');
}

@Injectable()
export class VideoRenderService {
  private readonly logger = new Logger(VideoRenderService.name);
  // A missing render image is one server misconfiguration, not one incident per
  // failed job: report it at most once per process.
  private misconfiguredReported = false;

  constructor(
    private _lifecycle: MediaJobLifecycleService,
    private _aiSettings: AiSettingsService,
    private _encoder: FfmpegVideoEncoderService,
    private _podman: PodmanRenderService,
    private _fileService: FileService,
    private _designService: DesignService,
  ) {}

  /**
   * Turn a render failure into the job error stored for the user.
   *
   * A missing Podman worker image is an operator misconfiguration, not a
   * per-job render failure: report it at most once per process with a fixed
   * Sentry fingerprint (never `captureException` per job) and store a generic,
   * actionable message instead of the raw Podman stderr. Everything else keeps
   * its specific message and is captured as an individual render failure.
   */
  private renderFailure(jobId: string, err: unknown, op?: 'merge'): string {
    if (err instanceof RenderMisconfiguredError) {
      if (!this.misconfiguredReported) {
        this.misconfiguredReported = true;
        Sentry.captureMessage(err.message, {
          level: 'error',
          fingerprint: [RENDER_MISCONFIGURED_FINGERPRINT],
          tags: { subsystem: 'video-render', ...(op ? { op } : {}) },
        });
      }
      return RENDER_UNAVAILABLE_MESSAGE;
    }

    // Download errors carry the source URL, which may be a presigned CDN URL.
    // Keep status/host context but never persist or log query/userinfo secrets.
    const safeMessage = redactErrorForTelemetry(err, 1000);
    this.logger.error(
      op === 'merge'
        ? `Merge render failed: ${jobId}: ${safeMessage}`
        : `Video render failed: ${jobId}: ${safeMessage}`,
    );
    Sentry.captureException(err, {
      tags: { subsystem: 'video-render', ...(op ? { op } : {}) },
    });
    return safeMessage;
  }

  /**
   * A doc can carry a visible media clip whose only reference is `fileId`
   * (`src` and `fileId` are independently optional in the schema). Every
   * renderer draws from `src`, so a fileId-only clip used to export as a
   * silent hole while preflight accepted the `fileId` as proof of media.
   * Resolve those references through the org-owned File row before the payload
   * is stored; refuse the export when a reference cannot be resolved so the
   * omission is reported instead of silently shipped.
   */
  private async _resolveFileIdOnlySources(orgId: string, composition: any): Promise<any> {
    const { composition: resolved, unresolved } = await resolveCompositionFileSources(
      composition,
      async (fileId) => {
        const file = await this._fileService.getFileById(orgId, fileId);
        return file ? { path: file.path, type: file.type } : null;
      },
    );
    if (unresolved.length) {
      const names = unresolved
        .slice(0, 5)
        .map((ref) =>
          ref.background
            ? `background (file ${ref.fileId})`
            : `clip ${ref.clipId || 'without an id'} (file ${ref.fileId})`,
        )
        .join(', ');
      const more = unresolved.length > 5 ? ` and ${unresolved.length - 5} more` : '';
      throw new BadRequestException(
        `Media for ${names}${more} could not be resolved in this organization. ` +
          'Re-add the media or remove the clip before exporting.',
      );
    }
    return resolved;
  }

  async enqueueRender(
    orgId: string,
    body: {
      composition: any;
      outputIndex?: number;
      format?: string;
      quality?: number;
      bitrateKbps?: number;
      /** Resolution multiplier over the canvas size (0.25–4); default 1. */
      scale?: number;
      /** Frame-rate override (24 | 30 | 60); default = composition.fps. */
      fps?: number;
      /** loudnorm on the final audio mix (-14 LUFS / -1.5 dBTP); default off. */
      normalizeLoudness?: boolean;
      posterUrl?: string;
      posterTimeMs?: number;
      folderId?: string;
      sourceDesignName?: string;
      templateStoreSubmissionId?: string;
      idempotencyKey?: string;
      /** Optional internal requester attribution; controllers pass the authenticated user explicitly. */
      userId?: string;
      uncharged?: boolean;
    },
    userId?: string,
  ) {
    const inputComposition = body.composition || {};
    const scale = body.scale || 1;
    const fps = body.fps || inputComposition.fps || 30;
    const durationMs = inputComposition.durationMs || 10000;
    if (durationMs > MAX_DURATION_MS) {
      throw new Error(
        `Composition duration ${durationMs}ms exceeds the 180 s hard cap`,
      );
    }
    if (body.posterTimeMs !== undefined && body.posterTimeMs > durationMs) {
      throw new BadRequestException('posterTimeMs must be within the composition duration');
    }
    if (body.posterUrl) {
      const poster = await this._fileService.getFileByPath(orgId, body.posterUrl);
      if (!poster || poster.type !== 'image') {
        throw new BadRequestException('posterUrl must reference an image File owned by this organization');
      }
    }
    // Bounds apply to the EFFECTIVE render: a 2× 1080×1080 @60fps job must pass
    // (2160 ≤ MAX_DIMENSION, 60 ≤ MAX_FPS) while a 2× near-max canvas is rejected.
    validateVideoComposition({
      ...inputComposition,
      width: Math.round((inputComposition.width || 0) * scale),
      height: Math.round((inputComposition.height || 0) * scale),
      fps,
    });

    // `fileId` alone is not a renderable source — resolve it before the payload
    // is stored so the export cannot silently skip the clip.
    const composition = await this._resolveFileIdOnlySources(orgId, inputComposition);

    const job = await this._lifecycle.createPendingJob({
      organizationId: orgId,
      userId: userId ?? body.userId,
      provider: 'chromium-ffmpeg',
      operation: 'video',
      costUsd: 0,
      creditType: body.uncharged ? NO_CREDIT : 'video_export',
      idempotencyKey: body.idempotencyKey,
    });
    if (body.idempotencyKey && (
      job.provider !== 'chromium-ffmpeg' ||
      job.operation !== 'video' ||
      job.creditType !== 'video_export'
    )) {
      throw new ConflictException('Idempotency key is already used by another media job');
    }
    if (job.status !== 'pending') {
      return { id: job.id, status: job.status };
    }

    const payload = {
      organizationId: orgId,
      composition,
      outputIndex: body.outputIndex,
      format: body.format,
      quality: body.quality,
      bitrateKbps: body.bitrateKbps,
      scale: body.scale,
      fps: body.fps,
      normalizeLoudness: body.normalizeLoudness === true,
      posterUrl: body.posterUrl,
      posterTimeMs: body.posterTimeMs,
      folderId: body.folderId,
      sourceDesignName: body.sourceDesignName,
      templateStoreSubmissionId: body.templateStoreSubmissionId,
      enqueuedAt: new Date().toISOString(),
    };

    await ioRedis.set(
      renderPayloadKey(job.id),
      JSON.stringify(payload),
      'EX',
      RENDER_PAYLOAD_TTL_SECONDS,
    );

    await this.dispatch(job.id, 'design');

    this.logger.log(`Enqueued video render job ${job.id} for org ${orgId}`);
    return { id: job.id, status: job.status };
  }

  /**
   * Enqueue a cheap animated preview (first TEMPLATE_PREVIEW_DURATION_MS of the
   * composition, reduced fps, half scale, animated WebP) whose artifact becomes the
   * template's thumbnail on completion. Fire-and-forget from template save: the
   * static JPEG thumbnail stays as the fallback if this render fails. No
   * `video_export` credit is charged (NO_CREDIT sentinel — see media-jobs.activity).
   */
  async enqueueTemplatePreview(
    orgId: string,
    templateId: string,
    composition: any,
    previewRevision: number,
  ) {
    const capped = capCompositionDuration(
      composition || {},
      TEMPLATE_PREVIEW_DURATION_MS,
    );
    if (!capped.durationMs || !capped.tracks?.length) {
      return null;
    }
    const scale = TEMPLATE_PREVIEW_SCALE;
    const fps = TEMPLATE_PREVIEW_FPS;
    // Same bounds as a real export: the preview composition is derived from a
    // validated stored doc, but the check is cheap and keeps one DoS boundary.
    validateVideoComposition({
      ...capped,
      width: Math.round((capped.width || 0) * scale),
      height: Math.round((capped.height || 0) * scale),
      fps,
    });

    // Same fileId-only resolution as a real export — a template saved from an
    // imported doc must not preview with a silently missing clip.
    const resolved = await this._resolveFileIdOnlySources(orgId, capped);

    const job = await this._lifecycle.createPendingJob({
      organizationId: orgId,
      provider: 'chromium-ffmpeg',
      operation: 'video',
      costUsd: 0,
      creditType: NO_CREDIT,
    });

    const payload = {
      organizationId: orgId,
      composition: resolved,
      format: 'webp-animated',
      scale,
      fps,
      templateId,
      previewRevision,
      enqueuedAt: new Date().toISOString(),
    };

    await ioRedis.set(
      renderPayloadKey(job.id),
      JSON.stringify(payload),
      'EX',
      RENDER_PAYLOAD_TTL_SECONDS,
    );

    await this.dispatch(job.id, 'design');

    this.logger.log(
      `Enqueued template preview render job ${job.id} for template ${templateId} (org ${orgId})`,
    );
    return { id: job.id, status: job.status };
  }

  /**
   * Enqueue a clip-merge render. Clips are resolved to raw files in the job's workdir
   * up-front (storage stays host-side); the ffmpeg trim+xfade runs later in the worker.
   */
  async enqueueMerge(
    orgId: string,
    job: { id: string },
    clips: Array<{ trimStart?: number; trimEnd?: number }>,
    transitions: Array<{ type: string; duration?: number }>,
    folderId?: string | null,
  ) {
    await ioRedis.set(
      mergePayloadKey(job.id),
      JSON.stringify({ organizationId: orgId, clips, transitions, folderId }),
      'EX',
      RENDER_PAYLOAD_TTL_SECONDS,
    );
    await this.dispatch(job.id, 'merge');
    return { jobId: job.id };
  }

  /** Send the media/render event (Inngest enforces the 3-concurrent limit). */
  private async dispatch(jobId: string, op: 'design' | 'merge') {
    if (isInngestEnabled()) {
      // Deterministic event id: a same-minute re-dispatch (initial enqueue + the sweep's
      // re-enqueue) dedups instead of stacking duplicate render runs.
      await inngest.send({ name: 'media/render', data: { jobId, op }, id: renderEventId(jobId) });
    }
  }

  async getJob(orgId: string, jobId: string) {
    // Org-scope the read: never return another org's job status / artifactUrl / error for a
    // guessed or leaked job id. Mirrors HeyGenService.getJob / ReplicateRunnerService.getJob.
    const job = await this._aiSettings.getMediaJobById(orgId, jobId);
    if (!job || job.organizationId !== orgId) return null;
    return job;
  }

  /**
   * Live frame-capture progress for a processing job (written by the render itself,
   * throttled). Null when nothing has been reported yet — the status endpoint keeps
   * its static fallback in that case.
   */
  async getRenderProgress(jobId: string): Promise<RenderProgress | null> {
    return readRenderProgress(jobId);
  }

  /**
   * Returns true only when this invocation performed the terminal completion
   * transition. The caller (`processRenderJob`) charges the `video_export` credit
   * only in that case: if the stale-landing sweep recovered the artifact first,
   * this run returns false and must neither notify nor charge again.
   */
  async processVideoRender(jobId: string): Promise<boolean> {
    // Job-id-only Inngest entry point: unscoped lookup, then all updates are org-scoped.
    const job = await this._aiSettings.getMediaJobByIdUnscoped(jobId);
    if (!job || job.provider !== 'chromium-ffmpeg' || job.status !== 'pending') {
      return false;
    }
    const orgId = job.organizationId;

    let workDir: string | undefined;
    let claimed = false;
    let completionOwned = false;

    try {
      // Read the payload WITHOUT deleting it: the render-frame route serves this
      // key to headless Chromium (possibly repeatedly) while the encode runs, so a
      // GETDEL here 404s the frame page and the render times out waiting for
      // __FRAME_API. Exactly-once claiming moves to a SET NX marker: a loser (claim
      // already held by another runner) must NOT mark the job failed — the winner
      // is rendering it. A null payload with the job still pending means the TTL
      // expired — a genuine failure.
      const raw = await ioRedis.get(renderPayloadKey(jobId));
      claimed =
        raw != null &&
        (await ioRedis.set(
          claimKey(jobId),
          String(Date.now()),
          'EX',
          RENDER_PAYLOAD_TTL_SECONDS,
          'NX',
        )) !== null;
      if (!raw || !claimed) {
        const current = await this._aiSettings.getMediaJobById(orgId, jobId);
        if (current && current.status !== 'pending') {
          this.logger.log(
            `Render ${jobId} already claimed by another runner; skipping duplicate`,
          );
          return false;
        }
        if (!raw) {
          throw new Error(`No pending composition found for job ${jobId}`);
        }
        // The claim marker is held but the job is still pending: either a live
        // runner owns it (fresh progress) or the holder crashed without
        // rendering. A live runner → skip the duplicate; a stale claim →
        // break it and re-dispatch rather than failing a job nothing is
        // rendering. The marker stores its acquisition time because the
        // runner now writes `processing` only after winning the claim: a
        // duplicate can lose the race in that window, read `pending`, and must
        // not mistake the just-taken claim for a crashed one.
        const progress = await readRenderProgress(jobId);
        const claimStartedAt = Number(await ioRedis.get(claimKey(jobId)));
        const claimIsFresh =
          Number.isFinite(claimStartedAt) &&
          claimStartedAt > 0 &&
          Date.now() - claimStartedAt < LIVE_RUNNER_PROGRESS_WINDOW_MS;
        if (
          (progress && Date.now() - progress.updatedAt < LIVE_RUNNER_PROGRESS_WINDOW_MS) ||
          claimIsFresh
        ) {
          this.logger.log(
            `Render ${jobId} claim held by a live runner; skipping duplicate`,
          );
          return false;
        }
        this.logger.warn(
          `Render ${jobId}: breaking a stale claim with no live runner and re-dispatching`,
        );
        await ioRedis.del(claimKey(jobId), renderProgressKey(jobId));
        await this._aiSettings.updateMediaJob(orgId, jobId, { status: 'pending' });
        await this.dispatch(jobId, 'design');
        return false;
      }
      // Write `processing` only after the payload exists and this runner owns the
      // claim. Writing it first made the duplicate check above read the runner's
      // own write, so a lost payload looked like a live duplicate and the job was
      // left stuck in `processing` instead of failing with the clear message.
      await this._aiSettings.updateMediaJob(orgId, jobId, { status: 'processing' });
      // Re-store the payload for the render's duration: the headless page loads
      // the composition from `GET /media/designs/render-frame/:jobId` (token-
      // gated), which reads this same key — GETDEL alone left it 404ing. The
      // single-winner claim already happened; re-publishing does not weaken it.
      // The key is deleted again in the finally below.
      const input = JSON.parse(raw);
      const composition = input.composition || {};

      // Pre-download remote visual media host-side (see render-assets.ts):
      // streaming off-origin clip URLs in-container turned every Chromium seek
      // into a CDN range request (10 s/frame stalls). The payload is re-stored
      // AFTER the rewrite so the render-frame route AND the podman job.json
      // both carry the token-gated local URLs. A download failure throws here —
      // a required clip must fail the job fast, never render black.
      const renderToken = mediaJobWebhookToken(jobId, job.organizationId);
      const preloaded = await preloadRenderMedia({ jobId, composition, token: renderToken });
      if (preloaded.downloaded > 0) {
        this.logger.log(
          `Render ${jobId}: pre-downloaded ${preloaded.downloaded} remote media asset(s), ${preloaded.bytes} bytes`,
        );
        input.composition = preloaded.composition;
      }
      await ioRedis.set(
        renderPayloadKey(jobId),
        JSON.stringify(input),
        'EX',
        RENDER_PAYLOAD_TTL_SECONDS,
      );
      const renderComposition = input.composition || {};
      const scale = typeof input.scale === 'number' && input.scale > 0 ? input.scale : 1;
      const fps = input.fps || renderComposition.fps || 30;
      const durationMs = renderComposition.durationMs || 10000;
      if (durationMs > MAX_DURATION_MS) {
        throw new Error(
          `Composition duration ${durationMs}ms exceeds the 180 s hard cap`,
        );
      }
      validateVideoComposition({
        ...renderComposition,
        width: Math.round((renderComposition.width || 0) * scale),
        height: Math.round((renderComposition.height || 0) * scale),
        fps,
      });

      const format = ['webm', 'gif', 'webp-animated'].includes(input.format)
        ? input.format
        : 'mp4';
      const posterTimestampMs = Math.round(
        format === 'webp-animated'
          ? ((posterCaptureFrameNumber(durationMs, fps, input.posterTimeMs) - 1) / fps) * 1000
          : posterSeekSeconds(durationMs, input.posterTimeMs) * 1000,
      );
      const options = {
        fps,
        scale,
        bitrateKbps: input.bitrateKbps || renderComposition.bitrateKbps || 8000,
        format: format as DesignRenderJobSpec['options']['format'],
        quality: input.quality,
        normalizeLoudness: input.normalizeLoudness === true,
        posterTimeMs: input.posterTimeMs,
        jobId,
        orgId: job.organizationId,
        renderToken,
      };

      // Scale the wall-clock budget with the frame count AND the frame's pixel
      // area (see PER_FRAME_MP_CAPTURE_BUDGET_MS): the env floor alone cannot fit
      // a long or high-resolution composition's sequential frame captures
      // (a 10 s 1080×1920 @ 30 fps export needs ~145 s to capture), and the
      // per-frame cost scales with pixel area (scale² for the multiplier).
      // Applies to both render paths.
      const renderTimeoutMs = computeRenderTimeoutMs(
        durationMs,
        fps,
        scale,
        renderComposition.width || 0,
        renderComposition.height || 0,
      );

      let videoPath: string;
      let thumbnailPath: string;
      if (isPodmanRenderEnabled()) {
        workDir = renderWorkDir(jobId);
        fs.mkdirSync(workDir, { recursive: true });
        const spec: DesignRenderJobSpec = { op: 'design', composition: renderComposition, options, baseUrl: baseUrl() };
        await this._podman.run(workDir, spec, renderTimeoutMs);
        videoPath = path.join(workDir, 'out', renderOutputName(format));
        thumbnailPath = path.join(workDir, 'out', 'thumbnail.jpg');
      } else {
        // Real render progress: the capture loop reports each captured frame
        // (global count, even under parallel capture); the throttled writer lands
        // it in Redis (every 10 frames / 2s, whichever first) for the status endpoint.
        const progress = createThrottledProgressWriter((frame, total) =>
          writeRenderProgress(jobId, frame, total),
        );
        // Own the encoder's output directory BEFORE encoding: the job workdir is
        // known from the start, so a deadline that fires while the encoder is in
        // flight can always remove the frame sequence/output it leaves behind.
        workDir = renderWorkDir(jobId);
        const encoderWorkDir = path.join(workDir, 'encode');
        // The in-process encoder has no external timeout (only Podman enforces one).
        // The deadline aborts a signal the encoder forwards to Chromium/ffmpeg, so
        // a pathological composition cannot keep burning CPU after the job fails.
        const result = await runWithRenderDeadline(
          (signal) =>
            this._encoder.encode(renderComposition, {
              ...options,
              tmpDir: encoderWorkDir,
              signal,
              onProgress: (p) => progress.report(p.frame, p.total),
            }),
          renderTimeoutMs,
          'In-process video encode',
        );
        await progress.flush();
        videoPath = result.videoPath;
        thumbnailPath = result.thumbnailPath;
      }

      const videoBuffer = fs.readFileSync(videoPath);
      const thumbnailBuffer = fs.existsSync(thumbnailPath)
        ? fs.readFileSync(thumbnailPath)
        : undefined;

      const mimeType =
        format === 'webm'
          ? 'video/webm'
          : format === 'gif'
            ? 'image/gif'
            : format === 'webp-animated'
              ? 'image/webp'
              : 'video/mp4';

      // A template preview (payload.templateId) IS the thumbnail — skip the
      // extra JPEG thumbnail artifact, mark the file internal so it stays out
      // of the media library listing, and don't notify the org about a
      // background render it never asked for. A plain export files the
      // artifact into the folder the user picked in the export dialog.
      const isTemplatePreview = typeof input.templateId === 'string' && !!input.templateId;
      const isStoreSubmission = typeof input.templateStoreSubmissionId === 'string' && !!input.templateStoreSubmissionId;
      const isInternal = isTemplatePreview || isStoreSubmission;
      const metadata = {
        width: Math.round((renderComposition.width || 0) * scale),
        height: Math.round((renderComposition.height || 0) * scale),
        durationSeconds: durationMs / 1000,
        fps,
        provider: 'chromium-ffmpeg',
        ...(!isInternal && input.sourceDesignName
          ? { source: 'designer', sourceDesignName: input.sourceDesignName }
          : {}),
      };

      if (!isInternal && input.posterUrl) {
        const poster = await this._fileService.getFileByPath(orgId, input.posterUrl);
        if (!poster || poster.type !== 'image') {
          throw new Error('Custom poster File is no longer available');
        }
      }

      const completion = isInternal
        ? await this._lifecycle.completeJobWithBuffer(
            job,
            videoBuffer,
            mimeType,
            { ...metadata, internal: isStoreSubmission ? 'design-submission' : 'design-preview' },
            undefined,
            undefined,
            { notify: false },
          )
        : await this._lifecycle.completeJobWithBuffer(
            job,
            videoBuffer,
            mimeType,
            metadata,
            thumbnailBuffer,
            input.folderId ?? undefined,
            {
              ...(input.sourceDesignName
                ? {
                    baseName: sanitizeDownloadName(
                      `${input.sourceDesignName} - ${renderComposition.name || `output-${(input.outputIndex ?? 0) + 1}`}`,
                    ),
                  }
                : {}),
              poster: {
                customPath: input.posterUrl,
                timestamp: posterTimestampMs,
              },
            },
          );

      if (completion === 'failed') {
        throw new Error('Lifecycle service failed to store artifact');
      }
      completionOwned = completion === 'completed';

      if (isTemplatePreview) {
        await this.linkTemplatePreview(
          orgId,
          jobId,
          input.templateId,
          input.previewRevision,
        );
      }
      return completionOwned;
    } catch (err) {
      if (err instanceof UnknownCompletionError) {
        // Completion is ambiguous: the row may already be completed or left in
        // landing for stale-landing recovery. Never overwrite it with failed.
        this.logger.warn(
          `Render job ${jobId} completion state unknown; leaving it for reconciliation: ${err.message}`,
        );
        return false;
      }
      const error = this.renderFailure(jobId, err);
      const latest = await this._aiSettings.getMediaJobById(orgId, jobId);
      if (latest?.status === 'completed') {
        // The sweep recovered the artifact while this run was finishing; never
        // overwrite the completed row (or charge/notify again).
        return false;
      }
      await this._aiSettings.updateMediaJob(orgId, jobId, {
        status: 'failed',
        error,
      });
      return false;
    } finally {
      if (claimed) {
        // The render concluded (success or failure) — release the payload and the
        // claim marker. Never touch these keys or the shared workdir when we lost
        // the claim race: they belong to the winning runner, which may still be
        // rendering.
        await this.releasePayload(jobId);
        this.cleanupWorkDir(workDir);
        // The pre-downloaded assets dir (render-assets.ts) is separate from the
        // encoder tmpdir on the in-process path; it is the same dir as workDir on
        // the podman path (cleanup is force:true — a second removal is a no-op).
        this.cleanupWorkDir(renderWorkDir(jobId));
      }
    }
  }

  /** See `processVideoRender`: true only when this run finalized the job. */
  async processMergeRender(jobId: string): Promise<boolean> {
    // Job-id-only Inngest entry point: unscoped lookup, then all updates are org-scoped.
    const job = await this._aiSettings.getMediaJobByIdUnscoped(jobId);
    if (!job || job.model !== 'local/ffmpeg-merge' || job.status !== 'pending') {
      return false;
    }
    const orgId = job.organizationId;

    const workDir = renderWorkDir(jobId);
    let claimed = false;
    let ownsWorkDir = false;
    let completionOwned = false;

    try {
      // Take the single-winner marker BEFORE consuming the payload. A duplicate
      // that loses GETDEL cannot tell "another runner consumed it" from "the
      // payload expired"; both used to read the runner's own `processing` write
      // and skip, leaving a lost-payload job stuck. The marker expires on its
      // own, so a crashed winner never strands the job behind it.
      claimed =
        (await ioRedis.set(
          mergeClaimKey(jobId),
          '1',
          'EX',
          MERGE_CLAIM_TTL_SECONDS,
          'NX',
        )) !== null;
      if (!claimed) {
        this.logger.log(
          `Merge ${jobId} already claimed by another runner; skipping duplicate`,
        );
        return false;
      }

      // Atomic single-winner payload claim (see processVideoRender): a loser skips silently.
      const raw = await ioRedis.getdel(mergePayloadKey(jobId));
      if (!raw) {
        const current = await this._aiSettings.getMediaJobById(orgId, jobId);
        if (current && current.status !== 'pending') {
          this.logger.log(
            `Merge ${jobId} already claimed by another runner; skipping duplicate`,
          );
          return false;
        }
        throw new Error(`No pending merge payload found for job ${jobId}`);
      }
      // Only the runner that actually took the payload owns the shared workdir.
      // A duplicate that wins an expired claim marker but loses GETDEL must not
      // delete the active winner's raw clips, trim temps, or output.
      ownsWorkDir = true;
      // Write `processing` only after the claim and payload are won. Writing it
      // first made the status check above read this runner's own write, so a
      // genuinely lost merge payload looked like a duplicate and never failed.
      await this._aiSettings.updateMediaJob(orgId, jobId, { status: 'processing' });
      const input = JSON.parse(raw) as {
        clips: Array<{ trimStart?: number; trimEnd?: number }>;
        transitions: Array<{ type: string; duration?: number }>;
        folderId?: string | null;
      };

      const outDir = path.join(workDir, 'out');
      fs.mkdirSync(outDir, { recursive: true });
      const outputPath = path.join(outDir, 'output.mp4');

      if (isPodmanRenderEnabled()) {
        const spec: MergeRenderJobSpec = {
          op: 'merge',
          files: input.clips.map((c, i) => ({
            name: `raw_${i}.mp4`,
            trimStart: c.trimStart,
            trimEnd: c.trimEnd,
          })),
          transitions: input.transitions,
        };
        await this._podman.run(workDir, spec);
      } else {
        const inputs = input.clips.map((c, i) => ({
          path: path.join(workDir, `raw_${i}.mp4`),
          trimStart: c.trimStart,
          trimEnd: c.trimEnd,
        }));
        // Same wall-clock budget as the container path (PodmanRenderService uses
        // getRenderTimeoutMs when no override is passed). On timeout the deadline
        // kills the in-flight ffmpeg/ffprobe children instead of letting a hung
        // merge outlive its failed job (and the workdir cleanup that follows).
        await runWithRenderDeadline(
          (signal) =>
            mergeLocalFiles(inputs, input.transitions, workDir, outputPath, signal),
          getRenderTimeoutMs(),
          'Local clip merge',
        );
      }

      const buffer = fs.readFileSync(outputPath);
      const completion = await this._lifecycle.completeJobWithBuffer(
        job,
        buffer,
        'video/mp4',
        { provider: 'replicate' },
        undefined,
        input.folderId ?? undefined,
      );
      if (completion === 'failed') {
        throw new Error('Lifecycle service failed to store merge artifact');
      }
      completionOwned = completion === 'completed';
      return completionOwned;
    } catch (err) {
      if (err instanceof UnknownCompletionError) {
        this.logger.warn(
          `Merge job ${jobId} completion state unknown; leaving it for reconciliation: ${err.message}`,
        );
        return false;
      }
      const error = this.renderFailure(jobId, err, 'merge');
      const latest = await this._aiSettings.getMediaJobById(orgId, jobId);
      if (latest?.status === 'completed') return false;
      await this._aiSettings.updateMediaJob(orgId, jobId, {
        status: 'failed',
        error,
      });
      return false;
    } finally {
      if (claimed) {
        // Only the winner releases the marker; a loser must never delete the
        // winner's claim. The TTL clears it if this delete fails.
        try {
          await ioRedis.del(mergeClaimKey(jobId));
        } catch (err) {
          this.logger.warn(
            `Failed to release merge claim for ${jobId}: ${(err as Error).message}`,
          );
        }
      }
      // A GETDEL loser must not delete the winner's shared workdir (raw clips,
      // trim temps, and output all live there).
      if (ownsWorkDir) {
        this.cleanupWorkDir(workDir);
      }
    }
  }

  /**
   * Point a template's thumbnail at the freshly rendered animated preview file.
   * Best-effort: the static JPEG uploaded at template save stays as the
   * fallback, so a link failure is logged, never thrown.
   *
   * The render carries the template revision it was started from. A newer save
   * bumps that revision; a render that finishes late for an older save is
   * discarded (artifact soft-deleted) instead of overwriting the current preview
   * or letting the replaced-file cleanup delete the newer File.
   */
  private async linkTemplatePreview(
    orgId: string,
    jobId: string,
    templateId: string,
    previewRevision: number,
  ) {
    try {
      const completed = await this._aiSettings.getMediaJobById(orgId, jobId);
      const file = completed?.artifactUrl
        ? await this._fileService.getFileByPath(orgId, completed.artifactUrl)
        : null;
      if (!file) {
        this.logger.warn(`Template preview ${jobId}: stored artifact file not found`);
        return;
      }
      const result = await this._designService.linkTemplatePreview(
        orgId,
        templateId,
        previewRevision,
        file.id,
      );
      if (result.linked) {
        this.logger.log(`Template ${templateId} thumbnail set to animated preview ${file.id}`);
        return;
      }
      this.logger.log(
        `Template preview ${jobId}: revision ${previewRevision} is no longer current for template ${templateId}; discarding artifact ${file.id}`,
      );
      // The artifact is new and unreferenced, but never delete the File the
      // template currently points at (a duplicate completion can land here).
      if (result.currentThumbnailFileId !== file.id) {
        await this._fileService.softDelete(file.id, orgId);
      }
    } catch (err) {
      this.logger.warn(
        `Linking template preview ${jobId} to template ${templateId} failed: ${(err as Error).message}`,
      );
    }
  }

  /** Best-effort release of the render payload + claim marker + progress key after a render concludes. */
  private async releasePayload(jobId: string) {
    try {
      await ioRedis.del(renderPayloadKey(jobId), claimKey(jobId), renderProgressKey(jobId));
    } catch (err) {
      this.logger.warn(
        `Failed to release render payload keys for ${jobId}: ${(err as Error).message}`,
      );
    }
  }

  private cleanupWorkDir(dir?: string) {
    if (!dir) return;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}
