import { inject, vi } from 'vitest';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import {
  PrismaRepository,
  PrismaService,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { NotificationPreferenceService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification-preference.service';
import { NotificationDigestService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification-digest.service';
import { DigestActivity } from './digest.activity';

describe('DigestActivity — instant leftover sweep (KAN-1598)', () => {
  it('delivers stranded instant rows once and removes them from the queue', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const userId = `kan-1598-user-${suffix}`;
    const orgId = `kan-1598-org-${suffix}`;
    const email = `${userId}@example.com`;

    const preference = new NotificationPreferenceService(
      new PrismaRepository<'notificationPreference'>(
        prisma as unknown as PrismaService,
      ),
      {} as any,
      new PrismaTransaction(prisma as unknown as PrismaService),
    );
    const digest = new NotificationDigestService(
      new PrismaRepository<'notificationDigestQueue'>(
        prisma as unknown as PrismaService,
      ),
    );
    const sendEmailSync = vi
      .fn()
      .mockResolvedValue({ status: 'sent', logId: 'log-1' });
    const activity = new DigestActivity(digest, preference, {
      sendEmailSync,
    } as any);

    try {
      await prisma.user.create({
        data: { id: userId, email, providerName: 'LOCAL' },
      });
      await prisma.organization.create({
        data: { id: orgId, name: `KAN-1598 ${suffix}` },
      });
      await prisma.userOrganization.create({
        data: { userId, organizationId: orgId },
      });
      await prisma.notificationPreference.create({
        data: { userId, digestFrequency: 'instant' },
      });
      await prisma.notificationDigestQueue.createMany({
        data: [
          {
            userId,
            organizationId: orgId,
            title: 'Stranded one',
            message: 'First queued row',
            category: 'comments',
          },
          {
            userId,
            organizationId: orgId,
            title: 'Stranded two',
            message: 'Second queued row',
            category: 'post_published',
          },
        ],
      });

      const targets = await activity.getPendingDigestTargets('instant');
      expect(targets).toEqual([{ userId, email, organizationId: orgId }]);

      const first = await activity.sendOneDigest({
        ...targets[0],
        frequency: 'instant',
      });
      const second = await activity.sendOneDigest({
        ...targets[0],
        frequency: 'instant',
      });

      expect(first).toEqual({ sent: true });
      expect(second).toEqual({ sent: false });
      expect(sendEmailSync).toHaveBeenCalledTimes(1);
      expect(sendEmailSync).toHaveBeenCalledWith(
        email,
        '[Postmill] Notifications digest',
        expect.stringContaining('Stranded one'),
        undefined,
        undefined,
        expect.stringMatching(/^digest_delivery_/),
      );
      expect(
        await prisma.notificationDigestQueue.count({ where: { userId } }),
      ).toBe(0);
      expect(
        await prisma.notificationDigestDelivery.count({ where: { userId } }),
      ).toBe(0);
    } finally {
      await prisma.notificationDigestQueue.deleteMany({ where: { userId } });
      await prisma.notificationDigestDelivery.deleteMany({ where: { userId } });
      await prisma.notificationPreference.deleteMany({ where: { userId } });
      await prisma.userOrganization.deleteMany({ where: { userId } });
      await prisma.user
        .delete({ where: { id: userId } })
        .catch(() => undefined);
      await prisma.organization
        .delete({ where: { id: orgId } })
        .catch(() => undefined);
      await prisma.$disconnect();
    }
  });
});
