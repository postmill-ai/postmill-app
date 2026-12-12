import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Logger,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { FileInterceptor } from '@nestjs/platform-express';
import { Organization, User } from '@prisma/client';
import { GetOrgFromRequest } from '@postmill-ai/nestjs-libraries/user/org.from.request';
import { GetUserFromRequest } from '@postmill-ai/nestjs-libraries/user/user.from.request';
import { ApiOkResponse, ApiQuery, ApiTags } from '@nestjs/swagger';
import { DesignService } from '@postmill-ai/nestjs-libraries/database/prisma/design/design.service';
import { CheckPolicies } from '@postmill-ai/backend/services/auth/permissions/permissions.ability';
import {
  AuthorizationActions,
  Sections,
} from '@postmill-ai/backend/services/auth/permissions/permission.exception.class';
import { RequirePermission } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';
import { safeFetch } from '@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch';
import { readResponseCapped } from '@postmill-ai/nestjs-libraries/utils/capped-stream';
import { FileService } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.service';
import { DesignRenderService } from '@postmill-ai/nestjs-libraries/media/design-render/design-render.service';
import { BrandsService } from '@postmill-ai/nestjs-libraries/brands/brands.service';
import { DesignBulkService } from '@postmill-ai/nestjs-libraries/media/design-render/design-bulk.service';
import { VideoRenderService } from '@postmill-ai/nestjs-libraries/media/design-render/video-render.service';
import {
  FRAME_RENDERER_SCRIPT,
  escapeForScriptTag,
} from '@postmill-ai/nestjs-libraries/media/design-render/frame-renderer-script';
import { buildFramePage, fontLinksForOutput, fontPreloadsForOutput } from '@postmill-ai/nestjs-libraries/media/design-render/frame-page';
import { RenderDesignDto } from '@postmill-ai/nestjs-libraries/dtos/design/render.design.dto';
import { TextOutlinesDto } from '@postmill-ai/nestjs-libraries/dtos/design/text-outlines.dto';
import { textToOutlines } from '@postmill-ai/nestjs-libraries/media/design-render/text-outlines';
import { FontLoaderService } from '@postmill-ai/nestjs-libraries/media/design-render/font-loader.service';
import {
  RenderVideoDesignDto,
  RenderVideoStatusDto,
} from '@postmill-ai/nestjs-libraries/dtos/design/render-video.design.dto';
import { BulkGenerateDesignDto } from '@postmill-ai/nestjs-libraries/dtos/design/bulk.generate.design.dto';
import { BulkCreateDesignDto } from '@postmill-ai/nestjs-libraries/dtos/design/bulk-create.design.dto';
import { DesignBulkCreateService, bulkRowErrorDetail } from '@postmill-ai/nestjs-libraries/media/design-render/design-bulk-create.service';
import { applyBulkRow } from '@postmill-ai/nestjs-libraries/media/designer-doc/bulk-variables';
import { CreateDesignDto } from '@postmill-ai/nestjs-libraries/dtos/design/create-design.dto';
import { ConvertDesignToVideoDto } from '@postmill-ai/nestjs-libraries/dtos/design/convert-design-to-video.dto';
import { DesignVideoConversionService } from '@postmill-ai/nestjs-libraries/media/design-render/design-video-conversion.service';
import { ImportLibraryDesignDto } from '@postmill-ai/nestjs-libraries/dtos/design/import-library-design.dto';
import { UpdateDesignDto } from '@postmill-ai/nestjs-libraries/dtos/design/update-design.dto';
import { RegenPreviewsDto } from '@postmill-ai/nestjs-libraries/dtos/design/regen-previews.dto';
import { CreateDesignVersionDto } from '@postmill-ai/nestjs-libraries/dtos/design/create-design-version.dto';
import { CreateTemplateDto } from '@postmill-ai/nestjs-libraries/dtos/design/create-template.dto';
import { UpdateTemplateDto } from '@postmill-ai/nestjs-libraries/dtos/design/update-template.dto';
import {
  CreateTemplateFolderDto,
  MoveTemplateDto,
  UpdateTemplateFolderDto,
} from '@postmill-ai/nestjs-libraries/dtos/design/template-folder.dto';
import { ValidateDocDto } from '@postmill-ai/nestjs-libraries/dtos/design/validate-doc.dto';
import { GetFilesByIdsQueryDto } from '@postmill-ai/nestjs-libraries/dtos/file/get.files.query.dto';
import { ApplyOpsDto } from '@postmill-ai/nestjs-libraries/dtos/design/apply-ops.dto';
import { RenderProgressDto } from '@postmill-ai/nestjs-libraries/dtos/design/render-progress.dto';
import { reportRenderProgress, renderPayloadKey } from '@postmill-ai/nestjs-libraries/media/design-render/render-progress';
import { resolveRenderAsset, isSafeRenderAssetJobId, safeRenderAssetFileName } from '@postmill-ai/nestjs-libraries/media/design-render/render-assets';
import { parseByteRange } from '@postmill-ai/nestjs-libraries/media/design-render/render-asset-files';
import type { DesignerDoc } from '@postmill-ai/nestjs-libraries/media/design-render/design-render.types';
import { DesignerDocService } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.service';
import type { DesignerDocOp } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc-ops.schema';
import type { DesignerGallerySort } from '@postmill-ai/nestjs-libraries/media/designer-doc/template-category';
import { DesignExportService } from '@postmill-ai/nestjs-libraries/media/design-export/design-export.service';
import {
  DESIGN_IMPORT_MAX_BYTES,
  DesignImportValidationPipe,
} from '@postmill-ai/nestjs-libraries/upload/design-import.validation';
import type { Response } from 'express';
import * as fs from 'fs';
import { diskStorage } from 'multer';
import { tmpdir } from 'os';
import * as path from 'path';
import { ioRedis } from '@postmill-ai/nestjs-libraries/redis/redis.service';
import {
  mediaJobWebhookToken,
  verifyMediaJobWebhookToken,
} from '@postmill-ai/nestjs-libraries/media/media-job-token';

