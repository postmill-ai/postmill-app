import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CHECK_POLICIES_KEY } from '@postmill-ai/backend/services/auth/permissions/permissions.ability';
import { REQUIRE_PERMISSION_KEY } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';
import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { RouteParamtypes } from '@nestjs/common/enums/route-paramtypes.enum';
import { DesignImportValidationPipe } from '@postmill-ai/nestjs-libraries/upload/design-import.validation';
import { ImportLibraryDesignDto } from '@postmill-ai/nestjs-libraries/dtos/design/import-library-design.dto';
import { ConvertDesignToVideoDto } from '@postmill-ai/nestjs-libraries/dtos/design/convert-design-to-video.dto';
import { validate } from 'class-validator';
import {
  AuthorizationActions,
  Sections,
} from '@postmill-ai/backend/services/auth/permissions/permission.exception.class';

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/design/design.service', () => ({
  DesignService: class {},
}));

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/file/file.service', () => ({
  FileService: class {},
}));

vi.mock('@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch', () => ({
  safeFetch: vi.fn(),
}));

vi.mock('@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.service', () => ({
  DesignerDocService: class {},
}));

vi.mock('@postmill-ai/nestjs-libraries/media/design-export/design-export.service', () => ({
  DesignExportService: class {},
}));

vi.mock('@postmill-ai/nestjs-libraries/media/design-render/design-bulk-create.service', async (importOriginal) => ({
  ...await importOriginal(),
  DesignBulkCreateService: class {},
}));

vi.mock('@postmill-ai/nestjs-libraries/media/design-render/render-progress', () => ({
  reportRenderProgress: vi.fn(),
  renderPayloadKey: (jobId: string) => `video-render:payload:${jobId}`,
}));

vi.mock('@postmill-ai/nestjs-libraries/media/design-render/render-assets', () => ({
  resolveRenderAsset: vi.fn(),
  isSafeRenderAssetJobId: (jobId: string) => /^[a-z0-9]{20,40}$/i.test(jobId),
  safeRenderAssetFileName: (fileName: string) => {
    const match = /^asset-(\d+)\.([a-z0-9]{1,16})$/.exec(fileName);
    return match ? `asset-${match[1]}.${match[2]}` : null;
  },
}));

import { BadRequestException, NotFoundException, ValidationPipe } from '@nestjs/common';
import {
  DesignController,
  DesignerProxyController,
  DesignRenderFrameController,
  DesignTemplateController,
} from './design.controller';
import { safeFetch } from '@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch';
import { reportRenderProgress } from '@postmill-ai/nestjs-libraries/media/design-render/render-progress';
import { resolveRenderAsset } from '@postmill-ai/nestjs-libraries/media/design-render/render-assets';
import { PassThrough, Writable } from 'stream';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const org = { id: 'org-1' } as any;
const user = { id: 'user-1' } as any;
const emptyTemplateGalleryOptions = {
  query: undefined,
  sort: undefined,
  folderId: undefined,
  category: undefined,
  userId: undefined,
};

