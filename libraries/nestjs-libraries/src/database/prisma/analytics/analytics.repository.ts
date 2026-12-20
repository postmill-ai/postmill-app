import { PrismaRepository, PrismaService } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { Injectable } from '@nestjs/common';
import { PARENT_COMMENT_ANALYTICS_PROVIDER_IDS } from '@postmill-ai/provider-kernel';
import { Prisma } from '@prisma/client';
import { METRIC_REGISTRY } from '@postmill-ai/nestjs-libraries/integrations/social/analytics.metrics';

@Injectable()
export class AnalyticsRepository {
  constructor(
    private _analyticsSnapshot: PrismaRepository<'analyticsSnapshot'>,
    private _postAnalyticsSnapshot: PrismaRepository<'postAnalyticsSnapshot'>,
    private _integration: PrismaRepository<'integration'>,
    private _post: PrismaRepository<'post'>,
    private _analyticsAnomaly: PrismaRepository<'analyticsAnomaly'>,
    private _prisma: PrismaService,
  ) {}

  getSnapshots(
    orgId: string,
    integrationIds: string[],
    from: Date,
    to: Date,
  ) {
    return this._analyticsSnapshot.model.analyticsSnapshot.findMany({
      where: {
        organizationId: orgId,
        integrationId: { in: integrationIds },
        date: { gte: from, lte: to },
      },
      orderBy: { date: 'asc' },
    });
  }

  getSnapshotsByMetric(
    orgId: string,
    integrationIds: string[],
    metric: string,
    from: Date,
    to: Date,
  ) {
    if (integrationIds.length === 0) return Promise.resolve([]);
    return this._analyticsSnapshot.model.analyticsSnapshot.findMany({
      where: {
        organizationId: orgId,
        integrationId: { in: integrationIds },
        metric,
        date: { gte: from, lte: to },
      },
      orderBy: { date: 'asc' },
    });
  }

  async getLatestSnapshotsBeforeByMetric(
    orgId: string,
    integrationIds: string[],
    metric: string,
    before: Date,
  ): Promise<{ integrationId: string; value: number }[]> {
    if (integrationIds.length === 0) return [];
    return this._prisma.$queryRaw<
      Array<{ integrationId: string; value: number }>
    >`
      SELECT DISTINCT ON ("integrationId")
        "integrationId", "value"
      FROM "AnalyticsSnapshot"
      WHERE
        "organizationId" = ${orgId}
        AND "integrationId" IN (${Prisma.join(integrationIds)})
        AND "metric" = ${metric}
        AND "date" < ${before}
      ORDER BY "integrationId", "date" DESC
    `;
  }

  async getLatestFollowerBaselines(
    orgId: string,
    integrationIds: string[],
    before: Date,
  ): Promise<{ integrationId: string; value: number }[]> {
    if (integrationIds.length === 0) return [];
    return this._prisma.$queryRaw<{ integrationId: string; value: number }[]>`
      SELECT DISTINCT ON ("integrationId") "integrationId", "value"
      FROM "AnalyticsSnapshot"
      WHERE "organizationId" = ${orgId}
        AND "integrationId" IN (${Prisma.join(integrationIds)})
        AND "metric" = 'followers'
        AND "date" < ${before}
      ORDER BY "integrationId", "date" DESC
    `;
  }

