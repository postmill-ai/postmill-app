import { inject } from 'vitest';
import { HttpException } from '@nestjs/common';
import {
  PrismaRepository,
  PrismaService,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { FileRepository } from './file.repository';
import { FileService } from './file.service';
import { StorageService } from '../storage/storage.service';
import { StorageRepository } from '../storage/storage.repository';
import { SubscriptionRepository } from '../subscriptions/subscription.repository';

// Regression test for KAN-1003: `assertWithinQuota` read committed usage and
// the File row was inserted afterwards, so two concurrent uploads could both
// pass the check and take the org over its cap. The saves must be serialised by
// the per-org advisory lock, with the authoritative check re-reading usage
// inside that lock.
describe('Storage quota — concurrent saves (integration)', () => {
  it('lets exactly one of two over-cap saves through and rejects the other with 402', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const asService = prisma as unknown as PrismaService;

    const fileRepository = new FileRepository(
      new PrismaRepository<'file'>(asService),
      new PrismaRepository<'fileFolder' | 'design'>(asService),
      new PrismaTransaction(asService)
    );
    const storageRepository = new StorageRepository(
      new PrismaRepository<'storageProviderConfig'>(asService),
      new PrismaRepository<'fileFolder'>(asService),
      new PrismaRepository<'file'>(asService),
      new PrismaRepository<'organization'>(asService)
    );
    const subscriptionRepository = new SubscriptionRepository(
      new PrismaRepository<'subscription'>(asService),
      new PrismaRepository<'organization'>(asService),
      new PrismaRepository<'user'>(asService),
      new PrismaRepository<'credits'>(asService),
      new PrismaRepository<'usedCodes'>(asService),
      asService
    );
    const storageService = new StorageService(
      storageRepository,
      {} as never,
      {} as never,
      {} as never,
      subscriptionRepository,
      fileRepository
    );
    const fileService = new FileService(fileRepository, storageService);

    const previousStripeKey = process.env.STRIPE_PUBLISHABLE_KEY;
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
    const org = await prisma.organization.create({
      data: { name: 'quota-race-int' },
    });
    // No subscription row → STARTER (1 GB cap). Each save is smaller than the
    // remaining quota; together they exceed it.
    const each = 600 * 1024 * 1024;

    const save = (name: string) =>
      fileService.saveFile(
        org.id,
        name,
        `https://cdn.example.com/${name}`,
        name,
        undefined,
        each
      );

    try {
      const results = await Promise.allSettled([
        save('concurrent-a.png'),
        save('concurrent-b.png'),
      ]);
      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter(
        (r): r is PromiseRejectedResult => r.status === 'rejected'
      );

      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0].reason).toBeInstanceOf(HttpException);
      expect((rejected[0].reason as HttpException).getStatus()).toBe(402);
      expect((rejected[0].reason as HttpException).message).toBe(
        'Hosted storage limit reached. Buy a storage add-on or upgrade your plan.'
      );

      // The cap was not overshot: exactly one row and one request's bytes.
      expect(await fileRepository.getStorageBytes(org.id)).toBe(each);
      expect(
        await prisma.file.count({ where: { organizationId: org.id } })
      ).toBe(1);
    } finally {
      await prisma.organization.deleteMany({ where: { id: org.id } });
      await prisma.$disconnect();
      if (previousStripeKey === undefined) {
        delete process.env.STRIPE_PUBLISHABLE_KEY;
      } else {
        process.env.STRIPE_PUBLISHABLE_KEY = previousStripeKey;
      }
    }
  });
});
