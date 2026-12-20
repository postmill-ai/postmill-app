import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Logger } from '@nestjs/common';
import { Organization, StorageProviderType, User } from '@prisma/client';
import { FilesController } from './files.controller';
import { FileService } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.service';
import { FileRepository } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.repository';
import {
  generatedPosterUrlFromMetadata,
  storedFileStorageIdentityKeys,
} from '@postmill-ai/nestjs-libraries/database/prisma/file/storage-object-path';
import { LocalStorage } from '../../../../../libraries/providers/local/src/v1/storage.adapter';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

const org: Organization = { id: 'org-1' } as any;
const user: User = { id: 'user-1' } as any;

function makePrismaModel(overrides: Record<string, any> = {}) {
  return {
    file: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn().mockResolvedValue([]),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      delete: vi.fn(),
      update: vi.fn(),
      create: vi.fn(),
      ...overrides,
    },
    fileFolder: {
      findUnique: vi.fn(),
      ...overrides.fileFolder,
    },
  };
}

function makeRepo(modelOverrides: Record<string, any> = {}) {
  const model = makePrismaModel(modelOverrides);
  const fileRepo = new FileRepository(
    { model } as any,
    { model } as any,
  );
  return { fileRepo, model };
}

function makeStorageService(adapter: any) {
  return {
    isOrgStoragePath: vi.fn().mockResolvedValue(true),
    resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
    resolveAdapterForFolderWithConfigId: vi.fn().mockResolvedValue({ adapter, configId: null }),
    resolveAdapterForFile: vi.fn().mockResolvedValue({ adapter, configId: null }),
  };
}

function attachFileLocator(storageService: any) {
  if (!storageService.resolveAdapterForPathWithConfigId) {
    storageService.resolveAdapterForPathWithConfigId = vi.fn(
      async (filePath: string, orgId: string) => {
        const prefixes = storageService.getOrgStoragePublicPrefixes
          ? await storageService.getOrgStoragePublicPrefixes(orgId)
          : [];
        if (
          prefixes.length &&
          !prefixes.some((prefix: string) => filePath.startsWith(prefix))
        ) {
          return null;
        }
        const adapter = await storageService.resolveAdapterForFolder(
          undefined,
          orgId,
        );
        return adapter ? { adapter, configId: null } : null;
      },
    );
  }
  if (!storageService.resolveAdapterForFolderWithConfigId) {
    storageService.resolveAdapterForFolderWithConfigId = vi.fn(
      async (folderId: string | null | undefined, orgId: string) => ({
        adapter: await storageService.resolveAdapterForFolder(folderId, orgId),
        configId: null,
      }),
    );
  }
  if (!storageService.withHostedStorageQuota) {
    storageService.withHostedStorageQuota = vi.fn(
      async (_orgId: string, _bytes: number, write: (tx?: any) => Promise<any>) =>
        write(),
    );
  }
  if (!storageService.resolveStorageConfigIdForFolder) {
    storageService.resolveStorageConfigIdForFolder = vi
      .fn()
      .mockResolvedValue(null);
  }
  return storageService;
}

function makeController(fileRepo: FileRepository, storageService: any) {
  attachFileLocator(storageService);
  const fileService = new FileService(fileRepo, storageService);
  return new FilesController(
    fileService,
    storageService as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  );
}

