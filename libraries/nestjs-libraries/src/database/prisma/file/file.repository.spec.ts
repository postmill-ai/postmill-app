import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { extname, join } from 'path';
import sharp from 'sharp';
import { FileRepository } from './file.repository';
import { convertTiffToPng } from '@postmill-ai/nestjs-libraries/upload/tiff-conversion';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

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
      findMany: vi.fn().mockResolvedValue([]),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      delete: vi.fn(),
      count: vi.fn(),
    },
  };
}

function makeRepo(model = makeModel()) {
  const queryRaw = vi.fn().mockResolvedValue([]);
  return {
    repo: new FileRepository({ model, $queryRaw: queryRaw } as any, { model } as any),
    model,
    queryRaw,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('FileRepository — getFileById', () => {
  it('scopes lookup to the organization without hiding trashed lifecycle rows', async () => {
    const { repo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue(null);

    await repo.getFileById('org-1', 'file-from-org-2');

    expect(model.file.findUnique).toHaveBeenCalledWith({
      where: {
        id: 'file-from-org-2',
        organizationId: 'org-1',
      },
      include: {
        folder: {
          select: { id: true, name: true },
        },
      },
    });
  });
});

describe('FileRepository — findAiDesignerDeliveryPreviews', () => {
  it('finds live page rows stamped with this design id', async () => {
    const { repo, model } = makeRepo();
    model.file.findMany.mockResolvedValue([
      { id: 'file-1', path: '/uploads/page-1.png' },
      { id: 'file-2', path: '/uploads/page-2.png' },
    ]);

    const rows = await repo.findAiDesignerDeliveryPreviews('org-1', 'design-1');

    expect(rows).toHaveLength(2);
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

describe('FileRepository — findAnyByPath', () => {
  it('checks path and thumbnail ownership across live and trashed rows in every organization', async () => {
    const { repo, model } = makeRepo();
    model.file.findFirst.mockResolvedValue({ id: 'trashed-file' });

    await expect(
      repo.findAnyByPath('https://cdn.example.com/uploads/x.png'),
    ).resolves.toEqual({ id: 'trashed-file' });

    // No organizationId or deletedAt filter: shared custom storage can host
    // another organization's row, and a trashed row owns its restore bytes.
    expect(model.file.findFirst).toHaveBeenCalledWith({
      where: {
        OR: [
          { path: 'https://cdn.example.com/uploads/x.png' },
          { thumbnail: 'https://cdn.example.com/uploads/x.png' },
        ],
      },
      select: { id: true },
    });
  });
});

describe('FileRepository — findStorageReference', () => {
  it('queries only the bounded indexed identity/raw candidates across organizations, live and trashed', async () => {
    const { repo, model, queryRaw } = makeRepo();
    model.file.findFirst.mockResolvedValue({ id: 'trashed-file' });

    await expect(
      repo.findStorageReference({
        identityKeys: ['path:https://cdn.example.com/uploads/x.png', 'flat:x.png'],
        rawPaths: ['https://cdn.example.com/uploads/x.png'],
      }),
    ).resolves.toEqual({ id: 'trashed-file' });

    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(model.file.findFirst).toHaveBeenCalledWith({
      where: {
        OR: [
          {
            storageIdentityKeys: {
              hasSome: [
                'path:https://cdn.example.com/uploads/x.png',
                'flat:x.png',
              ],
            },
          },
          { path: { in: ['https://cdn.example.com/uploads/x.png'] } },
          { thumbnail: { in: ['https://cdn.example.com/uploads/x.png'] } },
        ],
      },
      select: { id: true },
    });
  });

  it('returns null without querying candidates when there are no candidate identities', async () => {
    const { repo, model, queryRaw } = makeRepo();

    await expect(
      repo.findStorageReference({ identityKeys: [], rawPaths: [] }),
    ).resolves.toBeNull();
    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(model.file.findFirst).not.toHaveBeenCalled();
  });

  it('fails closed while any legacy row still has an empty identity key set', async () => {
    const { repo, model, queryRaw } = makeRepo();
    queryRaw.mockResolvedValue([{ id: 'legacy-file' }]);

    await expect(
      repo.findStorageReference({
        identityKeys: ['flat:x.png'],
        rawPaths: ['https://cdn.example.com/uploads/x.png'],
      }),
    ).resolves.toEqual({ id: 'legacy-file' });
    expect(model.file.findFirst).not.toHaveBeenCalled();
  });

  it('fails closed on empty identity keys through the model fallback when raw queries are unavailable', async () => {
    const model = makeModel();
    model.file.findFirst.mockResolvedValue({ id: 'legacy-file' });
    const repo = new FileRepository({ model } as any, { model } as any);

    await expect(
      repo.findStorageReference({
        identityKeys: ['flat:x.png'],
        rawPaths: ['https://cdn.example.com/uploads/x.png'],
      }),
    ).resolves.toEqual({ id: 'legacy-file' });
    expect(model.file.findFirst).toHaveBeenCalledWith({
      where: { storageIdentityKeys: { isEmpty: true } },
      select: { id: true },
    });
  });
});

describe('FileRepository — storage identity keys maintenance', () => {
  it('persists canonical path identities on saveFile', async () => {
    const { repo, model } = makeRepo();
    model.file.create.mockResolvedValue({ id: 'file-1' });

    await repo.saveFile(
      'org-1',
      'export.png',
      'https://app.example.com/uploads/org-1/2026/01/15/./export.png?v=2',
      'export.png',
      undefined,
      1000,
    );

    const keys = model.file.create.mock.calls[0][0].data.storageIdentityKeys;
    expect(keys).toEqual(expect.arrayContaining([
      'path:https://app.example.com/uploads/org-1/2026/01/15/export.png',
      'flat:export.png',
      'key:2026/01/15/export.png',
    ]));
  });

  it('persists path identities on saveGeneratedMedia', async () => {
    const { repo, model } = makeRepo();
    model.file.create.mockResolvedValue({ id: 'file-2' });

    await repo.saveGeneratedMedia('org-1', {
      name: 'generated.png',
      path: 'https://cdn.example.com/generated.png',
      type: 'image',
    });

    expect(model.file.create.mock.calls[0][0].data.storageIdentityKeys)
      .toEqual(expect.arrayContaining(['flat:generated.png']));
  });

  it('refreshes combined path and thumbnail identities when saving media information', async () => {
    const { repo, model } = makeRepo();
    model.file.findFirst.mockResolvedValue({
      path: 'https://cdn.example.com/org-1/clip.mp4',
      thumbnail: null,
    });
    model.file.update.mockResolvedValue({ id: 'file-1' });

    await repo.saveMediaInformation('org-1', {
      id: 'file-1',
      alt: '',
      thumbnail: 'https://cdn.example.com/org-1/thumb.png',
      thumbnailTimestamp: 2,
    } as any);

    expect(model.file.findFirst).toHaveBeenCalledWith({
      where: { id: 'file-1', organizationId: 'org-1' },
      select: { path: true, thumbnail: true },
    });
    const keys = model.file.update.mock.calls[0][0].data.storageIdentityKeys;
    expect(keys).toEqual(expect.arrayContaining([
      'flat:clip.mp4',
      'flat:thumb.png',
      'key:org-1/clip.mp4',
      'key:org-1/thumb.png',
    ]));
  });

  it('preserves existing thumbnail identities when metadata update omits thumbnail', async () => {
    const { repo, model } = makeRepo();
    model.file.findFirst.mockResolvedValue({
      path: 'https://cdn.example.com/org-1/clip.mp4',
      thumbnail: 'https://cdn.example.com/org-1/thumb.png',
    });
    model.file.update.mockResolvedValue({ id: 'file-1' });

    await repo.saveMediaInformation('org-1', {
      id: 'file-1',
      alt: 'updated alt',
    } as any);

    const keys = model.file.update.mock.calls[0][0].data.storageIdentityKeys;
    expect(keys).toEqual(expect.arrayContaining([
      'flat:clip.mp4',
      'flat:thumb.png',
      'key:org-1/clip.mp4',
      'key:org-1/thumb.png',
    ]));
  });

  it('clears thumbnail identities when metadata update sets an explicit empty thumbnail', async () => {
    const { repo, model } = makeRepo();
    model.file.findFirst.mockResolvedValue({
      path: 'https://cdn.example.com/org-1/clip.mp4',
      thumbnail: 'https://cdn.example.com/org-1/thumb.png',
    });
    model.file.update.mockResolvedValue({ id: 'file-1' });

    await repo.saveMediaInformation('org-1', {
      id: 'file-1',
      alt: 'updated alt',
      thumbnail: '',
    } as any);

    const keys = model.file.update.mock.calls[0][0].data.storageIdentityKeys;
    expect(keys).toEqual(expect.arrayContaining([
      'flat:clip.mp4',
      'key:org-1/clip.mp4',
    ]));
    expect(keys).not.toContain('flat:thumb.png');
  });

  it('clears thumbnail identities when metadata update sets an explicit null thumbnail', async () => {
    const { repo, model } = makeRepo();
    model.file.findFirst.mockResolvedValue({
      path: 'https://cdn.example.com/org-1/clip.mp4',
      thumbnail: 'https://cdn.example.com/org-1/thumb.png',
    });
    model.file.update.mockResolvedValue({ id: 'file-1' });

    await repo.saveMediaInformation('org-1', {
      id: 'file-1',
      alt: 'updated alt',
      thumbnail: null,
    } as any);

    const keys = model.file.update.mock.calls[0][0].data.storageIdentityKeys;
    expect(keys).toEqual(expect.arrayContaining([
      'flat:clip.mp4',
      'key:org-1/clip.mp4',
    ]));
    expect(keys).not.toContain('flat:thumb.png');
    expect(keys).not.toContain('key:org-1/thumb.png');
  });

  it('refreshes path identities while preserving thumbnail identities on move', async () => {
    const { repo, model } = makeRepo();
    model.file.findFirst.mockResolvedValue({
      thumbnail: 'https://cdn.example.com/org-1/thumb.png',
    });
    model.file.update.mockResolvedValue({ id: 'file-1' });

    await repo.moveFileWithPath(
      'org-1',
      'file-1',
      'folder-2',
      'https://cdn.example.com/org-1/moved.mp4',
    );

    const data = model.file.update.mock.calls[0][0].data;
    expect(data).toMatchObject({
      folderId: 'folder-2',
      path: 'https://cdn.example.com/org-1/moved.mp4',
    });
    expect(data.storageIdentityKeys).toEqual(expect.arrayContaining([
      'flat:moved.mp4',
      'flat:thumb.png',
    ]));
  });
});

describe('FileRepository — metadata storage', () => {
  it('stores metadata as a JSON object, not a string', async () => {
    const { repo, model } = makeRepo();
    model.file.create.mockResolvedValue({ id: 'file-1' });

    await repo.saveFile(
      'org-1',
      'file.png',
      'https://cdn.example.com/file.png',
      'file.png',
      undefined,
      1000,
    );

    const data = model.file.create.mock.calls[0][0].data;
    expect(typeof data.metadata).toBe('object');
    expect(data.metadata).toEqual(expect.objectContaining({ fileSize: 1000 }));
    expect(typeof data.metadata).not.toBe('string');
  });

  it('returns the stored media category so upload callers can spot videos', async () => {
    const { repo, model } = makeRepo();
    model.file.create.mockResolvedValue({ id: 'file-1' });

    await repo.saveFile(
      'org-1',
      'clip.mp4',
      'https://cdn.example.com/clip.mp4',
      'clip.mp4',
      undefined,
      1000,
    );

    const args = model.file.create.mock.calls[0][0];
    expect(args.data.type).toBe('video');
    expect(args.select.type).toBe(true);
  });

  it.each(['scan.tif', 'scan.tiff'])(
    'stores the PNG conversion of %s as an image with PNG MIME and dimensions',
    async (originalName) => {
      const dir = await mkdtemp(join(tmpdir(), 'postmill-tiff-'));
      const tiffPath = join(dir, originalName);
      const pngName = originalName.replace(/\.tiff?$/i, '.png');
      const pngPath = join(dir, pngName);
      const previousUploadDirectory = process.env.UPLOAD_DIRECTORY;
      try {
        await sharp({
          create: {
            width: 37,
            height: 21,
            channels: 4,
            background: { r: 10, g: 20, b: 30, alpha: 1 },
          },
        })
          .tiff()
          .toFile(tiffPath);
        const png = await convertTiffToPng(await readFile(tiffPath));
        await writeFile(pngPath, png.data);
        vi.stubEnv('UPLOAD_DIRECTORY', dir);

        const { repo, model } = makeRepo();
        model.file.create.mockResolvedValue({ id: 'file-tiff' });

        await repo.saveFile('org-1', pngName, pngPath, originalName);

        const data = model.file.create.mock.calls[0][0].data;
        expect(data.type).toBe('image');
        expect(data.name).toBe(pngName);
        expect(extname(data.path)).toBe('.png');
        expect(data.metadata).toEqual(expect.objectContaining({
          mimeType: 'image/png',
          dimensions: { width: 37, height: 21 },
        }));
        expect((await readFile(pngPath)).subarray(0, 8)).toEqual(PNG_SIGNATURE);
      } finally {
        vi.unstubAllEnvs();
        if (previousUploadDirectory === undefined) {
          delete process.env.UPLOAD_DIRECTORY;
        } else {
          process.env.UPLOAD_DIRECTORY = previousUploadDirectory;
        }
        await rm(dir, { recursive: true, force: true });
      }
    }
  );

  it('stamps referenced expansion compositions as internal design assets', async () => {
    const { repo, model } = makeRepo();
    model.file.create.mockResolvedValue({ id: 'expansion-file' });

    await repo.saveFile(
      'org-1', 'paint-image-1:outpaint.png', 'https://cdn.example.com/expansion.png',
      'paint-image-1:outpaint.png', undefined, 1000,
      { internal: 'design-asset' },
    );

    const data = model.file.create.mock.calls[0][0].data;
    expect(data.metadata).toEqual(expect.objectContaining({
      internal: 'design-asset',
      originalName: 'paint-image-1:outpaint.png',
    }));
  });

  it('preserves the AI Designer reference stamp on a raster upload', async () => {
    const { repo, model } = makeRepo();
    model.file.create.mockResolvedValue({ id: 'file-reference' });

    await repo.saveFile(
      'org-1', 'vector.png', 'https://cdn.example.com/vector.png',
      'vector.png', undefined, 1000,
      { source: 'pixabay', aiDesigner: 'reference' },
    );

    const data = model.file.create.mock.calls[0][0].data;
    expect(data.metadata).toEqual(expect.objectContaining({
      source: 'pixabay', aiDesigner: 'reference',
    }));
  });

  it('stores zero-based Designer page provenance', async () => {
    const { repo, model } = makeRepo();

    await repo.saveFile(
      'org-1', 'page-one.png', 'https://cdn.example.com/page-one.png',
      'page-one.png', undefined, 1000,
      { designId: 'design-1', outputId: 'output-1', formatId: 'ig-portrait', pageNumber: 0 },
    );

    expect(model.file.create.mock.calls[0][0].data.metadata).toEqual(expect.objectContaining({
      designId: 'design-1', outputId: 'output-1', formatId: 'ig-portrait', pageNumber: 0,
    }));
  });

  it('stores the source design name on Designer exports', async () => {
    const { repo, model } = makeRepo();
    model.file.create.mockResolvedValue({ id: 'design-export' });

    await repo.saveFile(
      'org-1', 'Summer Launch - Feed.png', 'https://cdn.example.com/uploads/feed.png',
      'Summer Launch - Feed.png', undefined, 1000,
      { source: 'designer', sourceDesignName: 'Summer Launch' },
    );

    expect(model.file.create.mock.calls[0][0].data.metadata).toEqual(expect.objectContaining({
      source: 'designer',
      sourceDesignName: 'Summer Launch',
    }));
  });

  it.each([
    ['voice.m4a', 'audio/x-m4a', 'audio'],
    ['notes.md', 'text/markdown', 'document'],
    ['table.tsv', 'text/tab-separated-values', 'document'],
  ])('classifies an uploaded %s as %s', async (name, mimeType, type) => {
    const { repo, model } = makeRepo();
    model.file.create.mockResolvedValue({ id: 'file-1' });

    await repo.saveFile('org-1', name, 'https://cdn.example.com/file', name, undefined, 100);

    const data = model.file.create.mock.calls[0][0].data;
    expect(data.type).toBe(type);
    expect(data.metadata).toEqual(expect.objectContaining({ mimeType }));
  });

  it('prefers the detected MIME over an extensionless storage filename', async () => {
    const { repo, model } = makeRepo();
    model.file.create.mockResolvedValue({ id: 'file-1' });

    await repo.saveFile(
      'org-1', '3f2a9c.m4a', 'https://cdn.example.com/file', 'voice.m4a', undefined, 100,
      { mimeType: 'audio/x-m4a' },
    );

    const data = model.file.create.mock.calls[0][0].data;
    expect(data.type).toBe('audio');
    expect(data.metadata).toEqual(expect.objectContaining({ mimeType: 'audio/x-m4a' }));
  });

  it('stores generated-media metadata as a JSON object', async () => {
    const { repo, model } = makeRepo();
    model.file.create.mockResolvedValue({ id: 'file-2' });

    await repo.saveGeneratedMedia('org-1', {
      name: 'generated.png',
      path: 'https://cdn.example.com/generated.png',
      type: 'image',
      fileSize: 2000,
      metadata: { source: 'test', attribution: { author: 'me' } },
    });

    const data = model.file.create.mock.calls[0][0].data;
    expect(typeof data.metadata).toBe('object');
    expect(data.metadata).toEqual({ source: 'test', attribution: { author: 'me' } });
  });

  it('selects metadata when resolving one file by path', async () => {
    const { repo, model } = makeRepo();

    await repo.getFileByPath('org-1', '/uploads/clip.mp4');

    expect(model.file.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      select: expect.objectContaining({ metadata: true }),
    }));
  });
  it('finds a live inline Designer asset by organization and content hash', async () => {
    const { repo, model } = makeRepo();
    await repo.findInlineAssetByHash('org-1', 'abc123');
    expect(model.file.findFirst).toHaveBeenCalledWith({
      where: {
        organizationId: 'org-1',
        deletedAt: null,
        metadata: { path: ['designerInlineSha256'], equals: 'abc123' },
      },
      select: { id: true, path: true },
      orderBy: { createdAt: 'asc' },
    });
  });
});

describe('FileRepository — deleteFolder', () => {
  it('deletes the row — the FKs unfile its contents', async () => {
    // Both FKs (files.folderId, folders.parentId) are ON DELETE SET NULL:
    // deleting the row unfiles files and re-parents children to root. The
    // emptiness guard lives in the service.
    const { repo, model } = makeRepo();
    model.fileFolder.findUnique.mockResolvedValue({ id: 'f1' });
    model.fileFolder.delete.mockResolvedValue({ id: 'f1' });

    const result = await repo.deleteFolder('org-1', 'f1');

    expect(result).toEqual({ id: 'f1' });
    expect(model.fileFolder.delete).toHaveBeenCalledWith({
      where: { id: 'f1', organizationId: 'org-1' },
    });
  });

  it('returns null for a missing folder', async () => {
    const { repo, model } = makeRepo();
    model.fileFolder.findUnique.mockResolvedValue(null);

    expect(await repo.deleteFolder('org-1', 'nope')).toBeNull();
    expect(model.fileFolder.delete).not.toHaveBeenCalled();
  });

  it('countFolderActiveContents counts live files, designs, and child folders', async () => {
    const { repo, model } = makeRepo();
    model.file.count.mockResolvedValue(2);
    model.design.count.mockResolvedValue(3);
    model.fileFolder.count.mockResolvedValue(1);

    const result = await repo.countFolderActiveContents('org-1', 'f1');

    expect(result).toEqual({ files: 2, designs: 3, children: 1 });
    // Soft-deleted files and designs are excluded.
    expect(model.design.count).toHaveBeenCalledWith({
      where: { folderId: 'f1', organizationId: 'org-1', deletedAt: null },
    });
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
    expect(model.fileFolder.count).toHaveBeenCalledWith({
      where: { parentId: 'f1', organizationId: 'org-1' },
    });
  });
});

describe('FileRepository — type filter', () => {
  const findManyArgs = (model: ReturnType<typeof makeModel>) =>
    model.file.findMany.mock.calls[0][0] as any;

  // The AI Designer intermediate exclusion rides the same AND array, first —
  // and the design-preview (internal) exclusion always follows it.
  const AI_DESIGNER_EXCLUSION = {
    NOT: { metadata: { path: ['aiDesigner'], not: expect.anything() } },
  };
  const INTERNAL_EXCLUSION = {
    NOT: { metadata: { path: ['internal'], not: expect.anything() } },
  };

  it('matches both the bare category and the MIME form', async () => {
    // AI Designer output is stored as 'image/png'; an exact match on 'image'
    // hid every one of those files from the library's Images filter.
    const { repo, model } = makeRepo();
    model.file.count.mockResolvedValue(0);
    model.file.findMany.mockResolvedValue([]);

    await repo.getFiles('org-1', 1, undefined, undefined, 'image');

    expect(findManyArgs(model).where.AND).toEqual([
      AI_DESIGNER_EXCLUSION,
      INTERNAL_EXCLUSION,
      { OR: [{ type: 'image' }, { type: { startsWith: 'image/' } }] },
    ]);
    expect(findManyArgs(model).where.type).toBeUndefined();
  });

  it('treats documents as application/* and text/* too', async () => {
    const { repo, model } = makeRepo();
    model.file.count.mockResolvedValue(0);
    model.file.findMany.mockResolvedValue([]);

    await repo.getFiles('org-1', 1, undefined, undefined, 'document');

    expect(findManyArgs(model).where.AND).toEqual([
      AI_DESIGNER_EXCLUSION,
      INTERNAL_EXCLUSION,
      {
        OR: [
          { type: 'document' },
          { type: { startsWith: 'application/' } },
          { type: { startsWith: 'text/' } },
        ],
      },
    ]);
  });

  it('leaves the search OR intact when both are used', async () => {
    // `where.OR` carries the search clause — the type filter must not take it.
    const { repo, model } = makeRepo();
    model.file.count.mockResolvedValue(0);
    model.file.findMany.mockResolvedValue([]);

    await repo.getFiles('org-1', 1, 'alpha', undefined, 'video');

    const { where } = findManyArgs(model);
    expect(where.OR).toEqual([
      { originalName: { contains: 'alpha', mode: 'insensitive' } },
      { name: { contains: 'alpha', mode: 'insensitive' } },
    ]);
    expect(where.AND).toEqual([
      AI_DESIGNER_EXCLUSION,
      INTERNAL_EXCLUSION,
      { OR: [{ type: 'video' }, { type: { startsWith: 'video/' } }] },
    ]);
  });

  it('matches an unknown type exactly', async () => {
    const { repo, model } = makeRepo();
    model.file.count.mockResolvedValue(0);
    model.file.findMany.mockResolvedValue([]);

    await repo.getFiles('org-1', 1, undefined, undefined, 'other');

    expect(findManyArgs(model).where.AND).toEqual([
      AI_DESIGNER_EXCLUSION,
      INTERNAL_EXCLUSION,
      { type: 'other' },
    ]);
  });

});

describe('FileRepository — AI Designer intermediate visibility', () => {
  const findManyArgs = (model: ReturnType<typeof makeModel>) =>
    model.file.findMany.mock.calls[0][0] as any;

  it('hides metadata-stamped intermediates by default, even without a type filter', async () => {
    const { repo, model } = makeRepo();
    model.file.count.mockResolvedValue(0);
    model.file.findMany.mockResolvedValue([]);

    await repo.getFiles('org-1', 1);

    const { where } = findManyArgs(model);
    expect(where.AND).toEqual([
      {
        NOT: {
          metadata: { path: ['aiDesigner'], not: expect.anything() },
        },
      },
      {
        NOT: {
          metadata: { path: ['internal'], not: expect.anything() },
        },
      },
    ]);
  });

  it('returns stamped files when the caller explicitly opts in — but never internal previews', async () => {
    const { repo, model } = makeRepo();
    model.file.count.mockResolvedValue(0);
    model.file.findMany.mockResolvedValue([]);

    await repo.getFiles(
      'org-1', 1, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, true
    );

    // The aiDesigner exclusion lifts on opt-in; the design-preview (internal)
    // exclusion always applies.
    expect(findManyArgs(model).where.AND).toEqual([
      {
        NOT: {
          metadata: { path: ['internal'], not: expect.anything() },
        },
      },
    ]);
  });

  it('applies the same visibility clauses to search without displacing its OR conditions', async () => {
    const { repo, model } = makeRepo();
    model.file.findMany.mockResolvedValue([]);

    await repo.searchFiles('org-1', 'paint', 'folder-1');

    const { where } = findManyArgs(model);
    expect(where).toMatchObject({
      organizationId: 'org-1',
      deletedAt: null,
      folderId: 'folder-1',
      AND: [
        { NOT: { metadata: { path: ['aiDesigner'], not: expect.anything() } } },
        { NOT: { metadata: { path: ['internal'], not: expect.anything() } } },
      ],
    });
    expect(where.OR).toEqual([
      { name: { contains: 'paint', mode: 'insensitive' } },
      { originalName: { contains: 'paint', mode: 'insensitive' } },
      { tags: { contains: 'paint', mode: 'insensitive' } },
      { description: { contains: 'paint', mode: 'insensitive' } },
    ]);
  });

  it('uses the same visibility clauses for folder results and their count', async () => {
    const { repo, model } = makeRepo();
    model.file.count.mockResolvedValue(0);
    model.file.findMany.mockResolvedValue([]);

    await repo.getFilesByFolder('org-1', 'folder-1', 1);

    const where = {
      organizationId: 'org-1',
      deletedAt: null,
      folderId: 'folder-1',
      AND: [
        { NOT: { metadata: { path: ['aiDesigner'], not: expect.anything() } } },
        { NOT: { metadata: { path: ['internal'], not: expect.anything() } } },
      ],
    };
    expect(model.file.count).toHaveBeenCalledWith({ where });
    expect(model.file.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where,
        // Tied timestamps fall back to id so offset pages stay stable.
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      })
    );
  });
});

describe('FileRepository — transient inline-edit input visibility', () => {
  const AI_DESIGNER_EXCLUSION = {
    NOT: { metadata: { path: ['aiDesigner'], not: expect.anything() } },
  };
  const INTERNAL_EXCLUSION = {
    NOT: { metadata: { path: ['internal'], not: expect.anything() } },
  };

  it('stamps transient inputs as internal so every listing hides them while storage still counts them', async () => {
    const { repo, model } = makeRepo();
    model.file.create.mockResolvedValue({ id: 'inline-input-1' });
    model.file.count.mockResolvedValue(1);
    model.file.findMany.mockResolvedValue([]);

    await repo.saveFile(
      'org-1',
      'inline-edit-input-1.png',
      'https://uploads.example.com/uploads/org-1/inline.png',
      'inline-edit-input-1.png',
      undefined,
      4,
      { internal: 'design-asset', source: 'media-inline-edit-input' },
    );

    // The row is quota-metered (fileSize) and marked internal, so the same
    // visibility clauses that hide Designer working files hide it too.
    expect(model.file.create.mock.calls[0][0].data.metadata).toMatchObject({
      internal: 'design-asset',
      source: 'media-inline-edit-input',
      fileSize: 4,
    });

    await repo.getFiles('org-1', 1);
    expect(model.file.findMany.mock.calls[0][0].where.AND).toEqual([
      AI_DESIGNER_EXCLUSION,
      INTERNAL_EXCLUSION,
    ]);
    expect(model.file.count.mock.calls[0][0].where.AND).toEqual([
      AI_DESIGNER_EXCLUSION,
      INTERNAL_EXCLUSION,
    ]);

    await repo.searchFiles('org-1', 'inline');
    expect(model.file.findMany.mock.calls[1][0].where.AND).toEqual([
      AI_DESIGNER_EXCLUSION,
      INTERNAL_EXCLUSION,
    ]);

    await repo.getFilesByFolder('org-1', 'folder-1', 1);
    expect(model.file.findMany.mock.calls[2][0].where.AND).toEqual([
      AI_DESIGNER_EXCLUSION,
      INTERNAL_EXCLUSION,
    ]);

    // Storage usage sums every non-deleted row, internal or not, so the
    // transient input still counts against quota while it exists.
    model.file.aggregate.mockResolvedValue({ _sum: { fileSize: 4 } });
    await expect(repo.getStorageBytes('org-1')).resolves.toBe(4);
    expect(model.file.aggregate).toHaveBeenCalledWith({
      _sum: { fileSize: true },
      where: { organizationId: 'org-1', deletedAt: null },
    });
  });
});

describe('FileRepository — AI Designer session purge queries', () => {
  it('findAiDesignerSessionAssetFiles matches the asset stamp + session id', async () => {
    const { repo, model } = makeRepo();
    model.file.findMany.mockResolvedValue([{ id: 'file-1' }]);

    const rows = await repo.findAiDesignerSessionAssetFiles('org-1', 'sess-1');

    expect(rows).toEqual([{ id: 'file-1' }]);
    expect(model.file.findMany).toHaveBeenCalledWith({
      where: {
        organizationId: 'org-1',
        deletedAt: null,
        AND: [
          { metadata: { path: ['aiDesigner'], equals: 'asset' } },
          { metadata: { path: ['sessionId'], equals: 'sess-1' } },
        ],
      },
      select: { id: true },
    });
  });

  it('findAiDesignerReferenceFiles only matches stamped reference rows among the ids', async () => {
    const { repo, model } = makeRepo();
    model.file.findMany.mockResolvedValue([]);

    await repo.findAiDesignerReferenceFiles('org-1', ['a', 'b']);

    expect(model.file.findMany).toHaveBeenCalledWith({
      where: {
        organizationId: 'org-1',
        deletedAt: null,
        id: { in: ['a', 'b'] },
        metadata: { path: ['aiDesigner'], equals: 'reference' },
      },
      select: { id: true },
    });
  });

  it('findAiDesignerReferenceFiles short-circuits on an empty id list', async () => {
    const { repo, model } = makeRepo();

    const rows = await repo.findAiDesignerReferenceFiles('org-1', []);

    expect(rows).toEqual([]);
    expect(model.file.findMany).not.toHaveBeenCalled();
  });

  it('softDeleteMany updateMany-marks live rows and returns the count', async () => {
    const { repo, model } = makeRepo();
    model.file.updateMany.mockResolvedValue({ count: 2 });

    const count = await repo.softDeleteMany('org-1', ['a', 'b']);

    expect(count).toBe(2);
    expect(model.file.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['a', 'b'] }, organizationId: 'org-1', deletedAt: null },
      data: { deletedAt: expect.any(Date) },
    });
  });

  it('softDeleteMany skips the query on an empty id list', async () => {
    const { repo, model } = makeRepo();

    const count = await repo.softDeleteMany('org-1', []);

    expect(count).toBe(0);
    expect(model.file.updateMany).not.toHaveBeenCalled();
  });
});

