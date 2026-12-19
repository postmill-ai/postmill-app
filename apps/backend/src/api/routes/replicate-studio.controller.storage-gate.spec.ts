import { describe, it, expect, vi, beforeEach } from 'vitest';
import 'reflect-metadata';
import { HttpException } from '@nestjs/common';
import { StorageProviderType } from '@prisma/client';

import { CHECK_POLICIES_KEY } from '@postmill-ai/backend/services/auth/permissions/permissions.ability';
import {
  AuthorizationActions,
  Sections,
  SubscriptionException,
} from '@postmill-ai/backend/services/auth/permissions/permission.exception.class';
import { StorageService } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service';
import { ReplicateStudioController } from './replicate-studio.controller';

const org = { id: 'org-1', createdAt: new Date() } as any;
const user = { id: 'user-1' } as any;

function ability(storage: boolean) {
  return {
    can: (action: AuthorizationActions, section: Sections) =>
      section === Sections.MEDIA ||
      (section === Sections.STORAGE && storage && action === AuthorizationActions.Create),
  };
}

interface MakeControllerOptions {
  storage?: boolean;
  capped?: boolean;
  providerStorageId?: string | null;
  folderConfigId?: string | null;
  storageService?: any;
}

function makeUnmountedStorageService() {
  const adapter = {
    type: StorageProviderType.CLOUDFLARE_R2,
    uploadFile: vi.fn(),
    removeFile: vi.fn(),
  };
  const repo = {
    findFolderWithProvider: vi.fn().mockResolvedValue({
      id: 'root-1',
      organizationId: 'org-1',
      parentId: null,
      storageProviderId: 'r2-1',
    }),
    findById: vi.fn().mockResolvedValue({
      id: 'r2-1',
      organizationId: 'org-1',
      type: StorageProviderType.CLOUDFLARE_R2,
      version: 'v1',
      name: 'BYO R2',
      credentials: null,
      region: 'auto',
      bucket: 'byo-bucket',
      endpoint: 'https://account.r2.cloudflarestorage.com',
      publicUrl: null,
      // Non-empty mount root stays attached to the config after unmount.
      mounted: false,
      quotaBytes: null,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    }),
  };
  const resolution = { resolveStorage: vi.fn().mockReturnValue(adapter) };
  return new StorageService(
    repo as any,
    { create: vi.fn() } as any,
    { encrypt: vi.fn(), decrypt: vi.fn() } as any,
    resolution as any,
    {} as any,
    { getStorageBytes: vi.fn().mockResolvedValue(0) } as any,
    { clearStorageBindings: vi.fn() } as any
  );
}

function makeController(opts: MakeControllerOptions = {}) {
  const runner = {
    runSync: vi.fn().mockResolvedValue({
      status: 'succeeded',
      kind: 'image',
      urls: ['https://cdn.replicate/out.png'],
    }),
    runAsync: vi.fn().mockResolvedValue({ jobId: 'job-1' }),
  };
  const permissions = {
    check: vi.fn().mockResolvedValue(ability(opts.storage ?? true)),
  };
  const storage =
    opts.storageService ??
    {
      resolveAdapterForFolderWithConfigId: vi.fn().mockResolvedValue({
        adapter: {},
        configId: opts.folderConfigId ?? null,
      }),
      assertHostedStorageHeadroom: vi.fn().mockImplementation(async () => {
        if (opts.capped) {
          throw new HttpException(
            'Hosted storage limit reached. Buy a storage add-on or upgrade your plan.',
            402
          );
        }
      }),
    };
  const orgSettings = {
    getConfigForProvider: vi.fn().mockResolvedValue(
      opts.providerStorageId === undefined
        ? null
        : { storageProviderId: opts.providerStorageId }
    ),
  };
  const controller = new ReplicateStudioController(
    runner as any,
    {} as any,
    {} as any,
    {} as any,
    permissions as any,
    {} as any,
    storage as any,
    orgSettings as any
  );
  return { controller, runner, permissions, storage, orgSettings };
}

