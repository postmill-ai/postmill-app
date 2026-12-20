import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { strToU8 } from 'fflate';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import sharp from 'sharp';
import { DesignBulkService, MAX_BULK_ROWS } from './design-bulk.service';
import { DesignRenderService } from './design-render.service';
import { MediaJobLifecycleService } from '@postmill-ai/nestjs-libraries/database/prisma/media-providers/media-job-lifecycle.service';
import { AiSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/ai-settings/ai-settings.service';
import { DesignService } from '@postmill-ai/nestjs-libraries/database/prisma/design/design.service';
import { DesignerDocService } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.service';
import { FileService } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.service';
import { NotificationService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification.service';
import { redactSecrets } from '@postmill-ai/provider-kernel';
import { StorageService } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service';
import type { IStorageAdapter } from '@postmill-ai/nestjs-libraries/upload/upload.interface';
import { AiMediaService } from '@postmill-ai/nestjs-libraries/ai/governance/media.service';
import { ioRedis } from '@postmill-ai/nestjs-libraries/redis/redis.service';
import { inngest, isInngestEnabled } from '@postmill-ai/nestjs-libraries/inngest/inngest.client';
import { NO_CREDIT } from '@postmill-ai/nestjs-libraries/media/design-render/video-render.service';
import {
  createDesignExportBundleCache,
  DESIGN_EXPORT_EVENT,
  DESIGN_EXPORT_PROVIDER,
  DesignExportService,
  designExportEventId,
  designExportPreviewFromPng,
  type DesignExportPreviewEntry,
} from '@postmill-ai/nestjs-libraries/media/design-export/design-export.service';
import { applyBulkRow, normalizeBulkImageSource } from '../designer-doc/bulk-variables';
import { readValidatedImageSource } from '../image-source';
import { pageCount } from '../designer-doc/designer-doc.pages';
import { MAX_OUTPUTS, MAX_PAGES_PER_OUTPUT } from '../designer-doc/designer-doc.limits';
import { sanitizeDownloadName } from '../designer-doc/postmill-file';
import { zipBulkEntriesToFile, type BulkZipEntry } from './design-bulk-zip';
import type { DesignerDoc, DesignerElement } from './design-render.types';

export const DESIGN_BULK_CREATE_OPERATION = 'design-bulk-create';
const MAX_BULK_CREATE_PNG_BYTES = 128 * 1024 * 1024;
const MAX_BULK_CREATE_OUTPUT_BYTES = 1024 * 1024 * 1024;
const PAYLOAD_TTL_SECONDS = 24 * 60 * 60;
const LEASE_TTL_SECONDS = 30;
const SWEEP_LEASE_WAIT_MS = (LEASE_TTL_SECONDS + 5) * 1000;
const LEASE_RENEW_INTERVAL_MS = Math.floor((LEASE_TTL_SECONDS * 1000) / 3);
const LEASE_RENEW_SCRIPT =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('expire', KEYS[1], ARGV[2]) else return 0 end";
const PENDING_SWEEP_CLEANUP_KEY = 'design-bulk:sweep-cleanup';
const payloadKey = (jobId: string) => `design-bulk:payload:${jobId}`;
const claimKey = (jobId: string) => `design-bulk:claim:${jobId}`;
const progressKey = (jobId: string) => `design-bulk:progress:${jobId}`;
const leaseKey = (jobId: string) => `design-bulk:lease:${jobId}`;

class BulkCreateCancelledError extends Error {
  constructor(message = 'Bulk Create was cancelled before completion') {
    super(message);
    this.name = 'BulkCreateCancelledError';
  }
}

export interface DesignBulkCreatePayload {
  organizationId: string;
  userId: string;
  nameBase: string;
  batchId?: string;
  folderId?: string;
  folderOwned?: boolean;
  doc: DesignerDoc;
  rows: Record<string, string>[];
  enqueuedAt: string;
}

// The 24 h Redis payload is the only other record of folder ownership. A copy
// rides on the job row's `inputJson` until the runner replaces it with results,
// so the expiry path can still roll back what enqueue pre-created (KAN-2091).
interface DesignBulkCreateCleanup {
  folderId?: string;
  folderOwned?: boolean;
}

const parseCleanupManifest = (inputJson?: string | null): DesignBulkCreateCleanup | null => {
  if (!inputJson) return null;
  try {
    const parsed = JSON.parse(inputJson);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const { folderId, folderOwned } = parsed as Record<string, unknown>;
    return {
      folderId: typeof folderId === 'string' ? folderId : undefined,
      folderOwned: folderOwned === true,
    };
  } catch {
    return null;
  }
};

export interface DesignBulkCreateRowResult {
  row: number;
  designId?: string;
  fileIds: string[];
  editableFileId?: string;
  error?: string;
}

interface PersistedBulkImage {
  id: string;
  path: string;
  width?: number;
  height?: number;
  owned?: boolean;
}

const errorDetail = (error: unknown, fallback: string): string => {
  const response = (error as BadRequestException)?.getResponse?.();
  if (response && typeof response === 'object') {
    const body = response as { message?: string; issues?: { path?: (string | number)[]; message?: string }[] };
    const issues = (body.issues || []).slice(0, 5).map((issue) =>
      `${(issue.path || []).join('.')}: ${issue.message || 'invalid value'}`
    );
    if (issues.length) return issues.join('; ');
    if (body.message) return body.message;
  }
  return (error as Error)?.message || fallback;
};

export const bulkRowErrorDetail = (
  error: unknown,
  templateDoc: DesignerDoc,
  transformedDoc: DesignerDoc,
  row: Record<string, string>,
): string => {
  const response = (error as BadRequestException)?.getResponse?.();
  const body = response && typeof response === 'object'
    ? response as { issues?: { path?: (string | number)[] }[] }
    : {};
  const issue = (body.issues || []).find((item) => item.path?.at(-1) === 'src');
  if (!issue?.path) return errorDetail(error, 'Invalid DesignerDoc');

  let templateElement: any = (templateDoc as any)[issue.path[0]];
  let transformedElement: any = (transformedDoc as any)[issue.path[0]];
  for (const key of issue.path.slice(1, -1)) {
    templateElement = templateElement?.[key];
    transformedElement = transformedElement?.[key];
  }
  if (!transformedElement || typeof transformedElement.src !== 'string') {
    return errorDetail(error, 'Invalid DesignerDoc');
  }

  let column: string | undefined;
  if (templateElement?.slot?.kind === 'image' && row[templateElement.slot.name] !== undefined) {
    column = templateElement.slot.name;
  } else {
    for (const match of (templateElement?.src || '').matchAll(/\{\{\s*([\w.-]+)\s*\}\}/g)) {
      if (row[match[1]] !== undefined) {
        column = match[1];
        break;
      }
    }
  }
  column ||= Object.keys(row).find((key) => normalizeBulkImageSource(row[key]) === transformedElement.src);
  const target = transformedElement.name || transformedElement.id || 'image';
  const hint = column
    ? ` (image column "${column}", element "${target}": use a direct HTTP(S) image URL, same-origin /uploads/ path, data URL, or =IMAGE("https://…"))`
    : '';
  return `${errorDetail(error, 'Invalid DesignerDoc')}${hint}`;
};

interface RemoteImagePreflight {
  row: number;
  url: string;
  documentPath: string;
  column?: string;
}

const rowSchemaPath = (rowIndex: number, column: string): string =>
  `rows[${rowIndex}]${/^[A-Za-z_$][\w$]*$/.test(column) ? `.${column}` : `[${JSON.stringify(column)}]`}`;

@Injectable()
export class DesignBulkCreateService extends DesignBulkService {
  private readonly _logger = new Logger(DesignBulkCreateService.name);

  constructor(
    renderService: DesignRenderService,
    private readonly _lifecycle: MediaJobLifecycleService,
    private readonly _aiSettings: AiSettingsService,
    private readonly _designService: DesignService,
    private readonly _designerDocService: DesignerDocService,
    private readonly _fileService: FileService,
    private readonly _storageService: StorageService,
    private readonly _aiMediaService: AiMediaService,
    private readonly _designExport: DesignExportService,
    private readonly _notificationService: NotificationService,
  ) {
    super(renderService);
  }

  /**
   * Persist a File row for an object the caller just wrote. The caller gates the
   * hosted meter before writing, but `saveGeneratedMedia` re-checks it while
   * persisting the row — a concurrent job can consume the headroom in between,
   * and the row insert can fail on its own. Remove the just-written object so the
   * bucket keeps no unreferenced paid artifact; a cleanup failure is warn-only
   * and never masks the original refusal.
   */
  private async _saveOrDiscard<T>(
    adapter: IStorageAdapter,
    path: string,
    save: () => Promise<T>,
  ): Promise<T> {
    try {
      return await save();
    } catch (err) {
      await adapter.removeFile(path).catch((cleanupErr: Error) => {
        this._logger.warn(
          `Could not remove orphaned bulk-create object ${path}: ${cleanupErr.message}`,
        );
      });
      throw err;
    }
  }

  async getJob(orgId: string, jobId: string) {
    const job = await this._aiSettings.getMediaJobById(orgId, jobId);
    if (!job || job.organizationId !== orgId || job.operation !== DESIGN_BULK_CREATE_OPERATION) {
      return null;
    }
    const batch = await this._designService.getBatchByJobId(orgId, jobId);
    let progress: unknown = null;
    let results: DesignBulkCreateRowResult[] | undefined;
    try {
      const raw = await ioRedis.get(progressKey(jobId));
      if (raw) progress = JSON.parse(raw);
    } catch {
      progress = null;
    }
    try {
      const parsed = job.inputJson ? JSON.parse(job.inputJson) : undefined;
      if (Array.isArray(parsed)) results = parsed;
    } catch {
      results = undefined;
    }
    return {
      id: job.id,
      status: job.status,
      batchId: batch?.id,
      artifactUrl: job.status === 'completed' ? job.artifactUrl : undefined,
      error: job.status === 'failed' ? job.error : undefined,
      progress,
      results,
    };
  }

  async enqueueBulkCreate(
    orgId: string,
    userId: string,
    input: {
      doc: DesignerDoc;
      rows: Record<string, string>[];
      nameBase?: string;
      folderId?: string;
      sourceDesignId?: string;
      sourceTemplateId?: string;
      sourceName?: string;
    }
  ) {
    const doc = this._designerDocService.validate(input.doc);
    if (doc.mode !== 'image') {
      throw new BadRequestException('Bulk Create currently supports static image designs only.');
    }
    if (input.sourceDesignId && input.sourceTemplateId) {
      throw new BadRequestException('Bulk Create accepts one source design or template.');
    }
    const sourceDesign = input.sourceDesignId
      ? await this._designService.getDesign(orgId, input.sourceDesignId)
      : null;
    const sourceTemplate = input.sourceTemplateId
      ? await this._designService.getTemplate(orgId, input.sourceTemplateId)
      : null;
    if ((input.sourceDesignId && !sourceDesign) || (input.sourceTemplateId && !sourceTemplate)) {
      throw new BadRequestException('The Bulk Create source is unavailable.');
    }
    if ((sourceDesign?.doc as any)?.mode === 'video' || (sourceTemplate?.doc as any)?.mode === 'video') {
      throw new BadRequestException('Bulk Create currently supports static image designs only.');
    }
    if (!input.rows.length) throw new BadRequestException('Add at least one data row.');
    if (input.rows.length > MAX_BULK_ROWS) {
      throw new BadRequestException(`Bulk Create is limited to ${MAX_BULK_ROWS} rows.`);
    }
    const rows = input.rows.map((row) => {
      const entries = Object.entries(row);
      if (entries.length > 100) {
        throw new BadRequestException('Each Bulk Create row is limited to 100 columns.');
      }
      for (const [key, value] of entries) {
        if (!key.trim() || key.length > 120 || typeof value !== 'string' || value.length > 10000) {
          throw new BadRequestException('Spreadsheet values must be strings of at most 10,000 characters with named columns.');
        }
      }
      return Object.fromEntries(entries);
    });
    const templateSources = this._templateSources(doc);
    const sources: RemoteImagePreflight[] = [];
    const sourceUrls = new Set<string>();
    for (const [index, row] of rows.entries()) {
      const transformedDoc = applyBulkRow(doc, row);
      try {
        const validatedDoc = this._designerDocService.validate(transformedDoc);
        this._collectRemoteImageSources(
          doc, validatedDoc, row, index, templateSources, sources, sourceUrls,
        );
      } catch (error) {
        throw new BadRequestException(
          `Row ${index + 1}: ${bulkRowErrorDetail(error, doc, transformedDoc, row)}`.slice(0, 1000)
        );
      }
    }
    await this._preflightRemoteImages(sources);
    if (input.folderId) await this._fileService.getFolder(orgId, input.folderId);

    const nameBase = sanitizeDownloadName(input.nameBase || 'Bulk variation') || 'Bulk variation';
    const job = await this._lifecycle.createPendingJob({
      organizationId: orgId,
      userId,
      provider: DESIGN_EXPORT_PROVIDER,
      operation: DESIGN_BULK_CREATE_OPERATION,
      costUsd: 0,
      creditType: NO_CREDIT,
    });
    let folderId = input.folderId;
    let folderOwned = false;
    let batchId: string | undefined;
    try {
      if (!folderId) {
        folderId = (await this._fileService.createFolder(orgId, {
          name: `${nameBase} (${job.id})`,
        })).id;
        folderOwned = true;
        // Persist only an enqueue-created folder on the job row as the durable
        // ownership record: a caller-selected folder must never be adopted or
        // deleted by recovery when the Redis payload expires.
        await this._aiSettings.updateMediaJob(orgId, job.id, { folderId });
      }
      const batch = await this._designService.createBatch(orgId, userId, {
        name: nameBase,
        jobId: job.id,
        sourceDesignId: input.sourceDesignId,
        sourceTemplateId: input.sourceTemplateId,
        sourceName: input.sourceName?.trim() || sourceDesign?.name || sourceTemplate?.name || nameBase,
      });
      batchId = batch.id;
      // Keep the rollback metadata on the job row: the payload's 24 h TTL can
      // elapse before a runner reads it, and the expiry path must still remove
      // the empty batch and its auto-created folder (KAN-2091).
      const cleanup: DesignBulkCreateCleanup = {
        folderId,
        folderOwned,
      };
      await this._aiSettings.updateMediaJob(orgId, job.id, {
        inputJson: JSON.stringify(cleanup),
      });
      const payload: DesignBulkCreatePayload = {
        organizationId: orgId,
        userId,
        nameBase,
        batchId: batch.id,
        folderId,
        folderOwned,
        doc,
        rows,
        enqueuedAt: new Date().toISOString(),
      };
      await ioRedis.set(payloadKey(job.id), JSON.stringify(payload), 'EX', PAYLOAD_TTL_SECONDS);
      if (isInngestEnabled()) {
        await inngest.send({
          name: DESIGN_EXPORT_EVENT,
          data: { jobId: job.id },
          id: designExportEventId(job.id),
        });
      }
      return { id: job.id, status: job.status, batchId: batch.id };
    } catch (error) {
      if (batchId) await this._designService.deleteBatch(orgId, batchId).catch(() => undefined);
      if (folderOwned && folderId) await this._fileService.deleteFolder(orgId, folderId).catch(() => undefined);
      await ioRedis.del(payloadKey(job.id)).catch(() => undefined);
      // The request never started a runner, so nothing owns this row: leaving it
      // `pending` lets the media-jobs sweep re-dispatch it into a misleading
      // "payload expired" failure. Record the real enqueue reason instead, and
      // never mask the error the caller is about to receive.
      const enqueueError =
        (error instanceof Error ? error.message : String(error)) || 'Bulk Create could not be started';
      await this._aiSettings
        .claimMediaJobStatus(orgId, job.id, ['pending'], 'failed', {
          error: enqueueError.slice(0, 1000),
        })
        .catch(() => undefined);
      throw error;
    }
  }

  private _collectRemoteImageSources(
    templateDoc: DesignerDoc,
    transformedDoc: DesignerDoc,
    row: Record<string, string>,
    rowIndex: number,
    templateSources: Set<string>,
    sources: RemoteImagePreflight[],
    sourceUrls: Set<string>,
  ): void {
    const collect = (
      templateElement: DesignerElement,
      element: DesignerElement,
      elementPath: string,
    ) => {
      const add = (
        url: string | undefined,
        templateUrl: string | undefined,
        documentPath: string,
      ) => {
        if (
          !url || !/^https?:\/\//i.test(url) || templateSources.has(url) || sourceUrls.has(url)
        ) return;
        let column: string | undefined;
        if (templateElement.slot?.kind === 'image' && row[templateElement.slot.name] !== undefined) {
          column = templateElement.slot.name;
        } else {
          for (const match of (templateUrl || '').matchAll(/\{\{\s*([\w.-]+)\s*\}\}/g)) {
            if (row[match[1]] !== undefined) {
              column = match[1];
              break;
            }
          }
        }
        column ||= Object.keys(row).find((key) => normalizeBulkImageSource(row[key]) === url);
        sourceUrls.add(url);
        sources.push({ row: rowIndex + 1, url, documentPath, column });
      };

      add(element.src, templateElement.src, `${elementPath}.src`);
      for (const [overrideId, override] of Object.entries(element.symbolOverrides || {})) {
        add(
          override.src,
          templateElement.symbolOverrides?.[overrideId]?.src,
          `${elementPath}.symbolOverrides.${overrideId}.src`,
        );
      }
    };
    const collectChildren = (
      templateChildren: DesignerElement[] | undefined,
      children: DesignerElement[] | undefined,
      path: string,
    ) => {
      for (const [elementIndex, element] of (children || []).entries()) {
        const templateElement = templateChildren?.[elementIndex];
        if (templateElement) collect(templateElement, element, `${path}.${elementIndex}`);
      }
    };

    for (const [outputIndex, output] of transformedDoc.outputs.entries()) {
      if (!('children' in output)) continue;
      const templateOutput = templateDoc.outputs[outputIndex];
      if (!templateOutput || !('children' in templateOutput)) continue;
      collectChildren(templateOutput.children, output.children, `outputs.${outputIndex}.children`);
      for (const [pageIndex, page] of (output.pages || []).entries()) {
        collectChildren(
          templateOutput.pages?.[pageIndex]?.children,
          page.children,
          `outputs.${outputIndex}.pages.${pageIndex}.children`,
        );
      }
    }
    for (const [symbolIndex, symbol] of (transformedDoc.symbols || []).entries()) {
      collectChildren(
        templateDoc.symbols?.[symbolIndex]?.children,
        symbol.children,
        `symbols.${symbolIndex}.children`,
      );
    }
  }

  private async _preflightRemoteImages(sources: RemoteImagePreflight[]): Promise<void> {
    for (const source of sources) {
      try {
        await readValidatedImageSource(source.url);
      } catch (error) {
        const path = source.column
          ? `${rowSchemaPath(source.row - 1, source.column)} (${source.documentPath})`
          : source.documentPath;
        throw new BadRequestException(
          `Row ${source.row}: ${path}: ${errorDetail(error, 'Image preflight failed')}`.slice(0, 1000),
        );
      }
    }
  }

  private _templateSources(doc: DesignerDoc): Set<string> {
    const sources = new Set<string>();
    const collect = (element: DesignerElement) => {
      if (element.src) sources.add(element.src);
      for (const override of Object.values(element.symbolOverrides || {})) {
        if (override.src) sources.add(override.src);
      }
    };
    for (const output of doc.outputs) {
      if (!('children' in output)) continue;
      for (const element of output.children || []) collect(element);
      for (const page of output.pages || []) {
        for (const element of page.children || []) collect(element);
      }
    }
    for (const symbol of doc.symbols || []) {
      for (const element of symbol.children || []) collect(element);
    }
    return sources;
  }

  private async _acquireLease(
    jobId: string,
    waitMs = 0,
  ): Promise<{ key: string; token: string } | null> {
    const key = leaseKey(jobId);
    const token = randomUUID();
    const deadline = Date.now() + waitMs;
    for (;;) {
      const acquired = await ioRedis.set(key, token, 'EX', LEASE_TTL_SECONDS, 'NX');
      if (acquired) return { key, token };
      if (Date.now() >= deadline) return null;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  private async _releaseLease(lease: { key: string; token: string }): Promise<void> {
    try {
      const maybeEval = (
        ioRedis as unknown as { eval?: (...args: unknown[]) => Promise<unknown> }
      ).eval;
      if (typeof maybeEval === 'function') {
        await maybeEval.call(
          ioRedis,
          "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
          1,
          lease.key,
          lease.token,
        );
        return;
      }
      if ((await ioRedis.get(lease.key)) === lease.token) {
        await ioRedis.del(lease.key);
      }
    } catch {
      // The TTL clears an orphaned lease; release failure must not mask the outcome.
    }
  }

  private async _renewLease(lease: { key: string; token: string }): Promise<boolean> {
    try {
      const maybeEval = (
        ioRedis as unknown as { eval?: (...args: unknown[]) => Promise<unknown> }
      ).eval;
      if (typeof maybeEval === 'function') {
        const renewed = await maybeEval.call(
          ioRedis,
          LEASE_RENEW_SCRIPT,
          1,
          lease.key,
          lease.token,
          String(LEASE_TTL_SECONDS),
        );
        return Number(renewed) === 1;
      }
      if ((await ioRedis.get(lease.key)) !== lease.token) return false;
      const renewed = await ioRedis.set(
        lease.key,
        lease.token,
        'EX',
        LEASE_TTL_SECONDS,
        'XX',
      );
      return renewed === 'OK';
    } catch {
      return false;
    }
  }

  private async _ownsLease(lease: { key: string; token: string }): Promise<boolean> {
    try {
      return (await ioRedis.get(lease.key)) === lease.token;
    } catch {
      return false;
    }
  }

  private async _jobStillProcessing(orgId: string, jobId: string): Promise<boolean> {
    try {
      const job = await this._aiSettings.getMediaJobById(orgId, jobId);
      return job?.status === 'processing';
    } catch {
      return false;
    }
  }

  private async _discardWrittenFile(orgId: string, fileId: string): Promise<void> {
    try {
      await this._fileService.deleteFile(orgId, fileId);
    } catch (error) {
      this._logger.warn(
        `Bulk Create rollback could not delete file ${fileId}: ${(error as Error)?.message}`
      );
    }
  }

  private async _discardWrittenDesign(
    orgId: string,
    design: { id: string; previewFileId?: string | null },
  ): Promise<void> {
    await this._deleteBulkCreateArtifacts(orgId, {
      designIds: [design.id],
      previewFileIds: design.previewFileId ? [design.previewFileId] : [],
      fileIds: [],
    });
  }

  private async _touchProcessing(orgId: string, jobId: string): Promise<boolean> {
    const transitioned = await this._aiSettings.claimMediaJobStatus(
      orgId,
      jobId,
      ['processing'],
      'processing',
    );
    return transitioned === 1;
  }

  /**
   * Serialize one artifact mutation with the sweep's rollback. The lease is
   * acquired before re-checking `processing`, so once the sweep claims
   * processing -> failed no runner write can land after the rollback snapshot.
   * While the write is in flight the owner renews the lease only while the job
   * is still `processing`; once a sweep owns the failed outcome renewal stops so
   * the lease expires within the bounded sweep wait. After the write finishes
   * the runner re-checks both lease ownership and that the job is still
   * processing. If either was lost (a stalled renewal or a sweep-declared
   * failure), the just-written artifact is rolled back before cancelling so it
   * cannot outlive the sweep's snapshot.
   */
  private async _withJobLease<T>(
    orgId: string,
    jobId: string,
    write: () => Promise<T>,
    abandon?: (result: T) => Promise<void>,
  ): Promise<T> {
    const lease = await this._acquireLease(jobId);
    if (!lease) throw new BulkCreateCancelledError();
    let renewTimer: ReturnType<typeof setInterval> | undefined;
    let renewalStopped = false;
    const stopRenewing = () => {
      renewalStopped = true;
      if (renewTimer) {
        clearInterval(renewTimer);
        renewTimer = undefined;
      }
    };
    try {
      if (!(await this._touchProcessing(orgId, jobId))) {
        throw new BulkCreateCancelledError();
      }
      let renewing = false;
      renewTimer = setInterval(() => {
        if (renewing || renewalStopped) return;
        renewing = true;
        void (async () => {
          try {
            // A sweep-declared failure ends runner ownership. Stop renewing so
            // the lease expires and the sweep's bounded wait can acquire it; any
            // late write still self-discards via the post-write check below.
            if (!(await this._jobStillProcessing(orgId, jobId))) {
              stopRenewing();
              return;
            }
            if (!(await this._renewLease(lease))) {
              stopRenewing();
            }
          } finally {
            renewing = false;
          }
        })();
      }, LEASE_RENEW_INTERVAL_MS);
      renewTimer.unref?.();
      const result = await write();
      let ownsWrite = false;
      try {
        ownsWrite = (await this._ownsLease(lease))
          && (await this._touchProcessing(orgId, jobId));
      } catch {
        ownsWrite = false;
      }
      if (!ownsWrite) {
        this._logger.warn(
          `Bulk Create ${jobId}: lost the artifact lease or job ownership before a write completed; discarding the write`,
        );
        await abandon?.(result);
        throw new BulkCreateCancelledError(
          'Bulk Create lost its artifact lease or job ownership'
        );
      }
      return result;
    } finally {
      stopRenewing();
      await this._releaseLease(lease);
    }
  }

  private async _writeProgress(
    orgId: string,
    jobId: string,
    done: number,
    total: number
  ): Promise<boolean> {
    try {
      // Heartbeat and liveness check in ONE conditional write (§3.1): the claim
      // bumps `updatedAt` only while the row is still `processing`. A separate read
      // followed by an unconditional write let the stuck-export sweep fail the job
      // in between, and the write then put it back in `processing`.
      if (!(await this._touchProcessing(orgId, jobId))) return false;
    } catch {
      // A transient progress failure must not stop the batch itself.
      return true;
    }
    try {
      await ioRedis.set(
        progressKey(jobId),
        JSON.stringify({ done, total, updatedAt: Date.now() }),
        'EX',
        PAYLOAD_TTL_SECONDS
      );
    } catch {
      // Progress display is best-effort.
    }
    return true;
  }

  private async _persistRemoteImages(
    orgId: string,
    jobId: string,
    doc: DesignerDoc,
    cache: Map<string, PersistedBulkImage>,
    templateSources: Set<string>
  ): Promise<void> {
    const importUrl = async (url: string) => {
      if (!cache.has(url)) {
        const file = await this._aiMediaService.saveUrlToFile(orgId, url, 'bulk-create', {
          source: DESIGN_BULK_CREATE_OPERATION,
          jobId,
          writeGuard: (write) => this._withJobLease(
            orgId,
            jobId,
            write,
            async (created) => {
              const id = (created as { id?: string } | null)?.id;
              if (id) await this._discardWrittenFile(orgId, id);
            },
          ),
        });
        cache.set(url, { ...file });
        const adapter = await this._storageService.getLocalAdapterForOrg(orgId, true);
        const metadata = await sharp(await adapter.readFile(file.path)).metadata();
        cache.set(url, {
          ...file,
          width: metadata.width,
          height: metadata.height,
        });
      }
      return cache.get(url)!;
    };
    const persistLocal = async (target: {
      src?: string;
      fileId?: string;
      naturalWidth?: number;
      naturalHeight?: number;
    }) => {
      if (!target.src || templateSources.has(target.src) || !target.src.startsWith('/uploads/')) return;
      const cacheKey = `local:${target.src}`;
      let persisted = cache.get(cacheKey);
      if (!persisted) {
        const source = target.src;
        const existing = await this._fileService.getFileByPath(orgId, source);
        const adapter = existing
          ? (await this._storageService.resolveAdapterForFile(existing, orgId)).adapter
          : await this._storageService.getLocalAdapterForOrg(orgId, true);
        const bytes = await adapter.readFile(existing?.path || source);
        const metadata = await sharp(bytes).metadata();
        if (existing) {
          persisted = {
            id: existing.id,
            path: existing.path,
            width: metadata.width,
            height: metadata.height,
            owned: false,
          };
        } else {
          let created:
            | { id: string; path: string; name?: string }
            | undefined;
          await this._withJobLease(orgId, jobId, async () => {
            // KAN-1701: gate the hosted meter before the paid write.
            await this._storageService.assertWithinQuota(orgId, bytes.length);
            const path = await adapter.writeBuffer(
              bytes,
              metadata.format === 'jpeg' ? 'image/jpeg' : `image/${metadata.format || 'png'}`,
            );
            const saved = await this._saveOrDiscard(adapter, path, () =>
              this._fileService.saveGeneratedMedia(orgId, {
                name: source.split('/').pop() || 'bulk-create-image',
                path,
                type: 'image',
                fileSize: bytes.length,
                metadata: { source: DESIGN_BULK_CREATE_OPERATION, jobId },
              })
            );
            created = saved;
            return saved;
          }, (file) => this._discardWrittenFile(orgId, file.id));
          persisted = {
            id: created!.id,
            path: created!.path,
            width: metadata.width,
            height: metadata.height,
            owned: true,
          };
        }
        cache.set(cacheKey, persisted);
      }
      target.src = persisted.path;
      target.fileId = persisted.id;
      target.naturalWidth = persisted.width;
      target.naturalHeight = persisted.height;
    };
    const persist = async (element: DesignerElement) => {
      await persistLocal(element);
      if (element.src && !templateSources.has(element.src) && /^https?:\/\//i.test(element.src)) {
        const file = await importUrl(element.src);
        element.src = file.path;
        element.fileId = file.id;
        element.naturalWidth = file.width;
        element.naturalHeight = file.height;
      }
      for (const override of Object.values(element.symbolOverrides || {})) {
        await persistLocal(override);
        if (!override.src || templateSources.has(override.src) || !/^https?:\/\//i.test(override.src)) continue;
        const file = await importUrl(override.src);
        override.src = file.path;
        override.fileId = file.id;
        override.naturalWidth = file.width;
        override.naturalHeight = file.height;
      }
    };
    for (const output of doc.outputs) {
      if (!('children' in output)) continue;
      for (const element of output.children || []) await persist(element);
      for (const page of output.pages || []) {
        for (const element of page.children || []) await persist(element);
      }
    }
    for (const symbol of doc.symbols || []) {
      for (const element of symbol.children || []) await persist(element);
    }
  }

  private async _saveBuffer(
    orgId: string,
    data: { name: string; bytes: Buffer; folderId?: string; jobId: string }
  ): Promise<{ id: string; path: string }> {
    // Write through the backend the destination folder resolves to: a BYO folder
    // selection must receive the bytes, not platform storage, or the File row
    // would point at a folder whose adapter cannot read/delete it.
    const { adapter, configId } =
      await this._storageService.resolveAdapterForFolderWithConfigId(
        data.folderId ?? null,
        orgId,
        { forWrite: true }
      );
    // KAN-1701: refuse before the paid write; saveGeneratedMedia re-checks after.
    // KAN-2292: pass the destination config so an entitled BYO mount waives the
    // hosted meter; platform/root writes keep configId null and stay metered.
    await this._storageService.assertWithinQuota(orgId, data.bytes.length, configId);
    const path = await adapter.writeBuffer(data.bytes, 'image/png');
    return this._saveOrDiscard(adapter, path, () =>
      this._fileService.saveGeneratedMedia(orgId, {
        name: data.name,
        path,
        type: 'image',
        folderId: data.folderId,
        storageProviderId: configId,
        storageConfigId: configId,
        fileSize: data.bytes.length,
        metadata: { source: DESIGN_BULK_CREATE_OPERATION, jobId: data.jobId, mime: 'image/png' },
      })
    );
  }

  private async _saveDocument(
    orgId: string,
    data: { name: string; bytes: Buffer; folderId?: string; jobId: string; thumbnail?: string }
  ): Promise<{ id: string; path: string }> {
    const { adapter, configId } =
      await this._storageService.resolveAdapterForFolderWithConfigId(
        data.folderId ?? null,
        orgId,
        { forWrite: true }
      );
    // KAN-1701: same pre-write gate + delete-on-refused-save as _saveBuffer.
    await this._storageService.assertWithinQuota(orgId, data.bytes.length, configId);
    const path = await adapter.writeBuffer(data.bytes, data.name.endsWith('.csv') ? 'text/csv' : 'application/zip');
    const created = await this._saveOrDiscard(adapter, path, () =>
      this._fileService.saveGeneratedMedia(orgId, {
        name: data.name,
        path,
        type: 'document',
        folderId: data.folderId,
        storageProviderId: configId,
        storageConfigId: configId,
        fileSize: data.bytes.length,
        metadata: { source: DESIGN_BULK_CREATE_OPERATION, jobId: data.jobId, mime: data.name.endsWith('.csv') ? 'text/csv' : 'application/zip' },
      })
    );
    if (data.thumbnail) {
      try {
        await this._fileService.saveMediaInformation(orgId, {
          id: created.id,
          thumbnail: data.thumbnail,
          alt: '',
          thumbnailTimestamp: 0,
        });
      } catch (error) {
        this._logger.warn(
          `Bulk Create ${data.jobId}: editable thumbnail metadata failed: ${(error as Error)?.message}`
        );
      }
    }
    return created;
  }

  /**
   * A repeat deletion on a later recovery pass can find its row/object already
   * gone (404 / Prisma P2025). That proves the artifact is absent rather than
   * making recovery incomplete.
   */
  private _isAbsentArtifactError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const candidate = error as {
      code?: unknown;
      status?: unknown;
      getStatus?: () => unknown;
    };
    if (candidate.code === 'P2025') return true;
    if (candidate.status === 404) return true;
    return (
      typeof candidate.getStatus === 'function' &&
      candidate.getStatus() === 404
    );
  }

  /** Returns false when any required deletion failed so recovery can retry. */
  private async _deleteBulkCreateArtifacts(
    orgId: string,
    artifacts: {
      designIds: string[];
      previewFileIds: string[];
      fileIds: Iterable<string>;
      folderId?: string;
      folderOwned?: boolean;
      batchId?: string;
    }
  ): Promise<boolean> {
    let allDeleted = true;

    // Preview files first: soft-deleting a design hides its preview id from the
    // next recovery snapshot. If a preview cannot be removed, keep its design
    // (and the batch metadata) so a later pass can still discover and delete it.
    const previewIds = new Set(artifacts.previewFileIds);
    let previewsDeleted = true;
    for (const id of previewIds) {
      try {
        await this._fileService.deleteFile(orgId, id);
      } catch (error) {
        if (this._isAbsentArtifactError(error)) continue;
        previewsDeleted = false;
        allDeleted = false;
        this._logger.warn(`Bulk Create rollback could not delete file ${id}: ${(error as Error)?.message}`);
      }
    }
    const fileIds = new Set(artifacts.fileIds);
    for (const id of previewIds) fileIds.delete(id);
    for (const id of fileIds) {
      try {
        await this._fileService.deleteFile(orgId, id);
      } catch (error) {
        if (this._isAbsentArtifactError(error)) continue;
        allDeleted = false;
        this._logger.warn(`Bulk Create rollback could not delete file ${id}: ${(error as Error)?.message}`);
      }
    }
    if (previewsDeleted) {
      for (const id of artifacts.designIds) {
        try {
          await this._designService.deleteDesign(orgId, id);
        } catch (error) {
          if (this._isAbsentArtifactError(error)) continue;
          allDeleted = false;
          this._logger.warn(`Bulk Create rollback could not delete design ${id}: ${(error as Error)?.message}`);
        }
      }
    } else {
      allDeleted = false;
    }
    // Keep the folder and batch metadata while any artifact remains so the next
    // recovery pass still has a snapshot to retry from.
    if (allDeleted) {
      if (artifacts.folderOwned && artifacts.folderId) {
        try {
          await this._fileService.deleteFolder(orgId, artifacts.folderId);
        } catch (error) {
          if (!this._isAbsentArtifactError(error)) {
            allDeleted = false;
            this._logger.warn(`Bulk Create rollback could not delete batch folder: ${(error as Error)?.message}`);
          }
        }
      }
    }
    if (allDeleted && artifacts.batchId) {
      try {
        await this._designService.deleteBatch(orgId, artifacts.batchId);
      } catch (error) {
        if (!this._isAbsentArtifactError(error)) {
          allDeleted = false;
          this._logger.warn(`Bulk Create rollback could not delete batch metadata: ${(error as Error)?.message}`);
        }
      }
    }
    return allDeleted;
  }

  private async _rollbackBulkCreate(
    orgId: string,
    payload: DesignBulkCreatePayload | undefined,
    designIds: string[],
    previewFileIds: string[],
    generatedFileIds: Set<string>,
    remoteImageCache: Map<string, PersistedBulkImage>,
  ): Promise<void> {
    if (!payload) return;
    await this._deleteBulkCreateArtifacts(orgId, {
      designIds,
      previewFileIds,
      fileIds: [
        ...generatedFileIds,
        ...[...remoteImageCache.values()]
          .filter((file) => file.owned !== false)
          .map((file) => file.id),
      ],
      folderId: payload.folderId,
      folderOwned: payload.folderOwned,
      batchId: payload.batchId,
    });
  }

  // The payload expired before any runner read it, so no designs/files were
  // generated: only the batch metadata and the folder enqueue auto-created are
  // left to remove. Each step is best-effort and must not mask the terminal
  // failure.
  private async _cleanupExpiredBulkCreate(
    orgId: string,
    jobId: string,
    inputJson?: string | null,
  ): Promise<void> {
    const cleanup = parseCleanupManifest(inputJson);
    if (cleanup?.folderOwned && cleanup.folderId) {
      try {
        await this._fileService.deleteFolder(orgId, cleanup.folderId);
      } catch (error) {
        this._logger.warn(
          `Bulk Create ${jobId}: expired batch folder cleanup failed: ${(error as Error)?.message}`
        );
      }
    }
    try {
      const batch = await this._designService.getBatchByJobId(orgId, jobId);
      if (batch) await this._designService.deleteBatch(orgId, batch.id);
    } catch (error) {
      this._logger.warn(
        `Bulk Create ${jobId}: expired batch metadata cleanup failed: ${(error as Error)?.message}`
      );
    }
  }

  async processBulkCreate(jobId: string): Promise<void> {
    const job = await this._aiSettings.getMediaJobByIdUnscoped(jobId);
    if (!job || job.operation !== DESIGN_BULK_CREATE_OPERATION || job.status !== 'pending') return;
    const orgId = job.organizationId;
    const raw = await ioRedis.get(payloadKey(jobId));
    if (!raw) {
      // The row may have moved off `pending` after the read above: a slow runner
      // that read the payload before the TTL expired can be mid-batch, and the job
      // may already have completed. Claim the genuine expiry failure conditionally
      // so a late dispatch cannot overwrite that outcome. Only the dispatch that
      // wins the pending→failed claim may fail the job and roll back what enqueue
      // pre-created.
      const expired = await this._aiSettings.claimMediaJobStatus(
        orgId,
        jobId,
        ['pending'],
        'failed',
        { error: 'Bulk Create payload expired — please start the batch again' }
      );
      if (expired !== 1) {
        this._logger.log(
          `Bulk Create ${jobId} was already claimed by another path; keeping its recorded outcome`
        );
        return;
      }
      await this._cleanupExpiredBulkCreate(orgId, jobId, job.inputJson);
      await this._aiSettings.updateMediaJob(orgId, jobId, {
        // The manifest was only for this rollback; do not leave it looking like
        // row results on the failed job.
        inputJson: null,
      });
      // The dialog's poll may already be gone (closed, network drop); the
      // initiator must still learn the batch did not run.
      await this.notifyBulkCreateFailed(job, 'The batch payload expired before the job ran.');
      return;
    }
    const claimed = (await ioRedis.set(claimKey(jobId), '1', 'EX', PAYLOAD_TTL_SECONDS, 'NX')) !== null;
    if (!claimed) return;
    // §3.1: claim `pending → processing` atomically. A re-dispatch, sweep or export
    // path that already moved the row out of `pending` owns the outcome; this runner
    // must not overwrite it with a fresh `processing` write.
    const started = await this._aiSettings.claimMediaJobStatus(
      orgId,
      jobId,
      ['pending'],
      'processing'
    );
    if (started !== 1) {
      await ioRedis.del(claimKey(jobId)).catch(() => undefined);
      return;
    }

    const results: DesignBulkCreateRowResult[] = [];
    const remoteImageCache = new Map<string, PersistedBulkImage>();
    const designIds: string[] = [];
    const previewFileIds: string[] = [];
    const generatedFileIds = new Set<string>();
    let payload: DesignBulkCreatePayload | undefined;
    let ownsOutcome = false;
    try {
      payload = JSON.parse(raw) as DesignBulkCreatePayload;
      const designExport = this._designExport;
      const rows = payload.rows.slice(0, MAX_BULK_ROWS);
      const templateSources = this._templateSources(payload.doc);
      const bundleCache = createDesignExportBundleCache();
      const zipEntries: BulkZipEntry[] = [];
      let zipBytes = 0;
      let pngBytes = 0;
      const addZipBytes = (size: number, png = false) => {
        zipBytes += size;
        if (zipBytes > MAX_BULK_CREATE_OUTPUT_BYTES) {
          throw new Error('Bulk Create output exceeds the 1 GB batch limit.');
        }
        if (png) pngBytes += size;
        if (pngBytes > MAX_BULK_CREATE_PNG_BYTES) {
          throw new Error('Bulk Create PNG output exceeds the 128 MB batch limit.');
        }
      };
      let succeeded = 0;
      const rowCount = Math.min(rows.length, MAX_BULK_ROWS);
      for (let index = 0; index < rowCount; index++) {
        // Re-check before starting each row: a sweep claim between rows must
        // stop the runner before it creates more designs or artifacts.
        if (!(await this._touchProcessing(orgId, jobId))) {
          throw new BulkCreateCancelledError();
        }
        const result: DesignBulkCreateRowResult = { row: index + 1, fileIds: [] };
        try {
          const doc = applyBulkRow(payload.doc, rows[index]);
          await this._persistRemoteImages(orgId, jobId, doc, remoteImageCache, templateSources);
          const name = `${payload.nameBase} ${index + 1}`;
          const design = await this._withJobLease(orgId, jobId, () =>
            this._designService.createDesign(orgId, payload!.userId, {
              name,
              doc,
              batchId: payload!.batchId,
            }),
            (created) => this._discardWrittenDesign(orgId, created),
          );
          designIds.push(design.id);
          if (design.previewFileId) previewFileIds.push(design.previewFileId);
          result.designId = design.id;
          let firstPreviewPath: string | undefined;
          const previews: DesignExportPreviewEntry[] = [];
          const outputCount = Math.min(doc.outputs.length, MAX_OUTPUTS);
          for (let outputIndex = 0; outputIndex < outputCount; outputIndex++) {
            const output = doc.outputs[outputIndex];
            if (!('children' in output)) continue;
            const pages = Math.min(pageCount(output), MAX_PAGES_PER_OUTPUT);
            for (let page = 0; page < pages; page++) {
              const bytes = await this._renderService.renderPage(doc, outputIndex, { orgId }, page);
              previews.push(await designExportPreviewFromPng(outputIndex, page, bytes));
              const filename = `row-${String(index + 1).padStart(3, '0')}-output-${outputIndex + 1}-page-${page + 1}.png`;
              addZipBytes(bytes.length, true);
              const file = await this._withJobLease(orgId, jobId, () =>
                this._saveBuffer(orgId, {
                  name: `${payload!.nameBase} ${filename}`,
                  bytes,
                  folderId: payload!.folderId,
                  jobId,
                }),
                (created) => this._discardWrittenFile(orgId, created.id),
              );
              generatedFileIds.add(file.id);
              result.fileIds.push(file.id);
              firstPreviewPath ||= file.path;
              zipEntries.push({
                name: filename,
                size: bytes.length,
                source: 'stored',
                path: file.path,
                compress: false,
              });
            }
          }
          const bundle = await designExport.buildBundleForDoc(
            orgId,
            jobId,
            name,
            doc,
            firstPreviewPath || null,
            bundleCache,
            previews,
          );
          addZipBytes(bundle.bytes.length);
          const editableFile = await this._withJobLease(orgId, jobId, () =>
            this._saveDocument(orgId, {
              name: `${name}.pdesign`,
              bytes: bundle.bytes,
              folderId: payload!.folderId,
              jobId,
              thumbnail: firstPreviewPath,
            }),
            (created) => this._discardWrittenFile(orgId, created.id),
          );
          generatedFileIds.add(editableFile.id);
          result.editableFileId = editableFile.id;
          zipEntries.push({
            name: `editable/row-${String(index + 1).padStart(3, '0')}.pdesign`,
            size: bundle.bytes.length,
            source: 'stored',
            path: editableFile.path,
            compress: false,
          });
          succeeded++;
        } catch (error) {
          if (error instanceof BulkCreateCancelledError) throw error;
          result.error = errorDetail(error, 'Row failed').slice(0, 500);
          this._logger.warn(`Bulk Create ${jobId}: row ${index + 1} failed: ${result.error}`);
          results.push(result);
          throw new Error(`Row ${index + 1}: ${result.error}`);
        }
        results.push(result);
        if (!(await this._writeProgress(orgId, jobId, index + 1, rows.length))) {
          throw new BulkCreateCancelledError();
        }
      }

      if (!succeeded) throw new Error(results[0]?.error || 'Every Bulk Create row failed.');
      const templateBundle = await designExport.buildBundleForDoc(
        orgId,
        jobId,
        `${payload.nameBase} template`,
        payload.doc,
        null,
        bundleCache,
      );
      addZipBytes(templateBundle.bytes.length);
      const templateFile = await this._withJobLease(orgId, jobId, () =>
        this._saveDocument(orgId, {
          name: `${payload!.nameBase} source template.pdesign`,
          bytes: templateBundle.bytes,
          folderId: payload!.folderId,
          jobId,
        }),
        (created) => this._discardWrittenFile(orgId, created.id),
      );
      generatedFileIds.add(templateFile.id);
      zipEntries.push({
        name: 'source/template.pdesign',
        size: templateBundle.bytes.length,
        source: 'stored',
        path: templateFile.path,
        compress: false,
      });

      const headers = [...new Set(rows.flatMap((row) => Object.keys(row)))];
      const quoteCsv = (value: string) => `"${value.replaceAll('"', '""')}"`;
      const sourceCsv = [
        headers.map(quoteCsv).join(','),
        ...rows.map((row) => headers.map((header) => quoteCsv(row[header] ?? '')).join(',')),
      ].join('\r\n');
      const sourceBytes = Buffer.from(sourceCsv, 'utf8');
      addZipBytes(sourceBytes.length);
      const sourceFile = await this._withJobLease(orgId, jobId, () =>
        this._saveDocument(orgId, {
          name: `${payload!.nameBase} source data.csv`,
          bytes: sourceBytes,
          folderId: payload!.folderId,
          jobId,
        }),
        (created) => this._discardWrittenFile(orgId, created.id),
      );
      generatedFileIds.add(sourceFile.id);
      zipEntries.push({
        name: 'source/data.csv',
        size: sourceBytes.length,
        source: 'stored',
        path: sourceFile.path,
        compress: true,
      });

      const resultData = strToU8(JSON.stringify(results, null, 2));
      addZipBytes(resultData.byteLength);
      // The batch archive belongs in the same backend as its source files: a
      // BYO folder must receive the ZIP too, not platform storage.
      const { adapter, configId } =
        await this._storageService.resolveAdapterForFolderWithConfigId(
          payload.folderId ?? null,
          orgId,
          { forWrite: true }
        );
      const temporaryDirectory = await mkdtemp(join(tmpdir(), 'postmill-bulk-create-'));
      let artifactPath = '';
      let zipSize = 0;
      let artifactFile: { id: string; path: string } | undefined;
      try {
        const zipPath = join(temporaryDirectory, 'batch.zip');
        zipSize = await zipBulkEntriesToFile([
          {
            name: 'results.json',
            size: resultData.byteLength,
            source: 'inline',
            data: resultData,
            compress: true,
          },
          ...zipEntries,
        ], zipPath, (path) => adapter.readFileStream(path));
        await this._withJobLease(orgId, jobId, async () => {
          // KAN-1701: gate the hosted meter before the paid batch write.
          // KAN-2292: the destination config waives the meter for an entitled BYO folder.
          await this._storageService.assertWithinQuota(orgId, zipSize, configId);
          artifactPath = await adapter.writeFileStream(zipPath, 'application/zip');
          const saved = await this._saveOrDiscard(adapter, artifactPath, () =>
            this._fileService.saveGeneratedMedia(orgId, {
              name: `${payload!.nameBase}.zip`,
              path: artifactPath,
              type: 'document',
              folderId: payload!.folderId,
              storageProviderId: configId,
              storageConfigId: configId,
              fileSize: zipSize,
              metadata: { source: DESIGN_BULK_CREATE_OPERATION, jobId, mime: 'application/zip' },
            })
          );
          artifactFile = saved;
          return saved;
        }, (created) => this._discardWrittenFile(orgId, created.id));
      } finally {
        await rm(temporaryDirectory, { recursive: true, force: true });
      }
      generatedFileIds.add(artifactFile!.id);
      // §3.1: claim the terminal transition in the SAME write that records the
      // outcome. The row may have been failed by the stuck-export sweep (Bulk Create
      // shares its provider) after our last heartbeat; a sweep-declared-dead job must
      // stay dead, not be flipped back to `completed` with a live artifact. The
      // conditional claim also means no poller ever sees `completed` without its ZIP.
      // Losing the claim throws, so the catch below rolls the artifact back.
      const finishing = await this._aiSettings.claimMediaJobStatus(
        orgId,
        jobId,
        ['processing'],
        'completed',
        {
          artifactUrl: artifactPath,
          inputJson: JSON.stringify(results),
          error: null,
        }
      );
      if (finishing !== 1) {
        // A sweep already owns the failed outcome and its rollback/notice.
        return;
      }
      ownsOutcome = true;
      // The dialog only polls while it is open. Persist a notice for the
      // initiator so a batch that finishes after the dialog (or tab) is closed
      // still points at the finished artifacts.
      await this.notifyBulkCreateCompleted(job, payload, designIds.length, {
        artifactUrl: artifactPath,
        zipFileId: artifactFile!.id,
      });
    } catch (error) {
      for (const result of results) {
        delete result.designId;
        delete result.editableFileId;
        result.fileIds = [];
      }
      const message = ((error as Error)?.message || 'Bulk Create failed').slice(0, 1000);
      if (!(error instanceof BulkCreateCancelledError)) {
        this._logger.warn(`Bulk Create ${jobId} failed: ${message}`);
      }
      let owned = false;
      try {
        owned = (await this._aiSettings.claimMediaJobStatus(
          orgId,
          jobId,
          ['processing'],
          'failed',
          {
            error: message,
            ...(results.length ? { inputJson: JSON.stringify(results) } : {}),
          }
        )) === 1;
      } catch (claimErr) {
        this._logger.warn(
          `Bulk Create ${jobId}: could not record failure: ${(claimErr as Error)?.message}`
        );
      }
      // A lost transition means the sweep already owns failed and its rollback
      // + failure notice; never overwrite its error or send a duplicate notice.
      if (!owned) return;
      ownsOutcome = true;
      await this._rollbackBulkCreate(
        orgId,
        payload,
        designIds,
        previewFileIds,
        generatedFileIds,
        remoteImageCache,
      );
      await this.notifyBulkCreateFailed(job, message, payload?.userId);
    } finally {
      if (ownsOutcome) {
        await Promise.all([
          ioRedis.del(payloadKey(jobId)),
          ioRedis.del(claimKey(jobId)),
        ]);
      }
    }
  }

  private async notifyBulkCreateCompleted(
    job: { id: string; organizationId: string; userId?: string | null },
    payload: DesignBulkCreatePayload,
    created: number,
    zip: { artifactUrl: string; zipFileId: string },
  ): Promise<void> {
    const userId = payload.userId ?? job.userId ?? undefined;
    if (!userId) return;
    // Files addresses a folder by its name path; the view does not consume a
    // `?folderId=` query. Resolve the canonical link here so the notice opens
    // the finished batch instead of the All Files root.
    const folderLink = payload.folderId
      ? await this._filesFolderLink(job.organizationId, payload.folderId)
      : null;
    const link = folderLink
      ?? (payload.batchId
        ? `/media/designer?batchId=${encodeURIComponent(payload.batchId)}`
        : '/files');
    const destination = folderLink
      ? 'the batch folder in Files'
      : payload.batchId
        ? 'the Designer batch'
        : 'Files';
    await this._notifyBulkCreate({
      orgId: job.organizationId,
      userId,
      jobId: job.id,
      title: 'Bulk Create finished',
      message: `Bulk Create "${payload.nameBase}" finished: ${created} design${created === 1 ? '' : 's'} and the batch ZIP are ready in ${destination}.`,
      link,
      metadata: {
        exportOutcome: 'completed',
        designCount: created,
        batchId: payload.batchId,
        folderId: payload.folderId,
        artifactUrl: zip.artifactUrl,
        zipFileId: zip.zipFileId,
      },
    });
  }

  /** Announce a failed batch. Best-effort; never changes the job outcome. */
  async notifyBulkCreateFailed(
    job: { id: string; organizationId: string; userId?: string | null },
    error: string,
    userId?: string
  ): Promise<void> {
    await this._notifyBulkCreate({
      orgId: job.organizationId,
      userId: userId ?? job.userId ?? undefined,
      jobId: job.id,
      title: 'Bulk Create failed',
      message: `The Bulk Create batch could not be completed: ${redactSecrets(error)}`,
      metadata: { exportOutcome: 'failed' },
    });
  }

  private async _notifyBulkCreate(params: {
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
        // Only the member who started the batch, not the whole org.
        targetUserIds: [params.userId],
        inAppTargetUserId: params.userId,
        channels: { email: false, push: false, inApp: true, comms: false },
      });
    } catch (err) {
      this._logger.warn(
        `Bulk Create ${params.jobId}: notification failed: ${(err as Error)?.message}`
      );
    }
  }

  private async _recoverFailedBulkCreate(
    job: {
      id: string;
      organizationId: string;
      userId?: string | null;
      folderId?: string | null;
      inputJson?: string | null;
    },
    error: string,
    waitMs: number,
  ): Promise<boolean> {
    const orgId = job.organizationId;
    let payload: DesignBulkCreatePayload | undefined;
    try {
      const raw = await ioRedis.get(payloadKey(job.id));
      if (raw) payload = JSON.parse(raw) as DesignBulkCreatePayload;
    } catch (err) {
      this._logger.warn(
        `Bulk Create ${job.id}: could not read the batch payload: ${(err as Error)?.message}`
      );
    }

    // Bounded so one hung artifact write cannot freeze the global media-jobs
    // sweep. A failed job's runner stops renewing its lease on the next tick
    // (and discards any late write), so the lease frees within TTL; if it still
    // does not, the caller queues cleanup for a later sweep pass.
    const lease = await this._acquireLease(job.id, waitMs);
    if (!lease) return false;
    try {
      const designIds: string[] = [];
      const previewFileIds: string[] = [];
      const jobFileIds = new Set<string>();
      let batchId = payload?.batchId;
      try {
        const batch = await this._designService.getBatchByJobId(orgId, job.id);
        batchId ||= batch?.id;
        if (batchId) {
          const full = await this._designService.getBatch(orgId, batchId);
          for (const summary of full?.designs ?? []) {
            designIds.push(summary.id);
            const design = await this._designService.getDesign(orgId, summary.id);
            if (design?.previewFileId) previewFileIds.push(design.previewFileId);
          }
        }
      } catch (err) {
        // A partial snapshot cannot prove the rollback is complete. Leave the
        // batch, its artifacts, Redis state, and failure notice untouched so a
        // later sweep pass can retry once the read recovers.
        this._logger.warn(
          `Bulk Create ${job.id}: could not load the batch snapshot for rollback: ${(err as Error)?.message}`
        );
        return false;
      }

      try {
        if (typeof this._fileService.getFilesByJobId === 'function') {
          const files = await this._fileService.getFilesByJobId(orgId, job.id);
          for (const file of files) jobFileIds.add(file.id);
        }
      } catch (err) {
        this._logger.warn(
          `Bulk Create ${job.id}: could not load generated files for rollback: ${(err as Error)?.message}`
        );
        return false;
      }

      const cleanup = parseCleanupManifest(job.inputJson);
      const folderId = payload?.folderId ?? cleanup?.folderId ?? job.folderId ?? undefined;
      const folderOwned = payload
        ? payload.folderOwned === true
        : cleanup
          ? cleanup.folderOwned === true
          : Boolean(job.folderId);
      const deleted = await this._deleteBulkCreateArtifacts(orgId, {
        designIds,
        previewFileIds,
        fileIds: jobFileIds,
        folderId,
        folderOwned,
        batchId,
      });
      if (!deleted) {
        // Leave the Redis state, batch metadata, and cleanup marker intact so
        // the next sweep pass retries the remaining deletions before notifying.
        this._logger.warn(
          `Bulk Create ${job.id}: rollback incomplete; keeping batch state for a later sweep pass`
        );
        return false;
      }
      await this.notifyBulkCreateFailed(job, error, payload?.userId);
      try {
        await Promise.all([
          ioRedis.del(payloadKey(job.id)),
          ioRedis.del(claimKey(job.id)),
          ioRedis.del(progressKey(job.id)),
        ]);
      } catch (err) {
        this._logger.warn(
          `Bulk Create ${job.id}: could not clear batch Redis state: ${(err as Error)?.message}`
        );
      }
    } finally {
      await this._releaseLease(lease);
    }
    return true;
  }

  private async _rememberPendingSweepCleanup(
    job: { id: string; organizationId: string },
    error: string,
  ): Promise<void> {
    try {
      const maybeSadd = (
        ioRedis as unknown as { sadd?: (key: string, member: string) => Promise<unknown> }
      ).sadd;
      if (typeof maybeSadd === 'function') {
        await maybeSadd.call(
          ioRedis,
          PENDING_SWEEP_CLEANUP_KEY,
          JSON.stringify({
            jobId: job.id,
            organizationId: job.organizationId,
            error: error.slice(0, 1000),
          }),
        );
      }
    } catch (err) {
      this._logger.warn(
        `Bulk Create ${job.id}: could not queue stuck-job cleanup retry: ${(err as Error)?.message}`
      );
    }
  }

  private async _forgetPendingSweepCleanup(member: string): Promise<void> {
    try {
      const maybeSrem = (
        ioRedis as unknown as { srem?: (key: string, member: string) => Promise<unknown> }
      ).srem;
      if (typeof maybeSrem === 'function') {
        await maybeSrem.call(ioRedis, PENDING_SWEEP_CLEANUP_KEY, member);
      }
    } catch (err) {
      this._logger.warn(
        `Bulk Create: could not clear queued cleanup retry: ${(err as Error)?.message}`
      );
    }
  }

  /**
   * Retry sweep-closed Bulk Create rollbacks whose lease was still held when the
   * bounded sweep wait expired. Each entry is removed only after its rollback
   * and single failure notice complete, so a later sweep pass finishes recovery
   * instead of abandoning artifacts or blocking the media-job queue.
   */
  async resumeStuckBulkCreateCleanups(): Promise<number> {
    let members: string[] = [];
    try {
      const maybeSmembers = (
        ioRedis as unknown as { smembers?: (key: string) => Promise<string[]> }
      ).smembers;
      if (typeof maybeSmembers !== 'function') return 0;
      members = (await maybeSmembers.call(ioRedis, PENDING_SWEEP_CLEANUP_KEY)) ?? [];
    } catch (err) {
      this._logger.warn(
        `Bulk Create: could not read queued cleanup retries: ${(err as Error)?.message}`
      );
      return 0;
    }
    let cleaned = 0;
    for (const member of members) {
      let entry: { jobId?: string; organizationId?: string; error?: string };
      try {
        entry = JSON.parse(member) as typeof entry;
      } catch {
        await this._forgetPendingSweepCleanup(member);
        continue;
      }
      if (!entry?.jobId || !entry?.organizationId) {
        await this._forgetPendingSweepCleanup(member);
        continue;
      }
      try {
        const job = await this._aiSettings.getMediaJobById(entry.organizationId, entry.jobId);
        if (
          !job ||
          job.status !== 'failed' ||
          job.operation !== DESIGN_BULK_CREATE_OPERATION
        ) {
          await this._forgetPendingSweepCleanup(member);
          continue;
        }
        const recovered = await this._recoverFailedBulkCreate(
          job,
          entry.error || job.error || 'Bulk Create recovery failed',
          0,
        );
        if (recovered) {
          await this._forgetPendingSweepCleanup(member);
          cleaned++;
        }
      } catch (err) {
        this._logger.warn(
          `Bulk Create ${entry.jobId}: queued cleanup retry failed: ${(err as Error)?.message}`
        );
      }
    }
    return cleaned;
  }

  /**
   * Recovery for a Bulk Create runner that died before its own catch ran. The
   * media-jobs sweep calls this once the export budget is spent: claim the job
   * processing -> failed atomically, wait a bounded window for any in-flight
   * artifact lease, roll back every persisted batch artifact (designs, previews,
   * generated or imported job files, owned folder, batch row), clear batch
   * Redis state, and notify the initiator. A lost claim leaves the
   * completed/failed outcome and its notice untouched. If the lease is still
   * held past the bounded wait, cleanup is queued for a later sweep pass rather
   * than blocking media-job recovery or abandoning the rollback.
   */
  async failStuckBulkCreate(
    job: {
      id: string;
      organizationId: string;
      userId?: string | null;
      folderId?: string | null;
      inputJson?: string | null;
    },
    error: string,
  ): Promise<boolean> {
    const orgId = job.organizationId;
    const claimed = await this._aiSettings.claimMediaJobStatus(
      orgId,
      job.id,
      ['processing'],
      'failed',
      { error: error.slice(0, 1000) },
    );
    if (!claimed) return false;

    let recovered = false;
    try {
      recovered = await this._recoverFailedBulkCreate(
        job,
        error,
        SWEEP_LEASE_WAIT_MS,
      );
    } catch (err) {
      this._logger.warn(
        `Bulk Create ${job.id}: swept rollback failed: ${(err as Error)?.message}`
      );
    }
    if (!recovered) {
      await this._rememberPendingSweepCleanup(job, error);
      this._logger.warn(
        `Bulk Create ${job.id}: rollback incomplete after ${SWEEP_LEASE_WAIT_MS}ms; queued cleanup for the next sweep`
      );
    }
    return true;
  }

  /**
   * Canonical `/files/<folder>/<subfolder>` link for a folder id. The Files view
   * resolves a folder only from the name path in the URL, so a `?folderId=`
   * query would silently open the root. Returns null (caller falls back) when
   * the folder is gone, unreadable or part of an implausibly deep chain, so a
   * stale deep link can never make notification delivery fail.
   */
  private async _filesFolderLink(orgId: string, folderId: string): Promise<string | null> {
    try {
      const segments: string[] = [];
      let current: string | null = folderId;
      for (let depth = 0; current; depth++) {
        if (depth >= 32) return null;
        const folder = await this._fileService.getFolder(orgId, current);
        if (!folder?.name) return null;
        segments.unshift(folder.name);
        current = folder.parentId ?? null;
      }
      return segments.length
        ? `/files/${segments.map((segment) => encodeURIComponent(segment)).join('/')}`
        : null;
    } catch {
      return null;
    }
  }
}
