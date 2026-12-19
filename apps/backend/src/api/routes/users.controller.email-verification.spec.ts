import { describe, expect, it, vi } from 'vitest';
import { UsersController } from './users.controller';

describe('UsersController email verification', () => {
  it('requests a verification email for the acting account', async () => {
    const auth = {
      requestEmailVerification: vi
        .fn()
        .mockResolvedValue({ sent: true }),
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

    await expect(
      controller.requestEmailVerification({
        id: 'user-1',
        email: 'jane@acme.com',
        emailVerified: false,
      } as any)
    ).resolves.toEqual({ sent: true });
    expect(auth.requestEmailVerification).toHaveBeenCalledWith({
      id: 'user-1',
      email: 'jane@acme.com',
      emailVerified: false,
    });
  });
});
