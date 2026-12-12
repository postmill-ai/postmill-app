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

describe('AnalyticsRepository post rollup boundary (KAN-1137)', () => {
  const makeRepository = (db: PrismaService) =>
    new AnalyticsRepository(
      new PrismaRepository<'analyticsSnapshot'>(db),
      new PrismaRepository<'postAnalyticsSnapshot'>(db),
      new PrismaRepository<'integration'>(db),
      new PrismaRepository<'post'>(db),
      new PrismaRepository<'analyticsAnomaly'>(db),
      db
    );

  const seed = async (
    prisma: ReturnType<typeof getTestPrisma>,
    organizationId: string,
    integrationId: string,
    postId: string
  ) => {
    await prisma.organization.create({
      data: { id: organizationId, name: 'Post rollup boundary test org' },
    });
    await prisma.integration.create({
      data: {
        id: integrationId,
        internalId: integrationId,
        organizationId,
        name: 'Post rollup boundary test channel',
        providerIdentifier: 'x',
        type: 'social',
        token: 'test-token',
      },
    });
    await prisma.post.create({
      data: {
        id: postId,
        organizationId,
        integrationId,
        group: postId,
        content: 'Post rollup boundary test post',
      },
    });
  };

  it('keeps the week-start row but replaces it with the weekly level instead of dropping the replacement', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const db = prisma as unknown as PrismaService;
    const repository = makeRepository(db);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `post-rollup-boundary-org-${suffix}`;
    const integrationId = `post-rollup-boundary-int-${suffix}`;
    const postId = `post-rollup-boundary-post-${suffix}`;
    // ISO week Mon 2026-11-30 .. Sun 2026-12-06. The floor is Wednesday, so
    // Monday/Tuesday are below the bounded window while Wed-Fri are selected.
    const monday = new Date('2026-11-30T00:00:00.000Z');
    const floor = new Date('2026-12-02T00:00:00.000Z');
    const cutoff = new Date('2026-12-05T00:00:00.000Z');

    try {
      await seed(prisma, organizationId, integrationId, postId);
      await prisma.postAnalyticsSnapshot.createMany({
        data: [
          { organizationId, postId, integrationId, metric: 'likes', value: 10, date: monday },
          { organizationId, postId, integrationId, metric: 'likes', value: 20, date: new Date('2026-12-01T00:00:00.000Z') },
          { organizationId, postId, integrationId, metric: 'likes', value: 30, date: new Date('2026-12-02T00:00:00.000Z') },
          { organizationId, postId, integrationId, metric: 'likes', value: 40, date: new Date('2026-12-03T00:00:00.000Z') },
          { organizationId, postId, integrationId, metric: 'likes', value: 50, date: new Date('2026-12-04T00:00:00.000Z') },
        ],
      });

      // The bounded sweep selects Wed-Fri and emits Monday = Friday's level (50).
      // Monday's own daily row is below the floor and collides on the
      // (postId, metric, date) unique key.
      await repository.replaceRolledUpPostSnapshots(organizationId, floor, cutoff, [
        {
          organizationId,
          postId,
          integrationId,
          metric: 'likes',
          value: 50,
          date: monday,
        },
      ]);

      const remaining = await prisma.postAnalyticsSnapshot.findMany({
        where: { organizationId, postId, metric: 'likes' },
        orderBy: { date: 'asc' },
      });
      expect(remaining).toHaveLength(1);
      expect(remaining[0].date.toISOString().slice(0, 10)).toBe('2026-11-30');
      // The weekly level must be durably represented, not the stale pre-floor
      // Monday level that `skipDuplicates` would otherwise leave behind.
      expect(remaining[0].value).toBe(50);
    } finally {
      await prisma.organization
        .delete({ where: { id: organizationId } })
        .catch(() => undefined);
      await prisma.$disconnect();
    }
  });

  it('leaves earlier backlog and unrelated below-floor posts untouched', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const db = prisma as unknown as PrismaService;
    const repository = makeRepository(db);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `post-rollup-backlog-org-${suffix}`;
    const integrationId = `post-rollup-backlog-int-${suffix}`;
    const postId = `post-rollup-backlog-post-${suffix}`;
    const unrelatedPostId = `post-rollup-backlog-other-${suffix}`;
    const previousMonday = new Date('2026-11-23T00:00:00.000Z');
    const monday = new Date('2026-11-30T00:00:00.000Z');
    const floor = new Date('2026-12-02T00:00:00.000Z');
    const cutoff = new Date('2026-12-05T00:00:00.000Z');

    try {
      await seed(prisma, organizationId, integrationId, postId);
      await prisma.post.create({
        data: {
          id: unrelatedPostId,
          organizationId,
          integrationId,
          group: unrelatedPostId,
          content: 'Unrelated below-floor post',
        },
      });
      await prisma.postAnalyticsSnapshot.createMany({
        data: [
          // Backlog week entirely below the floor: never selected by the sweep.
          { organizationId, postId, integrationId, metric: 'likes', value: 5, date: previousMonday },
          { organizationId, postId, integrationId, metric: 'likes', value: 10, date: monday },
          { organizationId, postId, integrationId, metric: 'likes', value: 30, date: new Date('2026-12-02T00:00:00.000Z') },
          { organizationId, postId, integrationId, metric: 'likes', value: 50, date: new Date('2026-12-04T00:00:00.000Z') },
          // Different post, only a below-floor row: it has no weekly row to
          // replace it, so the rollup must not delete it.
          { organizationId, postId: unrelatedPostId, integrationId, metric: 'likes', value: 7, date: monday },
        ],
      });

      await repository.replaceRolledUpPostSnapshots(organizationId, floor, cutoff, [
        {
          organizationId,
          postId,
          integrationId,
          metric: 'likes',
          value: 50,
          date: monday,
        },
      ]);

      const backlog = await prisma.postAnalyticsSnapshot.findMany({
        where: { organizationId, postId, metric: 'likes' },
        orderBy: { date: 'asc' },
      });
      expect(backlog.map((r) => [r.date.toISOString().slice(0, 10), r.value])).toEqual([
        ['2026-11-23', 5],
        ['2026-11-30', 50],
      ]);

      const unrelated = await prisma.postAnalyticsSnapshot.findMany({
        where: { organizationId, postId: unrelatedPostId },
      });
      expect(unrelated).toHaveLength(1);
      expect(unrelated[0].value).toBe(7);
    } finally {
      await prisma.organization
        .delete({ where: { id: organizationId } })
        .catch(() => undefined);
      await prisma.$disconnect();
    }
  });
});
