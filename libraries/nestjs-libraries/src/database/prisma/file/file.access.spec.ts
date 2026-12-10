import { BadRequestException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { FileService } from './file.service';

const makeService = (file: unknown) => {
  const repository = { getFileById: vi.fn().mockResolvedValue(file) };
  const service = new FileService(repository as never, {} as never);
  return { service, repository };
};

describe('FileService.assertFileAvailable', () => {
  it('accepts a live file resolved in the active organization', async () => {
    const { service, repository } = makeService({ id: 'file-1', deletedAt: null });

    await expect(service.assertFileAvailable('org-1', 'file-1')).resolves.toBeUndefined();
    expect(repository.getFileById).toHaveBeenCalledWith('org-1', 'file-1');
  });

  it.each([null, { id: 'file-1', deletedAt: new Date() }])(
    'rejects a missing or soft-deleted file: %j',
    async (file) => {
      const { service } = makeService(file);

      await expect(service.assertFileAvailable('org-1', 'file-1')).rejects.toThrow(
        BadRequestException,
      );
    },
  );
});
