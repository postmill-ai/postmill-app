import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Readable } from 'stream';
import { BadRequestException, HttpException, Logger } from '@nestjs/common';

const mockSafeFetch = vi.fn();
vi.mock('@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch', () => ({
  safeFetch: (...args: unknown[]) => mockSafeFetch(...args),
}));

import { FileService, storagePathVariants } from './file.service';
import {
  STORAGE_IDENTITY_KEYS_SCHEMA_KEY,
  generatedPosterUrlFromMetadata,
  originalTiffPathFromMetadata,
  storedFileStorageIdentityKeys,
} from './storage-object-path';
import { CappedStreamError } from '@postmill-ai/nestjs-libraries/utils/capped-stream';
import { FileRepository } from './file.repository';
import { buildPostmillFile, buildPostmillManifest } from '@postmill-ai/nestjs-libraries/media/designer-doc/postmill-file';
import { DESIGNER_DOC_VERSION } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.limits';
import { DESIGN_IMPORT_MAX_BYTES } from '@postmill-ai/nestjs-libraries/upload/design-import.validation';
import { strToU8, zipSync } from 'fflate';

function makeModel() {
  return {
    file: {
      create: vi.fn(),
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      updateManyAndReturn: vi.fn(),
      delete: vi.fn(),
      deleteMany: vi.fn(),
      count: vi.fn(),
      aggregate: vi.fn(),
    },
    design: {
      count: vi.fn(),
    },
    fileFolder: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      delete: vi.fn(),
      count: vi.fn(),
    },
  };
}

function makeRepo(model = makeModel()) {
  const fileRepo = new FileRepository(
    { model } as any,
    { model } as any,
  );
  return { fileRepo, model };
}

function makeServiceMocks(
  adapterOverrides: Record<string, unknown> = {}
) {
  const adapter = {
    getFileUrl: vi.fn().mockReturnValue('https://example.com/file.png'),
    readFile: vi.fn().mockResolvedValue(Buffer.from('file')),
    writeBuffer: vi.fn().mockResolvedValue('path'),
    removeFile: vi.fn().mockResolvedValue(undefined),
    ...adapterOverrides,
  };
  const storageService = {
    assertWithinQuota: vi.fn().mockResolvedValue(undefined),
    withHostedStorageQuota: vi.fn().mockImplementation(async (_org, _bytes, write) => write()),
    resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
    resolveAdapterForFolderWithConfigId: vi.fn().mockResolvedValue({
      adapter,
      configId: null,
    }),
    resolveAdapterForFile: vi.fn().mockResolvedValue({
      adapter,
      configId: null,
    }),
    resolveStorageConfigIdForFolder: vi.fn().mockResolvedValue(null),
    resolveFolderBinding: vi.fn().mockResolvedValue({ configId: null, mounted: true }),
    normalizeStorageProviderId: vi.fn().mockImplementation((_org: string, id: string | null) => Promise.resolve(id ?? null)),
    getOrgStoragePublicPrefixes: vi.fn().mockResolvedValue([]),
    resolveAdapterForPathWithConfigId: vi.fn().mockResolvedValue(null),
    resolveStorageConfigIdsForPaths: vi.fn().mockResolvedValue(new Map()),
    isOrgStoragePath: vi.fn().mockResolvedValue(true),
    assertWithinProviderQuota: vi.fn().mockResolvedValue(undefined),
    assertFolderProviderBinding: vi.fn().mockResolvedValue({}),
  };
  return { adapter, storageService };
}

function makeService(
  fileRepo: FileRepository,
  adapterOverrides: Record<string, unknown> = {}
) {
  const { storageService } = makeServiceMocks(adapterOverrides);
  return new FileService(fileRepo, storageService as any);
}

type ReferenceRow = {
  id?: string;
  organizationId?: string;
  path?: string | null;
  thumbnail?: string | null;
  metadata?: unknown;
  storageProviderId?: string | null;
  storageConfig?: {
    type?: string | null;
    bucket?: string | null;
    endpoint?: string | null;
    publicUrl?: string | null;
    region?: string | null;
  } | null;
};

/**
 * Emulates the repository's global canonical storage-reference guard on the
 * mocked Prisma model: the stale-marker check returns null, and the main
 * reference query matches the supplied rows across orgs, path aliases,
 * identity keys, thumbnails, and generated posters.
 */
function mockStorageReferenceRows(
  model: ReturnType<typeof makeModel>,
  rows: ReferenceRow[],
  otherFindFirst?: (args: any) => Promise<unknown> | unknown
) {
  model.file.findFirst.mockImplementation(async (args: any) => {
    const where = args?.where ?? {};
    if (where.NOT) return null;
    if (!where.OR) {
      return otherFindFirst ? otherFindFirst(args) : undefined;
    }
    const excludeId = where.id?.not;
    const identityKeys = new Set<string>();
    const rawPaths = new Set<string>();
    for (const clause of where.OR as any[]) {
      if (clause?.storageIdentityKeys?.hasSome) {
        for (const key of clause.storageIdentityKeys.hasSome) identityKeys.add(key);
      }
      const values = [
        ...(Array.isArray(clause?.path?.in) ? clause.path.in : []),
        ...(Array.isArray(clause?.thumbnail?.in) ? clause.thumbnail.in : []),
        ...(clause?.metadata?.path?.[0] === 'generatedPosterUrl' &&
        typeof clause.metadata.equals === 'string'
          ? [clause.metadata.equals]
          : []),
      ];
      for (const value of values) rawPaths.add(value);
    }
    const match = rows.find((row) => {
      if (row.id && row.id === excludeId) return false;
      const poster = generatedPosterUrlFromMetadata(row.metadata);
      const originalTiff = originalTiffPathFromMetadata(row.metadata);
      const references = [row.path, row.thumbnail, poster, originalTiff].filter(
        (value): value is string => typeof value === 'string' && !!value
      );
      if (references.some((reference) => rawPaths.has(reference))) {
        return true;
      }
      const keys = storedFileStorageIdentityKeys(
        row.organizationId ?? 'org-1',
        row.path,
        row.thumbnail,
        poster,
        {
          ...(row.storageProviderId
            ? { storageProviderId: row.storageProviderId }
            : {}),
          ...(row.storageConfig !== undefined
            ? { storageConfig: row.storageConfig }
            : {}),
        },
        originalTiff
      );
      return keys.some((key) => identityKeys.has(key));
    });
    return match ? { id: match.id ?? 'referenced-file' } : null;
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('FileService — trashed file lifecycle', () => {
  it('restores a trashed file through the real repository lookup', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'file-1',
      deletedAt: new Date('2026-01-01'),
    });
    model.file.update.mockResolvedValue({ id: 'file-1', deletedAt: null });
    const service = makeService(fileRepo);

    await expect(service.restore('file-1', 'org-1')).resolves.toEqual({
      id: 'file-1',
      deletedAt: null,
    });
    expect(model.file.update).toHaveBeenCalledWith({
      where: { id: 'file-1', organizationId: 'org-1', purgeClaimedAt: null },
      data: { deletedAt: null },
    });
  });

  it('refuses to restore a file claimed by an interrupted retention purge', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'file-1',
      deletedAt: new Date('2026-01-01'),
      purgeClaimedAt: new Date('2026-09-02'),
    });
    const service = makeService(fileRepo);

    await expect(service.restore('file-1', 'org-1')).rejects.toMatchObject({
      status: 409,
      message: 'This file is being permanently deleted and can no longer be restored',
    });
    expect(model.file.update).not.toHaveBeenCalled();
  });

  it('returns 409 when a purge claim wins the race against restore', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique
      .mockResolvedValueOnce({
        id: 'file-1',
        deletedAt: new Date('2026-01-01'),
        purgeClaimedAt: null,
      })
      .mockResolvedValueOnce({
        id: 'file-1',
        deletedAt: new Date('2026-01-01'),
        purgeClaimedAt: new Date('2026-09-02'),
      });
    model.file.update.mockRejectedValue(
      Object.assign(new Error('Record to update not found'), { code: 'P2025' })
    );
    const service = makeService(fileRepo);

    await expect(service.restore('file-1', 'org-1')).rejects.toMatchObject({
      status: 409,
    });
  });

  it('permanently deletes a trashed file through the real repository lookup', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'file-1',
      folderId: null,
      path: '/uploads/org/file-1.png',
      deletedAt: new Date('2026-01-01'),
    });
    model.file.delete.mockResolvedValue({ id: 'file-1' });
    model.file.findMany.mockResolvedValue([]);
    const service = makeService(fileRepo);

    await expect(service.deleteFile('org-1', 'file-1')).resolves.toEqual({ id: 'file-1' });
    expect(model.file.delete).toHaveBeenCalledWith({
      where: { id: 'file-1', organizationId: 'org-1' },
    });
  });

  it('still drops the row when the local object is already gone (ENOENT)', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'file-1',
      folderId: null,
      path: '/uploads/org/file-1.png',
      deletedAt: new Date('2026-01-01'),
    });
    model.file.delete.mockResolvedValue({ id: 'file-1' });
    model.file.findMany.mockResolvedValue([]);
    const missing = Object.assign(new Error('ENOENT: no such file or directory'), {
      code: 'ENOENT',
    });
    const service = makeService(fileRepo, {
      removeFile: vi.fn().mockRejectedValue(missing),
    });

    await expect(service.deleteFile('org-1', 'file-1')).resolves.toEqual({ id: 'file-1' });
    expect(model.file.delete).toHaveBeenCalled();
  });

  it('still drops the row when MediaLocker reports the object already absent', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'file-1',
      folderId: null,
      path: 'https://cdn.example.com/file-1.png',
      deletedAt: new Date('2026-01-01'),
    });
    model.file.delete.mockResolvedValue({ id: 'file-1' });
    model.file.findMany.mockResolvedValue([]);
    const service = makeService(fileRepo, {
      removeFile: vi
        .fn()
        .mockRejectedValue(new Error('MediaLocker object not found for key "file-1.png"')),
    });

    await expect(service.deleteFile('org-1', 'file-1')).resolves.toEqual({ id: 'file-1' });
    expect(model.file.delete).toHaveBeenCalled();
  });

  it.each([
    ['a transient provider outage', new Error('503 SlowDown')],
    ['an authorization denial', Object.assign(new Error('Access Denied'), { code: 'AccessDenied' })],
    ['an unknown 404 that is not a missing object', Object.assign(new Error('bucket not found'), { $metadata: { httpStatusCode: 404 } })],
  ])('returns 502 and preserves the row on %s', async (_label, failure) => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'file-1',
      folderId: null,
      path: 'https://cdn.example.com/file-1.png',
      deletedAt: new Date('2026-01-01'),
    });
    model.file.findMany.mockResolvedValue([]);
    const service = makeService(fileRepo, {
      removeFile: vi.fn().mockRejectedValue(failure),
    });

    await expect(service.deleteFile('org-1', 'file-1')).rejects.toMatchObject({
      status: 502,
      message: 'Could not delete the stored file. Please try again later.',
    });
    expect(model.file.delete).not.toHaveBeenCalled();
  });

  it('removes the stored thumbnail alongside the path on permanent delete', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'file-video-1',
      folderId: null,
      path: '/uploads/org/video.mp4',
      thumbnail: '/uploads/org/video-thumb.jpg',
      deletedAt: new Date('2026-01-01'),
    });
    model.file.delete.mockResolvedValue({ id: 'file-video-1' });
    model.file.findMany.mockResolvedValue([]);
    const adapter = { removeFile: vi.fn().mockResolvedValue(undefined) };
    const service = new FileService(fileRepo, {
      resolveAdapterForFile: vi
        .fn()
        .mockResolvedValue({ adapter, configId: null }),
      resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
      isOrgStoragePath: vi.fn().mockResolvedValue(true),
    } as any);

    await expect(service.deleteFile('org-1', 'file-video-1')).resolves.toEqual({
      id: 'file-video-1',
    });
    expect(adapter.removeFile).toHaveBeenCalledTimes(2);
    expect(adapter.removeFile).toHaveBeenCalledWith('/uploads/org/video.mp4');
    expect(adapter.removeFile).toHaveBeenCalledWith('/uploads/org/video-thumb.jpg');
  });

  it('removes a moved file thumbnail and generated poster from the source provider on permanent delete', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'file-moved-1',
      folderId: null,
      path: 'https://byo.example.com/org-1/video.mp4',
      thumbnail: '/uploads/org-1/video-thumb.jpg',
      metadata: { generatedPosterUrl: '/uploads/org-1/video-poster.jpg' },
      storageProviderId: 'byo-1',
      deletedAt: new Date('2026-01-01'),
    });
    model.file.delete.mockResolvedValue({ id: 'file-moved-1' });
    model.file.findMany.mockResolvedValue([]);
    const byoAdapter = {
      removeFile: vi.fn().mockResolvedValue(undefined),
      type: 'S3',
    };
    const baseAdapter = {
      removeFile: vi.fn().mockResolvedValue(undefined),
      type: 'LOCAL',
    };
    const resolveAdapterForFile = vi
      .fn()
      .mockImplementation(async (file: { storageProviderId?: string | null }) =>
        file.storageProviderId
          ? { adapter: byoAdapter, configId: file.storageProviderId }
          : { adapter: baseAdapter, configId: null }
      );
    const resolveStorageConfigIdsForPaths = vi
      .fn()
      .mockResolvedValue(
        new Map<string, string | null>([
          ['/uploads/org-1/video-thumb.jpg', null],
          ['/uploads/org-1/video-poster.jpg', null],
        ])
      );
    const service = new FileService(fileRepo, {
      resolveAdapterForFile,
      resolveStorageConfigIdsForPaths,
      isOrgStoragePath: vi.fn().mockResolvedValue(true),
    } as any);

    await expect(service.deleteFile('org-1', 'file-moved-1')).resolves.toEqual({
      id: 'file-moved-1',
    });

    expect(byoAdapter.removeFile).toHaveBeenCalledTimes(1);
    expect(byoAdapter.removeFile).toHaveBeenCalledWith(
      'https://byo.example.com/org-1/video.mp4'
    );
    expect(baseAdapter.removeFile).toHaveBeenCalledTimes(2);
    expect(baseAdapter.removeFile).toHaveBeenCalledWith('/uploads/org-1/video-thumb.jpg');
    expect(baseAdapter.removeFile).toHaveBeenCalledWith('/uploads/org-1/video-poster.jpg');
    expect(byoAdapter.removeFile).not.toHaveBeenCalledWith('/uploads/org-1/video-thumb.jpg');
    expect(model.file.delete).toHaveBeenCalled();
  });

  it('removes moved-to-platform thumbnails and posters from the old BYO provider instead of failing', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'file-moved-2',
      folderId: null,
      path: 'https://postmill.example.com/org-1/video.mp4',
      thumbnail: 'https://byo.example.com/thumb.jpg',
      metadata: { generatedPosterUrl: 'https://byo.example.com/poster.jpg' },
      storageProviderId: null,
      deletedAt: new Date('2026-01-01'),
    });
    model.file.delete.mockResolvedValue({ id: 'file-moved-2' });
    model.file.findMany.mockResolvedValue([]);
    const baseAdapter = {
      removeFile: vi.fn().mockResolvedValue(undefined),
      type: 'S3',
    };
    const byoAdapter = {
      removeFile: vi.fn().mockResolvedValue(undefined),
      type: 'S3',
    };
    const resolveAdapterForFile = vi
      .fn()
      .mockImplementation(async (file: { storageProviderId?: string | null }) =>
        file.storageProviderId
          ? { adapter: byoAdapter, configId: file.storageProviderId }
          : { adapter: baseAdapter, configId: null }
      );
    const resolveStorageConfigIdsForPaths = vi
      .fn()
      .mockResolvedValue(
        new Map<string, string | null>([
          ['https://byo.example.com/thumb.jpg', 'byo-1'],
          ['https://byo.example.com/poster.jpg', 'byo-1'],
        ])
      );
    const service = new FileService(fileRepo, {
      resolveAdapterForFile,
      resolveStorageConfigIdsForPaths,
      isOrgStoragePath: vi.fn().mockResolvedValue(true),
    } as any);

    await expect(service.deleteFile('org-1', 'file-moved-2')).resolves.toEqual({
      id: 'file-moved-2',
    });

    expect(baseAdapter.removeFile).toHaveBeenCalledTimes(1);
    expect(baseAdapter.removeFile).toHaveBeenCalledWith(
      'https://postmill.example.com/org-1/video.mp4'
    );
    expect(byoAdapter.removeFile).toHaveBeenCalledTimes(2);
    expect(byoAdapter.removeFile).toHaveBeenCalledWith('https://byo.example.com/thumb.jpg');
    expect(byoAdapter.removeFile).toHaveBeenCalledWith('https://byo.example.com/poster.jpg');
    expect(model.file.delete).toHaveBeenCalled();
  });

  it('removes a path stored as both path and thumbnail only once', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'file-1',
      folderId: null,
      path: '/uploads/org/image.png',
      thumbnail: '/uploads/org/image.png',
    });
    model.file.delete.mockResolvedValue({ id: 'file-1' });
    model.file.findMany.mockResolvedValue([]);
    const adapter = { removeFile: vi.fn().mockResolvedValue(undefined) };
    const service = new FileService(fileRepo, {
      resolveAdapterForFile: vi
        .fn()
        .mockResolvedValue({ adapter, configId: null }),
      resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
      isOrgStoragePath: vi.fn().mockResolvedValue(true),
    } as any);

    await expect(service.deleteFile('org-1', 'file-1')).resolves.toEqual({
      id: 'file-1',
    });
    expect(adapter.removeFile).toHaveBeenCalledTimes(1);
    expect(adapter.removeFile).toHaveBeenCalledWith('/uploads/org/image.png');
  });

  it('returns 502 and preserves the row when thumbnail removal fails', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'file-video-1',
      folderId: null,
      path: '/uploads/org/video.mp4',
      thumbnail: '/uploads/org/video-thumb.jpg',
    });
    model.file.findMany.mockResolvedValue([]);
    const adapter = {
      removeFile: vi.fn().mockImplementation(async (storagePath: string) => {
        if (storagePath === '/uploads/org/video-thumb.jpg') {
          throw new Error('provider down');
        }
      }),
    };
    const service = new FileService(fileRepo, {
      resolveAdapterForFile: vi
        .fn()
        .mockResolvedValue({ adapter, configId: null }),
      resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
      isOrgStoragePath: vi.fn().mockResolvedValue(true),
    } as any);

    await expect(service.deleteFile('org-1', 'file-video-1')).rejects.toMatchObject({
      status: 502,
      message: 'Could not delete the stored file. Please try again later.',
    });
    expect(adapter.removeFile).toHaveBeenCalledWith('/uploads/org/video.mp4');
    expect(adapter.removeFile).toHaveBeenCalledWith('/uploads/org/video-thumb.jpg');
    expect(model.file.delete).not.toHaveBeenCalled();
  });

  it('claims the row before removing objects and refuses restore after a partial delete', async () => {
    const { fileRepo, model } = makeRepo();
    const events: string[] = [];
    model.file.findUnique.mockResolvedValue({
      id: 'file-video-1',
      folderId: null,
      path: '/uploads/org/video.mp4',
      thumbnail: '/uploads/org/video-thumb.jpg',
      deletedAt: new Date('2026-01-01'),
    });
    model.file.findMany.mockResolvedValue([]);
    model.file.updateMany.mockImplementation(async () => {
      events.push('claim');
      return { count: 1 };
    });
    const adapter = {
      removeFile: vi.fn().mockImplementation(async (storagePath: string) => {
        events.push(`remove:${storagePath}`);
        if (storagePath === '/uploads/org/video-thumb.jpg') {
          throw new Error('provider down');
        }
      }),
    };
    const service = new FileService(fileRepo, {
      resolveAdapterForFile: vi
        .fn()
        .mockResolvedValue({ adapter, configId: null }),
      resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
      isOrgStoragePath: vi.fn().mockResolvedValue(true),
    } as any);

    await expect(service.deleteFile('org-1', 'file-video-1')).rejects.toMatchObject({
      status: 502,
    });

    expect(events).toEqual([
      'claim',
      'remove:/uploads/org/video.mp4',
      'remove:/uploads/org/video-thumb.jpg',
    ]);
    expect(model.file.updateMany).toHaveBeenCalledWith({
      where: { id: 'file-video-1', organizationId: 'org-1', purgeClaimedAt: null },
      data: { purgeClaimedAt: expect.any(Date) },
    });
    expect(model.file.delete).not.toHaveBeenCalled();

    // The failed delete left the claim persisted, so restore must refuse it.
    model.file.findUnique.mockResolvedValue({
      id: 'file-video-1',
      deletedAt: new Date('2026-01-01'),
      purgeClaimedAt: new Date(),
    });
    await expect(service.restore('file-video-1', 'org-1')).rejects.toMatchObject({
      status: 409,
      message: 'This file is being permanently deleted and can no longer be restored',
    });
  });

  it('returns 404 without removing objects when the row vanishes before the delete claim', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'file-1',
      folderId: null,
      path: '/uploads/org/file-1.png',
      deletedAt: new Date('2026-01-01'),
    });
    model.file.findMany.mockResolvedValue([]);
    model.file.updateMany.mockResolvedValue({ count: 0 });
    model.file.findFirst.mockResolvedValue(null);
    const adapter = { removeFile: vi.fn().mockResolvedValue(undefined) };
    const service = new FileService(fileRepo, {
      resolveAdapterForFile: vi
        .fn()
        .mockResolvedValue({ adapter, configId: null }),
      resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
      isOrgStoragePath: vi.fn().mockResolvedValue(true),
    } as any);

    await expect(service.deleteFile('org-1', 'file-1')).rejects.toMatchObject({
      status: 404,
      message: 'File not found',
    });
    expect(adapter.removeFile).not.toHaveBeenCalled();
    expect(model.file.delete).not.toHaveBeenCalled();
  });

  it('retries a manual delete on a row already claimed by an interrupted delete', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'file-video-1',
      folderId: null,
      path: '/uploads/org/video.mp4',
      thumbnail: '/uploads/org/video-thumb.jpg',
      deletedAt: new Date('2026-01-01'),
    });
    model.file.findMany.mockResolvedValue([]);
    model.file.updateMany.mockResolvedValue({ count: 0 });
    mockStorageReferenceRows(model, [], async (args: any) => {
      if (args?.where?.purgeClaimedAt) return { id: 'file-video-1' };
      return null;
    });
    model.file.delete.mockResolvedValue({ id: 'file-video-1' });
    const adapter = { removeFile: vi.fn().mockResolvedValue(undefined) };
    const service = new FileService(fileRepo, {
      resolveAdapterForFile: vi
        .fn()
        .mockResolvedValue({ adapter, configId: null }),
      resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
      isOrgStoragePath: vi.fn().mockResolvedValue(true),
    } as any);

    await expect(service.deleteFile('org-1', 'file-video-1')).resolves.toEqual({
      id: 'file-video-1',
    });
    expect(adapter.removeFile).toHaveBeenCalledWith('/uploads/org/video.mp4');
    expect(adapter.removeFile).toHaveBeenCalledWith('/uploads/org/video-thumb.jpg');
    expect(model.file.delete).toHaveBeenCalledWith({
      where: { id: 'file-video-1', organizationId: 'org-1' },
    });
  });

  it('still drops the row when thumbnail removal reports ENOENT', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'file-video-1',
      folderId: null,
      path: '/uploads/org/video.mp4',
      thumbnail: '/uploads/org/video-thumb.jpg',
    });
    model.file.delete.mockResolvedValue({ id: 'file-video-1' });
    model.file.findMany.mockResolvedValue([]);
    const adapter = {
      removeFile: vi.fn().mockImplementation(async (storagePath: string) => {
        if (storagePath === '/uploads/org/video-thumb.jpg') {
          throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        }
      }),
    };
    const service = new FileService(fileRepo, {
      resolveAdapterForFile: vi
        .fn()
        .mockResolvedValue({ adapter, configId: null }),
      resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
      isOrgStoragePath: vi.fn().mockResolvedValue(true),
    } as any);

    await expect(service.deleteFile('org-1', 'file-video-1')).resolves.toEqual({
      id: 'file-video-1',
    });
    expect(model.file.delete).toHaveBeenCalledWith({
      where: { id: 'file-video-1', organizationId: 'org-1' },
    });
  });

  it('preserves a thumbnail still referenced by another live File row', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'file-video-1',
      folderId: null,
      path: '/uploads/org/video.mp4',
      thumbnail: '/uploads/org/image.png',
    });
    model.file.delete.mockResolvedValue({ id: 'file-video-1' });
    mockStorageReferenceRows(model, [
      { path: '/uploads/org/image.png', thumbnail: null },
    ]);
    const adapter = { removeFile: vi.fn().mockResolvedValue(undefined) };
    const service = new FileService(fileRepo, {
      resolveAdapterForFile: vi
        .fn()
        .mockResolvedValue({ adapter, configId: null }),
      resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
      isOrgStoragePath: vi.fn().mockResolvedValue(true),
    } as any);

    await expect(service.deleteFile('org-1', 'file-video-1')).resolves.toEqual({
      id: 'file-video-1',
    });
    expect(adapter.removeFile).toHaveBeenCalledTimes(1);
    expect(adapter.removeFile).toHaveBeenCalledWith('/uploads/org/video.mp4');
  });

  it('preserves an object referenced by another organization through a path alias', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'file-image-1',
      folderId: null,
      path: '/uploads/org/image.png',
      thumbnail: null,
    });
    model.file.delete.mockResolvedValue({ id: 'file-image-1' });
    mockStorageReferenceRows(model, [
      {
        id: 'foreign-row',
        organizationId: 'org-2',
        path: '/uploads/org/./image.png?cache=1',
        thumbnail: null,
      },
    ]);
    const adapter = { removeFile: vi.fn().mockResolvedValue(undefined) };
    const service = new FileService(fileRepo, {
      resolveAdapterForFile: vi
        .fn()
        .mockResolvedValue({ adapter, configId: null }),
      resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
      isOrgStoragePath: vi.fn().mockResolvedValue(true),
    } as any);

    await expect(service.deleteFile('org-1', 'file-image-1')).resolves.toEqual({
      id: 'file-image-1',
    });
    expect(adapter.removeFile).not.toHaveBeenCalled();
  });

  it('preserves a generated poster still referenced by another File row', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'file-video-1',
      folderId: null,
      path: '/uploads/org/video.mp4',
      thumbnail: '/uploads/org/custom.png',
      metadata: { generatedPosterUrl: '/uploads/org/generated.jpg' },
    });
    model.file.delete.mockResolvedValue({ id: 'file-video-1' });
    mockStorageReferenceRows(model, [
      {
        id: 'foreign-row',
        organizationId: 'org-2',
        path: '/uploads/org/other.mp4',
        thumbnail: null,
        metadata: { generatedPosterUrl: '/uploads/org/generated.jpg' },
      },
    ]);
    const adapter = { removeFile: vi.fn().mockResolvedValue(undefined) };
    const service = new FileService(fileRepo, {
      resolveAdapterForFile: vi
        .fn()
        .mockResolvedValue({ adapter, configId: null }),
      resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
      isOrgStoragePath: vi.fn().mockResolvedValue(true),
    } as any);

    await expect(service.deleteFile('org-1', 'file-video-1')).resolves.toEqual({
      id: 'file-video-1',
    });
    expect(adapter.removeFile).toHaveBeenCalledTimes(2);
    expect(adapter.removeFile).toHaveBeenCalledWith('/uploads/org/video.mp4');
    expect(adapter.removeFile).toHaveBeenCalledWith('/uploads/org/custom.png');
    expect(adapter.removeFile).not.toHaveBeenCalledWith('/uploads/org/generated.jpg');
  });

  it('rejects with a retryable error and retains the unclaimed row on a stale-identity guard', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'file-image-1',
      folderId: null,
      path: '/uploads/org/image.png',
      thumbnail: null,
    });
    model.file.delete.mockResolvedValue({ id: 'file-image-1' });
    model.file.findFirst.mockImplementation(async (args: any) => {
      if (args?.where?.NOT) return { id: 'legacy-row' };
      return null;
    });
    const adapter = { removeFile: vi.fn().mockResolvedValue(undefined) };
    const service = new FileService(fileRepo, {
      resolveAdapterForFile: vi
        .fn()
        .mockResolvedValue({ adapter, configId: null }),
      resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
      isOrgStoragePath: vi.fn().mockResolvedValue(true),
    } as any);

    await expect(service.deleteFile('org-1', 'file-image-1')).rejects.toMatchObject({
      status: 503,
      message: 'Could not delete the stored file. Please try again later.',
    });
    expect(adapter.removeFile).not.toHaveBeenCalled();
    expect(model.file.updateMany).not.toHaveBeenCalled();
    expect(model.file.delete).not.toHaveBeenCalled();
  });

  it('rejects with a retryable error and retains the unclaimed row on an unresolved-identity guard', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'file-image-1',
      folderId: null,
      path: '/uploads/org/image.png',
      thumbnail: null,
    });
    model.file.delete.mockResolvedValue({ id: 'file-image-1' });
    model.file.findFirst.mockImplementation(async (args: any) => {
      if (args?.where?.NOT) return null;
      if (args?.where?.storageIdentityKeys?.has === 'unresolved') {
        return { id: 'unresolved-row' };
      }
      return null;
    });
    const adapter = { removeFile: vi.fn().mockResolvedValue(undefined) };
    const service = new FileService(fileRepo, {
      resolveAdapterForFile: vi
        .fn()
        .mockResolvedValue({ adapter, configId: null }),
      resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
      isOrgStoragePath: vi.fn().mockResolvedValue(true),
    } as any);

    await expect(service.deleteFile('org-1', 'file-image-1')).rejects.toMatchObject({
      status: 503,
      message: 'Could not delete the stored file. Please try again later.',
    });
    expect(adapter.removeFile).not.toHaveBeenCalled();
    expect(model.file.updateMany).not.toHaveBeenCalled();
    expect(model.file.delete).not.toHaveBeenCalled();
  });

  it('preserves a primary path still referenced by a trashed File row that can be restored', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'file-image-1',
      folderId: null,
      path: '/uploads/org/image.png',
      thumbnail: null,
    });
    model.file.delete.mockResolvedValue({ id: 'file-image-1' });
    mockStorageReferenceRows(model, [
      { path: '/uploads/org/video.mp4', thumbnail: '/uploads/org/image.png' },
    ]);
    const adapter = { removeFile: vi.fn().mockResolvedValue(undefined) };
    const service = new FileService(fileRepo, {
      resolveAdapterForFile: vi
        .fn()
        .mockResolvedValue({ adapter, configId: null }),
      resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
      isOrgStoragePath: vi.fn().mockResolvedValue(true),
    } as any);

    await expect(service.deleteFile('org-1', 'file-image-1')).resolves.toEqual({
      id: 'file-image-1',
    });
    expect(adapter.removeFile).not.toHaveBeenCalled();
    const referenceQuery = model.file.findFirst.mock.calls
      .map(([args]: any[]) => args?.where)
      .find((where: any) => where?.OR);
    expect(referenceQuery).toEqual(
      expect.objectContaining({ id: { not: 'file-image-1' } })
    );
    expect(referenceQuery).not.toHaveProperty('organizationId');
    expect(referenceQuery).not.toHaveProperty('deletedAt');
  });

  it('removes a distinct metadata.generatedPosterUrl alongside the custom thumbnail', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'file-video-1',
      folderId: null,
      path: '/uploads/org/video.mp4',
      thumbnail: '/uploads/org/custom.png',
      metadata: { generatedPosterUrl: '/uploads/org/generated.jpg' },
    });
    model.file.delete.mockResolvedValue({ id: 'file-video-1' });
    model.file.findMany.mockResolvedValue([]);
    const adapter = { removeFile: vi.fn().mockResolvedValue(undefined) };
    const service = new FileService(fileRepo, {
      resolveAdapterForFile: vi
        .fn()
        .mockResolvedValue({ adapter, configId: null }),
      resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
      isOrgStoragePath: vi.fn().mockResolvedValue(true),
    } as any);

    await expect(service.deleteFile('org-1', 'file-video-1')).resolves.toEqual({
      id: 'file-video-1',
    });
    expect(adapter.removeFile).toHaveBeenCalledTimes(3);
    expect(adapter.removeFile).toHaveBeenCalledWith('/uploads/org/video.mp4');
    expect(adapter.removeFile).toHaveBeenCalledWith('/uploads/org/custom.png');
    expect(adapter.removeFile).toHaveBeenCalledWith('/uploads/org/generated.jpg');
  });

  it('deduplicates metadata.generatedPosterUrl against path and thumbnail', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'file-video-1',
      folderId: null,
      path: '/uploads/org/video.mp4',
      thumbnail: '/uploads/org/generated.jpg',
      metadata: { generatedPosterUrl: '/uploads/org/generated.jpg' },
    });
    model.file.delete.mockResolvedValue({ id: 'file-video-1' });
    model.file.findMany.mockResolvedValue([]);
    const adapter = { removeFile: vi.fn().mockResolvedValue(undefined) };
    const service = new FileService(fileRepo, {
      resolveAdapterForFile: vi
        .fn()
        .mockResolvedValue({ adapter, configId: null }),
      resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
      isOrgStoragePath: vi.fn().mockResolvedValue(true),
    } as any);

    await expect(service.deleteFile('org-1', 'file-video-1')).resolves.toEqual({
      id: 'file-video-1',
    });
    expect(adapter.removeFile).toHaveBeenCalledTimes(2);
    expect(adapter.removeFile).toHaveBeenCalledWith('/uploads/org/video.mp4');
    expect(adapter.removeFile).toHaveBeenCalledWith('/uploads/org/generated.jpg');
  });

  it('removes the retained original TIFF when a converted legacy TIFF row is deleted', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'file-tiff-1',
      folderId: null,
      path: '/uploads/org/scan.png',
      thumbnail: null,
      metadata: {
        mimeType: 'image/png',
        originalTiffPath: '/uploads/org/scan.tif',
      },
    });
    model.file.delete.mockResolvedValue({ id: 'file-tiff-1' });
    model.file.findMany.mockResolvedValue([]);
    const adapter = { removeFile: vi.fn().mockResolvedValue(undefined) };
    const service = new FileService(fileRepo, {
      resolveAdapterForFile: vi
        .fn()
        .mockResolvedValue({ adapter, configId: null }),
      resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
      isOrgStoragePath: vi.fn().mockResolvedValue(true),
    } as any);

    await expect(service.deleteFile('org-1', 'file-tiff-1')).resolves.toEqual({
      id: 'file-tiff-1',
    });
    expect(adapter.removeFile).toHaveBeenCalledWith('/uploads/org/scan.png');
    expect(adapter.removeFile).toHaveBeenCalledWith('/uploads/org/scan.tif');
    expect(adapter.removeFile).toHaveBeenCalledTimes(2);
  });

  it('preserves a retained original TIFF referenced by another converted row', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'file-other',
      folderId: null,
      path: '/uploads/org/scan.tif',
      thumbnail: null,
      metadata: null,
    });
    model.file.delete.mockResolvedValue({ id: 'file-other' });
    mockStorageReferenceRows(model, [
      {
        id: 'file-tiff-1',
        organizationId: 'org-1',
        path: '/uploads/org/scan.png',
        thumbnail: null,
        metadata: {
          mimeType: 'image/png',
          originalTiffPath: '/uploads/org/scan.tif',
        },
      },
    ]);
    const adapter = { removeFile: vi.fn().mockResolvedValue(undefined) };
    const service = new FileService(fileRepo, {
      resolveAdapterForFile: vi
        .fn()
        .mockResolvedValue({ adapter, configId: null }),
      resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
      isOrgStoragePath: vi.fn().mockResolvedValue(true),
    } as any);

    await expect(service.deleteFile('org-1', 'file-other')).resolves.toEqual({
      id: 'file-other',
    });
    expect(adapter.removeFile).not.toHaveBeenCalled();
  });

  it.each([
    ['absent', null],
    ['non-object', 'not-an-object'],
    ['array', ['not-an-object']],
    ['non-string generatedPosterUrl', { generatedPosterUrl: 42 }],
    ['empty generatedPosterUrl', { generatedPosterUrl: '' }],
  ])('tolerates %s metadata when collecting cleanup paths', async (_label, metadata) => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'file-video-1',
      folderId: null,
      path: '/uploads/org/video.mp4',
      thumbnail: '/uploads/org/video-thumb.jpg',
      metadata,
    });
    model.file.delete.mockResolvedValue({ id: 'file-video-1' });
    model.file.findMany.mockResolvedValue([]);
    const adapter = { removeFile: vi.fn().mockResolvedValue(undefined) };
    const service = new FileService(fileRepo, {
      resolveAdapterForFile: vi
        .fn()
        .mockResolvedValue({ adapter, configId: null }),
      resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
      isOrgStoragePath: vi.fn().mockResolvedValue(true),
    } as any);

    await expect(service.deleteFile('org-1', 'file-video-1')).resolves.toEqual({
      id: 'file-video-1',
    });
    expect(adapter.removeFile).toHaveBeenCalledTimes(2);
    expect(adapter.removeFile).toHaveBeenCalledWith('/uploads/org/video.mp4');
    expect(adapter.removeFile).toHaveBeenCalledWith('/uploads/org/video-thumb.jpg');
  });
});

