import { describe, it, expect, vi, beforeEach } from 'vitest';
import 'reflect-metadata';
import { ExecutionContext, ForbiddenException } from '@nestjs/common';

const mockCreateTeamUser = vi.fn();
const mockInviteTeamMember = vi.fn();
const mockGetTeam = vi.fn();
const mockChangeTeamMemberRole = vi.fn();
const mockDeleteTeamMember = vi.fn();
const mockReEnableTeamMember = vi.fn();
const mockGetShortlinkPreference = vi.fn();
const mockUpdateShortlinkPreference = vi.fn();

vi.mock(
  '@postmill-ai/nestjs-libraries/database/prisma/organizations/organization.service',
  () => ({
    OrganizationService: class {
      createTeamUser = mockCreateTeamUser;
      inviteTeamMember = mockInviteTeamMember;
      getTeam = mockGetTeam;
      changeTeamMemberRole = mockChangeTeamMemberRole;
      deleteTeamMember = mockDeleteTeamMember;
      reEnableTeamMember = mockReEnableTeamMember;
      getShortlinkPreference = mockGetShortlinkPreference;
      updateShortlinkPreference = mockUpdateShortlinkPreference;
    },
  })
);

import { SettingsController } from './settings.controller';
import { OrganizationService } from '@postmill-ai/nestjs-libraries/database/prisma/organizations/organization.service';
import { CreateTeamUserDto } from '@postmill-ai/nestjs-libraries/dtos/settings/create-team-user.dto';
import { REQUIRE_PERMISSION_KEY } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';
import { OrgRbacGuard } from '@postmill-ai/backend/services/auth/rbac/org-rbac.guard';
import { CHECK_POLICIES_KEY } from '@postmill-ai/backend/services/auth/permissions/permissions.ability';
import {
  AuthorizationActions,
  Sections,
} from '@postmill-ai/backend/services/auth/permissions/permission.exception.class';

const org = { id: 'org-1' } as any;

const permissionOf = (method: string) =>
  Reflect.getMetadata(REQUIRE_PERMISSION_KEY, SettingsController.prototype[method]);

const policiesOf = (method: string) =>
  Reflect.getMetadata(CHECK_POLICIES_KEY, SettingsController.prototype[method]);

const buildRbacContext = (request: Record<string, unknown>) =>
  ({
    getHandler: () => ({}),
    getClass: () => ({}),
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext);

const buildRbacGuard = (metadata: unknown, permissions: string[]) =>
  new OrgRbacGuard(
    { getAllAndOverride: () => metadata } as any,
    {
      getEffectivePermissions: vi
        .fn()
        .mockResolvedValue({ role: 'custom', permissions }),
    } as any,
    { record: vi.fn().mockResolvedValue(undefined) } as any,
  );

describe('SettingsController', () => {
  let controller: SettingsController;

  beforeEach(() => {
    vi.clearAllMocks();
    controller = new SettingsController(new (OrganizationService as any)());
  });

  it('imports CreateTeamUserDto from the shared DTO package', () => {
    expect(CreateTeamUserDto).toBeDefined();
  });

  it('createTeamUser delegates to the service with the acting user and DTO fields', async () => {
    mockCreateTeamUser.mockResolvedValue({ id: 'u-1' });
    const user = { id: 'user-1', isSuperAdmin: false } as any;
    const body: CreateTeamUserDto = {
      email: 'new@example.com',
      password: 'secret123',
      role: 'USER',
    };

    const result = await controller.createTeamUser(org, user, body);

    expect(mockCreateTeamUser).toHaveBeenCalledWith(
      'org-1',
      user,
      'new@example.com',
      'secret123',
      'USER',
      undefined,
    );
    expect(result).toEqual({ id: 'u-1' });
  });

  it('deleteTeamMember passes the acting user so the service can refuse self-removal', async () => {
    mockDeleteTeamMember.mockResolvedValue({ id: 'uo-1' });
    const user = { id: 'user-1', isSuperAdmin: false } as any;

    const result = await controller.deleteTeamMember(org, user, 'user-2');

    expect(mockDeleteTeamMember).toHaveBeenCalledWith(org, 'user-2', 'user-1');
    expect(result).toEqual({ id: 'uo-1' });
  });

  it('reEnableTeamMember delegates to the service with the acting user', async () => {
    mockReEnableTeamMember.mockResolvedValue({ id: 'uo-1' });
    const user = { id: 'user-1', isSuperAdmin: false } as any;

    const result = await controller.reEnableTeamMember(org, user, 'user-2');

    expect(mockReEnableTeamMember).toHaveBeenCalledWith(org, user, 'user-2');
    expect(result).toEqual({ id: 'uo-1' });
  });

  it('gates every team-mutating route on members:manage, matching the UI and RolesController', () => {
    for (const method of [
      'inviteTeamMember',
      'changeTeamMemberRole',
      'createTeamUser',
      'deleteTeamMember',
      'reEnableTeamMember',
    ]) {
      expect(permissionOf(method), method).toEqual({
        resource: 'members',
        action: 'manage',
      });
    }
  });

  it('requires members:read to read the team roster, not settings:read', () => {
    // The roster exposes every membership plus teammate email/account metadata.
    // A custom role with settings:read but without members:read must be denied.
    expect(permissionOf('getTeam')).toEqual({
      resource: 'members',
      action: 'read',
    });
  });

  it('403s a settings:read-only role before the roster is read', async () => {
    const guard = buildRbacGuard(permissionOf('getTeam'), ['settings:read']);

    await expect(
      guard.canActivate(
        buildRbacContext({ user: { id: 'user-1' }, org: { id: 'org-1' } }),
      ),
    ).rejects.toThrow(ForbiddenException);
    expect(mockGetTeam).not.toHaveBeenCalled();
  });

  it.each(['members:read', 'members:manage'])(
    'allows a role with %s to read the roster',
    async (permission) => {
      const guard = buildRbacGuard(permissionOf('getTeam'), [permission]);

      await expect(
        guard.canActivate(
          buildRbacContext({ user: { id: 'user-1' }, org: { id: 'org-1' } }),
        ),
      ).resolves.toBe(true);
    },
  );

  it('reserves the TEAM_MEMBERS seat cap for the routes that add a member', () => {
    expect(policiesOf('getTeam')).toEqual([
      [AuthorizationActions.Read, Sections.TEAM_MEMBERS],
    ]);
    expect(policiesOf('inviteTeamMember')).toEqual([
      [AuthorizationActions.Create, Sections.TEAM_MEMBERS],
    ]);
    expect(policiesOf('createTeamUser')).toEqual([
      [AuthorizationActions.Create, Sections.TEAM_MEMBERS],
    ]);
    expect(policiesOf('changeTeamMemberRole')).toEqual([
      [AuthorizationActions.Update, Sections.TEAM_MEMBERS],
    ]);
    expect(policiesOf('deleteTeamMember')).toEqual([
      [AuthorizationActions.Delete, Sections.TEAM_MEMBERS],
    ]);
    expect(policiesOf('reEnableTeamMember')).toEqual([
      [AuthorizationActions.Create, Sections.TEAM_MEMBERS],
    ]);
  });
});
