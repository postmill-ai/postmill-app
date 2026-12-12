import { inject } from 'vitest';
import {
  PrismaRepository,
  PrismaService,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { OrganizationRepository } from './organization.repository';

const makeRepository = (prisma: PrismaService) =>
  new OrganizationRepository(
    new PrismaRepository<'organization'>(prisma),
    new PrismaRepository<'userOrganization'>(prisma),
    new PrismaRepository<'user'>(prisma),
    new PrismaRepository<'storageProviderConfig'>(prisma),
    new PrismaRepository<'appRole'>(prisma),
    new PrismaTransaction(prisma)
  );

describe('OrganizationRepository invite acceptance (integration)', () => {
  it('allows concurrent retries by one user without duplicating membership', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = makeRepository(prisma as unknown as PrismaService);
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

describe('OrganizationRepository createTeamUser email case (integration)', () => {
  it('409s on a case variant of an existing address and stores new addresses lowercased', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = makeRepository(prisma as unknown as PrismaService);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `case-org-${suffix}`;
    const domain = `case-${suffix}.example.com`;
    const existingEmail = `bob@${domain}`;
    // `_` is a single-character LIKE wildcard; unescaped it would match `bob@`.
    const wildcardEmail = `b_b@${domain}`;
    const newEmail = `alice@${domain}`;

    try {
      await prisma.organization.create({ data: { id: organizationId, name: 'Case test org' } });
      await prisma.user.create({
        data: { email: existingEmail, providerName: 'LOCAL' },
      });

      await expect(
        repository.createTeamUser(organizationId, existingEmail.toUpperCase(), 'secret123', 'member')
      ).rejects.toMatchObject({ status: 409 });
      expect(
        await prisma.user.count({
          where: { email: { equals: existingEmail, mode: 'insensitive' } },
        })
      ).toBe(1);

      // A literal underscore must not be treated as a wildcard and 409 against `bob@`.
      await expect(
        repository.createTeamUser(organizationId, wildcardEmail, 'secret123', 'member')
      ).resolves.toMatchObject({ email: wildcardEmail });

      const created = await repository.createTeamUser(
        organizationId,
        `  ${newEmail.toUpperCase()}  `,
        'secret123',
        'member'
      );
      expect(created.email).toBe(newEmail);
      expect(
        await prisma.user.count({ where: { email: { equals: newEmail } } })
      ).toBe(1);
    } finally {
      await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
      await prisma.user
        .deleteMany({
          where: { email: { in: [existingEmail, wildcardEmail, newEmail] } },
        })
        .catch(() => undefined);
      await prisma.$disconnect();
    }
  });
});
