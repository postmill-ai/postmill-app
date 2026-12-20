import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { createReadStream, promises as fs } from 'fs';
import { resolve, relative, isAbsolute } from 'path';
import { tmpdir } from 'os';
import { Readable } from 'stream';
import {
  DesignGalleryOptions,
  DesignRepository,
  TemplateGalleryOptions,
} from '@postmill-ai/nestjs-libraries/database/prisma/design/design.repository';
import { templateCategoryKey, templateCategoryLabel } from '@postmill-ai/nestjs-libraries/media/designer-doc/template-category';
import { DesignerDocService } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.service';
import type { DesignerDoc } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.schema';
import { DESIGNER_DOC_VERSION } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.limits';
import {
  hasZipMagic,
  parseDesignJson,
  parsePostmillFileStream,
  PostmillFileError,
  sanitizeDownloadName,
  ParsedPostmillFile,
  PostmillFileManifest,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/postmill-file';
import {
  rewriteDocFileRefs,
  FileRefRemap,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/doc-file-refs';
import { DESIGN_IMPORT_MAX_BYTES } from '@postmill-ai/nestjs-libraries/upload/design-import.validation';
import { convertTiffToPng } from '@postmill-ai/nestjs-libraries/upload/tiff-conversion';
import { fromBuffer } from '@postmill-ai/nestjs-libraries/upload/file-type.compat';
import { FileService, nameMatchingMime } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.service';
import { StorageService } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service';
import { BrandsService } from '@postmill-ai/nestjs-libraries/brands/brands.service';
import { DesignPreviewService } from '@postmill-ai/nestjs-libraries/media/design-render/design-preview.service';
import { resolveCompositionFileSources } from '@postmill-ai/nestjs-libraries/media/design-render/composition-file-sources';
import { VideoThumbnailService } from '@postmill-ai/nestjs-libraries/media/video-thumbnail.service';
import { isBlankDoc } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc-blank';
import { CHANNEL_PRESETS } from '@postmill-ai/nestjs-libraries/integrations/social/channel-presets';
import type {
  DesignExportedFormatsResponse,
  DesignExportedFormat,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/design-exported-formats';
import {
  cleanupDesignerInlineFiles,
  materializeDesignerInlineAssets,
} from './design-inline-assets';

// Resolve a multer-supplied spool path and confine it to the OS temp dir,
// returning the resolved path only when it stays inside tmpdir (else null).
// The containment test is a `path.relative` escape check — the sanitizer shape
// CodeQL's js/path-injection query recognizes — and sinks must use the
// returned (resolved) value, not the raw input. Same pattern as
// upload/custom.upload.validation.ts.
const resolveInsideTmp = (p: string): string | null => {
  const resolved = resolve(p);
  const rel = relative(resolve(tmpdir()), resolved);
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? resolved : null;
};

/** First bytes of a disk-spooled upload, for zip-vs-json detection without reading the file. */
const readFileHead = async (path: string): Promise<Buffer> => {
  const safePath = resolveInsideTmp(path);
  if (!safePath) {
    throw new BadRequestException('Invalid file upload.');
  }
  const handle = await fs.open(safePath, 'r');
  try {
    const head = Buffer.alloc(4);
    await handle.read(head, 0, 4, 0);
    return head;
  } finally {
    await handle.close();
  }
};

/**
 * Every `.pdesign` parse failure maps to a 400 whose message names the actual
 * problem — a corrupt upload and a file written by a NEWER Postmill must not
 * read the same to the user.
 */
const importErrorToHttp = (err: unknown): BadRequestException => {
  if (err instanceof PostmillFileError) {
    switch (err.code) {
      case 'corrupt':
        return new BadRequestException('The uploaded file is not a readable .pdesign archive');
      case 'missing-entry':
        return new BadRequestException('The .pdesign file is missing its manifest or document');
      case 'wrong-type':
        return new BadRequestException('This is not a Postmill design file');
      case 'unsupported-format-version':
      case 'unsupported-doc-version':
        return new BadRequestException(err.message);
      default:
        return new BadRequestException('The uploaded file is not valid JSON');
    }
  }
  return new BadRequestException('Could not read the uploaded design file');
};

@Injectable()
export class DesignService {
  private readonly _logger = new Logger(DesignService.name);

  /**
   * Best-effort throttle for server-side video preview regen: at most one
   * render per design per window. In-memory only — a restart loses the state
   * (acceptable: the next save just renders again), and the map is cleared if
   * it ever grows past a bound so long-lived processes don't accumulate ids.
   */
  private static readonly PREVIEW_REGEN_THROTTLE_MS = 60_000;
  private static readonly PREVIEW_REGEN_MAP_CAP = 10_000;
  private readonly _previewRegenAt = new Map<string, number>();

  constructor(
    private readonly _designRepository: DesignRepository,
    private readonly _designerDocService: DesignerDocService,
    private readonly _fileService: FileService,
    private readonly _designPreviewService: DesignPreviewService,
    private readonly _storageService: StorageService,
    private readonly _brandsService: BrandsService,
    private readonly _videoThumbnailService: VideoThumbnailService,
  ) {}

  async getDesign(orgId: string, id: string, userId?: string) {
    const design = await this._designRepository.findById(orgId, id);
    if (design && userId) {
      try {
        await this._designRepository.markDesignOpened(orgId, userId, id);
      } catch {
        this._logger.warn('Could not update design open history');
      }
    }
    return design;
  }

  async getExportedFormatsBatch(
    orgId: string,
    fileIds: string[],
  ): Promise<Record<string, DesignExportedFormatsResponse>> {
    const entries = await Promise.all(fileIds.map(async (fileId) => {
      try {
        return [fileId, await this.getExportedFormats(orgId, fileId)] as const;
      } catch (error) {
        if (!(error instanceof NotFoundException)) throw error;
        return [fileId, {
          design: null,
          sourceFileId: fileId,
          sourceOutputId: null,
          formats: [],
        }] as const;
      }
    }));
    return Object.fromEntries(entries);
  }

  async getExportedFormats(orgId: string, fileId: string): Promise<DesignExportedFormatsResponse> {
    const empty: DesignExportedFormatsResponse = {
      design: null,
      sourceFileId: fileId,
      sourceOutputId: null,
      formats: [],
    };
    const source = await this._fileService.getFileById(orgId, fileId);
    if (!source || source.deletedAt) {
      throw new NotFoundException('File not found');
    }
    const sourceMetadata = source.metadata && typeof source.metadata === 'object' && !Array.isArray(source.metadata)
      ? source.metadata as Record<string, unknown>
      : {};
    const { designId, outputId, formatId, pageNumber } = sourceMetadata;
    const sourcePageNumber = typeof pageNumber === 'number' && Number.isInteger(pageNumber) && pageNumber >= 0
      ? pageNumber
      : null;
    if (typeof designId !== 'string' || typeof outputId !== 'string' || typeof formatId !== 'string') {
      return empty;
    }

    const design = await this._designRepository.findById(orgId, designId);
    const outputs = design?.doc && typeof design.doc === 'object' && !Array.isArray(design.doc) &&
      Array.isArray((design.doc as Record<string, unknown>).outputs)
      ? (design.doc as Record<string, unknown>).outputs as Array<{
          id: string;
          formatId: string;
          name?: string;
          width: number;
          height: number;
        }>
      : [];
    const sourceOutput = outputs.find((output) =>
      output.id === outputId && output.formatId === formatId
    );
    if (!design || !sourceOutput) {
      return empty;
    }

    const exportedFiles = await this._fileService.getDesignExportFiles(orgId, designId);
    const fileByOutputAndPage = new Map<string, (typeof exportedFiles)[number]>();
    for (const file of exportedFiles) {
      const metadata = file.metadata && typeof file.metadata === 'object' && !Array.isArray(file.metadata)
        ? file.metadata as Record<string, unknown>
        : {};
      const output = outputs.find((candidate) =>
        candidate.id === metadata.outputId && candidate.formatId === metadata.formatId
      );
      if (!output) continue;
      const filePageNumber = typeof metadata.pageNumber === 'number' && Number.isInteger(metadata.pageNumber)
        ? metadata.pageNumber
        : null;
      if (sourcePageNumber !== null && filePageNumber !== sourcePageNumber) continue;
      const key = `${output.id}:${filePageNumber ?? 'legacy'}`;
      if (!fileByOutputAndPage.has(key)) fileByOutputAndPage.set(key, file);
    }

    const formats: DesignExportedFormat[] = [];
    for (const output of outputs) {
      const file = output.id === sourceOutput.id
        ? source
        : fileByOutputAndPage.get(`${output.id}:${sourcePageNumber ?? 'legacy'}`);
      if (!file) continue;
      const preset = CHANNEL_PRESETS.find((candidate) => candidate.id === output.formatId);
      formats.push({
        outputId: output.id,
        formatId: output.formatId,
        name: output.name || preset?.name || output.formatId,
        width: output.width,
        height: output.height,
        provider: preset?.provider ?? null,
        category: preset?.category ?? 'custom',
        file: {
          id: file.id,
          path: file.path,
          alt: file.alt,
          thumbnail: file.thumbnail,
          thumbnailTimestamp: file.thumbnailTimestamp,
        },
      });
    }

    return {
      design: { id: design.id, name: design.name },
      sourceFileId: fileId,
      sourceOutputId: outputId,
      formats,
    };
  }

  async listDesigns(
    orgId: string,
    page: number = 1,
    limit: number = 20,
    options: DesignGalleryOptions = {},
    rootOnly = false,
  ) {
    const [designs, total] = await Promise.all([
      this._designRepository.findByOrg(orgId, page, limit, options, rootOnly),
      this._designRepository.countByOrg(orgId, options.query, rootOnly),
    ]);
    return {
      designs: designs.map((design) => ({
        ...design,
        previewUrl: (design as any).previewFile?.path ?? design.previewDataUrl ?? null,
        mode: (design.doc as any)?.mode === 'video' ? 'video' : 'image',
      })),
      total,
      page,
      limit,
    };
  }

  async createDesign(orgId: string, userId: string, data: {
    name: string;
    doc: any;
    width?: number;
    height?: number;
    previewDataUrl?: string;
    previewFileId?: string;
    campaignId?: string;
    sourceTemplateId?: string;
    batchId?: string;
    isUserNamed?: boolean;
  }) {
    // A caller that supplies a real name without the marker (the API, the AI
    // Designer saver, imports) means it was named by a user — only the
    // Designer's generated default names send an explicit `false`.
    const isUserNamed = data.isUserNamed ?? data.name !== undefined;
    const { sourceTemplateId, ...designData } = { ...data, isUserNamed };
    if (sourceTemplateId) {
      const template = await this._designRepository.findTemplateForOrg(sourceTemplateId, orgId);
      if (!template) throw new NotFoundException('Template not found');
    }
    const { doc, createdFileIds } = await materializeDesignerInlineAssets(
      orgId,
      designData.doc,
      this._fileService,
      this._storageService
    );
    let created;
    try {
      created = await this.createDesignPersisted(orgId, userId, { ...designData, doc });
    } catch (error) {
      await cleanupDesignerInlineFiles(orgId, createdFileIds, this._fileService);
      throw error;
    }
    if (sourceTemplateId) {
      try {
        await this._designRepository.markTemplateOpened(orgId, userId, sourceTemplateId);
      } catch {
        this._logger.warn('Could not update template apply history');
      }
    }
    return created;
  }

  private async createDesignPersisted(orgId: string, userId: string, data: {
    name: string;
    doc: any;
    width?: number;
    height?: number;
    previewDataUrl?: string;
    previewFileId?: string;
    campaignId?: string;
    batchId?: string;
    isUserNamed?: boolean;
  }) {
    let payload: any = { ...data, organizationId: orgId, createdById: userId };
    if (data.previewFileId) {
      await this._assertOwnedFile(orgId, data.previewFileId);
    }
    let regenId: string | null = null;
    let discardClientPreview = false;
    if (data.doc !== undefined) {
      const validatedDoc = this._designerDocService.validate(data.doc);
      const firstOutput = validatedDoc.outputs[0];
      payload = {
        ...payload,
        doc: validatedDoc,
        width: firstOutput.width,
        height: firstOutput.height,
      };
      const isVideo = validatedDoc.mode === 'video';
      if (isVideo || (!data.previewFileId && !data.previewDataUrl)) {
        discardClientPreview = isVideo;
        if (isVideo) {
          delete payload.previewFileId;
          delete payload.previewDataUrl;
        }
        regenId = await this._renderPreview(orgId, validatedDoc);
        if (regenId) {
          payload.previewFileId = regenId;
          payload.previewDataUrl = null;
        }
      }
    }
    try {
      const created = await this._designRepository.create(payload);
      if (discardClientPreview) {
        await this._cleanupReplacedFile(orgId, data.previewFileId, regenId);
      }
      return created;
    } catch (err) {
      if (regenId) await this._cleanupReplacedFile(orgId, regenId, null);
      throw err;
    }
  }

  async updateDesign(orgId: string, id: string, data: {
    name?: string;
    doc?: any;
    width?: number;
    height?: number;
    previewDataUrl?: string;
    previewFileId?: string;
    folderId?: string | null;
    isUserNamed?: boolean;
    updatedAt?: string;
  }) {
    if (data.folderId) await this._fileService.getFolder(orgId, data.folderId);
    // A rename through the API carries a name but not the marker; only the
    // Designer's own autosave sends one. Leave the flag untouched on a
    // doc-only save so an existing user-named design is never reset.
    const { updatedAt, ...updateData } = data;
    const payload: Omit<typeof data, 'updatedAt'> & { doc?: any } = { ...updateData };
    if (payload.isUserNamed === undefined && data.name !== undefined) {
      payload.isUserNamed = true;
    }
    const { doc, createdFileIds } = await materializeDesignerInlineAssets(
      orgId,
      data.doc,
      this._fileService,
      this._storageService
    );
    try {
      return await this.updateDesignPersisted(orgId, id, { ...payload, doc }, updatedAt);
    } catch (error) {
      await cleanupDesignerInlineFiles(orgId, createdFileIds, this._fileService);
      throw error;
    }
  }

  private async persistDesignUpdate(
    id: string,
    orgId: string,
    data: Parameters<DesignRepository['update']>[2],
    expectedUpdatedAt?: string,
  ) {
    const updated = expectedUpdatedAt
      ? await this._designRepository.update(id, orgId, data, new Date(expectedUpdatedAt))
      : await this._designRepository.update(id, orgId, data);
    if (updated !== null) return updated;
    const current = await this._designRepository.findById(orgId, id);
    if (!current) throw new NotFoundException('Design not found');
    throw new ConflictException('Design changed since it was loaded');
  }

  private async updateDesignPersisted(orgId: string, id: string, data: {
    name?: string;
    doc?: any;
    width?: number;
    height?: number;
    previewDataUrl?: string;
    previewFileId?: string;
    folderId?: string | null;
    isUserNamed?: boolean;
  }, expectedUpdatedAt?: string) {
    let payload: any = { ...data };
    if (data.previewFileId) {
      await this._assertOwnedFile(orgId, data.previewFileId);
    } else if (data.previewDataUrl) {
      payload.previewFileId = null;
    }
    if (data.doc === undefined) {
      const previous = payload.previewFileId !== undefined
        ? await this._designRepository.findById(orgId, id)
        : null;
      const updated = await this.persistDesignUpdate(id, orgId, payload, expectedUpdatedAt);
      await this._cleanupReplacedFile(orgId, previous?.previewFileId, payload.previewFileId);
      return updated;
    }

    const validatedDoc = this._designerDocService.validate(data.doc);
    const firstOutput = validatedDoc.outputs[0];
    payload = {
      ...payload,
      doc: validatedDoc,
      width: firstOutput.width,
      height: firstOutput.height,
    };
    const isVideo = validatedDoc.mode === 'video';
    if (!isVideo && (data.previewFileId || data.previewDataUrl)) {
      const previous = payload.previewFileId !== undefined
        ? await this._designRepository.findById(orgId, id)
        : null;
      const updated = await this.persistDesignUpdate(id, orgId, payload, expectedUpdatedAt);
      await this._cleanupReplacedFile(orgId, previous?.previewFileId, payload.previewFileId);
      return updated;
    }

    if (isVideo) {
      delete payload.previewFileId;
      delete payload.previewDataUrl;
    }
    const previous = await this._designRepository.findById(orgId, id);
    const regenId = this._previewRegenDue(id)
      ? await this._renderPreview(orgId, validatedDoc)
      : null;
    if (regenId) {
      payload.previewFileId = regenId;
      payload.previewDataUrl = null;
    }
    try {
      const updated = await this.persistDesignUpdate(id, orgId, payload, expectedUpdatedAt);
      if (regenId) {
        await this._cleanupReplacedFile(orgId, previous?.previewFileId, regenId);
      }
      if (data.previewFileId !== previous?.previewFileId) {
        await this._cleanupReplacedFile(orgId, data.previewFileId, regenId);
      }
      return updated;
    } catch (err) {
      if (regenId) await this._cleanupReplacedFile(orgId, regenId, null);
      throw err;
    }
  }

  async deleteDesign(orgId: string, id: string) {
    return this._designRepository.softDelete(id, orgId);
  }

  createBatch(orgId: string, userId: string, data: {
    name: string;
    jobId: string;
    sourceDesignId?: string;
    sourceTemplateId?: string;
    sourceName?: string;
  }) {
    return this._designRepository.createBatch({
      organizationId: orgId,
      createdById: userId,
      ...data,
    });
  }

  getBatchByJobId(orgId: string, jobId: string) {
    return this._designRepository.findBatchByJobId(orgId, jobId);
  }

  deleteBatch(orgId: string, id: string) {
    return this._designRepository.deleteBatch(orgId, id);
  }

  async listBatches(orgId: string, page = 1, limit = 20) {
    const [batches, total] = await Promise.all([
      this._designRepository.findBatchesByOrg(orgId, page, limit),
      this._designRepository.countBatchesByOrg(orgId),
    ]);
    return {
      batches: batches.map((batch) => {
        const first = batch.designs[0];
        return {
          id: batch.id,
          name: batch.name,
          sourceName: batch.sourceName,
          createdAt: batch.createdAt,
          updatedAt: batch.updatedAt,
          count: batch._count.designs,
          previewUrl: first?.previewFile?.path ?? null,
          mode: 'image',
        };
      }),
      total,
      page,
      limit,
    };
  }

  async getBatch(orgId: string, id: string) {
    const batch = await this._designRepository.findBatchById(orgId, id);
    if (!batch) return null;
    return {
      id: batch.id,
      name: batch.name,
      sourceName: batch.sourceName,
      createdAt: batch.createdAt,
      updatedAt: batch.updatedAt,
      designs: batch.designs.map((design) => ({
        id: design.id,
        name: design.name,
        updatedAt: design.updatedAt,
        previewUrl: design.previewFile?.path ?? null,
        mode: 'image',
      })),
    };
  }

  // ── Version history ─────────────────────────────────────────────────────

  /**
   * Retention caps, env-tunable. Named (manual) versions get the larger
   * budget; auto safety snapshots churn on every restore, so they get less.
   */
  private _versionKeep(envKey: string, fallback: number): number {
    const raw = process.env[envKey];
    const parsed = raw === undefined || raw === '' ? NaN : Number(raw);
    if (!Number.isFinite(parsed) || parsed < 1) return fallback;
    return Math.floor(parsed);
  }

  /**
   * Snapshot the design's CURRENT doc as a version. `auto` marks a safety
   * snapshot taken before a restore or agent overwrite — autosave NEVER calls this.
   */
  async createVersion(
    orgId: string,
    userId: string,
    designId: string,
    data: { name?: string; previewDataUrl?: string; auto?: boolean }
  ) {
    const design = await this._designRepository.findById(orgId, designId);
    if (!design) throw new NotFoundException('Design not found');
    const validatedDoc = this._designerDocService.validate(design.doc);
    const firstOutput = validatedDoc.outputs[0];
    const version = await this._designRepository.createVersion({
      designId,
      organizationId: orgId,
      name: data.name?.trim() || undefined,
      doc: validatedDoc,
      auto: !!data.auto,
      createdById: userId,
      width: design.width ?? firstOutput.width,
      height: design.height ?? firstOutput.height,
      previewDataUrl: data.previewDataUrl,
    });
    // Count cap at insert: newest N per class survive.
    await this._designRepository.trimVersions(
      designId,
      !!data.auto,
      this._versionKeep(
        data.auto ? 'DESIGN_VERSIONS_KEEP_AUTO' : 'DESIGN_VERSIONS_KEEP_NAMED',
        data.auto ? 10 : 20
      )
    );
    return version;
  }

  async listVersions(orgId: string, designId: string) {
    const design = await this._designRepository.findById(orgId, designId);
    if (!design) throw new NotFoundException('Design not found');
    return this._designRepository.listVersions(orgId, designId);
  }

  async getVersion(orgId: string, designId: string, versionId: string) {
    const design = await this._designRepository.findById(orgId, designId);
    if (!design) throw new NotFoundException('Design not found');
    const version = await this._designRepository.findVersion(orgId, designId, versionId);
    if (!version) throw new NotFoundException('Version not found');
    return version;
  }

  async renderPreview(orgId: string, rawDoc: unknown): Promise<Buffer> {
    const doc = this._designerDocService.validate(rawDoc);
    return this._designPreviewService.renderPreviewBuffer(doc, { orgId });
  }

  async getVersionPreview(orgId: string, designId: string, versionId: string): Promise<Buffer> {
    const version = await this.getVersion(orgId, designId, versionId);
    return this.renderPreview(orgId, version.doc);
  }

  /**
   * Restore a version into the live design. NON-destructive on the server
   * side: the current doc is snapshotted as an auto version BEFORE the
   * overwrite, so a mistaken restore is itself recoverable.
   */
  async restoreVersion(orgId: string, userId: string, designId: string, versionId: string) {
    const design = await this._designRepository.findById(orgId, designId);
    if (!design) throw new NotFoundException('Design not found');
    const version = await this._designRepository.findVersion(orgId, designId, versionId);
    if (!version) throw new NotFoundException('Version not found');

    await this.createVersion(orgId, userId, designId, {
      auto: true,
      previewDataUrl: design.previewDataUrl ?? undefined,
    });

    return this.updateDesign(orgId, designId, { doc: version.doc });
  }

  async deleteVersion(orgId: string, designId: string, versionId: string) {
    const design = await this._designRepository.findById(orgId, designId);
    if (!design) throw new NotFoundException('Design not found');
    const version = await this._designRepository.findVersion(orgId, designId, versionId);
    if (!version) throw new NotFoundException('Version not found');
    await this._designRepository.deleteVersion(orgId, designId, versionId);
    return { success: true };
  }

  async listTemplates(
    orgId: string,
    page?: number,
    limit?: number,
    brandProfileId?: string,
    scope?: 'org',
    options: TemplateGalleryOptions = {},
  ) {
    if (options.folderId) await this.getFolder(orgId, options.folderId);
    const paginated = page !== undefined && limit !== undefined;
    const includeGalleryMetadata = page === 1;
    const [templates, total, categoryRows, unfiledCount] = paginated
      ? await Promise.all([
          this._designRepository.findTemplatesByOrg(orgId, page, limit, brandProfileId, scope, options),
          this._designRepository.countTemplatesByOrg(orgId, scope, options),
          includeGalleryMetadata
            ? this._designRepository.listTemplateCategories(orgId, scope, options)
            : Promise.resolve(undefined),
          includeGalleryMetadata
            ? this._designRepository.countTemplatesByOrg(orgId, 'org', { folderId: null })
            : Promise.resolve(undefined),
        ])
      : ([await this._designRepository.findTemplatesByOrg(orgId, undefined, undefined, brandProfileId, scope, options), undefined, undefined, undefined] as const);
    const mapped = templates.map((t) => ({
      ...t,
      doc: { mode: (t.doc as any)?.mode ?? 'image' },
      thumbnail: (t as any).thumbnailFile?.path ?? null,
    }));
    if (!paginated) return mapped;

    const categoryMap = new Map<string, string>();
    for (const row of categoryRows || []) {
      const key = templateCategoryKey(row.category, row.mode);
      if (!categoryMap.has(key)) categoryMap.set(key, templateCategoryLabel(row.category, row.mode));
    }
    const systemOrder = ['basic', 'social', 'marketing', 'video'];
    const categories = [...categoryMap].map(([key, label]) => ({ key, label })).sort((a, b) => {
      if (a.key === 'other') return 1;
      if (b.key === 'other') return -1;
      const rankFor = (key: string) => systemOrder.includes(key) ? systemOrder.indexOf(key) : systemOrder.length;
      const rank = rankFor(a.key) - rankFor(b.key);
      return rank || a.label.localeCompare(b.label);
    });
    return {
      templates: mapped,
      total: total as number,
      page: page as number,
      limit: limit as number,
      ...(includeGalleryMetadata ? { categories, unfiledCount: unfiledCount as number } : {}),
    };
  }

  async getTemplate(orgId: string, id: string) {
    return this._designRepository.findTemplateForOrg(id, orgId);
  }

  async renderTemplatePreview(orgId: string, id: string, outputIndex = 0): Promise<Buffer> {
    const template = await this._designRepository.findTemplateForOrg(id, orgId);
    if (!template) throw new NotFoundException('Template not found');
    const doc = this._designerDocService.validate(template.doc);
    const output = doc.outputs[outputIndex];
    if (!output) throw new BadRequestException('Invalid template output index');
    const pixelRatio = Math.min(1, 1200 / Math.max(output.width, output.height));
    return this._designPreviewService.renderPreviewBuffer(doc, {
      orgId,
      outputIndex,
      pixelRatio,
    });
  }

  async createTemplate(data: {
    organizationId?: string;
    name: string;
    category: string;
    doc: any;
    isSystem?: boolean;
    thumbnailFileId?: string;
    folderId?: string;
    brandProfileId?: string | null;
  }) {
    if (!data.organizationId) return this.createTemplatePersisted(data);
    const orgId = data.organizationId;
    const { doc, createdFileIds } = await materializeDesignerInlineAssets(
      orgId,
      data.doc,
      this._fileService,
      this._storageService
    );
    try {
      return await this.createTemplatePersisted({ ...data, doc });
    } catch (error) {
      await cleanupDesignerInlineFiles(orgId, createdFileIds, this._fileService);
      throw error;
    }
  }

  private async createTemplatePersisted(data: {
    organizationId?: string;
    name: string;
    category: string;
    doc: any;
    isSystem?: boolean;
    thumbnailFileId?: string;
    folderId?: string;
    brandProfileId?: string | null;
  }) {
    if (data.brandProfileId && data.organizationId) {
      await this._brandsService.getBrandStrict(data.organizationId, data.brandProfileId);
    }
    if (data.thumbnailFileId) {
      // System templates have no organizationId; running the ownership check
      // with `undefined` would let Prisma ignore it and pass any org's file.
      if (!data.organizationId) {
        throw new BadRequestException(
          'A thumbnail file requires an owning organization'
        );
      }
      await this._assertOwnedFile(data.organizationId, data.thumbnailFileId);
    }
    let folderId: string | undefined;
    if (data.folderId) {
      if (!data.organizationId) {
        throw new BadRequestException(
          'A folder requires an owning organization'
        );
      }
      folderId = await this.resolveOwnedFolderId(data.organizationId, data.folderId);
    }
    const validatedDoc = this._designerDocService.validate(data.doc);
    const discardClientPreview = validatedDoc.mode === 'video' && !!data.organizationId;
    let regenId: string | null = null;
    if (data.organizationId && (discardClientPreview || !data.thumbnailFileId)) {
      regenId = await this._renderPreview(data.organizationId, validatedDoc);
    }
    try {
      const created = await this._designRepository.createTemplate({
        ...data,
        thumbnailFileId: regenId || (discardClientPreview ? undefined : data.thumbnailFileId),
        folderId,
        doc: validatedDoc,
      });
      if (discardClientPreview) {
        await this._cleanupReplacedFile(data.organizationId!, data.thumbnailFileId, regenId);
      }
      return created;
    } catch (err) {
      if (regenId) await this._cleanupReplacedFile(data.organizationId!, regenId, null);
      throw err;
    }
  }

  async updateTemplate(orgId: string, id: string, data: {
    name?: string;
    category?: string;
    doc?: any;
    thumbnailFileId?: string;
    brandProfileId?: string | null;
  }) {
    const template = await this._designRepository.findTemplateForOrg(id, orgId);
    if (!template) throw new NotFoundException('Template not found');
    if (data.brandProfileId) await this._brandsService.getBrandStrict(orgId, data.brandProfileId);
    const { doc, createdFileIds } = await materializeDesignerInlineAssets(
      orgId,
      data.doc,
      this._fileService,
      this._storageService
    );
    try {
      return await this.updateTemplatePersisted(orgId, id, { ...data, doc });
    } catch (error) {
      await cleanupDesignerInlineFiles(orgId, createdFileIds, this._fileService);
      throw error;
    }
  }

  private async updateTemplatePersisted(orgId: string, id: string, data: {
    name?: string;
    category?: string;
    doc?: any;
    thumbnailFileId?: string;
    brandProfileId?: string | null;
  }) {
    let payload: any = { ...data };
    if (data.thumbnailFileId) {
      await this._assertOwnedFile(orgId, data.thumbnailFileId);
    }
    const validatedDoc = data.doc !== undefined
      ? this._designerDocService.validate(data.doc)
      : undefined;
    if (validatedDoc) {
      payload = {
        ...payload,
        doc: validatedDoc,
        // A saved document is a new revision: any animated preview still
        // rendering for an older save is stale (see linkTemplatePreview).
        previewRevision: { increment: 1 },
      };
    }
    const needsServerPreview = !!validatedDoc &&
      (validatedDoc.mode === 'video' || !data.thumbnailFileId);
    if (!needsServerPreview) {
      const previous = data.thumbnailFileId
        ? await this._designRepository.findTemplateForOrg(id, orgId)
        : null;
      const updated = await this._designRepository.updateTemplate(id, orgId, payload);
      await this._cleanupReplacedFile(orgId, previous?.thumbnailFileId, payload.thumbnailFileId);
      return updated;
    }

    const isVideo = validatedDoc!.mode === 'video';
    if (isVideo) delete payload.thumbnailFileId;
    const previous = await this._designRepository.findTemplateForOrg(id, orgId);
    const regenId = await this._renderPreview(orgId, validatedDoc!);
    if (regenId) payload.thumbnailFileId = regenId;
    try {
      const updated = await this._designRepository.updateTemplate(id, orgId, payload);
      if (regenId) {
        await this._cleanupReplacedFile(orgId, previous?.thumbnailFileId, regenId);
      }
      if (data.thumbnailFileId !== previous?.thumbnailFileId) {
        await this._cleanupReplacedFile(orgId, data.thumbnailFileId, regenId);
      }
      return updated;
    } catch (err) {
      if (regenId) await this._cleanupReplacedFile(orgId, regenId, null);
      throw err;
    }
  }

  /**
   * Point a template's thumbnail at a rendered animated preview — but only when
   * the render belongs to the template's latest saved revision. `previewRevision`
   * is captured at enqueue time; a late render from an older save is ignored and
   * the current thumbnail File is left untouched. The caller is expected to
   * discard the stale artifact.
   */
  async linkTemplatePreview(
    orgId: string,
    templateId: string,
    previewRevision: number,
    thumbnailFileId: string
  ) {
    const result = await this._designRepository.linkTemplatePreview(
      templateId,
      orgId,
      previewRevision,
      thumbnailFileId
    );
    if (result.linked) {
      await this._cleanupReplacedFile(orgId, result.previousThumbnailFileId, thumbnailFileId);
    }
    return result;
  }

  async deleteTemplate(orgId: string, id: string) {
    const template = await this._designRepository.findTemplateForOrg(id, orgId);
    if (!template) throw new NotFoundException('Template not found');
    return this._designRepository.deleteTemplate(id, orgId);
  }

  // ── DesignTemplateFolder operations (mirrors FileService folder methods) ──

  async createFolder(orgId: string, data: { name: string; parentId?: string }) {
    if (data.parentId) {
      const parent = await this._designRepository.getFolder(orgId, data.parentId);
      if (!parent) {
        throw new NotFoundException('Parent folder not found');
      }
    }
    return this._designRepository.createFolder(orgId, data);
  }

  async getFolder(orgId: string, id: string) {
    const folder = await this._designRepository.getFolder(orgId, id);
    if (!folder) {
      throw new NotFoundException('Folder not found');
    }
    return folder;
  }

  async updateFolder(orgId: string, id: string, data: { name?: string }) {
    const folder = await this._designRepository.getFolder(orgId, id);
    if (!folder) {
      throw new NotFoundException('Folder not found');
    }
    return this._designRepository.updateFolder(orgId, id, data);
  }

  async deleteFolder(orgId: string, id: string, force = false) {
    const folder = await this._designRepository.getFolder(orgId, id);
    if (!folder) {
      throw new NotFoundException('Folder not found');
    }
    if (!force) {
      const { templates, children } =
        await this._designRepository.countFolderActiveContents(orgId, id);
      if (templates > 0 || children > 0) {
        // BadRequest (not a bare 500) so the message actually reaches the
        // user's toast.
        throw new BadRequestException('Folder is not empty');
      }
    }
    // force: FKs are ON DELETE SET NULL — the row's templates unfile and its
    // child folders re-parent to root; templates themselves are never deleted.
    return this._designRepository.deleteFolder(orgId, id);
  }

  getFolderTree(orgId: string) {
    return this._designRepository.getFolderTree(orgId);
  }

  // folderId null = unfiled/root. System templates are shared across orgs and
  // stay folder-less; only org-owned templates move.
  async moveTemplate(orgId: string, templateId: string, folderId: string | null) {
    const template = await this._designRepository.findTemplateForOrg(templateId, orgId);
    if (!template || template.organizationId !== orgId) {
      throw new NotFoundException('Template not found');
    }
    if (folderId) {
      const folder = await this._designRepository.getFolder(orgId, folderId);
      if (!folder) {
        throw new NotFoundException('Folder not found');
      }
    }
    return this._designRepository.moveTemplate(orgId, templateId, folderId);
  }

  // Non-throwing ownership check for a client-supplied folderId (mirrors
  // FileService.resolveOwnedFolderId): a foreign/bogus id falls back to
  // unfiled rather than 500ing the save.
  async resolveOwnedFolderId(orgId: string, folderId?: string | null) {
    if (!folderId) {
      return undefined;
    }
    const folder = await this._designRepository.getFolder(orgId, folderId);
    return folder ? folderId : undefined;
  }

  async instantiateTemplate(orgId: string, templateId: string): Promise<DesignerDoc> {
    const template = await this._designRepository.findTemplateForOrg(templateId, orgId);
    if (!template) {
      throw new NotFoundException('Template not found');
    }
    const validated = this._designerDocService.validate(template.doc);
    const stripped = this._designerDocService.stripIds(validated);
    return this._designerDocService.assignIdsAndNormalize(stripped);
  }

  // ── .pdesign import ─────────────────────────────────────────────────────
  // v2 files bundle every referenced asset; the import re-uploads them into
  // the importing org and rewrites the doc's fileId/src pairs. v1 files (no
  // assets manifest) keep stage-1 behavior: references travel verbatim, so
  // same-org round-trips resolve and cross-org media shows broken.
  // See media/designer-doc/postmill-file.ts.

  async importLibraryDesign(orgId: string, userId: string, fileId: string) {
    const file = await this._fileService.getFileById(orgId, fileId);
    if (!file) {
      throw new NotFoundException('File not found');
    }
    const isDesignFile = [file.name, file.originalName, file.path].some(
      (value) => value && /\.pdesign$/i.test(value)
    );
    if (!isDesignFile) {
      throw new BadRequestException('Only .pdesign files can be imported as designs');
    }
    if (file.fileSize > DESIGN_IMPORT_MAX_BYTES) {
      throw new BadRequestException('Design file is too large (max 1 GB).');
    }

    const { adapter } = await this._storageService.resolveAdapterForFile(file, orgId);
    const bytes = await adapter.readFile(file.path);
    if (bytes.length > DESIGN_IMPORT_MAX_BYTES) {
      throw new BadRequestException('Design file is too large (max 1 GB).');
    }

    return this.importDesign(orgId, userId, {
      buffer: bytes,
      originalname: file.originalName || file.name,
      size: bytes.length,
    });
  }

  async importDesign(
    orgId: string,
    userId: string,
    file: { buffer?: Buffer; path?: string; originalname?: string; size?: number }
  ) {
    let head: Buffer | undefined;
    // The multer spool path is confined to tmpdir before ANY read — all three
    // sinks below (head read, stream unzip, json read) use only `safePath`.
    const safePath = file.path ? resolveInsideTmp(file.path) : null;
    if (Buffer.isBuffer(file.buffer)) {
      head = file.buffer.subarray(0, 4);
    } else if (safePath) {
      head = await readFileHead(safePath).catch(() => undefined);
    }
    if (!head) {
      throw new BadRequestException('Invalid file upload.');
    }

    let docRaw: unknown;
    let importedName: string | undefined;
    let bundled: ParsedPostmillFile | undefined;
    if (hasZipMagic(head)) {
      let parsed: ParsedPostmillFile;
      try {
        parsed = await parsePostmillFileStream(
          Buffer.isBuffer(file.buffer)
            ? Readable.from([file.buffer])
            : createReadStream(safePath!),
          DESIGN_IMPORT_MAX_BYTES
        );
      } catch (err) {
        throw importErrorToHttp(err);
      }
      docRaw = parsed.doc;
      importedName = parsed.manifest.name;
      bundled = parsed;
    } else {
      try {
        docRaw = parseDesignJson(
          Buffer.isBuffer(file.buffer) ? file.buffer : await fs.readFile(safePath!)
        );
      } catch (err) {
        throw importErrorToHttp(err);
      }
    }

    // A raw .json skips the manifest gate, so the doc-version check from
    // parsePostmillFile runs again here (validate() would otherwise bury the
    // version cap under a generic "Invalid DesignerDoc").
    if (typeof (docRaw as any)?.version === 'number' && (docRaw as any).version > DESIGNER_DOC_VERSION) {
      throw new BadRequestException(
        `This design was saved by a newer version of Postmill (document v${(docRaw as any).version}, supported up to v${DESIGNER_DOC_VERSION})`
      );
    }

    // Validate BEFORE any bundled asset is written. The re-upload creates
    // media rows and stored objects; if the doc is schema-invalid the import
    // ends here, so nothing is left behind in the media library.
    const validated = this._designerDocService.validate(docRaw);

    let refMap = new Map<string, FileRefRemap>();
    try {
      if (bundled?.manifest.assets && Object.keys(bundled.manifest.assets).length) {
        refMap = await this._reuploadBundledAssets(orgId, bundled.manifest, bundled.assets);
      }
      if (bundled?.manifest.fonts?.length) {
        await this._restoreBundledFonts(orgId, bundled.manifest, bundled.assets);
      }

      const remapped = refMap.size ? rewriteDocFileRefs(validated, refMap) : validated;
      const stripped = this._designerDocService.stripIds(remapped);
      const normalized = this._designerDocService.assignIdsAndNormalize(stripped);
      const resolved = await this._resolveImportedFileSources(orgId, normalized);

      const stem = (file.originalname || '').replace(/\.(pdesign|json)$/i, '');
      const name = importedName
        || (stem.trim() ? sanitizeDownloadName(stem) : 'Imported design');

      return await this.createDesign(orgId, userId, { name, doc: resolved });
    } catch (err) {
      // Anything that fails after the re-upload (a createDesign 400/500, a
      // doc rewrite) must not strand the new media rows/objects. Font rows are
      // not rolled back: addCustomFont dedupes and never fails the import.
      await this._rollbackReuploadedAssets(orgId, refMap);
      throw err;
    }
  }

  /**
   * Best-effort rollback for a failed v2 import: hard-delete the media rows
   * written by _reuploadBundledAssets, then remove the stored objects with the
   * local adapter that wrote them. (FileService.deleteFile resolves the row's
   * folder adapter, which may be a BYO bucket.) Cleanup failures are logged;
   * the original import error must still surface.
   */
  private async _rollbackReuploadedAssets(
    orgId: string,
    refMap: Map<string, FileRefRemap>
  ): Promise<void> {
    if (!refMap.size) {
      return;
    }
    let adapter: Awaited<ReturnType<StorageService['getLocalAdapterForOrg']>>;
    try {
      adapter = await this._storageService.getLocalAdapterForOrg(orgId, true);
    } catch (err) {
      this._logger.warn(
        `Failed to resolve local storage while rolling back import assets: ${(err as Error)?.message}`
      );
      return;
    }
    for (const { id, path } of refMap.values()) {
      try {
        await this._fileService.hardDeleteFileRecord(orgId, id);
      } catch (err) {
        // Keep the stored object when its File row could not be removed: the
        // surviving row still points at these bytes, and deleting them would
        // leave a live file with a missing object.
        this._logger.warn(
          `Failed to roll back file record ${id} after import failure; keeping stored asset ${path}: ${(err as Error)?.message}`
        );
        continue;
      }
      try {
        await adapter.removeFile(path);
      } catch (err) {
        this._logger.warn(
          `Failed to roll back stored asset ${path} after import failure: ${(err as Error)?.message}`
        );
      }
    }
  }

  /**
   * Import is the documented way a fileId-only media reference enters the
   * system (a hand-written or third-party .json): `src` and `fileId` are
   * independently optional in the schema, and lenient validation accepts a
   * clip whose only reference is the File id. Every renderer draws from
   * `src`, so resolve those references to the IMPORTING org's File paths
   * before the doc is stored — the editor, previews and export then all see a
   * renderable source. An unresolvable reference (e.g. a v1 cross-org import,
   * which is documented to stay broken) is left verbatim rather than failing
   * the import; the render enqueue reports it instead of silently omitting it.
   */
  private async _resolveImportedFileSources(
    orgId: string,
    doc: DesignerDoc
  ): Promise<DesignerDoc> {
    let changed = false;
    const outputs = await Promise.all(
      doc.outputs.map(async (output) => {
        if (!('tracks' in output)) return output;
        const { composition } = await resolveCompositionFileSources(
          output,
          async (fileId) => {
            const file = await this._fileService.getFileById(orgId, fileId);
            return file ? { path: file.path, type: file.type } : null;
          }
        );
        if (composition !== output) changed = true;
        return composition as typeof output;
      })
    );
    return changed ? { ...doc, outputs } : doc;
  }

  /**
   * v2 import: land every bundled asset in the importing org's LOCAL storage
   * and build the oldFileId → {newId, newPath} remap. A missing zip entry for
   * a manifest-listed asset is a truncated/corrupt file — a clean 400, not a
   * partially-relinked design.
   */
  private async _reuploadBundledAssets(
    orgId: string,
    manifest: PostmillFileManifest,
    assets: Map<string, Uint8Array>
  ): Promise<Map<string, FileRefRemap>> {
    const map = new Map<string, FileRefRemap>();
    const adapter = await this._storageService.getLocalAdapterForOrg(orgId, true);
    try {
      for (const [oldId, entry] of Object.entries(manifest.assets ?? {})) {
        const bytes = assets.get(entry.path);
        if (!bytes) {
          throw new BadRequestException(
            `The .pdesign file is missing the bundled asset ${entry.path}`
          );
        }
        let data = Buffer.from(bytes);
        let mime = entry.mime;
        let originalName = entry.originalName || oldId;
        // The manifest's mime is declared by the file; writeBuffer re-sniffs the
        // bytes, so detect TIFF from the payload too.
        if ((await fromBuffer(data))?.mime === 'image/tiff') {
          try {
            const png = await convertTiffToPng(data);
            data = png.data;
            mime = 'image/png';
            originalName = nameMatchingMime(originalName, mime);
          } catch {
            throw new BadRequestException(
              `Bundled asset "${entry.originalName}" could not be stored: unsupported TIFF`
            );
          }
        }
        let path: string;
        try {
          // writeBuffer re-sniffs and enforces STORED_ARTIFACT_ALLOWED_MIME.
          path = await adapter.writeBuffer(data, mime);
        } catch (err) {
          throw new BadRequestException(
            `Bundled asset "${entry.originalName}" could not be stored: ${(err as Error)?.message}`
          );
        }
        try {
          // Meter and quota-check the bytes actually unpacked, never the
          // manifest's self-reported size — a crafted `size: 0` must not bypass
          // the hosted storage cap.
          const saved = await this._fileService.saveFile(
            orgId,
            originalName,
            path,
            originalName,
            undefined,
            data.length
          );
          map.set(oldId, { id: saved.id, path });
        } catch (err) {
          // The object is already stored. On ANY post-write failure (402 quota,
          // folder ownership, DB error) best-effort delete it so a failed import
          // does not leak orphan bytes. Cleanup failure is logged, never
          // rethrown — the original error must surface.
          try {
            await adapter.removeFile(path);
          } catch (cleanupErr) {
            this._logger.warn(
              `Failed to clean up stored asset ${path} after import failure: ${(cleanupErr as Error)?.message}`
            );
          }
          throw err;
        }
      }
    } catch (err) {
      // A later asset failed after earlier ones were saved: roll back the
      // already-saved rows and objects. The failed asset itself was cleaned up
      // above. Use the local adapter that wrote the objects, not
      // FileService.deleteFile — that resolves the row's folder adapter, which
      // may be a BYO bucket.
      for (const { id, path } of map.values()) {
        try {
          await this._fileService.hardDeleteFileRecord(orgId, id);
        } catch (cleanupErr) {
          // Keep the stored object when its File row could not be removed: the
          // surviving row still points at these bytes, and deleting them would
          // leave a live file with a missing object.
          this._logger.warn(
            `Failed to roll back file record ${id} after import failure; keeping stored asset ${path}: ${(cleanupErr as Error)?.message}`
          );
          continue;
        }
        try {
          await adapter.removeFile(path);
        } catch (cleanupErr) {
          this._logger.warn(
            `Failed to roll back stored asset ${path} after import failure: ${(cleanupErr as Error)?.message}`
          );
        }
      }
      throw err;
    }
    return map;
  }

  /**
   * v2 import: recreate the bundled custom fonts on the importing org's brand
   * profile. Docs reference fonts by NAME, so no doc rewrite is needed;
   * addCustomFont dedupes on (family, weight, italic). A font that fails to
   * restore skips with a warning — the import must not fail over a font
   * (renderers fall back to another face).
   */
  private async _restoreBundledFonts(
    orgId: string,
    manifest: PostmillFileManifest,
    assets: Map<string, Uint8Array>
  ): Promise<void> {
    const adapter = await this._storageService.getLocalAdapterForOrg(orgId, true);
    for (const font of manifest.fonts ?? []) {
      const bytes = assets.get(font.path);
      if (!bytes) {
        this._logger.warn(`Import: bundled font payload ${font.path} missing — skipping ${font.family}`);
        continue;
      }
      try {
        const originalname = font.path.split('/').pop() || `${font.family}.ttf`;
        const uploaded = await adapter.uploadFile({
          buffer: Buffer.from(bytes),
          originalname,
          size: bytes.length,
        } as Express.Multer.File);
        await this._brandsService.addCustomFont(orgId, {
          family: font.family,
          fileId: uploaded.filename || uploaded.originalname,
          path: uploaded.path,
          weights: [font.weight ?? 400],
          ...(font.italic ? { italic: true } : {}),
          serverRender: !originalname.endsWith('.woff2'),
        });
      } catch (err) {
        this._logger.warn(
          `Import: could not restore font ${font.family}: ${(err as Error)?.message}`
        );
      }
    }
  }

  private async _assertOwnedFile(orgId: string, fileId: string) {
    const file = await this._fileService.getFileById(orgId, fileId);
    if (!file) {
      throw new BadRequestException('Invalid preview/thumbnail file');
    }
  }

  /** Render failures preserve the stored preview and never fail the doc save. */
  private async _renderPreview(
    orgId: string,
    doc: DesignerDoc
  ): Promise<string | null> {
    try {
      const buffer = await this._designPreviewService.renderPreviewBuffer(doc, { orgId });
      return await this._designPreviewService.uploadPreview(orgId, buffer);
    } catch (err) {
      this._logger.warn(
        `Server-side preview regen failed; preserving the stored preview: ${(err as Error)?.message}`
      );
      return null;
    }
  }

  private _previewRegenDue(designId: string): boolean {
    if (this._previewRegenAt.size >= DesignService.PREVIEW_REGEN_MAP_CAP) {
      this._previewRegenAt.clear();
    }
    const now = Date.now();
    const last = this._previewRegenAt.get(designId);
    // Mark the ATTEMPT, not the success — a failing renderer must not be
    // hammered on every autosave either.
    if (last !== undefined && now - last < DesignService.PREVIEW_REGEN_THROTTLE_MS) {
      return false;
    }
    this._previewRegenAt.set(designId, now);
    return true;
  }

  async regenPreviews(
    orgId: string,
    opts: {
      designIds?: string[];
      templateIds?: string[];
      forceSourceThumbnails?: boolean;
      includeSystemTemplates?: boolean;
    } = {}
  ) {
    const targeted = opts.designIds !== undefined || opts.templateIds !== undefined;
    const emptyThumbnailStats = { scanned: 0, generated: 0, reclassified: 0, failed: 0 };
    const emptyMetadataStats = { scanned: 0, updated: 0, skipped: 0, failed: 0 };
    let thumbnailStats = emptyThumbnailStats;
    let designFileMetadata = emptyMetadataStats;
    if (!targeted) {
      [thumbnailStats, designFileMetadata] = await Promise.all([
        this._videoThumbnailService.backfillOrgThumbnails(orgId).catch((err) => {
          this._logger.warn(
            `Video thumbnail backfill failed; continuing with preview regen: ${(err as Error)?.message}`
          );
          return emptyThumbnailStats;
        }),
        this._fileService.backfillDesignMetadata(orgId).catch((err) => {
          this._logger.warn(
            `Design file metadata backfill failed; continuing with preview regen: ${(err as Error)?.message}`
          );
          return emptyMetadataStats;
        }),
      ]);
    }

    const [designs, templates] = await Promise.all([
      this._designRepository.findDesignsForPreviewRegen(
        orgId,
        targeted ? opts.designIds ?? [] : undefined
      ),
      this._designRepository.findTemplatesForPreviewRegen(
        orgId,
        targeted ? opts.templateIds ?? [] : undefined,
        opts.includeSystemTemplates ?? false
      ),
    ]);

    if (targeted && opts.forceSourceThumbnails) {
      const fileIds = new Set<string>();
      for (const row of [...designs, ...templates]) {
        const doc = row.doc as any;
        for (const output of doc?.outputs ?? []) {
          if (!('tracks' in output)) continue;
          for (const track of output.tracks) {
            if (track.type !== 'video') continue;
            for (const clip of track.clips) {
              if (clip.fileId) {
                fileIds.add(clip.fileId);
              } else if (clip.src) {
                try {
                  const file = await this._fileService.getFileByPath(orgId, clip.src);
                  if (file) fileIds.add(file.id);
                } catch (err) {
                  this._logger.warn(
                    `Could not resolve source video for ${row.id}: ${(err as Error)?.message}`
                  );
                }
              }
            }
          }
        }
      }
      thumbnailStats = await this._videoThumbnailService.repairThumbnails(
        orgId,
        [...fileIds]
      );
    }

    const run = async <T extends { id: string; doc: any }>(
      rows: T[],
      needsRegen: (row: T) => boolean,
      apply: (row: T, fileId: string) => Promise<unknown>,
      oldFileId: (row: T) => string | null | undefined
    ) => {
      const stats = { scanned: rows.length, regenerated: 0, skipped: 0, failed: 0 };
      const queue = rows.filter((row) => {
        if (isBlankDoc(row.doc) || !needsRegen(row)) {
          stats.skipped++;
          return false;
        }
        return true;
      });
      const CONCURRENCY = 2;
      let cursor = 0;
      const worker = async () => {
        while (cursor < queue.length) {
          const row = queue[cursor++];
          let fileId: string | null = null;
          let linked = false;
          try {
            const doc = this._designerDocService.validate(row.doc);
            const buffer = await this._designPreviewService.renderPreviewBuffer(doc, { orgId });
            fileId = await this._designPreviewService.uploadPreview(orgId, buffer);
            await apply(row, fileId);
            linked = true;
            await this._cleanupReplacedFile(orgId, oldFileId(row), fileId);
            stats.regenerated++;
          } catch (err) {
            if (fileId && !linked) {
              await this._cleanupReplacedFile(orgId, fileId, null);
            }
            stats.failed++;
            this._logger.warn(
              `Preview regen failed for ${row.id}: ${(err as Error)?.message}`
            );
          }
        }
      };
      await Promise.all(Array.from({ length: CONCURRENCY }, worker));
      return stats;
    };

    const designStats = await run(
      designs,
      (row) => targeted || (!row.previewFileId && !row.previewDataUrl) || (row.doc as any)?.mode === 'video',
      (row, fileId) => this._designRepository.update(row.id, orgId, { previewFileId: fileId }),
      (row) => row.previewFileId
    );
    const templateStats = await run(
      templates,
      (row) => targeted || !row.thumbnailFileId || (row.doc as any)?.mode === 'video',
      (row, fileId) =>
        row.organizationId === orgId
          ? this._designRepository.updateTemplate(row.id, orgId, { thumbnailFileId: fileId })
          : this._designRepository.setTemplateThumbnail(row.id, fileId),
      (row) => row.thumbnailFileId
    );
    return {
      videoThumbnails: thumbnailStats,
      designFileMetadata,
      designs: designStats,
      templates: templateStats,
    };
  }

  // Autosave mints a fresh thumbnail File on every save; the replaced one
  // would otherwise orphan and keep counting against the org storage quota.
  // Best-effort: a deletion failure must never fail the design/template write.
  private async _cleanupReplacedFile(
    orgId: string,
    previousFileId: string | null | undefined,
    nextFileId: string | null | undefined
  ) {
    if (!previousFileId || previousFileId === nextFileId) {
      return;
    }
    try {
      await this._fileService.softDelete(previousFileId, orgId);
    } catch (err) {
      this._logger.warn(
        `Could not delete replaced preview file ${previousFileId}: ${(err as Error)?.message}`
      );
    }
  }

  async placeAsset(
    orgId: string,
    doc: DesignerDoc,
    input: {
      url: string;
      outputIndex: number;
      name?: string;
      box?: Partial<{ x: number; y: number; width: number; height: number }>;
    }
  ): Promise<{ doc: DesignerDoc; fileId: string }> {
    const file = await this._fileService.importFromUrl(orgId, {
      url: input.url,
      name: input.name ?? 'placed-asset',
    });

    const op = this._designerDocService.buildPlaceImageOp({
      outputIndex: input.outputIndex,
      src: file.path,
      fileId: file.id,
      box: input.box,
    });

    const updated = this._designerDocService.applyOps(doc, [op]);
    return { doc: updated, fileId: file.id };
  }
}
