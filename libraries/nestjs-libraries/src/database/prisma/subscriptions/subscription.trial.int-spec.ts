import { inject } from 'vitest';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import {
  PrismaRepository,
  PrismaService,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { SubscriptionRepository } from './subscription.repository';

// KAN-1527: a trial that ends past_due is over even though the subscription is
// not cancelled. Clearing the marker is what makes `GET /billing/is-trial-finished`
// report finished for the whole dunning window.
describe('SubscriptionRepository.clearTrial (integration)', () => {
  it('clears the trial marker and stays idempotent', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const asService = prisma as unknown as PrismaService;
    const repo = new SubscriptionRepository(
      new PrismaRepository<'subscription'>(asService),
      new PrismaRepository<'organization'>(asService),
      new PrismaRepository<'user'>(asService),
      new PrismaRepository<'credits'>(asService),
      new PrismaRepository<'usedCodes'>(asService),
      asService
    );
    const org = await prisma.organization.create({
      data: { name: 'kan-1527-trial', isTrailing: true },
    });
    try {
      await expect(repo.clearTrial(org.id)).resolves.toMatchObject({ count: 1 });
      const cleared = await prisma.organization.findUnique({
        where: { id: org.id },
        select: { isTrailing: true },
      });
      expect(cleared?.isTrailing).toBe(false);
      // A redelivered past_due event must not fail or rewrite anything.
      await expect(repo.clearTrial(org.id)).resolves.toMatchObject({ count: 0 });
    } finally {
      await prisma.organization
        .delete({ where: { id: org.id } })
        .catch(() => undefined);
      await prisma.$disconnect();
    }
  });
});
