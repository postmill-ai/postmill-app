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
        // Only an enqueue-created folder is stamped on the job row. The
        // payload can expire before the sweep runs, so the row is the durable
        // ownership record the missing-payload recovery path relies on; a
        // caller-selected folder is never persisted here and stays untouched.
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
      await ioRedis.del(payloadKey(job.id));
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
   */
  private async _withJobLease<T>(
    orgId: string,
    jobId: string,
    write: () => Promise<T>,
  ): Promise<T> {
    const lease = await this._acquireLease(jobId);
    if (!lease) throw new BulkCreateCancelledError();
    try {
      if (!(await this._touchProcessing(orgId, jobId))) {
        throw new BulkCreateCancelledError();
      }
      return await write();
    } finally {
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
      // A transient progress failure must not stop the batch itself.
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
          writeGuard: (write) => this._withJobLease(orgId, jobId, write),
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
          ? await this._storageService.resolveAdapterForFolder(existing.folderId, orgId)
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
          let created: { id: string; path: string } | undefined;
          await this._withJobLease(orgId, jobId, async () => {
            // KAN-1701: gate the hosted meter before the paid write.
            await this._storageService.assertWithinQuota(orgId, bytes.length);
            const path = await adapter.writeBuffer(
              bytes,
              metadata.format === 'jpeg' ? 'image/jpeg' : `image/${metadata.format || 'png'}`,
            );
            created = await this._saveOrDiscard(adapter, path, () =>
              this._fileService.saveGeneratedMedia(orgId, {
                name: source.split('/').pop() || 'bulk-create-image',
                path,
                type: 'image',
                fileSize: bytes.length,
                metadata: { source: DESIGN_BULK_CREATE_OPERATION, jobId },
              })
            );
          });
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
    const adapter = await this._storageService.getLocalAdapterForOrg(orgId, true);
    // KAN-1701: refuse before the paid write; saveGeneratedMedia re-checks after.
    await this._storageService.assertWithinQuota(orgId, data.bytes.length);
    const path = await adapter.writeBuffer(data.bytes, 'image/png');
    return this._saveOrDiscard(adapter, path, () =>
      this._fileService.saveGeneratedMedia(orgId, {
        name: data.name,
        path,
        type: 'image',
        folderId: data.folderId,
        fileSize: data.bytes.length,
        metadata: { source: DESIGN_BULK_CREATE_OPERATION, jobId: data.jobId, mime: 'image/png' },
      })
    );
  }

  private async _saveDocument(
    orgId: string,
    data: { name: string; bytes: Buffer; folderId?: string; jobId: string; thumbnail?: string }
  ): Promise<{ id: string; path: string }> {
    const adapter = await this._storageService.getLocalAdapterForOrg(orgId, true);
    // KAN-1701: same pre-write gate + delete-on-refused-save as _saveBuffer.
    await this._storageService.assertWithinQuota(orgId, data.bytes.length);
    const path = await adapter.writeBuffer(data.bytes, data.name.endsWith('.csv') ? 'text/csv' : 'application/zip');
    const created = await this._saveOrDiscard(adapter, path, () =>
      this._fileService.saveGeneratedMedia(orgId, {
        name: data.name,
        path,
        type: 'document',
        folderId: data.folderId,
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
  ): Promise<void> {
    for (const id of artifacts.designIds) {
      try {
        await this._designService.deleteDesign(orgId, id);
      } catch (error) {
        this._logger.warn(`Bulk Create rollback could not delete design ${id}: ${(error as Error)?.message}`);
      }
    }
    const fileIds = new Set([...artifacts.fileIds, ...artifacts.previewFileIds]);
    for (const id of fileIds) {
      try {
        await this._fileService.deleteFile(orgId, id);
      } catch (error) {
        this._logger.warn(`Bulk Create rollback could not delete file ${id}: ${(error as Error)?.message}`);
      }
    }
    if (artifacts.folderOwned && artifacts.folderId) {
      try {
        await this._fileService.deleteFolder(orgId, artifacts.folderId);
      } catch (error) {
        this._logger.warn(`Bulk Create rollback could not delete batch folder: ${(error as Error)?.message}`);
      }
    }
    if (artifacts.batchId) {
      try {
        await this._designService.deleteBatch(orgId, artifacts.batchId);
      } catch (error) {
        this._logger.warn(`Bulk Create rollback could not delete batch metadata: ${(error as Error)?.message}`);
      }
    }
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

  /**
   * Recovery for a Bulk Create runner that died before its own catch could
   * roll back. The media-jobs sweep calls this after the export budget: claim
   * processing → failed atomically, wait for any in-flight runner artifact
   * mutation to release the lease, remove every persisted batch artifact
   * (designs, previews, generated/imported files, owned folder, batch row),
   * and send the initiator a persistent failure notice. A lost claim leaves
   * the row untouched and sends no notice.
   */
  async failStuckBulkCreate(
    job: {
      id: string;
      organizationId: string;
      userId?: string | null;
      folderId?: string | null;
    },
    error: string,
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

    const claimed = await this._aiSettings.claimMediaJobStatus(
      orgId,
      job.id,
      ['processing'],
      'failed',
      { error: error.slice(0, 1000) },
    );
    if (!claimed) return false;

    const lease = await this._acquireLease(job.id, SWEEP_LEASE_WAIT_MS);
    if (!lease) {
      this._logger.warn(
        `Bulk Create ${job.id}: could not acquire the rollback lease; leaving artifacts for inspection`
      );
      return true;
    }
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
            try {
              const design = await this._designService.getDesign(orgId, summary.id);
              if (design?.previewFileId) previewFileIds.push(design.previewFileId);
            } catch (err) {
              this._logger.warn(
                `Bulk Create ${job.id}: could not read design ${summary.id} for rollback: ${(err as Error)?.message}`
              );
            }
          }
        }
      } catch (err) {
        this._logger.warn(
          `Bulk Create ${job.id}: could not load the batch for rollback: ${(err as Error)?.message}`
        );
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
      }

      const folderId = payload?.folderId ?? job.folderId ?? undefined;
      // The job row only stores enqueue-created folders. When the Redis payload
      // expired, a persisted job.folderId means this batch owns that folder; a
      // caller-selected folder was never persisted and stays untouched.
      const folderOwned = payload ? payload.folderOwned === true : Boolean(job.folderId);
      await this._deleteBulkCreateArtifacts(orgId, {
        designIds,
        previewFileIds,
        fileIds: jobFileIds,
        folderId,
        folderOwned,
        batchId,
      });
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

  async processBulkCreate(jobId: string): Promise<void> {
    const job = await this._aiSettings.getMediaJobByIdUnscoped(jobId);
    if (!job || job.operation !== DESIGN_BULK_CREATE_OPERATION || job.status !== 'pending') return;
    const orgId = job.organizationId;
    const raw = await ioRedis.get(payloadKey(jobId));
    if (!raw) {
      const error = 'Bulk Create payload expired — please start the batch again';
      const claimed = await this._aiSettings.claimMediaJobStatus(
        orgId,
        jobId,
        ['pending'],
        'failed',
        { error },
      );
      if (!claimed) return;
      // The dialog's poll may already be gone (closed, network drop); the
      // initiator must still learn the batch did not run.
      await this.notifyBulkCreateFailed(job, 'The batch payload expired before the job ran.');
      return;
    }
    const claimed = (await ioRedis.set(claimKey(jobId), '1', 'EX', PAYLOAD_TTL_SECONDS, 'NX')) !== null;
    if (!claimed) return;
    const started = await this._aiSettings.claimMediaJobStatus(
      orgId,
      jobId,
      ['pending'],
      'processing',
    );
    if (!started) {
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
      const adapter = await this._storageService.getLocalAdapterForOrg(orgId, true);
      const temporaryDirectory = await mkdtemp(join(tmpdir(), 'postmill-bulk-create-'));
      let artifactPath = '';
      let artifactFile: { id: string; path: string } | undefined;
      let zipSize = 0;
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
          await this._storageService.assertWithinQuota(orgId, zipSize);
          artifactPath = await adapter.writeFileStream(zipPath, 'application/zip');
          artifactFile = await this._saveOrDiscard(adapter, artifactPath, () =>
            this._fileService.saveGeneratedMedia(orgId, {
              name: `${payload!.nameBase}.zip`,
              path: artifactPath,
              type: 'document',
              folderId: payload!.folderId,
              fileSize: zipSize,
              metadata: { source: DESIGN_BULK_CREATE_OPERATION, jobId, mime: 'application/zip' },
            }),
          );
        });
      } finally {
        await rm(temporaryDirectory, { recursive: true, force: true });
      }
      generatedFileIds.add(artifactFile!.id);
      const completed = await this._aiSettings.claimMediaJobStatus(
        orgId,
        jobId,
        ['processing'],
        'completed',
        {
          artifactUrl: artifactPath,
          inputJson: JSON.stringify(results),
          error: null,
        },
      );
      if (!completed) return;
      ownsOutcome = true;
      await this.notifyBulkCreateCompleted(job, payload.userId, designIds.length);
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
          },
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
    userId: string | undefined,
    created: number
  ): Promise<void> {
    await this._notifyBulkCreate({
      orgId: job.organizationId,
      userId: userId ?? job.userId ?? undefined,
      jobId: job.id,
      title: 'Bulk Create finished',
      message: `${created} ${created === 1 ? 'design' : 'designs'} and the batch ZIP are ready in Files.`,
      link: '/files',
      metadata: { exportOutcome: 'completed', created },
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
      message: `The Bulk Create batch could not be completed: ${error}`,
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
        channels: { email: false, push: false, inApp: true },
      });
    } catch (err) {
      this._logger.warn(
        `Bulk Create ${params.jobId}: notification failed: ${(err as Error)?.message}`
      );
    }
  }
}
