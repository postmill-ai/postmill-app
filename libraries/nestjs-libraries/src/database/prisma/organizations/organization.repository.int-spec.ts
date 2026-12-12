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

describe('OrganizationRepository downgrade pruning (integration)', () => {
  it('does not let already-disabled members consume retention slots', async () => {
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
    const organizationId = `prune-org-${suffix}`;
    const ownerRoleId = `prune-owner-role-${suffix}`;
    const memberRoleId = `prune-member-role-${suffix}`;
    const members = [
      { id: `prune-user-disabled-${suffix}`, disabled: true, createdAt: new Date(Date.now() - 4000) },
      { id: `prune-user-a-${suffix}`, disabled: false, createdAt: new Date(Date.now() - 3000) },
      { id: `prune-user-b-${suffix}`, disabled: false, createdAt: new Date(Date.now() - 2000) },
      { id: `prune-user-c-${suffix}`, disabled: false, createdAt: new Date(Date.now() - 1000) },
    ];

    try {
      await prisma.organization.create({ data: { id: organizationId, name: 'Prune test org' } });
      await prisma.appRole.create({
        data: { id: ownerRoleId, key: 'owner', name: 'Owner', isSystem: true },
      });
      await prisma.appRole.create({
        data: { id: memberRoleId, key: `member-${suffix}`, name: 'Member', organizationId },
      });
      for (const member of members) {
        await prisma.user.create({
          data: {
            id: member.id,
            email: `${member.id}@example.com`,
            providerName: 'LOCAL',
          },
        });
        await prisma.userOrganization.create({
          data: {
            userId: member.id,
            organizationId,
            roleId: memberRoleId,
            disabled: member.disabled,
            createdAt: member.createdAt,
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

      expect(disabledById[members[0].id]).toBe(true);
      expect(disabledById[members[1].id]).toBe(false);
      expect(disabledById[members[2].id]).toBe(false);
      expect(disabledById[members[3].id]).toBe(true);
    } finally {
      await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
      for (const member of members) {
        await prisma.user.delete({ where: { id: member.id } }).catch(() => undefined);
      }
      await prisma.appRole.deleteMany({
        where: { id: { in: [ownerRoleId, memberRoleId] } },
      }).catch(() => undefined);
      await prisma.$disconnect();
    }
  });
});
