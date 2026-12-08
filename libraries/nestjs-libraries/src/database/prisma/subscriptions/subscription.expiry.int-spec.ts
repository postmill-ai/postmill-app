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
// stamps `expiryCheckedAt`; the capped query skips rows checked within the
// last 24h and orders never-checked rows first.
describe('Expired-cancellation sweep rotation (integration)', () => {
  it('returns unchecked rows first and skips recently checked ones', async () => {
    const prisma = getTestPrisma(inject('dbUrl')) as PrismaService;
    const repo = new SubscriptionRepository(
      new PrismaRepository<'subscription'>(prisma),
      new PrismaRepository<'organization'>(prisma),
      new PrismaRepository<'user'>(prisma),
      new PrismaRepository<'credits'>(prisma),
      new PrismaRepository<'usedCodes'>(prisma),
      prisma,
    );
    const hourMs = 60 * 60 * 1000;
    // Same shape as PaymentsService.expireCanceledSubscriptions: `before` is
    // now minus the 1-day cancelAt slack.
    const before = new Date('2030-01-12T00:00:00Z');
    const expiredAt = new Date('2029-12-01T00:00:00Z');
    const seed = async (name: string) => {
      const org = await prisma.organization.create({
        data: { name, paymentId: `I-${name}`, paymentProvider: 'paypal' },
      });
      return prisma.subscription.create({
        data: {
          organizationId: org.id,
          subscriptionTier: 'PRO',
          totalChannels: pricing.PRO.channel,
          provider: 'paypal',
          cancelAt: expiredAt,
        },
      });
    };
    try {
      const fresh = await seed('expiry-fresh');
      const stale = await seed('expiry-stale');
      const recent = await seed('expiry-recent');

      await repo.markExpiryChecked(stale.organizationId, new Date(before.getTime() - 25 * hourMs));
      await repo.markExpiryChecked(recent.organizationId, new Date(before.getTime() - 1 * hourMs));

      const found = await repo.findExpiredCancellations(before);
      const ids = found.map((row) => row.id);
      expect(ids).toContain(fresh.id);
      expect(ids).toContain(stale.id);
      expect(ids).not.toContain(recent.id);
      // Never-checked rows sweep before retry batches.
      expect(ids.indexOf(fresh.id)).toBeLessThan(ids.indexOf(stale.id));
    } finally {
      await prisma.$disconnect();
    }
  });
});