/** Minimal in-memory evaluation of FileRepository storage-reference filters. */
function matchesStorageReferenceWhere(where: any, row: any): boolean {
  const rowKeys = () =>
    row.storageIdentityKeys ??
    storedFileStorageIdentityKeys(
      row.organizationId ?? 'org-1',
      row.path,
      row.thumbnail,
      generatedPosterUrlFromMetadata(row.metadata),
    );
  if (where?.storageIdentityKeys?.isEmpty) {
    const keys = rowKeys();
    return Array.isArray(keys) && keys.length === 0;
  }
  if (where?.NOT?.storageIdentityKeys?.has) {
    const keys = rowKeys();
    return !Array.isArray(keys) || !keys.includes(where.NOT.storageIdentityKeys.has);
  }
  if (where?.storageIdentityKeys?.has) {
    const keys = rowKeys();
    return Array.isArray(keys) && keys.includes(where.storageIdentityKeys.has);
  }
  return (where?.OR || []).some((clause: any) => {
    if (clause.storageIdentityKeys?.hasSome) {
      const keys = row.storageIdentityKeys ??
        storedFileStorageIdentityKeys(
          row.organizationId ?? 'org-1',
          row.path,
          row.thumbnail,
          generatedPosterUrlFromMetadata(row.metadata),
        );
      return clause.storageIdentityKeys.hasSome.some((key: string) =>
        Array.isArray(keys) && keys.includes(key)
      );
    }
    if (clause.path?.in) return clause.path.in.includes(row.path);
    if (clause.path?.startsWith) {
      return typeof row.path === 'string' && row.path.startsWith(clause.path.startsWith);
    }
    if (clause.thumbnail?.in) {
      return !!row.thumbnail && clause.thumbnail.in.includes(row.thumbnail);
    }
    if (clause.thumbnail?.startsWith) {
      return (
        typeof row.thumbnail === 'string' &&
        row.thumbnail.startsWith(clause.thumbnail.startsWith)
      );
    }
    if (clause.metadata?.path?.[0] === 'generatedPosterUrl') {
      if (typeof clause.metadata.equals === 'string') {
        return row.metadata?.generatedPosterUrl === clause.metadata.equals;
      }
      if (typeof clause.metadata.string_starts_with === 'string') {
        return (
          typeof row.metadata?.generatedPosterUrl === 'string' &&
          row.metadata.generatedPosterUrl.startsWith(clause.metadata.string_starts_with)
        );
      }
    }
    return false;
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('FilesController — storage cleanup on permanent delete', () => {
  it('removes a local-disk object on DELETE /:id', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'postmill-cleanup-'));
    const filePath = path.join(tmpDir, 'local.png');
    await fs.writeFile(filePath, 'local bytes');

    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'file-1',
      organizationId: 'org-1',
      folderId: null,
      path: filePath,
    });
    model.file.delete.mockResolvedValue({ id: 'file-1' });

    const localAdapter = {
      type: StorageProviderType.LOCAL,
      removeFile: vi.fn(async (p: string) => {
        await fs.unlink(p);
      }),
    };
    const storageService = makeStorageService(localAdapter);
    const ctrl = makeController(fileRepo, storageService);

    const result = await ctrl.deleteFile(org, 'file-1');

    expect(result).toEqual({ success: true });
    expect(localAdapter.removeFile).toHaveBeenCalledWith(filePath);
    await expect(fs.access(filePath)).rejects.toThrow();

    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('removes an S3-family object on DELETE /:id', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'file-2',
      organizationId: 'org-1',
      folderId: 'folder-s3',
      path: 'https://bucket.s3.us-east-1.amazonaws.com/key.png',
    });
    model.file.delete.mockResolvedValue({ id: 'file-2' });

    const s3Adapter = {
      type: StorageProviderType.S3,
      removeFile: vi.fn().mockResolvedValue(undefined),
    };
    const storageService = makeStorageService(s3Adapter);
    const ctrl = makeController(fileRepo, storageService);

    const result = await ctrl.deleteFile(org, 'file-2');

    expect(result).toEqual({ success: true });
    expect(storageService.resolveAdapterForFile).toHaveBeenCalledWith(
      expect.objectContaining({ folderId: 'folder-s3' }),
      'org-1',
    );
    expect(s3Adapter.removeFile).toHaveBeenCalledWith(
      'https://bucket.s3.us-east-1.amazonaws.com/key.png',
    );
  });

  it('keeps the storage object on soft-delete and restore', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockResolvedValue({
      id: 'file-3',
      organizationId: 'org-1',
      folderId: null,
      path: 'https://app.example.com/uploads/kept.png',
    });
    model.file.update.mockResolvedValue({ id: 'file-3' });

    const adapter = {
      type: StorageProviderType.LOCAL,
      removeFile: vi.fn().mockResolvedValue(undefined),
    };
    const storageService = makeStorageService(adapter);
    const ctrl = makeController(fileRepo, storageService);

    await expect(ctrl.softDelete(org, 'file-3')).resolves.toEqual({ success: true });
    await expect(ctrl.restore(org, 'file-3')).resolves.toEqual({ success: true });

    expect(adapter.removeFile).not.toHaveBeenCalled();
    expect(model.file.update).toHaveBeenCalledTimes(2);
    expect(model.file.update).toHaveBeenNthCalledWith(1, {
      where: { id: 'file-3', organizationId: 'org-1' },
      data: { deletedAt: expect.any(Date) },
    });
    expect(model.file.update).toHaveBeenNthCalledWith(2, {
      where: { id: 'file-3', organizationId: 'org-1', purgeClaimedAt: null },
      data: { deletedAt: null },
    });
  });

  it('does not remove a file belonging to another org', async () => {
    const { fileRepo, model } = makeRepo();
    model.file.findUnique.mockImplementation(({ where }: any) =>
      where.organizationId === 'org-2'
        ? {
            id: 'file-4',
            organizationId: 'org-2',
            folderId: null,
            path: 'https://app.example.com/uploads/foreign.png',
          }
        : null
    );

    const adapter = {
      type: StorageProviderType.LOCAL,
      removeFile: vi.fn().mockResolvedValue(undefined),
    };
    const ctrl = makeController(fileRepo, makeStorageService(adapter));

    await expect(ctrl.deleteFile(org, 'file-4')).rejects.toMatchObject({
      status: 404,
      message: 'File not found',
    });

    expect(adapter.removeFile).not.toHaveBeenCalled();
    expect(model.file.delete).not.toHaveBeenCalled();
  });
});

