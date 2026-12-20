import { inject } from 'vitest';
import {
  PrismaRepository,
  PrismaService,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { AnalyticsRepository } from './analytics.repository';
import { rankPostSnapshotContributions } from '@postmill-ai/nestjs-libraries/analytics/analytics-aggregation';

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

describe('AnalyticsRepository — post snapshot sweep pagination (KAN-1631)', () => {
  const buildRepository = (prisma: ReturnType<typeof getTestPrisma>) => {
    const scoped = () => new PrismaRepository(prisma as unknown as PrismaService);
    return new AnalyticsRepository(
      scoped(),
      scoped(),
      scoped(),
      scoped(),
      scoped(),
      prisma as unknown as PrismaService
    );
  };

  it('resumes after a page-boundary post that was soft-deleted between pages', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = buildRepository(prisma);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `kan-1631-org-${suffix}`;
    const integrationId = `kan-1631-int-${suffix}`;
    const postIds = ['p1', 'p2', 'p3', 'p4'].map((n) => `kan-1631-${n}-${suffix}`);
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);

    try {
      await prisma.organization.create({
        data: { id: organizationId, name: 'KAN-1631 analytics org' },
      });
      await prisma.integration.create({
        data: {
          id: integrationId,
          internalId: integrationId,
          organizationId,
          name: 'KAN-1631 channel',
          providerIdentifier: 'x',
          type: 'social',
          token: 'token',
        },
      });
      await prisma.post.createMany({
        data: postIds.map((id) => ({
          id,
          organizationId,
          integrationId,
          group: id,
          content: 'snapshot sweep post',
          releaseId: `release-${id}`,
          publishDate: since,
        })),
      });

      // Page one, as the durable sweep collects it.
      const firstPage = await repository.findPostsForSnapshots(
        organizationId,
        since,
        2
      );
      expect(firstPage.map((post) => post.id)).toEqual(postIds.slice(0, 2));

      // The page-boundary post is soft-deleted before the sweep requests page
      // two. The cursor row no longer matches `deletedAt: null`, so page two
      // must keyset past its id instead of trusting cursor row lookup + skip.
      await prisma.post.update({
        where: { id: postIds[1] },
        data: { deletedAt: new Date() },
      });

      const secondPage = await repository.findPostsForSnapshots(
        organizationId,
        since,
        2,
        postIds[1]
      );

      expect(secondPage.map((post) => post.id)).toEqual(postIds.slice(2));
    } finally {
      await prisma.organization
        .delete({ where: { id: organizationId } })
        .catch(() => undefined);
      await prisma.$disconnect();
    }
  });
});

