import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { NextFunction, Request, Response } from 'express';

vi.mock('@postmill-ai/helpers/subdomain/subdomain.management', () => ({
  getCookieUrlFromDomain: () => 'localhost',
}));

vi.mock('@postmill-ai/nestjs-libraries/auth/auth-context.resolver', () => ({
  AuthContextResolver: class {},
}));

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/users/users.service', () => ({
  UsersService: class {},
}));

vi.mock('@postmill-ai/nestjs-libraries/services/exception.filter', () => ({
  HttpForbiddenException: class HttpForbiddenException extends Error {
    constructor() {
      super('Forbidden');
    }
  },
}));

import { AuthMiddleware, removeAuth } from './auth.middleware';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import { HttpForbiddenException } from '@postmill-ai/nestjs-libraries/services/exception.filter';

type MockResponse = Response & {
  cookie: ReturnType<typeof vi.fn>;
  header: ReturnType<typeof vi.fn>;
  status: ReturnType<typeof vi.fn>;
  json: ReturnType<typeof vi.fn>;
};

function mockRes() {
  return {
    cookie: vi.fn().mockReturnThis(),
    header: vi.fn().mockReturnThis(),
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  } as unknown as MockResponse;
}

function mockReq(overrides: Record<string, unknown> = {}) {
  return {
    headers: {},
    cookies: {},
    ...overrides,
  } as unknown as Request;
}

describe('auth cookie flags (M1)', () => {
  const originalNotSecured = process.env.NOT_SECURED;
  const originalNodeEnv = process.env.NODE_ENV;

  afterEach(() => {
    if (originalNotSecured === undefined) {
      delete process.env.NOT_SECURED;
    } else {
      process.env.NOT_SECURED = originalNotSecured;
    }
    process.env.NODE_ENV = originalNodeEnv;
  });

  it('removeAuth keeps Secure/httpOnly/sameSite when NOT_SECURED is set but NODE_ENV is production', () => {
    process.env.NOT_SECURED = 'true';
    process.env.NODE_ENV = 'production';
    const res = mockRes();

    removeAuth(res);

    expect(res.cookie).toHaveBeenCalledWith(
      'auth',
      '',
      expect.objectContaining({ secure: true, httpOnly: true, sameSite: 'none' })
    );
    expect(res.header).toHaveBeenCalledWith('logout', 'true');
  });

  it('removeAuth relaxes the flags only when NOT_SECURED and NODE_ENV=development', () => {
    process.env.NOT_SECURED = 'true';
    process.env.NODE_ENV = 'development';
    const res = mockRes();

    removeAuth(res);

    const options = res.cookie.mock.calls[0][2] as Record<string, unknown>;
    expect(options.secure).toBeUndefined();
    expect(options.httpOnly).toBeUndefined();
    expect(options.sameSite).toBeUndefined();
  });

  it('removeAuth keeps the flags when NOT_SECURED=false in development', () => {
    process.env.NOT_SECURED = 'false';
    process.env.NODE_ENV = 'development';
    const res = mockRes();

    removeAuth(res);

    expect(res.cookie).toHaveBeenCalledWith(
      'auth',
      '',
      expect.objectContaining({ secure: true, httpOnly: true, sameSite: 'none' })
    );
  });

  it('removeAuth sets the flags when NOT_SECURED is unset', () => {
    delete process.env.NOT_SECURED;
    process.env.NODE_ENV = 'development';
    const res = mockRes();

    removeAuth(res);

    expect(res.cookie).toHaveBeenCalledWith(
      'auth',
      '',
      expect.objectContaining({ secure: true, httpOnly: true, sameSite: 'none' })
    );
  });
});

