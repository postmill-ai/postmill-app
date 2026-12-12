import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BadRequestException } from '@nestjs/common';

const mockQueryRaw = vi.fn().mockResolvedValue([]);
const mockOrganization = {
  organization: {
    update: vi.fn(),
    findFirst: vi.fn(),
    create: vi.fn(),
    $transaction: vi.fn((callback) => callback({
      user: mockUser.user,
      organization: mockOrganization.organization,
      userOrganization: mockUserOrg.userOrganization,
      appRole: mockAppRole.appRole,
      $executeRaw: vi.fn(async () => 1),
      $queryRaw: mockQueryRaw,
    })),
  },
};
const mockUserOrg = {
  userOrganization: {
    create: vi.fn(),
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    count: vi.fn(),
  },
};
const mockUser = {
  user: {
    findFirst: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  },
};
const mockAppRole = {
  appRole: {
    findFirst: vi.fn(),
  },
};

const mockPrismaRepository = (model: any) => ({ model });

import { OrganizationRepository } from './organization.repository';

const orgModel = mockOrganization.organization;
const userOrgModel = mockUserOrg.userOrganization;
const userModel = mockUser.user;
const appRoleModel = mockAppRole.appRole;

describe('OrganizationRepository', () => {
  let repository: OrganizationRepository;

  beforeEach(() => {
    vi.clearAllMocks();
    userModel.findFirst.mockReset();
    appRoleModel.findFirst.mockReset();
    userOrgModel.findFirst.mockReset();
    userOrgModel.count.mockReset();
    repository = new OrganizationRepository(
      mockPrismaRepository(mockOrganization) as any,
      mockPrismaRepository(mockUserOrg) as any,
      mockPrismaRepository(mockUser) as any,
      mockPrismaRepository({}) as any,
      mockPrismaRepository(mockAppRole) as any,
      mockPrismaRepository({ $transaction: orgModel.$transaction }) as any
    );
  });

  describe('markSetupCompleted', () => {
    it('sets setupCompletedAt to a non-null timestamp', async () => {
      const now = new Date();
      orgModel.update.mockResolvedValue({
        id: 'org-1',
        setupCompletedAt: now,
      });

      const result = await repository.markSetupCompleted('org-1');

      expect(orgModel.update).toHaveBeenCalledWith({
        where: { id: 'org-1' },
        data: { setupCompletedAt: expect.any(Date) },
      });
      expect(result.setupCompletedAt).toEqual(now);
    });

    it('is idempotent on repeat calls', async () => {
      orgModel.update.mockResolvedValue({
        id: 'org-1',
        setupCompletedAt: new Date(),
      });

      await repository.markSetupCompleted('org-1');
      await repository.markSetupCompleted('org-1');

      expect(orgModel.update).toHaveBeenCalledTimes(2);
    });
  });

  // F1 — every caller-supplied roleId must resolve inside the org scope
  // (system template role or a role owned by the org), at all three sinks.
  const orgScopedWhere = {
    id: 'foreign-role',
    OR: [
      { organizationId: null, isSystem: true },
      { organizationId: 'org-1' },
    ],
  };

  describe('addUserToOrg role resolution', () => {
    beforeEach(() => {
      userModel.findFirst.mockResolvedValue(null); // invite id unused
      orgModel.findFirst.mockResolvedValue({
        subscription: { subscriptionTier: 'TEAM' },
      });
    });

    it('takes the organization membership lock before inserting the membership', async () => {
      appRoleModel.findFirst.mockResolvedValue({ id: 'role-editor', key: 'editor' });
      userOrgModel.create.mockResolvedValue({ organizationId: 'org-1' });

      await repository.addUserToOrg('u-1', 'invite-1', 'org-1', 'USER');

      expect(mockQueryRaw).toHaveBeenCalledTimes(1);
      expect(mockQueryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        userOrgModel.create.mock.invocationCallOrder[0]
      );
    });

    it('skips the join when the organization was erased while waiting for the lock', async () => {
      appRoleModel.findFirst.mockResolvedValue({ id: 'role-editor', key: 'editor' });
      // First read is the pre-transaction subscription check; the locked
      // re-read inside the transaction finds no organization.
      orgModel.findFirst
        .mockResolvedValueOnce({ subscription: { subscriptionTier: 'TEAM' } })
        .mockResolvedValueOnce(null);

      await expect(
        repository.addUserToOrg('u-1', 'invite-1', 'org-1', 'USER')
      ).resolves.toBe(false);
      expect(userOrgModel.create).not.toHaveBeenCalled();
    });

    it('400s on a foreign-org roleId', async () => {
      appRoleModel.findFirst.mockResolvedValue(null);

      await expect(
        repository.addUserToOrg('u-1', 'invite-1', 'org-1', 'USER', 'foreign-role')
      ).rejects.toThrow(BadRequestException);
      await expect(
        repository.addUserToOrg('u-1', 'invite-1', 'org-1', 'USER', 'foreign-role')
      ).rejects.toThrow('Role not found in organization');
      expect(appRoleModel.findFirst).toHaveBeenCalledWith({
        where: orgScopedWhere,
      });
      expect(userOrgModel.create).not.toHaveBeenCalled();
    });

    it('accepts a roleId that resolves in the org scope', async () => {
      appRoleModel.findFirst.mockResolvedValue({ id: 'role-editor', key: 'editor' });
      userOrgModel.create.mockResolvedValue({ organizationId: 'org-1' });

      const result = await repository.addUserToOrg(
        'u-1',
        'invite-1',
        'org-1',
        'USER',
        'role-editor'
      );

      expect(userOrgModel.create).toHaveBeenCalledWith({
        data: { roleId: 'role-editor', userId: 'u-1', organizationId: 'org-1' },
      });
      expect(userModel.update).toHaveBeenCalledWith({
        where: { id: 'u-1' },
        data: { inviteId: 'invite-1' },
      });
      expect(result).toEqual({ organizationId: 'org-1' });
    });

    it('returns the existing row if a concurrent membership insert wins the race', async () => {
      const membership = { id: 'membership-1', userId: 'u-1', organizationId: 'org-1' };
      appRoleModel.findFirst.mockResolvedValue({ id: 'role-editor', key: 'editor' });
      userOrgModel.create.mockRejectedValue({ code: 'P2002' });
      userOrgModel.findUnique.mockResolvedValue(membership);

      await expect(
        repository.addUserToOrg('u-1', 'invite-1', 'org-1', 'USER')
      ).resolves.toBe(membership);
      expect(userModel.update).not.toHaveBeenCalled();
    });

    it('returns the existing membership when the same user replays an invite', async () => {
      const membership = { id: 'membership-1', userId: 'u-1', organizationId: 'org-1', roleId: 'original-role' };
      userModel.findFirst.mockResolvedValue({ id: 'u-1' });
      userOrgModel.findUnique.mockResolvedValue(membership);

      await expect(
        repository.addUserToOrg('u-1', 'invite-1', 'org-1', 'ADMIN', 'new-role')
      ).resolves.toBe(membership);

      expect(userOrgModel.create).not.toHaveBeenCalled();
      expect(userOrgModel.update).not.toHaveBeenCalled();
      expect(userModel.update).not.toHaveBeenCalled();
    });

    it('does not let a removed member rejoin with their consumed invite', async () => {
      userModel.findFirst.mockResolvedValue({ id: 'u-1' });
      userOrgModel.findUnique.mockResolvedValue(null);

      await expect(
        repository.addUserToOrg('u-1', 'invite-1', 'org-1', 'ADMIN')
      ).resolves.toBe(false);
      expect(userOrgModel.create).not.toHaveBeenCalled();
      expect(userModel.update).not.toHaveBeenCalled();
    });

    it('does not consume an unused invite opened by an existing member', async () => {
      const membership = { id: 'membership-1', userId: 'u-1', organizationId: 'org-1' };
      userOrgModel.findUnique.mockResolvedValue(membership);

      await expect(
        repository.addUserToOrg('u-1', 'invite-1', 'org-1', 'USER')
      ).resolves.toBe(membership);
      expect(userOrgModel.create).not.toHaveBeenCalled();
      expect(userModel.update).not.toHaveBeenCalled();
    });

    it('still rejects a consumed invite for a different user', async () => {
      userModel.findFirst.mockResolvedValue({ id: 'someone-else' });

      await expect(
        repository.addUserToOrg('u-1', 'invite-1', 'org-1', 'USER')
      ).resolves.toBe(false);
      expect(userOrgModel.findUnique).not.toHaveBeenCalled();
      expect(userOrgModel.create).not.toHaveBeenCalled();
    });
  });

  describe('createInvitedUser', () => {
    const body = {
      company: 'Unused personal org',
      email: 'new@example.com',
      password: 'secret123',
      provider: 'LOCAL' as const,
      preferredLanguage: 'de',
    };
    const invite = { orgId: 'org-1', role: 'USER' as const, id: 'invite-1', roleId: 'role-editor' };

    beforeEach(() => {
      appRoleModel.findFirst.mockResolvedValue({ id: 'role-editor', key: 'editor' });
      orgModel.findFirst.mockResolvedValue({ subscription: { subscriptionTier: 'TEAM' } });
      userModel.findFirst.mockResolvedValue(null);
      userModel.create.mockResolvedValue({ id: 'u-1', email: body.email });
      userOrgModel.create.mockResolvedValue({ id: 'uo-1', organizationId: 'org-1' });
    });

    it('creates the user and invited membership without creating an organization', async () => {
      const result = await repository.createInvitedUser(body, false, 'ip', 'ua', invite);

      expect(orgModel.$transaction).toHaveBeenCalledTimes(1);
      expect(mockQueryRaw).toHaveBeenCalledTimes(1);
      expect(orgModel.create).not.toHaveBeenCalled();
      expect(userModel.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          email: 'new@example.com',
          inviteId: 'invite-1',
          activated: true,
        }),
        include: { profile: true },
      });
      expect(userOrgModel.create).toHaveBeenCalledWith({
        data: { roleId: 'role-editor', userId: 'u-1', organizationId: 'org-1' },
      });
      expect(result).toEqual({
        user: { id: 'u-1', email: 'new@example.com' },
        membership: { id: 'uo-1', organizationId: 'org-1' },
      });
    });

    it('rejects a consumed invite before creating anything', async () => {
      userModel.findFirst.mockResolvedValueOnce({ id: 'existing-user' });

      await expect(
        repository.createInvitedUser(body, false, 'ip', 'ua', invite)
      ).rejects.toThrow('Invitation has already been used');
      expect(userModel.create).not.toHaveBeenCalled();
      expect(userOrgModel.create).not.toHaveBeenCalled();
      expect(orgModel.create).not.toHaveBeenCalled();
    });

    it('rejects a foreign role before opening the transaction', async () => {
      appRoleModel.findFirst.mockResolvedValue(null);

      await expect(
        repository.createInvitedUser(body, false, 'ip', 'ua', invite)
      ).rejects.toThrow('Role not found in organization');
      expect(orgModel.$transaction).not.toHaveBeenCalled();
      expect(userModel.create).not.toHaveBeenCalled();
    });

    it('does not create an org or membership when user creation fails', async () => {
      userModel.create.mockRejectedValue(new Error('database failure'));

      await expect(
        repository.createInvitedUser(body, false, 'ip', 'ua', invite)
      ).rejects.toThrow('database failure');
      expect(orgModel.create).not.toHaveBeenCalled();
      expect(userOrgModel.create).not.toHaveBeenCalled();
    });
  });

  describe('createTeamUser role resolution', () => {
    it('400s on a foreign-org roleId before creating the user', async () => {
      appRoleModel.findFirst.mockResolvedValue(null);

      await expect(
        repository.createTeamUser('org-1', 'new@example.com', 'secret123', 'member', 'foreign-role')
      ).rejects.toThrow('Role not found in organization');
      expect(appRoleModel.findFirst).toHaveBeenCalledWith({
        where: orgScopedWhere,
      });
      expect(userModel.create).not.toHaveBeenCalled();
    });

    it('creates the user with a role that resolves in the org scope', async () => {
      appRoleModel.findFirst.mockResolvedValue({ id: 'role-editor', key: 'editor' });
      userModel.create.mockResolvedValue({ id: 'u-1', email: 'new@example.com' });

      const result = await repository.createTeamUser(
        'org-1',
        'new@example.com',
        'secret123',
        'member',
        'role-editor'
      );

      expect(userOrgModel.create).toHaveBeenCalledWith({
        data: { userId: 'u-1', organizationId: 'org-1', roleId: 'role-editor' },
      });
      expect(result).toEqual({
        id: 'u-1',
        email: 'new@example.com',
        role: 'editor',
      });
    });

    // POSTMILL-APP-X — a duplicate email used to 500 on a bare Prisma P2002.
    it('409s when the email already exists, without creating anything', async () => {
      appRoleModel.findFirst.mockResolvedValue({ id: 'role-member', key: 'member' });
      userModel.findFirst.mockResolvedValue({ id: 'u-existing' });

      await expect(
        repository.createTeamUser('org-1', 'taken@example.com', 'secret123', 'member')
      ).rejects.toMatchObject({ status: 409 });
      expect(userModel.create).not.toHaveBeenCalled();
      expect(userOrgModel.create).not.toHaveBeenCalled();
    });

    it('maps a duplicate that races the pre-check (P2002) to the same 409', async () => {
      appRoleModel.findFirst.mockResolvedValue({ id: 'role-member', key: 'member' });
      userModel.findFirst.mockResolvedValue(null);
      userModel.create.mockRejectedValue(
        Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
      );

      await expect(
        repository.createTeamUser('org-1', 'taken@example.com', 'secret123', 'member')
      ).rejects.toMatchObject({ status: 409 });
    });

    it('deletes the user row when the membership write fails', async () => {
      appRoleModel.findFirst.mockResolvedValue({ id: 'role-member', key: 'member' });
      userModel.findFirst.mockResolvedValue(null);
      userModel.create.mockResolvedValue({ id: 'u-1', email: 'new@example.com' });
      userModel.delete.mockResolvedValue({});
      userOrgModel.create.mockRejectedValue(new Error('db gone'));

      await expect(
        repository.createTeamUser('org-1', 'new@example.com', 'secret123', 'member')
      ).rejects.toThrow('db gone');
      expect(userModel.delete).toHaveBeenCalledWith({ where: { id: 'u-1' } });
    });
  });

  describe('changeTeamMemberRole role resolution', () => {
    it('400s on a foreign-org roleId', async () => {
      appRoleModel.findFirst.mockResolvedValue(null);

      await expect(
        repository.changeTeamMemberRole('org-1', 'u-1', 'USER', 'foreign-role')
      ).rejects.toThrow('Role not found in organization');
      expect(appRoleModel.findFirst).toHaveBeenCalledWith({
        where: orgScopedWhere,
      });
      expect(userOrgModel.update).not.toHaveBeenCalled();
    });

    it('updates the membership with a role that resolves in the org scope', async () => {
      appRoleModel.findFirst.mockResolvedValue({ id: 'role-editor', key: 'editor' });
      userOrgModel.update.mockResolvedValue({ id: 'uo-1' });

      await repository.changeTeamMemberRole('org-1', 'u-1', 'USER', 'role-editor');

      expect(userOrgModel.update).toHaveBeenCalledWith({
        where: { userId_organizationId: { userId: 'u-1', organizationId: 'org-1' } },
        data: { roleId: 'role-editor' },
      });
    });
  });

  describe('owner invariant inside the mutation transaction', () => {
    const ownerRoleLookup = (ownerRoleId = 'role-owner') =>
      appRoleModel.findFirst.mockImplementation(async ({ where }: any) =>
        where.key === 'owner'
          ? { id: ownerRoleId }
          : { id: where.id ?? 'role-admin', key: 'admin' }
      );

    it('rejects demoting the last enabled owner after re-reading inside the transaction', async () => {
      ownerRoleLookup();
      userOrgModel.findFirst.mockResolvedValue({ roleId: 'role-owner', disabled: false });
      userOrgModel.count.mockResolvedValue(1);

      await expect(
        repository.changeTeamMemberRole('org-1', 'u-1', 'USER', 'role-admin')
      ).rejects.toMatchObject({ message: 'Cannot remove the last owner', status: 403 });
      expect(userOrgModel.count).toHaveBeenCalledWith({
        where: { organizationId: 'org-1', roleId: 'role-owner', disabled: false },
      });
      expect(userOrgModel.update).not.toHaveBeenCalled();
    });

    it('allows demoting an owner when another enabled owner remains', async () => {
      ownerRoleLookup();
      userOrgModel.findFirst.mockResolvedValue({ roleId: 'role-owner', disabled: false });
      userOrgModel.count.mockResolvedValue(2);
      userOrgModel.update.mockResolvedValue({ id: 'uo-1' });

      await repository.changeTeamMemberRole('org-1', 'u-1', 'USER', 'role-admin');

      expect(userOrgModel.update).toHaveBeenCalled();
    });

    it('does not count owners when the target is not an enabled owner', async () => {
      ownerRoleLookup();
      userOrgModel.findFirst.mockResolvedValue({ roleId: 'role-member', disabled: false });
      userOrgModel.update.mockResolvedValue({ id: 'uo-1' });

      await repository.changeTeamMemberRole('org-1', 'u-1', 'ADMIN');

      expect(userOrgModel.count).not.toHaveBeenCalled();
      expect(userOrgModel.update).toHaveBeenCalled();
    });

    it('rejects removing the last enabled owner', async () => {
      ownerRoleLookup();
      userOrgModel.findFirst.mockResolvedValue({ roleId: 'role-owner', disabled: false });
      userOrgModel.count.mockResolvedValue(1);

      await expect(repository.deleteTeamMember('org-1', 'u-1')).rejects.toMatchObject({
        message: 'Cannot remove the last owner',
        status: 403,
      });
      expect(userOrgModel.delete).not.toHaveBeenCalled();
    });

    it('allows removing an owner when another enabled owner remains', async () => {
      ownerRoleLookup();
      userOrgModel.findFirst.mockResolvedValue({ roleId: 'role-owner', disabled: false });
      userOrgModel.count.mockResolvedValue(2);
      userOrgModel.delete.mockResolvedValue({ id: 'uo-1' });

      await repository.deleteTeamMember('org-1', 'u-1');

      expect(userOrgModel.delete).toHaveBeenCalled();
    });

    it('does not count owners when removing a non-owner', async () => {
      ownerRoleLookup();
      userOrgModel.findFirst.mockResolvedValue({ roleId: 'role-member', disabled: false });
      userOrgModel.delete.mockResolvedValue({ id: 'uo-1' });

      await repository.deleteTeamMember('org-1', 'u-1');

      expect(userOrgModel.count).not.toHaveBeenCalled();
      expect(userOrgModel.delete).toHaveBeenCalled();
    });
  });
});