// Every paid run that may persist a result must be storage-gated before the
// provider call. Sync STT normally returns inline text, but a prediction that
// outlives the bounded wait persists a transcript document (KAN-2579), so it
// shares the sync-image admission contract (KAN-1698/KAN-1175): the static
// storage entitlement and destination-aware hosted headroom are checked first.
describe('ReplicateStudioController — paid run storage gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('run/async declares the static hosted storage policy ahead of MEDIA', () => {
    const policies = Reflect.getMetadata(
      CHECK_POLICIES_KEY,
      ReplicateStudioController.prototype.runAsync
    );

    expect(policies).toEqual([
      [AuthorizationActions.Create, Sections.STORAGE],
      [AuthorizationActions.Create, Sections.MEDIA],
    ]);
  });

  it('run/sync stays MEDIA-only at route level (storage is checked before the provider call)', () => {
    const policies = Reflect.getMetadata(
      CHECK_POLICIES_KEY,
      ReplicateStudioController.prototype.runSync
    );

    expect(policies).toEqual([[AuthorizationActions.Create, Sections.MEDIA]]);
  });

  it('refuses an image run when the plan has no storage capability', async () => {
    const { controller, runner, permissions, storage } = makeController({
      storage: false,
    });

    await expect(
      controller.runSync(
        {
          modelId: 'black-forest-labs/flux-dev',
          input: { prompt: 'a cat' },
          operation: 'image',
        } as any,
        org,
        user
      )
    ).rejects.toBeInstanceOf(SubscriptionException);

    expect(permissions.check).toHaveBeenCalledWith(
      'org-1',
      org.createdAt,
      'USER',
      [[AuthorizationActions.Create, Sections.STORAGE]]
    );
    expect(storage.assertHostedStorageHeadroom).not.toHaveBeenCalled();
    expect(runner.runSync).not.toHaveBeenCalled();
  });

  it('refuses an over-cap platform image run before the provider call', async () => {
    const { controller, runner, storage } = makeController({ capped: true });

    await expect(
      controller.runSync(
        {
          modelId: 'black-forest-labs/flux-dev',
          input: { prompt: 'a cat' },
          operation: 'image',
        } as any,
        org,
        user
      )
    ).rejects.toMatchObject({ status: 402 });

    expect(storage.resolveAdapterForFolderWithConfigId).not.toHaveBeenCalled();
    expect(storage.assertHostedStorageHeadroom).toHaveBeenCalledWith(
      'org-1',
      null
    );
    expect(runner.runSync).not.toHaveBeenCalled();
  });

  it('admits an image run with storage headroom', async () => {
    const { controller, runner, storage } = makeController();

    const result = await controller.runSync(
      {
        modelId: 'black-forest-labs/flux-dev',
        input: { prompt: 'a cat' },
        operation: 'image',
      } as any,
      org,
      user
    );

    expect(result).toMatchObject({ status: 'succeeded', kind: 'image' });
    expect(storage.assertHostedStorageHeadroom).toHaveBeenCalledWith(
      'org-1',
      null
    );
    expect(runner.runSync).toHaveBeenCalledWith('org-1', 'user-1', {
      modelId: 'black-forest-labs/flux-dev',
      input: { prompt: 'a cat' },
      operation: 'image',
    });
  });

  it('admits an image run into an entitled BYO-bound folder', async () => {
    const { controller, runner, storage } = makeController({
      folderConfigId: 's3-1',
    });

    const result = await controller.runSync(
      {
        modelId: 'black-forest-labs/flux-dev',
        input: { prompt: 'a cat' },
        operation: 'image',
        folderId: 'byo-folder',
      } as any,
      org,
      user
    );

    expect(result).toMatchObject({ status: 'succeeded', kind: 'image' });
    expect(storage.resolveAdapterForFolderWithConfigId).toHaveBeenCalledWith(
      'byo-folder',
      'org-1',
      { forWrite: true }
    );
    expect(storage.assertHostedStorageHeadroom).toHaveBeenCalledWith(
      'org-1',
      's3-1'
    );
    expect(runner.runSync).toHaveBeenCalledWith('org-1', 'user-1', {
      modelId: 'black-forest-labs/flux-dev',
      input: { prompt: 'a cat' },
      operation: 'image',
      folderId: 'byo-folder',
    });
  });

  it('refuses an image run into an unmounted BYO folder before the paid call', async () => {
    const storageService = makeUnmountedStorageService();
    const headroom = vi.spyOn(storageService, 'assertHostedStorageHeadroom');
    const { controller, runner } = makeController({ storageService });

    await expect(
      controller.runSync(
        {
          modelId: 'black-forest-labs/flux-dev',
          input: { prompt: 'a cat' },
          operation: 'image',
          folderId: 'root-1',
        } as any,
        org,
        user
      )
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining('unmounted'),
    });

    expect(headroom).not.toHaveBeenCalled();
    expect(runner.runSync).not.toHaveBeenCalled();
  });

  it('refuses an over-cap platform async run before the provider call', async () => {
    const { controller, runner, storage, orgSettings } = makeController({
      capped: true,
      providerStorageId: null,
    });

    await expect(
      controller.runAsync(
        {
          modelId: 'black-forest-labs/flux-dev',
          input: { prompt: 'a cat' },
          operation: 'image',
        } as any,
        org,
        user
      )
    ).rejects.toMatchObject({ status: 402 });

    expect(orgSettings.getConfigForProvider).toHaveBeenCalledWith(
      'org-1',
      'replicate'
    );
    expect(storage.assertHostedStorageHeadroom).toHaveBeenCalledWith(
      'org-1',
      null
    );
    expect(runner.runAsync).not.toHaveBeenCalled();
  });

  it('admits an async run bound to an entitled BYO storage provider', async () => {
    const { controller, runner, storage } = makeController({
      providerStorageId: 's3-1',
    });

    await expect(
      controller.runAsync(
        {
          modelId: 'black-forest-labs/flux-dev',
          versionId: 'v1',
          input: { prompt: 'a cat' },
          folderId: 'folder-1',
          operation: 'video',
        } as any,
        org,
        user
      )
    ).resolves.toEqual({ jobId: 'job-1' });

    expect(storage.assertHostedStorageHeadroom).toHaveBeenCalledWith(
      'org-1',
      's3-1'
    );
    expect(runner.runAsync).toHaveBeenCalledWith('org-1', 'user-1', {
      modelId: 'black-forest-labs/flux-dev',
      input: { prompt: 'a cat' },
      folderId: 'folder-1',
      operation: 'video',
    });
  });

  it('treats the synthetic virtual-local binding as a platform destination', async () => {
    const { controller, runner, storage } = makeController({
      providerStorageId: '__virtual_local__',
    });

    await controller.runAsync(
      {
        modelId: 'black-forest-labs/flux-dev',
        input: { prompt: 'a cat' },
        operation: 'image',
      } as any,
      org,
      user
    );

    expect(storage.assertHostedStorageHeadroom).toHaveBeenCalledWith(
      'org-1',
      null
    );
    expect(runner.runAsync).toHaveBeenCalled();
  });

  it('refuses a sync STT run when the plan has no storage capability', async () => {
    const { controller, runner, permissions, storage } = makeController({
      storage: false,
    });

    await expect(
      controller.runSync(
        {
          modelId: 'openai/whisper',
          input: { audio: 'https://example.com/a.mp3' },
          operation: 'stt',
        } as any,
        org,
        user
      )
    ).rejects.toBeInstanceOf(SubscriptionException);

    expect(permissions.check).toHaveBeenCalledWith(
      'org-1',
      org.createdAt,
      'USER',
      [[AuthorizationActions.Create, Sections.STORAGE]]
    );
    expect(storage.assertHostedStorageHeadroom).not.toHaveBeenCalled();
    expect(runner.runSync).not.toHaveBeenCalled();
  });

  it('refuses an over-cap sync STT run before the provider call', async () => {
    const { controller, runner, storage } = makeController({ capped: true });

    await expect(
      controller.runSync(
        {
          modelId: 'openai/whisper',
          input: { audio: 'https://example.com/a.mp3' },
          operation: 'stt',
        } as any,
        org,
        user
      )
    ).rejects.toMatchObject({ status: 402 });

    expect(storage.assertHostedStorageHeadroom).toHaveBeenCalledWith('org-1', null);
    expect(runner.runSync).not.toHaveBeenCalled();
  });

  it('admits a sync STT run with storage headroom and returns its transcript', async () => {
    const { controller, runner, storage } = makeController();
    runner.runSync.mockResolvedValue({
      status: 'succeeded',
      kind: 'text',
      text: 'hello world',
    });

    const result = await controller.runSync(
      {
        modelId: 'openai/whisper',
        input: { audio: 'https://example.com/a.mp3' },
        operation: 'stt',
      } as any,
      org,
      user
    );

    expect(result).toEqual({ status: 'succeeded', kind: 'text', text: 'hello world' });
    expect(storage.assertHostedStorageHeadroom).toHaveBeenCalledWith('org-1', null);
    expect(runner.runSync).toHaveBeenCalledWith('org-1', 'user-1', {
      modelId: 'openai/whisper',
      input: { audio: 'https://example.com/a.mp3' },
      operation: 'stt',
    });
  });

  it('admits a sync STT run into an entitled BYO-bound folder', async () => {
    const { controller, runner, storage } = makeController({
      folderConfigId: 's3-1',
    });

    await controller.runSync(
      {
        modelId: 'openai/whisper',
        input: { audio: 'https://example.com/a.mp3' },
        operation: 'stt',
        folderId: 'byo-folder',
      } as any,
      org,
      user
    );

    expect(storage.resolveAdapterForFolderWithConfigId).toHaveBeenCalledWith(
      'byo-folder',
      'org-1',
      { forWrite: true }
    );
    expect(storage.assertHostedStorageHeadroom).toHaveBeenCalledWith('org-1', 's3-1');
    expect(runner.runSync).toHaveBeenCalledWith('org-1', 'user-1', {
      modelId: 'openai/whisper',
      input: { audio: 'https://example.com/a.mp3' },
      operation: 'stt',
      folderId: 'byo-folder',
    });
  });
});
