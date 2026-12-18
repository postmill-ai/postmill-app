import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { StorageProviderType } from '@prisma/client';
import { FilesController } from './files.controller';
import { FileService } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.service';
import { FileRepository } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.repository';
import { StorageService } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service';

const org = { id: 'org-1' } as any;

const r2Config = {
  id: 'r2-1',
  organizationId: 'org-1',
  type: StorageProviderType.CLOUDFLARE_R2,
  version: 'v1',
  name: 'BYO R2',
  credentials: null,
  region: 'auto',
  bucket: 'byo-bucket',
  endpoint: 'https://account.r2.cloudflarestorage.com',
  publicUrl: 'https://cdn.r2.example.com',
  // Non-empty mount root: unmount leaves the folder attached to the provider.
  mounted: false,
  quotaBytes: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
};

const adapter = {
  type: StorageProviderType.CLOUDFLARE_R2,
  uploadFile: vi.fn().mockResolvedValue({ originalname: 'a.png', path: 'https://cdn.r2.example.com/a.png' }),
  removeFile: vi.fn(),
};

function makeStorageService() {
  const repo = {
    findFolderWithProvider: vi.fn().mockResolvedValue({
      id: 'root-1',
      organizationId: 'org-1',
      parentId: null,
      storageProviderId: 'r2-1',
    }),
    findById: vi.fn().mockResolvedValue(r2Config),
  };
  const resolution = { resolveStorage: vi.fn().mockReturnValue(adapter) };
  return new StorageService(
    repo as any,
    { create: vi.fn() } as any,
    { encrypt: vi.fn(), decrypt: vi.fn() } as any,
    resolution as any,
    {} as any,
    {} as any,
    { clearStorageBindings: vi.fn() } as any,
  );
}

function makeController(
  storageService: StorageService,
  overrides?: {
    folder?: { id: string; organizationId: string } | null;
    stockMediaService?: Record<string, unknown>;
    resolution?: Record<string, unknown>;
  },
) {
  const model = {
    file: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn() },
    fileFolder: { findFirst: vi.fn().mockResolvedValue(overrides?.folder ?? null) },
  };
  const fileRepo = new FileRepository({ model } as any, { model } as any);
  const fileService = new FileService(fileRepo, storageService);
  return new FilesController(
    fileService,
    storageService,
    (overrides?.stockMediaService ?? {}) as any,
    (overrides?.resolution ?? {}) as any,
    {} as any,
    {} as any,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('FilesController — writes into an unmounted provider folder', () => {
  it('rejects uploadSimple into a non-empty mount root after unmount with a 400', async () => {
    const controller = makeController(makeStorageService());
    const file = { originalname: 'a.png', size: 4, buffer: Buffer.from('data') } as any;

    await expect(
      controller.uploadSimple(org, file, { folderId: 'root-1' } as any)
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining('unmounted'),
    });
    expect(adapter.uploadFile).not.toHaveBeenCalled();
  });

  it('rejects uploadServer into a non-empty mount root after unmount with a 400', async () => {
    const controller = makeController(makeStorageService());
    const file = { originalname: 'a.png', size: 4, path: '/tmp/a.png' } as any;

    await expect(
      controller.uploadServer(org, file, { folderId: 'root-1' } as any)
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining('unmounted'),
    });
    expect(adapter.uploadFile).not.toHaveBeenCalled();
  });

  it('preserves the actionable 400 for a content-pack import into an owned unmounted folder', async () => {
    const importContentPackAsset = vi.fn().mockResolvedValue({
      url: 'https://cdn.r2.example.com/licensed.jpg',
      capability: 'photos',
    });
    const controller = makeController(makeStorageService(), {
      folder: { id: 'root-1', organizationId: 'org-1' },
      stockMediaService: {
        importContentPackAsset,
        triggerDownload: vi.fn(),
      },
      resolution: {
        listManifests: vi.fn().mockReturnValue([{ providerId: 'magnific' }]),
      },
    });

    await expect(
      controller.importFromUrl(org, {
        url: 'https://preview.example/photo.jpg',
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
    expect(importContentPackAsset).toHaveBeenCalledWith(
      'org-1',
      'magnific',
      'asset-123',
      'photo',
    );
    expect(adapter.uploadFile).not.toHaveBeenCalled();
  });
});
