import { inject, vi } from 'vitest';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import {
  PrismaRepository,
  PrismaService,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { NotificationPreferenceService } from './notification-preference.service';
import { NotificationDigestService } from './notification-digest.service';
import { NotificationService } from './notification.service';

describe('NotificationService — digest routing vs frequency change (KAN-1405)', () => {
  const setup = (prisma: ReturnType<typeof getTestPrisma>) => {
    const preference = new NotificationPreferenceService(
      new PrismaRepository<'notificationPreference'>(
        prisma as unknown as PrismaService
      ),
      new PrismaTransaction(prisma as unknown as PrismaService)
    );
    const digest = new NotificationDigestService(
      new PrismaRepository<'notificationDigestQueue'>(
        prisma as unknown as PrismaService
      )
    );
    const sendEmail = vi.fn().mockResolvedValue(undefined);
    const sendEmailSync = vi
      .fn()
      .mockResolvedValue({ status: 'sent', logId: 'log-1' });
    const service = new NotificationService(
      {} as any,
      { sendEmail, sendEmailSync } as any,
      {} as any,
      preference,
      {} as any,
      digest,
      {} as any
    );
    return { preference, service, sendEmail, sendEmailSync };
  };

  const makeFixture = async (
    prisma: ReturnType<typeof getTestPrisma>,
    suffix: string,
    digestFrequency: 'daily' | 'instant'
  ) => {
    const userId = `kan-1405-user-${suffix}`;
    const orgId = `kan-1405-org-${suffix}`;
    await prisma.user.create({
      data: {
        id: userId,
        email: `${userId}@example.com`,
        providerName: 'LOCAL',
      },
    });
    await prisma.organization.create({
      data: { id: orgId, name: `KAN-1405 ${suffix}` },
    });
    await prisma.userOrganization.create({
      data: { userId, organizationId: orgId },
    });
    await prisma.notificationPreference.create({
      data: { userId, digestFrequency },
    });
    return { userId, orgId };
  };

  it('flushes an item queued while a daily -> instant change waits for routing', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const { userId, orgId } = await makeFixture(prisma, suffix, 'daily');
    const { preference, service, sendEmail, sendEmailSync } = setup(prisma);

    try {
      // Hold routing inside its locked critical section after it has read the
      // committed frequency but before it enqueues. The preference save must
      // wait for the same per-user lock instead of committing in between.
      let releaseRead!: () => void;
      const readGate = new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
      let readDone!: () => void;
      const readStarted = new Promise<void>((resolve) => {
        readDone = resolve;
      });
      const realGetFrequencies = preference.getDigestFrequencies.bind(preference);
      const getFrequencies = vi
        .spyOn(preference, 'getDigestFrequencies')
        .mockImplementation(async (userIds) => {
          const result = await realGetFrequencies(userIds);
          readDone();
          await readGate;
          return result;
        });

      try {
        const routing = (service as any)._routeDigestEmails(
          orgId,
          'comments',
          'Queued item',
          'Body',
          [{ userId, email: `${userId}@example.com` }]
        );

        await readStarted;
        const changing = service.updatePreferences(userId, {
          digestFrequency: 'instant',
        });
        let changeResolved = false;
        void changing.then(() => {
          changeResolved = true;
        });
        await Promise.resolve();
        expect(changeResolved).toBe(false);

        releaseRead();
        await Promise.all([routing, changing]);
      } finally {
        getFrequencies.mockRestore();
      }

      // The row was queued before the change committed, so the frequency-change
      // handler flushed it instead of stranding it in an undrained daily digest.
      expect(sendEmail).not.toHaveBeenCalled();
      expect(sendEmailSync).toHaveBeenCalledTimes(1);
      expect(
        await prisma.notificationDigestQueue.count({ where: { userId } })
      ).toBe(0);
      const saved = await prisma.notificationPreference.findUnique({
        where: { userId },
      });
      expect(saved?.digestFrequency).toBe('instant');
    } finally {
      vi.restoreAllMocks();
      await prisma.notificationDigestQueue.deleteMany({ where: { userId } });
      await prisma.notificationPreference.deleteMany({ where: { userId } });
      await prisma.userOrganization.deleteMany({ where: { userId } });
      await prisma.user.delete({ where: { id: userId } }).catch(() => undefined);
      await prisma.organization
        .delete({ where: { id: orgId } })
        .catch(() => undefined);
      await prisma.$disconnect();
    }
  });

  it('delivers instantly when the frequency change commits before routing reads it', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const { userId, orgId } = await makeFixture(prisma, suffix, 'daily');
    const { service, sendEmail, sendEmailSync } = setup(prisma);

    try {
      await service.updatePreferences(userId, { digestFrequency: 'instant' });

      await (service as any)._routeDigestEmails(
        orgId,
        'comments',
        'Immediate item',
        'Body',
        [{ userId, email: `${userId}@example.com` }]
      );

      expect(sendEmail).toHaveBeenCalledTimes(1);
      expect(sendEmail).toHaveBeenCalledWith(
        `${userId}@example.com`,
        'Immediate item',
        'Body',
        'top',
        undefined
      );
      expect(sendEmailSync).not.toHaveBeenCalled();
      expect(
        await prisma.notificationDigestQueue.count({ where: { userId } })
      ).toBe(0);
    } finally {
      await prisma.notificationDigestQueue.deleteMany({ where: { userId } });
      await prisma.notificationPreference.deleteMany({ where: { userId } });
      await prisma.userOrganization.deleteMany({ where: { userId } });
      await prisma.user.delete({ where: { id: userId } }).catch(() => undefined);
      await prisma.organization
        .delete({ where: { id: orgId } })
        .catch(() => undefined);
      await prisma.$disconnect();
    }
  });
});
