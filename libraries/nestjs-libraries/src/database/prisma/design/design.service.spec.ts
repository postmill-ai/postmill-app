import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BadRequestException, ConflictException, HttpException, NotFoundException } from '@nestjs/common';
import { zipSync, strToU8 } from 'fflate';
import sharp from 'sharp';
import { Readable } from 'stream';
import * as postmillFile from '@postmill-ai/nestjs-libraries/media/designer-doc/postmill-file';
import { DesignService } from './design.service';
import { DesignerDocService } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.service';
import { DESIGNER_DOC_VERSION } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.limits';
import {
  POSTMILL_FILE_TYPE,
  POSTMILL_FORMAT_VERSION,
  buildPostmillFile,
  buildPostmillManifest,
  parsePostmillFile,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/postmill-file';

const makeDoc = (overrides: any = {}) => ({
  mode: 'image',
  outputs: [
    {
      id: 'out-1',
      formatId: 'instagram-square',
      name: 'Instagram Square',
      width: 1080,
      height: 1080,
      background: '#ffffff',
      children: [],
      ...overrides.output,
    },
  ],
  ...overrides.doc,
});

describe('DesignService', () => {
  let repository: {
    create: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    createTemplate: ReturnType<typeof vi.fn>;
    updateTemplate: ReturnType<typeof vi.fn>;
    deleteTemplate: ReturnType<typeof vi.fn>;
    linkTemplatePreview: ReturnType<typeof vi.fn>;
    setTemplateThumbnail: ReturnType<typeof vi.fn>;
    findById: ReturnType<typeof vi.fn>;
    findTemplateForOrg: ReturnType<typeof vi.fn>;
    markDesignOpened: ReturnType<typeof vi.fn>;
    markTemplateOpened: ReturnType<typeof vi.fn>;
    findByOrg: ReturnType<typeof vi.fn>;
    countByOrg: ReturnType<typeof vi.fn>;
    findBatchesByOrg: ReturnType<typeof vi.fn>;
    countBatchesByOrg: ReturnType<typeof vi.fn>;
    findBatchById: ReturnType<typeof vi.fn>;
    findTemplatesByOrg: ReturnType<typeof vi.fn>;
    countTemplatesByOrg: ReturnType<typeof vi.fn>;
    listTemplateCategories: ReturnType<typeof vi.fn>;
    findDesignsForPreviewRegen: ReturnType<typeof vi.fn>;
    findTemplatesForPreviewRegen: ReturnType<typeof vi.fn>;
    createFolder: ReturnType<typeof vi.fn>;
    getFolder: ReturnType<typeof vi.fn>;
    updateFolder: ReturnType<typeof vi.fn>;
    deleteFolder: ReturnType<typeof vi.fn>;
    countFolderActiveContents: ReturnType<typeof vi.fn>;
    getFolderTree: ReturnType<typeof vi.fn>;
    moveTemplate: ReturnType<typeof vi.fn>;
    createVersion: ReturnType<typeof vi.fn>;
    listVersions: ReturnType<typeof vi.fn>;
    findVersion: ReturnType<typeof vi.fn>;
    deleteVersion: ReturnType<typeof vi.fn>;
    trimVersions: ReturnType<typeof vi.fn>;
  };
  let fileService: {
    importFromUrl: ReturnType<typeof vi.fn>;
    getFileById: ReturnType<typeof vi.fn>;
    getFileByPath: ReturnType<typeof vi.fn>;
    getDesignExportFiles: ReturnType<typeof vi.fn>;
    softDelete: ReturnType<typeof vi.fn>;
    saveFile: ReturnType<typeof vi.fn>;
    hardDeleteFileRecord: ReturnType<typeof vi.fn>;
    getFolder: ReturnType<typeof vi.fn>;
    backfillDesignMetadata: ReturnType<typeof vi.fn>;
  };
  let previewService: {
    renderPreviewBuffer: ReturnType<typeof vi.fn>;
    uploadPreview: ReturnType<typeof vi.fn>;
  };
  let storageService: {
    getLocalAdapterForOrg: ReturnType<typeof vi.fn>;
    resolveAdapterForFolder: ReturnType<typeof vi.fn>;
    resolveAdapterForFile: ReturnType<typeof vi.fn>;
  };
  let brandsService: {
    getCustomFonts: ReturnType<typeof vi.fn>;
    addCustomFont: ReturnType<typeof vi.fn>;
  };
  let videoThumbnailService: {
    backfillOrgThumbnails: ReturnType<typeof vi.fn>;
    repairThumbnails: ReturnType<typeof vi.fn>;
  };
  let service: DesignService;

  beforeEach(() => {
    repository = {
      create: vi.fn(),
      update: vi.fn(),
      createTemplate: vi.fn(),
      updateTemplate: vi.fn(),
      deleteTemplate: vi.fn(),
      linkTemplatePreview: vi.fn(),
      setTemplateThumbnail: vi.fn(),
      findById: vi.fn(),
      findTemplateForOrg: vi.fn(),
      markDesignOpened: vi.fn(),
      markTemplateOpened: vi.fn(),
      findByOrg: vi.fn(),
      countByOrg: vi.fn(),
      findBatchesByOrg: vi.fn(),
      countBatchesByOrg: vi.fn(),
      findBatchById: vi.fn(),
      findTemplatesByOrg: vi.fn(),
      countTemplatesByOrg: vi.fn(),
      listTemplateCategories: vi.fn().mockResolvedValue([]),
      findDesignsForPreviewRegen: vi.fn(),
      findTemplatesForPreviewRegen: vi.fn(),
      createFolder: vi.fn(),
      getFolder: vi.fn(),
      updateFolder: vi.fn(),
      deleteFolder: vi.fn(),
      countFolderActiveContents: vi.fn(),
      getFolderTree: vi.fn(),
      moveTemplate: vi.fn(),
      createVersion: vi.fn(),
      listVersions: vi.fn(),
      findVersion: vi.fn(),
      deleteVersion: vi.fn(),
      trimVersions: vi.fn(),
    };
    fileService = {
      importFromUrl: vi.fn(),
      getFileById: vi.fn(),
      getFileByPath: vi.fn(),
      getDesignExportFiles: vi.fn(),
      softDelete: vi.fn(),
      saveFile: vi.fn(),
      hardDeleteFileRecord: vi.fn().mockResolvedValue(undefined),
      getFolder: vi.fn(),
      findInlineAssetByHash: vi.fn().mockResolvedValue(null),
      saveGeneratedMedia: vi.fn(),
      deleteFile: vi.fn().mockResolvedValue(undefined),
      backfillDesignMetadata: vi
        .fn()
        .mockResolvedValue({ scanned: 0, updated: 0, skipped: 0, failed: 0 }),
    };
    previewService = {
      renderPreviewBuffer: vi.fn(),
      uploadPreview: vi.fn(),
    };
    storageService = {
      getLocalAdapterForOrg: vi.fn(),
      resolveAdapterForFolder: vi.fn(),
      resolveAdapterForFile: vi.fn(),
    };
    brandsService = {
      getCustomFonts: vi.fn().mockResolvedValue([]),
      addCustomFont: vi.fn(),
    };
    videoThumbnailService = {
      backfillOrgThumbnails: vi
        .fn()
        .mockResolvedValue({ scanned: 0, generated: 0, reclassified: 0, failed: 0 }),
      repairThumbnails: vi
        .fn()
        .mockResolvedValue({ scanned: 0, generated: 0, reclassified: 0, failed: 0 }),
    };
    service = new DesignService(
      repository as any,
      new DesignerDocService(),
      fileService as any,
      previewService as any,
      storageService as any,
      brandsService as any,
      videoThumbnailService as any
    );
  });

  describe('exported formats', () => {
    const outputs = [
      { id: 'ig', formatId: 'ig-portrait', name: 'IG Portrait', width: 1080, height: 1350, children: [] },
      { id: 'fb', formatId: 'fb-post', name: 'Facebook', width: 1200, height: 630, children: [] },
      { id: 'story', formatId: 'ig-story', name: 'Story', width: 1080, height: 1920, children: [] },
    ];
    const source = {
      id: 'file-ig',
      deletedAt: null,
      metadata: { designId: 'design-1', outputId: 'ig', formatId: 'ig-portrait' },
    };

    it('returns latest live siblings in design document order', async () => {
      fileService.getFileById.mockResolvedValue(source);
      repository.findById.mockResolvedValue({
        id: 'design-1',
        name: 'Launch',
        doc: { mode: 'image', outputs },
      });
      fileService.getDesignExportFiles.mockResolvedValue([
        { id: 'fb-new', path: '/fb-new.png', alt: null, thumbnail: null, thumbnailTimestamp: null, metadata: { outputId: 'fb', formatId: 'fb-post' } },
        { id: 'fb-old', path: '/fb-old.png', alt: null, thumbnail: null, thumbnailTimestamp: null, metadata: { outputId: 'fb', formatId: 'fb-post' } },
        { id: 'file-ig', path: '/ig.png', alt: 'Launch', thumbnail: null, thumbnailTimestamp: null, metadata: { outputId: 'ig', formatId: 'ig-portrait' } },
        { id: 'story', path: '/story.png', alt: null, thumbnail: null, thumbnailTimestamp: null, metadata: { outputId: 'story', formatId: 'ig-story' } },
        { id: 'wrong-format', path: '/wrong.png', alt: null, thumbnail: null, thumbnailTimestamp: null, metadata: { outputId: 'fb', formatId: 'ig-story' } },
      ]);

      const result = await service.getExportedFormats('org-1', 'file-ig');

      expect(fileService.getFileById).toHaveBeenCalledWith('org-1', 'file-ig');
      expect(repository.findById).toHaveBeenCalledWith('org-1', 'design-1');
      expect(fileService.getDesignExportFiles).toHaveBeenCalledWith('org-1', 'design-1');
      expect(result.design).toEqual({ id: 'design-1', name: 'Launch' });
      expect(result.sourceOutputId).toBe('ig');
      expect(result.formats.map((format) => [format.outputId, format.file.id])).toEqual([
        ['ig', 'file-ig'],
        ['fb', 'fb-new'],
        ['story', 'story'],
      ]);
      expect(result.formats.map((format) => format.provider)).toEqual(['instagram', 'facebook', 'instagram']);
    });

    it('keeps the exact attached source export when a newer export exists', async () => {
      const fileOld = {
        ...source,
        id: 'file-old',
        path: '/old.png',
        alt: 'Original',
        metadata: { ...source.metadata, pageNumber: 0 },
      };
      fileService.getFileById.mockResolvedValue(fileOld);
      repository.findById.mockResolvedValue({
        id: 'design-1', name: 'Launch', doc: { mode: 'image', outputs },
      });
      fileService.getDesignExportFiles.mockResolvedValue([
        { id: 'file-new', path: '/new.png', alt: null, thumbnail: null, thumbnailTimestamp: null, metadata: { outputId: 'ig', formatId: 'ig-portrait', pageNumber: 0 } },
        { id: 'file-old', path: '/old.png', alt: 'Original', thumbnail: null, thumbnailTimestamp: null, metadata: { outputId: 'ig', formatId: 'ig-portrait', pageNumber: 0 } },
      ]);

      const result = await service.getExportedFormats('org-1', 'file-old');

      expect(result.formats.find((format) => format.outputId === 'ig')?.file).toMatchObject({
        id: 'file-old',
        path: '/old.png',
        alt: 'Original',
      });
    });

    it('matches two pages per output and omits a sibling missing the source page', async () => {
      const sources = [
        { ...source, id: 'ig-page-1', metadata: { ...source.metadata, pageNumber: 0 } },
        { ...source, id: 'ig-page-2', metadata: { ...source.metadata, pageNumber: 1 } },
      ];
      fileService.getFileById.mockImplementation((_orgId, id) =>
        Promise.resolve(sources.find((candidate) => candidate.id === id))
      );
      repository.findById.mockResolvedValue({
        id: 'design-1', name: 'Launch', doc: { mode: 'image', outputs },
      });
      fileService.getDesignExportFiles.mockResolvedValue([
        { id: 'fb-page-2-new', path: '/fb-2-new.png', alt: null, thumbnail: null, thumbnailTimestamp: null, metadata: { outputId: 'fb', formatId: 'fb-post', pageNumber: 1 } },
        { id: 'ig-page-2', path: '/ig-2.png', alt: null, thumbnail: null, thumbnailTimestamp: null, metadata: { outputId: 'ig', formatId: 'ig-portrait', pageNumber: 1 } },
        { id: 'fb-page-2-old', path: '/fb-2-old.png', alt: null, thumbnail: null, thumbnailTimestamp: null, metadata: { outputId: 'fb', formatId: 'fb-post', pageNumber: 1 } },
        { id: 'fb-page-1', path: '/fb-1.png', alt: null, thumbnail: null, thumbnailTimestamp: null, metadata: { outputId: 'fb', formatId: 'fb-post', pageNumber: 0 } },
        { id: 'ig-page-1', path: '/ig-1.png', alt: null, thumbnail: null, thumbnailTimestamp: null, metadata: { outputId: 'ig', formatId: 'ig-portrait', pageNumber: 0 } },
        { id: 'story-page-1', path: '/story-1.png', alt: null, thumbnail: null, thumbnailTimestamp: null, metadata: { outputId: 'story', formatId: 'ig-story', pageNumber: 0 } },
      ]);

      const pageOne = await service.getExportedFormats('org-1', 'ig-page-1');
      const pageTwo = await service.getExportedFormats('org-1', 'ig-page-2');

      expect(pageOne.formats.map((format) => [format.outputId, format.file.id])).toEqual([
        ['ig', 'ig-page-1'], ['fb', 'fb-page-1'], ['story', 'story-page-1'],
      ]);
      expect(pageTwo.formats.map((format) => [format.outputId, format.file.id])).toEqual([
        ['ig', 'ig-page-2'], ['fb', 'fb-page-2-new'],
      ]);
    });

    it('treats legacy files without provenance as plain media', async () => {
      fileService.getFileById.mockResolvedValue({ id: 'plain', deletedAt: null, metadata: null });

      await expect(service.getExportedFormats('org-1', 'plain')).resolves.toEqual({
        design: null,
        sourceFileId: 'plain',
        sourceOutputId: null,
        formats: [],
      });
      expect(repository.findById).not.toHaveBeenCalled();
    });

    it('treats provenance that does not match the design document as plain media', async () => {
      fileService.getFileById.mockResolvedValue({
        ...source,
        metadata: { ...source.metadata, formatId: 'fb-post' },
      });
      repository.findById.mockResolvedValue({ id: 'design-1', name: 'Launch', doc: { outputs } });

      await expect(service.getExportedFormats('org-1', 'file-ig')).resolves.toMatchObject({
        design: null,
        formats: [],
      });
      expect(fileService.getDesignExportFiles).not.toHaveBeenCalled();
    });

    it('batch resolves design and plain media without failing on missing files', async () => {
      fileService.getFileById.mockImplementation((_orgId, id) => Promise.resolve(
        id === 'file-ig'
          ? source
          : id === 'plain'
            ? { id: 'plain', deletedAt: null, metadata: null }
            : null
      ));
      repository.findById.mockResolvedValue({
        id: 'design-1', name: 'Launch', doc: { mode: 'image', outputs },
      });
      fileService.getDesignExportFiles.mockResolvedValue([source]);

      const results = await service.getExportedFormatsBatch('org-1', ['file-ig', 'plain', 'foreign']);

      expect(results['file-ig'].design).toEqual({ id: 'design-1', name: 'Launch' });
      expect(results.plain).toEqual({ design: null, sourceFileId: 'plain', sourceOutputId: null, formats: [] });
      expect(results.foreign).toEqual({ design: null, sourceFileId: 'foreign', sourceOutputId: null, formats: [] });
    });

    it('returns 404 for a missing or foreign file', async () => {
      fileService.getFileById.mockResolvedValue(null);
      await expect(service.getExportedFormats('org-1', 'foreign')).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('Bulk Create batches', () => {
    it('serializes only grid metadata even when the repository row contains full fields', async () => {
      repository.findBatchById.mockResolvedValue({
        id: 'batch-1',
        name: 'Catalog batch',
        sourceName: 'Catalog',
        createdAt: '2026-11-19T00:00:00.000Z',
        updatedAt: '2026-11-19T00:00:00.000Z',
        designs: [{
          id: 'design-1',
          name: 'Variation 1',
          updatedAt: '2026-11-19T01:00:00.000Z',
          doc: makeDoc(),
          previewDataUrl: 'data:image/png;base64,large-preview',
          previewFile: { path: '/uploads/variation-1.png' },
        }],
      });

      expect(await service.getBatch('org-1', 'batch-1')).toEqual({
        id: 'batch-1',
        name: 'Catalog batch',
        sourceName: 'Catalog',
        createdAt: '2026-11-19T00:00:00.000Z',
        updatedAt: '2026-11-19T00:00:00.000Z',
        designs: [{
          id: 'design-1',
          name: 'Variation 1',
          updatedAt: '2026-11-19T01:00:00.000Z',
          previewUrl: '/uploads/variation-1.png',
          mode: 'image',
        }],
      });
    });
  });

  describe('createDesign', () => {
    const docWithLargeInline = () => makeDoc({
      output: {
        children: [{
          id: 'image-1',
          type: 'image',
          x: 0,
          y: 0,
          width: 100,
          height: 100,
          rotation: 0,
          opacity: 1,
          locked: false,
          hidden: false,
          src: `data:image/png;base64,${Buffer.alloc(300_000).toString('base64')}`,
        }],
      },
    });

    const mockInlineStorage = () => {
      const adapter = {
        writeBuffer: vi.fn().mockResolvedValue('/uploads/org-1/inline.png'),
        removeFile: vi.fn().mockResolvedValue(undefined),
      };
      storageService.getLocalAdapterForOrg.mockResolvedValue(adapter);
      fileService.saveGeneratedMedia.mockResolvedValue({
        id: 'inline-file', path: '/uploads/org-1/inline.png',
      });
      fileService.getFileById.mockResolvedValue({ id: 'preview-1' });
      return adapter;
    };

    it('persists an oversized inline image before validating and saving', async () => {
      mockInlineStorage();
      repository.create.mockImplementation((payload: any) => payload);
      const created = await service.createDesign('org-1', 'user-1', {
        name: 'Inline', doc: docWithLargeInline(), previewFileId: 'preview-1',
      });

      expect(created.doc.outputs[0].children[0]).toMatchObject({
        src: '/uploads/org-1/inline.png', fileId: 'inline-file',
      });
      expect(fileService.saveGeneratedMedia).toHaveBeenCalledTimes(1);
      expect(fileService.deleteFile).not.toHaveBeenCalled();
    });

    it('records a successful template apply without persisting sourceTemplateId on Design', async () => {
      repository.findTemplateForOrg.mockResolvedValue({ id: 'template-1', isSystem: true });
      repository.create.mockImplementation((payload: any) => payload);
      fileService.getFileById.mockResolvedValue({ id: 'preview-1' });

      await service.createDesign('org-1', 'user-1', {
        name: 'From template', doc: makeDoc(), previewFileId: 'preview-1', sourceTemplateId: 'template-1',
      });

      expect(repository.markTemplateOpened).toHaveBeenCalledWith('org-1', 'user-1', 'template-1');
      expect(repository.create).toHaveBeenCalledWith(expect.not.objectContaining({ sourceTemplateId: 'template-1' }));
    });

    it('rejects a cross-org source template before creating a design', async () => {
      repository.findTemplateForOrg.mockResolvedValue(null);
      await expect(service.createDesign('org-1', 'user-1', {
        name: 'Invalid', doc: makeDoc(), sourceTemplateId: 'foreign',
      })).rejects.toThrow(NotFoundException);
      expect(repository.create).not.toHaveBeenCalled();
      expect(repository.markTemplateOpened).not.toHaveBeenCalled();
    });

    it('cleans a new inline File when the design save fails', async () => {
      mockInlineStorage();
      repository.create.mockRejectedValue(new Error('insert failed'));
      await expect(service.createDesign('org-1', 'user-1', {
        name: 'Inline', doc: docWithLargeInline(), previewFileId: 'preview-1',
      })).rejects.toThrow('insert failed');
      expect(fileService.deleteFile).toHaveBeenCalledWith('org-1', 'inline-file');
    });

    it('validates the doc and reconciles width/height from outputs[0]', async () => {
      const doc = makeDoc({ output: { width: 1200, height: 628 } });
      await service.createDesign('org-1', 'user-1', {
        name: 'Hero',
        doc,
        width: 1080,
        height: 1080,
      });

      expect(repository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: 'org-1',
          createdById: 'user-1',
          name: 'Hero',
          width: 1200,
          height: 628,
          doc: expect.objectContaining({
            mode: 'image',
            outputs: expect.arrayContaining([
              expect.objectContaining({ width: 1200, height: 628 }),
            ]),
          }),
        })
      );
    });

    it('treats an API-created design with a name as user-named', async () => {
      await service.createDesign('org-1', 'user-1', { name: 'Q1 launch', doc: makeDoc() });

      expect(repository.create).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'Q1 launch', isUserNamed: true }),
      );
    });

    it('keeps the Designer generated-name marker when it is explicit', async () => {
      await service.createDesign('org-1', 'user-1', {
        name: 'Instagram Post · Dec 8',
        doc: makeDoc(),
        isUserNamed: false,
      });

      expect(repository.create).toHaveBeenCalledWith(
        expect.objectContaining({ isUserNamed: false }),
      );
    });

    it('rejects an invalid doc with BadRequestException', async () => {
      await expect(
        service.createDesign('org-1', 'user-1', {
          name: 'Bad',
          doc: { mode: 'image', outputs: [] },
          width: 1080,
          height: 1080,
        })
      ).rejects.toThrow(BadRequestException);
    });

    it('clamps an out-of-range legacy doc instead of rejecting', async () => {
      const doc = makeDoc({
        output: { width: 99999, height: 99999, opacity: 1.5 },
      });
      await service.createDesign('org-1', 'user-1', {
        name: 'Legacy',
        doc,
        width: 1080,
        height: 1080,
      });

      const saved = repository.create.mock.calls[0][0].doc;
      expect(saved.outputs[0].width).toBeLessThanOrEqual(16384);
      expect(saved.outputs[0].height).toBeLessThanOrEqual(16384);
    });

    it('renders a server preview when an image design has no client thumbnail', async () => {
      previewService.renderPreviewBuffer.mockResolvedValue(Buffer.from('png'));
      previewService.uploadPreview.mockResolvedValue('server-preview');

      await service.createDesign('org-1', 'user-1', { name: 'Image', doc: makeDoc() });

      expect(previewService.renderPreviewBuffer).toHaveBeenCalledWith(
        expect.objectContaining({ mode: 'image' }),
        { orgId: 'org-1' }
      );
      expect(repository.create).toHaveBeenCalledWith(
        expect.objectContaining({ previewFileId: 'server-preview', previewDataUrl: null })
      );
    });
  });

  describe('updateDesign', () => {
    it('rejects a stale updatedAt revision with a conflict', async () => {
      repository.update.mockResolvedValue(null);
      repository.findById.mockResolvedValue({ id: 'd1', updatedAt: new Date('2026-12-10T12:01:00.000Z') });

      await expect(service.updateDesign('org-1', 'd1', {
        name: 'Stale save',
        updatedAt: '2026-12-10T12:00:00.000Z',
      })).rejects.toThrow(ConflictException);
      expect(repository.update).toHaveBeenCalledWith(
        'd1',
        'org-1',
        { name: 'Stale save', isUserNamed: true },
        new Date('2026-12-10T12:00:00.000Z'),
      );
    });

    it('derives width/height from doc when doc is provided', async () => {
      const doc = makeDoc({ output: { width: 1920, height: 1080 } });
      await service.updateDesign('org-1', 'd1', {
        name: 'Updated',
        doc,
        width: 100,
        height: 100,
      });

      expect(repository.update).toHaveBeenCalledWith(
        'd1',
        'org-1',
        expect.objectContaining({
          name: 'Updated',
          width: 1920,
          height: 1080,
        })
      );
    });

    it('passes caller width/height through when doc is absent', async () => {
      await service.updateDesign('org-1', 'd1', {
        name: 'Renamed',
        width: 400,
        height: 300,
      });

      expect(repository.update).toHaveBeenCalledWith(
        'd1',
        'org-1',
        expect.objectContaining({
          name: 'Renamed',
          width: 400,
          height: 300,
        })
      );
    });

    it('validates an owned folder and persists a folder-only move', async () => {
      fileService.getFolder.mockResolvedValue({ id: 'folder-1', organizationId: 'org-1' });

      await service.updateDesign('org-1', 'd1', { folderId: 'folder-1' });

      expect(fileService.getFolder).toHaveBeenCalledWith('org-1', 'folder-1');
      expect(repository.update).toHaveBeenCalledWith('d1', 'org-1', { folderId: 'folder-1' });
    });

    it('allows unfiled moves without a folder lookup', async () => {
      await service.updateDesign('org-1', 'd1', { folderId: null });

      expect(fileService.getFolder).not.toHaveBeenCalled();
      expect(repository.update).toHaveBeenCalledWith('d1', 'org-1', { folderId: null });
    });

    it('rejects a foreign or missing folder before updating', async () => {
      fileService.getFolder.mockRejectedValue(new NotFoundException('Folder not found'));

      await expect(service.updateDesign('org-1', 'd1', { folderId: 'foreign-folder' }))
        .rejects.toThrow(NotFoundException);
      expect(repository.update).not.toHaveBeenCalled();
    });

    it('passes the user-named flag through to the repository', async () => {
      await service.updateDesign('org-1', 'd1', { name: 'Renamed', isUserNamed: true });

      expect(repository.update).toHaveBeenCalledWith(
        'd1',
        'org-1',
        expect.objectContaining({ name: 'Renamed', isUserNamed: true }),
      );
    });

    it('treats an API rename with no marker as user-named', async () => {
      await service.updateDesign('org-1', 'd1', { name: 'Q1 launch' });

      expect(repository.update).toHaveBeenCalledWith(
        'd1',
        'org-1',
        expect.objectContaining({ name: 'Q1 launch', isUserNamed: true }),
      );
    });

    it('does not reset the user-named marker on a doc-only save', async () => {
      await service.updateDesign('org-1', 'd1', { doc: makeDoc() });

      expect(repository.update.mock.calls[0][2]).not.toHaveProperty('isUserNamed');
    });

    it('preserves the previous preview when the server fallback cannot render', async () => {
      repository.findById.mockResolvedValue({ id: 'd1', previewFileId: 'previous-preview' });
      previewService.renderPreviewBuffer.mockRejectedValue(new Error('renderer unavailable'));

      await service.updateDesign('org-1', 'd1', { doc: makeDoc() });

      const payload = repository.update.mock.calls[0][2];
      expect(payload).not.toHaveProperty('previewFileId');
      expect(payload).not.toHaveProperty('previewDataUrl');
      expect(fileService.softDelete).not.toHaveBeenCalled();
    });

    it('throttles thumbnail-less static preview renders without blocking later regeneration', async () => {
      previewService.renderPreviewBuffer.mockResolvedValue(Buffer.from('png'));
      previewService.uploadPreview.mockResolvedValue('server-preview');
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
      try {
        await service.updateDesign('org-1', 'd1', { doc: makeDoc() });
        await service.updateDesign('org-1', 'd1', { doc: makeDoc() });
        expect(previewService.renderPreviewBuffer).toHaveBeenCalledTimes(1);

        now.mockReturnValue(1_061_000);
        await service.updateDesign('org-1', 'd1', { doc: makeDoc() });
        expect(previewService.renderPreviewBuffer).toHaveBeenCalledTimes(2);
      } finally {
        now.mockRestore();
      }
    });
  });

  describe('createTemplate', () => {
    it('validates and persists the clamped doc', async () => {
      const doc = makeDoc();
      await service.createTemplate({
        organizationId: 'org-1',
        name: 'Tmpl',
        category: 'social',
        doc,
      });

      expect(repository.createTemplate).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: 'org-1',
          name: 'Tmpl',
          category: 'social',
          doc: expect.objectContaining({ mode: 'image' }),
        })
      );
    });

    it('rejects a bad template doc', async () => {
      await expect(
        service.createTemplate({
          organizationId: 'org-1',
          name: 'Bad',
          category: 'social',
          doc: { mode: 'image', outputs: [] },
        })
      ).rejects.toThrow(BadRequestException);
    });

    it('uses a server preview when no template thumbnail is supplied', async () => {
      previewService.renderPreviewBuffer.mockResolvedValue(Buffer.from('png'));
      previewService.uploadPreview.mockResolvedValue('server-template-preview');

      await service.createTemplate({
        organizationId: 'org-1',
        name: 'Tmpl',
        category: 'social',
        doc: makeDoc(),
      });

      expect(repository.createTemplate).toHaveBeenCalledWith(
        expect.objectContaining({ thumbnailFileId: 'server-template-preview' })
      );
    });

    it('renders video template previews server-side instead of trusting a stage snapshot', async () => {
      fileService.getFileById.mockResolvedValue({ id: 'client-preview' });
      previewService.renderPreviewBuffer.mockResolvedValue(Buffer.from('png'));
      previewService.uploadPreview.mockResolvedValue('server-video-preview');
      const doc = {
        mode: 'video',
        outputs: [{
          id: 'out-1', formatId: 'reel', name: 'Reel', width: 1080, height: 1920,
          fps: 30, durationMs: 5000, tracks: [],
        }],
      };

      await service.createTemplate({
        organizationId: 'org-1',
        name: 'Video tmpl',
        category: 'video',
        doc,
        thumbnailFileId: 'client-preview',
      });

      expect(repository.createTemplate).toHaveBeenCalledWith(
        expect.objectContaining({ thumbnailFileId: 'server-video-preview' })
      );
      expect(fileService.softDelete).toHaveBeenCalledWith('client-preview', 'org-1');
    });
  });

  describe('updateTemplate', () => {
    beforeEach(() => {
      repository.findTemplateForOrg.mockResolvedValue({ id: 't1', organizationId: 'org-1' });
    });

    it('validates the doc when present', async () => {
      const doc = makeDoc();
      await service.updateTemplate('org-1', 't1', { doc });

      expect(repository.updateTemplate).toHaveBeenCalledWith(
        't1',
        'org-1',
        expect.objectContaining({
          doc: expect.objectContaining({ mode: 'image' }),
        })
      );
    });

    it('404s on a deleted or foreign template before writing', async () => {
      repository.findTemplateForOrg.mockResolvedValue(null);

      await expect(
        service.updateTemplate('org-1', 't1', { name: 'Renamed' })
      ).rejects.toThrow(NotFoundException);
      expect(repository.updateTemplate).not.toHaveBeenCalled();
    });

    it('deleteTemplate 404s on a deleted or foreign template and never deletes', async () => {
      repository.findTemplateForOrg.mockResolvedValue(null);

      await expect(service.deleteTemplate('org-1', 't1')).rejects.toThrow(NotFoundException);
      expect(repository.deleteTemplate).not.toHaveBeenCalled();
    });

    it('bumps previewRevision on a document save so older previews go stale', async () => {
      await service.updateTemplate('org-1', 't1', { doc: makeDoc() });

      expect(repository.updateTemplate).toHaveBeenCalledWith(
        't1',
        'org-1',
        expect.objectContaining({ previewRevision: { increment: 1 } })
      );
    });

    it('does not bump previewRevision for metadata-only updates', async () => {
      await service.updateTemplate('org-1', 't1', { name: 'Renamed' });

      expect(repository.updateTemplate).toHaveBeenCalledWith(
        't1',
        'org-1',
        expect.not.objectContaining({ previewRevision: expect.anything() })
      );
    });

    it('links an animated preview only when its revision is still current', async () => {
      repository.linkTemplatePreview.mockResolvedValue({
        linked: true,
        currentThumbnailFileId: 'static-jpeg',
        previousThumbnailFileId: 'static-jpeg',
      });

      const result = await service.linkTemplatePreview('org-1', 't1', 4, 'anim-webp');

      expect(repository.linkTemplatePreview).toHaveBeenCalledWith('t1', 'org-1', 4, 'anim-webp');
      expect(result.linked).toBe(true);
      expect(fileService.softDelete).toHaveBeenCalledWith('static-jpeg', 'org-1');
    });

    it('leaves the current thumbnail and File untouched for a stale revision', async () => {
      repository.linkTemplatePreview.mockResolvedValue({
        linked: false,
        currentThumbnailFileId: 'newer-webp',
        previousThumbnailFileId: null,
      });

      const result = await service.linkTemplatePreview('org-1', 't1', 3, 'older-webp');

      expect(result.linked).toBe(false);
      expect(fileService.softDelete).not.toHaveBeenCalled();
    });
  });

  describe('listTemplates', () => {
    it('slims each doc to its mode and maps the thumbnail file', async () => {
      repository.findTemplatesByOrg.mockResolvedValue([
        {
          id: 't1',
          name: 'Video Ad',
          doc: makeDoc({ doc: { mode: 'video' } }),
          thumbnailFile: { path: '/uploads/thumb.jpg' },
        },
        {
          id: 't2',
          name: 'Square',
          doc: makeDoc(),
          thumbnailFile: null,
        },
      ]);

      const out = await service.listTemplates('org-1');

      // The gallery reads the mode (badge/bucketing/confirm) but never the
      // document — the apply flow fetches it via getTemplate.
      expect(out[0].doc).toEqual({ mode: 'video' });
      expect(out[0].thumbnail).toBe('/uploads/thumb.jpg');
      expect(out[1].doc).toEqual({ mode: 'image' });
      expect(out[1].thumbnail).toBeNull();
    });
  });

  describe('instantiateTemplate', () => {
    it('returns a detached, re-identified doc for a system template', async () => {
      const doc = makeDoc({ output: { id: 'tpl-out-1' } });
      repository.findTemplateForOrg.mockResolvedValue({
        id: 't1',
        organizationId: null,
        isSystem: true,
        doc,
      });

      const instance = await service.instantiateTemplate('org-1', 't1');

      expect(repository.findTemplateForOrg).toHaveBeenCalledWith('t1', 'org-1');
      expect(instance.outputs[0].id).not.toBe('tpl-out-1');
      expect(instance.outputs[0].id).toMatch(/^out-/);
    });

    it('preserves grouped-layer relationships and effects when instantiating', async () => {
      const doc = makeDoc({
        output: {
          children: [
            {
              id: 'tpl-group', type: 'group', name: 'Group',
              x: 0, y: 0, width: 0, height: 0,
              rotation: 0, opacity: 1, locked: false, hidden: false,
            },
            {
              id: 'tpl-leaf', type: 'text', name: 'Leaf', parentId: 'tpl-group',
              x: 10, y: 20, width: 200, height: 60,
              rotation: 0, opacity: 1, locked: false, hidden: false,
              text: 'Grouped', styles: [{ type: 'drop-shadow', angle: 45, distance: 4 }],
            },
          ],
        },
      });
      repository.findTemplateForOrg.mockResolvedValue({
        id: 't1', organizationId: null, isSystem: true, doc,
      });

      const instance = await service.instantiateTemplate('org-1', 't1');
      const [group, leaf] = instance.outputs[0].children as any[];

      expect(leaf.parentId).toBe(group.id);
      expect(group.id).not.toBe('tpl-group');
      expect(leaf.id).not.toBe('tpl-leaf');
      expect(leaf.styles).toEqual([{ type: 'drop-shadow', angle: 45, distance: 4 }]);
    });

    it('throws NotFoundException for a cross-org template', async () => {
      repository.findTemplateForOrg.mockResolvedValue(null);

      await expect(
        service.instantiateTemplate('org-1', 't1')
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('placeAsset', () => {
    it('imports the url, lands a renderable image element, and returns fileId', async () => {
      const doc = makeDoc();
      fileService.importFromUrl.mockResolvedValue({
        id: 'file-1',
        path: 'http://localhost/uploads/file-1.png',
      });

      const { doc: updated, fileId } = await service.placeAsset('org-1', doc, {
        url: 'https://cdn/image.png',
        outputIndex: 0,
        name: 'Hero image',
      });

      expect(fileService.importFromUrl).toHaveBeenCalledWith('org-1', {
        url: 'https://cdn/image.png',
        name: 'Hero image',
      });
      expect(fileId).toBe('file-1');
      const imageEl = updated.outputs[0].children.find((c: any) => c.type === 'image');
      expect(imageEl).toBeDefined();
      expect(imageEl.src).toBe('http://localhost/uploads/file-1.png');
      expect(imageEl.fileId).toBe('file-1');
    });

    it('lets HttpException from importFromUrl propagate', async () => {
      const doc = makeDoc();
      const err = new BadRequestException('File type not allowed');
      fileService.importFromUrl.mockRejectedValue(err);

      await expect(
        service.placeAsset('org-1', doc, {
          url: 'https://cdn/bad.exe',
          outputIndex: 0,
        })
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('design open history', () => {
    it('records only successful org-scoped reads and keeps history failures non-blocking', async () => {
      repository.findById.mockResolvedValue({ id: 'd1' });
      repository.markDesignOpened.mockRejectedValue(new Error('history unavailable'));
      await expect(service.getDesign('org-1', 'd1', 'user-1')).resolves.toEqual({ id: 'd1' });
      expect(repository.markDesignOpened).toHaveBeenCalledWith('org-1', 'user-1', 'd1');

      repository.findById.mockResolvedValue(null);
      await service.getDesign('org-1', 'missing', 'user-1');
      expect(repository.markDesignOpened).toHaveBeenCalledTimes(1);
    });
  });

  describe('listDesigns', () => {
    it('maps previewUrl from the preview file path, falling back to the data URL', async () => {
      repository.findByOrg.mockResolvedValue([
        {
          id: 'd1',
          previewDataUrl: 'data:image/jpeg;base64,aaa',
          previewFile: { path: 'http://localhost/uploads/d1.png' },
        },
        { id: 'd2', previewDataUrl: 'data:image/jpeg;base64,bbb', previewFile: null },
        { id: 'd3', previewDataUrl: null, previewFile: null },
      ]);
      repository.countByOrg.mockResolvedValue(3);

      const { designs, total } = await service.listDesigns('org-1');

      expect(total).toBe(3);
      // File path wins over the data URL.
      expect(designs[0].previewUrl).toBe('http://localhost/uploads/d1.png');
      // Existing fields (incl. previewDataUrl) are preserved.
      expect(designs[0].previewDataUrl).toBe('data:image/jpeg;base64,aaa');
      // Data-URL fallback when no file is attached.
      expect(designs[1].previewUrl).toBe('data:image/jpeg;base64,bbb');
      // Null when neither exists.
      expect(designs[2].previewUrl).toBeNull();
    });
  });

  describe('listTemplates', () => {
    it('maps thumbnail from the thumbnail file path', async () => {
      repository.findTemplatesByOrg.mockResolvedValue([
        { id: 't1', thumbnailFile: { path: 'http://localhost/uploads/t1.png' } },
        { id: 't2', thumbnailFile: null },
      ]);

      const templates = await service.listTemplates('org-1');

      expect(templates[0].thumbnail).toBe('http://localhost/uploads/t1.png');
      expect(templates[1].thumbnail).toBeNull();
    });
  });

  describe('template folders', () => {
    it('createFolder validates the parent belongs to the org', async () => {
      repository.getFolder.mockResolvedValue({ id: 'f0' });

      await service.createFolder('org-1', { name: 'Ads', parentId: 'f0' });

      expect(repository.createFolder).toHaveBeenCalledWith('org-1', {
        name: 'Ads',
        parentId: 'f0',
      });
    });

    it('createFolder rejects a foreign parent folder', async () => {
      repository.getFolder.mockResolvedValue(null);

      await expect(
        service.createFolder('org-1', { name: 'Ads', parentId: 'foreign' })
      ).rejects.toThrow(NotFoundException);
      expect(repository.createFolder).not.toHaveBeenCalled();
    });

    it('updateFolder 404s on a missing folder', async () => {
      repository.getFolder.mockResolvedValue(null);

      await expect(
        service.updateFolder('org-1', 'nope', { name: 'x' })
      ).rejects.toThrow(NotFoundException);
      expect(repository.updateFolder).not.toHaveBeenCalled();
    });

    it('deleteFolder 404s on a missing folder and delegates otherwise', async () => {
      repository.getFolder.mockResolvedValueOnce(null);
      await expect(service.deleteFolder('org-1', 'nope')).rejects.toThrow(NotFoundException);

      repository.getFolder.mockResolvedValueOnce({ id: 'f1' });
      repository.countFolderActiveContents.mockResolvedValue({ templates: 0, children: 0 });
      repository.deleteFolder.mockResolvedValue({ id: 'f1' });
      expect(await service.deleteFolder('org-1', 'f1')).toEqual({ id: 'f1' });
    });

    it('deleteFolder rejects a non-empty folder with a readable 400', async () => {
      repository.getFolder.mockResolvedValueOnce({ id: 'f1' });
      repository.countFolderActiveContents.mockResolvedValue({ templates: 2, children: 0 });

      await expect(service.deleteFolder('org-1', 'f1')).rejects.toThrow(
        BadRequestException,
      );
      expect(repository.deleteFolder).not.toHaveBeenCalled();
    });

    it('deleteFolder with force unfiles contents instead of rejecting', async () => {
      repository.getFolder.mockResolvedValueOnce({ id: 'f1' });
      repository.deleteFolder.mockResolvedValue({ id: 'f1' });

      expect(await service.deleteFolder('org-1', 'f1', true)).toEqual({ id: 'f1' });
      // The emptiness check is skipped entirely in force mode.
      expect(repository.countFolderActiveContents).not.toHaveBeenCalled();
    });

    it('moveTemplate moves an org-owned template into an owned folder', async () => {
      repository.findTemplateForOrg.mockResolvedValue({
        id: 't1',
        organizationId: 'org-1',
        isSystem: false,
      });
      repository.getFolder.mockResolvedValue({ id: 'f1' });

      await service.moveTemplate('org-1', 't1', 'f1');

      expect(repository.moveTemplate).toHaveBeenCalledWith('org-1', 't1', 'f1');
    });

    it('moveTemplate null moves a template back to root without a folder lookup', async () => {
      repository.findTemplateForOrg.mockResolvedValue({
        id: 't1',
        organizationId: 'org-1',
        isSystem: false,
      });

      await service.moveTemplate('org-1', 't1', null);

      expect(repository.getFolder).not.toHaveBeenCalled();
      expect(repository.moveTemplate).toHaveBeenCalledWith('org-1', 't1', null);
    });

    it('moveTemplate rejects a system template (organizationId null)', async () => {
      repository.findTemplateForOrg.mockResolvedValue({
        id: 't1',
        organizationId: null,
        isSystem: true,
      });

      await expect(service.moveTemplate('org-1', 't1', 'f1')).rejects.toThrow(
        NotFoundException
      );
      expect(repository.moveTemplate).not.toHaveBeenCalled();
    });

    it('moveTemplate rejects a foreign folder', async () => {
      repository.findTemplateForOrg.mockResolvedValue({
        id: 't1',
        organizationId: 'org-1',
        isSystem: false,
      });
      repository.getFolder.mockResolvedValue(null);

      await expect(service.moveTemplate('org-1', 't1', 'foreign')).rejects.toThrow(
        NotFoundException
      );
      expect(repository.moveTemplate).not.toHaveBeenCalled();
    });

    it('resolveOwnedFolderId returns undefined for missing or foreign folders', async () => {
      expect(await service.resolveOwnedFolderId('org-1', null)).toBeUndefined();

      repository.getFolder.mockResolvedValue(null);
      expect(await service.resolveOwnedFolderId('org-1', 'foreign')).toBeUndefined();

      repository.getFolder.mockResolvedValue({ id: 'f1' });
      expect(await service.resolveOwnedFolderId('org-1', 'f1')).toBe('f1');
    });

    it('createTemplate attaches an owned folderId and drops a foreign one', async () => {
      repository.getFolder.mockResolvedValue({ id: 'f1' });
      await service.createTemplate({
        organizationId: 'org-1',
        name: 'Tmpl',
        category: 'social',
        doc: makeDoc(),
        folderId: 'f1',
      });
      expect(repository.createTemplate).toHaveBeenCalledWith(
        expect.objectContaining({ folderId: 'f1' })
      );

      repository.createTemplate.mockClear();
      repository.getFolder.mockResolvedValue(null);
      await service.createTemplate({
        organizationId: 'org-1',
        name: 'Tmpl',
        category: 'social',
        doc: makeDoc(),
        folderId: 'foreign',
      });
      expect(repository.createTemplate).toHaveBeenCalledWith(
        expect.objectContaining({ folderId: undefined })
      );
    });
  });

  describe('file ownership guard', () => {
    it('createTemplate passes thumbnailFileId through when the file is owned', async () => {
      fileService.getFileById.mockResolvedValue({ id: 'file-1' });
      const doc = makeDoc();

      await service.createTemplate({
        organizationId: 'org-1',
        name: 'Tmpl',
        category: 'social',
        doc,
        thumbnailFileId: 'file-1',
      });

      expect(fileService.getFileById).toHaveBeenCalledWith('org-1', 'file-1');
      expect(repository.createTemplate).toHaveBeenCalledWith(
        expect.objectContaining({ thumbnailFileId: 'file-1' })
      );
    });

    it('createDesign rejects a foreign previewFileId', async () => {
      fileService.getFileById.mockResolvedValue(null);

      await expect(
        service.createDesign('org-1', 'user-1', {
          name: 'Hero',
          doc: makeDoc(),
          previewFileId: 'foreign-file',
        })
      ).rejects.toThrow(BadRequestException);
      expect(repository.create).not.toHaveBeenCalled();
    });

    it('updateDesign rejects a foreign previewFileId', async () => {
      fileService.getFileById.mockResolvedValue(null);

      await expect(
        service.updateDesign('org-1', 'd1', { previewFileId: 'foreign-file' })
      ).rejects.toThrow(BadRequestException);
      expect(repository.update).not.toHaveBeenCalled();
    });

    it('updateTemplate rejects a foreign thumbnailFileId', async () => {
      repository.findTemplateForOrg.mockResolvedValue({ id: 't1', organizationId: 'org-1' });
      fileService.getFileById.mockResolvedValue(null);

      await expect(
        service.updateTemplate('org-1', 't1', { thumbnailFileId: 'foreign-file' })
      ).rejects.toThrow(BadRequestException);
      expect(repository.updateTemplate).not.toHaveBeenCalled();
    });

    it('createTemplate rejects a thumbnailFileId without an organizationId', async () => {
      await expect(
        service.createTemplate({
          name: 'System',
          category: 'social',
          doc: makeDoc(),
          isSystem: true,
          thumbnailFileId: 'file-1',
        })
      ).rejects.toThrow(BadRequestException);
      expect(fileService.getFileById).not.toHaveBeenCalled();
      expect(repository.createTemplate).not.toHaveBeenCalled();
    });
  });

  describe('replaced preview file cleanup', () => {
    it('updateDesign soft-deletes the previous preview file when it is replaced', async () => {
      fileService.getFileById.mockResolvedValue({ id: 'new-file' });
      repository.findById.mockResolvedValue({ id: 'd1', previewFileId: 'old-file' });

      await service.updateDesign('org-1', 'd1', { previewFileId: 'new-file' });

      expect(repository.update).toHaveBeenCalledWith(
        'd1',
        'org-1',
        expect.objectContaining({ previewFileId: 'new-file' })
      );
      expect(fileService.softDelete).toHaveBeenCalledWith('old-file', 'org-1');
    });

    it('updateDesign keeps the previous preview file when the id is unchanged', async () => {
      fileService.getFileById.mockResolvedValue({ id: 'same-file' });
      repository.findById.mockResolvedValue({ id: 'd1', previewFileId: 'same-file' });

      await service.updateDesign('org-1', 'd1', { previewFileId: 'same-file' });

      expect(fileService.softDelete).not.toHaveBeenCalled();
    });

    it('updateDesign clears previewFileId and deletes the old file on a data-URL fallback', async () => {
      repository.findById.mockResolvedValue({ id: 'd1', previewFileId: 'old-file' });

      await service.updateDesign('org-1', 'd1', {
        previewDataUrl: 'data:image/jpeg;base64,ccc',
      });

      expect(repository.update).toHaveBeenCalledWith(
        'd1',
        'org-1',
        expect.objectContaining({
          previewDataUrl: 'data:image/jpeg;base64,ccc',
          previewFileId: null,
        })
      );
      expect(fileService.softDelete).toHaveBeenCalledWith('old-file', 'org-1');
    });

    it('updateDesign does not touch preview files when no preview is in the payload', async () => {
      await service.updateDesign('org-1', 'd1', { name: 'Renamed' });

      expect(repository.findById).not.toHaveBeenCalled();
      expect(fileService.softDelete).not.toHaveBeenCalled();
    });

    it('updateDesign still saves when the old-file deletion fails', async () => {
      fileService.getFileById.mockResolvedValue({ id: 'new-file' });
      repository.findById.mockResolvedValue({ id: 'd1', previewFileId: 'old-file' });
      repository.update.mockResolvedValue({ id: 'd1' });
      fileService.softDelete.mockRejectedValue(new Error('storage down'));

      await expect(
        service.updateDesign('org-1', 'd1', { previewFileId: 'new-file' })
      ).resolves.toEqual({ id: 'd1' });
    });

    it('updateTemplate soft-deletes the previous thumbnail file when it is replaced', async () => {
      fileService.getFileById.mockResolvedValue({ id: 'new-thumb' });
      repository.findTemplateForOrg.mockResolvedValue({
        id: 't1',
        thumbnailFileId: 'old-thumb',
      });

      await service.updateTemplate('org-1', 't1', { thumbnailFileId: 'new-thumb' });

      expect(repository.updateTemplate).toHaveBeenCalledWith(
        't1',
        'org-1',
        expect.objectContaining({ thumbnailFileId: 'new-thumb' })
      );
      expect(fileService.softDelete).toHaveBeenCalledWith('old-thumb', 'org-1');
    });

    it('updateTemplate still saves when the old-file deletion fails', async () => {
      fileService.getFileById.mockResolvedValue({ id: 'new-thumb' });
      repository.findTemplateForOrg.mockResolvedValue({
        id: 't1',
        thumbnailFileId: 'old-thumb',
      });
      repository.updateTemplate.mockResolvedValue({ id: 't1' });
      fileService.softDelete.mockRejectedValue(new Error('storage down'));

      await expect(
        service.updateTemplate('org-1', 't1', { thumbnailFileId: 'new-thumb' })
      ).resolves.toEqual({ id: 't1' });
    });
  });

  describe('version history', () => {
    const designRow = () => ({
      id: 'd1',
      organizationId: 'org-1',
      name: 'Live',
      doc: makeDoc(),
      width: 1080,
      height: 1080,
      previewDataUrl: null,
      deletedAt: null,
    });

    it('createVersion snapshots the validated doc and enforces the named cap', async () => {
      repository.findById.mockResolvedValue(designRow());
      repository.createVersion.mockResolvedValue({ id: 'v1' });
      repository.trimVersions.mockResolvedValue(0);

      await service.createVersion('org-1', 'user-1', 'd1', { name: 'Before launch' });

      expect(repository.createVersion).toHaveBeenCalledWith(
        expect.objectContaining({
          designId: 'd1',
          organizationId: 'org-1',
          name: 'Before launch',
          auto: false,
          createdById: 'user-1',
          width: 1080,
          height: 1080,
          doc: expect.objectContaining({ mode: 'image' }),
        })
      );
      expect(repository.trimVersions).toHaveBeenCalledWith('d1', false, 20);
    });

    it('createVersion trims auto snapshots against the smaller auto cap', async () => {
      repository.findById.mockResolvedValue(designRow());
      repository.createVersion.mockResolvedValue({ id: 'v2' });
      repository.trimVersions.mockResolvedValue(0);

      await service.createVersion('org-1', 'user-1', 'd1', { auto: true });

      expect(repository.trimVersions).toHaveBeenCalledWith('d1', true, 10);
    });

    it('createVersion 404s on a missing design and never writes', async () => {
      repository.findById.mockResolvedValue(null);

      await expect(
        service.createVersion('org-1', 'user-1', 'gone', {})
      ).rejects.toThrow(NotFoundException);
      expect(repository.createVersion).not.toHaveBeenCalled();
    });

    it('renderPreview validates the supplied current document and renders without repository writes', async () => {
      const doc = makeDoc();
      previewService.renderPreviewBuffer.mockResolvedValue(Buffer.from('current-png'));

      const result = await service.renderPreview('org-1', doc);

      expect(result).toEqual(Buffer.from('current-png'));
      expect(previewService.renderPreviewBuffer).toHaveBeenCalledWith(
        expect.objectContaining({ mode: 'image', outputs: doc.outputs }),
        { orgId: 'org-1' }
      );
      expect(repository.create).not.toHaveBeenCalled();
      expect(repository.update).not.toHaveBeenCalled();
      expect(previewService.uploadPreview).not.toHaveBeenCalled();
    });

    it.each([
      ['image', makeDoc()],
      ['video', {
        mode: 'video',
        outputs: [{
          id: 'out-video', formatId: 'custom', name: 'Video', width: 1080, height: 1080,
          fps: 30, durationMs: 1000, tracks: [],
        }],
      }],
    ])('getVersionPreview validates and renders a %s document without persisting', async (mode, doc) => {
      repository.findById.mockResolvedValue(designRow());
      repository.findVersion.mockResolvedValue({ id: 'v1', designId: 'd1', doc });
      previewService.renderPreviewBuffer.mockResolvedValue(Buffer.from(`png-${mode}`));

      const result = await service.getVersionPreview('org-1', 'd1', 'v1');

      expect(result).toEqual(Buffer.from(`png-${mode}`));
      expect(repository.findVersion).toHaveBeenCalledWith('org-1', 'd1', 'v1');
      expect(previewService.renderPreviewBuffer).toHaveBeenCalledWith(
        expect.objectContaining({ mode }),
        { orgId: 'org-1' }
      );
      expect(previewService.uploadPreview).not.toHaveBeenCalled();
      expect(repository.update).not.toHaveBeenCalled();
    });

    it('getVersionPreview 404s before rendering a foreign or unknown version', async () => {
      repository.findById.mockResolvedValue(designRow());
      repository.findVersion.mockResolvedValue(null);

      await expect(service.getVersionPreview('org-1', 'd1', 'missing')).rejects.toThrow(NotFoundException);
      expect(previewService.renderPreviewBuffer).not.toHaveBeenCalled();
    });

    it('restoreVersion snapshots the live doc (auto) BEFORE overwriting', async () => {
      const versionDoc = makeDoc({ output: { name: 'Old layout' } });
      repository.findById.mockResolvedValue(designRow());
      repository.findVersion.mockResolvedValue({
        id: 'v1',
        designId: 'd1',
        doc: versionDoc,
      });
      repository.createVersion.mockResolvedValue({ id: 'auto-1' });
      repository.trimVersions.mockResolvedValue(0);
      repository.update.mockResolvedValue({ id: 'd1' });

      await service.restoreVersion('org-1', 'user-1', 'd1', 'v1');

      // Snapshot ran with auto:true before the design update.
      const snapshotOrder = repository.createVersion.mock.invocationCallOrder[0];
      const updateOrder = repository.update.mock.invocationCallOrder[0];
      expect(snapshotOrder).toBeLessThan(updateOrder);
      expect(repository.createVersion).toHaveBeenCalledWith(
        expect.objectContaining({ designId: 'd1', auto: true })
      );
      expect(repository.update).toHaveBeenCalledWith(
        'd1',
        'org-1',
        expect.objectContaining({
          doc: expect.objectContaining({ mode: 'image' }),
        })
      );
    });

    it('restoreVersion 404s on a foreign/unknown version', async () => {
      repository.findById.mockResolvedValue(designRow());
      repository.findVersion.mockResolvedValue(null);

      await expect(
        service.restoreVersion('org-1', 'user-1', 'd1', 'nope')
      ).rejects.toThrow(NotFoundException);
      expect(repository.update).not.toHaveBeenCalled();
    });

    it('deleteVersion removes the row and confirms', async () => {
      repository.findById.mockResolvedValue(designRow());
      repository.findVersion.mockResolvedValue({ id: 'v1', designId: 'd1' });
      repository.deleteVersion.mockResolvedValue({ count: 1 });

      await expect(
        service.deleteVersion('org-1', 'd1', 'v1')
      ).resolves.toEqual({ success: true });
      expect(repository.deleteVersion).toHaveBeenCalledWith('org-1', 'd1', 'v1');
    });

    it('getVersion 404s on a deleted or foreign design before reading a version', async () => {
      repository.findById.mockResolvedValue(null);

      await expect(service.getVersion('org-1', 'd1', 'v1')).rejects.toThrow(NotFoundException);
      expect(repository.findVersion).not.toHaveBeenCalled();
    });

    it('deleteVersion 404s on a deleted or foreign design and never deletes', async () => {
      repository.findById.mockResolvedValue(null);

      await expect(service.deleteVersion('org-1', 'd1', 'v1')).rejects.toThrow(NotFoundException);
      expect(repository.findVersion).not.toHaveBeenCalled();
      expect(repository.deleteVersion).not.toHaveBeenCalled();
    });
  });

  describe('listTemplates pagination', () => {
    it('without params returns the plain array and never counts', async () => {
      repository.findTemplatesByOrg.mockResolvedValue([
        { id: 't1', doc: { mode: 'image' }, thumbnailFile: null },
      ]);

      const out = await service.listTemplates('org-1');

      expect(Array.isArray(out)).toBe(true);
      expect((out as any[])[0]).toMatchObject({ id: 't1', thumbnail: null });
      expect(repository.findTemplatesByOrg).toHaveBeenCalledWith('org-1', undefined, undefined, undefined, undefined, {});
      expect(repository.countTemplatesByOrg).not.toHaveBeenCalled();
    });

    it('with page/limit returns the envelope and pages the repository', async () => {
      repository.findTemplatesByOrg.mockResolvedValue([
        { id: 't2', doc: { mode: 'video' }, thumbnailFile: { path: '/up/t2.png' } },
      ]);
      repository.countTemplatesByOrg.mockResolvedValue(42);

      const out = await service.listTemplates('org-1', 2, 24);

      expect(repository.findTemplatesByOrg).toHaveBeenCalledWith('org-1', 2, 24, undefined, undefined, {});
      expect(repository.countTemplatesByOrg).toHaveBeenCalledOnce();
      expect(repository.countTemplatesByOrg).toHaveBeenCalledWith('org-1', undefined, {});
      expect(repository.listTemplateCategories).not.toHaveBeenCalled();
      expect(out).toMatchObject({ total: 42, page: 2, limit: 24 });
      expect(out).not.toHaveProperty('categories');
      expect(out).not.toHaveProperty('unfiledCount');
      // Same slimmed mapping as the plain-array shape.
      expect((out as any).templates[0]).toMatchObject({
        id: 't2',
        doc: { mode: 'video' },
        thumbnail: '/up/t2.png',
      });
    });

    it('passes the selected brand through to repository ordering', async () => {
      repository.findTemplatesByOrg.mockResolvedValue([]);
      repository.countTemplatesByOrg.mockResolvedValue(0);
      await service.listTemplates('org-1', 1, 24, 'brand-1');
      expect(repository.findTemplatesByOrg).toHaveBeenCalledWith('org-1', 1, 24, 'brand-1', undefined, {});
    });

    it('passes the org-only scope through to list and count', async () => {
      repository.findTemplatesByOrg.mockResolvedValue([]);
      repository.countTemplatesByOrg.mockResolvedValue(0);
      await service.listTemplates('org-1', 1, 24, 'brand-1', 'org');
      expect(repository.findTemplatesByOrg).toHaveBeenCalledWith('org-1', 1, 24, 'brand-1', 'org', {});
      expect(repository.countTemplatesByOrg).toHaveBeenCalledWith('org-1', 'org', {});
    });

    it('passes full-library filters and returns canonical facets with an independent no-folder count', async () => {
      repository.findTemplatesByOrg.mockResolvedValue([]);
      repository.countTemplatesByOrg.mockResolvedValue(3);
      repository.listTemplateCategories.mockResolvedValue([
        { category: 'instagram-post', mode: 'image' },
        { category: 'IG Post', mode: 'image' },
        { category: null, mode: 'video' },
        { category: '', mode: 'image' },
      ]);
      repository.getFolder.mockResolvedValue({ id: 'folder-1' });
      const options = { query: 'launch', sort: 'recent' as const, userId: 'user-1', folderId: 'folder-1', category: 'ig-post' };

      const out = await service.listTemplates('org-1', 1, 24, 'brand-1', undefined, options);

      expect(repository.getFolder).toHaveBeenCalledWith('org-1', 'folder-1');
      expect(repository.findTemplatesByOrg).toHaveBeenCalledWith('org-1', 1, 24, 'brand-1', undefined, options);
      expect(repository.countTemplatesByOrg).toHaveBeenCalledWith('org-1', undefined, options);
      expect(repository.countTemplatesByOrg).toHaveBeenCalledWith('org-1', 'org', { folderId: null });
      expect(out).toMatchObject({
        categories: expect.arrayContaining([
          { key: 'ig-post', label: 'IG Post' },
          { key: 'video', label: 'Video' },
          { key: 'other', label: 'Other' },
        ]),
        unfiledCount: 3,
      });
      expect((out as any).categories.filter((entry: any) => entry.key === 'ig-post')).toHaveLength(1);
    });
  });

  describe('video preview regen on save', () => {
    const videoDoc = {
      mode: 'video',
      outputs: [
        {
          id: 'out-1',
          formatId: 'reel',
          name: 'Reel',
          width: 1080,
          height: 1920,
          fps: 30,
          durationMs: 5000,
          tracks: [],
        },
      ],
    };

    beforeEach(() => {
      // Pass-through validation: these tests exercise the regen behavior, not
      // the doc schema.
      (service as any)._designerDocService = { validate: (d: any) => d };
      fileService.getFileById.mockResolvedValue({ id: 'client-file' });
    });

    it('createDesign regenerates the preview server-side for a video doc', async () => {
      previewService.renderPreviewBuffer.mockResolvedValue(Buffer.from('png'));
      previewService.uploadPreview.mockResolvedValue('regen-file');

      await service.createDesign('org-1', 'user-1', {
        name: 'Video',
        doc: videoDoc,
        previewFileId: 'client-file',
      });

      expect(previewService.renderPreviewBuffer).toHaveBeenCalled();
      expect(previewService.uploadPreview).toHaveBeenCalledWith('org-1', Buffer.from('png'));
      expect(repository.create).toHaveBeenCalledWith(
        expect.objectContaining({ previewFileId: 'regen-file' })
      );
      // The superseded client snapshot is trashed.
      expect(fileService.softDelete).toHaveBeenCalledWith('client-file', 'org-1');
    });

    it('createDesign saves no preview and cleans the client file when regen fails', async () => {
      previewService.renderPreviewBuffer.mockRejectedValue(new Error('no canvas'));

      await service.createDesign('org-1', 'user-1', {
        name: 'Video',
        doc: videoDoc,
        previewFileId: 'client-file',
        previewDataUrl: 'data:image/jpeg;base64,zzz',
      });

      const payload = repository.create.mock.calls[0][0];
      expect(payload.previewFileId).toBeUndefined();
      expect(payload.previewDataUrl).toBeUndefined();
      expect(fileService.softDelete).toHaveBeenCalledWith('client-file', 'org-1');
    });

    it('createDesign keeps an image client preview without rendering a duplicate', async () => {
      await service.createDesign('org-1', 'user-1', {
        name: 'Image',
        doc: makeDoc(),
        previewFileId: 'client-file',
      });

      expect(previewService.renderPreviewBuffer).not.toHaveBeenCalled();
      expect(repository.create).toHaveBeenCalledWith(
        expect.objectContaining({ previewFileId: 'client-file' })
      );
    });

    it('two video saves inside 60 seconds cannot replace the good server poster', async () => {
      previewService.renderPreviewBuffer.mockResolvedValue(Buffer.from('png'));
      previewService.uploadPreview.mockResolvedValue('regen-file');
      repository.findById.mockResolvedValue({ id: 'd1', previewFileId: 'old-file' });

      await service.updateDesign('org-1', 'd1', { doc: videoDoc, previewFileId: 'client-1' });
      await service.updateDesign('org-1', 'd1', { doc: videoDoc, previewFileId: 'client-2' });

      expect(previewService.renderPreviewBuffer).toHaveBeenCalledTimes(1);
      expect(repository.update).toHaveBeenNthCalledWith(
        1,
        'd1',
        'org-1',
        expect.objectContaining({ previewFileId: 'regen-file' })
      );
      const throttledPayload = repository.update.mock.calls[1][2];
      expect(throttledPayload).not.toHaveProperty('previewFileId');
      expect(throttledPayload).not.toHaveProperty('previewDataUrl');
      expect(fileService.softDelete).toHaveBeenCalledWith('old-file', 'org-1');
      expect(fileService.softDelete).toHaveBeenCalledWith('client-1', 'org-1');
      expect(fileService.softDelete).toHaveBeenCalledWith('client-2', 'org-1');
    });

    it('updateDesign preserves the old preview and cleans the client file when regen fails', async () => {
      previewService.renderPreviewBuffer.mockRejectedValue(new Error('render down'));
      repository.findById.mockResolvedValue({ id: 'd1', previewFileId: 'old-file' });

      await service.updateDesign('org-1', 'd1', {
        doc: videoDoc,
        previewFileId: 'client-file',
        previewDataUrl: 'data:image/jpeg;base64,zzz',
      });

      const payload = repository.update.mock.calls[0][2];
      expect(payload.doc).toMatchObject({ mode: 'video' });
      expect(payload).not.toHaveProperty('previewFileId');
      expect(payload).not.toHaveProperty('previewDataUrl');
      expect(fileService.softDelete).toHaveBeenCalledWith('client-file', 'org-1');
      expect(fileService.softDelete).not.toHaveBeenCalledWith('old-file', 'org-1');
    });
  });

  describe('renderTemplatePreview', () => {
    it('renders the selected output at a bounded 1200px long side', async () => {
      const doc = makeDoc({ output: { width: 1080, height: 1350 } });
      doc.outputs.push({ ...doc.outputs[0], id: 'out-2', width: 1920, height: 1080 });
      repository.findTemplateForOrg.mockResolvedValue({ id: 't1', doc });
      previewService.renderPreviewBuffer.mockResolvedValue(Buffer.from('png'));

      await expect(service.renderTemplatePreview('org-1', 't1', 1)).resolves.toEqual(Buffer.from('png'));

      expect(repository.findTemplateForOrg).toHaveBeenCalledWith('t1', 'org-1');
      expect(previewService.renderPreviewBuffer).toHaveBeenCalledWith(
        expect.objectContaining({ outputs: expect.any(Array) }),
        { orgId: 'org-1', outputIndex: 1, pixelRatio: 0.625 },
      );
    });

    it('does not upscale smaller outputs and rejects missing templates or outputs', async () => {
      const doc = makeDoc({ output: { width: 1080, height: 1350 } });
      repository.findTemplateForOrg.mockResolvedValue({ id: 't1', doc });
      previewService.renderPreviewBuffer.mockResolvedValue(Buffer.from('png'));
      await service.renderTemplatePreview('org-1', 't1');
      expect(previewService.renderPreviewBuffer).toHaveBeenCalledWith(
        expect.anything(),
        { orgId: 'org-1', outputIndex: 0, pixelRatio: 1200 / 1350 },
      );

      await expect(service.renderTemplatePreview('org-1', 't1', 4)).rejects.toBeInstanceOf(BadRequestException);
      repository.findTemplateForOrg.mockResolvedValue(null);
      await expect(service.renderTemplatePreview('org-1', 'missing')).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('regenPreviews', () => {
    const imageDoc = { mode: 'image', outputs: [{ children: [{ type: 'text' }] }] };
    const blankDoc = { mode: 'image', outputs: [{ children: [] }] };
    const videoDoc = { mode: 'video', outputs: [{ tracks: [{ clips: [{ id: 'c1' }] }] }] };

    beforeEach(() => {
      // Pass-through validation: these tests exercise the selection rule, not
      // the doc schema.
      (service as any)._designerDocService = { validate: (d: any) => d };
      previewService.renderPreviewBuffer.mockResolvedValue(Buffer.from('png'));
      previewService.uploadPreview.mockResolvedValue('new-file');
      repository.findDesignsForPreviewRegen.mockResolvedValue([
        // Missing preview AND non-blank → regen.
        { id: 'd1', doc: imageDoc, previewFileId: null, previewDataUrl: null },
        // Video mode → regen even though a preview exists.
        { id: 'd2', doc: videoDoc, previewFileId: 'old-file', previewDataUrl: null },
        // Image doc with a preview → skipped.
        { id: 'd3', doc: imageDoc, previewFileId: 'keep-file', previewDataUrl: null },
        // Blank doc → skipped even though the preview is missing.
        { id: 'd4', doc: blankDoc, previewFileId: null, previewDataUrl: null },
      ]);
      repository.findTemplatesForPreviewRegen.mockResolvedValue([
        { id: 't1', organizationId: 'org-1', doc: imageDoc, thumbnailFileId: null },
        { id: 't2', organizationId: 'org-1', doc: imageDoc, thumbnailFileId: 'keep-thumb' },
        // System template (shared, organizationId null) with no thumbnail →
        // regen via the minimal unscoped thumbnail write.
        { id: 't3', organizationId: null, doc: imageDoc, thumbnailFileId: null },
      ]);
    });

    it('regenerates missing previews and video docs, skips the rest', async () => {
      const result = await service.regenPreviews('org-1');

      expect(repository.update).toHaveBeenCalledTimes(2);
      expect(repository.update).toHaveBeenCalledWith(
        'd1',
        'org-1',
        expect.objectContaining({ previewFileId: 'new-file' })
      );
      expect(repository.update).toHaveBeenCalledWith(
        'd2',
        'org-1',
        expect.objectContaining({ previewFileId: 'new-file' })
      );
      expect(repository.updateTemplate).toHaveBeenCalledTimes(1);
      expect(repository.updateTemplate).toHaveBeenCalledWith(
        't1',
        'org-1',
        expect.objectContaining({ thumbnailFileId: 'new-file' })
      );
      expect(repository.setTemplateThumbnail).toHaveBeenCalledTimes(1);
      expect(repository.setTemplateThumbnail).toHaveBeenCalledWith('t3', 'new-file');
      expect(result).toEqual({
        videoThumbnails: { scanned: 0, generated: 0, reclassified: 0, failed: 0 },
        designFileMetadata: { scanned: 0, updated: 0, skipped: 0, failed: 0 },
        designs: { scanned: 4, regenerated: 2, skipped: 2, failed: 0 },
        templates: { scanned: 3, regenerated: 2, skipped: 1, failed: 0 },
      });
      // Missing video file thumbnails are backfilled BEFORE the preview sweep.
      expect(videoThumbnailService.backfillOrgThumbnails).toHaveBeenCalledWith('org-1');
      // The replaced stored preview file is trashed.
      expect(fileService.softDelete).toHaveBeenCalledWith('old-file', 'org-1');
    });

    it('counts a per-item failure without aborting the run', async () => {
      previewService.renderPreviewBuffer
        .mockRejectedValueOnce(new Error('bad doc'))
        .mockResolvedValue(Buffer.from('png'));

      const result = await service.regenPreviews('org-1');

      expect(result.designs.failed + result.templates.failed).toBe(1);
      expect(result.designs.regenerated + result.templates.regenerated).toBe(3);
    });

    it('forces source thumbnails and only targeted design/template previews', async () => {
      const sourceDoc = {
        mode: 'video',
        outputs: [{
          tracks: [{
            type: 'video',
            clips: [
              { id: 'c1', fileId: 'video-1' },
              { id: 'c2', src: '/uploads/org-1/legacy.mp4' },
            ],
          }],
        }],
      };
      repository.findDesignsForPreviewRegen.mockResolvedValue([
        { id: 'target-design', doc: sourceDoc, previewFileId: 'old-file', previewDataUrl: null },
      ]);
      repository.findTemplatesForPreviewRegen.mockResolvedValue([
        { id: 'target-template', organizationId: 'org-1', doc: sourceDoc, thumbnailFileId: 'old-thumb' },
      ]);
      fileService.getFileByPath.mockResolvedValue({ id: 'video-2' });
      videoThumbnailService.repairThumbnails.mockResolvedValue({
        scanned: 2, generated: 2, reclassified: 0, failed: 0,
      });

      const result = await service.regenPreviews('org-1', {
        designIds: ['target-design'],
        templateIds: ['target-template'],
        forceSourceThumbnails: true,
      });

      expect(repository.findDesignsForPreviewRegen).toHaveBeenCalledWith('org-1', ['target-design']);
      expect(repository.findTemplatesForPreviewRegen).toHaveBeenCalledWith('org-1', ['target-template'], false);
      expect(videoThumbnailService.repairThumbnails).toHaveBeenCalledWith('org-1', ['video-1', 'video-2']);
      expect(videoThumbnailService.backfillOrgThumbnails).not.toHaveBeenCalled();
      expect(fileService.backfillDesignMetadata).not.toHaveBeenCalled();
      expect(result.videoThumbnails.generated).toBe(2);
      expect(result.designs).toEqual({ scanned: 1, regenerated: 1, skipped: 0, failed: 0 });
      expect(result.templates).toEqual({ scanned: 1, regenerated: 1, skipped: 0, failed: 0 });
    });

    it('forces a targeted static template regeneration and reports cleanup and counts', async () => {
      repository.findDesignsForPreviewRegen.mockResolvedValue([]);
      repository.findTemplatesForPreviewRegen.mockResolvedValue([
        { id: 't2', organizationId: 'org-1', doc: imageDoc, thumbnailFileId: 'keep-thumb' },
      ]);

      const result = await service.regenPreviews('org-1', { templateIds: ['t2'] });

      expect(repository.findDesignsForPreviewRegen).toHaveBeenCalledWith('org-1', []);
      expect(repository.findTemplatesForPreviewRegen).toHaveBeenCalledWith('org-1', ['t2'], false);
      expect(repository.updateTemplate).toHaveBeenCalledWith(
        't2', 'org-1', { thumbnailFileId: 'new-file' },
      );
      expect(fileService.softDelete).toHaveBeenCalledWith('keep-thumb', 'org-1');
      expect(result.designs).toEqual({ scanned: 0, regenerated: 0, skipped: 0, failed: 0 });
      expect(result.templates).toEqual({ scanned: 1, regenerated: 1, skipped: 0, failed: 0 });
    });

    it('does not sweep the unspecified record kind in targeted mode', async () => {
      repository.findDesignsForPreviewRegen.mockResolvedValue([]);
      repository.findTemplatesForPreviewRegen.mockResolvedValue([]);

      await service.regenPreviews('org-1', { designIds: ['only-design'] });

      expect(repository.findDesignsForPreviewRegen).toHaveBeenCalledWith('org-1', ['only-design']);
      expect(repository.findTemplatesForPreviewRegen).toHaveBeenCalledWith('org-1', [], false);
      expect(previewService.renderPreviewBuffer).not.toHaveBeenCalled();
    });

    it('leaves a system template untouched in an ordinary targeted run', async () => {
      repository.findDesignsForPreviewRegen.mockResolvedValue([]);
      repository.findTemplatesForPreviewRegen.mockResolvedValue([]);

      const result = await service.regenPreviews('org-1', { templateIds: ['system-template'] });

      expect(repository.findTemplatesForPreviewRegen).toHaveBeenCalledWith(
        'org-1',
        ['system-template'],
        false
      );
      expect(previewService.renderPreviewBuffer).not.toHaveBeenCalled();
      expect(previewService.uploadPreview).not.toHaveBeenCalled();
      expect(repository.updateTemplate).not.toHaveBeenCalled();
      expect(repository.setTemplateThumbnail).not.toHaveBeenCalled();
      expect(fileService.softDelete).not.toHaveBeenCalled();
      expect(result.templates).toEqual({ scanned: 0, regenerated: 0, skipped: 0, failed: 0 });
    });

    it('cleans a newly uploaded preview when linking it fails', async () => {
      repository.findDesignsForPreviewRegen.mockResolvedValue([
        { id: 'd1', doc: imageDoc, previewFileId: null, previewDataUrl: null },
      ]);
      repository.findTemplatesForPreviewRegen.mockResolvedValue([]);
      repository.update.mockRejectedValue(new Error('db down'));

      const result = await service.regenPreviews('org-1');

      expect(result.designs.failed).toBe(1);
      expect(fileService.softDelete).toHaveBeenCalledWith('new-file', 'org-1');
    });
  });

  describe('importLibraryDesign', () => {
    const snapshot = () => Buffer.from(buildPostmillFile(makeDoc({
      doc: { version: DESIGNER_DOC_VERSION },
      output: {
        id: 'source-output',
        children: [{
          id: 'source-element',
          type: 'text',
          x: 0,
          y: 0,
          width: 100,
          height: 50,
          rotation: 0,
          opacity: 1,
          locked: false,
          hidden: false,
          text: 'Exported snapshot',
        }],
      },
    }) as any, 'Snapshot'));

    it('rejects a missing or foreign file without reading storage', async () => {
      fileService.getFileById.mockResolvedValue(null);

      await expect(service.importLibraryDesign('org-1', 'user-1', 'file-1'))
        .rejects.toBeInstanceOf(NotFoundException);
      expect(storageService.resolveAdapterForFile).not.toHaveBeenCalled();
    });

    it('rejects non-pdesign and over-1GB files', async () => {
      fileService.getFileById.mockResolvedValueOnce({
        id: 'file-1', name: 'image.png', originalName: null, fileSize: 10,
      });
      await expect(service.importLibraryDesign('org-1', 'user-1', 'file-1'))
        .rejects.toBeInstanceOf(BadRequestException);

      fileService.getFileById.mockResolvedValueOnce({
        id: 'file-1', name: 'huge.pdesign', originalName: null,
        fileSize: 1024 * 1024 * 1024 + 1,
      });
      await expect(service.importLibraryDesign('org-1', 'user-1', 'file-1'))
        .rejects.toThrow(/max 1 GB/);
      expect(storageService.resolveAdapterForFile).not.toHaveBeenCalled();
    });

    it('reads through the folder adapter and creates a new design from the snapshot', async () => {
      const bytes = snapshot();
      const readFile = vi.fn().mockResolvedValue(bytes);
      storageService.resolveAdapterForFile.mockResolvedValue({ adapter: { readFile }, configId: null });
      fileService.getFileById.mockResolvedValue({
        id: 'file-1',
        name: 'generated-storage-name',
        originalName: 'original.pdesign',
        path: 'org/file.zip',
        folderId: 'folder-1',
        fileSize: bytes.length,
      });
      repository.create.mockImplementation((payload: any) => ({ id: 'new-design', ...payload }));

      const created = await service.importLibraryDesign('org-1', 'user-1', 'file-1');

      expect(storageService.resolveAdapterForFile).toHaveBeenCalledWith(
        expect.objectContaining({ folderId: 'folder-1' }),
        'org-1'
      );
      expect(readFile).toHaveBeenCalledWith('org/file.zip');
      expect(created.id).toBe('new-design');
      expect(repository.create).toHaveBeenCalledWith(expect.objectContaining({
        organizationId: 'org-1',
        createdById: 'user-1',
        name: 'Snapshot',
        doc: expect.objectContaining({
          outputs: [expect.objectContaining({
            id: expect.not.stringMatching('source-output'),
            children: [expect.objectContaining({
              id: expect.not.stringMatching('source-element'),
              text: 'Exported snapshot',
            })],
          })],
        }),
      }));
      expect(repository.update).not.toHaveBeenCalled();
      expect(repository.updateTemplate).not.toHaveBeenCalled();
    });
  });

  describe('importDesign (.pdesign / .json)', () => {
    const docWithIds = () =>
      makeDoc({
        doc: { version: DESIGNER_DOC_VERSION },
        output: {
          id: 'out-source',
          children: [
            {
              id: 'el-source',
              type: 'text',
              x: 0,
              y: 0,
              width: 100,
              height: 50,
              rotation: 0,
              opacity: 1,
              locked: false,
              hidden: false,
              text: 'Hello',
            },
          ],
        },
      });

    it('imports a .pdesign: re-mints ids and names the design from the manifest', async () => {
      const bytes = buildPostmillFile(docWithIds() as any, 'Party Invite');
      repository.create.mockImplementation((payload: any) => payload);

      const created = await service.importDesign('org-1', 'user-1', {
        buffer: Buffer.from(bytes),
        originalname: 'whatever.pdesign',
      });

      expect(repository.create).toHaveBeenCalledWith(
        expect.objectContaining({ organizationId: 'org-1', createdById: 'user-1', name: 'Party Invite' })
      );
      const out = created.doc.outputs[0];
      expect(out.id).not.toBe('out-source');
      expect(out.id).toMatch(/^out-/);
      expect(out.children[0].id).not.toBe('el-source');
      expect(out.children[0].id).toMatch(/^el-/);
      // ...while the content survives verbatim.
      expect(out.children[0].text).toBe('Hello');
    });

    it('imports a video .pdesign without persisting a black fallback preview', async () => {
      const importedVideo = {
        version: DESIGNER_DOC_VERSION,
        mode: 'video',
        outputs: [{
          id: 'out-video',
          formatId: 'reel',
          name: 'Reel',
          width: 1080,
          height: 1920,
          fps: 30,
          durationMs: 5000,
          tracks: [{
            id: 'track-video',
            type: 'video',
            clips: [{
              id: 'clip-video',
              startMs: 0,
              endMs: 5000,
              fileId: 'source-video',
              src: '/uploads/org-1/source.mp4',
            }],
          }],
        }],
      };
      previewService.renderPreviewBuffer.mockRejectedValue(new Error('poster unresolved'));
      repository.create.mockImplementation((payload: any) => payload);

      const created = await service.importDesign('org-1', 'user-1', {
        buffer: Buffer.from(buildPostmillFile(importedVideo as any, 'Video Import')),
        originalname: 'video.pdesign',
      });

      expect(created.name).toBe('Video Import');
      expect(created.previewFileId).toBeUndefined();
      expect(created.previewDataUrl).toBeUndefined();
      expect(previewService.renderPreviewBuffer).toHaveBeenCalled();
    });

    it('uses the capped streaming parser for buffered ZIP imports', async () => {
      const parser = vi.spyOn(postmillFile, 'parsePostmillFileStream');
      try {
        await service.importDesign('org-1', 'user-1', {
          buffer: Buffer.from(buildPostmillFile(docWithIds() as any, 'Buffered')),
          originalname: 'buffered.pdesign',
        });

        expect(parser).toHaveBeenCalledWith(
          expect.any(Readable),
          1024 * 1024 * 1024
        );
      } finally {
        parser.mockRestore();
      }
    });

    it('imports a raw .json DesignerDoc and names it from the filename', async () => {
      repository.create.mockImplementation((payload: any) => payload);

      const created = await service.importDesign('org-1', 'user-1', {
        buffer: Buffer.from(JSON.stringify(docWithIds())),
        originalname: 'My Design.json',
      });

      expect(created.name).toBe('My Design');
      expect(created.doc.outputs[0].id).toMatch(/^out-/);
    });

    const videoDocWithFileIdOnlyClip = () => ({
      version: DESIGNER_DOC_VERSION,
      mode: 'video',
      outputs: [{
        id: 'out-video',
        formatId: 'reel',
        name: 'Reel',
        width: 1080,
        height: 1920,
        fps: 30,
        durationMs: 5000,
        tracks: [{
          id: 'track-image',
          type: 'image',
          clips: [{
            id: 'clip-1',
            startMs: 0,
            endMs: 5000,
            x: 0,
            y: 0,
            width: 1080,
            height: 1920,
            fileId: 'file-clip',
          }],
        }],
      }],
    });

    it('resolves a fileId-only imported clip to the org-owned File path', async () => {
      fileService.getFileById.mockResolvedValue({
        id: 'file-clip',
        path: '/uploads/org-1/clip.png',
        type: 'image/png',
      });
      repository.create.mockImplementation((payload: any) => payload);

      const created = await service.importDesign('org-1', 'user-1', {
        buffer: Buffer.from(JSON.stringify(videoDocWithFileIdOnlyClip())),
        originalname: 'fileid-only.json',
      });

      expect(fileService.getFileById).toHaveBeenCalledWith('org-1', 'file-clip');
      expect(created.doc.outputs[0].tracks[0].clips[0]).toMatchObject({
        fileId: 'file-clip',
        src: '/uploads/org-1/clip.png',
      });
    });

    it('keeps an unresolvable imported fileId-only clip verbatim instead of failing the import', async () => {
      fileService.getFileById.mockResolvedValue(null);
      repository.create.mockImplementation((payload: any) => payload);

      const created = await service.importDesign('org-1', 'user-1', {
        buffer: Buffer.from(JSON.stringify(videoDocWithFileIdOnlyClip())),
        originalname: 'fileid-only.json',
      });

      expect(created.doc.outputs[0].tracks[0].clips[0].fileId).toBe('file-clip');
      expect(created.doc.outputs[0].tracks[0].clips[0].src).toBeUndefined();
    });

    it.each([
      ['a bare storage key', 'org-1/2026/clip.png'],
      ['a root-relative non-uploads path', '/bucket/2026/clip.png'],
    ])(
      'keeps a fileId-only imported clip verbatim when the File path is %s',
      async (_label, path) => {
        fileService.getFileById.mockResolvedValue({
          id: 'file-clip',
          path,
          type: 'image/png',
        });
        repository.create.mockImplementation((payload: any) => payload);

        const created = await service.importDesign('org-1', 'user-1', {
          buffer: Buffer.from(JSON.stringify(videoDocWithFileIdOnlyClip())),
          originalname: 'fileid-only.json',
        });

        expect(created.doc.outputs[0].tracks[0].clips[0].fileId).toBe('file-clip');
        expect(created.doc.outputs[0].tracks[0].clips[0].src).toBeUndefined();
      },
    );

    it.each([
      ['a document', 'application/pdf'],
      ['an audio file', 'audio/mpeg'],
    ])(
      'keeps a fileId-only imported clip verbatim when the File row is %s',
      async (_label, type) => {
        fileService.getFileById.mockResolvedValue({
          id: 'file-clip',
          path: '/uploads/org-1/2026/clip',
          type,
        });
        repository.create.mockImplementation((payload: any) => payload);

        const created = await service.importDesign('org-1', 'user-1', {
          buffer: Buffer.from(JSON.stringify(videoDocWithFileIdOnlyClip())),
          originalname: 'fileid-only.json',
        });

        expect(created.doc.outputs[0].tracks[0].clips[0].fileId).toBe('file-clip');
        expect(created.doc.outputs[0].tracks[0].clips[0].src).toBeUndefined();
      },
    );

    const videoDocWithFileIdOnlyBackground = () => {
      const doc = videoDocWithFileIdOnlyClip();
      (doc.outputs[0] as any).bg = { type: 'image', fileId: 'file-bg' };
      return doc;
    };

    it('resolves a fileId-only imported image background from an image File row', async () => {
      fileService.getFileById.mockResolvedValue({
        id: 'file-bg',
        path: '/uploads/org-1/bg.png',
        type: 'image/png',
      });
      repository.create.mockImplementation((payload: any) => payload);

      const created = await service.importDesign('org-1', 'user-1', {
        buffer: Buffer.from(JSON.stringify(videoDocWithFileIdOnlyBackground())),
        originalname: 'fileid-only-bg.json',
      });

      expect(created.doc.outputs[0].bg).toMatchObject({
        type: 'image',
        fileId: 'file-bg',
        src: '/uploads/org-1/bg.png',
      });
    });

    it('keeps an imported image background backed by a video File row verbatim', async () => {
      fileService.getFileById.mockResolvedValue({
        id: 'file-bg',
        path: '/uploads/org-1/2026/background',
        type: 'video/mp4',
      });
      repository.create.mockImplementation((payload: any) => payload);

      const created = await service.importDesign('org-1', 'user-1', {
        buffer: Buffer.from(JSON.stringify(videoDocWithFileIdOnlyBackground())),
        originalname: 'fileid-only-bg.json',
      });

      // An image background cannot draw a video: import keeps the reference so
      // enqueue can report it instead of the renderer silently dropping it.
      expect(created.doc.outputs[0].bg).toEqual({ type: 'image', fileId: 'file-bg' });
    });

    it('falls back to "Imported design" when there is no usable name', async () => {
      repository.create.mockImplementation((payload: any) => payload);

      const created = await service.importDesign('org-1', 'user-1', {
        buffer: Buffer.from(JSON.stringify(docWithIds())),
      });

      expect(created.name).toBe('Imported design');
    });

    it('rejects a .pdesign whose doc is newer than this Postmill with a dedicated message', async () => {
      const bytes = zipSync({
        'manifest.json': strToU8(
          JSON.stringify({ type: POSTMILL_FILE_TYPE, formatVersion: 1, name: 'Future' })
        ),
        'doc.json': strToU8(JSON.stringify(docWithIds())),
      });
      // Simulate a file from the future: docVersion above what we understand.
      const future = parsePostmillFile(bytes);
      const bumped = buildPostmillFile(
        { ...(future.doc as any), version: DESIGNER_DOC_VERSION + 1 },
        'Future'
      );

      await expect(
        service.importDesign('org-1', 'user-1', { buffer: Buffer.from(bumped), originalname: 'f.pdesign' })
      ).rejects.toThrow(/newer version of Postmill/);
    });

    it('rejects a raw .json whose doc version is newer than supported', async () => {
      const doc = { ...docWithIds(), version: DESIGNER_DOC_VERSION + 1 };
      await expect(
        service.importDesign('org-1', 'user-1', {
          buffer: Buffer.from(JSON.stringify(doc)),
          originalname: 'f.json',
        })
      ).rejects.toThrow(/newer version of Postmill/);
    });

    it('rejects non-zip garbage with a 400', async () => {
      await expect(
        service.importDesign('org-1', 'user-1', {
          buffer: Buffer.from('this is not a design file'),
          originalname: 'notes.json',
        })
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects a schema-invalid doc with the shared Invalid DesignerDoc shape', async () => {
      await expect(
        service.importDesign('org-1', 'user-1', {
          buffer: Buffer.from(JSON.stringify({ version: 8, mode: 'image', outputs: [] })),
          originalname: 'bad.json',
        })
      ).rejects.toThrow(BadRequestException);
    });

    describe('v2 bundled assets', () => {
      // A 1x1 transparent PNG.
      const PNG_BYTES = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
        'base64'
      );

      const docWithMedia = () =>
        makeDoc({
          doc: { version: DESIGNER_DOC_VERSION },
          output: {
            id: 'out-src',
            children: [
              {
                id: 'el-src',
                type: 'image',
                x: 0,
                y: 0,
                width: 100,
                height: 100,
                rotation: 0,
                opacity: 1,
                locked: false,
                hidden: false,
                fileId: 'old-file-1',
                src: '/uploads/org-a/aaaa.png',
              },
            ],
          },
        });

      const v2Bundle = (
        opts: {
          withFont?: boolean;
          doc?: any;
          assetSize?: number;
          secondAsset?: boolean;
        } = {}
      ) => {
        const manifest = buildPostmillManifest(
          opts.doc ?? docWithMedia(),
          'Bundled Design',
          {
            'old-file-1': {
              path: 'assets/old-file-1.png',
              mime: 'image/png',
              originalName: 'hero.png',
              size: opts.assetSize ?? PNG_BYTES.length,
            },
            ...(opts.secondAsset
              ? {
                  'old-file-2': {
                    path: 'assets/old-file-2.png',
                    mime: 'image/png',
                    originalName: 'secondary.png',
                    size: PNG_BYTES.length,
                  },
                }
              : {}),
          },
          opts.withFont
            ? [{ family: 'Acme', weight: 700, italic: true, path: 'assets/fonts/acme-700i.ttf' }]
            : undefined
        );
        return zipSync({
          'manifest.json': strToU8(JSON.stringify(manifest)),
          'doc.json': strToU8(JSON.stringify(opts.doc ?? docWithMedia())),
          'assets/old-file-1.png': new Uint8Array(PNG_BYTES),
          ...(opts.secondAsset
            ? { 'assets/old-file-2.png': new Uint8Array(PNG_BYTES) }
            : {}),
          ...(opts.withFont
            ? // Minimal TTF header bytes — the local adapter only sniffs.
              { 'assets/fonts/acme-700i.ttf': new Uint8Array([0x00, 0x01, 0x00, 0x00, 0x00, 0x00]) }
            : {}),
        });
      };

      const mockLocalAdapter = () => {
        const adapter = {
          writeBuffer: vi.fn().mockResolvedValue('https://host.test/uploads/org-1/newpath.png'),
          removeFile: vi.fn().mockResolvedValue(undefined),
          uploadFile: vi.fn().mockResolvedValue({
            filename: 'newfont.ttf',
            originalname: 'newfont.ttf',
            path: 'https://host.test/uploads/org-1/newfont.ttf',
          }),
          readFile: vi.fn(),
        };
        storageService.getLocalAdapterForOrg.mockResolvedValue(adapter);
        return adapter;
      };

      it('re-uploads bundled assets and remaps fileId + paired src', async () => {
        const adapter = mockLocalAdapter();
        fileService.saveFile.mockResolvedValue({ id: 'new-file-1' });
        repository.create.mockImplementation((payload: any) => payload);

        const created = await service.importDesign('org-1', 'user-1', {
          buffer: Buffer.from(v2Bundle()),
          originalname: 'bundle.pdesign',
        });

        expect(adapter.writeBuffer).toHaveBeenCalledTimes(1);
        expect(fileService.saveFile).toHaveBeenCalledWith(
          'org-1', 'hero.png', 'https://host.test/uploads/org-1/newpath.png', 'hero.png', undefined, PNG_BYTES.length
        );
        const el = created.doc.outputs[0].children[0];
        expect(el.fileId).toBe('new-file-1');
        expect(el.src).toBe('https://host.test/uploads/org-1/newpath.png');
        // ids re-minted, content intact
        expect(el.id).toMatch(/^el-/);
        expect(created.name).toBe('Bundled Design');
      });

      it('meters the real unpacked bytes, not the manifest self-reported size', async () => {
        mockLocalAdapter();
        fileService.saveFile.mockResolvedValue({ id: 'new-file-1' });
        repository.create.mockImplementation((payload: any) => payload);

        await service.importDesign('org-1', 'user-1', {
          // A crafted `size: 0` must not make the hosted quota see zero bytes.
          buffer: Buffer.from(v2Bundle({ assetSize: 0 })),
          originalname: 'zero-size.pdesign',
        });

        expect(fileService.saveFile).toHaveBeenCalledWith(
          'org-1',
          'hero.png',
          'https://host.test/uploads/org-1/newpath.png',
          'hero.png',
          undefined,
          PNG_BYTES.length
        );
      });

      it('removes the stored object when the quota check fails the save (402)', async () => {
        const adapter = mockLocalAdapter();
        const quotaError = new HttpException(
          'Hosted storage limit reached. Buy a storage add-on or upgrade your plan.',
          402
        );
        fileService.saveFile.mockRejectedValue(quotaError);

        await expect(
          service.importDesign('org-1', 'user-1', {
            buffer: Buffer.from(v2Bundle()),
            originalname: 'over-quota.pdesign',
          })
        ).rejects.toBe(quotaError);
        expect(adapter.removeFile).toHaveBeenCalledWith(
          'https://host.test/uploads/org-1/newpath.png'
        );
      });

      it('rolls back the assets already saved when a later asset is over quota', async () => {
        const adapter = mockLocalAdapter();
        adapter.writeBuffer
          .mockResolvedValueOnce('https://host.test/uploads/org-1/first.png')
          .mockResolvedValueOnce('https://host.test/uploads/org-1/second.png');
        const quotaError = new HttpException(
          'Hosted storage limit reached. Buy a storage add-on or upgrade your plan.',
          402
        );
        fileService.saveFile
          .mockResolvedValueOnce({ id: 'new-file-1' })
          .mockRejectedValueOnce(quotaError);

        await expect(
          service.importDesign('org-1', 'user-1', {
            buffer: Buffer.from(v2Bundle({ secondAsset: true })),
            originalname: 'second-over-quota.pdesign',
          })
        ).rejects.toBe(quotaError);

        expect(fileService.hardDeleteFileRecord).toHaveBeenCalledWith('org-1', 'new-file-1');
        expect(adapter.removeFile).toHaveBeenCalledWith(
          'https://host.test/uploads/org-1/first.png'
        );
        expect(adapter.removeFile).toHaveBeenCalledWith(
          'https://host.test/uploads/org-1/second.png'
        );
        expect(repository.create).not.toHaveBeenCalled();
      });

      it('keeps the stored object when a rollback File row deletion fails', async () => {
        const adapter = mockLocalAdapter();
        adapter.writeBuffer
          .mockResolvedValueOnce('https://host.test/uploads/org-1/first.png')
          .mockResolvedValueOnce('https://host.test/uploads/org-1/second.png');
        const quotaError = new HttpException(
          'Hosted storage limit reached. Buy a storage add-on or upgrade your plan.',
          402
        );
        fileService.saveFile
          .mockResolvedValueOnce({ id: 'new-file-1' })
          .mockRejectedValueOnce(quotaError);
        fileService.hardDeleteFileRecord.mockRejectedValueOnce(new Error('database down'));

        await expect(
          service.importDesign('org-1', 'user-1', {
            buffer: Buffer.from(v2Bundle({ secondAsset: true })),
            originalname: 'second-over-quota.pdesign',
          })
        ).rejects.toBe(quotaError);

        expect(fileService.hardDeleteFileRecord).toHaveBeenCalledWith('org-1', 'new-file-1');
        // The surviving File row still points at the first object, so it must
        // stay; only the failed asset's own object is cleaned up.
        expect(adapter.removeFile).not.toHaveBeenCalledWith(
          'https://host.test/uploads/org-1/first.png'
        );
        expect(adapter.removeFile).toHaveBeenCalledTimes(1);
        expect(adapter.removeFile).toHaveBeenCalledWith(
          'https://host.test/uploads/org-1/second.png'
        );
      });

      it.each(['image/tiff', 'image/png'])(
        'converts a bundled TIFF whose manifest mime is %s',
        async (manifestMime) => {
          const tiff = await sharp({
            create: {
              width: 37,
              height: 21,
              channels: 4,
              background: { r: 7, g: 8, b: 9, alpha: 1 },
            },
          })
            .tiff()
            .toBuffer();
          const doc = docWithMedia();
          const manifest = buildPostmillManifest(doc, 'Bundled TIFF', {
            'old-file-1': {
              path: 'assets/old-file-1.tif',
              mime: manifestMime,
              originalName: 'scan.tif',
              size: tiff.length,
            },
          });
          const bundle = zipSync({
            'manifest.json': strToU8(JSON.stringify(manifest)),
            'doc.json': strToU8(JSON.stringify(doc)),
            'assets/old-file-1.tif': new Uint8Array(tiff),
          });
          const adapter = mockLocalAdapter();
          fileService.saveFile.mockResolvedValue({ id: 'new-file-1' });
          repository.create.mockImplementation((payload: any) => payload);

          await service.importDesign('org-1', 'user-1', {
            buffer: Buffer.from(bundle),
            originalname: 'bundle.pdesign',
          });

          expect(adapter.writeBuffer).toHaveBeenCalledTimes(1);
          const [stored, mime] = adapter.writeBuffer.mock.calls[0];
          expect(mime).toBe('image/png');
          expect((stored as Buffer).subarray(0, 8)).toEqual(
            Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
          );
          expect(fileService.saveFile).toHaveBeenCalledWith(
            'org-1',
            'scan.png',
            'https://host.test/uploads/org-1/newpath.png',
            'scan.png',
            undefined,
            (stored as Buffer).length
          );
        }
      );

      it('validates the doc before re-uploading bundled assets', async () => {
        const adapter = mockLocalAdapter();
        const invalidDoc = { version: DESIGNER_DOC_VERSION, mode: 'image', outputs: [] };

        await expect(
          service.importDesign('org-1', 'user-1', {
            buffer: Buffer.from(v2Bundle({ doc: invalidDoc })),
            originalname: 'invalid-doc.pdesign',
          })
        ).rejects.toBeInstanceOf(BadRequestException);

        // The doc fails validation first, so nothing is stored and no media
        // row exists to clean up.
        expect(storageService.getLocalAdapterForOrg).not.toHaveBeenCalled();
        expect(adapter.writeBuffer).not.toHaveBeenCalled();
        expect(fileService.saveFile).not.toHaveBeenCalled();
        expect(fileService.hardDeleteFileRecord).not.toHaveBeenCalled();
        expect(repository.create).not.toHaveBeenCalled();
      });

      it('rolls back re-uploaded assets when the design save fails after the re-upload', async () => {
        const adapter = mockLocalAdapter();
        fileService.saveFile.mockResolvedValue({ id: 'new-file-1' });
        repository.create.mockRejectedValue(new BadRequestException('Design save failed'));

        await expect(
          service.importDesign('org-1', 'user-1', {
            buffer: Buffer.from(v2Bundle()),
            originalname: 'save-fails.pdesign',
          })
        ).rejects.toThrow('Design save failed');

        expect(fileService.hardDeleteFileRecord).toHaveBeenCalledWith('org-1', 'new-file-1');
        expect(adapter.removeFile).toHaveBeenCalledWith(
          'https://host.test/uploads/org-1/newpath.png'
        );
      });

      it('keeps the stored object when post-import rollback File row deletion fails', async () => {
        const adapter = mockLocalAdapter();
        fileService.saveFile.mockResolvedValue({ id: 'new-file-1' });
        repository.create.mockRejectedValue(new BadRequestException('Design save failed'));
        fileService.hardDeleteFileRecord.mockRejectedValueOnce(new Error('database down'));

        await expect(
          service.importDesign('org-1', 'user-1', {
            buffer: Buffer.from(v2Bundle()),
            originalname: 'save-fails.pdesign',
          })
        ).rejects.toThrow('Design save failed');

        expect(fileService.hardDeleteFileRecord).toHaveBeenCalledWith('org-1', 'new-file-1');
        expect(adapter.removeFile).not.toHaveBeenCalled();
      });

      it('restores bundled fonts through the deduped addCustomFont path', async () => {
        mockLocalAdapter();
        fileService.saveFile.mockResolvedValue({ id: 'new-file-1' });
        repository.create.mockImplementation((payload: any) => payload);

        await service.importDesign('org-1', 'user-1', {
          buffer: Buffer.from(v2Bundle({ withFont: true })),
          originalname: 'bundle.pdesign',
        });

        expect(brandsService.addCustomFont).toHaveBeenCalledWith('org-1', {
          family: 'Acme',
          fileId: 'newfont.ttf',
          path: 'https://host.test/uploads/org-1/newfont.ttf',
          weights: [700],
          italic: true,
          serverRender: true,
        });
      });

      it('imports a v1 file (no assets manifest) exactly like stage 1 — references verbatim', async () => {
        const v1 = zipSync({
          'manifest.json': strToU8(
            JSON.stringify({
              type: POSTMILL_FILE_TYPE,
              formatVersion: 1,
              docVersion: DESIGNER_DOC_VERSION,
              mode: 'image',
              app: 'postmill',
              exportedAt: new Date().toISOString(),
              name: 'V1 File',
            })
          ),
          'doc.json': strToU8(JSON.stringify(docWithMedia())),
        });
        repository.create.mockImplementation((payload: any) => payload);

        const created = await service.importDesign('org-1', 'user-1', {
          buffer: Buffer.from(v1),
          originalname: 'v1.pdesign',
        });

        expect(storageService.getLocalAdapterForOrg).not.toHaveBeenCalled();
        const el = created.doc.outputs[0].children[0];
        expect(el.fileId).toBe('old-file-1');
        expect(el.src).toBe('/uploads/org-a/aaaa.png');
      });

      it('rejects a bundle whose manifest asset has no zip entry (truncated file)', async () => {
        const broken = zipSync({
          'manifest.json': strToU8(
            JSON.stringify(
              buildPostmillManifest(docWithMedia(), 'Broken', {
                'old-file-1': { path: 'assets/old-file-1.png', mime: 'image/png', originalName: 'hero.png', size: 10 },
              })
            )
          ),
          'doc.json': strToU8(JSON.stringify(docWithMedia())),
          // no assets/old-file-1.png entry
        });

        await expect(
          service.importDesign('org-1', 'user-1', { buffer: Buffer.from(broken), originalname: 'x.pdesign' })
        ).rejects.toThrow(/missing the bundled asset/);
      });

      it('rejects a bundled asset the storage layer refuses (clean 400)', async () => {
        const adapter = mockLocalAdapter();
        adapter.writeBuffer.mockRejectedValue(new Error('Unsupported stored artifact type: text/html'));
        repository.create.mockImplementation((payload: any) => payload);

        await expect(
          service.importDesign('org-1', 'user-1', {
            buffer: Buffer.from(v2Bundle()),
            originalname: 'x.pdesign',
          })
        ).rejects.toThrow(/could not be stored/);
      });
    });
  });
});