describe('AuthMiddleware', () => {
  const originalNotSecured = process.env.NOT_SECURED;
  const originalNodeEnv = process.env.NODE_ENV;
  let resolver: { resolve: ReturnType<typeof vi.fn> };
  let usersService: { extendSession: ReturnType<typeof vi.fn> };
  let middleware: AuthMiddleware;
  let next: NextFunction;

  beforeEach(() => {
    resolver = { resolve: vi.fn() };
    usersService = { extendSession: vi.fn().mockResolvedValue({ count: 1 }) };
    middleware = new AuthMiddleware(resolver as any, usersService as any);
    next = vi.fn();
  });

  afterEach(() => {
    if (originalNotSecured === undefined) {
      delete process.env.NOT_SECURED;
    } else {
      process.env.NOT_SECURED = originalNotSecured;
    }
    process.env.NODE_ENV = originalNodeEnv;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('throws HttpForbiddenException and clears the auth cookie when no auth is present', async () => {
    process.env.NOT_SECURED = 'true';
    process.env.NODE_ENV = 'production';
    const req = mockReq();
    const res = mockRes();

    await expect(middleware.use(req, res, next)).rejects.toBeInstanceOf(
      HttpForbiddenException
    );
    expect(next).not.toHaveBeenCalled();
    expect(res.cookie).toHaveBeenCalledWith(
      'auth',
      '',
      expect.objectContaining({ secure: true, sameSite: 'none' })
    );
    expect(res.header).toHaveBeenCalledWith('logout', 'true');
  });

  it('throws HttpForbiddenException when the resolver rejects the context', async () => {
    resolver.resolve.mockResolvedValue({ ok: false });
    const req = mockReq({ headers: { auth: 'bad-jwt' } });
    const res = mockRes();

    await expect(middleware.use(req, res, next)).rejects.toBeInstanceOf(
      HttpForbiddenException
    );
    expect(next).not.toHaveBeenCalled();
  });

  it('returns NO_WORKSPACE without clearing a valid session when no org is resolved', async () => {
    resolver.resolve.mockResolvedValue({
      ok: false,
      reason: 'no_org',
      user: { id: 'user-1' },
    });
    const req = mockReq({ headers: { auth: 'valid-jwt' } });
    const res = mockRes();

    await middleware.use(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({
      statusCode: 403,
      error: 'NO_WORKSPACE',
      message: 'Your account is not a member of an active workspace',
    });
    expect(res.cookie).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  it('allows invite acceptance when no org is resolved', async () => {
    resolver.resolve.mockResolvedValue({
      ok: false,
      reason: 'no_org',
      user: { id: 'user-1' },
    });
    const req = mockReq({ headers: { auth: 'valid-jwt' }, path: '/user/join-org' });
    const res = mockRes();

    await middleware.use(req, res, next);

    expect((req as any).user).toEqual({ id: 'user-1' });
    expect((req as any).actorUser).toEqual({ id: 'user-1' });
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
  });

  it('does not re-issue a cookie when the token is far from expiry', async () => {
    resolver.resolve.mockResolvedValue({
      ok: true,
      context: {
        user: { id: 'user-1' },
        actor: { id: 'admin-1' },
        org: { id: 'org-1' },
        impersonated: false,
        expiresAt: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60,
      },
    });
    const req = mockReq({ headers: { auth: 'jwt' } });
    const res = mockRes();

    await middleware.use(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.cookie).not.toHaveBeenCalled();
  });

  // M1: the sliding re-issue write must keep Secure/httpOnly/sameSite even when a
  // stray prod NOT_SECURED is present (dev-only relaxation).
  it('re-issues the auth cookie with Secure flags in production even when NOT_SECURED is set', async () => {
    process.env.NOT_SECURED = 'true';
    process.env.NODE_ENV = 'production';
    const signJWT = vi.spyOn(AuthService, 'signJWT').mockReturnValue('renewed-jwt');
    resolver.resolve.mockResolvedValue({
      ok: true,
      context: {
        user: { id: 'user-1' },
        actor: { id: 'admin-1' },
        org: { id: 'org-1' },
        impersonated: false,
        sessionId: 'session-1',
        expiresAt: Math.floor(Date.now() / 1000),
      },
    });
    const req = mockReq({ headers: { auth: 'jwt' } });
    const res = mockRes();

    await middleware.use(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(signJWT).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'user-1', sid: 'session-1' }),
    );
    expect(res.cookie).toHaveBeenCalledWith(
      'auth',
      'renewed-jwt',
      expect.objectContaining({ secure: true, httpOnly: true, sameSite: 'none' })
    );
    // Sliding re-issue also rotates the CSRF token.
    expect(res.cookie).toHaveBeenCalledWith(
      'csrf_token',
      expect.any(String),
      expect.objectContaining({ secure: true, sameSite: 'none' })
    );
  });

  it('renews and extends a session near expiry even when the JWT has 20 days left', async () => {
    const now = new Date('2026-01-01T00:00:00Z');
    vi.useFakeTimers();
    vi.setSystemTime(now);
    vi.spyOn(AuthService, 'signJWT').mockReturnValue('renewed-jwt');
    resolver.resolve.mockResolvedValue({
      ok: true,
      context: {
        user: { id: 'user-1' },
        org: { id: 'org-1' },
        impersonated: false,
        sessionId: 'session-1',
        expiresAt: Math.floor(now.getTime() / 1000) + 20 * 24 * 60 * 60,
        sessionExpiresAt: now.getTime() + 24 * 60 * 60 * 1000,
      },
    });
    const req = mockReq({ headers: { auth: 'jwt' } });
    const res = mockRes();

    await middleware.use(req, res, next);

    expect(usersService.extendSession).toHaveBeenCalledWith(
      'user-1',
      'session-1',
      new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000)
    );
    expect(res.cookie).toHaveBeenCalledWith(
      'auth',
      'renewed-jwt',
      expect.any(Object)
    );
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('does not issue a renewed JWT when guarded session extension fails', async () => {
    const signJWT = vi.spyOn(AuthService, 'signJWT');
    usersService.extendSession.mockResolvedValue({ count: 0 });
    resolver.resolve.mockResolvedValue({
      ok: true,
      context: {
        user: { id: 'user-1' },
        org: { id: 'org-1' },
        impersonated: false,
        sessionId: 'session-1',
        expiresAt: Math.floor(Date.now() / 1000),
        sessionExpiresAt: Date.now() + 60_000,
      },
    });
    const req = mockReq({ headers: { auth: 'jwt' } });
    const res = mockRes();

    await middleware.use(req, res, next);

    expect(signJWT).not.toHaveBeenCalled();
    expect(res.cookie).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('does not sliding-renew a legacy token with no session binding', async () => {
    resolver.resolve.mockResolvedValue({
      ok: true,
      context: {
        user: { id: 'user-1' },
        org: { id: 'org-1' },
        impersonated: false,
        expiresAt: Math.floor(Date.now() / 1000),
      },
    });
    const req = mockReq({ headers: { auth: 'legacy-jwt' } });
    const res = mockRes();

    await middleware.use(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.cookie).not.toHaveBeenCalled();
  });

  it('skips re-issue entirely for impersonated contexts', async () => {
    resolver.resolve.mockResolvedValue({
      ok: true,
      context: {
        user: { id: 'user-1' },
        actor: { id: 'admin-1' },
        org: { id: 'org-1' },
        impersonated: true,
        expiresAt: Math.floor(Date.now() / 1000),
      },
    });
    const req = mockReq({ headers: { auth: 'jwt' } });
    const res = mockRes();

    await middleware.use(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.cookie).not.toHaveBeenCalled();
    expect((req as any).user).toEqual({ id: 'user-1' });
    expect((req as any).actorUser).toEqual({ id: 'admin-1' });
  });
});
