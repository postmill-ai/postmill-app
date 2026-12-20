import { inject } from 'vitest';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import {
  PrismaRepository,
  PrismaService,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { SubscriptionRepository } from './subscription.repository';
import { pricing } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/pricing';

// KAN-246: the payments-expire-canceled sweep must not starve newer expired
// rows behind a block of persistently un-tear-down-able ones. Each swept row
// stamps `expiryCheckedAt`; the capped query orders never-checked rows first,
// then the oldest previously-checked rows, so stuck rows rotate instead of
// pinning the cap.
describe('Expired-cancellation sweep rotation (integration)', () => {
  const hourMs = 60 * 60 * 1000;
  // Same shape as PaymentsService.expireCanceledSubscriptions: `before` is
  // now minus the 1-day cancelAt slack.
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

  async function seedPaypalSubscription(name: string, prisma: PrismaService) {
    const org = await prisma.organization.create({
      data: { name, paymentId: `I-${name}`, paymentProvider: 'paypal' },
    });
    const sub = await prisma.subscription.create({
      data: {
        organizationId: org.id,
        subscriptionTier: 'PRO',
        totalChannels: pricing.PRO.channel,
        provider: 'paypal',
        cancelAt: expiredAt,
      },
    });
    return { org, sub };
  }

  it('orders never-checked rows before older checked rows when the cap is tight', async () => {
    const prisma = getTestPrisma(inject('dbUrl')) as PrismaService;
    const repo = makeRepo(prisma);
    const orgIds: string[] = [];

    try {
      const fresh = await seedPaypalSubscription('expiry-fresh', prisma);
      const stale = await seedPaypalSubscription('expiry-stale', prisma);
      const recent = await seedPaypalSubscription('expiry-recent', prisma);
      orgIds.push(fresh.org.id, stale.org.id, recent.org.id);

      await repo.markExpiryChecked(stale.org.id, new Date(before.getTime() - 25 * hourMs));
      await repo.markExpiryChecked(recent.org.id, new Date(before.getTime() - 1 * hourMs));

      const found = await repo.findExpiredCancellations(before, 2);
      const ids = found.map((row) => row.id);

      expect(ids).toEqual([fresh.sub.id, stale.sub.id]);
      expect(ids).not.toContain(recent.sub.id);
    } finally {
      await prisma.organization.deleteMany({ where: { id: { in: orgIds } } });
      await prisma.$disconnect();
    }
  });

  it('sweeps only past-due rows from providers that cancel at period end', async () => {
    const prisma = getTestPrisma(inject('dbUrl')) as PrismaService;
    const repo = makeRepo(prisma);
    const orgIds: string[] = [];

    const seed = async (
      name: string,
      data: {
        provider: string;
        cancelAt: Date | null;
        isLifetime?: boolean;
        deletedAt?: Date;
      },
    ) => {
      const org = await prisma.organization.create({ data: { name } });
      orgIds.push(org.id);
      return prisma.subscription.create({
        data: {
          organizationId: org.id,
          subscriptionTier: 'PRO',
          totalChannels: pricing.PRO.channel,
          ...data,
        },
      });
    };

    try {
      // The moved comment's claim: only providers without a period-end cancel
      // keep a row past cancelAt; Stripe (own teardown webhook) and manual
      // grants are excluded, and lifetime/live/deleted rows never sweep.
      const eligible = await seed('expiry-scope-paypal', {
        provider: 'paypal',
        cancelAt: expiredAt,
      });
      const stripe = await seed('expiry-scope-stripe', {
        provider: 'stripe',
        cancelAt: expiredAt,
      });
      const manual = await seed('expiry-scope-manual', {
        provider: 'manual',
        cancelAt: expiredAt,
      });
      const lifetime = await seed('expiry-scope-lifetime', {
        provider: 'paypal',
        cancelAt: expiredAt,
        isLifetime: true,
      });
      const softDeleted = await seed('expiry-scope-deleted', {
        provider: 'paypal',
        cancelAt: expiredAt,
        deletedAt: new Date('2029-12-02T00:00:00Z'),
      });
      const notYetDue = await seed('expiry-scope-future', {
        provider: 'paypal',
        cancelAt: new Date('2030-02-01T00:00:00Z'),
      });

      const ids = (await repo.findExpiredCancellations(before, 200)).map(
        (row) => row.id,
      );

      expect(ids).toEqual([eligible.id]);
      for (const excluded of [
        stripe,
        manual,
        lifetime,
        softDeleted,
        notYetDue,
      ]) {
        expect(ids).not.toContain(excluded.id);
      }
    } finally {
      await prisma.organization.deleteMany({ where: { id: { in: orgIds } } });
      await prisma.$disconnect();
    }
  });

  it('returns all expired rows when the cap has room', async () => {
    const prisma = getTestPrisma(inject('dbUrl')) as PrismaService;
    const repo = makeRepo(prisma);
    const orgIds: string[] = [];

    try {
      const fresh = await seedPaypalSubscription('expiry-fresh-cap', prisma);
      const stale = await seedPaypalSubscription('expiry-stale-cap', prisma);
      const recent = await seedPaypalSubscription('expiry-recent-cap', prisma);
      orgIds.push(fresh.org.id, stale.org.id, recent.org.id);

      await repo.markExpiryChecked(stale.org.id, new Date(before.getTime() - 25 * hourMs));
      await repo.markExpiryChecked(recent.org.id, new Date(before.getTime() - 1 * hourMs));

      const found = await repo.findExpiredCancellations(before, 10);
      const ids = found.map((row) => row.id);

      expect(ids).toEqual([fresh.sub.id, stale.sub.id, recent.sub.id]);
    } finally {
      await prisma.organization.deleteMany({ where: { id: { in: orgIds } } });
      await prisma.$disconnect();
    }
  });
});