describe('DesignController', () => {
  let designService: {
    listDesigns: ReturnType<typeof vi.fn>;
    listBatches: ReturnType<typeof vi.fn>;
    getBatch: ReturnType<typeof vi.fn>;
    getDesign: ReturnType<typeof vi.fn>;
    getExportedFormats: ReturnType<typeof vi.fn>;
    getExportedFormatsBatch: ReturnType<typeof vi.fn>;
    createDesign: ReturnType<typeof vi.fn>;
    updateDesign: ReturnType<typeof vi.fn>;
    deleteDesign: ReturnType<typeof vi.fn>;
    listTemplates: ReturnType<typeof vi.fn>;
    getTemplate: ReturnType<typeof vi.fn>;
    renderTemplatePreview: ReturnType<typeof vi.fn>;
    createTemplate: ReturnType<typeof vi.fn>;
    deleteTemplate: ReturnType<typeof vi.fn>;
    getFolderTree: ReturnType<typeof vi.fn>;
    createFolder: ReturnType<typeof vi.fn>;
    updateFolder: ReturnType<typeof vi.fn>;
    deleteFolder: ReturnType<typeof vi.fn>;
    moveTemplate: ReturnType<typeof vi.fn>;
    regenPreviews: ReturnType<typeof vi.fn>;
    importDesign: ReturnType<typeof vi.fn>;
    importLibraryDesign: ReturnType<typeof vi.fn>;
    getVersionPreview: ReturnType<typeof vi.fn>;
    renderPreview: ReturnType<typeof vi.fn>;
  };
  let designExportService: {
    enqueueExport: ReturnType<typeof vi.fn>;
    getJob: ReturnType<typeof vi.fn>;
    getProgress: ReturnType<typeof vi.fn>;
  };
  let designBulkCreateService: {
    enqueueBulkCreate: ReturnType<typeof vi.fn>;
    getJob: ReturnType<typeof vi.fn>;
  };
  let fileService: {
    getFileById: ReturnType<typeof vi.fn>;
  };
  let designerDocService: {
    validate: ReturnType<typeof vi.fn>;
    validateStrict: ReturnType<typeof vi.fn>;
    applyOps: ReturnType<typeof vi.fn>;
  };
  let designVideoConversionService: {
    convertDesignToVideo: ReturnType<typeof vi.fn>;
  };
  let controller: DesignController;
  let templateController: DesignTemplateController;

  beforeEach(() => {
    designService = {
      listDesigns: vi.fn(),
      listBatches: vi.fn(),
      getBatch: vi.fn(),
      getDesign: vi.fn(),
      getExportedFormats: vi.fn(),
      getExportedFormatsBatch: vi.fn(),
      createDesign: vi.fn(),
      updateDesign: vi.fn(),
      deleteDesign: vi.fn(),
      listTemplates: vi.fn(),
      getTemplate: vi.fn(),
      renderTemplatePreview: vi.fn(),
      createTemplate: vi.fn(),
      deleteTemplate: vi.fn(),
      getFolderTree: vi.fn(),
      createFolder: vi.fn(),
      updateFolder: vi.fn(),
      deleteFolder: vi.fn(),
      moveTemplate: vi.fn(),
      regenPreviews: vi.fn(),
      importDesign: vi.fn(),
      importLibraryDesign: vi.fn(),
      getVersionPreview: vi.fn(),
      renderPreview: vi.fn(),
    };
    designExportService = {
      enqueueExport: vi.fn(),
      getJob: vi.fn(),
      getProgress: vi.fn(),
    };
    designBulkCreateService = {
      enqueueBulkCreate: vi.fn(),
      getJob: vi.fn(),
    };
    fileService = {
      getFileById: vi.fn(),
    };
    designerDocService = {
      validate: vi.fn(),
      validateStrict: vi.fn(),
      applyOps: vi.fn(),
    };
    designVideoConversionService = {
      convertDesignToVideo: vi.fn(),
    };
    controller = new DesignController(
      designService as any,
      fileService as any,
      {} as any,
      {} as any,
      {} as any,
      designerDocService as any,
      {} as any,
      designExportService as any,
      designBulkCreateService as any,
      designVideoConversionService as any
    );
    templateController = new DesignTemplateController(designService as any, {} as any, designExportService as any);
  });

  describe('policy and RBAC metadata', () => {
    it(' DesignController list is gated on media:read and MEDIA read policy', () => {
      const policies = Reflect.getMetadata(
        CHECK_POLICIES_KEY,
        DesignController.prototype.list
      );
      expect(policies).toEqual([
        [AuthorizationActions.Read, Sections.MEDIA],
      ]);
      expect(
        Reflect.getMetadata(REQUIRE_PERMISSION_KEY, DesignController.prototype.list)
      ).toEqual({ resource: 'media', action: 'read' });
    });

    it(' DesignController get is gated on media:read and MEDIA read policy', () => {
      expect(
        Reflect.getMetadata(REQUIRE_PERMISSION_KEY, DesignController.prototype.get)
      ).toEqual({ resource: 'media', action: 'read' });
    });

    it(' DesignController create is gated on media:create and MEDIA create policy', () => {
      const policies = Reflect.getMetadata(
        CHECK_POLICIES_KEY,
        DesignController.prototype.create
      );
      expect(policies).toEqual([
        [AuthorizationActions.Create, Sections.MEDIA],
      ]);
      expect(
        Reflect.getMetadata(REQUIRE_PERMISSION_KEY, DesignController.prototype.create)
      ).toEqual({ resource: 'media', action: 'create' });
    });

    it(' DesignController update is gated on media:update and MEDIA update policy', () => {
      expect(
        Reflect.getMetadata(REQUIRE_PERMISSION_KEY, DesignController.prototype.update)
      ).toEqual({ resource: 'media', action: 'update' });
    });

    it(' DesignController delete is gated on media:delete and MEDIA delete policy', () => {
      expect(
        Reflect.getMetadata(REQUIRE_PERMISSION_KEY, DesignController.prototype.delete)
      ).toEqual({ resource: 'media', action: 'delete' });
    });

    it(' DesignTemplateController list is gated on media:read', () => {
      expect(
        Reflect.getMetadata(
          REQUIRE_PERMISSION_KEY,
          DesignTemplateController.prototype.list
        )
      ).toEqual({ resource: 'media', action: 'read' });
    });

    it(' DesignTemplateController create is gated on media:create', () => {
      expect(
        Reflect.getMetadata(
          REQUIRE_PERMISSION_KEY,
          DesignTemplateController.prototype.create
        )
      ).toEqual({ resource: 'media', action: 'create' });
    });

    it(' DesignTemplateController delete is gated on media:delete', () => {
      expect(
        Reflect.getMetadata(
          REQUIRE_PERMISSION_KEY,
          DesignTemplateController.prototype.delete
        )
      ).toEqual({ resource: 'media', action: 'delete' });
    });

    it(' validateDoc is gated on media:read', () => {
      expect(
        Reflect.getMetadata(
          REQUIRE_PERMISSION_KEY,
          DesignController.prototype.validateDoc
        )
      ).toEqual({ resource: 'media', action: 'read' });
    });

    it(' applyOps is gated on media:create', () => {
      expect(
        Reflect.getMetadata(
          REQUIRE_PERMISSION_KEY,
          DesignController.prototype.applyOps
        )
      ).toEqual({ resource: 'media', action: 'create' });
    });

    it(' DesignController import is gated on media:create and MEDIA create policy', () => {
      expect(
        Reflect.getMetadata(CHECK_POLICIES_KEY, DesignController.prototype.import)
      ).toEqual([[AuthorizationActions.Create, Sections.MEDIA]]);
      expect(
        Reflect.getMetadata(REQUIRE_PERMISSION_KEY, DesignController.prototype.import)
      ).toEqual({ resource: 'media', action: 'create' });
    });

    it(' DesignController export is gated on media:read and MEDIA read policy', () => {
      expect(
        Reflect.getMetadata(CHECK_POLICIES_KEY, DesignController.prototype.export)
      ).toEqual([[AuthorizationActions.Read, Sections.MEDIA]]);
      expect(
        Reflect.getMetadata(REQUIRE_PERMISSION_KEY, DesignController.prototype.export)
      ).toEqual({ resource: 'media', action: 'read' });
    });

    it(' DesignController getExportStatus is gated on media:read', () => {
      expect(
        Reflect.getMetadata(REQUIRE_PERMISSION_KEY, DesignController.prototype.getExportStatus)
      ).toEqual({ resource: 'media', action: 'read' });
    });

    it(' DesignTemplateController export is gated on media:read', () => {
      expect(
        Reflect.getMetadata(REQUIRE_PERMISSION_KEY, DesignTemplateController.prototype.export)
      ).toEqual({ resource: 'media', action: 'read' });
    });
  });

  describe('GET /media/designs', () => {
    it('lists designs with pagination defaults', async () => {
      const result = { designs: [{ id: 'd1' }], total: 1, page: 1, limit: 20 };
      designService.listDesigns.mockResolvedValue(result);

      expect(await controller.list(org)).toBe(result);
      expect(designService.listDesigns).toHaveBeenCalledWith('org-1', 1, 20, { query: undefined, sort: undefined, userId: undefined }, false);
    });

    it('passes explicit page and limit', async () => {
      designService.listDesigns.mockResolvedValue({ designs: [], total: 0, page: 2, limit: 10 });

      await controller.list(org, '2', '10');
      expect(designService.listDesigns).toHaveBeenCalledWith('org-1', 2, 10, { query: undefined, sort: undefined, userId: undefined }, false);
    });

    it('passes bounded search and recent sort with the current user', async () => {
      designService.listDesigns.mockResolvedValue({ designs: [], total: 0, page: 1, limit: 100 });
      await controller.list(org, '1', '500', `  ${'x'.repeat(210)}  `, 'recent', undefined, user);
      expect(designService.listDesigns).toHaveBeenCalledWith('org-1', 1, 100, {
        query: 'x'.repeat(200), sort: 'recent', userId: 'user-1',
      }, false);
    });

    it('uses the opt-in root grouping without changing the default list', async () => {
      designService.listDesigns.mockResolvedValue({ designs: [], total: 0 });

      await controller.list(org, '1', '50', undefined, undefined, 'root');

      expect(designService.listDesigns).toHaveBeenCalledWith('org-1', 1, 50, {
        query: undefined, sort: undefined, userId: undefined,
      }, true);
    });
  });

  describe('GET /media/designs/batches', () => {
    it('lists and reads batches with media-read gates', async () => {
      designService.listBatches.mockResolvedValue({ batches: [], total: 0 });
      designService.getBatch.mockResolvedValue({ id: 'batch-1', designs: [] });

      expect(await controller.listBatches(org, '2', '10')).toEqual({ batches: [], total: 0 });
      expect(await controller.getBatch(org, 'batch-1')).toEqual({ id: 'batch-1', designs: [] });
      expect(designService.listBatches).toHaveBeenCalledWith('org-1', 2, 10);
      expect(designService.getBatch).toHaveBeenCalledWith('org-1', 'batch-1');
      expect(Reflect.getMetadata(REQUIRE_PERMISSION_KEY, DesignController.prototype.listBatches))
        .toEqual({ resource: 'media', action: 'read' });
      expect(Reflect.getMetadata(REQUIRE_PERMISSION_KEY, DesignController.prototype.getBatch))
        .toEqual({ resource: 'media', action: 'read' });
    });

    it('returns 404 for a batch outside the org', async () => {
      designService.getBatch.mockResolvedValue(null);
      await expect(controller.getBatch(org, 'foreign')).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('GET /media/designs/exported-formats/:fileId', () => {
    it('delegates with the organization and applies media-read gates', async () => {
      const formats = { design: null, sourceFileId: 'file-1', sourceOutputId: null, formats: [] };
      designService.getExportedFormats.mockResolvedValue(formats);

      await expect(controller.getExportedFormats(org, 'file-1')).resolves.toBe(formats);
      expect(designService.getExportedFormats).toHaveBeenCalledWith('org-1', 'file-1');
      expect(Reflect.getMetadata(REQUIRE_PERMISSION_KEY, DesignController.prototype.getExportedFormats))
        .toEqual({ resource: 'media', action: 'read' });
      expect(Reflect.getMetadata(CHECK_POLICIES_KEY, DesignController.prototype.getExportedFormats))
        .toEqual([[AuthorizationActions.Read, Sections.MEDIA]]);
    });
  });

  describe('GET /media/designs/exported-formats', () => {
    it('deduplicates ids, delegates with the organization, and applies media-read gates', async () => {
      const results = { plain: { design: null, sourceFileId: 'plain', sourceOutputId: null, formats: [] } };
      designService.getExportedFormatsBatch.mockResolvedValue(results);

      await expect(controller.getExportedFormatsBatch(org, { ids: ' plain,design-1,plain,, ' }))
        .resolves.toEqual({ results });
      expect(designService.getExportedFormatsBatch).toHaveBeenCalledWith('org-1', ['plain', 'design-1']);
      expect(Reflect.getMetadata(REQUIRE_PERMISSION_KEY, DesignController.prototype.getExportedFormatsBatch))
        .toEqual({ resource: 'media', action: 'read' });
      expect(Reflect.getMetadata(CHECK_POLICIES_KEY, DesignController.prototype.getExportedFormatsBatch))
        .toEqual([[AuthorizationActions.Read, Sections.MEDIA]]);
    });

    it('rejects more than 100 ids', async () => {
      const ids = Array.from({ length: 101 }, (_, index) => `file-${index}`).join(',');
      await expect(controller.getExportedFormatsBatch(org, { ids })).rejects.toBeInstanceOf(BadRequestException);
      expect(designService.getExportedFormatsBatch).not.toHaveBeenCalled();
    });
  });

  describe('GET /media/designs/:id', () => {
    it('returns the org-scoped design', async () => {
      const design = { id: 'd1', name: 'Hero' };
      designService.getDesign.mockResolvedValue(design);

      expect(await controller.get(org, 'd1')).toBe(design);
      expect(designService.getDesign).toHaveBeenCalledWith('org-1', 'd1', undefined);
    });
  });

  describe('POST /media/designs/import', () => {
    it('binds DesignImportValidationPipe to the FILE param (not method scope)', () => {
      const args =
        Reflect.getMetadata(ROUTE_ARGS_METADATA, DesignController, 'import') ?? {};
      const fileEntries = Object.entries(args).filter(([key]) =>
        key.startsWith(`${RouteParamtypes.FILE}:`)
      );
      expect(fileEntries).toHaveLength(1);
      expect(
        (fileEntries[0][1] as any).pipes.some(
          (p: unknown) => p instanceof DesignImportValidationPipe
        )
      ).toBe(true);
    });

    it('delegates to importDesign with the org, user and uploaded file', async () => {
      const file = { originalname: 'party.pdesign', buffer: Buffer.from('zip') } as any;
      const created = { id: 'd9', name: 'Party' };
      designService.importDesign.mockResolvedValue(created);

      expect(await controller.import(org, user, file)).toBe(created);
      expect(designService.importDesign).toHaveBeenCalledWith('org-1', 'user-1', file);
    });

    it('propagates the dedicated 400 for a newer-version file', async () => {
      designService.importDesign.mockRejectedValue(
        new BadRequestException(
          'This design was saved by a newer version of Postmill (document v10, supported up to v9)'
        )
      );

      await expect(
        controller.import(org, user, { buffer: Buffer.from('x') } as any)
      ).rejects.toThrow(/newer version of Postmill/);
    });
  });

  describe('POST /media/designs/import-library', () => {
    it('is gated on media:create and MEDIA create policy', () => {
      expect(Reflect.getMetadata(
        CHECK_POLICIES_KEY,
        DesignController.prototype.importLibrary
      )).toEqual([[AuthorizationActions.Create, Sections.MEDIA]]);
      expect(Reflect.getMetadata(
        REQUIRE_PERMISSION_KEY,
        DesignController.prototype.importLibrary
      )).toEqual({ resource: 'media', action: 'create' });
    });

    it('validates fileId and rejects undeclared body fields', async () => {
      expect(await validate(Object.assign(new ImportLibraryDesignDto(), { fileId: 'file-1' })))
        .toHaveLength(0);
      expect(await validate(Object.assign(new ImportLibraryDesignDto(), { fileId: '' })))
        .not.toHaveLength(0);
      const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true });
      await expect(pipe.transform(
        { fileId: 'file-1', designId: 'not-allowed' },
        { type: 'body', metatype: ImportLibraryDesignDto }
      )).rejects.toBeInstanceOf(BadRequestException);
    });

    it('delegates to the snapshot import and returns the new design', async () => {
      const created = { id: 'new-design', name: 'Snapshot' };
      designService.importLibraryDesign.mockResolvedValue(created);

      await expect(controller.importLibrary(org, user, { fileId: 'file-1' }))
        .resolves.toBe(created);
      expect(designService.importLibraryDesign).toHaveBeenCalledWith(
        'org-1',
        'user-1',
        'file-1'
      );
    });
  });

  describe('POST /media/designs/:id/export (async bundle job)', () => {
    it('enqueues a design export job and returns its id', async () => {
      designExportService.enqueueExport.mockResolvedValue({ id: 'job-1', status: 'pending' });

      const res = await controller.export(org, user, 'd1');

      expect(res).toEqual({ id: 'job-1', status: 'pending' });
      expect(designExportService.enqueueExport).toHaveBeenCalledWith('org-1', 'user-1', {
        kind: 'design',
        id: 'd1',
      });
    });
  });

  describe('GET /media/designs/export/:jobId (status polling)', () => {
    it('404s for a job the org cannot see', async () => {
      designExportService.getJob.mockResolvedValue(null);
      await expect(controller.getExportStatus(org, 'job-x')).rejects.toBeInstanceOf(NotFoundException);
      expect(designExportService.getJob).toHaveBeenCalledWith('org-1', 'job-x');
    });

    it('returns completed status with the artifact URL', async () => {
      designExportService.getJob.mockResolvedValue({
        id: 'job-1',
        status: 'completed',
        artifactUrl: 'https://host.test/uploads/org-1/artifact.zip',
      });

      const out = await controller.getExportStatus(org, 'job-1');
      expect(out).toEqual({
        id: 'job-1',
        status: 'completed',
        artifactUrl: 'https://host.test/uploads/org-1/artifact.zip',
        errorMessage: undefined,
        progress: 100,
      });
    });

    it('maps real asset progress while processing', async () => {
      designExportService.getJob.mockResolvedValue({ id: 'job-1', status: 'processing' });
      designExportService.getProgress.mockResolvedValue({ done: 3, total: 12, updatedAt: 1 });

      const out = await controller.getExportStatus(org, 'job-1');
      expect(out.progress).toBe(25);
    });

    it('surfaces the job failure message', async () => {
      designExportService.getJob.mockResolvedValue({
        id: 'job-1',
        status: 'failed',
        error: 'Design assets exceed the 1 GB export ceiling',
      });

      const out = await controller.getExportStatus(org, 'job-1');
      expect(out).toMatchObject({ status: 'failed', errorMessage: 'Design assets exceed the 1 GB export ceiling' });
    });
  });

  describe('POST /media/design-templates/:id/export (async bundle job)', () => {
    it('enqueues a template export job', async () => {
      designExportService.enqueueExport.mockResolvedValue({ id: 'job-2', status: 'pending' });

      const res = await templateController.export(org, user, 't1');

      expect(res).toEqual({ id: 'job-2', status: 'pending' });
      expect(designExportService.enqueueExport).toHaveBeenCalledWith('org-1', 'user-1', {
        kind: 'template',
        id: 't1',
      });
    });
  });

  describe('POST /media/designs', () => {
    it('creates a design scoped to the org and user', async () => {
      const body = {
        name: 'New Design',
        doc: { version: 1 },
        width: 1080,
        height: 1080,
        previewDataUrl: 'data:image/png;base64,abc',
        campaignId: 'camp-1',
      };
      const created = { id: 'd1', ...body };
      designService.createDesign.mockResolvedValue(created);

      expect(await controller.create(org, user, body)).toBe(created);
      expect(designService.createDesign).toHaveBeenCalledWith('org-1', 'user-1', body);
    });
  });

  describe('POST /media/designs/:id/convert-to-video', () => {
    it('is gated on media:create and delegates with the stable idempotency key', async () => {
      expect(Reflect.getMetadata(
        CHECK_POLICIES_KEY,
        DesignController.prototype.convertToVideo,
      )).toEqual([[AuthorizationActions.Create, Sections.MEDIA]]);
      expect(Reflect.getMetadata(
        REQUIRE_PERMISSION_KEY,
        DesignController.prototype.convertToVideo,
      )).toEqual({ resource: 'media', action: 'create' });

      const converted = { design: { id: 'video-1' }, summary: { totalPages: 1 } };
      designVideoConversionService.convertDesignToVideo.mockResolvedValue(converted);
      expect(await controller.convertToVideo(
        org,
        user,
        'source-1',
        { pageDurationMs: 5000 },
        'attempt-1',
      )).toBe(converted);
      expect(designVideoConversionService.convertDesignToVideo).toHaveBeenCalledWith(
        'org-1', 'user-1', 'source-1', 5000, 'attempt-1',
      );
    });

    it('validates the page duration bounds', async () => {
      expect(await validate(Object.assign(new ConvertDesignToVideoDto(), { pageDurationMs: 5000 })))
        .toHaveLength(0);
      expect(await validate(Object.assign(new ConvertDesignToVideoDto(), { pageDurationMs: 99 })))
        .not.toHaveLength(0);
      expect(await validate(Object.assign(new ConvertDesignToVideoDto(), { pageDurationMs: 5000.5 })))
        .not.toHaveLength(0);
      expect(await validate(Object.assign(new ConvertDesignToVideoDto(), { pageDurationMs: 180001 })))
        .not.toHaveLength(0);
    });
  });

  describe('PUT /media/designs/:id', () => {
    it('updates the design and returns the result', async () => {
      const body = { name: 'Updated' };
      const updated = { id: 'd1', name: 'Updated' };
      designService.updateDesign.mockResolvedValue(updated);

      expect(await controller.update(org, 'd1', body)).toBe(updated);
      expect(designService.updateDesign).toHaveBeenCalledWith('org-1', 'd1', body);
    });
  });

  describe('DELETE /media/designs/:id', () => {
    it('deletes the design and reports success', async () => {
      designService.deleteDesign.mockResolvedValue({ id: 'd1' });

      expect(await controller.delete(org, 'd1')).toEqual({ success: true });
      expect(designService.deleteDesign).toHaveBeenCalledWith('org-1', 'd1');
    });
  });

  describe('POST /media/designs/validate', () => {
    it('returns valid:true when the doc passes lenient validation', async () => {
      const doc = { mode: 'image', outputs: [] } as any;
      designerDocService.validate.mockReturnValue(doc);

      expect(await controller.validateDoc({ doc })).toEqual({ valid: true });
      expect(designerDocService.validate).toHaveBeenCalledWith(doc);
    });

    it('returns valid:false with errors when validation throws BadRequestException', async () => {
      const err = new BadRequestException({
        message: 'Invalid DesignerDoc',
        issues: [{ path: ['outputs'], message: 'Required' }],
      });
      designerDocService.validate.mockImplementation(() => {
        throw err;
      });

      expect(await controller.validateDoc({ doc: {} })).toEqual({
        valid: false,
        errors: [{ path: ['outputs'], message: 'Required' }],
      });
    });
  });

  describe('POST /media/designs/apply-ops', () => {
    it('returns the transformed doc after strict validation and ops', async () => {
      const doc = { mode: 'image', outputs: [] } as any;
      const ops = [{ op: 'setDoc', doc }];
      const transformed = { mode: 'image', outputs: [{ id: 'out-1' }] };
      designerDocService.validateStrict.mockReturnValue(doc);
      designerDocService.applyOps.mockReturnValue(transformed);

      expect(await controller.applyOps({ doc, ops })).toEqual({ doc: transformed });
      expect(designerDocService.validateStrict).toHaveBeenCalledWith(doc);
      expect(designerDocService.applyOps).toHaveBeenCalledWith(doc, ops);
    });

    it('propagates BadRequestException from strict validation', async () => {
      designerDocService.validateStrict.mockImplementation(() => {
        throw new BadRequestException('bad doc');
      });

      await expect(controller.applyOps({ doc: {}, ops: [] })).rejects.toThrow(
        BadRequestException
      );
    });
  });

  describe('GET /media/designs/:id/versions/:vid/preview', () => {
    it('uses media-read gates and returns the org-scoped PNG without caching', async () => {
      const png = Buffer.from('version-png');
      designService.getVersionPreview.mockResolvedValue(png);
      const res = { setHeader: vi.fn(), end: vi.fn() } as any;

      await controller.getVersionPreview(org, 'd1', 'v1', res);

      expect(designService.getVersionPreview).toHaveBeenCalledWith('org-1', 'd1', 'v1');
      expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'image/png');
      expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
      expect(res.end).toHaveBeenCalledWith(png);
      expect(Reflect.getMetadata(CHECK_POLICIES_KEY, DesignController.prototype.getVersionPreview)).toEqual([
        [AuthorizationActions.Read, Sections.MEDIA],
      ]);
      expect(Reflect.getMetadata(REQUIRE_PERMISSION_KEY, DesignController.prototype.getVersionPreview)).toEqual({
        resource: 'media', action: 'read',
      });
    });
  });

  describe('POST /media/designs/preview', () => {
    it('uses media-create gates and renders the supplied current document without caching', async () => {
      const doc = { mode: 'image', outputs: [] } as any;
      const png = Buffer.from('current-png');
      designService.renderPreview.mockResolvedValue(png);
      const res = { setHeader: vi.fn(), end: vi.fn() } as any;

      await controller.preview(org, { doc }, res);

      expect(designService.renderPreview).toHaveBeenCalledWith('org-1', doc);
      expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'image/png');
      expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
      expect(res.end).toHaveBeenCalledWith(png);
      expect(Reflect.getMetadata(CHECK_POLICIES_KEY, DesignController.prototype.preview)).toEqual([
        [AuthorizationActions.Create, Sections.MEDIA],
      ]);
      expect(Reflect.getMetadata(REQUIRE_PERMISSION_KEY, DesignController.prototype.preview)).toEqual({
        resource: 'media', action: 'create',
      });
    });
  });

  describe('POST /media/designs/render', () => {
    it('validates the doc before rendering', async () => {
      const doc = { mode: 'image', outputs: [{ id: 'out-1' }] } as any;
      designerDocService.validate.mockReturnValue(doc);
      (controller as any)._designRenderService = {
        renderPageToFormat: vi.fn().mockResolvedValue({
          bytes: Buffer.from('png'), mime: 'image/png', extension: 'png',
        }),
      };

      const res = { setHeader: vi.fn(), end: vi.fn() } as any;
      await controller.render(org, { doc, format: 'png' } as any, res);

      expect(designerDocService.validate).toHaveBeenCalledWith(doc);
    });

    it('returns the encoded raster format and quality options', async () => {
      const doc = { mode: 'image', outputs: [{ id: 'out-1' }] } as any;
      designerDocService.validate.mockReturnValue(doc);
      const renderPageToFormat = vi.fn().mockResolvedValue({
        bytes: Buffer.from('webp'), mime: 'image/webp', extension: 'webp',
      });
      (controller as any)._designRenderService = { renderPageToFormat };
      const res = { setHeader: vi.fn(), end: vi.fn() } as any;

      await controller.render(org, {
        doc, format: 'webp', outputIndex: 1, pageNumber: 2, pixelRatio: 2, quality: 0.7,
      } as any, res);

      expect(renderPageToFormat).toHaveBeenCalledWith(
        doc, 1, { pixelRatio: 2, transparent: undefined, orgId: org.id }, 2, 'webp', 0.7,
      );
      expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'image/webp');
      expect(res.setHeader).toHaveBeenCalledWith('Content-Disposition', 'inline; filename="design.webp"');
      expect(res.end).toHaveBeenCalledWith(Buffer.from('webp'));
    });
  });

  describe('POST /media/designs/bulk-generate', () => {
    it('validates the doc and passes org context to the batch renderer', async () => {
      const doc = { mode: 'image', outputs: [] } as any;
      designerDocService.validate.mockReturnValue(doc);
      (controller as any)._designBulkService = {
        generateBatch: vi.fn().mockResolvedValue({ images: [], truncated: false, totalRows: 0 }),
      };

      await controller.bulkGenerate(org, { doc, rows: [] } as any);

      expect(designerDocService.validate).toHaveBeenCalledWith(doc);
      expect((controller as any)._designBulkService.generateBatch).toHaveBeenCalledWith(
        doc,
        [],
        { orgId: 'org-1' },
      );
    });
    it('reports the image column and element when a preview row is invalid', async () => {
      const doc = {
        mode: 'image',
        outputs: [{
          id: 'out-1', width: 100, height: 100,
          children: [{
            id: 'image-1', type: 'image', src: '/uploads/original.png',
            slot: { name: '@Variable6', kind: 'image' },
          }],
        }],
      } as any;
      designerDocService.validate
        .mockReturnValueOnce(doc)
        .mockImplementationOnce(() => {
          throw {
            getResponse: () => ({
              issues: [{ path: ['outputs', 0, 'children', 0, 'src'], message: 'invalid src' }],
            }),
          };
        });

      await expect(controller.bulkGenerate(org, {
        doc,
        rows: [{ '@Variable6': 'not a URL' }],
      } as any)).rejects.toThrow('image column "@Variable6", element "image-1"');
    });
  });

  describe('Bulk Create enqueue and status', () => {
    it('delegates the org/user batch and returns the job', async () => {
      const body = {
        doc: { mode: 'image', outputs: [] },
        rows: [{ headline: 'Hello' }],
        nameBase: 'Campaign',
        folderId: 'folder-1',
        sourceDesignId: 'source-1',
        sourceName: 'Source campaign',
      };
      designBulkCreateService.enqueueBulkCreate.mockResolvedValue({ id: 'job-1', status: 'pending' });

      await expect(controller.bulkCreate(org, user, body)).resolves.toEqual({ id: 'job-1', status: 'pending' });
      expect(designBulkCreateService.enqueueBulkCreate).toHaveBeenCalledWith('org-1', 'user-1', body);
      expect(Reflect.getMetadata(
        REQUIRE_PERMISSION_KEY,
        DesignController.prototype.bulkCreate
      )).toEqual({ resource: 'media', action: 'create' });
    });

    it('returns an owned status and 404s a job outside the org', async () => {
      designBulkCreateService.getJob.mockResolvedValueOnce(null);
      await expect(controller.bulkCreateStatus(org, 'foreign-job')).rejects.toBeInstanceOf(NotFoundException);

      const job = { id: 'job-1', status: 'completed', results: [] };
      designBulkCreateService.getJob.mockResolvedValueOnce(job);
      await expect(controller.bulkCreateStatus(org, 'job-1')).resolves.toBe(job);
      expect(designBulkCreateService.getJob).toHaveBeenLastCalledWith('org-1', 'job-1');
      expect(Reflect.getMetadata(
        REQUIRE_PERMISSION_KEY,
        DesignController.prototype.bulkCreateStatus
      )).toEqual({ resource: 'media', action: 'read' });
    });
  });

  describe('POST /media/designs/render-video', () => {
    it('records the authenticated initiator on the render job', async () => {
      const videoRenderService = {
        enqueueRender: vi.fn().mockResolvedValue({ id: 'job-1', status: 'pending' }),
      };
      (controller as any)._videoRenderService = videoRenderService;
      const body = { composition: { durationMs: 1000, tracks: [] } };

      const result = await controller.renderVideo(org, user, body as any);

      expect(videoRenderService.enqueueRender).toHaveBeenCalledWith('org-1', body, 'user-1');
      expect(result).toEqual({ id: 'job-1', status: 'pending' });
    });
  });

  describe('GET /media/designs/render-video/:jobId (0.1 org-scope)', () => {
    it('404s when the video-render job is not visible to the org (getJob → null)', async () => {
      const videoRenderService = { getJob: vi.fn().mockResolvedValue(null) };
      (controller as any)._videoRenderService = videoRenderService;

      await expect(
        controller.getVideoRenderStatus(org, 'job-from-another-org'),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(videoRenderService.getJob).toHaveBeenCalledWith('org-1', 'job-from-another-org');
    });

    it('returns the status for a job the org owns', async () => {
      const videoRenderService = {
        getJob: vi.fn().mockResolvedValue({ id: 'job-1', status: 'processing', artifactUrl: null }),
        // No progress reported yet → the 50 midpoint fallback holds.
        getRenderProgress: vi.fn().mockResolvedValue(null),
      };
      (controller as any)._videoRenderService = videoRenderService;

      const out = await controller.getVideoRenderStatus(org, 'job-1');
      expect(out).toMatchObject({ id: 'job-1', status: 'processing', progress: 50 });
    });

    it('returns the REAL frame-capture percent once the render reports progress', async () => {
      const videoRenderService = {
        getJob: vi.fn().mockResolvedValue({ id: 'job-1', status: 'processing', artifactUrl: null }),
        getRenderProgress: vi.fn().mockResolvedValue({ frame: 300, total: 1200, updatedAt: 1 }),
      };
      (controller as any)._videoRenderService = videoRenderService;

      const out = await controller.getVideoRenderStatus(org, 'job-1');
      expect(videoRenderService.getRenderProgress).toHaveBeenCalledWith('job-1');
      expect(out).toMatchObject({ id: 'job-1', status: 'processing', progress: 25 });
    });

    it('caps a reported percent at 99 while still processing', async () => {
      const videoRenderService = {
        getJob: vi.fn().mockResolvedValue({ id: 'job-1', status: 'processing', artifactUrl: null }),
        getRenderProgress: vi.fn().mockResolvedValue({ frame: 1200, total: 1200, updatedAt: 1 }),
      };
      (controller as any)._videoRenderService = videoRenderService;

      const out = await controller.getVideoRenderStatus(org, 'job-1');
      expect(out.progress).toBe(99);
    });

    it('returns effective and generated posters with the rendered File metadata', async () => {
      (controller as any)._videoRenderService = {
        getJob: vi.fn().mockResolvedValue({
          id: 'job-1',
          status: 'completed',
          artifactUrl: '/uploads/org/rendered.mp4',
        }),
      };
      (controller as any)._fileService = {
        getFileByPath: vi.fn().mockResolvedValue({
          id: 'file-video-1',
          alt: 'Video alt',
          thumbnail: '/uploads/org/custom.png',
          thumbnailTimestamp: 1250,
          metadata: { generatedPosterUrl: '/uploads/org/generated.jpg' },
        }),
      };

      const out = await controller.getVideoRenderStatus(org, 'job-1');
      expect(out).toMatchObject({
        progress: 100,
        fileId: 'file-video-1',
        alt: 'Video alt',
        thumbnailUrl: '/uploads/org/custom.png',
        generatedPosterUrl: '/uploads/org/generated.jpg',
        thumbnailTimestamp: 1250,
      });
    });
  });

  describe('GET /media/design-templates', () => {
    it('lists templates scoped to the org (legacy plain-array shape, no params)', async () => {
      const templates = [{ id: 't1' }];
      designService.listTemplates.mockResolvedValue(templates);

      expect(await templateController.list(org)).toBe(templates);
      expect(designService.listTemplates).toHaveBeenCalledWith('org-1', undefined, undefined, undefined, undefined, emptyTemplateGalleryOptions);
    });

    it('passes page/limit through and returns the envelope when paginating', async () => {
      const envelope = { templates: [{ id: 't1' }], total: 1, page: 2, limit: 24 };
      designService.listTemplates.mockResolvedValue(envelope);

      expect(await templateController.list(org, '2', '24')).toBe(envelope);
      expect(designService.listTemplates).toHaveBeenCalledWith('org-1', 2, 24, undefined, undefined, emptyTemplateGalleryOptions);
    });

    it('clamps out-of-range pagination params', async () => {
      designService.listTemplates.mockResolvedValue({ templates: [], total: 0, page: 1, limit: 100 });

      await templateController.list(org, '0', '99999');
      expect(designService.listTemplates).toHaveBeenCalledWith('org-1', 1, 100, undefined, undefined, emptyTemplateGalleryOptions);

      await templateController.list(org, 'abc', undefined);
      expect(designService.listTemplates).toHaveBeenCalledWith('org-1', 1, 24, undefined, undefined, emptyTemplateGalleryOptions);
    });

    it('passes the selected brand through for server-side priority', async () => {
      designService.listTemplates.mockResolvedValue({ templates: [], total: 0, page: 1, limit: 24 });
      await templateController.list(org, '1', '24', 'brand-1');
      expect(designService.listTemplates).toHaveBeenCalledWith('org-1', 1, 24, 'brand-1', undefined, emptyTemplateGalleryOptions);
    });

    it('passes the org-only scope through for Brand Studio', async () => {
      designService.listTemplates.mockResolvedValue({ templates: [], total: 0, page: 1, limit: 24 });
      await templateController.list(org, '1', '24', 'brand-1', 'org');
      expect(designService.listTemplates).toHaveBeenCalledWith('org-1', 1, 24, 'brand-1', 'org', emptyTemplateGalleryOptions);
    });

    it('passes search, sort, no-folder, and category filters with the current user', async () => {
      designService.listTemplates.mockResolvedValue({ templates: [], total: 0, page: 1, limit: 24 });
      await templateController.list(org, '1', '24', 'brand-1', undefined, ' launch ', 'recent', 'none', 'ig-post', user);
      expect(designService.listTemplates).toHaveBeenCalledWith('org-1', 1, 24, 'brand-1', undefined, {
        query: 'launch', sort: 'recent', folderId: null, category: 'ig-post', userId: 'user-1',
      });
    });

    it('ignores unsupported sort values', async () => {
      designService.listTemplates.mockResolvedValue({ templates: [], total: 0, page: 1, limit: 24 });
      await templateController.list(org, '1', '24', undefined, undefined, undefined, 'unsafe');
      expect(designService.listTemplates).toHaveBeenCalledWith('org-1', 1, 24, undefined, undefined, emptyTemplateGalleryOptions);
    });
  });

  describe('POST /media/designs/maintenance/regen-previews', () => {
    it('is gated on media:update and delegates to the service', async () => {
      expect(
        Reflect.getMetadata(REQUIRE_PERMISSION_KEY, DesignController.prototype.regenPreviews)
      ).toEqual({ resource: 'media', action: 'update' });

      const result = {
        designs: { scanned: 3, regenerated: 2, skipped: 1, failed: 0 },
        templates: { scanned: 1, regenerated: 1, skipped: 0, failed: 0 },
      };
      designService.regenPreviews.mockResolvedValue(result);

      const targeted = { designIds: ['d1'], forceSourceThumbnails: true };
      expect(await controller.regenPreviews(org, targeted)).toBe(result);
      expect(designService.regenPreviews).toHaveBeenCalledWith('org-1', targeted);
    });
  });

  describe('GET /media/design-templates/:id/preview', () => {
    it('uses media-read gates and returns the selected output PNG with short-lived private caching', async () => {
      const png = Buffer.from('template-png');
      designService.renderTemplatePreview.mockResolvedValue(png);
      const res = { setHeader: vi.fn(), end: vi.fn() } as any;

      await templateController.preview(org, 't1', res, '1');

      expect(designService.renderTemplatePreview).toHaveBeenCalledWith('org-1', 't1', 1);
      expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'image/png');
      expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'private, max-age=60');
      expect(res.end).toHaveBeenCalledWith(png);
      expect(Reflect.getMetadata(CHECK_POLICIES_KEY, DesignTemplateController.prototype.preview)).toEqual([
        [AuthorizationActions.Read, Sections.MEDIA],
      ]);
      expect(Reflect.getMetadata(REQUIRE_PERMISSION_KEY, DesignTemplateController.prototype.preview)).toEqual({
        resource: 'media', action: 'read',
      });
    });

    it('defaults to the primary output and rejects malformed indexes', async () => {
      designService.renderTemplatePreview.mockResolvedValue(Buffer.from('png'));
      const res = { setHeader: vi.fn(), end: vi.fn() } as any;
      await templateController.preview(org, 't1', res);
      expect(designService.renderTemplatePreview).toHaveBeenCalledWith('org-1', 't1', 0);

      await expect(templateController.preview(org, 't1', res, '1.5')).rejects.toBeInstanceOf(BadRequestException);
      expect(designService.renderTemplatePreview).toHaveBeenCalledTimes(1);
    });
  });

  describe('GET /media/design-templates/:id', () => {
    it('returns the template scoped to the org', async () => {
      const template = { id: 't1', name: 'Social Post' };
      designService.getTemplate.mockResolvedValue(template);

      expect(await templateController.get(org, 't1')).toBe(template);
      expect(designService.getTemplate).toHaveBeenCalledWith('org-1', 't1');
    });
  });

  describe('POST /media/design-templates', () => {
    it('creates a template for the org', async () => {
      const body = { name: 'Template', category: 'social', doc: { version: 1 } };
      const created = { id: 't1', ...body };
      designService.createTemplate.mockResolvedValue(created);

      expect(await templateController.create(org, body)).toBe(created);
      expect(designService.createTemplate).toHaveBeenCalledWith({
        organizationId: 'org-1',
        ...body,
      });
    });

    it('hands the saved revision to the animated preview render', async () => {
      const videoRenderService = {
        enqueueTemplatePreview: vi.fn().mockResolvedValue({ id: 'job-1' }),
      };
      const videoController = new DesignTemplateController(
        designService as any,
        videoRenderService as any,
        designExportService as any,
      );
      const composition = { id: 'out-1', durationMs: 3000, tracks: [] };
      const doc = { mode: 'video', outputs: [composition] };
      designService.createTemplate.mockResolvedValue({
        id: 't1',
        doc,
        previewRevision: 5,
      });

      await videoController.create(org, { name: 'Reel', category: 'video', doc });

      expect(videoRenderService.enqueueTemplatePreview).toHaveBeenCalledWith(
        'org-1',
        't1',
        composition,
        5,
      );
    });
  });

  describe('DELETE /media/design-templates/:id', () => {
    it('deletes the template and reports success', async () => {
      designService.deleteTemplate.mockResolvedValue({ id: 't1' });

      expect(await templateController.delete(org, 't1')).toEqual({ success: true });
      expect(designService.deleteTemplate).toHaveBeenCalledWith('org-1', 't1');
    });
  });

  describe('template folder endpoints', () => {
    it('GET /media/design-templates/folders is gated on media:read and returns the tree', async () => {
      expect(
        Reflect.getMetadata(
          REQUIRE_PERMISSION_KEY,
          DesignTemplateController.prototype.getFolderTree
        )
      ).toEqual({ resource: 'media', action: 'read' });

      const tree = [{ id: 'f1', name: 'Ads', children: [] }];
      designService.getFolderTree.mockResolvedValue(tree);

      expect(await templateController.getFolderTree(org)).toBe(tree);
      expect(designService.getFolderTree).toHaveBeenCalledWith('org-1');
    });

    it('POST /media/design-templates/folders is gated on media:create and creates the folder', async () => {
      expect(
        Reflect.getMetadata(
          REQUIRE_PERMISSION_KEY,
          DesignTemplateController.prototype.createFolder
        )
      ).toEqual({ resource: 'media', action: 'create' });

      const body = { name: 'Ads', parentId: 'f0' };
      const created = { id: 'f1', ...body };
      designService.createFolder.mockResolvedValue(created);

      expect(await templateController.createFolder(org, body)).toBe(created);
      expect(designService.createFolder).toHaveBeenCalledWith('org-1', body);
    });

    it('PUT /media/design-templates/folders/:id is gated on media:update and renames the folder', async () => {
      expect(
        Reflect.getMetadata(
          REQUIRE_PERMISSION_KEY,
          DesignTemplateController.prototype.updateFolder
        )
      ).toEqual({ resource: 'media', action: 'update' });

      const updated = { id: 'f1', name: 'Renamed' };
      designService.updateFolder.mockResolvedValue(updated);

      expect(await templateController.updateFolder(org, 'f1', { name: 'Renamed' })).toBe(updated);
      expect(designService.updateFolder).toHaveBeenCalledWith('org-1', 'f1', { name: 'Renamed' });
    });

    it('DELETE /media/design-templates/folders/:id is gated on media:delete and reports success', async () => {
      expect(
        Reflect.getMetadata(
          REQUIRE_PERMISSION_KEY,
          DesignTemplateController.prototype.deleteFolder
        )
      ).toEqual({ resource: 'media', action: 'delete' });

      designService.deleteFolder.mockResolvedValue({ id: 'f1' });

      expect(await templateController.deleteFolder(org, 'f1')).toEqual({ success: true });
      expect(designService.deleteFolder).toHaveBeenCalledWith('org-1', 'f1', false);

      // force=true unfiles the folder's contents instead of rejecting.
      expect(await templateController.deleteFolder(org, 'f1', 'true')).toEqual({ success: true });
      expect(designService.deleteFolder).toHaveBeenLastCalledWith('org-1', 'f1', true);
    });

    it('PUT /media/design-templates/:id/move is gated on media:update and defaults to root', async () => {
      expect(
        Reflect.getMetadata(
          REQUIRE_PERMISSION_KEY,
          DesignTemplateController.prototype.moveTemplate
        )
      ).toEqual({ resource: 'media', action: 'update' });

      designService.moveTemplate.mockResolvedValue({ id: 't1', folderId: null });

      await templateController.moveTemplate(org, 't1', {});
      expect(designService.moveTemplate).toHaveBeenCalledWith('org-1', 't1', null);

      await templateController.moveTemplate(org, 't1', { folderId: 'f1' });
      expect(designService.moveTemplate).toHaveBeenCalledWith('org-1', 't1', 'f1');
    });
  });
});

