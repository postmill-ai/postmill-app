import { afterEach, beforeEach, describe, expect, it, inject } from 'vitest';
import {
  PrismaRepository,
  PrismaService,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { Provider } from '@prisma/client';
import { pricing } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/pricing';
import { OrganizationRepository } from './organization.repository';
import { TEAM_SEAT_LIMIT_MESSAGE } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/effective.limits';

describe('OrganizationRepository invite seat admission (integration)', () => {
  const originalPaymentKey = process.env.PAYPAL_CLIENT_ID;

  beforeEach(() => {
    process.env.PAYPAL_CLIENT_ID = 'paypal-test-client';
  });

  afterEach(() => {
    if (originalPaymentKey === undefined) {
      delete process.env.PAYPAL_CLIENT_ID;
    } else {
      process.env.PAYPAL_CLIENT_ID = originalPaymentKey;
    }
  });

  const makeRepository = (prisma: ReturnType<typeof getTestPrisma>) => {
    const asService = prisma as unknown as PrismaService;
    return new OrganizationRepository(
      new PrismaRepository<'organization'>(asService),
      new PrismaRepository<'userOrganization'>(asService),
      new PrismaRepository<'user'>(asService),
      new PrismaRepository<'storageProviderConfig'>(asService),
      new PrismaRepository<'appRole'>(asService),
      new PrismaTransaction(asService)
    );
  };

  it('admits at most one of two concurrent invitees into the last seat', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = makeRepository(prisma);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `seat-org-${suffix}`;
    const roleId = `seat-role-${suffix}`;
    const existingUserIds = [`seat-u1-${suffix}`, `seat-u2-${suffix}`];
    const inviteeIds = [`seat-i1-${suffix}`, `seat-i2-${suffix}`];

    try {
      await prisma.organization.create({
        data: { id: organizationId, name: 'Seat admission org' },
      });
      await prisma.subscription.create({
        data: {
          organizationId,
          subscriptionTier: 'PRO',
          totalChannels: pricing.PRO.channel,
        },
      });
      await prisma.appRole.create({
        data: { id: roleId, key: 'member', name: 'Member', isSystem: true },
      });
      for (const userId of [...existingUserIds, ...inviteeIds]) {
        await prisma.user.create({
          data: { id: userId, email: `${userId}@example.com`, providerName: 'LOCAL' },
        });
      }
      for (const userId of existingUserIds) {
        await prisma.userOrganization.create({
          data: { userId, organizationId, roleId },
        });
      }

      const attempts = await Promise.all([
        repository.addUserToOrg(
          inviteeIds[0],
          `seat-invite-a-${suffix}`,
          organizationId,
          'USER'
        ),
        repository.addUserToOrg(
          inviteeIds[1],
          `seat-invite-b-${suffix}`,
          organizationId,
          'USER'
        ),
      ]);

      expect(attempts.filter((attempt) => attempt === false)).toHaveLength(1);
      expect(attempts.filter((attempt) => attempt !== false)).toHaveLength(1);
      expect(
        await prisma.userOrganization.count({
          where: { organizationId, disabled: false },
        })
      ).toBe(pricing.PRO.team_members);
    } finally {
      await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
      await prisma.user.deleteMany({ where: { id: { in: [...existingUserIds, ...inviteeIds] } } });
      await prisma.appRole.delete({ where: { id: roleId } }).catch(() => undefined);
      await prisma.$disconnect();
    }
  });

  it('rejects a new invited account at the cap without leaving a user row', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = makeRepository(prisma);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `seat-new-org-${suffix}`;
    const roleId = `seat-new-role-${suffix}`;
    const userIds = [1, 2, 3].map((n) => `seat-new-u${n}-${suffix}`);
    const inviteeEmail = `seat-new-invitee-${suffix}@example.com`;

    try {
      await prisma.organization.create({
        data: { id: organizationId, name: 'Seat admission new-user org' },
      });
      await prisma.subscription.create({
        data: {
          organizationId,
          subscriptionTier: 'PRO',
          totalChannels: pricing.PRO.channel,
        },
      });
      await prisma.appRole.create({
        data: { id: roleId, key: 'member', name: 'Member', isSystem: true },
      });
      for (const userId of userIds) {
        await prisma.user.create({
          data: { id: userId, email: `${userId}@example.com`, providerName: 'LOCAL' },
        });
        await prisma.userOrganization.create({
          data: { userId, organizationId, roleId },
        });
      }

      await expect(
        repository.createInvitedUser(
          {
            company: 'Invited org',
            email: inviteeEmail,
            name: 'Invitee',
            lastName: '',
            password: 'secret123',
            provider: Provider.LOCAL,
            datafast_visitor_id: '',
          },
          false,
          'ip',
          'ua',
          { orgId: organizationId, role: 'USER', id: `seat-new-invite-${suffix}` }
        )
      ).rejects.toThrow(TEAM_SEAT_LIMIT_MESSAGE);

      expect(
        await prisma.user.count({ where: { email: inviteeEmail } })
      ).toBe(0);
      expect(
        await prisma.userOrganization.count({ where: { organizationId } })
      ).toBe(pricing.PRO.team_members);
    } finally {
      await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
      await prisma.user.deleteMany({
        where: {
          OR: [
            { id: { in: userIds } },
            { email: inviteeEmail },
          ],
        },
      });
      await prisma.appRole.delete({ where: { id: roleId } }).catch(() => undefined);
      await prisma.$disconnect();
    }
  });
});
