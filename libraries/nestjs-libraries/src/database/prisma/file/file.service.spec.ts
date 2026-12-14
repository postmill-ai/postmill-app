import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Readable } from 'stream';
import { BadRequestException, HttpException, Logger } from '@nestjs/common';

const mockSafeFetch = vi.fn();
vi.mock('@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch', () => ({
  safeFetch: (...args: unknown[]) => mockSafeFetch(...args),
}));

import { FileService } from './file.service';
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
      updateMany: vi.fn(),
      delete: vi.fn(),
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

function makeService(fileRepo: FileRepository) {
  const storageService = {
    assertWithinQuota: vi.fn().mockResolvedValue(undefined),
    withHostedStorageQuota: vi.fn().mockImplementation(async (_org, _bytes, write) => write()),
    resolveAdapterForFolder: vi.fn().mockResolvedValue({
      getFileUrl: vi.fn().mockReturnValue('https://example.com/file.png'),
      readFile: vi.fn().mockResolvedValue(Buffer.from('file')),
      writeBuffer: vi.fn().mockResolvedValue('path'),
      removeFile: vi.fn().mockResolvedValue(undefined),
    }),
    resolveAdapterForFolderWithConfigId: vi.fn().mockResolvedValue({
      adapter: {
        getFileUrl: vi.fn().mockReturnValue('https://example.com/file.png'),
        readFile: vi.fn().mockResolvedValue(Buffer.from('file')),
        writeBuffer: vi.fn().mockResolvedValue('path'),
        removeFile: vi.fn().mockResolvedValue(undefined),
      },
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
    expect(storage.assertWithinQuota).toHaveBeenCalledWith('org-1', bytes.length);
    expect(result).toMatchObject({ fileSize: bytes.length, path: filePath });
    expect(result.cleanup).toBeUndefined();
  });

  it('copies a base-storage object into a folder mounted on another provider', async () => {
    const source = {
      readFile: vi.fn().mockResolvedValue(bytes),
      removeFile: vi.fn().mockResolvedValue(undefined),
    };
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
    const repository = {
      hasFileWithPath: vi.fn().mockResolvedValue(false),
    };
    const service = new FileService(repository as any, storage as any);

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
    await result.removeSource?.();
    expect(repository.hasFileWithPath).toHaveBeenCalledWith('org-1', filePath);
    expect(source.removeFile).toHaveBeenCalledWith(filePath);
  });

  it('keeps a source object still referenced by any existing File row', async () => {
    const source = {
      readFile: vi.fn().mockResolvedValue(bytes),
      removeFile: vi.fn().mockResolvedValue(undefined),
    };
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
    // Includes trashed rows: the repository lookup has no deletedAt filter.
    const repository = {
      hasFileWithPath: vi.fn().mockResolvedValue(true),
    };
    const service = new FileService(repository as any, storage as any);

    const result = await service.importFromPath('org-1', filePath, 'folder-1');
    await result.removeSource?.();

    expect(repository.hasFileWithPath).toHaveBeenCalledWith('org-1', filePath);
    expect(source.removeFile).not.toHaveBeenCalled();
    expect(destination.writeBuffer).toHaveBeenCalledTimes(1);
  });

  it('keeps the source object when the reference check fails', async () => {
    const source = {
      readFile: vi.fn().mockResolvedValue(bytes),
      removeFile: vi.fn().mockResolvedValue(undefined),
    };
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
    const repository = {
      hasFileWithPath: vi.fn().mockRejectedValue(new Error('db unavailable')),
    };
    const service = new FileService(repository as any, storage as any);

    const result = await service.importFromPath('org-1', filePath, 'folder-1');
    await expect(result.removeSource?.()).resolves.toBeUndefined();

    expect(source.removeFile).not.toHaveBeenCalled();
  });

  it.each([
    ['a PDF', Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF'), 'https://app.example.com/uploads/org-1/document.pdf', 'application/pdf'],
    ['a CSV document', Buffer.from('name,value\nalpha,1\n'), 'https://app.example.com/uploads/org-1/report.csv', 'text/csv'],
    ['a tab-separated document', Buffer.from('name\tvalue\nalpha\t1\n'), 'https://app.example.com/uploads/org-1/report.tsv', 'text/tab-separated-values'],
    ['a Markdown document', Buffer.from('# Report\n\nBody'), 'https://app.example.com/uploads/org-1/report.md', 'text/markdown'],
    ['a plain-text document', Buffer.from('hello world'), 'https://app.example.com/uploads/org-1/notes.txt', 'text/plain'],
    ['a JSON document', Buffer.from('{"ok":true}'), 'https://app.example.com/uploads/org-1/data.json', 'application/json'],
  ])('preserves the content type when copying %s cross-provider', async (_label, body, path, mime) => {
    const source = {
      readFile: vi.fn().mockResolvedValue(body),
      removeFile: vi.fn().mockResolvedValue(undefined),
    };
    const destination = {
      writeBuffer: vi.fn().mockResolvedValue('https://byo.example.com/org-1/copied'),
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

    const result = await service.importFromPath('org-1', path, 'folder-1');

    expect(destination.writeBuffer).toHaveBeenCalledWith(body, mime);
    expect(result.path).toBe('https://byo.example.com/org-1/copied');
  });

  it('keeps active HTML and SVG types rejected for cross-provider copies', async () => {
    const source = {
      readFile: vi.fn().mockResolvedValue(Buffer.from('<html><script>alert(1)</script></html>')),
      removeFile: vi.fn().mockResolvedValue(undefined),
    };
    const destination = {
      writeBuffer: vi.fn().mockResolvedValue('https://byo.example.com/org-1/copied'),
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

    await expect(
      service.importFromPath(
        'org-1',
        'https://app.example.com/uploads/org-1/page.html',
        'folder-1',
      ),
    ).rejects.toMatchObject({ status: 502 });
    expect(destination.writeBuffer).not.toHaveBeenCalled();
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
      withHostedStorageQuota: vi.fn().mockImplementation(async (_org, _bytes, write) => write()),
    };
    const service = new FileService(repository as any, storage as any);

    await expect(
      service.bulkSave('org-1', [
        { name: 'a.png', path: 'https://byo/copied.png', cleanup },
      ]),
    ).rejects.toThrow('row write failed');
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('cleans up unsaved sibling copies and only removes sources after committed rows', async () => {
    const firstCleanup = vi.fn().mockResolvedValue(undefined);
    const firstRemoveSource = vi.fn().mockResolvedValue(undefined);
    const secondCleanup = vi.fn().mockResolvedValue(undefined);
    const thirdCleanup = vi.fn().mockResolvedValue(undefined);
    const repository = {
      saveFile: vi
        .fn()
        .mockResolvedValueOnce({ id: 'file-1' })
        .mockRejectedValueOnce(new Error('row write failed')),
    };
    const storage = {
      withHostedStorageQuota: vi.fn().mockImplementation(async (_org, _bytes, write) => write()),
    };
    const service = new FileService(repository as any, storage as any);

    await expect(
      service.bulkSave('org-1', [
        { name: 'a.png', path: 'https://byo/a.png', cleanup: firstCleanup, removeSource: firstRemoveSource },
        { name: 'b.png', path: 'https://byo/b.png', cleanup: secondCleanup },
        { name: 'c.png', path: 'https://byo/c.png', cleanup: thirdCleanup },
      ]),
    ).rejects.toThrow('row write failed');

    expect(firstRemoveSource).toHaveBeenCalledTimes(1);
    expect(firstCleanup).not.toHaveBeenCalled();
    expect(secondCleanup).toHaveBeenCalledTimes(1);
    expect(thirdCleanup).toHaveBeenCalledTimes(1);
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
