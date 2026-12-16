import { inject } from 'vitest';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import {
  PrismaRepository,
  PrismaService,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { NotificationPreferenceService } from './notification-preference.service';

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
});
