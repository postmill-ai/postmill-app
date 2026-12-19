import { describe, it, expect, vi, beforeEach } from 'vitest';
import { StorageProviderType } from '@prisma/client';
import { StorageRepository } from './storage.repository';
import { StorageService } from './storage.service';

/**
 * KAN-1244 regression: a file uploaded into a descendant folder that inherits
 * its mount root's provider must be counted by the migration preview, paged by
 * migration, and moved before the final `done` response. This drives the real
 * StorageRepository selection predicate and StorageService migration loop over
 * an in-memory folder/file store rather than a mocked repository.
 */

interface FolderRow {
  id: string;
  organizationId: string;
  name: string;
  parentId: string | null;
  storageProviderId: string | null;
}

interface FileRow {
  id: string;
  organizationId: string;
  folderId: string | null;
  name: string;
  path: string;
  type: string;
  fileSize: number;
  metadata: unknown;
  thumbnail: string | null;
  deletedAt: Date | null;
  storageProviderId: string | null;
}

const sourceConfig = {
  id: 'src',
  organizationId: 'org-1',
  type: StorageProviderType.S3,
  version: 'v1',
  name: 'Source S3',
  credentials: 'enc:{}',
  region: 'us-east-1',
  bucket: 'src-bucket',
  endpoint: null,
  publicUrl: null,
  mounted: true,
  quotaBytes: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
};

const targetConfig = {
  ...sourceConfig,
  id: 'tgt',
  name: 'Target S3',
  bucket: 'tgt-bucket',
};

