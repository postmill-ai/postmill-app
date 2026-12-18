import { inject } from 'vitest';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import {
  PrismaRepository,
  PrismaService,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { NotificationDigestService } from './notification-digest.service';

describe('NotificationDigestService delivery claim (integration)', () => {
  it('lets one caller own a batch, reuses its delivery id after release, and leaves newly queued rows for the next batch', async () => {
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

      // Two concurrent drains must not both receive the same claimed rows.
      const [claimA, claimB] = await Promise.all([
        service.claimPendingForUser(userId, organizationId),
        service.claimPendingForUser(userId, organizationId),
      ]);
      expect([claimA.length, claimB.length].sort()).toEqual([0, 2]);
      const claimed = claimA.length > 0 ? claimA : claimB;
      const deliveryId = claimed[0]?.deliveryId;
      const claimToken = claimed[0]?.deliveryClaimToken;
      expect(deliveryId).toBeTruthy();
      expect(claimToken).toBeTruthy();
      expect(claimed.every((row) => row.deliveryId === deliveryId)).toBe(true);
      expect(claimed.every((row) => row.deliveryClaimToken === claimToken)).toBe(true);
      expect(claimed.every((row) => row.deliveryEnqueuedAt === null)).toBe(true);
      // A v1.7.0 worker selects every NotificationDigestQueue row for this
      // user/organization with no claim filter; the staged batch must be
      // invisible to it while HEAD owns the claim.
      expect(
        await prisma.notificationDigestQueue.findMany({
          where: { userId, organizationId },
        })
      ).toEqual([]);
      expect(
        await prisma.notificationDigestDelivery.count({
          where: { userId, organizationId },
        })
      ).toBe(2);

      // A row queued after the claim belongs to the next delivery, so a retry
      // that is still cleaning up this batch cannot include it.
      await service.enqueue(userId, organizationId, {
        title: 'New item',
        message: 'Three',
        category: 'comments',
      });

      // The active lease keeps another caller from taking the batch.
      expect(await service.claimPendingForUser(userId, organizationId)).toEqual([]);

      // Only the current owner's token can renew the lease.
      await expect(
        service.renewDeliveryClaim(deliveryId as string, claimToken as string)
      ).resolves.toBe(true);
      await expect(
        service.renewDeliveryClaim(deliveryId as string, 'not-the-owner')
      ).resolves.toBe(false);

      // Releasing a failed/skipped claim lets a retry take over the same
      // delivery id (same provider idempotency key) with a fresh claim token.
      await service.releaseDeliveryClaim(deliveryId as string, claimToken as string);
      const retriedClaim = await service.claimPendingForUser(userId, organizationId);
      expect(retriedClaim.map((row) => row.id).sort()).toEqual(claimed.map((row) => row.id).sort());
      expect(retriedClaim[0]?.deliveryId).toBe(deliveryId);
      expect(retriedClaim[0]?.deliveryClaimToken).toBeTruthy();
      expect(retriedClaim[0]?.deliveryClaimToken).not.toBe(claimToken);
      const retryToken = retriedClaim[0]?.deliveryClaimToken as string;

      // Enqueueing succeeded but cleanup failed: the retry must still return
      // the same delivery, now marked as already enqueued.
      await service.markDeliveryEnqueued(deliveryId as string, retryToken);
      await service.releaseDeliveryClaim(deliveryId as string, retryToken);
      const afterCleanupFailure = await service.claimPendingForUser(userId, organizationId);
      expect(afterCleanupFailure[0]?.deliveryId).toBe(deliveryId);
      expect(afterCleanupFailure[0]?.deliveryEnqueuedAt).not.toBeNull();
      const cleanupToken = afterCleanupFailure[0]?.deliveryClaimToken as string;

      await service.deleteByDeliveryId(deliveryId as string, cleanupToken);
      expect(
        await prisma.notificationDigestQueue.count({ where: { deliveryId: deliveryId as string } })
      ).toBe(0);
      expect(
        await prisma.notificationDigestDelivery.count({
          where: { deliveryId: deliveryId as string },
        })
      ).toBe(0);

      const nextBatch = await service.claimPendingForUser(userId, organizationId);
      expect(nextBatch).toHaveLength(1);
      expect(nextBatch[0]?.title).toBe('New item');
      expect(nextBatch[0]?.deliveryId).toBeTruthy();
      expect(nextBatch[0]?.deliveryId).not.toBe(deliveryId);
    } finally {
      await prisma.notificationDigestQueue.deleteMany({ where: { userId } });
      await prisma.notificationDigestDelivery.deleteMany({ where: { userId } });
      await prisma.organization.deleteMany({ where: { id: organizationId } });
      await prisma.user.deleteMany({ where: { id: userId } });
      await prisma.$disconnect();
    }
  });
});
