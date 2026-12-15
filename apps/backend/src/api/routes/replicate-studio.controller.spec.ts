import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CHECK_POLICIES_KEY } from '@postmill-ai/backend/services/auth/permissions/permissions.ability';
import { REQUIRE_PERMISSION_KEY } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';
import {
  AuthorizationActions,
  Sections,
} from '@postmill-ai/backend/services/auth/permissions/permission.exception.class';
import { ReplicateStudioController } from './replicate-studio.controller';

describe('ReplicateStudioController merge billing gate', () => {
  it('admits clip merges under MEDIA and VIDEO_EXPORTS create policies', () => {
    expect(
      Reflect.getMetadata(
        CHECK_POLICIES_KEY,
        ReplicateStudioController.prototype.merge,
      ),
    ).toEqual([
      [AuthorizationActions.Create, Sections.MEDIA],
      [AuthorizationActions.Create, Sections.VIDEO_EXPORTS],
    ]);
    expect(
      Reflect.getMetadata(
        REQUIRE_PERMISSION_KEY,
        ReplicateStudioController.prototype.merge,
      ),
    ).toEqual({ resource: 'media', action: 'create' });
  });
});

describe('ReplicateStudioController save-url persistent notice', () => {
  const org = { id: 'org-1' } as any;
  const user = { id: 'user-1' } as any;
  const saved = {
    id: 'file-1',
    name: 'replicate-123.png',
    path: '/uploads/file-1.png',
    type: 'image',
    folderId: null,
  };

  function makeController() {
    const fileService = {
      importFromUrl: vi.fn().mockResolvedValue(saved),
    };
    const notificationService = {
      notify: vi.fn().mockResolvedValue(undefined),
    };
    const controller = new ReplicateStudioController(
      {} as any,
      {} as any,
      {} as any,
      fileService as any,
      {} as any,
      notificationService as any
    );
    return { controller, fileService, notificationService };
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('leaves an initiator-targeted in-app media notice linking to Files', async () => {
    const { controller, fileService, notificationService } = makeController();

    const result = await controller.saveUrl(
      { url: 'https://cdn.replicate/out.png', name: 'replicate-123', folderId: 'folder-1' },
      org,
      user
    );

    expect(fileService.importFromUrl).toHaveBeenCalledWith('org-1', {
      url: 'https://cdn.replicate/out.png',
      name: 'replicate-123',
      folderId: 'folder-1',
    });
    expect(notificationService.notify).toHaveBeenCalledWith({
      orgId: 'org-1',
      category: 'media',
      title: 'Replicate image ready',
      message: 'Your Replicate image "replicate-123.png" was generated and saved to Files.',
      link: '/files',
      metadata: {
        fileId: 'file-1',
        path: '/uploads/file-1.png',
        operation: 'image',
      },
      targetUserIds: ['user-1'],
      channels: { email: false, push: false, inApp: true, comms: false },
    });
    expect(result).toEqual(saved);
  });

  it('still returns the saved file when the notification fails', async () => {
    const { controller, notificationService } = makeController();
    notificationService.notify.mockRejectedValueOnce(new Error('notification store down'));

    await expect(
      controller.saveUrl(
        { url: 'https://cdn.replicate/out.png', name: 'replicate-123' },
        org,
        user
      )
    ).resolves.toEqual(saved);
  });

  it('sends no notice when saving to Files fails', async () => {
    const { controller, fileService, notificationService } = makeController();
    fileService.importFromUrl.mockRejectedValueOnce(new Error('storage down'));

    await expect(
      controller.saveUrl(
        { url: 'https://cdn.replicate/out.png', name: 'replicate-123' },
        org,
        user
      )
    ).rejects.toThrow('storage down');

    expect(notificationService.notify).not.toHaveBeenCalled();
  });
});
