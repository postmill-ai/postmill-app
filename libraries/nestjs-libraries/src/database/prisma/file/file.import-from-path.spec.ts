import { describe, it, expect, vi, beforeEach } from 'vitest';
import { HttpException } from '@nestjs/common';
import { FileService } from './file.service';

const SOURCE_PATH = 'https://platform.example.com/tenant/2026/01/13/export.png';
const COPIED_PATH = 'https://cdn-b.example.com/copied-export.png';

function makeAdapter() {
  return {
    readFile: vi.fn(),
    readFileStream: vi.fn(),
    writeBuffer: vi.fn(),
    removeFile: vi.fn().mockResolvedValue(undefined),
  };
}

function setup(overrides: {
  source?: ReturnType<typeof makeAdapter>;
  destination?: ReturnType<typeof makeAdapter>;
  sourceConfigId?: string | null;
  destinationConfigId?: string | null;
} = {}) {
  const source = overrides.source ?? makeAdapter();
  const destination = overrides.destination ?? makeAdapter();
  const storage = {
    resolveAdapterForPath: vi.fn().mockResolvedValue({
      adapter: source,
      configId: overrides.sourceConfigId === undefined ? null : overrides.sourceConfigId,
    }),
    resolveAdapterForFolderWithConfigId: vi.fn().mockResolvedValue({
      adapter: destination,
      configId:
        overrides.destinationConfigId === undefined
          ? 'provider-b'
          : overrides.destinationConfigId,
    }),
    resolveAdapterForFolder: vi.fn().mockResolvedValue(destination),
    getOrgStoragePublicPrefixes: vi.fn().mockResolvedValue(['https://platform.example.com/']),
    assertWithinQuota: vi.fn().mockResolvedValue(undefined),
    assertWithinProviderQuota: vi.fn().mockResolvedValue(undefined),
    withHostedStorageQuota: vi
      .fn()
      .mockImplementation(async (_org: string, _bytes: number, write: () => Promise<unknown>) =>
        write(),
      ),
  };
  const repository = {
    saveFile: vi.fn().mockResolvedValue({ id: 'file-1' }),
    getFolder: vi.fn().mockResolvedValue({ id: 'folder-b', organizationId: 'org-1' }),
  };
  const service = new FileService(repository as any, storage as any);
  return { service, storage, repository, source, destination };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('FileService.importFromPath — cross-provider save (KAN-1886)', () => {
  it('reads the export through the provider that owns the path, not the destination folder', async () => {
    const buffer = Buffer.from('exported-bytes');
    const { service, storage, source, destination } = setup();
    source.readFile.mockResolvedValue(buffer);
    destination.writeBuffer.mockResolvedValue(COPIED_PATH);

    const imported = await service.importFromPath('org-1', SOURCE_PATH, 'folder-b');

    expect(storage.resolveAdapterForPath).toHaveBeenCalledWith('org-1', SOURCE_PATH);
    expect(source.readFile).toHaveBeenCalledWith(SOURCE_PATH);
    // Regression guard: the folder provider must never be asked to read the
    // other provider's URL — its S3 client would 404 on its own bucket.
    expect(destination.readFile).not.toHaveBeenCalled();
    expect(imported.path).toBe(COPIED_PATH);
    expect(imported.fileSize).toBe(buffer.length);
  });

  it('copies the bytes into the destination provider and persists that path', async () => {
    const buffer = Buffer.from('exported-bytes');
    const { service, storage, source, destination } = setup();
    source.readFile.mockResolvedValue(buffer);
    destination.writeBuffer.mockResolvedValue(COPIED_PATH);

    const imported = await service.importFromPath('org-1', SOURCE_PATH, 'folder-b');

    expect(storage.assertWithinProviderQuota).toHaveBeenCalledWith(
      destination,
      'org-1',
      buffer.length,
      'provider-b',
    );
    expect(destination.writeBuffer).toHaveBeenCalledWith(buffer);
    expect(imported.path).toBe(COPIED_PATH);
  });

  it('returns a cleanup callback that removes the destination copy', async () => {
    const { service, source, destination } = setup();
    source.readFile.mockResolvedValue(Buffer.from('bytes'));
    destination.writeBuffer.mockResolvedValue(COPIED_PATH);

    const imported = await service.importFromPath('org-1', SOURCE_PATH, 'folder-b');
    await imported.cleanup?.();

    expect(destination.removeFile).toHaveBeenCalledWith(COPIED_PATH);
  });

  it('keeps the original path when the object already lives on the folder provider', async () => {
    const { service, storage, source, destination } = setup({
      sourceConfigId: 'provider-b',
      destinationConfigId: 'provider-b',
    });
    source.readFile.mockResolvedValue(Buffer.from('bytes'));

    const imported = await service.importFromPath('org-1', SOURCE_PATH, 'folder-b');

    expect(destination.writeBuffer).not.toHaveBeenCalled();
    expect(storage.assertWithinProviderQuota).not.toHaveBeenCalled();
    expect(imported.path).toBe(SOURCE_PATH);
    expect(imported.cleanup).toBeUndefined();
  });

  it('rejects a path no org provider owns before reading it', async () => {
    const { service, storage, source } = setup();
    storage.resolveAdapterForPath.mockResolvedValue(null);

    await expect(
      service.importFromPath('org-1', 'https://evil.example.com/uploads/x.png', 'folder-b'),
    ).rejects.toMatchObject({ status: 400, message: 'Invalid storage path' });

    expect(source.readFile).not.toHaveBeenCalled();
  });

  it('returns 404 when the owning provider cannot read the object', async () => {
    const { service, source, destination } = setup();
    source.readFile.mockRejectedValue(new Error('NoSuchKey'));

    await expect(
      service.importFromPath('org-1', SOURCE_PATH, 'folder-b'),
    ).rejects.toMatchObject({ status: 404, message: 'Storage object not found' });

    expect(destination.writeBuffer).not.toHaveBeenCalled();
  });

  it('propagates the destination provider quota rejection without copying', async () => {
    const { service, storage, source, destination } = setup();
    source.readFile.mockResolvedValue(Buffer.from('bytes'));
    storage.assertWithinProviderQuota.mockRejectedValue(
      new HttpException('Storage quota exceeded for this provider.', 413),
    );

    await expect(
      service.importFromPath('org-1', SOURCE_PATH, 'folder-b'),
    ).rejects.toMatchObject({ status: 413 });

    expect(destination.writeBuffer).not.toHaveBeenCalled();
  });

  it('reports a destination write failure as 502 instead of a missing object', async () => {
    const { service, source, destination } = setup();
    source.readFile.mockResolvedValue(Buffer.from('bytes'));
    destination.writeBuffer.mockRejectedValue(new Error('AccessDenied'));

    await expect(
      service.importFromPath('org-1', SOURCE_PATH, 'folder-b'),
    ).rejects.toMatchObject({
      status: 502,
      message: expect.stringContaining('Could not copy the file'),
    });
  });
});

describe('FileService.bulkSave — cross-provider cleanup (KAN-1886)', () => {
  it('removes a copied object when its File row cannot be saved', async () => {
    const { service, repository } = setup();
    repository.saveFile.mockRejectedValue(new Error('db down'));
    const cleanup = vi.fn().mockResolvedValue(undefined);

    await expect(
      service.bulkSave('org-1', [
        { name: 'export.png', path: COPIED_PATH, folderId: 'folder-b', fileSize: 4, cleanup },
      ]),
    ).rejects.toThrow('db down');

    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('discards every unsaved item copy when the first row fails', async () => {
    const { service, repository } = setup();
    repository.saveFile.mockRejectedValue(new Error('db down'));
    const cleanups = [
      vi.fn().mockResolvedValue(undefined),
      vi.fn().mockResolvedValue(undefined),
      vi.fn().mockResolvedValue(undefined),
    ];

    await expect(
      service.bulkSave(
        'org-1',
        cleanups.map((cleanup, index) => ({
          name: `export-${index}.png`,
          path: `${COPIED_PATH}?${index}`,
          folderId: 'folder-b',
          fileSize: 4,
          cleanup,
        })),
      ),
    ).rejects.toThrow('db down');

    expect(repository.saveFile).toHaveBeenCalledTimes(1);
    for (const cleanup of cleanups) {
      expect(cleanup).toHaveBeenCalledTimes(1);
    }
  });

  it('discards the failing item and later copies but keeps earlier saved rows', async () => {
    const { service, repository } = setup();
    repository.saveFile
      .mockResolvedValueOnce({ id: 'file-1' })
      .mockRejectedValueOnce(new Error('db down'))
      .mockResolvedValueOnce({ id: 'file-3' });
    const earlier = vi.fn().mockResolvedValue(undefined);
    const failing = vi.fn().mockRejectedValue(new Error('cleanup failed'));
    const later = vi.fn().mockResolvedValue(undefined);

    await expect(
      service.bulkSave('org-1', [
        { name: 'a.png', path: `${COPIED_PATH}?a`, folderId: 'folder-b', fileSize: 4, cleanup: earlier },
        { name: 'b.png', path: `${COPIED_PATH}?b`, folderId: 'folder-b', fileSize: 4, cleanup: failing },
        { name: 'c.png', path: `${COPIED_PATH}?c`, folderId: 'folder-b', fileSize: 4, cleanup: later },
      ]),
    ).rejects.toThrow('db down');

    expect(repository.saveFile).toHaveBeenCalledTimes(2);
    expect(earlier).not.toHaveBeenCalled();
    expect(failing).toHaveBeenCalledTimes(1);
    expect(later).toHaveBeenCalledTimes(1);
  });

  it('saves a cross-provider item at the copied path', async () => {
    const { service, repository } = setup();
    const cleanup = vi.fn().mockResolvedValue(undefined);

    await service.bulkSave('org-1', [
      { name: 'export.png', path: COPIED_PATH, folderId: 'folder-b', fileSize: 4, cleanup },
    ]);

    expect(repository.saveFile).toHaveBeenCalledWith(
      'org-1',
      'export.png',
      COPIED_PATH,
      undefined,
      'folder-b',
      4,
      undefined,
      undefined,
    );
    expect(cleanup).not.toHaveBeenCalled();
  });
});