describe('FileService — retention hard-purge', () => {
  const cutoff = new Date('2026-09-01T00:00:00Z');

  function mockPurgeFindFirst(
    model: ReturnType<typeof makeModel>,
    referenceRows: ReferenceRow[] = []
  ) {
    mockStorageReferenceRows(model, referenceRows, async (args: any) => {
      if (args?.where?.deletedAt) return { id: 'still-trashed' };
      return null;
    });
  }

  function makePurgeService(
    removeFile: ReturnType<typeof vi.fn>,
    resolveAdapterForFile = vi
      .fn()
      .mockResolvedValue({ adapter: { removeFile }, configId: null })
  ) {
    const { fileRepo, model } = makeRepo();
    model.file.count.mockResolvedValue(0);
    const referenceRows: ReferenceRow[] = [];
    mockPurgeFindFirst(model, referenceRows);
    const storageService = { resolveAdapterForFile };
    const service = new FileService(fileRepo, storageService as any);
    return { service, model, resolveAdapterForFile, referenceRows };
  }

  it('expires the job before hard-deleting a bounded page of queue artifacts', async () => {
    const removeFile = vi.fn().mockResolvedValue(undefined);
    const { service, model } = makePurgeService(removeFile);
    const now = new Date('2026-12-22T00:00:00Z');
    const path = '/uploads/org-1/queue.png';
    model.file.findMany.mockResolvedValue([]).mockResolvedValueOnce([
      { id: 'queue-1', organizationId: 'org-1', path, metadata: { jobId: 'job-1' } },
    ]);
    model.file.updateMany.mockResolvedValue({ count: 1 });
    const aiSettings = {
      getMediaJobById: vi.fn().mockResolvedValue({
        artifactUrl: path,
        extraArtifactsJson: JSON.stringify({ urls: [path, '/uploads/org-1/other.png'], total: 2 }),
      }),
      updateMediaJob: vi.fn().mockResolvedValue(undefined),
    };
    (service as any)._aiSettingsService = aiSettings;
    const deleteFile = vi.spyOn(service, 'deleteFile').mockResolvedValue(undefined);

    await expect(service.purgeExpiredMediaQueueArtifacts(now)).resolves.toBe(1);

    expect(model.file.findMany).toHaveBeenCalledWith({
      where: {
        deletedAt: null,
        queueArtifactExpiresAt: { not: null, lte: now },
        metadata: { path: ['internal'], equals: 'media-job-artifact' },
        OR: [
          { metadata: { path: ['queuePurgeRetryAt'], equals: expect.anything() } },
          { metadata: { path: ['queuePurgeRetryAt'], lte: now.toISOString() } },
        ],
      },
      select: { id: true, organizationId: true, path: true, metadata: true },
      orderBy: { id: 'asc' },
      take: 25,
    });
    expect(model.file.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'queue-1',
        organizationId: 'org-1',
        deletedAt: null,
        queueArtifactExpiresAt: { not: null, lte: now },
        metadata: { path: ['internal'], equals: 'media-job-artifact' },
        purgeClaimedAt: null,
      },
      data: { purgeClaimedAt: expect.any(Date) },
    });
    expect(aiSettings.updateMediaJob).toHaveBeenCalledWith('org-1', 'job-1', {
      artifactUrl: null,
      status: 'expired',
      error: 'Artifact expired',
      extraArtifactsJson: JSON.stringify({ urls: ['/uploads/org-1/other.png'], total: 2, expired: 1 }),
    });
    expect(deleteFile).toHaveBeenCalledWith('org-1', 'queue-1');
    expect(aiSettings.updateMediaJob.mock.invocationCallOrder[0]).toBeLessThan(
      deleteFile.mock.invocationCallOrder[0]
    );
  });

  it('pages past a failing queue artifact and backs it off', async () => {
    const removeFile = vi.fn().mockResolvedValue(undefined);
    const { service, model } = makePurgeService(removeFile);
    const now = new Date('2026-12-22T00:00:00Z');
    const rows = Array.from({ length: 25 }, (_, index) => ({
      id: `queue-${index + 1}`,
      organizationId: 'org-1',
      path: `/uploads/org-1/queue-${index + 1}.png`,
      metadata: index === 0 ? { internal: 'media-job-artifact' } : { jobId: `job-${index + 1}` },
    }));
    model.file.findMany.mockResolvedValue([]).mockResolvedValueOnce(rows);
    model.file.updateMany.mockResolvedValue({ count: 1 });
    (service as any)._aiSettingsService = {
      getMediaJobById: vi.fn().mockResolvedValue(null),
      updateMediaJob: vi.fn().mockResolvedValue(undefined),
    };
    const deleteFile = vi.spyOn(service, 'deleteFile')
      .mockRejectedValueOnce(new Error('storage unavailable'))
      .mockResolvedValue(undefined);

    await expect(service.purgeExpiredMediaQueueArtifacts(now)).resolves.toBe(24);

    expect(deleteFile).toHaveBeenCalledTimes(25);
    expect(model.file.findMany).toHaveBeenCalledTimes(2);
    expect(model.file.findMany.mock.calls[1][0].where.id).toEqual({ gt: 'queue-25' });
    expect(model.file.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: 'queue-1', purgeClaimedAt: { not: null } }),
      data: {
        metadata: expect.objectContaining({
          queuePurgeAttempts: 1,
          queuePurgeRetryAt: '2026-12-22T00:05:00.000Z',
        }),
      },
    }));
  });

  it('deletes an expired queue artifact without a job id', async () => {
    const removeFile = vi.fn().mockResolvedValue(undefined);
    const { service, model } = makePurgeService(removeFile);
    const now = new Date('2026-12-22T00:00:00Z');
    model.file.findMany.mockResolvedValue([]).mockResolvedValueOnce([
      {
        id: 'queue-1',
        organizationId: 'org-1',
        path: '/uploads/org-1/queue.png',
        metadata: { internal: 'media-job-artifact' },
      },
    ]);
    model.file.updateMany.mockResolvedValue({ count: 1 });
    const deleteFile = vi.spyOn(service, 'deleteFile').mockResolvedValue(undefined);

    await expect(service.purgeExpiredMediaQueueArtifacts(now)).resolves.toBe(1);

    expect(deleteFile).toHaveBeenCalledWith('org-1', 'queue-1');
  });

  it('expires the primary job artifact when its job plan cannot be parsed', async () => {
    const removeFile = vi.fn().mockResolvedValue(undefined);
    const { service, model } = makePurgeService(removeFile);
    const now = new Date('2026-12-22T00:00:00Z');
    const path = '/uploads/org-1/queue.png';
    model.file.findMany.mockResolvedValue([]).mockResolvedValueOnce([
      { id: 'queue-1', organizationId: 'org-1', path, metadata: { jobId: 'job-1' } },
    ]);
    model.file.updateMany.mockResolvedValue({ count: 1 });
    const aiSettings = {
      getMediaJobById: vi.fn().mockResolvedValue({
        artifactUrl: path,
        extraArtifactsJson: '{malformed',
      }),
      updateMediaJob: vi.fn().mockResolvedValue(undefined),
    };
    (service as any)._aiSettingsService = aiSettings;
    const deleteFile = vi.spyOn(service, 'deleteFile').mockResolvedValue(undefined);

    await expect(service.purgeExpiredMediaQueueArtifacts(now)).resolves.toBe(1);

    expect(aiSettings.updateMediaJob).toHaveBeenCalledWith('org-1', 'job-1', {
      artifactUrl: null,
      status: 'expired',
      error: 'Artifact expired',
    });
    expect(deleteFile).toHaveBeenCalledWith('org-1', 'queue-1');
  });

  it('backs off without deleting the queue artifact when the job update fails', async () => {
    const removeFile = vi.fn().mockResolvedValue(undefined);
    const { service, model } = makePurgeService(removeFile);
    const now = new Date('2026-12-22T00:00:00Z');
    const path = '/uploads/org-1/queue.png';
    model.file.findMany.mockResolvedValue([]).mockResolvedValueOnce([
      { id: 'queue-1', organizationId: 'org-1', path, metadata: { jobId: 'job-1' } },
    ]);
    model.file.updateMany.mockResolvedValue({ count: 1 });
    const aiSettings = {
      getMediaJobById: vi.fn().mockResolvedValue({
        artifactUrl: path,
        extraArtifactsJson: null,
      }),
      updateMediaJob: vi.fn().mockRejectedValue(new Error('database unavailable')),
    };
    (service as any)._aiSettingsService = aiSettings;
    const deleteFile = vi.spyOn(service, 'deleteFile').mockResolvedValue(undefined);

    await expect(service.purgeExpiredMediaQueueArtifacts(now)).resolves.toBe(0);

    expect(deleteFile).not.toHaveBeenCalled();
    expect(model.file.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: 'queue-1', purgeClaimedAt: { not: null } }),
      data: {
        metadata: {
          jobId: 'job-1',
          queuePurgeAttempts: 1,
          queuePurgeRetryAt: '2026-12-22T00:05:00.000Z',
        },
      },
    });
  });

  it('logs expired queue artifacts left for a later run', async () => {
    const removeFile = vi.fn().mockResolvedValue(undefined);
    const { service, model } = makePurgeService(removeFile);
    model.file.findMany.mockResolvedValue([]);
    model.file.count.mockResolvedValue(4);
    const warn = vi.spyOn((service as any)._logger, 'warn').mockImplementation(() => {});

    await expect(service.purgeExpiredMediaQueueArtifacts()).resolves.toBe(0);

    expect(warn).toHaveBeenCalledWith(
      'Media queue artifact purge removed 0 row(s); 4 expired row(s) remain'
    );
  });

  it('removes each storage object before hard-deleting the expired row', async () => {
    const removeFile = vi.fn().mockResolvedValue(undefined);
    const { service, model, resolveAdapterForFile } = makePurgeService(removeFile);
    model.file.findMany
      .mockResolvedValueOnce([
        {
          id: 'f1',
          organizationId: 'org-1',
          folderId: 'folder-1',
          storageProviderId: 'r2-1',
          path: 'org-1/a.png',
        },
        {
          id: 'f2',
          organizationId: 'org-2',
          folderId: null,
          storageProviderId: null,
          path: 'https://cdn.example.com/b.png',
        },
      ])
      .mockResolvedValue([]);
    model.file.deleteMany.mockResolvedValue({ count: 1 });

    await expect(service.purgeSoftDeletedFiles(cutoff)).resolves.toBe(2);

    expect(resolveAdapterForFile).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ storageProviderId: 'r2-1' }),
      'org-1'
    );
    expect(resolveAdapterForFile).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ storageProviderId: null }),
      'org-2'
    );
    expect(removeFile).toHaveBeenNthCalledWith(1, 'org-1/a.png');
    expect(removeFile).toHaveBeenNthCalledWith(2, 'https://cdn.example.com/b.png');
    expect(model.file.deleteMany).toHaveBeenNthCalledWith(1, {
      where: {
        id: 'f1',
        organizationId: 'org-1',
        deletedAt: { not: null, lt: cutoff },
        purgeClaimedAt: { not: null },
      },
    });
    expect(model.file.deleteMany).toHaveBeenNthCalledWith(2, {
      where: {
        id: 'f2',
        organizationId: 'org-2',
        deletedAt: { not: null, lt: cutoff },
        purgeClaimedAt: { not: null },
      },
    });
  });

  it('skips removing a shared-base path outside the org namespace and still deletes the row', async () => {
    const removeFile = vi.fn().mockResolvedValue(undefined);
    const { fileRepo, model } = makeRepo();
    mockPurgeFindFirst(model);
    model.file.findMany
      .mockResolvedValueOnce([
        {
          id: 'f1',
          organizationId: 'org-1',
          folderId: null,
          storageProviderId: null,
          path: 'https://app.example.com/uploads/org-2/secret.png',
          thumbnail: null,
        },
      ])
      .mockResolvedValue([]);
    model.file.deleteMany.mockResolvedValue({ count: 1 });
    const resolveAdapterForFile = vi.fn().mockResolvedValue({
      adapter: { removeFile, type: 'LOCAL' },
      configId: null,
    });
    const isOrgStoragePath = vi.fn().mockResolvedValue(false);
    const service = new FileService(fileRepo, {
      resolveAdapterForFile,
      isOrgStoragePath,
    } as any);

    await expect(service.purgeSoftDeletedFiles(cutoff)).resolves.toBe(1);

    expect(isOrgStoragePath).toHaveBeenCalledWith(
      'org-1',
      'https://app.example.com/uploads/org-2/secret.png'
    );
    expect(removeFile).not.toHaveBeenCalled();
    expect(model.file.deleteMany).toHaveBeenCalledWith({
      where: {
        id: 'f1',
        organizationId: 'org-1',
        deletedAt: { not: null, lt: cutoff },
        purgeClaimedAt: { not: null },
      },
    });
  });

  it('still removes a legacy BYO-bucket object without an org namespace prefix', async () => {
    const removeFile = vi.fn().mockResolvedValue(undefined);
    const { fileRepo, model } = makeRepo();
    mockPurgeFindFirst(model);
    model.file.findMany
      .mockResolvedValueOnce([
        {
          id: 'f1',
          organizationId: 'org-1',
          folderId: null,
          storageProviderId: 'cfg-wasabi',
          path: 'https://media.s3.us-east-1.amazonaws.com/key.png',
          thumbnail: null,
        },
      ])
      .mockResolvedValue([]);
    model.file.deleteMany.mockResolvedValue({ count: 1 });
    const resolveAdapterForFile = vi.fn().mockResolvedValue({
      adapter: { removeFile, type: 'WASABI' },
      configId: 'cfg-wasabi',
    });
    const isOrgStoragePath = vi.fn().mockResolvedValue(false);
    const service = new FileService(fileRepo, {
      resolveAdapterForFile,
      isOrgStoragePath,
    } as any);

    await expect(service.purgeSoftDeletedFiles(cutoff)).resolves.toBe(1);

    expect(isOrgStoragePath).not.toHaveBeenCalled();
    expect(removeFile).toHaveBeenCalledWith(
      'https://media.s3.us-east-1.amazonaws.com/key.png'
    );
  });

  it('resolves provenance from File.storageProviderId when the row is unfiled', async () => {
    const removeFile = vi.fn().mockResolvedValue(undefined);
    const { fileRepo, model } = makeRepo();
    mockPurgeFindFirst(model);
    model.file.findMany
      .mockResolvedValueOnce([
        {
          id: 'f1',
          organizationId: 'org-1',
          folderId: null,
          storageProviderId: 'r2-1',
          path: 'https://cdn.example.com/org-1/a.png',
          thumbnail: null,
        },
      ])
      .mockResolvedValue([]);
    model.file.deleteMany.mockResolvedValue({ count: 1 });
    const resolveAdapterForFile = vi
      .fn()
      .mockResolvedValue({ adapter: { removeFile }, configId: 'r2-1' });
    const resolveAdapterForFolder = vi
      .fn()
      .mockRejectedValue(new Error('must not resolve by folder'));
    const service = new FileService(fileRepo, {
      resolveAdapterForFile,
      resolveAdapterForFolder,
    } as any);

    await expect(service.purgeSoftDeletedFiles(cutoff)).resolves.toBe(1);

    expect(resolveAdapterForFile).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'f1',
        folderId: null,
        storageProviderId: 'r2-1',
      }),
      'org-1'
    );
    expect(resolveAdapterForFolder).not.toHaveBeenCalled();
    expect(removeFile).toHaveBeenCalledWith('https://cdn.example.com/org-1/a.png');
  });

  it('keeps the row when the storage delete fails so the next sweep can retry', async () => {
    const removeFile = vi
      .fn()
      .mockRejectedValueOnce(new Error('storage down'))
      .mockResolvedValueOnce(undefined);
    const { service, model } = makePurgeService(removeFile);
    model.file.findMany
      .mockResolvedValueOnce([
        { id: 'f1', organizationId: 'org-1', folderId: null, path: 'a.png' },
        { id: 'f2', organizationId: 'org-1', folderId: null, path: 'b.png' },
      ])
      .mockResolvedValue([]);
    model.file.deleteMany.mockResolvedValue({ count: 1 });

    await expect(service.purgeSoftDeletedFiles(cutoff)).resolves.toBe(1);

    expect(model.file.deleteMany).toHaveBeenCalledTimes(1);
    expect(model.file.deleteMany).toHaveBeenCalledWith({
      where: {
        id: 'f2',
        organizationId: 'org-1',
        deletedAt: { not: null, lt: cutoff },
        purgeClaimedAt: { not: null },
      },
    });
  });

  it.each([
    ['MediaLocker wrong bucket', new Error('Bucket not found')],
    ['misrouted media base URL', new Error('Route GET:/api/media/file not found')],
    [
      'S3 missing bucket',
      Object.assign(new Error('The specified bucket does not exist'), {
        Code: 'NoSuchBucket',
      }),
    ],
  ])(
    'keeps the row when the storage delete fails with %s',
    async (_label, failure) => {
      const removeFile = vi.fn().mockRejectedValue(failure);
      const { service, model } = makePurgeService(removeFile);
      model.file.findMany
        .mockResolvedValueOnce([
          { id: 'f1', organizationId: 'org-1', folderId: null, path: 'a.png' },
        ])
        .mockResolvedValue([]);
      model.file.deleteMany.mockResolvedValue({ count: 1 });

      await expect(service.purgeSoftDeletedFiles(cutoff)).resolves.toBe(0);
      expect(model.file.deleteMany).not.toHaveBeenCalled();
    }
  );

  it('skips a row restored before its object is touched', async () => {
    const removeFile = vi.fn().mockResolvedValue(undefined);
    const { service, model, resolveAdapterForFile } =
      makePurgeService(removeFile);
    model.file.findMany
      .mockResolvedValueOnce([
        { id: 'f1', organizationId: 'org-1', folderId: null, path: 'a.png' },
      ])
      .mockResolvedValue([]);
    model.file.findFirst.mockResolvedValue(null);

    await expect(service.purgeSoftDeletedFiles(cutoff)).resolves.toBe(0);

    expect(resolveAdapterForFile).not.toHaveBeenCalled();
    expect(removeFile).not.toHaveBeenCalled();
    expect(model.file.deleteMany).not.toHaveBeenCalled();
  });

  it('treats an already-missing storage object as a successful purge', async () => {
    const removeFile = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    const { service, model } = makePurgeService(removeFile);
    model.file.findMany
      .mockResolvedValueOnce([
        { id: 'f1', organizationId: 'org-1', folderId: null, path: 'a.png' },
      ])
      .mockResolvedValue([]);
    model.file.deleteMany.mockResolvedValue({ count: 1 });

    await expect(service.purgeSoftDeletedFiles(cutoff)).resolves.toBe(1);
    expect(model.file.deleteMany).toHaveBeenCalledTimes(1);
  });

  it('does not count a row restored before the destructive write', async () => {
    const removeFile = vi.fn().mockResolvedValue(undefined);
    const { service, model } = makePurgeService(removeFile);
    model.file.findMany
      .mockResolvedValueOnce([
        { id: 'f1', organizationId: 'org-1', folderId: null, path: 'a.png' },
      ])
      .mockResolvedValue([]);
    model.file.deleteMany.mockResolvedValue({ count: 0 });

    await expect(service.purgeSoftDeletedFiles(cutoff)).resolves.toBe(0);
  });

  it('removes a separately stored thumbnail and generated poster during retention purge', async () => {
    const removeFile = vi.fn().mockResolvedValue(undefined);
    const { service, model } = makePurgeService(removeFile);
    model.file.findMany
      .mockResolvedValueOnce([
        {
          id: 'f1',
          organizationId: 'org-1',
          folderId: null,
          path: '/uploads/org/video.mp4',
          thumbnail: '/uploads/org/video-thumb.jpg',
          metadata: { generatedPosterUrl: '/uploads/org/generated.jpg' },
        },
      ])
      .mockResolvedValue([]);
    model.file.deleteMany.mockResolvedValue({ count: 1 });

    await expect(service.purgeSoftDeletedFiles(cutoff)).resolves.toBe(1);

    expect(removeFile).toHaveBeenCalledTimes(3);
    expect(removeFile).toHaveBeenCalledWith('/uploads/org/video.mp4');
    expect(removeFile).toHaveBeenCalledWith('/uploads/org/video-thumb.jpg');
    expect(removeFile).toHaveBeenCalledWith('/uploads/org/generated.jpg');
    expect(model.file.deleteMany).toHaveBeenCalledTimes(1);
  });

  it('removes a retained original TIFF during retention purge', async () => {
    const removeFile = vi.fn().mockResolvedValue(undefined);
    const { service, model } = makePurgeService(removeFile);
    model.file.findMany
      .mockResolvedValueOnce([
        {
          id: 'f1',
          organizationId: 'org-1',
          folderId: null,
          path: '/uploads/org/scan.png',
          metadata: {
            mimeType: 'image/png',
            originalTiffPath: '/uploads/org/scan.tif',
          },
        },
      ])
      .mockResolvedValue([]);
    model.file.deleteMany.mockResolvedValue({ count: 1 });

    await expect(service.purgeSoftDeletedFiles(cutoff)).resolves.toBe(1);

    expect(removeFile).toHaveBeenCalledTimes(2);
    expect(removeFile).toHaveBeenCalledWith('/uploads/org/scan.png');
    expect(removeFile).toHaveBeenCalledWith('/uploads/org/scan.tif');
    expect(model.file.deleteMany).toHaveBeenCalledTimes(1);
  });

  it('routes moved thumbnails and posters to the provider that holds them during retention purge', async () => {
    const byoRemove = vi.fn().mockResolvedValue(undefined);
    const baseRemove = vi.fn().mockResolvedValue(undefined);
    const byoAdapter = { removeFile: byoRemove, type: 'S3' };
    const baseAdapter = { removeFile: baseRemove, type: 'LOCAL' };
    const resolveAdapterForFile = vi
      .fn()
      .mockImplementation(async (file: { storageProviderId?: string | null }) =>
        file.storageProviderId
          ? { adapter: byoAdapter, configId: file.storageProviderId }
          : { adapter: baseAdapter, configId: null }
      );
    const resolveStorageConfigIdsForPaths = vi
      .fn()
      .mockImplementation(async (_org: string, paths: string[]) => {
        const result = new Map<string, string | null>();
        for (const path of paths) {
          if (path.startsWith('/uploads/org-1/')) result.set(path, null);
          if (path.startsWith('https://byo.example.com/')) result.set(path, 'byo-1');
        }
        return result;
      });
    const { fileRepo, model } = makeRepo();
    mockPurgeFindFirst(model);
    model.file.findMany
      .mockResolvedValueOnce([
        {
          id: 'f-byo-primary',
          organizationId: 'org-1',
          folderId: null,
          storageProviderId: 'byo-1',
          path: 'https://byo.example.com/org-1/video.mp4',
          thumbnail: '/uploads/org-1/thumb.jpg',
          metadata: { generatedPosterUrl: '/uploads/org-1/poster.jpg' },
        },
        {
          id: 'f-base-primary',
          organizationId: 'org-1',
          folderId: null,
          storageProviderId: null,
          path: 'https://app.postmill.ai/uploads/org-1/video2.mp4',
          thumbnail: 'https://byo.example.com/thumb2.jpg',
          metadata: { generatedPosterUrl: 'https://byo.example.com/poster2.jpg' },
        },
      ])
      .mockResolvedValue([]);
    model.file.deleteMany.mockResolvedValue({ count: 1 });
    const service = new FileService(fileRepo, {
      resolveAdapterForFile,
      resolveStorageConfigIdsForPaths,
      isOrgStoragePath: vi.fn().mockResolvedValue(true),
    } as any);

    await expect(service.purgeSoftDeletedFiles(cutoff)).resolves.toBe(2);

    expect(byoRemove).toHaveBeenCalledWith('https://byo.example.com/org-1/video.mp4');
    expect(byoRemove).toHaveBeenCalledWith('https://byo.example.com/thumb2.jpg');
    expect(byoRemove).toHaveBeenCalledWith('https://byo.example.com/poster2.jpg');
    expect(baseRemove).toHaveBeenCalledWith('/uploads/org-1/thumb.jpg');
    expect(baseRemove).toHaveBeenCalledWith('/uploads/org-1/poster.jpg');
    expect(baseRemove).toHaveBeenCalledWith('https://app.postmill.ai/uploads/org-1/video2.mp4');
    expect(byoRemove).not.toHaveBeenCalledWith('/uploads/org-1/thumb.jpg');
    expect(baseRemove).not.toHaveBeenCalledWith('https://byo.example.com/thumb2.jpg');
    expect(model.file.deleteMany).toHaveBeenCalledTimes(2);
  });

  it('keeps affected rows for retry when secondary owner resolution fails during retention purge', async () => {
    const removeFile = vi.fn().mockResolvedValue(undefined);
    const { fileRepo, model } = makeRepo();
    mockPurgeFindFirst(model);
    model.file.findMany
      .mockResolvedValueOnce([
        {
          id: 'f-with-thumb',
          organizationId: 'org-1',
          folderId: null,
          storageProviderId: null,
          path: '/uploads/org-1/video.mp4',
          thumbnail: '/uploads/org-1/thumb.jpg',
        },
        {
          id: 'f-plain',
          organizationId: 'org-2',
          folderId: null,
          storageProviderId: null,
          path: 'plain.png',
        },
      ])
      .mockResolvedValue([]);
    model.file.deleteMany.mockResolvedValue({ count: 1 });
    const resolveStorageConfigIdsForPaths = vi
      .fn()
      .mockRejectedValue(new Error('config lookup unavailable'));
    const service = new FileService(fileRepo, {
      resolveAdapterForFile: vi.fn().mockResolvedValue({
        adapter: { removeFile, type: 'LOCAL' },
        configId: null,
      }),
      resolveStorageConfigIdsForPaths,
      isOrgStoragePath: vi.fn().mockResolvedValue(true),
    } as any);

    await expect(service.purgeSoftDeletedFiles(cutoff)).resolves.toBe(1);

    expect(removeFile).not.toHaveBeenCalledWith('/uploads/org-1/video.mp4');
    expect(removeFile).toHaveBeenCalledWith('plain.png');
    expect(model.file.deleteMany).toHaveBeenCalledTimes(1);
    expect(model.file.deleteMany).toHaveBeenCalledWith({
      where: {
        id: 'f-plain',
        organizationId: 'org-2',
        deletedAt: { not: null, lt: cutoff },
        purgeClaimedAt: { not: null },
      },
    });
  });

  it('preserves objects referenced as path or thumbnail by another File row during retention purge', async () => {
    const removeFile = vi.fn().mockResolvedValue(undefined);
    const { service, model, referenceRows } = makePurgeService(removeFile);
    referenceRows.push(
      { path: '/uploads/org/other.mp4', thumbnail: '/uploads/org/image.png' },
      { path: '/uploads/org/thumb.jpg', thumbnail: null }
    );
    model.file.findMany
      .mockResolvedValueOnce([
        {
          id: 'f1',
          organizationId: 'org-1',
          folderId: null,
          path: '/uploads/org/image.png',
          thumbnail: '/uploads/org/thumb.jpg',
          metadata: { generatedPosterUrl: '/uploads/org/generated.jpg' },
        },
      ])
      .mockResolvedValue([]);
    model.file.deleteMany.mockResolvedValue({ count: 1 });

    await expect(service.purgeSoftDeletedFiles(cutoff)).resolves.toBe(1);

    expect(removeFile).toHaveBeenCalledTimes(1);
    expect(removeFile).toHaveBeenCalledWith('/uploads/org/generated.jpg');
    expect(model.file.deleteMany).toHaveBeenCalledTimes(1);
  });

  it('preserves a generated poster referenced by an alias row in another organization during retention purge', async () => {
    const removeFile = vi.fn().mockResolvedValue(undefined);
    const { service, model, referenceRows } = makePurgeService(removeFile);
    referenceRows.push({
      id: 'foreign-alias-row',
      organizationId: 'org-2',
      path: '/uploads/org/other.mp4',
      thumbnail: null,
      metadata: {
        generatedPosterUrl: '/uploads/org/./generated.jpg?cache=1',
      },
    });
    model.file.findMany
      .mockResolvedValueOnce([
        {
          id: 'f1',
          organizationId: 'org-1',
          folderId: null,
          path: '/uploads/org/video.mp4',
          thumbnail: '/uploads/org/thumb.jpg',
          metadata: { generatedPosterUrl: '/uploads/org/generated.jpg' },
        },
      ])
      .mockResolvedValue([]);
    model.file.deleteMany.mockResolvedValue({ count: 1 });

    await expect(service.purgeSoftDeletedFiles(cutoff)).resolves.toBe(1);

    expect(removeFile).toHaveBeenCalledTimes(2);
    expect(removeFile).toHaveBeenCalledWith('/uploads/org/video.mp4');
    expect(removeFile).toHaveBeenCalledWith('/uploads/org/thumb.jpg');
    expect(removeFile).not.toHaveBeenCalledWith('/uploads/org/generated.jpg');
    expect(model.file.deleteMany).toHaveBeenCalledTimes(1);
  });

  it('keeps the row unclaimed and undeleted during retention purge on a stale-identity guard', async () => {
    const removeFile = vi.fn().mockResolvedValue(undefined);
    const { service, model } = makePurgeService(removeFile);
    model.file.findFirst.mockImplementation(async (args: any) => {
      if (args?.where?.deletedAt) return { id: 'still-trashed' };
      if (args?.where?.NOT) return { id: 'legacy-row' };
      return null;
    });
    model.file.findMany
      .mockResolvedValueOnce([
        {
          id: 'f1',
          organizationId: 'org-1',
          folderId: null,
          path: '/uploads/org/image.png',
          thumbnail: null,
        },
      ])
      .mockResolvedValue([]);
    model.file.deleteMany.mockResolvedValue({ count: 1 });

    await expect(service.purgeSoftDeletedFiles(cutoff)).resolves.toBe(0);
    expect(removeFile).not.toHaveBeenCalled();
    expect(model.file.updateMany).not.toHaveBeenCalled();
    expect(model.file.deleteMany).not.toHaveBeenCalled();
  });

  it('keeps the row unclaimed and undeleted during retention purge on an unresolved-identity guard', async () => {
    const removeFile = vi.fn().mockResolvedValue(undefined);
    const { service, model } = makePurgeService(removeFile);
    model.file.findFirst.mockImplementation(async (args: any) => {
      if (args?.where?.deletedAt) return { id: 'still-trashed' };
      if (args?.where?.NOT) return null;
      if (args?.where?.storageIdentityKeys?.has === 'unresolved') {
        return { id: 'unresolved-row' };
      }
      return null;
    });
    model.file.findMany
      .mockResolvedValueOnce([
        {
          id: 'f1',
          organizationId: 'org-1',
          folderId: null,
          path: '/uploads/org/image.png',
          thumbnail: null,
        },
      ])
      .mockResolvedValue([]);
    model.file.deleteMany.mockResolvedValue({ count: 1 });

    await expect(service.purgeSoftDeletedFiles(cutoff)).resolves.toBe(0);
    expect(removeFile).not.toHaveBeenCalled();
    expect(model.file.updateMany).not.toHaveBeenCalled();
    expect(model.file.deleteMany).not.toHaveBeenCalled();
  });

  it('keeps the row when thumbnail removal fails during retention purge', async () => {
    const removeFile = vi.fn().mockImplementation(async (storagePath: string) => {
      if (storagePath === '/uploads/org/video-thumb.jpg') {
        throw new Error('storage down');
      }
    });
    const { service, model } = makePurgeService(removeFile);
    model.file.findMany
      .mockResolvedValueOnce([
        {
          id: 'f1',
          organizationId: 'org-1',
          folderId: null,
          path: '/uploads/org/video.mp4',
          thumbnail: '/uploads/org/video-thumb.jpg',
        },
      ])
      .mockResolvedValue([]);
    model.file.deleteMany.mockResolvedValue({ count: 1 });

    await expect(service.purgeSoftDeletedFiles(cutoff)).resolves.toBe(0);

    expect(model.file.deleteMany).not.toHaveBeenCalled();
  });

  it('treats an already-absent thumbnail as a successful purge', async () => {
    const removeFile = vi.fn().mockImplementation(async (storagePath: string) => {
      if (storagePath === '/uploads/org/video-thumb.jpg') {
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      }
    });
    const { service, model } = makePurgeService(removeFile);
    model.file.findMany
      .mockResolvedValueOnce([
        {
          id: 'f1',
          organizationId: 'org-1',
          folderId: null,
          path: '/uploads/org/video.mp4',
          thumbnail: '/uploads/org/video-thumb.jpg',
        },
      ])
      .mockResolvedValue([]);
    model.file.deleteMany.mockResolvedValue({ count: 1 });

    await expect(service.purgeSoftDeletedFiles(cutoff)).resolves.toBe(1);
    expect(model.file.deleteMany).toHaveBeenCalledTimes(1);
  });

  it('claims the row before deleting objects and leaves it non-restorable after partial deletion', async () => {
    const events: string[] = [];
    const removeFile = vi.fn().mockImplementation(async (storagePath: string) => {
      events.push(`remove:${storagePath}`);
      if (storagePath === '/uploads/org/video-thumb.jpg') {
        throw new Error('storage down');
      }
    });
    const { service, model } = makePurgeService(removeFile);
    model.file.updateMany.mockImplementation(async () => {
      events.push('claim');
      return { count: 1 };
    });
    model.file.findMany
      .mockResolvedValueOnce([
        {
          id: 'f1',
          organizationId: 'org-1',
          folderId: null,
          path: '/uploads/org/video.mp4',
          thumbnail: '/uploads/org/video-thumb.jpg',
        },
      ])
      .mockResolvedValue([]);
    model.file.deleteMany.mockResolvedValue({ count: 1 });

    await expect(service.purgeSoftDeletedFiles(cutoff)).resolves.toBe(0);

    expect(events).toEqual([
      'claim',
      'remove:/uploads/org/video.mp4',
      'remove:/uploads/org/video-thumb.jpg',
    ]);
    expect(model.file.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'f1',
        organizationId: 'org-1',
        deletedAt: { not: null, lt: cutoff },
        purgeClaimedAt: null,
      },
      data: { purgeClaimedAt: expect.any(Date) },
    });
    expect(model.file.deleteMany).not.toHaveBeenCalled();

    // The failed purge left the claim persisted, so restore must refuse it.
    model.file.findUnique.mockResolvedValue({
      id: 'f1',
      deletedAt: new Date('2026-08-01'),
      purgeClaimedAt: new Date(),
    });
    await expect(service.restore('f1', 'org-1')).rejects.toMatchObject({
      status: 409,
    });
  });

  it('retries a row already claimed by an interrupted sweep without re-claiming it', async () => {
    const removeFile = vi.fn().mockResolvedValue(undefined);
    const { service, model } = makePurgeService(removeFile);
    model.file.updateMany.mockResolvedValue({ count: 0 });
    mockStorageReferenceRows(model, [], async (args: any) => {
      if (args?.where?.purgeClaimedAt) return { id: 'f1' };
      if (args?.where?.deletedAt) return { id: 'still-trashed' };
      return null;
    });
    model.file.findMany
      .mockResolvedValueOnce([
        { id: 'f1', organizationId: 'org-1', folderId: null, path: 'a.png' },
      ])
      .mockResolvedValue([]);
    model.file.deleteMany.mockResolvedValue({ count: 1 });

    await expect(service.purgeSoftDeletedFiles(cutoff)).resolves.toBe(1);
    expect(removeFile).toHaveBeenCalledWith('a.png');
    expect(model.file.deleteMany).toHaveBeenCalledTimes(1);
  });

  it('skips deleting objects when the claim loses to a concurrent restore', async () => {
    const removeFile = vi.fn().mockResolvedValue(undefined);
    const { service, model } = makePurgeService(removeFile);
    model.file.updateMany.mockResolvedValue({ count: 0 });
    mockStorageReferenceRows(model, [], async (args: any) => {
      if (args?.where?.purgeClaimedAt) return null;
      if (args?.where?.deletedAt) return { id: 'still-trashed' };
      return null;
    });
    model.file.findMany
      .mockResolvedValueOnce([
        { id: 'f1', organizationId: 'org-1', folderId: null, path: 'a.png' },
      ])
      .mockResolvedValue([]);

    await expect(service.purgeSoftDeletedFiles(cutoff)).resolves.toBe(0);
    expect(removeFile).not.toHaveBeenCalled();
    expect(model.file.deleteMany).not.toHaveBeenCalled();
  });

  it('advances the id cursor past a full page that failed to purge', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const removeFile = vi.fn().mockRejectedValue(new Error('storage down'));
    const { service, model } = makePurgeService(removeFile);
    const fullPage = Array.from({ length: 500 }, (_, i) => ({
      id: `f-${String(i).padStart(3, '0')}`,
      organizationId: 'org-1',
      folderId: null,
      path: `p-${i}.png`,
    }));
    model.file.findMany.mockImplementation(async (args: any) => {
      if (!args?.where?.deletedAt) return [];
      const pageCalls = model.file.findMany.mock.calls.filter(
        (call: any[]) => call[0]?.where?.deletedAt
      );
      return pageCalls.length === 1 ? fullPage : [];
    });
    model.file.deleteMany.mockResolvedValue({ count: 0 });

    await expect(service.purgeSoftDeletedFiles(cutoff)).resolves.toBe(0);

    const pageCalls = model.file.findMany.mock.calls.filter(
      (call: any[]) => call[0]?.where?.deletedAt
    );
    expect(pageCalls).toHaveLength(2);
    expect(pageCalls[1][0]).toEqual(
      expect.objectContaining({
        where: {
          deletedAt: { not: null, lt: cutoff },
          id: { gt: 'f-499' },
        },
      })
    );
    warn.mockRestore();
  });
});

