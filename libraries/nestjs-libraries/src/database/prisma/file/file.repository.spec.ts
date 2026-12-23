import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { extname, join } from 'path';
import sharp from 'sharp';
import { FileRepository, mimeFromStoredFile } from './file.repository';
import { STORAGE_IDENTITY_KEYS_SCHEMA_KEY } from './storage-object-path';
import { convertTiffToPng } from '@postmill-ai/nestjs-libraries/upload/tiff-conversion';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function makeModel() {
  return {
    $queryRaw: vi.fn(),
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
  return {
    repo: new FileRepository({ model } as any, { model } as any),
    model,
  };
}

function querySqlText(query: unknown): string {
  if (Array.isArray(query)) {
    return query.join('');
  }
  if (query && typeof query === 'object' && 'sql' in query) {
    return String((query as { sql: unknown }).sql);
  }
  return String(query);
}

function querySqlValues(query: unknown, values: unknown[] = []): unknown[] {
  if (query && typeof query === 'object' && 'values' in query) {
    return (query as { values: unknown[] }).values;
  }
  return values;
}

function mockRawReferenceQueries(
  mainResults: Array<Array<{ id: string }>>,
  staleResults: Array<Array<{ id: string }>> = []
) {
  let mainIndex = 0;
  let staleIndex = 0;
  return vi.fn().mockImplementation(async (query: unknown) => {
    if (querySqlText(query).includes('UNION ALL')) {
      return mainResults[mainIndex++] ?? [];
    }
    return staleResults[staleIndex++] ?? [];
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('FileRepository — historical upload origins', () => {
  it('selects distinct absolute upload origins across the org file history', async () => {
    const { repo, model } = makeRepo();
    model.$queryRaw.mockResolvedValue([
      { origin: 'https://old.example.com' },
      { origin: null },
    ]);

    await expect(repo.getHistoricalUploadOrigins('org-1')).resolves.toEqual([
      'https://old.example.com',
    ]);
    const query = model.$queryRaw.mock.calls[0][0];
    expect(querySqlText(query)).toContain('SELECT DISTINCT');
    expect(querySqlText(query)).toContain('FROM "File"');
    expect(querySqlText(query)).not.toContain('deletedAt');
    expect(model.$queryRaw.mock.calls[0][1]).toBe('org-1');
  });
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

describe('FileRepository — folder fallback', () => {
  it('files a save whose folder is missing or foreign at the root', async () => {
    const { repo, model } = makeRepo();
    model.fileFolder.findFirst.mockResolvedValue(null);
    model.file.create.mockResolvedValue({ id: 'file-1', folderId: null });

    const result = await repo.saveFile(
      'org-1',
      'file.png',
      'https://cdn.example.com/file.png',
      'file.png',
      'folder-from-another-org',
      1000,
    );

    // The row is still saved (a deleted/foreign folder must not lose the upload),
    // and the returned folderId is null so the uploader can tell the user it
    // landed at the library root instead of silently refreshing an empty folder.
    expect(model.fileFolder.findFirst).toHaveBeenCalledWith({
      where: { id: 'folder-from-another-org', organizationId: 'org-1' },
      select: { id: true },
    });
    expect(model.file.create.mock.calls[0][0].data.folder).toBeUndefined();
    expect(result.folderId).toBeNull();
  });

  it('connects the folder when it belongs to the organization', async () => {
    const { repo, model } = makeRepo();
    model.fileFolder.findFirst.mockResolvedValue({ id: 'folder-1' });
    model.file.create.mockResolvedValue({ id: 'file-1', folderId: 'folder-1' });

    await repo.saveFile(
      'org-1',
      'file.png',
      'https://cdn.example.com/file.png',
      'file.png',
      'folder-1',
      1000,
    );

    expect(model.file.create.mock.calls[0][0].data.folder).toEqual({
      connect: { id: 'folder-1' },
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

describe('FileRepository — design export artifacts', () => {
  it('finds live export files by their media job stamp', async () => {
    const { repo, model } = makeRepo();
    model.file.findMany.mockResolvedValue([]);

    await repo.findDesignExportFilesByJob('org-1', 'job-1');

    expect(model.file.findMany).toHaveBeenCalledWith({
      where: {
        organizationId: 'org-1',
        deletedAt: null,
        AND: [
          { metadata: { path: ['source'], equals: 'design-export' } },
          { metadata: { path: ['mediaJobId'], equals: 'job-1' } },
        ],
      },
      select: {
        id: true,
        path: true,
        thumbnail: true,
        folderId: true,
        storageProviderId: true,
      },
    });
  });

  it('optionally restricts the lookup to one runner’s file id', async () => {
    const { repo, model } = makeRepo();
    model.file.findMany.mockResolvedValue([]);

    await repo.findDesignExportFilesByJob('org-1', 'job-1', 'artifact-file-1');

    expect(model.file.findMany).toHaveBeenCalledWith({
      where: {
        id: 'artifact-file-1',
        organizationId: 'org-1',
        deletedAt: null,
        AND: [
          { metadata: { path: ['source'], equals: 'design-export' } },
          { metadata: { path: ['mediaJobId'], equals: 'job-1' } },
        ],
      },
      select: {
        id: true,
        path: true,
        thumbnail: true,
        folderId: true,
        storageProviderId: true,
      },
    });
  });
});

describe('FileRepository — findExpiredTrashedFiles', () => {
  it('selects thumbnail and metadata for purge cleanup', async () => {
    const { repo, model } = makeRepo();
    model.file.findMany.mockResolvedValue([]);

    await repo.findExpiredTrashedFiles(new Date('2026-09-01T00:00:00Z'), undefined, 10);

    expect(model.file.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          path: true,
          thumbnail: true,
          metadata: true,
        }),
      })
    );
  });
});

describe('FileRepository — retention purge claim and restore', () => {
  const cutoff = new Date('2026-09-01T00:00:00Z');

  it('claims an expired unclaimed row conditionally before any storage work', async () => {
    const { repo, model } = makeRepo();
    model.file.updateMany.mockResolvedValue({ count: 1 });

    await expect(repo.claimExpiredTrashedFile('org-1', 'file-1', cutoff)).resolves.toBe(true);

    expect(model.file.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'file-1',
        organizationId: 'org-1',
        deletedAt: { not: null, lt: cutoff },
        purgeClaimedAt: null,
      },
      data: { purgeClaimedAt: expect.any(Date) },
    });
    expect(model.file.findFirst).not.toHaveBeenCalled();
  });

  it('treats an existing claim as retryable and a restored row as skipped', async () => {
    const first = makeRepo();
    first.model.file.updateMany.mockResolvedValue({ count: 0 });
    first.model.file.findFirst.mockResolvedValue({ id: 'file-1' });
    await expect(first.repo.claimExpiredTrashedFile('org-1', 'file-1', cutoff)).resolves.toBe(true);
    expect(first.model.file.findFirst).toHaveBeenCalledWith({
      where: {
        id: 'file-1',
        organizationId: 'org-1',
        deletedAt: { not: null, lt: cutoff },
        purgeClaimedAt: { not: null },
      },
      select: { id: true },
    });

    const second = makeRepo();
    second.model.file.updateMany.mockResolvedValue({ count: 0 });
    second.model.file.findFirst.mockResolvedValue(null);
    await expect(second.repo.claimExpiredTrashedFile('org-1', 'file-1', cutoff)).resolves.toBe(false);
  });

  it('restore only updates an unclaimed row and returns null when a claim won', async () => {
    const { repo, model } = makeRepo();
    model.file.update.mockResolvedValue({ id: 'file-1', deletedAt: null, purgeClaimedAt: null });

    await expect(repo.restoreFile('org-1', 'file-1')).resolves.toEqual({
      id: 'file-1',
      deletedAt: null,
      purgeClaimedAt: null,
    });
    expect(model.file.update).toHaveBeenCalledWith({
      where: { id: 'file-1', organizationId: 'org-1', purgeClaimedAt: null },
      data: { deletedAt: null },
    });

    model.file.update.mockRejectedValue(
      Object.assign(new Error('Record to update not found'), { code: 'P2025' })
    );
    await expect(repo.restoreFile('org-1', 'file-1')).resolves.toBeNull();
  });

  it('claims a manual delete row conditionally before any storage work', async () => {
    const { repo, model } = makeRepo();
    model.file.updateMany.mockResolvedValue({ count: 1 });

    await expect(repo.claimFileForDeletion('org-1', 'file-1')).resolves.toBe(true);

    expect(model.file.updateMany).toHaveBeenCalledWith({
      where: { id: 'file-1', organizationId: 'org-1', purgeClaimedAt: null },
      data: { purgeClaimedAt: expect.any(Date) },
    });
    expect(model.file.findFirst).not.toHaveBeenCalled();
  });

  it('treats an existing manual-delete claim as retryable and a missing row as gone', async () => {
    const claimed = makeRepo();
    claimed.model.file.updateMany.mockResolvedValue({ count: 0 });
    claimed.model.file.findFirst.mockResolvedValue({ id: 'file-1' });
    await expect(claimed.repo.claimFileForDeletion('org-1', 'file-1')).resolves.toBe(true);
    expect(claimed.model.file.findFirst).toHaveBeenCalledWith({
      where: { id: 'file-1', organizationId: 'org-1', purgeClaimedAt: { not: null } },
      select: { id: true },
    });

    const gone = makeRepo();
    gone.model.file.updateMany.mockResolvedValue({ count: 0 });
    gone.model.file.findFirst.mockResolvedValue(null);
    await expect(gone.repo.claimFileForDeletion('org-1', 'file-1')).resolves.toBe(false);
  });

  it('only hard-deletes an expired row that still holds a purge claim', async () => {
    const { repo, model } = makeRepo();
    model.file.deleteMany.mockResolvedValue({ count: 1 });

    await expect(repo.deleteExpiredTrashedFile('org-1', 'file-1', cutoff)).resolves.toBe(1);
    expect(model.file.deleteMany).toHaveBeenCalledWith({
      where: {
        id: 'file-1',
        organizationId: 'org-1',
        deletedAt: { not: null, lt: cutoff },
        purgeClaimedAt: { not: null },
      },
    });
  });
});

describe('FileRepository — findAnyByPath', () => {
  it('scopes by org and includes trashed rows when checking path ownership', async () => {
    const { repo, model } = makeRepo();
    model.file.findFirst.mockResolvedValue({ id: 'file-trashed' });

    await expect(
      repo.findAnyByPath('org-1', 'https://cdn.example.com/uploads/x.png'),
    ).resolves.toEqual({ id: 'file-trashed' });

    expect(model.file.findFirst).toHaveBeenCalledWith({
      where: {
        organizationId: 'org-1',
        path: 'https://cdn.example.com/uploads/x.png',
      },
      select: { id: true },
    });
  });
});

describe('FileRepository — storage reference tracking', () => {
  it('checks path and persisted storage references across every organization and includes trashed rows', async () => {
    const { repo, model } = makeRepo();

    await repo.findAnyByStorageReference([
      '/uploads/org-1/export.png',
      '/uploads/org-1/export.png?x=1',
      '/uploads/org-1/export.png?x=1',
    ]);

    expect(model.file.findFirst).toHaveBeenCalledWith({
      where: {
        OR: [
          {
            path: {
              in: ['/uploads/org-1/export.png', '/uploads/org-1/export.png?x=1'],
            },
          },
          {
            thumbnail: {
              in: ['/uploads/org-1/export.png', '/uploads/org-1/export.png?x=1'],
            },
          },
          {
            metadata: {
              path: ['generatedPosterUrl'],
              equals: '/uploads/org-1/export.png',
            },
          },
          {
            metadata: {
              path: ['generatedPosterUrl'],
              equals: '/uploads/org-1/export.png?x=1',
            },
          },
          {
            metadata: {
              path: ['originalTiffPath'],
              equals: '/uploads/org-1/export.png',
            },
          },
          {
            metadata: {
              path: ['originalTiffPath'],
              equals: '/uploads/org-1/export.png?x=1',
            },
          },
        ],
      },
      select: { id: true },
    });
  });

  it('skips the tracking query when no reference paths are supplied', async () => {
    const { repo, model } = makeRepo();

    await expect(repo.findAnyByStorageReference([])).resolves.toBeNull();
    expect(model.file.findFirst).not.toHaveBeenCalled();
  });

  it('looks up persisted identities plus raw path/thumbnail references without paging', async () => {
    const { model } = makeRepo();
    const queryRaw = mockRawReferenceQueries([[{ id: 'trashed-file' }]]);
    const repo = new FileRepository(
      { model, $queryRaw: queryRaw } as any,
      { model } as any
    );

    await expect(
      repo.findStorageReference({
        identityKeys: [
          'path:https://cdn.example.com/uploads/x.png',
          'flat:x.png',
          'unresolved',
          'flat:x.png',
        ],
        rawPaths: [
          'https://cdn.example.com/uploads/x.png',
          'https://cdn.example.com/uploads/x.png?v=2',
          'https://cdn.example.com/uploads/x.png',
          '',
        ],
      }),
    ).resolves.toEqual({ id: 'trashed-file', matched: true });

    expect(queryRaw).toHaveBeenCalledTimes(1);
    const [query] = queryRaw.mock.calls[0];
    const sql = querySqlText(query);
    expect(sql).toContain('UNION ALL');
    expect(sql).toContain('"path" IN');
    expect(sql).toContain('"thumbnail" IN');
    expect(sql).toContain('"storageIdentityKeys" &&');
    expect(sql).not.toContain('metadata');
    expect(querySqlValues(query)).toEqual(
      expect.arrayContaining([
        'https://cdn.example.com/uploads/x.png',
        'https://cdn.example.com/uploads/x.png?v=2',
        'path:https://cdn.example.com/uploads/x.png',
        'flat:x.png',
      ])
    );
    expect(querySqlValues(query)).not.toContain('unresolved');
    expect(model.file.findFirst).not.toHaveBeenCalled();
    expect(model.file.findMany).not.toHaveBeenCalled();
  });

  it('fails closed while any File row lacks the current identity schema marker (including nonempty legacy arrays)', async () => {
    const { model } = makeRepo();
    const queryRaw = mockRawReferenceQueries([[]], [[{ id: 'legacy-row' }]]);
    const repo = new FileRepository(
      { model, $queryRaw: queryRaw } as any,
      { model } as any
    );

    await expect(
      repo.findStorageReference({
        identityKeys: ['path:https://cdn.example.com/uploads/x.png'],
        rawPaths: ['https://cdn.example.com/uploads/x.png'],
      }),
    ).resolves.toEqual({
      id: 'legacy-row',
      matched: false,
      guard: 'stale-identity',
    });

    expect(queryRaw).toHaveBeenCalledTimes(2);
    expect(model.file.findFirst).not.toHaveBeenCalled();
  });

  it('fails closed while any File row carries the global unresolved identity key', async () => {
    const { model } = makeRepo();
    const queryRaw = mockRawReferenceQueries([[]], [[]]);
    const repo = new FileRepository(
      { model, $queryRaw: queryRaw } as any,
      { model } as any
    );
    model.file.findFirst.mockResolvedValue({ id: 'unresolved-row' });

    await expect(
      repo.findStorageReference({
        identityKeys: ['path:https://cdn.example.com/uploads/x.png', 'unresolved'],
        rawPaths: ['https://cdn.example.com/uploads/x.png'],
      }),
    ).resolves.toEqual({
      id: 'unresolved-row',
      matched: false,
      guard: 'unresolved-identity',
    });

    expect(queryRaw).toHaveBeenCalledTimes(2);
    expect(model.file.findFirst).toHaveBeenCalledWith({
      where: { storageIdentityKeys: { has: 'unresolved' } },
      select: { id: true },
    });
  });

  it('returns null without a reference query when there are no candidates', async () => {
    const { model } = makeRepo();
    model.file.findFirst.mockResolvedValue(null);
    const queryRaw = vi.fn().mockResolvedValue([]);
    const repo = new FileRepository(
      { model, $queryRaw: queryRaw } as any,
      { model } as any
    );

    await expect(
      repo.findStorageReference({ identityKeys: [], rawPaths: [] }),
    ).resolves.toBeNull();

    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(model.file.findFirst).toHaveBeenCalledWith({
      where: { storageIdentityKeys: { has: 'unresolved' } },
      select: { id: true },
    });
  });

  it('persists generated poster identities so refusal cleanup matches alias variants', async () => {
    const { repo, model } = makeRepo();
    model.file.findFirst.mockResolvedValue({
      path: 'https://cdn.example.com/org-1/clip.mp4',
      thumbnail: null,
      metadata: {
        generatedPosterUrl:
          'https://cdn.example.com/org-1/2026/01/15/./poster.jpg',
      },
    });
    model.file.update.mockResolvedValue({ id: 'file-1' });

    await repo.saveMediaInformation('org-1', {
      id: 'file-1',
      alt: '',
      thumbnail: undefined,
      thumbnailTimestamp: 0,
    } as any);

    const keys = model.file.update.mock.calls[0][0].data.storageIdentityKeys;
    expect(keys).toEqual(
      expect.arrayContaining([
        'path:https://cdn.example.com/org-1/clip.mp4',
        'path:https://cdn.example.com/org-1/2026/01/15/poster.jpg',
        'key:org-1:2026/01/15/poster.jpg',
      ])
    );
  });

  it('checks persisted identity keys plus raw path and thumbnail candidates', async () => {
    const { repo, model } = makeRepo();
    model.file.findFirst.mockResolvedValueOnce({ id: 'file-1' });

    await expect(
      repo.findStorageReference({
        identityKeys: ['path:https://app.example.com/result.png', 'unresolved', ''],
        rawPaths: [
          'https://app.example.com/result.png',
          'https://app.example.com/result.png',
          '',
        ],
      })
    ).resolves.toEqual({ id: 'file-1', matched: true });

    expect(model.file.findFirst).toHaveBeenCalledTimes(1);
    expect(model.file.findFirst).toHaveBeenNthCalledWith(1, {
      where: {
        OR: [
          {
            storageIdentityKeys: {
              hasSome: ['path:https://app.example.com/result.png'],
            },
          },
          { path: { in: ['https://app.example.com/result.png'] } },
          { thumbnail: { in: ['https://app.example.com/result.png'] } },
        ],
      },
      select: { id: true },
    });
  });

  it('fails closed while any File row still has unfilled identity keys', async () => {
    const { repo, model } = makeRepo();
    model.file.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'legacy-row' });

    await expect(
      repo.findStorageReference({
        identityKeys: ['path:https://app.example.com/result.png'],
        rawPaths: ['https://app.example.com/result.png'],
      })
    ).resolves.toEqual({
      id: 'legacy-row',
      matched: false,
      guard: 'stale-identity',
    });

    expect(model.file.findFirst).toHaveBeenNthCalledWith(2, {
      where: {
        NOT: {
          storageIdentityKeys: { has: STORAGE_IDENTITY_KEYS_SCHEMA_KEY },
        },
      },
      select: { id: true },
    });
  });
});

describe('FileRepository — save attempt identity', () => {
  it('persists saveAttemptKey on the row rather than inside metadata', async () => {
    const { repo, model } = makeRepo();
    model.file.create.mockResolvedValue({ id: 'file-1' });

    await repo.saveFile(
      'org-1',
      'asset.png',
      'https://cdn.example.com/asset.png',
      'asset.png',
      undefined,
      1000,
      { saveAttemptKey: 'attempt-1' },
    );

    const data = model.file.create.mock.calls[0][0].data;
    expect(data.saveAttemptKey).toBe('attempt-1');
    expect(data.metadata.saveAttemptKey).toBeUndefined();
  });

  it('looks up the committed row by organization and saveAttemptKey', async () => {
    const { repo, model } = makeRepo();
    model.file.findFirst.mockResolvedValue({ id: 'file-1' });

    await repo.findBySaveAttemptKey('org-1', 'attempt-1');

    expect(model.file.findFirst).toHaveBeenCalledWith({
      where: { organizationId: 'org-1', saveAttemptKey: 'attempt-1' },
      select: {
        id: true,
        name: true,
        type: true,
        originalName: true,
        path: true,
        thumbnail: true,
        alt: true,
        folderId: true,
      },
    });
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

  it('stamps a Bulk Create job id and finds job files scoped to the organization', async () => {
    const { repo, model } = makeRepo();
    model.file.create.mockResolvedValue({ id: 'bulk-file' });
    model.file.findMany.mockResolvedValue([{ id: 'bulk-file' }]);

    await repo.saveFile(
      'org-1', 'row.png', '/uploads/row.png', 'row.png', undefined, 1000,
      { source: 'design-bulk-create', jobId: 'job-1' },
    );
    expect(model.file.create.mock.calls[0][0].data.metadata).toEqual(expect.objectContaining({
      source: 'design-bulk-create',
      jobId: 'job-1',
    }));

    await expect(repo.findFilesByJobId('org-1', 'job-1')).resolves.toEqual([{ id: 'bulk-file' }]);
    expect(model.file.findMany).toHaveBeenCalledWith({
      where: {
        organizationId: 'org-1',
        deletedAt: null,
        metadata: { path: ['jobId'], equals: 'job-1' },
      },
      select: { id: true },
    });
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
  it('finds a generated artifact by its owning media job and source', async () => {
    const { repo, model } = makeRepo();
    model.file.findFirst.mockResolvedValue(null);

    await repo.findGeneratedMediaByJobId('org-1', 'job-1', 'ai-media');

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
  it('queries pending ready-notice markers through the partial-index raw query', async () => {
    const model = makeModel();
    const queryRaw = vi.fn().mockResolvedValue([]);
    const repo = new FileRepository(
      { model, $queryRaw: queryRaw } as any,
      { model } as any,
    );

    await repo.findGeneratedMediaPendingReadyNotice(25);

    expect(queryRaw).toHaveBeenCalledTimes(1);
    const [strings, ...values] = queryRaw.mock.calls[0] as [TemplateStringsArray, ...unknown[]];
    const sql = strings.join('?');
    expect(sql).toContain('FROM "File"');
    expect(sql).toContain(`"deletedAt" IS NULL`);
    expect(sql).toContain(`"metadata" -> 'readyNoticePending' = 'true'::jsonb`);
    expect(sql).toContain(`"metadata" ->> 'readyNoticePending' LIKE 'claimed:%'`);
    expect(sql).toContain('ORDER BY "createdAt" ASC');
    expect(values).toEqual([25]);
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

describe('mimeFromStoredFile', () => {
  it('prefers the saved MIME metadata', () => {
    expect(
      mimeFromStoredFile({
        name: 'a1b2.bin',
        metadata: { mimeType: 'text/markdown' },
      }),
    ).toBe('text/markdown');
  });

  it('recovers document MIMEs from the stored filename when metadata is generic', () => {
    expect(
      mimeFromStoredFile({
        name: 'a1b2.csv',
        metadata: { mimeType: 'application/octet-stream' },
      }),
    ).toBe('text/csv');
    expect(mimeFromStoredFile({ name: 'a1b2.tsv' })).toBe(
      'text/tab-separated-values',
    );
  });

  it('ignores category values and unknown extensions', () => {
    expect(
      mimeFromStoredFile({ name: 'a1b2', metadata: { mimeType: 'document' } }),
    ).toBeUndefined();
  });

  it('drops a client-settable name that maps to a type outside the stored allowlist', () => {
    // `File.name` is client-set through bulk-save; an SVG hint must never reach
    // R2/MediaLocker, which store it inline and do not re-check the allowlist.
    expect(
      mimeFromStoredFile({ name: 'x.svg', metadata: { mimeType: 'image/svg+xml' } }),
    ).toBeUndefined();
  });

  it('falls back to an allowlisted extension when the saved MIME is unsafe', () => {
    expect(
      mimeFromStoredFile({ name: 'a1b2.md', metadata: { mimeType: 'image/svg+xml' } }),
    ).toBe('text/markdown');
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

    // Storage usage sums non-deleted library rows, internal or not, so the
    // transient input still counts against quota while it exists.
    model.file.aggregate.mockResolvedValue({ _sum: { fileSize: 4 } });
    await expect(repo.getStorageBytes('org-1')).resolves.toBe(4);
    expect(model.file.aggregate).toHaveBeenCalledWith({
      _sum: { fileSize: true },
      where: { organizationId: 'org-1', deletedAt: null, queueArtifactExpiresAt: null },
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

  it('refreshes generated-poster identities atomically when metadata adds or changes them', async () => {
    const { repo, model } = makeRepo();
    model.file.findFirst.mockResolvedValue({
      path: 'https://cdn.example.com/org-1/clip.mp4',
      thumbnail: 'https://cdn.example.com/org-1/thumb.jpg',
    });
    model.file.updateMany.mockResolvedValue({ count: 1 });

    await repo.updateFileMetadata('org-1', 'file-1', {
      generatedPosterUrl: 'https://cdn.example.com/org-1/./2026/01/15/poster.jpg',
    });

    const data = model.file.updateMany.mock.calls[0][0].data;
    expect(data.metadata).toEqual({
      generatedPosterUrl: 'https://cdn.example.com/org-1/./2026/01/15/poster.jpg',
    });
    expect(data.storageIdentityKeys).toEqual(
      expect.arrayContaining([
        'storage-identity:v5',
        'path:https://cdn.example.com/org-1/2026/01/15/poster.jpg',
        'key:org-1:2026/01/15/poster.jpg',
        'path:https://cdn.example.com/org-1/clip.mp4',
        'path:https://cdn.example.com/org-1/thumb.jpg',
      ])
    );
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

describe('FileRepository — getFiles highlight pin', () => {
  it('pins a highlighted file that the folder page would not include', async () => {
    const { repo, model } = makeRepo();
    model.file.count.mockResolvedValue(30);
    model.file.findMany
      .mockResolvedValueOnce([{ id: 'other-file' }])
      .mockResolvedValueOnce([{ id: 'target-file' }]);

    const result = await repo.getFiles(
      'org-1', 1, undefined, 'folder-1', undefined, undefined, undefined, undefined, 24, undefined, 'target-file'
    );

    expect(result.results[0]).toEqual({ id: 'target-file' });
    expect(model.file.findMany).toHaveBeenCalledTimes(2);
    // The pin reuses the listing's own scope: same org, not deleted, same folder.
    expect(model.file.findMany.mock.calls[1][0]).toEqual(
      expect.objectContaining({
        where: expect.objectContaining({
          id: 'target-file',
          organizationId: 'org-1',
          folderId: 'folder-1',
          deletedAt: null,
        }),
        take: 1,
      })
    );
  });

  it('does not re-query when the highlighted file is already on the page', async () => {
    const { repo, model } = makeRepo();
    model.file.count.mockResolvedValue(1);
    model.file.findMany.mockResolvedValueOnce([{ id: 'target-file' }]);

    const result = await repo.getFiles(
      'org-1', 1, undefined, 'null', undefined, undefined, undefined, undefined, 24, undefined, 'target-file'
    );

    expect(result.results).toEqual([{ id: 'target-file' }]);
    expect(model.file.findMany).toHaveBeenCalledTimes(1);
  });

  it('does not pin on later pages', async () => {
    const { repo, model } = makeRepo();
    model.file.count.mockResolvedValue(60);
    model.file.findMany.mockResolvedValueOnce([{ id: 'other-file' }]);

    const result = await repo.getFiles(
      'org-1', 2, undefined, 'folder-1', undefined, undefined, undefined, undefined, 24, undefined, 'target-file'
    );

    expect(result.results).toEqual([{ id: 'other-file' }]);
    expect(model.file.findMany).toHaveBeenCalledTimes(1);
  });

  it('does not leak a highlighted file from another folder or organization', async () => {
    const { repo, model } = makeRepo();
    model.file.count.mockResolvedValue(1);
    model.file.findMany
      .mockResolvedValueOnce([{ id: 'other-file' }])
      .mockResolvedValueOnce([]);

    const result = await repo.getFiles(
      'org-1', 1, undefined, 'folder-1', undefined, undefined, undefined, undefined, 24, undefined, 'foreign-file'
    );

    expect(result.results).toEqual([{ id: 'other-file' }]);
  });
});

describe('FileRepository — referenced storage paths', () => {
  it('uses the global canonical guard across orgs, path variants, and identity keys', async () => {
    const { model } = makeRepo();
    const queryRaw = mockRawReferenceQueries([
      [{ id: 'file-other-org' }],
      [],
    ]);
    const repo = new FileRepository(
      { model, $queryRaw: queryRaw } as any,
      { model } as any
    );
    model.file.findFirst.mockResolvedValue(null);
    const canonical =
      'https://app.example.com/uploads/org-1/2026/01/15/image.png';
    const aliased =
      'https://app.example.com/uploads/org-1/./2026/01/15/image.png?x=1';
    const poster = 'https://cdn.example.com/shared/poster.jpg';

    const referenceScan = await repo.findReferencedStoragePaths(
      'org-1',
      'file-1',
      [aliased, poster, aliased]
    );

    expect(referenceScan).toEqual({
      referencedPaths: new Set([aliased]),
      guard: null,
    });
    expect(model.file.findMany).not.toHaveBeenCalled();
    expect(queryRaw).toHaveBeenCalledTimes(3);
    expect(model.file.findFirst).toHaveBeenCalledTimes(1);
    expect(model.file.findFirst).toHaveBeenCalledWith({
      where: {
        id: { not: 'file-1' },
        storageIdentityKeys: { has: 'unresolved' },
        OR: [{ organizationId: 'org-1' }],
      },
      select: { id: true },
    });
    const mainQueries = queryRaw.mock.calls.filter(([query]) =>
      querySqlText(query).includes('UNION ALL')
    );
    expect(mainQueries).toHaveLength(2);
    for (const [query] of mainQueries) {
      const sql = querySqlText(query);
      expect(sql).toContain('"path" IN');
      expect(sql).toContain('"thumbnail" IN');
      expect(sql).toContain('"storageIdentityKeys" &&');
      expect(sql).not.toContain('metadata');
      expect(sql).not.toContain('generatedPosterUrl');
      expect(querySqlValues(query)).toContain('file-1');
    }
    expect(querySqlValues(mainQueries[0][0])).toEqual(
      expect.arrayContaining([
        aliased,
        canonical,
        `path:${canonical}`,
        'flat:url:https://app.example.com|image.png',
        'key:org-1:2026/01/15/image.png',
      ])
    );
    expect(querySqlValues(mainQueries[1][0])).toEqual(
      expect.arrayContaining([
        poster,
        `path:${poster}`,
      ])
    );
  });

  it('reports a stale-identity guard instead of treating unbackfilled legacy rows as confirmed references', async () => {
    const { model } = makeRepo();
    const queryRaw = mockRawReferenceQueries(
      [[], []],
      [[{ id: 'legacy-row' }], [{ id: 'legacy-row' }]]
    );
    const repo = new FileRepository(
      { model, $queryRaw: queryRaw } as any,
      { model } as any
    );

    const referenceScan = await repo.findReferencedStoragePaths(
      'org-1',
      'file-1',
      ['/uploads/org/a.png', '/uploads/org/b.png']
    );

    expect(referenceScan).toEqual({
      referencedPaths: new Set(),
      guard: { fileId: 'legacy-row', reason: 'stale-identity' },
    });
    expect(queryRaw).toHaveBeenCalledTimes(4);
    expect(model.file.findFirst).not.toHaveBeenCalled();
  });

  it('reports an unresolved-identity guard instead of treating unresolved rows as confirmed references', async () => {
    const { repo, model } = makeRepo();
    model.file.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'unresolved-row' });

    const referenceScan = await repo.findReferencedStoragePaths(
      'org-1',
      'file-1',
      ['/uploads/org/a.png']
    );

    expect(referenceScan).toEqual({
      referencedPaths: new Set(),
      guard: { fileId: 'unresolved-row', reason: 'unresolved-identity' },
    });
  });

  it('excludes the row being deleted from both the legacy check and reference lookup', async () => {
    const { repo, model } = makeRepo();
    model.file.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);

    const referenceScan = await repo.findReferencedStoragePaths(
      'org-1',
      'file-1',
      ['/uploads/org/a.png']
    );

    expect(referenceScan).toEqual({
      referencedPaths: new Set(),
      guard: null,
    });
    expect(model.file.findFirst).toHaveBeenNthCalledWith(1, {
      where: {
        id: { not: 'file-1' },
        OR: expect.any(Array),
      },
      select: { id: true },
    });
    expect(model.file.findFirst).toHaveBeenNthCalledWith(2, {
      where: {
        NOT: {
          storageIdentityKeys: { has: STORAGE_IDENTITY_KEYS_SCHEMA_KEY },
        },
        id: { not: 'file-1' },
        OR: [{ organizationId: 'org-1' }],
      },
      select: { id: true },
    });
    expect(model.file.findFirst).toHaveBeenNthCalledWith(3, {
      where: {
        id: { not: 'file-1' },
        storageIdentityKeys: { has: 'unresolved' },
        OR: [{ organizationId: 'org-1' }],
      },
      select: { id: true },
    });
  });

  it('scopes guard lookups to the organization and same-bucket provider configs', async () => {
    const { model } = makeRepo();
    const queryRaw = vi.fn().mockResolvedValue([]);
    const storageRepository = {
      findIdsSharingBucketScope: vi
        .fn()
        .mockResolvedValue(['cfg-other-org', 'cfg-this-org']),
    };
    const repo = new FileRepository(
      { model, $queryRaw: queryRaw } as any,
      { model } as any,
      undefined as any,
      storageRepository as any
    );
    model.file.findFirst.mockResolvedValueOnce(null);

    await repo.findStorageReference({
      identityKeys: ['path:https://acct.r2.cloudflarestorage.com/bucket-a/a.png'],
      rawPaths: ['https://acct.r2.cloudflarestorage.com/bucket-a/a.png'],
      organizationId: 'org-1',
      storageProviderId: 'cfg-this-org',
      storageConfig: {
        type: 'S3',
        bucket: 'bucket-a',
        endpoint: 'https://acct.r2.cloudflarestorage.com',
      },
    });

    expect(storageRepository.findIdsSharingBucketScope).toHaveBeenCalledWith({
      type: 'S3',
      bucket: 'bucket-a',
      endpoint: 'https://acct.r2.cloudflarestorage.com',
    });
    // One indexed confirmed-match query (global), then the scoped stale guard.
    expect(queryRaw).toHaveBeenCalledTimes(2);
    expect(model.file.findFirst).toHaveBeenCalledTimes(1);
    expect(model.file.findFirst).toHaveBeenCalledWith({
      where: {
        storageIdentityKeys: { has: 'unresolved' },
        OR: [
          { organizationId: 'org-1' },
          {
            storageProviderId: {
              in: expect.arrayContaining(['cfg-this-org', 'cfg-other-org']),
            },
          },
        ],
      },
      select: { id: true },
    });
  });

  it('keeps confirmed matches global while scoping only the conservative guards', async () => {
    const { model } = makeRepo();
    const queryRaw = mockRawReferenceQueries([[{ id: 'foreign-confirmed-row' }]]);
    const repo = new FileRepository(
      { model, $queryRaw: queryRaw } as any,
      { model } as any
    );

    await expect(
      repo.findStorageReference({
        identityKeys: ['path:https://cdn.example.com/shared/a.png'],
        rawPaths: ['https://cdn.example.com/shared/a.png'],
        organizationId: 'org-1',
      })
    ).resolves.toEqual({ id: 'foreign-confirmed-row', matched: true });

    // The confirmed match is found before any guard runs, and its query is not
    // scoped to the candidate's organization or provider.
    expect(queryRaw).toHaveBeenCalledTimes(1);
    const sql = querySqlText(queryRaw.mock.calls[0][0]);
    expect(sql).toContain('"path" IN');
    expect(sql).toContain('"thumbnail" IN');
    expect(sql).toContain('"storageIdentityKeys" &&');
    expect(sql).not.toContain('"organizationId"');
    expect(sql).not.toContain('"storageProviderId"');
    expect(model.file.findFirst).not.toHaveBeenCalled();
  });

  it('returns an empty set without querying when there are no candidate paths', async () => {
    const { repo, model } = makeRepo();

    await expect(repo.findReferencedStoragePaths('org-1', 'file-1', [])).resolves.toEqual({
      referencedPaths: new Set(),
      guard: null,
    });
    expect(model.file.findFirst).not.toHaveBeenCalled();
  });
});

describe('FileRepository — storage identity metadata fail-closed (KAN-2486)', () => {
  it('persists the unresolved guard without the v5 marker when config metadata lookup rejects', async () => {
    const model = makeModel();
    const storageRepository = {
      findByOrg: vi.fn().mockRejectedValue(new Error('metadata unavailable')),
    };
    const repo = new FileRepository(
      { model } as any,
      { model } as any,
      undefined,
      storageRepository as any,
    );
    model.file.create.mockResolvedValue({ id: 'file-1' });

    await repo.saveFile(
      'org-1',
      'file.png',
      'https://acct.r2.cloudflarestorage.com/bucket-a/dir/file.png',
      'file.png',
      undefined,
      100,
      undefined,
      'Q',
    );

    const keys = model.file.create.mock.calls[0][0].data.storageIdentityKeys;
    expect(keys).toEqual(['unresolved']);
    expect(keys).not.toContain(STORAGE_IDENTITY_KEYS_SCHEMA_KEY);
  });

  it('persists the unresolved guard when the owning config is missing from metadata', async () => {
    const model = makeModel();
    const storageRepository = {
      findByOrg: vi.fn().mockResolvedValue([]),
    };
    const repo = new FileRepository(
      { model } as any,
      { model } as any,
      undefined,
      storageRepository as any,
    );
    model.file.create.mockResolvedValue({ id: 'file-1' });

    await repo.saveGeneratedMedia('org-1', {
      name: 'poster.png',
      path: 'https://acct.r2.cloudflarestorage.com/bucket-a/dir/poster.png',
      type: 'image',
      storageProviderId: 'Q',
    });

    expect(model.file.create.mock.calls[0][0].data.storageIdentityKeys).toEqual([
      'unresolved',
    ]);
  });
});


describe('FileRepository — media queue lifecycle', () => {
  it('counts expired queue artifacts toward the operational cap until they are deleted', async () => {
    const { repo, model } = makeRepo();
    model.file.aggregate.mockResolvedValue({ _sum: { fileSize: 12 } });

    await expect(repo.getMediaQueueArtifactBytes('org-1')).resolves.toBe(12);
    expect(model.file.aggregate).toHaveBeenCalledWith({
      _sum: { fileSize: true },
      where: {
        organizationId: 'org-1',
        deletedAt: null,
        queueArtifactExpiresAt: { not: null },
      },
    });
  });

  it('counts all expired rows when reporting purge backlog', async () => {
    const { repo, model } = makeRepo();
    const now = new Date('2026-12-22T00:00:00Z');
    model.file.count.mockResolvedValue(7);

    await expect(repo.countExpiredMediaQueueArtifacts(now)).resolves.toBe(7);
    expect(model.file.count).toHaveBeenCalledWith({
      where: {
        deletedAt: null,
        queueArtifactExpiresAt: { not: null, lte: now },
        metadata: { path: ['internal'], equals: 'media-job-artifact' },
      },
    });
  });

  it('claims only rows that are still expired queue artifacts', async () => {
    const { repo, model } = makeRepo();
    model.file.updateMany.mockResolvedValue({ count: 1 });
    const cutoff = new Date('2026-12-22T00:00:00Z');

    await expect(repo.claimExpiredMediaQueueArtifact('org-1', 'queue-1', cutoff)).resolves.toBe(true);
    expect(model.file.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'queue-1', organizationId: 'org-1', deletedAt: null,
        queueArtifactExpiresAt: { not: null, lte: cutoff },
        metadata: { path: ['internal'], equals: 'media-job-artifact' },
        purgeClaimedAt: null,
      },
      data: { purgeClaimedAt: expect.any(Date) },
    });
    expect(model.file.findFirst).not.toHaveBeenCalled();
  });
});