describe('FileRepository — design metadata backfill', () => {
  it('selects a bounded org-scoped batch of active design files missing metadata', async () => {
    const { repo, model } = makeRepo();
    model.file.findMany.mockResolvedValue([]);

    await repo.findDesignFilesForMetadataBackfill('org-1', 25, 'file-1');

    expect(model.file.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        organizationId: 'org-1',
        deletedAt: null,
        id: { gt: 'file-1' },
      }),
      take: 25,
      orderBy: { id: 'asc' },
    }));
    const call = model.file.findMany.mock.calls[0][0];
    expect(call).not.toHaveProperty('cursor');
    expect(call).not.toHaveProperty('skip');
  });

  it('updates metadata only for an active row in the same org', async () => {
    const { repo, model } = makeRepo();
    model.file.updateMany.mockResolvedValue({ count: 1 });

    await repo.updateFileMetadata('org-1', 'file-1', { kind: 'design', mode: 'image' });

    expect(model.file.updateMany).toHaveBeenCalledWith({
      where: { id: 'file-1', organizationId: 'org-1', deletedAt: null },
      data: { metadata: { kind: 'design', mode: 'image' } },
    });
  });

  it('changes type and merged metadata in one org-scoped operation', async () => {
    const { repo, model } = makeRepo();
    model.file.updateMany.mockResolvedValue({ count: 1 });
    const metadata = { provider: 'reel-farm', mime: 'image/jpeg', mimeType: 'image/jpeg' };

    await repo.reclassifyFile('org-1', 'file-1', 'image', metadata);

    expect(model.file.updateMany).toHaveBeenCalledWith({
      where: { id: 'file-1', organizationId: 'org-1', deletedAt: null },
      data: { type: 'image', metadata },
    });
  });
});

