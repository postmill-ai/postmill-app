import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ExecutionContext, ForbiddenException, HttpStatus } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';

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

import { PublicAuthMiddleware } from './public.auth.middleware';
import { OrgRbacGuard } from './rbac/org-rbac.guard';
import { REQUIRE_PERMISSION_KEY } from './rbac/require-permission.decorator';
import { RolesService } from '@postmill-ai/nestjs-libraries/database/prisma/roles/roles.service';

const handler = () => {};
Reflect.defineMetadata(
  REQUIRE_PERMISSION_KEY,
  { resource: 'media', action: 'create' },
  handler,
);

const memberRole = {
  id: 'role-member',
  key: 'member',
  isSystem: true,
  permissions: [
    { permission: { resource: 'media', action: 'create' } },
    { permission: { resource: 'posts', action: 'create' } },
  ],
};

const rolelessMembership = (overrides: Record<string, unknown> = {}) => ({
  organizationId: 'org-1',
  userId: 'user-1',
  disabled: false,
  roleId: null,
  roleRef: null,
  ...overrides,
});

type PublicRequest = Request & {
  user?: unknown;
  org?: { id?: string; users?: { users?: { role?: string } }[] };
  authSource?: string;
};

const mockRes = () =>
  ({
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  }) as unknown as Response;

const mockReq = (authorization: string, method = 'GET'): PublicRequest =>
  ({
    method,
    path: '/public/v1/upload',
    headers: { authorization },
    cookies: {},
  }) as unknown as PublicRequest;

const makeContext = (request: Record<string, unknown>): ExecutionContext =>
  ({
    getHandler: () => handler,
    getClass: () => class {},
    switchToHttp: () => ({ getRequest: () => request }),
  }) as unknown as ExecutionContext;

describe('Public auth roleless memberships with RBAC', () => {
  let oauthService: { getOrgByOAuthToken: ReturnType<typeof vi.fn> };
  let apiKeysService: {
    findActiveByHash: ReturnType<typeof vi.fn>;
    touchLastUsed: ReturnType<typeof vi.fn>;
  };
  let authContextResolver: { resolve: ReturnType<typeof vi.fn> };
  let rolesRepository: {
    getMemberEffectivePermissions: ReturnType<typeof vi.fn>;
    getSystemRoleByKey: ReturnType<typeof vi.fn>;
  };
  let middleware: PublicAuthMiddleware;
  let guard: OrgRbacGuard;
  let next: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    delete process.env.STRIPE_PUBLISHABLE_KEY;
    oauthService = { getOrgByOAuthToken: vi.fn() };
    apiKeysService = {
      findActiveByHash: vi.fn(),
      touchLastUsed: vi.fn().mockResolvedValue({ count: 1 }),
    };
    authContextResolver = { resolve: vi.fn() };
    rolesRepository = {
      getMemberEffectivePermissions: vi.fn(),
      getSystemRoleByKey: vi.fn(),
    };
    const roles = new RolesService(
      rolesRepository as never,
      { create: vi.fn() } as never,
    );
    const audit = { record: vi.fn().mockResolvedValue(undefined) };
    middleware = new PublicAuthMiddleware(
      oauthService as never,
      apiKeysService as never,
      authContextResolver as never,
    );
    guard = new OrgRbacGuard(new Reflector(), roles, audit as never);
    next = vi.fn();
  });

  it('lets an API key with an enabled roleless membership pass a permission-gated public v1 route', async () => {
    apiKeysService.findActiveByHash.mockResolvedValue({
      id: 'key-1',
      organizationId: 'org-1',
      organization: {
        id: 'org-1',
        subscription: { subscriptionTier: 'PRO' },
      },
      user: {
        id: 'user-1',
        organizations: [rolelessMembership()],
      },
    });
    rolesRepository.getMemberEffectivePermissions.mockResolvedValue({
      id: 'uo-1',
      ...rolelessMembership(),
    });
    rolesRepository.getSystemRoleByKey.mockResolvedValue(memberRole);

    const req = mockReq('pm_live_goodkey');
    const res = mockRes();
    await middleware.use(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(req.authSource).toBe('api-key');
    expect(req.org?.users?.[0]?.users?.role).toBe('member');

    await expect(guard.canActivate(makeContext(req))).resolves.toBe(true);
    expect(rolesRepository.getSystemRoleByKey).toHaveBeenCalledWith('member');
  });

  it('lets an OAuth token with an enabled roleless membership pass a permission-gated public v1 write', async () => {
    oauthService.getOrgByOAuthToken.mockResolvedValue({
      organizationId: 'org-1',
      scope: 'mcp:read mcp:posts:write',
      organization: {
        id: 'org-1',
        subscription: { subscriptionTier: 'PRO' },
      },
      user: {
        id: 'user-1',
        organizations: [rolelessMembership()],
      },
    });
    rolesRepository.getMemberEffectivePermissions.mockResolvedValue({
      id: 'uo-1',
      ...rolelessMembership(),
    });
    rolesRepository.getSystemRoleByKey.mockResolvedValue(memberRole);

    const req = mockReq('pos_oauthtoken', 'POST');
    const res = mockRes();
    await middleware.use(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(req.authSource).toBe('oauth');
    expect(req.org?.users?.[0]?.users?.role).toBe('member');

    await expect(guard.canActivate(makeContext(req))).resolves.toBe(true);
    expect(rolesRepository.getSystemRoleByKey).toHaveBeenCalledWith('member');
  });

  it.each([
    ['API key', 'pm_live_goodkey'],
    ['OAuth token', 'pos_oauthtoken'],
  ])(
    'still rejects a disabled roleless membership (%s)',
    async (credentialType, credential) => {
      apiKeysService.findActiveByHash.mockResolvedValue({
        id: 'key-1',
        organizationId: 'org-1',
        organization: { id: 'org-1', subscription: { subscriptionTier: 'PRO' } },
        user: {
          id: 'user-1',
          organizations: [rolelessMembership({ disabled: true })],
        },
      });
      oauthService.getOrgByOAuthToken.mockResolvedValue({
        organizationId: 'org-1',
        scope: 'mcp:read mcp:posts:write',
        organization: { id: 'org-1', subscription: { subscriptionTier: 'PRO' } },
        user: {
          id: 'user-1',
          organizations: [rolelessMembership({ disabled: true })],
        },
      });

      const req = mockReq(credential, 'POST');
      const res = mockRes();
      await middleware.use(req, res, next);

      const expectedMessage =
        credentialType === 'API key' ? 'Invalid API key' : 'Invalid OAuth token';
      expect(res.status).toHaveBeenCalledWith(HttpStatus.UNAUTHORIZED);
      expect(res.json).toHaveBeenCalledWith({ msg: expectedMessage });
      expect(next).not.toHaveBeenCalled();
      expect(rolesRepository.getSystemRoleByKey).not.toHaveBeenCalled();
    },
  );

  it('fails closed when the membership is missing or disabled at permission resolution', async () => {
    rolesRepository.getMemberEffectivePermissions.mockResolvedValue(null);
    rolesRepository.getSystemRoleByKey.mockResolvedValue(memberRole);

    await expect(
      guard.canActivate(
        makeContext({
          authSource: 'api-key',
          user: { id: 'user-1' },
          org: { id: 'org-1' },
        }),
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(rolesRepository.getSystemRoleByKey).not.toHaveBeenCalled();
  });
});
