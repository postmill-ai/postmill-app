import { inject } from 'vitest';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import {
  PrismaRepository,
  PrismaService,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { SubscriptionRepository } from './subscription.repository';
import { pricing } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/pricing';

// KAN-1066: the redeemed-code tombstone, the UsedCodes row, the subscription
// upsert and the organization flags must commit or roll back together.
// Injecting a failure on the last write proves that none of the earlier writes
// survive a failed redemption and that the same code can be retried afterwards.
describe('Lifetime code redemption atomicity (integration)', () => {
  const orgName = `zz-kan-1066-lifetime-${process.pid}-${Date.now()}`;
  const code = `zz-kan-1066-code-${process.pid}-${Date.now()}`;
  let failRedemption = true;

  function makeRepo(prisma: PrismaService) {
    return new SubscriptionRepository(
      new PrismaRepository<'subscription'>(prisma),
      new PrismaRepository<'organization'>(prisma),
      new PrismaRepository<'user'>(prisma),
      new PrismaRepository<'credits'>(prisma),
      new PrismaRepository<'usedCodes'>(prisma),
      prisma
    );
  }

  function redeem(repo: SubscriptionRepository, orgId: string) {
    return repo.createOrUpdateSubscription(
      false,
      'kan-1066-identifier',
      orgId,
      pricing.AGENCY.channel,
      'AGENCY',
      'MONTHLY',
      null,
      code,
      { id: orgId },
      'manual'
    );
  }

  it('rolls a failed redemption back and leaves the code usable for a retry', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    // `$use` runs for the transaction's queries too, so the injected failure
    // aborts the real database transaction instead of only a mocked client.
    prisma.$use(async (params, next) => {
      if (
        failRedemption &&
        params.model === 'Organization' &&
        params.action === 'update'
      ) {
        throw new Error('injected organization update failure');
      }
      return next(params);
    });
    const repo = makeRepo(prisma as unknown as PrismaService);

    try {
      const org = await prisma.organization.create({
        data: { name: orgName, allowTrial: true },
      });
      await prisma.subscription.create({
        data: {
          organizationId: org.id,
          subscriptionTier: 'STARTER',
          totalChannels: pricing.STARTER.channel,
        },
      });

      await expect(redeem(repo, org.id)).rejects.toThrow(
        'injected organization update failure'
      );

      // The failed redemption left the prior billing state untouched.
      const failedSubscription = await prisma.subscription.findUnique({
        where: { organizationId: org.id },
      });
      expect(failedSubscription).toMatchObject({
        subscriptionTier: 'STARTER',
        totalChannels: pricing.STARTER.channel,
        isLifetime: false,
      });
      expect(
        (await prisma.organization.findUnique({ where: { id: org.id } }))
          ?.allowTrial
      ).toBe(true);
      expect(await prisma.usedCodes.count({ where: { code } })).toBe(0);
      expect(
        await prisma.redeemedLifetimeCode.count({ where: { code } })
      ).toBe(0);

      failRedemption = false;
      await redeem(repo, org.id);

      // The retry now commits all four writes together.
      const retriedSubscription = await prisma.subscription.findUnique({
        where: { organizationId: org.id },
      });
      expect(retriedSubscription).toMatchObject({
        subscriptionTier: 'AGENCY',
        totalChannels: pricing.AGENCY.channel,
        isLifetime: true,
      });
      expect(
        (await prisma.organization.findUnique({ where: { id: org.id } }))
          ?.allowTrial
      ).toBe(false);
      const used = await prisma.usedCodes.findMany({ where: { code } });
      expect(used).toHaveLength(1);
      expect(used[0].orgId).toBe(org.id);
      expect(
        await prisma.redeemedLifetimeCode.count({ where: { code } })
      ).toBe(1);
    } finally {
      await prisma.organization.deleteMany({ where: { name: orgName } });
      await prisma.$disconnect();
    }
  });
});
