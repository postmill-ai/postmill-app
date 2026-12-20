import { describe, it, expect, vi, beforeEach } from 'vitest';
import { HttpException } from '@nestjs/common';

const mockRepo = {
  markSetupCompleted: vi.fn(),
  getOrgsByUserId: vi.fn(),
  getOwnerRoleIds: vi.fn(),
  deleteTeamMember: vi.fn(),
  leaveOrganization: vi.fn(),
  changeTeamMemberRole: vi.fn(),
  createTeamUser: vi.fn(),
  assertInviteUsable: vi.fn(),
  reEnableNonOwnerUsers: vi.fn(),
  reEnableTeamMember: vi.fn(),
};

const mockOrgAiSettingsService = {
  getActiveProvider: vi.fn(),
};

const mockRolesService = {
  assertCanAssignRole: vi.fn(),
  assertCanAssignRoleKey: vi.fn(),
  countOwners: vi.fn(),
};

vi.mock('./organization.repository', () => ({
  OrganizationRepository: vi.fn(() => mockRepo),
}));

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/ai-settings/org-ai-settings.service', () => ({
  OrgAiSettingsService: vi.fn(() => mockOrgAiSettingsService),
}));

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/notifications/notification.service', () => ({
  NotificationService: vi.fn(() => ({ hasEmailProvider: vi.fn(() => false) })),
}));

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/roles/roles.service', () => ({
  RolesService: vi.fn(() => mockRolesService),
}));

import { OrganizationService } from './organization.service';

const ownerActor = { id: 'u-owner', isSuperAdmin: false } as any;
const adminActor = { id: 'u-admin', isSuperAdmin: false } as any;
const superAdminActor = { id: 'u-sa', isSuperAdmin: true } as any;

// The org attached to the request carries the caller's membership row.
const orgAs = (roleId: string) =>
  ({ id: 'org-1', users: [{ roleId }] }) as any;

