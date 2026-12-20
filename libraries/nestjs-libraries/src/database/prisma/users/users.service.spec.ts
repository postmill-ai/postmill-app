import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import { UsersService } from './users.service';

const makeService = () => {
  const repository = {
    changePersonal: vi.fn().mockResolvedValue(undefined),
    getPersonal: vi.fn().mockResolvedValue({ picture: { id: 'kept-file' } }),
  };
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

  it('saves profile changes from another org without revalidating an unchanged picture', async () => {
    const { service, repository, files } = makeService();
    files.assertFileAvailable.mockRejectedValue(new Error('File not found'));
    const body = { fullname: 'Renamed', picture: { id: 'kept-file' } };

    await service.changePersonal('user-1', 'org-2', body as never);

    expect(repository.getPersonal).toHaveBeenCalledWith('user-1');
    expect(files.assertFileAvailable).not.toHaveBeenCalled();
    expect(repository.changePersonal).toHaveBeenCalledWith('user-1', body);
  });

  it('does not look up a file when the picture is omitted', async () => {
    const { service, files } = makeService();

    await service.changePersonal('user-1', 'org-1', { fullname: 'User' } as never);

    expect(files.assertFileAvailable).not.toHaveBeenCalled();
  });
});

describe('UsersService password changes', () => {
  let repository: Record<string, ReturnType<typeof vi.fn>>;
  let service: UsersService;

  beforeEach(() => {
    repository = {
      getUserById: vi.fn().mockResolvedValue({
        id: 'user-1',
        password: 'current-hash',
      }),
      updatePassword: vi.fn().mockResolvedValue({ id: 'user-1' }),
      revokeAllSessionsExcept: vi.fn().mockResolvedValue({ count: 2 }),
      revokeAllUserSessions: vi.fn().mockResolvedValue({ count: 2 }),
    };
    service = new UsersService(repository as any, {} as any);
    vi.spyOn(AuthService, 'comparePassword').mockReturnValue(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('revokes every session except the current one after changing the password', async () => {
    await expect(
      service.changePassword(
        'user-1',
        'current-password',
        'new-password',
        'session-current'
      )
    ).resolves.toEqual({ id: 'user-1' });
    expect(repository.updatePassword).toHaveBeenCalledWith(
      'user-1',
      'new-password'
    );
    expect(repository.revokeAllSessionsExcept).toHaveBeenCalledWith(
      'user-1',
      'session-current'
    );
    expect(repository.revokeAllUserSessions).not.toHaveBeenCalled();
    expect(repository.updatePassword.mock.invocationCallOrder[0]).toBeLessThan(
      repository.revokeAllSessionsExcept.mock.invocationCallOrder[0]
    );
  });

  it('revokes all sessions when a legacy JWT has no current session id', async () => {
    await service.changePassword('user-1', 'current-password', 'new-password');

    expect(repository.revokeAllUserSessions).toHaveBeenCalledWith('user-1');
    expect(repository.revokeAllSessionsExcept).not.toHaveBeenCalled();
  });

  it('does not revoke sessions when the current password is incorrect', async () => {
    vi.mocked(AuthService.comparePassword).mockReturnValue(false);

    await expect(
      service.changePassword(
        'user-1',
        'wrong-password',
        'new-password',
        'session-current'
      )
    ).rejects.toThrow('Current password is incorrect');
    expect(repository.updatePassword).not.toHaveBeenCalled();
    expect(repository.revokeAllSessionsExcept).not.toHaveBeenCalled();
    expect(repository.revokeAllUserSessions).not.toHaveBeenCalled();

  });
});