describe('DesignRenderFrameController render-progress route', () => {
  const frameController = new DesignRenderFrameController({} as any);
  const makeRes = () => {
    const res = {
      status: vi.fn(),
      send: vi.fn(),
      end: vi.fn(),
    };
    res.status.mockReturnValue(res);
    return res as any;
  };

  beforeEach(() => {
    vi.mocked(reportRenderProgress).mockReset();
  });

  it('204s a valid progress report and passes jobId/token/frame/total through', async () => {
    vi.mocked(reportRenderProgress).mockResolvedValue('ok');
    const res = makeRes();

    await frameController.renderProgress('job-1', 'tok', { frame: 30, total: 90 } as any, res);

    expect(reportRenderProgress).toHaveBeenCalledWith('job-1', 'tok', 30, 90);
    expect(res.status).toHaveBeenCalledWith(204);
    expect(res.end).toHaveBeenCalled();
  });

  it('403s a bad render token', async () => {
    vi.mocked(reportRenderProgress).mockResolvedValue('forbidden');
    const res = makeRes();

    await frameController.renderProgress('job-1', 'bad', { frame: 1, total: 90 } as any, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.send).toHaveBeenCalledWith('Invalid render token');
  });

  it('404s when the render payload is gone', async () => {
    vi.mocked(reportRenderProgress).mockResolvedValue('not-found');
    const res = makeRes();

    await frameController.renderProgress('job-1', 'tok', { frame: 1, total: 90 } as any, res);

    expect(res.status).toHaveBeenCalledWith(404);
  });
});