describe('FileService — scoped storage reference identities (KAN-2486)', () => {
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
    [
      'another organization with a URL alias',
      'org-2',
      '/uploads/org-1/dir-a/shared.png',
      'https://app.example.com/uploads/org-2/dir-a/shared.png',
    ],
  ])(
    'permanent delete removes bytes when a row in %s only shares the basename',
    async (_label, otherOrg, targetPath, otherPath) => {
      const { fileRepo, model } = makeRepo();
      model.file.findUnique.mockResolvedValue({
        id: 'file-1',
        organizationId: 'org-1',
        folderId: null,
        path: targetPath,
        thumbnail: null,
        metadata: null,
        deletedAt: new Date('2026-01-01'),
      });
      model.file.delete.mockResolvedValue({ id: 'file-1' });
      mockStorageReferenceRows(model, [
        {
          id: 'foreign-row',
          organizationId: otherOrg,
          path: otherPath,
          thumbnail: null,
          metadata: null,
        },
      ]);
      const removeFile = vi.fn().mockResolvedValue(undefined);
      const service = new FileService(fileRepo, {
        resolveAdapterForFile: vi.fn().mockResolvedValue({
          adapter: { removeFile, type: 'LOCAL' },
          configId: null,
        }),
        isOrgStoragePath: vi.fn().mockResolvedValue(true),
      } as any);

      await expect(service.deleteFile('org-1', 'file-1')).resolves.toEqual({
        id: 'file-1',
      });

      expect(removeFile).toHaveBeenCalledWith(targetPath);
      expect(model.file.delete).toHaveBeenCalledWith({
        where: { id: 'file-1', organizationId: 'org-1' },
      });
    }
  );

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
    'retention purge removes bytes when a row in %s only shares the basename',
    async (_label, otherOrg, targetPath, otherPath) => {
      const { fileRepo, model } = makeRepo();
      const cutoff = new Date('2026-09-01T00:00:00Z');
      mockStorageReferenceRows(
        model,
        [
          {
            id: 'foreign-row',
            organizationId: otherOrg,
            path: otherPath,
            thumbnail: null,
            metadata: null,
          },
        ],
        async (args: any) => {
          if (args?.where?.deletedAt) return { id: 'file-1' };
          return null;
        }
      );
      model.file.findMany
        .mockResolvedValueOnce([
          {
            id: 'file-1',
            organizationId: 'org-1',
            folderId: null,
            storageProviderId: null,
            path: targetPath,
            thumbnail: null,
            metadata: null,
          },
        ])
        .mockResolvedValue([]);
      model.file.deleteMany.mockResolvedValue({ count: 1 });
      const removeFile = vi.fn().mockResolvedValue(undefined);
      const service = new FileService(fileRepo, {
        resolveAdapterForFile: vi.fn().mockResolvedValue({
          adapter: { removeFile, type: 'LOCAL' },
          configId: null,
        }),
        isOrgStoragePath: vi.fn().mockResolvedValue(true),
      } as any);

      await expect(service.purgeSoftDeletedFiles(cutoff)).resolves.toBe(1);

      expect(removeFile).toHaveBeenCalledWith(targetPath);
      expect(model.file.deleteMany).toHaveBeenCalledTimes(1);
    }
  );

  it.each([
    [
      'primary on P, thumbnail on Q',
      {
        primaryId: 'P',
        secondaryId: 'Q',
        primaryPath: 'https://cdn-p.example.com/org-1/video.mp4',
        secondaryPath: 'https://cdn-q.example.com/dir/shared-thumb.png',
        referencePath: 'https://cdn-q.example.com/shared-thumb.png',
        referenceProviderId: 'Q',
      },
    ],
    [
      'primary on Q, thumbnail on P',
      {
        primaryId: 'Q',
        secondaryId: 'P',
        primaryPath: 'https://cdn-q.example.com/org-1/video.mp4',
        secondaryPath: 'https://cdn-p.example.com/dir/shared-thumb.png',
        referencePath: 'https://cdn-p.example.com/shared-thumb.png',
        referenceProviderId: 'P',
      },
    ],
  ])(
    'permanent delete resolves each secondary object to its owning provider (%s)',
    async (_label, config) => {
      const { fileRepo, model } = makeRepo();
      model.file.findUnique.mockResolvedValue({
        id: 'file-1',
        organizationId: 'org-1',
        folderId: null,
        path: config.primaryPath,
        thumbnail: config.secondaryPath,
        metadata: null,
        storageProviderId: config.primaryId,
        deletedAt: new Date('2026-01-01'),
      });
      model.file.delete.mockResolvedValue({ id: 'file-1' });
      mockStorageReferenceRows(model, [
        {
          id: 'foreign-q-alias',
          organizationId: 'org-2',
          path: config.referencePath,
          thumbnail: null,
          metadata: null,
          storageProviderId: config.referenceProviderId,
        },
      ]);
      const adapters = {
        P: { type: 'S3', removeFile: vi.fn().mockResolvedValue(undefined) },
        Q: { type: 'S3', removeFile: vi.fn().mockResolvedValue(undefined) },
      } as const;
      const resolveAdapterForFile = vi
        .fn()
        .mockImplementation(async (file: { storageProviderId?: string | null }) => {
          const configId = file.storageProviderId ?? null;
          return {
            adapter: configId ? adapters[configId as 'P' | 'Q'] : adapters.P,
            configId,
          };
        });
      const resolveStorageConfigIdsForPaths = vi.fn().mockResolvedValue(
        new Map<string, string | null>([[config.secondaryPath, config.secondaryId]])
      );
      const service = new FileService(fileRepo, {
        resolveAdapterForFile,
        resolveStorageConfigIdsForPaths,
        isOrgStoragePath: vi.fn().mockResolvedValue(true),
      } as any);

      await expect(service.deleteFile('org-1', 'file-1')).resolves.toEqual({
        id: 'file-1',
      });

      expect(
        adapters[config.primaryId as 'P' | 'Q'].removeFile
      ).toHaveBeenCalledTimes(1);
      expect(
        adapters[config.primaryId as 'P' | 'Q'].removeFile
      ).toHaveBeenCalledWith(config.primaryPath);
      expect(
        adapters[config.secondaryId as 'P' | 'Q'].removeFile
      ).not.toHaveBeenCalled();
      expect(model.file.delete).toHaveBeenCalled();
    }
  );

  it.each([
    [
      'primary on P, thumbnail on Q',
      {
        primaryId: 'P',
        secondaryId: 'Q',
        primaryPath: 'https://cdn-p.example.com/org-1/video.mp4',
        secondaryPath: 'https://cdn-q.example.com/dir/shared-thumb.png',
        referencePath: 'https://cdn-q.example.com/shared-thumb.png',
        referenceProviderId: 'Q',
      },
    ],
    [
      'primary on Q, thumbnail on P',
      {
        primaryId: 'Q',
        secondaryId: 'P',
        primaryPath: 'https://cdn-q.example.com/org-1/video.mp4',
        secondaryPath: 'https://cdn-p.example.com/dir/shared-thumb.png',
        referencePath: 'https://cdn-p.example.com/shared-thumb.png',
        referenceProviderId: 'P',
      },
    ],
  ])(
    'retention purge resolves each secondary object to its owning provider (%s)',
    async (_label, config) => {
      const cutoff = new Date('2026-09-01T00:00:00Z');
      const { fileRepo, model } = makeRepo();
      mockStorageReferenceRows(
        model,
        [
          {
            id: 'foreign-q-alias',
            organizationId: 'org-2',
            path: config.referencePath,
            thumbnail: null,
            metadata: null,
            storageProviderId: config.referenceProviderId,
          },
        ],
        async (args: any) => {
          if (args?.where?.deletedAt) return { id: 'file-1' };
          return null;
        }
      );
      model.file.findMany
        .mockResolvedValueOnce([
          {
            id: 'file-1',
            organizationId: 'org-1',
            folderId: null,
            storageProviderId: config.primaryId,
            path: config.primaryPath,
            thumbnail: config.secondaryPath,
            metadata: null,
          },
        ])
        .mockResolvedValue([]);
      model.file.deleteMany.mockResolvedValue({ count: 1 });
      const adapters = {
        P: { type: 'S3', removeFile: vi.fn().mockResolvedValue(undefined) },
        Q: { type: 'S3', removeFile: vi.fn().mockResolvedValue(undefined) },
      } as const;
      const resolveAdapterForFile = vi
        .fn()
        .mockImplementation(async (file: { storageProviderId?: string | null }) => {
          const configId = file.storageProviderId ?? null;
          return {
            adapter: configId ? adapters[configId as 'P' | 'Q'] : adapters.P,
            configId,
          };
        });
      const resolveStorageConfigIdsForPaths = vi.fn().mockResolvedValue(
        new Map<string, string | null>([[config.secondaryPath, config.secondaryId]])
      );
      const service = new FileService(fileRepo, {
        resolveAdapterForFile,
        resolveStorageConfigIdsForPaths,
        isOrgStoragePath: vi.fn().mockResolvedValue(true),
      } as any);

      await expect(service.purgeSoftDeletedFiles(cutoff)).resolves.toBe(1);

      expect(
        adapters[config.primaryId as 'P' | 'Q'].removeFile
      ).toHaveBeenCalledTimes(1);
      expect(
        adapters[config.primaryId as 'P' | 'Q'].removeFile
      ).toHaveBeenCalledWith(config.primaryPath);
      expect(
        adapters[config.secondaryId as 'P' | 'Q'].removeFile
      ).not.toHaveBeenCalled();
      expect(model.file.deleteMany).toHaveBeenCalledTimes(1);
    }
  );

  it('permanent delete preserves a shared-bucket secondary object referenced through another org config alias', async () => {
    const endpoint = 'https://acct.r2.cloudflarestorage.com';
    const sharedConfig = { type: 'S3', bucket: 'bucket-a', endpoint };
    const { fileRepo, model } = makeRepo();
    const primaryPath = 'https://cdn-p.example.com/org-1/video.mp4';
    const thumbnailPath = `${endpoint}/bucket-a/dir/shared-thumb.png`;
    model.file.findUnique.mockResolvedValue({
      id: 'file-1',
      organizationId: 'org-1',
      folderId: null,
      path: primaryPath,
      thumbnail: thumbnailPath,
      metadata: null,
      storageProviderId: 'P',
      deletedAt: new Date('2026-01-01'),
    });
    model.file.delete.mockResolvedValue({ id: 'file-1' });
    mockStorageReferenceRows(model, [
      {
        id: 'foreign-shared-bucket',
        organizationId: 'org-2',
        path: `${endpoint}/bucket-a/shared-thumb.png`,
        thumbnail: null,
        metadata: null,
        storageProviderId: 'Q2',
        storageConfig: sharedConfig,
      },
    ]);
    const pRemove = vi.fn().mockResolvedValue(undefined);
    const qRemove = vi.fn().mockResolvedValue(undefined);
    const adapters = {
      P: { type: 'S3', removeFile: pRemove },
      Q: { type: 'S3', removeFile: qRemove },
    } as const;
    const resolveAdapterForFile = vi
      .fn()
      .mockImplementation(async (file: { storageProviderId?: string | null }) => {
        const configId = file.storageProviderId ?? null;
        return { adapter: adapters[configId as 'P' | 'Q'], configId };
      });
    const service = new FileService(fileRepo, {
      resolveAdapterForFile,
      resolveStorageConfigIdsForPaths: vi
        .fn()
        .mockResolvedValue(new Map([[thumbnailPath, 'Q']])),
      getStorageIdentityMetadataForConfigs: vi.fn().mockResolvedValue(
        new Map([
          [
            'P',
            {
              type: 'S3',
              bucket: 'p-bucket',
              endpoint: 'https://cdn-p.example.com',
            },
          ],
          ['Q', sharedConfig],
        ])
      ),
      isOrgStoragePath: vi.fn().mockResolvedValue(true),
    } as any);

    await expect(service.deleteFile('org-1', 'file-1')).resolves.toEqual({
      id: 'file-1',
    });

    expect(pRemove).toHaveBeenCalledWith(primaryPath);
    expect(qRemove).not.toHaveBeenCalled();
    expect(model.file.delete).toHaveBeenCalled();
  });

  it('retention purge preserves a shared-bucket secondary object referenced through another org config alias', async () => {
    const endpoint = 'https://acct.r2.cloudflarestorage.com';
    const sharedConfig = { type: 'S3', bucket: 'bucket-a', endpoint };
    const cutoff = new Date('2026-09-01T00:00:00Z');
    const { fileRepo, model } = makeRepo();
    const primaryPath = 'https://cdn-p.example.com/org-1/video.mp4';
    const thumbnailPath = `${endpoint}/bucket-a/dir/shared-thumb.png`;
    mockStorageReferenceRows(
      model,
      [
        {
          id: 'foreign-shared-bucket',
          organizationId: 'org-2',
          path: `${endpoint}/bucket-a/shared-thumb.png`,
          thumbnail: null,
          metadata: null,
          storageProviderId: 'Q2',
          storageConfig: sharedConfig,
        },
      ],
      async (args: any) => {
        if (args?.where?.deletedAt) return { id: 'file-1' };
        return null;
      }
    );
    model.file.findMany
      .mockResolvedValueOnce([
        {
          id: 'file-1',
          organizationId: 'org-1',
          folderId: null,
          storageProviderId: 'P',
          path: primaryPath,
          thumbnail: thumbnailPath,
          metadata: null,
        },
      ])
      .mockResolvedValue([]);
    model.file.deleteMany.mockResolvedValue({ count: 1 });
    const pRemove = vi.fn().mockResolvedValue(undefined);
    const qRemove = vi.fn().mockResolvedValue(undefined);
    const adapters = {
      P: { type: 'S3', removeFile: pRemove },
      Q: { type: 'S3', removeFile: qRemove },
    } as const;
    const resolveAdapterForFile = vi
      .fn()
      .mockImplementation(async (file: { storageProviderId?: string | null }) => {
        const configId = file.storageProviderId ?? null;
        return { adapter: adapters[configId as 'P' | 'Q'], configId };
      });
    const service = new FileService(fileRepo, {
      resolveAdapterForFile,
      resolveStorageConfigIdsForPaths: vi
        .fn()
        .mockResolvedValue(new Map([[thumbnailPath, 'Q']])),
      getStorageIdentityMetadataForConfigs: vi.fn().mockResolvedValue(
        new Map([
          [
            'P',
            {
              type: 'S3',
              bucket: 'p-bucket',
              endpoint: 'https://cdn-p.example.com',
            },
          ],
          ['Q', sharedConfig],
        ])
      ),
      isOrgStoragePath: vi.fn().mockResolvedValue(true),
    } as any);

    await expect(service.purgeSoftDeletedFiles(cutoff)).resolves.toBe(1);

    expect(pRemove).toHaveBeenCalledWith(primaryPath);
    expect(qRemove).not.toHaveBeenCalled();
    expect(model.file.deleteMany).toHaveBeenCalledTimes(1);
  });

  it('persists secondary object provider scopes across a cross-provider move', async () => {
    const { fileRepo, model } = makeRepo();
    const oldPath = 'https://cdn-p.example.com/org-1/video.mp4';
    const thumbnail = 'https://cdn-q.example.com/thumb.jpg';
    const poster = 'https://cdn-q.example.com/poster.jpg';
    const newPath = 'https://cdn-r.example.com/org-1/new-video.mp4';
    model.file.findUnique.mockResolvedValue({
      id: 'f-1',
      folderId: 'src-folder',
      path: oldPath,
      thumbnail,
      metadata: { generatedPosterUrl: poster },
      storageProviderId: 'P',
    });
    model.file.findFirst.mockResolvedValue({
      path: oldPath,
      thumbnail,
      metadata: { generatedPosterUrl: poster },
      storageProviderId: 'P',
    });
    model.fileFolder.findFirst.mockResolvedValue({ id: 'dst-folder' });
    model.file.update.mockResolvedValue({ id: 'f-1', path: newPath });
    const srcAdapter = {
      readFile: vi.fn().mockResolvedValue(Buffer.from('bytes')),
      writeBuffer: vi.fn(),
      removeFile: vi.fn().mockResolvedValue(undefined),
      type: 'S3',
    };
    const dstAdapter = {
      readFile: vi.fn(),
      writeBuffer: vi.fn().mockResolvedValue(newPath),
      removeFile: vi.fn().mockResolvedValue(undefined),
      type: 'S3',
    };
    const service = new FileService(fileRepo, {
      resolveAdapterForFile: vi
        .fn()
        .mockResolvedValue({ adapter: srcAdapter, configId: 'P' }),
      resolveAdapterForFolderWithConfigId: vi
        .fn()
        .mockResolvedValue({ adapter: dstAdapter, configId: 'R' }),
      resolveStorageConfigIdsForPaths: vi.fn().mockResolvedValue(
        new Map<string, string | null>([
          [thumbnail, 'Q'],
          [poster, 'Q'],
        ])
      ),
      assertWithinProviderQuota: vi.fn().mockResolvedValue(undefined),
    } as any);

    await service.moveFile('org-1', 'f-1', 'dst-folder');

    const data = model.file.update.mock.calls[0][0].data;
    expect(data.storageIdentityKeys).toEqual(
      expect.arrayContaining([
        'flat:provider:R|new-video.mp4',
        'flat:provider:Q|thumb.jpg',
        'flat:provider:Q|poster.jpg',
      ])
    );
    expect(data.storageIdentityKeys).not.toContain('flat:provider:R|thumb.jpg');
    expect(data.storageIdentityKeys).not.toContain('flat:provider:P|video.mp4');
  });

  it('fails closed on permanent delete when config metadata lookup rejects', async () => {
    const endpoint = 'https://acct.r2.cloudflarestorage.com';
    const primaryPath = 'https://cdn-p.example.com/org-1/video.mp4';
    const thumbnailPath = `${endpoint}/bucket-a/dir/shared-thumb.png`;
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'file-1',
      organizationId: 'org-1',
      folderId: null,
      path: primaryPath,
      thumbnail: thumbnailPath,
      metadata: null,
      storageProviderId: 'P',
      deletedAt: new Date('2026-01-01'),
    });
    const pRemove = vi.fn().mockResolvedValue(undefined);
    const qRemove = vi.fn().mockResolvedValue(undefined);
    const adapters = {
      P: { type: 'S3', removeFile: pRemove },
      Q: { type: 'S3', removeFile: qRemove },
    } as const;
    const service = new FileService(fileRepo, {
      resolveAdapterForFile: vi
        .fn()
        .mockImplementation(async (file: { storageProviderId?: string | null }) => {
          const configId = file.storageProviderId ?? null;
          return { adapter: adapters[configId as 'P' | 'Q'], configId };
        }),
      resolveStorageConfigIdsForPaths: vi
        .fn()
        .mockResolvedValue(new Map([[thumbnailPath, 'Q']])),
      getStorageIdentityMetadataForConfigs: vi
        .fn()
        .mockRejectedValue(new Error('metadata unavailable')),
      isOrgStoragePath: vi.fn().mockResolvedValue(true),
    } as any);

    await expect(service.deleteFile('org-1', 'file-1')).rejects.toMatchObject({
      status: 503,
    });

    expect(pRemove).not.toHaveBeenCalled();
    expect(qRemove).not.toHaveBeenCalled();
    expect(model.file.delete).not.toHaveBeenCalled();
    expect(model.file.updateMany).not.toHaveBeenCalled();
  });

  it('keeps the retention row for retry when config metadata lookup rejects', async () => {
    const endpoint = 'https://acct.r2.cloudflarestorage.com';
    const primaryPath = 'https://cdn-p.example.com/org-1/video.mp4';
    const thumbnailPath = `${endpoint}/bucket-a/dir/shared-thumb.png`;
    const cutoff = new Date('2026-09-01T00:00:00Z');
    const { fileRepo, model } = makeRepo();
    mockStorageReferenceRows(model, [], async (args: any) => {
      if (args?.where?.deletedAt) return { id: 'file-1' };
      return null;
    });
    model.file.findMany
      .mockResolvedValueOnce([
        {
          id: 'file-1',
          organizationId: 'org-1',
          folderId: null,
          storageProviderId: 'P',
          path: primaryPath,
          thumbnail: thumbnailPath,
          metadata: null,
        },
      ])
      .mockResolvedValue([]);
    const pRemove = vi.fn().mockResolvedValue(undefined);
    const qRemove = vi.fn().mockResolvedValue(undefined);
    const adapters = {
      P: { type: 'S3', removeFile: pRemove },
      Q: { type: 'S3', removeFile: qRemove },
    } as const;
    const service = new FileService(fileRepo, {
      resolveAdapterForFile: vi
        .fn()
        .mockImplementation(async (file: { storageProviderId?: string | null }) => {
          const configId = file.storageProviderId ?? null;
          return { adapter: adapters[configId as 'P' | 'Q'], configId };
        }),
      resolveStorageConfigIdsForPaths: vi
        .fn()
        .mockResolvedValue(new Map([[thumbnailPath, 'Q']])),
      getStorageIdentityMetadataForConfigs: vi
        .fn()
        .mockRejectedValue(new Error('metadata unavailable')),
      isOrgStoragePath: vi.fn().mockResolvedValue(true),
    } as any);

    await expect(service.purgeSoftDeletedFiles(cutoff)).resolves.toBe(0);

    expect(pRemove).not.toHaveBeenCalled();
    expect(qRemove).not.toHaveBeenCalled();
    expect(model.file.deleteMany).not.toHaveBeenCalled();
  });

  it('persists the unresolved guard when metadata lookup rejects during a move', async () => {
    const { fileRepo, model } = makeRepo();
    const oldPath = 'https://cdn-p.example.com/org-1/video.mp4';
    const thumbnail = 'https://cdn-q.example.com/thumb.jpg';
    const newPath = 'https://cdn-r.example.com/org-1/new-video.mp4';
    model.file.findUnique.mockResolvedValue({
      id: 'f-1',
      folderId: 'src-folder',
      path: oldPath,
      thumbnail,
      metadata: null,
      storageProviderId: 'P',
    });
    model.file.findFirst.mockResolvedValue({
      path: oldPath,
      thumbnail,
      metadata: null,
      storageProviderId: 'P',
    });
    model.fileFolder.findFirst.mockResolvedValue({ id: 'dst-folder' });
    model.file.update.mockResolvedValue({ id: 'f-1', path: newPath });
    const srcAdapter = {
      readFile: vi.fn().mockResolvedValue(Buffer.from('bytes')),
      writeBuffer: vi.fn(),
      removeFile: vi.fn().mockResolvedValue(undefined),
      type: 'S3',
    };
    const dstAdapter = {
      readFile: vi.fn(),
      writeBuffer: vi.fn().mockResolvedValue(newPath),
      removeFile: vi.fn().mockResolvedValue(undefined),
      type: 'S3',
    };
    const service = new FileService(fileRepo, {
      resolveAdapterForFile: vi
        .fn()
        .mockResolvedValue({ adapter: srcAdapter, configId: 'P' }),
      resolveAdapterForFolderWithConfigId: vi
        .fn()
        .mockResolvedValue({ adapter: dstAdapter, configId: 'R' }),
      resolveStorageConfigIdsForPaths: vi
        .fn()
        .mockResolvedValue(new Map([[thumbnail, 'Q']])),
      getStorageIdentityMetadataForConfigs: vi
        .fn()
        .mockRejectedValue(new Error('metadata unavailable')),
      assertWithinProviderQuota: vi.fn().mockResolvedValue(undefined),
    } as any);

    await service.moveFile('org-1', 'f-1', 'dst-folder');

    const data = model.file.update.mock.calls[0][0].data;
    expect(data.storageIdentityKeys).toEqual(['unresolved']);
  });
});

