import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockSafeFetch = vi.fn();
vi.mock('@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch', () => ({
  safeFetch: (...args: unknown[]) => mockSafeFetch(...args),
}));

import { FileService } from './file.service';

const IMAGE_BYTES = Buffer.from('png bytes');
const WRITTEN_PATH = 'https://cdn.example/uploads/org-1/imported.png';

function imageResponse() {
  return new Response(IMAGE_BYTES, {
    status: 200,
    headers: {
      'content-type': 'image/png',
      'content-length': String(IMAGE_BYTES.length),
    },
  });
}

function makeService(options: {
  saveGeneratedMedia?: ReturnType<typeof vi.fn>;
  writeBuffer?: ReturnType<typeof vi.fn>;
  removeFile?: ReturnType<typeof vi.fn>;
} = {}) {
  const writeBuffer =
    options.writeBuffer ?? vi.fn().mockResolvedValue(WRITTEN_PATH);
  const removeFile = options.removeFile ?? vi.fn().mockResolvedValue(undefined);
  const saveGeneratedMedia =
    options.saveGeneratedMedia ??
    vi.fn().mockImplementation(async (_org, data) => ({ id: 'file-1', ...data }));
  const adapter = { writeBuffer, removeFile };
  const fileRepo = {
    saveGeneratedMedia,
    getFolder: vi.fn().mockResolvedValue(null),
  };
  const storage = {
    resolveAdapterForFolderWithConfigId: vi.fn().mockResolvedValue({
      adapter,
      configId: null,
    }),
    assertWithinProviderQuota: vi.fn().mockResolvedValue(undefined),
    withHostedStorageQuota: vi.fn().mockImplementation(async (_org, _bytes, write) => write()),
    normalizeStorageProviderId: vi
      .fn()
      .mockImplementation((_orgId: string, id: string | null) => Promise.resolve(id ?? null)),
  };
  const service = new FileService(fileRepo as any, storage as any);
  return { service, writeBuffer, removeFile, saveGeneratedMedia };
}

function importImage(service: FileService) {
  return service.importFromUrl('org-1', {
    url: 'https://example.com/imported.png',
    name: 'imported.png',
  });
}

beforeEach(() => {
  mockSafeFetch.mockReset();
  mockSafeFetch.mockResolvedValue(imageResponse());
});

describe('FileService.importFromUrl — orphan storage-object cleanup', () => {
  it('removes the written object and rethrows when the File row cannot be saved', async () => {
    const saveError = new Error('DB down');
    const { service, writeBuffer, removeFile, saveGeneratedMedia } = makeService({
      saveGeneratedMedia: vi.fn().mockRejectedValue(saveError),
    });

    await expect(importImage(service)).rejects.toBe(saveError);

    expect(writeBuffer).toHaveBeenCalledOnce();
    expect(saveGeneratedMedia).toHaveBeenCalledOnce();
    expect(removeFile).toHaveBeenCalledOnce();
    expect(removeFile).toHaveBeenCalledWith(WRITTEN_PATH);
  });

  it('still surfaces the original save error when cleanup itself fails', async () => {
    const saveError = new Error('Folder foreign to org');
    const { service, removeFile } = makeService({
      saveGeneratedMedia: vi.fn().mockRejectedValue(saveError),
      removeFile: vi.fn().mockRejectedValue(new Error('S3 unreachable')),
    });
    const warn = vi.spyOn((service as any)._logger, 'warn').mockImplementation(() => undefined);

    await expect(importImage(service)).rejects.toBe(saveError);

    expect(removeFile).toHaveBeenCalledWith(WRITTEN_PATH);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('Failed to clean up imported object'),
    );
  });

  it('does not remove the object when the storage write itself fails', async () => {
    const writeError = new Error('Write failed');
    const { service, removeFile, saveGeneratedMedia } = makeService({
      writeBuffer: vi.fn().mockRejectedValue(writeError),
    });

    await expect(importImage(service)).rejects.toBe(writeError);

    expect(saveGeneratedMedia).not.toHaveBeenCalled();
    expect(removeFile).not.toHaveBeenCalled();
  });

  it('keeps the written object when the File row is saved', async () => {
    const { service, removeFile, saveGeneratedMedia } = makeService();

    await expect(importImage(service)).resolves.toMatchObject({ id: 'file-1' });

    expect(saveGeneratedMedia).toHaveBeenCalledOnce();
    expect(removeFile).not.toHaveBeenCalled();
  });
});