describe('DesignRenderFrameController render-asset route', () => {
  const frameController = new DesignRenderFrameController({} as any);
  const jobId = 'clzrenderassetctrl0000001';
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'render-asset-route-'));
  const fixturePath = path.join(fixtureDir, 'asset-0.mp4');
  const fixtureBytes = Buffer.from('0123456789-video-bytes');
  fs.writeFileSync(fixturePath, fixtureBytes);

  const makeStreamRes = () => {
    const stream = new PassThrough();
    const res = Object.assign(stream, {
      status: vi.fn(),
      setHeader: vi.fn(),
      send: vi.fn(),
    }) as any;
    res.status.mockReturnValue(res);
    res.setHeader.mockReturnValue(res);
    // pipe() calls res.end() when the source drains — call through so the
    // PassThrough's readable side actually emits 'end' for readBody.
    const realEnd = stream.end.bind(stream);
    res.end = vi.fn((...args: any[]) => {
      (realEnd as any)(...args);
      return res;
    });
    return res as any;
  };

  const readBody = (res: PassThrough): Promise<Buffer> =>
    new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    });

  beforeEach(() => {
    vi.mocked(resolveRenderAsset).mockReset();
  });

  it('400s a malformed jobId or file name before touching the resolver (path-injection guard)', async () => {
    for (const [badJobId, badFile] of [
      ['../../etc', 'asset-0.mp4'],
      ['job-1', 'asset-0.mp4'],
      [jobId, '../manifest.json'],
      [jobId, 'manifest.json'],
      [jobId, 'asset-0.mp4/..'],
    ] as const) {
      const res = makeStreamRes();
      await frameController.renderAsset(badJobId, badFile, 'tok', undefined, res);
      expect(res.status).toHaveBeenCalledWith(400);
    }
    expect(resolveRenderAsset).not.toHaveBeenCalled();
  });

  it('403s an invalid render token and 404s a missing asset', async () => {
    vi.mocked(resolveRenderAsset).mockResolvedValue({ status: 'forbidden' });
    let res = makeStreamRes();
    await frameController.renderAsset(jobId, 'asset-0.mp4', 'bad', undefined, res);
    expect(res.status).toHaveBeenCalledWith(403);

    vi.mocked(resolveRenderAsset).mockResolvedValue({ status: 'not-found' });
    res = makeStreamRes();
    await frameController.renderAsset(jobId, 'asset-9.mp4', 'tok', undefined, res);
    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('streams the asset with its manifest content-type and a full-body 200', async () => {
    vi.mocked(resolveRenderAsset).mockResolvedValue({
      status: 'ok',
      filePath: fixturePath,
      contentType: 'video/mp4',
      size: fixtureBytes.byteLength,
    });
    const res = makeStreamRes();
    const body = readBody(res);

    await frameController.renderAsset(jobId, 'asset-0.mp4', 'tok', undefined, res);

    expect(resolveRenderAsset).toHaveBeenCalledWith(jobId, 'asset-0.mp4', 'tok');
    expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'video/mp4');
    expect(res.setHeader).toHaveBeenCalledWith('Accept-Ranges', 'bytes');
    expect(res.setHeader).toHaveBeenCalledWith('Content-Length', fixtureBytes.byteLength);
    expect(await body).toEqual(fixtureBytes);
  });

  it('honours a single byte-range request with a 206 (Chromium seeks issue ranges)', async () => {
    vi.mocked(resolveRenderAsset).mockResolvedValue({
      status: 'ok',
      filePath: fixturePath,
      contentType: 'video/mp4',
      size: fixtureBytes.byteLength,
    });
    const res = makeStreamRes();
    const body = readBody(res);

    await frameController.renderAsset(jobId, 'asset-0.mp4', 'tok', 'bytes=2-5', res);

    expect(res.status).toHaveBeenCalledWith(206);
    expect(res.setHeader).toHaveBeenCalledWith(
      'Content-Range',
      `bytes 2-5/${fixtureBytes.byteLength}`,
    );
    expect(res.setHeader).toHaveBeenCalledWith('Content-Length', 4);
    expect(await body).toEqual(fixtureBytes.subarray(2, 6));
  });

  it('416s an unsatisfiable range', async () => {
    vi.mocked(resolveRenderAsset).mockResolvedValue({
      status: 'ok',
      filePath: fixturePath,
      contentType: 'video/mp4',
      size: fixtureBytes.byteLength,
    });
    const res = makeStreamRes();

    await frameController.renderAsset(jobId, 'asset-0.mp4', 'tok', 'bytes=9999-', res);

    expect(res.status).toHaveBeenCalledWith(416);
    expect(res.setHeader).toHaveBeenCalledWith(
      'Content-Range',
      `bytes */${fixtureBytes.byteLength}`,
    );
  });
});

