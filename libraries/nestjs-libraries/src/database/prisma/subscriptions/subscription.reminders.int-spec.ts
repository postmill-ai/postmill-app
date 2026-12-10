import { inject } from 'vitest';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import {
  PrismaRepository,
  PrismaService,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { SubscriptionRepository } from './subscription.repository';
import { pricing } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/pricing';

const makeRepo = (prisma: PrismaService) =>
  new SubscriptionRepository(
    new PrismaRepository<'subscription'>(prisma),
    new PrismaRepository<'organization'>(prisma),
    new PrismaRepository<'user'>(prisma),
    new PrismaRepository<'credits'>(prisma),
    new PrismaRepository<'usedCodes'>(prisma),
    prisma,
  );

describe('Subscription reminder schedules (integration)', () => {
  it('persists normalized dates and finds due trial candidates', async () => {
    const prisma = getTestPrisma(inject('dbUrl')) as PrismaService;
    const repo = makeRepo(prisma);
    try {
      const org = await prisma.organization.create({
        data: { name: 'reminder-int', paymentId: 'I-1', paymentProvider: 'paypal' },
      });
      const chargeDate = new Date('2030-01-15T00:00:00Z');
      await repo.createOrUpdateSubscription(
        true,
        'purchase-1',
        'I-1',
        pricing.PRO.channel,
        'PRO',
        'MONTHLY',
        null,
        undefined,
        { id: org.id },
        'paypal',
        { trialEndsAt: chargeDate, currentPeriodEnd: chargeDate },
      );

      const saved = await repo.getSubscription(org.id);
      expect(saved).toMatchObject({
        trialEndsAt: chargeDate,
        currentPeriodEnd: chargeDate,
        provider: 'paypal',
      });
      const candidates = await repo.findReminderCandidates(
        new Date('2030-01-12T00:00:00Z'),
        new Date('2030-01-15T00:00:00Z'),
        new Date('2030-01-19T00:00:00Z'),
      );
      expect(candidates.map((candidate) => candidate.id)).toContain(saved!.id);
      expect(await prisma.organization.findUnique({ where: { id: org.id } })).toMatchObject({
        isTrailing: true,
      });
    } finally {
      await prisma.$disconnect();
    }
  });

  it('pages beyond 200 due candidates with an immutable ID cursor', async () => {
    const prisma = getTestPrisma(inject('dbUrl')) as PrismaService;
    const repo = makeRepo(prisma);
    const chargeDate = new Date('2030-01-15T00:00:00Z');
    const rows = Array.from({ length: 201 }, (_, index) => {
      const suffix = index.toString().padStart(3, '0');
      return {
        id: `zz-kan-405-sub-${suffix}`,
        organizationId: `zz-kan-405-org-${suffix}`,
        paymentId: `zz-kan-405-payment-${suffix}`,
      };
    });
    try {
      await prisma.organization.createMany({
        data: rows.map((row) => ({
          id: row.organizationId,
          name: row.organizationId,
          paymentId: row.paymentId,
          paymentProvider: 'paypal',
        })),
      });
      await prisma.subscription.createMany({
        data: rows.map((row) => ({
          id: row.id,
          organizationId: row.organizationId,
          subscriptionTier: 'PRO',
          totalChannels: pricing.PRO.channel,
          period: 'YEARLY',
          provider: 'paypal',
          currentPeriodEnd: chargeDate,
        })),
      });

      const found: string[] = [];
      let afterId: string | undefined;
      let pages = 0;
      while (true) {
        const page = await repo.findReminderCandidates(
          new Date('2030-01-12T00:00:00Z'),
          new Date('2030-01-15T00:00:00Z'),
          new Date('2030-01-19T00:00:00Z'),
          200,
          afterId,
        );
        found.push(...page.map((row) => row.id));
        pages += 1;
        if (page.length < 200) break;
        afterId = page[page.length - 1].id;
      }

      expect(pages).toBeGreaterThan(1);
      expect(new Set(found).size).toBe(found.length);
      expect(found).toEqual(expect.arrayContaining(rows.map((row) => row.id)));
    } finally {
      await prisma.$disconnect();
    }
  });

  it('rotates the missing-schedule backfill: unchecked first, recent checks skipped', async () => {
    const prisma = getTestPrisma(inject('dbUrl')) as PrismaService;
    const repo = makeRepo(prisma);
    const hourMs = 60 * 60 * 1000;
    const now = new Date('2030-01-12T00:00:00Z');
    const seedRow = async (name: string, paymentId: string) => {
      const org = await prisma.organization.create({
        data: { name, paymentId, paymentProvider: 'paypal' },
      });
      await repo.createOrUpdateSubscription(
        false,
        `purchase-${paymentId}`,
        paymentId,
        pricing.PRO.channel,
        'PRO',
        'MONTHLY',
        null,
        undefined,
        { id: org.id },
        'paypal',
        { trialEndsAt: null, currentPeriodEnd: null },
      );
      return repo.getSubscription(org.id).then((row) => row!);
    };
    try {
      const fresh = await seedRow('backfill-fresh', 'I-fresh');
      const stale = await seedRow('backfill-stale', 'I-stale');
      const recent = await seedRow('backfill-recent', 'I-recent');

      await repo.markScheduleChecked(stale.organizationId, new Date(now.getTime() - 25 * hourMs));
      await repo.markScheduleChecked(recent.organizationId, new Date(now.getTime() - 1 * hourMs));

      const found = await repo.findSubscriptionsMissingSchedule(now);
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
