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

describe('OrganizationRepository leaveOrganization (integration)', () => {
  it('removes the caller only, clears this organization’s digest rows, and keeps the last-owner guard', async () => {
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
    const leftOrgId = `leave-org-a-${suffix}`;
    const keptOrgId = `leave-org-b-${suffix}`;
    const ownerOrgId = `leave-org-c-${suffix}`;
    const leaverId = `leave-user-${suffix}`;
    const ownerId = `leave-owner-${suffix}`;

    // Integration files share one DB per run. Reuse an existing system Owner
    // role when another spec already seeded one; the guard resolves `findFirst`.
    let ownerRoleId = (
      await prisma.appRole.findFirst({
        where: { organizationId: null, key: 'owner', isSystem: true },
        select: { id: true },
      })
    )?.id;
    let createdOwnerRole = false;
    if (!ownerRoleId) {
      const role = await prisma.appRole.create({
        data: {
          key: 'owner',
          name: 'Owner',
          isSystem: true,
          organizationId: null,
        },
      });
      ownerRoleId = role.id;
      createdOwnerRole = true;
    }

    try {
      await prisma.organization.createMany({
        data: [
          { id: leftOrgId, name: 'Left org' },
          { id: keptOrgId, name: 'Kept org' },
          { id: ownerOrgId, name: 'Owner org' },
        ],
      });
      await prisma.user.createMany({
        data: [
          { id: leaverId, email: `${leaverId}@example.com`, providerName: 'LOCAL' },
          { id: ownerId, email: `${ownerId}@example.com`, providerName: 'LOCAL' },
        ],
      });
      await prisma.userOrganization.createMany({
        data: [
          { userId: leaverId, organizationId: leftOrgId },
          { userId: leaverId, organizationId: keptOrgId },
          { userId: ownerId, organizationId: leftOrgId, roleId: ownerRoleId },
          { userId: ownerId, organizationId: ownerOrgId, roleId: ownerRoleId },
        ],
      });

      const digestItem = (userId: string, organizationId: string, title: string) => ({
        userId,
        organizationId,
        title,
        message: `${title} message`,
        category: 'post_published',
      });
      await prisma.notificationDigestQueue.createMany({
        data: [
          digestItem(leaverId, leftOrgId, 'leaver, left org'),
          digestItem(leaverId, keptOrgId, 'leaver, kept org'),
          digestItem(ownerId, leftOrgId, 'owner, left org'),
        ],
      });

      await repository.leaveOrganization(leftOrgId, leaverId);

      expect(
        await prisma.userOrganization.count({
          where: { userId: leaverId, organizationId: leftOrgId },
        })
      ).toBe(0);
      expect(
        await prisma.userOrganization.count({
          where: { userId: leaverId, organizationId: keptOrgId },
        })
      ).toBe(1);
      expect(
        await prisma.notificationDigestQueue.count({
          where: { userId: leaverId, organizationId: leftOrgId },
        })
      ).toBe(0);
      expect(
        await prisma.notificationDigestQueue.count({
          where: { userId: leaverId, organizationId: keptOrgId },
        })
      ).toBe(1);
      expect(
        await prisma.notificationDigestQueue.count({
          where: { userId: ownerId, organizationId: leftOrgId },
        })
      ).toBe(1);

      // The sole enabled Owner cannot leave: nothing is deleted.
      await expect(
        repository.leaveOrganization(ownerOrgId, ownerId)
      ).rejects.toThrow('Cannot remove the last owner');
      expect(
        await prisma.userOrganization.count({
          where: { userId: ownerId, organizationId: ownerOrgId },
        })
      ).toBe(1);
    } finally {
      await prisma.organization
        .deleteMany({ where: { id: { in: [leftOrgId, keptOrgId, ownerOrgId] } } })
        .catch(() => undefined);
      await prisma.user
        .deleteMany({ where: { id: { in: [leaverId, ownerId] } } })
        .catch(() => undefined);
      if (createdOwnerRole && ownerRoleId) {
        await prisma.appRole
          .delete({ where: { id: ownerRoleId } })
          .catch(() => undefined);
      }
      await prisma.$disconnect();
    }
  });
});
