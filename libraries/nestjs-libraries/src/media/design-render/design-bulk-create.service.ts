import { BadRequestException, Injectable, Logger } from '@nestjs/common';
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
const payloadKey = (jobId: string) => `design-bulk:payload:${jobId}`;
const claimKey = (jobId: string) => `design-bulk:claim:${jobId}`;
const progressKey = (jobId: string) => `design-bulk:progress:${jobId}`;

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
    let batchId: string | undefined;
    try {
      folderId ||= (await this._fileService.createFolder(orgId, {
        name: `${nameBase} (${job.id})`,
      })).id;
      // Persist the folder on the job row as well as the Redis payload: the
      // dead-runner sweep may run after the payload TTL, and its notice should
      // still open the batch folder rather than degrading to /files.
      await this._aiSettings.updateMediaJob(orgId, job.id, { folderId });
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
        folderOwned: !input.folderId,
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
        folderOwned: !input.folderId,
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
      if (!input.folderId && folderId) await this._fileService.deleteFolder(orgId, folderId).catch(() => undefined);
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
      const owned = await this._aiSettings.claimMediaJobStatus(
        orgId,
        jobId,
        ['processing'],
        'processing'
      );
      if (owned !== 1) return false;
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
    doc: DesignerDoc,
    cache: Map<string, PersistedBulkImage>,
    templateSources: Set<string>
  ): Promise<void> {
    const importUrl = async (url: string) => {
      if (!cache.has(url)) {
        const file = await this._aiMediaService.saveUrlToFile(orgId, url, 'bulk-create');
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
          // KAN-1701: gate the hosted meter before the paid write.
          await this._storageService.assertWithinQuota(orgId, bytes.length);
          const path = await adapter.writeBuffer(
            bytes,
            metadata.format === 'jpeg' ? 'image/jpeg' : `image/${metadata.format || 'png'}`,
          );
          const created = await this._saveOrDiscard(adapter, path, () =>
            this._fileService.saveGeneratedMedia(orgId, {
              name: source.split('/').pop() || 'bulk-create-image',
              path,
              type: 'image',
              fileSize: bytes.length,
              metadata: { source: DESIGN_BULK_CREATE_OPERATION },
            })
          );
          persisted = {
            id: created.id,
            path: created.path,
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
    await this._storageService.assertWithinQuota(orgId, data.bytes.length);
    const path = await adapter.writeBuffer(data.bytes, 'image/png');
    return this._saveOrDiscard(adapter, path, () =>
      this._fileService.saveGeneratedMedia(orgId, {
        name: data.name,
        path,
        type: 'image',
        folderId: data.folderId,
        storageProviderId: configId,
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
    await this._storageService.assertWithinQuota(orgId, data.bytes.length);
    const path = await adapter.writeBuffer(data.bytes, data.name.endsWith('.csv') ? 'text/csv' : 'application/zip');
    const created = await this._saveOrDiscard(adapter, path, () =>
      this._fileService.saveGeneratedMedia(orgId, {
        name: data.name,
        path,
        type: 'document',
        folderId: data.folderId,
        storageProviderId: configId,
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

  private async _rollbackBulkCreate(
    orgId: string,
    payload: DesignBulkCreatePayload | undefined,
    designIds: string[],
    previewFileIds: string[],
    generatedFileIds: Set<string>,
    remoteImageCache: Map<string, PersistedBulkImage>,
  ): Promise<void> {
    if (!payload) return;
    for (const id of designIds) {
      try {
        await this._designService.deleteDesign(orgId, id);
      } catch (error) {
        this._logger.warn(`Bulk Create rollback could not delete design ${id}: ${(error as Error)?.message}`);
      }
    }
    const fileIds = new Set([
      ...generatedFileIds,
      ...previewFileIds,
      ...[...remoteImageCache.values()].filter((file) => file.owned !== false).map((file) => file.id),
    ]);
    for (const id of fileIds) {
      try {
        await this._fileService.deleteFile(orgId, id);
      } catch (error) {
        this._logger.warn(`Bulk Create rollback could not delete file ${id}: ${(error as Error)?.message}`);
      }
    }
    if (payload.folderOwned) {
      try {
        await this._fileService.deleteFolder(orgId, payload.folderId);
      } catch (error) {
        this._logger.warn(`Bulk Create rollback could not delete batch folder: ${(error as Error)?.message}`);
      }
    }
    if (payload.batchId) {
      try {
        await this._designService.deleteBatch(orgId, payload.batchId);
      } catch (error) {
        this._logger.warn(`Bulk Create rollback could not delete batch metadata: ${(error as Error)?.message}`);
      }
    }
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
    if (started !== 1) return;

    const results: DesignBulkCreateRowResult[] = [];
    const remoteImageCache = new Map<string, PersistedBulkImage>();
    const designIds: string[] = [];
    const previewFileIds: string[] = [];
    const generatedFileIds = new Set<string>();
    let payload: DesignBulkCreatePayload | undefined;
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
        const result: DesignBulkCreateRowResult = { row: index + 1, fileIds: [] };
        try {
          const doc = applyBulkRow(payload.doc, rows[index]);
          await this._persistRemoteImages(orgId, doc, remoteImageCache, templateSources);
          const name = `${payload.nameBase} ${index + 1}`;
          const design = await this._designService.createDesign(orgId, payload.userId, {
            name,
            doc,
            batchId: payload.batchId,
          });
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
              const file = await this._saveBuffer(orgId, {
                name: `${payload.nameBase} ${filename}`,
                bytes,
                folderId: payload.folderId,
                jobId,
              });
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
          const editableFile = await this._saveDocument(orgId, {
            name: `${name}.pdesign`,
            bytes: bundle.bytes,
            folderId: payload.folderId,
            jobId,
            thumbnail: firstPreviewPath,
          });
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
          result.error = errorDetail(error, 'Row failed').slice(0, 500);
          this._logger.warn(`Bulk Create ${jobId}: row ${index + 1} failed: ${result.error}`);
          results.push(result);
          throw new Error(`Row ${index + 1}: ${result.error}`);
        }
        results.push(result);
        if (!(await this._writeProgress(orgId, jobId, index + 1, rows.length))) {
          throw new Error('Bulk Create was cancelled before completion');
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
      const templateFile = await this._saveDocument(orgId, {
        name: `${payload.nameBase} source template.pdesign`,
        bytes: templateBundle.bytes,
        folderId: payload.folderId,
        jobId,
      });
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
      const sourceFile = await this._saveDocument(orgId, {
        name: `${payload.nameBase} source data.csv`,
        bytes: sourceBytes,
        folderId: payload.folderId,
        jobId,
      });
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
        // KAN-1701: gate the hosted meter before the paid batch write.
        await this._storageService.assertWithinQuota(orgId, zipSize);
        artifactPath = await adapter.writeFileStream(zipPath, 'application/zip');
      } finally {
        await rm(temporaryDirectory, { recursive: true, force: true });
      }
      const artifactFile = await this._saveOrDiscard(adapter, artifactPath, () =>
        this._fileService.saveGeneratedMedia(orgId, {
          name: `${payload.nameBase}.zip`,
          path: artifactPath,
          type: 'document',
          folderId: payload.folderId,
          storageProviderId: configId,
          fileSize: zipSize,
          metadata: { source: DESIGN_BULK_CREATE_OPERATION, jobId, mime: 'application/zip' },
        })
      );
      generatedFileIds.add(artifactFile.id);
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
        throw new Error('Bulk Create was cancelled before completion');
      }
      // The dialog only polls while it is open. Persist a notice for the
      // initiator so a batch that finishes after the dialog (or tab) is closed
      // still points at the finished artifacts.
      await this.notifyBulkCreateCompleted(job, payload, designIds.length);
    } catch (error) {
      await this._rollbackBulkCreate(
        orgId,
        payload,
        designIds,
        previewFileIds,
        generatedFileIds,
        remoteImageCache,
      );
      for (const result of results) {
        delete result.designId;
        delete result.editableFileId;
        result.fileIds = [];
      }
      const message = ((error as Error)?.message || 'Bulk Create failed').slice(0, 1000);
      this._logger.warn(`Bulk Create ${jobId} failed: ${message}`);
      // Record the failure only while this runner still owns the job. A sweep that
      // already failed it keeps its own terminal outcome (and reason) instead of
      // being rewritten by a runner that merely discovered it too late.
      const failed = await this._aiSettings.claimMediaJobStatus(
        orgId,
        jobId,
        ['processing'],
        'failed',
        {
          error: message,
          inputJson: results.length ? JSON.stringify(results) : undefined,
        }
      );
      if (failed !== 1) {
        this._logger.warn(
          `Bulk Create ${jobId}: job is already terminal, keeping its recorded outcome`
        );
      } else {
        await this.notifyBulkCreateFailed(job, message, payload?.userId);
      }
    } finally {
      await Promise.all([
        ioRedis.del(payloadKey(jobId)),
        ioRedis.del(claimKey(jobId)),
      ]);
    }
  }

  private async notifyBulkCreateCompleted(
    job: { id: string; organizationId: string; userId?: string | null },
    payload: DesignBulkCreatePayload,
    created: number,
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
        inAppTargetUserId: params.userId,
        channels: { email: false, push: false, inApp: true, comms: false },
      });
    } catch (err) {
      this._logger.warn(
        `Bulk Create ${params.jobId}: notification failed: ${(err as Error)?.message}`
      );
    }
  }

  /**
   * Recovery for a Bulk Create runner that died before its own catch ran. The
   * media-jobs sweep calls this once the export budget is spent: the job row is
   * failed and the initiator gets a persistent in-app notice — the dialog's
   * status poll died with the runner, so it cannot tell them.
   *
   * A crashed runner has already written some designs and files. We surface
   * them (count + folder deep link) instead of deleting them: the sweep cannot
   * prove no live runner is still finishing a row, and deleting a user's visible
   * work is worse than leaving it labelled. Notification delivery is best-effort
   * and never changes the recorded failure.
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

    // The sweep samples a snapshot, so the runner may have completed (or a
    // second sweep may have failed it) in the meantime. Claim processing →
    // failed atomically and only tell the initiator when this call won: a job
    // that finished in the meantime keeps its completed outcome.
    const claimed = await this._aiSettings.claimMediaJobStatus(
      orgId,
      job.id,
      ['processing'],
      'failed',
    );
    if (!claimed) return false;
    await this._aiSettings.updateMediaJob(orgId, job.id, { error });

    let batchId: string | undefined;
    let batchName: string | undefined;
    let designCount = 0;
    try {
      const batch = await this._designService.getBatchByJobId(orgId, job.id);
      if (batch) {
        batchId = batch.id;
        batchName = batch.name;
        const full = await this._designService.getBatch(orgId, batch.id);
        if (full) {
          batchName = full.name || batchName;
          designCount = full.designs.length;
        }
      }
    } catch (err) {
      this._logger.warn(
        `Bulk Create ${job.id}: could not summarise partial artifacts: ${(err as Error)?.message}`
      );
    }

    const userId = payload?.userId ?? job.userId ?? undefined;
    if (!userId) return true;

    // Prefer the persisted folder: the payload can expire before the sweep
    // declares a runner dead. Only when neither the folder nor its job row is
    // known fall back to the Designer batch route, which still shows the
    // designs the crash left behind.
    const folderId = payload?.folderId ?? job.folderId ?? undefined;
    const link = folderId
      ? `/files?folderId=${encodeURIComponent(folderId)}`
      : batchId
        ? `/media/designer?batchId=${encodeURIComponent(batchId)}`
        : '/files';
    const destination = folderId
      ? 'the batch folder in Files'
      : batchId
        ? 'the Designer batch'
        : 'Files';
    const label = batchName ? `Bulk Create "${batchName}"` : 'Bulk Create';
    const artifacts =
      designCount > 0
        ? ` ${designCount} design${designCount === 1 ? '' : 's'} created before the crash, with ${
            designCount === 1 ? 'its files' : 'their files'
          }, ${designCount === 1 ? 'is' : 'are'} still in ${destination} — review or delete ${
            designCount === 1 ? 'it' : 'them'
          }.`
        : ` No completed designs were left behind in ${destination}.`;
    await this._notifyBulkCreate({
      orgId,
      userId,
      jobId: job.id,
      title: 'Bulk Create failed',
      message: `${label} stopped before it finished: ${error}.${artifacts}`,
      link,
      metadata: {
        exportOutcome: 'failed',
        partialDesigns: designCount,
      },
    });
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
