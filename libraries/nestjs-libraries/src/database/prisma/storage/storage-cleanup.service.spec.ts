import { describe, expect, it, vi, beforeEach } from 'vitest';
import { Logger } from '@nestjs/common';
import { StorageProviderType } from '@prisma/client';
import { StorageCleanupService } from './storage-cleanup.service';
import type { StorageCleanupRepository } from './storage-cleanup.repository';
import type { StorageService } from './storage.service';
import type { FileRepository } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.repository';
import { FileRepository as FileRepositoryImpl } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.repository';
import { storedFileStorageIdentityKeys } from '@postmill-ai/nestjs-libraries/database/prisma/file/storage-object-path';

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

const task = (
  id: string,
  path: string,
  attempts = 0,
  overrides: Record<string, unknown> = {}
) => ({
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
  ...overrides,
});

function makeRepository(overrides: Record<string, any> = {}) {
  return {
    findOrganizationFiles: vi.fn().mockResolvedValue([]),
    findOrganizationSubmissions: vi.fn().mockResolvedValue([]),
    createTasks: vi.fn().mockResolvedValue(0),
    findPending: vi.fn().mockResolvedValue([]),
    findOrganizationTasks: vi.fn().mockResolvedValue([]),
    countAll: vi.fn().mockResolvedValue(0),
    deleteTask: vi.fn().mockResolvedValue(1),
    markFailed: vi.fn().mockResolvedValue(1),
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

function makeFileRepository(overrides: Record<string, any> = {}) {
  return {
    findStorageReference: vi.fn().mockResolvedValue(null),
    ...overrides,
  } as unknown as FileRepository & {
    findStorageReference: ReturnType<typeof vi.fn>;
  };
}

describe('StorageCleanupService', () => {
  beforeEach(() => vi.clearAllMocks());

  const makeService = (
    repository: StorageCleanupRepository,
    storage: StorageService,
    fileRepository = makeFileRepository(),
  ) => new StorageCleanupService(repository, storage, fileRepository);

  it('queues File objects, template archives, and recorded render objects inside the teardown transaction', async () => {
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
      createTasks: vi.fn().mockResolvedValue(3),
    });
    const storage = makeStorage();
    const service = makeService(repository, storage);
    const tx = { marker: 'transaction' } as any;

    const result = await service.queueOrganizationObjects(tx, 'org-1');

    expect(result).toEqual({ queued: 3, unreachable: [] });
    expect(storage.snapshotForBase).toHaveBeenCalledWith('org-1');
    expect(storage.snapshotForFolder).not.toHaveBeenCalled();
    expect(storage.snapshotForConfig).toHaveBeenCalledWith(
      'provider-1',
      'org-1',
    );
    expect(repository.findOrganizationFiles).toHaveBeenCalledWith('org-1', tx);
    expect(repository.findOrganizationSubmissions).toHaveBeenCalledWith(
      'org-1',
      tx,
    );
    expect(repository.createTasks).toHaveBeenCalledWith(
      [
        expect.objectContaining({ path: '/uploads/a.png', baseStorage: true }),
        expect.objectContaining({ path: '/uploads/archive.zip', baseStorage: true }),
        expect.objectContaining({
          path: 'cloud/stored.mp4',
          baseStorage: false,
          providerType: StorageProviderType.S3,
          bucket: 'bucket',
        }),
      ],
      tx,
    );
    // Queueing never touches the objects; that happens after commit.
    expect(storage.removeObjectForSnapshot).not.toHaveBeenCalled();
  });

  it('queues each File row path, thumbnail, and generated poster on its provenance adapter', async () => {
    const repository = makeRepository({
      findOrganizationFiles: vi.fn().mockResolvedValue([
        {
          id: 'f1',
          path: 's3/org-1/video.mp4',
          thumbnail: 's3/org-1/video-thumb.jpg',
          metadata: { generatedPosterUrl: 's3/org-1/video-poster.jpg' },
          storageProviderId: 'provider-1',
          folderId: 'folder-1',
        },
      ]),
      createTasks: vi.fn(async (tasks: unknown[]) => tasks.length),
    });
    const storage = makeStorage();
    const service = makeService(repository, storage);

    const result = await service.queueOrganizationObjects({} as any, 'org-1');

    expect(result).toEqual({ queued: 3, unreachable: [] });
    expect(storage.snapshotForConfig).toHaveBeenCalledWith('provider-1', 'org-1');
    expect(storage.snapshotForFolder).not.toHaveBeenCalled();
    expect(repository.createTasks).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          path: 's3/org-1/video.mp4',
          baseStorage: false,
          providerType: StorageProviderType.S3,
        }),
        expect.objectContaining({
          path: 's3/org-1/video-thumb.jpg',
          baseStorage: false,
          providerType: StorageProviderType.S3,
        }),
        expect.objectContaining({
          path: 's3/org-1/video-poster.jpg',
          baseStorage: false,
          providerType: StorageProviderType.S3,
        }),
      ],
      expect.anything(),
    );
  });

  it('queues moved thumbnails and posters on the provider that holds them', async () => {
    const repository = makeRepository({
      findOrganizationFiles: vi.fn().mockResolvedValue([
        {
          id: 'f1',
          path: 'https://byo.example.com/org-1/video.mp4',
          thumbnail: '/uploads/org-1/thumb.jpg',
          metadata: { generatedPosterUrl: '/uploads/org-1/poster.jpg' },
          storageProviderId: 'provider-1',
          folderId: null,
        },
      ]),
      createTasks: vi.fn(async (tasks: unknown[]) => tasks.length),
    });
    const storage = makeStorage({
      resolveStorageConfigIdsForPaths: vi.fn().mockResolvedValue(
        new Map<string, string | null>([
          ['/uploads/org-1/thumb.jpg', null],
          ['/uploads/org-1/poster.jpg', null],
        ])
      ),
    });
    const service = makeService(repository, storage);

    const result = await service.queueOrganizationObjects({} as any, 'org-1');

    expect(result).toEqual({ queued: 3, unreachable: [] });
    expect(storage.resolveStorageConfigIdsForPaths).toHaveBeenCalledWith(
      'org-1',
      ['/uploads/org-1/thumb.jpg', '/uploads/org-1/poster.jpg']
    );
    expect(repository.createTasks).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          path: 'https://byo.example.com/org-1/video.mp4',
          baseStorage: false,
          providerType: StorageProviderType.S3,
        }),
        expect.objectContaining({
          path: '/uploads/org-1/thumb.jpg',
          baseStorage: true,
          providerType: StorageProviderType.LOCAL,
        }),
        expect.objectContaining({
          path: '/uploads/org-1/poster.jpg',
          baseStorage: true,
          providerType: StorageProviderType.LOCAL,
        }),
      ],
      expect.anything()
    );
  });

  it('queues moved-to-platform thumbnails and posters on the source BYO provider during erasure', async () => {
    const repository = makeRepository({
      findOrganizationFiles: vi.fn().mockResolvedValue([
        {
          id: 'f1',
          path: '/uploads/org-1/video.mp4',
          thumbnail: 'https://byo.example.com/thumb.jpg',
          metadata: { generatedPosterUrl: 'https://byo.example.com/poster.jpg' },
          storageProviderId: null,
          folderId: null,
        },
      ]),
      createTasks: vi.fn(async (tasks: unknown[]) => tasks.length),
    });
    const storage = makeStorage({
      resolveStorageConfigIdsForPaths: vi.fn().mockResolvedValue(
        new Map<string, string | null>([
          ['https://byo.example.com/thumb.jpg', 'provider-1'],
          ['https://byo.example.com/poster.jpg', 'provider-1'],
        ])
      ),
    });
    const service = makeService(repository, storage);

    const result = await service.queueOrganizationObjects({} as any, 'org-1');

    expect(result).toEqual({ queued: 3, unreachable: [] });
    expect(repository.createTasks).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          path: '/uploads/org-1/video.mp4',
          baseStorage: true,
          providerType: StorageProviderType.LOCAL,
        }),
        expect.objectContaining({
          path: 'https://byo.example.com/thumb.jpg',
          baseStorage: false,
          providerType: StorageProviderType.S3,
        }),
        expect.objectContaining({
          path: 'https://byo.example.com/poster.jpg',
          baseStorage: false,
          providerType: StorageProviderType.S3,
        }),
      ],
      expect.anything()
    );
  });

  it('skips secondary objects when owner resolution fails instead of queueing them on the wrong provider', async () => {
    const repository = makeRepository({
      findOrganizationFiles: vi.fn().mockResolvedValue([
        {
          id: 'f1',
          path: '/uploads/org-1/video.mp4',
          thumbnail: '/uploads/org-1/thumb.jpg',
          metadata: { generatedPosterUrl: '/uploads/org-1/poster.jpg' },
          storageProviderId: 'provider-1',
          folderId: null,
        },
      ]),
      createTasks: vi.fn(async (tasks: unknown[]) => tasks.length),
    });
    const storage = makeStorage({
      resolveStorageConfigIdsForPaths: vi
        .fn()
        .mockRejectedValue(new Error('config lookup failed')),
    });
    const service = makeService(repository, storage);

    const result = await service.queueOrganizationObjects({} as any, 'org-1');

    expect(result).toEqual({
      queued: 1,
      unreachable: ['/uploads/org-1/thumb.jpg', '/uploads/org-1/poster.jpg'],
    });
    expect(repository.createTasks).toHaveBeenCalledWith(
      [expect.objectContaining({ path: '/uploads/org-1/video.mp4' })],
      expect.anything()
    );
  });

  it('does not abort erasure when an adapter snapshot is unreachable', async () => {
    const repository = makeRepository({
      findOrganizationFiles: vi.fn().mockResolvedValue([
        { id: 'f1', path: '/uploads/ok.png', folderId: null },
      ]),
      findOrganizationSubmissions: vi.fn().mockResolvedValue([
        {
          id: 's1',
          archivePath: null,
          renders: [
            {
              fileId: 'f2',
              storagePath: 'cloud/stale.mp4',
              storageProviderId: 'deleted-provider',
            },
          ],
        },
      ]),
      createTasks: vi.fn().mockResolvedValue(1),
    });
    const storage = makeStorage({
      snapshotForConfig: vi
        .fn()
        .mockRejectedValue(new Error('Storage config not found')),
    });
    const service = makeService(repository, storage);

    const result = await service.queueOrganizationObjects({} as any, 'org-1');

    expect(result).toEqual({
      queued: 1,
      unreachable: ['cloud/stale.mp4'],
    });
    expect(repository.createTasks).toHaveBeenCalledWith(
      [expect.objectContaining({ path: '/uploads/ok.png' })],
      expect.anything(),
    );
  });

  it('resolves each file storage provider adapter once, not once per file', async () => {
    const repository = makeRepository({
      findOrganizationFiles: vi.fn().mockResolvedValue([
        { id: 'f1', path: 'a/1.png', storageProviderId: 'provider-a' },
        { id: 'f2', path: 'a/2.png', storageProviderId: 'provider-a' },
        { id: 'f3', path: 'root/3.png', storageProviderId: null },
        { id: 'f4', path: 'root/4.png', storageProviderId: null },
        { id: 'f5', path: 'b/5.png', storageProviderId: 'provider-b' },
        { id: 'f6', path: 'b/6.png', storageProviderId: 'provider-b' },
      ]),
      createTasks: vi.fn().mockResolvedValue(4),
    });
    const storage = makeStorage({
      snapshotForConfig: vi.fn(async (providerId: string) => {
        if (providerId === 'provider-b') {
          throw new Error('Storage config not found');
        }
        return configSnapshot;
      }),
    });
    const service = makeService(repository, storage);

    const result = await service.queueOrganizationObjects({} as any, 'org-1');

    expect(storage.snapshotForConfig).toHaveBeenCalledTimes(2);
    expect(storage.snapshotForBase).toHaveBeenCalledTimes(1);
    expect(storage.snapshotForFolder).not.toHaveBeenCalled();
    expect(result).toEqual({
      queued: 4,
      unreachable: ['b/5.png', 'b/6.png'],
    });
    expect(repository.createTasks).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ path: 'a/1.png' }),
        expect.objectContaining({ path: 'a/2.png' }),
        expect.objectContaining({ path: 'root/3.png' }),
        expect.objectContaining({ path: 'root/4.png' }),
      ]),
      expect.anything(),
    );
  });

  it('removes queued organization tasks after commit and deletes each task', async () => {
    const repository = makeRepository({
      findOrganizationTasks: vi
        .fn()
        .mockResolvedValue([task('t1', 'a.png'), task('t2', 'b.png')]),
    });
    const storage = makeStorage();
    const service = makeService(repository, storage);

    const result = await service.processOrganizationTasks('org-1');

    expect(result).toEqual({ removed: 2, pending: 0 });
    expect(storage.removeObjectForSnapshot).toHaveBeenCalledTimes(2);
    expect(repository.deleteTask).toHaveBeenCalledWith('t1');
    expect(repository.deleteTask).toHaveBeenCalledWith('t2');
  });

  it('keeps a durable task when removal fails, but drops it when the object is already gone', async () => {
    const repository = makeRepository({
      findOrganizationTasks: vi
        .fn()
        .mockResolvedValue([
          task('t1', 'down.png'),
          task('t2', 'gone.png'),
          task('t3', 'locked.png'),
        ]),
    });
    const missing = Object.assign(new Error('No such file'), {
      code: 'ENOENT',
    });
    const storage = makeStorage({
      removeObjectForSnapshot: vi
        .fn()
        .mockRejectedValueOnce(new Error('bucket unavailable'))
        .mockRejectedValueOnce(missing)
        .mockRejectedValueOnce(new Error('Access Denied')),
    });
    const service = makeService(repository, storage);

    const result = await service.processOrganizationTasks('org-1');

    expect(result).toEqual({ removed: 1, pending: 2 });
    expect(repository.deleteTask).toHaveBeenCalledWith('t2');
    expect(repository.deleteTask).not.toHaveBeenCalledWith('t1');
    expect(repository.markFailed).toHaveBeenCalledWith(
      't1',
      'bucket unavailable',
      expect.any(Date),
    );
    expect(repository.markFailed).toHaveBeenCalledWith(
      't3',
      'Access Denied',
      expect.any(Date),
    );
  });

  it('retries pending tasks: success and missing objects are removed, transient failures back off', async () => {
    const repository = makeRepository({
      findPending: vi
        .fn()
        .mockResolvedValueOnce([
          task('t1', 'a.png'),
          task('t2', 'b.png'),
          task('t3', 'c.png', 2),
        ])
        .mockResolvedValueOnce([]),
      countAll: vi.fn().mockResolvedValue(1),
    });
    const missing = Object.assign(new Error('gone'), { code: 'ENOENT' });
    const storage = makeStorage({
      removeObjectForSnapshot: vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(missing)
        .mockRejectedValueOnce(new Error('still unavailable')),
    });
    const service = makeService(repository, storage);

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

  it('does not treat a 404 "Bucket not found" as an already-absent object', async () => {
    const repository = makeRepository({
      findPending: vi
        .fn()
        .mockResolvedValueOnce([task('t1', 'stuck.png')])
        .mockResolvedValueOnce([]),
      countAll: vi.fn().mockResolvedValue(1),
    });
    const bucketMissing = Object.assign(new Error('Bucket not found'), {
      statusCode: 404,
    });
    const storage = makeStorage({
      removeObjectForSnapshot: vi.fn().mockRejectedValue(bucketMissing),
    });
    const service = makeService(repository, storage);

    const result = await service.processPending();

    expect(result).toEqual({ removed: 0, remaining: 1 });
    expect(repository.deleteTask).not.toHaveBeenCalled();
    expect(repository.markFailed).toHaveBeenCalledWith(
      't1',
      'Bucket not found',
      expect.any(Date),
    );
  });

  it('drains more than one batch so new work is not starved by a full batch of failures', async () => {
    const failing = Array.from({ length: 50 }, (_, i) =>
      task(`old-${i}`, `old-${i}.png`, 3)
    );
    const fresh = task('fresh', 'fresh.png', 0);
    const repository = makeRepository({
      findPending: vi
        .fn()
        .mockResolvedValueOnce(failing)
        .mockResolvedValueOnce([fresh])
        .mockResolvedValueOnce([]),
      countAll: vi.fn().mockResolvedValue(50),
    });
    const storage = makeStorage({
      removeObjectForSnapshot: vi.fn(async (_snapshot, path: string) => {
        if (path !== 'fresh.png') throw new Error('provider outage');
      }),
    });
    const service = makeService(repository, storage);

    const result = await service.processPending();

    expect(storage.removeObjectForSnapshot).toHaveBeenCalledWith(
      expect.anything(),
      'fresh.png',
    );
    expect(repository.deleteTask).toHaveBeenCalledWith('fresh');
    expect(result).toEqual({ removed: 1, remaining: 50 });
  });

  it('completes without deleting bytes when another organization still references the object', async () => {
    const repository = makeRepository({
      findOrganizationTasks: vi
        .fn()
        .mockResolvedValue([task('t1', '/uploads/org-b/shared.png')]),
    });
    const storage = makeStorage();
    const fileRepository = makeFileRepository({
      findStorageReference: vi
        .fn()
        .mockResolvedValue({ id: 'org-b-file', matched: true }),
    });
    const service = makeService(repository, storage, fileRepository);

    const result = await service.processOrganizationTasks('org-1');

    expect(result).toEqual({ removed: 1, pending: 0 });
    expect(storage.removeObjectForSnapshot).not.toHaveBeenCalled();
    expect(repository.deleteTask).toHaveBeenCalledWith('t1');
    expect(fileRepository.findStorageReference).toHaveBeenCalledWith({
      identityKeys: expect.arrayContaining([
        'path:/uploads/org-b/shared.png',
        'unresolved',
      ]),
      rawPaths: expect.arrayContaining(['/uploads/org-b/shared.png']),
    });
    const calledKeys =
      fileRepository.findStorageReference.mock.calls[0][0].identityKeys;
    expect(calledKeys).not.toEqual(
      expect.arrayContaining(['key:shared.png'])
    );
    expect(
      calledKeys.some((key: string) => key.startsWith('flat:'))
    ).toBe(false);
  });

  it('logs a canonical path without signed URL credentials when a confirmed reference skips deletion', async () => {
    const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const signedPath =
      'https://bucket.s3.amazonaws.com/org-1/a.png?X-Amz-Signature=verifier-secret#frag';
    const repository = makeRepository({
      findOrganizationTasks: vi
        .fn()
        .mockResolvedValue([task('t1', signedPath)]),
    });
    const storage = makeStorage();
    const fileRepository = makeFileRepository({
      findStorageReference: vi.fn().mockResolvedValue({ id: 'org-b-file', matched: true }),
    });
    const service = makeService(repository, storage, fileRepository);

    const result = await service.processOrganizationTasks('org-1');

    expect(result).toEqual({ removed: 1, pending: 0 });
    expect(storage.removeObjectForSnapshot).not.toHaveBeenCalled();
    expect(repository.deleteTask).toHaveBeenCalledWith('t1');
    const logged = log.mock.calls.map((call) => String(call[0])).join('\n');
    expect(logged).toContain('t1');
    expect(logged).toContain('https://bucket.s3.amazonaws.com/org-1/a.png');
    expect(logged).not.toContain('verifier-secret');
    expect(logged).not.toContain('X-Amz-Signature');
    expect(logged).not.toContain('#frag');
    log.mockRestore();
  });

  it('keeps the task queued without deleting bytes when the shared-reference lookup fails', async () => {
    const repository = makeRepository({
      findOrganizationTasks: vi.fn().mockResolvedValue([task('t1', 'shared.png')]),
    });
    const storage = makeStorage();
    const fileRepository = makeFileRepository({
      findStorageReference: vi.fn().mockRejectedValue(new Error('lookup down')),
    });
    const service = makeService(repository, storage, fileRepository);

    const result = await service.processOrganizationTasks('org-1');

    expect(result).toEqual({ removed: 0, pending: 1 });
    expect(storage.removeObjectForSnapshot).not.toHaveBeenCalled();
    expect(repository.deleteTask).not.toHaveBeenCalled();
    expect(repository.markFailed).toHaveBeenCalledWith(
      't1',
      'lookup down',
      expect.any(Date),
    );
  });

  it.each([
    ['stale-identity', 'stale-identity'],
    ['unresolved-identity', 'unresolved-identity'],
  ] as const)(
    'keeps the task queued without deleting bytes when the lookup only trips the %s guard',
    async (_label, guard) => {
      const repository = makeRepository({
        findOrganizationTasks: vi
          .fn()
          .mockResolvedValue([task('t1', '/uploads/org-b/shared.png')]),
      });
      const storage = makeStorage();
      const fileRepository = makeFileRepository({
        findStorageReference: vi.fn().mockResolvedValue({
          id: 'guard-row',
          matched: false,
          guard,
        }),
      });
      const service = makeService(repository, storage, fileRepository);

      const result = await service.processOrganizationTasks('org-1');

      expect(result).toEqual({ removed: 0, pending: 1 });
      expect(storage.removeObjectForSnapshot).not.toHaveBeenCalled();
      expect(repository.deleteTask).not.toHaveBeenCalled();
      expect(repository.markFailed).toHaveBeenCalledWith(
        't1',
        expect.stringContaining(guard),
        expect.any(Date),
      );
    }
  );

  it('keeps processing the batch when a task row is already deleted by another worker', async () => {
    const repository = makeRepository({
      findOrganizationTasks: vi
        .fn()
        .mockResolvedValue([
          task('t1', 'contended.png'),
          task('t2', 'next.png'),
        ]),
      deleteTask: vi.fn().mockResolvedValueOnce(0).mockResolvedValueOnce(1),
    });
    const storage = makeStorage();
    const service = makeService(repository, storage);

    const result = await service.processOrganizationTasks('org-1');

    expect(result).toEqual({ removed: 2, pending: 0 });
    expect(storage.removeObjectForSnapshot).toHaveBeenCalledTimes(2);
    expect(repository.deleteTask).toHaveBeenCalledWith('t1');
    expect(repository.deleteTask).toHaveBeenCalledWith('t2');
    expect(repository.markFailed).not.toHaveBeenCalled();
  });

  it('treats a failure update that finds no row as already processed and continues the batch', async () => {
    const repository = makeRepository({
      findOrganizationTasks: vi
        .fn()
        .mockResolvedValue([
          task('t1', 'contended.png'),
          task('t2', 'next.png'),
        ]),
      markFailed: vi.fn().mockResolvedValueOnce(0),
    });
    const storage = makeStorage({
      removeObjectForSnapshot: vi
        .fn()
        .mockRejectedValueOnce(new Error('bucket unavailable'))
        .mockResolvedValueOnce(undefined),
    });
    const service = makeService(repository, storage);

    const result = await service.processOrganizationTasks('org-1');

    expect(result).toEqual({ removed: 2, pending: 0 });
    expect(repository.markFailed).toHaveBeenCalledTimes(1);
    expect(repository.markFailed).toHaveBeenCalledWith(
      't1',
      'bucket unavailable',
      expect.any(Date),
    );
    expect(repository.deleteTask).toHaveBeenCalledWith('t2');
    expect(repository.deleteTask).not.toHaveBeenCalledWith('t1');
  });

  it('caps retry backoff past the daily sweep interval', async () => {
    const repository = makeRepository({
      findPending: vi
        .fn()
        .mockResolvedValueOnce([task('t1', 'stuck.png', 20)])
        .mockResolvedValueOnce([]),
      countAll: vi.fn().mockResolvedValue(1),
    });
    const storage = makeStorage({
      removeObjectForSnapshot: vi.fn().mockRejectedValue(new Error('still down')),
    });
    const service = makeService(repository, storage);

    await service.processPending();

    const [, , nextAttemptAt] = vi.mocked(repository.markFailed).mock.calls[0];
    const delaySeconds =
      (nextAttemptAt as Date).getTime() - Date.now();
    expect(delaySeconds).toBeGreaterThan(24 * 60 * 60 * 1000);
  });

  it('logs canonical paths and redacts signed URLs when adapter resolution fails', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const signedUrl =
      'https://cdn.example.com/org-1/a.png?X-Amz-Signature=sekret&token=t0k#frag';
    const repository = makeRepository({
      findOrganizationFiles: vi.fn().mockResolvedValue([
        { id: 'f1', path: signedUrl, storageProviderId: 'gone', folderId: null },
      ]),
    });
    const storage = makeStorage({
      snapshotForConfig: vi.fn().mockRejectedValue(
        new Error(
          'snapshot failed for https://bucket.s3.amazonaws.com/key?X-Amz-Signature=errsecret'
        )
      ),
    });
    const service = makeService(repository, storage);

    const result = await service.queueOrganizationObjects({} as any, 'org-1');

    expect(result).toEqual({ queued: 0, unreachable: [signedUrl] });
    const logged = warn.mock.calls.map((call) => String(call[0])).join('\n');
    expect(logged).toContain('file=f1');
    expect(logged).toContain('https://cdn.example.com/org-1/a.png');
    expect(logged).toContain('https://bucket.s3.amazonaws.com');
    expect(logged).not.toContain('sekret');
    expect(logged).not.toContain('t0k');
    expect(logged).not.toContain('errsecret');
    expect(logged).not.toContain('X-Amz-Signature');
    warn.mockRestore();
  });

  it('logs canonical task paths and redacts signed URLs on cleanup failure', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const signedPath =
      'https://bucket.s3.amazonaws.com/org-1/a.png?X-Amz-Signature=sekret#frag';
    const repository = makeRepository({
      findOrganizationTasks: vi
        .fn()
        .mockResolvedValue([task('t1', signedPath)]),
    });
    const storage = makeStorage({
      removeObjectForSnapshot: vi.fn().mockRejectedValue(
        new Error('denied for https://cdn.example.com/x?token=errsecret')
      ),
    });
    const service = makeService(repository, storage);

    const result = await service.processOrganizationTasks('org-1');

    expect(result).toEqual({ removed: 0, pending: 1 });
    const logged = warn.mock.calls.map((call) => String(call[0])).join('\n');
    expect(logged).toContain('t1');
    expect(logged).toContain('https://bucket.s3.amazonaws.com/org-1/a.png');
    expect(logged).toContain('https://cdn.example.com');
    expect(logged).not.toContain('sekret');
    expect(logged).not.toContain('errsecret');
    expect(logged).not.toContain('X-Amz-Signature');
    const failedError = vi.mocked(repository.markFailed).mock.calls[0][1];
    expect(failedError).not.toContain('errsecret');
    expect(failedError).not.toContain('X-Amz-Signature');
    warn.mockRestore();
  });
  it.each([
    [
      'another organization',
      'org-2',
      '/uploads/org-1/shared.png',
      '/uploads/org-2/shared.png',
    ],
    [
      'another directory in the same organization',
      'org-1',
      '/uploads/org-1/dir-a/shared.png',
      '/uploads/org-1/dir-b/shared.png',
    ],
  ])(
    'organization erasure deletes the queued object when a row in %s only shares the basename',
    async (_label, otherOrg, taskPath, otherPath) => {
      const row = {
        id: 'foreign-row',
        organizationId: otherOrg,
        path: otherPath,
        thumbnail: null,
        metadata: null,
      };
      const rowKeys = storedFileStorageIdentityKeys(
        row.organizationId,
        row.path,
        row.thumbnail,
        row.metadata
      );
      const model = {
        file: {
          findFirst: vi.fn(async (args: any) => {
            const where = args?.where ?? {};
            if (where.NOT) return null;
            if (where.storageIdentityKeys?.has === 'unresolved') return null;
            if (!where.OR) return null;
            const keys = new Set<string>();
            const rawPaths = new Set<string>();
            for (const clause of where.OR as any[]) {
              for (const key of clause?.storageIdentityKeys?.hasSome ?? []) {
                keys.add(key);
              }
              for (const value of clause?.path?.in ?? []) rawPaths.add(value);
              for (const value of clause?.thumbnail?.in ?? []) rawPaths.add(value);
            }
            if (rawPaths.has(row.path)) return { id: row.id };
            if (rowKeys.some((key) => keys.has(key))) return { id: row.id };
            return null;
          }),
        },
      };
      const realFileRepository = new FileRepositoryImpl(
        { model } as any,
        { model } as any
      );
      const repository = makeRepository({
        findOrganizationTasks: vi.fn().mockResolvedValue([task('t1', taskPath)]),
      });
      const storage = makeStorage();
      const service = makeService(repository, storage, realFileRepository);

      const result = await service.processOrganizationTasks('org-1');

      expect(result).toEqual({ removed: 1, pending: 0 });
      expect(storage.removeObjectForSnapshot).toHaveBeenCalledWith(
        expect.anything(),
        taskPath
      );
      expect(repository.deleteTask).toHaveBeenCalledWith('t1');
    }
  );

  it.each([
    [
      'bucket-b',
      'https://acct.r2.cloudflarestorage.com/bucket-b/shared.png',
      'org-2',
      'cfg-b',
      'bucket-b',
    ],
    [
      'bucket-a',
      'https://acct.r2.cloudflarestorage.com/bucket-a/dir/shared.png',
      'org-2',
      'cfg-a',
      'bucket-a',
    ],
  ])(
    'organization erasure scopes flat-key references to the concrete bucket (%s)',
    async (_label, otherPath, otherOrg, otherProviderId, otherBucket) => {
      const endpoint = 'https://acct.r2.cloudflarestorage.com';
      const taskPath = `${endpoint}/bucket-a/shared.png`;
      const row = {
        id: 'foreign-row',
        organizationId: otherOrg,
        path: otherPath,
        thumbnail: null,
        metadata: null,
      };
      const rowKeys = storedFileStorageIdentityKeys(
        row.organizationId,
        row.path,
        row.thumbnail,
        row.metadata,
        {
          storageProviderId: otherProviderId,
          storageConfig: {
            type: StorageProviderType.S3,
            bucket: otherBucket,
            endpoint,
          },
        }
      );
      const model = {
        file: {
          findFirst: vi.fn(async (args: any) => {
            const where = args?.where ?? {};
            if (where.NOT) return null;
            if (where.storageIdentityKeys?.has === 'unresolved') return null;
            if (!where.OR) return null;
            const keys = new Set<string>();
            const rawPaths = new Set<string>();
            for (const clause of where.OR as any[]) {
              for (const key of clause?.storageIdentityKeys?.hasSome ?? []) {
                keys.add(key);
              }
              for (const value of clause?.path?.in ?? []) rawPaths.add(value);
              for (const value of clause?.thumbnail?.in ?? []) rawPaths.add(value);
            }
            if (rawPaths.has(row.path)) return { id: row.id };
            if (rowKeys.some((key) => keys.has(key))) return { id: row.id };
            return null;
          }),
        },
      };
      const realFileRepository = new FileRepositoryImpl(
        { model } as any,
        { model } as any
      );
      const repository = makeRepository({
        findOrganizationTasks: vi.fn().mockResolvedValue([
          task('t1', taskPath, 0, {
            baseStorage: false,
            providerType: StorageProviderType.S3,
            bucket: 'bucket-a',
            endpoint,
          }),
        ]),
      });
      const storage = makeStorage();
      const service = makeService(repository, storage, realFileRepository);

      const result = await service.processOrganizationTasks('org-1');

      expect(result).toEqual({ removed: 1, pending: 0 });
      if (otherBucket === 'bucket-a') {
        // Same concrete bucket + directory alias still protects the shared object.
        expect(storage.removeObjectForSnapshot).not.toHaveBeenCalled();
        expect(repository.deleteTask).toHaveBeenCalledWith('t1');
      } else {
        // Another bucket on the same endpoint origin must not alias or strand bytes.
        expect(storage.removeObjectForSnapshot).toHaveBeenCalledWith(
          expect.anything(),
          taskPath
        );
        expect(repository.deleteTask).toHaveBeenCalledWith('t1');
      }
    }
  );
});
