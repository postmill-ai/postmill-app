import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { BadRequestException, Logger } from '@nestjs/common';
import { QuotaExceededException } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/quota.exception';

const mockExecuteRaw = vi.fn();
const mockTxQueryRaw = vi.fn();
const mockDigestQueue = {
  notificationDigestQueue: {
    deleteMany: vi.fn(),
  },
  notificationDigestDelivery: {
    deleteMany: vi.fn(),
  },
};
const mockDeletionIntent = {
  organizationDeletionIntent: {
    findUnique: vi.fn().mockResolvedValue(null),
    deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
  },
};
const mockOrganization = {
  organization: {
    update: vi.fn(),
    updateMany: vi.fn(),
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    create: vi.fn(),
    count: vi.fn(),
    $transaction: vi.fn((callback) => callback({
      user: mockUser.user,
      organization: mockOrganization.organization,
      userOrganization: mockUserOrg.userOrganization,
      organizationDeletionIntent: mockDeletionIntent.organizationDeletionIntent,
      appRole: mockAppRole.appRole,
      notificationDigestQueue: mockDigestQueue.notificationDigestQueue,
      notificationDigestDelivery: mockDigestQueue.notificationDigestDelivery,
      $executeRaw: mockExecuteRaw,
      $queryRaw: mockTxQueryRaw,
      apiKey: mockApiKey.apiKey,
      oAuthAuthorization: mockMemberCredentials.oAuthAuthorization,
      federationGrant: mockMemberCredentials.federationGrant,
    })),
  },
};
const mockUserOrg = {
  userOrganization: {
    create: vi.fn(),
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    count: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    updateMany: vi.fn(),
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
    findMany: vi.fn(),
  },
};
const mockApiKey = {
  apiKey: {
    updateMany: vi.fn(),
  },
};
const mockMemberCredentials = {
  oAuthAuthorization: { deleteMany: vi.fn() },
  federationGrant: { deleteMany: vi.fn() },
};

const mockPrismaRepository = (model: any) => ({ model });

import { OrganizationRepository } from './organization.repository';
import { TEAM_SEAT_LIMIT_MESSAGE } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/effective.limits';

const orgModel = mockOrganization.organization;
const userOrgModel = mockUserOrg.userOrganization;
const userModel = mockUser.user;
const appRoleModel = mockAppRole.appRole;
const digestQueueModel = mockDigestQueue.notificationDigestQueue;
const digestDeliveryModel = mockDigestQueue.notificationDigestDelivery;
const oauthAuthorizationModel = mockMemberCredentials.oAuthAuthorization;
const federationGrantModel = mockMemberCredentials.federationGrant;
const apiKeyModel = mockApiKey.apiKey;