describe('FileService — org storage namespace', () => {
  it('rejects save-media paths outside the org namespace before reading', async () => {
    const { fileRepo } = makeRepo();
    const { storageService, adapter } = makeServiceMocks();
    storageService.isOrgStoragePath.mockResolvedValue(false);
    const service = new FileService(fileRepo, storageService as any);

    await expect(
      service.importFromPath('org-1', 'https://app.example.com/uploads/org-2/secret.png'),
    ).rejects.toMatchObject({ status: 400, message: 'Invalid storage path' });

    expect(adapter.readFile).not.toHaveBeenCalled();
    expect(storageService.resolveAdapterForFolder).not.toHaveBeenCalled();
  });

  it('reads and sizes an object inside the org namespace', async () => {
    const { fileRepo } = makeRepo();
    const { storageService, adapter } = makeServiceMocks();
    adapter.readFile.mockResolvedValue(Buffer.from('own bytes'));
    storageService.resolveAdapterForPathWithConfigId.mockResolvedValue({
      adapter,
      configId: null,
    });
    const service = new FileService(fileRepo, storageService as any);

    await expect(
      service.importFromPath('org-1', 'https://app.example.com/uploads/org-1/own.png'),
    ).resolves.toMatchObject({
      buffer: Buffer.from('own bytes'),
      fileSize: 9,
      configId: null,
      path: 'https://app.example.com/uploads/org-1/own.png',
    });

    expect(adapter.readFile).toHaveBeenCalledWith('https://app.example.com/uploads/org-1/own.png');
  });

  it('does not remove a stored object outside the owning org namespace', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'file-foreign',
      folderId: null,
      path: 'https://app.example.com/uploads/org-2/secret.png',
      deletedAt: new Date('2026-01-01'),
    });
    model.file.delete.mockResolvedValue({ id: 'file-foreign' });
    const { storageService, adapter } = makeServiceMocks();
    storageService.isOrgStoragePath.mockResolvedValue(false);
    const service = new FileService(fileRepo, storageService as any);

    await expect(service.deleteFile('org-1', 'file-foreign')).resolves.toEqual({
      id: 'file-foreign',
    });

    expect(storageService.resolveAdapterForFile).toHaveBeenCalled();
    expect(adapter.removeFile).not.toHaveBeenCalled();
    expect(model.file.delete).toHaveBeenCalledWith({
      where: { id: 'file-foreign', organizationId: 'org-1' },
    });
  });

  it('removes a legacy BYO-bucket object even when its URL has no org prefix', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'file-byo',
      folderId: 'folder-wasabi',
      path: 'https://media.s3.us-east-1.amazonaws.com/key.png',
      deletedAt: new Date('2026-01-01'),
    });
    model.file.delete.mockResolvedValue({ id: 'file-byo' });
    const { storageService, adapter } = makeServiceMocks();
    adapter.type = 'WASABI' as never;
    storageService.resolveAdapterForFile.mockResolvedValue({
      adapter,
      configId: 'cfg-wasabi',
    });
    storageService.isOrgStoragePath.mockResolvedValue(false);
    const service = new FileService(fileRepo, storageService as any);

    await expect(service.deleteFile('org-1', 'file-byo')).resolves.toEqual({ id: 'file-byo' });

    expect(storageService.isOrgStoragePath).not.toHaveBeenCalled();
    expect(adapter.removeFile).toHaveBeenCalledWith(
      'https://media.s3.us-east-1.amazonaws.com/key.png',
    );
    expect(model.file.delete).toHaveBeenCalledWith({
      where: { id: 'file-byo', organizationId: 'org-1' },
    });
  });

  it('skips a foreign path on a LOCAL adapter even when a config id is set', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'file-local-foreign',
      folderId: 'folder-local',
      path: 'https://app.example.com/uploads/org-2/secret.png',
      deletedAt: new Date('2026-01-01'),
    });
    model.file.delete.mockResolvedValue({ id: 'file-local-foreign' });
    const { storageService, adapter } = makeServiceMocks();
    adapter.type = 'LOCAL' as never;
    storageService.resolveAdapterForFile.mockResolvedValue({
      adapter,
      configId: 'cfg-local',
    });
    storageService.isOrgStoragePath.mockResolvedValue(false);
    const service = new FileService(fileRepo, storageService as any);

    await expect(service.deleteFile('org-1', 'file-local-foreign')).resolves.toEqual({
      id: 'file-local-foreign',
    });

    expect(storageService.isOrgStoragePath).toHaveBeenCalledWith(
      'org-1',
      'https://app.example.com/uploads/org-2/secret.png',
    );
    expect(adapter.removeFile).not.toHaveBeenCalled();
    expect(model.file.delete).toHaveBeenCalledWith({
      where: { id: 'file-local-foreign', organizationId: 'org-1' },
    });
  });

  it('removes the stored object when the path belongs to the owning org', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'file-own',
      folderId: null,
      path: 'https://app.example.com/uploads/org-1/own.png',
      deletedAt: new Date('2026-01-01'),
    });
    model.file.delete.mockResolvedValue({ id: 'file-own' });
    const { storageService, adapter } = makeServiceMocks();
    const service = new FileService(fileRepo, storageService as any);

    await expect(service.deleteFile('org-1', 'file-own')).resolves.toEqual({ id: 'file-own' });

    expect(adapter.removeFile).toHaveBeenCalledWith('https://app.example.com/uploads/org-1/own.png');
    expect(model.file.delete).toHaveBeenCalledWith({
      where: { id: 'file-own', organizationId: 'org-1' },
    });
  });
});

describe('FileService — rendered video posters', () => {
  it('preserves the generated poster in metadata and saves the effective thumbnail', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'file-video-1',
      metadata: { width: 1080 },
    });
    const service = makeService(fileRepo);

    await service.saveRenderedVideoPoster('org-1', {
      id: 'file-video-1',
      alt: 'Video',
      generatedPosterUrl: '/uploads/org/generated.jpg',
      thumbnail: '/uploads/org/custom.png',
      thumbnailTimestamp: 1250,
    });

    expect(model.file.updateMany).toHaveBeenCalledWith({
      where: { id: 'file-video-1', organizationId: 'org-1', deletedAt: null },
      data: {
        metadata: {
          width: 1080,
          generatedPosterUrl: '/uploads/org/generated.jpg',
        },
      },
    });
    expect(model.file.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'file-video-1', organizationId: 'org-1' },
      data: {
        alt: 'Video',
        thumbnail: '/uploads/org/custom.png',
        thumbnailTimestamp: 1250,
      },
    }));
  });
});

describe('FileService — media information thumbnail validation', () => {
  it('rejects an external thumbnail before reaching the repository identity writer', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'file-1',
      path: 'https://cdn.example.com/org-1/a.png',
      thumbnail: null,
      metadata: null,
      storageProviderId: null,
    });
    const { storageService } = makeServiceMocks();
    storageService.getOrgStoragePublicPrefixes.mockResolvedValue([
      'https://cdn.example.com/org-1/',
    ]);
    const service = new FileService(fileRepo, storageService as any);

    await expect(
      service.saveMediaInformation('org-1', {
        id: 'file-1',
        alt: '',
        thumbnail: 'https://example.com/a/',
      }),
    ).rejects.toMatchObject({ status: 400 });

    expect(model.file.findFirst).not.toHaveBeenCalled();
    expect(model.file.update).not.toHaveBeenCalled();
  });

  it('rejects a changed thumbnail outside the organization storage prefixes', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'file-1',
      path: 'https://cdn.example.com/org-1/a.png',
      thumbnail: 'https://old.example.com/uploads/org-1/legacy-thumb.png',
      metadata: null,
      storageProviderId: null,
    });
    const { storageService } = makeServiceMocks();
    storageService.getOrgStoragePublicPrefixes.mockResolvedValue([
      'https://cdn.example.com/org-1/',
    ]);
    const service = new FileService(fileRepo, storageService as any);

    await expect(
      service.saveMediaInformation('org-1', {
        id: 'file-1',
        alt: 'Updated alt text',
        thumbnail: 'https://cdn.example.com/org-2/other.png',
      }),
    ).rejects.toMatchObject({ status: 400 });

    expect(model.file.findFirst).not.toHaveBeenCalled();
    expect(model.file.update).not.toHaveBeenCalled();
  });

  it('keeps an unchanged out-of-prefix thumbnail as stored when saving alt text', async () => {
    const { fileRepo, model } = makeRepo();
    const storedThumbnail =
      'https://old.example.com/uploads/org-1/legacy-thumb.png?sig=old';
    const row = {
      id: 'file-1',
      path: 'https://cdn.example.com/org-1/a.png',
      thumbnail: storedThumbnail,
      metadata: null,
      storageProviderId: null,
      storageIdentityKeys: [],
    };
    model.file.findUnique.mockResolvedValue(row);
    model.file.findFirst.mockResolvedValue(row);
    model.file.update.mockResolvedValue({ id: 'file-1' });
    const { storageService } = makeServiceMocks();
    storageService.getOrgStoragePublicPrefixes.mockResolvedValue([
      'https://cdn.example.com/org-1/',
    ]);
    const service = new FileService(fileRepo, storageService as any);

    await expect(
      service.saveMediaInformation('org-1', {
        id: 'file-1',
        alt: 'Updated alt text',
        thumbnail: storedThumbnail,
      }),
    ).resolves.toEqual({ id: 'file-1' });

    const data = model.file.update.mock.calls[0][0].data;
    expect(data.alt).toBe('Updated alt text');
    // Prisma omits undefined fields, leaving the stored thumbnail untouched.
    expect(data.thumbnail).toBeUndefined();
    expect(data.storageIdentityKeys).toContain(STORAGE_IDENTITY_KEYS_SCHEMA_KEY);
    expect(
      data.storageIdentityKeys.some((key: string) =>
        key.includes('old.example.com'),
      ),
    ).toBe(false);
    expect(data.storageIdentityKeys).not.toContain('unresolved');
  });

  it('canonicalizes a tenant thumbnail path before writing identities', async () => {
    const { fileRepo, model } = makeRepo();
    const path = 'https://cdn.example.com/org-1/a.png';
    model.file.findUnique.mockResolvedValue({
      id: 'file-1',
      path,
      thumbnail: null,
      metadata: null,
      storageProviderId: null,
    });
    model.file.findFirst.mockResolvedValue({
      path,
      thumbnail: null,
      metadata: null,
      storageProviderId: null,
      storageIdentityKeys: [],
    });
    model.file.update.mockResolvedValue({ id: 'file-1' });
    const { storageService } = makeServiceMocks();
    storageService.getOrgStoragePublicPrefixes.mockResolvedValue([
      'https://cdn.example.com/org-1/',
    ]);
    const service = new FileService(fileRepo, storageService as any);

    await service.saveMediaInformation('org-1', {
      id: 'file-1',
      alt: '',
      thumbnail: 'https://cdn.example.com/org-1//thumbs/thumb.png/?v=2',
    });

    const data = model.file.update.mock.calls[0][0].data;
    expect(data.thumbnail).toBe(
      'https://cdn.example.com/org-1/thumbs/thumb.png',
    );
    expect(data.storageIdentityKeys).toEqual(
      expect.arrayContaining([
        STORAGE_IDENTITY_KEYS_SCHEMA_KEY,
        'path:https://cdn.example.com/org-1/thumbs/thumb.png',
      ]),
    );
    expect(data.storageIdentityKeys).not.toContain('unresolved');
  });

  it('accepts and canonicalizes a provider-relative thumbnail from a legacy publicUrl-less adapter', async () => {
    const { fileRepo, model } = makeRepo();
    const path = '/legacy/video.mp4';
    model.file.findUnique.mockResolvedValue({
      id: 'file-legacy',
      path,
      thumbnail: null,
      metadata: null,
      storageProviderId: 'cfg-r2',
    });
    model.file.findFirst.mockResolvedValue({
      path,
      thumbnail: null,
      metadata: null,
      storageProviderId: 'cfg-r2',
      storageIdentityKeys: [],
    });
    model.file.update.mockResolvedValue({ id: 'file-legacy' });
    const { storageService } = makeServiceMocks();
    storageService.getOrgStoragePublicPrefixes.mockResolvedValue([
      '/uploads/org-1/',
    ]);
    const service = new FileService(fileRepo, storageService as any);

    await service.saveMediaInformation('org-1', {
      id: 'file-legacy',
      alt: '',
      thumbnail: '/thumbs//thumb.jpg/?v=2',
    });

    const data = model.file.update.mock.calls[0][0].data;
    expect(data.thumbnail).toBe('/thumbs/thumb.jpg');
    expect(data.storageIdentityKeys).toEqual(
      expect.arrayContaining([
        STORAGE_IDENTITY_KEYS_SCHEMA_KEY,
        'path:/thumbs/thumb.jpg',
      ]),
    );
    expect(data.storageIdentityKeys).not.toContain('unresolved');
  });

  it('accepts provider-relative generated posters and thumbnails from a legacy publicUrl-less adapter', async () => {
    const { fileRepo, model } = makeRepo();
    const path = '/legacy/video.mp4';
    const row = {
      path,
      thumbnail: null,
      metadata: {},
      storageProviderId: 'cfg-r2',
      storageIdentityKeys: [],
    };
    model.file.findUnique.mockResolvedValue({
      id: 'file-legacy',
      ...row,
    });
    model.file.findFirst.mockResolvedValue(row);
    model.file.update.mockResolvedValue({ id: 'file-legacy' });
    const { storageService } = makeServiceMocks();
    storageService.getOrgStoragePublicPrefixes.mockResolvedValue([
      '/uploads/org-1/',
    ]);
    const service = new FileService(fileRepo, storageService as any);

    await service.saveRenderedVideoPoster('org-1', {
      id: 'file-legacy',
      alt: 'Legacy video',
      generatedPosterUrl: '/posters//poster.jpg',
      thumbnail: '/thumbs/poster.jpg',
      thumbnailTimestamp: 1250,
    });

    const metadataUpdate = model.file.updateMany.mock.calls[0][0].data;
    expect(metadataUpdate.metadata.generatedPosterUrl).toBe(
      '/posters/poster.jpg'
    );
    expect(metadataUpdate.storageIdentityKeys).toEqual(
      expect.arrayContaining([
        STORAGE_IDENTITY_KEYS_SCHEMA_KEY,
        'path:/posters/poster.jpg',
      ]),
    );
    expect(metadataUpdate.storageIdentityKeys).not.toContain('unresolved');

    const mediaUpdate = model.file.update.mock.calls[0][0].data;
    expect(mediaUpdate.thumbnail).toBe('/thumbs/poster.jpg');
    expect(mediaUpdate.storageIdentityKeys).toEqual(
      expect.arrayContaining([
        STORAGE_IDENTITY_KEYS_SCHEMA_KEY,
        'path:/thumbs/poster.jpg',
      ]),
    );
    expect(mediaUpdate.storageIdentityKeys).not.toContain('unresolved');
  });
});

describe('FileService — save attempt identity', () => {
  it('forwards the org-scoped save attempt lookup to the repository', async () => {
    const { fileRepo, model } = makeRepo();
    const committed = {
      id: 'file-1',
      path: 'https://byo.example.com/copies/asset.png',
    };
    model.file.findFirst.mockResolvedValue(committed);
    const service = makeService(fileRepo);

    await expect(
      service.findBySaveAttemptKey('org-1', 'attempt-1'),
    ).resolves.toEqual(committed);
    expect(model.file.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId: 'org-1', saveAttemptKey: 'attempt-1' },
      }),
    );
  });

  it('persists the save attempt key through saveFile', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.create.mockResolvedValue({ id: 'file-1' });
    const service = makeService(fileRepo);

    await service.saveFile(
      'org-1',
      'asset.png',
      'https://byo.example.com/copies/asset.png',
      'asset.png',
      undefined,
      4,
      { saveAttemptKey: 'attempt-1' },
    );

    const data = model.file.create.mock.calls[0][0].data;
    expect(data.saveAttemptKey).toBe('attempt-1');
    expect(data.metadata.saveAttemptKey).toBeUndefined();
  });
});

describe('FileService — media queue artifacts', () => {
  it('persists expiry without admitting the operational copy against library quota', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.create.mockResolvedValue({ id: 'file-1' });
    const { storageService } = makeServiceMocks();
    const service = new FileService(fileRepo, storageService as any);
    const queueArtifactExpiresAt = new Date('2026-12-29T00:00:00Z');

    await service.saveFile(
      'org-1',
      'queue.png',
      '/uploads/org-1/queue.png',
      undefined,
      undefined,
      4,
      { internal: 'media-job-artifact', jobId: 'job-1', queueArtifactExpiresAt },
    );

    expect(storageService.withHostedStorageQuota).not.toHaveBeenCalled();
    expect(model.file.create.mock.calls[0][0].data).toMatchObject({
      queueArtifactExpiresAt,
      metadata: expect.objectContaining({ internal: 'media-job-artifact', jobId: 'job-1' }),
    });
  });

  it('promotes a queue artifact into the metered library without changing its path', async () => {
    const { fileRepo, model } = makeRepo();
    const queueArtifactExpiresAt = new Date('2026-12-29T00:00:00Z');
    model.file.findUnique.mockResolvedValue({
      id: 'queue-1',
      path: '/uploads/org-1/queue.png',
      fileSize: 4,
      storageProviderId: null,
      queueArtifactExpiresAt,
      metadata: { internal: 'media-job-artifact', jobId: 'job-1' },
    });
    model.file.updateManyAndReturn.mockResolvedValue([{ id: 'queue-1', path: '/uploads/org-1/queue.png' }]);
    const { storageService } = makeServiceMocks();
    const service = new FileService(fileRepo, storageService as any);

    await expect(service.promoteMediaQueueArtifact('org-1', 'queue-1')).resolves.toEqual({
      id: 'queue-1',
      path: '/uploads/org-1/queue.png',
    });

    expect(storageService.withHostedStorageQuota).toHaveBeenCalledWith(
      'org-1',
      4,
      expect.any(Function),
      null,
    );
    expect(model.file.updateManyAndReturn).toHaveBeenCalledWith({
      where: {
        id: 'queue-1',
        organizationId: 'org-1',
        deletedAt: null,
        queueArtifactExpiresAt: { not: null },
        purgeClaimedAt: null,
        metadata: { path: ['internal'], equals: 'media-job-artifact' },
      },
      data: {
        queueArtifactExpiresAt: null,
        metadata: { jobId: 'job-1' },
      },
    });
  });

  it('refuses to report promotion when the purge claimed the row first', async () => {
    const { fileRepo, model } = makeRepo();
    const claimed = {
      id: 'queue-1',
      path: '/uploads/org-1/queue.png',
      fileSize: 4,
      storageProviderId: null,
      queueArtifactExpiresAt: new Date('2026-12-22T00:00:00Z'),
      purgeClaimedAt: new Date('2026-12-22T00:01:00Z'),
      metadata: { internal: 'media-job-artifact', jobId: 'job-1' },
    };
    model.file.findUnique.mockResolvedValue(claimed);
    model.file.updateManyAndReturn.mockResolvedValue([]);
    const { storageService } = makeServiceMocks();
    const service = new FileService(fileRepo, storageService as any);

    await expect(service.promoteMediaQueueArtifact('org-1', 'queue-1')).rejects.toThrow(
      'This queue artifact is being expired'
    );
    expect(model.file.findUnique).toHaveBeenCalledTimes(2);
  });
});

describe('FileService — cloud fileSize persistence', () => {
  it('persists the supplied fileSize for a cloud URL path', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.create.mockResolvedValue({
      id: 'file-1',
      name: 'cloud.png',
      originalName: 'cloud.png',
      path: 'https://cdn.example.com/uploads/cloud.png',
      thumbnail: null,
      alt: null,
      folderId: null,
    });

    const service = makeService(fileRepo);
    const result = await service.saveFile(
      'org-1',
      'cloud.png',
      'https://cdn.example.com/uploads/cloud.png',
      'cloud.png',
      undefined,
      12345,
    );

    expect(model.file.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          path: 'https://cdn.example.com/uploads/cloud.png',
          fileSize: 12345,
          metadata: expect.objectContaining({ fileSize: 12345 }),
        }),
      }),
    );
    expect(result).toEqual(expect.objectContaining({ id: 'file-1' }));
  });

  it('does not call stat for a cloud URL even when fileSize is absent', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.create.mockResolvedValue({ id: 'file-2' });

    const service = makeService(fileRepo);
    await service.saveFile(
      'org-1',
      'cloud.png',
      'https://cdn.example.com/uploads/cloud.png',
      'cloud.png',
      undefined,
      undefined,
    );

    const created = model.file.create.mock.calls[0][0].data;
    expect(created.fileSize).toBe(0);
    expect(created.metadata.fileSize).toBe(0);
  });
});

describe('FileService — purgeAiDesignerSessionFiles', () => {
  it('soft-deletes session assets + stamped references, keeping delivered-referenced files', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findMany.mockImplementation((args: any) => {
      // Asset query (AND on aiDesigner/sessionId) vs reference query (id in).
      if (args.where.AND) return Promise.resolve([{ id: 'asset-1' }, { id: 'asset-2' }]);
      return Promise.resolve([{ id: 'ref-1' }]);
    });
    model.file.updateMany.mockResolvedValue({ count: 2 });

    const service = makeService(fileRepo);
    const purged = await service.purgeAiDesignerSessionFiles('org-1', 'sess-1', {
      referenceFileIds: ['ref-1', 'library-file'],
      keepFileIds: new Set(['asset-2']),
    });

    expect(purged).toBe(2);
    const update = model.file.updateMany.mock.calls[0][0];
    expect(update.where.id.in.sort()).toEqual(['asset-1', 'ref-1']);
  });

  it('skips the delete when every candidate is still referenced', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findMany.mockResolvedValue([{ id: 'asset-1' }]);

    const service = makeService(fileRepo);
    const purged = await service.purgeAiDesignerSessionFiles('org-1', 'sess-1', {
      keepFileIds: new Set(['asset-1']),
    });

    expect(purged).toBe(0);
    expect(model.file.updateMany).not.toHaveBeenCalled();
  });
});

describe('FileService — deleteFolder', () => {
  it('404s on a missing folder', async () => {
    const { fileRepo, model } = makeRepo();
    model.fileFolder.findFirst.mockResolvedValue(null);

    const service = makeService(fileRepo);
    await expect(service.deleteFolder('org-1', 'nope')).rejects.toMatchObject({
      status: 404,
    });
    expect(model.fileFolder.delete).not.toHaveBeenCalled();
  });

  it('deletes an empty folder', async () => {
    const { fileRepo, model } = makeRepo();
    model.fileFolder.findFirst.mockResolvedValue({ id: 'f1' });
    model.file.count.mockResolvedValue(0);
    model.fileFolder.count.mockResolvedValue(0);
    model.fileFolder.findUnique.mockResolvedValue({ id: 'f1' });
    model.fileFolder.delete.mockResolvedValue({ id: 'f1' });

    const service = makeService(fileRepo);
    expect(await service.deleteFolder('org-1', 'f1')).toEqual({ id: 'f1' });
    expect(model.fileFolder.delete).toHaveBeenCalledWith({
      where: { id: 'f1', organizationId: 'org-1' },
    });
  });

  it('rejects a non-empty folder with a readable 400', async () => {
    const { fileRepo, model } = makeRepo();
    model.fileFolder.findFirst.mockResolvedValue({ id: 'f1' });
    model.file.count.mockResolvedValue(2);
    model.fileFolder.count.mockResolvedValue(0);

    const service = makeService(fileRepo);
    await expect(service.deleteFolder('org-1', 'f1')).rejects.toThrow(
      BadRequestException
    );
    expect(model.fileFolder.delete).not.toHaveBeenCalled();
  });

  it('rejects a folder containing only a live design', async () => {
    const { fileRepo, model } = makeRepo();
    model.fileFolder.findFirst.mockResolvedValue({ id: 'f1' });
    model.file.count.mockResolvedValue(0);
    model.design.count.mockResolvedValue(1);
    model.fileFolder.count.mockResolvedValue(0);

    const service = makeService(fileRepo);
    await expect(service.deleteFolder('org-1', 'f1')).rejects.toThrow(BadRequestException);
    expect(model.fileFolder.delete).not.toHaveBeenCalled();
  });

  it('treats a folder holding only trashed files as empty', async () => {
    const { fileRepo, model } = makeRepo();
    model.fileFolder.findFirst.mockResolvedValue({ id: 'f1' });
    // The count query filters deletedAt: null — only live files keep the
    // folder non-empty.
    model.file.count.mockResolvedValue(0);
    model.fileFolder.count.mockResolvedValue(0);
    model.fileFolder.findUnique.mockResolvedValue({ id: 'f1' });
    model.fileFolder.delete.mockResolvedValue({ id: 'f1' });

    const service = makeService(fileRepo);
    await service.deleteFolder('org-1', 'f1');

    expect(model.file.count).toHaveBeenCalledWith({
      where: {
        folderId: 'f1',
        organizationId: 'org-1',
        deletedAt: null,
        AND: expect.arrayContaining([
          { NOT: { metadata: { path: ['internal'], not: expect.anything() } } },
        ]),
      },
    });
    expect(model.fileFolder.delete).toHaveBeenCalled();
  });

  it('with force skips the emptiness check — the FKs unfile files and re-parent children', async () => {
    const { fileRepo, model } = makeRepo();
    model.fileFolder.findFirst.mockResolvedValue({ id: 'f1' });
    model.fileFolder.findUnique.mockResolvedValue({ id: 'f1' });
    model.fileFolder.delete.mockResolvedValue({ id: 'f1' });

    const service = makeService(fileRepo);
    expect(await service.deleteFolder('org-1', 'f1', true)).toEqual({ id: 'f1' });
    // The emptiness check is skipped entirely in force mode.
    expect(model.file.count).not.toHaveBeenCalled();
    expect(model.fileFolder.count).not.toHaveBeenCalled();
    expect(model.fileFolder.delete).toHaveBeenCalledWith({
      where: { id: 'f1', organizationId: 'org-1' },
    });
  });
});

describe('FileService — folder URLs for "open in Files" links', () => {
  const FOLDERS: Record<string, { id: string; name: string; parentId: string | null }> = {
    'f-brand': { id: 'f-brand', name: 'Brand assets', parentId: null },
    'f-logos': { id: 'f-logos', name: 'Q1 launch', parentId: 'f-brand' },
    'f-odd': { id: 'f-odd', name: 'Spring / Summer #1', parentId: null },
  };

  const seedFolders = (model: ReturnType<typeof makeModel>) => {
    model.fileFolder.findFirst.mockImplementation(async ({ where }: any) =>
      FOLDERS[where.id] ?? null
    );
  };

  it('builds the encoded name path the Files route resolves, root folder included', async () => {
    const { fileRepo, model } = makeRepo();
    seedFolders(model);
    const service = makeService(fileRepo);

    await expect(service.getFolderUrl('org-1', 'f-logos')).resolves.toBe(
      '/files/Brand%20assets/Q1%20launch'
    );
  });

  it('encodes separators and hashes inside a folder name', async () => {
    const { fileRepo, model } = makeRepo();
    seedFolders(model);
    const service = makeService(fileRepo);

    await expect(service.getFolderUrl('org-1', 'f-odd')).resolves.toBe(
      '/files/Spring%20%2F%20Summer%20%231'
    );
  });

  it('falls back to the library root for no folder or a folder that is gone', async () => {
    const { fileRepo, model } = makeRepo();
    seedFolders(model);
    const service = makeService(fileRepo);

    await expect(service.getFolderUrl('org-1', null)).resolves.toBe('/files');
    await expect(service.getFolderUrl('org-1')).resolves.toBe('/files');
    await expect(service.getFolderUrl('org-1', 'deleted')).resolves.toBe('/files');
    expect(model.fileFolder.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'deleted', organizationId: 'org-1' } })
    );
  });

  it('falls back to the root when an ancestor is missing instead of emitting a half path', async () => {
    const { fileRepo, model } = makeRepo();
    model.fileFolder.findFirst.mockImplementation(async ({ where }: any) =>
      where.id === 'f-orphan' ? { id: 'f-orphan', name: 'Orphan', parentId: 'gone' } : null
    );
    const service = makeService(fileRepo);

    await expect(service.getFolderUrl('org-1', 'f-orphan')).resolves.toBe('/files');
  });

  it('falls back to the root on a parent cycle instead of looping', async () => {
    const { fileRepo, model } = makeRepo();
    model.fileFolder.findFirst.mockImplementation(async ({ where }: any) =>
      where.id === 'f-a'
        ? { id: 'f-a', name: 'A', parentId: 'f-b' }
        : where.id === 'f-b'
          ? { id: 'f-b', name: 'B', parentId: 'f-a' }
          : null
    );
    const service = makeService(fileRepo);

    await expect(service.getFolderUrl('org-1', 'f-a')).resolves.toBe('/files');
  });
});

