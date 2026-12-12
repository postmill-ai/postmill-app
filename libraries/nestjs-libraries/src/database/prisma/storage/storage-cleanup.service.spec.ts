import { describe, expect, it, vi, beforeEach } from 'vitest';
import { StorageProviderType } from '@prisma/client';
import { StorageCleanupService } from './storage-cleanup.service';
import type { StorageCleanupRepository } from './storage-cleanup.repository';
import type { StorageService } from './storage.service';

const baseSnapshot = {
  organizationId: 'org-1',
  baseStorage: true,
  type: StorageProviderType.LOCAL,
  version: 'v1',
  credentials: null,
  region: null,
  bucket: null,
  endpoint: null,
  publicUrl: null,
};

const configSnapshot = {
  organizationId: 'org-1',
  baseStorage: false,
  type: StorageProviderType.S3,
  version: 'v1',
  credentials: 'enc:{"accessKeyId":"a","secretAccessKey":"b"}',
  region: 'us-east-1',
  bucket: 'bucket',
  endpoint: null,
  publicUrl: null,
};

function makeRepository(overrides: Record<string, any> = {}) {
  return {
    findOrganizationFiles: vi.fn().mockResolvedValue([]),
    findOrganizationSubmissions: vi.fn().mockResolvedValue([]),
    createTasks: vi.fn().mockResolvedValue(0),
    findPending: vi.fn().mockResolvedValue([]),
    deleteTask: vi.fn().mockResolvedValue({}),
    markFailed: vi.fn().mockResolvedValue({}),
    ...overrides,
  } as unknown as StorageCleanupRepository;
}

function makeStorage(overrides: Record<string, any> = {}) {
  return {
    snapshotForFolder: vi.fn().mockResolvedValue(baseSnapshot),
    snapshotForConfig: vi.fn().mockResolvedValue(configSnapshot),
    snapshotForBase: vi.fn().mockReturnValue(baseSnapshot),
    removeObjectForSnapshot: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  } as unknown as StorageService;
}

describe('StorageCleanupService', () => {
  beforeEach(() => vi.clearAllMocks());

  it('removes File objects, template archives, and recorded render objects before erasure', async () => {
    const repository = makeRepository({
      findOrganizationFiles: vi
        .fn()
        .mockResolvedValue([
          { id: 'f1', path: '/uploads/a.png', folderId: 'folder-1' },
        ]),
      findOrganizationSubmissions: vi.fn().mockResolvedValue([
        {
          id: 's1',
          archivePath: '/uploads/archive.zip',
          renders: [
            {
              fileId: 'f2',
              storagePath: 'cloud/stored.mp4',
              storageProviderId: 'provider-1',
            },
          ],
        },
      ]),
    });
    const storage = makeStorage();
    const service = new StorageCleanupService(repository, storage);

    const result = await service.eraseOrganizationObjects('org-1');

    expect(result).toEqual({ removed: 3, pending: 0 });
    expect(storage.snapshotForFolder).toHaveBeenCalledWith('folder-1', 'org-1');
    expect(storage.snapshotForConfig).toHaveBeenCalledWith(
      'provider-1',
      'org-1',
    );
    expect(storage.removeObjectForSnapshot).toHaveBeenCalledWith(
      baseSnapshot,
      '/uploads/a.png',
    );
    expect(storage.removeObjectForSnapshot).toHaveBeenCalledWith(
      baseSnapshot,
      '/uploads/archive.zip',
    );
    expect(storage.removeObjectForSnapshot).toHaveBeenCalledWith(
      configSnapshot,
      'cloud/stored.mp4',
    );
    expect(repository.createTasks).not.toHaveBeenCalled();
  });

  it('queues a durable cleanup task when removal fails, but not when the object is already gone', async () => {
    const repository = makeRepository({
      findOrganizationFiles: vi.fn().mockResolvedValue([
        { id: 'f1', path: '/uploads/down.png', folderId: null },
        { id: 'f2', path: '/uploads/gone.png', folderId: null },
      ]),
    });
    const missing = Object.assign(new Error('No such file'), {
      code: 'ENOENT',
    });
    const storage = makeStorage({
      removeObjectForSnapshot: vi
        .fn()
        .mockRejectedValueOnce(new Error('bucket unavailable'))
        .mockRejectedValueOnce(missing),
    });
    const service = new StorageCleanupService(repository, storage);

    const result = await service.eraseOrganizationObjects('org-1');

    expect(result).toEqual({ removed: 1, pending: 1 });
    expect(repository.createTasks).toHaveBeenCalledWith([
      expect.objectContaining({
        organizationId: 'org-1',
        path: '/uploads/down.png',
        baseStorage: true,
        providerType: StorageProviderType.LOCAL,
        lastError: 'bucket unavailable',
      }),
    ]);
  });

  it('retries pending tasks: success and missing objects are removed, transient failures back off', async () => {
    const task = (id: string, path: string, attempts = 0) => ({
      id,
      organizationId: 'org-1',
      dedupeKey: `key-${id}`,
      path,
      baseStorage: true,
      providerType: StorageProviderType.LOCAL,
      providerVersion: 'v1',
      credentials: null,
      region: null,
      bucket: null,
      endpoint: null,
      publicUrl: null,
      attempts,
    });
    const repository = makeRepository({
      findPending: vi
        .fn()
        .mockResolvedValue([
          task('t1', 'a.png'),
          task('t2', 'b.png'),
          task('t3', 'c.png', 2),
        ]),
    });
    const missing = Object.assign(new Error('gone'), { code: 'ENOENT' });
    const storage = makeStorage({
      removeObjectForSnapshot: vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(missing)
        .mockRejectedValueOnce(new Error('still unavailable')),
    });
    const service = new StorageCleanupService(repository, storage);

    const result = await service.processPending();

    expect(result).toEqual({ removed: 2, remaining: 1 });
    expect(repository.deleteTask).toHaveBeenCalledWith('t1');
    expect(repository.deleteTask).toHaveBeenCalledWith('t2');
    expect(repository.markFailed).toHaveBeenCalledWith(
      't3',
      'still unavailable',
      expect.any(Date),
    );
  });
});