describe('FileRepository — video thumbnail backfill', () => {
  it('pages by the composite createdAt/id key so processed rows cannot skip the next one', async () => {
    const { repo, model } = makeRepo();
    model.file.findMany.mockResolvedValue([]);
    const cursor = { createdAt: new Date('2026-01-01T00:00:00.000Z'), id: 'file-1' };

    await repo.findVideosWithoutThumbnail('org-1', 25, cursor);

    expect(model.file.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        organizationId: 'org-1',
        deletedAt: null,
        thumbnail: null,
        AND: expect.arrayContaining([
          {
            OR: [
              { createdAt: { gt: cursor.createdAt } },
              { createdAt: cursor.createdAt, id: { gt: cursor.id } },
            ],
          },
        ]),
      }),
      select: { id: true, createdAt: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: 25,
    }));
  });
});

describe('FileRepository — generated media type', () => {
  it('stores the bare category when a caller passes a MIME type', async () => {
    const { repo, model } = makeRepo();
    model.file.create.mockResolvedValue({ id: 'file-1' });

    await repo.saveGeneratedMedia('org-1', {
      name: 'poster.png',
      path: '/uploads/poster.png',
      type: 'image/png',
    });

    expect(model.file.create.mock.calls[0][0].data.type).toBe('image');
  });

  it('leaves an already-bare category alone', async () => {
    const { repo, model } = makeRepo();
    model.file.create.mockResolvedValue({ id: 'file-2' });

    await repo.saveGeneratedMedia('org-1', {
      name: 'clip.mp4',
      path: '/uploads/clip.mp4',
      type: 'video',
    });

    expect(model.file.create.mock.calls[0][0].data.type).toBe('video');
  });
});


