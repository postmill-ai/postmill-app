import { inject } from 'vitest';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import {
  PrismaRepository,
  PrismaService,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { SubscriptionRepository } from './subscription.repository';
import { pricing } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/pricing';

describe('Subscription reminder schedules (integration)', () => {
  it('persists normalized dates and finds due trial candidates', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const asService = prisma as unknown as PrismaService;
    const repo = new SubscriptionRepository(
      new PrismaRepository<'subscription'>(asService),
      new PrismaRepository<'organization'>(asService),
      new PrismaRepository<'user'>(asService),
      new PrismaRepository<'credits'>(asService),
      new PrismaRepository<'usedCodes'>(asService),
      asService,
    );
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
});