// Disk-spooled design-import uploads (up to 1 GB bundled .pdesign files) —
// same pattern as files.controller.ts.
const TMP_UPLOAD_DIR = path.join(tmpdir(), 'postmill-uploads');
try { fs.mkdirSync(TMP_UPLOAD_DIR, { recursive: true }); } catch {}

const galleryPage = (value?: string) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : 1;
};
const galleryLimit = (value?: string, fallback = 24) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 1 ? Math.min(100, Math.floor(parsed)) : fallback;
};
const galleryQuery = (value?: string) => value?.trim().slice(0, 200) || undefined;
const gallerySort = (value?: string): DesignerGallerySort | undefined =>
  value === 'newest' || value === 'name' || value === 'recent' ? value : undefined;
const previewOutputIndex = (value?: string) => {
  if (value === undefined) return 0;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new BadRequestException('Invalid template output index');
  }
  return parsed;
};

@ApiTags('Design')
@Controller('/media/designs')
export class DesignController {
  constructor(
    private _designService: DesignService,
    private _fileService: FileService,
    private _designRenderService: DesignRenderService,
    private _designBulkService: DesignBulkService,
    private _videoRenderService: VideoRenderService,
    private _designerDocService: DesignerDocService,
    private _fontLoaderService: FontLoaderService,
    private _designExportService: DesignExportService,
    private _designBulkCreateService: DesignBulkCreateService,
    private _designVideoConversionService: DesignVideoConversionService,
  ) {}

  @Get('/')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  @ApiQuery({
    name: 'limit',
    required: false,
    description: 'Maximum number of designs to return (1–100). Values above 100 are capped at 100. Defaults to 20.',
    schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
  })
  async list(
    @GetOrgFromRequest() org: Organization,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('query') query?: string,
    @Query('sort') sort?: string,
    @Query('group') group?: string,
    @GetUserFromRequest() user?: User,
  ) {
    return this._designService.listDesigns(
      org.id,
      galleryPage(page),
      galleryLimit(limit, 20),
      { query: galleryQuery(query), sort: gallerySort(sort), userId: user?.id },
      group === 'root',
    );
  }

  @Get('/batches')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  async listBatches(
    @GetOrgFromRequest() org: Organization,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this._designService.listBatches(org.id, Number(page) || 1, Number(limit) || 20);
  }

  @Get('/batches/:id')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  async getBatch(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
  ) {
    const batch = await this._designService.getBatch(org.id, id);
    if (!batch) throw new NotFoundException('Design batch not found');
    return batch;
  }

  @Get('/exported-formats')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  async getExportedFormatsBatch(
    @GetOrgFromRequest() org: Organization,
    @Query() query: GetFilesByIdsQueryDto,
  ) {
    const ids = [...new Set((query.ids || '').split(',').map((id) => id.trim()).filter(Boolean))];
    if (ids.length > 100) throw new BadRequestException('At most 100 file ids may be requested');
    return { results: await this._designService.getExportedFormatsBatch(org.id, ids) };
  }

  @Get('/exported-formats/:fileId')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  getExportedFormats(
    @GetOrgFromRequest() org: Organization,
    @Param('fileId') fileId: string,
  ) {
    return this._designService.getExportedFormats(org.id, fileId);
  }

  @Get('/:id')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  async get(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @GetUserFromRequest() user?: User,
  ) {
    return this._designService.getDesign(org.id, id, user?.id);
  }

  @Post('/')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  async create(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Body() body: CreateDesignDto,
  ) {
    return this._designService.createDesign(org.id, user.id, body);
  }

  @Post('/:id/convert-to-video')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  async convertToVideo(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Param('id') id: string,
    @Body() body: ConvertDesignToVideoDto,
    @Headers('x-idempotency-key') idempotencyKey?: string,
  ) {
    return this._designVideoConversionService.convertDesignToVideo(
      org.id,
      user.id,
      id,
      body.pageDurationMs,
      idempotencyKey,
    );
  }