describe('FilesController — bulk save refusal cleanup tenant boundary', () => {
  const originalFrontendUrl = process.env.FRONTEND_URL;

  beforeEach(() => {
    process.env.FRONTEND_URL = 'http://localhost:4200';
  });

  afterEach(() => {
    if (originalFrontendUrl === undefined) delete process.env.FRONTEND_URL;
    else process.env.FRONTEND_URL = originalFrontendUrl;
  });

  it("discards the caller's untracked object but never removes another org's local object", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'postmill-bulk-save-'));
    const writeLocal = async (orgId: string, name: string) => {
      const dir = path.join(tmpDir, orgId, '2026', '01', '15');
      await fs.mkdir(dir, { recursive: true });
      const fullPath = path.join(dir, name);
      await fs.writeFile(fullPath, `${orgId}-${name}`);
      return {
        fullPath,
        url: `http://localhost:4200/uploads/${orgId}/2026/01/15/${name}`,
      };
    };
    const own = await writeLocal('org-1', 'own.png');
    const foreign = await writeLocal('org-2', 'victim.png');

    const { fileRepo, model } = makeRepo();
    model.file.findFirst.mockResolvedValue(null);

    const adapter = new LocalStorage(
      { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      tmpDir,
      'org-1',
    );
    const storageService = {
      getOrgStoragePublicPrefixes: vi
        .fn()
        .mockResolvedValue(['http://localhost:4200/uploads/org-1/']),
      resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
      assertWithinQuota: vi.fn().mockResolvedValue(undefined),
    };
    const ctrl = makeController(fileRepo, storageService);

    await expect(
      ctrl.bulkSaveFiles(org, user, {
        items: [
          { name: 'own.png', path: own.url },
          { name: 'victim.png', path: foreign.url },
        ],
      } as any),
    ).rejects.toMatchObject({ status: 400, message: 'Invalid storage path' });

    await expect(fs.access(own.fullPath)).rejects.toThrow();
    await expect(fs.access(foreign.fullPath)).resolves.toBeUndefined();

    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("never removes another org's local object through a dot-segment alias", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'postmill-bulk-save-'));
    const writeLocal = async (orgId: string, name: string) => {
      const dir = path.join(tmpDir, orgId, '2026', '01', '15');
      await fs.mkdir(dir, { recursive: true });
      const fullPath = path.join(dir, name);
      await fs.writeFile(fullPath, `${orgId}-${name}`);
      return {
        fullPath,
        url: `http://localhost:4200/uploads/${orgId}/2026/01/15/${name}`,
      };
    };
    const own = await writeLocal('org-1', 'own.png');
    const foreign = await writeLocal('org-2', 'victim.png');

    const { fileRepo, model } = makeRepo();
    model.file.findFirst.mockResolvedValue(null);

    const adapter = new LocalStorage(
      { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      tmpDir,
      'org-1',
    );
    const storageService = {
      getOrgStoragePublicPrefixes: vi
        .fn()
        .mockResolvedValue(['http://localhost:4200/uploads/org-1/']),
      resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
      assertWithinQuota: vi.fn().mockResolvedValue(undefined),
    };
    const ctrl = makeController(fileRepo, storageService);
    const aliasedForeign = foreign.url.replace(
      '/uploads/org-2/',
      '/uploads/org-1/../org-2/',
    );

    await expect(
      ctrl.bulkSaveFiles(org, user, {
        items: [
          { name: 'own.png', path: own.url },
          { name: 'victim.png', path: aliasedForeign },
        ],
      } as any),
    ).rejects.toMatchObject({ status: 400, message: 'Invalid storage path' });

    await expect(fs.access(own.fullPath)).rejects.toThrow();
    await expect(fs.access(foreign.fullPath)).resolves.toBeUndefined();

    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it.each([
    ['query string', (url: string) => `${url}?cache=1`],
    ['fragment', (url: string) => `${url}#preview`],
    ['percent-encoded segment', (url: string) => url.replace('victim.png', '%76ictim.png')],
    ['dot segment', (url: string) => url.replace('/2026/01/15/victim.png', '/./2026/01/15/victim.png')],
    ['percent-encoded dot segment', (url: string) => url.replace('/2026/01/15/victim.png', '/%2e/2026/01/15/victim.png')],
    ['repeated segment separators', (url: string) => url.replace('/2026/01/15/victim.png', '/2026//01//15//victim.png')],
  ])('keeps a tracked local object when the item path carries a %s', async (_label, mutate) => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'postmill-bulk-save-'));
    const writeLocal = async (orgId: string, name: string) => {
      const dir = path.join(tmpDir, orgId, '2026', '01', '15');
      await fs.mkdir(dir, { recursive: true });
      const fullPath = path.join(dir, name);
      await fs.writeFile(fullPath, `${orgId}-${name}`);
      return {
        fullPath,
        url: `http://localhost:4200/uploads/${orgId}/2026/01/15/${name}`,
      };
    };
    const tracked = await writeLocal('org-1', 'victim.png');
    const foreign = await writeLocal('org-2', 'foreign.png');

    const { fileRepo, model } = makeRepo();
    const rows = [{ id: 'video-file', organizationId: 'org-1', path: tracked.url, thumbnail: null, metadata: {} }];
    model.file.findFirst.mockImplementation(async ({ where }: any) =>
      rows.find((row) => matchesStorageReferenceWhere(where, row)) ?? null
    );

    const adapter = new LocalStorage(
      { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      tmpDir,
      'org-1',
    );
    const storageService = {
      getOrgStoragePublicPrefixes: vi
        .fn()
        .mockResolvedValue(['http://localhost:4200/uploads/org-1/']),
      resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
      assertWithinQuota: vi.fn().mockResolvedValue(undefined),
    };
    const ctrl = makeController(fileRepo, storageService);

    await expect(
      ctrl.bulkSaveFiles(org, user, {
        items: [
          { name: 'victim.png', path: mutate(tracked.url) },
          { name: 'foreign.png', path: foreign.url },
        ],
      } as any),
    ).rejects.toMatchObject({ status: 400, message: 'Invalid storage path' });

    await expect(fs.access(tracked.fullPath)).resolves.toBeUndefined();
    await expect(fs.access(foreign.fullPath)).resolves.toBeUndefined();

    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('keeps a tracked video thumbnail object on a refused batch', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'postmill-bulk-save-'));
    const writeLocal = async (orgId: string, subdir: string, name: string) => {
      const dir = path.join(tmpDir, orgId, subdir);
      await fs.mkdir(dir, { recursive: true });
      const fullPath = path.join(dir, name);
      await fs.writeFile(fullPath, `${orgId}-${name}`);
      return {
        fullPath,
        url: `http://localhost:4200/uploads/${orgId}/${subdir}/${name}`,
      };
    };
    const video = await writeLocal('org-1', '2026/01/15', 'video.mp4');
    const thumbnail = await writeLocal('org-1', '2026/01/15', 'thumb.jpg');
    const foreign = await writeLocal('org-2', '2026/01/15', 'foreign.png');

    const { fileRepo, model } = makeRepo();
    const rows = [
      {
        id: 'video-file',
        organizationId: 'org-1',
        path: video.url,
        thumbnail: thumbnail.url,
        metadata: {},
      },
    ];
    model.file.findFirst.mockImplementation(async ({ where }: any) =>
      rows.find((row) => matchesStorageReferenceWhere(where, row)) ?? null
    );

    const adapter = new LocalStorage(
      { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      tmpDir,
      'org-1',
    );
    const storageService = {
      getOrgStoragePublicPrefixes: vi
        .fn()
        .mockResolvedValue(['http://localhost:4200/uploads/org-1/']),
      resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
      assertWithinQuota: vi.fn().mockResolvedValue(undefined),
    };
    const ctrl = makeController(fileRepo, storageService);

    await expect(
      ctrl.bulkSaveFiles(org, user, {
        items: [
          { name: 'thumb.jpg', path: thumbnail.url },
          { name: 'foreign.png', path: foreign.url },
        ],
      } as any),
    ).rejects.toMatchObject({ status: 400, message: 'Invalid storage path' });

    await expect(fs.access(thumbnail.fullPath)).resolves.toBeUndefined();
    await expect(fs.access(foreign.fullPath)).resolves.toBeUndefined();

    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('keeps a tracked generated poster object on a refused batch', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'postmill-bulk-save-'));
    const writeLocal = async (orgId: string, name: string) => {
      const dir = path.join(tmpDir, orgId, '2026', '01', '15');
      await fs.mkdir(dir, { recursive: true });
      const fullPath = path.join(dir, name);
      await fs.writeFile(fullPath, `${orgId}-${name}`);
      return {
        fullPath,
        url: `http://localhost:4200/uploads/${orgId}/2026/01/15/${name}`,
      };
    };
    const video = await writeLocal('org-1', 'video.mp4');
    const poster = await writeLocal('org-1', 'poster.jpg');
    const foreign = await writeLocal('org-2', 'foreign.png');

    const { fileRepo, model } = makeRepo();
    const rows = [
      {
        id: 'video-file',
        organizationId: 'org-1',
        path: video.url,
        thumbnail: null,
        metadata: { generatedPosterUrl: poster.url },
      },
    ];
    model.file.findFirst.mockImplementation(async ({ where }: any) =>
      rows.find((row) => matchesStorageReferenceWhere(where, row)) ?? null
    );

    const adapter = new LocalStorage(
      { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      tmpDir,
      'org-1',
    );
    const storageService = {
      getOrgStoragePublicPrefixes: vi
        .fn()
        .mockResolvedValue(['http://localhost:4200/uploads/org-1/']),
      resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
      assertWithinQuota: vi.fn().mockResolvedValue(undefined),
    };
    const ctrl = makeController(fileRepo, storageService);

    await expect(
      ctrl.bulkSaveFiles(org, user, {
        items: [
          { name: 'poster.jpg', path: poster.url },
          { name: 'foreign.png', path: foreign.url },
        ],
      } as any),
    ).rejects.toMatchObject({ status: 400, message: 'Invalid storage path' });

    await expect(fs.access(poster.fullPath)).resolves.toBeUndefined();
    await expect(fs.access(foreign.fullPath)).resolves.toBeUndefined();

    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it.each([
    ['trailing C0 control', (url: string) => `${url}\u0001`],
    ['backslash dot segment', (url: string) =>
      url.replace('/2026/01/15/own.png', '/foo/..\\2026/01/15/own.png')],
  ])('removes an untracked local object addressed through a %s alias on a refused batch', async (_label, mutate) => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'postmill-bulk-save-'));
    const writeLocal = async (orgId: string, name: string) => {
      const dir = path.join(tmpDir, orgId, '2026', '01', '15');
      await fs.mkdir(dir, { recursive: true });
      const fullPath = path.join(dir, name);
      await fs.writeFile(fullPath, `${orgId}-${name}`);
      return {
        fullPath,
        url: `http://localhost:4200/uploads/${orgId}/2026/01/15/${name}`,
      };
    };
    const own = await writeLocal('org-1', 'own.png');
    const foreign = await writeLocal('org-2', 'foreign.png');

    const { fileRepo, model } = makeRepo();
    model.file.findFirst.mockResolvedValue(null);

    const adapter = new LocalStorage(
      { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      tmpDir,
      'org-1',
    );
    const storageService = {
      getOrgStoragePublicPrefixes: vi
        .fn()
        .mockResolvedValue(['http://localhost:4200/uploads/org-1/']),
      resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
      assertWithinQuota: vi.fn().mockResolvedValue(undefined),
    };
    const ctrl = makeController(fileRepo, storageService);

    await expect(
      ctrl.bulkSaveFiles(org, user, {
        items: [
          { name: 'own.png', path: mutate(own.url) },
          { name: 'foreign.png', path: foreign.url },
        ],
      } as any),
    ).rejects.toMatchObject({ status: 400, message: 'Invalid storage path' });

    await expect(fs.access(own.fullPath)).rejects.toThrow();
    await expect(fs.access(foreign.fullPath)).resolves.toBeUndefined();

    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('removes an untracked object passed with a query string on a refused batch', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'postmill-bulk-save-'));
    const writeLocal = async (orgId: string, name: string) => {
      const dir = path.join(tmpDir, orgId, '2026', '01', '15');
      await fs.mkdir(dir, { recursive: true });
      const fullPath = path.join(dir, name);
      await fs.writeFile(fullPath, `${orgId}-${name}`);
      return {
        fullPath,
        url: `http://localhost:4200/uploads/${orgId}/2026/01/15/${name}`,
      };
    };
    const own = await writeLocal('org-1', 'own.png');
    const foreign = await writeLocal('org-2', 'foreign.png');

    const { fileRepo, model } = makeRepo();
    model.file.findFirst.mockResolvedValue(null);

    const adapter = new LocalStorage(
      { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      tmpDir,
      'org-1',
    );
    const storageService = {
      getOrgStoragePublicPrefixes: vi
        .fn()
        .mockResolvedValue(['http://localhost:4200/uploads/org-1/']),
      resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
      assertWithinQuota: vi.fn().mockResolvedValue(undefined),
    };
    const ctrl = makeController(fileRepo, storageService);

    await expect(
      ctrl.bulkSaveFiles(org, user, {
        items: [
          { name: 'own.png', path: `${own.url}?cache=1` },
          { name: 'foreign.png', path: foreign.url },
        ],
      } as any),
    ).rejects.toMatchObject({ status: 400, message: 'Invalid storage path' });

    await expect(fs.access(own.fullPath)).rejects.toThrow();
    await expect(fs.access(foreign.fullPath)).resolves.toBeUndefined();

    await fs.rm(tmpDir, { recursive: true, force: true });
  });
});

