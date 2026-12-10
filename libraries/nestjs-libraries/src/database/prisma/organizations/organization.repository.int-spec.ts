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

  it('allows only one account to consume an invite across join and registration races', async () => {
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
    const organizationId = `invite-race-org-${suffix}`;
    const firstUserId = `invite-race-user-1-${suffix}`;
    const secondUserId = `invite-race-user-2-${suffix}`;
    const roleId = `invite-race-role-${suffix}`;
    const joinInviteId = `join-race-${suffix}`;
    const registrationInviteId = `registration-race-${suffix}`;

    try {
      await prisma.organization.create({ data: { id: organizationId, name: 'Invite race org' } });
      await prisma.user.createMany({
        data: [
          { id: firstUserId, email: `${firstUserId}@example.com`, providerName: 'LOCAL' },
          { id: secondUserId, email: `${secondUserId}@example.com`, providerName: 'LOCAL' },
        ],
      });
      await prisma.appRole.create({
        data: { id: roleId, key: 'member', name: 'Member', isSystem: true },
      });

      const joins = await Promise.all([
        repository.addUserToOrg(firstUserId, joinInviteId, organizationId, 'USER'),
        repository.addUserToOrg(secondUserId, joinInviteId, organizationId, 'USER'),
      ]);

      expect(joins.filter(Boolean)).toHaveLength(1);
      expect(joins.filter((result) => result === false)).toHaveLength(1);
      expect(await prisma.userOrganization.count({ where: { organizationId } })).toBe(1);
      expect(await prisma.user.count({ where: { inviteId: joinInviteId } })).toBe(1);

      const registrationBody = {
        company: 'Unused personal org',
        password: 'secret123',
        provider: 'LOCAL' as const,
      };
      const registrations = await Promise.allSettled([
        repository.createInvitedUser(
          { ...registrationBody, email: `registration-1-${suffix}@example.com` },
          false,
          'ip',
          'ua',
          { orgId: organizationId, role: 'USER', id: registrationInviteId },
        ),
        repository.createInvitedUser(
          { ...registrationBody, email: `registration-2-${suffix}@example.com` },
          false,
          'ip',
          'ua',
          { orgId: organizationId, role: 'USER', id: registrationInviteId },
        ),
      ]);

      expect(registrations.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect(registrations.filter((result) => result.status === 'rejected')).toHaveLength(1);
      expect(await prisma.user.count({ where: { inviteId: registrationInviteId } })).toBe(1);
      expect(await prisma.userOrganization.count({ where: { organizationId } })).toBe(2);
    } finally {
      await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
      await prisma.user.deleteMany({
        where: { inviteId: { in: [joinInviteId, registrationInviteId] } },
      }).catch(() => undefined);
      await prisma.user.deleteMany({
        where: { id: { in: [firstUserId, secondUserId] } },
      }).catch(() => undefined);
      await prisma.appRole.delete({ where: { id: roleId } }).catch(() => undefined);
      await prisma.$disconnect();
    }
  });
});
