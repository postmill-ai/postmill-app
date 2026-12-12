import { inject } from 'vitest';
import {
  PrismaRepository,
  PrismaService,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { QuotaExceededException } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/quota.exception';
import { AiSettingsRepository } from './ai-settings.repository';

function buildRepository(prisma: ReturnType<typeof getTestPrisma>) {
  const repo = <T extends keyof PrismaService>(model: T) =>
    new PrismaRepository<T>(prisma as unknown as PrismaService);
  return new AiSettingsRepository(
    repo('aISystemSettings'),
    repo('aISpendLog'),
    repo('aISettingsAudit'),
    repo('aIBrandProfile'),
    repo('aIPromptTemplate'),
    repo('aIMediaJob'),
    repo('aIPromptLibraryItem'),
    repo('aIContentIndex'),
    repo('aIOrgProviderConfig'),
    repo('organization'),
    new PrismaTransaction(prisma as unknown as PrismaService)
  );
}

describe('AiSettingsRepository video-export admission (integration)', () => {
  it('reserves at most one of two concurrent exports into the last slot', async () => {
    process.env.PAYPAL_CLIENT_ID = 'test-client';
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = buildRepository(prisma);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `video-concurrency-org-${suffix}`;

    const job = (provider: string) => ({
      organizationId,
      provider,
      operation: 'video',
      status: 'pending',
      creditType: 'video_export',
    });

    try {
      await prisma.organization.create({
        data: {
          id: organizationId,
          name: 'Video concurrency org',
          subscription: {
            create: {
              subscriptionTier: 'STARTER',
              totalChannels: 3,
              limitOverrides: { video_exports: 1 },
            },
          },
        },
      });

      const attempts = await Promise.allSettled([
        repository.createMediaJobWithinVideoExportLimit(job('chromium-ffmpeg')),
        repository.createMediaJobWithinVideoExportLimit(job('chromium-ffmpeg')),
      ]);

      expect(attempts.filter((attempt) => attempt.status === 'fulfilled')).toHaveLength(1);
      const rejected = attempts.find(
        (attempt) => attempt.status === 'rejected'
      ) as PromiseRejectedResult;
      expect(rejected.reason).toBeInstanceOf(QuotaExceededException);
      expect(rejected.reason.getStatus()).toBe(402);

      // The pending row is the reservation — the loser must not create a second.
      expect(
        await prisma.aIMediaJob.count({
          where: { organizationId, creditType: 'video_export' },
        })
      ).toBe(1);
    } finally {
      delete process.env.PAYPAL_CLIENT_ID;
      await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
      await prisma.$disconnect();
    }
  });

  it('counts already-recorded credits against the cap', async () => {
    process.env.PAYPAL_CLIENT_ID = 'test-client';
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = buildRepository(prisma);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `video-credits-org-${suffix}`;

    try {
      await prisma.organization.create({
        data: {
          id: organizationId,
          name: 'Video credits org',
          subscription: {
            create: {
              subscriptionTier: 'STARTER',
              totalChannels: 3,
              limitOverrides: { video_exports: 1 },
            },
          },
        },
      });
      await prisma.credits.create({
        data: { organizationId, credits: 1, type: 'video_export' },
      });

      await expect(
        repository.createMediaJobWithinVideoExportLimit({
          organizationId,
          provider: 'chromium-ffmpeg',
          operation: 'video',
          status: 'pending',
          creditType: 'video_export',
        })
      ).rejects.toBeInstanceOf(QuotaExceededException);
      expect(
        await prisma.aIMediaJob.count({ where: { organizationId } })
      ).toBe(0);
    } finally {
      delete process.env.PAYPAL_CLIENT_ID;
      await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined);
      await prisma.$disconnect();
    }
  });
});