  /**
   * Import a `.pdesign` (zip, format v1 or v2) or raw `.json` DesignerDoc as a
   * NEW design. Static segment declared before the parameterized `/:id` routes
   * so it can never be captured as an id. The pipe is bound to the FILE param
   * only — a method-scoped binding would run on org/body params too and reject
   * them (see files.controller.pipes.spec.ts). Disk-spooled (1 GB cap): v2
   * files bundle every referenced asset, so memory storage is not an option.
   */
  @Post('/import')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  @UseInterceptors(FileInterceptor('file', {
    storage: diskStorage({ destination: TMP_UPLOAD_DIR }),
    limits: { fileSize: DESIGN_IMPORT_MAX_BYTES },
  }))
  async import(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @UploadedFile(new DesignImportValidationPipe()) file: Express.Multer.File,
  ) {
    try {
      return await this._designService.importDesign(org.id, user.id, file);
    } finally {
      // The temp spool file is always removed, success or failure.
      if (file?.path) { try { await fs.promises.unlink(file.path); } catch { /* best-effort */ } }
    }
  }

  @Post('/import-library')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  async importLibrary(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Body() body: ImportLibraryDesignDto,
  ) {
    return this._designService.importLibraryDesign(org.id, user.id, body.fileId);
  }

  /**
   * Start an async `.pdesign` bundle export (format v2: doc + all referenced
   * assets + used custom fonts) — mirrors the render-video enqueue/poll
   * pattern. Returns the job id; poll GET /media/designs/export/:jobId.
   */
  @Post('/:id/export')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  async export(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Param('id') id: string,
  ) {
    return this._designExportService.enqueueExport(org.id, user.id, { kind: 'design', id });
  }

  /**
   * Poll a design-export job. The Designer polls this every 2s after enqueue —
   * the throttle override mirrors render-video status so the global 600/h
   * backstop doesn't eat the polls.
   */
  @Get('/export/:jobId')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  @Throttle({ default: { limit: 2000, ttl: 3600000 } })
  async getExportStatus(
    @GetOrgFromRequest() org: Organization,
    @Param('jobId') jobId: string,
  ) {
    const job = await this._designExportService.getJob(org.id, jobId);
    if (!job) throw new NotFoundException();
    let progress = 0;
    if (job.status === 'completed') {
      progress = 100;
    } else if (job.status === 'processing') {
      const reported = await this._designExportService.getProgress(jobId);
      progress =
        reported && reported.total > 0
          ? Math.min(99, Math.round((reported.done / reported.total) * 100))
          : 50;
    }
    return {
      id: job.id,
      status: job.status,
      artifactUrl: job.status === 'completed' ? job.artifactUrl : undefined,
      errorMessage: job.status === 'failed' ? job.error : undefined,
      progress,
    };
  }

  @Put('/:id')
  @CheckPolicies([AuthorizationActions.Update, Sections.MEDIA])
  @RequirePermission('media', 'update')
  async update(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: UpdateDesignDto,
  ) {
    return this._designService.updateDesign(org.id, id, body);
  }

  @Delete('/:id')
  @CheckPolicies([AuthorizationActions.Delete, Sections.MEDIA])
  @RequirePermission('media', 'delete')
  async delete(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
  ) {
    await this._designService.deleteDesign(org.id, id);
    return { success: true };
  }

  /** Bounded org maintenance, optionally targeted at explicit records. */
  @Post('/maintenance/regen-previews')
  @CheckPolicies([AuthorizationActions.Update, Sections.MEDIA])
  @RequirePermission('media', 'update')
  async regenPreviews(
    @GetOrgFromRequest() org: Organization,
    @Body() body?: RegenPreviewsDto,
  ) {
    return this._designService.regenPreviews(org.id, body ?? {});
  }

  // ── Version history ─────────────────────────────────────────────────────

  @Get('/:id/versions')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  async listVersions(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
  ) {
    return this._designService.listVersions(org.id, id);
  }

  @Post('/:id/versions')
  @CheckPolicies([AuthorizationActions.Update, Sections.MEDIA])
  @RequirePermission('media', 'update')
  async createVersion(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Param('id') id: string,
    @Body() body: CreateDesignVersionDto,
  ) {
    return this._designService.createVersion(org.id, user.id, id, body);
  }

