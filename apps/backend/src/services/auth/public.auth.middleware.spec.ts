import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Mock } from 'vitest';
import { HttpStatus } from '@nestjs/common';
import type { Request, Response } from 'express';
import * as crypto from 'crypto';

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/oauth/oauth.service', () => ({
  OAuthService: class {},
}));

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/api-keys/api-keys.service', () => ({
  ApiKeysService: class {},
}));

vi.mock('@postmill-ai/nestjs-libraries/services/exception.filter', () => ({
  HttpForbiddenException: class HttpForbiddenException extends Error {
    constructor() {
      super('Forbidden');
    }
  },
}));

vi.mock('@postmill-ai/helpers/subdomain/subdomain.management', () => ({
  getCookieUrlFromDomain: () => 'localhost',
}));

import { PublicAuthMiddleware } from './public.auth.middleware';
import { CsrfMiddleware } from './csrf.middleware';
import { HttpForbiddenException } from '@postmill-ai/nestjs-libraries/services/exception.filter';

const sha256 = (value: string) =>
  crypto.createHash('sha256').update(value).digest('hex');

type PublicRequest = Request & {
  org: { id?: string; users: { users: { role: string } }[] };
  user: unknown;
};

type MockResponse = Response & {
  status: Mock<(code: number) => MockResponse>;
  json: Mock<(body: unknown) => MockResponse>;
};

function mockRes() {
  return {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  } as unknown as MockResponse;
}

function mockReq(
  authorization?: string,
  method = 'GET',
  cookies?: Record<string, string>,
  path = '/public/v1/posts'
) {
  return {
    method,
    path,
    headers: authorization ? { authorization } : {},
    cookies: cookies || {},
  } as unknown as PublicRequest;
}

function makeApiKey(overrides: Record<string, unknown> = {}) {
  return {
    id: 'key-1',
    organizationId: 'org-1',
    organization: {
      id: 'org-1',
      name: 'Org One',
      subscription: { subscriptionTier: 'PRO', totalChannels: 10, isLifetime: false },
    },
    user: {
      id: 'user-1',
      email: 'user@example.com',
      isSuperAdmin: false,
      organizations: [
        {
          organizationId: 'org-1',
          userId: 'user-1',
          roleId: 'role-admin',
          roleRef: { id: 'role-admin', key: 'admin' },
        },
      ],
    },
    ...overrides,
  };
}

function makeOAuthGrant(overrides: Record<string, unknown> = {}) {
  return {
    organizationId: 'org-1',
    scope: 'mcp:read',
    organization: { id: 'org-1', subscription: { subscriptionTier: 'PRO' } },
    user: {
      id: 'user-1',
      organizations: [
        {
          organizationId: 'org-1',
          roleId: 'role-member',
          roleRef: { id: 'role-member', key: 'member' },
        },
      ],
    },
    ...overrides,
  };
}