describe('DesignerProxyController', () => {
  const makeResponse = (
    onWrite?: (chunk: any, encoding: BufferEncoding, callback: (error?: Error | null) => void) => void,
    highWaterMark = 16 * 1024,
  ) => {
    const headers = new Map<string, string | number>();
    const response = new Writable({
      highWaterMark,
      write: onWrite || ((_chunk, _encoding, callback) => callback()),
    }) as any;
    response.setHeader = vi.fn((name: string, value: string | number) => headers.set(name, value));
    response.status = vi.fn(() => response);
    response.json = vi.fn(() => response);
    return { response, headers };
  };

  beforeEach(() => {
    vi.mocked(safeFetch).mockReset();
  });

  it('cancels and destroys an undeclared response that exceeds 20 MiB', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(stream) {
        stream.enqueue(new Uint8Array(20 * 1024 * 1024));
        stream.enqueue(new Uint8Array(1));
      },
      cancel() {
        cancelled = true;
      },
    });
    vi.mocked(safeFetch).mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-type': 'image/png' }),
      body,
    } as any);
    const { response } = makeResponse();
    const controller = new DesignerProxyController({} as any);

    await controller.proxyImage(org, undefined, 'https://example.com/image.png', response);

    expect(cancelled).toBe(true);
    expect(response.destroyed).toBe(true);
    expect(response.writableEnded).toBe(false);
  });

  it('streams an image within the limit to completion', async () => {
    const expected = new Uint8Array([1, 2, 3, 4]);
    const received: Buffer[] = [];
    const body = new ReadableStream<Uint8Array>({
      start(stream) {
        stream.enqueue(expected);
        stream.close();
      },
    });
    vi.mocked(safeFetch).mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-type': 'image/png' }),
      body,
    } as any);
    const { response } = makeResponse((chunk, _encoding, callback) => {
      received.push(Buffer.from(chunk));
      callback();
    });
    const controller = new DesignerProxyController({} as any);

    await controller.proxyImage(org, undefined, 'https://example.com/image.png', response);

    expect(Buffer.concat(received)).toEqual(Buffer.from(expected));
    expect(response.writableEnded).toBe(true);
  });

  it('stops reading upstream while downstream is backpressured', async () => {
    let pulls = 0;
    let writes = 0;
    let releaseWrites!: () => void;
    const writeGate = new Promise<void>((resolve) => {
      releaseWrites = resolve;
    });
    const body = new ReadableStream<Uint8Array>({
      pull(stream) {
        pulls += 1;
        if (pulls <= 64) {
          stream.enqueue(new Uint8Array(16 * 1024));
        } else {
          stream.close();
        }
      },
    });
    vi.mocked(safeFetch).mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-type': 'image/png' }),
      body,
    } as any);
    const { response } = makeResponse((_chunk, _encoding, callback) => {
      writes += 1;
      void writeGate.then(() => callback());
    }, 1);
    const controller = new DesignerProxyController({} as any);

    const completion = controller.proxyImage(org, undefined, 'https://example.com/image.png', response);
    try {
      await vi.waitFor(() => expect(writes).toBeGreaterThan(0));
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(pulls).toBeLessThan(65);
    } finally {
      releaseWrites();
      await completion;
    }
  });
});
