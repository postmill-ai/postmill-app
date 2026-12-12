import { inject } from 'vitest';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import {
  PrismaRepository,
  PrismaService,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { SubscriptionRepository } from './subscription.repository';
import { pricing } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/pricing';

// KAN-293: the stale-Stripe cancellation sample must rotate. Without a recheck
// marker, the oldest 10 stale Stripe rows are logged every day and newer stale
// rows never appear in the sample.
describe('Stale-Stripe cancellation sample rotation (integration)', () => {
  const hourMs = 60 * 60 * 1000;
  const before = new Date('2030-01-12T00:00:00Z');
  const expiredAt = new Date('2029-12-01T00:00:00Z');

  function makeRepo(prisma: PrismaService) {
    return new SubscriptionRepository(
      new PrismaRepository<'subscription'>(prisma),
      new PrismaRepository<'organization'>(prisma),
      new PrismaRepository<'user'>(prisma),
      new PrismaRepository<'credits'>(prisma),
      new PrismaRepository<'usedCodes'>(prisma),
      prisma,
    );
  }

  async function seedStripeSubscription(name: string, prisma: PrismaService) {
    const org = await prisma.organization.create({
      data: { name, paymentId: `cus-${name}`, paymentProvider: 'stripe' },
    });
    const sub = await prisma.subscription.create({
      data: {
        organizationId: org.id,
        subscriptionTier: 'PRO',
        totalChannels: pricing.PRO.channel,
        provider: 'stripe',
        cancelAt: expiredAt,
      },
    });
    return { org, sub };
  }

  it('orders never-checked rows before older checked rows when the sample cap is tight', async () => {
    const prisma = getTestPrisma(inject('dbUrl')) as PrismaService;
    const repo = makeRepo(prisma);
    const orgIds: string[] = [];

    try {
      const fresh = await seedStripeSubscription('stale-fresh', prisma);
      const stale = await seedStripeSubscription('stale-old', prisma);
      const recent = await seedStripeSubscription('stale-recent', prisma);
      orgIds.push(fresh.org.id, stale.org.id, recent.org.id);

      await repo.markStaleStripeChecked(stale.org.id, new Date(before.getTime() - 25 * hourMs));
      await repo.markStaleStripeChecked(recent.org.id, new Date(before.getTime() - 1 * hourMs));

      const result = await repo.findStaleStripeCancellations(before, 2);
      const ids = result.sample.map((row) => row.id);

      expect(result.count).toBe(3);
      expect(ids).toEqual([fresh.sub.id, stale.sub.id]);
      expect(ids).not.toContain(recent.sub.id);
    } finally {
      await prisma.organization.deleteMany({ where: { id: { in: orgIds } } });
      await prisma.$disconnect();
    }
  });

  it('returns all stale Stripe rows when the sample cap has room', async () => {
    const prisma = getTestPrisma(inject('dbUrl')) as PrismaService;
    const repo = makeRepo(prisma);
    const orgIds: string[] = [];

    try {
      const fresh = await seedStripeSubscription('stale-fresh-cap', prisma);
      const stale = await seedStripeSubscription('stale-old-cap', prisma);
      const recent = await seedStripeSubscription('stale-recent-cap', prisma);
      orgIds.push(fresh.org.id, stale.org.id, recent.org.id);

      await repo.markStaleStripeChecked(stale.org.id, new Date(before.getTime() - 25 * hourMs));
      await repo.markStaleStripeChecked(recent.org.id, new Date(before.getTime() - 1 * hourMs));

      const result = await repo.findStaleStripeCancellations(before, 10);
      const ids = result.sample.map((row) => row.id);

      expect(result.count).toBe(3);
      expect(ids).toEqual([fresh.sub.id, stale.sub.id, recent.sub.id]);
    } finally {
      await prisma.organization.deleteMany({ where: { id: { in: orgIds } } });
      await prisma.$disconnect();
    }
  });
});