function makeInMemoryPrisma() {
  const configs = new Map<string, typeof sourceConfig>([
    [sourceConfig.id, sourceConfig],
    [targetConfig.id, targetConfig],
  ]);
  const folders = new Map<string, FolderRow>([
    [
      'root',
      {
        id: 'root',
        organizationId: 'org-1',
        name: 'Source S3',
        parentId: null,
        storageProviderId: 'src',
      },
    ],
    [
      'child',
      {
        id: 'child',
        organizationId: 'org-1',
        name: 'Nested',
        parentId: 'root',
        storageProviderId: null,
      },
    ],
  ]);
  const files: FileRow[] = [
    {
      id: 'a-nested',
      organizationId: 'org-1',
      folderId: 'child',
      name: 'nested.png',
      path: 'src/nested.png',
      type: 'image',
      fileSize: 10,
      metadata: { mimeType: 'image/png' },
      thumbnail: null,
      deletedAt: null,
      storageProviderId: 'src',
    },
    {
      id: 'b-root',
      organizationId: 'org-1',
      folderId: 'root',
      name: 'root.png',
      path: 'src/root.png',
      type: 'image',
      fileSize: 10,
      metadata: { mimeType: 'image/png' },
      thumbnail: null,
      deletedAt: null,
      storageProviderId: 'src',
    },
  ];
  let folderSequence = 0;

  const matchesFileWhere = (row: FileRow, where: any): boolean => {
    if (!where) return true;
    if (where.organizationId !== undefined && row.organizationId !== where.organizationId) {
      return false;
    }
    if (where.deletedAt === null && row.deletedAt !== null) return false;
    if (where.deletedAt !== null && where.deletedAt !== undefined && row.deletedAt === null) {
      return false;
    }
    if (typeof where.storageProviderId === 'string') {
      if (row.storageProviderId !== where.storageProviderId) return false;
    } else if (where.storageProviderId && typeof where.storageProviderId === 'object') {
      if ('in' in where.storageProviderId) {
        if (!(where.storageProviderId.in as Array<string | null>).includes(row.storageProviderId)) {
          return false;
        }
      }
    }
    if (where.id && typeof where.id === 'object' && 'gt' in where.id) {
      if (!(row.id > where.id.gt)) return false;
    } else if (typeof where.id === 'string' && row.id !== where.id) {
      return false;
    }
    if (where.folder && typeof where.folder === 'object') {
      const folder = row.folderId ? folders.get(row.folderId) : undefined;
      if ('storageProviderId' in where.folder) {
        if ((folder?.storageProviderId ?? null) !== where.folder.storageProviderId) {
          return false;
        }
      }
    }
    if (Array.isArray(where.OR)) {
      if (!where.OR.some((branch: any) => matchesFileWhere(row, branch))) return false;
    }
    return true;
  };

  const matchesFolderWhere = (row: FolderRow, where: any): boolean => {
    if (!where) return true;
    if (where.organizationId !== undefined && row.organizationId !== where.organizationId) {
      return false;
    }
    if (where.id !== undefined && row.id !== where.id) return false;
    if (where.storageProviderId !== undefined && row.storageProviderId !== where.storageProviderId) {
      return false;
    }
    return true;
  };

  const model = {
    storageProviderConfig: {
      findUnique: vi.fn(async ({ where }: any) => {
        const config = configs.get(where.id);
        if (!config || config.organizationId !== where.organizationId) return null;
        return config;
      }),
      findMany: vi.fn(async ({ where }: any) =>
        [...configs.values()].filter(
          (config) => !where || config.organizationId === where.organizationId
        )
      ),
    },
    fileFolder: {
      findFirst: vi.fn(async ({ where }: any) => {
        for (const folder of folders.values()) {
          if (matchesFolderWhere(folder, where)) return { ...folder };
        }
        return null;
      }),
      create: vi.fn(async ({ data }: any) => {
        const id = `created-folder-${++folderSequence}`;
        const folder: FolderRow = {
          id,
          organizationId: data.organizationId,
          name: data.name,
          parentId: null,
          storageProviderId: data.storageProviderId ?? null,
        };
        folders.set(id, folder);
        return { ...folder };
      }),
    },
    file: {
      count: vi.fn(async ({ where }: any) =>
        files.filter((file) => matchesFileWhere(file, where)).length
      ),
      aggregate: vi.fn(async ({ where }: any) => ({
        _sum: {
          fileSize: files
            .filter((file) => matchesFileWhere(file, where))
            .reduce((total, file) => total + file.fileSize, 0),
        },
      })),
      findMany: vi.fn(async ({ where, take }: any) =>
        files
          .filter((file) => matchesFileWhere(file, where))
          .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
          .slice(0, take)
          .map((file) => ({ ...file }))
      ),
      findFirst: vi.fn(async ({ where }: any) => {
        const file = files.find((row) => matchesFileWhere(row, where));
        return file ? { ...file } : null;
      }),
      update: vi.fn(async ({ where, data }: any) => {
        const file = files.find((row) => matchesFileWhere(row, where));
        if (!file) throw new Error('File not found');
        Object.assign(file, data);
        return { ...file };
      }),
    },
  };

  return { model, folders, files };
}

function makeAdapters() {
  const sourceAdapter = {
    type: StorageProviderType.S3,
    readFile: vi.fn(async (path: string) => Buffer.from(path)),
    writeBuffer: vi.fn(),
    removeFile: vi.fn(async () => undefined),
    getUsageBytes: vi.fn(async () => 0),
  };
  const targetAdapter = {
    type: StorageProviderType.S3,
    readFile: vi.fn(async (path: string) => Buffer.from(path.replace('tgt/', 'src/'))),
    writeBuffer: vi.fn(async () => 'tgt/migrated'),
    removeFile: vi.fn(async () => undefined),
    getUsageBytes: vi.fn(async () => 0),
  };
  targetAdapter.writeBuffer
    .mockResolvedValueOnce('tgt/nested.png')
    .mockResolvedValueOnce('tgt/root.png');
  return { sourceAdapter, targetAdapter };
}