describe('AnalyticsRepository — bounded metric drill-down top posts (KAN-2757)', () => {
  const buildRepository = (prisma: ReturnType<typeof getTestPrisma>) => {
    const scoped = () => new PrismaRepository(prisma as unknown as PrismaService);
    return new AnalyticsRepository(
      scoped(),
      scoped(),
      scoped(),
      scoped(),
      scoped(),
      prisma as unknown as PrismaService
    );
  };

  it('matches the in-window contribution ranking on a fixture and returns only winners with content', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = buildRepository(prisma);
    const suffix = `${Date.now()}${Math.random().toString(36).slice(2, 8)}`;
    const organizationId = `kan2757org${suffix}`;
    const integrationId = `kan2757int${suffix}`;
    const otherIntegrationId = `kan2757otherint${suffix}`;
    const campaignId = `kan2757camp${suffix}`;
    const otherCampaignId = `kan2757othercamp${suffix}`;
    const from = new Date('2026-01-05T00:00:00.000Z');
    const to = new Date('2026-01-10T00:00:00.000Z');
    const before = new Date('2026-01-04T00:00:00.000Z');
    const day1 = new Date('2026-01-05T00:00:00.000Z');
    const day2 = new Date('2026-01-06T00:00:00.000Z');
    const id = (name: string) => `kan2757${name}${suffix}`;
    const pOld = id('pold');
    const pNew = id('pnew');
    const pMid = id('pmid');
    const pDeleted = id('pdeleted');
    const pOtherCampaign = id('pothercampaign');
    const pOtherChannel = id('potherchannel');
    const pTieA = id('ptiea');
    const pTieB = id('ptieb');
    const extras = Array.from({ length: 8 }, (_, i) => id(`pextra${i + 1}`));

    try {
      await prisma.organization.create({
        data: { id: organizationId, name: 'KAN-2757 analytics org' },
      });
      await prisma.integration.createMany({
        data: [
          {
            id: integrationId,
            internalId: integrationId,
            organizationId,
            name: 'KAN-2757 channel',
            providerIdentifier: 'x',
            type: 'social',
            token: 'token',
          },
          {
            id: otherIntegrationId,
            internalId: otherIntegrationId,
            organizationId,
            name: 'KAN-2757 other channel',
            providerIdentifier: 'x',
            type: 'social',
            token: 'token',
          },
        ],
      });
      await prisma.campaign.createMany({
        data: [
          { id: campaignId, organizationId, name: 'KAN-2757 campaign' },
          { id: otherCampaignId, organizationId, name: 'KAN-2757 other campaign' },
        ],
      });

      const posts = [
        { id: pOld, content: 'old lifetime high, tiny growth', campaignId, integrationId: integrationId },
        { id: pNew, content: 'new post, biggest growth', campaignId, integrationId: integrationId },
        { id: pMid, content: 'mid post', campaignId, integrationId: integrationId },
        { id: pDeleted, content: 'NON-WINNER deleted post', campaignId, integrationId: integrationId, deletedAt: new Date() },
        { id: pOtherCampaign, content: 'other campaign post', campaignId: otherCampaignId, integrationId: integrationId },
        { id: pOtherChannel, content: 'other channel post', campaignId, integrationId: otherIntegrationId },
        { id: pTieA, content: 'NON-WINNER tie a', campaignId, integrationId: integrationId },
        { id: pTieB, content: 'NON-WINNER tie b', campaignId, integrationId: integrationId },
        ...extras.map((postId, index) => ({
          id: postId,
          content: index === 0 ? 'NON-WINNER extra 1' : `winner extra ${index + 1}`,
          campaignId,
          integrationId: integrationId,
        })),
      ];
      await prisma.post.createMany({
        data: posts.map((post) => ({
          id: post.id,
          organizationId,
          integrationId: post.integrationId,
          campaignId: post.campaignId,
          group: post.id,
          content: post.content,
          publishDate: day1,
          deletedAt: post.deletedAt ?? null,
        })),
      });

      const snapshots: {
        organizationId: string;
        postId: string;
        integrationId: string;
        metric: string;
        value: number;
        date: Date;
      }[] = [];
      const addSnap = (
        postId: string,
        integration: string,
        metric: string,
        value: number,
        date: Date
      ) =>
        snapshots.push({
          organizationId,
          postId,
          integrationId: integration,
          metric,
          value,
          date,
        });

      // Count metric (impressions): lifetime levels, ranked by in-window growth.
      addSnap(pOld, integrationId, 'impressions', 1000, before);
      addSnap(pOld, integrationId, 'impressions', 1001, day1);
      addSnap(pOld, integrationId, 'impressions', 1002, day2);
      addSnap(pNew, integrationId, 'impressions', 0, day1);
      addSnap(pNew, integrationId, 'impressions', 500, day2);
      addSnap(pMid, integrationId, 'impressions', 100, before);
      addSnap(pMid, integrationId, 'impressions', 300, day2);
      addSnap(pDeleted, integrationId, 'impressions', 0, before);
      addSnap(pDeleted, integrationId, 'impressions', 9999, day2);
      addSnap(pOtherCampaign, integrationId, 'impressions', 0, before);
      addSnap(pOtherCampaign, integrationId, 'impressions', 8888, day2);
      addSnap(pOtherChannel, otherIntegrationId, 'impressions', 0, before);
      addSnap(pOtherChannel, otherIntegrationId, 'impressions', 7777, day2);
      addSnap(pTieA, integrationId, 'impressions', 10, before);
      addSnap(pTieA, integrationId, 'impressions', 10, day2);
      addSnap(pTieB, integrationId, 'impressions', 20, before);
      addSnap(pTieB, integrationId, 'impressions', 20, day2);
      extras.forEach((postId, index) => {
        addSnap(postId, integrationId, 'impressions', 0, before);
        addSnap(postId, integrationId, 'impressions', index + 1, day2);
      });

      // Percent metric: rank by latest level, never by a meaningless delta.
      addSnap(pOld, integrationId, 'pin_click_rate', 0.9, before);
      addSnap(pOld, integrationId, 'pin_click_rate', 0.95, day2);
      addSnap(pNew, integrationId, 'pin_click_rate', 0.2, before);
      addSnap(pNew, integrationId, 'pin_click_rate', 0.4, day2);

      await prisma.postAnalyticsSnapshot.createMany({ data: snapshots });

      const rawRows = await prisma.postAnalyticsSnapshot.findMany({
        where: {
          organizationId,
          integrationId: { in: [integrationId] },
          metric: 'impressions',
          date: { gte: from, lte: to },
          post: { campaignId: { in: [campaignId] }, deletedAt: null },
        },
      });
      const baselineRows =
        await repository.getLatestPostSnapshotsBeforeByCampaigns(
          organizationId,
          [campaignId],
          from,
          [integrationId]
        );
      const baselines = new Map(
        baselineRows
          .filter((row) => row.metric === 'impressions')
          .map((row) => [row.postId, row.value])
      );
      const expected = rankPostSnapshotContributions(
        rawRows,
        baselines,
        'impressions'
      ).slice(0, 10);

      const result = await repository.getMetricDetailTopPosts(
        organizationId,
        [integrationId],
        'impressions',
        from,
        to,
        [campaignId]
      );
      const actual = rankPostSnapshotContributions(
        result,
        baselines,
        'impressions'
      );

      expect(result).toHaveLength(10);
      expect(actual.map((r) => [r.postId, r.value])).toEqual(
        expected.map((r) => [r.postId, r.value])
      );
      expect(actual[0]).toMatchObject({ postId: pNew, value: 500 });
      // p-old has the highest raw lifetime level (1002) but ranks by its
      // 2-like in-window growth, not its raw value.
      expect(
        actual.find((r) => r.postId === pOld)?.value
      ).toBe(2);
      expect(result.map((r) => r.postId)).not.toContain(pDeleted);
      expect(result.map((r) => r.postId)).not.toContain(pOtherCampaign);
      expect(result.map((r) => r.postId)).not.toContain(pOtherChannel);
      expect(JSON.stringify(result)).not.toContain('NON-WINNER');
      expect(
        result.find((r) => r.postId === pNew)?.post.content
      ).toBe('new post, biggest growth');

      // Unscoped + channel variant include the other campaign's huge post.
      const channelResult = await repository.getChannelPostSnapshots(
        organizationId,
        integrationId,
        'impressions',
        from,
        to
      );
      const channelRawRows = await prisma.postAnalyticsSnapshot.findMany({
        where: {
          organizationId,
          integrationId,
          metric: 'impressions',
          date: { gte: from, lte: to },
          post: { deletedAt: null },
        },
      });
      const channelBaselineRows =
        await repository.getLatestPostSnapshotsBeforeByIntegrations(
          organizationId,
          [integrationId],
          'impressions',
          from
        );
      const channelBaselines = new Map(
        channelBaselineRows.map((row) => [row.postId, row.value])
      );
      const expectedChannel = rankPostSnapshotContributions(
        channelRawRows,
        channelBaselines,
        'impressions'
      ).slice(0, 10);
      const actualChannel = rankPostSnapshotContributions(
        channelResult,
        channelBaselines,
        'impressions'
      );
      expect(channelResult).toHaveLength(10);
      expect(actualChannel.map((r) => [r.postId, r.value])).toEqual(
        expectedChannel.map((r) => [r.postId, r.value])
      );
      expect(actualChannel[0]).toMatchObject({
        postId: pOtherCampaign,
        value: 8888,
      });
      expect(channelResult.map((r) => r.postId)).not.toContain(pDeleted);
      expect(channelResult.map((r) => r.postId)).not.toContain(pOtherChannel);
      expect(JSON.stringify(channelResult)).not.toContain('NON-WINNER');

      // Unscoped metric drill-down (no campaign filter) matches the channel
      // path's candidate set too.
      const unscopedResult = await repository.getMetricDetailTopPosts(
        organizationId,
        [integrationId],
        'impressions',
        from,
        to
      );
      expect(unscopedResult).toHaveLength(10);
      expect(unscopedResult[0]).toMatchObject({
        postId: pOtherCampaign,
        value: 8888,
      });
      expect(unscopedResult.map((r) => r.postId)).not.toContain(pDeleted);
      expect(unscopedResult.map((r) => r.postId)).not.toContain(pOtherChannel);

      // Percent metric ranks by latest level (p-old 0.95 > p-new 0.40), even
      // though p-new's pre-window delta is larger.
      const percentResult = await repository.getMetricDetailTopPosts(
        organizationId,
        [integrationId],
        'pin_click_rate',
        from,
        to,
        [campaignId]
      );
      expect(percentResult.map((r) => [r.postId, r.value])).toEqual([
        [pOld, 0.95],
        [pNew, 0.4],
      ]);
    } finally {
      await prisma.organization
        .delete({ where: { id: organizationId } })
        .catch(() => undefined);
      await prisma.$disconnect();
    }
  });
});