describe('FileRepository — usage sorting', () => {
  it('sorts recently used with unused files last and deterministic fallbacks', async () => {
    const { repo, model } = makeRepo();
    model.file.count.mockResolvedValue(0);
    model.file.findMany.mockResolvedValue([]);

    await repo.getFiles('org-1', 2, 'logo', 'folder-1', 'image', undefined, 'lastUsedAt', 'desc', 24);

    expect(model.file.findMany).toHaveBeenCalledWith(expect.objectContaining({
      orderBy: [
        { lastUsedAt: { sort: 'desc', nulls: 'last' } },
        { createdAt: 'desc' },
        { id: 'desc' },
      ],
      skip: 24,
      take: 24,
    }));
  });

  it('sorts most used before pagination with recency and ID tie-breakers', async () => {
    const { repo, model } = makeRepo();
    model.file.count.mockResolvedValue(0);
    model.file.findMany.mockResolvedValue([]);

    await repo.getFiles('org-1', 1, undefined, undefined, undefined, undefined, 'usageCount', 'desc', 24);

    expect(model.file.findMany).toHaveBeenCalledWith(expect.objectContaining({
      orderBy: [
        { usageCount: 'desc' },
        { lastUsedAt: { sort: 'desc', nulls: 'last' } },
        { createdAt: 'desc' },
        { id: 'desc' },
      ],
    }));
  });
});