  @Get('/:id/versions/:vid/preview')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  @ApiOkResponse({ content: { 'image/png': { schema: { type: 'string', format: 'binary' } } } })
  async getVersionPreview(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Param('vid') vid: string,
    @Res() res: Response,
  ): Promise<void> {
    const png = await this._designService.getVersionPreview(org.id, id, vid);
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'private, no-store');
    res.end(png);
  }

  @Get('/:id/versions/:vid')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  async getVersion(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Param('vid') vid: string,
  ) {
    return this._designService.getVersion(org.id, id, vid);
  }

  /**
   * Restore is non-destructive server-side: the live doc is snapshotted as an
   * auto version before the overwrite (see DesignService.restoreVersion).
   */
  @Post('/:id/versions/:vid/restore')
  @CheckPolicies([AuthorizationActions.Update, Sections.MEDIA])
  @RequirePermission('media', 'update')
  async restoreVersion(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Param('id') id: string,
    @Param('vid') vid: string,
  ) {
    return this._designService.restoreVersion(org.id, user.id, id, vid);
  }

  @Delete('/:id/versions/:vid')
  @CheckPolicies([AuthorizationActions.Delete, Sections.MEDIA])
  @RequirePermission('media', 'delete')
  async deleteVersion(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Param('vid') vid: string,
  ) {
    return this._designService.deleteVersion(org.id, id, vid);
  }

  @Post('/preview')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  @ApiOkResponse({ content: { 'image/png': { schema: { type: 'string', format: 'binary' } } } })
  async preview(
    @GetOrgFromRequest() org: Organization,
    @Body() body: ValidateDocDto,
    @Res() res: Response,
  ): Promise<void> {
    const png = await this._designService.renderPreview(org.id, body.doc);
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'private, no-store');
    res.end(png);
  }

  @Post('/render')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  async render(
    @GetOrgFromRequest() org: Organization,
    @Body() body: RenderDesignDto,
    @Res() res: Response,
  ): Promise<void> {
    const doc = this._designerDocService.validate(body.doc);
    const opts = { pixelRatio: body.pixelRatio, transparent: body.transparent, orgId: org.id };

    if (body.format === 'pdf') {
      const pdf = await this._designRenderService.renderPdf(doc, opts);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', 'inline; filename="design.pdf"');
      res.end(pdf);
      return;
    }

    const format = body.format ?? 'png';
    const rendered = await this._designRenderService.renderPageToFormat(
      doc,
      body.outputIndex ?? body.pageIndex ?? 0,
      opts,
      body.pageNumber ?? 0,
      format,
      body.quality,
    );
    res.setHeader('Content-Type', rendered.mime);
    res.setHeader('Content-Disposition', `inline; filename="design.${rendered.extension}"`);
    res.end(rendered.bytes);
  }

  /**
   * Text -> `path` elements.
   *
   * Server-side because glyph contours live in the font file's own tables and
   * no canvas API — browser or node — exposes them. The font is already on
   * disk: every family a render uses is downloaded and cached by
   * `FontLoaderService`.
   */
  @Post('/text-outlines')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  async textOutlines(
    @GetOrgFromRequest() org: Organization,
    @Body() body: TextOutlinesDto,
  ): Promise<{ elements: unknown[]; reason?: string }> {
    const el = body.element as any;
    if (el?.type !== 'text' || typeof el.text !== 'string' || !el.text) {
      return { elements: [], reason: 'not-text' };
    }
    // The element arrives as a free object (an unsaved edit has no id to load),
    // so it never passed the document schema — bound the fields that drive CPU.
    // One path element per glyph contour makes a megabyte of text a render
    // farm's worth of bezier extraction.
    if (
      el.text.length > 5000 ||
      !(el.width > 0) || el.width > 20000 ||
      !(el.height > 0) || el.height > 20000 ||
      (el.fontSize != null && !(el.fontSize > 0 && el.fontSize <= 2000))
    ) {
      return { elements: [], reason: 'out-of-bounds' };
    }

    const fontPath = await this._fontLoaderService.resolveFontFile(
      org.id,
      el.fontFamily || 'Arial',
      el.fontWeight || 400,
    );
    // A font we could not fetch, or one that only exists as WOFF2, yields
    // nothing and says so — rather than outlines in the wrong typeface.
    if (!fontPath) return { elements: [], reason: 'font-unavailable' };

    return {
      elements: await textToOutlines(el, { fontPath, perGlyph: body.perGlyph !== false }),
    };
  }

  @Post('/bulk-create')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  async bulkCreate(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Body() body: BulkCreateDesignDto,
  ) {
    return this._designBulkCreateService.enqueueBulkCreate(org.id, user.id, {
      doc: body.doc as any,
      rows: body.rows,
      nameBase: body.nameBase,
      folderId: body.folderId,
      sourceDesignId: body.sourceDesignId,
      sourceTemplateId: body.sourceTemplateId,
      sourceName: body.sourceName,
    });
  }

  @Get('/bulk-create/:jobId')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  @Throttle({ default: { limit: 2000, ttl: 3600000 } })
  async bulkCreateStatus(
    @GetOrgFromRequest() org: Organization,
    @Param('jobId') jobId: string,
  ) {
    const job = await this._designBulkCreateService.getJob(org.id, jobId);
    if (!job) throw new NotFoundException('Bulk Create job not found');
    return job;
  }

  @Post('/bulk-generate')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  async bulkGenerate(
    @GetOrgFromRequest() org: Organization,
    @Body() body: BulkGenerateDesignDto,
  ) {
    const doc = this._designerDocService.validate(body.doc);
    for (const [index, row] of body.rows.entries()) {
      const transformedDoc = applyBulkRow(doc, row);
      try {
        this._designerDocService.validate(transformedDoc);
      } catch (error) {
        throw new BadRequestException(
          `Row ${index + 1}: ${bulkRowErrorDetail(error, doc, transformedDoc, row)}`.slice(0, 1000)
        );
      }
    }
    const { images, truncated, totalRows } =
      await this._designBulkService.generateBatch(doc, body.rows, {
        orgId: org.id,
      });

    return {
      images: images.map(
        (buf) => `data:image/png;base64,${buf.toString('base64')}`,
      ),
      truncated,
      totalRows,
    };
  }

  @Post('/validate')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  async validateDoc(
    @Body() body: ValidateDocDto,
  ) {
    try {
      this._designerDocService.validate(body.doc);
      return { valid: true };
    } catch (err: any) {
      if (err?.getStatus?.() === 400) {
        return { valid: false, errors: err.response?.issues ?? err.response?.message ?? err.message };
      }
      throw err;
    }
  }

  @Post('/apply-ops')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  async applyOps(
    @Body() body: ApplyOpsDto,
  ) {
    const doc = this._designerDocService.validateStrict(body.doc);
    // The DTO types ops as Record<string, any>[]; applyOps strict-parses them
    // against DesignerDocOpsSchema on entry, so the cast is checked at runtime.
    const result = this._designerDocService.applyOps(doc, (body.ops ?? []) as DesignerDocOp[]);
    return { doc: result };
  }

  @Post('/render-video')
  @CheckPolicies(
    [AuthorizationActions.Create, Sections.MEDIA],
    [AuthorizationActions.Create, Sections.VIDEO_EXPORTS]
  )
  @RequirePermission('media', 'create')
  async renderVideo(
    @GetOrgFromRequest() org: Organization,
    @Body() body: RenderVideoDesignDto,
  ) {
    return this._videoRenderService.enqueueRender(org.id, body);
  }

  @Get('/render-video/:jobId')
  @ApiOkResponse({ type: RenderVideoStatusDto })
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  // The Designer export dialog polls this every 2s, once per queued output (1800/h per
  // job), far over the global per-handler/per-org backstop of 600/h.
  @Throttle({ default: { limit: 2000, ttl: 3600000 } })
  async getVideoRenderStatus(
    @GetOrgFromRequest() org: Organization,
    @Param('jobId') jobId: string,
  ): Promise<RenderVideoStatusDto> {
    const job = await this._videoRenderService.getJob(org.id, jobId);
    if (!job) throw new NotFoundException();
    let file: Awaited<ReturnType<FileService['getFileByPath']>> | null = null;
    if (job.status === 'completed' && job.artifactUrl) {
      file = await this._fileService.getFileByPath(org.id, job.artifactUrl);
    }
    const metadata =
      file?.metadata && typeof file.metadata === 'object' && !Array.isArray(file.metadata)
        ? file.metadata as Record<string, unknown>
        : {};
    const generatedPosterUrl =
      typeof metadata.generatedPosterUrl === 'string'
        ? metadata.generatedPosterUrl
        : file?.thumbnail || undefined;
    // Real frame-capture progress when the render has reported it (written to Redis by
    // the in-process capture loop or POSTed by the container worker); the 50 midpoint
    // stays as the fallback until the first report lands.
    let progress = 0;
    if (job.status === 'completed') {
      progress = 100;
    } else if (job.status === 'processing') {
      const reported = await this._videoRenderService.getRenderProgress(jobId);
      progress =
        reported && reported.total > 0
          ? Math.min(99, Math.round((reported.frame / reported.total) * 100))
          : 50;
    }
    return {
      id: job.id,
      status: job.status,
      artifactUrl: job.artifactUrl,
      fileId: file?.id,
      alt: file?.alt || '',
      thumbnailUrl: file?.thumbnail || undefined,
      generatedPosterUrl,
      thumbnailTimestamp: file?.thumbnailTimestamp ?? 0,
      errorMessage: job.status === 'failed' ? job.error : undefined,
      progress,
    };
  }
}

