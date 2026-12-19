import { describe, expect, it, vi } from 'vitest';
import { UsersController } from './users.controller';

describe('UsersController changePassword', () => {
  it('passes the resolved current session id to the password change service', async () => {
    const users = { changePassword: vi.fn().mockResolvedValue(undefined) };
    const auth = {
      getCurrentSessionId: vi.fn().mockResolvedValue('session-current'),
    };
    const controller = new UsersController(
      {} as any,
      {} as any,
      auth as any,
      {} as any,
      users as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any
    );

    await expect(
      controller.changePassword(
        { id: 'user-1' } as any,
        {
          currentPassword: 'current-password',
          newPassword: 'new-password',
        },
        {
          headers: {},
          cookies: { auth: 'legacy-jwt', refresh_token: 'refresh-1' },
        } as any
      )
    ).resolves.toEqual({ success: true });
    expect(auth.getCurrentSessionId).toHaveBeenCalledWith(
      'legacy-jwt',
      'refresh-1'
    );
    expect(users.changePassword).toHaveBeenCalledWith(
      'user-1',
      'current-password',
      'new-password',
      'session-current'
    );
  });
});