describe('FileRepository — Designer export provenance', () => {
  it('stores a complete provenance triple with existing metadata', async () => {
    const { repo, model } = makeRepo();
    model.file.create.mockResolvedValue({ id: 'file-1' });

    await repo.saveFile(
      'org-1', 'launch.png', '/uploads/launch.png', 'launch.png', undefined, 1000,
      { designId: 'design-1', outputId: 'output-1', formatId: 'ig-portrait' },
    );

    expect(model.file.create.mock.calls[0][0].data.metadata).toEqual(expect.objectContaining({
      mimeType: 'image/png',
      fileSize: 1000,
      designId: 'design-1',
      outputId: 'output-1',
      formatId: 'ig-portrait',
    }));
  });

  it('scopes sibling exports to the organization and design', async () => {
    const { repo, model } = makeRepo();
    model.file.findMany.mockResolvedValue([]);

    await repo.findDesignExportFiles('org-1', 'design-1');

    expect(model.file.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        organizationId: 'org-1',
        deletedAt: null,
        AND: expect.arrayContaining([
          { metadata: { path: ['designId'], equals: 'design-1' } },
        ]),
      }),
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: expect.objectContaining({ metadata: true, path: true }),
    }));
  });
});

describe('FileRepository — getFolderTree provider scoping (KAN-1435)', () => {
  it('strips a provider row that belongs to another org', async () => {
    const { repo, model } = makeRepo();
    model.file.groupBy = vi.fn().mockResolvedValue([]);
    model.fileFolder.findMany.mockResolvedValue([
      {
        id: 'own-folder',
        name: 'Own',
        parentId: null,
        storageProviderId: 'own-provider',
        storageProvider: {
          id: 'own-provider',
          organizationId: 'org-1',
          type: 'CLOUDFLARE_R2',
          name: 'My R2',
        },
        _count: { files: 0, children: 0 },
      },
      {
        id: 'foreign-folder',
        name: 'Foreign',
        parentId: null,
        storageProviderId: 'foreign-provider',
        storageProvider: {
          id: 'foreign-provider',
          organizationId: 'org-2',
          type: 'S3',
          name: 'Someone else',
        },
        _count: { files: 0, children: 0 },
      },
    ]);

    const tree = await repo.getFolderTree('org-1');
    const own = tree.find((folder: any) => folder.id === 'own-folder');
    const foreign = tree.find((folder: any) => folder.id === 'foreign-folder');

    expect(own.storageProvider).toEqual({
      id: 'own-provider',
      type: 'CLOUDFLARE_R2',
      name: 'My R2',
    });
    expect(own.storageProviderId).toBe('own-provider');
    expect(foreign.storageProvider).toBeNull();
    expect(foreign.storageProviderId).toBeNull();
  });
});
