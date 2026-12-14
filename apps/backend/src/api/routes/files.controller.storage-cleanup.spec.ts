import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Organization, StorageProviderType } from '@prisma/client';
import { FilesController } from './files.controller';
import { FileService } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.service';
import { FileRepository } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.repository';
import { LocalStorage } from '../../../../../libraries/providers/local/src/v1/storage.adapter';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

const org: Organization = { id: 'org-1' } as any;

function makePrismaModel(overrides: Record<string, any> = {}) {
  return {
    file: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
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
    resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
    resolveAdapterForFolderWithConfigId: vi.fn().mockResolvedValue({ adapter, configId: null }),
  };
}

function makeController(fileRepo: FileRepository, storageService: any) {
  const fileService = new FileService(fileRepo, storageService);
  return new FilesController(
    fileService,
    storageService as any,
    {} as any,
    {} as any,
    {} as any,
  );
}

/** Minimal in-memory evaluation of FileRepository.findAnyByStorageReference. */
function matchesStorageReferenceWhere(where: any, row: any): boolean {
  return (where?.OR || []).some((clause: any) => {
    if (clause.path?.in) return clause.path.in.includes(row.path);
    if (clause.thumbnail?.in) {
      return !!row.thumbnail && clause.thumbnail.in.includes(row.thumbnail);
    }
    if (clause.metadata?.path?.[0] === 'generatedPosterUrl') {
      return row.metadata?.generatedPosterUrl === clause.metadata.equals;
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
    expect(storageService.resolveAdapterForFolder).toHaveBeenCalledWith('folder-s3', 'org-1');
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
      where: { id: 'file-3', organizationId: 'org-1' },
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
      ctrl.bulkSaveFiles(org, {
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
      ctrl.bulkSaveFiles(org, {
        items: [
          { name: 'own.png', path: own.url },
          { name: 'victim.png', path: aliasedForeign },
        ],
      } as any),
    ).rejects.toMatchObject({ status: 404, message: 'Storage object not found' });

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
      ctrl.bulkSaveFiles(org, {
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
      ctrl.bulkSaveFiles(org, {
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
      ctrl.bulkSaveFiles(org, {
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
      ctrl.bulkSaveFiles(org, {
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
