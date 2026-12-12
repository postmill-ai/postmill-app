import { inject } from 'vitest';
import {
  PrismaRepository,
  PrismaService,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { OrganizationRepository } from './organization.repository';

describe('OrganizationRepository invite acceptance (integration)', () => {
  it('allows concurrent retries by one user without duplicating membership', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new OrganizationRepository(
      new PrismaRepository<'organization'>(prisma as unknown as PrismaService),
      new PrismaRepository<'userOrganization'>(prisma as unknown as PrismaService),
      new PrismaRepository<'user'>(prisma as unknown as PrismaService),
      new PrismaRepository<'storageProviderConfig'>(prisma as unknown as PrismaService),
      new PrismaRepository<'appRole'>(prisma as unknown as PrismaService),
      new PrismaTransaction(prisma as unknown as PrismaService),
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `invite-org-${suffix}`;
    const userId = `invite-user-${suffix}`;
    const roleId = `invite-role-${suffix}`;
    const inviteId = `invite-${suffix}`;

    try {
      await prisma.organization.create({ data: { id: organizationId, name: 'Invite test org' } });
      await prisma.user.create({
        data: { id: userId, email: `${userId}@example.com`, providerName: 'LOCAL' },
      });
      await prisma.appRole.create({
        data: { id: roleId, key: 'member', name: 'Member', isSystem: true },
      });

      const attempts = await Promise.allSettled([
        repository.addUserToOrg(userId, inviteId, organizationId, 'USER'),
        repository.addUserToOrg(userId, inviteId, organizationId, 'USER'),
      ]);

      expect(attempts.map((attempt) => attempt.status)).toEqual(['fulfilled', 'fulfilled']);
      expect(await prisma.userOrganization.count({ where: { userId, organizationId } })).toBe(1);
      await expect(
        repository.addUserToOrg(userId, inviteId, organizationId, 'USER'),
      ).resolves.toMatchObject({ userId, organizationId });
      expect(await prisma.userOrganization.count({ where: { userId, organizationId } })).toBe(1);

      await prisma.userOrganization.delete({
        where: { userId_organizationId: { userId, organizationId } },
      });
      await expect(
        repository.addUserToOrg(userId, inviteId, organizationId, 'USER'),
      ).resolves.toBe(false);
      expect(await prisma.userOrganization.count({ where: { userId, organizationId } })).toBe(0);
    } finally {
      await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
      await prisma.user.delete({ where: { id: userId } }).catch(() => undefined);
      await prisma.appRole.delete({ where: { id: roleId } }).catch(() => undefined);
      await prisma.$disconnect();
    }
  });
});

describe('OrganizationRepository downgrade pruning owners (integration)', () => {
  it('keeps every enabled owner and disables non-owners when owners fill the cap', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new OrganizationRepository(
      new PrismaRepository<'organization'>(prisma as unknown as PrismaService),
      new PrismaRepository<'userOrganization'>(prisma as unknown as PrismaService),
      new PrismaRepository<'user'>(prisma as unknown as PrismaService),
      new PrismaRepository<'storageProviderConfig'>(prisma as unknown as PrismaService),
      new PrismaRepository<'appRole'>(prisma as unknown as PrismaService),
      new PrismaTransaction(prisma as unknown as PrismaService),
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `owner-prune-org-${suffix}`;
    const memberRoleId = `owner-prune-member-role-${suffix}`;
    const existingOwnerRole = await prisma.appRole.findFirst({
      where: { organizationId: null, key: 'owner', isSystem: true },
      select: { id: true },
    });
    const ownerRoleId = existingOwnerRole?.id || `owner-prune-owner-role-${suffix}`;
    const owners = Array.from({ length: 3 }, (_, index) => ({
      id: `owner-prune-owner-${suffix}-${index}`,
      createdAt: new Date(Date.now() - 10_000 + index),
    }));
    const members = Array.from({ length: 7 }, (_, index) => ({
      id: `owner-prune-member-${suffix}-${index}`,
      createdAt: new Date(Date.now() - 1_000 + index),
    }));

    try {
      await prisma.organization.create({ data: { id: organizationId, name: 'Owner prune test org' } });
      if (!existingOwnerRole) {
        await prisma.appRole.create({
          data: { id: ownerRoleId, key: 'owner', name: 'Owner', isSystem: true },
        });
      }
      await prisma.appRole.create({
        data: { id: memberRoleId, key: `member-${suffix}`, name: 'Member', organizationId },
      });
      for (const membership of [
        ...owners.map((owner) => ({ ...owner, roleId: ownerRoleId })),
        ...members.map((member) => ({ ...member, roleId: memberRoleId })),
      ]) {
        await prisma.user.create({
          data: {
            id: membership.id,
            email: `${membership.id}@example.com`,
            providerName: 'LOCAL',
          },
        });
        await prisma.userOrganization.create({
          data: {
            userId: membership.id,
            organizationId,
            roleId: membership.roleId,
            createdAt: membership.createdAt,
          },
        });
      }

      await repository.disableExcessNonOwnerUsers(organizationId, 3);

      const stored = await prisma.userOrganization.findMany({
        where: { organizationId },
        select: { userId: true, disabled: true },
      });
      const disabledById = Object.fromEntries(
        stored.map((row) => [row.userId, row.disabled]),
      );

      for (const owner of owners) {
        expect(disabledById[owner.id]).toBe(false);
      }
      for (const member of members) {
        expect(disabledById[member.id]).toBe(true);
      }
    } finally {
      await prisma.userOrganization.deleteMany({ where: { organizationId } }).catch(() => undefined);
      await prisma.appRole.deleteMany({
        where: { id: { in: existingOwnerRole ? [memberRoleId] : [ownerRoleId, memberRoleId] } },
      }).catch(() => undefined);
      await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
      for (const membership of [...owners, ...members]) {
        await prisma.user.delete({ where: { id: membership.id } }).catch(() => undefined);
      }
      await prisma.$disconnect();
    }
  });

  it('keeps an owner promoted between the candidate read and the disable write', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new OrganizationRepository(
      new PrismaRepository<'organization'>(prisma as unknown as PrismaService),
      new PrismaRepository<'userOrganization'>(prisma as unknown as PrismaService),
      new PrismaRepository<'user'>(prisma as unknown as PrismaService),
      new PrismaRepository<'storageProviderConfig'>(prisma as unknown as PrismaService),
      new PrismaRepository<'appRole'>(prisma as unknown as PrismaService),
      new PrismaTransaction(prisma as unknown as PrismaService),
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `owner-race-org-${suffix}`;
    const memberRoleId = `owner-race-member-role-${suffix}`;
    const existingOwnerRole = await prisma.appRole.findFirst({
      where: { organizationId: null, key: 'owner', isSystem: true },
      select: { id: true },
    });
    const ownerRoleId = existingOwnerRole?.id || `owner-race-owner-role-${suffix}`;
    const owner = { id: `owner-race-owner-${suffix}`, createdAt: new Date(Date.now() - 4_000) };
    const promoted = { id: `owner-race-promoted-${suffix}`, createdAt: new Date(Date.now() - 3_000) };
    const remaining = [1, 2].map((index) => ({
      id: `owner-race-member-${suffix}-${index}`,
      createdAt: new Date(Date.now() - 2_000 + index),
    }));
    const users = [owner, promoted, ...remaining];
    const delegate = prisma.userOrganization as any;
    const originalFindMany = delegate.findMany;
    let ownerMembershipId = '';
    let promotedMembershipId = '';

    try {
      await prisma.organization.create({ data: { id: organizationId, name: 'Owner race test org' } });
      if (!existingOwnerRole) {
        await prisma.appRole.create({
          data: { id: ownerRoleId, key: 'owner', name: 'Owner', isSystem: true },
        });
      }
      await prisma.appRole.create({
        data: { id: memberRoleId, key: `member-${suffix}`, name: 'Member', organizationId },
      });
      for (const user of users) {
        await prisma.user.create({
          data: { id: user.id, email: `${user.id}@example.com`, providerName: 'LOCAL' },
        });
      }
      ownerMembershipId = (
        await prisma.userOrganization.create({
          data: {
            userId: owner.id,
            organizationId,
            roleId: ownerRoleId,
            createdAt: owner.createdAt,
          },
        })
      ).id;
      promotedMembershipId = (
        await prisma.userOrganization.create({
          data: {
            userId: promoted.id,
            organizationId,
            roleId: memberRoleId,
            createdAt: promoted.createdAt,
          },
        })
      ).id;
      for (const user of remaining) {
        await prisma.userOrganization.create({
          data: {
            userId: user.id,
            organizationId,
            roleId: memberRoleId,
            createdAt: user.createdAt,
          },
        });
      }

      delegate.findMany = async (args: unknown) => {
        const rows = await originalFindMany.call(delegate, args);
        // Promote the candidate, then demote the only other owner — the order
        // the review's race follows. The demotion is allowed because the
        // promoted member is an enabled owner at that point.
        await prisma.userOrganization.update({
          where: { id: promotedMembershipId },
          data: { roleId: ownerRoleId },
        });
        await prisma.userOrganization.update({
          where: { id: ownerMembershipId },
          data: { roleId: memberRoleId },
        });
        return rows;
      };

      await repository.disableExcessNonOwnerUsers(organizationId, 1);

      const stored = await prisma.userOrganization.findMany({
        where: { organizationId },
        select: { id: true, roleId: true, disabled: true },
      });
      const byId = Object.fromEntries(stored.map((row) => [row.id, row]));
      expect(byId[promotedMembershipId]).toMatchObject({
        roleId: ownerRoleId,
        disabled: false,
      });
      expect(byId[ownerMembershipId]).toMatchObject({ roleId: memberRoleId, disabled: false });
      const remainingRows = await prisma.userOrganization.findMany({
        where: { organizationId, userId: { in: remaining.map((user) => user.id) } },
        select: { disabled: true },
      });
      expect(remainingRows).toHaveLength(2);
      expect(remainingRows.every((row) => row.disabled)).toBe(true);
      expect(
        await prisma.userOrganization.count({
          where: { organizationId, roleId: ownerRoleId, disabled: false },
        }),
      ).toBe(1);
    } finally {
      delegate.findMany = originalFindMany;
      await prisma.userOrganization.deleteMany({ where: { organizationId } }).catch(() => undefined);
      await prisma.appRole.deleteMany({
        where: { id: { in: existingOwnerRole ? [memberRoleId] : [ownerRoleId, memberRoleId] } },
      }).catch(() => undefined);
      await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
      for (const user of users) {
        await prisma.user.delete({ where: { id: user.id } }).catch(() => undefined);
      }
      await prisma.$disconnect();
    }
  });
});
