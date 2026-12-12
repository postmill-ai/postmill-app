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

describe('OrganizationRepository member removal (integration)', () => {
  it('deletes only the removed organization’s queued digest rows', async () => {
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
    const removedOrgId = `digest-org-a-${suffix}`;
    const keptOrgId = `digest-org-b-${suffix}`;
    const removedUserId = `digest-user-${suffix}`;
    const otherUserId = `digest-other-${suffix}`;

    try {
      await prisma.organization.createMany({
        data: [
          { id: removedOrgId, name: 'Removed org' },
          { id: keptOrgId, name: 'Kept org' },
        ],
      });
      await prisma.user.createMany({
        data: [
          { id: removedUserId, email: `${removedUserId}@example.com`, providerName: 'LOCAL' },
          { id: otherUserId, email: `${otherUserId}@example.com`, providerName: 'LOCAL' },
        ],
      });
      await prisma.userOrganization.createMany({
        data: [
          { userId: removedUserId, organizationId: removedOrgId },
          { userId: removedUserId, organizationId: keptOrgId },
          { userId: otherUserId, organizationId: removedOrgId },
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
          digestItem(removedUserId, removedOrgId, 'removed member, removed org'),
          digestItem(removedUserId, keptOrgId, 'removed member, kept org'),
          digestItem(otherUserId, removedOrgId, 'other member, removed org'),
        ],
      });

      await repository.deleteTeamMember(removedOrgId, removedUserId);

      expect(
        await prisma.userOrganization.count({
          where: { userId: removedUserId, organizationId: removedOrgId },
        })
      ).toBe(0);
      expect(
        await prisma.userOrganization.count({
          where: { userId: removedUserId, organizationId: keptOrgId },
        })
      ).toBe(1);
      expect(
        await prisma.notificationDigestQueue.count({
          where: { userId: removedUserId, organizationId: removedOrgId },
        })
      ).toBe(0);
      expect(
        await prisma.notificationDigestQueue.count({
          where: { userId: removedUserId, organizationId: keptOrgId },
        })
      ).toBe(1);
      expect(
        await prisma.notificationDigestQueue.count({
          where: { userId: otherUserId, organizationId: removedOrgId },
        })
      ).toBe(1);
    } finally {
      await prisma.organization
        .deleteMany({ where: { id: { in: [removedOrgId, keptOrgId] } } })
        .catch(() => undefined);
      await prisma.user
        .deleteMany({ where: { id: { in: [removedUserId, otherUserId] } } })
        .catch(() => undefined);
      await prisma.$disconnect();
    }
  });
});