describe('OrganizationService', () => {
  let service: OrganizationService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new OrganizationService(
      mockRepo as any,
      {} as any,
      mockOrgAiSettingsService as any,
      mockRolesService as any
    );
  });

  describe('assertInviteUsable', () => {
    it('delegates the read-only invite check to the repository', async () => {
      const invite = {
        orgId: 'org-1',
        role: 'USER' as const,
        id: 'invite-1',
        roleId: 'role-editor',
      };
      mockRepo.assertInviteUsable.mockResolvedValue(undefined);

      await expect(service.assertInviteUsable(invite)).resolves.toBeUndefined();
      expect(mockRepo.assertInviteUsable).toHaveBeenCalledWith(invite);
    });
  });

  describe('completeSetup', () => {
    it('throws BadRequestException when no active LLM provider exists', async () => {
      mockOrgAiSettingsService.getActiveProvider.mockResolvedValue(null);

      await expect(service.completeSetup('org-1')).rejects.toThrow('active LLM provider is required');
      expect(mockRepo.markSetupCompleted).not.toHaveBeenCalled();
    });

    it('marks setup completed when an active LLM provider exists', async () => {
      mockOrgAiSettingsService.getActiveProvider.mockResolvedValue({ identifier: 'openai' });
      mockRepo.markSetupCompleted.mockResolvedValue({ id: 'org-1', setupCompletedAt: new Date() });

      const result = await service.completeSetup('org-1');

      expect(mockRepo.markSetupCompleted).toHaveBeenCalledWith('org-1');
      expect(result.setupCompletedAt).toBeInstanceOf(Date);
    });
  });

  describe('createTeamUser', () => {
    it('routes an explicit roleId through the subset check (admin → owner role → 403)', async () => {
      mockRolesService.assertCanAssignRole.mockRejectedValue(
        new HttpException(
          'Cannot assign a role with permissions beyond your own',
          403
        )
      );

      await expect(
        service.createTeamUser('org-1', adminActor, 'new@example.com', 'secret123', 'USER', 'role-owner')
      ).rejects.toThrow('Cannot assign a role with permissions beyond your own');
      expect(mockRolesService.assertCanAssignRole).toHaveBeenCalledWith(
        'org-1',
        adminActor,
        'role-owner'
      );
      expect(mockRepo.createTeamUser).not.toHaveBeenCalled();
    });

    it('creates the user when the role is within the creator ceiling', async () => {
      mockRolesService.assertCanAssignRole.mockResolvedValue(undefined);
      mockRepo.createTeamUser.mockResolvedValue({ id: 'u-1' });

      const result = await service.createTeamUser(
        'org-1',
        adminActor,
        'new@example.com',
        'secret123',
        'USER',
        'role-editor'
      );

      expect(result).toEqual({ id: 'u-1' });
      expect(mockRepo.createTeamUser).toHaveBeenCalledWith(
        'org-1',
        'new@example.com',
        'secret123',
        'member',
        'role-editor'
      );
    });

    it('routes the legacy ADMIN role through the subset check', async () => {
      mockRolesService.assertCanAssignRoleKey.mockRejectedValue(
        new HttpException(
          'Cannot assign a role with permissions beyond your own',
          403
        )
      );

      await expect(
        service.createTeamUser('org-1', adminActor, 'new@example.com', 'secret123', 'ADMIN')
      ).rejects.toThrow('Cannot assign a role with permissions beyond your own');
      expect(mockRolesService.assertCanAssignRoleKey).toHaveBeenCalledWith(
        'org-1',
        adminActor,
        'admin'
      );
      expect(mockRepo.createTeamUser).not.toHaveBeenCalled();
    });

    it('creates the user when the legacy ADMIN role is within the creator ceiling', async () => {
      mockRolesService.assertCanAssignRoleKey.mockResolvedValue(undefined);
      mockRepo.createTeamUser.mockResolvedValue({ id: 'u-1' });

      await service.createTeamUser('org-1', ownerActor, 'new@example.com', 'secret123', 'ADMIN');

      expect(mockRolesService.assertCanAssignRoleKey).toHaveBeenCalledWith(
        'org-1',
        ownerActor,
        'admin'
      );
      expect(mockRepo.createTeamUser).toHaveBeenCalledWith(
        'org-1',
        'new@example.com',
        'secret123',
        'admin',
        undefined
      );
    });

    it('checks the member role on the default legacy USER path', async () => {
      mockRolesService.assertCanAssignRoleKey.mockResolvedValue(undefined);
      mockRepo.createTeamUser.mockResolvedValue({ id: 'u-1' });

      await service.createTeamUser('org-1', adminActor, 'new@example.com', 'secret123', 'USER');

      expect(mockRolesService.assertCanAssignRoleKey).toHaveBeenCalledWith(
        'org-1',
        adminActor,
        'member'
      );
    });
  });

  describe('inviteTeamMember', () => {
    it('rejects an invite carrying a role beyond the inviter ceiling', async () => {
      mockRolesService.assertCanAssignRole.mockRejectedValue(
        new HttpException(
          'Cannot assign a role with permissions beyond your own',
          403
        )
      );

      await expect(
        service.inviteTeamMember('org-1', adminActor, {
          email: 'x@y.z',
          roleId: 'role-owner',
          sendEmail: false,
        } as any)
      ).rejects.toThrow('Cannot assign a role with permissions beyond your own');
    });

    it('rejects a legacy ADMIN invite beyond the inviter ceiling', async () => {
      mockRolesService.assertCanAssignRoleKey.mockRejectedValue(
        new HttpException(
          'Cannot assign a role with permissions beyond your own',
          403
        )
      );

      await expect(
        service.inviteTeamMember('org-1', adminActor, {
          email: 'x@y.z',
          role: 'ADMIN',
          sendEmail: false,
        } as any)
      ).rejects.toThrow('Cannot assign a role with permissions beyond your own');
      expect(mockRolesService.assertCanAssignRoleKey).toHaveBeenCalledWith(
        'org-1',
        adminActor,
        'admin'
      );
    });

    it('signs a legacy ADMIN invite when the role is within the inviter ceiling', async () => {
      vi.stubEnv('JWT_SECRET', 'test-secret');
      vi.stubEnv('FRONTEND_URL', 'https://app.example.com');
      mockRolesService.assertCanAssignRoleKey.mockResolvedValue(undefined);

      const result = await service.inviteTeamMember('org-1', ownerActor, {
        email: 'x@y.z',
        role: 'ADMIN',
        sendEmail: false,
      } as any);

      expect(mockRolesService.assertCanAssignRoleKey).toHaveBeenCalledWith(
        'org-1',
        ownerActor,
        'admin'
      );
      expect(result.url).toContain('https://app.example.com/?org=');
      vi.unstubAllEnvs();
    });

    it('checks the member role on a legacy USER invite', async () => {
      vi.stubEnv('JWT_SECRET', 'test-secret');
      vi.stubEnv('FRONTEND_URL', 'https://app.example.com');
      mockRolesService.assertCanAssignRoleKey.mockResolvedValue(undefined);

      await service.inviteTeamMember('org-1', adminActor, {
        email: 'x@y.z',
        role: 'USER',
        sendEmail: false,
      } as any);

      expect(mockRolesService.assertCanAssignRoleKey).toHaveBeenCalledWith(
        'org-1',
        adminActor,
        'member'
      );
      vi.unstubAllEnvs();
    });

    it('signs the invite when the role is within the inviter ceiling', async () => {
      vi.stubEnv('JWT_SECRET', 'test-secret');
      vi.stubEnv('FRONTEND_URL', 'https://app.example.com');
      mockRolesService.assertCanAssignRole.mockResolvedValue(undefined);

      const result = await service.inviteTeamMember('org-1', ownerActor, {
        email: 'x@y.z',
        roleId: 'role-editor',
        sendEmail: false,
      } as any);

      expect(mockRolesService.assertCanAssignRole).toHaveBeenCalledWith(
        'org-1',
        ownerActor,
        'role-editor'
      );
      expect(result.url).toContain('https://app.example.com/?org=');
      vi.unstubAllEnvs();
    });
  });

  describe('deleteTeamMember', () => {
    beforeEach(() => {
      mockRepo.getOwnerRoleIds.mockResolvedValue(['role-owner']);
    });

    it('rejects removing your own membership even as the owner', async () => {
      await expect(
        service.deleteTeamMember(orgAs('role-owner'), 'u-owner', 'u-owner')
      ).rejects.toMatchObject({
        message: 'You cannot remove your own membership',
        status: 403,
      });
      expect(mockRepo.getOrgsByUserId).not.toHaveBeenCalled();
      expect(mockRepo.deleteTeamMember).not.toHaveBeenCalled();
    });

    it('rejects deleting the sole owner', async () => {
      mockRepo.getOrgsByUserId.mockResolvedValue([
        { id: 'org-1', users: [{ roleId: 'role-owner' }] },
      ]);
      mockRolesService.countOwners.mockResolvedValue(1);

      await expect(
        service.deleteTeamMember(orgAs('role-owner'), 'u-target', 'u-actor')
      ).rejects.toThrow('Cannot remove the last owner');
      expect(mockRepo.deleteTeamMember).not.toHaveBeenCalled();
    });

    it('treats a duplicate system owner role as an owner when pruning', async () => {
      mockRepo.getOwnerRoleIds.mockResolvedValue([
        'role-owner',
        'role-owner-legacy',
      ]);
      mockRepo.getOrgsByUserId.mockResolvedValue([
        { id: 'org-1', users: [{ roleId: 'role-owner-legacy' }] },
      ]);
      mockRolesService.countOwners.mockResolvedValue(1);

      await expect(
        service.deleteTeamMember(orgAs('role-owner'), 'u-target')
      ).rejects.toThrow('Cannot remove the last owner');
      expect(mockRepo.deleteTeamMember).not.toHaveBeenCalled();
    });

    it('rejects deleting a user outside the organization as a 404', async () => {
      mockRepo.getOrgsByUserId.mockResolvedValue([]);

      await expect(
        service.deleteTeamMember(orgAs('role-owner'), 'u-target', 'u-actor')
      ).rejects.toMatchObject({ status: 404 });
      expect(mockRepo.deleteTeamMember).not.toHaveBeenCalled();
    });

    it('allows deleting an owner when another owner remains', async () => {
      mockRepo.getOrgsByUserId.mockResolvedValue([
        { id: 'org-1', users: [{ roleId: 'role-owner' }] },
      ]);
      mockRolesService.countOwners.mockResolvedValue(2);
      mockRepo.deleteTeamMember.mockResolvedValue({ id: 'uo-1' });

      await service.deleteTeamMember(orgAs('role-owner'), 'u-target', 'u-actor');

      expect(mockRepo.deleteTeamMember).toHaveBeenCalledWith('org-1', 'u-target');
    });

    it('allows deleting a non-owner member without counting owners', async () => {
      mockRepo.getOrgsByUserId.mockResolvedValue([
        { id: 'org-1', users: [{ roleId: 'role-member' }] },
      ]);
      mockRepo.deleteTeamMember.mockResolvedValue({ id: 'uo-1' });

      await service.deleteTeamMember(orgAs('role-owner'), 'u-target', 'u-actor');

      expect(mockRolesService.countOwners).not.toHaveBeenCalled();
      expect(mockRepo.deleteTeamMember).toHaveBeenCalledWith('org-1', 'u-target');
    });
  });

  describe('leaveOrganization', () => {
    beforeEach(() => {
      mockRepo.getOwnerRoleIds.mockResolvedValue(['role-owner']);
    });

    it('lets a regular member leave and selects the next active org', async () => {
      mockRepo.getOrgsByUserId.mockResolvedValue([
        { id: 'org-1', users: [{ roleId: 'role-member', disabled: false }] },
        { id: 'org-2', users: [{ roleId: 'role-member', disabled: false }] },
      ]);
      mockRepo.leaveOrganization.mockResolvedValue({ id: 'uo-1' });

      const result = await service.leaveOrganization(orgAs('role-member'), adminActor);

      expect(mockRolesService.countOwners).not.toHaveBeenCalled();
      expect(mockRepo.leaveOrganization).toHaveBeenCalledWith('org-1', 'u-admin');
      expect(result).toEqual({ nextOrgId: 'org-2' });
    });

    it('returns no next org when the member has no other active organization', async () => {
      mockRepo.getOrgsByUserId.mockResolvedValue([
        { id: 'org-1', users: [{ roleId: 'role-member', disabled: false }] },
        { id: 'org-2', users: [{ roleId: 'role-member', disabled: true }] },
      ]);
      mockRepo.leaveOrganization.mockResolvedValue({ id: 'uo-1' });

      await expect(
        service.leaveOrganization(orgAs('role-member'), adminActor)
      ).resolves.toEqual({ nextOrgId: null });
    });

    it('refuses the last enabled owner without touching the membership', async () => {
      mockRepo.getOrgsByUserId.mockResolvedValue([
        { id: 'org-1', users: [{ roleId: 'role-owner', disabled: false }] },
      ]);
      mockRolesService.countOwners.mockResolvedValue(1);

      await expect(
        service.leaveOrganization(orgAs('role-owner'), ownerActor)
      ).rejects.toMatchObject({
        message: 'Cannot leave as the last owner',
        status: 403,
      });
      expect(mockRepo.leaveOrganization).not.toHaveBeenCalled();
    });

    it('lets an owner leave when another enabled owner remains', async () => {
      mockRepo.getOrgsByUserId.mockResolvedValue([
        { id: 'org-1', users: [{ roleId: 'role-owner', disabled: false }] },
      ]);
      mockRolesService.countOwners.mockResolvedValue(2);
      mockRepo.leaveOrganization.mockResolvedValue({ id: 'uo-1' });

      await expect(
        service.leaveOrganization(orgAs('role-owner'), ownerActor)
      ).resolves.toEqual({ nextOrgId: null });
      expect(mockRepo.leaveOrganization).toHaveBeenCalledWith('org-1', 'u-owner');
    });

    it('404s when the caller is not a member of the selected org', async () => {
      mockRepo.getOrgsByUserId.mockResolvedValue([]);

      await expect(
        service.leaveOrganization(orgAs('role-member'), adminActor)
      ).rejects.toMatchObject({ status: 404 });
      expect(mockRepo.leaveOrganization).not.toHaveBeenCalled();
    });
  });

  describe('changeTeamMemberRole', () => {
    beforeEach(() => {
      mockRepo.getOwnerRoleIds.mockResolvedValue(['role-owner']);
    });

    it('rejects changing a user outside the organization as a 404', async () => {
      mockRepo.getOrgsByUserId.mockResolvedValue([]);

      await expect(
        service.changeTeamMemberRole(orgAs('role-owner'), ownerActor, 'u-target', 'USER')
      ).rejects.toMatchObject({ status: 404 });
      expect(mockRepo.changeTeamMemberRole).not.toHaveBeenCalled();
    });

    it("403s on the legacy bypass: role:'USER' + roleId:<owner> as admin", async () => {
      mockRepo.getOrgsByUserId.mockResolvedValue([
        { id: 'org-1', users: [{ roleId: 'role-member' }] },
      ]);
      mockRolesService.assertCanAssignRole.mockRejectedValue(
        new HttpException(
          'Cannot assign a role with permissions beyond your own',
          403
        )
      );

      await expect(
        service.changeTeamMemberRole(orgAs('role-admin'), adminActor, 'u-target', 'USER', 'role-owner')
      ).rejects.toThrow('Cannot assign a role with permissions beyond your own');
      expect(mockRepo.changeTeamMemberRole).not.toHaveBeenCalled();
    });

    it('rejects demoting the sole owner through the legacy route', async () => {
      mockRepo.getOrgsByUserId.mockResolvedValue([
        { id: 'org-1', users: [{ roleId: 'role-owner' }] },
      ]);
      mockRolesService.assertCanAssignRole.mockResolvedValue(undefined);
      mockRolesService.countOwners.mockResolvedValue(1);

      await expect(
        service.changeTeamMemberRole(orgAs('role-owner'), ownerActor, 'u-target', 'USER', 'role-admin')
      ).rejects.toThrow('Cannot remove the last owner');
      expect(mockRepo.changeTeamMemberRole).not.toHaveBeenCalled();
    });

    it('403s when a non-owner admin demotes another owner through an explicit roleId', async () => {
      mockRepo.getOrgsByUserId.mockResolvedValue([
        { id: 'org-1', users: [{ roleId: 'role-owner' }] },
      ]);
      mockRolesService.assertCanAssignRole.mockResolvedValue(undefined);
      mockRolesService.countOwners.mockResolvedValue(2);

      await expect(
        service.changeTeamMemberRole(orgAs('role-admin'), adminActor, 'u-target', 'USER', 'role-admin')
      ).rejects.toThrow('Only an owner can change another owner');
      expect(mockRepo.changeTeamMemberRole).not.toHaveBeenCalled();
    });

    it('lets an owner demote another owner through an explicit roleId when another owner remains', async () => {
      mockRepo.getOrgsByUserId.mockResolvedValue([
        { id: 'org-1', users: [{ roleId: 'role-owner' }] },
      ]);
      mockRolesService.assertCanAssignRole.mockResolvedValue(undefined);
      mockRolesService.countOwners.mockResolvedValue(2);
      mockRepo.changeTeamMemberRole.mockResolvedValue({ id: 'uo-1' });

      await service.changeTeamMemberRole(orgAs('role-owner'), ownerActor, 'u-target', 'USER', 'role-admin');

      expect(mockRepo.changeTeamMemberRole).toHaveBeenCalledWith(
        'org-1',
        'u-target',
        'USER',
        'role-admin'
      );
    });

    it('lets a non-owner superadmin demote another owner through an explicit roleId when another owner remains', async () => {
      mockRepo.getOrgsByUserId.mockResolvedValue([
        { id: 'org-1', users: [{ roleId: 'role-owner' }] },
      ]);
      mockRolesService.assertCanAssignRole.mockResolvedValue(undefined);
      mockRolesService.countOwners.mockResolvedValue(2);
      mockRepo.changeTeamMemberRole.mockResolvedValue({ id: 'uo-1' });

      await service.changeTeamMemberRole(orgAs('role-admin'), superAdminActor, 'u-target', 'USER', 'role-admin');

      expect(mockRepo.changeTeamMemberRole).toHaveBeenCalledWith('org-1', 'u-target', 'USER', 'role-admin');
    });

    it('keeps the level guard on the pure legacy role-string path', async () => {
      mockRepo.getOrgsByUserId.mockResolvedValue([
        { id: 'org-1', users: [{ roleId: 'role-owner' }] },
      ]);

      // admin (level 1) acting on an owner (level 2) is rejected as before.
      await expect(
        service.changeTeamMemberRole(orgAs('role-admin'), adminActor, 'u-target', 'USER')
      ).rejects.toMatchObject({
        message: 'You do not have permission to change this user role',
        status: 403,
      });
      expect(mockRolesService.assertCanAssignRole).not.toHaveBeenCalled();
      expect(mockRepo.changeTeamMemberRole).not.toHaveBeenCalled();
    });

    it('lets an owner demote an admin via the pure legacy path', async () => {
      mockRepo.getOrgsByUserId.mockResolvedValue([
        { id: 'org-1', users: [{ roleId: 'role-admin' }] },
      ]);
      mockRepo.changeTeamMemberRole.mockResolvedValue({ id: 'uo-1' });

      await service.changeTeamMemberRole(orgAs('role-owner'), ownerActor, 'u-target', 'USER');

      expect(mockRepo.changeTeamMemberRole).toHaveBeenCalledWith(
        'org-1',
        'u-target',
        'USER',
        undefined
      );
    });
  });

  describe('reEnableNonOwnerUsers', () => {
    it('delegates the seat-limit reconciliation to the repository', async () => {
      mockRepo.reEnableNonOwnerUsers.mockResolvedValue({ count: 7 });

      await expect(service.reEnableNonOwnerUsers('org-1', 10)).resolves.toEqual({
        count: 7,
      });
      expect(mockRepo.reEnableNonOwnerUsers).toHaveBeenCalledWith('org-1', 10);
    });
  });

  describe('reEnableTeamMember', () => {
    beforeEach(() => {
      mockRepo.getOwnerRoleIds.mockResolvedValue(['role-owner']);
    });

    it('re-enables a disabled member for an owner actor', async () => {
      mockRepo.getOrgsByUserId.mockResolvedValue([
        { id: 'org-1', users: [{ roleId: 'role-member' }] },
      ]);
      mockRepo.reEnableTeamMember.mockResolvedValue({ id: 'uo-1' });

      await expect(
        service.reEnableTeamMember(orgAs('role-owner'), ownerActor, 'u-target')
      ).resolves.toEqual({ id: 'uo-1' });
      expect(mockRepo.reEnableTeamMember).toHaveBeenCalledWith('org-1', 'u-target');
    });

    it('404s when the target is not a member of the organization', async () => {
      mockRepo.getOrgsByUserId.mockResolvedValue([
        { id: 'org-other', users: [{ roleId: 'role-member' }] },
      ]);

      await expect(
        service.reEnableTeamMember(orgAs('role-owner'), ownerActor, 'u-target')
      ).rejects.toMatchObject({
        status: 404,
        message: 'User is not part of this organization',
      });
      expect(mockRepo.reEnableTeamMember).not.toHaveBeenCalled();
    });

    it('rejects an admin trying to re-enable an owner', async () => {
      mockRepo.getOrgsByUserId.mockResolvedValue([
        { id: 'org-1', users: [{ roleId: 'role-owner' }] },
      ]);

      await expect(
        service.reEnableTeamMember(orgAs('role-admin'), adminActor, 'u-target')
      ).rejects.toMatchObject({
        status: 403,
        message: 'You do not have permission to re-enable this user',
      });
      expect(mockRepo.reEnableTeamMember).not.toHaveBeenCalled();
    });

    it('lets an admin re-enable a non-owner member', async () => {
      mockRepo.getOrgsByUserId.mockResolvedValue([
        { id: 'org-1', users: [{ roleId: 'role-member' }] },
      ]);
      mockRepo.reEnableTeamMember.mockResolvedValue({ id: 'uo-1' });

      await expect(
        service.reEnableTeamMember(orgAs('role-admin'), adminActor, 'u-target')
      ).resolves.toEqual({ id: 'uo-1' });
      expect(mockRepo.reEnableTeamMember).toHaveBeenCalledWith('org-1', 'u-target');
    });
  });
});
