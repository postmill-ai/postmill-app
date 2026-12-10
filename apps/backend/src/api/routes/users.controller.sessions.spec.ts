import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthService as JwtService } from '@postmill-ai/helpers/auth/auth.service';
import { UsersController } from './users.controller';

const createController = () => {
  const auth = {
    getUserSessions: vi.fn(),
    revokeAllSessions: vi.fn().mockResolvedValue({ count: 1 }),
  };
  const controller = new UsersController(
    {} as any,
    {} as any,
    auth as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any
  );
  return { controller, auth };
};

const request = {
  headers: { auth: 'sid-bound-jwt' },
  cookies: {},
} as any;

describe('UsersController sessions', () => {
  beforeEach(() => {
    vi.spyOn(JwtService, 'verifyJWT').mockReturnValue({
      id: 'user-1',
      sid: 'session-current',
    } as any);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('lists sessions with the current session id from the access JWT', async () => {
    const { controller, auth } = createController();

    await controller.getSessions({ id: 'user-1' } as any, request);

    expect(JwtService.verifyJWT).toHaveBeenCalledWith('sid-bound-jwt');
    expect(auth.getUserSessions).toHaveBeenCalledWith(
      'user-1',
      'session-current'
    );
  });

  it('spares the sid-bound current session without a refresh cookie when revoking all others', async () => {
    const { controller, auth } = createController();

    await expect(
      controller.revokeAllSessions({ id: 'user-1' } as any, request)
    ).resolves.toEqual({ success: true });

    expect(JwtService.verifyJWT).toHaveBeenCalledWith('sid-bound-jwt');
    expect(auth.revokeAllSessions).toHaveBeenCalledWith(
      'user-1',
      'session-current'
    );
  });
});
