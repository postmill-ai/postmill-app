import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { REQUIRE_PERMISSION_KEY } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';
import { OrgRbacGuard } from '@postmill-ai/backend/services/auth/rbac/org-rbac.guard';
import { PublicIntegrationsController } from './public.integrations.controller';

// KAN-1264 — the public status route changes durable post state and starts the
// publish/cancel workflow, so a dashboard (cookie) caller must carry
// `posts:update` exactly like the app-route counterpart. API-key / OAuth
// integrators keep the documented credential-is-authorization posture.
const handler = PublicIntegrationsController.prototype.changePostStatus;

// The seeded viewer role grants only `resource:read` for every org resource.
const VIEWER_PERMISSIONS = ['posts:read'];

const makeContext = (request: Record<string, unknown>): ExecutionContext =>
  ({
    getHandler: () => handler,
    getClass: () => PublicIntegrationsController,
    switchToHttp: () => ({
      getRequest: () => request,
    }),
  }) as unknown as ExecutionContext;

const makeGuard = (permissions: string[] | null) => {
  const rolesService = {
    getEffectivePermissions: vi
      .fn()
      .mockResolvedValue(permissions ? { permissions } : null),
  };
  const audit = { record: vi.fn().mockResolvedValue(undefined) };
  return new OrgRbacGuard(
    new Reflector(),
    rolesService as never,
    audit as never
  );
};

describe('PublicIntegrationsController.changePostStatus cookie-session RBAC', () => {
  it('declares the posts:update permission', () => {
    expect(Reflect.getMetadata(REQUIRE_PERMISSION_KEY, handler)).toEqual({
      resource: 'posts',
      action: 'update',
    });
  });

  it('denies a cookie-authenticated viewer before the handler can run', async () => {
    const guard = makeGuard(VIEWER_PERMISSIONS);
    const request = {
      authSource: 'cookie',
      user: { id: 'viewer-1' },
      org: { id: 'org-1' },
    };

    await expect(
      guard.canActivate(makeContext(request))
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('allows a cookie caller carrying posts:update', async () => {
    const guard = makeGuard(['posts:update']);
    const request = {
      authSource: 'cookie',
      user: { id: 'editor-1' },
      org: { id: 'org-1' },
    };

    await expect(guard.canActivate(makeContext(request))).resolves.toBe(true);
  });

  it.each(['api-key', 'oauth'])(
    '%s callers keep the documented RBAC bypass',
    async (authSource) => {
      const guard = makeGuard(null);
      const request = {
        authSource,
        org: { id: 'org-1' },
      };

      await expect(guard.canActivate(makeContext(request))).resolves.toBe(
        true
      );
    }
  );
});
