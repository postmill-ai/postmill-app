import 'reflect-metadata';
import { describe, it, expect, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import { AuthContextResolver } from './auth-context.resolver';
import { AuthService, JWT_PURPOSE } from '@postmill-ai/helpers/auth/auth.service';

/**
 * KAN-863 end-to-end: real signed tokens through the real verifier.
 * The mocked-payload spec next door covers branch logic; this one proves the
 * actual bytes a reset/activation link carries cannot authenticate a session.
 */
const makeUser = () => ({
  id: 'user-1',
  email: 'user@example.com',
  activated: true,
  isSuperAdmin: false,
  password: 'hashed',
});

const makeResolver = () => {
  const users = { getUserById: vi.fn().mockResolvedValue(makeUser()) } as any;
  const orgs = {
    getUserOrg: vi.fn(),
    getOrgsByUserId: vi.fn().mockResolvedValue([
      {
        id: 'org-1',
        name: 'Org',
        createdAt: new Date(),
        users: [
          {
            disabled: false,
            roleId: 'role-1',
            roleRef: { key: 'member' },
            userId: 'user-1',
          },
        ],
      },
    ]),
  } as any;
  return { resolver: new AuthContextResolver(users, orgs), users };
};

describe('AuthContextResolver — real JWT purposes (KAN-863)', () => {
  const secret = process.env.JWT_SECRET as string;

  it('accepts a real session token', async () => {
    const { resolver } = makeResolver();
    const token = AuthService.signJWT(
      { id: 'user-1', activated: true },
      JWT_PURPOSE.session
    );

    const result = await resolver.resolve({ jwt: token });

    expect(result.ok).toBe(true);
  });

  it('rejects a real password-reset token', async () => {
    const { resolver, users } = makeResolver();
    const token = AuthService.signJWT(
      { id: 'user-1', fingerprint: 'abc' },
      JWT_PURPOSE.passwordReset
    );

    const result = await resolver.resolve({ jwt: token });

    expect(result).toEqual({ ok: false, reason: 'invalid_jwt' });
    expect(users.getUserById).not.toHaveBeenCalled();
  });

  it('rejects a real activation token', async () => {
    const { resolver, users } = makeResolver();
    const token = AuthService.signJWT(
      { id: 'user-1', email: 'user@example.com', activated: false },
      JWT_PURPOSE.activation
    );

    const result = await resolver.resolve({ jwt: token });

    expect(result).toEqual({ ok: false, reason: 'invalid_jwt' });
    expect(users.getUserById).not.toHaveBeenCalled();
  });

  it('rejects the real legacy reset-token shape (purpose-less + expires)', async () => {
    const { resolver } = makeResolver();
    const token = jwt.sign(
      {
        id: 'user-1',
        expires: '2099-01-01 00:00:00',
      },
      secret,
      { expiresIn: '1d' }
    );

    const result = await resolver.resolve({ jwt: token });

    expect(result).toEqual({ ok: false, reason: 'invalid_jwt' });
  });

  it('accepts a real legacy session-token shape during the migration window', async () => {
    const { resolver } = makeResolver();
    const token = jwt.sign(
      { id: 'user-1', activated: true, email: 'user@example.com' },
      secret,
      { expiresIn: '1d' }
    );

    const result = await resolver.resolve({ jwt: token });

    expect(result.ok).toBe(true);
  });
});
