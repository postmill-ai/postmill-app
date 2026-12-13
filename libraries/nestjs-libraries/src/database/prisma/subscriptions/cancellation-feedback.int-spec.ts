import { inject } from 'vitest';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { PrismaRepository, PrismaService } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { CancellationFeedbackRepository } from './cancellation-feedback.repository';

describe('Subscription cancellation feedback (integration)', () => {
  it('persists the organization, user, plan, reason, details and timestamp', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const asService = prisma as unknown as PrismaService;
    const repository = new CancellationFeedbackRepository(
      new PrismaRepository<'subscriptionCancellationFeedback'>(asService)
    );
    try {
      const organization = await prisma.organization.create({ data: { name: 'Cancellation feedback' } });
      const user = await prisma.user.create({
        data: { email: 'cancel-feedback@example.com', providerName: 'LOCAL' },
      });

      await repository.create({
        organizationId: organization.id,
        userId: user.id,
        plan: 'TEAM',
        reason: 'not_using',
        feedback: 'Short answer',
      });

      const row = await prisma.subscriptionCancellationFeedback.findFirst({
        where: { organizationId: organization.id },
      });
      expect(row).toEqual(expect.objectContaining({
        userId: user.id,
        plan: 'TEAM',
        reason: 'not_using',
        feedback: 'Short answer',
        createdAt: expect.any(Date),
      }));
    } finally {
      await prisma.user.deleteMany({ where: { email: 'cancel-feedback@example.com' } });
      await prisma.organization.deleteMany({ where: { name: 'Cancellation feedback' } });
      await prisma.$disconnect();
    }
  });
});
