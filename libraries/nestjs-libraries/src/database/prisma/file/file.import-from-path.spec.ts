import { describe, it, expect, vi, beforeEach } from 'vitest';
import { HttpException } from '@nestjs/common';
import { FileService } from './file.service';

const SOURCE_PATH = 'https://app.example.com/uploads/org-1/2026/01/13/export.png';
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
  const sourceConfigId =
    overrides.sourceConfigId === undefined ? null : overrides.sourceConfigId;
  const destinationConfigId =
    overrides.destinationConfigId === undefined
      ? 'provider-b'
      : overrides.destinationConfigId;
  const storage = {
    resolveAdapterForPathWithConfigId: vi.fn().mockResolvedValue({
      adapter: source,
      configId: sourceConfigId,
    }),
    resolveAdapterForFolderWithConfigId: vi.fn().mockResolvedValue({
      adapter: destination,
      configId: destinationConfigId,
    }),
    resolveAdapterForFolder: vi.fn().mockResolvedValue(destination),
    getOrgStoragePublicPrefixes: vi
      .fn()
      .mockResolvedValue(['https://app.example.com/uploads/']),
    assertWithinQuota: vi.fn().mockResolvedValue(undefined),
    assertWithinProviderQuota: vi.fn().mockResolvedValue(undefined),
    getMountRootFolderId: vi.fn().mockResolvedValue(null),
    resolveStorageConfigIdForFolder: vi
      .fn()
      .mockResolvedValue(destinationConfigId),
    withHostedStorageQuota: vi
      .fn()
      .mockImplementation(
        async (_org: string, _bytes: number, write: () => Promise<unknown>) =>
          write(),
      ),
  };
  const repository = {
    saveFile: vi.fn().mockResolvedValue({ id: 'file-1' }),
    getFolder: vi
      .fn()
      .mockResolvedValue({ id: 'folder-b', organizationId: 'org-1' }),
    findAnyByStorageReference: vi.fn().mockResolvedValue(null),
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

    expect(storage.resolveAdapterForPathWithConfigId).toHaveBeenCalledWith(
      SOURCE_PATH,
      'org-1',
    );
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

  it('returns a cleanup callback that removes the destination copy and reports success', async () => {
    const { service, source, destination } = setup();
    source.readFile.mockResolvedValue(Buffer.from('bytes'));
    destination.writeBuffer.mockResolvedValue(COPIED_PATH);

    const imported = await service.importFromPath('org-1', SOURCE_PATH, 'folder-b');

    await expect(imported.cleanup?.()).resolves.toBe(true);
    expect(destination.removeFile).toHaveBeenCalledWith(COPIED_PATH);
  });

  it('reports false instead of swallowing a destination cleanup failure', async () => {
    const { service, source, destination } = setup();
    source.readFile.mockResolvedValue(Buffer.from('bytes'));
    destination.writeBuffer.mockResolvedValue(COPIED_PATH);
    destination.removeFile.mockRejectedValue(new Error('AccessDenied'));

    const imported = await service.importFromPath('org-1', SOURCE_PATH, 'folder-b');

    await expect(imported.cleanup?.()).resolves.toBe(false);
    expect(destination.removeFile).toHaveBeenCalledWith(COPIED_PATH);
  });

  it('keeps the original path when the object already lives on the folder provider', async () => {
    const { service, storage, source, destination } = setup({
      sourceConfigId: 'provider-b',
      destinationConfigId: 'provider-b',
    });
    destination.readFile.mockResolvedValue(Buffer.from('bytes'));

    const imported = await service.importFromPath('org-1', SOURCE_PATH, 'folder-b');

    expect(source.readFile).not.toHaveBeenCalled();
    expect(destination.writeBuffer).not.toHaveBeenCalled();
    expect(storage.assertWithinProviderQuota).not.toHaveBeenCalled();
    expect(imported.path).toBe(SOURCE_PATH);
    expect(imported.cleanup).toBeUndefined();
  });

  it('rejects a path no org provider owns before reading it', async () => {
    const { service, storage, source } = setup();
    storage.resolveAdapterForPathWithConfigId.mockResolvedValue(null);

    await expect(
      service.importFromPath(
        'org-1',
        'https://evil.example.com/uploads/x.png',
        'folder-b',
      ),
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

  it('keeps the row at the owning provider root when the destination quota rejects the copy', async () => {
    const { service, storage, source, destination } = setup();
    source.readFile.mockResolvedValue(Buffer.from('bytes'));
    storage.assertWithinProviderQuota.mockRejectedValue(
      new HttpException('Storage quota exceeded for this provider.', 413),
    );

    const imported = await service.importFromPath('org-1', SOURCE_PATH, 'folder-b');

    expect(destination.writeBuffer).not.toHaveBeenCalled();
    expect(imported.path).toBe(SOURCE_PATH);
    expect(imported.folderId).toBeNull();
    expect(imported.notice).toBeTruthy();
  });

  it('reports a destination write failure as 502 when the owning provider has no mount root', async () => {
    const { service, storage, source, destination } = setup({
      sourceConfigId: 'provider-a',
    });
    source.readFile.mockResolvedValue(Buffer.from('bytes'));
    storage.getMountRootFolderId.mockResolvedValue(undefined);
    destination.writeBuffer.mockRejectedValue(new Error('AccessDenied'));

    await expect(
      service.importFromPath('org-1', SOURCE_PATH, 'folder-b'),
    ).rejects.toMatchObject({
      status: 502,
      message: expect.stringContaining('Could not copy the file'),
    });
  });
});

describe('FileService.importFromPath — same-provider save error mapping (KAN-2044)', () => {
  it('preserves a hosted-quota 402 for a base-provider folder at the cap', async () => {
    const buffer = Buffer.from('exported-bytes');
    const { service, storage, source, destination } = setup({
      sourceConfigId: null,
      destinationConfigId: null,
    });
    destination.readFile.mockResolvedValue(buffer);
    storage.assertWithinQuota.mockRejectedValue(
      new HttpException(
        'Hosted storage limit reached. Buy a storage add-on or upgrade your plan.',
        402,
      ),
    );

    await expect(
      service.importFromPath('org-1', SOURCE_PATH, 'folder-b'),
    ).rejects.toMatchObject({
      status: 402,
      message:
        'Hosted storage limit reached. Buy a storage add-on or upgrade your plan.',
    });

    expect(source.readFile).not.toHaveBeenCalled();
    expect(destination.readFile).toHaveBeenCalledWith(SOURCE_PATH);
    expect(storage.assertWithinQuota).toHaveBeenCalledWith(
      'org-1',
      buffer.length,
      null,
    );
    expect(storage.assertWithinProviderQuota).not.toHaveBeenCalled();
  });

  it('still maps a same-provider read failure to 404 without charging quota', async () => {
    const { service, storage, destination } = setup({
      sourceConfigId: null,
      destinationConfigId: null,
    });
    destination.readFile.mockRejectedValue(new Error('NoSuchKey'));

    await expect(
      service.importFromPath('org-1', SOURCE_PATH, 'folder-b'),
    ).rejects.toMatchObject({
      status: 404,
      message: 'Storage object not found',
    });

    expect(storage.assertWithinQuota).not.toHaveBeenCalled();
    expect(storage.assertWithinProviderQuota).not.toHaveBeenCalled();
  });
});

describe('FileService.bulkSave — cross-provider cleanup (KAN-1886)', () => {
  it('removes a copied object when its File row cannot be saved', async () => {
    const { service, repository } = setup();
    repository.saveFile.mockRejectedValue(new Error('db down'));
    const cleanup = vi.fn().mockResolvedValue(undefined);

    await expect(
      service.bulkSave('org-1', [
        {
          name: 'export.png',
          path: COPIED_PATH,
          folderId: 'folder-b',
          fileSize: 4,
          cleanup,
        },
      ]),
    ).rejects.toThrow('db down');

    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('discards every unsaved item copy when rows fail to save', async () => {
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

    expect(repository.saveFile).toHaveBeenCalledTimes(3);
    for (const cleanup of cleanups) {
      expect(cleanup).toHaveBeenCalledTimes(1);
    }
  });

  it('discards only the failing item copy while earlier and later rows save', async () => {
    const { service, repository } = setup();
    repository.saveFile
      .mockResolvedValueOnce({ id: 'file-1' })
      .mockRejectedValueOnce(new Error('db down'))
      .mockResolvedValueOnce({ id: 'file-3' });
    const earlier = vi.fn().mockResolvedValue(undefined);
    const failing = vi.fn().mockResolvedValue(undefined);
    const later = vi.fn().mockResolvedValue(undefined);

    await expect(
      service.bulkSave('org-1', [
        {
          name: 'a.png',
          path: `${COPIED_PATH}?a`,
          folderId: 'folder-b',
          fileSize: 4,
          cleanup: earlier,
        },
        {
          name: 'b.png',
          path: `${COPIED_PATH}?b`,
          folderId: 'folder-b',
          fileSize: 4,
          cleanup: failing,
        },
        {
          name: 'c.png',
          path: `${COPIED_PATH}?c`,
          folderId: 'folder-b',
          fileSize: 4,
          cleanup: later,
        },
      ]),
    ).rejects.toThrow('db down');

    expect(repository.saveFile).toHaveBeenCalledTimes(3);
    expect(earlier).not.toHaveBeenCalled();
    expect(failing).toHaveBeenCalledTimes(1);
    expect(later).not.toHaveBeenCalled();
  });

  it('saves a cross-provider item at the copied path', async () => {
    const { service, repository } = setup();
    const cleanup = vi.fn().mockResolvedValue(undefined);

    await service.bulkSave('org-1', [
      {
        name: 'export.png',
        path: COPIED_PATH,
        folderId: 'folder-b',
        fileSize: 4,
        cleanup,
      },
    ]);

    expect(repository.saveFile).toHaveBeenCalledTimes(1);
    expect(repository.saveFile.mock.calls[0][2]).toBe(COPIED_PATH);
    expect(cleanup).not.toHaveBeenCalled();
  });

  it('records the remaining copied path when destination cleanup rejects', async () => {
    const { service, repository, source, destination } = setup();
    const saveError = new HttpException(
      'Hosted storage limit reached. Buy a storage add-on or upgrade your plan.',
      402,
    );
    source.readFile.mockResolvedValue(Buffer.from('bytes'));
    destination.writeBuffer.mockResolvedValue(COPIED_PATH);
    destination.removeFile.mockRejectedValue(new Error('remove denied'));
    repository.saveFile.mockRejectedValue(saveError);
    const imported = await service.importFromPath(
      'org-1',
      SOURCE_PATH,
      'folder-b',
    );

    const outcome = await service.bulkSaveWithOutcomes('org-1', [
      {
        name: 'export.png',
        path: imported.path,
        folderId: 'folder-b',
        fileSize: imported.fileSize,
        cleanup: imported.cleanup,
        removeSource: imported.removeSource,
      },
    ]);

    expect(outcome.saved).toEqual([]);
    expect(outcome.error).toBe(saveError);
    expect(outcome.failed).toEqual([
      {
        index: 0,
        error: saveError,
        cleanup: { removed: false, path: COPIED_PATH },
      },
    ]);
    expect(destination.removeFile).toHaveBeenCalledWith(COPIED_PATH);
  });
});
