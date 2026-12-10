import { describe, expect, it, vi } from 'vitest';
import { SignatureService } from './signature.service';

const makeService = () => {
  const repository = { createOrUpdateSignature: vi.fn().mockResolvedValue({ id: 'sig-1' }) };
  const files = { assertFileAvailable: vi.fn().mockResolvedValue(undefined) };
  const service = new SignatureService(repository as never, files as never);
  return { service, repository, files };
};

describe('SignatureService picture ownership', () => {
  it.each([undefined, 'sig-1'])('validates picture ownership before create/update (id=%s)', async (id) => {
    const { service, repository, files } = makeService();
    const signature = { content: 'Signature', pictureId: 'file-1' };

    await service.createOrUpdateSignature('org-1', signature as never, id);

    expect(files.assertFileAvailable).toHaveBeenCalledWith('org-1', 'file-1');
    expect(repository.createOrUpdateSignature).toHaveBeenCalledWith('org-1', signature, id);
  });

  it('does not mutate a signature when picture validation fails', async () => {
    const { service, repository, files } = makeService();
    files.assertFileAvailable.mockRejectedValue(new Error('File not found'));

    await expect(
      service.createOrUpdateSignature('org-1', { content: 'Signature', pictureId: 'file-2' } as never),
    ).rejects.toThrow('File not found');
    expect(repository.createOrUpdateSignature).not.toHaveBeenCalled();
  });

  it('allows clearing the picture without a file lookup', async () => {
    const { service, files } = makeService();

    await service.createOrUpdateSignature('org-1', { content: 'Signature', pictureId: null } as never);

    expect(files.assertFileAvailable).not.toHaveBeenCalled();
  });
});
