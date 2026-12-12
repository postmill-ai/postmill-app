import { inject } from 'vitest';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import {
  PrismaRepository,
  PrismaService,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { PaymentEventRepository } from './payment-event.repository';

describe('PaymentEventRepository reminder claims (integration)', () => {
  it('allows one concurrent claimant and releases a failed claim for retry', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repo = new PaymentEventRepository(
      new PrismaRepository<'paymentEvent'>(prisma as unknown as PrismaService),
      new PrismaRepository<'subscription'>(prisma as unknown as PrismaService),
    );
    const id = 'reminder:test:concurrent-claim';
    try {
      const claims = await Promise.all(
        Array.from({ length: 10 }, () =>
          repo.claim(id, 'subscription.renewal_upcoming', 'stripe'),
        ),
      );
      expect(claims.filter(Boolean)).toHaveLength(1);
      expect(await prisma.paymentEvent.count({ where: { id } })).toBe(1);

      await repo.release(id);
      expect(await prisma.paymentEvent.count({ where: { id } })).toBe(0);
      expect(await repo.claim(id, 'subscription.renewal_upcoming', 'stripe')).toBe(true);
    } finally {
      await prisma.paymentEvent.deleteMany({ where: { id } });
      await prisma.$disconnect();
    }
  });
});
