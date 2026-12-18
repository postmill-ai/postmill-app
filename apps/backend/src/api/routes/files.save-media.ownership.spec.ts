import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { HttpException } from '@nestjs/common';
import { FileService } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.service';
import { LocalStorage } from '../../../../../libraries/providers/local/src/v1/storage.adapter';

const dirs: string[] = [];

beforeEach(() => {
  process.env.FRONTEND_URL = 'http://localhost:4200';
});

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeRoot() {
  const root = mkdtempSync(path.join(tmpdir(), 'save-media-ownership-'));
  dirs.push(root);
  return root;
}

function writeObject(root: string, orgId: string, name: string, bytes: Buffer) {
  const dir = path.join(root, orgId, '2026', '01', '15');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, name), bytes);
  return `http://localhost:4200/uploads/${orgId}/2026/01/15/${name}`;
}

function makeService(
  adapter: LocalStorage,
  prefixes = ['http://localhost:4200/uploads/org-caller/'],
) {
  const storageService = {
    getOrgStoragePublicPrefixes: vi.fn().mockResolvedValue(prefixes),
    resolveAdapterForPathWithConfigId: vi
      .fn()
      .mockImplementation(async (filePath: string) =>
        prefixes.some((prefix) => filePath.startsWith(prefix))
          ? { adapter, configId: null }
          : null
      ),
    isOrgStoragePath: vi.fn(async (_orgId: string, filePath: string) =>
      prefixes.some((prefix) => filePath.startsWith(prefix)),
    ),
    resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
    resolveAdapterForFolderWithConfigId: vi
      .fn()
      .mockResolvedValue({ adapter, configId: null }),
    assertWithinQuota: vi.fn().mockResolvedValue(undefined),
  };
  const service = new FileService({} as any, storageService as any);
  return { service, storageService };
}

const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

describe('FileService.importFromPath — storage object ownership', () => {
  it("refuses to adopt another organization's 17-byte object", async () => {
    const root = makeRoot();
    const foreignUrl = writeObject(root, 'org-owner', 'private.png', Buffer.alloc(17, 1));
    const { service, storageService } = makeService(new LocalStorage(logger, root, 'org-caller'));

    await expect(service.importFromPath('org-caller', foreignUrl)).rejects.toMatchObject({
      status: 400,
      message: 'Invalid storage path',
    });
    expect(storageService.assertWithinQuota).not.toHaveBeenCalled();
  });

  it("keeps refusing a foreign object even if a shared prefix is accepted", async () => {
    const root = makeRoot();
    const foreignUrl = writeObject(root, 'org-owner', 'private.png', Buffer.alloc(17, 1));
    // Simulates a stale/permissive prefix list: the adapter's tenant
    // confinement must still be the backstop.
    const { service, storageService } = makeService(
      new LocalStorage(logger, root, 'org-caller'),
      ['http://localhost:4200/uploads/'],
    );

    await expect(service.importFromPath('org-caller', foreignUrl)).rejects.toBeInstanceOf(
      HttpException,
    );
    expect(storageService.assertWithinQuota).not.toHaveBeenCalled();
  });

  it('still reads an object owned by the caller organization', async () => {
    const root = makeRoot();
    const ownUrl = writeObject(root, 'org-caller', 'own.png', Buffer.alloc(17, 2));
    const { service, storageService } = makeService(new LocalStorage(logger, root, 'org-caller'));

    await expect(service.importFromPath('org-caller', ownUrl)).resolves.toMatchObject({
      buffer: Buffer.alloc(17, 2),
      fileSize: 17,
      configId: null,
      path: ownUrl,
    });
    expect(storageService.assertWithinQuota).toHaveBeenCalledWith(
      'org-caller',
      17,
      null
    );
  });
});
