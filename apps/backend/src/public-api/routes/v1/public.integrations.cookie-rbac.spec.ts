import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { REQUIRE_PERMISSION_KEY } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';
import { OrgRbacGuard } from '@postmill-ai/backend/services/auth/rbac/org-rbac.guard';
import { PublicIntegrationsController } from './public.integrations.controller';

interface Permission {
  resource: string;
  action: string;
}

// Every mutating public v1 handler must declare the same resource/action as its
// dashboard counterpart. A cookie-authenticated viewer (read-only) must be
// denied before the handler can reach its service and produce a side effect.
const EXPECTED_PERMISSIONS: Record<string, Permission> = {
  uploadSimple: { resource: 'media', action: 'create' },
  uploadsFromUrl: { resource: 'media', action: 'create' },
  createPost: { resource: 'posts', action: 'create' },
  deletePost: { resource: 'posts', action: 'delete' },
  deletePostByGroup: { resource: 'posts', action: 'delete' },
  generateVideo: { resource: 'media', action: 'create' },
  videoFunction: { resource: 'media', action: 'create' },
  deleteChannel: { resource: 'channels', action: 'delete' },
  changePostStatus: { resource: 'posts', action: 'update' },
  updateReleaseId: { resource: 'posts', action: 'update' },
  triggerIntegrationTool: { resource: 'channels', action: 'update' },
};

// The seeded viewer role grants only `resource:read` for every org resource.
const VIEWER_PERMISSIONS = [
  'posts:read',
  'media:read',
  'channels:read',
];

const handler = (method: string) =>
  (PublicIntegrationsController.prototype as any)[method];

const makeContext = (
  method: string,
  request: Record<string, unknown>
): ExecutionContext =>
  ({
    getHandler: () => handler(method),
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

describe('PublicIntegrationsController cookie-session RBAC', () => {
  it.each(Object.entries(EXPECTED_PERMISSIONS))(
    '%s requires %o',
    (method, permission) => {
      expect(Reflect.getMetadata(REQUIRE_PERMISSION_KEY, handler(method))).toEqual(
        permission
      );
    }
  );

  it.each(Object.entries(EXPECTED_PERMISSIONS))(
    '%s denies a cookie-authenticated viewer before the handler runs',
    async (method) => {
      const guard = makeGuard(VIEWER_PERMISSIONS);
      const request = {
        authSource: 'cookie',
        user: { id: 'viewer-1' },
        org: { id: 'org-1' },
      };

      await expect(
        guard.canActivate(makeContext(method, request))
      ).rejects.toBeInstanceOf(ForbiddenException);
    }
  );

  it.each(Object.entries(EXPECTED_PERMISSIONS))(
    '%s allows a cookie caller carrying %o',
    async (method, permission) => {
      const guard = makeGuard([
        `${permission.resource}:${permission.action}`,
      ]);
      const request = {
        authSource: 'cookie',
        user: { id: 'editor-1' },
        org: { id: 'org-1' },
      };

      await expect(
        guard.canActivate(makeContext(method, request))
      ).resolves.toBe(true);
    }
  );

  it.each(['api-key', 'oauth'])(
    '%s callers keep their documented RBAC bypass',
    async (authSource) => {
      const guard = makeGuard(null);
      const request = {
        authSource,
        org: { id: 'org-1' },
      };

      await expect(
        guard.canActivate(makeContext('deleteChannel', request))
      ).resolves.toBe(true);
    }
  );
});
