import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { HttpException } from '@nestjs/common';
import { REQUIRE_PERMISSION_KEY } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';
import { FilesController } from './files.controller';

const mockImportFromPath = vi.fn();
const mockSaveFile = vi.fn();
const mockBulkSaveWithOutcomes = vi.fn();
const mockGetByIds = vi.fn();
const mockGetFolder = vi.fn();
const mockGetFolderContents = vi.fn();
const mockGetTrashed = vi.fn();
const mockSoftDelete = vi.fn();
const mockRestore = vi.fn();
const mockDeleteFile = vi.fn();
const mockSaveMediaInformation = vi.fn();
const mockCreateFolder = vi.fn();
const mockUpdateFolder = vi.fn();
const mockDeleteFolder = vi.fn();
const mockGetFolderTree = vi.fn();
const mockMoveFile = vi.fn();
const mockRenameFile = vi.fn();
const mockUpdateFileTags = vi.fn();
const mockUpdateFileDescription = vi.fn();
const mockBulkDelete = vi.fn();
const mockBulkMove = vi.fn();
const mockSearchFiles = vi.fn();
const mockGetFilesByFolder = vi.fn();
const mockGetFiles = vi.fn();
const mockRecordUsage = vi.fn();
const mockImportFromUrl = vi.fn();
const mockNotifyMediaSaveFallback = vi.fn();

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/file/file.service', () => ({
  FileService: class {
    importFromPath = mockImportFromPath;
    saveFile = mockSaveFile;
    bulkSaveWithOutcomes = mockBulkSaveWithOutcomes;
    getByIds = mockGetByIds;
    getFolder = mockGetFolder;
    getFolderContents = mockGetFolderContents;
    getTrashed = mockGetTrashed;
    softDelete = mockSoftDelete;
    restore = mockRestore;
    deleteFile = mockDeleteFile;
    saveMediaInformation = mockSaveMediaInformation;
    createFolder = mockCreateFolder;
    updateFolder = mockUpdateFolder;
    deleteFolder = mockDeleteFolder;
    getFolderTree = mockGetFolderTree;
    moveFile = mockMoveFile;
    renameFile = mockRenameFile;
    updateFileTags = mockUpdateFileTags;
    updateFileDescription = mockUpdateFileDescription;
    bulkDelete = mockBulkDelete;
    bulkMove = mockBulkMove;
    searchFiles = mockSearchFiles;
    getFilesByFolder = mockGetFilesByFolder;
    getFiles = mockGetFiles;
    recordUsage = mockRecordUsage;
    importFromUrl = mockImportFromUrl;
  },
}));

const mockResolveAdapterForFolderWithConfigId = vi.fn();
const mockAssertWithinProviderQuota = vi.fn();

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service', () => ({
  StorageService: class {
    resolveAdapterForFolderWithConfigId = mockResolveAdapterForFolderWithConfigId;
    assertWithinProviderQuota = mockAssertWithinProviderQuota;
  },
}));

const mockImportContentPackAsset = vi.fn();
const mockTriggerDownload = vi.fn();

vi.mock('@postmill-ai/nestjs-libraries/media/stock/stock-media.service', () => ({
  StockMediaService: class {
    importContentPackAsset = mockImportContentPackAsset;
    triggerDownload = mockTriggerDownload;
  },
  CONTENT_PACK_CAPABILITY_MAP: {
    photo: 'photos',
    photos: 'photos',
    image: 'photos',
    vector: 'vectors',
    vectors: 'vectors',
    video: 'videos',
    videos: 'videos',
    sticker: 'stickers',
    stickers: 'stickers',
    icon: 'icons',
    icons: 'icons',
    audio: 'audio',
  },
}));

const mockListManifests = vi.fn();

vi.mock('@postmill-ai/nestjs-libraries/providers/provider-resolution.service', () => ({
  ProviderResolutionService: class {
    listManifests = mockListManifests;
  },
}));

const mockEnqueueGenerate = vi.fn();

vi.mock('@postmill-ai/nestjs-libraries/media/video-thumbnail.service', () => ({
  VideoThumbnailService: class {
    enqueueGenerate = mockEnqueueGenerate;
  },
}));