describe('OrganizationRepository', () => {
  let repository: OrganizationRepository;

  beforeEach(() => {
    vi.clearAllMocks();
    userModel.findFirst.mockReset();
    orgModel.count.mockReset();
    mockTxQueryRaw.mockReset();
    appRoleModel.findFirst.mockReset();
    appRoleModel.findMany.mockReset();
    appRoleModel.findMany.mockResolvedValue([]);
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

  afterEach(() => {
    delete process.env.STRIPE_PUBLISHABLE_KEY;
  });

  describe('deleteTeamMember credential cleanup', () => {
    it('deletes the member’s OAuth authorizations and federation grants with the membership in one transaction', async () => {
      oauthAuthorizationModel.deleteMany.mockResolvedValue({ count: 2 });
      federationGrantModel.deleteMany.mockResolvedValue({ count: 1 });
      userOrgModel.delete.mockResolvedValue({ id: 'uo-1' });

      await expect(
        repository.deleteTeamMember('org-1', 'u-1')
      ).resolves.toEqual({ id: 'uo-1' });

      expect(orgModel.$transaction).toHaveBeenCalledTimes(1);
      expect(oauthAuthorizationModel.deleteMany).toHaveBeenCalledWith({
        where: { organizationId: 'org-1', userId: 'u-1' },
      });
      expect(federationGrantModel.deleteMany).toHaveBeenCalledWith({
        where: { organizationId: 'org-1', userId: 'u-1' },
      });
      expect(userOrgModel.delete).toHaveBeenCalledWith({
        where: {
          userId_organizationId: { userId: 'u-1', organizationId: 'org-1' },
        },
      });
    });

    it('does not delete another org’s credentials for the same user', async () => {
      userOrgModel.delete.mockResolvedValue({ id: 'uo-1' });

      await repository.deleteTeamMember('org-1', 'u-1');

      for (const model of [oauthAuthorizationModel, federationGrantModel]) {
        expect(model.deleteMany).toHaveBeenCalledTimes(1);
        expect(model.deleteMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({ organizationId: 'org-1' }),
          })
        );
      }
    });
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

  describe('deleteTeamMember', () => {
    it('deletes the member’s queued digest rows for the organization in the same transaction', async () => {
      const membership = { id: 'uo-1', userId: 'u-1', organizationId: 'org-1' };
      digestQueueModel.deleteMany.mockResolvedValue({ count: 2 });
      userOrgModel.delete.mockResolvedValue(membership);

      await expect(
        repository.deleteTeamMember('org-1', 'u-1')
      ).resolves.toEqual(membership);

      expect(orgModel.$transaction).toHaveBeenCalledTimes(1);
      expect(digestQueueModel.deleteMany).toHaveBeenCalledWith({
        where: { userId: 'u-1', organizationId: 'org-1' },
      });
      expect(digestDeliveryModel.deleteMany).toHaveBeenCalledWith({
        where: { userId: 'u-1', organizationId: 'org-1' },
      });
      expect(userOrgModel.delete).toHaveBeenCalledWith({
        where: {
          userId_organizationId: { userId: 'u-1', organizationId: 'org-1' },
        },
      });
    });

    it('does not remove the membership when the digest cleanup fails', async () => {
      digestQueueModel.deleteMany.mockRejectedValue(new Error('db down'));

      await expect(
        repository.deleteTeamMember('org-1', 'u-1')
      ).rejects.toThrow('db down');
      expect(userOrgModel.delete).not.toHaveBeenCalled();
    });
  });

  describe('leaveOrganization', () => {
    beforeEach(() => {
      appRoleModel.findMany.mockResolvedValue([{ id: 'role-owner' }]);
      // #1882 adds a digest-cleanup failure case whose rejected implementation
      // would otherwise survive `vi.clearAllMocks()` into this block.
      digestQueueModel.deleteMany.mockResolvedValue({ count: 0 });
      digestDeliveryModel.deleteMany.mockResolvedValue({ count: 0 });
    });

    it('deletes this organization’s digest rows and the membership in one transaction', async () => {
      userOrgModel.findFirst.mockResolvedValue({
        roleId: 'role-member',
        disabled: false,
      });
      userOrgModel.delete.mockResolvedValue({ id: 'uo-1' });

      await expect(
        repository.leaveOrganization('org-1', 'u-1')
      ).resolves.toEqual({ id: 'uo-1' });

      expect(orgModel.$transaction).toHaveBeenCalledTimes(1);
      expect(digestQueueModel.deleteMany).toHaveBeenCalledWith({
        where: { userId: 'u-1', organizationId: 'org-1' },
      });
      expect(digestDeliveryModel.deleteMany).toHaveBeenCalledWith({
        where: { userId: 'u-1', organizationId: 'org-1' },
      });
      expect(userOrgModel.delete).toHaveBeenCalledWith({
        where: {
          userId_organizationId: { userId: 'u-1', organizationId: 'org-1' },
        },
      });
    });

    it('retires OAuth authorizations, federation grants, and active API keys for this org in the same transaction', async () => {
      userOrgModel.findFirst.mockResolvedValue({
        roleId: 'role-member',
        disabled: false,
      });
      userOrgModel.delete.mockResolvedValue({ id: 'uo-1' });

      await expect(
        repository.leaveOrganization('org-1', 'u-1')
      ).resolves.toEqual({ id: 'uo-1' });

      expect(orgModel.$transaction).toHaveBeenCalledTimes(1);
      expect(oauthAuthorizationModel.deleteMany).toHaveBeenCalledWith({
        where: { organizationId: 'org-1', userId: 'u-1' },
      });
      expect(federationGrantModel.deleteMany).toHaveBeenCalledWith({
        where: { organizationId: 'org-1', userId: 'u-1' },
      });
      expect(apiKeyModel.updateMany).toHaveBeenCalledWith({
        where: { userId: 'u-1', organizationId: 'org-1', revokedAt: null },
        data: { revokedAt: expect.any(Date) },
      });
    });

    it('refuses the last enabled owner before deleting digest rows, credentials, or membership', async () => {
      userOrgModel.findFirst.mockResolvedValue({
        roleId: 'role-owner',
        disabled: false,
      });
      userOrgModel.count.mockResolvedValue(1);

      await expect(
        repository.leaveOrganization('org-1', 'u-1')
      ).rejects.toThrow('Cannot remove the last owner');
      expect(digestQueueModel.deleteMany).not.toHaveBeenCalled();
      expect(oauthAuthorizationModel.deleteMany).not.toHaveBeenCalled();
      expect(federationGrantModel.deleteMany).not.toHaveBeenCalled();
      expect(apiKeyModel.updateMany).not.toHaveBeenCalled();
      expect(userOrgModel.delete).not.toHaveBeenCalled();
    });

    it('allows an owner to leave when another enabled owner remains', async () => {
      userOrgModel.findFirst.mockResolvedValue({
        roleId: 'role-owner',
        disabled: false,
      });
      userOrgModel.count.mockResolvedValue(2);
      userOrgModel.delete.mockResolvedValue({ id: 'uo-1' });

      await expect(
        repository.leaveOrganization('org-1', 'u-1')
      ).resolves.toEqual({ id: 'uo-1' });
      expect(digestQueueModel.deleteMany).toHaveBeenCalled();
    });

    it('404s when the membership disappeared before the transaction', async () => {
      userOrgModel.findFirst.mockResolvedValue(null);

      await expect(
        repository.leaveOrganization('org-1', 'u-1')
      ).rejects.toMatchObject({ status: 404 });
      expect(digestQueueModel.deleteMany).not.toHaveBeenCalled();
      expect(userOrgModel.delete).not.toHaveBeenCalled();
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

      expect(mockTxQueryRaw).toHaveBeenCalledTimes(1);
      expect(mockTxQueryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        userOrgModel.create.mock.invocationCallOrder[0]
      );
    });

    it('skips the join when the organization was erased while waiting for the lock', async () => {
      appRoleModel.findFirst.mockResolvedValue({ id: 'role-editor', key: 'editor' });
      userModel.findFirst.mockResolvedValue(null);
      userOrgModel.findUnique.mockResolvedValue(null);
      orgModel.findFirst.mockResolvedValue(null);

      await expect(
        repository.addUserToOrg('u-1', 'invite-1', 'org-1', 'USER')
      ).resolves.toBe(false);
      expect(userOrgModel.create).not.toHaveBeenCalled();
    });

    it('skips the join while the organization has a durable deletion claim', async () => {
      appRoleModel.findFirst.mockResolvedValue({ id: 'role-editor', key: 'editor' });
      mockDeletionIntent.organizationDeletionIntent.findUnique.mockResolvedValueOnce({
        id: 'claim-1',
      });

      await expect(
        repository.addUserToOrg('u-1', 'invite-1', 'org-1', 'USER')
      ).resolves.toBe(false);
      expect(userOrgModel.create).not.toHaveBeenCalled();
    });

    it('clears an expired unconfirmed deletion claim and admits the join', async () => {
      appRoleModel.findFirst.mockResolvedValue({ id: 'role-editor', key: 'editor' });
      userOrgModel.create.mockResolvedValue({ organizationId: 'org-1' });
      mockDeletionIntent.organizationDeletionIntent.findUnique.mockResolvedValueOnce({
        id: 'claim-stale',
        vendorCanceledAt: null,
        updatedAt: new Date(Date.now() - 60 * 60_000),
      });

      await expect(
        repository.addUserToOrg('u-1', 'invite-1', 'org-1', 'USER')
      ).resolves.toEqual({ organizationId: 'org-1' });
      expect(
        mockDeletionIntent.organizationDeletionIntent.deleteMany
      ).toHaveBeenCalledWith({
        where: {
          organizationId: 'org-1',
          vendorCanceledAt: null,
          updatedAt: { lte: expect.any(Date) },
        },
      });
      expect(userOrgModel.create).toHaveBeenCalled();
    });

    it('keeps blocking a join while a confirmed vendor cancellation claim is old', async () => {
      appRoleModel.findFirst.mockResolvedValue({ id: 'role-editor', key: 'editor' });
      mockDeletionIntent.organizationDeletionIntent.findUnique.mockResolvedValueOnce({
        id: 'claim-cancelled',
        vendorCanceledAt: new Date('2020-01-01T00:00:00.000Z'),
        updatedAt: new Date('2020-01-01T00:00:00.000Z'),
      });

      await expect(
        repository.addUserToOrg('u-1', 'invite-1', 'org-1', 'USER')
      ).resolves.toBe(false);
      expect(
        mockDeletionIntent.organizationDeletionIntent.deleteMany
      ).not.toHaveBeenCalled();
      expect(userOrgModel.create).not.toHaveBeenCalled();
    });

    it('releases a vendor-cancelled claim and admits the join once the org has a new live subscription binding', async () => {
      appRoleModel.findFirst.mockResolvedValue({ id: 'role-editor', key: 'editor' });
      userOrgModel.create.mockResolvedValue({ organizationId: 'org-1' });
      mockDeletionIntent.organizationDeletionIntent.findUnique.mockResolvedValueOnce({
        id: 'claim-cancelled',
        vendorCanceledAt: new Date('2020-01-01T00:00:00.000Z'),
        updatedAt: new Date('2020-01-01T00:00:00.000Z'),
        canceledSubscriptionId: 'sub-row-1',
        canceledSubscriptionProvider: 'stripe',
        canceledSubscriptionRef: 'sub_old',
        canceledSubscriptionIdentifier: 'purchase-old',
        organization: {
          subscription: {
            id: 'sub-row-1',
            provider: 'manual',
            providerSubscriptionRef: 'sub_old',
            identifier: 'purchase-new',
            deletedAt: null,
            gracePeriodEnd: null,
            cancelAt: null,
          },
        },
      });

      await expect(
        repository.addUserToOrg('u-1', 'invite-1', 'org-1', 'USER')
      ).resolves.toEqual({ organizationId: 'org-1' });
      expect(
        mockDeletionIntent.organizationDeletionIntent.deleteMany
      ).toHaveBeenCalledWith({
        where: { organizationId: 'org-1', vendorCanceledAt: { not: null } },
      });
      expect(userOrgModel.create).toHaveBeenCalled();
    });

    it('keeps blocking a vendor-cancelled claim while the just-cancelled local subscription row is still live', async () => {
      appRoleModel.findFirst.mockResolvedValue({ id: 'role-editor', key: 'editor' });
      mockDeletionIntent.organizationDeletionIntent.findUnique.mockResolvedValueOnce({
        id: 'claim-cancelled',
        vendorCanceledAt: new Date('2020-01-01T00:00:00.000Z'),
        updatedAt: new Date('2020-01-01T00:00:00.000Z'),
        canceledSubscriptionId: 'sub-row-1',
        canceledSubscriptionProvider: 'stripe',
        canceledSubscriptionRef: 'sub_old',
        canceledSubscriptionIdentifier: 'purchase-old',
        organization: {
          subscription: {
            id: 'sub-row-1',
            provider: 'stripe',
            providerSubscriptionRef: 'sub_old',
            identifier: 'purchase-old',
            deletedAt: null,
            gracePeriodEnd: null,
            cancelAt: null,
          },
        },
      });

      await expect(
        repository.addUserToOrg('u-1', 'invite-1', 'org-1', 'USER')
      ).resolves.toBe(false);
      expect(
        mockDeletionIntent.organizationDeletionIntent.deleteMany
      ).not.toHaveBeenCalled();
      expect(userOrgModel.create).not.toHaveBeenCalled();
    });

    it('keeps blocking a legacy vendor-cancelled claim when the same row only backfills its subscription ref', async () => {
      appRoleModel.findFirst.mockResolvedValue({ id: 'role-editor', key: 'editor' });
      mockDeletionIntent.organizationDeletionIntent.findUnique.mockResolvedValueOnce({
        id: 'claim-cancelled',
        vendorCanceledAt: new Date('2020-01-01T00:00:00.000Z'),
        updatedAt: new Date('2020-01-01T00:00:00.000Z'),
        canceledSubscriptionId: 'sub-row-1',
        canceledSubscriptionProvider: 'stripe',
        canceledSubscriptionRef: null,
        canceledSubscriptionIdentifier: 'purchase-old',
        organization: {
          subscription: {
            id: 'sub-row-1',
            provider: 'stripe',
            providerSubscriptionRef: 'sub_backfilled',
            identifier: 'purchase-old',
            deletedAt: null,
            gracePeriodEnd: null,
            cancelAt: null,
          },
        },
      });

      await expect(
        repository.addUserToOrg('u-1', 'invite-1', 'org-1', 'USER')
      ).resolves.toBe(false);
      expect(
        mockDeletionIntent.organizationDeletionIntent.deleteMany
      ).not.toHaveBeenCalled();
      expect(userOrgModel.create).not.toHaveBeenCalled();
    });

    it('keeps blocking a legacy vendor-cancelled claim without a subscription snapshot', async () => {
      appRoleModel.findFirst.mockResolvedValue({ id: 'role-editor', key: 'editor' });
      mockDeletionIntent.organizationDeletionIntent.findUnique.mockResolvedValueOnce({
        id: 'claim-cancelled',
        vendorCanceledAt: new Date('2020-01-01T00:00:00.000Z'),
        updatedAt: new Date('2020-01-01T00:00:00.000Z'),
        organization: {
          subscription: {
            id: 'sub-row-1',
            provider: 'stripe',
            providerSubscriptionRef: 'sub_new',
            identifier: 'purchase-new',
            deletedAt: null,
            gracePeriodEnd: null,
            cancelAt: null,
          },
        },
      });

      await expect(
        repository.addUserToOrg('u-1', 'invite-1', 'org-1', 'USER')
      ).resolves.toBe(false);
      expect(
        mockDeletionIntent.organizationDeletionIntent.deleteMany
      ).not.toHaveBeenCalled();
      expect(userOrgModel.create).not.toHaveBeenCalled();
    });

    it('keeps blocking a vendor-cancelled claim while its subscription is not live', async () => {
      appRoleModel.findFirst.mockResolvedValue({ id: 'role-editor', key: 'editor' });
      mockDeletionIntent.organizationDeletionIntent.findUnique.mockResolvedValueOnce({
        id: 'claim-cancelled',
        vendorCanceledAt: new Date('2020-01-01T00:00:00.000Z'),
        updatedAt: new Date('2020-01-01T00:00:00.000Z'),
        canceledSubscriptionId: 'sub-row-1',
        canceledSubscriptionProvider: 'stripe',
        canceledSubscriptionRef: 'sub_old',
        canceledSubscriptionIdentifier: 'purchase-old',
        organization: {
          subscription: {
            id: 'sub-row-1',
            provider: 'stripe',
            providerSubscriptionRef: 'sub_old',
            identifier: 'purchase-old',
            deletedAt: new Date('2020-01-02T00:00:00.000Z'),
            gracePeriodEnd: null,
            cancelAt: null,
          },
        },
      });

      await expect(
        repository.addUserToOrg('u-1', 'invite-1', 'org-1', 'USER')
      ).resolves.toBe(false);
      expect(
        mockDeletionIntent.organizationDeletionIntent.deleteMany
      ).not.toHaveBeenCalled();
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
      expect(mockExecuteRaw).toHaveBeenCalledTimes(1);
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

  describe('getMemberProfile', () => {
    it('keeps the query tenant-scoped without selecting email', async () => {
      userOrgModel.findFirst.mockResolvedValue(null);

      await repository.getMemberProfile('org-1', 'user-2');

      const query = userOrgModel.findFirst.mock.calls[0][0];
      expect(query.where).toEqual({ organizationId: 'org-1', userId: 'user-2', disabled: false });
      expect(query.select.user.select).not.toHaveProperty('email');
    });
  });

  describe('createOrgAndUser bootstrap guard', () => {
    const body = {
      company: 'Acme',
      email: 'new@example.com',
      password: 'secret123',
      provider: 'LOCAL' as const,
    };

    beforeEach(() => {
      appRoleModel.findFirst.mockResolvedValue({ id: 'role-owner', key: 'owner' });
      orgModel.create.mockResolvedValue({ id: 'org-1', users: [] });
    });

    it('creates directly without opening the guarded transaction when not enforcing', async () => {
      await repository.createOrgAndUser(body, false, 'ip', 'ua');

      expect(orgModel.$transaction).not.toHaveBeenCalled();
      expect(mockTxQueryRaw).not.toHaveBeenCalled();
      expect(orgModel.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ name: 'Acme' }),
        })
      );
    });

    it('locks and creates when no organization exists yet', async () => {
      orgModel.count.mockResolvedValue(0);

      await repository.createOrgAndUser(body, false, 'ip', 'ua', {
        enforceBootstrapLimit: true,
      });

      expect(mockTxQueryRaw).toHaveBeenCalledTimes(1);
      expect(orgModel.count).toHaveBeenCalledTimes(1);
      expect(orgModel.create).toHaveBeenCalledTimes(1);
    });

    it('refuses when a concurrent bootstrap already created a tenant', async () => {
      orgModel.count.mockResolvedValue(1);

      await expect(
        repository.createOrgAndUser(body, false, 'ip', 'ua', {
          enforceBootstrapLimit: true,
        })
      ).rejects.toThrow('Registration is disabled');
      expect(mockTxQueryRaw).toHaveBeenCalledTimes(1);
      expect(orgModel.create).not.toHaveBeenCalled();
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

    it('ignores an expired unconfirmed deletion claim', async () => {
      userModel.findFirst.mockResolvedValue(null);
      orgModel.findFirst.mockResolvedValue({
        subscription: { subscriptionTier: 'TEAM' },
        organizationDeletionIntent: {
          id: 'claim-stale',
          vendorCanceledAt: null,
          updatedAt: new Date(Date.now() - 60 * 60_000),
        },
      });
      userOrgModel.count.mockResolvedValue(1);

      await expect(
        repository.getInviteJoinFailureReason('invite-1', 'org-1')
      ).resolves.toBeNull();
    });

    it('ignores a vendor-cancelled deletion claim once the org has a new live subscription binding', async () => {
      userModel.findFirst.mockResolvedValue(null);
      orgModel.findFirst.mockResolvedValue({
        subscription: {
          subscriptionTier: 'TEAM',
          id: 'sub-row-1',
          provider: 'stripe',
          providerSubscriptionRef: 'sub_new',
          identifier: 'purchase-new',
          deletedAt: null,
          gracePeriodEnd: null,
          cancelAt: null,
        },
        organizationDeletionIntent: {
          id: 'claim-cancelled',
          vendorCanceledAt: new Date('2020-01-01T00:00:00.000Z'),
          updatedAt: new Date('2020-01-01T00:00:00.000Z'),
          canceledSubscriptionId: 'sub-row-1',
          canceledSubscriptionProvider: 'stripe',
          canceledSubscriptionRef: 'sub_old',
          canceledSubscriptionIdentifier: 'purchase-old',
        },
      });
      userOrgModel.count.mockResolvedValue(1);

      await expect(
        repository.getInviteJoinFailureReason('invite-1', 'org-1')
      ).resolves.toBeNull();
    });

    it('still reports a vendor-cancelled deletion claim while the just-cancelled row is live', async () => {
      userModel.findFirst.mockResolvedValue(null);
      orgModel.findFirst.mockResolvedValue({
        subscription: {
          subscriptionTier: 'TEAM',
          id: 'sub-row-1',
          provider: 'stripe',
          providerSubscriptionRef: 'sub_old',
          identifier: 'purchase-old',
          deletedAt: null,
          gracePeriodEnd: null,
          cancelAt: null,
        },
        organizationDeletionIntent: {
          id: 'claim-cancelled',
          vendorCanceledAt: new Date('2020-01-01T00:00:00.000Z'),
          updatedAt: new Date('2020-01-01T00:00:00.000Z'),
          canceledSubscriptionId: 'sub-row-1',
          canceledSubscriptionProvider: 'stripe',
          canceledSubscriptionRef: 'sub_old',
          canceledSubscriptionIdentifier: 'purchase-old',
        },
      });
      userOrgModel.count.mockResolvedValue(1);

      await expect(
        repository.getInviteJoinFailureReason('invite-1', 'org-1')
      ).resolves.toBe('invitation_join_failed');
    });

    it('still reports a legacy vendor-cancelled deletion claim when the same row only backfills its subscription ref', async () => {
      userModel.findFirst.mockResolvedValue(null);
      orgModel.findFirst.mockResolvedValue({
        subscription: {
          subscriptionTier: 'TEAM',
          id: 'sub-row-1',
          provider: 'stripe',
          providerSubscriptionRef: 'sub_backfilled',
          identifier: 'purchase-old',
          deletedAt: null,
          gracePeriodEnd: null,
          cancelAt: null,
        },
        organizationDeletionIntent: {
          id: 'claim-cancelled',
          vendorCanceledAt: new Date('2020-01-01T00:00:00.000Z'),
          updatedAt: new Date('2020-01-01T00:00:00.000Z'),
          canceledSubscriptionId: 'sub-row-1',
          canceledSubscriptionProvider: 'stripe',
          canceledSubscriptionRef: null,
          canceledSubscriptionIdentifier: 'purchase-old',
        },
      });
      userOrgModel.count.mockResolvedValue(1);

      await expect(
        repository.getInviteJoinFailureReason('invite-1', 'org-1')
      ).resolves.toBe('invitation_join_failed');
    });

    it('still reports a vendor-cancelled deletion claim without a live subscription', async () => {
      userModel.findFirst.mockResolvedValue(null);
      orgModel.findFirst.mockResolvedValue({
        subscription: {
          subscriptionTier: 'TEAM',
          id: 'sub-row-1',
          provider: 'stripe',
          providerSubscriptionRef: 'sub_old',
          identifier: 'purchase-old',
          deletedAt: new Date('2020-01-02T00:00:00.000Z'),
          gracePeriodEnd: null,
          cancelAt: null,
        },
        organizationDeletionIntent: {
          id: 'claim-cancelled',
          vendorCanceledAt: new Date('2020-01-01T00:00:00.000Z'),
          updatedAt: new Date('2020-01-01T00:00:00.000Z'),
          canceledSubscriptionId: 'sub-row-1',
          canceledSubscriptionProvider: 'stripe',
          canceledSubscriptionRef: 'sub_old',
          canceledSubscriptionIdentifier: 'purchase-old',
        },
      });
      userOrgModel.count.mockResolvedValue(1);

      await expect(
        repository.getInviteJoinFailureReason('invite-1', 'org-1')
      ).resolves.toBe('invitation_join_failed');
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

    it('refuses an invited account while the organization has a deletion claim', async () => {
      mockDeletionIntent.organizationDeletionIntent.findUnique.mockResolvedValueOnce({
        id: 'claim-1',
      });

      await expect(
        repository.createInvitedUser(body, false, 'ip', 'ua', invite)
      ).rejects.toThrow('Organization is being deleted');
      expect(userModel.create).not.toHaveBeenCalled();
      expect(userOrgModel.create).not.toHaveBeenCalled();
    });

    it('creates the user and invited membership without creating an organization', async () => {
      const result = await repository.createInvitedUser(body, false, 'ip', 'ua', invite);

      expect(orgModel.$transaction).toHaveBeenCalledTimes(1);
      expect(mockTxQueryRaw).toHaveBeenCalledTimes(1);
      expect(orgModel.create).not.toHaveBeenCalled();
      expect(userModel.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          email: 'new@example.com',
          inviteId: 'invite-1',
          activated: true,
          providerId: null,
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
      expect(mockExecuteRaw).toHaveBeenCalledTimes(1);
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

  describe('createOrgAndUser provider identity', () => {
    const providerSubjectOf = () =>
      orgModel.create.mock.calls[0][0].data.users.create.user.create.providerId;

    beforeEach(() => {
      appRoleModel.findFirst.mockResolvedValue({ id: 'role-owner', key: 'owner' });
      orgModel.create.mockResolvedValue({
        id: 'org-1',
        users: [{ user: { id: 'u-1', email: 'new@example.com' } }],
      });
    });

    it('stores a provider subject as-is', async () => {
      await repository.createOrgAndUser(
        {
          company: 'Acme',
          email: 'new@example.com',
          password: '',
          provider: 'APPLE' as const,
          providerId: 'apple-1',
        },
        false,
        'ip',
        'ua'
      );

      expect(providerSubjectOf()).toBe('apple-1');
    });

    it('stores a missing provider subject as NULL so unrelated accounts do not collide', async () => {
      await repository.createOrgAndUser(
        {
          company: 'Acme',
          email: 'new@example.com',
          password: 'secret123',
          provider: 'LOCAL' as const,
        },
        false,
        'ip',
        'ua'
      );

      expect(providerSubjectOf()).toBeNull();
    });
  });

  describe('assertInviteUsable', () => {
    const invite = {
      orgId: 'org-1',
      role: 'USER' as const,
      id: 'invite-1',
      roleId: 'role-editor',
    };

    beforeEach(() => {
      appRoleModel.findFirst.mockResolvedValue({ id: 'role-editor', key: 'editor' });
      userModel.findFirst.mockResolvedValue(null);
      orgModel.findFirst.mockResolvedValue({
        subscription: { subscriptionTier: 'TEAM' },
      });
    });

    it('resolves an open invite without opening a transaction or writing', async () => {
      await expect(repository.assertInviteUsable(invite)).resolves.toBeUndefined();

      expect(appRoleModel.findFirst).toHaveBeenCalledWith({
        where: {
          id: 'role-editor',
          OR: [
            { organizationId: null, isSystem: true },
            { organizationId: 'org-1' },
          ],
        },
      });
      expect(orgModel.$transaction).not.toHaveBeenCalled();
      expect(userModel.create).not.toHaveBeenCalled();
      expect(userOrgModel.create).not.toHaveBeenCalled();
    });

    it('rejects a consumed invite with the same error createInvitedUser gives', async () => {
      userModel.findFirst.mockResolvedValue({ id: 'someone-else' });

      await expect(repository.assertInviteUsable(invite)).rejects.toThrow(
        'Invitation has already been used'
      );
      expect(userModel.create).not.toHaveBeenCalled();
      expect(userOrgModel.create).not.toHaveBeenCalled();
    });

    it('rejects a missing organization with the same error createInvitedUser gives', async () => {
      orgModel.findFirst.mockResolvedValue(null);

      await expect(repository.assertInviteUsable(invite)).rejects.toThrow(
        'Organization not found'
      );
      expect(userModel.create).not.toHaveBeenCalled();
      expect(userOrgModel.create).not.toHaveBeenCalled();
    });

    it('rejects a foreign role before reading the invite', async () => {
      appRoleModel.findFirst.mockResolvedValue(null);

      await expect(repository.assertInviteUsable(invite)).rejects.toThrow(
        'Role not found in organization'
      );
      expect(userModel.findFirst).not.toHaveBeenCalled();
      expect(userModel.create).not.toHaveBeenCalled();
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

    it('stores the trimmed lowercase email on create', async () => {
      appRoleModel.findFirst.mockResolvedValue({ id: 'role-member', key: 'member' });
      userModel.findFirst.mockResolvedValue(null);
      userModel.create.mockResolvedValue({ id: 'u-1', email: 'bob@example.com' });

      await repository.createTeamUser(
        'org-1',
        ' Bob@Example.com ',
        'secret123',
        'member'
      );

      expect(userModel.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ email: 'bob@example.com' }),
      });
    });

    // POSTMILL-APP-X — a duplicate email used to 500 on a bare Prisma P2002.
    it('409s when the email already exists, without creating anything', async () => {
      appRoleModel.findFirst.mockResolvedValue({ id: 'role-member', key: 'member' });
      userModel.findFirst.mockResolvedValue({ id: 'u-existing' });

      await expect(
        repository.createTeamUser('org-1', 'taken@example.com', 'secret123', 'member')
      ).rejects.toMatchObject({ status: 409 });
      expect(userModel.findFirst).toHaveBeenCalledWith({
        where: { email: { equals: 'taken@example.com', mode: 'insensitive' } },
      });
      expect(userModel.create).not.toHaveBeenCalled();
      expect(userOrgModel.create).not.toHaveBeenCalled();
    });

    it('escapes LIKE metacharacters in the duplicate lookup but stores them literally', async () => {
      appRoleModel.findFirst.mockResolvedValue({ id: 'role-member', key: 'member' });
      userModel.findFirst.mockResolvedValue(null);
      userModel.create.mockResolvedValue({ id: 'u-1', email: 'a%b_c@example.com' });

      await repository.createTeamUser(
        'org-1',
        'A%b_C@example.com',
        'secret123',
        'member'
      );

      expect(userModel.findFirst).toHaveBeenCalledWith({
        where: {
          email: {
            equals: 'a\\%b\\_c@example.com',
            mode: 'insensitive',
          },
        },
      });
      expect(userModel.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ email: 'a%b_c@example.com' }),
      });
    });

    it('409s when only the letter case differs from an existing address', async () => {
      appRoleModel.findFirst.mockResolvedValue({ id: 'role-member', key: 'member' });
      userModel.findFirst.mockResolvedValue({ id: 'u-existing' });

      await expect(
        repository.createTeamUser('org-1', 'Bob@Example.com', 'secret123', 'member')
      ).rejects.toMatchObject({ status: 409 });
      expect(userModel.findFirst).toHaveBeenCalledWith({
        where: { email: { equals: 'bob@example.com', mode: 'insensitive' } },
      });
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

  describe('resume dispatch persistence', () => {
    it('atomically replaces the active pause with an unfinalized dispatch intent', async () => {
      orgModel.findUnique.mockResolvedValue({
        resumeDispatchPausedAt: null,
        resumeDispatchClaimedAt: null,
      });
      orgModel.updateMany.mockResolvedValue({ count: 1 });
      const pausedAt = new Date('2026-06-01T00:00:00.000Z');

      await expect(repository.resume('org-1', pausedAt)).resolves.toEqual({
        count: 1,
        pausedAt,
        claimedAt: null,
        pendingAt: expect.any(Date),
      });
      expect(orgModel.updateMany).toHaveBeenNthCalledWith(1, {
        where: { id: 'org-1', pausedAt },
        data: {
          pausedAt: null,
          pausedById: null,
          resumeDispatchPausedAt: pausedAt,
          resumeDispatchPendingAt: null,
        },
      });
      expect(orgModel.updateMany).toHaveBeenNthCalledWith(2, {
        where: {
          id: 'org-1',
          pausedAt: null,
          resumeDispatchPausedAt: pausedAt,
          resumeDispatchPendingAt: null,
        },
        data: { resumeDispatchPendingAt: expect.any(Date) },
      });
    });

    it('takes the transition cutoff after the transaction commits', async () => {
      vi.useFakeTimers();
      try {
        const beforeCommit = new Date('2026-06-10T12:00:00.000Z');
        const afterCommit = new Date('2026-06-10T12:00:00.050Z');
        vi.setSystemTime(beforeCommit);
        orgModel.findUnique.mockResolvedValue({
          resumeDispatchPausedAt: null,
          resumeDispatchClaimedAt: null,
        });
        orgModel.updateMany.mockResolvedValue({ count: 1 });
        orgModel.$transaction.mockImplementationOnce(async (callback) => {
          const result = await callback({ organization: orgModel });
          vi.setSystemTime(afterCommit);
          return result;
        });

        const result = await repository.resume(
          'org-1',
          new Date('2026-06-01T00:00:00.000Z')
        );

        expect(result.pendingAt).toEqual(afterCommit);
        expect(orgModel.updateMany).toHaveBeenNthCalledWith(2, {
          where: expect.any(Object),
          data: { resumeDispatchPendingAt: afterCommit },
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it('preserves the earliest unfinished pause and existing claim across cycles', async () => {
      const originalPause = new Date('2026-06-01T00:00:00.000Z');
      const claimedAt = new Date('2026-06-09T12:00:00.000Z');
      orgModel.findUnique.mockResolvedValue({
        resumeDispatchPausedAt: originalPause,
        resumeDispatchClaimedAt: claimedAt,
      });
      orgModel.updateMany.mockResolvedValue({ count: 1 });

      const result = await repository.resume(
        'org-1',
        new Date('2026-06-09T12:00:00.000Z')
      );

      expect(result.pausedAt).toEqual(originalPause);
      expect(result.claimedAt).toEqual(claimedAt);
      expect(orgModel.updateMany).toHaveBeenNthCalledWith(1, {
        where: expect.any(Object),
        data: expect.objectContaining({
          resumeDispatchPausedAt: originalPause,
          resumeDispatchPendingAt: null,
        }),
      });
    });

    it('claims only the exact pending intent and previous claimant', async () => {
      orgModel.updateMany.mockResolvedValue({ count: 1 });
      const pausedAt = new Date('2026-06-01T00:00:00.000Z');
      const pendingAt = new Date('2026-06-10T12:00:00.000Z');
      const previousClaim = new Date('2026-06-10T12:05:00.000Z');

      await repository.claimResumeDispatch(
        'org-1',
        pausedAt,
        pendingAt,
        previousClaim
      );

      expect(orgModel.updateMany).toHaveBeenCalledWith({
        where: {
          id: 'org-1',
          pausedAt: null,
          resumeDispatchPausedAt: pausedAt,
          resumeDispatchPendingAt: pendingAt,
          resumeDispatchClaimedAt: previousClaim,
        },
        data: {
          resumeDispatchPendingAt: pendingAt,
          resumeDispatchClaimedAt: expect.any(Date),
        },
      });
    });

    it('clears only the matching completed dispatch intent', async () => {
      orgModel.updateMany.mockResolvedValue({ count: 1 });
      const pendingAt = new Date('2026-06-10T12:00:00.000Z');
      const claimedAt = new Date('2026-06-10T12:05:00.000Z');

      await repository.completeResumeDispatch('org-1', pendingAt, claimedAt);

      expect(orgModel.updateMany).toHaveBeenCalledWith({
        where: {
          id: 'org-1',
          resumeDispatchPendingAt: pendingAt,
          resumeDispatchClaimedAt: claimedAt,
        },
        data: {
          resumeDispatchPausedAt: null,
          resumeDispatchPendingAt: null,
          resumeDispatchClaimedAt: null,
        },
      });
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
    const ownerRoleLookup = (ownerRoleId = 'role-owner') => {
      appRoleModel.findMany.mockResolvedValue([{ id: ownerRoleId }]);
      appRoleModel.findFirst.mockImplementation(async ({ where }: any) =>
        where.key === 'owner'
          ? { id: ownerRoleId }
          : { id: where.id ?? 'role-admin', key: 'admin' }
      );
    };

    it('rejects demoting the last enabled owner after re-reading inside the transaction', async () => {
      ownerRoleLookup();
      userOrgModel.findFirst.mockResolvedValue({ roleId: 'role-owner', disabled: false });
      userOrgModel.count.mockResolvedValue(1);

      await expect(
        repository.changeTeamMemberRole('org-1', 'u-1', 'USER', 'role-admin')
      ).rejects.toMatchObject({ message: 'Cannot remove the last owner', status: 403 });
      expect(userOrgModel.count).toHaveBeenCalledWith({
        where: {
          organizationId: 'org-1',
          disabled: false,
          roleRef: { organizationId: null, key: 'owner', isSystem: true },
        },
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

  describe('disableExcessNonOwnerUsers', () => {
    const members = (count: number) =>
      Array.from({ length: count }, (_, index) => ({ id: `member-${index + 1}` }));

    beforeEach(() => {
      appRoleModel.findMany.mockResolvedValue([{ id: 'role-owner' }]);
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('considers only enabled non-owner memberships for retention', async () => {
      // An already-disabled row is not returned by the query, so it cannot
      // consume the first retention slot and push active members out.
      userOrgModel.count.mockResolvedValue(1);
      userOrgModel.findMany.mockResolvedValue([
        { id: 'active-a' },
        { id: 'active-b' },
        { id: 'active-c' },
      ]);

      await repository.disableExcessNonOwnerUsers('org-1', 3);

      expect(userOrgModel.findMany).toHaveBeenCalledWith({
        where: {
          organizationId: 'org-1',
          roleId: { notIn: ['role-owner'] },
          disabled: false,
        },
        orderBy: { createdAt: 'asc' },
        select: { id: true },
      });
      expect(userOrgModel.updateMany).toHaveBeenCalledWith({
        where: {
          id: { in: ['active-c'] },
          organizationId: 'org-1',
          roleId: { notIn: ['role-owner'] },
          disabled: false,
        },
        data: { disabled: true },
      });
    });

    it('disables nothing when enabled memberships fit the allowance', async () => {
      userOrgModel.count.mockResolvedValue(1);
      userOrgModel.findMany.mockResolvedValue([
        { id: 'active-a' },
        { id: 'active-b' },
      ]);

      await repository.disableExcessNonOwnerUsers('org-1', 3);

      expect(userOrgModel.updateMany).not.toHaveBeenCalled();
    });

    it('disables every enabled non-owner membership when only the owner is kept', async () => {
      userOrgModel.count.mockResolvedValue(1);
      userOrgModel.findMany.mockResolvedValue([{ id: 'active-a' }]);

      await repository.disableExcessNonOwnerUsers('org-1', 1);

      expect(userOrgModel.updateMany).toHaveBeenCalledWith({
        where: {
          id: { in: ['active-a'] },
          organizationId: 'org-1',
          roleId: { notIn: ['role-owner'] },
          disabled: false,
        },
        data: { disabled: true },
      });
    });

    it('counts enabled owners against the cap and disables every non-owner when owners fill it', async () => {
      const sevenMembers = members(7);
      userOrgModel.count.mockResolvedValue(3);
      userOrgModel.findMany.mockResolvedValue(sevenMembers);

      await repository.disableExcessNonOwnerUsers('org-1', 3);

      expect(userOrgModel.count).toHaveBeenCalledWith({
        where: {
          organizationId: 'org-1',
          roleId: { in: ['role-owner'] },
          disabled: false,
        },
      });
      expect(userOrgModel.findMany).toHaveBeenCalledWith({
        where: {
          organizationId: 'org-1',
          roleId: { notIn: ['role-owner'] },
          disabled: false,
        },
        orderBy: { createdAt: 'asc' },
        select: { id: true },
      });
      expect(userOrgModel.updateMany).toHaveBeenCalledWith({
        where: {
          id: { in: sevenMembers.map((member) => member.id) },
          organizationId: 'org-1',
          roleId: { notIn: ['role-owner'] },
          disabled: false,
        },
        data: { disabled: true },
      });
    });

    it('keeps the seats remaining after a single owner', async () => {
      const sevenMembers = members(7);
      userOrgModel.count.mockResolvedValue(1);
      userOrgModel.findMany.mockResolvedValue(sevenMembers);

      await repository.disableExcessNonOwnerUsers('org-1', 3);

      expect(userOrgModel.updateMany).toHaveBeenCalledWith({
        where: {
          id: { in: sevenMembers.slice(2).map((member) => member.id) },
          organizationId: 'org-1',
          roleId: { notIn: ['role-owner'] },
          disabled: false,
        },
        data: { disabled: true },
      });
    });

    it('keeps all owners and warns when owners alone exceed the cap', async () => {
      const warn = vi.spyOn(Logger, 'warn').mockImplementation(() => undefined);
      userOrgModel.count.mockResolvedValue(5);
      userOrgModel.findMany.mockResolvedValue(members(2));

      await repository.disableExcessNonOwnerUsers('org-1', 3);

      expect(userOrgModel.updateMany).toHaveBeenCalledWith({
        where: {
          id: { in: ['member-1', 'member-2'] },
          organizationId: 'org-1',
          roleId: { notIn: ['role-owner'] },
          disabled: false,
        },
        data: { disabled: true },
      });
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('5 enabled owners'),
        OrganizationRepository.name
      );
    });

    it('does nothing when enabled non-owners fit the remaining seats', async () => {
      userOrgModel.count.mockResolvedValue(2);
      userOrgModel.findMany.mockResolvedValue(members(1));

      await repository.disableExcessNonOwnerUsers('org-1', 3);

      expect(userOrgModel.updateMany).not.toHaveBeenCalled();
    });

    it('disables every non-owner when keep leaves no non-owner seats', async () => {
      userOrgModel.count.mockResolvedValue(1);
      userOrgModel.findMany.mockResolvedValue(members(2));

      await repository.disableExcessNonOwnerUsers('org-1', 1);

      expect(userOrgModel.updateMany).toHaveBeenCalledWith({
        where: {
          id: { in: ['member-1', 'member-2'] },
          organizationId: 'org-1',
          roleId: { notIn: ['role-owner'] },
          disabled: false,
        },
        data: { disabled: true },
      });
    });

    it('does not disable a member promoted to owner between the read and the write', async () => {
      const rows = [
        { id: 'member-1', roleId: 'role-member', disabled: false },
        { id: 'member-2', roleId: 'role-member', disabled: false },
        { id: 'member-3', roleId: 'role-member', disabled: false },
      ];
      userOrgModel.count.mockResolvedValue(1);
      userOrgModel.findMany.mockImplementation(async () => {
        const selected = rows
          .filter((row) => row.roleId !== 'role-owner' && !row.disabled)
          .map((row) => ({ id: row.id }));
        // The promotion commits after the read selected every non-owner, but
        // before the disable write runs.
        rows[1].roleId = 'role-owner';
        return selected;
      });
      userOrgModel.updateMany.mockImplementation(async ({ where }: any) => {
        const matches = rows.filter(
          (row) =>
            where.id.in.includes(row.id) &&
            !where.roleId.notIn.includes(row.roleId) &&
            row.disabled === where.disabled &&
            where.organizationId === 'org-1'
        );
        for (const row of matches) {
          row.disabled = true;
        }
        return { count: matches.length };
      });

      await repository.disableExcessNonOwnerUsers('org-1', 2);

      expect(userOrgModel.updateMany).toHaveBeenCalledWith({
        where: {
          id: { in: ['member-2', 'member-3'] },
          organizationId: 'org-1',
          roleId: { notIn: ['role-owner'] },
          disabled: false,
        },
        data: { disabled: true },
      });
      expect(rows).toEqual([
        { id: 'member-1', roleId: 'role-member', disabled: false },
        { id: 'member-2', roleId: 'role-owner', disabled: false },
        { id: 'member-3', roleId: 'role-member', disabled: true },
      ]);
    });
  });

  describe('reEnableNonOwnerUsers', () => {
    beforeEach(() => {
      appRoleModel.findMany.mockReset();
      appRoleModel.findMany.mockResolvedValue([{ id: 'role-owner' }]);
      userOrgModel.count.mockReset();
      userOrgModel.findMany.mockReset();
      userOrgModel.updateMany.mockReset();
      mockTxQueryRaw.mockReset();
    });

    it('re-enables disabled non-owner memberships oldest-first up to the free seat allowance', async () => {
      // One owner + one active member already consume two of the four seats.
      userOrgModel.count.mockResolvedValue(2);
      userOrgModel.findMany.mockResolvedValue([
        { id: 'disabled-1' },
        { id: 'disabled-2' },
        { id: 'disabled-3' },
      ]);
      userOrgModel.updateMany.mockResolvedValue({ count: 2 });

      await expect(
        repository.reEnableNonOwnerUsers('org-1', 4)
      ).resolves.toEqual({ count: 2 });

      expect(mockTxQueryRaw).toHaveBeenCalledTimes(1);
      expect(userOrgModel.count).toHaveBeenCalledWith({
        where: { organizationId: 'org-1', disabled: false },
      });
      expect(userOrgModel.findMany).toHaveBeenCalledWith({
        where: {
          organizationId: 'org-1',
          roleId: { notIn: ['role-owner'] },
          disabled: true,
        },
        orderBy: { createdAt: 'asc' },
        select: { id: true },
      });
      expect(userOrgModel.updateMany).toHaveBeenCalledWith({
        where: {
          id: { in: ['disabled-1', 'disabled-2'] },
          organizationId: 'org-1',
          roleId: { notIn: ['role-owner'] },
          disabled: true,
        },
        data: { disabled: false },
      });
    });

    it('does nothing when enabled memberships already fill the allowance', async () => {
      userOrgModel.count.mockResolvedValue(3);

      await expect(
        repository.reEnableNonOwnerUsers('org-1', 3)
      ).resolves.toEqual({ count: 0 });

      expect(mockTxQueryRaw).toHaveBeenCalledTimes(1);
      expect(userOrgModel.findMany).not.toHaveBeenCalled();
      expect(userOrgModel.updateMany).not.toHaveBeenCalled();
    });

    it('does nothing when there are no disabled memberships to restore', async () => {
      userOrgModel.count.mockResolvedValue(1);
      userOrgModel.findMany.mockResolvedValue([]);

      await expect(
        repository.reEnableNonOwnerUsers('org-1', 10)
      ).resolves.toEqual({ count: 0 });

      expect(userOrgModel.updateMany).not.toHaveBeenCalled();
    });

    it('never restores owner-role memberships', async () => {
      userOrgModel.count.mockResolvedValue(1);
      userOrgModel.findMany.mockResolvedValue([{ id: 'disabled-member' }]);
      userOrgModel.updateMany.mockResolvedValue({ count: 1 });

      await repository.reEnableNonOwnerUsers('org-1', 5);

      expect(userOrgModel.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            roleId: { notIn: ['role-owner'] },
            disabled: true,
          }),
        })
      );
      expect(userOrgModel.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            roleId: { notIn: ['role-owner'] },
            disabled: true,
          }),
          data: { disabled: false },
        })
      );
    });
  });

  describe('reEnableTeamMember', () => {
    beforeEach(() => {
      userOrgModel.findUnique.mockReset();
      userOrgModel.update.mockReset();
      userOrgModel.count.mockReset();
      orgModel.findFirst.mockReset();
      mockTxQueryRaw.mockReset();
    });

    it('re-enables a disabled membership when a seat is available', async () => {
      process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
      userOrgModel.findUnique.mockResolvedValue({
        id: 'uo-1',
        disabled: true,
      });
      orgModel.findFirst.mockResolvedValue({
        subscription: { subscriptionTier: 'STARTER', extraTeamMembers: 0 },
      });
      userOrgModel.count.mockResolvedValue(0);
      userOrgModel.update.mockResolvedValue({ id: 'uo-1', disabled: false });

      await expect(
        repository.reEnableTeamMember('org-1', 'u-1')
      ).resolves.toEqual({ id: 'uo-1', disabled: false });

      expect(mockTxQueryRaw).toHaveBeenCalledTimes(1);
      expect(userOrgModel.update).toHaveBeenCalledWith({
        where: {
          userId_organizationId: { userId: 'u-1', organizationId: 'org-1' },
        },
        data: { disabled: false },
      });
    });

    it('rejects re-enabling when the organization is at its seat cap', async () => {
      process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
      userOrgModel.findUnique.mockResolvedValue({
        id: 'uo-1',
        disabled: true,
      });
      orgModel.findFirst.mockResolvedValue({
        subscription: { subscriptionTier: 'STARTER', extraTeamMembers: 0 },
      });
      userOrgModel.count.mockResolvedValue(1);

      await expect(
        repository.reEnableTeamMember('org-1', 'u-1')
      ).rejects.toBeInstanceOf(QuotaExceededException);
      expect(userOrgModel.update).not.toHaveBeenCalled();
    });

    it('is idempotent for an already-enabled membership without checking seats', async () => {
      process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
      const membership = { id: 'uo-1', disabled: false };
      userOrgModel.findUnique.mockResolvedValue(membership);

      await expect(
        repository.reEnableTeamMember('org-1', 'u-1')
      ).resolves.toBe(membership);

      expect(orgModel.findFirst).not.toHaveBeenCalled();
      expect(userOrgModel.count).not.toHaveBeenCalled();
      expect(userOrgModel.update).not.toHaveBeenCalled();
    });

    it('404s when the membership does not exist in the organization', async () => {
      userOrgModel.findUnique.mockResolvedValue(null);

      await expect(
        repository.reEnableTeamMember('org-1', 'u-1')
      ).rejects.toMatchObject({
        status: 404,
        message: 'User is not part of this organization',
      });
      expect(userOrgModel.update).not.toHaveBeenCalled();
    });
  });

  describe('deleteTeamMember', () => {
    it('revokes the removed member\'s active API keys for the org in the same transaction', async () => {
      mockApiKey.apiKey.updateMany.mockResolvedValue({ count: 1 });
      userOrgModel.delete.mockResolvedValue({ id: 'uo-1' });

      await repository.deleteTeamMember('org-1', 'u-1');

      expect(mockApiKey.apiKey.updateMany).toHaveBeenCalledWith({
        where: {
          userId: 'u-1',
          organizationId: 'org-1',
          revokedAt: null,
        },
        data: { revokedAt: expect.any(Date) },
      });
      expect(userOrgModel.delete).toHaveBeenCalledWith({
        where: {
          userId_organizationId: {
            userId: 'u-1',
            organizationId: 'org-1',
          },
        },
      });
    });

    it('does not delete the membership when key revocation fails', async () => {
      mockApiKey.apiKey.updateMany.mockRejectedValue(new Error('db gone'));

      await expect(
        repository.deleteTeamMember('org-1', 'u-1')
      ).rejects.toThrow('db gone');
      expect(userOrgModel.delete).not.toHaveBeenCalled();
    });
  });
});
