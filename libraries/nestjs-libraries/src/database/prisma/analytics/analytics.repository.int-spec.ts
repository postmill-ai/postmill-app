import { inject } from 'vitest';
import {
  PrismaRepository,
  PrismaService,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { AnalyticsRepository } from './analytics.repository';

describe('AnalyticsRepository synchronization times (integration)', () => {
  it('does not replace a recent sync time when an old weekly row is recreated', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const db = prisma as unknown as PrismaService;
    const repository = new AnalyticsRepository(
      new PrismaRepository<'analyticsSnapshot'>(db),
      new PrismaRepository<'postAnalyticsSnapshot'>(db),
      new PrismaRepository<'integration'>(db),
      new PrismaRepository<'post'>(db),
      new PrismaRepository<'analyticsAnomaly'>(db),
      db
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `analytics-sync-org-${suffix}`;
    const integrationId = `analytics-sync-integration-${suffix}`;
    const recentDate = new Date('2026-12-06T00:00:00.000Z');
    const recentSync = new Date('2026-12-07T10:00:00.000Z');

    try {
      await prisma.organization.create({
        data: { id: organizationId, name: 'Analytics sync test org' },
      });
      await prisma.integration.create({
        data: {
          id: integrationId,
          internalId: integrationId,
          organizationId,
          name: 'Analytics sync test channel',
          providerIdentifier: 'x',
          type: 'social',
          token: 'test-token',
        },
      });
      await prisma.analyticsSnapshot.createMany({
        data: [
          {
            organizationId,
            integrationId,
            metric: 'likes',
            value: 10,
            date: recentDate,
            createdAt: recentSync,
          },
          {
            organizationId,
            integrationId,
            metric: 'likes',
            value: 5,
            date: new Date('2024-01-03T00:00:00.000Z'),
            createdAt: new Date('2024-01-03T02:00:00.000Z'),
          },
        ],
      });

      const oldRow = await prisma.analyticsSnapshot.findFirstOrThrow({
        where: {
          integrationId,
          date: new Date('2024-01-03T00:00:00.000Z'),
        },
      });

      await repository.replaceRolledUpSnapshots(
        organizationId,
        new Date('2024-02-01T00:00:00.000Z'),
        [
          {
            organizationId,
            integrationId,
            metric: 'likes',
            value: 5,
            date: new Date('2024-01-01T00:00:00.000Z'),
          },
        ]
      );

      const weekly = await prisma.analyticsSnapshot.findFirstOrThrow({
        where: {
          integrationId,
          date: new Date('2024-01-01T00:00:00.000Z'),
        },
      });
      expect(weekly.createdAt.getTime()).toBeGreaterThan(oldRow.createdAt.getTime());
      await expect(
        repository.getLastSyncedDates(
          organizationId,
          [integrationId],
          new Date('2026-12-01T00:00:00.000Z')
        )
      ).resolves.toEqual([{ integrationId, createdAt: recentSync }]);
    } finally {
      await prisma.organization
        .delete({ where: { id: organizationId } })
        .catch(() => undefined);
      await prisma.$disconnect();
    }
  });
});

describe('AnalyticsRepository anomaly ledger (integration)', () => {
  it('returns only inserted rows and keys cooldown by delivery time', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const db = prisma as unknown as PrismaService;
    const repository = new AnalyticsRepository(
      new PrismaRepository<'analyticsSnapshot'>(db),
      new PrismaRepository<'postAnalyticsSnapshot'>(db),
      new PrismaRepository<'integration'>(db),
      new PrismaRepository<'post'>(db),
      new PrismaRepository<'analyticsAnomaly'>(db),
      db
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `anomaly-ledger-org-${suffix}`;
    const integrationId = `anomaly-ledger-integration-${suffix}`;
    const deliveredAt = new Date('2026-12-10T02:00:00.000Z');
    // Metric date deliberately far in the past: cooldown must still find the
    // row because delivery happened on `deliveredAt`, not on this date.
    const metricDate = new Date('2020-01-01T00:00:00.000Z');
    const row = {
      organizationId,
      integrationId,
      metric: 'likes',
      date: metricDate,
      value: 900,
      baseline: 100,
      deviation: 8,
      direction: 'spike',
      notifiedAt: deliveredAt,
    };

    try {
      await prisma.organization.create({
        data: { id: organizationId, name: 'Anomaly ledger test org' },
      });
      await prisma.integration.create({
        data: {
          id: integrationId,
          internalId: integrationId,
          organizationId,
          name: 'Anomaly ledger test channel',
          providerIdentifier: 'x',
          type: 'social',
          token: 'test-token',
        },
      });

      const first = await repository.createAnomaliesAndStampRules(
        [row],
        organizationId,
        [],
        deliveredAt
      );
      expect(first.created).toEqual([
        {
          integrationId,
          metric: 'likes',
          date: metricDate,
          direction: 'spike',
        },
      ]);

      // Same @@unique([integrationId, metric, date]) key: skipDuplicates must
      // report zero created rows so the caller dispatches no side effects.
      const duplicate = await repository.createAnomaliesAndStampRules(
        [{ ...row, direction: 'drop' }],
        organizationId,
        [],
        new Date('2026-12-10T03:00:00.000Z')
      );
      expect(duplicate.created).toEqual([]);

      const recent = await repository.getRecentAnomaly(
        organizationId,
        integrationId,
        'likes',
        'spike',
        new Date('2026-12-09T00:00:00.000Z')
      );
      expect(recent?.id).toBeDefined();
      expect(recent?.date).toEqual(metricDate);

      const outsideCooldown = await repository.getRecentAnomaly(
        organizationId,
        integrationId,
        'likes',
        'spike',
        new Date('2026-12-11T00:00:00.000Z')
      );
      expect(outsideCooldown).toBeNull();
    } finally {
      await prisma.organization
        .delete({ where: { id: organizationId } })
        .catch(() => undefined);
      await prisma.$disconnect();
    }
  });
});
