import { describe, it, expect, vi, beforeEach } from 'vitest';
import 'reflect-metadata';
import { ExecutionContext } from '@nestjs/common';
import { CommsSettingsController } from './comms-settings.controller';
import { REQUIRE_PERMISSION_KEY } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';
import { OrgRbacGuard } from '@postmill-ai/backend/services/auth/rbac/org-rbac.guard';

const org = { id: 'org-1' } as any;
const user = { id: 'user-1', isSuperAdmin: false } as any;

const permissionOf = (method: string) =>
  Reflect.getMetadata(
    REQUIRE_PERMISSION_KEY,
    CommsSettingsController.prototype[method],
  );

const team = {
  users: [
    {
      disabled: false,
      user: {
        id: 'teammate-1',
        email: 'teammate@example.com',
        activated: true,
        profile: { name: 'Teammate', pictureId: 'pic-1' },
      },
      roleRef: { key: 'member' },
    },
    {
      disabled: true,
      user: {
        id: 'teammate-2',
        email: 'disabled@example.com',
        activated: false,
        profile: null,
      },
      roleRef: null,
    },
  ],
};

const buildGuard = (permissions: string[]) =>
  new OrgRbacGuard(
    { getAllAndOverride: () => permissionOf('getConfig') } as any,
    {
      getEffectivePermissions: vi
        .fn()
        .mockResolvedValue({ role: 'custom', permissions }),
    } as any,
    { record: vi.fn().mockResolvedValue(undefined) } as any,
  );

const buildContext = (request: Record<string, unknown>) =>
  ({
    getHandler: () => ({}),
    getClass: () => ({}),
    switchToHttp: () => ({ getRequest: () => request }),
  }) as unknown as ExecutionContext;

describe('CommsSettingsController', () => {
  let configService: { getProviders: ReturnType<typeof vi.fn> };
  let linkService: { listForOrg: ReturnType<typeof vi.fn> };
  let organizationService: { getTeam: ReturnType<typeof vi.fn> };
  let rolesService: { getEffectivePermissions: ReturnType<typeof vi.fn> };
  let controller: CommsSettingsController;

  beforeEach(() => {
    vi.clearAllMocks();
    configService = { getProviders: vi.fn().mockResolvedValue([]) };
    linkService = { listForOrg: vi.fn().mockResolvedValue([]) };
    organizationService = { getTeam: vi.fn().mockResolvedValue(team) };
    rolesService = {
      getEffectivePermissions: vi.fn().mockResolvedValue({
        role: 'custom',
        permissions: ['settings:read'],
      }),
    };
    controller = new CommsSettingsController(
      configService as any,
      linkService as any,
      organizationService as any,
      rolesService as any,
    );
  });

  it('keeps GET /settings/comms/config gated on settings:read', () => {
    expect(permissionOf('getConfig')).toEqual({
      resource: 'settings',
      action: 'read',
    });
  });

  it('a settings:read-only role passes the route guard but cannot retrieve teammate emails', async () => {
    const guard = buildGuard(['settings:read']);
    const request = { user, org };
    await expect(guard.canActivate(buildContext(request))).resolves.toBe(true);

    const result = await controller.getConfig(org, user);

    expect(organizationService.getTeam).not.toHaveBeenCalled();
    expect(result.members).toEqual([]);
    expect(JSON.stringify(result)).not.toContain('teammate@example.com');
    expect(JSON.stringify(result)).not.toContain('teammate-1');
  });

  it('returns no members when the caller has no members permission', async () => {
    rolesService.getEffectivePermissions.mockResolvedValue({
      role: 'custom',
      permissions: ['settings:read', 'posts:read'],
    });

    const result = await controller.getConfig(org, user);

    expect(organizationService.getTeam).not.toHaveBeenCalled();
    expect(result.members).toEqual([]);
    expect(configService.getProviders).toHaveBeenCalledWith('org-1');
    expect(linkService.listForOrg).toHaveBeenCalledWith('org-1');
  });

  it.each(['members:read', 'members:manage'])(
    'includes the member picker payload for %s',
    async (permission) => {
      rolesService.getEffectivePermissions.mockResolvedValue({
        role: 'custom',
        permissions: ['settings:read', permission],
      });

      const result = await controller.getConfig(org, user);

      expect(organizationService.getTeam).toHaveBeenCalledWith('org-1');
      expect(result.members).toEqual([
        {
          id: 'teammate-1',
          email: 'teammate@example.com',
          name: 'Teammate',
          pictureId: 'pic-1',
          roleKey: 'member',
          disabled: false,
        },
        {
          id: 'teammate-2',
          email: 'disabled@example.com',
          name: undefined,
          pictureId: undefined,
          roleKey: undefined,
          disabled: true,
        },
      ]);
    },
  );

  it('includes the member picker payload for super-admins without checking RBAC', async () => {
    const superAdmin = { id: 'admin-1', isSuperAdmin: true } as any;

    const result = await controller.getConfig(org, superAdmin);

    expect(rolesService.getEffectivePermissions).not.toHaveBeenCalled();
    expect(organizationService.getTeam).toHaveBeenCalledWith('org-1');
    expect(result.members).toHaveLength(2);
  });
});
