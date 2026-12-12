import { inject } from 'vitest';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import {
  PrismaRepository,
  PrismaService,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { NotificationDigestService } from './notification-digest.service';

describe('NotificationDigestService delivery claim (integration)', () => {
  it('keeps one stable delivery across retries and leaves newly queued rows for the next batch', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const service = new NotificationDigestService(
      new PrismaRepository<'notificationDigestQueue'>(prisma as unknown as PrismaService)
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const userId = `digest-user-${suffix}`;
    const organizationId = `digest-org-${suffix}`;

    try {
      await prisma.user.create({
        data: { id: userId, email: `${userId}@example.com`, providerName: 'LOCAL' },
      });
      await prisma.organization.create({
        data: { id: organizationId, name: 'Digest delivery test org' },
      });

      await service.enqueue(userId, organizationId, {
        title: 'First',
        message: 'One',
        category: 'comments',
      });
      await service.enqueue(userId, organizationId, {
        title: 'Second',
        message: 'Two',
        category: 'comments',
      });

      const claimed = await service.claimPendingForUser(userId, organizationId);
      const deliveryId = claimed[0]?.deliveryId;
      expect(claimed).toHaveLength(2);
      expect(deliveryId).toBeTruthy();
      expect(claimed.every((row) => row.deliveryId === deliveryId)).toBe(true);
      expect(claimed.every((row) => row.deliveryEnqueuedAt === null)).toBe(true);

      // A row queued after the claim belongs to the next delivery, so a retry
      // that is still cleaning up this batch cannot include it.
      await service.enqueue(userId, organizationId, {
        title: 'New item',
        message: 'Three',
        category: 'comments',
      });

      const retriedClaim = await service.claimPendingForUser(userId, organizationId);
      expect(retriedClaim.map((row) => row.id).sort()).toEqual(claimed.map((row) => row.id).sort());
      expect(retriedClaim[0]?.deliveryId).toBe(deliveryId);

      // Enqueueing succeeded but cleanup failed: the retry must still return
      // the same delivery, now marked as already enqueued.
      await service.markDeliveryEnqueued(deliveryId as string);
      const afterCleanupFailure = await service.claimPendingForUser(userId, organizationId);
      expect(afterCleanupFailure[0]?.deliveryId).toBe(deliveryId);
      expect(afterCleanupFailure[0]?.deliveryEnqueuedAt).not.toBeNull();

      await service.deleteByDeliveryId(deliveryId as string);
      expect(
        await prisma.notificationDigestQueue.count({ where: { deliveryId: deliveryId as string } })
      ).toBe(0);

      const nextBatch = await service.claimPendingForUser(userId, organizationId);
      expect(nextBatch).toHaveLength(1);
      expect(nextBatch[0]?.title).toBe('New item');
      expect(nextBatch[0]?.deliveryId).toBeTruthy();
      expect(nextBatch[0]?.deliveryId).not.toBe(deliveryId);
    } finally {
      await prisma.organization.deleteMany({ where: { id: organizationId } });
      await prisma.user.deleteMany({ where: { id: userId } });
      await prisma.$disconnect();
    }
  });
});