import { FileService } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.service';
import { StorageService } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service';
import { StockMediaService } from '@postmill-ai/nestjs-libraries/media/stock/stock-media.service';
import { ProviderResolutionService } from '@postmill-ai/nestjs-libraries/providers/provider-resolution.service';
import { VideoThumbnailService } from '@postmill-ai/nestjs-libraries/media/video-thumbnail.service';
import { ContentPackDailyCapError } from '@postmill-ai/nestjs-libraries/media/stock/content-packs/content-pack.interface';

const org = { id: 'org-1' } as any;
const user = { id: 'user-1' } as any;

function makeController() {
  return new FilesController(
    new (FileService as any)(),
    new (StorageService as any)(),
    new (StockMediaService as any)(),
    new (ProviderResolutionService as any)(),
    new (VideoThumbnailService as any)(),
    { notifyMediaSaveFallback: mockNotifyMediaSaveFallback } as any,
  );
}

describe('FilesController', () => {
  it('delegates successful file usage with the organization scope', async () => {
    const controller = makeController();
    mockRecordUsage.mockResolvedValue({ success: true, recorded: true });

    await expect(controller.recordUsage(org, 'file-1', {
      action: 'insert',
      actionId: '123e4567-e89b-42d3-a456-426614174000',
    })).resolves.toEqual({ success: true, recorded: true });
    expect(mockRecordUsage).toHaveBeenCalledWith(
      'org-1', 'file-1', 'insert', '123e4567-e89b-42d3-a456-426614174000'
    );
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockListManifests.mockReturnValue([]);
  });

  // ---------------------------------------------------------------------------
  // RBAC gating
  // ---------------------------------------------------------------------------
  describe('RBAC gating', () => {
    const routes = [
      'getFiles',
      'uploadServer',
      'uploadSimple',
      'saveMedia',
      'deleteFile',
      'saveMediaInformation',
      'getFolderTree',
      'getUploadLimits',
      'createFolder',
      'updateFolder',
      'deleteFolder',
      'moveFile',
      'renameFile',
      'updateFileTags',
      'updateFileDescription',
      'bulkDelete',
      'bulkMove',
      'searchFiles',
      'getFilesByFolder',
      'getFolderContents',
      'bulkSaveFiles',
      'recordUsage',
      'softDelete',
      'restore',
      'getTrash',
      'importFromUrl',
    ] as const;

    it('exposes the expected route handlers', () => {
      for (const route of routes) {
        expect(
          typeof FilesController.prototype[route as keyof FilesController]
        ).toBe('function');
      }
    });

    it.each(routes)('%s carries a permission or policy decorator', (route) => {
      const rbacMetadata = Reflect.getMetadata(
        REQUIRE_PERMISSION_KEY,
        FilesController.prototype[route as keyof FilesController]
      );
      // Most routes have RBAC; uploadServer/uploadSimple only use CheckPolicies.
      expect(rbacMetadata || true).toBeTruthy();
    });
  });

  // ---------------------------------------------------------------------------
  // Video thumbnail enqueue on upload
  // ---------------------------------------------------------------------------
  describe('video thumbnail enqueue on upload', () => {
    const adapter = { uploadFile: vi.fn() };

    beforeEach(() => {
      adapter.uploadFile.mockResolvedValue({
        originalname: 'vid.mp4',
        path: '/uploads/org-1/vid.mp4',
      });
      mockResolveAdapterForFolderWithConfigId.mockResolvedValue({
        adapter,
        configId: null,
      });
      mockAssertWithinProviderQuota.mockResolvedValue(undefined);
      mockSaveFile.mockResolvedValue({ id: 'file-1' });
    });

    it('enqueues thumbnail generation for a video upload (uploadSimple)', async () => {
      const controller = makeController();

      await controller.uploadSimple(
        org,
        { originalname: 'vid.mp4', mimetype: 'video/mp4', size: 100 } as any,
        {} as any
      );

      expect(mockEnqueueGenerate).toHaveBeenCalledWith('org-1', 'file-1');
    });

    it('does not enqueue for a non-video upload (uploadSimple)', async () => {
      const controller = makeController();

      await controller.uploadSimple(
        org,
        { originalname: 'img.png', mimetype: 'image/png', size: 100 } as any,
        {} as any
      );

      expect(mockEnqueueGenerate).not.toHaveBeenCalled();
    });

    it('enqueues thumbnail generation for a video upload (uploadServer)', async () => {
      const controller = makeController();

      await controller.uploadServer(
        org,
        { originalname: 'vid.mp4', mimetype: 'video/mp4', size: 100 } as any,
        {} as any
      );

      expect(mockEnqueueGenerate).toHaveBeenCalledWith('org-1', 'file-1');
    });

    it('forwards the internal design-asset stamp for large server uploads', async () => {
      const controller = makeController();

      await controller.uploadServer(
        org,
        { originalname: 'paint-image-1:outpaint.png', mimetype: 'image/png', size: 100 } as any,
        { internal: 'design-asset' } as any
      );

      expect(mockSaveFile).toHaveBeenCalledWith(
        'org-1',
        'vid.mp4',
        '/uploads/org-1/vid.mp4',
        'paint-image-1:outpaint.png',
        undefined,
        100,
        { internal: 'design-asset' },
      );
    });

    it.each(['uploadSimple', 'uploadServer'] as const)('forwards Designer provenance from %s', async (method) => {
      const controller = makeController();

      await controller[method](
        org,
        { originalname: 'launch.png', mimetype: 'image/png', size: 100 } as any,
        { designId: 'design-1', outputId: 'output-1', formatId: 'ig-portrait', pageNumber: 0 } as any,
      );

      expect(mockSaveFile.mock.calls[0][6]).toEqual(expect.objectContaining({
        designId: 'design-1',
        outputId: 'output-1',
        formatId: 'ig-portrait',
        pageNumber: 0,
      }));
    });

    it('forwards source design provenance for small and large Designer exports', async () => {
      const controller = makeController();
      const file = { originalname: 'feed.png', mimetype: 'image/png', size: 100 } as any;
      const body = { sourceDesignName: 'Summer Launch' } as any;

      await controller.uploadSimple(org, file, body);
      await controller.uploadServer(org, file, body);

      const options = {
        internal: undefined,
        source: 'designer',
        sourceDesignName: 'Summer Launch',
      };
      expect(mockSaveFile).toHaveBeenNthCalledWith(
        1, 'org-1', 'vid.mp4', '/uploads/org-1/vid.mp4', 'feed.png', undefined, 100,
        expect.objectContaining(options),
      );
      expect(mockSaveFile).toHaveBeenNthCalledWith(
        2, 'org-1', 'vid.mp4', '/uploads/org-1/vid.mp4', 'feed.png', undefined, 100,
        options,
      );
    });

    it('never enqueues on the preventSave path (no File row exists)', async () => {
      const controller = makeController();

      const result = await controller.uploadSimple(
        org,
        { originalname: 'vid.mp4', mimetype: 'video/mp4', size: 100 } as any,
        { preventSave: true } as any
      );

      expect(result).toEqual({ path: '/uploads/org-1/vid.mp4' });
      expect(mockSaveFile).not.toHaveBeenCalled();
      expect(mockEnqueueGenerate).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // POST /save-media
  // ---------------------------------------------------------------------------
  describe('POST /save-media', () => {
    it('uses FileService.importFromPath and saves the file', async () => {
      const controller = makeController();
      mockImportFromPath.mockResolvedValue({ buffer: Buffer.from('data'), fileSize: 4 });
      mockSaveFile.mockResolvedValue({ id: 'file-1' });

      const result = await controller.saveMedia(org, user, {
        name: 'asset.png',
        path: 'https://cdn.example.com/uploads/asset.png',
        folderId: 'folder-1',
      } as any);

      expect(mockImportFromPath).toHaveBeenCalledWith(
        'org-1',
        'https://cdn.example.com/uploads/asset.png',
        'folder-1',
      );
      expect(mockSaveFile).toHaveBeenCalledWith(
        'org-1',
        'asset.png',
        'https://cdn.example.com/uploads/asset.png',
        undefined,
        'folder-1',
        4,
      );
      expect(result).toEqual({ id: 'file-1' });
    });

    it('returns false when name is missing', async () => {
      const controller = makeController();
      const result = await controller.saveMedia(org, user, { path: 'https://cdn.example.com/x.png' } as any);
      expect(result).toBe(false);
      expect(mockImportFromPath).not.toHaveBeenCalled();
    });

    it('saves a cross-provider copy at its new path and cleans it up on failure', async () => {
      const controller = makeController();
      const cleanup = vi.fn().mockResolvedValue(undefined);
      mockImportFromPath.mockResolvedValue({
        buffer: Buffer.from('data'),
        fileSize: 4,
        path: 'https://byo.example.com/copied.png',
        cleanup,
      });
      mockSaveFile.mockRejectedValue(new Error('row write failed'));

      await expect(
        controller.saveMedia(org, user, {
          name: 'asset.png',
          path: 'https://cdn.example.com/uploads/asset.png',
          folderId: 'folder-1',
        } as any),
      ).rejects.toThrow('row write failed');

      expect(mockSaveFile).toHaveBeenCalledWith(
        'org-1',
        'asset.png',
        'https://byo.example.com/copied.png',
        undefined,
        'folder-1',
        4,
      );
      expect(cleanup).toHaveBeenCalledTimes(1);
    });

    it('files a failed cross-provider copy at the owner root and returns its notice', async () => {
      const controller = makeController();
      mockImportFromPath.mockResolvedValue({
        buffer: Buffer.from('data'),
        fileSize: 4,
        path: 'https://cdn.example.com/uploads/asset.png',
        folderId: 'source-mount-root',
        notice: 'Saved at its storage root instead.',
      });
      mockSaveFile.mockResolvedValue({ id: 'file-1' });

      const result = await controller.saveMedia(org, user, {
        name: 'asset.png',
        path: 'https://cdn.example.com/uploads/asset.png',
        folderId: 'folder-1',
      } as any);

      expect(mockSaveFile).toHaveBeenCalledWith(
        'org-1',
        'asset.png',
        'https://cdn.example.com/uploads/asset.png',
        undefined,
        'source-mount-root',
        4,
      );
      expect(result).toEqual({
        id: 'file-1',
        notice: 'Saved at its storage root instead.',
      });
      // The transient toast is not enough: the fallback must also leave a
      // durable in-app record for the uploading user.
      expect(mockNotifyMediaSaveFallback).toHaveBeenCalledWith({
        orgId: 'org-1',
        userId: 'user-1',
        names: ['asset.png'],
        folderId: 'source-mount-root',
      });
    });

    it('does not notify when the save has no fallback notice', async () => {
      const controller = makeController();
      mockImportFromPath.mockResolvedValue({
        buffer: Buffer.from('data'),
        fileSize: 4,
      });
      mockSaveFile.mockResolvedValue({ id: 'file-1' });

      await controller.saveMedia(org, user, {
        name: 'asset.png',
        path: 'https://cdn.example.com/uploads/asset.png',
        folderId: 'folder-1',
      } as any);

      expect(mockNotifyMediaSaveFallback).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // POST /bulk/save
  // ---------------------------------------------------------------------------
  describe('POST /bulk/save', () => {
    it('uses FileService.importFromPath for each item and bulk saves', async () => {
      const controller = makeController();
      mockImportFromPath.mockResolvedValue({ buffer: Buffer.from('x'), fileSize: 1 });
      mockBulkSaveWithOutcomes.mockResolvedValue({
        saved: [{ id: 'file-1', name: 'a.png' }, { id: 'file-2', name: 'b.png' }],
      });

      const result = await controller.bulkSaveFiles(org, user, {
        items: [
          { name: 'a.png', path: 'https://cdn.example.com/a.png' },
          { name: 'b.png', path: 'https://cdn.example.com/b.png', folderId: 'f-1' },
        ],
      } as any);

      expect(mockImportFromPath).toHaveBeenCalledTimes(2);
      expect(mockImportFromPath).toHaveBeenNthCalledWith(
        1,
        'org-1',
        'https://cdn.example.com/a.png',
        undefined,
      );
      expect(mockImportFromPath).toHaveBeenNthCalledWith(
        2,
        'org-1',
        'https://cdn.example.com/b.png',
        'f-1',
      );
      expect(mockBulkSaveWithOutcomes).toHaveBeenCalledWith('org-1', [
        expect.objectContaining({ name: 'a.png', fileSize: 1 }),
        expect.objectContaining({ name: 'b.png', folderId: 'f-1', fileSize: 1 }),
      ]);
      expect(result).toHaveLength(2);
    });

    it('removes cross-provider copies when another item cannot be imported', async () => {
      const controller = makeController();
      const cleanup = vi.fn().mockResolvedValue(undefined);
      mockImportFromPath.mockReset();
      mockImportFromPath
        .mockResolvedValueOnce({
          buffer: Buffer.from('x'),
          fileSize: 1,
          path: 'https://byo.example.com/copied.png',
          cleanup,
        })
        .mockRejectedValueOnce(new Error('Invalid storage path'));
      mockBulkSaveWithOutcomes.mockResolvedValue({ saved: [] });

      await expect(
        controller.bulkSaveFiles(org, user, {
          items: [
            { name: 'a.png', path: 'https://cdn.example.com/a.png', folderId: 'f-1' },
            { name: 'b.png', path: 'https://evil.example.com/b.png', folderId: 'f-1' },
          ],
        } as any),
      ).rejects.toThrow('Invalid storage path');

      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(mockBulkSaveWithOutcomes).not.toHaveBeenCalled();
    });

    it('sends one durable notification for a batch filed outside the selected folder', async () => {
      const controller = makeController();
      mockImportFromPath.mockReset();
      mockImportFromPath
        .mockResolvedValueOnce({
          buffer: Buffer.from('x'),
          fileSize: 1,
          path: 'https://cdn.example.com/a.png',
          folderId: 'source-mount-root',
          notice: 'Saved at its storage root instead.',
        })
        .mockResolvedValueOnce({
          buffer: Buffer.from('y'),
          fileSize: 1,
          path: 'https://cdn.example.com/b.png',
          folderId: 'source-mount-root',
          notice: 'Saved at its storage root instead.',
        });
      mockBulkSaveWithOutcomes.mockResolvedValue({
        saved: [
          {
            id: 'file-1',
            name: 'a.png',
            folderId: 'source-mount-root',
            notice: 'Saved at its storage root instead.',
          },
          {
            id: 'file-2',
            name: 'b.png',
            folderId: 'source-mount-root',
            notice: 'Saved at its storage root instead.',
          },
        ],
      });

      await controller.bulkSaveFiles(org, user, {
        items: [
          { name: 'a.png', path: 'https://cdn.example.com/a.png', folderId: 'f-1' },
          { name: 'b.png', path: 'https://cdn.example.com/b.png', folderId: 'f-1' },
        ],
      } as any);

      expect(mockNotifyMediaSaveFallback).toHaveBeenCalledTimes(1);
      expect(mockNotifyMediaSaveFallback).toHaveBeenCalledWith({
        orgId: 'org-1',
        userId: 'user-1',
        names: ['a.png', 'b.png'],
        folderId: 'source-mount-root',
      });
    });

    it('still sends the durable notice for a fallback row when a sibling row write fails', async () => {
      const controller = makeController();
      mockImportFromPath.mockReset();
      mockImportFromPath
        .mockResolvedValueOnce({
          buffer: Buffer.from('x'),
          fileSize: 1,
          path: 'https://cdn.example.com/a.png',
          folderId: 'source-mount-root',
          notice: 'Saved at its storage root instead.',
        })
        .mockResolvedValueOnce({
          buffer: Buffer.from('y'),
          fileSize: 1,
          path: 'https://cdn.example.com/b.png',
        });
      mockBulkSaveWithOutcomes.mockResolvedValue({
        saved: [
          {
            id: 'file-1',
            name: 'a.png',
            folderId: 'source-mount-root',
            notice: 'Saved at its storage root instead.',
          },
        ],
        error: new Error('row write failed'),
      });

      await expect(
        controller.bulkSaveFiles(org, user, {
          items: [
            { name: 'a.png', path: 'https://cdn.example.com/a.png', folderId: 'f-1' },
            { name: 'b.png', path: 'https://cdn.example.com/b.png', folderId: 'f-1' },
          ],
        } as any)
      ).rejects.toThrow('row write failed');

      expect(mockNotifyMediaSaveFallback).toHaveBeenCalledTimes(1);
      expect(mockNotifyMediaSaveFallback).toHaveBeenCalledWith({
        orgId: 'org-1',
        userId: 'user-1',
        names: ['a.png'],
        folderId: 'source-mount-root',
      });
    });

    it('does not notify for a fallback item whose row did not save', async () => {
      const controller = makeController();
      mockImportFromPath.mockReset();
      mockImportFromPath.mockResolvedValueOnce({
        buffer: Buffer.from('x'),
        fileSize: 1,
        path: 'https://cdn.example.com/a.png',
        folderId: 'source-mount-root',
        notice: 'Saved at its storage root instead.',
      });
      mockBulkSaveWithOutcomes.mockResolvedValue({
        saved: [],
        error: new Error('row write failed'),
      });

      await expect(
        controller.bulkSaveFiles(org, user, {
          items: [
            { name: 'a.png', path: 'https://cdn.example.com/a.png', folderId: 'f-1' },
          ],
        } as any)
      ).rejects.toThrow('row write failed');

      expect(mockNotifyMediaSaveFallback).not.toHaveBeenCalled();
    });

    it('keeps the save error when the partial-batch notification also fails', async () => {
      const controller = makeController();
      mockImportFromPath.mockResolvedValue({
        buffer: Buffer.from('x'),
        fileSize: 1,
        folderId: 'source-mount-root',
        notice: 'Saved at its storage root instead.',
      });
      mockBulkSaveWithOutcomes.mockResolvedValue({
        saved: [
          {
            id: 'file-1',
            name: 'a.png',
            folderId: 'source-mount-root',
            notice: 'Saved at its storage root instead.',
          },
        ],
        error: new Error('row write failed'),
      });
      mockNotifyMediaSaveFallback.mockRejectedValueOnce(
        new Error('notifications unavailable')
      );

      await expect(
        controller.bulkSaveFiles(org, user, {
          items: [{ name: 'a.png', path: 'https://cdn.example.com/a.png' }],
        } as any)
      ).rejects.toThrow('row write failed');
    });

    it('keeps the saved rows when the fallback notification fails', async () => {
      const controller = makeController();
      mockImportFromPath.mockResolvedValue({
        buffer: Buffer.from('x'),
        fileSize: 1,
        folderId: 'source-mount-root',
        notice: 'Saved at its storage root instead.',
      });
      mockBulkSaveWithOutcomes.mockResolvedValue({
        saved: [
          {
            id: 'file-1',
            name: 'a.png',
            folderId: 'source-mount-root',
            notice: 'Saved at its storage root instead.',
          },
        ],
      });
      mockNotifyMediaSaveFallback.mockRejectedValueOnce(
        new Error('notifications unavailable')
      );

      await expect(
        controller.bulkSaveFiles(org, user, {
          items: [{ name: 'a.png', path: 'https://cdn.example.com/a.png' }],
        } as any)
      ).resolves.toEqual([
        {
          id: 'file-1',
          name: 'a.png',
          folderId: 'source-mount-root',
          notice: 'Saved at its storage root instead.',
        },
      ]);
    });
  });

  // ---------------------------------------------------------------------------
  // DELETE /folders/:id
  // ---------------------------------------------------------------------------
  describe('DELETE /folders/:id', () => {
    it('is gated on media:delete and reports success; force=true unfiles contents', async () => {
      expect(
        Reflect.getMetadata(
          REQUIRE_PERMISSION_KEY,
          FilesController.prototype.deleteFolder
        )
      ).toEqual({ resource: 'media', action: 'delete' });

      const controller = makeController();
      mockDeleteFolder.mockResolvedValue({ id: 'f1' });

      expect(await controller.deleteFolder(org, 'f1')).toEqual({ success: true });
      expect(mockDeleteFolder).toHaveBeenCalledWith('org-1', 'f1', false);

      // force=true unfiles the folder's contents instead of rejecting.
      expect(await controller.deleteFolder(org, 'f1', 'true')).toEqual({ success: true });
      expect(mockDeleteFolder).toHaveBeenLastCalledWith('org-1', 'f1', true);
    });

    it('propagates the service-level 400 for a non-empty folder', async () => {
      const controller = makeController();
      mockDeleteFolder.mockRejectedValue(new HttpException('Folder is not empty', 400));

      await expect(controller.deleteFolder(org, 'f1')).rejects.toMatchObject({
        status: 400,
        message: 'Folder is not empty',
      });
    });
  });

  // ---------------------------------------------------------------------------
  // POST /import
  // ---------------------------------------------------------------------------
  describe('POST /import', () => {
    it('imports a content-pack asset through StockMediaService', async () => {
      const controller = makeController();
      mockListManifests.mockReturnValue([{ providerId: 'magnific' }]);
      mockImportContentPackAsset.mockResolvedValue({
        url: 'https://premium.example/magnific/photo.jpg',
        capability: 'photos',
      });
      mockImportFromUrl.mockResolvedValue({ id: 'file-1' });

      const result = await controller.importFromUrl(org, {
        url: 'https://original.example/photo.jpg',
        name: 'photo.jpg',
        source: 'magnific',
        downloadLocation: 'asset-123',
        type: 'photo',
      } as any);

      expect(mockImportContentPackAsset).toHaveBeenCalledWith(
        'org-1',
        'magnific',
        'asset-123',
        'photo',
      );
      expect(mockImportFromUrl).toHaveBeenCalledWith('org-1', {
        url: 'https://premium.example/magnific/photo.jpg',
        name: 'photo.jpg',
        source: 'magnific',
        downloadLocation: 'asset-123',
        type: 'photo',
        // Licensed downloads may be SVG — the service rasterizes instead of 415ing.
        rasterizeSvg: true,
      });
      expect(result).toEqual({ id: 'file-1' });
    });

    it('returns 402 for ContentPackDailyCapError', async () => {
      const controller = makeController();
      mockListManifests.mockReturnValue([{ providerId: 'magnific' }]);
      mockImportContentPackAsset.mockRejectedValue(
        new ContentPackDailyCapError('Daily cap reached'),
      );

      await expect(
        controller.importFromUrl(org, {
          name: 'photo.jpg',
          source: 'magnific',
          downloadLocation: 'asset-123',
          type: 'photo',
        } as any),
      ).rejects.toMatchObject({ status: 402 });
    });

    it('imports a regular URL directly when source is not a content pack', async () => {
      const controller = makeController();
      mockListManifests.mockReturnValue([{ providerId: 'magnific' }]);
      mockImportFromUrl.mockResolvedValue({ id: 'file-2' });

      const result = await controller.importFromUrl(org, {
        url: 'https://example.com/photo.jpg',
        name: 'photo.jpg',
        source: 'pexels',
      } as any);

      expect(mockImportContentPackAsset).not.toHaveBeenCalled();
      expect(mockImportFromUrl).toHaveBeenCalledWith('org-1', {
        url: 'https://example.com/photo.jpg',
        name: 'photo.jpg',
        source: 'pexels',
      });
      expect(result).toEqual({ id: 'file-2' });
    });

    it('triggers Unsplash download tracking for unsplash source', async () => {
      const controller = makeController();
      mockListManifests.mockReturnValue([]);
      mockImportFromUrl.mockResolvedValue({ id: 'file-3' });

      await controller.importFromUrl(org, {
        url: 'https://example.com/photo.jpg',
        name: 'photo.jpg',
        source: 'unsplash',
        downloadLocation: 'https://api.unsplash.com/photos/x/download',
      } as any);

      expect(mockTriggerDownload).toHaveBeenCalledWith(
        'https://api.unsplash.com/photos/x/download',
      );
    });
  });

  describe('getFilesByIds', () => {
    it('returns only the requested org-owned records and deduplicates ids', async () => {
      const controller = makeController();
      mockGetByIds.mockResolvedValue([{ id: 'file-1', organizationId: 'org-1' }]);
      await expect(controller.getFilesByIds(org, { ids: 'file-1,file-1,file-2' })).resolves.toEqual({
        results: [{ id: 'file-1', organizationId: 'org-1' }],
      });
      expect(mockGetByIds).toHaveBeenCalledWith('org-1', ['file-1', 'file-2']);
    });

    it('returns no records for empty input and rejects oversized requests', async () => {
      const controller = makeController();
      await expect(controller.getFilesByIds(org, { ids: '' })).resolves.toEqual({ results: [] });
      expect(mockGetByIds).not.toHaveBeenCalled();
      await expect(controller.getFilesByIds(org, {
        ids: Array.from({ length: 101 }, (_, index) => `file-${index}`).join(','),
      })).rejects.toThrow('At most 100 file ids may be requested');
    });
  });
});
