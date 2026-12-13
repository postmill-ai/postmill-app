import { inject } from 'vitest';
import {
  PrismaRepository,
  PrismaService,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import {
  createTestDatabase,
  getTestPrisma,
} from '@postmill-ai/nestjs-libraries/testing/test-db';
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

describe('OrganizationRepository bootstrap registration (integration)', () => {
  it('allows exactly one concurrent bootstrap registration', async () => {
    const { url, drop } = await createTestDatabase('_bootstrap');
    const prisma = getTestPrisma(url);
    const repository = new OrganizationRepository(
      new PrismaRepository<'organization'>(prisma as unknown as PrismaService),
      new PrismaRepository<'userOrganization'>(prisma as unknown as PrismaService),
      new PrismaRepository<'user'>(prisma as unknown as PrismaService),
      new PrismaRepository<'storageProviderConfig'>(prisma as unknown as PrismaService),
      new PrismaRepository<'appRole'>(prisma as unknown as PrismaService),
      new PrismaTransaction(prisma as unknown as PrismaService),
    );

    const register = (email: string, enforceBootstrapLimit = true) =>
      repository.createOrgAndUser(
        {
          company: email,
          email,
          password: 'secret123',
          provider: 'LOCAL',
        },
        false,
        '127.0.0.1',
        'integration',
        { enforceBootstrapLimit },
      );

    try {
      const attempts = await Promise.allSettled([
        register('bootstrap-a@example.com'),
        register('bootstrap-b@example.com'),
      ]);

      expect(attempts.filter((attempt) => attempt.status === 'fulfilled')).toHaveLength(1);
      const rejected = attempts.filter(
        (attempt): attempt is PromiseRejectedResult => attempt.status === 'rejected',
      );
      expect(rejected).toHaveLength(1);
      expect(rejected[0].reason).toMatchObject({ message: 'Registration is disabled' });
      expect(await prisma.organization.count()).toBe(1);
      expect(await prisma.user.count()).toBe(1);

      await expect(register('bootstrap-c@example.com')).rejects.toThrow(
        'Registration is disabled',
      );
      expect(await prisma.organization.count()).toBe(1);

      // Unrestricted registration (registration enabled, or exempt GENERIC SSO)
      // still creates additional tenants.
      await expect(register('second-tenant@example.com', false)).resolves.toMatchObject({
        id: expect.any(String),
      });
      expect(await prisma.organization.count()).toBe(2);
    } finally {
      await prisma.$disconnect();
      await drop();
    }
  }, 30_000);
});

describe('OrganizationRepository deleteTeamMember credentials (integration)', () => {
  it('removing a member revokes OAuth and federation credentials for that org only', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = makeRepository(prisma as unknown as PrismaService);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const userId = `remove-user-${suffix}`;
    let orgIds: string[] = [];

    try {
      const organizationA = await prisma.organization.create({
        data: { id: `remove-org-a-${suffix}`, name: 'Removal org A' },
      });
      const organizationB = await prisma.organization.create({
        data: { id: `remove-org-b-${suffix}`, name: 'Removal org B' },
      });
      orgIds = [organizationA.id, organizationB.id];

      await prisma.user.create({
        data: { id: userId, email: `${userId}@example.com`, providerName: 'LOCAL' },
      });
      await prisma.userOrganization.createMany({
        data: [
          { userId, organizationId: organizationA.id },
          { userId, organizationId: organizationB.id },
        ],
      });

      for (const organizationId of orgIds) {
        const app = await prisma.oAuthApp.create({
          data: {
            organizationId,
            name: 'Removal test app',
            redirectUrl: 'https://client.example.com/cb',
            clientId: `client-${organizationId}`,
            clientSecret: `secret-${organizationId}`,
          },
        });
        await prisma.oAuthAuthorization.create({
          data: {
            oauthAppId: app.id,
            userId,
            organizationId,
            accessToken: `token-${organizationId}`,
          },
        });
        await prisma.federationGrant.create({
          data: {
            userId,
            organizationId,
            redirectUri: 'https://store.example.com/cb',
            accessToken: `federation-${organizationId}`,
          },
        });
      }

      await repository.deleteTeamMember(organizationA.id, userId);

      expect(
        await prisma.userOrganization.count({
          where: { userId, organizationId: organizationA.id },
        })
      ).toBe(0);
      expect(
        await prisma.oAuthAuthorization.count({
          where: { userId, organizationId: organizationA.id },
        })
      ).toBe(0);
      expect(
        await prisma.federationGrant.count({
          where: { userId, organizationId: organizationA.id },
        })
      ).toBe(0);
      // The member still belongs to org B: its credentials must survive.
      expect(
        await prisma.userOrganization.count({
          where: { userId, organizationId: organizationB.id },
        })
      ).toBe(1);
      expect(
        await prisma.oAuthAuthorization.count({
          where: { userId, organizationId: organizationB.id },
        })
      ).toBe(1);
      expect(
        await prisma.federationGrant.count({
          where: { userId, organizationId: organizationB.id },
        })
      ).toBe(1);
    } finally {
      await prisma.federationGrant.deleteMany({ where: { userId } });
      await prisma.oAuthAuthorization.deleteMany({ where: { userId } });
      await prisma.userOrganization.deleteMany({ where: { userId } });
      await prisma.oAuthApp.deleteMany({ where: { organizationId: { in: orgIds } } });
      await prisma.organization.deleteMany({ where: { id: { in: orgIds } } });
      await prisma.user.deleteMany({ where: { id: userId } });
      await prisma.$disconnect();
    }
  });
});
