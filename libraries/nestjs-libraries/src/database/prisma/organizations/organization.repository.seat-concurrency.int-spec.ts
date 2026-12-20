import { inject } from 'vitest';
import {
  PrismaRepository,
  PrismaService,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { QuotaExceededException } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/quota.exception';
import { OrganizationRepository } from './organization.repository';

describe('OrganizationRepository direct seat admission (integration)', () => {
  it('admits at most one of two concurrent direct creates into the last seat', async () => {
    process.env.PAYPAL_CLIENT_ID = 'test-client';
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new OrganizationRepository(
      new PrismaRepository<'organization'>(prisma as unknown as PrismaService),
      new PrismaRepository<'userOrganization'>(prisma as unknown as PrismaService),
      new PrismaRepository<'user'>(prisma as unknown as PrismaService),
      new PrismaRepository<'storageProviderConfig'>(prisma as unknown as PrismaService),
      new PrismaRepository<'appRole'>(prisma as unknown as PrismaService),
      new PrismaTransaction(prisma as unknown as PrismaService)
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `seat-concurrency-org-${suffix}`;
    const ownerId = `seat-concurrency-owner-${suffix}`;
    const roleId = `seat-concurrency-role-${suffix}`;
    const winnerEmail = `seat-winner-${suffix}@example.com`;
    const loserEmail = `seat-loser-${suffix}@example.com`;

    try {
      await prisma.organization.create({
        data: {
          id: organizationId,
          name: 'Seat concurrency org',
          subscription: {
            create: {
              subscriptionTier: 'STARTER',
              totalChannels: 3,
              // Two enabled seats total: the owner already holds one.
              limitOverrides: { team_members: 2 },
            },
          },
        },
      });
      await prisma.user.create({
        data: {
          id: ownerId,
          email: `seat-owner-${suffix}@example.com`,
          providerName: 'LOCAL',
        },
      });
      await prisma.appRole.create({
        data: { id: roleId, key: 'member', name: 'Member', isSystem: true },
      });
      await prisma.userOrganization.create({
        data: { userId: ownerId, organizationId, roleId },
      });

      const attempts = await Promise.allSettled([
        repository.createTeamUser(organizationId, winnerEmail, 'secret123', 'member'),
        repository.createTeamUser(organizationId, loserEmail, 'secret123', 'member'),
      ]);

      expect(attempts.filter((attempt) => attempt.status === 'fulfilled')).toHaveLength(1);
      const rejected = attempts.find(
        (attempt) => attempt.status === 'rejected'
      ) as PromiseRejectedResult;
      expect(rejected.reason).toBeInstanceOf(QuotaExceededException);
      expect(rejected.reason.getStatus()).toBe(402);

      expect(
        await prisma.userOrganization.count({
          where: { organizationId, disabled: false },
        })
      ).toBe(2);
      // Either request can win the last seat; only the winning one may leave a
      // user row, and the rejected admission must roll its user row back too.
      const created = await prisma.user.findMany({
        where: { email: { in: [winnerEmail, loserEmail] } },
        select: { email: true },
      });
      const winner = attempts.find(
        (attempt) => attempt.status === 'fulfilled'
      ) as PromiseFulfilledResult<{ email: string }>;
      expect(created).toHaveLength(1);
      expect(created[0].email).toBe(winner.value.email);
    } finally {
      delete process.env.PAYPAL_CLIENT_ID;
      await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
      await prisma.user.deleteMany({
        where: { email: { in: [winnerEmail, loserEmail, `seat-owner-${suffix}@example.com`] } },
      }).catch(() => undefined);
      await prisma.appRole.delete({ where: { id: roleId } }).catch(() => undefined);
      await prisma.$disconnect();
    }
  });
});
