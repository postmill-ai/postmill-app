import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Readable } from 'stream';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { BadRequestException, HttpException, Logger } from '@nestjs/common';
import { S3StorageBase } from '@postmill-ai/provider-kernel';
import sharp from 'sharp';
import { LocalStorage } from '../../../../../providers/local/src/v1/storage.adapter';
import { BackfillService } from '../../seeds/backfill.service';

const mockSafeFetch = vi.fn();
vi.mock('@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch', () => ({
  safeFetch: (...args: unknown[]) => mockSafeFetch(...args),
}));

const s3Send = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-s3', () => ({
  S3Client: class {
    send(...args: unknown[]) {
      return s3Send(...args);
    }
  },
  PutObjectCommand: class {
    constructor(public config: unknown) {}
  },
  GetObjectCommand: class {
    constructor(public config: unknown) {}
  },
  DeleteObjectCommand: class {
    constructor(public config: unknown) {}
  },
  ListObjectsV2Command: class {
    constructor(public config: unknown) {}
  },
  HeadBucketCommand: class {
    constructor(public config: unknown) {}
  },
}));

import { FileService } from './file.service';
import { CappedStreamError } from '@postmill-ai/nestjs-libraries/utils/capped-stream';
import { FileRepository } from './file.repository';
import { StorageRepository } from '../storage/storage.repository';
import { storedFileStorageIdentityKeys } from './storage-object-path';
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
      updateMany: vi.fn(),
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

function makeService(
  fileRepo: FileRepository,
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
    getOrgStoragePublicPrefixes: vi.fn().mockResolvedValue([]),
    assertWithinProviderQuota: vi.fn().mockResolvedValue(undefined),
    assertFolderProviderBinding: vi.fn().mockResolvedValue({}),
  };
  return new FileService(fileRepo, storageService as any);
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
      where: { id: 'file-1', organizationId: 'org-1' },
      data: { deletedAt: null },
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
    const service = makeService(fileRepo, {
      removeFile: vi.fn().mockRejectedValue(failure),
    });

    await expect(service.deleteFile('org-1', 'file-1')).rejects.toMatchObject({
      status: 502,
      message: 'Could not delete the stored file. Please try again later.',
    });
    expect(model.file.delete).not.toHaveBeenCalled();
  });
});

