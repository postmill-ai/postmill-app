import { inject } from 'vitest';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import {
  PrismaRepository,
  PrismaService,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { PaymentEventRepository } from './payment-event.repository';

function makeRepo() {
  const prisma = getTestPrisma(inject('dbUrl'));
  const repo = new PaymentEventRepository(
    new PrismaRepository<'paymentEvent'>(prisma as unknown as PrismaService),
    new PrismaRepository<'subscription'>(prisma as unknown as PrismaService),
  );
  return { prisma, repo };
}

describe('PaymentEventRepository reminder claims (integration)', () => {
  it('allows one concurrent claimant and releases a failed claim for retry', async () => {
    const { prisma, repo } = makeRepo();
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

describe('PaymentEventRepository webhook lease claims (integration)', () => {
  it('lets exactly one concurrent takeover of an expired lease win, and reads done after completion', async () => {
    const { prisma, repo } = makeRepo();
    const id = 'evt:test:lease-takeover';
    const expired = new Date(Date.now() - 60_000);
    const lease = new Date(Date.now() + 60_000);
    try {
      // A crashed delivery left this row behind with an expired lease.
      expect(
        await repo.claimForProcessing(id, 'customer.subscription.updated', 'stripe', expired),
      ).toBe('claimed');

      const outcomes = await Promise.all(
        Array.from({ length: 10 }, () =>
          repo.claimForProcessing(id, 'customer.subscription.updated', 'stripe', lease),
        ),
      );
      expect(outcomes.filter((outcome) => outcome === 'claimed')).toHaveLength(1);
      expect(outcomes.filter((outcome) => outcome === 'in_progress')).toHaveLength(9);

      // The winning lease is unexpired, so a later duplicate must wait.
      expect(
        await repo.claimForProcessing(id, 'customer.subscription.updated', 'stripe', lease),
      ).toBe('in_progress');

      await repo.completeProcessing(id, lease);
      expect(
        await repo.claimForProcessing(id, 'customer.subscription.updated', 'stripe', lease),
      ).toBe('done');

      // A stale release from the old (expired) owner must not delete the done row.
      await repo.release(id, expired);
      expect(await prisma.paymentEvent.count({ where: { id } })).toBe(1);
    } finally {
      await prisma.paymentEvent.deleteMany({ where: { id } });
      await prisma.$disconnect();
    }
  });

  it('reads reminder/expiry ledger rows with a null lease as done', async () => {
    const { prisma, repo } = makeRepo();
    const reminderId = 'reminder:test:done-readable';
    const expiryId = 'expiry:test:done-readable';
    const lease = new Date(Date.now() + 60_000);
    try {
      expect(await repo.claim(reminderId, 'subscription.renewal_upcoming', 'stripe')).toBe(true);
      expect(
        await repo.claimForProcessing(reminderId, 'subscription.renewal_upcoming', 'stripe', lease),
      ).toBe('done');

      await repo.record(expiryId, 'subscription.expired', 'stripe');
      expect(
        await repo.claimForProcessing(expiryId, 'subscription.expired', 'stripe', lease),
      ).toBe('done');
    } finally {
      await prisma.paymentEvent.deleteMany({ where: { id: { in: [reminderId, expiryId] } } });
      await prisma.$disconnect();
    }
  });
});
