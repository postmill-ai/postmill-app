import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import { QuotaExceededException } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/quota.exception';

const mockOrganization = {
  organization: {
    update: vi.fn(),
    findFirst: vi.fn(),
    create: vi.fn(),
    $transaction: vi.fn((callback) => callback({
      user: mockUser.user,
      organization: mockOrganization.organization,
      userOrganization: mockUserOrg.userOrganization,
      $queryRaw: vi.fn().mockResolvedValue([]),
    })),
  },
};
const mockUserOrg = {
  userOrganization: {
    create: vi.fn(),
    findUnique: vi.fn(),
    update: vi.fn(),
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
import { TEAM_SEAT_LIMIT_MESSAGE } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/effective.limits';

const orgModel = mockOrganization.organization;
const userOrgModel = mockUserOrg.userOrganization;
const userModel = mockUser.user;
const appRoleModel = mockAppRole.appRole;

describe('OrganizationRepository', () => {
  let repository: OrganizationRepository;

  beforeEach(() => {
    vi.clearAllMocks();
    userModel.findFirst.mockReset();
    repository = new OrganizationRepository(
      mockPrismaRepository(mockOrganization) as any,
      mockPrismaRepository(mockUserOrg) as any,
      mockPrismaRepository(mockUser) as any,
      mockPrismaRepository({}) as any,
      mockPrismaRepository(mockAppRole) as any,
      mockPrismaRepository({ $transaction: orgModel.$transaction }) as any
    );
  });

  afterEach(() => {
    delete process.env.STRIPE_PUBLISHABLE_KEY;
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

  describe('getInviteJoinFailureReason', () => {
    it('reports a consumed invite', async () => {
      userModel.findFirst.mockResolvedValue({ id: 'someone-else' });

      await expect(
        repository.getInviteJoinFailureReason('invite-1', 'org-1')
      ).resolves.toBe('invitation_already_used');
    });

    it('reports the STARTER seat limit when billing is enabled', async () => {
      process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
      try {
        userModel.findFirst.mockResolvedValue(null);
        orgModel.findFirst.mockResolvedValue({
          subscription: { subscriptionTier: 'STARTER' },
        });
        userOrgModel.count.mockResolvedValue(1);

        await expect(
          repository.getInviteJoinFailureReason('invite-1', 'org-1')
        ).resolves.toBe('workspace_plan_requires_upgrade');
      } finally {
        delete process.env.STRIPE_PUBLISHABLE_KEY;
      }
    });

    it('reports a paid workspace at its effective seat cap', async () => {
      process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
      try {
        userModel.findFirst.mockResolvedValue(null);
        orgModel.findFirst.mockResolvedValue({
          subscription: {
            subscriptionTier: 'PRO',
            totalChannels: 10,
            extraTeamMembers: 0,
            limitOverrides: null,
            gracePeriodEnd: null,
            cancelAt: null,
            deletedAt: null,
          },
        });
        userOrgModel.count.mockResolvedValue(3);

        await expect(
          repository.getInviteJoinFailureReason('invite-1', 'org-1')
        ).resolves.toBe('workspace_plan_requires_upgrade');
      } finally {
        delete process.env.STRIPE_PUBLISHABLE_KEY;
      }
    });

    it('returns null when the invite is still usable on a paid plan', async () => {
      userModel.findFirst.mockResolvedValue(null);
      orgModel.findFirst.mockResolvedValue({
        subscription: { subscriptionTier: 'TEAM' },
      });
      userOrgModel.count.mockResolvedValue(1);

      await expect(
        repository.getInviteJoinFailureReason('invite-1', 'org-1')
      ).resolves.toBeNull();
    });
  });

  describe('invite redemption seat capacity', () => {
    const originalStripeKey = process.env.STRIPE_PUBLISHABLE_KEY;
    const subscription = (overrides: Record<string, unknown> = {}) => ({
      subscriptionTier: 'PRO',
      totalChannels: 10,
      extraTeamMembers: 0,
      limitOverrides: null,
      gracePeriodEnd: null,
      cancelAt: null,
      deletedAt: null,
      ...overrides,
    });

    beforeEach(() => {
      process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
    });

    afterEach(() => {
      if (originalStripeKey === undefined) {
        delete process.env.STRIPE_PUBLISHABLE_KEY;
      } else {
        process.env.STRIPE_PUBLISHABLE_KEY = originalStripeKey;
      }
    });

    it('refuses an existing user at the effective enabled-seat cap without writing', async () => {
      appRoleModel.findFirst.mockResolvedValue({ id: 'role-member', key: 'member' });
      userModel.findFirst.mockResolvedValue(null);
      userOrgModel.findUnique.mockResolvedValue(null);
      orgModel.findFirst.mockResolvedValue({ subscription: subscription() });
      userOrgModel.count.mockResolvedValue(3);

      await expect(
        repository.addUserToOrg('u-1', 'invite-1', 'org-1', 'USER')
      ).resolves.toBe(false);
      expect(userOrgModel.create).not.toHaveBeenCalled();
      expect(userModel.update).not.toHaveBeenCalled();
    });

    it('counts team-seat add-ons and overrides in the effective cap', async () => {
      appRoleModel.findFirst.mockResolvedValue({ id: 'role-member', key: 'member' });
      userModel.findFirst.mockResolvedValue(null);
      userOrgModel.findUnique.mockResolvedValue(null);
      orgModel.findFirst.mockResolvedValue({
        subscription: subscription({
          extraTeamMembers: 2,
          limitOverrides: { team_members: 6 },
        }),
      });
      userOrgModel.count.mockResolvedValue(5);
      userOrgModel.create.mockResolvedValue({ id: 'uo-1', organizationId: 'org-1' });

      await expect(
        repository.addUserToOrg('u-1', 'invite-1', 'org-1', 'USER')
      ).resolves.toEqual({ id: 'uo-1', organizationId: 'org-1' });
      expect(userOrgModel.create).toHaveBeenCalled();
    });

    it('falls back to the STARTER allowance when the grace window lapsed', async () => {
      appRoleModel.findFirst.mockResolvedValue({ id: 'role-member', key: 'member' });
      userModel.findFirst.mockResolvedValue(null);
      userOrgModel.findUnique.mockResolvedValue(null);
      orgModel.findFirst.mockResolvedValue({
        subscription: subscription({ gracePeriodEnd: new Date('2000-01-01') }),
      });
      userOrgModel.count.mockResolvedValue(1);

      await expect(
        repository.addUserToOrg('u-1', 'invite-1', 'org-1', 'USER')
      ).resolves.toBe(false);
      expect(userOrgModel.create).not.toHaveBeenCalled();
      expect(userModel.update).not.toHaveBeenCalled();
    });

    it('still returns the existing membership when a member replays an invite at capacity', async () => {
      const membership = { id: 'uo-1', userId: 'u-1', organizationId: 'org-1' };
      userModel.findFirst.mockResolvedValue({ id: 'u-1' });
      userOrgModel.findUnique.mockResolvedValue(membership);
      userOrgModel.count.mockResolvedValue(3);

      await expect(
        repository.addUserToOrg('u-1', 'invite-1', 'org-1', 'USER')
      ).resolves.toBe(membership);
      expect(userOrgModel.count).not.toHaveBeenCalled();
      expect(userOrgModel.create).not.toHaveBeenCalled();
    });

    it('rejects a new invited account at the cap without creating the user', async () => {
      appRoleModel.findFirst.mockResolvedValue({ id: 'role-member', key: 'member' });
      userModel.findFirst.mockResolvedValue(null);
      orgModel.findFirst.mockResolvedValue({ subscription: subscription() });
      userOrgModel.count.mockResolvedValue(3);

      await expect(
        repository.createInvitedUser(
          {
            company: 'Invited org',
            email: 'invitee@example.com',
            password: 'secret123',
            provider: 'LOCAL' as const,
          },
          false,
          'ip',
          'ua',
          { orgId: 'org-1', role: 'USER' as const, id: 'invite-1' }
        )
      ).rejects.toThrow(TEAM_SEAT_LIMIT_MESSAGE);
      expect(userModel.create).not.toHaveBeenCalled();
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

    it('propagates a membership write failure so the transaction rolls back', async () => {
      appRoleModel.findFirst.mockResolvedValue({ id: 'role-member', key: 'member' });
      userModel.findFirst.mockResolvedValue(null);
      userModel.create.mockResolvedValue({ id: 'u-1', email: 'new@example.com' });
      userOrgModel.create.mockRejectedValue(new Error('db gone'));

      await expect(
        repository.createTeamUser('org-1', 'new@example.com', 'secret123', 'member')
      ).rejects.toThrow('db gone');
      // The transaction owns rollback now; an explicit compensating delete would
      // double-count and could remove a user created by another request.
      expect(userModel.delete).not.toHaveBeenCalled();
    });

    // KAN-1111: the controller entitlement gate runs before the repository, so
    // two concurrent creates can both pass it. The repository must re-check the
    // enabled-seat count under the same per-org lock the invite path uses.
    it('rejects a direct create when the last seat was taken meanwhile', async () => {
      process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
      appRoleModel.findFirst.mockResolvedValue({ id: 'role-member', key: 'member' });
      userModel.findFirst.mockResolvedValue(null);
      orgModel.findFirst.mockResolvedValue({
        subscription: { subscriptionTier: 'STARTER', extraTeamMembers: 0 },
      });
      userOrgModel.count.mockResolvedValue(1);

      await expect(
        repository.createTeamUser('org-1', 'new@example.com', 'secret123', 'member')
      ).rejects.toBeInstanceOf(QuotaExceededException);
      expect(userModel.create).not.toHaveBeenCalled();
      expect(userOrgModel.create).not.toHaveBeenCalled();
    });

    it('admits a direct create when the org still has an enabled seat', async () => {
      process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
      appRoleModel.findFirst.mockResolvedValue({ id: 'role-member', key: 'member' });
      userModel.findFirst.mockResolvedValue(null);
      orgModel.findFirst.mockResolvedValue({
        subscription: { subscriptionTier: 'STARTER', extraTeamMembers: 0 },
      });
      userOrgModel.count.mockResolvedValue(0);
      userModel.create.mockResolvedValue({ id: 'u-1', email: 'new@example.com' });
      userOrgModel.create.mockResolvedValue({ id: 'uo-1' });

      await expect(
        repository.createTeamUser('org-1', 'new@example.com', 'secret123', 'member')
      ).resolves.toEqual({ id: 'u-1', email: 'new@example.com', role: 'member' });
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
});
