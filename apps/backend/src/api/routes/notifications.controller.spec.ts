import { describe, it, expect, vi, beforeEach } from 'vitest';
import 'reflect-metadata';
import { NotificationsController } from './notifications.controller';
import { REQUIRE_PERMISSION_KEY } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';

const notifyUploadComplete = vi.fn().mockResolvedValue(undefined);
const getFolderDestination = vi.fn();
const deleteNotification = vi.fn().mockResolvedValue(undefined);

const controller = new NotificationsController(
  { notifyUploadComplete, deleteNotification } as never,
  {} as never,
  {} as never,
  { getFolderDestination } as never
);

beforeEach(() => {
  vi.clearAllMocks();
  getFolderDestination.mockImplementation((_org: string, folderId: string | null) =>
    Promise.resolve(
      folderId
        ? { name: 'Brand assets', link: '/files/Brand%20assets' }
        : { name: null, link: '/files' }
    )
  );
});

describe('NotificationsController upload completion', () => {
  it('is gated on media create, like the upload whose folder it resolves', () => {
    expect(
      Reflect.getMetadata(
        REQUIRE_PERMISSION_KEY,
        NotificationsController.prototype.uploadComplete
      )
    ).toEqual({ resource: 'media', action: 'create' });
  });

  it('resolves the owned folder and records one notice per destination', async () => {
    await controller.uploadComplete(
      { id: 'user-1' } as never,
      { id: 'org-1' } as never,
      {
        destinations: [
          { folderId: 'folder-a', fileCount: 1 },
          { folderId: 'folder-a', fileCount: 2 },
          { folderId: undefined, fileCount: 1 },
        ],
      }
    );

    expect(getFolderDestination).toHaveBeenCalledWith('org-1', 'folder-a');
    expect(getFolderDestination).toHaveBeenCalledWith('org-1', null);
    expect(notifyUploadComplete).toHaveBeenCalledTimes(2);
    expect(notifyUploadComplete).toHaveBeenCalledWith({
      orgId: 'org-1',
      userId: 'user-1',
      folderName: 'Brand assets',
      link: '/files/Brand%20assets',
      fileCount: 3,
    });
    expect(notifyUploadComplete).toHaveBeenCalledWith({
      orgId: 'org-1',
      userId: 'user-1',
      folderName: null,
      link: '/files',
      fileCount: 1,
    });
  });

  it('falls back to the library root for an unknown folder id', async () => {
    getFolderDestination.mockResolvedValue({ name: null, link: '/files' });

    await controller.uploadComplete(
      { id: 'user-1' } as never,
      { id: 'org-1' } as never,
      { destinations: [{ folderId: 'foreign-folder', fileCount: 2 }] }
    );

    expect(notifyUploadComplete).toHaveBeenCalledWith(
      expect.objectContaining({ folderName: null, link: '/files', fileCount: 2 })
    );
  });
});

describe('NotificationsController media-saved', () => {
  it('records the saved rows for the uploading user and their organization', async () => {
    const notifyMediaSaved = vi.fn().mockResolvedValue(undefined);
    const controller = new NotificationsController(
      { notifyMediaSaved } as never,
      {} as never,
      {} as never,
      {} as never
    );

    const result = await controller.mediaSaved(
      { id: 'user-1' } as never,
      { id: 'org-1' } as never,
      { files: ['a.png', 'b.png'], total: 3 } as never
    );

    expect(result).toEqual({ success: true });
    expect(notifyMediaSaved).toHaveBeenCalledWith({
      orgId: 'org-1',
      userId: 'user-1',
      files: ['a.png', 'b.png'],
      total: 3,
    });
  });
});

describe('NotificationsController delete', () => {
  it('passes the caller to the repository visibility check', async () => {
    await controller.deleteNotification(
      { id: 'user-1' } as never,
      { id: 'org-1' } as never,
      'notif-1'
    );

    expect(deleteNotification).toHaveBeenCalledWith(
      'notif-1',
      'org-1',
      'user-1'
    );
  });
});

describe('NotificationsController — media save failure report', () => {
  it('stores the failure for the authenticated user in the current organization', async () => {
    const notifyMediaSaveFailed = vi.fn().mockResolvedValue(undefined);
    const controller = new NotificationsController(
      { notifyMediaSaveFailed } as any,
      {} as any,
      {} as any,
      {} as any
    );

    const result = await controller.mediaSaveFailed(
      { id: 'user-1' } as any,
      { id: 'org-1' } as any,
      { files: ['asset.png'], total: 4, status: 402 } as any
    );

    expect(result).toEqual({ success: true });
    expect(notifyMediaSaveFailed).toHaveBeenCalledWith({
      orgId: 'org-1',
      userId: 'user-1',
      files: ['asset.png'],
      total: 4,
      status: 402,
    });
  });
});