describe('PublicAuthMiddleware', () => {
  let oauthService: { getOrgByOAuthToken: ReturnType<typeof vi.fn> };
  let apiKeysService: {
    findActiveByHash: ReturnType<typeof vi.fn>;
    touchLastUsed: ReturnType<typeof vi.fn>;
  };
  let authContextResolver: { resolve: ReturnType<typeof vi.fn> };
  let middleware: PublicAuthMiddleware;
  let next: Mock<(err?: unknown) => void>;
  const originalStripeKey = process.env.STRIPE_PUBLISHABLE_KEY;

  beforeEach(() => {
    delete process.env.STRIPE_PUBLISHABLE_KEY;
    oauthService = { getOrgByOAuthToken: vi.fn() };
    apiKeysService = {
      findActiveByHash: vi.fn(),
      touchLastUsed: vi.fn().mockResolvedValue({ count: 1 }),
    };
    authContextResolver = { resolve: vi.fn() };
    next = vi.fn<(err?: unknown) => void>();
    middleware = new PublicAuthMiddleware(
      oauthService as unknown as ConstructorParameters<typeof PublicAuthMiddleware>[0],
      apiKeysService as unknown as ConstructorParameters<typeof PublicAuthMiddleware>[1],
      authContextResolver as unknown as ConstructorParameters<typeof PublicAuthMiddleware>[2],
    );
  });

  afterEach(() => {
    if (originalStripeKey === undefined) {
      delete process.env.STRIPE_PUBLISHABLE_KEY;
    } else {
      process.env.STRIPE_PUBLISHABLE_KEY = originalStripeKey;
    }
  });

  it('returns 401 when neither an Authorization header nor a session cookie is present', async () => {
    const req = mockReq();
    const res = mockRes();

    await middleware.use(req, res, next);

    expect(res.status).toHaveBeenCalledWith(HttpStatus.UNAUTHORIZED);
    expect(res.json).toHaveBeenCalledWith({ msg: 'No credentials found' });
    expect(next).not.toHaveBeenCalled();
    expect(apiKeysService.findActiveByHash).not.toHaveBeenCalled();
    expect(authContextResolver.resolve).not.toHaveBeenCalled();
  });

  describe('dual auth — dashboard session cookie', () => {
    it('resolves a valid session cookie and stamps authSource=cookie', async () => {
      const user = { id: 'user-1', email: 'u@example.com' };
      const org = { id: 'org-1', users: [{ roleRef: { key: 'owner' } }] };
      authContextResolver.resolve.mockResolvedValue({
        ok: true,
        context: { user, actor: user, org, impersonated: false },
      });
      const req = mockReq(undefined, 'GET', { auth: 'session-jwt', showorg: 'org-1' });
      const res = mockRes();

      await middleware.use(req, res, next);

      expect(authContextResolver.resolve).toHaveBeenCalledWith({
        jwt: 'session-jwt',
        showOrgId: 'org-1',
        impersonateOrgUserId: undefined,
      });
      expect((req as any).user).toBe(user);
      expect((req as any).actorUser).toBe(user);
      expect((req as any).org).toBe(org);
      expect((req as any).authSource).toBe('cookie');
      expect(next).toHaveBeenCalledTimes(1);
    });

    it('honors the impersonate cookie like the app AuthMiddleware', async () => {
      authContextResolver.resolve.mockResolvedValue({
        ok: true,
        context: {
          user: { id: 'u2' },
          actor: { id: 'admin-1' },
          org: { id: 'org-2' },
          impersonated: true,
        },
      });
      const req = mockReq(undefined, 'GET', { auth: 'session-jwt', impersonate: 'u2' });
      const res = mockRes();

      await middleware.use(req, res, next);

      expect(authContextResolver.resolve).toHaveBeenCalledWith(
        expect.objectContaining({ impersonateOrgUserId: 'u2' }),
      );
      expect((req as any).user).toEqual({ id: 'u2' });
      expect((req as any).actorUser).toEqual({ id: 'admin-1' });
      expect(next).toHaveBeenCalledTimes(1);
    });

    it('returns 401 on an invalid session without touching the API-key path', async () => {
      authContextResolver.resolve.mockResolvedValue({
        ok: false,
        reason: 'invalid_jwt',
      });
      const req = mockReq(undefined, 'GET', { auth: 'bad-jwt' });
      const res = mockRes();

      await middleware.use(req, res, next);

      expect(res.status).toHaveBeenCalledWith(HttpStatus.UNAUTHORIZED);
      expect(res.json).toHaveBeenCalledWith({ msg: 'Invalid session' });
      expect(next).not.toHaveBeenCalled();
      expect(apiKeysService.findActiveByHash).not.toHaveBeenCalled();
    });

    it('an explicit Authorization header always wins over the cookie', async () => {
      apiKeysService.findActiveByHash.mockResolvedValue(makeApiKey());
      const req = mockReq('pm_live_validkey', 'GET', { auth: 'session-jwt' });
      const res = mockRes();

      await middleware.use(req, res, next);

      expect(authContextResolver.resolve).not.toHaveBeenCalled();
      expect((req as any).authSource).toBe('api-key');
      expect(next).toHaveBeenCalledTimes(1);
    });
  });

  it('returns 401 "Invalid API key" when findActiveByHash returns null (revoked/expired/unknown)', async () => {
    apiKeysService.findActiveByHash.mockResolvedValue(null);
    const req = mockReq('pm_live_revokedkey');
    const res = mockRes();

    await middleware.use(req, res, next);

    expect(apiKeysService.findActiveByHash).toHaveBeenCalledWith(
      sha256('pm_live_revokedkey'),
    );
    expect(res.status).toHaveBeenCalledWith(HttpStatus.UNAUTHORIZED);
    expect(res.json).toHaveBeenCalledWith({ msg: 'Invalid API key' });
    expect(next).not.toHaveBeenCalled();
  });

  it('sets req.org with the user\'s actual UserOrganization role and req.user on a valid key', async () => {
    const apiKey = makeApiKey({
      user: {
        id: 'user-1',
        isSuperAdmin: true, // must NOT win over the real membership role
        organizations: [
          {
            organizationId: 'org-1',
            userId: 'user-1',
            roleId: 'role-admin',
            roleRef: { id: 'role-admin', key: 'admin' },
          },
        ],
      },
    });
    apiKeysService.findActiveByHash.mockResolvedValue(apiKey);
    const req = mockReq('pm_live_goodkey');
    const res = mockRes();

    await middleware.use(req, res, next);

    expect(res.status).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
    expect(req.org.id).toBe('org-1');
    expect(req.org.users[0].users.role).toBe('admin');
    expect(req.org.users[0].users.role).not.toBe('owner');
    expect(req.user).toBe(apiKey.user);
    expect(apiKeysService.touchLastUsed).toHaveBeenCalledWith('key-1', 'org-1');
  });

  it('uses the membership of the key\'s org, not another org the user belongs to', async () => {
    const apiKey = makeApiKey({
      user: {
        id: 'user-1',
        isSuperAdmin: false,
        organizations: [
          { organizationId: 'other-org', userId: 'user-1', roleId: 'role-owner', roleRef: { id: 'role-owner', key: 'owner' } },
          { organizationId: 'org-1', userId: 'user-1', roleId: 'role-member', roleRef: { id: 'role-member', key: 'member' } },
        ],
      },
    });
    apiKeysService.findActiveByHash.mockResolvedValue(apiKey);
    const req = mockReq('pm_live_goodkey');
    const res = mockRes();

    await middleware.use(req, res, next);

    expect(req.org.users[0].users.role).toBe('member');
    expect(next).toHaveBeenCalled();
  });

  it.each([
    ['removed', []],
    [
      'disabled',
      [
        {
          organizationId: 'org-1',
          userId: 'user-1',
          disabled: true,
          roleId: 'role-admin',
          roleRef: { id: 'role-admin', key: 'admin' },
        },
      ],
    ],
    [
      'only in another org',
      [
        {
          organizationId: 'org-2',
          userId: 'user-1',
          disabled: false,
          roleId: 'role-owner',
          roleRef: { id: 'role-owner', key: 'owner' },
        },
      ],
    ],
  ])(
    'fails closed with 401 when the membership is %s, even for a super admin',
    async (_name, organizations) => {
      const apiKey = makeApiKey({
        user: { id: 'user-1', isSuperAdmin: true, organizations },
      });
      apiKeysService.findActiveByHash.mockResolvedValue(apiKey);
      const req = mockReq('pm_live_goodkey');
      const res = mockRes();

      await middleware.use(req, res, next);

      expect(res.status).toHaveBeenCalledWith(HttpStatus.UNAUTHORIZED);
      expect(res.json).toHaveBeenCalledWith({ msg: 'Invalid API key' });
      expect(next).not.toHaveBeenCalled();
      expect(apiKeysService.touchLastUsed).not.toHaveBeenCalled();
    },
  );

  it('routes a read (GET) pos_ token through OAuthService and maps to the granting user\'s real org role', async () => {
    const grantingUser = {
      id: 'user-1',
      organizations: [
        {
          organizationId: 'org-1',
          roleId: 'role-member',
          roleRef: { id: 'role-member', key: 'member' },
        },
      ],
    };
    oauthService.getOrgByOAuthToken.mockResolvedValue({
      organizationId: 'org-1',
      scope: 'mcp:read',
      organization: { id: 'org-1', subscription: { subscriptionTier: 'PRO' } },
      user: grantingUser,
    });
    const req = mockReq('pos_oauthtoken', 'GET');
    const res = mockRes();

    await middleware.use(req, res, next);

    expect(oauthService.getOrgByOAuthToken).toHaveBeenCalledWith('pos_oauthtoken');
    expect(apiKeysService.findActiveByHash).not.toHaveBeenCalled();
    // No longer hard-coded SUPERADMIN — the real membership role is used.
    expect(req.org.users[0].users.role).toBe('member');
    expect((req as any).user).toMatchObject({ id: 'user-1' });
    expect(req.user).toBe(grantingUser);
    expect((req as any).oauthScopes).toEqual(['mcp:read']);
    expect(next).toHaveBeenCalled();
  });

  it('returns 401 for a pos_ token whose granting membership was removed', async () => {
    oauthService.getOrgByOAuthToken.mockResolvedValue({
      organizationId: 'org-1',
      scope: 'mcp:read',
      organization: { id: 'org-1', subscription: { subscriptionTier: 'PRO' } },
      user: {
        id: 'user-1',
        organizations: [
          // Still a member elsewhere — must not authenticate this org's token.
          { organizationId: 'other-org', roleId: 'role-owner', roleRef: { id: 'role-owner', key: 'owner' } },
        ],
      },
    });
    const req = mockReq('pos_stale', 'GET');
    const res = mockRes();

    await middleware.use(req, res, next);

    expect(res.status).toHaveBeenCalledWith(HttpStatus.UNAUTHORIZED);
    expect(res.json).toHaveBeenCalledWith({ msg: 'Invalid OAuth token' });
    expect(next).not.toHaveBeenCalled();
    expect((req as any).org).toBeUndefined();
  });

  it('returns 401 for a pos_ token whose granting membership is disabled', async () => {
    oauthService.getOrgByOAuthToken.mockResolvedValue({
      organizationId: 'org-1',
      scope: 'mcp:read',
      organization: { id: 'org-1', subscription: { subscriptionTier: 'PRO' } },
      user: {
        id: 'user-1',
        organizations: [
          { organizationId: 'org-1', roleId: 'role-member', roleRef: { id: 'role-member', key: 'member' }, disabled: true },
        ],
      },
    });
    const req = mockReq('pos_disabled', 'GET');
    const res = mockRes();

    await middleware.use(req, res, next);

    expect(res.status).toHaveBeenCalledWith(HttpStatus.UNAUTHORIZED);
    expect(res.json).toHaveBeenCalledWith({ msg: 'Invalid OAuth token' });
    expect(next).not.toHaveBeenCalled();
  });

  it('rejects a read-only pos_ token on a write route with 403', async () => {
    oauthService.getOrgByOAuthToken.mockResolvedValue({
      organizationId: 'org-1',
      scope: 'mcp:read',
      organization: { id: 'org-1', subscription: { subscriptionTier: 'PRO' } },
      user: {
        id: 'user-1',
        organizations: [
          { organizationId: 'org-1', roleId: 'role-admin', roleRef: { id: 'role-admin', key: 'admin' } },
        ],
      },
    });
    const req = mockReq('pos_readonly', 'POST');
    const res = mockRes();

    await middleware.use(req, res, next);

    expect(res.status).toHaveBeenCalledWith(HttpStatus.FORBIDDEN);
    expect(res.json).toHaveBeenCalledWith({
      msg: 'Insufficient OAuth scope: mcp:posts:write required',
    });
    expect(next).not.toHaveBeenCalled();
  });

  it('allows a pos_ token with mcp:posts:write on a write route and maps the real role', async () => {
    oauthService.getOrgByOAuthToken.mockResolvedValue({
      organizationId: 'org-1',
      scope: 'mcp:read mcp:posts:write',
      organization: { id: 'org-1', subscription: { subscriptionTier: 'PRO' } },
      user: {
        id: 'user-1',
        organizations: [
          { organizationId: 'org-1', roleId: 'role-admin', roleRef: { id: 'role-admin', key: 'admin' } },
        ],
      },
    });
    const req = mockReq('pos_writer', 'POST');
    const res = mockRes();

    await middleware.use(req, res, next);

    expect(res.status).not.toHaveBeenCalled();
    expect(req.org.users[0].users.role).toBe('admin');
    expect((req as any).oauthScopes).toEqual(['mcp:read', 'mcp:posts:write']);
    expect(next).toHaveBeenCalled();
  });

  // Some public GETs are writes: they start a flow or persist state. The HTTP
  // verb alone is not the privilege boundary for a pos_ OAuth token.
  describe('write-like public GET routes', () => {
    const oauthToken = (scope: string) => ({
      organizationId: 'org-1',
      scope,
      organization: { id: 'org-1', subscription: { subscriptionTier: 'PRO' } },
      user: {
        id: 'user-1',
        organizations: [
          {
            organizationId: 'org-1',
            roleId: 'role-admin',
            roleRef: { id: 'role-admin', key: 'admin' },
          },
        ],
      },
    });

    it('rejects a read-only pos_ token on GET /public/v1/social/:integration with 403', async () => {
      oauthService.getOrgByOAuthToken.mockResolvedValue(oauthToken('mcp:read'));
      const req = mockReq(
        'pos_readonly',
        'GET',
        undefined,
        '/public/v1/social/x@v1'
      );
      const res = mockRes();

      await middleware.use(req, res, next);

      expect(res.status).toHaveBeenCalledWith(HttpStatus.FORBIDDEN);
      expect(res.json).toHaveBeenCalledWith({
        msg: 'Insufficient OAuth scope: mcp:posts:write required',
      });
      expect(next).not.toHaveBeenCalled();
    });

    it('rejects a read-only pos_ token when the path case differs from the route', async () => {
      // Express routes case-insensitively, so the router reaches the connect
      // handler for any casing; the scope check has to follow the same rule.
      oauthService.getOrgByOAuthToken.mockResolvedValue(oauthToken('mcp:read'));
      const req = mockReq(
        'pos_readonly',
        'GET',
        undefined,
        '/PUBLIC/V1/Social/x@v1'
      );
      const res = mockRes();

      await middleware.use(req, res, next);

      expect(res.status).toHaveBeenCalledWith(HttpStatus.FORBIDDEN);
      expect(res.json).toHaveBeenCalledWith({
        msg: 'Insufficient OAuth scope: mcp:posts:write required',
      });
      expect(next).not.toHaveBeenCalled();
    });

    it('rejects a read-only pos_ token when a separator is percent-encoded', async () => {
      oauthService.getOrgByOAuthToken.mockResolvedValue(oauthToken('mcp:read'));
      const req = mockReq(
        'pos_readonly',
        'GET',
        undefined,
        '/public/v1/social/x%2Fy@v1'
      );
      const res = mockRes();

      await middleware.use(req, res, next);

      expect(res.status).toHaveBeenCalledWith(HttpStatus.FORBIDDEN);
      expect(next).not.toHaveBeenCalled();
    });

    it('treats HEAD on the channel-connect route as a write', async () => {
      oauthService.getOrgByOAuthToken.mockResolvedValue(oauthToken('mcp:read'));
      const req = mockReq(
        'pos_readonly',
        'HEAD',
        undefined,
        '/public/v1/social/x@v1'
      );
      const res = mockRes();

      await middleware.use(req, res, next);

      expect(res.status).toHaveBeenCalledWith(HttpStatus.FORBIDDEN);
      expect(next).not.toHaveBeenCalled();
    });

    it('allows a pos_ token with mcp:posts:write on the channel-connect route', async () => {
      oauthService.getOrgByOAuthToken.mockResolvedValue(
        oauthToken('mcp:read mcp:posts:write')
      );
      const req = mockReq(
        'pos_writer',
        'GET',
        undefined,
        '/public/v1/social/x@v1'
      );
      const res = mockRes();

      await middleware.use(req, res, next);

      expect(res.status).not.toHaveBeenCalled();
      expect(next).toHaveBeenCalled();
    });

    it('keeps read-only GETs open to a read-only pos_ token', async () => {
      oauthService.getOrgByOAuthToken.mockResolvedValue(oauthToken('mcp:read'));
      const req = mockReq('pos_readonly', 'GET', undefined, '/public/v1/posts');
      const res = mockRes();

      await middleware.use(req, res, next);

      expect(res.status).not.toHaveBeenCalled();
      expect(next).toHaveBeenCalled();
    });

    it('leaves API-key callers unchanged on the channel-connect route', async () => {
      apiKeysService.findActiveByHash.mockResolvedValue(makeApiKey());
      const req = mockReq(
        'pm_live_goodkey',
        'GET',
        undefined,
        '/public/v1/social/x@v1'
      );
      const res = mockRes();

      await middleware.use(req, res, next);

      expect(res.status).not.toHaveBeenCalled();
      expect((req as any).authSource).toBe('api-key');
      expect(next).toHaveBeenCalled();
    });
  });

  it('returns 401 for an invalid pos_ token', async () => {
    oauthService.getOrgByOAuthToken.mockResolvedValue(null);
    const req = mockReq('pos_badtoken');
    const res = mockRes();

    await middleware.use(req, res, next);

    expect(res.status).toHaveBeenCalledWith(HttpStatus.UNAUTHORIZED);
    expect(res.json).toHaveBeenCalledWith({ msg: 'Invalid OAuth token' });
    expect(next).not.toHaveBeenCalled();
  });

  // The published OpenAPI security scheme for the public API is HTTP bearer,
  // so standards-compliant generated clients send `Authorization: Bearer …`.
  // The middleware must accept that presentation for OAuth tokens (the ticket
  // that introduced this block) and keep the raw header form working.
  describe('Bearer-prefixed credentials', () => {
    it('authenticates a Bearer pos_ OAuth token', async () => {
      oauthService.getOrgByOAuthToken.mockResolvedValue(makeOAuthGrant());
      const req = mockReq('Bearer pos_oauthtoken', 'GET');
      const res = mockRes();

      await middleware.use(req, res, next);

      // The scheme is stripped before the token is resolved.
      expect(oauthService.getOrgByOAuthToken).toHaveBeenCalledWith('pos_oauthtoken');
      expect(apiKeysService.findActiveByHash).not.toHaveBeenCalled();
      expect(req.org.users[0].users.role).toBe('member');
      expect(next).toHaveBeenCalled();
    });

    it('accepts a lowercase bearer scheme (RFC 7235 schemes are case-insensitive)', async () => {
      oauthService.getOrgByOAuthToken.mockResolvedValue(makeOAuthGrant());
      const req = mockReq('bearer pos_oauthtoken', 'GET');
      const res = mockRes();

      await middleware.use(req, res, next);

      expect(oauthService.getOrgByOAuthToken).toHaveBeenCalledWith('pos_oauthtoken');
      expect(next).toHaveBeenCalled();
    });

    it('authenticates a Bearer-prefixed API key', async () => {
      apiKeysService.findActiveByHash.mockResolvedValue(makeApiKey());
      const req = mockReq('Bearer pm_live_goodkey');
      const res = mockRes();

      await middleware.use(req, res, next);

      // The key is hashed without the scheme, exactly like the raw form.
      expect(apiKeysService.findActiveByHash).toHaveBeenCalledWith(
        sha256('pm_live_goodkey'),
      );
      expect(next).toHaveBeenCalled();
    });

    it('rejects a Bearer session JWT even with a valid auth cookie', async () => {
      apiKeysService.findActiveByHash.mockResolvedValue(null);
      const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJpZCI6InUxIn0.sig';
      const req = mockReq(`Bearer ${jwt}`, 'GET', { auth: jwt });
      const res = mockRes();

      await middleware.use(req, res, next);

      // Stripping the scheme must never route a session token to the cookie path.
      expect(authContextResolver.resolve).not.toHaveBeenCalled();
      expect(oauthService.getOrgByOAuthToken).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(HttpStatus.UNAUTHORIZED);
      expect(res.json).toHaveBeenCalledWith({ msg: 'Invalid API key' });
      expect(next).not.toHaveBeenCalled();
    });

    it('does not route a Bearer posf_ federation token to the OAuth resolver', async () => {
      apiKeysService.findActiveByHash.mockResolvedValue(null);
      const req = mockReq('Bearer posf_' + 'a'.repeat(40));
      const res = mockRes();

      await middleware.use(req, res, next);

      expect(oauthService.getOrgByOAuthToken).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(HttpStatus.UNAUTHORIZED);
      expect(res.json).toHaveBeenCalledWith({ msg: 'Invalid API key' });
      expect(next).not.toHaveBeenCalled();
    });
  });

  it('returns 401 "No subscription found" when STRIPE_PUBLISHABLE_KEY is set and the org has no subscription', async () => {
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_123';
    const apiKey = makeApiKey({
      organization: { id: 'org-1', subscription: null },
    });
    apiKeysService.findActiveByHash.mockResolvedValue(apiKey);
    const req = mockReq('pm_live_goodkey');
    const res = mockRes();

    await middleware.use(req, res, next);

    expect(res.status).toHaveBeenCalledWith(HttpStatus.UNAUTHORIZED);
    expect(res.json).toHaveBeenCalledWith({ msg: 'No subscription found' });
    expect(next).not.toHaveBeenCalled();
  });

  it('allows an org without subscription when STRIPE_PUBLISHABLE_KEY is not set', async () => {
    const apiKey = makeApiKey({
      organization: { id: 'org-1', subscription: null },
    });
    apiKeysService.findActiveByHash.mockResolvedValue(apiKey);
    const req = mockReq('pm_live_goodkey');
    const res = mockRes();

    await middleware.use(req, res, next);

    expect(res.status).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalled();
  });

  describe('subscription liveness gate when billing is enabled', () => {
    const HOUR = 60 * 60 * 1000;
    const at = (ms: number) => new Date(Date.now() + ms);

    const lapsedSubscriptions: Array<[string, Record<string, unknown>]> = [
      ['soft-deleted', { subscriptionTier: 'PRO', deletedAt: at(-HOUR) }],
      ['grace-lapsed', { subscriptionTier: 'PRO', gracePeriodEnd: at(-1) }],
      ['more than 24h past cancelAt', { subscriptionTier: 'PRO', cancelAt: at(-25 * HOUR) }],
    ];

    it.each(lapsedSubscriptions)(
      'rejects an API key whose subscription is %s',
      async (_label, subscription) => {
        process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_123';
        apiKeysService.findActiveByHash.mockResolvedValue(
          makeApiKey({ organization: { id: 'org-1', subscription } }),
        );
        const req = mockReq('pm_live_goodkey');
        const res = mockRes();

        await middleware.use(req, res, next);

        expect(res.status).toHaveBeenCalledWith(HttpStatus.UNAUTHORIZED);
        expect(res.json).toHaveBeenCalledWith({ msg: 'No subscription found' });
        expect(next).not.toHaveBeenCalled();
      },
    );

    it.each(lapsedSubscriptions)(
      'rejects an OAuth token whose subscription is %s',
      async (_label, subscription) => {
        process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_123';
        oauthService.getOrgByOAuthToken.mockResolvedValue({
          organizationId: 'org-1',
          scope: 'mcp:read',
          organization: { id: 'org-1', subscription },
          user: { id: 'user-1', organizations: [] },
        });
        const req = mockReq('pos_oauthtoken', 'GET');
        const res = mockRes();

        await middleware.use(req, res, next);

        expect(res.status).toHaveBeenCalledWith(HttpStatus.UNAUTHORIZED);
        expect(res.json).toHaveBeenCalledWith({ msg: 'No subscription found' });
        expect(next).not.toHaveBeenCalled();
      },
    );

    const liveSubscriptions: Array<[string, Record<string, unknown>]> = [
      ['still inside grace', { subscriptionTier: 'PRO', gracePeriodEnd: at(HOUR) }],
      ['scheduled to cancel later', { subscriptionTier: 'PRO', cancelAt: at(HOUR) }],
      ['inside the cancelAt slack window', { subscriptionTier: 'PRO', cancelAt: at(-HOUR) }],
    ];

    it.each(liveSubscriptions)(
      'still allows an API key when the subscription is %s',
      async (_label, subscription) => {
        process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_123';
        apiKeysService.findActiveByHash.mockResolvedValue(
          makeApiKey({ organization: { id: 'org-1', subscription } }),
        );
        const req = mockReq('pm_live_goodkey');
        const res = mockRes();

        await middleware.use(req, res, next);

        expect(res.status).not.toHaveBeenCalled();
        expect(next).toHaveBeenCalledTimes(1);
      },
    );

    it('still allows an OAuth token inside the cancelAt slack window', async () => {
      process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_123';
      oauthService.getOrgByOAuthToken.mockResolvedValue({
        organizationId: 'org-1',
        scope: 'mcp:read',
        organization: {
          id: 'org-1',
          subscription: { subscriptionTier: 'PRO', cancelAt: at(-HOUR) },
        },
        user: {
          id: 'user-1',
          organizations: [
            {
              organizationId: 'org-1',
              roleId: 'role-member',
              roleRef: { id: 'role-member', key: 'member' },
            },
          ],
        },
      });
      const req = mockReq('pos_oauthtoken', 'GET');
      const res = mockRes();

      await middleware.use(req, res, next);

      expect(res.status).not.toHaveBeenCalled();
      expect(next).toHaveBeenCalledTimes(1);
    });
  });

  it('wraps unexpected lookup errors in HttpForbiddenException', async () => {
    apiKeysService.findActiveByHash.mockRejectedValue(new Error('db down'));
    const req = mockReq('pm_live_goodkey');
    const res = mockRes();

    await expect(middleware.use(req, res, next)).rejects.toBeInstanceOf(
      HttpForbiddenException,
    );
    expect(next).not.toHaveBeenCalled();
  });
  // Integration chain for the public API middleware order in
  // PublicApiModule.configure: PublicAuthMiddleware first (selects the
  // credential and stamps authSource), then CsrfMiddleware.
  describe('CSRF chain with an ambient dashboard cookie', () => {
    const runPublicChain = async (req: Request, res: MockResponse) => {
      const csrf = new CsrfMiddleware();
      const authNext = vi.fn();
      await middleware.use(req, res, authNext);
      const csrfNext = vi.fn();
      if (authNext.mock.calls.length > 0) {
        csrf.use(req, res, csrfNext);
      }
      return { authNext, csrfNext };
    };

    it('allows an OAuth Authorization header on POST despite an ambient auth cookie', async () => {
      oauthService.getOrgByOAuthToken.mockResolvedValue(
        makeOAuthGrant({ scope: 'mcp:posts:write' }),
      );
      const req = mockReq('Bearer pos_valid_grant', 'POST', { auth: 'session-jwt' });
      const res = mockRes();

      const { authNext, csrfNext } = await runPublicChain(req, res);

      expect(authNext).toHaveBeenCalledTimes(1);
      expect((req as any).authSource).toBe('oauth');
      expect(csrfNext).toHaveBeenCalledTimes(1);
      expect(res.status).not.toHaveBeenCalled();
    });

    it('allows an API-key Authorization header on POST despite an ambient auth cookie', async () => {
      apiKeysService.findActiveByHash.mockResolvedValue(makeApiKey());
      const req = mockReq('Bearer pm_live_goodkey', 'POST', { auth: 'session-jwt' });
      const res = mockRes();

      const { authNext, csrfNext } = await runPublicChain(req, res);

      expect(authNext).toHaveBeenCalledTimes(1);
      expect((req as any).authSource).toBe('api-key');
      expect(csrfNext).toHaveBeenCalledTimes(1);
      expect(res.status).not.toHaveBeenCalled();
    });

    it('still rejects a cookie-only POST without a CSRF token', async () => {
      const user = { id: 'user-1', email: 'u@example.com' };
      const org = { id: 'org-1', users: [{ roleRef: { key: 'owner' } }] };
      authContextResolver.resolve.mockResolvedValue({
        ok: true,
        context: { user, actor: user, org, impersonated: false },
      });
      const req = mockReq(undefined, 'POST', { auth: 'session-jwt' });
      const res = mockRes();

      const { authNext, csrfNext } = await runPublicChain(req, res);

      expect(authNext).toHaveBeenCalledTimes(1);
      expect((req as any).authSource).toBe('cookie');
      expect(csrfNext).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({ error: 'Invalid or missing CSRF token' });
    });
  });

  // A Postmill ID (`posf_`) token is an IDENTITY assertion for the template
  // store. It must never buy org API access. Today that holds for one reason
  // only: `'posf_'.startsWith('pos_')` is false, because index 3 is `f` and not
  // `_`. That is a load-bearing accident of the prefix spelling — rename either
  // token and the federation credential silently becomes an org read token.
  // These assertions exist so the rename fails here instead of in production.
  describe('Postmill ID federation tokens are not org credentials', () => {
    it('never routes a posf_ token to the OAuth resolver', async () => {
      apiKeysService.findActiveByHash.mockResolvedValue(null);
      const req = mockReq('posf_' + 'a'.repeat(40));
      const res = mockRes();

      await middleware.use(req, res, next);

      expect(oauthService.getOrgByOAuthToken).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(HttpStatus.UNAUTHORIZED);
      expect(res.json).toHaveBeenCalledWith({ msg: 'Invalid API key' });
      expect(next).not.toHaveBeenCalled();
      expect((req as any).org).toBeUndefined();
    });

    it('still routes a genuine pos_ OAuth token to the OAuth resolver', async () => {
      // The negative above is only meaningful if the branch it avoids is live.
      oauthService.getOrgByOAuthToken.mockResolvedValue(null);
      const req = mockReq('pos_' + 'a'.repeat(40));
      const res = mockRes();

      await middleware.use(req, res, next);

      expect(oauthService.getOrgByOAuthToken).toHaveBeenCalledTimes(1);
      expect(res.json).toHaveBeenCalledWith({ msg: 'Invalid OAuth token' });
    });

    it('does not treat the posf_ prefix as an accepted OAuth prefix', async () => {
      // The invariant stated directly, so a prefix change is caught even if the
      // middleware is refactored out from under the two tests above.
      expect('posf_'.startsWith('pos_')).toBe(false);
    });
  });
});