@ApiTags('Design Templates')
@Controller('/media/design-templates')
export class DesignTemplateController {
  private readonly _logger = new Logger(DesignTemplateController.name);

  constructor(
    private _designService: DesignService,
    private _videoRenderService: VideoRenderService,
    private _designExportService: DesignExportService,
  ) {}

  // ── Folder endpoints ─────────────────────────────────────────
  // Declared before '/:id' so the single-segment '/folders' route wins.

  @Get('/folders')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  async getFolderTree(@GetOrgFromRequest() org: Organization) {
    return this._designService.getFolderTree(org.id);
  }

  @Post('/folders')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  async createFolder(
    @GetOrgFromRequest() org: Organization,
    @Body() body: CreateTemplateFolderDto,
  ) {
    return this._designService.createFolder(org.id, body);
  }

  @Put('/folders/:id')
  @CheckPolicies([AuthorizationActions.Update, Sections.MEDIA])
  @RequirePermission('media', 'update')
  async updateFolder(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: UpdateTemplateFolderDto,
  ) {
    return this._designService.updateFolder(org.id, id, body);
  }

  @Delete('/folders/:id')
  @CheckPolicies([AuthorizationActions.Delete, Sections.MEDIA])
  @RequirePermission('media', 'delete')
  async deleteFolder(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    // force=true unfiles the folder's contents instead of rejecting (the FKs
    // are ON DELETE SET NULL); the default rejects a non-empty folder with a
    // readable 400.
    @Query('force') force?: string,
  ) {
    await this._designService.deleteFolder(org.id, id, force === 'true');
    return { success: true };
  }

