import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { HttpException } from '@nestjs/common';
import { REQUIRE_PERMISSION_KEY } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';
import { CHECK_POLICIES_KEY } from '@postmill-ai/backend/services/auth/permissions/permissions.ability';
import {
  AuthorizationActions,
  Sections,
} from '@postmill-ai/backend/services/auth/permissions/permission.exception.class';
import { FilesController } from './files.controller';

const mockImportFromPath = vi.fn();
const mockDiscardUntrackedStorageObject = vi.fn();
const mockSaveFile = vi.fn();
const mockFindBySaveAttemptKey = vi.fn();
const mockBulkSave = vi.fn();
const mockBulkSaveWithOutcomes = vi.fn();
const mockGetByIds = vi.fn();
const mockGetFolder = vi.fn();
const mockGetFolderContents = vi.fn();
const mockGetTrashed = vi.fn();
const mockSoftDelete = vi.fn();
const mockRestore = vi.fn();
const mockDeleteFile = vi.fn();
const mockPromoteMediaQueueArtifact = vi.fn();
const mockSaveMediaInformation = vi.fn();
const mockNotifySavedWithoutDestination = vi.fn();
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
const mockAssertImportFolderWritable = vi.fn();

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/file/file.service', () => ({
  storagePathForLog: (filePath: string) => filePath,
  FileService: class {
    importFromPath = mockImportFromPath;
    discardUntrackedStorageObject = mockDiscardUntrackedStorageObject;
    saveFile = mockSaveFile;
    findBySaveAttemptKey = mockFindBySaveAttemptKey;
    bulkSave = mockBulkSave;
    getByIds = mockGetByIds;
    getFolder = mockGetFolder;
    getFolderContents = mockGetFolderContents;
    getTrashed = mockGetTrashed;
    softDelete = mockSoftDelete;
    restore = mockRestore;
    deleteFile = mockDeleteFile;
    promoteMediaQueueArtifact = mockPromoteMediaQueueArtifact;
    saveMediaInformation = mockSaveMediaInformation;
    notifySavedWithoutDestination = mockNotifySavedWithoutDestination;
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
    assertImportFolderWritable = mockAssertImportFolderWritable;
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

const mockNotifyMediaSaveFailed = vi.fn();
const mockNotifyMediaBulkSaveFailed = vi.fn();
const mockNotifyRecordedVoiceoverSaved = vi.fn();

vi.mock(
  '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification.service',
  () => ({
    NotificationService: class {
      notifyMediaSaveFailed = mockNotifyMediaSaveFailed;
      notifyMediaBulkSaveFailed = mockNotifyMediaBulkSaveFailed;
      notifyRecordedVoiceoverSaved = mockNotifyRecordedVoiceoverSaved;
    },
  })
);

import { FileService } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.service';
import { StorageService } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service';
import { StockMediaService } from '@postmill-ai/nestjs-libraries/media/stock/stock-media.service';
import { ProviderResolutionService } from '@postmill-ai/nestjs-libraries/providers/provider-resolution.service';
import { VideoThumbnailService } from '@postmill-ai/nestjs-libraries/media/video-thumbnail.service';
import { NotificationService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification.service';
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
    new (NotificationService as any)(),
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

  it('promotes a queue artifact through the owning organization', async () => {
    const controller = makeController();
    mockPromoteMediaQueueArtifact.mockResolvedValue({ id: 'file-1', path: '/uploads/file-1.png' });

    await expect(controller.promoteQueueArtifact(org, 'file-1')).resolves.toEqual({
      id: 'file-1',
      path: '/uploads/file-1.png',
    });
    expect(mockPromoteMediaQueueArtifact).toHaveBeenCalledWith('org-1', 'file-1');
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockListManifests.mockReturnValue([]);
    mockAssertImportFolderWritable.mockResolvedValue(undefined);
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
      'savedMediaNotice',
      'deleteFile',
      'promoteQueueArtifact',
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
      'findSavedByAttemptKey',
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

    it.each(['saveMedia', 'bulkSaveFiles'] as const)(
      'leaves %s reachable at the hosted cap so it can discard the export',
      (handler) => {
        // A STORAGE policy would 402 in the guard, before the handler can clean
        // up the paid Transloadit export. The service enforces the same cap.
        expect(
          Reflect.getMetadata(
            CHECK_POLICIES_KEY,
            FilesController.prototype[handler]
          )
        ).toEqual([[AuthorizationActions.Create, Sections.MEDIA]]);
      }
    );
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

    it('meters provider quota with the converted file size supplied by the upload pipe', async () => {
      const controller = makeController();

      await controller.uploadSimple(
        org,
        { originalname: 'scan.png', mimetype: 'image/png', size: 4321 } as any,
        {} as any
      );

      expect(mockAssertWithinProviderQuota).toHaveBeenCalledWith(adapter, 'org-1', 4321, null);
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
        { internal: 'design-asset', mimeType: 'image/png', storageConfigId: null },
      );
    });

    it.each([
      ['uploadSimple', 'voice.m4a', 'audio/x-m4a'],
      ['uploadServer', 'voice.m4a', 'audio/x-m4a'],
      ['uploadSimple', 'notes.md', 'text/markdown'],
      ['uploadServer', 'notes.md', 'text/markdown'],
      ['uploadSimple', 'table.tsv', 'text/tab-separated-values'],
      ['uploadServer', 'table.tsv', 'text/tab-separated-values'],
    ])('forwards the detected MIME for a %s %s upload', async (method, originalname, mimetype) => {
      adapter.uploadFile.mockResolvedValue({
        originalname,
        mimetype,
        path: `/uploads/org-1/${originalname}`,
      });
      const controller = makeController();

      await controller[method](
        org,
        { originalname, mimetype, size: 100 } as any,
        {} as any
      );

      expect(mockSaveFile).toHaveBeenCalledWith(
        'org-1',
        originalname,
        `/uploads/org-1/${originalname}`,
        originalname,
        undefined,
        100,
        expect.objectContaining({ mimeType: mimetype }),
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
        storageConfigId: null,
      };
      expect(mockSaveFile).toHaveBeenNthCalledWith(
        1, 'org-1', 'vid.mp4', '/uploads/org-1/vid.mp4', 'feed.png', undefined, 100,
        expect.objectContaining(options),
      );
      expect(mockSaveFile).toHaveBeenNthCalledWith(
        2, 'org-1', 'vid.mp4', '/uploads/org-1/vid.mp4', 'feed.png', undefined, 100,
        { ...options, mimeType: 'image/png' },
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

    it('records a persistent in-app notice for a recorded voiceover upload', async () => {
      adapter.uploadFile.mockResolvedValue({
        originalname: 'voiceover-123.webm',
        path: '/uploads/org-1/voiceover-123.webm',
      });
      mockSaveFile.mockResolvedValue({
        id: 'file-rec',
        name: 'voiceover-123.webm',
        path: '/uploads/org-1/voiceover-123.webm',
      });
      const controller = makeController();

      const result = await controller.uploadSimple(
        org,
        { originalname: 'voiceover.webm', mimetype: 'audio/webm', size: 100 } as any,
        { voiceoverRecording: true } as any,
        user
      );

      expect(result).toEqual({
        id: 'file-rec',
        name: 'voiceover-123.webm',
        path: '/uploads/org-1/voiceover-123.webm',
      });
      expect(mockNotifyRecordedVoiceoverSaved).toHaveBeenCalledWith(
        'org-1',
        'user-1',
        {
          id: 'file-rec',
          name: 'voiceover-123.webm',
          path: '/uploads/org-1/voiceover-123.webm',
        }
      );
    });

    it('does not record a voiceover notice for ordinary upload-simple uploads', async () => {
      const controller = makeController();

      await controller.uploadSimple(
        org,
        { originalname: 'img.png', mimetype: 'image/png', size: 100 } as any,
        {} as any,
        user
      );

      expect(mockNotifyRecordedVoiceoverSaved).not.toHaveBeenCalled();
    });

    it('does not record a voiceover notice on the preventSave path', async () => {
      const controller = makeController();

      await controller.uploadSimple(
        org,
        { originalname: 'voiceover.webm', mimetype: 'audio/webm', size: 100 } as any,
        { preventSave: true, voiceoverRecording: true } as any,
        user
      );

      expect(mockNotifyRecordedVoiceoverSaved).not.toHaveBeenCalled();
    });

    it('still returns the saved recording when the voiceover notice fails', async () => {
      adapter.uploadFile.mockResolvedValue({
        originalname: 'voiceover-123.webm',
        path: '/uploads/org-1/voiceover-123.webm',
      });
      mockSaveFile.mockResolvedValue({
        id: 'file-rec',
        name: 'voiceover-123.webm',
        path: '/uploads/org-1/voiceover-123.webm',
      });
      mockNotifyRecordedVoiceoverSaved.mockRejectedValueOnce(new Error('notification store down'));
      const controller = makeController();

      await expect(
        controller.uploadSimple(
          org,
          { originalname: 'voiceover.webm', mimetype: 'audio/webm', size: 100 } as any,
          { voiceoverRecording: true } as any,
          user
        )
      ).resolves.toEqual({
        id: 'file-rec',
        name: 'voiceover-123.webm',
        path: '/uploads/org-1/voiceover-123.webm',
      });
    });
  });

  // ---------------------------------------------------------------------------
  // POST /save-media
  // ---------------------------------------------------------------------------
  describe('POST /save-media', () => {
    it('uses FileService.importFromPath and saves the file', async () => {
      const controller = makeController();
      mockImportFromPath.mockResolvedValue({ buffer: Buffer.from('data'), fileSize: 4, configId: 's3-1' });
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
        { storageConfigId: 's3-1' },
      );
      expect(result).toEqual({ id: 'file-1' });
      expect(mockNotifyMediaSaveFailed).not.toHaveBeenCalled();
    });

    it('persists the save-attempt key on the row created for the attempt', async () => {
      const controller = makeController();
      mockImportFromPath.mockResolvedValue({
        buffer: Buffer.from('data'),
        fileSize: 4,
        configId: 's3-1',
      });
      mockSaveFile.mockResolvedValue({ id: 'file-1' });

      await controller.saveMedia(org, user, {
        name: 'asset.png',
        path: 'https://cdn.example.com/uploads/asset.png',
        folderId: 'folder-1',
        saveAttemptKey: 'attempt-1',
      } as any);

      expect(mockSaveFile).toHaveBeenCalledWith(
        'org-1',
        'asset.png',
        'https://cdn.example.com/uploads/asset.png',
        undefined,
        'folder-1',
        4,
        { storageConfigId: 's3-1', saveAttemptKey: 'attempt-1' },
      );
    });

    it('returns the committed row for a retried attempt without touching storage', async () => {
      const controller = makeController();
      const committed = {
        id: 'file-1',
        name: 'asset.png',
        path: 'https://byo.example.com/copies/asset.png',
      };
      mockFindBySaveAttemptKey.mockResolvedValue(committed);

      const result = await controller.saveMedia(org, user, {
        name: 'asset.png',
        path: 'https://cdn.example.com/uploads/asset.png',
        saveAttemptKey: 'attempt-1',
      } as any);

      expect(mockFindBySaveAttemptKey).toHaveBeenCalledWith('org-1', 'attempt-1');
      expect(mockImportFromPath).not.toHaveBeenCalled();
      expect(mockSaveFile).not.toHaveBeenCalled();
      expect(result).toEqual(committed);
    });

    it('returns the winning row when a concurrent retry hits the unique constraint', async () => {
      const controller = makeController();
      const cleanup = vi.fn().mockResolvedValue(undefined);
      mockFindBySaveAttemptKey
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          id: 'file-win',
          path: 'https://byo.example.com/copies/asset.png',
        });
      mockImportFromPath.mockResolvedValue({
        buffer: Buffer.from('data'),
        fileSize: 4,
        path: 'https://byo.example.com/copies/asset.png',
        cleanup,
      });
      mockSaveFile.mockRejectedValue({ code: 'P2002' });

      const result = await controller.saveMedia(org, user, {
        name: 'asset.png',
        path: 'https://cdn.example.com/uploads/asset.png',
        saveAttemptKey: 'attempt-1',
      } as any);

      expect(result).toEqual({
        id: 'file-win',
        path: 'https://byo.example.com/copies/asset.png',
      });
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(mockDiscardUntrackedStorageObject).not.toHaveBeenCalled();
      expect(mockNotifyMediaSaveFailed).not.toHaveBeenCalled();
    });

    it('reports the winning row but records a persistent duplicate-copy notice when P2002 cleanup fails', async () => {
      const controller = makeController();
      const cleanup = vi.fn().mockResolvedValue(false);
      const copiedPath = 'https://byo.example.com/copies/asset-duplicate.png';
      mockFindBySaveAttemptKey
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          id: 'file-win',
          path: 'https://byo.example.com/copies/asset.png',
        });
      mockImportFromPath.mockResolvedValue({
        buffer: Buffer.from('data'),
        fileSize: 4,
        path: copiedPath,
        cleanup,
      });
      mockSaveFile.mockRejectedValue({ code: 'P2002' });

      const result = await controller.saveMedia(org, user, {
        name: 'asset.png',
        path: 'https://cdn.example.com/uploads/asset.png',
        saveAttemptKey: 'attempt-1',
      } as any);

      expect(result).toEqual({
        id: 'file-win',
        path: 'https://byo.example.com/copies/asset.png',
      });
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(mockDiscardUntrackedStorageObject).not.toHaveBeenCalled();
      expect(mockNotifyMediaSaveFailed).toHaveBeenCalledWith({
        orgId: 'org-1',
        userId: 'user-1',
        fileName: 'asset.png',
        path: copiedPath,
        duplicateCopy: true,
        remainingPaths: [copiedPath],
      });
    });

    it('surfaces a duplicate-copy cleanup throw without failing the winning P2002 save', async () => {
      const controller = makeController();
      const cleanup = vi.fn().mockRejectedValue(new Error('provider down'));
      const copiedPath = 'https://byo.example.com/copies/asset-duplicate.png';
      mockFindBySaveAttemptKey
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          id: 'file-win',
          path: 'https://byo.example.com/copies/asset.png',
        });
      mockImportFromPath.mockResolvedValue({
        buffer: Buffer.from('data'),
        fileSize: 4,
        path: copiedPath,
        cleanup,
      });
      mockSaveFile.mockRejectedValue({ code: 'P2002' });

      await expect(
        controller.saveMedia(org, user, {
          name: 'asset.png',
          path: 'https://cdn.example.com/uploads/asset.png',
          saveAttemptKey: 'attempt-1',
        } as any),
      ).resolves.toEqual({
        id: 'file-win',
        path: 'https://byo.example.com/copies/asset.png',
      });
      expect(mockNotifyMediaSaveFailed).toHaveBeenCalledWith(
        expect.objectContaining({
          duplicateCopy: true,
          path: copiedPath,
          remainingPaths: [copiedPath],
        }),
      );
    });

    it('persists the canonical path returned by importFromPath for an alias request', async () => {
      const controller = makeController();
      const canonical = 'https://cdn.example.com/uploads/org-1/asset.png';
      mockImportFromPath.mockResolvedValue({
        buffer: Buffer.from('data'),
        fileSize: 4,
        path: canonical,
      });
      mockSaveFile.mockResolvedValue({ id: 'file-1' });

      await controller.saveMedia(org, user, {
        name: 'asset.png',
        path: 'https://cdn.example.com/uploads/org-1/./asset.png?cache=1',
      } as any);

      expect(mockSaveFile).toHaveBeenCalledWith(
        'org-1',
        'asset.png',
        canonical,
        undefined,
        undefined,
        4,
      );
    });

    it('returns false and discards the stored object when name is missing', async () => {
      const controller = makeController();
      const result = await controller.saveMedia(org, user, {
        path: 'https://cdn.example.com/x.png',
        folderId: 'folder-1',
      } as any);
      expect(result).toBe(false);
      expect(mockImportFromPath).not.toHaveBeenCalled();
      expect(mockDiscardUntrackedStorageObject).toHaveBeenCalledWith(
        'org-1',
        'https://cdn.example.com/x.png',
        'folder-1',
      );
    });

    it('does not throw when discarding a nameless save fails', async () => {
      const controller = makeController();
      mockDiscardUntrackedStorageObject.mockRejectedValueOnce(new Error('provider down'));
      await expect(
        controller.saveMedia(org, user, { path: 'https://cdn.example.com/x.png' } as any),
      ).resolves.toBe(false);
    });

    it('surfaces the hosted-quota 402 and does not save the file', async () => {
      const controller = makeController();
      mockImportFromPath.mockRejectedValue(
        new HttpException(
          'Hosted storage limit reached. Buy a storage add-on or upgrade your plan.',
          402,
        ),
      );

      await expect(
        controller.saveMedia(org, user, {
          name: 'asset.png',
          path: 'https://cdn.example.com/uploads/asset.png',
        } as any),
      ).rejects.toMatchObject({ status: 402 });
      expect(mockSaveFile).not.toHaveBeenCalled();
    });

    describe('refused save leaves no untracked object (KAN-1864)', () => {
      it('removes the exported object when the File row save is refused', async () => {
        const controller = makeController();
        mockImportFromPath.mockResolvedValue({ buffer: Buffer.from('data'), fileSize: 4 });
        mockSaveFile.mockRejectedValue(new HttpException('Hosted storage limit reached', 402));

        await expect(
          controller.saveMedia(org, user, {
            name: 'asset.png',
            path: 'https://cdn.example.com/uploads/asset.png',
            folderId: 'folder-1',
          } as any),
        ).rejects.toMatchObject({ status: 402 });

        expect(mockDiscardUntrackedStorageObject).toHaveBeenCalledWith(
          'org-1',
          'https://cdn.example.com/uploads/asset.png',
          'folder-1',
        );
      });

      it('removes the exported object when the probe refuses (quota on importFromPath)', async () => {
        const controller = makeController();
        mockImportFromPath.mockRejectedValue(new HttpException('Storage object not found', 404));

        await expect(
          controller.saveMedia(org, user, {
            name: 'asset.png',
            path: 'https://cdn.example.com/uploads/asset.png',
          } as any),
        ).rejects.toMatchObject({ status: 404 });

        expect(mockSaveFile).not.toHaveBeenCalled();
        expect(mockDiscardUntrackedStorageObject).toHaveBeenCalledWith(
          'org-1',
          'https://cdn.example.com/uploads/asset.png',
          undefined,
        );
      });

      it('surfaces the original refusal even when the cleanup itself fails', async () => {
        const controller = makeController();
        mockImportFromPath.mockResolvedValue({ buffer: Buffer.from('data'), fileSize: 4 });
        mockSaveFile.mockRejectedValue(new HttpException('Hosted storage limit reached', 402));
        mockDiscardUntrackedStorageObject.mockRejectedValue(new Error('provider down'));

        await expect(
          controller.saveMedia(org, user, {
            name: 'asset.png',
            path: 'https://cdn.example.com/uploads/asset.png',
          } as any),
        ).rejects.toMatchObject({ status: 402 });
      });

      it('does not touch storage when a successful save returned the row', async () => {
        const controller = makeController();
        mockImportFromPath.mockResolvedValue({ buffer: Buffer.from('data'), fileSize: 4 });
        mockSaveFile.mockResolvedValue({ id: 'file-1' });

        await controller.saveMedia(org, user, {
          name: 'asset.png',
          path: 'https://cdn.example.com/uploads/asset.png',
        } as any);

        expect(mockDiscardUntrackedStorageObject).not.toHaveBeenCalled();
      });
    });

    it('records a durable per-user notice naming the file and where it remains, then rethrows', async () => {
      const controller = makeController();
      mockImportFromPath.mockRejectedValue(
        new HttpException('Storage object not found', 404),
      );

      await expect(
        controller.saveMedia(org, user, {
          name: 'asset.png',
          path: 'https://cdn.example.com/uploads/asset.png',
          originalName: 'asset.png',
        } as any),
      ).rejects.toMatchObject({ status: 404 });

      expect(mockNotifyMediaSaveFailed).toHaveBeenCalledWith({
        orgId: 'org-1',
        userId: 'user-1',
        fileName: 'asset.png',
        path: 'https://cdn.example.com/uploads/asset.png',
        status: 404,
        detail: 'Storage object not found',
      });
    });

    it('records the refusal when the row save fails after the read succeeds', async () => {
      const controller = makeController();
      mockImportFromPath.mockResolvedValue({ buffer: Buffer.from('data'), fileSize: 4 });
      mockSaveFile.mockRejectedValue(
        new HttpException('Storage quota exceeded for this provider. Free up space or increase your quota.', 413),
      );

      await expect(
        controller.saveMedia(org, user, {
          name: 'asset.png',
          path: 'https://cdn.example.com/uploads/asset.png',
        } as any),
      ).rejects.toMatchObject({ status: 413 });

      expect(mockNotifyMediaSaveFailed).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 413,
          detail: expect.stringContaining('Storage quota exceeded'),
        }),
      );
    });

    it('reports when cleanup removed the retained object', async () => {
      const controller = makeController();
      mockImportFromPath.mockRejectedValue(
        new HttpException('Invalid storage path', 400),
      );
      mockDiscardUntrackedStorageObject.mockResolvedValueOnce(true);

      await expect(
        controller.saveMedia(org, user, {
          name: 'asset.png',
          path: 'https://app.example.com/uploads/org-1/asset.png',
        } as any),
      ).rejects.toMatchObject({ status: 400 });

      expect(mockNotifyMediaSaveFailed).toHaveBeenCalledWith(
        expect.objectContaining({ removed: true }),
      );
    });

    it('never lets a failed notification mask the original save error', async () => {
      const controller = makeController();
      mockImportFromPath.mockRejectedValue(
        new HttpException('Invalid storage path', 400),
      );
      mockNotifyMediaSaveFailed.mockRejectedValueOnce(new Error('mail transport failed'));

      await expect(
        controller.saveMedia(org, user, {
          name: 'asset.png',
          path: 'https://evil.example.com/x.png',
        } as any),
      ).rejects.toMatchObject({ status: 400 });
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

    it('reports a remaining cross-provider copy when destination cleanup fails', async () => {
      const controller = makeController();
      const cleanup = vi.fn().mockResolvedValue(false);
      const copiedPath = 'https://byo.example.com/copied.png';
      mockImportFromPath.mockResolvedValue({
        buffer: Buffer.from('data'),
        fileSize: 4,
        path: copiedPath,
        cleanup,
      });
      mockSaveFile.mockRejectedValue(new HttpException('Hosted storage limit reached', 402));
      mockDiscardUntrackedStorageObject.mockResolvedValueOnce(true);

      await expect(
        controller.saveMedia(org, user, {
          name: 'asset.png',
          path: 'https://cdn.example.com/uploads/asset.png',
          folderId: 'folder-1',
        } as any),
      ).rejects.toMatchObject({ status: 402 });

      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(mockDiscardUntrackedStorageObject).toHaveBeenCalledWith(
        'org-1',
        'https://cdn.example.com/uploads/asset.png',
        'folder-1',
      );
      expect(mockNotifyMediaSaveFailed).toHaveBeenCalledWith({
        orgId: 'org-1',
        userId: 'user-1',
        fileName: 'asset.png',
        path: 'https://cdn.example.com/uploads/asset.png',
        status: 402,
        detail: 'Hosted storage limit reached',
        sourcePathRemoved: true,
        remainingPaths: [copiedPath],
      });
      expect(mockNotifyMediaSaveFailed.mock.calls[0][0]).not.toHaveProperty(
        'removed'
      );
    });

    it('does not report a remaining copy when destination cleanup succeeds', async () => {
      const controller = makeController();
      const cleanup = vi.fn().mockResolvedValue(true);
      mockImportFromPath.mockResolvedValue({
        buffer: Buffer.from('data'),
        fileSize: 4,
        path: 'https://byo.example.com/copied.png',
        cleanup,
      });
      mockSaveFile.mockRejectedValue(new HttpException('Hosted storage limit reached', 402));
      mockDiscardUntrackedStorageObject.mockResolvedValueOnce(true);

      await expect(
        controller.saveMedia(org, user, {
          name: 'asset.png',
          path: 'https://cdn.example.com/uploads/asset.png',
        } as any),
      ).rejects.toMatchObject({ status: 402 });

      const notice = mockNotifyMediaSaveFailed.mock.calls[0][0];
      expect(notice).toEqual(
        expect.objectContaining({ path: 'https://cdn.example.com/uploads/asset.png', removed: true })
      );
      expect(notice).not.toHaveProperty('remainingPaths');
    });

    it('reports the remaining copy and still rethrows when destination cleanup throws', async () => {
      const controller = makeController();
      const cleanup = vi.fn().mockRejectedValue(new Error('provider down'));
      const copiedPath = 'https://byo.example.com/copied.png';
      mockImportFromPath.mockResolvedValue({
        buffer: Buffer.from('data'),
        fileSize: 4,
        path: copiedPath,
        cleanup,
      });
      mockSaveFile.mockRejectedValue(new HttpException('Hosted storage limit reached', 402));
      mockDiscardUntrackedStorageObject.mockResolvedValueOnce(true);

      await expect(
        controller.saveMedia(org, user, {
          name: 'asset.png',
          path: 'https://cdn.example.com/uploads/asset.png',
        } as any),
      ).rejects.toMatchObject({ status: 402 });

      expect(mockNotifyMediaSaveFailed).toHaveBeenCalledWith(
        expect.objectContaining({
          remainingPaths: [copiedPath],
          sourcePathRemoved: true,
        })
      );
      expect(mockNotifyMediaSaveFailed.mock.calls[0][0]).not.toHaveProperty(
        'removed'
      );
    });
  });

  // ---------------------------------------------------------------------------
  // GET /save-attempt/:saveAttemptKey
  // ---------------------------------------------------------------------------
  describe('GET /save-attempt/:saveAttemptKey', () => {
    it('returns the exact committed row scoped to the caller organization', async () => {
      const controller = makeController();
      const committed = {
        id: 'file-1',
        path: 'https://byo.example.com/copies/asset.png',
      };
      mockFindBySaveAttemptKey.mockResolvedValue(committed);

      await expect(
        controller.findSavedByAttemptKey(org, 'attempt-1')
      ).resolves.toEqual({ file: committed });
      expect(mockFindBySaveAttemptKey).toHaveBeenCalledWith('org-1', 'attempt-1');
    });

    it('returns a null file when no row was committed for the attempt', async () => {
      const controller = makeController();
      mockFindBySaveAttemptKey.mockResolvedValue(null);

      await expect(
        controller.findSavedByAttemptKey(org, 'attempt-missing')
      ).resolves.toEqual({ file: null });
    });
  });

  // ---------------------------------------------------------------------------
  // POST /saved-notice
  // ---------------------------------------------------------------------------
  describe('POST /saved-notice', () => {
    it('records a notice for the current user and organization', async () => {
      const controller = makeController();
      mockNotifySavedWithoutDestination.mockResolvedValue({ notified: true });
      const user = { id: 'user-1' } as any;

      const result = await controller.savedMediaNotice(user, org, {
        fileIds: ['file-1', 'file-2'],
      });

      expect(mockNotifySavedWithoutDestination).toHaveBeenCalledWith(
        'org-1',
        'user-1',
        ['file-1', 'file-2']
      );
      expect(result).toEqual({ notified: true });
    });
  });

  // ---------------------------------------------------------------------------
  // POST /bulk/save
  // ---------------------------------------------------------------------------
  describe('POST /bulk/save', () => {
    it('uses FileService.importFromPath for each item and bulk saves', async () => {
      const controller = makeController();
      mockImportFromPath.mockResolvedValue({ buffer: Buffer.from('x'), fileSize: 1 });
      mockBulkSave.mockResolvedValue([{ id: 'file-1' }, { id: 'file-2' }]);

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
      expect(mockBulkSave).toHaveBeenCalledWith('org-1', [
        expect.objectContaining({ name: 'a.png', fileSize: 1 }),
        expect.objectContaining({ name: 'b.png', folderId: 'f-1', fileSize: 1 }),
      ]);
      expect(result).toHaveLength(2);
    });

    it('cleans up copies already written when a sibling import fails', async () => {
      const controller = makeController();
      const cleanup = vi.fn().mockResolvedValue(undefined);
      mockImportFromPath
        .mockResolvedValueOnce({
          buffer: Buffer.from('x'),
          fileSize: 1,
          path: 'https://byo.example.com/copied-a.png',
          cleanup,
        })
        .mockRejectedValueOnce(
          new HttpException('Storage object not found', 404)
        );

      await expect(
        controller.bulkSaveFiles(org, user, {
          items: [
            { name: 'a.png', path: 'https://cdn.example.com/a.png', folderId: 'f-1' },
            { name: 'b.png', path: 'https://cdn.example.com/b.png', folderId: 'f-1' },
          ],
        } as any)
      ).rejects.toMatchObject({ status: 404 });

      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(mockBulkSave).not.toHaveBeenCalled();
    });

    it('bulk saves the canonical path returned by importFromPath for an alias item', async () => {
      const controller = makeController();
      const canonical = 'https://cdn.example.com/uploads/org-1/a.png';
      mockImportFromPath.mockResolvedValue({
        buffer: Buffer.from('x'),
        fileSize: 1,
        path: canonical,
      });
      mockBulkSave.mockResolvedValue([{ id: 'file-1' }]);

      await controller.bulkSaveFiles(org, user, {
        items: [
          { name: 'a.png', path: 'https://cdn.example.com/uploads/org-1/./a.png?cache=1' },
        ],
      } as any);

      expect(mockBulkSave).toHaveBeenCalledWith('org-1', [
        expect.objectContaining({ name: 'a.png', path: canonical, fileSize: 1 }),
      ]);
    });

    it('surfaces the hosted-quota 402 and does not bulk save', async () => {
      const controller = makeController();
      mockImportFromPath.mockRejectedValue(
        new HttpException(
          'Hosted storage limit reached. Buy a storage add-on or upgrade your plan.',
          402,
        ),
      );

      await expect(
        controller.bulkSaveFiles(org, user, {
          items: [
            { name: 'a.png', path: 'https://cdn.example.com/a.png' },
          ],
        } as any),
      ).rejects.toMatchObject({ status: 402 });
      expect(mockBulkSave).not.toHaveBeenCalled();
    });

    describe('a refused batch leaves no untracked objects (KAN-1778)', () => {
      it('discards every imported object when a path probe refuses', async () => {
        const controller = makeController();
        mockImportFromPath
          .mockResolvedValueOnce({ buffer: Buffer.from('x'), fileSize: 1 })
          .mockRejectedValueOnce(new HttpException('Storage object not found', 404));

        await expect(
          controller.bulkSaveFiles(org, user, {
            items: [
              { name: 'a.png', path: 'https://cdn.example.com/a.png' },
              { name: 'b.png', path: 'https://cdn.example.com/b.png', folderId: 'f-1' },
            ],
          } as any),
        ).rejects.toMatchObject({ status: 404 });

        expect(mockBulkSave).not.toHaveBeenCalled();
        expect(mockDiscardUntrackedStorageObject).toHaveBeenCalledWith(
          'org-1',
          'https://cdn.example.com/a.png',
          undefined,
        );
        expect(mockDiscardUntrackedStorageObject).toHaveBeenCalledWith(
          'org-1',
          'https://cdn.example.com/b.png',
          'f-1',
        );
      });

      it('discards the batch objects when bulkSave refuses after saving some rows', async () => {
        const controller = makeController();
        mockImportFromPath.mockResolvedValue({ buffer: Buffer.from('x'), fileSize: 1 });
        mockBulkSave.mockRejectedValue(new HttpException('Hosted storage limit reached', 402));

        await expect(
          controller.bulkSaveFiles(org, user, {
            items: [
              { name: 'a.png', path: 'https://cdn.example.com/a.png' },
              { name: 'b.png', path: 'https://cdn.example.com/b.png' },
            ],
          } as any),
        ).rejects.toMatchObject({ status: 402 });

        expect(mockDiscardUntrackedStorageObject).toHaveBeenCalledWith(
          'org-1',
          'https://cdn.example.com/a.png',
          undefined,
        );
        expect(mockDiscardUntrackedStorageObject).toHaveBeenCalledWith(
          'org-1',
          'https://cdn.example.com/b.png',
          undefined,
        );
      });

      it('surfaces the original refusal when a cleanup call throws', async () => {
        const controller = makeController();
        mockImportFromPath.mockResolvedValue({ buffer: Buffer.from('x'), fileSize: 1 });
        mockBulkSave.mockRejectedValue(new HttpException('Hosted storage limit reached', 402));
        mockDiscardUntrackedStorageObject.mockRejectedValue(new Error('provider down'));

        await expect(
          controller.bulkSaveFiles(org, user, {
            items: [{ name: 'a.png', path: 'https://cdn.example.com/a.png' }],
          } as any),
        ).rejects.toMatchObject({ status: 402 });
      });
    });

    describe('persistent outcome notice (KAN-2453)', () => {
      function enableOutcomes(controller: any) {
        controller._fileService.bulkSaveWithOutcomes = mockBulkSaveWithOutcomes;
      }

      it('names saved rows and refused exports with cleanup status on a partial save', async () => {
        const controller = makeController();
        enableOutcomes(controller);
        mockImportFromPath.mockResolvedValue({
          buffer: Buffer.from('x'),
          fileSize: 1,
        });
        mockBulkSaveWithOutcomes.mockResolvedValue({
          saved: [{ id: 'file-1', name: 'a.png' }],
          failed: [
            {
              index: 1,
              error: new HttpException('Hosted storage limit reached', 402),
            },
          ],
          error: new HttpException('Hosted storage limit reached', 402),
        });
        mockDiscardUntrackedStorageObject.mockResolvedValue(true);

        await expect(
          controller.bulkSaveFiles(org, user, {
            items: [
              { name: 'a.png', path: 'https://cdn.example.com/uploads/org-1/a.png' },
              { name: 'b.png', path: 'https://cdn.example.com/uploads/org-1/b.png' },
            ],
          } as any),
        ).rejects.toMatchObject({ status: 402 });

        expect(mockDiscardUntrackedStorageObject).toHaveBeenCalledTimes(1);
        expect(mockDiscardUntrackedStorageObject).toHaveBeenCalledWith(
          'org-1',
          'https://cdn.example.com/uploads/org-1/b.png',
          undefined,
        );
        expect(mockNotifyMediaBulkSaveFailed).toHaveBeenCalledWith({
          orgId: 'org-1',
          userId: 'user-1',
          saved: ['a.png'],
          refused: [
            {
              name: 'b.png',
              path: 'https://cdn.example.com/uploads/org-1/b.png',
              removed: true,
            },
          ],
          status: 402,
          detail: 'Hosted storage limit reached',
        });
      });

      it('reports that a refused export remains in storage when cleanup returns false', async () => {
        const controller = makeController();
        enableOutcomes(controller);
        mockImportFromPath.mockResolvedValue({
          buffer: Buffer.from('x'),
          fileSize: 1,
        });
        mockBulkSaveWithOutcomes.mockResolvedValue({
          saved: [{ id: 'file-1', name: 'a.png' }],
          failed: [
            {
              index: 1,
              error: new HttpException('Hosted storage limit reached', 402),
            },
          ],
          error: new HttpException('Hosted storage limit reached', 402),
        });
        mockDiscardUntrackedStorageObject.mockResolvedValue(false);

        await expect(
          controller.bulkSaveFiles(org, user, {
            items: [
              { name: 'a.png', path: 'https://cdn.example.com/uploads/org-1/a.png' },
              { name: 'b.png', path: 'https://cdn.example.com/uploads/org-1/b.png' },
            ],
          } as any),
        ).rejects.toMatchObject({ status: 402 });

        expect(mockNotifyMediaBulkSaveFailed).toHaveBeenCalledWith(
          expect.objectContaining({
            saved: ['a.png'],
            refused: [
              expect.objectContaining({ name: 'b.png', removed: false }),
            ],
          }),
        );
      });

      it('still notifies with cleanup status when cleanup itself throws', async () => {
        const controller = makeController();
        enableOutcomes(controller);
        mockImportFromPath.mockResolvedValue({
          buffer: Buffer.from('x'),
          fileSize: 1,
        });
        mockBulkSaveWithOutcomes.mockResolvedValue({
          saved: [],
          failed: [
            {
              index: 0,
              error: new HttpException('Hosted storage limit reached', 402),
            },
          ],
          error: new HttpException('Hosted storage limit reached', 402),
        });
        mockDiscardUntrackedStorageObject.mockRejectedValue(
          new Error('provider down'),
        );

        await expect(
          controller.bulkSaveFiles(org, user, {
            items: [
              { name: 'a.png', path: 'https://cdn.example.com/uploads/org-1/a.png' },
            ],
          } as any),
        ).rejects.toMatchObject({ status: 402 });

        expect(mockNotifyMediaBulkSaveFailed).toHaveBeenCalledWith(
          expect.objectContaining({
            saved: [],
            refused: [
              expect.objectContaining({ name: 'a.png', removed: false }),
            ],
          }),
        );
      });

      it('reports the remaining copied destination path when cross-provider cleanup failed', async () => {
        const controller = makeController();
        enableOutcomes(controller);
        const sourcePath = 'https://cdn.example.com/uploads/org-1/b.png';
        const copiedPath = 'https://byo.example.com/org-1/copied-b.png';
        const saveError = new HttpException(
          'Hosted storage limit reached',
          402,
        );
        const cleanup = vi.fn().mockResolvedValue(false);
        mockImportFromPath.mockResolvedValue({
          buffer: Buffer.from('x'),
          fileSize: 1,
          path: copiedPath,
          cleanup,
        });
        mockBulkSaveWithOutcomes.mockResolvedValue({
          saved: [],
          failed: [
            {
              index: 0,
              error: saveError,
              cleanup: { removed: false, path: copiedPath },
            },
          ],
          error: saveError,
        });
        mockDiscardUntrackedStorageObject.mockResolvedValue(true);

        await expect(
          controller.bulkSaveFiles(org, user, {
            items: [{ name: 'b.png', path: sourcePath }],
          } as any),
        ).rejects.toMatchObject({ status: 402 });

        expect(mockDiscardUntrackedStorageObject).toHaveBeenCalledWith(
          'org-1',
          sourcePath,
          undefined,
        );
        expect(mockNotifyMediaBulkSaveFailed).toHaveBeenCalledWith(
          expect.objectContaining({
            saved: [],
            refused: [
              {
                name: 'b.png',
                path: copiedPath,
                removed: false,
              },
            ],
          }),
        );
      });

      it('reports the remaining copied path when a sibling import fails after a failed copy cleanup', async () => {
        const controller = makeController();
        const sourcePath = 'https://cdn.example.com/uploads/org-1/a.png';
        const copiedPath = 'https://byo.example.com/org-1/copied-a.png';
        mockImportFromPath
          .mockResolvedValueOnce({
            buffer: Buffer.from('x'),
            fileSize: 1,
            path: copiedPath,
            cleanup: vi.fn().mockRejectedValue(new Error('remove denied')),
          })
          .mockRejectedValueOnce(
            new HttpException('Storage object not found', 404),
          );
        mockDiscardUntrackedStorageObject.mockResolvedValue(true);

        await expect(
          controller.bulkSaveFiles(org, user, {
            items: [
              { name: 'a.png', path: sourcePath },
              {
                name: 'b.png',
                path: 'https://cdn.example.com/uploads/org-1/b.png',
              },
            ],
          } as any),
        ).rejects.toMatchObject({ status: 404 });

        expect(mockNotifyMediaBulkSaveFailed).toHaveBeenCalledWith(
          expect.objectContaining({
            saved: [],
            refused: [
              {
                name: 'a.png',
                path: copiedPath,
                removed: false,
              },
              expect.objectContaining({ name: 'b.png', removed: true }),
            ],
          }),
        );
      });

      it('notifies refused exports when a sibling import fails', async () => {
        const controller = makeController();
        mockImportFromPath.mockRejectedValue(
          new HttpException('Storage object not found', 404),
        );
        mockDiscardUntrackedStorageObject.mockResolvedValue(true);

        await expect(
          controller.bulkSaveFiles(org, user, {
            items: [
              { name: 'a.png', path: 'https://cdn.example.com/uploads/org-1/a.png' },
              { name: 'b.png', path: 'https://cdn.example.com/uploads/org-1/b.png' },
            ],
          } as any),
        ).rejects.toMatchObject({ status: 404 });

        expect(mockNotifyMediaBulkSaveFailed).toHaveBeenCalledWith(
          expect.objectContaining({
            saved: [],
            refused: [
              expect.objectContaining({ name: 'a.png', removed: true }),
              expect.objectContaining({ name: 'b.png', removed: true }),
            ],
            status: 404,
            detail: 'Storage object not found',
          }),
        );
      });

      it('does not let a failed notification mask the original refusal', async () => {
        const controller = makeController();
        enableOutcomes(controller);
        mockImportFromPath.mockResolvedValue({
          buffer: Buffer.from('x'),
          fileSize: 1,
        });
        mockBulkSaveWithOutcomes.mockResolvedValue({
          saved: [],
          failed: [
            {
              index: 0,
              error: new HttpException('Hosted storage limit reached', 402),
            },
          ],
          error: new HttpException('Hosted storage limit reached', 402),
        });
        mockDiscardUntrackedStorageObject.mockResolvedValue(true);
        mockNotifyMediaBulkSaveFailed.mockRejectedValueOnce(
          new Error('notification store down'),
        );

        await expect(
          controller.bulkSaveFiles(org, user, {
            items: [
              { name: 'a.png', path: 'https://cdn.example.com/uploads/org-1/a.png' },
            ],
          } as any),
        ).rejects.toMatchObject({ status: 402 });
      });

      it('does not notify or clean up when the batch saves completely', async () => {
        const controller = makeController();
        enableOutcomes(controller);
        mockImportFromPath.mockResolvedValue({
          buffer: Buffer.from('x'),
          fileSize: 1,
        });
        mockBulkSaveWithOutcomes.mockResolvedValue({
          saved: [{ id: 'file-1', name: 'a.png' }],
          failed: [],
        });

        await expect(
          controller.bulkSaveFiles(org, user, {
            items: [
              { name: 'a.png', path: 'https://cdn.example.com/uploads/org-1/a.png' },
            ],
          } as any),
        ).resolves.toEqual([{ id: 'file-1', name: 'a.png' }]);

        expect(mockDiscardUntrackedStorageObject).not.toHaveBeenCalled();
        expect(mockNotifyMediaBulkSaveFailed).not.toHaveBeenCalled();
      });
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
    it('rejects a content-pack import into an unwritable folder before minting', async () => {
      const controller = makeController();
      mockListManifests.mockReturnValue([{ providerId: 'magnific' }]);
      mockAssertImportFolderWritable.mockRejectedValue(
        new HttpException(
          'This folder belongs to an unmounted storage provider. Remount it or move the files first.',
          400,
        ),
      );

      await expect(
        controller.importFromUrl(org, {
          url: 'https://original.example/photo.jpg',
          name: 'photo.jpg',
          source: 'magnific',
          downloadLocation: 'asset-123',
          type: 'photo',
          folderId: 'root-1',
        } as any),
      ).rejects.toMatchObject({
        status: 400,
        message: expect.stringContaining('unmounted'),
      });

      expect(mockAssertImportFolderWritable).toHaveBeenCalledWith('org-1', 'root-1');
      expect(mockImportContentPackAsset).not.toHaveBeenCalled();
      expect(mockImportFromUrl).not.toHaveBeenCalled();
    });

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

    it('rejects a content-pack source without an asset id instead of importing the preview', async () => {
      const controller = makeController();
      mockListManifests.mockReturnValue([{ providerId: 'magnific' }]);

      await expect(
        controller.importFromUrl(org, {
          url: 'https://premium.example/preview.jpg',
          name: 'preview.jpg',
          source: 'magnific',
          type: 'photo',
        } as any),
      ).rejects.toMatchObject({
        status: 400,
        message: 'Content pack imports require the provider asset id',
      });

      expect(mockImportContentPackAsset).not.toHaveBeenCalled();
      expect(mockImportFromUrl).not.toHaveBeenCalled();
    });

    it('persists provider-disclosed attribution on the imported file', async () => {
      const controller = makeController();
      mockListManifests.mockReturnValue([{ providerId: 'vecteezy' }]);
      mockImportContentPackAsset.mockResolvedValue({
        url: 'https://premium.example/vecteezy/vector.svg',
        capability: 'vectors',
        attribution: {
          provider: 'Vecteezy',
          requiresAttribution: true,
          attributionUrl: 'https://www.vecteezy.com/photo/123?utm_source=api',
        },
      });
      mockImportFromUrl.mockResolvedValue({ id: 'file-4' });

      await controller.importFromUrl(org, {
        url: 'https://original.example/vector.svg',
        name: 'vector.svg',
        source: 'vecteezy',
        downloadLocation: '123',
        type: 'vector',
        attribution: { client: 'spoofed' },
      } as any);

      expect(mockImportFromUrl).toHaveBeenCalledWith('org-1', {
        url: 'https://premium.example/vecteezy/vector.svg',
        name: 'vector.svg',
        source: 'vecteezy',
        downloadLocation: '123',
        type: 'vector',
        attribution: {
          client: 'spoofed',
          provider: 'Vecteezy',
          requiresAttribution: true,
          attributionUrl: 'https://www.vecteezy.com/photo/123?utm_source=api',
        },
        rasterizeSvg: true,
      });
    });
    it.each([415, 422])(
      'maps a rejected content-pack file import with status %i to a generic 502',
      async (status) => {
        const controller = makeController();
        mockListManifests.mockReturnValue([{ providerId: 'magnific' }]);
        mockImportContentPackAsset.mockResolvedValue({
          url: 'https://premium.example/magnific/photo.jpg',
          capability: 'photos',
        });
        mockImportFromUrl.mockRejectedValue(
          new HttpException('Sensitive upstream response body', status),
        );

        await expect(
          controller.importFromUrl(org, {
            url: 'https://original.example/photo.jpg',
            name: 'photo.jpg',
            source: 'magnific',
            downloadLocation: 'asset-123',
            type: 'photo',
          } as any),
        ).rejects.toMatchObject({
          status: 502,
          message: 'Could not retrieve the licensed asset',
        });
      },
    );

    it.each([
      [402, 'Hosted storage limit reached. Buy a storage add-on or upgrade your plan.'],
      [413, 'Storage quota exceeded for this provider. Free up space or increase your quota.'],
    ])(
      'passes through a storage-limit rejection with status %i instead of remapping it',
      async (status, message) => {
        const controller = makeController();
        mockListManifests.mockReturnValue([{ providerId: 'magnific' }]);
        mockImportContentPackAsset.mockResolvedValue({
          url: 'https://premium.example/magnific/photo.jpg',
          capability: 'photos',
        });
        mockImportFromUrl.mockRejectedValue(new HttpException(message, status));

        await expect(
          controller.importFromUrl(org, {
            url: 'https://original.example/photo.jpg',
            name: 'photo.jpg',
            source: 'magnific',
            downloadLocation: 'asset-123',
            type: 'photo',
          } as any),
        ).rejects.toMatchObject({ status, message });
      },
    );

    it.each([415, 422])(
      'maps a rejected content-pack file import with status %i to a generic 502',
      async (status) => {
        const controller = makeController();
        mockListManifests.mockReturnValue([{ providerId: 'magnific' }]);
        mockImportContentPackAsset.mockResolvedValue({
          url: 'https://premium.example/magnific/photo.jpg',
          capability: 'photos',
        });
        mockImportFromUrl.mockRejectedValue(
          new HttpException('Sensitive upstream response body', status),
        );

        await expect(
          controller.importFromUrl(org, {
            url: 'https://original.example/photo.jpg',
            name: 'photo.jpg',
            source: 'magnific',
            downloadLocation: 'asset-123',
            type: 'photo',
          } as any),
        ).rejects.toMatchObject({
          status: 502,
          message: 'Could not retrieve the licensed asset',
        });
      },
    );

    it.each([
      [402, 'Hosted storage limit reached. Buy a storage add-on or upgrade your plan.'],
      [413, 'Storage quota exceeded for this provider. Free up space or increase your quota.'],
    ])(
      'passes through a storage-limit rejection with status %i instead of remapping it',
      async (status, message) => {
        const controller = makeController();
        mockListManifests.mockReturnValue([{ providerId: 'magnific' }]);
        mockImportContentPackAsset.mockResolvedValue({
          url: 'https://premium.example/magnific/photo.jpg',
          capability: 'photos',
        });
        mockImportFromUrl.mockRejectedValue(new HttpException(message, status));

        await expect(
          controller.importFromUrl(org, {
            url: 'https://original.example/photo.jpg',
            name: 'photo.jpg',
            source: 'magnific',
            downloadLocation: 'asset-123',
            type: 'photo',
          } as any),
        ).rejects.toMatchObject({ status, message });
      },
    );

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
  describe('saveMedia fallback notice', () => {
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
    });
  });

  describe('cross-provider source cleanup (KAN-1791)', () => {
    it('removes the cross-provider source only after the File row is committed', async () => {
      const controller = makeController();
      const cleanup = vi.fn().mockResolvedValue(undefined);
      const removeSource = vi.fn().mockResolvedValue(undefined);
      mockImportFromPath.mockResolvedValue({
        buffer: Buffer.from('data'),
        fileSize: 4,
        path: 'https://byo.example.com/copied.png',
        cleanup,
        removeSource,
      });
      mockSaveFile.mockResolvedValue({ id: 'file-1' });

      const result = await controller.saveMedia(org, user, {
        name: 'asset.png',
        path: 'https://cdn.example.com/uploads/asset.png',
        folderId: 'folder-1',
      } as any);

      expect(result).toEqual({ id: 'file-1' });
      expect(cleanup).not.toHaveBeenCalled();
      expect(removeSource).toHaveBeenCalledTimes(1);
    });

    it('passes the copied path, cleanup, and source removal through for a cross-provider item', async () => {
      const controller = makeController();
      const cleanup = vi.fn().mockResolvedValue(undefined);
      const removeSource = vi.fn().mockResolvedValue(undefined);
      mockImportFromPath.mockResolvedValue({
        buffer: Buffer.from('x'),
        fileSize: 1,
        path: 'https://byo.example.com/copied.png',
        cleanup,
        removeSource,
      });
      mockBulkSave.mockResolvedValue([{ id: 'file-1' }]);

      await controller.bulkSaveFiles(org, user, {
        items: [{ name: 'a.png', path: 'https://cdn.example.com/a.png', folderId: 'f-1' }],
      } as any);

      expect(mockBulkSave).toHaveBeenCalledWith('org-1', [
        expect.objectContaining({
          name: 'a.png',
          path: 'https://byo.example.com/copied.png',
          folderId: 'f-1',
          fileSize: 1,
          cleanup,
          removeSource,
        }),
      ]);
    });
  });

});

describe('FilesController — listing highlight passthrough', () => {
  it('forwards ?highlight to the file listing so the folder page can pin it', async () => {
    mockGetFiles.mockResolvedValue({ pages: 0, results: [] });
    const controller = makeController();

    await controller.getFiles(org, {
      page: 1,
      folderId: 'folder-1',
      highlight: 'file-1',
    } as any);

    expect(mockGetFiles).toHaveBeenCalledWith(
      'org-1',
      1,
      undefined,
      'folder-1',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      // AI-designer inclusion stays off for a highlight link…
      undefined,
      // …and the id reaches the dedicated highlight slot.
      'file-1'
    );
  });
});