function makeService(prisma: ReturnType<typeof makeInMemoryPrisma>) {
  const storageRepository = new StorageRepository(
    { model: prisma.model } as any,
    { model: prisma.model } as any,
    { model: prisma.model } as any,
    { model: prisma.model } as any
  );
  const { sourceAdapter, targetAdapter } = makeAdapters();
  const resolution = {
    resolveStorage: vi.fn((_providerId: string, ctx: any) =>
      ctx?.extras?.bucket === 'src-bucket' ? sourceAdapter : targetAdapter
    ),
    listManifests: vi.fn().mockReturnValue([]),
    latestActiveVersion: vi.fn().mockReturnValue('v1'),
    resolveWriteVersion: vi.fn((_domain: string, _id: string, version?: string) => version ?? 'v1'),
  };
  const fileRepository = {
    getStorageBytes: vi.fn().mockResolvedValue(0),
    findReferencedStoragePaths: vi.fn(
      async (_orgId: string, excludeFileId: string, paths: string[]) => {
        const referencedPaths = new Set<string>();
        for (const path of paths) {
          const match = prisma.files.find(
            (row) =>
              row.id !== excludeFileId &&
              (row.path === path || row.thumbnail === path)
          );
          if (match) referencedPaths.add(path);
        }
        return { referencedPaths, guard: null };
      }
    ),
  };
  const service = new StorageService(
    storageRepository,
    { create: vi.fn() } as any,
    {
      encrypt: (value: string) => `enc:${value}`,
      decrypt: (value: string) => value.replace(/^enc:/, ''),
    } as any,
    resolution as any,
    {
      getSubscriptionByOrganizationId: vi.fn().mockResolvedValue({
        subscriptionTier: 'STARTER',
        extraStorageGb: 0,
      }),
    } as any,
    fileRepository as any,
    { clearStorageBindings: vi.fn().mockResolvedValue({ count: 0 }) } as any
  );
  return {
    service,
    storageRepository,
    storageService: service,
    fileRepository,
    sourceAdapter,
    targetAdapter,
    resolution,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('Storage migration — descendant folders (KAN-1244)', () => {
  it('previews and migrates files in a descendant folder that inherits its mount root', async () => {
    const prisma = makeInMemoryPrisma();
    const { service, storageRepository, sourceAdapter, targetAdapter } = makeService(prisma);

    // Runtime folder routing inherits the mount-root provider for the child
    // folder, even though the child itself has no storageProviderId.
    await expect(
      service.resolveStorageConfigIdForFolder('child', 'org-1')
    ).resolves.toBe('src');

    const preview = await service.getMigrationPreview('src', 'org-1');
    expect(preview).toEqual({ count: 2, totalBytes: 20 });

    // Drain one file per page: the descendant-folder row comes first and must
    // keep the migration open until the root row has also been handled.
    const first = await service.migrate('src', 'tgt', 'org-1', undefined, 1);
    expect(first).toMatchObject({ migrated: 1, failed: 0, done: false, nextCursor: 'a-nested' });

    const second = await service.migrate('src', 'tgt', 'org-1', first.nextCursor, 1);
    expect(second).toMatchObject({ migrated: 1, failed: 0, done: false, nextCursor: 'b-root' });

    const last = await service.migrate('src', 'tgt', 'org-1', second.nextCursor, 1);
    expect(last).toMatchObject({ migrated: 0, failed: 0, done: true });

    // Both rows now point at the target backend and its mount folder; the
    // source copies were removed and the target adapter wrote both objects.
    expect(sourceAdapter.readFile).toHaveBeenCalledWith('src/nested.png');
    expect(sourceAdapter.readFile).toHaveBeenCalledWith('src/root.png');
    expect(targetAdapter.writeBuffer).toHaveBeenCalledTimes(2);
    expect(sourceAdapter.removeFile).toHaveBeenCalledWith('src/nested.png');
    expect(sourceAdapter.removeFile).toHaveBeenCalledWith('src/root.png');

    const targetFolder = [...prisma.folders.values()].find(
      (folder) => folder.storageProviderId === 'tgt'
    );
    expect(targetFolder).toBeTruthy();
    for (const file of prisma.files) {
      expect(file.storageProviderId).toBe('tgt');
      expect(file.folderId).toBe(targetFolder!.id);
    }
    expect(prisma.files.find((file) => file.id === 'a-nested')?.path).toBe('tgt/nested.png');
    expect(prisma.files.find((file) => file.id === 'b-root')?.path).toBe('tgt/root.png');

    await expect(storageRepository.countSourceMedia('org-1', sourceConfig)).resolves.toEqual({
      count: 0,
      totalBytes: BigInt(0),
    });
  });
});
