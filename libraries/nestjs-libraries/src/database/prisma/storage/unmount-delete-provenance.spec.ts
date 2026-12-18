import { describe, it, expect, vi, beforeEach } from 'vitest';
import { StorageProviderType } from '@prisma/client';

const mocks = vi.hoisted(() => {
  const r2Adapter = {
    getFileUrl: vi.fn(),
    getUsageBytes: vi.fn(),
    readFile: vi.fn(),
    removeFile: vi.fn(),
    testConnection: vi.fn(),
    writeBuffer: vi.fn(),
  };
  const baseAdapter = {
    getFileUrl: vi.fn(),
    getUsageBytes: vi.fn(),
    readFile: vi.fn(),
    removeFile: vi.fn(),
    testConnection: vi.fn(),
    writeBuffer: vi.fn(),
  };
  return {
    r2Adapter,
    baseAdapter,
    resolveStorage: vi.fn((providerId: string) =>
      providerId === 'cloudflare_r2' ? r2Adapter : baseAdapter
    ),
  };
});

vi.mock(
  '@postmill-ai/nestjs-libraries/providers/provider-resolution.service',
  () => ({
    ProviderResolutionService: class {
      resolveStorage = mocks.resolveStorage;
    },
  })
);

import { StorageService } from './storage.service';
import { FileService } from '../file/file.service';
import { FileRepository } from '../file/file.repository';

const r2Config = {
  id: 'r2-1',
  organizationId: 'org-1',
  type: StorageProviderType.CLOUDFLARE_R2,
  version: 'v1',
  name: 'R2',
  credentials: null,
  region: 'auto',
  bucket: 'bucket',
  endpoint: 'https://example.r2.cloudflarestorage.com',
  publicUrl: null,
  mounted: true,
  quotaBytes: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
};

function makeHarness() {
  let mounted = true;
  const model = {
    file: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn().mockResolvedValue([]),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      delete: vi.fn(),
    },
    fileFolder: {},
  };
  const fileRepository = new FileRepository({ model } as any, { model } as any);
  const storageRepo = {
    findByOrg: vi.fn(async (_orgId: string) => [{ ...r2Config, mounted }]),
    findById: vi.fn(async (_orgId: string, id: string) =>
      id === r2Config.id ? { ...r2Config, mounted } : undefined
    ),
    removeEmptyMountFolders: vi.fn().mockResolvedValue(undefined),
    update: vi.fn(async (_orgId: string, _id: string, data: { mounted?: boolean }) => {
      if (typeof data.mounted === 'boolean') mounted = data.mounted;
      return { ...r2Config, mounted };
    }),
    countFilesByProvider: vi.fn().mockResolvedValue(1),
    findFolderWithProvider: vi.fn().mockResolvedValue({
      id: 'root-1',
      organizationId: 'org-1',
      parentId: null,
      storageProviderId: 'r2-1',
    }),
  };
  const storageService = new StorageService(
    storageRepo as any,
    { create: vi.fn() } as any,
    { encrypt: (s: string) => s, decrypt: (s: string) => s } as any,
    { resolveStorage: mocks.resolveStorage } as any,
    {} as any,
    { getStorageBytes: vi.fn().mockResolvedValue(0) } as any,
    { clearStorageBindings: vi.fn().mockResolvedValue({ count: 0 }) } as any
  );
  const fileService = new FileService(fileRepository, storageService);
  return { fileService, storageService, model, storageRepo, isMounted: () => mounted };
}

describe('KAN-1245 — unmounting a non-empty cloud provider keeps delete provenance', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('routes permanent deletion through the unmounted provider after unmount', async () => {
    const { fileService, storageService, model, storageRepo, isMounted } = makeHarness();
    model.file.findUnique.mockResolvedValue({
      id: 'file-1',
      organizationId: 'org-1',
      folderId: 'root-1',
      path: 'https://cdn.example.com/org-1/a.png',
      thumbnail: null,
      storageProviderId: 'r2-1',
      metadata: null,
      deletedAt: new Date('2026-01-01'),
    });
    model.file.delete.mockResolvedValue({ id: 'file-1' });

    await storageService.unmount('r2-1', 'org-1');
    expect(isMounted()).toBe(false);

    // The non-empty mount root stays attached, but even with no folder the
    // File row's provenance still resolves to R2.
    const resolved = await storageService.resolveAdapterForFile(
      { folderId: null, storageProviderId: 'r2-1' },
      'org-1'
    );
    expect(resolved.configId).toBe('r2-1');
    expect(resolved.adapter).toBe(mocks.r2Adapter);

    await expect(fileService.deleteFile('org-1', 'file-1')).resolves.toEqual({ id: 'file-1' });

    expect(mocks.r2Adapter.removeFile).toHaveBeenCalledWith('https://cdn.example.com/org-1/a.png');
    expect(mocks.baseAdapter.removeFile).not.toHaveBeenCalled();
    expect(model.file.delete).toHaveBeenCalledWith({
      where: { id: 'file-1', organizationId: 'org-1' },
    });
    expect(storageRepo.removeEmptyMountFolders).toHaveBeenCalledWith('org-1', 'r2-1');
  });

  it('keeps the File row when the unmounted provider removal fails', async () => {
    const { fileService, storageService, model } = makeHarness();
    model.file.findUnique.mockResolvedValue({
      id: 'file-1',
      organizationId: 'org-1',
      folderId: 'root-1',
      path: 'https://cdn.example.com/org-1/a.png',
      thumbnail: null,
      storageProviderId: 'r2-1',
      metadata: null,
      deletedAt: new Date('2026-01-01'),
    });
    mocks.r2Adapter.removeFile.mockRejectedValueOnce(new Error('R2 outage'));

    await storageService.unmount('r2-1', 'org-1');

    await expect(fileService.deleteFile('org-1', 'file-1')).rejects.toMatchObject({
      status: 502,
    });
    expect(model.file.delete).not.toHaveBeenCalled();
  });

  it('refuses to delete the provider while the file still references it', async () => {
    const { storageService } = makeHarness();
    await storageService.unmount('r2-1', 'org-1');

    await expect(storageService.deleteConfig('r2-1', 'org-1')).rejects.toMatchObject({
      status: 400,
    });
  });
});