  @Put('/:id/move')
  @CheckPolicies([AuthorizationActions.Update, Sections.MEDIA])
  @RequirePermission('media', 'update')
  async moveTemplate(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: MoveTemplateDto,
  ) {
    return this._designService.moveTemplate(org.id, id, body.folderId || null);
  }

  @Get('/')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  @ApiQuery({
    name: 'limit',
    required: false,
    description: 'Maximum number of templates to return (1–100). Values above 100 are capped at 100. Defaults to 24.',
    schema: { type: 'integer', minimum: 1, maximum: 100, default: 24 },
  })
  async list(
    @GetOrgFromRequest() org: Organization,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('brandId') brandId?: string,
    @Query('scope') scope?: 'org',
    @Query('query') query?: string,
    @Query('sort') sort?: string,
    @Query('folderId') folderId?: string,
    @Query('category') category?: string,
    @GetUserFromRequest() user?: User,
  ) {
    const options = {
      query: galleryQuery(query),
      sort: gallerySort(sort),
      folderId: folderId === 'none' ? null : folderId?.trim() || undefined,
      category: galleryQuery(category),
      userId: user?.id,
    };
    // No pagination params retains the historical plain-array response.
    if (page === undefined && limit === undefined) {
      return this._designService.listTemplates(org.id, undefined, undefined, brandId, scope, options);
    }
    return this._designService.listTemplates(
      org.id,
      galleryPage(page),
      galleryLimit(limit),
      brandId,
      scope,
      options,
    );
  }

  @Get('/:id/preview')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  @ApiQuery({ name: 'outputIndex', required: false, schema: { type: 'integer', minimum: 0, default: 0 } })
  @ApiOkResponse({ content: { 'image/png': { schema: { type: 'string', format: 'binary' } } } })
  async preview(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Res() res: Response,
    @Query('outputIndex') outputIndex?: string,
  ): Promise<void> {
    const png = await this._designService.renderTemplatePreview(
      org.id,
      id,
      previewOutputIndex(outputIndex),
    );
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'private, max-age=60');
    res.end(png);
  }

  @Get('/:id')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  async get(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
  ) {
    return this._designService.getTemplate(org.id, id);
  }

  /**
   * Start an async `.pdesign` bundle export of the template's doc (same job
   * pipeline as design export; poll GET /media/designs/export/:jobId).
   */
  @Post('/:id/export')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  async export(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Param('id') id: string,
  ) {
    return this._designExportService.enqueueExport(org.id, user.id, { kind: 'template', id });
  }

  @Put('/:id')
  @CheckPolicies([AuthorizationActions.Update, Sections.MEDIA])
  @RequirePermission('media', 'update')
  async update(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: UpdateTemplateDto,
  ) {
    const template = await this._designService.updateTemplate(org.id, id, body);
    this._enqueueAnimatedPreview(org.id, template);
    return template;
  }

  /**
   * Fire-and-forget: a video-mode template gets an animated WebP thumbnail
   * rendered in the background (no `video_export` credit). A failure must
   * never block or fail the template write — the static JPEG thumbnail saved
   * by the client stays as the fallback.
   */
  private _enqueueAnimatedPreview(
    orgId: string,
    template: { id: string; doc?: any } | null | undefined,
  ) {
    const doc = template?.doc;
    if (!template || doc?.mode !== 'video') return;
    const composition = doc?.outputs?.[0];
    if (!composition) return;
    this._videoRenderService
      .enqueueTemplatePreview(orgId, template.id, composition)
      .catch((err) =>
        this._logger.warn(
          `Animated preview enqueue failed for template ${template.id}: ${(err as Error).message}`,
        ),
      );
  }

  @Post('/')
  @CheckPolicies([AuthorizationActions.Create, Sections.MEDIA])
  @RequirePermission('media', 'create')
  async create(
    @GetOrgFromRequest() org: Organization,
    @Body() body: CreateTemplateDto,
  ) {
    const template = await this._designService.createTemplate({ organizationId: org.id, ...body });
    this._enqueueAnimatedPreview(org.id, template);
    return template;
  }

  @Delete('/:id')
  @CheckPolicies([AuthorizationActions.Delete, Sections.MEDIA])
  @RequirePermission('media', 'delete')
  async delete(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
  ) {
    await this._designService.deleteTemplate(org.id, id);
    return { success: true };
  }
}

