import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { HttpException } from '@nestjs/common';
import { Organization, User } from '@prisma/client';
import { FileService } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.service';
import { LocalStorage } from '../../../../../libraries/providers/local/src/v1/storage.adapter';
import { FilesController } from './files.controller';

const org = { id: 'org-1' } as Organization;
const user = { id: 'user-1' } as User;
const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const dirs: string[] = [];
const originalEnv = {
  FRONTEND_URL: process.env.FRONTEND_URL,
  STORAGE_PROVIDER: process.env.STORAGE_PROVIDER,
};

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

function makeRoot() {
  const root = mkdtempSync(path.join(tmpdir(), 'kan-1768-save-media-'));
  dirs.push(root);
  return root;
}

function writeExport(root: string, orgId: string, name: string, bytes: Buffer) {
  const dir = path.join(root, orgId, '2026', '12', '16');
  mkdirSync(dir, { recursive: true });
  const diskPath = path.join(dir, name);
  writeFileSync(diskPath, bytes);
  return {
    diskPath,
    url: `http://localhost:4200/uploads/${orgId}/2026/12/16/${name}`,
  };
}

function setup(repositoryOverrides: Record<string, unknown> = {}) {
  const root = makeRoot();
  const adapter = new LocalStorage(logger, root, org.id);
  const prefix = `http://localhost:4200/uploads/${org.id}/`;
  const storageService = {
    getOrgStoragePublicPrefixes: vi.fn().mockResolvedValue([prefix]),
    resolveAdapterForPathWithConfigId: vi
      .fn()
      .mockImplementation(async (filePath: string) =>
        filePath.startsWith(prefix) ? { adapter, configId: null } : null,
      ),
    isOrgStoragePath: vi.fn(async (_orgId: string, filePath: string) =>
      filePath.startsWith(prefix),
    ),
    resolveAdapterForFolder: vi.fn().mockResolvedValue(adapter),
    resolveAdapterForFolderWithConfigId: vi
      .fn()
      .mockResolvedValue({ adapter, configId: null }),
    getMountRootFolderId: vi.fn().mockResolvedValue(null),
    resolveStorageConfigIdForFolder: vi.fn().mockResolvedValue(null),
    assertWithinQuota: vi.fn().mockResolvedValue(undefined),
    assertWithinProviderQuota: vi.fn().mockResolvedValue(undefined),
    withHostedStorageQuota: vi
      .fn()
      .mockImplementation(
        async (
          _orgId: string,
          _bytes: number,
          write: () => Promise<unknown>,
        ) => write(),
      ),
  };
  const repository = {
    findStorageReference: vi.fn().mockResolvedValue(null),
    findStorageReferencesByPrefixes: vi.fn(),
    saveFile: vi.fn().mockResolvedValue({ id: 'file-1' }),
    ...repositoryOverrides,
  };
  const fileService = new FileService(repository as any, storageService as any);
  const notificationService = {
    notifyMediaSaveFailed: vi.fn().mockResolvedValue(undefined),
  };
  const controller = new FilesController(
    fileService,
    storageService as any,
    {} as any,
    {} as any,
    {} as any,
    notificationService as any,
  );
  return { controller, fileService, adapter, storageService, repository, notificationService, root };
}