describe('FileService — cross-provider move', () => {
  // Storage mock whose folder resolution is driven by the test: folder ids map
  // to (adapter, configId) pairs so same- vs cross-provider moves are exercised.
  function makeMoveService(
    fileRepo: FileRepository,
    resolveImpl: (folderId: string | null) => { adapter: any; configId: string | null },
    storageOverrides: Record<string, unknown> = {}
  ) {
    const storageService = {
      resolveAdapterForFolderWithConfigId: vi
        .fn()
        .mockImplementation((folderId: string | null) => Promise.resolve(resolveImpl(folderId))),
      resolveAdapterForFile: vi
        .fn()
        .mockImplementation((file: { folderId: string | null }) =>
          Promise.resolve(resolveImpl(file.folderId))
        ),
      resolveStorageConfigIdsForPaths: vi.fn().mockResolvedValue(new Map()),
      getStorageIdentityMetadataForConfigs: vi
        .fn()
        .mockImplementation(async (_orgId: string, providerIds: string[]) =>
          new Map(
            providerIds.map((id) => [
              id,
              {
                type: 'S3',
                bucket: `${id}-bucket`,
                endpoint: null,
                publicUrl: null,
                region: null,
              },
            ])
          )
        ),
      assertWithinProviderQuota: vi.fn().mockResolvedValue(undefined),
      ...storageOverrides,
    };
    return new FileService(fileRepo, storageService as any);
  }

  function makeMoveAdapters() {
    return {
      srcAdapter: {
        readFile: vi.fn().mockResolvedValue(Buffer.from('bytes')),
        writeBuffer: vi.fn(),
        removeFile: vi.fn().mockResolvedValue(undefined),
      },
      dstAdapter: {
        readFile: vi.fn(),
        writeBuffer: vi.fn().mockResolvedValue('new-path'),
        removeFile: vi.fn().mockResolvedValue(undefined),
      },
    };
  }

  it('same-provider move only updates the folder (no byte transfer)', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({ id: 'f-1', folderId: 'src-folder', path: 'old-path' });
    model.fileFolder.findFirst.mockResolvedValue({ id: 'dst-folder' });
    model.file.update.mockResolvedValue({ id: 'f-1', folderId: 'dst-folder' });
    const { srcAdapter } = makeMoveAdapters();
    const service = makeMoveService(fileRepo, () => ({ adapter: srcAdapter, configId: 'cfg-1' }));

    await service.moveFile('org-1', 'f-1', 'dst-folder');

    expect(model.file.update).toHaveBeenCalledWith({
      where: { id: 'f-1', organizationId: 'org-1' },
      data: { folderId: 'dst-folder' },
    });
    expect(srcAdapter.readFile).not.toHaveBeenCalled();
    expect(srcAdapter.writeBuffer).not.toHaveBeenCalled();
    expect(srcAdapter.removeFile).not.toHaveBeenCalled();
  });

  it('cross-provider move reads, writes, repoints the row, then removes the source', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({ id: 'f-1', folderId: 'src-folder', path: 'old-path' });
    model.fileFolder.findFirst.mockResolvedValue({ id: 'dst-folder' });
    model.file.update.mockResolvedValue({ id: 'f-1', folderId: 'dst-folder', path: 'new-path' });
    const { srcAdapter, dstAdapter } = makeMoveAdapters();
    const service = makeMoveService(fileRepo, (folderId) =>
      folderId === 'src-folder'
        ? { adapter: srcAdapter, configId: 'src-cfg' }
        : { adapter: dstAdapter, configId: 'dst-cfg' }
    );

    const result = await service.moveFile('org-1', 'f-1', 'dst-folder');

    expect(srcAdapter.readFile).toHaveBeenCalledWith('old-path');
    // No stored MIME/extension in this fixture — writeBuffer still sniffs.
    expect(dstAdapter.writeBuffer).toHaveBeenCalledWith(Buffer.from('bytes'));
    expect(model.file.update).toHaveBeenCalledWith({
      where: { id: 'f-1', organizationId: 'org-1' },
      data: { folderId: 'dst-folder', path: 'new-path', storageProviderId: 'dst-cfg' },
    });
    expect(srcAdapter.removeFile).toHaveBeenCalledWith('old-path');
    expect(srcAdapter.readFile.mock.invocationCallOrder[0]).toBeLessThan(
      dstAdapter.writeBuffer.mock.invocationCallOrder[0]
    );
    expect(dstAdapter.writeBuffer.mock.invocationCallOrder[0]).toBeLessThan(
      model.file.update.mock.invocationCallOrder[0]
    );
    expect(model.file.update.mock.invocationCallOrder[0]).toBeLessThan(
      srcAdapter.removeFile.mock.invocationCallOrder[0]
    );
    expect(result).toEqual(expect.objectContaining({ path: 'new-path' }));
  });

  it('passes the resolved source identity metadata to the reference guard', async () => {
    const { fileRepo, model } = makeRepo();
    const sourcePath = 'https://cdn.example.com/dir/shared.png';
    model.file.findUnique.mockResolvedValue({
      id: 'f-1',
      folderId: 'src-folder',
      path: sourcePath,
    });
    model.fileFolder.findFirst.mockResolvedValue({ id: 'dst-folder' });
    model.file.update.mockResolvedValue({
      id: 'f-1',
      folderId: 'dst-folder',
      path: 'new-path',
    });
    mockStorageReferenceRows(model, []);
    const guardSpy = vi.spyOn(fileRepo, 'findReferencedStoragePaths');
    const sharedConfig = {
      type: 'S3',
      bucket: 'shared-bucket',
      endpoint: 'https://acct.r2.cloudflarestorage.com',
      publicUrl: null,
      region: null,
    };
    const { srcAdapter, dstAdapter } = makeMoveAdapters();
    srcAdapter.type = 'S3';
    dstAdapter.type = 'S3';
    const service = makeMoveService(
      fileRepo,
      (folderId) =>
        folderId === 'src-folder'
          ? { adapter: srcAdapter, configId: 'src-cfg' }
          : { adapter: dstAdapter, configId: 'dst-cfg' },
      {
        getStorageIdentityMetadataForConfigs: vi
          .fn()
          .mockImplementation(async (_orgId: string, providerIds: string[]) =>
            new Map(
              providerIds.map((id) => [
                id,
                id === 'src-cfg'
                  ? sharedConfig
                  : {
                      type: 'S3',
                      bucket: 'dst-bucket',
                      endpoint: null,
                      publicUrl: null,
                      region: null,
                    },
              ])
            )
          ),
      }
    );

    await service.moveFile('org-1', 'f-1', 'dst-folder');

    expect(guardSpy).toHaveBeenCalledWith(
      'org-1',
      'f-1',
      [sourcePath],
      expect.objectContaining({ pathIdentities: expect.any(Map) })
    );
    const pathIdentities = guardSpy.mock.calls[0][3].pathIdentities;
    expect(pathIdentities.get(sourcePath)).toEqual({
      flatKey: true,
      storageProviderId: 'src-cfg',
      storageConfig: sharedConfig,
    });
    expect(srcAdapter.removeFile).toHaveBeenCalledWith(sourcePath);
  });

  it('carries the stored document MIME across a cross-provider move', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'f-1',
      folderId: 'src-folder',
      path: 'old-path',
      name: 'a1b2.md',
      originalName: 'notes.md',
      type: 'document',
      metadata: { mimeType: 'text/markdown' },
    });
    model.fileFolder.findFirst.mockResolvedValue({ id: 'dst-folder' });
    model.file.update.mockResolvedValue({ id: 'f-1', folderId: 'dst-folder', path: 'new-path' });
    const { srcAdapter, dstAdapter } = makeMoveAdapters();
    const service = makeMoveService(fileRepo, (folderId) =>
      folderId === 'src-folder'
        ? { adapter: srcAdapter, configId: 'src-cfg' }
        : { adapter: dstAdapter, configId: 'dst-cfg' }
    );

    await service.moveFile('org-1', 'f-1', 'dst-folder');

    expect(dstAdapter.writeBuffer).toHaveBeenCalledWith(
      Buffer.from('bytes'),
      'text/markdown'
    );
  });

  it('never forwards a client-set name that maps to an unsafe content type', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'f-1',
      folderId: 'src-folder',
      path: 'old-path',
      name: 'x.svg',
      type: 'document',
      metadata: { mimeType: 'image/svg+xml' },
    });
    model.fileFolder.findFirst.mockResolvedValue({ id: 'dst-folder' });
    model.file.update.mockResolvedValue({ id: 'f-1', folderId: 'dst-folder', path: 'new-path' });
    const { srcAdapter, dstAdapter } = makeMoveAdapters();
    const service = makeMoveService(fileRepo, (folderId) =>
      folderId === 'src-folder'
        ? { adapter: srcAdapter, configId: 'src-cfg' }
        : { adapter: dstAdapter, configId: 'dst-cfg' }
    );

    await service.moveFile('org-1', 'f-1', 'dst-folder');

    expect(dstAdapter.writeBuffer).toHaveBeenCalledWith(Buffer.from('bytes'));
  });

  it('recovers the document MIME from the extension when saved metadata is generic', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'f-1',
      folderId: 'src-folder',
      path: 'old-path',
      name: 'a1b2.csv',
      originalName: 'export.csv',
      type: 'document',
      metadata: { mimeType: 'application/octet-stream' },
    });
    model.fileFolder.findFirst.mockResolvedValue({ id: 'dst-folder' });
    model.file.update.mockResolvedValue({ id: 'f-1', folderId: 'dst-folder', path: 'new-path' });
    const { srcAdapter, dstAdapter } = makeMoveAdapters();
    const service = makeMoveService(fileRepo, (folderId) =>
      folderId === 'src-folder'
        ? { adapter: srcAdapter, configId: 'src-cfg' }
        : { adapter: dstAdapter, configId: 'dst-cfg' }
    );

    await service.moveFile('org-1', 'f-1', 'dst-folder');

    expect(dstAdapter.writeBuffer).toHaveBeenCalledWith(
      Buffer.from('bytes'),
      'text/csv'
    );
  });

  it('write failure throws 502 and leaves the row untouched', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({ id: 'f-1', folderId: 'src-folder', path: 'old-path' });
    model.fileFolder.findFirst.mockResolvedValue({ id: 'dst-folder' });
    const { srcAdapter, dstAdapter } = makeMoveAdapters();
    dstAdapter.writeBuffer.mockRejectedValue(new Error('bucket exploded'));
    const service = makeMoveService(fileRepo, (folderId) =>
      folderId === 'src-folder'
        ? { adapter: srcAdapter, configId: 'src-cfg' }
        : { adapter: dstAdapter, configId: 'dst-cfg' }
    );

    await expect(service.moveFile('org-1', 'f-1', 'dst-folder')).rejects.toMatchObject({
      status: 502,
    });
    expect(model.file.update).not.toHaveBeenCalled();
    expect(srcAdapter.removeFile).not.toHaveBeenCalled();
  });

  it('read failure throws 502 before any write or DB change', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({ id: 'f-1', folderId: 'src-folder', path: 'old-path' });
    model.fileFolder.findFirst.mockResolvedValue({ id: 'dst-folder' });
    const { srcAdapter, dstAdapter } = makeMoveAdapters();
    srcAdapter.readFile.mockRejectedValue(new Error('object gone'));
    const service = makeMoveService(fileRepo, (folderId) =>
      folderId === 'src-folder'
        ? { adapter: srcAdapter, configId: 'src-cfg' }
        : { adapter: dstAdapter, configId: 'dst-cfg' }
    );

    await expect(service.moveFile('org-1', 'f-1', 'dst-folder')).rejects.toMatchObject({
      status: 502,
    });
    expect(dstAdapter.writeBuffer).not.toHaveBeenCalled();
    expect(model.file.update).not.toHaveBeenCalled();
  });

  it('destination quota rejection aborts the move before any write or DB change', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({ id: 'f-1', folderId: 'src-folder', path: 'old-path' });
    model.fileFolder.findFirst.mockResolvedValue({ id: 'dst-folder' });
    const { srcAdapter, dstAdapter } = makeMoveAdapters();
    const quotaError = Object.assign(new Error('quota exceeded'), { status: 413 });
    const storageService = {
      resolveAdapterForFolderWithConfigId: vi
        .fn()
        .mockImplementation((folderId: string | null) =>
          Promise.resolve(
            folderId === 'src-folder'
              ? { adapter: srcAdapter, configId: 'src-cfg' }
              : { adapter: dstAdapter, configId: 'dst-cfg' }
          )
        ),
      resolveAdapterForFile: vi
        .fn()
        .mockResolvedValue({ adapter: srcAdapter, configId: 'src-cfg' }),
      assertWithinProviderQuota: vi.fn().mockRejectedValue(quotaError),
    };
    const service = new FileService(fileRepo, storageService as any);

    await expect(service.moveFile('org-1', 'f-1', 'dst-folder')).rejects.toBe(quotaError);
    expect(storageService.assertWithinProviderQuota).toHaveBeenCalledWith(
      dstAdapter,
      'org-1',
      Buffer.from('bytes').length,
      'dst-cfg',
      { excludeFileId: 'f-1' }
    );
    expect(dstAdapter.writeBuffer).not.toHaveBeenCalled();
    expect(model.file.update).not.toHaveBeenCalled();
    expect(srcAdapter.removeFile).not.toHaveBeenCalled();
  });

  it('move at the hosted cap succeeds when net usage is unchanged', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({ id: 'f-1', folderId: 'src-folder', path: 'old-path' });
    model.fileFolder.findFirst.mockResolvedValue({ id: 'dst-folder' });
    model.file.update.mockResolvedValue({ id: 'f-1', folderId: 'dst-folder', path: 'new-path' });
    const { srcAdapter, dstAdapter } = makeMoveAdapters();
    const incoming = Buffer.from('bytes').length;
    const capBytes = 10;
    // The org sits exactly at its cap with f-1 already counted. Without
    // discounting f-1, the destination check would count its bytes twice and
    // refuse the move with 402 even though net usage does not change.
    const assertWithinProviderQuota = vi.fn().mockImplementation(
      async (
        _adapter: unknown,
        _org: string,
        bytes: number,
        _configId: string | null,
        options?: { excludeFileId?: string }
      ) => {
        const used = options?.excludeFileId === 'f-1' ? capBytes - incoming : capBytes;
        if (used + bytes > capBytes) {
          throw new HttpException('Hosted storage limit reached', 402);
        }
      }
    );
    const service = makeMoveService(
      fileRepo,
      (folderId) =>
        folderId === 'src-folder'
          ? { adapter: srcAdapter, configId: 'src-cfg' }
          : { adapter: dstAdapter, configId: 'dst-cfg' },
      { assertWithinProviderQuota }
    );

    const result = await service.moveFile('org-1', 'f-1', 'dst-folder');

    expect(assertWithinProviderQuota).toHaveBeenCalledWith(
      dstAdapter,
      'org-1',
      incoming,
      'dst-cfg',
      { excludeFileId: 'f-1' }
    );
    expect(result).toEqual(expect.objectContaining({ path: 'new-path' }));
    expect(dstAdapter.writeBuffer).toHaveBeenCalledWith(Buffer.from('bytes'));
    expect(model.file.update).toHaveBeenCalledWith({
      where: { id: 'f-1', organizationId: 'org-1' },
      data: { folderId: 'dst-folder', path: 'new-path', storageProviderId: 'dst-cfg' },
    });
    expect(srcAdapter.removeFile).toHaveBeenCalledWith('old-path');
  });

  it('a failed source cleanup is warn-only — the move still succeeds', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({ id: 'f-1', folderId: 'src-folder', path: 'old-path' });
    model.fileFolder.findFirst.mockResolvedValue({ id: 'dst-folder' });
    model.file.update.mockResolvedValue({ id: 'f-1', folderId: 'dst-folder', path: 'new-path' });
    const { srcAdapter, dstAdapter } = makeMoveAdapters();
    srcAdapter.removeFile.mockRejectedValue(new Error('delete denied'));
    const service = makeMoveService(fileRepo, (folderId) =>
      folderId === 'src-folder'
        ? { adapter: srcAdapter, configId: 'src-cfg' }
        : { adapter: dstAdapter, configId: 'dst-cfg' }
    );

    const result = await service.moveFile('org-1', 'f-1', 'dst-folder');

    expect(model.file.update).toHaveBeenCalled();
    expect(result).toEqual(expect.objectContaining({ path: 'new-path' }));
  });

  it('keeps the source object when another row in the same org shares it', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'f-1',
      folderId: 'src-folder',
      path: 'old-path',
    });
    model.fileFolder.findFirst.mockResolvedValue({ id: 'dst-folder' });
    model.file.update.mockResolvedValue({
      id: 'f-1',
      folderId: 'dst-folder',
      path: 'new-path',
    });
    mockStorageReferenceRows(model, [
      { id: 'other-file', organizationId: 'org-1', path: 'old-path' },
    ]);
    const { srcAdapter, dstAdapter } = makeMoveAdapters();
    const service = makeMoveService(fileRepo, (folderId) =>
      folderId === 'src-folder'
        ? { adapter: srcAdapter, configId: 'src-cfg' }
        : { adapter: dstAdapter, configId: 'dst-cfg' }
    );

    const result = await service.moveFile('org-1', 'f-1', 'dst-folder');

    expect(model.file.update).toHaveBeenCalled();
    expect(result).toEqual(expect.objectContaining({ path: 'new-path' }));
    expect(srcAdapter.removeFile).not.toHaveBeenCalled();
  });

  it('keeps the source object when another tenant references it through a poster alias', async () => {
    const sharedPath = 'https://app.example.com/uploads/org-1/shared.png';
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'f-1',
      folderId: 'src-folder',
      path: sharedPath,
    });
    model.fileFolder.findFirst.mockResolvedValue({ id: 'dst-folder' });
    model.file.update.mockResolvedValue({
      id: 'f-1',
      folderId: 'dst-folder',
      path: 'new-path',
    });
    mockStorageReferenceRows(model, [
      {
        id: 'other-tenant-file',
        organizationId: 'org-2',
        path: 'https://byo.example.com/org-2/video.mp4',
        metadata: { generatedPosterUrl: sharedPath },
      },
    ]);
    const { srcAdapter, dstAdapter } = makeMoveAdapters();
    const service = makeMoveService(fileRepo, (folderId) =>
      folderId === 'src-folder'
        ? { adapter: srcAdapter, configId: 'src-cfg' }
        : { adapter: dstAdapter, configId: 'dst-cfg' }
    );

    await service.moveFile('org-1', 'f-1', 'dst-folder');

    expect(model.file.update).toHaveBeenCalled();
    expect(srcAdapter.removeFile).not.toHaveBeenCalled();
  });

  it('keeps the source object when a cross-tenant row uses an equivalent path alias', async () => {
    const sharedPath = 'https://app.example.com/uploads/org-1/shared.png';
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'f-1',
      folderId: 'src-folder',
      path: sharedPath,
    });
    model.fileFolder.findFirst.mockResolvedValue({ id: 'dst-folder' });
    model.file.update.mockResolvedValue({
      id: 'f-1',
      folderId: 'dst-folder',
      path: 'new-path',
    });
    mockStorageReferenceRows(model, [
      {
        id: 'other-tenant-file',
        organizationId: 'org-2',
        path: 'https://app.example.com/uploads/org-1/./shared.png?cache=1',
      },
    ]);
    const { srcAdapter, dstAdapter } = makeMoveAdapters();
    const service = makeMoveService(fileRepo, (folderId) =>
      folderId === 'src-folder'
        ? { adapter: srcAdapter, configId: 'src-cfg' }
        : { adapter: dstAdapter, configId: 'dst-cfg' }
    );

    await service.moveFile('org-1', 'f-1', 'dst-folder');

    expect(model.file.update).toHaveBeenCalled();
    expect(srcAdapter.removeFile).not.toHaveBeenCalled();
  });

  it('keeps a cross-organization flat-key alias from another origin using source metadata', async () => {
    const endpoint = 'https://acct.r2.cloudflarestorage.com';
    const sourcePath = `${endpoint}/shared-bucket/dir-a/shared.png`;
    const foreignPath = `${endpoint}/shared-bucket/dir-b/shared.png`;
    const sharedConfig = {
      type: 'S3',
      bucket: 'shared-bucket',
      endpoint,
      publicUrl: null,
      region: null,
    };
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'f-1',
      folderId: 'src-folder',
      path: sourcePath,
    });
    model.fileFolder.findFirst.mockResolvedValue({ id: 'dst-folder' });
    model.file.update.mockResolvedValue({
      id: 'f-1',
      folderId: 'dst-folder',
      path: 'new-path',
    });
    mockStorageReferenceRows(model, [
      {
        id: 'foreign-row',
        organizationId: 'org-2',
        path: foreignPath,
        storageProviderId: 'Q2',
        storageConfig: sharedConfig,
      },
    ]);
    const { srcAdapter, dstAdapter } = makeMoveAdapters();
    srcAdapter.type = 'S3';
    dstAdapter.type = 'S3';
    const service = makeMoveService(
      fileRepo,
      (folderId) =>
        folderId === 'src-folder'
          ? { adapter: srcAdapter, configId: 'src-cfg' }
          : { adapter: dstAdapter, configId: 'dst-cfg' },
      {
        getStorageIdentityMetadataForConfigs: vi
          .fn()
          .mockImplementation(async (_orgId: string, providerIds: string[]) =>
            new Map(
              providerIds.map((id) => [
                id,
                id === 'src-cfg'
                  ? sharedConfig
                  : {
                      type: 'S3',
                      bucket: 'dst-bucket',
                      endpoint: null,
                      publicUrl: null,
                      region: null,
                    },
              ])
            )
          ),
      }
    );

    await service.moveFile('org-1', 'f-1', 'dst-folder');

    expect(model.file.update).toHaveBeenCalled();
    expect(srcAdapter.removeFile).not.toHaveBeenCalled();
  });

  it.each([
    [
      'rejects',
      vi.fn().mockRejectedValue(new Error('metadata unavailable')),
    ],
    ['returns no metadata', vi.fn().mockResolvedValue(new Map())],
  ])(
    'keeps the source object when source identity metadata %s',
    async (_label, metadataResolver) => {
      const { fileRepo, model } = makeRepo();
      model.file.findUnique.mockResolvedValue({
        id: 'f-1',
        folderId: 'src-folder',
        path: 'old-path',
      });
      model.fileFolder.findFirst.mockResolvedValue({ id: 'dst-folder' });
      model.file.update.mockResolvedValue({
        id: 'f-1',
        folderId: 'dst-folder',
        path: 'new-path',
      });
      mockStorageReferenceRows(model, []);
      const { srcAdapter, dstAdapter } = makeMoveAdapters();
      const service = makeMoveService(
        fileRepo,
        (folderId) =>
          folderId === 'src-folder'
            ? { adapter: srcAdapter, configId: 'src-cfg' }
            : { adapter: dstAdapter, configId: 'dst-cfg' },
        { getStorageIdentityMetadataForConfigs: metadataResolver }
      );

      const result = await service.moveFile('org-1', 'f-1', 'dst-folder');

      expect(model.file.update).toHaveBeenCalled();
      expect(result).toEqual(expect.objectContaining({ path: 'new-path' }));
      expect(srcAdapter.removeFile).not.toHaveBeenCalled();
    }
  );

  it('keeps the source object while the global reference guard is unresolved', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'f-1',
      folderId: 'src-folder',
      path: 'old-path',
    });
    model.fileFolder.findFirst.mockResolvedValue({ id: 'dst-folder' });
    model.file.update.mockResolvedValue({
      id: 'f-1',
      folderId: 'dst-folder',
      path: 'new-path',
    });
    model.file.findFirst.mockImplementation(async (args: any) => {
      if (args?.where?.NOT) return { id: 'legacy-row' };
      return undefined;
    });
    const { srcAdapter, dstAdapter } = makeMoveAdapters();
    const service = makeMoveService(fileRepo, (folderId) =>
      folderId === 'src-folder'
        ? { adapter: srcAdapter, configId: 'src-cfg' }
        : { adapter: dstAdapter, configId: 'dst-cfg' }
    );

    await service.moveFile('org-1', 'f-1', 'dst-folder');

    expect(model.file.update).toHaveBeenCalled();
    expect(srcAdapter.removeFile).not.toHaveBeenCalled();
  });

  it('keeps the source object when the reference lookup fails', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'f-1',
      folderId: 'src-folder',
      path: 'old-path',
    });
    model.fileFolder.findFirst.mockResolvedValue({ id: 'dst-folder' });
    model.file.update.mockResolvedValue({
      id: 'f-1',
      folderId: 'dst-folder',
      path: 'new-path',
    });
    model.file.findFirst.mockImplementation(async (args: any) => {
      if (args?.where?.OR) throw new Error('reference lookup unavailable');
      return undefined;
    });
    const { srcAdapter, dstAdapter } = makeMoveAdapters();
    const service = makeMoveService(fileRepo, (folderId) =>
      folderId === 'src-folder'
        ? { adapter: srcAdapter, configId: 'src-cfg' }
        : { adapter: dstAdapter, configId: 'dst-cfg' }
    );

    await service.moveFile('org-1', 'f-1', 'dst-folder');

    expect(model.file.update).toHaveBeenCalled();
    expect(srcAdapter.removeFile).not.toHaveBeenCalled();
  });

  it('a failed DB repoint removes the untracked destination and keeps the source', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({ id: 'f-1', folderId: 'src-folder', path: 'old-path' });
    model.fileFolder.findFirst.mockResolvedValue({ id: 'dst-folder' });
    model.file.update.mockRejectedValue(new Error('database unavailable'));
    const { srcAdapter, dstAdapter } = makeMoveAdapters();
    const service = makeMoveService(fileRepo, (folderId) =>
      folderId === 'src-folder'
        ? { adapter: srcAdapter, configId: 'src-cfg' }
        : { adapter: dstAdapter, configId: 'dst-cfg' }
    );

    await expect(service.moveFile('org-1', 'f-1', 'dst-folder')).rejects.toThrow(
      'database unavailable'
    );

    expect(dstAdapter.writeBuffer).toHaveBeenCalledWith(Buffer.from('bytes'));
    expect(dstAdapter.removeFile).toHaveBeenCalledWith('new-path');
    expect(srcAdapter.removeFile).not.toHaveBeenCalled();
  });

  it('keeps a committed destination when the repoint throws after commit', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique
      .mockResolvedValueOnce({ id: 'f-1', folderId: 'src-folder', path: 'old-path' })
      .mockResolvedValueOnce({ id: 'f-1', folderId: 'dst-folder', path: 'new-path' });
    model.fileFolder.findFirst.mockResolvedValue({ id: 'dst-folder' });
    model.file.update.mockRejectedValue(new Error('response lost'));
    const { srcAdapter, dstAdapter } = makeMoveAdapters();
    const service = makeMoveService(fileRepo, (folderId) =>
      folderId === 'src-folder'
        ? { adapter: srcAdapter, configId: 'src-cfg' }
        : { adapter: dstAdapter, configId: 'dst-cfg' }
    );

    const result = await service.moveFile('org-1', 'f-1', 'dst-folder');

    expect(result).toEqual(expect.objectContaining({ path: 'new-path' }));
    expect(dstAdapter.removeFile).not.toHaveBeenCalled();
    expect(srcAdapter.removeFile).toHaveBeenCalledWith('old-path');
  });

  it('preserves the destination when the repoint fails and the reread also fails', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique
      .mockResolvedValueOnce({ id: 'f-1', folderId: 'src-folder', path: 'old-path' })
      .mockRejectedValueOnce(new Error('read timeout'));
    model.fileFolder.findFirst.mockResolvedValue({ id: 'dst-folder' });
    model.file.update.mockRejectedValue(new Error('database unavailable'));
    const { srcAdapter, dstAdapter } = makeMoveAdapters();
    const service = makeMoveService(fileRepo, (folderId) =>
      folderId === 'src-folder'
        ? { adapter: srcAdapter, configId: 'src-cfg' }
        : { adapter: dstAdapter, configId: 'dst-cfg' }
    );

    await expect(service.moveFile('org-1', 'f-1', 'dst-folder')).rejects.toThrow(
      'database unavailable'
    );

    expect(dstAdapter.removeFile).not.toHaveBeenCalled();
    expect(srcAdapter.removeFile).not.toHaveBeenCalled();
  });

  it('a cleanup failure on a failed repoint does not mask the DB error', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({ id: 'f-1', folderId: 'src-folder', path: 'old-path' });
    model.fileFolder.findFirst.mockResolvedValue({ id: 'dst-folder' });
    model.file.update.mockRejectedValue(new Error('database unavailable'));
    const { srcAdapter, dstAdapter } = makeMoveAdapters();
    dstAdapter.removeFile.mockRejectedValue(new Error('cleanup denied'));
    const service = makeMoveService(fileRepo, (folderId) =>
      folderId === 'src-folder'
        ? { adapter: srcAdapter, configId: 'src-cfg' }
        : { adapter: dstAdapter, configId: 'dst-cfg' }
    );

    await expect(service.moveFile('org-1', 'f-1', 'dst-folder')).rejects.toThrow(
      'database unavailable'
    );

    expect(dstAdapter.removeFile).toHaveBeenCalledWith('new-path');
    expect(srcAdapter.removeFile).not.toHaveBeenCalled();
  });

  it('bulkMove: same-provider files batch-move with no byte transfer', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockImplementation(({ where }: any) =>
      Promise.resolve({
        a: { id: 'a', folderId: 'same-folder', path: 'p-a' },
        b: { id: 'b', folderId: 'same-folder', path: 'p-b' },
      }[where.id as string] ?? null)
    );
    model.fileFolder.findFirst.mockResolvedValue({ id: 'dst-folder' });
    model.file.updateMany.mockResolvedValue({ count: 2 });
    const { srcAdapter } = makeMoveAdapters();
    const service = makeMoveService(fileRepo, () => ({ adapter: srcAdapter, configId: 'cfg-1' }));

    const result = await service.bulkMove('org-1', ['a', 'b'], 'dst-folder');

    expect(result).toEqual({ count: 2, failedIds: [] });
    expect(model.file.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['a', 'b'] }, organizationId: 'org-1' },
      data: { folderId: 'dst-folder', storageProviderId: 'cfg-1' },
    });
    expect(srcAdapter.readFile).not.toHaveBeenCalled();
    expect(srcAdapter.writeBuffer).not.toHaveBeenCalled();
  });

  it('bulkMove: partial failure moves what succeeds and reports the files left behind', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockImplementation(({ where }: any) =>
      Promise.resolve({
        a: { id: 'a', folderId: 'same-folder', path: 'p-a' },
        b: { id: 'b', folderId: 'src-folder', path: 'p-b' },
        c: { id: 'c', folderId: 'src-folder', path: 'p-c' },
      }[where.id as string] ?? null)
    );
    model.fileFolder.findFirst.mockResolvedValue({ id: 'dst-folder' });
    model.file.updateMany.mockResolvedValue({ count: 1 });
    model.file.update.mockResolvedValue({ id: 'b', folderId: 'dst-folder', path: 'new-path-b' });
    const { srcAdapter, dstAdapter } = makeMoveAdapters();
    dstAdapter.writeBuffer
      .mockReset()
      .mockResolvedValueOnce('new-path-b')
      .mockRejectedValueOnce(new Error('bucket exploded'));
    const service = makeMoveService(fileRepo, (folderId) =>
      folderId === 'src-folder'
        ? { adapter: srcAdapter, configId: 'src-cfg' }
        : { adapter: dstAdapter, configId: 'dst-cfg' }
    );

    const result = await service.bulkMove('org-1', ['a', 'b', 'c'], 'dst-folder');

    // a took the batched cheap path, b migrated, c failed and was skipped.
    expect(result).toEqual({ count: 2, failedIds: ['c'] });
    expect(model.file.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['a'] }, organizationId: 'org-1' },
      data: { folderId: 'dst-folder', storageProviderId: 'dst-cfg' },
    });
    expect(model.file.update).toHaveBeenCalledTimes(1);
    expect(model.file.update).toHaveBeenCalledWith({
      where: { id: 'b', organizationId: 'org-1' },
      data: { folderId: 'dst-folder', path: 'new-path-b', storageProviderId: 'dst-cfg' },
    });
    expect(srcAdapter.removeFile).toHaveBeenCalledTimes(1);
    expect(srcAdapter.removeFile).toHaveBeenCalledWith('p-b');
    expect(srcAdapter.readFile).toHaveBeenCalledWith('p-b');
    expect(srcAdapter.readFile).toHaveBeenCalledWith('p-c');
  });

  it('bulkMove: reports a selected file that no longer exists', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockImplementation(({ where }: any) =>
      Promise.resolve({
        a: { id: 'a', folderId: 'same-folder', path: 'p-a' },
      }[where.id as string] ?? null)
    );
    model.fileFolder.findFirst.mockResolvedValue({ id: 'dst-folder' });
    model.file.updateMany.mockResolvedValue({ count: 1 });
    const { srcAdapter } = makeMoveAdapters();
    const service = makeMoveService(fileRepo, () => ({ adapter: srcAdapter, configId: 'cfg-1' }));

    const result = await service.bulkMove('org-1', ['a', 'missing'], 'dst-folder');

    expect(result).toEqual({ count: 1, failedIds: ['missing'] });
  });

  it('bulkMove: names cheap-path files that disappear before the batch update', async () => {
    const { fileRepo, model } = makeRepo();
    const rows: Record<string, any> = {
      a: { id: 'a', folderId: 'same-folder', path: 'p-a' },
      b: { id: 'b', folderId: 'same-folder', path: 'p-b' },
    };
    model.file.findUnique.mockImplementation(({ where }: any) =>
      Promise.resolve(rows[where.id as string] ?? null)
    );
    model.fileFolder.findFirst.mockResolvedValue({ id: 'dst-folder' });
    // Only `a` is updated; `b` was deleted between the ownership read and the
    // update, so the batch count is one short of the requested set.
    model.file.updateMany.mockImplementation(async () => {
      rows.a.folderId = 'dst-folder';
      return { count: 1 };
    });
    const { srcAdapter } = makeMoveAdapters();
    const service = makeMoveService(fileRepo, () => ({ adapter: srcAdapter, configId: 'cfg-1' }));

    const result = await service.bulkMove('org-1', ['a', 'b'], 'dst-folder');

    expect(result).toEqual({ count: 1, failedIds: ['b'] });
  });

  it("bulkMove: a failed repoint cleans up that file's destination copy", async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'b',
      folderId: 'src-folder',
      path: 'p-b',
    });
    model.fileFolder.findFirst.mockResolvedValue({ id: 'dst-folder' });
    model.file.update.mockRejectedValue(new Error('database unavailable'));
    const { srcAdapter, dstAdapter } = makeMoveAdapters();
    const service = makeMoveService(fileRepo, (folderId) =>
      folderId === 'src-folder'
        ? { adapter: srcAdapter, configId: 'src-cfg' }
        : { adapter: dstAdapter, configId: 'dst-cfg' }
    );

    const result = await service.bulkMove('org-1', ['b'], 'dst-folder');

    expect(result).toEqual({ count: 0, failedIds: ['b'] });
    expect(dstAdapter.writeBuffer).toHaveBeenCalledWith(Buffer.from('bytes'));
    expect(dstAdapter.removeFile).toHaveBeenCalledWith('new-path');
    expect(srcAdapter.removeFile).not.toHaveBeenCalled();
  });

  it('bulkMove: keeps a shared source object referenced by another tenant', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'b',
      folderId: 'src-folder',
      path: 'p-b',
    });
    model.fileFolder.findFirst.mockResolvedValue({ id: 'dst-folder' });
    model.file.update.mockResolvedValue({
      id: 'b',
      folderId: 'dst-folder',
      path: 'new-path-b',
    });
    mockStorageReferenceRows(model, [
      { id: 'other-tenant-file', organizationId: 'org-2', path: 'p-b' },
    ]);
    const { srcAdapter, dstAdapter } = makeMoveAdapters();
    const service = makeMoveService(fileRepo, (folderId) =>
      folderId === 'src-folder'
        ? { adapter: srcAdapter, configId: 'src-cfg' }
        : { adapter: dstAdapter, configId: 'dst-cfg' }
    );

    const result = await service.bulkMove('org-1', ['b'], 'dst-folder');

    expect(result).toEqual({ count: 1, failedIds: [] });
    expect(model.file.update).toHaveBeenCalled();
    expect(srcAdapter.removeFile).not.toHaveBeenCalled();
  });
});

