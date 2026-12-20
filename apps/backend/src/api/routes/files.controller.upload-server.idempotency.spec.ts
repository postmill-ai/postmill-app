import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { Organization } from '@prisma/client';
import { FileService } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.service';
import { LocalStorage } from '../../../../../libraries/providers/local/src/v1/storage.adapter';
import { FilesController } from './files.controller';

const org = { id: 'org-1' } as Organization;
const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const dirs: string[] = [];
const originalEnv = {
  FRONTEND_URL: process.env.FRONTEND_URL,
  STORAGE_PROVIDER: process.env.STORAGE_PROVIDER,
};
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

beforeEach(() => {
  process.env.FRONTEND_URL = 'http://localhost:4200';
  process.env.STORAGE_PROVIDER = 'local';
});

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  if (originalEnv.FRONTEND_URL === undefined) delete process.env.FRONTEND_URL;
  else process.env.FRONTEND_URL = originalEnv.FRONTEND_URL;
  if (originalEnv.STORAGE_PROVIDER === undefined) delete process.env.STORAGE_PROVIDER;
  else process.env.STORAGE_PROVIDER = originalEnv.STORAGE_PROVIDER;
});

function makeWorkDir() {
  const root = mkdtempSync(path.join(tmpdir(), 'kan-2736-upload-server-'));
  dirs.push(root);
  return root;
}

function makeUploadFile(root: string, name = 'photo.png') {
  const filePath = path.join(root, `${Math.random().toString(36).slice(2)}-${name}`);
  writeFileSync(filePath, PNG);
  return {
    originalname: name,
    mimetype: 'image/png',
    size: PNG.length,
    path: filePath,
  } as any;
}

function storedObjects(uploadRoot: string) {
  const tenantDir = path.join(uploadRoot, org.id);
  try {
    return readdirSync(tenantDir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name));
  } catch {
    return [];
  }
}

function setup() {
  const root = makeWorkDir();
  const uploadRoot = path.join(root, 'uploads');
  const adapter = new LocalStorage(logger, uploadRoot, org.id);
  const storageService = {
    resolveAdapterForFolderWithConfigId: vi
      .fn()
      .mockResolvedValue({ adapter, configId: null }),
    assertWithinProviderQuota: vi.fn().mockResolvedValue(undefined),
    resolveStorageConfigIdForFolder: vi.fn().mockResolvedValue(null),
    withHostedStorageQuota: vi
      .fn()
      .mockImplementation(
        async (_orgId: string, _bytes: number, write: () => Promise<unknown>) =>
          write(),
      ),
  };
  const rows = new Map<string, any>();
  const repository = {
    saveFile: vi.fn(
      async (
        orgId: string,
        fileName: string,
        filePath: string,
        originalName: string | undefined,
        folderId: string | undefined,
        _fileSize: number,
        options?: { saveAttemptKey?: string },
      ) => {
        if (options?.saveAttemptKey) {
          const key = `${orgId}:${options.saveAttemptKey}`;
          if (rows.has(key)) {
            const error = new Error('Unique constraint failed') as Error & {
              code?: string;
            };
            error.code = 'P2002';
            throw error;
          }
          const row = {
            id: `file-${rows.size + 1}`,
            name: fileName,
            type: 'image',
            originalName: originalName ?? null,
            path: filePath,
            thumbnail: null,
            alt: null,
            folderId: folderId ?? null,
            saveAttemptKey: options.saveAttemptKey,
          };
          rows.set(key, row);
          return row;
        }
        const row = {
          id: `file-${rows.size + 1}`,
          name: fileName,
          type: 'image',
          originalName: originalName ?? null,
          path: filePath,
          thumbnail: null,
          alt: null,
          folderId: folderId ?? null,
        };
        rows.set(`row:${row.id}`, row);
        return row;
      },
    ),
    findBySaveAttemptKey: vi.fn(async (orgId: string, key: string) => {
      return rows.get(`${orgId}:${key}`) ?? null;
    }),
  };
  const fileService = new FileService(repository as any, storageService as any);
  const controller = new FilesController(
    fileService,
    storageService as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  );
  return { controller, repository, adapter, root, uploadRoot, rows };
}

describe('POST /files/upload-server save-attempt idempotency (KAN-2736)', () => {
  it('returns the committed row and stores no second object when a lost-response upload is retried', async () => {
    const { controller, repository, root, uploadRoot } = setup();
    const body = { saveAttemptKey: 'upload-attempt-1' } as any;

    const first = await controller.uploadServer(org, makeUploadFile(root), body);
    const second = await controller.uploadServer(org, makeUploadFile(root), body);

    expect(second).toEqual(first);
    expect(repository.saveFile).toHaveBeenCalledTimes(1);
    expect(repository.findBySaveAttemptKey).toHaveBeenCalledWith(
      'org-1',
      'upload-attempt-1',
    );
    expect(storedObjects(uploadRoot)).toHaveLength(1);
  });

  it('cleans up the losing concurrent upload when two requests race on the same attempt key', async () => {
    const { controller, repository, adapter, root, uploadRoot } = setup();
    const realUploadFile = adapter.uploadFile.bind(adapter);
    let uploads = 0;
    let releaseUploads!: () => void;
    const bothUploaded = new Promise<void>((resolve) => {
      releaseUploads = resolve;
    });
    vi.spyOn(adapter, 'uploadFile').mockImplementation(async (file: any) => {
      const uploaded = await realUploadFile(file);
      uploads += 1;
      if (uploads === 2) releaseUploads();
      await bothUploaded;
      return uploaded;
    });
    const body = { saveAttemptKey: 'upload-attempt-race' } as any;

    const [first, second] = await Promise.all([
      controller.uploadServer(org, makeUploadFile(root), body),
      controller.uploadServer(org, makeUploadFile(root), body),
    ]);

    expect(second).toEqual(first);
    expect(repository.saveFile).toHaveBeenCalledTimes(2);
    expect(storedObjects(uploadRoot)).toHaveLength(1);
  });
});
