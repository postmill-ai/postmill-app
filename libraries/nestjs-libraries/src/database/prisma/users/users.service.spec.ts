import { describe, expect, it, vi } from 'vitest';
import { UsersService } from './users.service';

const makeService = () => {
  const repository = { changePersonal: vi.fn().mockResolvedValue(undefined) };
  const files = { assertFileAvailable: vi.fn().mockResolvedValue(undefined) };
  const service = new UsersService(repository as never, {} as never, files as never);
  return { service, repository, files };
};

describe('UsersService.changePersonal picture ownership', () => {
  it('validates a supplied picture in the active organization before writing', async () => {
    const { service, repository, files } = makeService();
    const body = { picture: { id: 'file-1' } };

    await service.changePersonal('user-1', 'org-1', body as never);

    expect(files.assertFileAvailable).toHaveBeenCalledWith('org-1', 'file-1');
    expect(repository.changePersonal).toHaveBeenCalledWith('user-1', body);
  });

  it('does not write when picture validation rejects a foreign or deleted file', async () => {
    const { service, repository, files } = makeService();
    files.assertFileAvailable.mockRejectedValue(new Error('File not found'));

    await expect(
      service.changePersonal('user-1', 'org-1', { picture: { id: 'file-2' } } as never),
    ).rejects.toThrow('File not found');
    expect(repository.changePersonal).not.toHaveBeenCalled();
  });

  it('does not look up a file when the picture is omitted', async () => {
    const { service, files } = makeService();

    await service.changePersonal('user-1', 'org-1', { fullname: 'User' } as never);

    expect(files.assertFileAvailable).not.toHaveBeenCalled();
  });
});
