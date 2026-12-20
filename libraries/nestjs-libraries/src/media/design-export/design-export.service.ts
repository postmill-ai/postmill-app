import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Zip, ZipDeflate, ZipPassThrough, strToU8 } from 'fflate';
import sharp from 'sharp';
import { MediaJobLifecycleService } from '@postmill-ai/nestjs-libraries/database/prisma/media-providers/media-job-lifecycle.service';
import { AiSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/ai-settings/ai-settings.service';
import { DesignService } from '@postmill-ai/nestjs-libraries/database/prisma/design/design.service';
import { DesignerDocService } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.service';
import { FileService } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.service';
import { NotificationService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification.service';
import { redactSecrets } from '@postmill-ai/provider-kernel';
import { StorageService } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service';
import { BrandsService } from '@postmill-ai/nestjs-libraries/brands/brands.service';
import { ioRedis } from '@postmill-ai/nestjs-libraries/redis/redis.service';
import { inngest, isInngestEnabled } from '@postmill-ai/nestjs-libraries/inngest/inngest.client';
import { NO_CREDIT } from '@postmill-ai/nestjs-libraries/media/design-render/video-render.service';
import { DesignPreviewService } from '@postmill-ai/nestjs-libraries/media/design-render/design-preview.service';
import { DesignRenderService } from '@postmill-ai/nestjs-libraries/media/design-render/design-render.service';
import { pageCount } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.pages';
import {
  collectDocFileIds,
  collectDocFontFamilies,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/doc-file-refs';
import {
  buildPostmillManifest,
  designFileMetadata,
  sanitizeDownloadName,
  PostmillAssetEntry,
  PostmillFontEntry,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/postmill-file';
import { fromBuffer } from '@postmill-ai/nestjs-libraries/upload/file-type.compat';
import type { IStorageAdapter } from '@postmill-ai/nestjs-libraries/upload/upload.interface';
import type { DesignerDoc } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.schema';

/**
 * Async `.pdesign` export (format v2), mirroring the video-render pipeline:
 * an uncosted MediaJobLifecycle pending job (NO_CREDIT — exports never consume
 * a `video_export` credit), a Redis payload key, and a deterministic Inngest
 * event id so an enqueue + sweep re-dispatch inside the same minute dedup.
 *
 * The artifact is a self-contained zip: every referenced media file (read via
 * the folder-resolved storage adapter — unmounted folders resolve to LOCAL)
 * plus the org's custom fonts the doc uses (fonts are local-adapter-only).
 * Image documents also carry full-size JPGs of every output/page.
 */

export const DESIGN_EXPORT_PROVIDER = 'design-export';
export const DESIGN_EXPORT_EVENT = 'media/design-export';

/** Pre-flight ceiling on summed referenced-asset bytes; past it the job fails with a clear message. */
export const DESIGN_EXPORT_MAX_ASSET_BYTES = 1024 * 1024 * 1024; // 1 GB

const PAYLOAD_TTL_SECONDS = 24 * 60 * 60;

/** Wall-clock budget for a `processing` export before the sweep declares the runner dead. */
export const DESIGN_EXPORT_TIMEOUT_MS = 15 * 60 * 1000;

export const exportPayloadKey = (jobId: string) => `design-export:payload:${jobId}`;
export const exportProgressKey = (jobId: string) => `design-export:progress:${jobId}`;
const exportClaimKey = (jobId: string) => `design-export:claim:${jobId}`;

/** Deterministic event id: a same-minute re-dispatch (enqueue + sweep) dedups. */
export const designExportEventId = (jobId: string) =>
  `design-export-${jobId}-${Math.floor(Date.now() / 60000)}`;

export interface DesignExportPayload {
  organizationId: string;
  userId?: string;
  kind: 'design' | 'template';
  sourceId: string;
  enqueuedAt: string;
}

interface ExportProgress {
  done: number;
  total: number;
  updatedAt: number;
}

interface ZipEntry {
  name: string;
  data: Uint8Array;
  /** Media/fonts are already compressed (or CPU-heavy to deflate) — store them. */
  compress?: boolean;
}

export interface DesignExportPreviewEntry {
  name: string;
  data: Uint8Array;
}

export const designExportPreviewName = (outputIndex: number, pageNumber: number) =>
  `previews/output-${outputIndex + 1}-page-${pageNumber + 1}.jpg`;

export const designExportPreviewFromPng = async (
  outputIndex: number,
  pageNumber: number,
  png: Buffer,
): Promise<DesignExportPreviewEntry> => ({
  name: designExportPreviewName(outputIndex, pageNumber),
  data: await sharp(png).jpeg({ quality: 92 }).toBuffer(),
});

type DesignExportFileRecord = NonNullable<
  Awaited<ReturnType<FileService['getFileById']>>
>;

export interface DesignExportBundleCache {
  files: Map<string, DesignExportFileRecord | null>;
  assets: Map<string, { manifest: PostmillAssetEntry; data: Uint8Array }>;
  fonts: Map<string, { manifest: PostmillFontEntry; data: Uint8Array }>;
  assetBytes: number;
}

export const createDesignExportBundleCache = (): DesignExportBundleCache => ({
  files: new Map(),
  assets: new Map(),
  fonts: new Map(),
  assetBytes: 0,
});

/** Streaming zip assembly (never zipSync): inputs are pushed entry-by-entry. */
const zipEntries = async (entries: ZipEntry[]): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const zip = new Zip((err, chunk, final) => {
      if (err) {
        reject(err);
        return;
      }
      chunks.push(Buffer.from(chunk));
      if (final) resolve(Buffer.concat(chunks));
    });
    try {
      for (const entry of entries) {
        const file = entry.compress
          ? new ZipDeflate(entry.name, { level: 6 })
          : new ZipPassThrough(entry.name);
        zip.add(file);
        file.push(entry.data, true);
      }
      zip.end();
    } catch (err) {
      reject(err);
    }
  });

const extFromMime = (mime: string | undefined): string => {
  switch (mime) {
    case 'image/jpeg': return 'jpg';
    case 'image/png': return 'png';
    case 'image/gif': return 'gif';
    case 'image/webp': return 'webp';
    case 'image/avif': return 'avif';
    case 'image/bmp': return 'bmp';
    case 'image/tiff': return 'tiff';
    case 'video/mp4': return 'mp4';
    case 'video/webm': return 'webm';
    case 'video/quicktime': return 'mov';
    case 'audio/mpeg': return 'mp3';
    case 'audio/wav': return 'wav';
    case 'audio/ogg': return 'ogg';
    case 'font/ttf': return 'ttf';
    case 'font/otf': return 'otf';
    case 'font/woff2': return 'woff2';
    default: return 'bin';
  }
};

const pathExtension = (p: string): string | undefined => {
  const clean = p.split('?')[0];
  const base = clean.split('/').pop() || '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : undefined;
};

@Injectable()
export class DesignExportService {
  private readonly _logger = new Logger(DesignExportService.name);

  constructor(
    private _lifecycle: MediaJobLifecycleService,
    private _aiSettings: AiSettingsService,
    private _designService: DesignService,
    private _designerDocService: DesignerDocService,
    private _fileService: FileService,
    private _storageService: StorageService,
    private _brandsService: BrandsService,
    private _designRenderService: DesignRenderService,
    private _designPreviewService: DesignPreviewService,
    private _notificationService: NotificationService,
  ) {}

  /**
   * Persist a File row for an object the caller just wrote. The caller gates the
   * hosted meter before writing, but `saveGeneratedMedia` re-checks it while
   * persisting the row — a concurrent job can consume the headroom in between,
   * and the row insert can fail on its own. Remove the just-written object so the
   * bucket keeps no unreferenced paid artifact; a cleanup failure is warn-only
   * and never masks the original refusal.
   */
  async #saveOrDiscard<T>(
    adapter: IStorageAdapter,
    path: string,
    save: () => Promise<T>,
  ): Promise<T> {
    try {
      return await save();
    } catch (err) {
      await adapter.removeFile(path).catch((cleanupErr: Error) => {
        this._logger.warn(
          `Could not remove orphaned export object ${path}: ${cleanupErr.message}`,
        );
      });
      throw err;
    }
  }

  /** Org-scoped status read (mirrors VideoRenderService.getJob). */
  async getJob(orgId: string, jobId: string) {
    const job = await this._aiSettings.getMediaJobById(orgId, jobId);
    if (!job || job.organizationId !== orgId || job.provider !== DESIGN_EXPORT_PROVIDER) {
      return null;
    }
    return job;
  }

  async getProgress(jobId: string): Promise<ExportProgress | null> {
    try {
      const raw = await ioRedis.get(exportProgressKey(jobId));
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!Number.isFinite(parsed?.done) || !Number.isFinite(parsed?.total)) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  /**
   * Load + validate the source doc EAGERLY so the route 404s/400s at enqueue
   * time rather than minutes later inside the job.
   */
  private async _loadSource(
    orgId: string,
    source: { kind: 'design' | 'template'; id: string }
  ): Promise<{ name: string; doc: DesignerDoc; previewPath: string | null }> {
    const row =
      source.kind === 'design'
        ? await this._designService.getDesign(orgId, source.id)
        : await this._designService.getTemplate(orgId, source.id);
    if (!row) {
      throw new NotFoundException(
        source.kind === 'design' ? 'Design not found' : 'Template not found'
      );
    }
    return {
      name: row.name,
      doc: this._designerDocService.validate(row.doc),
      previewPath: await this._resolvePreviewPath(orgId, source.kind, row),
    };
  }

  /**
   * Path of the file the design/template currently points at as its preview.
   * Best-effort: a replaced (soft-deleted) or cross-org pointer resolves to
   * null — the export simply ships without a thumbnail.
   */
  private async _resolvePreviewPath(
    orgId: string,
    kind: 'design' | 'template',
    row: unknown
  ): Promise<string | null> {
    try {
      const fileId =
        kind === 'design'
          ? (row as { previewFileId?: string | null }).previewFileId
          : (row as { thumbnailFileId?: string | null }).thumbnailFileId;
      if (!fileId) return null;
      const file = await this._fileService.getFileById(orgId, fileId);
      return file?.path ?? null;
    } catch {
      return null;
    }
  }

  async enqueueExport(
    orgId: string,
    userId: string,
    source: { kind: 'design' | 'template'; id: string }
  ) {
    // Validates existence + schema up front; the job re-loads at run time so a
    // stale payload never exports a superseded doc version.
    await this._loadSource(orgId, source);

    const job = await this._lifecycle.createPendingJob({
      organizationId: orgId,
      userId,
      provider: DESIGN_EXPORT_PROVIDER,
      operation: 'design-export',
      costUsd: 0,
      creditType: NO_CREDIT,
    });

    const payload: DesignExportPayload = {
      organizationId: orgId,
      userId,
      kind: source.kind,
      sourceId: source.id,
      enqueuedAt: new Date().toISOString(),
    };
    try {
      await ioRedis.set(exportPayloadKey(job.id), JSON.stringify(payload), 'EX', PAYLOAD_TTL_SECONDS);
      await this.dispatch(job.id);
    } catch (error) {
      await this._failUnstartedExport(orgId, job.id, error);
      throw error;
    }

    this._logger.log(`Enqueued design export job ${job.id} (${source.kind} ${source.id}) for org ${orgId}`);
    return { id: job.id, status: job.status };
  }

  /**
   * An enqueue that throws never started a runner, so its pending row must not
   * survive for the media-jobs sweep to re-dispatch: a failed payload write
   * would later fail as "payload expired", and a rejected dispatch would run
   * an export the member was told had failed. Drop the (possibly partial)
   * payload, claim the row pending → failed, and record the real reason.
   * Every cleanup step is best-effort so the caller still receives the
   * original enqueue error.
   */
  private async _failUnstartedExport(orgId: string, jobId: string, error: unknown): Promise<void> {
    const message =
      ((error instanceof Error ? error.message : String(error)) || 'Design export could not be started')
        .slice(0, 1000);
    let claimed = 0;
    try {
      claimed = await this._aiSettings.claimMediaJobStatus(orgId, jobId, ['pending'], 'failed');
    } catch (cleanupError) {
      this._logger.warn(
        `Design export ${jobId}: failing the enqueue row failed: ${(cleanupError as Error)?.message}`
      );
      // The row may still be pending; dropping the payload stops the sweep
      // from silently completing an export the member was told had failed.
      await ioRedis.del(exportPayloadKey(jobId)).catch(() => undefined);
      return;
    }
    if (!claimed) {
      // A runner already owns the row — leave its payload intact.
      return;
    }
    await ioRedis.del(exportPayloadKey(jobId)).catch(() => undefined);
    try {
      await this._aiSettings.updateMediaJob(orgId, jobId, { status: 'failed', error: message });
    } catch (cleanupError) {
      this._logger.warn(
        `Design export ${jobId}: recording the enqueue error failed: ${(cleanupError as Error)?.message}`
      );
    }
  }

  /** Send the media/design-export event; no-op when Inngest is off (the sweep drives it inline). */
  private async dispatch(jobId: string) {
    if (isInngestEnabled()) {
      await inngest.send({
        name: DESIGN_EXPORT_EVENT,
        data: { jobId },
        id: designExportEventId(jobId),
      });
    }
  }

  /** Job-id-only Inngest/sweep entry point: unscoped lookup, org-scoped updates. */
  async processExport(jobId: string): Promise<void> {
    const job = await this._aiSettings.getMediaJobByIdUnscoped(jobId);
    if (!job || job.provider !== DESIGN_EXPORT_PROVIDER || job.status !== 'pending') {
      return;
    }
    const orgId = job.organizationId;

    const raw = await ioRedis.get(exportPayloadKey(jobId));
    // Exactly-once claim (SET NX): a re-dispatched loser must not fail the job
    // the winner is exporting. A missing payload with the job still pending is
    // a genuine TTL-expiry failure.
    const claimed =
      raw != null &&
      (await ioRedis.set(exportClaimKey(jobId), '1', 'EX', PAYLOAD_TTL_SECONDS, 'NX')) !== null;
    if (!raw) {
      // The row may have moved off `pending` after the read above: a slow runner
      // that read the payload before the TTL expired can be mid-export, and a
      // job may already have completed. Claim the genuine expiry failure
      // conditionally so a late dispatch cannot overwrite that outcome (and its
      // single notice); a lost claim leaves the recorded terminal state alone.
      const expired = await this._aiSettings.claimMediaJobStatus(
        orgId,
        jobId,
        ['pending'],
        'failed',
        { error: 'Export payload expired — please re-export the design' }
      );
      if (expired !== 1) {
        this._logger.log(
          `Design export ${jobId} was already claimed by another path; keeping its recorded outcome`
        );
        return;
      }
      // The poll that started this job may already be gone (tab closed, network
      // drop), so the terminal outcome must reach the initiating member itself.
      await this.notifyExportFailed(job, 'The export payload expired before the job ran.');
      return;
    }
    if (!claimed) {
      return;
    }

    // §3.1: claim pending→processing atomically so a late dispatch can never
    // resurrect a job another path already finished or the sweep already failed.
    const started = await this._aiSettings.claimMediaJobStatus(orgId, jobId, ['pending'], 'processing');
    if (started !== 1) {
      this._logger.log(`Design export ${jobId} is no longer pending; skipping duplicate run`);
      return;
    }

    let artifactFileId: string | undefined;
    let userId = job.userId ?? undefined;
    try {
      const payload = JSON.parse(raw) as DesignExportPayload;
      userId = payload.userId ?? userId;
      const { name, bytes, previewPath, previewBuffer, metadata } = await this._buildBundle(orgId, jobId, payload);

      const adapter = await this._storageService.getLocalAdapterForOrg(orgId, true);

      // KAN-1701: refuse BEFORE the paid write. saveGeneratedMedia re-checks the
      // quota while persisting the File row, so a near-cap org used to find its
      // .pdesign bytes already in the tenant bucket when that check threw.
      await this._storageService.assertWithinQuota(orgId, bytes.length);

      const path = await adapter.writeBuffer(bytes, 'application/zip');
      const created = await this.#saveOrDiscard(adapter, path, () =>
        this._fileService.saveGeneratedMedia(orgId, {
          name: `${sanitizeDownloadName(name)}.pdesign`,
          path,
          type: 'document',
          fileSize: bytes.length,
          metadata: {
            source: 'design-export',
            mediaJobId: jobId,
            mime: 'application/zip',
            kind: payload.kind,
            [`${payload.kind}Id`]: payload.sourceId,
            ...metadata,
          },
        })
      );
      artifactFileId = created.id;

      // §3.1 truthful outcome: only a runner that still owns a `processing` row may
      // complete it. If the sweep declared this job dead while the export was
      // finishing, the member already got (or is getting) a failure notice — a
      // late unconditional `completed` would contradict it and leave a "failed"
      // job pointing at a live artifact. The status + artifactUrl land in one
      // conditional write, so no window exposes `completed` without its artifact.
      const completed = await this._aiSettings.claimMediaJobStatus(
        orgId,
        jobId,
        ['processing'],
        'completed',
        { artifactUrl: path, error: null }
      );
      if (completed !== 1) {
        this._logger.warn(
          `Design export ${jobId} was declared finished by another path; discarding the late artifact`
        );
        await this.discardArtifact(orgId, jobId, artifactFileId);
        return;
      }

      // COPY the source preview as the artifact thumbnail — never reference
      // the preview file itself: DesignService._cleanupReplacedFile
      // soft-deletes it the moment autosave replaces the design preview.
      // Best-effort: an export must never fail over a thumbnail.
      if (previewPath || previewBuffer) {
        try {
          const previewBytes = previewBuffer ?? await adapter.readFile(previewPath!);
          const ext = previewPath ? pathExtension(previewPath) : undefined;
          // The thumbnail copy is paid bytes too: gate it before the write. A
          // refusal just skips the best-effort thumbnail (the export completes),
          // and a metadata-save failure below discards the copy.
          await this._storageService.assertWithinQuota(orgId, previewBytes.length);
          const copiedPath = await adapter.writeBuffer(
            previewBytes,
            ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : 'image/png'
          );
          await this.#saveOrDiscard(adapter, copiedPath, () =>
            this._fileService.saveMediaInformation(orgId, {
              id: created.id,
              thumbnail: copiedPath,
              alt: '',
              thumbnailTimestamp: 0,
            })
          );
        } catch (err) {
          this._logger.warn(
            `Design export ${jobId}: preview thumbnail copy failed: ${(err as Error)?.message}`
          );
        }
      }

      await this.notifyExportCompleted(orgId, userId, jobId, name, created.id);
      if (previewBuffer) {
        void this._designService.regenPreviews(orgId, {
          designIds: payload.kind === 'design' ? [payload.sourceId] : [],
          templateIds: payload.kind === 'template' ? [payload.sourceId] : [],
        }).catch((err) =>
          this._logger.warn(
            `Design export ${jobId}: source preview healing failed: ${(err as Error)?.message}`
          )
        );
      }
      this._logger.log(`Design export job ${jobId} completed (${bytes.length} bytes)`);
    } catch (err) {
      const message = (err as Error)?.message || 'Export failed';
      this._logger.warn(`Design export job ${jobId} failed: ${message}`);
      // Claim the failure atomically. If the completion write committed and then
      // threw, the row is already `completed` and this claim returns 0 — never
      // overwrite it. The error and cleared artifactUrl commit with the status,
      // so a failed row cannot keep pointing at a discarded blob.
      let failedClaim = 0;
      let claimError: unknown;
      try {
        failedClaim = await this._aiSettings.claimMediaJobStatus(
          orgId,
          jobId,
          ['processing'],
          'failed',
          { error: message, artifactUrl: null }
        );
      } catch (claimErr) {
        claimError = claimErr;
        this._logger.warn(
          `Design export ${jobId}: could not record failure: ${(claimErr as Error)?.message}`
        );
      }
      // On a won failure claim every job-stamped artifact belongs to a failed
      // attempt, so remove them all. If the claim was lost or threw, discard only
      // this runner's own file: discardArtifact re-reads the row, keeping a
      // completed outcome's artifact and removing ours if the job is failed.
      await this.discardArtifact(
        orgId,
        jobId,
        failedClaim === 1 ? undefined : artifactFileId
      );
      // Only a won failure claim owns the failure notice; a lost claim means a
      // completed outcome was already recorded (and notified).
      if (failedClaim === 1) {
        await this.notifyExportFailed({ ...job, userId }, message);
      }
      if (claimError) throw claimError;
    }
  }

  /**
   * Remove the `.pdesign` File row + blobs a failed or crashed export left.
   * Safe to call when nothing was written or the job completed meanwhile. When
   * `fileId` is given, only that runner's artifact is considered. Never throws:
   * a cleanup problem is logged, and the job row stays the source of truth.
   */
  async discardArtifact(orgId: string, jobId: string, fileId?: string): Promise<void> {
    try {
      const job = await this._aiSettings.getMediaJobByIdUnscoped(jobId);
      if (!job || job.status !== 'failed') {
        this._logger.log(
          `Design export ${jobId}: job is not failed; keeping any recorded artifact`
        );
        return;
      }
      const removed = fileId
        ? await this._fileService.discardDesignExportArtifacts(orgId, jobId, fileId)
        : await this._fileService.discardDesignExportArtifacts(orgId, jobId);
      if (removed) {
        this._logger.warn(
          `Design export ${jobId}: discarded ${removed} artifact file(s) from the failed export`
        );
      }
    } catch (err) {
      this._logger.warn(
        `Design export ${jobId}: discarding the failed artifact failed: ${(err as Error)?.message}`
      );
    }
  }

  /**
   * In-app notice for the member who started the export, delivered even when
   * the Designer's status poll already gave up (closed tab, network drop, 5xx).
   * Best-effort: a notification failure never changes the job outcome.
   */
  private async _notifyExport(params: {
    orgId: string;
    userId?: string;
    jobId: string;
    title: string;
    message: string;
    link?: string;
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    if (!params.userId) return;
    try {
      await this._notificationService.notify({
        orgId: params.orgId,
        category: 'media',
        title: params.title,
        message: params.message,
        ...(params.link ? { link: params.link } : {}),
        metadata: { mediaJobId: params.jobId, ...params.metadata },
        // Only the initiator — a media job is one member's action, not an org
        // wide event (same targeting rule as async AI media jobs).
        targetUserIds: [params.userId],
        inAppTargetUserId: params.userId,
        channels: { email: false, push: false, inApp: true, comms: false },
      });
    } catch (err) {
      this._logger.warn(
        `Design export ${params.jobId}: notification failed: ${(err as Error)?.message}`
      );
    }
  }

  private async notifyExportCompleted(
    orgId: string,
    userId: string | undefined,
    jobId: string,
    name: string,
    fileId: string
  ): Promise<void> {
    await this._notifyExport({
      orgId,
      userId,
      jobId,
      title: 'Design file ready',
      message: `"${sanitizeDownloadName(name)}.pdesign" is ready in Files.`,
      link: '/files',
      metadata: { exportOutcome: 'completed', fileId },
    });
  }

  /** Announce a failed export. Also used by the media-jobs sweep. */
  async notifyExportFailed(
    job: { id?: string; organizationId: string; userId?: string | null; operation?: string | null },
    error: string
  ): Promise<void> {
    if (job.operation && job.operation !== 'design-export') return;
    await this._notifyExport({
      orgId: job.organizationId,
      userId: job.userId ?? undefined,
      jobId: job.id ?? '',
      title: 'Design export failed',
      message: `The .pdesign export could not be completed: ${redactSecrets(error)}`,
      metadata: { exportOutcome: 'failed' },
    });
  }

  /**
   * Bundle the doc + every referenced asset + the used custom fonts into the
   * v2 zip, with full-size JPGs of static outputs/pages under `previews/`. Referenced files that no longer resolve in the org are SKIPPED
   * (the doc already renders them broken); the byte ceiling is enforced on
   * recorded sizes up front and re-checked against actual bytes read.
   */
  private async _buildBundle(
    orgId: string,
    jobId: string,
    payload: DesignExportPayload
  ): Promise<{
    name: string;
    bytes: Buffer;
    previewPath: string | null;
    previewBuffer?: Buffer;
    metadata: NonNullable<ReturnType<typeof designFileMetadata>>;
  }> {
    const { name, doc, previewPath } = await this._loadSource(orgId, {
      kind: payload.kind,
      id: payload.sourceId,
    });
    return this.buildBundleForDoc(orgId, jobId, name, doc, previewPath);
  }

  private async _renderPreviewEntries(
    orgId: string,
    doc: DesignerDoc,
  ): Promise<DesignExportPreviewEntry[]> {
    const entries: DesignExportPreviewEntry[] = [];
    for (const [outputIndex, output] of (doc.outputs ?? []).entries()) {
      if (!('children' in output)) continue;
      for (let pageNumber = 0; pageNumber < pageCount(output); pageNumber++) {
        const rendered = await this._designRenderService.renderPageToFormat(
          doc,
          outputIndex,
          { orgId },
          pageNumber,
          'jpeg',
        );
        entries.push({
          name: designExportPreviewName(outputIndex, pageNumber),
          data: rendered.bytes,
        });
      }
    }
    return entries;
  }

  async buildBundleForDoc(
    orgId: string,
    jobId: string,
    name: string,
    doc: DesignerDoc,
    previewPath: string | null = null,
    cache: DesignExportBundleCache = createDesignExportBundleCache(),
    suppliedPreviews?: DesignExportPreviewEntry[],
  ): Promise<{
    name: string;
    bytes: Buffer;
    previewPath: string | null;
    previewBuffer?: Buffer;
    metadata: NonNullable<ReturnType<typeof designFileMetadata>>;
  }> {
    const fileIds = [...collectDocFileIds(doc)];
    const uncachedFileIds = fileIds.filter((id) => !cache.files.has(id));
    if (uncachedFileIds.length) {
      const rows = await this._fileService.getFileRecordsByIds(orgId, uncachedFileIds);
      const byId = new Map(rows.map((row) => [row.id, row]));
      for (const id of uncachedFileIds) {
        cache.files.set(id, byId.get(id) ?? null);
      }
    }
    const files = fileIds
      .map((id) => cache.files.get(id))
      .filter((file): file is DesignExportFileRecord => Boolean(file));

    const recordedTotal = files.reduce((sum, f) => sum + (f.fileSize || 0), 0);
    if (recordedTotal > DESIGN_EXPORT_MAX_ASSET_BYTES) {
      throw new Error(
        `Design assets total ${Math.ceil(recordedTotal / 1024 / 1024)} MB — over the 1 GB export ceiling`
      );
    }

    const manifestAssets: Record<string, PostmillAssetEntry> = {};
    const assetEntries: ZipEntry[] = [];
    let done = 0;
    const total = files.length;
    for (const file of files) {
      const cached = cache.assets.get(file.id);
      if (cached) {
        manifestAssets[file.id] = cached.manifest;
        assetEntries.push({ name: cached.manifest.path, data: cached.data });
        done++;
        await this._writeProgress(jobId, done, total);
        continue;
      }
      const { adapter } = await this._storageService.resolveAdapterForFile(file, orgId);
      const bytes = await adapter.readFile(file.path);
      cache.assetBytes += bytes.length;
      if (cache.assetBytes > DESIGN_EXPORT_MAX_ASSET_BYTES) {
        throw new Error('Design assets exceed the 1 GB export ceiling');
      }
      const detected = await fromBuffer(bytes);
      const mime = detected?.mime || 'application/octet-stream';
      const ext = detected?.ext || pathExtension(file.path) || 'bin';
      const zipPath = `assets/${file.id}.${ext}`;
      const manifest = {
        path: zipPath,
        mime,
        originalName: file.originalName || file.name,
        size: bytes.length,
      };
      cache.assets.set(file.id, { manifest, data: bytes });
      manifestAssets[file.id] = manifest;
      assetEntries.push({ name: zipPath, data: bytes });
      done++;
      await this._writeProgress(jobId, done, total);
    }

    // Custom fonts: bundle every org custom-font entry whose family the doc
    // names. Font bytes live on the org LOCAL adapter (fonts are
    // local-adapter-only — see MediaService.uploadFont).
    const families = collectDocFontFamilies(doc);
    const customFonts = (await this._brandsService.getCustomFonts(orgId, doc.brandProfileId)).filter((f: any) =>
      families.has(f?.family)
    );
    const manifestFonts: PostmillFontEntry[] = [];
    if (customFonts.length) {
      const fontAdapter = await this._storageService.getLocalAdapterForOrg(orgId, true);
      for (const font of customFonts as any[]) {
        const weight = font.weights?.[0] ?? 400;
        const cacheKey = `${font.family}:${font.path}:${weight}:${font.italic ? 'italic' : 'normal'}`;
        const cached = cache.fonts.get(cacheKey);
        if (cached) {
          manifestFonts.push(cached.manifest);
          assetEntries.push({ name: cached.manifest.path, data: cached.data });
          continue;
        }
        let bytes: Buffer;
        try {
          bytes = await fontAdapter.readFile(font.path);
        } catch (err) {
          // A font whose bytes are gone degrades to a renderer fallback on
          // import — never fail the whole export over it.
          this._logger.warn(
            `Design export ${jobId}: skipping unreadable font ${font.family}: ${(err as Error)?.message}`
          );
          continue;
        }
        cache.assetBytes += bytes.length;
        if (cache.assetBytes > DESIGN_EXPORT_MAX_ASSET_BYTES) {
          throw new Error('Design assets exceed the 1 GB export ceiling');
        }
        const ext = pathExtension(font.path) || 'ttf';
        const zipPath = `assets/fonts/${sanitizeDownloadName(font.family)}-${weight}${font.italic ? 'i' : ''}.${ext}`;
        const manifest = {
          family: font.family,
          weight,
          ...(font.italic ? { italic: true } : {}),
          path: zipPath,
        };
        cache.fonts.set(cacheKey, { manifest, data: bytes });
        manifestFonts.push(manifest);
        assetEntries.push({ name: zipPath, data: bytes });
      }
    }

    const previews = suppliedPreviews ?? await this._renderPreviewEntries(orgId, doc);
    const manifest = buildPostmillManifest(doc, name, manifestAssets, manifestFonts);
    const bytes = await zipEntries([
      { name: 'manifest.json', data: strToU8(JSON.stringify(manifest, null, 2)), compress: true },
      { name: 'doc.json', data: strToU8(JSON.stringify(doc)), compress: true },
      ...previews,
      ...assetEntries,
    ]);
    let previewBuffer: Buffer | undefined;
    if (!previewPath) {
      try {
        previewBuffer = await this._designPreviewService.renderPreviewBuffer(doc, { orgId });
      } catch (err) {
        this._logger.warn(
          `Design export ${jobId}: preview render failed; exporting without a thumbnail: ${(err as Error)?.message}`
        );
      }
    }
    return { name, bytes, previewPath, previewBuffer, metadata: designFileMetadata(doc)! };
  }

  private async _writeProgress(jobId: string, done: number, total: number): Promise<void> {
    try {
      await ioRedis.set(
        exportProgressKey(jobId),
        JSON.stringify({ done, total, updatedAt: Date.now() } satisfies ExportProgress),
        'EX',
        PAYLOAD_TTL_SECONDS
      );
    } catch {
      /* progress is best-effort */
    }
  }
}