@ApiTags('Designer Proxy')
@Controller('/media/designer')
export class DesignerProxyController {
  constructor(private _fileService: FileService) {}

  @Get('/proxy')
  @CheckPolicies([AuthorizationActions.Read, Sections.MEDIA])
  @RequirePermission('media', 'read')
  async proxyImage(
    @GetOrgFromRequest() org: Organization,
    @Query('fileId') fileId?: string,
    @Query('url') url?: string,
    @Res() res?: Response,
  ): Promise<void> {
    let targetUrl: string | undefined;

    if (fileId) {
      const file = await this._fileService.getFileById(org.id, fileId);
      if (!file) {
        if (!res) return;
        res.status(404).json({ error: 'File not found' });
        return;
      }
      targetUrl = file.path;
    } else if (url) {
      targetUrl = url;
    }

    if (!targetUrl) {
      if (!res) return;
      res.status(400).json({ error: 'fileId or url required' });
      return;
    }

    try {
      const upstream = await safeFetch(targetUrl);
      if (!upstream.ok) {
        if (!res) return;
        res.status(upstream.status).json({ error: 'Upstream fetch failed' });
        return;
      }

      const contentType =
        (upstream.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (!contentType.startsWith('image/')) {
        if (!res) return;
        res.status(400).json({ error: 'Not an image' });
        return;
      }

      const contentLength = upstream.headers.get('content-length');
      const maxSize = 20 * 1024 * 1024;
      if (contentLength && parseInt(contentLength) > maxSize) {
        if (!res) return;
        res.status(413).json({ error: 'Image too large' });
        return;
      }

      if (!res) return;

      // Chrome, Edge and Firefox cannot decode TIFF in an <img>, but sharp can.
      // Convert through the proxy so a TIFF picked on the canvas (including the
      // retry path in loadImage) renders everywhere; the stored bytes stay TIFF.
      if (contentType === 'image/tiff') {
        let source: Buffer;
        try {
          source = await readResponseCapped(upstream, maxSize, 'Image too large');
        } catch (err) {
          res.status((err as Error)?.message === 'Image too large' ? 413 : 502)
            .json({ error: (err as Error)?.message || 'Proxy fetch failed' });
          return;
        }
        try {
          const sharp = (await import('sharp')).default;
          const png = await sharp(source).png().toBuffer();
          res.setHeader('Content-Type', 'image/png');
          res.setHeader('Content-Length', png.length);
          res.setHeader('Cache-Control', 'public, max-age=86400');
          res.end(png);
        } catch {
          res.status(415).json({ error: 'Could not convert TIFF image' });
        }
        return;
      }

      res.setHeader('Content-Type', contentType);
      if (contentLength) {
        res.setHeader('Content-Length', contentLength);
      }
      res.setHeader('Cache-Control', 'public, max-age=86400');
      const reader = upstream.body?.getReader();
      if (reader) {
        const pump = async () => {
          while (true) {
            const { done, value } = await reader.read();
            if (done) {
              if (!res) return;
              res.end();
              return;
            }
            if (!res) return;
            res.write(value);
          }
        };
        pump().catch(() => { if (res) res.end(); });
      } else {
        res.end();
      }
    } catch {
      if (!res) return;
      res.status(502).json({ error: 'Proxy fetch failed' });
    }
  }
}

@ApiTags('Design Render')
@Controller('/media/designs')
export class DesignRenderFrameController {
  constructor(private _brandsService: BrandsService) {}

  /**
   * Progress sink for the container render worker — the pod has no Redis access, so
   * the worker POSTs {frame, total} here (throttled to every 10 frames / 2s, whichever
   * first). Same HMAC job token as render-frame; the org id is read from the render
   * payload. Public controller group (token-gated, no session) — the throttle override
   * keeps the global 600/h backstop from eating reports from a long render.
   */
  @Post('/render-progress/:jobId')
  @Throttle({ default: { limit: 3600, ttl: 3600000 } })
  async renderProgress(
    @Param('jobId') jobId: string,
    @Query('token') token: string,
    @Body() body: RenderProgressDto,
    @Res() res?: Response,
  ): Promise<void> {
    if (!res) return;
    const result = await reportRenderProgress(jobId, token || '', body.frame, body.total);
    if (result === 'not-found') {
      res.status(404).send('Render job not found');
      return;
    }
    if (result === 'forbidden') {
      res.status(403).send('Invalid render token');
      return;
    }
    res.status(204).end();
  }

