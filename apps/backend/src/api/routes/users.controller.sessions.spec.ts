import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UsersController } from './users.controller';

const createController = () => {
  const auth = {
    getCurrentSessionId: vi.fn().mockResolvedValue('session-current'),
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
    vi.clearAllMocks();
  });

  it('lists sessions with the current session id from the access JWT', async () => {
    const { controller, auth } = createController();

    await controller.getSessions({ id: 'user-1' } as any, request);

    expect(auth.getCurrentSessionId).toHaveBeenCalledWith(
      'sid-bound-jwt',
      undefined
    );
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

    expect(auth.getCurrentSessionId).toHaveBeenCalledWith(
      'sid-bound-jwt',
      undefined
    );
    expect(auth.revokeAllSessions).toHaveBeenCalledWith(
      'user-1',
      'session-current'
    );
  });
});