describe('FileService — design metadata backfill', () => {
  const imageDoc = {
    version: DESIGNER_DOC_VERSION,
    mode: 'image',
    outputs: [{
      id: 'out-1',
      formatId: 'square',
      name: 'Square',
      width: 1080,
      height: 1080,
      children: [],
    }],
  } as any;
  const videoBytes = () => Buffer.from(zipSync({
    'manifest.json': strToU8(JSON.stringify(buildPostmillManifest(imageDoc, 'Video'))),
    'doc.json': strToU8(JSON.stringify({
      ...imageDoc,
      mode: 'video',
      outputs: [{ ...imageDoc.outputs[0], fps: 30, durationMs: 7500, tracks: [] }],
    })),
  }));

  const setup = (rows: any[], readFile = vi.fn()) => {
    const repository = {
      findDesignFilesForMetadataBackfill: vi.fn()
        .mockResolvedValueOnce(rows)
        .mockResolvedValue([]),
      updateFileMetadata: vi.fn().mockResolvedValue({ count: 1 }),
    };
    readFile.mockResolvedValue(Buffer.from(buildPostmillFile(imageDoc, 'Image')));
    const storage = {
      resolveAdapterForFile: vi.fn().mockResolvedValue({ adapter: { readFile }, configId: null }),
    };
    return {
      service: new FileService(repository as any, storage as any),
      repository,
      storage,
      readFile,
    };
  };

  it('merges recovered metadata without removing existing keys', async () => {
    const rows = [{
      id: 'file-1',
      path: 'design.pdesign',
      folderId: 'folder-1',
      metadata: { source: 'design-export', kind: 'design', designId: 'd1', attribution: 'Ada' },
    }];
    const { service, repository, storage } = setup(rows);

    await expect(service.backfillDesignMetadata('org-1')).resolves.toEqual({
      scanned: 1,
      updated: 1,
      skipped: 0,
      failed: 0,
    });
    expect(storage.resolveAdapterForFile).toHaveBeenCalledWith(
      expect.objectContaining({ folderId: 'folder-1' }),
      'org-1'
    );
    expect(repository.updateFileMetadata).toHaveBeenCalledWith('org-1', 'file-1', {
      source: 'design-export',
      kind: 'design',
      designId: 'd1',
      attribution: 'Ada',
      mode: 'image',
    });
  });

  it('persists only the unresolved guard when secondary-owner lookup rejects', async () => {
    const row = {
      id: 'file-1',
      path: 'https://cdn-p.example.com/org-1/design.pdesign',
      thumbnail: 'https://cdn-q.example.com/org-1/thumb.png',
      folderId: null,
      storageProviderId: 'P',
      fileSize: 100,
      metadata: { source: 'design-export' },
    };
    const model = makeModel();
    model.file.findMany
      .mockResolvedValueOnce([row])
      .mockResolvedValueOnce([]);
    model.file.findFirst.mockResolvedValue({
      path: row.path,
      thumbnail: row.thumbnail,
      storageProviderId: row.storageProviderId,
      metadata: row.metadata,
      storageIdentityKeys: [],
    });
    model.file.updateMany.mockResolvedValue({ count: 1 });
    const repository = new FileRepository({ model } as any, { model } as any);
    const readFile = vi.fn().mockResolvedValue(
      Buffer.from(buildPostmillFile(imageDoc, 'Image'))
    );
    const storage = {
      resolveAdapterForFile: vi.fn().mockResolvedValue({
        adapter: { readFile },
        configId: 'P',
      }),
      resolveStorageConfigIdsForPaths: vi
        .fn()
        .mockRejectedValue(new Error('secondary owner lookup failed')),
    };
    const service = new FileService(repository as any, storage as any);

    await expect(service.backfillDesignMetadata('org-1')).resolves.toEqual({
      scanned: 1,
      updated: 1,
      skipped: 0,
      failed: 0,
    });

    const data = model.file.updateMany.mock.calls[0][0].data;
    expect(data.storageIdentityKeys).toEqual(['unresolved']);
    expect(data.storageIdentityKeys).not.toContain(
      STORAGE_IDENTITY_KEYS_SCHEMA_KEY
    );
  });

  it('persists only the unresolved guard when config metadata lookup rejects', async () => {
    const row = {
      id: 'file-1',
      path: 'https://cdn-p.example.com/org-1/design.pdesign',
      thumbnail: 'https://cdn-q.example.com/org-1/thumb.png',
      folderId: null,
      storageProviderId: 'P',
      fileSize: 100,
      metadata: { source: 'design-export' },
    };
    const model = makeModel();
    model.file.findMany
      .mockResolvedValueOnce([row])
      .mockResolvedValueOnce([]);
    model.file.findFirst.mockResolvedValue({
      path: row.path,
      thumbnail: row.thumbnail,
      storageProviderId: row.storageProviderId,
      metadata: row.metadata,
      storageIdentityKeys: [],
    });
    model.file.updateMany.mockResolvedValue({ count: 1 });
    const repository = new FileRepository({ model } as any, { model } as any);
    const readFile = vi.fn().mockResolvedValue(
      Buffer.from(buildPostmillFile(imageDoc, 'Image'))
    );
    const storage = {
      resolveAdapterForFile: vi.fn().mockResolvedValue({
        adapter: { readFile },
        configId: 'P',
      }),
      resolveStorageConfigIdsForPaths: vi
        .fn()
        .mockResolvedValue(new Map([[row.thumbnail, 'Q']])),
      getStorageIdentityMetadataForConfigs: vi
        .fn()
        .mockRejectedValue(new Error('metadata lookup failed')),
    };
    const service = new FileService(repository as any, storage as any);

    await expect(service.backfillDesignMetadata('org-1')).resolves.toEqual({
      scanned: 1,
      updated: 1,
      skipped: 0,
      failed: 0,
    });

    const data = model.file.updateMany.mock.calls[0][0].data;
    expect(data.storageIdentityKeys).toEqual(['unresolved']);
    expect(data.storageIdentityKeys).not.toContain(
      STORAGE_IDENTITY_KEYS_SCHEMA_KEY
    );
  });

  it('recovers video duration and counts per-file failures without aborting', async () => {
    const rows = [
      { id: 'bad', path: 'bad.pdesign', folderId: null, metadata: null },
      { id: 'video', path: 'video.pdesign', folderId: null, metadata: { kind: 'template' } },
    ];
    const readFile = vi.fn()
      .mockRejectedValueOnce(new Error('missing object'))
      .mockResolvedValueOnce(videoBytes());
    const { service, repository } = setup(rows, readFile);

    await expect(service.backfillDesignMetadata('org-1')).resolves.toEqual({
      scanned: 2,
      updated: 1,
      skipped: 0,
      failed: 1,
    });
    expect(repository.updateFileMetadata).toHaveBeenCalledOnce();
    expect(repository.updateFileMetadata).toHaveBeenCalledWith('org-1', 'video', {
      kind: 'template',
      mode: 'video',
      durationMs: 7500,
    });
  });

  it('skips oversized files without resolving storage or reading bytes', async () => {
    const rows = [{
      id: 'huge',
      path: 'huge.pdesign',
      folderId: 'folder-1',
      fileSize: DESIGN_IMPORT_MAX_BYTES + 1,
      metadata: null,
    }];
    const { service, storage, repository } = setup(rows);

    await expect(service.backfillDesignMetadata('org-1')).resolves.toEqual({
      scanned: 1,
      updated: 0,
      skipped: 1,
      failed: 0,
    });
    expect(storage.resolveAdapterForFile).not.toHaveBeenCalled();
    expect(repository.updateFileMetadata).not.toHaveBeenCalled();
  });

  it('stops after 100 successful backfills', async () => {
    const rows = Array.from({ length: 25 }, (_, index) => ({
      id: `file-${index}`,
      path: `${index}.pdesign`,
      folderId: null,
      metadata: null,
    }));
    const repository = {
      findDesignFilesForMetadataBackfill: vi.fn().mockResolvedValue(rows),
      updateFileMetadata: vi.fn().mockResolvedValue({ count: 1 }),
    };
    const storage = {
      resolveAdapterForFile: vi.fn().mockResolvedValue({
        adapter: {
          readFile: vi.fn().mockResolvedValue(Buffer.from(buildPostmillFile(imageDoc, 'Image'))),
        },
        configId: null,
      }),
    };
    const service = new FileService(repository as any, storage as any);

    const result = await service.backfillDesignMetadata('org-1');

    expect(result.scanned).toBe(100);
    expect(repository.findDesignFilesForMetadataBackfill).toHaveBeenCalledTimes(4);
    expect(repository.updateFileMetadata).toHaveBeenCalledTimes(100);
  });

  it('updates every file across 25-file batch boundaries', async () => {
    const rows = Array.from({ length: 60 }, (_, index) => ({
      id: `file-${String(index).padStart(3, '0')}`,
      path: `${index}.pdesign`,
      folderId: null,
      metadata: null,
    }));
    let remaining = rows;
    const repository = {
      findDesignFilesForMetadataBackfill: vi.fn().mockImplementation(
        (_org: string, limit: number, cursor?: string) =>
          Promise.resolve(
            remaining
              .filter((row) => !cursor || row.id > cursor)
              .slice(0, limit)
          )
      ),
      updateFileMetadata: vi.fn().mockImplementation((_org: string, id: string) => {
        remaining = remaining.filter((row) => row.id !== id);
        return Promise.resolve({ count: 1 });
      }),
    };
    const adapter = {
      readFile: vi.fn().mockResolvedValue(Buffer.from(buildPostmillFile(imageDoc, 'Image'))),
    };
    const storage = {
      resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
      resolveAdapterForFile: vi.fn().mockResolvedValue({ adapter, configId: null }),
    };
    const service = new FileService(repository as any, storage as any);

    await expect(service.backfillDesignMetadata('org-1')).resolves.toEqual({
      scanned: 60,
      updated: 60,
      skipped: 0,
      failed: 0,
    });
    expect(remaining).toHaveLength(0);
    expect(repository.findDesignFilesForMetadataBackfill).toHaveBeenCalledTimes(3);
  });

  it('does not loop forever when a file cannot be backfilled', async () => {
    const rows = Array.from({ length: 60 }, (_, index) => ({
      id: `file-${String(index).padStart(3, '0')}`,
      path: `${index}.pdesign`,
      folderId: null,
      metadata: null,
    }));
    let remaining = rows;
    const repository = {
      findDesignFilesForMetadataBackfill: vi.fn().mockImplementation(
        (_org: string, limit: number, cursor?: string) =>
          Promise.resolve(
            remaining
              .filter((row) => !cursor || row.id > cursor)
              .slice(0, limit)
          )
      ),
      updateFileMetadata: vi.fn().mockImplementation((_org: string, id: string) => {
        remaining = remaining.filter((row) => row.id !== id);
        return Promise.resolve({ count: 1 });
      }),
    };
    const readFile = vi.fn().mockImplementation((path: string) =>
      path === '0.pdesign'
        ? Promise.reject(new Error('missing object'))
        : Promise.resolve(Buffer.from(buildPostmillFile(imageDoc, 'Image')))
    );
    const storage = {
      resolveAdapterForFolder: vi.fn().mockResolvedValue({ readFile }),
      resolveAdapterForFile: vi.fn().mockResolvedValue({ adapter: { readFile }, configId: null }),
    };
    const service = new FileService(repository as any, storage as any);

    await expect(service.backfillDesignMetadata('org-1')).resolves.toEqual({
      scanned: 60,
      updated: 59,
      skipped: 0,
      failed: 1,
    });
    expect(remaining.map((row) => row.id)).toEqual(['file-000']);
    expect(repository.findDesignFilesForMetadataBackfill).toHaveBeenCalledTimes(3);
  });

  it('pages past unprocessable files to backfill a later file', async () => {
    const failing = Array.from({ length: 100 }, (_, index) => ({
      id: `fail-${String(index).padStart(3, '0')}`,
      path: `fail-${index}.pdesign`,
      folderId: null,
      metadata: null,
    }));
    const good = {
      id: 'good',
      path: 'good.pdesign',
      folderId: null,
      metadata: null,
    };
    const all = [...failing, good];
    const repository = {
      findDesignFilesForMetadataBackfill: vi.fn(
        (_org: string, limit: number, cursor?: string) => {
          const start = cursor
            ? all.findIndex((row) => row.id === cursor) + 1
            : 0;
          return Promise.resolve(all.slice(start, start + limit));
        }
      ),
      updateFileMetadata: vi.fn().mockResolvedValue({ count: 1 }),
    };
    const readFile = vi.fn((filePath: string) =>
      filePath === 'good.pdesign'
        ? Promise.resolve(Buffer.from(buildPostmillFile(imageDoc, 'Image')))
        : Promise.reject(new Error('missing object'))
    );
    const storage = {
      resolveAdapterForFolder: vi.fn().mockResolvedValue({ readFile }),
      resolveAdapterForFile: vi.fn().mockResolvedValue({ adapter: { readFile }, configId: null }),
    };
    const service = new FileService(repository as any, storage as any);

    await expect(service.backfillDesignMetadata('org-1')).resolves.toEqual({
      scanned: 101,
      updated: 1,
      skipped: 0,
      failed: 100,
    });
    expect(repository.findDesignFilesForMetadataBackfill).toHaveBeenCalledTimes(5);
    expect(repository.updateFileMetadata).toHaveBeenCalledOnce();
    expect(repository.updateFileMetadata).toHaveBeenCalledWith(
      'org-1',
      'good',
      expect.objectContaining({ mode: 'image' })
    );
  });
});

describe('FileService — importFromUrl download error mapping', () => {
  function responseWithBody(chunks: Buffer[], failure?: Error) {
    const all = Buffer.concat(chunks);
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'image/png' }),
      body: Readable.from(
        (async function* () {
          for (const chunk of chunks) yield chunk;
          if (failure) throw failure;
        })(),
      ),
      arrayBuffer: async () =>
        all.buffer.slice(all.byteOffset, all.byteOffset + all.byteLength),
    } as unknown as Response;
  }

  it('keeps 413 when readResponseCapped hits the byte cap', async () => {
    mockSafeFetch.mockResolvedValue(
      responseWithBody(
        [Buffer.from('partial')],
        new CappedStreamError('File too large (max 512 MB)'),
      ),
    );
    const { fileRepo } = makeRepo();
    const service = makeService(fileRepo);

    const err = await service
      .importFromUrl('org-1', {
        url: 'https://example.com/huge.png',
        name: 'huge.png',
        type: 'image',
      })
      .catch((e) => e);

    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).getStatus()).toBe(413);
    expect((err as HttpException).message).toBe('File too large (max 512 MB)');
  });

  it('maps a connection dropped mid-download to 502, not 413', async () => {
    mockSafeFetch.mockResolvedValue(
      responseWithBody([Buffer.from('partial')], new Error('terminated')),
    );
    const { fileRepo } = makeRepo();
    const service = makeService(fileRepo);

    const err = await service
      .importFromUrl('org-1', {
        url: 'https://example.com/dropped.png',
        name: 'dropped.png',
        type: 'image',
      })
      .catch((e) => e);

    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).getStatus()).toBe(502);
    expect((err as HttpException).message).toBe('Could not download the file');
  });

  it('forwards the folder BYO config id to the hosted-quota check on save', async () => {
    mockSafeFetch.mockResolvedValue(responseWithBody([Buffer.from('image')]));
    const { fileRepo, model } = makeRepo();
    model.fileFolder.findFirst.mockResolvedValue({
      id: 'byo-folder',
      organizationId: 'org-1',
    });
    model.file.create.mockResolvedValue({ id: 'file-1' });
    const writeBuffer = vi.fn().mockResolvedValue('https://byo.example.com/img.png');
    const removeFile = vi.fn().mockResolvedValue(undefined);
    const storageService = {
      resolveAdapterForFolderWithConfigId: vi
        .fn()
        .mockResolvedValue({
          adapter: { writeBuffer, removeFile },
          configId: 's3-1',
        }),
      assertWithinProviderQuota: vi.fn().mockResolvedValue(undefined),
      withHostedStorageQuota: vi
        .fn()
        .mockImplementation(async (_org, _bytes, write) => write()),
      normalizeStorageProviderId: vi
        .fn()
        .mockImplementation(async (_org: string, id: string | null) => id ?? null),
      resolveFolderBinding: vi
        .fn()
        .mockResolvedValue({ configId: 's3-1', mounted: true }),
    };
    const service = new FileService(fileRepo, storageService as any);

    await service.importFromUrl('org-1', {
      url: 'https://example.com/byo.png',
      name: 'byo.png',
      folderId: 'byo-folder',
      type: 'image',
    });

    expect(
      storageService.resolveAdapterForFolderWithConfigId
    ).toHaveBeenCalledWith('byo-folder', 'org-1', { forWrite: true });
    expect(storageService.assertWithinProviderQuota).toHaveBeenCalledWith(
      expect.anything(),
      'org-1',
      5,
      's3-1'
    );
    expect(storageService.withHostedStorageQuota).toHaveBeenCalledWith(
      'org-1',
      5,
      expect.any(Function),
      's3-1'
    );
  });

  it('logs the download host without leaking signed URL tokens', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    mockSafeFetch.mockResolvedValue(
      responseWithBody([Buffer.from('partial')], new Error('terminated')),
    );
    const { fileRepo } = makeRepo();
    const service = makeService(fileRepo);

    await service
      .importFromUrl('org-1', {
        url: 'https://cdn.example.com/a.png?X-Amz-Signature=sekret&token=t0k',
        name: 'a.png',
        type: 'image',
      })
      .catch(() => undefined);

    const logged = warn.mock.calls.map((call) => String(call[0])).join('\n');
    expect(logged).toContain('cdn.example.com');
    expect(logged).not.toContain('sekret');
    expect(logged).not.toContain('t0k');
    warn.mockRestore();
  });
});

describe('FileService — assertImportFolderWritable', () => {
  it('validates an owned folder for write using the resolved folder id', async () => {
    const { fileRepo, model } = makeRepo();
    model.fileFolder.findFirst.mockResolvedValue({
      id: 'root-1',
      organizationId: 'org-1',
    });
    const { storageService } = makeServiceMocks();
    const service = new FileService(fileRepo, storageService as any);

    await service.assertImportFolderWritable('org-1', 'root-1');

    expect(storageService.resolveStorageConfigIdForFolder).toHaveBeenCalledWith(
      'root-1',
      'org-1',
      { forWrite: true },
    );
  });

  it('falls back to the default folder for a foreign id', async () => {
    const { fileRepo, model } = makeRepo();
    model.fileFolder.findFirst.mockResolvedValue(null);
    const { storageService } = makeServiceMocks();
    const service = new FileService(fileRepo, storageService as any);

    await service.assertImportFolderWritable('org-1', 'foreign-folder');

    expect(storageService.resolveStorageConfigIdForFolder).toHaveBeenCalledWith(
      undefined,
      'org-1',
      { forWrite: true },
    );
  });

  it('propagates the unmounted-folder rejection', async () => {
    const { fileRepo, model } = makeRepo();
    model.fileFolder.findFirst.mockResolvedValue({
      id: 'root-1',
      organizationId: 'org-1',
    });
    const { storageService } = makeServiceMocks();
    storageService.resolveStorageConfigIdForFolder.mockRejectedValue(
      new BadRequestException('This folder belongs to an unmounted storage provider. Remount it or move the files first.'),
    );
    const service = new FileService(fileRepo, storageService as any);

    await expect(
      service.assertImportFolderWritable('org-1', 'root-1'),
    ).rejects.toMatchObject({ status: 400 });
  });
});

describe('FileService — save-media path import', () => {
  const filePath = 'https://app.example.com/uploads/org-1/result.png';
  const bytes = Buffer.from('bytes');

  it('reads through the owner when the destination folder uses the same provider', async () => {
    const adapter = { readFile: vi.fn().mockResolvedValue(bytes) };
    const storage = {
      resolveAdapterForPathWithConfigId: vi.fn().mockResolvedValue({
        adapter,
        configId: 'byo-1',
      }),
      resolveAdapterForFolderWithConfigId: vi.fn().mockResolvedValue({
        adapter,
        configId: 'byo-1',
      }),
      assertWithinQuota: vi.fn().mockResolvedValue(undefined),
      assertWithinProviderQuota: vi.fn().mockResolvedValue(undefined),
    };
    const service = new FileService({} as any, storage as any);

    const result = await service.importFromPath('org-1', filePath, 'folder-1');

    expect(adapter.readFile).toHaveBeenCalledWith(filePath);
    expect(storage.assertWithinQuota).toHaveBeenCalledWith(
      'org-1',
      bytes.length,
      'byo-1',
    );
    expect(result).toMatchObject({
      fileSize: bytes.length,
      configId: 'byo-1',
      path: filePath,
    });
    expect(result.cleanup).toBeUndefined();
  });

  it('copies a base-storage object into a folder mounted on another provider', async () => {
    const source = { readFile: vi.fn().mockResolvedValue(bytes) };
    const destination = {
      writeBuffer: vi.fn().mockResolvedValue('https://byo.example.com/org-1/copied.png'),
      removeFile: vi.fn().mockResolvedValue(undefined),
    };
    const storage = {
      resolveAdapterForPathWithConfigId: vi.fn().mockResolvedValue({
        adapter: source,
        configId: null,
      }),
      resolveAdapterForFolderWithConfigId: vi.fn().mockResolvedValue({
        adapter: destination,
        configId: 'byo-1',
      }),
      assertWithinQuota: vi.fn().mockResolvedValue(undefined),
      assertWithinProviderQuota: vi.fn().mockResolvedValue(undefined),
    };
    const service = new FileService({} as any, storage as any);

    const result = await service.importFromPath('org-1', filePath, 'folder-1');

    expect(source.readFile).toHaveBeenCalledWith(filePath);
    expect(storage.assertWithinProviderQuota).toHaveBeenCalledWith(
      destination,
      'org-1',
      bytes.length,
      'byo-1',
    );
    expect(destination.writeBuffer).toHaveBeenCalledWith(bytes);
    expect(result).toMatchObject({
      fileSize: bytes.length,
      path: 'https://byo.example.com/org-1/copied.png',
    });

    await result.cleanup?.();
    expect(destination.removeFile).toHaveBeenCalledWith(
      'https://byo.example.com/org-1/copied.png',
    );
  });

  it('rejects a path that belongs to no org storage prefix', async () => {
    const storage = {
      resolveAdapterForPathWithConfigId: vi.fn().mockResolvedValue(null),
      resolveAdapterForFolderWithConfigId: vi.fn(),
    };
    const service = new FileService({} as any, storage as any);

    await expect(
      service.importFromPath('org-1', 'https://evil.example.com/x.png', 'folder-1'),
    ).rejects.toMatchObject({ status: 400, message: 'Invalid storage path' });
    expect(storage.resolveAdapterForFolderWithConfigId).not.toHaveBeenCalled();
  });

  it('returns 404 when the owning provider cannot read the object', async () => {
    const storage = {
      resolveAdapterForPathWithConfigId: vi.fn().mockResolvedValue({
        adapter: { readFile: vi.fn().mockRejectedValue(new Error('NoSuchKey')) },
        configId: null,
      }),
      resolveAdapterForFolderWithConfigId: vi.fn().mockResolvedValue({
        adapter: {},
        configId: 'byo-1',
      }),
      assertWithinQuota: vi.fn(),
      assertWithinProviderQuota: vi.fn(),
    };
    const service = new FileService({} as any, storage as any);

    await expect(
      service.importFromPath('org-1', filePath, 'folder-1'),
    ).rejects.toMatchObject({ status: 404, message: 'Storage object not found' });
    expect(storage.assertWithinProviderQuota).not.toHaveBeenCalled();
  });

  it('cleans up a copied object when its row cannot be saved', async () => {
    const cleanup = vi.fn().mockResolvedValue(undefined);
    const repository = {
      saveFile: vi.fn().mockRejectedValue(new Error('row write failed')),
    };
    const storage = {
      assertWithinQuota: vi.fn().mockResolvedValue(undefined),
      withHostedStorageQuota: vi
        .fn()
        .mockImplementation(async (_orgId, _bytes, write) => write()),
      resolveStorageConfigIdForFolder: vi.fn().mockResolvedValue(null),
      resolveAdapterForFolder: vi.fn(),
    };
    const service = new FileService(repository as any, storage as any);

    await expect(
      service.bulkSave('org-1', [
        { name: 'a.png', path: 'https://byo/copied.png', cleanup },
      ]),
    ).rejects.toThrow('row write failed');
    expect(cleanup).toHaveBeenCalledTimes(1);
  });
});

describe('FileService — saved-media notice', () => {
  const makeNotification = () => ({ notify: vi.fn().mockResolvedValue(undefined) });

  it('notifies only the uploader, in-app only, for org-owned rows', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findMany.mockResolvedValue([
      { id: 'file-1', name: 'asset.png', originalName: 'asset.png' },
      { id: 'file-2', name: 'clip.mp4', originalName: 'clip.mp4' },
    ]);
    const notifications = makeNotification();
    const service = new FileService(fileRepo, {} as any, undefined, notifications as any);

    await expect(
      service.notifySavedMedia('org-1', 'user-1', ['file-1', 'file-2', 'file-1'])
    ).resolves.toEqual({ notified: true });

    expect(model.file.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: { in: ['file-1', 'file-2'] },
          organizationId: 'org-1',
          deletedAt: null,
        },
      })
    );
    expect(notifications.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: 'org-1',
        category: 'media',
        targetUserIds: ['user-1'],
        inAppTargetUserId: 'user-1',
        channels: { email: false, push: false, inApp: true, comms: false },
        link: '/files',
        metadata: expect.objectContaining({
          reason: 'composer-left',
          fileIds: ['file-1', 'file-2'],
        }),
      })
    );
    expect(notifications.notify.mock.calls[0][0].message).toContain('asset.png');
  });

  it('covers a late-saved batch larger than 50 files in one notice', async () => {
    const { fileRepo, model } = makeRepo();
    const rows = Array.from({ length: 51 }, (_, i) => ({
      id: `file-${i + 1}`,
      name: `asset-${i + 1}.png`,
      originalName: `asset-${i + 1}.png`,
    }));
    model.file.findMany.mockResolvedValue(rows);
    const notifications = makeNotification();
    const service = new FileService(fileRepo, {} as any, undefined, notifications as any);

    await expect(
      service.notifySavedMedia('org-1', 'user-1', rows.map((row) => row.id))
    ).resolves.toEqual({ notified: true });

    expect(notifications.notify).toHaveBeenCalledTimes(1);
    const options = notifications.notify.mock.calls[0][0];
    expect(options.metadata.fileIds).toEqual(rows.map((row) => row.id));
    expect(options.message).toContain('and 48 more');
  });

  it('does not notify for ids the org does not own', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findMany.mockResolvedValue([]);
    const notifications = makeNotification();
    const service = new FileService(fileRepo, {} as any, undefined, notifications as any);

    await expect(
      service.notifySavedMedia('org-1', 'user-1', ['file-other-org'])
    ).resolves.toEqual({ notified: false });
    expect(notifications.notify).not.toHaveBeenCalled();
  });

  it('swallows a notification failure so the upload response is unaffected', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findMany.mockResolvedValue([
      { id: 'file-1', name: 'asset.png', originalName: null },
    ]);
    const notifications = {
      notify: vi.fn().mockRejectedValue(new Error('smtp down')),
    };
    const service = new FileService(fileRepo, {} as any, undefined, notifications as any);

    await expect(
      service.notifySavedMedia('org-1', 'user-1', ['file-1'])
    ).resolves.toEqual({ notified: false });
  });

  it('is a no-op when no notification service is wired', async () => {
    const { fileRepo, model } = makeRepo();
    const service = new FileService(fileRepo, {} as any);

    await expect(
      service.notifySavedMedia('org-1', 'user-1', ['file-1'])
    ).resolves.toEqual({ notified: false });
    expect(model.file.findMany).not.toHaveBeenCalled();
  });
});

describe('FileService — media reclassification', () => {
  it('merges both MIME aliases without discarding existing metadata', async () => {
    const repository = { reclassifyFile: vi.fn().mockResolvedValue({ count: 1 }) };
    const service = new FileService(repository as any, {} as any);

    await service.reclassifyFile('org-1', 'file-1', 'audio', 'audio/webm', {
      provider: 'elevenlabs',
      durationSeconds: 3,
      mime: 'video/webm',
      attribution: { author: 'Ada' },
    });

    expect(repository.reclassifyFile).toHaveBeenCalledWith('org-1', 'file-1', 'audio', {
      provider: 'elevenlabs',
      durationSeconds: 3,
      mime: 'audio/webm',
      mimeType: 'audio/webm',
      attribution: { author: 'Ada' },
    });
  });
});

describe('FileService — folder storage binding (KAN-1435)', () => {
  function makeFolderService() {
    const { fileRepo, model } = makeRepo();
    model.fileFolder.create.mockResolvedValue({ id: 'folder-1' });
    const storageService = {
      assertFolderProviderBinding: vi.fn().mockResolvedValue({ id: 'r2-1' }),
    };
    return {
      service: new FileService(fileRepo, storageService as any),
      model,
      storageService,
    };
  }

  it('validates a client-supplied provider binding before creating the folder', async () => {
    const { service, model, storageService } = makeFolderService();

    await service.createFolder('org-1', {
      name: 'BYO root',
      storageProviderId: 'r2-1',
    });

    expect(storageService.assertFolderProviderBinding).toHaveBeenCalledWith(
      'r2-1',
      'org-1'
    );
    expect(model.fileFolder.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          organizationId: 'org-1',
          storageProviderId: 'r2-1',
        }),
      })
    );
  });

  it('does not create a folder when the provider binding is rejected', async () => {
    const { service, model, storageService } = makeFolderService();
    storageService.assertFolderProviderBinding.mockRejectedValue(
      Object.assign(new Error('not mounted'), { status: 400 })
    );

    await expect(
      service.createFolder('org-1', { name: 'bad', storageProviderId: 'r2-1' })
    ).rejects.toMatchObject({ status: 400 });
    expect(model.fileFolder.create).not.toHaveBeenCalled();
  });

  it('rejects a provider-bound folder that has a parent', async () => {
    const { service, model, storageService } = makeFolderService();
    model.fileFolder.findFirst.mockResolvedValue({ id: 'parent-1' });

    await expect(
      service.createFolder('org-1', {
        name: 'nested mount',
        parentId: 'parent-1',
        storageProviderId: 'r2-1',
      })
    ).rejects.toMatchObject({ status: 400 });
    expect(storageService.assertFolderProviderBinding).not.toHaveBeenCalled();
    expect(model.fileFolder.create).not.toHaveBeenCalled();
  });

  it('creates an ordinary folder without consulting storage', async () => {
    const { service, model, storageService } = makeFolderService();

    await service.createFolder('org-1', { name: 'plain' });

    expect(storageService.assertFolderProviderBinding).not.toHaveBeenCalled();
    expect(model.fileFolder.create).toHaveBeenCalled();
  });
});

describe('FileService — upload destination', () => {
  const tree = [
    {
      id: 'folder-a',
      name: 'Brand assets',
      children: [
        { id: 'folder-b', name: 'Logos & marks', children: [] },
      ],
    },
  ];

  it('resolves the display name and the library path for the folder', async () => {
    const { fileRepo } = makeRepo();
    const service = makeService(fileRepo);
    vi.spyOn(fileRepo, 'getFolderTree').mockResolvedValue(tree as never);

    await expect(service.getFolderDestination('org-1', 'folder-b')).resolves.toEqual({
      name: 'Logos & marks',
      link: '/files/Brand%20assets/Logos%20%26%20marks',
    });
  });

  it('falls back to the library root for no folder or a foreign id', async () => {
    const { fileRepo } = makeRepo();
    const service = makeService(fileRepo);
    vi.spyOn(fileRepo, 'getFolderTree').mockResolvedValue(tree as never);

    await expect(service.getFolderDestination('org-1', null)).resolves.toEqual({
      name: null,
      link: '/files',
    });
    await expect(service.getFolderDestination('org-1', 'foreign')).resolves.toEqual({
      name: null,
      link: '/files',
    });
  });
});

describe('FileService — importFromPath error mapping', () => {
  // An org-owned path: both the prefix check (release) and the namespace check
  // (#1908) must accept it, so this suite survives either version of the guard.
  const ownedPath = 'https://app.example.com/uploads/org-1/owned.png';

  function makeImportService() {
    const adapter = {
      readFile: vi.fn().mockResolvedValue(Buffer.from('bytes')),
    };
    const storageService = {
      getOrgStoragePublicPrefixes: vi
        .fn()
        .mockResolvedValue(['https://app.example.com/uploads/']),
      isOrgStoragePath: vi.fn().mockResolvedValue(true),
      resolveAdapterForPathWithConfigId: vi
        .fn()
        .mockResolvedValue({ adapter, configId: null }),
      resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
      resolveAdapterForFolderWithConfigId: vi
        .fn()
        .mockResolvedValue({ adapter, configId: null }),
      assertWithinQuota: vi.fn().mockResolvedValue(undefined),
    };
    const service = new FileService({} as any, storageService as any);
    return { service, adapter, storageService };
  }

  it('maps only a read failure to 404', async () => {
    const { service, adapter, storageService } = makeImportService();
    adapter.readFile.mockRejectedValue(new Error('NoSuchKey'));

    await expect(service.importFromPath('org-1', ownedPath)).rejects.toMatchObject({
      status: 404,
      message: 'Storage object not found',
    });
    expect(storageService.assertWithinQuota).not.toHaveBeenCalled();
  });

  it('passes the quota 402 through unchanged', async () => {
    const { service, storageService } = makeImportService();
    storageService.assertWithinQuota.mockRejectedValue(
      new HttpException(
        'Hosted storage limit reached. Buy a storage add-on or upgrade your plan.',
        402,
      ),
    );

    await expect(service.importFromPath('org-1', ownedPath)).rejects.toMatchObject({
      status: 402,
      message:
        'Hosted storage limit reached. Buy a storage add-on or upgrade your plan.',
    });
  });

  it('returns the read buffer and its size when the object is within quota', async () => {
    const { service, adapter, storageService } = makeImportService();

    const result = await service.importFromPath('org-1', ownedPath);
    expect(result).toMatchObject({
      buffer: Buffer.from('bytes'),
      fileSize: 5,
    });
    // #1643 adds the destination configId to the result; null for the platform.
    expect(
      (result as { configId?: string | null }).configId ?? null,
    ).toBeNull();
    expect(adapter.readFile).toHaveBeenCalledWith(ownedPath);
    // Assert the quota call without pinning the argument count: release and
    // #1643 differ only by the trailing destination configId (null here).
    expect(storageService.assertWithinQuota).toHaveBeenCalledTimes(1);
    const [orgId, bytes, configId] =
      storageService.assertWithinQuota.mock.calls[0];
    expect(orgId).toBe('org-1');
    expect(bytes).toBe(5);
    expect(configId ?? null).toBeNull();
  });
});

