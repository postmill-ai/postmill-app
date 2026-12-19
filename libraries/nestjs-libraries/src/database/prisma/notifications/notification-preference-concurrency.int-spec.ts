import { inject, vi } from 'vitest';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import {
  PrismaRepository,
  PrismaService,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { NotificationPreferenceService } from './notification-preference.service';
import { NotificationService } from './notification.service';

const ROUNDS = 5;

describe('NotificationPreferenceService — concurrent saves (KAN-1131)', () => {
  it('keeps a master change and an unrelated category change made at the same time', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const service = new NotificationPreferenceService(
      new PrismaRepository<'notificationPreference'>(
        prisma as unknown as PrismaService
      ),
      {} as any,
      new PrismaTransaction(prisma as unknown as PrismaService)
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const userId = `notification-preference-${suffix}`;

    try {
      await prisma.user.create({
        data: {
          id: userId,
          email: `${userId}@example.com`,
          providerName: 'LOCAL',
        },
      });

      for (let round = 0; round < ROUNDS; round++) {
        await prisma.notificationPreference.deleteMany({ where: { userId } });

        await Promise.all([
          service.updatePreferences(userId, { masters: { email: false } }),
          service.updatePreferences(userId, {
            categories: { agent: { inApp: true } },
          }),
        ]);

        const saved = await prisma.notificationPreference.findUnique({
          where: { userId },
        });
        expect(saved?.masters).toMatchObject({ email: false });
        expect(saved?.categories).toMatchObject({
          agent: { inApp: true },
        });
      }
    } finally {
      await prisma.user.delete({ where: { id: userId } }).catch(() => undefined);
      await prisma.$disconnect();
    }
  });

  it('keeps two channel changes inside one category made at the same time', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const service = new NotificationPreferenceService(
      new PrismaRepository<'notificationPreference'>(
        prisma as unknown as PrismaService
      ),
      {} as any,
      new PrismaTransaction(prisma as unknown as PrismaService)
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const userId = `notification-preference-same-category-${suffix}`;

    try {
      await prisma.user.create({
        data: {
          id: userId,
          email: `${userId}@example.com`,
          providerName: 'LOCAL',
        },
      });

      for (let round = 0; round < ROUNDS; round++) {
        await prisma.notificationPreference.deleteMany({ where: { userId } });

        await Promise.all([
          service.updatePreferences(userId, {
            categories: { agent: { email: true } },
          }),
          service.updatePreferences(userId, {
            categories: { agent: { push: true } },
          }),
        ]);

        const saved = await prisma.notificationPreference.findUnique({
          where: { userId },
        });
        expect(saved?.categories).toMatchObject({
          agent: { email: true, push: true },
        });
      }
    } finally {
      await prisma.user.delete({ where: { id: userId } }).catch(() => undefined);
      await prisma.$disconnect();
    }
  });

  it('does not notify a user whose first opt-out races the defaults backfill (KAN-2570)', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const userId = `notification-preference-backfill-${suffix}`;
    const delegate = prisma.notificationPreference;
    let firstRead = true;
    let releaseFirstRead!: () => void;
    const firstReadGate = new Promise<void>((resolve) => {
      releaseFirstRead = resolve;
    });
    let readStarted!: () => void;
    const readStartedPromise = new Promise<void>((resolve) => {
      readStarted = resolve;
    });
    const gatedRepo = {
      model: {
        notificationPreference: {
          findMany: async (args: any) => {
            if (!firstRead) return delegate.findMany(args);
            firstRead = false;
            const rows = await delegate.findMany(args);
            readStarted();
            await firstReadGate;
            return rows;
          },
          createMany: (args: any) => delegate.createMany(args),
          findUnique: (args: any) => delegate.findUnique(args),
        },
      },
    };
    const preference = new NotificationPreferenceService(
      gatedRepo as any,
      {} as any,
      new PrismaTransaction(prisma as unknown as PrismaService)
    );
    const sendEmail = vi.fn().mockResolvedValue(undefined);
    const createNotification = vi.fn().mockResolvedValue({ id: 'notif-1' });
    const sendPushNotification = vi.fn().mockResolvedValue(undefined);
    const sendToUsers = vi.fn().mockResolvedValue(undefined);
    const service = new NotificationService(
      { createNotification } as any,
      { sendEmail } as any,
      {
        getTeam: vi.fn().mockResolvedValue({
          users: [{ user: { id: userId, email: `${userId}@example.com` } }],
        }),
      } as any,
      preference,
      { sendPushNotification } as any,
      {} as any,
      { sendToUsers } as any
    );

    try {
      await prisma.user.create({
        data: {
          id: userId,
          email: `${userId}@example.com`,
          providerName: 'LOCAL',
        },
      });

      const notifying = service.notify({
        orgId: 'org-1',
        category: 'announcements',
        title: 'Subject',
        message: 'Message',
        channels: { comms: false },
      });
      await readStartedPromise;

      // The user opts out while the backfill has read no preference row and is
      // about to call createMany(skipDuplicates). The concurrent upsert wins
      // the insert race; fan-out must use the persisted opt-out.
      await preference.updatePreferences(userId, {
        masters: { email: false, push: false, inApp: false },
      });
      releaseFirstRead();
      await notifying;

      expect(sendEmail).not.toHaveBeenCalled();
      expect(sendPushNotification).not.toHaveBeenCalled();
      expect(createNotification).not.toHaveBeenCalled();
    } finally {
      releaseFirstRead();
      await prisma.user.delete({ where: { id: userId } }).catch(() => undefined);
      await prisma.$disconnect();
    }
  });
});
