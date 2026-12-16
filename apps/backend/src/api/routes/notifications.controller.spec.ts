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
