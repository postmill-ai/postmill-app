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
import { DeletionService } from '@postmill-ai/nestjs-libraries/database/prisma/users/deletion.service';
import { QuotaExceededException } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/quota.exception';
import { pricing } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/pricing';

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
  it('keeps a vendor-cancelled claim active while the just-cancelled live row remains, then releases it on a new binding', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = makeRepository(prisma as unknown as PrismaService);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `claim-release-org-${suffix}`;
    const userId = `claim-release-user-${suffix}`;
    const roleId = `claim-release-role-${suffix}`;
    const inviteId = `claim-release-invite-${suffix}`;

    try {
      await prisma.organization.create({
        data: { id: organizationId, name: 'Claim release org' },
      });
      await prisma.user.create({
        data: {
          id: userId,
          email: `${userId}@example.com`,
          providerName: 'LOCAL',
        },
      });
      await prisma.appRole.create({
        data: { id: roleId, key: 'member', name: 'Member', isSystem: true },
      });
      const cancelledSubscription = await prisma.subscription.create({
        data: {
          organizationId,
          subscriptionTier: 'PRO',
          totalChannels: 10,
          provider: 'stripe',
          providerSubscriptionRef: `sub_old_${suffix}`,
          identifier: `old_${suffix}`,
        },
      });
      await prisma.organizationDeletionIntent.create({
        data: {
          organizationId,
          provider: 'stripe',
          customerRef: `cus_${suffix}`,
          status: 'vendor_canceled',
          vendorCanceledAt: new Date(),
          canceledSubscriptionId: cancelledSubscription.id,
          canceledSubscriptionProvider: 'stripe',
          canceledSubscriptionRef: `sub_old_${suffix}`,
          canceledSubscriptionIdentifier: `old_${suffix}`,
        },
      });

      // The just-cancelled local row is still live and unchanged: the claim
      // blocks admission and must not be deleted.
      await expect(
        repository.addUserToOrg(userId, inviteId, organizationId, 'USER')
      ).resolves.toBe(false);
      expect(
        await prisma.userOrganization.count({ where: { userId, organizationId } })
      ).toBe(0);
      expect(
        await prisma.organizationDeletionIntent.findUnique({
          where: { organizationId },
        })
      ).not.toBeNull();

      // A genuinely new live binding (manual plan grant, same row updated)
      // releases the claim and the invite joins.
      await prisma.subscription.update({
        where: { organizationId },
        data: {
          provider: 'manual',
          identifier: `new_${suffix}`,
        },
      });
      await expect(
        repository.addUserToOrg(userId, inviteId, organizationId, 'USER')
      ).resolves.toMatchObject({ userId, organizationId });
      expect(
        await prisma.organizationDeletionIntent.findUnique({
          where: { organizationId },
        })
      ).toBeNull();
      expect(
        await prisma.userOrganization.count({ where: { userId, organizationId } })
      ).toBe(1);
    } finally {
      await prisma.organizationDeletionIntent.deleteMany({
        where: { organizationId },
      });
      await prisma.subscription.deleteMany({ where: { organizationId } });
      await prisma.userOrganization.deleteMany({ where: { organizationId } });
      await prisma.organization.deleteMany({ where: { id: organizationId } });
      await prisma.user.deleteMany({ where: { id: userId } });
      await prisma.appRole.deleteMany({ where: { id: roleId } });
      await prisma.$disconnect();
    }
  });

  it('admits an invite after an operator releases a vendor-cancelled deletion claim', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = makeRepository(prisma as unknown as PrismaService);
    const deletion = new DeletionService(
      prisma as unknown as PrismaService,
      {
        create: async () => ({}),
        createInTransaction: async () => ({}),
      } as any,
      {
        queueOrganizationObjects: async () => ({ queued: 0 }),
        processOrganizationTasks: async () => ({ removed: 0, pending: 0 }),
      } as any
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `claim-operator-org-${suffix}`;
    const userId = `claim-operator-user-${suffix}`;
    const roleId = `claim-operator-role-${suffix}`;
    const inviteId = `claim-operator-invite-${suffix}`;

    try {
      await prisma.organization.create({
        data: { id: organizationId, name: 'Operator release org' },
      });
      await prisma.user.create({
        data: {
          id: userId,
          email: `${userId}@example.com`,
          providerName: 'LOCAL',
        },
      });
      await prisma.appRole.create({
        data: { id: roleId, key: 'member', name: 'Member', isSystem: true },
      });
      await prisma.organizationDeletionIntent.create({
        data: {
          organizationId,
          provider: 'stripe',
          customerRef: `cus_${suffix}`,
          status: 'vendor_canceled',
          vendorCanceledAt: new Date(),
        },
      });

      await expect(
        repository.addUserToOrg(userId, inviteId, organizationId, 'USER')
      ).resolves.toBe(false);
      await expect(
        deletion.releaseOrganizationDeletionClaim(organizationId)
      ).resolves.toEqual({ id: organizationId, released: true });

      await expect(
        repository.addUserToOrg(userId, inviteId, organizationId, 'USER')
      ).resolves.toMatchObject({ userId, organizationId });
      expect(
        await prisma.organizationDeletionIntent.findUnique({
          where: { organizationId },
        })
      ).toBeNull();
      expect(
        await prisma.userOrganization.count({ where: { userId, organizationId } })
      ).toBe(1);
    } finally {
      await prisma.organizationDeletionIntent.deleteMany({
        where: { organizationId },
      });
      await prisma.userOrganization.deleteMany({ where: { organizationId } });
      await prisma.organization.deleteMany({ where: { id: organizationId } });
      await prisma.user.deleteMany({ where: { id: userId } });
      await prisma.appRole.deleteMany({ where: { id: roleId } });
      await prisma.$disconnect();
    }
  });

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

  it('creates at most one user and organization for a provider identity under concurrency', async () => {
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
    const providerId = `apple-subject-${suffix}`;
    const emails = [`provider-a-${suffix}@example.com`, `provider-b-${suffix}@example.com`];
    const orgNames = [`Provider A ${suffix}`, `Provider B ${suffix}`];

    try {
      // The integration DB is created with `db push`, so the partial unique
      // index from migration 20261219120000_user_provider_identity_partial_unique
      // is absent; create it here to exercise the real provider-identity guard.
      await prisma.$executeRawUnsafe(`
        CREATE UNIQUE INDEX IF NOT EXISTS "User_providerName_providerId_key"
        ON "User"("providerName", "providerId")
        WHERE "providerId" IS NOT NULL AND "providerId" <> ''
      `);
      const attempts = await Promise.allSettled(
        emails.map((email, index) =>
          repository.createOrgAndUser(
            {
              company: orgNames[index],
              email,
              password: '',
              provider: 'APPLE' as const,
              providerId,
            },
            false,
            'ip',
            'ua'
          )
        )
      );

      expect(attempts.filter((attempt) => attempt.status === 'fulfilled')).toHaveLength(1);
      const rejected = attempts.find((attempt) => attempt.status === 'rejected');
      expect((rejected as PromiseRejectedResult).reason).toMatchObject({ code: 'P2002' });
      expect(
        await prisma.user.count({ where: { providerName: 'APPLE', providerId } })
      ).toBe(1);
      expect(await prisma.organization.count({ where: { name: { in: orgNames } } })).toBe(1);
    } finally {
      const users = await prisma.user.findMany({
        where: { email: { in: emails } },
        select: { organizations: { select: { organizationId: true } } },
      });
      const organizationIds = users.flatMap((user) =>
        user.organizations.map((membership) => membership.organizationId)
      );
      if (organizationIds.length) {
        await prisma.organization
          .deleteMany({ where: { id: { in: organizationIds } } })
          .catch(() => undefined);
      }
      await prisma.user.deleteMany({ where: { email: { in: emails } } }).catch(() => undefined);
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
    const memberRoleId = `prune-member-role-${suffix}`;
    const members = [
      { id: `prune-user-disabled-${suffix}`, disabled: true, createdAt: new Date(Date.now() - 4000) },
      { id: `prune-user-a-${suffix}`, disabled: false, createdAt: new Date(Date.now() - 3000) },
      { id: `prune-user-b-${suffix}`, disabled: false, createdAt: new Date(Date.now() - 2000) },
      { id: `prune-user-c-${suffix}`, disabled: false, createdAt: new Date(Date.now() - 1000) },
    ];
    let createdOwnerRoleId: string | null = null;

    try {
      await prisma.organization.create({ data: { id: organizationId, name: 'Prune test org' } });
      // The integration DB is shared with the RBAC seeder spec, which may leave
      // a system owner role behind. Reuse it so the partial unique index never
      // rejects a second system owner row.
      let ownerRole = await prisma.appRole.findFirst({
        where: { organizationId: null, key: 'owner', isSystem: true },
        select: { id: true },
      });
      if (!ownerRole) {
        createdOwnerRoleId = `prune-owner-role-${suffix}`;
        ownerRole = await prisma.appRole.create({
          data: { id: createdOwnerRoleId, key: 'owner', name: 'Owner', isSystem: true },
          select: { id: true },
        });
      }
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
      expect(disabledById[members[3].id]).toBe(false);
    } finally {
      await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
      for (const member of members) {
        await prisma.user.delete({ where: { id: member.id } }).catch(() => undefined);
      }
      await prisma.appRole.deleteMany({
        where: {
          id: {
            in: createdOwnerRoleId ? [createdOwnerRoleId, memberRoleId] : [memberRoleId],
          },
        },
      }).catch(() => undefined);
      await prisma.$disconnect();
    }
  });
});

