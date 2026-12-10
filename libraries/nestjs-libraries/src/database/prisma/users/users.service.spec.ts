import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import { UsersService } from './users.service';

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
