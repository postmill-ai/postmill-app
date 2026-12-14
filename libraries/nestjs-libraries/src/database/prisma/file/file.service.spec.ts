import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BadRequestException, HttpException } from '@nestjs/common';
import { FileService, storagePathVariants } from './file.service';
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

  it('stops after the bounded number of batches', async () => {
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

describe('FileService — discarding a refused import', () => {
  const filePath = 'https://app.example.com/uploads/org-1/export.png';

  function makeImportService(overrides: {
    prefixes?: string[];
    trackedRow?: { id: string } | null;
    prefixRows?: Array<{ id: string; path: string; thumbnail: string | null; metadata: Record<string, unknown> | null }>;
    removeFile?: (path: string) => Promise<void>;
  } = {}) {
    const adapter = {
      removeFile: vi.fn().mockImplementation(overrides.removeFile ?? (async () => undefined)),
    };
    const repository = {
      findAnyByStorageReference: vi.fn().mockResolvedValue(overrides.trackedRow ?? null),
      findStorageReferencesByPrefixes: vi.fn().mockResolvedValue(overrides.prefixRows ?? []),
    };
    const storage = {
      getOrgStoragePublicPrefixes: vi.fn().mockResolvedValue(
        overrides.prefixes ?? ['https://app.example.com/uploads/org-1/'],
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

    expect(repository.findAnyByStorageReference).toHaveBeenCalledWith([filePath]);
    expect(adapter.removeFile).toHaveBeenCalledWith(filePath);
  });

  it('skips a path outside the org storage prefixes without touching storage', async () => {
    const { service, adapter, storage } = makeImportService();

    await expect(
      service.discardUntrackedStorageObject('org-1', 'https://evil.example.com/uploads/x.png'),
    ).resolves.toBe(false);

    expect(storage.resolveAdapterForFolder).not.toHaveBeenCalled();
    expect(adapter.removeFile).not.toHaveBeenCalled();
  });

  it('keeps the object when any row still references it (trashed included)', async () => {
    // A save that failed after the row committed — or a re-save of a trashed
    // path — must never delete bytes another row still points at.
    const { service, adapter } = makeImportService({ trackedRow: { id: 'file-1' } });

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

    expect(repository.findAnyByStorageReference).toHaveBeenCalledWith([filePath]);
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
          'https://app.example.com/uploads/org-2/export.png',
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
      const trackedUrl = 'https://app.example.com/uploads/org-1/export.png?cache=1#frag';

      await expect(
        service.discardUntrackedStorageObject('org-1', trackedUrl),
      ).resolves.toBe(false);

      expect(repository.findAnyByStorageReference).toHaveBeenCalledWith([
        'https://app.example.com/uploads/org-1/export.png?cache=1#frag',
        'https://app.example.com/uploads/org-1/export.png',
      ]);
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
        'https://app.example.com/uploads/org-1/%65xport.png',
      ),
    ).resolves.toBe(false);

    expect(repository.findAnyByStorageReference).toHaveBeenCalledWith([
      'https://app.example.com/uploads/org-1/%65xport.png',
      'https://app.example.com/uploads/org-1/export.png',
    ]);
    expect(adapter.removeFile).not.toHaveBeenCalled();
  });

  it('removes an untracked object passed with a query string', async () => {
    const { service, adapter, repository } = makeImportService();
    const trackedUrl = 'https://app.example.com/uploads/org-1/export.png?cache=1';

    await expect(
      service.discardUntrackedStorageObject('org-1', trackedUrl),
    ).resolves.toBe(true);

    expect(repository.findAnyByStorageReference).toHaveBeenCalledWith([
      trackedUrl,
      'https://app.example.com/uploads/org-1/export.png',
    ]);
    expect(adapter.removeFile).toHaveBeenCalledWith(
      'https://app.example.com/uploads/org-1/export.png',
    );
  });

  it('keeps an org-mounted S3 object tracked through a same-basename directory alias', async () => {
    const adapter = {
      removeFile: vi.fn().mockResolvedValue(undefined),
      resolveStorageObjectKey: vi.fn((pathOrKey: string) => {
        const pathname = new URL(pathOrKey).pathname;
        return pathname.split('/').pop();
      }),
    };
    const repository = {
      findAnyByStorageReference: vi.fn().mockResolvedValue(null),
      findStorageReferencesByPrefixes: vi.fn().mockResolvedValue([
        {
          id: 'file-flat-key',
          path: 'https://cdn.example.com/dir1/victim.png',
          thumbnail: null,
          metadata: null,
        },
      ]),
    };
    const storage = {
      getOrgStoragePublicPrefixes: vi
        .fn()
        .mockResolvedValue(['https://cdn.example.com/']),
      resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
    };
    const service = new FileService(repository as any, storage as any);

    await expect(
      service.discardUntrackedStorageObject(
        'org-1',
        'https://cdn.example.com/dir2/victim.png',
      ),
    ).resolves.toBe(false);

    expect(adapter.resolveStorageObjectKey).toHaveBeenCalledWith(
      'https://cdn.example.com/dir1/victim.png',
    );
    expect(adapter.removeFile).not.toHaveBeenCalled();
  });

  it('removes the canonical local object when cleanup receives a C0 or backslash alias', async () => {
    const adapter = {
      removeFile: vi.fn().mockResolvedValue(undefined),
      resolveStorageObjectKey: vi.fn(),
    };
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
      service.discardUntrackedStorageObject(
        'org-1',
        'https://app.example.com/uploads/org-1/2026/01/15/export.png\u0001',
      ),
    ).resolves.toBe(true);
    expect(adapter.removeFile).toHaveBeenLastCalledWith(
      'https://app.example.com/uploads/org-1/2026/01/15/export.png',
    );

    await expect(
      service.discardUntrackedStorageObject(
        'org-1',
        'https://app.example.com/uploads/org-1/foo/..\\2026/01/15/other.png',
      ),
    ).resolves.toBe(true);
    expect(adapter.removeFile).toHaveBeenLastCalledWith(
      'https://app.example.com/uploads/org-1/2026/01/15/other.png',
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

    expect(repository.findAnyByStorageReference).toHaveBeenCalledWith(
      expect.arrayContaining([canonical]),
    );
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
          '  https://cdn.example.com/org-1/./2026//01/15/export.png  ',
        ),
      ).resolves.toBe(false);

      expect(repository.findAnyByStorageReference).toHaveBeenCalledWith(
        expect.arrayContaining([canonical]),
      );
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

      expect(repository.findAnyByStorageReference).toHaveBeenCalledWith(
        expect.arrayContaining([canonical]),
      );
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
        'https://app.example.com/uploads/org-1/2026/01/15/export.png',
      ),
    ).resolves.toBe(false);

    expect(repository.findAnyByStorageReference).toHaveBeenCalledWith(
      expect.arrayContaining([canonical]),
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
          'https://app.example.com/uploads/org-1/../org-2/export.png',
        ),
      ).resolves.toBe(false);

      expect(adapter.removeFile).not.toHaveBeenCalled();
      expect(repository.findAnyByStorageReference).not.toHaveBeenCalled();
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
      prefixRows: [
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

    expect(repository.findStorageReferencesByPrefixes).toHaveBeenCalledWith([
      'https://app.example.com/uploads/org-1/',
    ]);
    expect(adapter.removeFile).not.toHaveBeenCalled();
  });

  it.each([
    ['thumbnail', { id: 'file-thumb', path: 'https://app.example.com/uploads/org-1/video.mp4', thumbnail: 'https://app.example.com/uploads/org-1/%2e/2026/01/15/thumb.jpg', metadata: null }],
    ['generated poster', { id: 'file-poster', path: 'https://app.example.com/uploads/org-1/video.mp4', thumbnail: null, metadata: { generatedPosterUrl: 'https://app.example.com/uploads/org-1/2026//01//15/poster.jpg' } }],
  ])('keeps a tracked %s referenced by an existing alias row', async (_label, row) => {
    const canonical = _label === 'thumbnail'
      ? 'https://app.example.com/uploads/org-1/2026/01/15/thumb.jpg'
      : 'https://app.example.com/uploads/org-1/2026/01/15/poster.jpg';
    const { service, adapter } = makeImportService({ prefixRows: [row] });

    await expect(
      service.discardUntrackedStorageObject('org-1', canonical),
    ).resolves.toBe(false);

    expect(adapter.removeFile).not.toHaveBeenCalled();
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

  it('reads and returns the canonical spelling for a client-supplied alias path', async () => {
    const readFile = vi.fn().mockResolvedValue(Buffer.from('bytes'));
    const adapter = { readFile, removeFile: vi.fn() };
    const storage = {
      getOrgStoragePublicPrefixes: vi
        .fn()
        .mockResolvedValue(['https://app.example.com/uploads/org-1/']),
      resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
      assertWithinQuota: vi.fn().mockResolvedValue(undefined),
    };
    const service = new FileService({} as any, storage as any);
    const canonical = 'https://app.example.com/uploads/org-1/2026/01/15/export.png';

    await expect(
      service.importFromPath(
        'org-1',
        'https://app.example.com/uploads/org-1/./2026//01/15/export.png?cache=1',
      ),
    ).resolves.toEqual({
      buffer: Buffer.from('bytes'),
      fileSize: 5,
      path: canonical,
    });

    expect(readFile).toHaveBeenCalledWith(canonical);
  });

  it('preserves literal +, @ and other URL path characters for org-mounted S3 adapters', async () => {
    const input = 'https://cdn.example.com/a+b@c:d$e&f=g,h;i.png';
    const readFile = vi.fn().mockResolvedValue(Buffer.from('bytes'));
    const adapter = { readFile, removeFile: vi.fn() };
    const storage = {
      getOrgStoragePublicPrefixes: vi
        .fn()
        .mockResolvedValue(['https://cdn.example.com/']),
      resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
      assertWithinQuota: vi.fn().mockResolvedValue(undefined),
    };
    const service = new FileService({} as any, storage as any);

    await expect(service.importFromPath('org-1', input)).resolves.toEqual({
      buffer: Buffer.from('bytes'),
      fileSize: 5,
      path: input,
    });

    expect(readFile).toHaveBeenCalledWith(input);
  });

  it('rejects an alias whose canonical spelling escapes the caller tenant', async () => {
    const storage = {
      getOrgStoragePublicPrefixes: vi
        .fn()
        .mockResolvedValue(['https://app.example.com/uploads/org-1/']),
      resolveAdapterForFolder: vi.fn(),
      assertWithinQuota: vi.fn(),
    };
    const service = new FileService({} as any, storage as any);

    await expect(
      service.importFromPath(
        'org-1',
        'https://app.example.com/uploads/org-1/../org-2/export.png',
      ),
    ).rejects.toMatchObject({ status: 400, message: 'Invalid storage path' });
    expect(storage.resolveAdapterForFolder).not.toHaveBeenCalled();
  });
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
    const storage = { assertWithinQuota: vi.fn().mockResolvedValue(undefined) };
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
    const storage = { assertWithinQuota: vi.fn().mockResolvedValue(undefined) };
    const service = new FileService(repository as any, storage as any);

    await expect(
      service.bulkSave('org-1', [
        { name: 'a.png', path: 'https://cdn.example.com/a.png' },
        { name: 'b.png', path: 'https://cdn.example.com/b.png' },
      ]),
    ).resolves.toEqual([{ id: 'id-a.png' }, { id: 'id-b.png' }]);
  });
});