describe('FileService — discarding a refused import', () => {
  const filePath = 'https://app.example.com/uploads/org-1/export.png';

  type ReferenceRow = {
    id: string;
    path: string;
    thumbnail: string | null;
    metadata: Record<string, unknown> | null;
    organizationId?: string;
  };

  function makeImportService(overrides: {
    prefixes?: string[];
    trackedRow?: { id: string } | null;
    referenceRows?: ReferenceRow[];
    removeFile?: (path: string) => Promise<void>;
  } = {}) {
    const adapter = {
      removeFile: vi
        .fn()
        .mockImplementation(overrides.removeFile ?? (async () => undefined)),
    };
    const referenceRows = overrides.referenceRows ?? [];
    const findStorageReference = vi
      .fn()
      .mockImplementation(
        async (candidate: {
          identityKeys: string[];
          rawPaths: string[];
        }) => {
          if (overrides.trackedRow) {
            return overrides.trackedRow;
          }
          const ids = new Set(candidate.identityKeys);
          const raw = new Set(candidate.rawPaths);
          const match = referenceRows.find((row) => {
            const poster = generatedPosterUrlFromMetadata(row.metadata);
            const references = [
              row.path,
              row.thumbnail,
              poster,
            ].filter((value): value is string => typeof value === 'string' && !!value);
            if (references.some((reference) => raw.has(reference))) {
              return true;
            }
            const keys = storedFileStorageIdentityKeys(
              row.organizationId ?? 'org-1',
              row.path,
              row.thumbnail,
              poster
            );
            return keys.some((key) => ids.has(key));
          });
          return match ? { id: match.id } : null;
        }
      );
    const repository = {
      findStorageReference,
      findAnyByStorageReference: vi.fn().mockResolvedValue(null),
      findStorageReferencesByPrefixes: vi.fn(),
    };
    const storage = {
      getOrgStoragePublicPrefixes: vi
        .fn()
        .mockResolvedValue(
          overrides.prefixes ?? ['https://app.example.com/uploads/org-1/']
        ),
      resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
    };
    const service = new FileService(repository as any, storage as any);
    return { service, repository, storage, adapter };
  }

  it('removes an org-owned object that no File row references', async () => {
    const { service, adapter, repository } = makeImportService();

    await expect(
      service.discardUntrackedStorageObject('org-1', filePath, 'folder-1'),
    ).resolves.toBe(true);

    expect(repository.findStorageReference).toHaveBeenCalledTimes(1);
    expect(repository.findStorageReference.mock.calls[0][0].rawPaths).toEqual(
      expect.arrayContaining([filePath])
    );
    expect(repository.findStorageReferencesByPrefixes).not.toHaveBeenCalled();
    expect(repository.findAnyByStorageReference).not.toHaveBeenCalled();
    expect(adapter.removeFile).toHaveBeenCalledWith(filePath);
  });

  it.each([
    ['@', 'https://cdn.example.com/Photos@2024/export.png', 'https://cdn.example.com/Photos@2024/'],
    ['&', 'https://cdn.example.com/Photos&2024/export.png', 'https://cdn.example.com/Photos&2024/'],
  ])('removes an untracked export under a publicUrl path containing %s', async (_char, path, prefix) => {
    const { service, adapter, repository } = makeImportService({
      prefixes: [prefix],
    });

    await expect(
      service.discardUntrackedStorageObject('org-1', path),
    ).resolves.toBe(true);

    expect(repository.findStorageReference).toHaveBeenCalledTimes(1);
    expect(adapter.removeFile).toHaveBeenCalledWith(path);
  });

  it('uses the bounded indexed lookup without prefix-scanning when no exact row matches', async () => {
    const canonical =
      'https://app.example.com/uploads/org-1/2026/01/15/export.png';
    const aliased =
      'https://app.example.com/uploads/org-1/./2026/01/15/export.png?cache=1';
    const { service, adapter, repository } = makeImportService();

    await expect(
      service.discardUntrackedStorageObject('org-1', aliased),
    ).resolves.toBe(true);

    expect(repository.findStorageReference).toHaveBeenCalledTimes(1);
    const candidate = repository.findStorageReference.mock.calls[0][0];
    expect(candidate.rawPaths).toEqual(
      expect.arrayContaining([aliased, canonical])
    );
    expect(candidate.identityKeys).toEqual(
      expect.arrayContaining([
        `path:${canonical}`,
        'flat:url:https://app.example.com|export.png',
        'key:org-1:2026/01/15/export.png',
        'unresolved',
      ])
    );
    expect(repository.findStorageReferencesByPrefixes).not.toHaveBeenCalled();
    expect(repository.findAnyByStorageReference).not.toHaveBeenCalled();
    expect(adapter.removeFile).toHaveBeenCalledWith(canonical);
  });

  it('skips a path outside the org storage prefixes without touching storage', async () => {
    const { service, adapter, storage, repository } = makeImportService();

    await expect(
      service.discardUntrackedStorageObject(
        'org-1',
        'https://evil.example.com/uploads/x.png'
      ),
    ).resolves.toBe(false);

    expect(storage.resolveAdapterForFolder).not.toHaveBeenCalled();
    expect(repository.findStorageReference).not.toHaveBeenCalled();
    expect(adapter.removeFile).not.toHaveBeenCalled();
  });

  it('keeps the object when any row still references it (trashed included)', async () => {
    // A save that failed after the row committed — or a re-save of a trashed
    // path — must never delete bytes another row still points at.
    const { service, adapter } = makeImportService({
      trackedRow: { id: 'file-1' },
    });

    await expect(
      service.discardUntrackedStorageObject('org-1', filePath),
    ).resolves.toBe(false);

    expect(adapter.removeFile).not.toHaveBeenCalled();
  });

  it("keeps the object when another organization's row references it", async () => {
    const { service, adapter, repository } = makeImportService({
      trackedRow: { id: 'file-foreign' },
    });

    await expect(
      service.discardUntrackedStorageObject('org-1', filePath),
    ).resolves.toBe(false);

    expect(repository.findStorageReference).toHaveBeenCalledTimes(1);
    expect(repository.findStorageReference.mock.calls[0][0].rawPaths).toEqual(
      expect.arrayContaining([filePath])
    );
    expect(adapter.removeFile).not.toHaveBeenCalled();
  });

  it('keeps an object referenced by another org when two orgs share a custom-provider public URL', async () => {
    const sharedPrefix = 'https://shared-cdn.example.com/uploads/';
    const sharedPath = `${sharedPrefix}export.png`;
    const { service, adapter, repository } = makeImportService({
      prefixes: [sharedPrefix],
      referenceRows: [
        {
          id: 'file-org-2',
          organizationId: 'org-2',
          path: sharedPath,
          thumbnail: null,
          metadata: null,
        },
      ],
    });

    await expect(
      service.discardUntrackedStorageObject('org-1', sharedPath),
    ).resolves.toBe(false);

    // The reference lookup is path-global, not scoped to org-1, so org-2's row
    // protects the bytes both organizations address through the same URL.
    expect(repository.findStorageReference).toHaveBeenCalledTimes(1);
    expect(
      repository.findStorageReference.mock.calls[0][0].identityKeys
    ).toEqual(expect.arrayContaining([`path:${sharedPath}`]));
    expect(adapter.removeFile).not.toHaveBeenCalled();
  });

  it("skips another organization's upload path under a permissive prefix list", async () => {
    const originalFrontendUrl = process.env.FRONTEND_URL;
    process.env.FRONTEND_URL = 'https://app.example.com';
    try {
      const { service, adapter } = makeImportService({
        prefixes: ['https://app.example.com/uploads/'],
      });

      await expect(
        service.discardUntrackedStorageObject(
          'org-1',
          'https://app.example.com/uploads/org-2/export.png'
        ),
      ).resolves.toBe(false);

      expect(adapter.removeFile).not.toHaveBeenCalled();
    } finally {
      if (originalFrontendUrl === undefined) delete process.env.FRONTEND_URL;
      else process.env.FRONTEND_URL = originalFrontendUrl;
    }
  });

  it('checks normalized path variants before removing an object', async () => {
    const originalFrontendUrl = process.env.FRONTEND_URL;
    process.env.FRONTEND_URL = 'https://app.example.com';
    try {
      const { service, adapter, repository } = makeImportService({
        trackedRow: { id: 'file-1' },
      });
      const trackedUrl =
        'https://app.example.com/uploads/org-1/export.png?cache=1#frag';

      await expect(
        service.discardUntrackedStorageObject('org-1', trackedUrl),
      ).resolves.toBe(false);

      expect(
        repository.findStorageReference.mock.calls[0][0].rawPaths
      ).toEqual(
        expect.arrayContaining([
          trackedUrl,
          'https://app.example.com/uploads/org-1/export.png',
        ])
      );
      expect(adapter.removeFile).not.toHaveBeenCalled();
    } finally {
      if (originalFrontendUrl === undefined) delete process.env.FRONTEND_URL;
      else process.env.FRONTEND_URL = originalFrontendUrl;
    }
  });

  it('checks decoded percent-encoded path variants before removing an object', async () => {
    const { service, adapter, repository } = makeImportService({
      trackedRow: { id: 'file-1' },
    });

    await expect(
      service.discardUntrackedStorageObject(
        'org-1',
        'https://app.example.com/uploads/org-1/%65xport.png'
      ),
    ).resolves.toBe(false);

    expect(
      repository.findStorageReference.mock.calls[0][0].rawPaths
    ).toEqual(
      expect.arrayContaining([
        'https://app.example.com/uploads/org-1/%65xport.png',
        'https://app.example.com/uploads/org-1/export.png',
      ])
    );
    expect(adapter.removeFile).not.toHaveBeenCalled();
  });

  it('removes an untracked object passed with a query string', async () => {
    const { service, adapter, repository } = makeImportService();
    const trackedUrl =
      'https://app.example.com/uploads/org-1/export.png?cache=1';

    await expect(
      service.discardUntrackedStorageObject('org-1', trackedUrl),
    ).resolves.toBe(true);

    const candidate = repository.findStorageReference.mock.calls[0][0];
    expect(candidate.rawPaths).toEqual(
      expect.arrayContaining([
        trackedUrl,
        'https://app.example.com/uploads/org-1/export.png',
      ])
    );
    expect(adapter.removeFile).toHaveBeenCalledWith(
      'https://app.example.com/uploads/org-1/export.png'
    );
  });

  it('keeps an org-mounted S3 object tracked through a same-basename directory alias', async () => {
    const { service, adapter, repository } = makeImportService({
      prefixes: ['https://cdn.example.com/'],
      referenceRows: [
        {
          id: 'file-flat-key',
          path: 'https://cdn.example.com/dir1/victim.png',
          thumbnail: null,
          metadata: null,
        },
      ],
    });

    await expect(
      service.discardUntrackedStorageObject(
        'org-1',
        'https://cdn.example.com/dir2/victim.png'
      ),
    ).resolves.toBe(false);

    expect(
      repository.findStorageReference.mock.calls[0][0].identityKeys
    ).toEqual(
      expect.arrayContaining([
        'flat:url:https://cdn.example.com|victim.png',
        'unresolved',
      ])
    );
    expect(repository.findStorageReferencesByPrefixes).not.toHaveBeenCalled();
    expect(adapter.removeFile).not.toHaveBeenCalled();
  });

  it('keeps a refused-import object shared through another org config in the same bucket', async () => {
    const endpoint = 'https://acct.r2.cloudflarestorage.com';
    const sharedConfig = { type: 'S3', bucket: 'bucket-a', endpoint };
    const objectPath = `${endpoint}/bucket-a/shared.png`;
    const foreignPath = `${endpoint}/bucket-a/dir/shared.png`;
    const foreignKeys = storedFileStorageIdentityKeys(
      'org-2',
      foreignPath,
      null,
      null,
      { storageProviderId: 'Q2', storageConfig: sharedConfig }
    );
    const adapter = {
      type: 'S3',
      removeFile: vi.fn().mockResolvedValue(undefined),
    };
    const repository = {
      findStorageReference: vi.fn(
        async (candidate: { identityKeys: string[]; rawPaths: string[] }) => {
          const ids = new Set(candidate.identityKeys);
          return foreignKeys.some((key) => ids.has(key))
            ? { id: 'foreign-shared-bucket' }
            : null;
        }
      ),
    };
    const service = new FileService(repository as any, {
      getOrgStoragePublicPrefixes: vi
        .fn()
        .mockResolvedValue([`${endpoint}/bucket-a/`]),
      resolveAdapterForPathWithConfigId: vi
        .fn()
        .mockResolvedValue({ adapter, configId: 'Q' }),
      getStorageIdentityMetadataForConfigs: vi
        .fn()
        .mockResolvedValue(new Map([['Q', sharedConfig]])),
    } as any);

    await expect(
      service.discardUntrackedStorageObject('org-1', objectPath)
    ).resolves.toBe(false);

    expect(repository.findStorageReference).toHaveBeenCalledTimes(1);
    expect(adapter.removeFile).not.toHaveBeenCalled();
  });

  it('keeps a refused-import object when config metadata lookup rejects', async () => {
    const endpoint = 'https://acct.r2.cloudflarestorage.com';
    const objectPath = `${endpoint}/bucket-a/shared.png`;
    const adapter = {
      type: 'S3',
      removeFile: vi.fn().mockResolvedValue(undefined),
    };
    const repository = {
      findStorageReference: vi.fn().mockResolvedValue(null),
    };
    const service = new FileService(repository as any, {
      getOrgStoragePublicPrefixes: vi
        .fn()
        .mockResolvedValue([`${endpoint}/bucket-a/`]),
      resolveAdapterForPathWithConfigId: vi
        .fn()
        .mockResolvedValue({ adapter, configId: 'Q' }),
      getStorageIdentityMetadataForConfigs: vi
        .fn()
        .mockRejectedValue(new Error('metadata unavailable')),
    } as any);

    await expect(
      service.discardUntrackedStorageObject('org-1', objectPath)
    ).resolves.toBe(false);

    expect(adapter.removeFile).not.toHaveBeenCalled();
  });

  it('removes the canonical local object when cleanup receives a C0 or backslash alias', async () => {
    const { service, adapter } = makeImportService();

    await expect(
      service.discardUntrackedStorageObject(
        'org-1',
        'https://app.example.com/uploads/org-1/2026/01/15/export.png\u0001'
      ),
    ).resolves.toBe(true);
    expect(adapter.removeFile).toHaveBeenLastCalledWith(
      'https://app.example.com/uploads/org-1/2026/01/15/export.png'
    );

    await expect(
      service.discardUntrackedStorageObject(
        'org-1',
        'https://app.example.com/uploads/org-1/foo/..\\2026/01/15/other.png'
      ),
    ).resolves.toBe(true);
    expect(adapter.removeFile).toHaveBeenLastCalledWith(
      'https://app.example.com/uploads/org-1/2026/01/15/other.png'
    );
  });

  it.each([
    ['dot segment', 'https://app.example.com/uploads/org-1/./2026/01/15/export.png'],
    ['percent-encoded dot segment', 'https://app.example.com/uploads/org-1/%2e/2026/01/15/export.png'],
    ['repeated separators', 'https://app.example.com/uploads/org-1/2026//01//15//export.png'],
  ])('checks the canonical tracked path for a %s alias', async (_label, aliasedUrl) => {
    const canonical = 'https://app.example.com/uploads/org-1/2026/01/15/export.png';
    const { service, adapter, repository } = makeImportService({
      prefixes: ['https://app.example.com/uploads/org-1/'],
      trackedRow: { id: 'file-1' },
    });

    await expect(
      service.discardUntrackedStorageObject('org-1', aliasedUrl),
    ).resolves.toBe(false);

    expect(
      repository.findStorageReference.mock.calls[0][0].rawPaths
    ).toEqual(expect.arrayContaining([canonical]));
    expect(
      repository.findStorageReference.mock.calls[0][0].identityKeys
    ).toEqual(expect.arrayContaining([`path:${canonical}`]));
    expect(adapter.removeFile).not.toHaveBeenCalled();
  });

  it('checks the trimmed canonical path for a platform-S3 URL alias', async () => {
    const originalEnv = {
      STORAGE_PROVIDER: process.env.STORAGE_PROVIDER,
      S3_ACCESS_KEY_ID: process.env.S3_ACCESS_KEY_ID,
      S3_SECRET_ACCESS_KEY: process.env.S3_SECRET_ACCESS_KEY,
      S3_BUCKET: process.env.S3_BUCKET,
      S3_REGION: process.env.S3_REGION,
      S3_PUBLIC_URL: process.env.S3_PUBLIC_URL,
    };
    process.env.STORAGE_PROVIDER = 's3';
    process.env.S3_ACCESS_KEY_ID = 'key';
    process.env.S3_SECRET_ACCESS_KEY = 'secret';
    process.env.S3_BUCKET = 'bucket';
    process.env.S3_REGION = 'us-east-1';
    process.env.S3_PUBLIC_URL = 'https://cdn.example.com';
    try {
      const canonical = 'https://cdn.example.com/org-1/2026/01/15/export.png';
      const { service, adapter, repository } = makeImportService({
        prefixes: ['https://cdn.example.com/org-1/'],
        trackedRow: { id: 'file-1' },
      });

      await expect(
        service.discardUntrackedStorageObject(
          'org-1',
          '  https://cdn.example.com/org-1/./2026//01/15/export.png  '
        ),
      ).resolves.toBe(false);

      expect(
        repository.findStorageReference.mock.calls[0][0].rawPaths
      ).toEqual(expect.arrayContaining([canonical]));
      expect(adapter.removeFile).not.toHaveBeenCalled();
    } finally {
      for (const [key, value] of Object.entries(originalEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it.each([
    ['backslash dot segment', 'https://cdn.example.com/org-1/foo/..\\2026/01/15/export.png'],
    ['trailing C0 control', 'https://cdn.example.com/org-1/2026/01/15/export.png\u0001'],
  ])('checks the WHATWG canonical path for a platform-S3 %s alias', async (_label, aliasedUrl) => {
    const originalEnv = {
      STORAGE_PROVIDER: process.env.STORAGE_PROVIDER,
      S3_ACCESS_KEY_ID: process.env.S3_ACCESS_KEY_ID,
      S3_SECRET_ACCESS_KEY: process.env.S3_SECRET_ACCESS_KEY,
      S3_BUCKET: process.env.S3_BUCKET,
      S3_REGION: process.env.S3_REGION,
      S3_PUBLIC_URL: process.env.S3_PUBLIC_URL,
    };
    process.env.STORAGE_PROVIDER = 's3';
    process.env.S3_ACCESS_KEY_ID = 'key';
    process.env.S3_SECRET_ACCESS_KEY = 'secret';
    process.env.S3_BUCKET = 'bucket';
    process.env.S3_REGION = 'us-east-1';
    process.env.S3_PUBLIC_URL = 'https://cdn.example.com';
    try {
      const canonical = 'https://cdn.example.com/org-1/2026/01/15/export.png';
      const { service, adapter, repository } = makeImportService({
        prefixes: ['https://cdn.example.com/org-1/'],
        trackedRow: { id: 'file-1' },
      });

      await expect(
        service.discardUntrackedStorageObject('org-1', aliasedUrl),
      ).resolves.toBe(false);

      expect(
        repository.findStorageReference.mock.calls[0][0].rawPaths
      ).toEqual(expect.arrayContaining([canonical]));
      expect(adapter.removeFile).not.toHaveBeenCalled();
    } finally {
      for (const [key, value] of Object.entries(originalEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('checks tracked references under every owned public base for the same object', async () => {
    const canonical = 'https://cdn.example.com/org-1/2026/01/15/export.png';
    const { service, adapter, repository } = makeImportService({
      prefixes: [
        'https://app.example.com/uploads/org-1/',
        'https://cdn.example.com/org-1/',
      ],
      trackedRow: { id: 'file-1' },
    });

    await expect(
      service.discardUntrackedStorageObject(
        'org-1',
        'https://app.example.com/uploads/org-1/2026/01/15/export.png'
      ),
    ).resolves.toBe(false);

    const candidate = repository.findStorageReference.mock.calls[0][0];
    expect(candidate.rawPaths).toEqual(expect.arrayContaining([canonical]));
    expect(candidate.identityKeys).toEqual(
      expect.arrayContaining(['key:org-1:2026/01/15/export.png'])
    );
    expect(adapter.removeFile).not.toHaveBeenCalled();
  });

  it('skips cleanup when a dot-segment alias escapes the caller tenant', async () => {
    const originalFrontendUrl = process.env.FRONTEND_URL;
    process.env.FRONTEND_URL = 'https://app.example.com';
    try {
      const { service, adapter, repository } = makeImportService({
        prefixes: ['https://app.example.com/uploads/org-1/'],
      });

      await expect(
        service.discardUntrackedStorageObject(
          'org-1',
          'https://app.example.com/uploads/org-1/../org-2/export.png'
        ),
      ).resolves.toBe(false);

      expect(adapter.removeFile).not.toHaveBeenCalled();
      expect(repository.findStorageReference).not.toHaveBeenCalled();
    } finally {
      if (originalFrontendUrl === undefined) delete process.env.FRONTEND_URL;
      else process.env.FRONTEND_URL = originalFrontendUrl;
    }
  });

  it('logs and swallows a removal failure so the original refusal survives', async () => {
    const { service } = makeImportService({
      removeFile: async () => {
        throw new Error('provider down');
      },
    });

    await expect(
      service.discardUntrackedStorageObject('org-1', filePath),
    ).resolves.toBe(false);
  });

  it('keeps an object when an existing row persists a non-canonical alias path', async () => {
    const canonical = 'https://app.example.com/uploads/org-1/2026/01/15/export.png';
    const { service, adapter, repository } = makeImportService({
      referenceRows: [
        {
          id: 'file-alias',
          path: 'https://app.example.com/uploads/org-1/./2026/01/15/export.png',
          thumbnail: null,
          metadata: null,
        },
      ],
    });

    await expect(
      service.discardUntrackedStorageObject('org-1', canonical),
    ).resolves.toBe(false);

    expect(repository.findStorageReference).toHaveBeenCalledTimes(1);
    expect(repository.findStorageReferencesByPrefixes).not.toHaveBeenCalled();
    expect(adapter.removeFile).not.toHaveBeenCalled();
  });

  it.each([
    ['thumbnail', { id: 'file-thumb', path: 'https://app.example.com/uploads/org-1/video.mp4', thumbnail: 'https://app.example.com/uploads/org-1/%2e/2026/01/15/thumb.jpg', metadata: null }],
    ['generated poster', { id: 'file-poster', path: 'https://app.example.com/uploads/org-1/video.mp4', thumbnail: null, metadata: { generatedPosterUrl: 'https://app.example.com/uploads/org-1/2026//01//15/poster.jpg' } }],
  ])('keeps a tracked %s referenced by an existing alias row', async (_label, row) => {
    const canonical = _label === 'thumbnail'
      ? 'https://app.example.com/uploads/org-1/2026/01/15/thumb.jpg'
      : 'https://app.example.com/uploads/org-1/2026/01/15/poster.jpg';
    const { service, adapter, repository } = makeImportService({
      referenceRows: [row as ReferenceRow],
    });

    await expect(
      service.discardUntrackedStorageObject('org-1', canonical),
    ).resolves.toBe(false);

    expect(repository.findStorageReferencesByPrefixes).not.toHaveBeenCalled();
    expect(adapter.removeFile).not.toHaveBeenCalled();
  });

  it('keeps an object when the indexed lookup reports an unfilled legacy row', async () => {
    const { service, adapter, repository } = makeImportService({
      trackedRow: { id: 'legacy-unfilled' },
    });

    await expect(
      service.discardUntrackedStorageObject('org-1', filePath),
    ).resolves.toBe(false);

    expect(repository.findStorageReference).toHaveBeenCalledTimes(1);
    expect(adapter.removeFile).not.toHaveBeenCalled();
  });

  it('fails closed when the indexed reference lookup is unavailable', async () => {
    const adapter = { removeFile: vi.fn() };
    const repository = {
      findAnyByStorageReference: vi.fn().mockResolvedValue(null),
      findStorageReferencesByPrefixes: vi.fn().mockResolvedValue([]),
    };
    const storage = {
      getOrgStoragePublicPrefixes: vi
        .fn()
        .mockResolvedValue(['https://app.example.com/uploads/org-1/']),
      resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
    };
    const service = new FileService(repository as any, storage as any);

    await expect(
      service.discardUntrackedStorageObject('org-1', filePath),
    ).resolves.toBe(false);

    expect(repository.findStorageReferencesByPrefixes).not.toHaveBeenCalled();
    expect(adapter.removeFile).not.toHaveBeenCalled();
  });

  it('removes an object through its path owner instead of the destination folder adapter', async () => {
    const owner = { removeFile: vi.fn().mockResolvedValue(undefined) };
    const folder = { removeFile: vi.fn().mockResolvedValue(undefined) };
    const repository = {
      findStorageReference: vi.fn().mockResolvedValue(null),
      findStorageReferencesByPrefixes: vi.fn(),
    };
    const storage = {
      getOrgStoragePublicPrefixes: vi
        .fn()
        .mockResolvedValue(['https://app.example.com/uploads/org-1/']),
      resolveAdapterForPathWithConfigId: vi
        .fn()
        .mockResolvedValue({ adapter: owner, configId: null }),
      resolveAdapterForFolder: vi.fn().mockResolvedValue(folder),
    };
    const service = new FileService(repository as any, storage as any);

    await expect(
      service.discardUntrackedStorageObject('org-1', filePath, 'folder-1'),
    ).resolves.toBe(true);

    expect(storage.resolveAdapterForPathWithConfigId).toHaveBeenCalledWith(
      filePath,
      'org-1'
    );
    expect(owner.removeFile).toHaveBeenCalledWith(filePath);
    expect(folder.removeFile).not.toHaveBeenCalled();
  });


  it('logs the canonical path and redacts signed URL credentials on cleanup failure', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const signedUrl =
      'https://app.example.com/uploads/org-1/export.png?X-Amz-Signature=sekret&token=t0k#frag';
    const { service } = makeImportService({
      removeFile: async () => {
        throw new Error(
          'delete failed for https://cdn.example.com/object.png?X-Amz-Signature=errsecret'
        );
      },
    });

    await expect(
      service.discardUntrackedStorageObject('org-1', signedUrl)
    ).resolves.toBe(false);

    const logged = warn.mock.calls.map((call) => String(call[0])).join('\n');
    expect(logged).toContain('https://app.example.com/uploads/org-1/export.png');
    expect(logged).toContain('org-1');
    expect(logged).toContain('https://cdn.example.com');
    expect(logged).not.toContain('sekret');
    expect(logged).not.toContain('t0k');
    expect(logged).not.toContain('errsecret');
    expect(logged).not.toContain('X-Amz-Signature');
    warn.mockRestore();
  });

  it('logs the canonical path when the indexed reference lookup is unavailable', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const signedUrl =
      'https://app.example.com/uploads/org-1/export.png?X-Amz-Signature=sekret#frag';
    const adapter = { removeFile: vi.fn() };
    const repository = {
      findAnyByStorageReference: vi.fn().mockResolvedValue(null),
      findStorageReferencesByPrefixes: vi.fn().mockResolvedValue([]),
    };
    const storage = {
      getOrgStoragePublicPrefixes: vi
        .fn()
        .mockResolvedValue(['https://app.example.com/uploads/org-1/']),
      resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
    };
    const service = new FileService(repository as any, storage as any);

    await expect(
      service.discardUntrackedStorageObject('org-1', signedUrl)
    ).resolves.toBe(false);

    const logged = warn.mock.calls.map((call) => String(call[0])).join('\n');
    expect(logged).toContain('https://app.example.com/uploads/org-1/export.png');
    expect(logged).toContain('org-1');
    expect(logged).not.toContain('sekret');
    expect(logged).not.toContain('X-Amz-Signature');
    expect(adapter.removeFile).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('does not fall back to the folder adapter when path ownership cannot be resolved', async () => {
    const folder = { removeFile: vi.fn().mockResolvedValue(undefined) };
    const repository = {
      findStorageReference: vi.fn().mockResolvedValue(null),
      findStorageReferencesByPrefixes: vi.fn(),
    };
    const storage = {
      getOrgStoragePublicPrefixes: vi
        .fn()
        .mockResolvedValue(['https://app.example.com/uploads/org-1/']),
      resolveAdapterForPathWithConfigId: vi.fn().mockResolvedValue(null),
      resolveAdapterForFolder: vi.fn().mockResolvedValue(folder),
    };
    const service = new FileService(repository as any, storage as any);

    await expect(
      service.discardUntrackedStorageObject('org-1', filePath, 'folder-1'),
    ).resolves.toBe(false);

    expect(folder.removeFile).not.toHaveBeenCalled();
  });
});

describe('FileService — storage destination forwarding (KAN-1175)', () => {
  function makeForwardingService() {
    const { fileRepo, model } = makeRepo();
    model.file.create.mockResolvedValue({ id: 'file-1' });
    const storageService = {
      assertWithinQuota: vi.fn().mockResolvedValue(undefined),
      withHostedStorageQuota: vi
        .fn()
        .mockImplementation(async (_org, _bytes, write) => write()),
      resolveStorageConfigIdForFolder: vi.fn().mockResolvedValue(null),
      normalizeStorageProviderId: vi
        .fn()
        .mockImplementation((_org: string, id: string | null) => Promise.resolve(id ?? null)),
    };
    return {
      service: new FileService(fileRepo, storageService as any),
      storageService,
      model,
    };
  }

  it('forwards the destination config through saveFile, saveGeneratedMedia and bulkSave', async () => {
    const { service, storageService, model } = makeForwardingService();

    await service.saveFile(
      'org-1',
      'a.png',
      'https://cdn.example.com/a.png',
      'a.png',
      undefined,
      5,
      { storageConfigId: 'r2-1' }
    );
    expect(storageService.withHostedStorageQuota).toHaveBeenLastCalledWith(
      'org-1',
      5,
      expect.any(Function),
      'r2-1'
    );
    expect(model.file.create.mock.calls[0][0].data.metadata).not.toHaveProperty(
      'storageConfigId'
    );

    await service.saveGeneratedMedia('org-1', {
      name: 'b.png',
      path: 'https://cdn.example.com/b.png',
      type: 'image',
      fileSize: 7,
      storageConfigId: 'r2-1',
    });
    expect(storageService.withHostedStorageQuota).toHaveBeenLastCalledWith(
      'org-1',
      7,
      expect.any(Function),
      'r2-1'
    );
    expect(model.file.create.mock.calls[1][0].data).not.toHaveProperty(
      'storageConfigId'
    );

    const saveSpy = vi
      .spyOn(service, 'saveFile')
      .mockResolvedValue({ id: 'bulk-file' } as any);
    await service.bulkSave('org-1', [
      {
        name: 'c.png',
        path: 'https://cdn.example.com/c.png',
        fileSize: 3,
        storageConfigId: 'r2-2',
      },
    ]);
    expect(saveSpy).toHaveBeenCalledWith(
      'org-1',
      'c.png',
      'https://cdn.example.com/c.png',
      undefined,
      undefined,
      3,
      { storageConfigId: 'r2-2' }
    );
  });
});

describe('FileService — generated media storage provenance (KAN-1171)', () => {
  function makeProvenanceService(folderProviderId: string | null, mounted = true) {
    const { fileRepo, model } = makeRepo();
    model.file.create.mockResolvedValue({ id: 'file-1', path: 'p' });
    model.fileFolder.findFirst.mockResolvedValue({ id: 'folder-1' });
    const storageService = {
      assertWithinQuota: vi.fn().mockResolvedValue(undefined),
      withHostedStorageQuota: vi
        .fn()
        .mockImplementation(async (_org, _bytes, write) => write()),
      resolveFolderBinding: vi
        .fn()
        .mockResolvedValue({ configId: folderProviderId, mounted }),
      resolveStorageConfigIdForFolder: vi.fn().mockResolvedValue(folderProviderId),
      normalizeStorageProviderId: vi
        .fn()
        .mockImplementation((_org: string, id: string | null) => Promise.resolve(id ?? null)),
    };
    return { service: new FileService(fileRepo, storageService as any), model };
  }

  const data = {
    name: 'out.png',
    path: 'uploads/out.png',
    type: 'image/png',
    folderId: 'folder-1',
    fileSize: 4,
  };

  it('records the backend that received the bytes', async () => {
    const { service, model } = makeProvenanceService('r2-1');

    await service.saveGeneratedMedia('org-1', { ...data, storageProviderId: 'r2-1' });

    expect(model.file.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          storageProvider: { connect: { id: 'r2-1' } },
          folder: { connect: { id: 'folder-1' } },
        }),
      })
    );
  });

  it('drops a folder on a different backend instead of recording a mismatch', async () => {
    const { service, model } = makeProvenanceService('other-provider');

    await service.saveGeneratedMedia('org-1', { ...data, storageProviderId: 'r2-1' });

    const created = model.file.create.mock.calls[0][0].data;
    expect(created).not.toHaveProperty('folder');
    expect(created.storageProvider).toEqual({ connect: { id: 'r2-1' } });
  });

  it('does not attach a BYO folder to a platform write', async () => {
    const { service, model } = makeProvenanceService('r2-1');

    await service.saveGeneratedMedia('org-1', data);

    const created = model.file.create.mock.calls[0][0].data;
    expect(created).not.toHaveProperty('folder');
    expect(created).not.toHaveProperty('storageProvider');
  });

  it('does not attach a platform folder to a BYO write', async () => {
    const { service, model } = makeProvenanceService(null);

    await service.saveGeneratedMedia('org-1', { ...data, storageProviderId: 'r2-1' });

    const created = model.file.create.mock.calls[0][0].data;
    expect(created).not.toHaveProperty('folder');
    expect(created.storageProvider).toEqual({ connect: { id: 'r2-1' } });
  });

  it('drops a folder whose provider was unmounted', async () => {
    const { service, model } = makeProvenanceService('r2-1', false);

    await service.saveGeneratedMedia('org-1', { ...data, storageProviderId: 'r2-1' });

    const created = model.file.create.mock.calls[0][0].data;
    expect(created).not.toHaveProperty('folder');
    expect(created.storageProvider).toEqual({ connect: { id: 'r2-1' } });
  });
});

describe('FileService — upload storage provenance (KAN-1171)', () => {
  it('records the folder backend on upload', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.create.mockResolvedValue({ id: 'file-1' });
    model.fileFolder.findFirst.mockResolvedValue({ id: 'folder-1' });
    const storageService = {
      assertWithinQuota: vi.fn().mockResolvedValue(undefined),
      withHostedStorageQuota: vi
        .fn()
        .mockImplementation(async (_org, _bytes, write) => write()),
      resolveStorageConfigIdForFolder: vi.fn().mockResolvedValue('r2-1'),
    };
    const service = new FileService(fileRepo, storageService as any);

    await service.saveFile('org-1', 'a.png', 'uploads/a.png', undefined, 'folder-1', 10);

    expect(model.file.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          storageProvider: { connect: { id: 'r2-1' } },
          folder: { connect: { id: 'folder-1' } },
        }),
      })
    );
  });
});

describe('FileService — saved-media notice', () => {
  const rows = [
    { id: 'file-1', name: 'photo.png', originalName: 'holiday.png' },
    { id: 'file-2', name: 'clip.mp4', originalName: null },
  ];

  it('notifies only the uploader about every owned file that was saved', async () => {
    const repository = { getByIds: vi.fn().mockResolvedValue(rows) };
    const notifications = { notify: vi.fn().mockResolvedValue(undefined) };
    const service = new FileService(
      repository as any,
      {} as any,
      undefined,
      notifications as any
    );

    const result = await service.notifySavedWithoutDestination(
      'org-1',
      'user-1',
      ['file-1', 'file-2', 'file-1']
    );

    expect(result).toEqual({ notified: true });
    expect(repository.getByIds).toHaveBeenCalledWith('org-1', [
      'file-1',
      'file-2',
    ]);
    expect(notifications.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: 'org-1',
        category: 'media',
        title: 'Media saved to Files',
        link: '/files',
        targetUserIds: ['user-1'],
        inAppTargetUserId: 'user-1',
        channels: { email: false, push: false, inApp: true, comms: false },
        metadata: expect.objectContaining({
          reason: 'no-media-destination',
          fileIds: ['file-1', 'file-2'],
        }),
      })
    );
    expect(notifications.notify.mock.calls[0][0].message).toContain(
      'holiday.png, clip.mp4'
    );
  });

  it('never announces ids that are not owned by the organization', async () => {
    const repository = { getByIds: vi.fn().mockResolvedValue([]) };
    const notifications = { notify: vi.fn() };
    const service = new FileService(
      repository as any,
      {} as any,
      undefined,
      notifications as any
    );

    const result = await service.notifySavedWithoutDestination(
      'org-1',
      'user-1',
      ['someone-elses-file']
    );

    expect(result).toEqual({ notified: false });
    expect(notifications.notify).not.toHaveBeenCalled();
  });

  it('stays best-effort when the notification chokepoint fails', async () => {
    const repository = { getByIds: vi.fn().mockResolvedValue([rows[0]]) };
    const notifications = {
      notify: vi.fn().mockRejectedValue(new Error('smtp down')),
    };
    const service = new FileService(
      repository as any,
      {} as any,
      undefined,
      notifications as any
    );

    await expect(
      service.notifySavedWithoutDestination('org-1', 'user-1', ['file-1'])
    ).resolves.toEqual({ notified: false });
  });

  it('supports direct construction without a notification service', async () => {
    const repository = { getByIds: vi.fn().mockResolvedValue([rows[0]]) };
    const service = new FileService(repository as any, {} as any);

    await expect(
      service.notifySavedWithoutDestination('org-1', 'user-1', ['file-1'])
    ).resolves.toEqual({ notified: false });  });
});
describe('storagePathVariants', () => {
  it('includes raw, decoded, trimmed, and canonical object-path spellings', () => {
    const variants = storagePathVariants(
      '  https://app.example.com/uploads/org-1/%2e/2026//01/15/export.png?cache=1  ',
    );

    expect(variants).toEqual(
      expect.arrayContaining([
        '  https://app.example.com/uploads/org-1/%2e/2026//01/15/export.png?cache=1  ',
        'https://app.example.com/uploads/org-1/%2e/2026//01/15/export.png',
        'https://app.example.com/uploads/org-1/2026/01/15/export.png',
      ]),
    );
  });

  it.each([
    ['backslash dot segment', 'https://cdn.example.com/org-1/foo/..\\2026/01/15/export.png'],
    ['trailing C0 control', 'https://cdn.example.com/org-1/2026/01/15/export.png\u0001'],
  ])('includes the WHATWG canonical URL for a %s alias', (_label, aliasedUrl) => {
    expect(storagePathVariants(aliasedUrl)).toContain(
      'https://cdn.example.com/org-1/2026/01/15/export.png',
    );
  });
});