describe('FilesController — canonical persisted paths and legacy alias rows', () => {
  const originalFrontendUrl = process.env.FRONTEND_URL;

  beforeEach(() => {
    process.env.FRONTEND_URL = 'http://localhost:4200';
  });

  afterEach(() => {
    if (originalFrontendUrl === undefined) delete process.env.FRONTEND_URL;
    else process.env.FRONTEND_URL = originalFrontendUrl;
  });

  async function setup(tmpDir: string, rows: any[]) {
    const { fileRepo, model } = makeRepo();
    model.file.findFirst.mockImplementation(async ({ where }: any) =>
      rows.find((row) => matchesStorageReferenceWhere(where, row)) ?? null
    );
    model.file.findMany.mockImplementation(async ({ where }: any) =>
      rows.filter((row) => matchesStorageReferenceWhere(where, row))
    );
    model.file.create.mockImplementation(async ({ data }: any) => {
      const row = {
        id: `file-${rows.length + 1}`,
        name: data.name,
        path: data.path,
        type: data.type,
        originalName: data.originalName,
        thumbnail: null,
        alt: null,
        folderId: data.folder?.connect?.id ?? null,
        metadata: data.metadata,
      };
      rows.push(row);
      return row;
    });
    const adapter = new LocalStorage(
      { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      tmpDir,
      'org-1',
    );
    const storageService = {
      getOrgStoragePublicPrefixes: vi
        .fn()
        .mockResolvedValue(['http://localhost:4200/uploads/org-1/']),
      resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
      resolveAdapterForFolderWithConfigId: vi.fn().mockResolvedValue({ adapter, configId: null }),
      assertWithinQuota: vi.fn().mockResolvedValue(undefined),
      assertWithinProviderQuota: vi.fn().mockResolvedValue(undefined),
    };
    const ctrl = makeController(fileRepo, storageService);
    return { ctrl, model, rows };
  }

  async function writeLocal(tmpDir: string, orgId: string, name: string) {
    const dir = path.join(tmpDir, orgId, '2026', '01', '15');
    await fs.mkdir(dir, { recursive: true });
    const fullPath = path.join(dir, name);
    await fs.writeFile(fullPath, `${orgId}-${name}`);
    return {
      fullPath,
      url: `http://localhost:4200/uploads/${orgId}/2026/01/15/${name}`,
    };
  }

  it('persists an alias save under its canonical path and keeps it on a later canonical refusal', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'postmill-bulk-save-'));
    const own = await writeLocal(tmpDir, 'org-1', 'export.png');
    const foreign = await writeLocal(tmpDir, 'org-2', 'foreign.png');
    const rows: any[] = [];
    const { ctrl, model } = await setup(tmpDir, rows);
    const aliased = own.url.replace('/2026/01/15/export.png', '/./2026//01/15/export.png?cache=1');

    const saved = await ctrl.saveMedia(org, { id: 'user-1' } as any, {
      name: 'export.png',
      path: aliased,
    } as any);

    expect(saved.path).toBe(own.url);
    expect(model.file.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ path: own.url }),
      }),
    );

    await expect(
      ctrl.bulkSaveFiles(org, user, {
        items: [
          { name: 'export.png', path: own.url },
          { name: 'foreign.png', path: foreign.url },
        ],
      } as any),
    ).rejects.toMatchObject({ status: 400, message: 'Invalid storage path' });

    await expect(fs.access(own.fullPath)).resolves.toBeUndefined();
    await expect(fs.access(foreign.fullPath)).resolves.toBeUndefined();

    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('keeps a tracked object when a legacy File row persists a non-canonical alias path', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'postmill-bulk-save-'));
    const own = await writeLocal(tmpDir, 'org-1', 'export.png');
    const foreign = await writeLocal(tmpDir, 'org-2', 'foreign.png');
    const rows = [
      {
        id: 'legacy-alias-row',
        organizationId: 'org-1',
        path: own.url.replace('/2026/01/15/export.png', '/./2026//01/15/export.png?cache=1'),
        thumbnail: null,
        metadata: {},
      },
    ];
    const { ctrl } = await setup(tmpDir, rows);

    await expect(
      ctrl.bulkSaveFiles(org, user, {
        items: [
          { name: 'export.png', path: own.url },
          { name: 'foreign.png', path: foreign.url },
        ],
      } as any),
    ).rejects.toMatchObject({ status: 400, message: 'Invalid storage path' });

    await expect(fs.access(own.fullPath)).resolves.toBeUndefined();
    await expect(fs.access(foreign.fullPath)).resolves.toBeUndefined();

    await fs.rm(tmpDir, { recursive: true, force: true });
  });
});

describe('FilesController — signed-URL log redaction (KAN-2354)', () => {
  it('logs the canonical path and redacts signed URL credentials on discard failure', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const signedUrl =
      'https://app.example.com/uploads/org-1/export.png?X-Amz-Signature=sekret&token=t0k#frag';
    const fileService = {
      discardUntrackedStorageObject: vi.fn().mockRejectedValue(
        new Error(
          'cleanup failed for https://cdn.example.com/a.png?X-Amz-Signature=errsecret'
        )
      ),
    };
    const ctrl = new FilesController(
      fileService as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

    const removed = await (ctrl as any)._discardUntrackedObjects('org-1', [
      { path: signedUrl },
    ]);

    expect(removed).toBe(false);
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
});