describe('POST /files/save-media — refused save discards the export (KAN-1768)', () => {
  it('removes the stored object when the hosted-quota path probe refuses the save', async () => {
    const { controller, storageService, notificationService, root } = setup();
    const exported = writeExport(root, org.id, 'transloadit-export.png', Buffer.alloc(17, 1));
    storageService.assertWithinQuota.mockRejectedValueOnce(
      new HttpException(
        'Hosted storage limit reached. Buy a storage add-on or upgrade your plan.',
        402,
      ),
    );

    await expect(
      controller.saveMedia(org, user, {
        name: 'transloadit-export.png',
        path: exported.url,
      } as any),
    ).rejects.toMatchObject({ status: 402 });

    expect(existsSync(exported.diskPath)).toBe(false);
    expect(notificationService.notifyMediaSaveFailed).toHaveBeenCalledWith(
      expect.objectContaining({ path: exported.url, removed: true }),
    );
  });

  it('removes the stored object when the File-row save refuses after the read succeeds', async () => {
    const { controller, storageService, repository, notificationService, root } = setup();
    const exported = writeExport(root, org.id, 'transloadit-export.png', Buffer.alloc(17, 2));
    storageService.withHostedStorageQuota.mockRejectedValueOnce(
      new HttpException(
        'Hosted storage limit reached. Buy a storage add-on or upgrade your plan.',
        402,
      ),
    );

    await expect(
      controller.saveMedia(org, user, {
        name: 'transloadit-export.png',
        path: exported.url,
      } as any),
    ).rejects.toMatchObject({ status: 402 });

    expect(existsSync(exported.diskPath)).toBe(false);
    expect(repository.saveFile).not.toHaveBeenCalled();
    expect(notificationService.notifyMediaSaveFailed).toHaveBeenCalledWith(
      expect.objectContaining({ path: exported.url, removed: true }),
    );
  });

  it('discloses the remaining cross-provider copy when its cleanup fails and the source is discarded', async () => {
    const { controller, storageService, repository, notificationService, root } = setup({
      getFolder: vi.fn().mockResolvedValue({ id: 'folder-b', organizationId: org.id }),
    });
    const exported = writeExport(root, org.id, 'transloadit-export.png', Buffer.alloc(17, 5));
    const copiedPath = 'https://cdn-b.example.com/copied-transloadit-export.png';
    const destination = {
      writeBuffer: vi.fn().mockResolvedValue(copiedPath),
      removeFile: vi.fn().mockRejectedValue(new Error('AccessDenied')),
    };
    storageService.resolveAdapterForFolderWithConfigId.mockResolvedValueOnce({
      adapter: destination,
      configId: 'provider-b',
    });
    repository.saveFile.mockRejectedValueOnce(
      new HttpException('Hosted storage limit reached', 402),
    );

    await expect(
      controller.saveMedia(org, user, {
        name: 'transloadit-export.png',
        path: exported.url,
        folderId: 'folder-b',
      } as any),
    ).rejects.toMatchObject({ status: 402 });

    expect(destination.removeFile).toHaveBeenCalledWith(copiedPath);
    expect(existsSync(exported.diskPath)).toBe(false);
    expect(notificationService.notifyMediaSaveFailed).toHaveBeenCalledWith(
      expect.objectContaining({
        fileName: 'transloadit-export.png',
        path: exported.url,
        sourcePathRemoved: true,
        remainingPaths: [copiedPath],
      }),
    );
    expect(
      notificationService.notifyMediaSaveFailed.mock.calls[0][0],
    ).not.toHaveProperty('removed');
  });

  it('reports a duplicate cross-provider copy when the P2002 retry cleanup fails', async () => {
    const existing = { id: 'file-win', path: 'https://cdn-b.example.com/winner.png' };
    const { controller, storageService, repository, notificationService, root } = setup({
      getFolder: vi.fn().mockResolvedValue({ id: 'folder-b', organizationId: org.id }),
      findBySaveAttemptKey: vi
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(existing),
    });
    const exported = writeExport(root, org.id, 'transloadit-export.png', Buffer.alloc(17, 6));
    const copiedPath = 'https://cdn-b.example.com/duplicate-transloadit-export.png';
    const destination = {
      writeBuffer: vi.fn().mockResolvedValue(copiedPath),
      removeFile: vi.fn().mockRejectedValue(new Error('AccessDenied')),
    };
    storageService.resolveAdapterForFolderWithConfigId.mockResolvedValueOnce({
      adapter: destination,
      configId: 'provider-b',
    });
    repository.saveFile.mockRejectedValueOnce({ code: 'P2002' });

    await expect(
      controller.saveMedia(org, user, {
        name: 'transloadit-export.png',
        path: exported.url,
        folderId: 'folder-b',
        saveAttemptKey: 'attempt-1',
      } as any),
    ).resolves.toEqual(existing);

    expect(destination.removeFile).toHaveBeenCalledWith(copiedPath);
    expect(notificationService.notifyMediaSaveFailed).toHaveBeenCalledWith(
      expect.objectContaining({
        fileName: 'transloadit-export.png',
        path: copiedPath,
        duplicateCopy: true,
        remainingPaths: [copiedPath],
      }),
    );
  });

  it('keeps the object and leaves cleanup untouched when the save succeeds', async () => {
    const { controller, adapter, repository, root } = setup();
    const exported = writeExport(root, org.id, 'transloadit-export.png', Buffer.alloc(17, 3));
    const removeFile = vi.spyOn(adapter, 'removeFile');

    await expect(
      controller.saveMedia(org, user, {
        name: 'transloadit-export.png',
        path: exported.url,
      } as any),
    ).resolves.toEqual({ id: 'file-1' });

    expect(existsSync(exported.diskPath)).toBe(true);
    expect(repository.saveFile).toHaveBeenCalledTimes(1);
    expect(removeFile).not.toHaveBeenCalled();
  });

  it('keeps the object when a live or trashed File row still references it', async () => {
    const { controller, storageService, repository, notificationService, root } = setup({
      findStorageReference: vi.fn().mockResolvedValue({ id: 'file-row' }),
    });
    const exported = writeExport(root, org.id, 're-saved-export.png', Buffer.alloc(17, 4));
    storageService.assertWithinQuota.mockRejectedValueOnce(
      new HttpException('Hosted storage limit reached', 402),
    );

    await expect(
      controller.saveMedia(org, user, {
        name: 're-saved-export.png',
        path: exported.url,
      } as any),
    ).rejects.toMatchObject({ status: 402 });

    expect(existsSync(exported.diskPath)).toBe(true);
    expect(repository.findStorageReference).toHaveBeenCalled();
    expect(notificationService.notifyMediaSaveFailed).toHaveBeenCalledWith(
      expect.objectContaining({ path: exported.url }),
    );
    expect(
      notificationService.notifyMediaSaveFailed.mock.calls[0][0],
    ).not.toHaveProperty('removed');
  });
});
