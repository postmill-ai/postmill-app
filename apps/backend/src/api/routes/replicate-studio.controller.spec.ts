import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CHECK_POLICIES_KEY } from '@postmill-ai/backend/services/auth/permissions/permissions.ability';
import { REQUIRE_PERMISSION_KEY } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';
import {
  AuthorizationActions,
  Sections,
} from '@postmill-ai/backend/services/auth/permissions/permission.exception.class';
import { ReplicateStudioController } from './replicate-studio.controller';

const ORG = { id: 'org-1' } as any;
const USER = { id: 'user-1' } as any;

function build() {
  const runner = {
    runAsync: vi.fn().mockResolvedValue({ jobId: 'job-1' }),
  };
  const notificationService = {
    notify: vi.fn().mockResolvedValue(undefined),
  };
  const storageService = {
    assertHostedStorageHeadroom: vi.fn().mockResolvedValue(undefined),
  };
  const orgMediaProviderSettings = {
    getConfigForProvider: vi.fn().mockResolvedValue(null),
  };
  const controller = new ReplicateStudioController(
    runner as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    notificationService as any,
    storageService as any,
    orgMediaProviderSettings as any,
  );
  return {
    controller,
    runner,
    notificationService,
    storageService,
    orgMediaProviderSettings,
  };
}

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

describe('ReplicateStudioController runAsync', () => {
  // KAN-1622: a caller-supplied versionId is a dispatch version, not a model
  // selector — forwarding it let any allowlisted modelId run a different
  // (billable) Replicate model while the estimate/spend row kept the cheap one.
  it.each(['video', 'audio'] as const)(
    'does not forward a client-supplied versionId to the runner (%s)',
    async (operation) => {
      const { controller, runner, storageService, orgMediaProviderSettings } =
        build();

      await controller.runAsync(
        {
          modelId: 'meta/musicgen',
          versionId: 'foreign-expensive-model-hash',
          input: { prompt: 'lofi' },
          folderId: null,
          operation,
        } as any,
        ORG,
        USER,
      );

      expect(orgMediaProviderSettings.getConfigForProvider).toHaveBeenCalledWith(
        'org-1',
        'replicate',
      );
      expect(storageService.assertHostedStorageHeadroom).toHaveBeenCalledWith(
        'org-1',
        null,
      );
      const params = runner.runAsync.mock.calls[0][2];
      expect(params).toEqual({
        modelId: 'meta/musicgen',
        input: { prompt: 'lofi' },
        folderId: null,
        operation,
      });
      expect(params).not.toHaveProperty('versionId');
    },
  );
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
    const storageService = {
      assertHostedStorageHeadroom: vi.fn().mockResolvedValue(undefined),
    };
    const orgMediaProviderSettings = {
      getConfigForProvider: vi.fn().mockResolvedValue(null),
    };
    const controller = new ReplicateStudioController(
      {} as any,
      {} as any,
      {} as any,
      fileService as any,
      {} as any,
      notificationService as any,
      storageService as any,
      orgMediaProviderSettings as any,
    );
    return {
      controller,
      fileService,
      notificationService,
      storageService,
      orgMediaProviderSettings,
    };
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
      inAppTargetUserId: 'user-1',
      channels: { email: false, push: false, inApp: true, comms: false },
    });
    expect(notificationService.notify.mock.calls[0][0].inAppTargetUserId).toBe('user-1');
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