  getPublishedPostActivity(
    orgId: string,
    integrationIds: string[],
    from: Date,
    to: Date,
    campaignIds: string[] = [],
  ) {
    const campaignScoped = campaignIds.length > 0;
    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        publishDate: { gte: from, lte: to },
        deletedAt: null,
        state: 'PUBLISHED',
        ...(campaignScoped
          ? {
              campaignId: { in: campaignIds },
              ...(integrationIds.length > 0 ? { integrationId: { in: integrationIds } } : {}),
            }
          : { integrationId: { in: integrationIds } }),
      },
      select: { integrationId: true, publishDate: true },
      orderBy: { publishDate: 'asc' },
    });
  }
  getPostSnapshots(
    orgId: string,
    integrationIds: string[],
    from: Date,
    to: Date,
  ) {
    return this._postAnalyticsSnapshot.model.postAnalyticsSnapshot.findMany({
      where: {
        organizationId: orgId,
        integrationId: { in: integrationIds },
        date: { gte: from, lte: to },
      },
      orderBy: { date: 'asc' },
    });
  }

  // Campaign-scoped post snapshots (1.1): post metrics joined through
  // Post.campaignId (posts are single-campaign). Rows are a superset of
  // SnapshotLike (integrationId/metric/value/date), so they feed the same
  // aggregation/day-map machinery the channel path uses. Channel-level
  // AnalyticsSnapshot metrics are intentionally NOT included — they are not
  // attributable to a campaign.
  getPostSnapshotsByCampaigns(
    orgId: string,
    campaignIds: string[],
    from: Date,
    to: Date,
    integrationIds?: string[],
  ) {
    return this._postAnalyticsSnapshot.model.postAnalyticsSnapshot.findMany({
      where: {
        organizationId: orgId,
        date: { gte: from, lte: to },
        ...(integrationIds ? { integrationId: { in: integrationIds } } : {}),
        post: { campaignId: { in: campaignIds }, deletedAt: null },
      },
      orderBy: { date: 'asc' },
    });
  }

  // R1.3: latest post-snapshot LEVEL strictly before `before`, one row per
  // (postId, metric), for the same campaign/integration scoping as
  // getPostSnapshotsByCampaigns. This is the per-post baseline the level-
  // differencing aggregation subtracts so an in-window total is a true window
  // delta, not the cumulative running total. Missing (post, metric) ⇒ baseline 0.
  async getLatestPostSnapshotsBeforeByCampaigns(
    orgId: string,
    campaignIds: string[],
    before: Date,
    integrationIds?: string[],
  ): Promise<{ postId: string; metric: string; value: number }[]> {
    // Raw DISTINCT ON, not Prisma `distinct`: without the nativeDistinct
    // preview feature Prisma dedups findMany results IN THE CLIENT, shipping
    // every pre-window row (unbounded — rollup keeps post rows forever) from
    // the DB on each campaign-scoped request. DISTINCT ON pushes the
    // latest-per-(post, metric) selection into Postgres.
    if (campaignIds.length === 0) return [];
    if (integrationIds && integrationIds.length === 0) return [];
    return this._prisma.$queryRaw<
      Array<{ postId: string; metric: string; value: number }>
    >`
      SELECT DISTINCT ON (pas."postId", pas."metric")
        pas."postId", pas."metric", pas."value"
      FROM "PostAnalyticsSnapshot" pas
      JOIN "Post" p ON p."id" = pas."postId"
      WHERE
        pas."organizationId" = ${orgId}
        AND pas."date" < ${before}
        AND p."campaignId" IN (${Prisma.join(campaignIds)})
        AND p."deletedAt" IS NULL
        ${
          integrationIds
            ? Prisma.sql`AND pas."integrationId" IN (${Prisma.join(integrationIds)})`
            : Prisma.empty
        }
      ORDER BY pas."postId", pas."metric", pas."date" DESC
    `;
  }

  private postWindowWhere(
    from: Date,
    to: Date,
    snapshotFrom: Date,
    snapshotTo: Date,
  ): Prisma.PostWhereInput {
    return {
      releaseId: { not: null },
      deletedAt: null,
      OR: [
        { publishDate: { gte: from, lte: to } },
        {
          publishDate: { lt: from },
          analyticsSnapshots: {
            some: { date: { gte: snapshotFrom, lte: snapshotTo } },
          },
        },
      ],
    };
  }

  // Channel-scoped equivalent of the campaign baseline above: latest level
  // strictly before `before`, one row per post, for ONE metric. Used by the
  // weekly digest to difference post levels into that week's contribution.
  async getLatestPostSnapshotsBeforeByIntegrations(
    orgId: string,
    integrationIds: string[],
    metric: string,
    before: Date,
  ): Promise<{ postId: string; metric: string; value: number }[]> {
    if (integrationIds.length === 0) return [];
    return this._prisma.$queryRaw<
      Array<{ postId: string; metric: string; value: number }>
    >`
      SELECT DISTINCT ON (pas."postId")
        pas."postId", pas."metric", pas."value"
      FROM "PostAnalyticsSnapshot" pas
      WHERE
        pas."organizationId" = ${orgId}
        AND pas."date" < ${before}
        AND pas."metric" = ${metric}
        AND pas."integrationId" IN (${Prisma.join(integrationIds)})
      ORDER BY pas."postId", pas."date" DESC
    `;
  }

  // Campaign-scoped post list (1.1) — mirrors findPosts but scopes by
  // Post.campaignId instead of channel. An explicit integration filter narrows
  // the intersection to the selected channels; an empty array means the caller
  // selected channels but none resolved, so no posts match.
  getPostsByCampaigns(
    orgId: string,
    campaignIds: string[],
    from: Date,
    to: Date,
    skip?: number,
    take?: number,
    snapshotFrom: Date = from,
    snapshotTo: Date = to,
    publishDateDirection: Prisma.SortOrder = 'desc',
    integrationIds?: string[],
  ) {
    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        campaignId: { in: campaignIds },
        ...(integrationIds ? { integrationId: { in: integrationIds } } : {}),
        ...this.postWindowWhere(from, to, snapshotFrom, snapshotTo),
      },
      include: { integration: true },
      orderBy: { publishDate: publishDateDirection },
      ...(skip !== undefined ? { skip } : {}),
      ...(take !== undefined ? { take } : {}),
    });
  }

  // Campaign-scoped post count (1.1) — pagination total for getPostsByCampaigns.
  countPostsByCampaigns(
    orgId: string,
    campaignIds: string[],
    from: Date,
    to: Date,
    snapshotFrom: Date = from,
    snapshotTo: Date = to,
    integrationIds?: string[],
  ) {
    return this._post.model.post.count({
      where: {
        organizationId: orgId,
        campaignId: { in: campaignIds },
        ...(integrationIds ? { integrationId: { in: integrationIds } } : {}),
        ...this.postWindowWhere(from, to, snapshotFrom, snapshotTo),
      },
    });
  }

  getIntegrations(orgId: string, integrationIds: string[]) {
    return this._integration.model.integration.findMany({
      where: {
        organizationId: orgId,
        ...(integrationIds.length > 0 ? { id: { in: integrationIds } } : {}),
        deletedAt: null,
        disabled: false,
      },
    });
  }

  // Coverage is measured as distinct (integrationId, date) pairs so that one
  // metric on one channel no longer masks entirely-missing channels (0.6).
  checkCoverage(orgId: string, integrationIds: string[], from: Date, to: Date) {
    return this._analyticsSnapshot.model.analyticsSnapshot.findMany({
      where: {
        organizationId: orgId,
        integrationId: { in: integrationIds },
        date: { gte: from, lte: to },
      },
      select: { integrationId: true, date: true },
      distinct: ['integrationId', 'date'],
    });
  }

  // Most recent snapshot date per integration (6.6 data-health). groupBy _max so
  // one query covers every channel; integrations with no snapshot are absent.
  async getLastSnapshotDates(
    orgId: string,
    integrationIds: string[],
  ): Promise<{ integrationId: string; date: Date | null }[]> {
    if (integrationIds.length === 0) return [];
    const rows = await this._analyticsSnapshot.model.analyticsSnapshot.groupBy({
      by: ['integrationId'],
      where: {
        organizationId: orgId,
        integrationId: { in: integrationIds },
      },
      _max: { date: true },
    });
    return rows.map((r) => ({ integrationId: r.integrationId, date: r._max.date }));
  }

  // createdAt is the last time the row was written (upsert update or batch
  // recreate), bounded to recent metric dates so old weekly rollups cannot win.
  async getLastSyncedDates(
    orgId: string,
    integrationIds: string[],
    from: Date,
  ): Promise<{ integrationId: string; createdAt: Date | null }[]> {
    if (integrationIds.length === 0) return [];
    const rows = await this._analyticsSnapshot.model.analyticsSnapshot.groupBy({
      by: ['integrationId'],
      where: {
        organizationId: orgId,
        integrationId: { in: integrationIds },
        date: { gte: from },
      },
      _max: { createdAt: true },
    });
    return rows.map((r) => ({
      integrationId: r.integrationId,
      createdAt: r._max.createdAt,
    }));
  }

  // 90-day published posts + the denormalized engagement counters written by the
  // sweep, in one query (7.4 content-attribute intelligence). image/campaignId
  // ride along for the attribute derivation.
  getContentInsightPosts(
    orgId: string,
    from: Date,
    opts: {
      to?: Date;
      integrationIds?: string[];
      campaignIds?: string[];
    } = {},
  ) {
    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        releaseId: { not: null },
        publishDate: {
          gte: from,
          ...(opts.to ? { lte: opts.to } : {}),
        },
        deletedAt: null,
        ...(opts.integrationIds !== undefined
          ? { integrationId: { in: opts.integrationIds } }
          : {}),
        ...(opts.campaignIds !== undefined
          ? { campaignId: { in: opts.campaignIds } }
          : {}),
      },
      select: {
        id: true,
        content: true,
        image: true,
        campaignId: true,
        publishDate: true,
        lastViews: true,
        lastLikes: true,
        lastComments: true,
      },
      orderBy: { publishDate: 'desc' },
      take: 2000,
    });
  }

  // Per-integration sum of a flow metric over a window — the real
  // previous-window baseline for recommendations/anomaly work (0.1).
  async sumFlowMetric(
    orgId: string,
    integrationIds: string[],
    metric: string,
    from: Date,
    to: Date,
  ): Promise<Record<string, number>> {
    if (integrationIds.length === 0) return {};
    const rows = await this._analyticsSnapshot.model.analyticsSnapshot.groupBy({
      by: ['integrationId'],
      where: {
        organizationId: orgId,
        integrationId: { in: integrationIds },
        metric,
        date: { gte: from, lte: to },
      },
      _sum: { value: true },
    });
    return Object.fromEntries(
      rows.map((r) => [r.integrationId, r._sum.value || 0]),
    );
  }

  findPosts(
    orgId: string,
    integrationIds: string[],
    from: Date,
    to: Date,
    skip?: number,
    take?: number,
    snapshotFrom: Date = from,
    snapshotTo: Date = to,
    publishDateDirection: Prisma.SortOrder = 'desc',
  ) {
    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        integrationId: { in: integrationIds },
        ...this.postWindowWhere(from, to, snapshotFrom, snapshotTo),
      },
      include: { integration: true },
      orderBy: { publishDate: publishDateDirection },
      ...(skip !== undefined ? { skip } : {}),
      ...(take !== undefined ? { take } : {}),
    });
  }

  countPosts(
    orgId: string,
    integrationIds: string[],
    from: Date,
    to: Date,
    snapshotFrom: Date = from,
    snapshotTo: Date = to,
  ) {
    return this._post.model.post.count({
      where: {
        organizationId: orgId,
        integrationId: { in: integrationIds },
        ...this.postWindowWhere(from, to, snapshotFrom, snapshotTo),
      },
    });
  }

  findPost(orgId: string, postId: string) {
    return this._post.model.post.findFirst({
      where: { id: postId, organizationId: orgId, deletedAt: null },
      include: { integration: true },
    });
  }

  getPostDetailSnapshots(orgId: string, postId: string, from: Date, to: Date) {
    return this._postAnalyticsSnapshot.model.postAnalyticsSnapshot.findMany({
      where: {
        postId,
        organizationId: orgId,
        date: { gte: from, lte: to },
      },
      orderBy: { date: 'asc' },
    });
  }

  // Ranks the metric drill-down's top posts IN SQL and returns only the ten
  // winners with their post content. Post snapshots are cumulative lifetime
  // LEVELS, so the rank value is the latest in-window level minus the latest
  // pre-window baseline (clamped at 0); percent metrics rank by latest level.
  // LIMIT 10 happens before the content join so non-winners never load content
  // (or even leave the database) — see KAN-2757.
  async getMetricDetailTopPosts(
    orgId: string,
    integrationIds: string[],
    metric: string,
    from: Date,
    to: Date,
    campaignIds?: string[],
  ) {
    if (integrationIds.length === 0) return [];
    if (campaignIds !== undefined && campaignIds.length === 0) return [];
    const isPercent = METRIC_REGISTRY[metric]?.format === 'percent';
    const campaignFilter =
      campaignIds !== undefined
        ? Prisma.sql`AND p."campaignId" IN (${Prisma.join(campaignIds)})`
        : Prisma.empty;
    const rows = await this._prisma.$queryRaw<
      Array<{
        id: string;
        organizationId: string;
        postId: string;
        integrationId: string;
        metric: string;
        value: number;
        date: Date;
        createdAt: Date;
        postContent: string | null;
        postPublishDate: Date | null;
      }>
    >`
      WITH latest AS (
        SELECT DISTINCT ON (pas."postId")
          pas."id",
          pas."organizationId",
          pas."postId",
          pas."integrationId",
          pas."metric",
          pas."value",
          pas."date",
          pas."createdAt"
        FROM "PostAnalyticsSnapshot" pas
        JOIN "Post" p ON p."id" = pas."postId"
        WHERE pas."organizationId" = ${orgId}
          AND pas."integrationId" IN (${Prisma.join(integrationIds)})
          AND pas."metric" = ${metric}
          AND pas."date" >= ${from}
          AND pas."date" <= ${to}
          AND p."deletedAt" IS NULL
          ${campaignFilter}
        ORDER BY pas."postId", pas."date" DESC
      ),
      baseline AS (
        SELECT DISTINCT ON (pas."postId")
          pas."postId",
          pas."value"
        FROM "PostAnalyticsSnapshot" pas
        JOIN latest l ON l."postId" = pas."postId"
        WHERE pas."organizationId" = ${orgId}
          AND pas."integrationId" IN (${Prisma.join(integrationIds)})
          AND pas."metric" = ${metric}
          AND pas."date" < ${from}
        ORDER BY pas."postId", pas."date" DESC
      ),
      ranked AS (
        SELECT
          l.*,
          ${
            isPercent
              ? Prisma.sql`l."value"`
              : Prisma.sql`GREATEST(0, l."value" - COALESCE(b."value", 0))`
          } AS contribution
        FROM latest l
        LEFT JOIN baseline b ON b."postId" = l."postId"
      ),
      winners AS (
        SELECT *
        FROM ranked
        ORDER BY contribution DESC, "postId" ASC
        LIMIT 10
      )
      SELECT
        w."id",
        w."organizationId",
        w."postId",
        w."integrationId",
        w."metric",
        w."value",
        w."date",
        w."createdAt",
        p."content" AS "postContent",
        p."publishDate" AS "postPublishDate"
      FROM winners w
      JOIN "Post" p ON p."id" = w."postId"
      ORDER BY w.contribution DESC, w."postId" ASC
    `;
    return rows.map((row) => ({
      id: row.id,
      organizationId: row.organizationId,
      postId: row.postId,
      integrationId: row.integrationId,
      metric: row.metric,
      value: row.value,
      date: row.date,
      createdAt: row.createdAt,
      post: {
        content: row.postContent,
        publishDate: row.postPublishDate,
      },
    }));
  }

  getDayAnalyticsSnapshots(
    orgId: string,
    integrationIds: string[],
    metric: string,
    dateStart: Date,
    dateEnd: Date,
  ) {
    return this._analyticsSnapshot.model.analyticsSnapshot.findMany({
      where: {
        organizationId: orgId,
        integrationId: { in: integrationIds },
        metric,
        date: { gte: dateStart, lte: dateEnd },
      },
    });
  }

  getDayPostSnapshots(
    orgId: string,
    integrationIds: string[],
    metric: string,
    dateStart: Date,
    dateEnd: Date,
    campaignIds?: string[],
  ) {
    return this._postAnalyticsSnapshot.model.postAnalyticsSnapshot.findMany({
      where: {
        organizationId: orgId,
        integrationId: { in: integrationIds },
        metric,
        date: { gte: dateStart, lte: dateEnd },
        // Same rule as the metric drill-down: never surface a soft-deleted
        // post in the day panel (its detail read returns 404). Campaign day
        // drill-downs share channels across campaigns, so scope the rows
        // through Post.campaignId when campaign-scoped to avoid leaking
        // sibling-campaign posts.
        post: campaignIds
          ? { campaignId: { in: campaignIds }, deletedAt: null }
          : { deletedAt: null },
      },
      include: { post: { select: { content: true, publishDate: true } } },
    });
  }

  // Single round-trip root-cause read for anomaly detection (ANALYTICS-06):
  // fetches day-post snapshots for every fired (integration, metric) group at
  // once, bounded by the union of their candidate dates.
  getDayPostSnapshotsForGroups(
    orgId: string,
    groups: { integrationId: string; metric: string }[],
    dateStart: Date,
    dateEnd: Date,
  ) {
    if (groups.length === 0) return Promise.resolve([]);
    return this._postAnalyticsSnapshot.model.postAnalyticsSnapshot.findMany({
      where: {
        organizationId: orgId,
        date: { gte: dateStart, lte: dateEnd },
        OR: groups.map((g) => ({
          integrationId: g.integrationId,
          metric: g.metric,
        })),
        // Anomaly root causes must not attribute a spike to a soft-deleted post.
        post: { deletedAt: null },
      },
      include: { post: { select: { content: true, publishDate: true } } },
    });
  }

  getChannelAnalyticsSnapshots(
    orgId: string,
    integrationId: string,
    metric: string,
    from: Date,
    to: Date,
  ) {
    return this._analyticsSnapshot.model.analyticsSnapshot.findMany({
      where: {
        organizationId: orgId,
        integrationId,
        metric,
        date: { gte: from, lte: to },
      },
      orderBy: { date: 'asc' },
    });
  }

  // Single latest-post-snapshot reader (0.5). Callers pass the metric list they
  // care about; rows come newest-first so a first-seen-wins reduce yields the
  // latest value per (postId, metric).
  getLatestPostSnapshots(orgId: string, postIds: string[], metrics: string[]) {
    return this._postAnalyticsSnapshot.model.postAnalyticsSnapshot.findMany({
      where: {
        organizationId: orgId,
        postId: { in: postIds },
        metric: { in: metrics },
      },
      orderBy: { date: 'desc' },
      select: { postId: true, metric: true, value: true },
    });
  }

  // Channel-scoped variant of getMetricDetailTopPosts: rank in SQL by the
  // in-window contribution against the pre-window baseline, LIMIT 10, and only
  // then join Post for the winners' content (KAN-2757).
  async getChannelPostSnapshots(
    orgId: string,
    integrationId: string,
    metric: string,
    from: Date,
    to: Date,
  ) {
    const isPercent = METRIC_REGISTRY[metric]?.format === 'percent';
    const rows = await this._prisma.$queryRaw<
      Array<{
        id: string;
        organizationId: string;
        postId: string;
        integrationId: string;
        metric: string;
        value: number;
        date: Date;
        createdAt: Date;
        postContent: string | null;
        postPublishDate: Date | null;
      }>
    >`
      WITH latest AS (
        SELECT DISTINCT ON (pas."postId")
          pas."id",
          pas."organizationId",
          pas."postId",
          pas."integrationId",
          pas."metric",
          pas."value",
          pas."date",
          pas."createdAt"
        FROM "PostAnalyticsSnapshot" pas
        JOIN "Post" p ON p."id" = pas."postId"
        WHERE pas."organizationId" = ${orgId}
          AND pas."integrationId" = ${integrationId}
          AND pas."metric" = ${metric}
          AND pas."date" >= ${from}
          AND pas."date" <= ${to}
          AND p."deletedAt" IS NULL
        ORDER BY pas."postId", pas."date" DESC
      ),
      baseline AS (
        SELECT DISTINCT ON (pas."postId")
          pas."postId",
          pas."value"
        FROM "PostAnalyticsSnapshot" pas
        JOIN latest l ON l."postId" = pas."postId"
        WHERE pas."organizationId" = ${orgId}
          AND pas."integrationId" = ${integrationId}
          AND pas."metric" = ${metric}
          AND pas."date" < ${from}
        ORDER BY pas."postId", pas."date" DESC
      ),
      ranked AS (
        SELECT
          l.*,
          ${
            isPercent
              ? Prisma.sql`l."value"`
              : Prisma.sql`GREATEST(0, l."value" - COALESCE(b."value", 0))`
          } AS contribution
        FROM latest l
        LEFT JOIN baseline b ON b."postId" = l."postId"
      ),
      winners AS (
        SELECT *
        FROM ranked
        ORDER BY contribution DESC, "postId" ASC
        LIMIT 10
      )
      SELECT
        w."id",
        w."organizationId",
        w."postId",
        w."integrationId",
        w."metric",
        w."value",
        w."date",
        w."createdAt",
        p."content" AS "postContent",
        p."publishDate" AS "postPublishDate"
      FROM winners w
      JOIN "Post" p ON p."id" = w."postId"
      ORDER BY w.contribution DESC, w."postId" ASC
    `;
    return rows.map((row) => ({
      id: row.id,
      organizationId: row.organizationId,
      postId: row.postId,
      integrationId: row.integrationId,
      metric: row.metric,
      value: row.value,
      date: row.date,
      createdAt: row.createdAt,
      post: {
        content: row.postContent,
        publishDate: row.postPublishDate,
      },
    }));
  }

  getBestTimeIntegrations(orgId: string) {
    return this._integration.model.integration.findMany({
      where: { organizationId: orgId, deletedAt: null, disabled: false },
      select: {
        id: true,
        name: true,
        providerIdentifier: true,
        providerVersion: true,
        picture: true,
      },
    });
  }

  getBestTimePosts(
    orgId: string,
    integrationIds: string[],
    dateThreshold: Date,
    now: Date = new Date(),
  ) {
    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        integrationId: { in: integrationIds },
        state: 'PUBLISHED',
        publishDate: { gte: dateThreshold, lte: now },
        deletedAt: null,
      },
      select: {
        id: true,
        publishDate: true,
        integrationId: true,
        lastViews: true,
        lastLikes: true,
        lastComments: true,
      },
      orderBy: [{ publishDate: 'desc' }, { id: 'desc' }],
      take: 500,
    });
  }

  async getCommentBacklogCount(orgId: string): Promise<number> {
    const count = await this._prisma.$queryRaw<[{ count: number }]>`
      SELECT COUNT(*)::int as count FROM "SocialComment" sc
      WHERE sc."organizationId" = ${orgId}
        AND sc."deletedAt" IS NULL
        AND sc."isOwn" = ${false}
        AND sc."status" IS DISTINCT FROM ${'handled'}
    `;
    return Number(count[0]?.count || 0);
  }

  getBestTimeSnapshots(
    orgId: string,
    integrationIds: string[],
    dateThreshold: Date,
    metrics: string[],
  ) {
    return this._analyticsSnapshot.model.analyticsSnapshot.findMany({
      where: {
        organizationId: orgId,
        integrationId: { in: integrationIds },
        date: { gte: dateThreshold },
        metric: { in: metrics },
      },
      orderBy: { date: 'asc' },
    });
  }

  // ── AnalyticsActivity extraction (D2): collection-sweep data access ──

  // createdAt is intentionally refreshed on update so it tracks the last sync
  // time, matching the batch recreate path in upsertChannelSnapshots.
  upsertChannelSnapshot(params: {
    organizationId: string;
    integrationId: string;
    metric: string;
    value: number;
    date: Date;
  }) {
    return this._analyticsSnapshot.model.analyticsSnapshot.upsert({
      where: {
        integrationId_metric_date: {
          integrationId: params.integrationId,
          metric: params.metric,
          date: params.date,
        },
      },
      create: {
        organizationId: params.organizationId,
        integrationId: params.integrationId,
        metric: params.metric,
        value: params.value,
        date: params.date,
      },
      update: { value: params.value, createdAt: new Date() },
    });
  }

  findPostsForSnapshots(
    orgId: string,
    since: Date,
    take = 500,
    cursor?: string,
  ) {
    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        releaseId: { not: null },
        publishDate: { gte: since },
        OR: [
          { parentPostId: null },
          {
            integration: {
              is: {
                providerIdentifier: {
                  notIn: PARENT_COMMENT_ANALYTICS_PROVIDER_IDS,
                },
              },
            },
          },
        ],
        // Soft-deleted posts must not keep being polled for provider metrics.
        deletedAt: null,
        // Keyset, not Prisma `cursor` + `skip: 1`: the cursor row can leave the
        // filter between pages (soft-deleted after page one), and Prisma then
        // positions relative to it and `skip: 1` drops the next live post.
        ...(cursor ? { id: { gt: cursor } } : {}),
      },
      include: { integration: true },
      orderBy: { id: 'asc' },
      take,
    });
  }

  upsertPostSnapshot(params: {
    organizationId: string;
    postId: string;
    integrationId: string;
    metric: string;
    value: number;
    date: Date;
  }) {
    return this._postAnalyticsSnapshot.model.postAnalyticsSnapshot.upsert({
      where: {
        postId_metric_date: {
          postId: params.postId,
          metric: params.metric,
          date: params.date,
        },
      },
      create: {
        organizationId: params.organizationId,
        postId: params.postId,
        integrationId: params.integrationId,
        metric: params.metric,
        value: params.value,
        date: params.date,
      },
      update: { value: params.value },
    });
  }

  // Batch equivalent of upsertChannelSnapshot (ANALYTICS-04): delete the existing
  // rows for the unique dimensions (org + integration + metric + date), then
  // recreate them. `skipDuplicates` makes sweep retries idempotent.
  upsertChannelSnapshots(
    rows: {
      organizationId: string;
      integrationId: string;
      metric: string;
      value: number;
      date: Date;
    }[],
  ) {
    if (rows.length === 0) return Promise.resolve({ count: 0 });
    return this._prisma.$transaction([
      this._prisma.analyticsSnapshot.deleteMany({
        where: {
          OR: rows.map((r) => ({
            organizationId: r.organizationId,
            integrationId: r.integrationId,
            metric: r.metric,
            date: r.date,
          })),
        },
      }),
      this._prisma.analyticsSnapshot.createMany({
        data: rows,
        skipDuplicates: true,
      }),
    ]);
  }

  // Batch equivalent of upsertPostSnapshot (ANALYTICS-05): delete the existing
  // rows for the unique dimensions (org + post + metric + date), then recreate
  // them. `skipDuplicates` makes sweep retries idempotent.
  upsertPostSnapshots(
    rows: {
      organizationId: string;
      postId: string;
      integrationId: string;
      metric: string;
      value: number;
      date: Date;
    }[],
  ) {
    if (rows.length === 0) return Promise.resolve({ count: 0 });
    return this._prisma.$transaction([
      this._prisma.postAnalyticsSnapshot.deleteMany({
        where: {
          OR: rows.map((r) => ({
            organizationId: r.organizationId,
            postId: r.postId,
            metric: r.metric,
            date: r.date,
          })),
        },
      }),
      this._prisma.postAnalyticsSnapshot.createMany({
        data: rows,
        skipDuplicates: true,
      }),
    ]);
  }

  updatePostCounters(
    orgId: string,
    postId: string,
    data: { lastViews?: number; lastLikes?: number; lastComments?: number },
  ) {
    return this._post.model.post.update({
      where: { id: postId, organizationId: orgId },
      data,
    });
  }

  deletePostSnapshotsBefore(orgId: string, cutoff: Date) {
    return this._postAnalyticsSnapshot.model.postAnalyticsSnapshot.deleteMany({
      where: { organizationId: orgId, date: { lt: cutoff } },
    });
  }

  findChannelSnapshotsBefore(orgId: string, cutoff: Date) {
    return this._analyticsSnapshot.model.analyticsSnapshot.findMany({
      where: { organizationId: orgId, date: { lt: cutoff } },
      orderBy: { date: 'asc' },
    });
  }

  // Per-post analog of findChannelSnapshotsBefore — the rows to be rolled up
  // into weekly aggregates (6.1). postId is carried through so the weekly row
  // stays attributable to its post/campaign. R1.8: bounded below by `floor` so
  // each sweep only touches a fixed recent window (chronological aging keeps the
  // re-roll correct), instead of re-reading the org's entire pre-cutoff history.
  findPostSnapshotsBefore(orgId: string, floor: Date, cutoff: Date) {
    return this._postAnalyticsSnapshot.model.postAnalyticsSnapshot.findMany({
      where: { organizationId: orgId, date: { gte: floor, lt: cutoff } },
      orderBy: { date: 'asc' },
      select: {
        postId: true,
        integrationId: true,
        metric: true,
        value: true,
        date: true,
      },
    });
  }

  // R1.8 guard: rows older than the rollup floor that the bounded sweep no longer
  // compacts (they simply stay daily — still aggregate correctly as levels). A
  // non-zero count is logged, never silently truncated.
  countPostSnapshotsBeforeFloor(orgId: string, floor: Date) {
    return this._postAnalyticsSnapshot.model.postAnalyticsSnapshot.count({
      where: { organizationId: orgId, date: { lt: floor } },
    });
  }

  // Atomic delete+create replacement for the daily→weekly rollup.
  replaceRolledUpSnapshots(
    orgId: string,
    dailyCutoff: Date,
    weeklyRows: {
      organizationId: string;
      integrationId: string;
      metric: string;
      value: number;
      date: Date;
    }[],
  ) {
    return this._prisma.$transaction([
      this._prisma.analyticsSnapshot.deleteMany({
        where: { organizationId: orgId, date: { lt: dailyCutoff } },
      }),
      this._prisma.analyticsSnapshot.createMany({
        data: weeklyRows,
        skipDuplicates: true,
      }),
    ]);
  }

  // Atomic delete+create replacement for the per-post daily→weekly rollup (6.1),
  // mirroring replaceRolledUpSnapshots. The @@unique([postId, metric, date]) key
  // makes the createMany idempotent via skipDuplicates.
  replaceRolledUpPostSnapshots(
    orgId: string,
    floor: Date,
    cutoff: Date,
    weeklyRows: {
      organizationId: string;
      postId: string;
      integrationId: string;
      metric: string;
      value: number;
      date: Date;
    }[],
  ) {
    return this._prisma.$transaction([
      this._prisma.postAnalyticsSnapshot.deleteMany({
        where: { organizationId: orgId, date: { gte: floor, lt: cutoff } },
      }),
      this._prisma.postAnalyticsSnapshot.createMany({
        data: weeklyRows,
        skipDuplicates: true,
      }),
    ]);
  }

  findIntegrationByIdRaw(integrationId: string, organizationId: string) {
    // ANALYTICS-01: Integration has `id @id` and a separate @@unique on
    // (organizationId, internalId), but no unique index on (id, organizationId).
    // `findUnique` with both fields would throw at runtime, so we use `findFirst`.
    return this._integration.model.integration.findFirst({
      where: {
        id: integrationId,
        organizationId,
      },
    });
  }

  // ── Anomaly ledger (Phase 4) ──

  // All channel snapshots for an org since `from` — the detect-anomalies input,
  // grouped by (integrationId, metric) in the activity.
  getSnapshotsForOrgSince(orgId: string, from: Date) {
    return this._analyticsSnapshot.model.analyticsSnapshot.findMany({
      where: { organizationId: orgId, date: { gte: from } },
      orderBy: { date: 'asc' },
      select: {
        integrationId: true,
        metric: true,
        value: true,
        date: true,
        // Freshness signal for anomaly detection: an older provider-lagged day
        // is fresh while its row was (re)written since the start of yesterday,
        // because the channel sync may write it after detection ran yesterday.
        createdAt: true,
      },
    });
  }

  // Cooldown check (4.3): most recent DELIVERED anomaly for this (integration,
  // metric, direction) on/after `sinceDate` — null means "outside cooldown,
  // may notify". Cooldown must key off delivery time, not the metric date:
  // otherwise an old candidate date falling out of the window makes the same
  // anomaly notifiable again even though it was alerted seconds ago.
  getRecentAnomaly(
    orgId: string,
    integrationId: string,
    metric: string,
    direction: string,
    sinceDate: Date,
  ) {
    return this._analyticsAnomaly.model.analyticsAnomaly.findFirst({
      // organizationId is defense-in-depth (integration ids are globally-unique
      // PKs), kept for consistency with every sibling org-scoped read.
      where: {
        organizationId: orgId,
        integrationId,
        metric,
        direction,
        notifiedAt: { gte: sinceDate },
      },
      orderBy: { notifiedAt: 'desc' },
    });
  }

  // Idempotent bulk insert — the @@unique([integrationId,metric,date]) key makes
  // sweep retries a no-op via skipDuplicates.
  createAnomalies(
    rows: {
      organizationId: string;
      integrationId: string;
      metric: string;
      date: Date;
      value: number;
      baseline: number;
      deviation: number;
      direction: string;
      topPostId?: string | null;
      ruleId?: string | null;
      notifiedAt?: Date | null;
    }[],
  ) {
    if (rows.length === 0) return Promise.resolve({ count: 0 });
    return this._analyticsAnomaly.model.analyticsAnomaly.createMany({
      data: rows,
      skipDuplicates: true,
    });
  }

  listAnomalies(
    orgId: string,
    opts: {
      limit?: number;
      includeDismissed?: boolean;
      integrationIds?: string[];
      from?: Date;
      to?: Date;
    } = {},
  ) {
    return this._analyticsAnomaly.model.analyticsAnomaly.findMany({
      where: {
        organizationId: orgId,
        ...(opts.includeDismissed ? {} : { dismissedAt: null }),
        ...(opts.integrationIds !== undefined
          ? { integrationId: { in: opts.integrationIds } }
          : {}),
        ...(opts.from || opts.to
          ? {
              date: {
                ...(opts.from ? { gte: opts.from } : {}),
                ...(opts.to ? { lte: opts.to } : {}),
              },
            }
          : {}),
      },
      include: {
        integration: {
          select: { id: true, name: true, providerIdentifier: true, picture: true },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: opts.limit ?? 50,
    });
  }

  // Org-scoped dismiss — updateMany so a cross-org id updates 0 rows (→ 404).
  dismissAnomaly(orgId: string, id: string) {
    return this._analyticsAnomaly.model.analyticsAnomaly.updateMany({
      where: { id, organizationId: orgId },
      data: { dismissedAt: new Date() },
    });
  }

  // ── 7.3: user-defined alert rules ──

  listAlertRules(orgId: string) {
    return this._prisma.analyticsAlertRule.findMany({
      where: { organizationId: orgId },
      orderBy: { createdAt: 'desc' },
    });
  }

  getAlertRule(orgId: string, id: string) {
    return this._prisma.analyticsAlertRule.findFirst({
      where: { id, organizationId: orgId },
    });
  }

  getEnabledAlertRules(orgId: string) {
    return this._prisma.analyticsAlertRule.findMany({
      where: {
        organizationId: orgId,
        enabled: true,
        // Soft-deleted channels keep their retained analytics snapshots, so a
        // rule pinned to one would otherwise keep evaluating (and firing) after
        // the channel is gone. The schema's onDelete: Cascade only applies to a
        // hard delete, which the normal channel-delete route never performs.
        OR: [
          { integrationId: null },
          { integration: { is: { deletedAt: null } } },
        ],
      },
    });
  }

  createAlertRule(data: {
    organizationId: string;
    integrationId?: string | null;
    metric: string;
    comparator: string;
    threshold: number;
    direction?: string;
    enabled?: boolean;
  }) {
    return this._prisma.analyticsAlertRule.create({ data });
  }

  // Org-scoped update — updateMany so a cross-org id updates 0 rows (→ 404).
  updateAlertRule(
    orgId: string,
    id: string,
    data: {
      integrationId?: string | null;
      metric?: string;
      comparator?: string;
      threshold?: number;
      direction?: string;
      enabled?: boolean;
      lastFiredAt?: Date | null;
    },
  ) {
    return this._prisma.analyticsAlertRule.updateMany({
      where: { id, organizationId: orgId },
      data,
    });
  }

  // P2: batch stamp lastFiredAt on every rule that fired this run.
  updateAlertRulesLastFiredAt(orgId: string, ids: string[], lastFiredAt: Date) {
    return this._prisma.analyticsAlertRule.updateMany({
      where: { id: { in: ids }, organizationId: orgId },
      data: { lastFiredAt },
    });
  }

  // M-05: anomaly persistence and rule-last-fired stamping must be atomic so a
  // retry cannot re-notify without stamping (or stamp without persisting).
  // `createManyAndReturn` + skipDuplicates returns ONLY the rows that were
  // actually inserted, so the caller can suppress side effects for anomalies
  // that already existed (same @@unique([integrationId, metric, date]) key).
  async createAnomaliesAndStampRules(
    rows: {
      organizationId: string;
      integrationId: string;
      metric: string;
      date: Date;
      value: number;
      baseline: number;
      deviation: number;
      direction: string;
      topPostId?: string | null;
      ruleId?: string | null;
      notifiedAt?: Date | null;
    }[],
    orgId: string,
    ruleIds: string[],
    lastFiredAt: Date,
  ): Promise<{
    created: {
      integrationId: string;
      metric: string;
      date: Date;
      direction: string;
    }[];
    stamped: { count: number };
  }> {
    if (rows.length === 0 && ruleIds.length === 0) {
      return { created: [], stamped: { count: 0 } };
    }
    if (rows.length === 0) {
      const stamped = await this._prisma.analyticsAlertRule.updateMany({
        where: { id: { in: ruleIds }, organizationId: orgId },
        data: { lastFiredAt },
      });
      return { created: [], stamped };
    }
    const [created, stamped] = await this._prisma.$transaction([
      this._analyticsAnomaly.model.analyticsAnomaly.createManyAndReturn({
        data: rows,
        skipDuplicates: true,
        select: {
          integrationId: true,
          metric: true,
          date: true,
          direction: true,
        },
      }),
      this._prisma.analyticsAlertRule.updateMany({
        where: { id: { in: ruleIds }, organizationId: orgId },
        data: { lastFiredAt },
      }),
    ]);
    return { created, stamped };
  }

  // Org-scoped delete — deleteMany so a cross-org id deletes 0 rows.
  deleteAlertRule(orgId: string, id: string) {
    return this._prisma.analyticsAlertRule.deleteMany({
      where: { id, organizationId: orgId },
    });
  }

  // ── 7.6: org-level public share ──

  getShareByOrg(orgId: string) {
    return this._prisma.analyticsShare.findUnique({
      where: { organizationId: orgId },
    });
  }

  getShareByToken(token: string) {
    // Load the owning organization in the same read: a token whose organization
    // no longer exists must resolve as unknown rather than generate a report.
    return this._prisma.analyticsShare.findUnique({
      where: { token },
      include: { organization: { select: { id: true } } },
    });
  }

  upsertShare(
    orgId: string,
    data: { token: string; config: Record<string, unknown>; enabled: boolean },
  ) {
    return this._prisma.analyticsShare.upsert({
      where: { organizationId: orgId },
      create: {
        organizationId: orgId,
        token: data.token,
        config: data.config as any,
        enabled: data.enabled,
      },
      update: {
        token: data.token,
        config: data.config as any,
        enabled: data.enabled,
      },
    });
  }

  disableShare(orgId: string) {
    return this._prisma.analyticsShare.updateMany({
      where: { organizationId: orgId },
      data: { enabled: false },
    });
  }
}