describe('OrganizationRepository seat re-enable (integration)', () => {
  it('prune to 1 seat disables 7 members and a TEAM upgrade re-enables them oldest-first', async () => {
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
    const organizationId = `reenable-org-${suffix}`;
    const memberRoleId = `reenable-member-role-${suffix}`;
    const existingOwnerRole = await prisma.appRole.findFirst({
      where: { organizationId: null, key: 'owner', isSystem: true },
      select: { id: true },
    });
    const ownerRoleId = existingOwnerRole?.id || `reenable-owner-role-${suffix}`;
    const owner = {
      id: `reenable-owner-${suffix}`,
      createdAt: new Date(Date.now() - 10_000),
    };
    const members = Array.from({ length: 7 }, (_, index) => ({
      id: `reenable-member-${suffix}-${index}`,
      createdAt: new Date(Date.now() - 7_000 + index * 1_000),
    }));

    try {
      await prisma.organization.create({
        data: { id: organizationId, name: 'Re-enable test org' },
      });
      if (!existingOwnerRole) {
        await prisma.appRole.create({
          data: { id: ownerRoleId, key: 'owner', name: 'Owner', isSystem: true },
        });
      }
      await prisma.appRole.create({
        data: { id: memberRoleId, key: `member-${suffix}`, name: 'Member', organizationId },
      });
      for (const membership of [
        { ...owner, roleId: ownerRoleId },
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

      await repository.disableExcessNonOwnerUsers(organizationId, 1);
      expect(
        await prisma.userOrganization.count({
          where: { organizationId, disabled: false },
        })
      ).toBe(1);
      expect(
        await prisma.userOrganization.count({
          where: { organizationId, disabled: true },
        })
      ).toBe(7);

      // A partial raise restores the oldest disabled members first.
      await repository.reEnableNonOwnerUsers(organizationId, 4);
      const enabledAfterPartial = await prisma.userOrganization.findMany({
        where: { organizationId, disabled: false },
        select: { userId: true },
      });
      expect(enabledAfterPartial.map((row) => row.userId).sort()).toEqual(
        [owner.id, members[0].id, members[1].id, members[2].id].sort()
      );

      // TEAM raises the seat allowance to 10: every pruned member is restored.
      await repository.reEnableNonOwnerUsers(
        organizationId,
        pricing.TEAM.team_members
      );
      const all = await prisma.userOrganization.findMany({
        where: { organizationId },
        select: { userId: true, disabled: true },
      });
      expect(all).toHaveLength(8);
      expect(all.every((row) => row.disabled === false)).toBe(true);
    } finally {
      await prisma.userOrganization.deleteMany({ where: { organizationId } }).catch(() => undefined);
      await prisma.appRole.deleteMany({
        where: { id: { in: existingOwnerRole ? [memberRoleId] : [ownerRoleId, memberRoleId] } },
      }).catch(() => undefined);
      await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
      for (const membership of [owner, ...members]) {
        await prisma.user.delete({ where: { id: membership.id } }).catch(() => undefined);
      }
      await prisma.$disconnect();
    }
  });

  it('re-enables one disabled member through the action only while a seat is available', async () => {
    process.env.PAYPAL_CLIENT_ID = 'test-client';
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
    const organizationId = `reenable-action-org-${suffix}`;
    const memberRoleId = `reenable-action-member-role-${suffix}`;
    const existingOwnerRole = await prisma.appRole.findFirst({
      where: { organizationId: null, key: 'owner', isSystem: true },
      select: { id: true },
    });
    const ownerRoleId = existingOwnerRole?.id || `reenable-action-owner-role-${suffix}`;
    const ownerId = `reenable-action-owner-${suffix}`;
    const memberIds = [0, 1].map((index) => `reenable-action-member-${suffix}-${index}`);

    try {
      await prisma.organization.create({
        data: {
          id: organizationId,
          name: 'Re-enable action test org',
          subscription: {
            create: {
              subscriptionTier: 'STARTER',
              totalChannels: 3,
              // Two enabled seats total: the owner plus one restored member.
              limitOverrides: { team_members: 2 },
            },
          },
        },
      });
      if (!existingOwnerRole) {
        await prisma.appRole.create({
          data: { id: ownerRoleId, key: 'owner', name: 'Owner', isSystem: true },
        });
      }
      await prisma.appRole.create({
        data: { id: memberRoleId, key: `member-${suffix}`, name: 'Member', organizationId },
      });
      for (const [userId, roleId] of [
        [ownerId, ownerRoleId],
        ...memberIds.map((id) => [id, memberRoleId]),
      ] as const) {
        await prisma.user.create({
          data: { id: userId, email: `${userId}@example.com`, providerName: 'LOCAL' },
        });
        await prisma.userOrganization.create({
          data: { userId, organizationId, roleId },
        });
      }
      await repository.disableExcessNonOwnerUsers(organizationId, 1);

      await expect(
        repository.reEnableTeamMember(organizationId, memberIds[0])
      ).resolves.toMatchObject({ disabled: false });
      await expect(
        repository.reEnableTeamMember(organizationId, memberIds[1])
      ).rejects.toBeInstanceOf(QuotaExceededException);

      const [first, second] = await Promise.all(
        memberIds.map((userId) =>
          prisma.userOrganization.findUnique({
            where: { userId_organizationId: { userId, organizationId } },
            select: { disabled: true },
          })
        )
      );
      expect(first?.disabled).toBe(false);
      expect(second?.disabled).toBe(true);
    } finally {
      delete process.env.PAYPAL_CLIENT_ID;
      await prisma.userOrganization.deleteMany({ where: { organizationId } }).catch(() => undefined);
      await prisma.appRole.deleteMany({
        where: { id: { in: existingOwnerRole ? [memberRoleId] : [ownerRoleId, memberRoleId] } },
      }).catch(() => undefined);
      await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
      for (const userId of [ownerId, ...memberIds]) {
        await prisma.user.delete({ where: { id: userId } }).catch(() => undefined);
      }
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

      for (const organizationId of [leftOrgId, keptOrgId]) {
        const app = await prisma.oAuthApp.create({
          data: {
            organizationId,
            name: 'Leave test app',
            redirectUrl: 'https://client.example.com/cb',
            clientId: `leave-client-${organizationId}`,
            clientSecret: `leave-secret-${organizationId}`,
          },
        });
        await prisma.oAuthAuthorization.create({
          data: {
            oauthAppId: app.id,
            userId: leaverId,
            organizationId,
            accessToken: `leave-token-${organizationId}`,
          },
        });
        await prisma.federationGrant.create({
          data: {
            userId: leaverId,
            organizationId,
            redirectUri: 'https://store.example.com/cb',
            accessToken: `leave-federation-${organizationId}`,
          },
        });
        await prisma.apiKey.create({
          data: {
            organizationId,
            userId: leaverId,
            name: `leave-key-${organizationId}`,
            hashedKey: `leave-hash-${organizationId}`,
            prefix: 'pm_lv',
          },
        });
      }
      await prisma.apiKey.create({
        data: {
          organizationId: leftOrgId,
          userId: ownerId,
          name: 'owner-left-key',
          hashedKey: `leave-owner-hash-${suffix}`,
          prefix: 'pm_ow',
        },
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

      // Credentials for the left membership are retired; other orgs' and other
      // members' credentials stay active.
      expect(
        await prisma.oAuthAuthorization.count({
          where: { userId: leaverId, organizationId: leftOrgId },
        })
      ).toBe(0);
      expect(
        await prisma.federationGrant.count({
          where: { userId: leaverId, organizationId: leftOrgId },
        })
      ).toBe(0);
      expect(
        await prisma.apiKey.count({
          where: {
            userId: leaverId,
            organizationId: leftOrgId,
            revokedAt: null,
          },
        })
      ).toBe(0);
      expect(
        await prisma.apiKey.count({
          where: {
            userId: leaverId,
            organizationId: leftOrgId,
            revokedAt: { not: null },
          },
        })
      ).toBe(1);
      expect(
        await prisma.oAuthAuthorization.count({
          where: { userId: leaverId, organizationId: keptOrgId },
        })
      ).toBe(1);
      expect(
        await prisma.federationGrant.count({
          where: { userId: leaverId, organizationId: keptOrgId },
        })
      ).toBe(1);
      expect(
        await prisma.apiKey.count({
          where: {
            userId: leaverId,
            organizationId: keptOrgId,
            revokedAt: null,
          },
        })
      ).toBe(1);
      expect(
        await prisma.apiKey.count({
          where: {
            userId: ownerId,
            organizationId: leftOrgId,
            revokedAt: null,
          },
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