  /**
   * Serves a render media asset pre-downloaded host-side into the job's workdir
   * (see design-render/render-assets.ts). Same HMAC job token as render-frame —
   * the render container carries no session, so the token rides the rewritten
   * URLs in the job payload. Single-range support: Chromium issues range
   * requests while seeking a <video>, and a 200-to-range fallback would make it
   * re-fetch whole clips. The throttle override keeps the global 600/h backstop
   * from starving parallel capture pages on a clip-heavy render. Both route
   * params are allowlist-validated (400) before they reach any path expression.
   */
  @Get('/render-asset/:jobId/:file')
  @Throttle({ default: { limit: 3600, ttl: 3600000 } })
  async renderAsset(
    @Param('jobId') jobId: string,
    @Param('file') fileName: string,
    @Query('token') token: string,
    @Headers('range') range: string | undefined,
    @Res() res?: Response,
  ): Promise<void> {
    if (!res) return;
    if (!isSafeRenderAssetJobId(jobId) || !safeRenderAssetFileName(fileName)) {
      res.status(400).send('Invalid render asset reference');
      return;
    }
    const asset = await resolveRenderAsset(jobId, fileName, token || '');
    if (asset.status !== 'ok') {
      res
        .status(asset.status === 'not-found' ? 404 : 403)
        .send(asset.status === 'not-found' ? 'Render asset not found' : 'Invalid render token');
      return;
    }

    res.setHeader('Content-Type', asset.contentType);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'no-store');

    const byteRange = parseByteRange(range, asset.size);
    if (byteRange.kind === 'unsatisfiable') {
      res.status(416).setHeader('Content-Range', `bytes */${asset.size}`).end();
      return;
    }
    if (byteRange.kind === 'partial') {
      const { start, end } = byteRange;
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${asset.size}`);
      res.setHeader('Content-Length', end - start + 1);
      fs.createReadStream(asset.filePath, { start, end }).pipe(res);
      return;
    }

    res.setHeader('Content-Length', asset.size);
    fs.createReadStream(asset.filePath).pipe(res);
  }

  @Get('/render-frame/:jobId')
  async renderFrame(
    @Param('jobId') jobId: string,
    @Query('token') token: string,
    @Query('frame') frame?: string,
    @Query('scale') scale?: string,
    @Query('fps') fps?: string,
    @Res() res?: Response,
  ): Promise<void> {
    if (!res) {
      return;
    }

    if (!token) {
      res.status(403).send('Missing render token');
      return;
    }

    const raw = await ioRedis.get(renderPayloadKey(jobId));
    if (!raw) {
      res.status(404).send('Render job not found');
      return;
    }

    let payload: any;
    try {
      payload = JSON.parse(raw);
    } catch {
      res.status(500).send('Invalid render payload');
      return;
    }

    const orgId = payload?.organizationId;
    if (!orgId || !verifyMediaJobWebhookToken(jobId, orgId, token)) {
      res.status(403).send('Invalid render token');
      return;
    }

    const output = { ...(payload.composition || {}) };
    const baseUrl =
      process.env.NEXT_PUBLIC_BACKEND_URL ||
      process.env.FRONTEND_URL ||
      'http://localhost:3000';
    const initialFrame = frame ? Number(frame) : undefined;

    // Export-time overrides ride query params (the capture service sets them
    // from the job's options) — the stored composition is never mutated.
    // Clamped here because the params are reachable by anyone with a token.
    const scaleNum = Number(scale);
    if (scale && Number.isFinite(scaleNum)) {
      output.renderScale = Math.max(0.25, Math.min(4, scaleNum));
    }
    const fpsNum = Number(fps);
    if (fps && Number.isFinite(fpsNum)) {
      output.fps = Math.max(1, Math.min(240, Math.round(fpsNum)));
    }

    // Org custom fonts join the catalog `<link>`s as @font-face rules — a
    // caption set in an uploaded brand font otherwise painted in Chromium's
    // default sans. The orgId came from the signed render payload, so this
    // read stays inside the rendering org's own font list.
    const customFonts = await this._brandsService.getCustomFonts(orgId, null).catch(() => []);

    const html = buildFramePage({
      outputLiteral: escapeForScriptTag(output),
      baseUrlLiteral: escapeForScriptTag(baseUrl),
      baseUrl,
      script: FRAME_RENDERER_SCRIPT,
      initialFrame,
      fontLinks: fontLinksForOutput(output, customFonts),
      fontPreloads: fontPreloadsForOutput(output, customFonts),
    });

    // The frame page pulls clip media cross-origin (uploads/CDN hosts) into a
    // canvas, so helmet's default CSP (default-src 'self', no media-src) would
    // block the render. Replace it with a scoped policy for this page only.
    // 'self' covers the pre-downloaded render assets (render-asset route,
    // same-origin): in production they already match `https:`, but a dev
    // backend serves the page over http, where `https:` would block them.
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' https://fonts.googleapis.com; " +
        "img-src 'self' https: data: blob:; media-src 'self' https: data: blob:; font-src https://fonts.gstatic.com https: data:; " +
        "connect-src https: 'self'; worker-src blob:",
    );
    res.setHeader('Content-Type', 'text/html');
    res.send(html);
  }
}