describe('FileService — importFromPath canonicalization', () => {
  const originalFrontendUrl = process.env.FRONTEND_URL;

  beforeEach(() => {
    process.env.FRONTEND_URL = 'https://app.example.com';
  });

  afterEach(() => {
    if (originalFrontendUrl === undefined) delete process.env.FRONTEND_URL;
    else process.env.FRONTEND_URL = originalFrontendUrl;
  });

  const makeStorage = (adapter: any, configId: string | null = null) => ({
    resolveAdapterForPathWithConfigId: vi
      .fn()
      .mockResolvedValue({ adapter, configId }),
    resolveAdapterForFolderWithConfigId: vi
      .fn()
      .mockResolvedValue({ adapter, configId }),
    assertWithinQuota: vi.fn().mockResolvedValue(undefined),
    assertWithinProviderQuota: vi.fn().mockResolvedValue(undefined),
  });

  it('reads and returns the canonical spelling for a client-supplied alias path', async () => {
    const readFile = vi.fn().mockResolvedValue(Buffer.from('bytes'));
    const adapter = { readFile, removeFile: vi.fn() };
    const storage = makeStorage(adapter);
    const service = new FileService({} as any, storage as any);
    const canonical = 'https://app.example.com/uploads/org-1/2026/01/15/export.png';

    await expect(
      service.importFromPath(
        'org-1',
        'https://app.example.com/uploads/org-1/./2026//01/15/export.png?cache=1',
      ),
    ).resolves.toMatchObject({
      buffer: Buffer.from('bytes'),
      fileSize: 5,
      path: canonical,
      configId: null,
    });

    expect(readFile).toHaveBeenCalledWith(canonical);
  });

  it('preserves literal +, @ and other URL path characters for org-mounted S3 adapters', async () => {
    process.env.FRONTEND_URL = 'https://attacker.example.com';
    const input = 'https://cdn.example.com/a+b@c:d$e&f=g,h;i.png';
    const readFile = vi.fn().mockResolvedValue(Buffer.from('bytes'));
    const adapter = { readFile, removeFile: vi.fn() };
    const storage = makeStorage(adapter);
    const service = new FileService({} as any, storage as any);

    await expect(service.importFromPath('org-1', input)).resolves.toMatchObject({
      buffer: Buffer.from('bytes'),
      fileSize: 5,
      path: input,
    });

    expect(readFile).toHaveBeenCalledWith(input);
  });

  it('rejects an alias whose canonical spelling escapes the caller tenant', async () => {
    const storage = makeStorage({});
    const service = new FileService({} as any, storage as any);

    await expect(
      service.importFromPath(
        'org-1',
        'https://app.example.com/uploads/org-1/../org-2/export.png',
      ),
    ).rejects.toMatchObject({ status: 400, message: 'Invalid storage path' });
    expect(storage.resolveAdapterForFolderWithConfigId).not.toHaveBeenCalled();
  });
});

describe('FileService — bulkSave settling', () => {
  it('settles every save before rejecting so no object is removed under an in-flight save', async () => {
    let secondSettled = false;
    const repository = {
      saveFile: vi.fn(async (_org: string, name: string) => {
        if (name === 'a.png') {
          throw new HttpException('Hosted storage limit reached', 402);
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
        secondSettled = true;
        return { id: 'file-2' };
      }),
    };
    const storage = {
      assertWithinQuota: vi.fn().mockResolvedValue(undefined),
      withHostedStorageQuota: vi
        .fn()
        .mockImplementation(async (_orgId, _bytes, write) => write()),
      resolveStorageConfigIdForFolder: vi.fn().mockResolvedValue(null),
    };
    const service = new FileService(repository as any, storage as any);

    await expect(
      service.bulkSave('org-1', [
        { name: 'a.png', path: 'https://cdn.example.com/a.png' },
        { name: 'b.png', path: 'https://cdn.example.com/b.png' },
      ]),
    ).rejects.toMatchObject({ status: 402 });

    expect(secondSettled).toBe(true);
    expect(repository.saveFile).toHaveBeenCalledTimes(2);
  });

  it('returns the saved rows in item order when every save succeeds', async () => {
    const repository = {
      saveFile: vi.fn(async (_org: string, name: string) => ({ id: `id-${name}` })),
    };
    const storage = {
      assertWithinQuota: vi.fn().mockResolvedValue(undefined),
      withHostedStorageQuota: vi
        .fn()
        .mockImplementation(async (_orgId, _bytes, write) => write()),
      resolveStorageConfigIdForFolder: vi.fn().mockResolvedValue(null),
    };
    const service = new FileService(repository as any, storage as any);

    await expect(
      service.bulkSave('org-1', [
        { name: 'a.png', path: 'https://cdn.example.com/a.png' },
        { name: 'b.png', path: 'https://cdn.example.com/b.png' },
      ]),
    ).resolves.toEqual([{ id: 'id-a.png' }, { id: 'id-b.png' }]);
  });

  it('reports the committed rows and failed item indexes from bulkSaveWithOutcomes', async () => {
    const failure = new HttpException('Hosted storage limit reached', 402);
    const repository = {
      saveFile: vi.fn(async (_org: string, name: string) => {
        if (name === 'b.png') throw failure;
        return { id: `id-${name}`, name };
      }),
    };
    const storage = {
      assertWithinQuota: vi.fn().mockResolvedValue(undefined),
      withHostedStorageQuota: vi
        .fn()
        .mockImplementation(async (_orgId, _bytes, write) => write()),
      resolveStorageConfigIdForFolder: vi.fn().mockResolvedValue(null),
    };
    const service = new FileService(repository as any, storage as any);

    await expect(
      service.bulkSaveWithOutcomes('org-1', [
        { name: 'a.png', path: 'https://cdn.example.com/a.png' },
        { name: 'b.png', path: 'https://cdn.example.com/b.png' },
        { name: 'c.png', path: 'https://cdn.example.com/c.png' },
      ]),
    ).resolves.toEqual({
      saved: [
        { id: 'id-a.png', name: 'a.png' },
        { id: 'id-c.png', name: 'c.png' },
      ],
      failed: [{ index: 1, error: failure }],
      error: failure,
    });
    expect(repository.saveFile).toHaveBeenCalledTimes(3);
  });
});

describe('FileService — cross-provider source cleanup and content type', () => {
  const filePath = 'https://app.example.com/uploads/org-1/result.png';
  const bytes = Buffer.from('bytes');

  const makeStorage = (
    source: any,
    destination: any,
    repo: any,
  ) => {
    const storage = {
      resolveAdapterForPathWithConfigId: vi.fn().mockResolvedValue({
        adapter: source,
        configId: null,
      }),
      resolveAdapterForFolderWithConfigId: vi.fn().mockResolvedValue({
        adapter: destination,
        configId: 'byo-1',
      }),
      getOrgStoragePublicPrefixes: vi
        .fn()
        .mockResolvedValue(['https://app.example.com/uploads/']),
      assertWithinQuota: vi.fn().mockResolvedValue(undefined),
      assertWithinProviderQuota: vi.fn().mockResolvedValue(undefined),
    };
    return new FileService(repo as any, storage as any);
  };

  const makeIndexedRepo = (
    rows: Array<{
      id: string;
      path: string;
      thumbnail?: string | null;
      metadata?: Record<string, unknown> | null;
    }>
  ) => ({
    findStorageReference: vi.fn(
      async (candidate: { identityKeys: string[]; rawPaths: string[] }) => {
        const keys = new Set(candidate.identityKeys);
        const rawPaths = new Set(candidate.rawPaths);
        const match = rows.find((row) => {
          const poster = generatedPosterUrlFromMetadata(row.metadata);
          const references = [row.path, row.thumbnail, poster].filter(
            (value): value is string => typeof value === 'string' && !!value
          );
          if (references.some((reference) => rawPaths.has(reference))) {
            return true;
          }
          return storedFileStorageIdentityKeys(
            'org-1',
            row.path,
            row.thumbnail,
            poster
          ).some((key) => keys.has(key));
        });
        return match ? { id: match.id } : null;
      }
    ),
  });

  it('removes the source object only when no File row references it', async () => {
    const source = {
      readFile: vi.fn().mockResolvedValue(bytes),
      removeFile: vi.fn().mockResolvedValue(undefined),
    };
    const destination = {
      writeBuffer: vi.fn().mockResolvedValue('https://byo.example.com/copied.png'),
      removeFile: vi.fn().mockResolvedValue(undefined),
    };
    const repo = { findAnyByPath: vi.fn().mockResolvedValue(null) };
    const service = makeStorage(source, destination, repo);

    const result = await service.importFromPath('org-1', filePath, 'folder-1');
    await result.removeSource?.();

    expect(repo.findAnyByPath).toHaveBeenCalledWith('org-1', filePath);
    expect(source.removeFile).toHaveBeenCalledWith(filePath);
  });

  it('uses the indexed reference lookup and removes an unreferenced source', async () => {
    const source = {
      readFile: vi.fn().mockResolvedValue(bytes),
      removeFile: vi.fn().mockResolvedValue(undefined),
    };
    const destination = {
      writeBuffer: vi
        .fn()
        .mockResolvedValue('https://byo.example.com/copied.png'),
      removeFile: vi.fn().mockResolvedValue(undefined),
    };
    const repo = makeIndexedRepo([]);
    const service = makeStorage(source, destination, repo);

    const result = await service.importFromPath('org-1', filePath, 'folder-1');
    await result.removeSource?.();

    expect(repo.findStorageReference).toHaveBeenCalledTimes(1);
    const candidate = repo.findStorageReference.mock.calls[0][0];
    expect(candidate.identityKeys).toEqual(
      expect.arrayContaining([
        `path:${filePath}`,
        'flat:url:https://app.example.com|result.png',
        'key:org-1:result.png',
        'unresolved',
      ])
    );
    expect(candidate.rawPaths).toEqual(expect.arrayContaining([filePath]));
    expect(source.removeFile).toHaveBeenCalledWith(filePath);
  });

  it('refuses to remove a save-media source object shared through another org config in the same bucket', async () => {
    const endpoint = 'https://acct.r2.cloudflarestorage.com';
    const sharedConfig = { type: 'S3', bucket: 'bucket-a', endpoint };
    const sourcePath = `${endpoint}/bucket-a/dir/source.png`;
    const foreignPath = `${endpoint}/bucket-a/source.png`;
    const source = {
      type: 'S3',
      readFile: vi.fn().mockResolvedValue(bytes),
      removeFile: vi.fn().mockResolvedValue(undefined),
    };
    const destination = {
      type: 'S3',
      writeBuffer: vi
        .fn()
        .mockResolvedValue('https://dest.example.com/copied.png'),
      removeFile: vi.fn().mockResolvedValue(undefined),
    };
    const foreignKeys = storedFileStorageIdentityKeys(
      'org-2',
      foreignPath,
      null,
      null,
      { storageProviderId: 'Q2', storageConfig: sharedConfig }
    );
    const repo = {
      findStorageReference: vi.fn(
        async (candidate: { identityKeys: string[]; rawPaths: string[] }) => {
          const ids = new Set(candidate.identityKeys);
          return foreignKeys.some((key) => ids.has(key))
            ? { id: 'foreign-shared-bucket' }
            : null;
        }
      ),
    };
    const service = new FileService(repo as any, {
      resolveAdapterForPathWithConfigId: vi
        .fn()
        .mockResolvedValue({ adapter: source, configId: 'Q' }),
      resolveAdapterForFolderWithConfigId: vi
        .fn()
        .mockResolvedValue({ adapter: destination, configId: 'R' }),
      getOrgStoragePublicPrefixes: vi
        .fn()
        .mockResolvedValue([`${endpoint}/bucket-a/`]),
      getStorageIdentityMetadataForConfigs: vi
        .fn()
        .mockResolvedValue(new Map([['Q', sharedConfig]])),
      assertWithinQuota: vi.fn().mockResolvedValue(undefined),
      assertWithinProviderQuota: vi.fn().mockResolvedValue(undefined),
    } as any);

    const result = await service.importFromPath('org-1', sourcePath, 'folder-1');
    await result.removeSource?.();

    expect(repo.findStorageReference).toHaveBeenCalledTimes(1);
    expect(source.removeFile).not.toHaveBeenCalled();
  });

  it('keeps the save-media source object when config metadata lookup rejects', async () => {
    const endpoint = 'https://acct.r2.cloudflarestorage.com';
    const sourcePath = `${endpoint}/bucket-a/dir/source.png`;
    const source = {
      type: 'S3',
      readFile: vi.fn().mockResolvedValue(bytes),
      removeFile: vi.fn().mockResolvedValue(undefined),
    };
    const destination = {
      type: 'S3',
      writeBuffer: vi
        .fn()
        .mockResolvedValue('https://dest.example.com/copied.png'),
      removeFile: vi.fn().mockResolvedValue(undefined),
    };
    const repo = {
      findStorageReference: vi.fn().mockResolvedValue(null),
    };
    const service = new FileService(repo as any, {
      resolveAdapterForPathWithConfigId: vi
        .fn()
        .mockResolvedValue({ adapter: source, configId: 'Q' }),
      resolveAdapterForFolderWithConfigId: vi
        .fn()
        .mockResolvedValue({ adapter: destination, configId: 'R' }),
      getOrgStoragePublicPrefixes: vi
        .fn()
        .mockResolvedValue([`${endpoint}/bucket-a/`]),
      getStorageIdentityMetadataForConfigs: vi
        .fn()
        .mockRejectedValue(new Error('metadata unavailable')),
      assertWithinQuota: vi.fn().mockResolvedValue(undefined),
      assertWithinProviderQuota: vi.fn().mockResolvedValue(undefined),
    } as any);

    const result = await service.importFromPath('org-1', sourcePath, 'folder-1');
    await result.removeSource?.();

    expect(source.removeFile).not.toHaveBeenCalled();
  });

  it.each([
    [
      'noncanonical path alias',
      {
        id: 'file-path-alias',
        path: 'https://app.example.com/uploads/org-1/./result.png?cache=1',
      },
    ],
    [
      'noncanonical thumbnail alias',
      {
        id: 'file-thumb-alias',
        path: 'https://app.example.com/uploads/org-1/video.mp4',
        thumbnail:
          'https://app.example.com/uploads/org-1/%2e/result.png?cache=1',
      },
    ],
    [
      'noncanonical generated-poster alias',
      {
        id: 'file-poster-alias',
        path: 'https://app.example.com/uploads/org-1/video.mp4',
        metadata: {
          generatedPosterUrl:
            'https://app.example.com/uploads/org-1//result.png',
        },
      },
    ],
    [
      'flat-key directory alias',
      {
        id: 'file-flat-key-alias',
        path: 'https://app.example.com/other-dir/result.png',
      },
    ],
  ])(
    'keeps the source object when a File row references it through a %s',
    async (_label, row) => {
      const source = {
        readFile: vi.fn().mockResolvedValue(bytes),
        removeFile: vi.fn().mockResolvedValue(undefined),
      };
      const destination = {
        writeBuffer: vi
          .fn()
          .mockResolvedValue('https://byo.example.com/copied.png'),
        removeFile: vi.fn().mockResolvedValue(undefined),
      };
      const service = makeStorage(source, destination, makeIndexedRepo([row]));

      const result = await service.importFromPath('org-1', filePath, 'folder-1');
      await result.removeSource?.();

      expect(source.removeFile).not.toHaveBeenCalled();
    }
  );

  it.each([
    [
      'path alias',
      {
        id: 'file-path-alias',
        path: 'https://app.example.com/uploads/org-1/./result.png?cache=1',
        thumbnail: null,
        metadata: null,
      },
    ],
    [
      'thumbnail alias',
      {
        id: 'file-thumb-alias',
        path: 'https://app.example.com/uploads/org-1/video.mp4',
        thumbnail:
          'https://app.example.com/uploads/org-1/%2e/result.png?cache=1',
        metadata: null,
      },
    ],
    [
      'generated-poster alias',
      {
        id: 'file-poster-alias',
        path: 'https://app.example.com/uploads/org-1/video.mp4',
        thumbnail: null,
        metadata: {
          generatedPosterUrl:
            'https://app.example.com/uploads/org-1//result.png',
        },
      },
    ],
  ])(
    'keeps an aliased source object through the legacy prefix fallback (%s)',
    async (_label, row) => {
      const source = {
        readFile: vi.fn().mockResolvedValue(bytes),
        removeFile: vi.fn().mockResolvedValue(undefined),
      };
      const destination = {
        writeBuffer: vi
          .fn()
          .mockResolvedValue('https://byo.example.com/copied.png'),
        removeFile: vi.fn().mockResolvedValue(undefined),
      };
      const repo = {
        findAnyByStorageReference: vi.fn().mockResolvedValue(null),
        findStorageReferencesByPrefixes: vi.fn().mockResolvedValue([row]),
      };
      const service = makeStorage(source, destination, repo);

      const result = await service.importFromPath('org-1', filePath, 'folder-1');
      await result.removeSource?.();

      expect(repo.findAnyByStorageReference).toHaveBeenCalledTimes(1);
      expect(repo.findStorageReferencesByPrefixes).toHaveBeenCalledWith([
        'https://app.example.com/uploads/',
      ]);
      expect(source.removeFile).not.toHaveBeenCalled();
    }
  );

  it('keeps a referenced source object and rejects active HTML copies', async () => {
    const source = {
      readFile: vi.fn().mockResolvedValue(bytes),
      removeFile: vi.fn().mockResolvedValue(undefined),
    };
    const destination = {
      writeBuffer: vi.fn().mockResolvedValue('https://byo.example.com/copied.png'),
      removeFile: vi.fn().mockResolvedValue(undefined),
    };
    const referencedService = makeStorage(source, destination, {
      findAnyByPath: vi.fn().mockResolvedValue({ id: 'file-1' }),
    });
    const result = await referencedService.importFromPath('org-1', filePath, 'folder-1');
    await result.removeSource?.();
    expect(source.removeFile).not.toHaveBeenCalled();

    const htmlSource = {
      readFile: vi.fn().mockResolvedValue(Buffer.from('<html><script>1</script></html>')),
      removeFile: vi.fn().mockResolvedValue(undefined),
    };
    const htmlService = makeStorage(htmlSource, { writeBuffer: vi.fn(), removeFile: vi.fn() }, {});
    await expect(
      htmlService.importFromPath(
        'org-1',
        'https://app.example.com/uploads/org-1/page.html',
        'folder-1',
      ),
    ).rejects.toMatchObject({ status: 502 });
  });
});

describe('FileService — failed design export cleanup', () => {
  it('removes the artifact, its copied thumbnail, and the File rows', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findMany.mockResolvedValue([
      {
        id: 'artifact-file-1',
        path: '/uploads/org-1/artifact.zip',
        thumbnail: '/uploads/org-1/thumb.png',
        folderId: null,
      },
    ]);
    model.file.findUnique.mockResolvedValue({
      id: 'artifact-file-1',
      path: '/uploads/org-1/artifact.zip',
      thumbnail: '/uploads/org-1/thumb.png',
      folderId: null,
    });
    model.file.delete.mockResolvedValue({ id: 'artifact-file-1' });
    const removeFile = vi.fn().mockResolvedValue(undefined);
    const service = makeService(fileRepo, { removeFile });

    await expect(service.discardDesignExportArtifacts('org-1', 'job-1')).resolves.toBe(1);

    expect(model.file.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: 'org-1',
          deletedAt: null,
          AND: expect.arrayContaining([
            { metadata: { path: ['source'], equals: 'design-export' } },
            { metadata: { path: ['mediaJobId'], equals: 'job-1' } },
          ]),
        }),
      })
    );
    expect(removeFile).toHaveBeenCalledWith('/uploads/org-1/thumb.png');
    expect(removeFile).toHaveBeenCalledWith('/uploads/org-1/artifact.zip');
    expect(model.file.delete).toHaveBeenCalledWith({
      where: { id: 'artifact-file-1', organizationId: 'org-1' },
    });
  });

  it('removes the thumbnail through the File storage provider when its folder is unfiled', async () => {
    const { fileRepo, model } = makeRepo();
    const file = {
      id: 'artifact-file-1',
      path: '/r2/org-1/artifact.zip',
      thumbnail: 'https://cdn.example.com/org-1/thumb.png',
      folderId: null,
      storageProviderId: 'r2-1',
    };
    // Project the mock row through the repository's real select so this test
    // fails if findDesignExportFilesByJob stops fetching storageProviderId.
    model.file.findMany.mockImplementation(async (args: any) =>
      [file].map((row) =>
        Object.fromEntries(
          Object.keys(args.select)
            .filter((key) => args.select[key] && key in row)
            .map((key) => [key, (row as Record<string, unknown>)[key]])
        )
      )
    );
    model.file.findUnique.mockResolvedValue(file);
    model.file.delete.mockResolvedValue({ id: 'artifact-file-1' });
    const removeFile = vi.fn().mockResolvedValue(undefined);
    const resolveAdapterForFile = vi
      .fn()
      .mockResolvedValue({ adapter: { removeFile }, configId: 'r2-1' });
    const resolveAdapterForFolder = vi
      .fn()
      .mockRejectedValue(new Error('must not resolve by folder'));
    const service = new FileService(fileRepo, {
      resolveAdapterForFile,
      resolveAdapterForFolder,
    } as any);

    await expect(
      service.discardDesignExportArtifacts('org-1', 'job-1')
    ).resolves.toBe(1);

    expect(model.file.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({ storageProviderId: true }),
      })
    );
    expect(resolveAdapterForFolder).not.toHaveBeenCalled();
    expect(resolveAdapterForFile).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'artifact-file-1',
        folderId: null,
        storageProviderId: 'r2-1',
      }),
      'org-1'
    );
    expect(removeFile).toHaveBeenCalledWith('https://cdn.example.com/org-1/thumb.png');
  });

  it('can restrict cleanup to one runner’s file id', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findMany.mockResolvedValue([
      {
        id: 'artifact-file-1',
        path: '/uploads/org-1/artifact.zip',
        thumbnail: null,
        folderId: null,
      },
    ]);
    model.file.findUnique.mockResolvedValue({
      id: 'artifact-file-1',
      path: '/uploads/org-1/artifact.zip',
      thumbnail: null,
      folderId: null,
    });
    model.file.delete.mockResolvedValue({ id: 'artifact-file-1' });
    const service = makeService(fileRepo);

    await expect(
      service.discardDesignExportArtifacts('org-1', 'job-1', 'artifact-file-1')
    ).resolves.toBe(1);

    expect(model.file.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'artifact-file-1' }),
      })
    );
    expect(model.file.delete).toHaveBeenCalledWith({
      where: { id: 'artifact-file-1', organizationId: 'org-1' },
    });
  });

  it('still removes the row when the thumbnail object is already gone', async () => {
    const { fileRepo, model } = makeRepo();
    const file = {
      id: 'artifact-file-1',
      path: '/uploads/org-1/artifact.zip',
      thumbnail: '/uploads/org-1/gone.png',
      folderId: null,
    };
    model.file.findMany.mockResolvedValue([file]);
    model.file.findUnique.mockResolvedValue(file);
    model.file.delete.mockResolvedValue({ id: 'artifact-file-1' });
    const removeFile = vi.fn().mockImplementation(async (storagePath: string) => {
      if (storagePath === file.thumbnail) {
        throw Object.assign(
          new Error('ENOENT: no such file or directory'),
          { code: 'ENOENT' }
        );
      }
    });
    const service = makeService(fileRepo, { removeFile });

    await expect(service.discardDesignExportArtifacts('org-1', 'job-1')).resolves.toBe(1);
    expect(removeFile).toHaveBeenCalledWith(file.path);
    expect(removeFile).toHaveBeenCalledWith(file.thumbnail);
    expect(model.file.delete).toHaveBeenCalled();
  });

  it('keeps a thumbnail shared with another File row while removing the artifact', async () => {
    const { fileRepo, model } = makeRepo();
    const file = {
      id: 'artifact-file-1',
      path: '/uploads/org-1/artifact.zip',
      thumbnail: '/uploads/org-1/shared-thumb.png',
      folderId: null,
    };
    model.file.findMany.mockResolvedValue([file]);
    model.file.findUnique.mockResolvedValue(file);
    model.file.delete.mockResolvedValue({ id: 'artifact-file-1' });
    mockStorageReferenceRows(model, [
      {
        id: 'other-file',
        organizationId: 'org-1',
        path: '/uploads/org-1/other.zip',
        thumbnail: file.thumbnail,
      },
    ]);
    const removeFile = vi.fn().mockResolvedValue(undefined);
    const service = makeService(fileRepo, { removeFile });

    await expect(service.discardDesignExportArtifacts('org-1', 'job-1')).resolves.toBe(1);
    expect(removeFile).toHaveBeenCalledWith(file.path);
    expect(removeFile).not.toHaveBeenCalledWith(file.thumbnail);
    expect(model.file.delete).toHaveBeenCalledWith({
      where: { id: 'artifact-file-1', organizationId: 'org-1' },
    });
  });

  it('does not remove the thumbnail when the primary object deletion fails', async () => {
    const { fileRepo, model } = makeRepo();
    const file = {
      id: 'artifact-file-1',
      path: '/uploads/org-1/artifact.zip',
      thumbnail: '/uploads/org-1/thumb.png',
      folderId: null,
    };
    model.file.findMany.mockResolvedValue([file]);
    model.file.findUnique.mockResolvedValue(file);
    model.file.delete.mockResolvedValue({ id: 'artifact-file-1' });
    const removeFile = vi.fn().mockImplementation(async (storagePath: string) => {
      if (storagePath === file.path) {
        throw new Error('provider down');
      }
    });
    const service = makeService(fileRepo, { removeFile });

    await expect(service.discardDesignExportArtifacts('org-1', 'job-1')).resolves.toBe(0);
    expect(model.file.updateMany).toHaveBeenCalledWith({
      where: { id: file.id, organizationId: 'org-1', purgeClaimedAt: null },
      data: { purgeClaimedAt: expect.any(Date) },
    });
    expect(removeFile).toHaveBeenCalledTimes(1);
    expect(removeFile).toHaveBeenCalledWith(file.path);
    expect(removeFile).not.toHaveBeenCalledWith(file.thumbnail);
    expect(model.file.delete).not.toHaveBeenCalled();
  });
});

describe('FileService — save-media path probe error mapping', () => {
  const orgPrefix = 'https://cdn.example.com/org-1/';
  const filePath = `${orgPrefix}export.png`;
  const bytes = Buffer.from('image-bytes');

  function makeStorage(overrides: Record<string, unknown> = {}) {
    const adapter = { readFile: vi.fn().mockResolvedValue(bytes) };
    return {
      adapter,
      storage: {
        getOrgStoragePublicPrefixes: vi.fn().mockResolvedValue([orgPrefix]),
        resolveAdapterForPathWithConfigId: vi
          .fn()
          .mockImplementation(async (path: string) =>
            path.startsWith(orgPrefix) ? { adapter, configId: null } : null,
          ),
        resolveAdapterForFolderWithConfigId: vi
          .fn()
          .mockResolvedValue({ adapter, configId: null }),
        resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
        assertWithinQuota: vi.fn().mockResolvedValue(undefined),
        ...overrides,
      },
    };
  }

  it('lets the hosted-quota 402 through instead of reporting a missing object', async () => {
    const quota = new HttpException(
      'Hosted storage limit reached. Buy a storage add-on or upgrade your plan.',
      402,
    );
    const { adapter, storage } = makeStorage({
      assertWithinQuota: vi.fn().mockRejectedValue(quota),
    });
    const service = new FileService({} as any, storage as any);

    await expect(
      service.importFromPath('org-1', filePath),
    ).rejects.toMatchObject({
      status: 402,
      message:
        'Hosted storage limit reached. Buy a storage add-on or upgrade your plan.',
    });
    expect(adapter.readFile).toHaveBeenCalledWith(filePath);
    expect(storage.assertWithinQuota).toHaveBeenCalledWith(
      'org-1',
      bytes.length,
      null,
    );
  });

  it('reports an unreadable object as 404 without charging quota', async () => {
    const { adapter, storage } = makeStorage();
    adapter.readFile.mockRejectedValue(new Error('NoSuchKey'));
    const service = new FileService({} as any, storage as any);

    await expect(
      service.importFromPath('org-1', filePath),
    ).rejects.toMatchObject({
      status: 404,
      message: 'Storage object not found',
    });
    expect(storage.assertWithinQuota).not.toHaveBeenCalled();
  });

  it('returns the buffer and byte size when the object is within quota', async () => {
    const { storage } = makeStorage();
    const service = new FileService({} as any, storage as any);

    await expect(
      service.importFromPath('org-1', filePath, 'folder-1'),
    ).resolves.toEqual({
      buffer: bytes,
      fileSize: bytes.length,
      configId: null,
      path: filePath,
    });
    expect(storage.resolveAdapterForFolderWithConfigId).toHaveBeenCalledWith(
      'folder-1',
      'org-1',
      { forWrite: true },
    );
  });

  it('rejects a path outside the org prefixes before touching storage', async () => {
    const { storage } = makeStorage();
    const service = new FileService({} as any, storage as any);

    await expect(
      service.importFromPath('org-1', 'https://elsewhere.example.com/org-1/x.png'),
    ).rejects.toMatchObject({
      status: 400,
      message: 'Invalid storage path',
    });
    expect(storage.resolveAdapterForFolderWithConfigId).not.toHaveBeenCalled();
  });
});

describe('FileService — generated media and delivery preview lookups', () => {
  it('forwards a generated-media job lookup to the repository', async () => {
    const { fileRepo, model } = makeRepo();
    const row = {
      id: 'file-1',
      path: 'uploads/org-1/clip.mp4',
      type: 'video',
      metadata: { mediaJobId: 'job-1', source: 'ai-media' },
    };
    model.file.findFirst.mockResolvedValue(row);
    const service = makeService(fileRepo);

    await expect(
      service.findGeneratedMediaByJobId('org-1', 'job-1', 'ai-media'),
    ).resolves.toEqual(row);
    expect(model.file.findFirst).toHaveBeenCalledWith({
      where: {
        organizationId: 'org-1',
        deletedAt: null,
        AND: [
          { metadata: { path: ['mediaJobId'], equals: 'job-1' } },
          { metadata: { path: ['source'], equals: 'ai-media' } },
        ],
      },
      orderBy: { createdAt: 'asc' },
      select: { id: true, path: true, type: true, metadata: true },
    });
  });

  it('forwards a delivery-preview lookup to the repository', async () => {
    const { fileRepo, model } = makeRepo();
    const rows = [
      { id: 'file-1', path: 'uploads/org-1/page-1.png' },
      { id: 'file-2', path: 'uploads/org-1/page-2.png' },
    ];
    model.file.findMany.mockResolvedValue(rows);
    const service = makeService(fileRepo);

    await expect(
      service.findAiDesignerDeliveryPreviews('org-1', 'design-1'),
    ).resolves.toEqual(rows);
    expect(model.file.findMany).toHaveBeenCalledWith({
      where: {
        organizationId: 'org-1',
        deletedAt: null,
        AND: [
          {
            metadata: {
              path: ['aiDesignerDelivery'],
              equals: 'preview',
            },
          },
          { metadata: { path: ['designId'], equals: 'design-1' } },
        ],
      },
      select: { id: true, path: true },
      orderBy: { createdAt: 'asc' },
    });
  });
});