describe('FileService — retention hard-purge', () => {
  const cutoff = new Date('2026-09-01T00:00:00Z');

  function makePurgeService(
    removeFile: ReturnType<typeof vi.fn>,
    resolveAdapterForFolder = vi.fn().mockResolvedValue({ removeFile })
  ) {
    const { fileRepo, model } = makeRepo();
    model.file.findFirst.mockResolvedValue({ id: 'still-trashed' });
    const storageService = { resolveAdapterForFolder };
    const service = new FileService(fileRepo, storageService as any);
    return { service, model, resolveAdapterForFolder };
  }

  it('removes each storage object before hard-deleting the expired row', async () => {
    const removeFile = vi.fn().mockResolvedValue(undefined);
    const { service, model, resolveAdapterForFolder } = makePurgeService(removeFile);
    model.file.findMany
      .mockResolvedValueOnce([
        {
          id: 'f1',
          organizationId: 'org-1',
          folderId: 'folder-1',
          path: 'org-1/a.png',
        },
        {
          id: 'f2',
          organizationId: 'org-2',
          folderId: null,
          path: 'https://cdn.example.com/b.png',
        },
      ])
      .mockResolvedValue([]);
    model.file.deleteMany.mockResolvedValue({ count: 1 });

    await expect(service.purgeSoftDeletedFiles(cutoff)).resolves.toBe(2);

    expect(resolveAdapterForFolder).toHaveBeenNthCalledWith(1, 'folder-1', 'org-1');
    expect(resolveAdapterForFolder).toHaveBeenNthCalledWith(2, null, 'org-2');
    expect(removeFile).toHaveBeenNthCalledWith(1, 'org-1/a.png');
    expect(removeFile).toHaveBeenNthCalledWith(2, 'https://cdn.example.com/b.png');
    expect(model.file.deleteMany).toHaveBeenNthCalledWith(1, {
      where: {
        id: 'f1',
        organizationId: 'org-1',
        deletedAt: { not: null, lt: cutoff },
      },
    });
    expect(model.file.deleteMany).toHaveBeenNthCalledWith(2, {
      where: {
        id: 'f2',
        organizationId: 'org-2',
        deletedAt: { not: null, lt: cutoff },
      },
    });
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
    const { service, model, resolveAdapterForFolder } =
      makePurgeService(removeFile);
    model.file.findMany
      .mockResolvedValueOnce([
        { id: 'f1', organizationId: 'org-1', folderId: null, path: 'a.png' },
      ])
      .mockResolvedValue([]);
    model.file.findFirst.mockResolvedValue(null);

    await expect(service.purgeSoftDeletedFiles(cutoff)).resolves.toBe(0);

    expect(resolveAdapterForFolder).not.toHaveBeenCalled();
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
    model.file.findMany
      .mockResolvedValueOnce(fullPage)
      .mockResolvedValueOnce([]);
    model.file.deleteMany.mockResolvedValue({ count: 0 });

    await expect(service.purgeSoftDeletedFiles(cutoff)).resolves.toBe(0);

    expect(model.file.findMany).toHaveBeenCalledTimes(2);
    expect(model.file.findMany.mock.calls[1][0]).toEqual(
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

describe('FileService — cross-provider move', () => {
  // Storage mock whose folder resolution is driven by the test: folder ids map
  // to (adapter, configId) pairs so same- vs cross-provider moves are exercised.
  function makeMoveService(
    fileRepo: FileRepository,
    resolveImpl: (folderId: string | null) => { adapter: any; configId: string | null }
  ) {
    const storageService = {
      resolveAdapterForFolderWithConfigId: vi
        .fn()
        .mockImplementation((folderId: string | null) => Promise.resolve(resolveImpl(folderId))),
      assertWithinProviderQuota: vi.fn().mockResolvedValue(undefined),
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
    // writeBuffer sniffs the mime itself — no contentType argument is passed.
    expect(dstAdapter.writeBuffer).toHaveBeenCalledWith(Buffer.from('bytes'));
    expect(model.file.update).toHaveBeenCalledWith({
      where: { id: 'f-1', organizationId: 'org-1' },
      data: { folderId: 'dst-folder', path: 'new-path' },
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
      assertWithinProviderQuota: vi.fn().mockRejectedValue(quotaError),
    };
    const service = new FileService(fileRepo, storageService as any);

    await expect(service.moveFile('org-1', 'f-1', 'dst-folder')).rejects.toBe(quotaError);
    expect(storageService.assertWithinProviderQuota).toHaveBeenCalledWith(
      dstAdapter,
      'org-1',
      Buffer.from('bytes').length,
      'dst-cfg'
    );
    expect(dstAdapter.writeBuffer).not.toHaveBeenCalled();
    expect(model.file.update).not.toHaveBeenCalled();
    expect(srcAdapter.removeFile).not.toHaveBeenCalled();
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

    expect(result).toEqual({ count: 2 });
    expect(model.file.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['a', 'b'] }, organizationId: 'org-1' },
      data: { folderId: 'dst-folder' },
    });
    expect(srcAdapter.readFile).not.toHaveBeenCalled();
    expect(srcAdapter.writeBuffer).not.toHaveBeenCalled();
  });

  it('bulkMove: partial failure moves what succeeds and keeps the { count } shape', async () => {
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
    expect(result).toEqual({ count: 2 });
    expect(model.file.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['a'] }, organizationId: 'org-1' },
      data: { folderId: 'dst-folder' },
    });
    expect(model.file.update).toHaveBeenCalledTimes(1);
    expect(model.file.update).toHaveBeenCalledWith({
      where: { id: 'b', organizationId: 'org-1' },
      data: { folderId: 'dst-folder', path: 'new-path-b' },
    });
    expect(srcAdapter.removeFile).toHaveBeenCalledTimes(1);
    expect(srcAdapter.removeFile).toHaveBeenCalledWith('p-b');
    expect(srcAdapter.readFile).toHaveBeenCalledWith('p-b');
    expect(srcAdapter.readFile).toHaveBeenCalledWith('p-c');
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

    expect(result).toEqual({ count: 0 });
    expect(dstAdapter.writeBuffer).toHaveBeenCalledWith(Buffer.from('bytes'));
    expect(dstAdapter.removeFile).toHaveBeenCalledWith('new-path');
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
      resolveAdapterForFolder: vi.fn().mockResolvedValue({ readFile }),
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
    expect(storage.resolveAdapterForFolder).toHaveBeenCalledWith('folder-1', 'org-1');
    expect(repository.updateFileMetadata).toHaveBeenCalledWith('org-1', 'file-1', {
      source: 'design-export',
      kind: 'design',
      designId: 'd1',
      attribution: 'Ada',
      mode: 'image',
    });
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
    expect(storage.resolveAdapterForFolder).not.toHaveBeenCalled();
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
      resolveAdapterForFolder: vi.fn().mockResolvedValue({
        readFile: vi.fn().mockResolvedValue(Buffer.from(buildPostmillFile(imageDoc, 'Image'))),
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

  function makeImportService(overrides: {
    prefixes?: string[];
    trackedRow?: { id: string } | null;
    storedPaths?: Array<{ id: string; path: string; thumbnail?: string | null }>;
    removeFile?: (path: string) => Promise<void>;
  } = {}) {
    const adapter = {
      removeFile: vi.fn().mockImplementation(overrides.removeFile ?? (async () => undefined)),
    };
    const repository = {
      findAnyByPath: vi.fn().mockResolvedValue(overrides.trackedRow ?? null),
      findStoragePaths: vi
        .fn()
        .mockResolvedValue(overrides.storedPaths ?? []),
    };
    const storage = {
      getOrgStoragePublicPrefixes: vi.fn().mockResolvedValue(
        overrides.prefixes ?? ['https://app.example.com/uploads/'],
      ),
      resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
    };
    const service = new FileService(repository as any, storage as any);
    return { service, repository, storage, adapter };
  }

  it('removes an org-owned object that no File row references', async () => {
    const { service, repository, adapter } = makeImportService();

    await expect(
      service.discardUntrackedStorageObject('org-1', filePath, 'folder-1'),
    ).resolves.toBe(true);

    expect(repository.findAnyByPath).toHaveBeenCalledWith(filePath);
    expect(adapter.removeFile).toHaveBeenCalledWith(filePath);
  });

  it('skips a path outside the org storage prefixes without touching storage', async () => {
    const { service, storage, adapter } = makeImportService();
    const foreignPath = 'https://evil.example.com/uploads/x.png';

    await expect(
      service.discardUntrackedStorageObject('org-1', foreignPath),
    ).resolves.toBe(false);

    expect(storage.resolveAdapterForFolder).not.toHaveBeenCalled();
    expect(adapter.removeFile).not.toHaveBeenCalled();
  });

  it('keeps the object when any row still references the path (trashed included)', async () => {
    const { service, adapter } = makeImportService({ trackedRow: { id: 'file-1' } });

    await expect(
      service.discardUntrackedStorageObject('org-1', filePath),
    ).resolves.toBe(false);

    expect(adapter.removeFile).not.toHaveBeenCalled();
  });

  it("keeps an object referenced by another organization's live File row on shared custom storage", async () => {
    const sharedUrl = 'https://cdn.example.com/shared/2026/01/15/shared.png';
    const model = makeModel();
    // Simulate the old org-scoped query semantics: a lookup filtered to org-a
    // cannot see org-b's row, while a path-global lookup finds it.
    model.file.findFirst.mockImplementation(async (args: any) => {
      if (args.where?.organizationId) return null;
      return { id: 'org-b-file' };
    });
    model.file.findMany.mockImplementation(async (args: any) => {
      if (args.where?.organizationId) return [];
      return [{ id: 'org-b-file', path: sharedUrl, thumbnail: null }];
    });
    const repository = new FileRepository(
      { model } as any,
      { model } as any,
    );
    const adapter = { removeFile: vi.fn() };
    const storage = {
      getOrgStoragePublicPrefixes: vi
        .fn()
        .mockResolvedValue(['https://cdn.example.com/shared/']),
      resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
    };
    const service = new FileService(repository as any, storage as any);

    await expect(
      service.discardUntrackedStorageObject('org-a', sharedUrl),
    ).resolves.toBe(false);
    expect(adapter.removeFile).not.toHaveBeenCalled();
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

  it('canonicalizes query, fragment, and percent-encoded variants before lookup and removal', async () => {
    const { service, repository, adapter } = makeImportService();
    const variant =
      'https://app.example.com/uploads/org-1/export%2Epng?v=2#preview';

    await expect(
      service.discardUntrackedStorageObject('org-1', variant),
    ).resolves.toBe(true);

    expect(repository.findAnyByPath).toHaveBeenCalledWith(filePath);
    expect(adapter.removeFile).toHaveBeenCalledWith(filePath);
  });

  it('keeps a tracked object reached through a query or dot-segment variant', async () => {
    const { service, repository, adapter } = makeImportService({
      trackedRow: { id: 'file-1' },
    });

    await expect(
      service.discardUntrackedStorageObject(
        'org-1',
        'https://app.example.com/uploads/org-1/export.png?download=1',
      ),
    ).resolves.toBe(false);
    await expect(
      service.discardUntrackedStorageObject(
        'org-1',
        'https://app.example.com/uploads/org-1/./export.png',
      ),
    ).resolves.toBe(false);

    expect(repository.findAnyByPath).toHaveBeenCalledWith(filePath);
    expect(adapter.removeFile).not.toHaveBeenCalled();
  });

  it('checks both raw and canonical candidates before deleting', async () => {
    const { service, repository, adapter } = makeImportService();
    const variant = `${filePath}?download=1`;
    repository.findAnyByPath.mockImplementation(
      async (candidate: string) =>
        candidate === variant ? { id: 'file-raw' } : null,
    );

    await expect(
      service.discardUntrackedStorageObject('org-1', variant),
    ).resolves.toBe(false);

    expect(repository.findAnyByPath).toHaveBeenCalledWith(filePath);
    expect(repository.findAnyByPath).toHaveBeenCalledWith(variant);
    expect(adapter.removeFile).not.toHaveBeenCalled();
  });

  it('refuses ambiguous or traversal storage paths without touching storage', async () => {
    const { service, repository, adapter } = makeImportService();

    for (const badPath of [
      'https://app.example.com/uploads/org-1/../org-2/export.png',
      'https://app.example.com/uploads/org-1/%2e%2e/org-2/export.png',
      'https://app.example.com/uploads/org-1/./export.png',
      'https://app.example.com/uploads/org-1/a%2Fb.png',
      'https://app.example.com/uploads/org-1/export%ZZ.png',
    ]) {
      await expect(
        service.discardUntrackedStorageObject('org-1', badPath),
      ).resolves.toBe(false);
    }

    expect(repository.findAnyByPath).not.toHaveBeenCalled();
    expect(adapter.removeFile).not.toHaveBeenCalled();
  });

  it('keeps a tracked object whose stored File row uses a query, fragment, or percent-encoded path variant', async () => {
    for (const storedPath of [
      `${filePath}?v=2`,
      `${filePath}#preview`,
      'https://app.example.com/uploads/org-1/export%2Epng',
    ]) {
      const { service, repository, adapter } = makeImportService({
        storedPaths: [{ id: 'file-1', path: storedPath }],
      });

      await expect(
        service.discardUntrackedStorageObject('org-1', filePath),
      ).resolves.toBe(false);

      expect(repository.findStoragePaths).toHaveBeenCalledWith(
        500,
        undefined,
      );
      expect(adapter.removeFile).not.toHaveBeenCalled();
    }
  });

  it('keeps an object referenced only by a stored File row thumbnail', async () => {
    const { service, repository, adapter } = makeImportService({
      storedPaths: [
        {
          id: 'file-1',
          path: 'https://app.example.com/uploads/org-1/clip.mp4',
          thumbnail: `${filePath}?v=2`,
        },
      ],
    });

    await expect(
      service.discardUntrackedStorageObject('org-1', filePath),
    ).resolves.toBe(false);

    expect(repository.findStoragePaths).toHaveBeenCalledWith(
      500,
      undefined,
    );
    expect(adapter.removeFile).not.toHaveBeenCalled();
  });

  it('keeps an object referenced by a File row stored under another configured URL alias', async () => {
    const directAlias =
      'https://cdn.example.com/org-1/2026/01/15/export.png';
    const frontendAlias =
      'https://app.example.com/uploads/org-1/2026/01/15/export.png';
    const aliases = [
      'https://app.example.com/uploads/org-1/',
      'https://cdn.example.com/org-1/',
    ];

    for (const [requestPath, storedPath] of [
      [directAlias, frontendAlias],
      [frontendAlias, directAlias],
    ]) {
      for (const storedRow of [
        { id: 'file-1', path: storedPath },
        {
          id: 'file-1',
          path: 'https://app.example.com/uploads/org-1/other.mp4',
          thumbnail: storedPath,
        },
      ]) {
        const { service, repository, adapter } = makeImportService({
          prefixes: aliases,
          storedPaths: [storedRow],
        });

        await expect(
          service.discardUntrackedStorageObject('org-1', requestPath),
        ).resolves.toBe(false);

        expect(repository.findStoragePaths).toHaveBeenCalled();
        expect(adapter.removeFile).not.toHaveBeenCalled();
      }
    }
  });

  it('keeps a tracked object whose stored row uses a dot-segment variant', async () => {
    const storedPath =
      'https://app.example.com/uploads/org-1/2026/01/15/./export.png';
    const requestPath =
      'https://app.example.com/uploads/org-1/2026/01/15/export.png';
    const { service, repository, adapter } = makeImportService({
      storedPaths: [{ id: 'file-1', path: storedPath }],
    });

    await expect(
      service.discardUntrackedStorageObject('org-1', requestPath),
    ).resolves.toBe(false);

    expect(repository.findStoragePaths).toHaveBeenCalledTimes(1);
    expect(adapter.removeFile).not.toHaveBeenCalled();
  });

  it('fails closed on an uncanonicalizable stored row path', async () => {
    const { service, adapter } = makeImportService({
      storedPaths: [
        {
          id: 'file-1',
          path: 'https://app.example.com/uploads/org-1/bad%ZZ.png',
        },
      ],
    });

    await expect(
      service.discardUntrackedStorageObject('org-1', filePath),
    ).resolves.toBe(false);
    expect(adapter.removeFile).not.toHaveBeenCalled();
  });

  it('does not page through the File table and fails closed at the fallback bound', async () => {
    const { service, repository, adapter } = makeImportService();
    const firstPage = Array.from({ length: 500 }, (_, index) => ({
      id: `file-${String(index).padStart(4, '0')}`,
      path: `https://app.example.com/uploads/other/${index}.png`,
    }));
    repository.findStoragePaths
      .mockResolvedValueOnce(firstPage)
      .mockResolvedValueOnce([{ id: 'file-match', path: `${filePath}?v=2` }]);

    await expect(
      service.discardUntrackedStorageObject('org-1', filePath),
    ).resolves.toBe(false);

    expect(repository.findStoragePaths).toHaveBeenCalledTimes(1);
    expect(repository.findStoragePaths).toHaveBeenCalledWith(500, undefined);
    expect(adapter.removeFile).not.toHaveBeenCalled();
  });

  it('uses the bounded indexed reference lookup when the repository provides it', async () => {
    const adapter = { removeFile: vi.fn().mockResolvedValue(undefined) };
    const findStorageReference = vi.fn().mockResolvedValue(null);
    const findStoragePaths = vi.fn();
    const repository = {
      findAnyByPath: vi.fn(),
      findStoragePaths,
      findStorageReference,
    };
    const storage = {
      getOrgStoragePublicPrefixes: vi
        .fn()
        .mockResolvedValue(['https://app.example.com/uploads/org-1/']),
      resolveAdapterForFolderWithConfigId: vi.fn().mockResolvedValue({
        adapter,
        configId: null,
      }),
    };
    const service = new FileService(repository as any, storage as any);

    await expect(
      service.discardUntrackedStorageObject('org-1', filePath),
    ).resolves.toBe(true);

    expect(findStorageReference).toHaveBeenCalledTimes(1);
    const candidate = findStorageReference.mock.calls[0][0];
    expect(candidate.rawPaths).toEqual([filePath]);
    expect(candidate.identityKeys).toEqual(expect.arrayContaining([
      `path:${filePath}`,
      'key:export.png',
      'unresolved',
    ]));
    expect(repository.findAnyByPath).not.toHaveBeenCalled();
    expect(findStoragePaths).not.toHaveBeenCalled();
    expect(adapter.removeFile).toHaveBeenCalledWith(filePath);
  });

  describe('with the real local storage adapter', () => {
    const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

    async function withLocalStorage(
      run: (adapter: LocalStorage, root: string) => Promise<void>,
      options: { s3PublicUrl?: string } = {},
    ) {
      const previousFrontendUrl = process.env.FRONTEND_URL;
      const previousS3PublicUrl = process.env.S3_PUBLIC_URL;
      process.env.FRONTEND_URL = 'http://localhost:4200';
      if (options.s3PublicUrl !== undefined) {
        process.env.S3_PUBLIC_URL = options.s3PublicUrl;
      }
      const root = mkdtempSync(path.join(tmpdir(), 'discard-refused-import-'));
      try {
        await run(new LocalStorage(logger, root, 'org-a'), root);
      } finally {
        rmSync(root, { recursive: true, force: true });
        if (previousFrontendUrl === undefined) {
          delete process.env.FRONTEND_URL;
        } else {
          process.env.FRONTEND_URL = previousFrontendUrl;
        }
        if (previousS3PublicUrl === undefined) {
          delete process.env.S3_PUBLIC_URL;
        } else {
          process.env.S3_PUBLIC_URL = previousS3PublicUrl;
        }
      }
    }

    function writeStoredObject(
      root: string,
      orgId: string,
      bytes: Buffer,
      filename = 'export.png',
    ) {
      const dir = path.join(root, orgId, '2026', '01', '15');
      mkdirSync(dir, { recursive: true });
      const file = path.join(dir, filename);
      writeFileSync(file, bytes);
      return {
        file,
        url: `http://localhost:4200/uploads/${orgId}/2026/01/15/${filename}`,
      };
    }

    type TrackedRow = {
      path: string;
      thumbnail?: string | null;
      deletedAt?: Date | null;
    };

    function makeRealAdapterService(
      adapter: LocalStorage,
      trackedRows: TrackedRow[] = [],
      prefixes: string[] = ['http://localhost:4200/uploads/'],
    ) {
      const repository = {
        findAnyByPath: vi.fn(async (candidate: string) =>
          trackedRows.some(
            (row) => row.path === candidate || row.thumbnail === candidate
          )
            ? { id: 'file-1' }
            : null,
        ),
        findStoragePaths: vi.fn(async () =>
          trackedRows.map((row, index) => ({
            id: `file-${index}`,
            path: row.path,
            thumbnail: row.thumbnail ?? null,
          })),
        ),
      };
      const storage = {
        getOrgStoragePublicPrefixes: vi
          .fn()
          .mockResolvedValue(prefixes),
        resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
      };
      return new FileService(repository as any, storage as any);
    }

    it("keeps another organization's stored object and returns false", async () => {
      await withLocalStorage(async (adapter, root) => {
        const foreign = writeStoredObject(root, 'org-b', Buffer.from('org-b bytes'));
        const service = makeRealAdapterService(adapter);

        await expect(
          service.discardUntrackedStorageObject('org-a', foreign.url),
        ).resolves.toBe(false);
        expect(existsSync(foreign.file)).toBe(true);
      });
    });

    it('removes a same-organization stored object and returns true', async () => {
      await withLocalStorage(async (adapter, root) => {
        const own = writeStoredObject(root, 'org-a', Buffer.from('org-a bytes'));
        const service = makeRealAdapterService(adapter);

        await expect(
          service.discardUntrackedStorageObject('org-a', own.url),
        ).resolves.toBe(true);
        expect(existsSync(own.file)).toBe(false);
      });
    });

    it('keeps tracked bytes for query, fragment, and percent-encoded URL variants', async () => {
      await withLocalStorage(async (adapter, root) => {
        const own = writeStoredObject(root, 'org-a', Buffer.from('org-a bytes'));
        const service = makeRealAdapterService(adapter, [{ path: own.url }]);
        const variants = [
          own.url,
          `${own.url}?v=2`,
          `${own.url}#preview`,
          'http://localhost:4200/uploads/org-a/2026/01/15/export%2Epng',
        ];

        for (const variant of variants) {
          await expect(
            service.discardUntrackedStorageObject('org-a', variant),
          ).resolves.toBe(false);
          expect(existsSync(own.file)).toBe(true);
        }
      });
    });

    it('refuses dot-segment traversal variants and leaves the object on disk', async () => {
      await withLocalStorage(async (adapter, root) => {
        const own = writeStoredObject(root, 'org-a', Buffer.from('org-a bytes'));
        const service = makeRealAdapterService(adapter);
        const traversalVariants = [
          'http://localhost:4200/uploads/org-a/2026/01/15/../15/export.png',
          'http://localhost:4200/uploads/org-a/2026/01/15/%2e%2e/15/export.png',
        ];

        for (const variant of traversalVariants) {
          await expect(
            service.discardUntrackedStorageObject('org-a', variant),
          ).resolves.toBe(false);
          expect(existsSync(own.file)).toBe(true);
        }
      });
    });

    it('keeps tracked bytes whose stored row is a query, fragment, or percent-encoded variant', async () => {
      await withLocalStorage(async (adapter, root) => {
        const own = writeStoredObject(root, 'org-a', Buffer.from('org-a bytes'));
        const storedVariants = [
          `${own.url}?v=2`,
          `${own.url}#preview`,
          'http://localhost:4200/uploads/org-a/2026/01/15/export%2Epng',
        ];

        for (const storedPath of storedVariants) {
          const service = makeRealAdapterService(adapter, [{ path: storedPath }]);
          await expect(
            service.discardUntrackedStorageObject('org-a', own.url),
          ).resolves.toBe(false);
          expect(existsSync(own.file)).toBe(true);
        }
      });
    });

    it('keeps tracked bytes whose stored row is a dot-segment variant', async () => {
      await withLocalStorage(async (adapter, root) => {
        const own = writeStoredObject(root, 'org-a', Buffer.from('org-a bytes'));
        const storedPath =
          'http://localhost:4200/uploads/org-a/2026/01/15/./export.png';
        const service = makeRealAdapterService(adapter, [{ path: storedPath }]);

        await expect(
          service.discardUntrackedStorageObject('org-a', own.url),
        ).resolves.toBe(false);
        expect(existsSync(own.file)).toBe(true);
      });
    });

    it.each([
      ['live', null],
      ['trashed', new Date('2026-01-02T03:04:05Z')],
    ])(
      'keeps an object referenced only by a %s File row thumbnail',
      async (_state, deletedAt) => {
        await withLocalStorage(async (adapter, root) => {
          const video = writeStoredObject(
            root,
            'org-a',
            Buffer.from('video bytes'),
            'clip.mp4',
          );
          const thumbnail = writeStoredObject(
            root,
            'org-a',
            Buffer.from('thumbnail bytes'),
            'thumb.png',
          );
          const service = makeRealAdapterService(adapter, [
            {
              path: video.url,
              thumbnail: thumbnail.url,
              deletedAt,
            },
          ]);

          await expect(
            service.discardUntrackedStorageObject('org-a', thumbnail.url),
          ).resolves.toBe(false);
          expect(existsSync(thumbnail.file)).toBe(true);
          expect(existsSync(video.file)).toBe(true);
        });
      },
    );

    it('keeps tracked bytes stored under the frontend alias when discard uses the direct public URL alias', async () => {
      await withLocalStorage(
        async (adapter, root) => {
          const own = writeStoredObject(
            root,
            'org-a',
            Buffer.from('org-a bytes'),
          );
          const directUrl =
            'https://cdn.example.com/org-a/2026/01/15/export.png';
          const service = makeRealAdapterService(
            adapter,
            [{ path: own.url }],
            [
              'http://localhost:4200/uploads/org-a/',
              'https://cdn.example.com/org-a/',
            ],
          );

          await expect(
            service.discardUntrackedStorageObject('org-a', directUrl),
          ).resolves.toBe(false);
          expect(existsSync(own.file)).toBe(true);
        },
        { s3PublicUrl: 'https://cdn.example.com' },
      );
    });

    it('keeps tracked bytes stored under the direct public URL alias when discard uses the frontend alias', async () => {
      await withLocalStorage(
        async (adapter, root) => {
          const own = writeStoredObject(
            root,
            'org-a',
            Buffer.from('org-a bytes'),
          );
          const directUrl =
            'https://cdn.example.com/org-a/2026/01/15/export.png';
          const service = makeRealAdapterService(
            adapter,
            [{ path: directUrl }],
            [
              'http://localhost:4200/uploads/org-a/',
              'https://cdn.example.com/org-a/',
            ],
          );

          await expect(
            service.discardUntrackedStorageObject('org-a', own.url),
          ).resolves.toBe(false);
          expect(existsSync(own.file)).toBe(true);
        },
        { s3PublicUrl: 'https://cdn.example.com' },
      );
    });

    it('removes an untracked same-organization object reached through a variant URL', async () => {
      await withLocalStorage(async (adapter, root) => {
        const own = writeStoredObject(root, 'org-a', Buffer.from('org-a bytes'));
        const service = makeRealAdapterService(adapter);

        await expect(
          service.discardUntrackedStorageObject(
            'org-a',
            `${own.url}?v=2#download`,
          ),
        ).resolves.toBe(true);
        expect(existsSync(own.file)).toBe(false);
      });
    });
  });

  describe('with a real org-mounted S3 adapter', () => {
    const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const trackedUrl = 'https://cdn.example.com/abcdef1234567890.png';
    const requestPath =
      'https://app.example.com/uploads/org-a/2026/01/15/abcdef1234567890.png';

    function makeOrgS3Service(trackedPaths: Array<{ id: string; path: string }>) {
      s3Send.mockReset();
      s3Send.mockResolvedValue({});
      const adapter = new S3StorageBase(
        logger,
        async () => new Response(),
        'S3',
        'us-east-1',
        { accessKeyId: 'key', secretAccessKey: 'secret' },
        'bucket',
        undefined,
        'https://cdn.example.com',
      );
      const repository = {
        findAnyByPath: vi.fn(async (candidate: string) =>
          trackedPaths.some((row) => row.path === candidate)
            ? { id: 'file-1' }
            : null
        ),
        findStoragePaths: vi.fn(async () =>
          trackedPaths.map((row) => ({ ...row, thumbnail: null }))
        ),
      };
      const storage = {
        getOrgStoragePublicPrefixes: vi.fn().mockResolvedValue([
          'https://app.example.com/uploads/org-a/',
          'https://cdn.example.com/',
        ]),
        resolveAdapterForFolderWithConfigId: vi
          .fn()
          .mockResolvedValue({ adapter, configId: 's3-config-1' }),
        resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
      };
      const service = new FileService(repository as any, storage as any);
      return { service, repository, storage, adapter };
    }

    it('keeps a tracked flat-key object reached through another configured alias', async () => {
      const { service } = makeOrgS3Service([
        { id: 'file-1', path: trackedUrl },
      ]);

      await expect(
        service.discardUntrackedStorageObject('org-a', requestPath, 'folder-s3'),
      ).resolves.toBe(false);

      expect(s3Send).not.toHaveBeenCalled();
    });

    it('removes an untracked flat-key object and deletes the adapter basename key', async () => {
      const { service } = makeOrgS3Service([]);

      await expect(
        service.discardUntrackedStorageObject('org-a', requestPath, 'folder-s3'),
      ).resolves.toBe(true);

      expect(s3Send).toHaveBeenCalledTimes(1);
      const command = s3Send.mock.calls[0][0] as { config: { Key: string } };
      expect(command.config.Key).toBe('abcdef1234567890.png');
    });

    it("keeps a shared-storage object when another organization's row has an unresolved stored path", async () => {
      s3Send.mockReset();
      s3Send.mockResolvedValue({});
      const adapter = new S3StorageBase(
        logger,
        async () => new Response(),
        'S3',
        'us-east-1',
        { accessKeyId: 'key', secretAccessKey: 'secret' },
        'bucket',
        undefined,
        'https://cdn.example.com',
      );
      const foreignPath = 'https://cdn.example.com/../abcdef1234567890.png';
      const foreignKeys = storedFileStorageIdentityKeys(
        'org-b',
        foreignPath,
        null,
      );
      expect(foreignKeys).toEqual(['unresolved']);
      const rows = [
        {
          id: 'org-b-file',
          organizationId: 'org-b',
          path: foreignPath,
          thumbnail: null,
          storageIdentityKeys: foreignKeys,
        },
      ];
      const file = {
        findFirst: vi.fn(async (args: any) => {
          if (args.where?.storageIdentityKeys?.isEmpty) {
            return rows.find((row) => row.storageIdentityKeys.length === 0) ?? null;
          }
          if (Array.isArray(args.where?.OR)) {
            return (
              rows.find((row) =>
                args.where.OR.some((clause: any) => {
                  if (clause.storageIdentityKeys?.hasSome) {
                    return clause.storageIdentityKeys.hasSome.some((key: string) =>
                      row.storageIdentityKeys.includes(key),
                    );
                  }
                  if (clause.path?.in) return clause.path.in.includes(row.path);
                  if (clause.thumbnail?.in) {
                    return (
                      row.thumbnail !== null &&
                      clause.thumbnail.in.includes(row.thumbnail)
                    );
                  }
                  return false;
                }),
              ) ?? null
            );
          }
          return null;
        }),
      };
      const repository = new FileRepository(
        { model: { file } } as any,
        { model: { file } } as any,
      );
      const storage = {
        getOrgStoragePublicPrefixes: vi.fn().mockResolvedValue([
          'https://app.example.com/uploads/org-a/',
          'https://cdn.example.com/',
        ]),
        resolveAdapterForFolderWithConfigId: vi
          .fn()
          .mockResolvedValue({ adapter, configId: 's3-config-1' }),
        resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
      };
      const service = new FileService(repository as any, storage as any);

      await expect(
        service.discardUntrackedStorageObject('org-a', requestPath, 'folder-s3'),
      ).resolves.toBe(false);
      expect(s3Send).not.toHaveBeenCalled();
    });
  });

  describe('with persisted repository identities and the real local adapter', () => {
    const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

    type StoredFileRecord = {
      id: string;
      organizationId: string;
      path: string;
      thumbnail: string | null;
      storageIdentityKeys: string[];
      alt?: string;
      name?: string;
      originalName?: string | null;
      type?: string;
      metadata?: Record<string, unknown> | null;
      folderId?: string | null;
      fileSize?: number;
    };

    function makePersistentService(rows: StoredFileRecord[], adapter: LocalStorage) {
      const file = {
        findFirst: vi.fn(async (args: any) => {
          if (args.where?.storageIdentityKeys?.isEmpty) {
            return rows.find((row) => row.storageIdentityKeys.length === 0) ?? null;
          }
          if (Array.isArray(args.where?.OR)) {
            return (
              rows.find((row) =>
                args.where.OR.some((clause: any) => {
                  if (clause.storageIdentityKeys?.hasSome) {
                    return clause.storageIdentityKeys.hasSome.some((key: string) =>
                      row.storageIdentityKeys.includes(key)
                    );
                  }
                  if (clause.path?.in) return clause.path.in.includes(row.path);
                  if (clause.thumbnail?.in) {
                    return (
                      row.thumbnail !== null &&
                      clause.thumbnail.in.includes(row.thumbnail)
                    );
                  }
                  return false;
                })
              ) ?? null
            );
          }
          return (
            rows.find(
              (row) =>
                row.id === args.where?.id &&
                (!args.where?.organizationId ||
                  row.organizationId === args.where.organizationId)
            ) ?? null
          );
        }),
        update: vi.fn(async (args: any) => {
          const row = rows.find(
            (candidate) =>
              candidate.id === args.where.id &&
              candidate.organizationId === args.where.organizationId
          );
          if (!row) throw new Error('P2025');
          for (const [key, value] of Object.entries(args.data)) {
            if (value !== undefined) {
              (row as any)[key] = value;
            }
          }
          return { ...row };
        }),
      };
      const model = { file };
      const fileRepository = new FileRepository(
        { model } as any,
        { model } as any,
      );
      const storageRepository = new StorageRepository(
        { model } as any,
        { model } as any,
        { model } as any,
        { model } as any,
      );
      const storage = {
        getOrgStoragePublicPrefixes: vi.fn().mockResolvedValue([
          'http://localhost:4200/uploads/org-a/',
          'https://cdn.example.com/org-a/',
        ]),
        resolveAdapterForFolderWithConfigId: vi
          .fn()
          .mockResolvedValue({ adapter, configId: null }),
        resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
      };
      return {
        service: new FileService(fileRepository as any, storage as any),
        fileRepository,
        storageRepository,
      };
    }

    async function withLocalWorkspace(
      run: (
        adapter: LocalStorage,
        root: string,
        writeObject: (filename: string) => { file: string; url: string }
      ) => Promise<void>
    ) {
      const previousFrontendUrl = process.env.FRONTEND_URL;
      const previousS3PublicUrl = process.env.S3_PUBLIC_URL;
      process.env.FRONTEND_URL = 'http://localhost:4200';
      process.env.S3_PUBLIC_URL = 'https://cdn.example.com';
      const root = mkdtempSync(path.join(tmpdir(), 'discard-storage-identity-'));
      try {
        const writeObject = (filename: string) => {
          const dir = path.join(root, 'org-a', '2026', '01', '15');
          mkdirSync(dir, { recursive: true });
          const file = path.join(dir, filename);
          writeFileSync(file, Buffer.from(`${filename} bytes`));
          return {
            file,
            url: `http://localhost:4200/uploads/org-a/2026/01/15/${filename}`,
          };
        };
        await run(new LocalStorage(logger, root, 'org-a'), root, writeObject);
      } finally {
        rmSync(root, { recursive: true, force: true });
        if (previousFrontendUrl === undefined) {
          delete process.env.FRONTEND_URL;
        } else {
          process.env.FRONTEND_URL = previousFrontendUrl;
        }
        if (previousS3PublicUrl === undefined) {
          delete process.env.S3_PUBLIC_URL;
        } else {
          process.env.S3_PUBLIC_URL = previousS3PublicUrl;
        }
      }
    }

    it('refreshes storage identities on a migrated row so cleanup through an alias keeps its bytes', async () => {
      await withLocalWorkspace(async (adapter, _root, writeObject) => {
        const moved = writeObject('export.png');
        const oldPath = 'http://localhost:4200/uploads/org-a/2026/01/14/old.png';
        const rows: StoredFileRecord[] = [
          {
            id: 'file-1',
            organizationId: 'org-a',
            path: oldPath,
            thumbnail: null,
            storageIdentityKeys: storedFileStorageIdentityKeys(
              'org-a',
              oldPath,
              null
            ),
          },
        ];
        const { service, storageRepository } = makePersistentService(rows, adapter);

        await storageRepository.updateMediaLocation(
          'org-a',
          'file-1',
          moved.url,
          null
        );
        const directAlias = 'https://cdn.example.com/org-a/2026/01/15/export.png';

        await expect(
          service.discardUntrackedStorageObject('org-a', directAlias)
        ).resolves.toBe(false);
        expect(existsSync(moved.file)).toBe(true);
      });
    });

    it('keeps existing thumbnail identities on an alt-only metadata update', async () => {
      await withLocalWorkspace(async (adapter, _root, writeObject) => {
        const video = writeObject('clip.mp4');
        const thumb = writeObject('thumb.png');
        const rows: StoredFileRecord[] = [
          {
            id: 'file-1',
            organizationId: 'org-a',
            path: video.url,
            thumbnail: thumb.url,
            storageIdentityKeys: storedFileStorageIdentityKeys(
              'org-a',
              video.url,
              thumb.url
            ),
          },
        ];
        const { service, fileRepository } = makePersistentService(rows, adapter);

        await fileRepository.saveMediaInformation('org-a', {
          id: 'file-1',
          alt: 'updated alt',
        } as any);

        await expect(
          service.discardUntrackedStorageObject('org-a', thumb.url)
        ).resolves.toBe(false);
        expect(existsSync(thumb.file)).toBe(true);
      });
    });

    it('keeps a legacy row with empty identity keys intact when cleanup arrives through an alias', async () => {
      await withLocalWorkspace(async (adapter, _root, writeObject) => {
        const tracked = writeObject('export.png');
        const rows: StoredFileRecord[] = [
          {
            id: 'file-legacy',
            organizationId: 'org-a',
            path: tracked.url,
            thumbnail: null,
            storageIdentityKeys: [],
          },
        ];
        const { service } = makePersistentService(rows, adapter);
        const directAlias = 'https://cdn.example.com/org-a/2026/01/15/export.png';

        await expect(
          service.discardUntrackedStorageObject('org-a', directAlias)
        ).resolves.toBe(false);
        expect(existsSync(tracked.file)).toBe(true);
      });
    });

    it('refreshes storage identities after legacy TIFF conversion so aliased cleanup keeps the PNG', async () => {
      await withLocalWorkspace(async (adapter, root) => {
        const tiffBytes = await sharp({
          create: {
            width: 8,
            height: 8,
            channels: 3,
            background: { r: 255, g: 0, b: 0 },
          },
        })
          .tiff()
          .toBuffer();
        const dir = path.join(root, 'org-a', '2026', '01', '14');
        mkdirSync(dir, { recursive: true });
        writeFileSync(path.join(dir, 'legacy.tif'), tiffBytes);
        const tiffUrl =
          'http://localhost:4200/uploads/org-a/2026/01/14/legacy.tif';
        const rows: StoredFileRecord[] = [
          {
            id: 'file-tiff',
            organizationId: 'org-a',
            path: tiffUrl,
            thumbnail: null,
            storageIdentityKeys: storedFileStorageIdentityKeys(
              'org-a',
              tiffUrl,
              null,
            ),
            name: 'legacy.tif',
            originalName: 'legacy.tif',
            type: 'document',
            metadata: null,
            folderId: null,
            fileSize: tiffBytes.length,
          },
        ];
        const file = {
          findMany: vi.fn(async (args: any) =>
            rows
              .filter(
                (row) =>
                  row.type === args.where?.type &&
                  row.path.toLowerCase().includes('.tif') &&
                  (!args.where?.id?.gt || row.id > args.where.id.gt),
              )
              .slice(0, args.take)
              .map((row) => ({ ...row })),
          ),
          updateMany: vi.fn(async (args: any) => {
            const row = rows.find(
              (candidate) =>
                candidate.id === args.where?.id &&
                candidate.type === args.where?.type &&
                candidate.path === args.where?.path,
            );
            if (!row) return { count: 0 };
            Object.assign(row, args.data);
            return { count: 1 };
          }),
        };
        const backfill = new BackfillService(
          { file } as never,
          undefined,
          undefined,
          { resolveAdapterForFolder: vi.fn(async () => adapter) } as never,
        );
        await (backfill as any).backfillTiffMediaTypes({
          file,
          post: { findFirst: vi.fn(async () => null) },
        });

        expect(rows[0].path).toMatch(/\.png$/);
        const relativePng = new URL(rows[0].path).pathname.replace(
          /^\/uploads\//,
          '',
        );
        const pngFile = path.join(root, relativePng);
        expect(existsSync(pngFile)).toBe(true);

        const { service } = makePersistentService(rows, adapter);
        await expect(
          service.discardUntrackedStorageObject(
            'org-a',
            `https://cdn.example.com/${relativePng}`,
          ),
        ).resolves.toBe(false);
        expect(existsSync(pngFile)).toBe(true);
      });
    });

    it('refreshes storage identities after inline TIFF conversion so aliased cleanup keeps the PNG', async () => {
      await withLocalWorkspace(async (adapter, root) => {
        const tiffBytes = await sharp({
          create: {
            width: 8,
            height: 8,
            channels: 3,
            background: { r: 0, g: 128, b: 255 },
          },
        })
          .tiff()
          .toBuffer();
        const dir = path.join(root, 'org-a', '2026', '01', '13');
        mkdirSync(dir, { recursive: true });
        writeFileSync(path.join(dir, 'design-asset.tif'), tiffBytes);
        const tiffUrl =
          'http://localhost:4200/uploads/org-a/2026/01/13/design-asset.tif';
        const rows: StoredFileRecord[] = [
          {
            id: 'file-inline-tiff',
            organizationId: 'org-a',
            path: tiffUrl,
            thumbnail: null,
            storageIdentityKeys: storedFileStorageIdentityKeys(
              'org-a',
              tiffUrl,
              null,
            ),
            name: 'designer-inline-asset.tiff',
            originalName: null,
            type: 'image',
            metadata: {
              internal: 'design-asset',
              source: 'designer-inline',
              designerInlineSha256: 'old-tiff-hash',
              mime: 'image/tiff',
            },
            folderId: null,
            fileSize: tiffBytes.length,
          },
        ];
        const file = {
          findMany: vi.fn(async (args: any) =>
            rows
              .filter(
                (row) =>
                  row.type === args.where?.type &&
                  row.path.toLowerCase().includes('.tif') &&
                  (!args.where?.id?.gt || row.id > args.where.id.gt),
              )
              .slice(0, args.take)
              .map((row) => ({
                ...row,
                metadata: row.metadata && { ...row.metadata },
              })),
          ),
          updateMany: vi.fn(async (args: any) => {
            const row = rows.find(
              (candidate) =>
                candidate.id === args.where?.id &&
                candidate.type === args.where?.type &&
                candidate.path === args.where?.path,
            );
            if (!row) return { count: 0 };
            Object.assign(row, args.data);
            return { count: 1 };
          }),
        };
        const db = {
          file,
          $queryRaw: vi.fn(async () => []),
        };
        const backfill = new BackfillService(
          { file } as never,
          undefined,
          undefined,
          { resolveAdapterForFolder: vi.fn(async () => adapter) } as never,
        );
        await (backfill as any).backfillInlineTiffAssets(db);

        expect(rows[0].path).toMatch(/\.png$/);
        const relativePng = new URL(rows[0].path).pathname.replace(
          /^\/uploads\//,
          '',
        );
        const pngFile = path.join(root, relativePng);
        expect(existsSync(pngFile)).toBe(true);

        const { service } = makePersistentService(rows, adapter);
        await expect(
          service.discardUntrackedStorageObject(
            'org-a',
            `https://cdn.example.com/${relativePng}`,
          ),
        ).resolves.toBe(false);
        expect(existsSync(pngFile)).toBe(true);
      });
    });
  });
});
