// Overview / channel / posts / post-detail compute extracted from
// analytics.service.ts (5.3). Injected with the repo + live-fallback + posts +
// redis it needs. Uses the pure aggregation helpers so there is no DI cycle.
// The facade delegates getOverview/getChannel/getPosts/getPostDetail here.

import {
  BadGatewayException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { trace } from '@opentelemetry/api';
import { singleFlight } from '@postmill-ai/nestjs-libraries/utils/concurrency';
import { PostsService } from '@postmill-ai/nestjs-libraries/database/prisma/posts/posts.service';
import {
  postAnalyticsFailureKey,
  postAnalyticsFailureTtlSeconds,
} from './post-analytics.cache';
import { AnalyticsRepository } from '@postmill-ai/nestjs-libraries/database/prisma/analytics/analytics.repository';
import { IntegrationService } from '@postmill-ai/nestjs-libraries/database/prisma/integrations/integration.service';
import { IntegrationManager } from '@postmill-ai/nestjs-libraries/integrations/integration.manager';
import { isKnownMetric } from '@postmill-ai/nestjs-libraries/integrations/social/analytics.metrics';
import { Organization } from '@prisma/client';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import timezone from 'dayjs/plugin/timezone';
import { createHash } from 'crypto';
import {
  ioRedis,
  RedisService,
} from '@postmill-ai/nestjs-libraries/redis/redis.service';
import {
  AnalyticsOverviewResponse,
  ByChannelItem,
  DataHealthItem,
  KpiItem,
  MetricSeries,
  SnapshotLike,
} from './analytics.types';
import {
  aggregatePostSnapshotTotal,
  aggregateSnapshots,
  buildFilledDayMap,
  buildPostSnapshotSeries,
  buildPrevMap,
  buildSeries,
  buildSparkline,
  computeDerivedMetrics,
  computePercentageChange,
  getMetricDef,
  PostSnapshotLike,
  tagSeriesGranularity,
} from './analytics-aggregation';
import { AnalyticsLiveFallbackService } from './analytics-live-fallback';
import {
  buildMetricGroups,
  PublishedPostActivity,
} from './analytics-groups';
import { clampWindowToCap } from './date-range.validation';
import { campaignChannelFilter } from './analytics-scope';
import { postPreviewText } from './post-preview';

dayjs.extend(utc);
dayjs.extend(timezone);

interface OverviewGroupActivity {
  followerBaselines: Record<string, number>;
  previousFollowerBaselines: Record<string, number>;
  publishedPosts: PublishedPostActivity[];
  previousPublishedPosts: PublishedPostActivity[];
}

const EMPTY_GROUP_ACTIVITY: OverviewGroupActivity = {
  followerBaselines: {},
  previousFollowerBaselines: {},
  publishedPosts: [],
  previousPublishedPosts: [],
};

// Window (days) for a data-health snapshot-coverage read (6.6).
const HEALTH_WINDOW_DAYS = 7;
// Window (days) an on-demand refresh pulls + persists (6.7).
const REFRESH_WINDOW_DAYS = 30;

@Injectable()
export class AnalyticsOverviewService {
  private readonly _logger = new Logger(AnalyticsOverviewService.name);

  constructor(
    private analyticsRepository: AnalyticsRepository,
    private liveFallback: AnalyticsLiveFallbackService,
    private postsService: PostsService,
    private _redisService: RedisService,
    private integrationService: IntegrationService,
    private integrationManager: IntegrationManager,
  ) {}

  private async getSnapshots(
    orgId: string,
    integrationIds: string[],
    from: Date,
    to: Date
  ) {
    return this.analyticsRepository.getSnapshots(orgId, integrationIds, from, to);
  }

  private async getPostSnapshots(
    orgId: string,
    integrationIds: string[],
    from: Date,
    to: Date
  ) {
    return this.analyticsRepository.getPostSnapshots(orgId, integrationIds, from, to);
  }

  private async getIntegrations(orgId: string, integrationIds: string[]) {
    return this.analyticsRepository.getIntegrations(orgId, integrationIds);
  }

  // AnalyticsSnapshot.date / PostAnalyticsSnapshot.date are @db.Date (UTC
  // calendar days). All snapshot-window bounds are therefore built in UTC, not
  // the host zone: dayjs(from).startOf('day') on TZ=America/Los_Angeles starts
  // the window at 07:00Z (and ends it 07:00Z into the next day), pulling in an
  // extra day's rows. getPosts() already uses dayjs.utc() for the same reason.
  private getSnapshotWindow(from: string, to: string) {
    return {
      fromDate: dayjs.utc(from).startOf('day').toDate(),
      toDate: dayjs.utc(to).endOf('day').toDate(),
    };
  }

  // Previous comparison window for an inclusive UTC [fromDate, toDate] range:
  // the day before `fromDate` back through the same number of days.
  private getPreviousSnapshotWindow(fromDate: Date, toDate: Date) {
    const windowSize = dayjs.utc(toDate).diff(dayjs.utc(fromDate), 'day');
    const prevToDate = dayjs
      .utc(fromDate)
      .subtract(1, 'day')
      .endOf('day')
      .toDate();
    const prevFromDate = dayjs
      .utc(prevToDate)
      .subtract(windowSize, 'day')
      .startOf('day')
      .toDate();
    return { windowSize, prevFromDate, prevToDate };
  }

  // Previous comparison window for an inclusive local [fromDate, toDate] range
  // (real instants / calendar labels used to fill series points).
  private getPreviousDisplayWindow(fromDate: Date, toDate: Date) {
    const windowSize = dayjs(toDate).diff(dayjs(fromDate), 'day');
    const prevToDate = dayjs(fromDate)
      .subtract(1, 'day')
      .endOf('day')
      .toDate();
    const prevFromDate = dayjs(prevToDate)
      .subtract(windowSize, 'day')
      .startOf('day')
      .toDate();
    return { windowSize, prevFromDate, prevToDate };
  }

  async getOverview(
    org: Organization,
    from: string,
    to: string,
    integrations: string[],
    compare: boolean,
    opts: { campaignIds?: string[] } = {}
  ): Promise<AnalyticsOverviewResponse> {
    // Every overview consumer must be bounded: assembleOverview/buildMetricGroups
    // and the post-snapshot series builders allocate one entry per day. Query
    // routes already reject >MAX_RANGE_DAYS via validateWindowCap; clamp stored
    // windows (campaign start/end, internal callers) to the same cap here so the
    // aggregation cannot be turned into an unbounded single-request CPU sink.
    const window = clampWindowToCap(from, to);
    from = window.from;
    to = window.to;
    const campaignIds = opts.campaignIds ?? [];
    const orderedIntegrations = [...integrations].sort();
    // G4: hot-path span. `trace.getTracer` returns a no-op tracer when no OTel SDK
    // is started, so the whole wrapper is zero-cost and behaviour-neutral on the
    // production default (spans/attributes are dropped).
    const tracer = trace.getTracer('postmill');
    return tracer.startActiveSpan('analytics.getOverview', async (span) => {
      span.setAttribute('orgId', org.id);
      try {
        // Display/fill bounds: the requested calendar days as local instants, so
        // series points are labelled from..to on any host (KAN-802: snapshot
        // rows key on the UTC day, fill cursors on the calendar day).
        const fromDate = dayjs(from).startOf('day').toDate();
        const toDate = dayjs(to).endOf('day').toDate();
        // Snapshot reads use UTC day bounds because those columns are @db.Date.
        const { fromDate: snapshotFromDate, toDate: snapshotToDate } =
          this.getSnapshotWindow(from, to);

        // 60s Redis cache. Today-ending windows (the dashboard default) are cached
        // too: snapshots only change via the daily sweep, and recomputing the
        // overview — including its potential live provider fan-out — on every view
        // is the dashboard's dominant CPU/memory cost. getChannel/getPosts/
        // recommendations all funnel through here, so one uncached view recomputed
        // everything several times over.
        // `campaignIds` MUST be in the hashed object — campaign-scoped results are
        // a different dataset (post metrics only) and would otherwise collide with
        // the unscoped overview in the 60s cache.
        const cacheKey = `analytics:overview:${org.id}:${createHash('sha256').update(JSON.stringify({ from, to, integrations: orderedIntegrations, compare, campaignIds })).digest('hex')}`;
        try {
          const cached = await this._redisService.get(cacheKey);
          if (cached) {
            span.setAttribute('cacheHit', true);
            span.setAttribute('liveFallback', false);
            return JSON.parse(cached) as AnalyticsOverviewResponse;
          }
        } catch { /* cache miss — continue */ }
        span.setAttribute('cacheHit', false);

        // G5: single-flight the cache-miss compute. Concurrent same-key misses await
        // ONE computation keyed by the Redis cache key, then the entry is dropped.
        // Per-instance only (in-process Map in `singleFlight`) — NOT cross-replica;
        // Redis remains the cross-replica cache layer. `liveFallback` reflects the
        // originating compute only (piggyback callers report false — telemetry-only).
        let liveFallback = false;
        const fallbackIntegrationIds = new Set<string>();
        const failedIntegrationIds = new Set<string>();
        const overview = await singleFlight<AnalyticsOverviewResponse>(
          cacheKey,
          async () => {
            let result: AnalyticsOverviewResponse;

            if (campaignIds.length > 0) {
              // Campaign scope (1.3): metrics derive ONLY from post snapshots
              // joined through Post.campaignId; live fallback is skipped (a
              // campaign-wide provider fan-out would be a provider hammer, and
              // post snapshots keep their own per-post fallback in getPostDetail).
              result = await this.computeCampaignOverview(
                org, from, to, fromDate, toDate, snapshotFromDate, snapshotToDate,
                orderedIntegrations, campaignIds, compare
              );
            } else {
              const dbIntegrations = await this.getIntegrations(org.id, orderedIntegrations);

              if (dbIntegrations.length === 0) {
                return {
                  range: { from, to },
                  kpis: [],
                  series: {},
                  byChannel: [],
                  breakdown: { byPlatform: [] },
                  derived: { engagementRate: null, reachPerFollower: null },
                };
              }

              const integrationIds = dbIntegrations.map((i) => i.id);

              let snapshots: SnapshotLike[] = await this.getSnapshots(
                org.id,
                integrationIds,
                snapshotFromDate,
                snapshotToDate
              );

              const currentFallback = await this.liveFallback.applyLiveFallbackIfNeeded(
                org, integrationIds, dbIntegrations, fromDate, toDate, snapshots
              );
              snapshots = currentFallback.snapshots;
              for (const id of currentFallback.fallbackIntegrationIds) {
                fallbackIntegrationIds.add(id);
              }
              for (const id of currentFallback.failedIntegrationIds) {
                failedIntegrationIds.add(id);
              }

              let previousSnapshots: SnapshotLike[] = [];
              if (compare) {
                const {
                  prevFromDate: prevSnapshotFromDate,
                  prevToDate: prevSnapshotToDate,
                } = this.getPreviousSnapshotWindow(
                  snapshotFromDate,
                  snapshotToDate
                );
                // The live-fallback window keeps the calendar-day bounds it had
                // before (KAN-802 compares provider date strings as days).
                const {
                  prevFromDate: prevDisplayFromDate,
                  prevToDate: prevDisplayToDate,
                } = this.getPreviousDisplayWindow(fromDate, toDate);

                previousSnapshots = await this.getSnapshots(
                  org.id,
                  integrationIds,
                  prevSnapshotFromDate,
                  prevSnapshotToDate
                );

                const previousFallback = await this.liveFallback.applyLiveFallbackIfNeeded(
                  org, integrationIds, dbIntegrations, prevDisplayFromDate, prevDisplayToDate, previousSnapshots
                );
                previousSnapshots = previousFallback.snapshots;
                for (const id of previousFallback.fallbackIntegrationIds) {
                  fallbackIntegrationIds.add(id);
                }
                for (const id of previousFallback.failedIntegrationIds) {
                  failedIntegrationIds.add(id);
                }
              }

              const {
                prevFromDate: prevDisplayFromDate,
                prevToDate: prevDisplayToDate,
              } = this.getPreviousDisplayWindow(fromDate, toDate);
              const { prevFromDate: prevSnapshotFromDate } =
                this.getPreviousSnapshotWindow(
                  snapshotFromDate,
                  snapshotToDate
                );
              const [
                publishedPosts,
                followerBaselineRows,
                previousPublishedPosts,
                previousFollowerBaselineRows,
              ] = await Promise.all([
                this.analyticsRepository.getPublishedPostActivity(
                  org.id, integrationIds, fromDate, toDate
                ),
                this.analyticsRepository.getLatestFollowerBaselines(
                  org.id, integrationIds, snapshotFromDate
                ),
                compare
                  ? this.analyticsRepository.getPublishedPostActivity(
                      org.id, integrationIds, prevDisplayFromDate, prevDisplayToDate
                    )
                  : Promise.resolve([]),
                compare
                  ? this.analyticsRepository.getLatestFollowerBaselines(
                      org.id, integrationIds, prevSnapshotFromDate
                    )
                  : Promise.resolve([]),
              ]);

              result = this.assembleOverview(
                from, to, fromDate, toDate, dbIntegrations, snapshots, previousSnapshots, compare,
                undefined,
                undefined,
                undefined,
                {
                  followerBaselines: Object.fromEntries(
                    followerBaselineRows.map((row) => [row.integrationId, row.value])
                  ),
                  previousFollowerBaselines: Object.fromEntries(
                    previousFollowerBaselineRows.map((row) => [row.integrationId, row.value])
                  ),
                  publishedPosts,
                  previousPublishedPosts,
                }
              );
              liveFallback = fallbackIntegrationIds.size > 0;
              if (fallbackIntegrationIds.size > 0 || failedIntegrationIds.size > 0) {
                result.refresh = {
                  fallbackUsed: fallbackIntegrationIds.size > 0,
                  failed: failedIntegrationIds.size > 0,
                };
              }
            }

            this._redisService.set(cacheKey, JSON.stringify(result), 60).catch(() => {});

            return result;
          }
        );

        span.setAttribute('liveFallback', liveFallback);
        return overview;
      } finally {
        span.end();
      }
    });
  }

  // Behaviour-neutral extraction of the overview kpi/byChannel/breakdown/series
  // assembly (shared by the unscoped and campaign-scoped paths). Takes already
  // resolved snapshots + previousSnapshots so the caller owns the source
  // (channel snapshots + live fallback, vs. campaign post snapshots).
  private assembleOverview(
    from: string,
    to: string,
    fromDate: Date,
    toDate: Date,
    dbIntegrations: {
      id: string;
      name: string;
      providerIdentifier: string;
      picture: string | null;
    }[],
    snapshots: SnapshotLike[],
    previousSnapshots: SnapshotLike[],
    compare: boolean,
    scope?: 'campaign-posts',
    baselines?: Map<string, Map<string, number>>,
    prevBaselines?: Map<string, Map<string, number>>,
    groupActivity: OverviewGroupActivity = EMPTY_GROUP_ACTIVITY
  ): AnalyticsOverviewResponse {
    // R1.4: under campaign scope the rows are PostAnalyticsSnapshot LEVELS, so
    // totals difference against a per-post baseline (level just before the
    // window) and series are per-day deltas of those levels. The channel path is
    // left calling the exact same functions as before (byte-identical) — every
    // branch is gated on `useLevel`.
    const useLevel = scope === 'campaign-posts';
    const EMPTY_BASE = new Map<string, number>();
    const curBaselines = baselines ?? new Map<string, Map<string, number>>();
    const prevBase = prevBaselines ?? new Map<string, Map<string, number>>();
    const asPost = (rows: SnapshotLike[]) =>
      rows as unknown as PostSnapshotLike[];

    const totalOf = (
      rows: SnapshotLike[],
      metric: string,
      base: Map<string, Map<string, number>>
    ) =>
      useLevel
        ? aggregatePostSnapshotTotal(
            asPost(rows),
            base.get(metric) ?? EMPTY_BASE,
            metric
          )
        : aggregateSnapshots(rows, metric);
    // Level-aware derived ratios: under campaign scope the flow-sum inside
    // computeDerivedMetrics would inflate numerator and denominator by each
    // metric's snapshot-day count (which skews the ratio when coverage differs
    // per metric). Compute from the same level-differenced totals the KPIs use;
    // followers is a channel-level metric absent under campaign scope, so
    // reachPerFollower is null there.
    const derivedOf = (rows: SnapshotLike[]) => {
      if (!useLevel) return computeDerivedMetrics(rows);
      const impressions = totalOf(rows, 'impressions', curBaselines);
      const likes = totalOf(rows, 'likes', curBaselines);
      const comments = totalOf(rows, 'comments', curBaselines);
      const shares = totalOf(rows, 'shares', curBaselines);
      return {
        engagementRate:
          impressions > 0 ? (likes + comments + shares) / impressions : null,
        reachPerFollower: null,
      };
    };

    const sparkOf = (rows: SnapshotLike[], metric: string) => {
      if (!useLevel) return buildSparkline(rows, metric, fromDate, toDate);
      const dayMap = buildPostSnapshotSeries(
        asPost(rows),
        curBaselines.get(metric) ?? EMPTY_BASE,
        metric,
        fromDate,
        toDate,
        0
      );
      return Object.entries(dayMap).map(([date, value]) => ({ date, value }));
    };

    const metrics = [...new Set(snapshots.map((s) => s.metric))].filter(
      isKnownMetric
    );

    const { windowSize, prevFromDate, prevToDate } =
      this.getPreviousDisplayWindow(fromDate, toDate);

    const kpis: KpiItem[] = metrics.map((metric) => {
      const def = getMetricDef(metric);
      const total = totalOf(snapshots, metric, curBaselines);
      const previousTotal = compare
        ? totalOf(previousSnapshots, metric, prevBase)
        : null;
      const percentageChange = computePercentageChange(
        total,
        previousTotal,
        def.format
      );

      return {
        metric,
        label: def.label,
        format: def.format,
        total,
        previousTotal,
        percentageChange,
        sparkline: sparkOf(snapshots, metric),
      };
    });

    const byChannel: ByChannelItem[] = dbIntegrations.map((int) => {
      const channelSnapshots = snapshots.filter(
        (s) => s.integrationId === int.id
      );
      const channelKpis = metrics.map((metric) => {
        const def = getMetricDef(metric);
        const total = totalOf(channelSnapshots, metric, curBaselines);
        const previousTotal = compare
          ? totalOf(
              previousSnapshots.filter((s) => s.integrationId === int.id),
              metric,
              prevBase
            )
          : null;
        const percentageChange = computePercentageChange(
          total,
          previousTotal,
          def.format
        );
        return {
          metric,
          label: def.label,
          format: def.format,
          total,
          previousTotal,
          percentageChange,
        };
      });

      return {
        integrationId: int.id,
        name: int.name,
        identifier: int.providerIdentifier,
        providerName: this.integrationManager.getSocialProviderName(
          int.providerIdentifier
        ),
        picture: int.picture,
        kpis: channelKpis,
        // 6.2 — per-channel engagement rate / reach-per-follower so a small
        // channel can be compared fairly against a large one.
        derived: derivedOf(channelSnapshots),
      };
    });

    const primaryMetric = metrics[0] || 'impressions';
    const platformBreakup: Record<string, number> = {};
    for (const int of dbIntegrations) {
      const intSnapshots = snapshots.filter((s) => s.integrationId === int.id);
      const total = totalOf(intSnapshots, primaryMetric, curBaselines);
      if (total > 0) {
        platformBreakup[int.providerIdentifier] =
          (platformBreakup[int.providerIdentifier] || 0) + total;
      }
    }

    const result: AnalyticsOverviewResponse = {
      range: { from, to },
      kpis,
      series: (() => {
        // Level-aware series builders under campaign scope; the channel path
        // keeps calling buildSeries/buildPrevMap unchanged (byte-identical).
        const buildCampaignSeries = (): Record<string, MetricSeries[]> => {
          const out: Record<string, MetricSeries[]> = {};
          for (const m of [
            ...new Set(snapshots.map((sn) => sn.metric)),
          ].filter(isKnownMetric)) {
            const dayMap = buildPostSnapshotSeries(
              asPost(snapshots),
              curBaselines.get(m) ?? EMPTY_BASE,
              m,
              fromDate,
              toDate,
              0
            );
            out[m] = Object.entries(dayMap).map(([date, value]) => ({
              date,
              value,
            }));
          }
          return out;
        };
        const buildCampaignPrevMap = (
          prevFrom: Date,
          prevTo: Date,
          offset: number
        ): Record<string, Record<string, number>> => {
          const out: Record<string, Record<string, number>> = {};
          for (const m of [
            ...new Set(previousSnapshots.map((sn) => sn.metric)),
          ].filter(isKnownMetric)) {
            out[m] = buildPostSnapshotSeries(
              asPost(previousSnapshots),
              prevBase.get(m) ?? EMPTY_BASE,
              m,
              prevFrom,
              prevTo,
              offset
            );
          }
          return out;
        };

        const s = useLevel
          ? buildCampaignSeries()
          : buildSeries(snapshots, fromDate, toDate);
        if (compare && previousSnapshots.length > 0) {
          const dateOffset = windowSize + 1;
          const prevMap = useLevel
            ? buildCampaignPrevMap(prevFromDate, prevToDate, dateOffset)
            : buildPrevMap(
                previousSnapshots,
                prevFromDate,
                prevToDate,
                dateOffset
              );
          for (const [metric, points] of Object.entries(s)) {
            const prevMetric = prevMap[metric];
            if (!prevMetric) continue;
            for (const point of points) {
              point.previousValue = prevMetric[point.date] || 0;
            }
          }
        }
        // 6.1 — the campaign series can span past the post-snapshot retention
        // window (weekly rollup rows beyond it); label each point's granularity
        // so charts render the daily/weekly seam. Unscoped org overview stays
        // unlabeled.
        if (scope === 'campaign-posts') {
          for (const points of Object.values(s)) {
            tagSeriesGranularity(points);
          }
        }
        return s;
      })(),
      byChannel,
      breakdown: {
        byPlatform: Object.entries(platformBreakup).map(
          ([identifier, value]) => ({
            identifier,
            providerName: this.integrationManager.getSocialProviderName(identifier),
            value,
          })
        ),
      },
      // 6.2 — org-wide derived ratios over all channels' snapshots.
      derived: derivedOf(snapshots),
      ...(scope ? { scope } : {}),
    };

    result.groups = buildMetricGroups({
      snapshots,
      previousSnapshots,
      integrations: dbIntegrations,
      compare,
      fromDate,
      toDate,
      previousFromDate: prevFromDate,
      previousToDate: prevToDate,
      ...groupActivity,
      totalOf: (rows, metric, previous) =>
        totalOf(rows, metric, previous ? prevBase : curBaselines),
      seriesOf: (rows, metric, previous) => {
        const start = previous ? prevFromDate : fromDate;
        const end = previous ? prevToDate : toDate;
        const offset = previous ? windowSize + 1 : 0;
        if (useLevel) {
          const base = previous ? prevBase : curBaselines;
          return Object.entries(
            buildPostSnapshotSeries(
              asPost(rows), base.get(metric) ?? EMPTY_BASE, metric, start, end, offset
            )
          ).map(([date, value]) => ({ date, value }));
        }
        return Object.entries(
          buildFilledDayMap(rows, metric, start, end, getMetricDef(metric).kind, offset)
        ).map(([date, value]) => ({ date, value }));
      },
    });

    return result;
  }

  // Campaign-scoped overview (1.3): sources rows from PostAnalyticsSnapshot via
  // Post.campaignId (no channel AnalyticsSnapshot merge, no live fallback). The
  // channel set for byChannel/breakdown is derived from the campaign's own post
  // snapshots and published-post activity when no explicit integration filter is passed.
  private async computeCampaignOverview(
    org: Organization,
    from: string,
    to: string,
    fromDate: Date,
    toDate: Date,
    snapshotFromDate: Date,
    snapshotToDate: Date,
    integrations: string[],
    campaignIds: string[],
    compare: boolean
  ): Promise<AnalyticsOverviewResponse> {
    // KAN-1409: resolve a supplied filter to active, org-owned channels BEFORE
    // any campaign read — the same rule the metric/day/posts reads use
    // (KAN-1143). Raw ids made the KPIs and metric groups count a
    // disabled/deleted channel's rows while byChannel/breakdown (resolved
    // through getIntegrations) omitted the channel.
    const filterIntegrations = integrations.length
      ? await this.getIntegrations(org.id, integrations)
      : [];
    const filterIds = campaignChannelFilter(
      integrations,
      filterIntegrations.map((i) => i.id)
    );

    // A supplied filter that resolves to nothing is an empty overview, never the
    // whole campaign (KAN-1143/KAN-1409). Assemble it without any campaign read
    // so the shape (including zeroed metric groups) matches a campaign whose
    // selected channels have no data — group drill-downs return zeros, not 404.
    if (filterIds !== undefined && filterIds.length === 0) {
      return this.assembleOverview(
        from,
        to,
        fromDate,
        toDate,
        [],
        [],
        [],
        compare,
        'campaign-posts'
      );
    }

    const snapshots: SnapshotLike[] =
      await this.analyticsRepository.getPostSnapshotsByCampaigns(
        org.id,
        campaignIds,
        snapshotFromDate,
        snapshotToDate,
        filterIds
      );

    // R1.4: per-post baseline = level just before the window, so KPI totals are
    // true window deltas rather than the cumulative running total. `before` is a
    // @db.Date bound, so it must be the UTC window start.
    const baselines = await this.getCampaignBaselines(
      org.id,
      campaignIds,
      snapshotFromDate,
      filterIds
    );

    let previousSnapshots: SnapshotLike[] = [];
    let prevBaselines = new Map<string, Map<string, number>>();
    const {
      prevFromDate: prevSnapshotFromDate,
      prevToDate: prevSnapshotToDate,
    } = this.getPreviousSnapshotWindow(snapshotFromDate, snapshotToDate);
    const {
      prevFromDate: prevDisplayFromDate,
      prevToDate: prevDisplayToDate,
    } = this.getPreviousDisplayWindow(fromDate, toDate);
    if (compare) {
      previousSnapshots =
        await this.analyticsRepository.getPostSnapshotsByCampaigns(
          org.id,
          campaignIds,
          prevSnapshotFromDate,
          prevSnapshotToDate,
          filterIds
        );
      prevBaselines = await this.getCampaignBaselines(
        org.id,
        campaignIds,
        prevSnapshotFromDate,
        filterIds
      );
    }

    const [publishedPosts, previousPublishedPosts] = await Promise.all([
      this.analyticsRepository.getPublishedPostActivity(
        org.id, filterIds || [], fromDate, toDate, campaignIds
      ),
      compare
        ? this.analyticsRepository.getPublishedPostActivity(
            org.id, filterIds || [], prevDisplayFromDate, prevDisplayToDate, campaignIds
          )
        : Promise.resolve([]),
    ]);

    // A supplied filter already resolved to its active channels above; only an
    // omitted filter derives the channel set from the campaign's own rows.
    const derivedIds = filterIds ?? [
      ...new Set(
        [...snapshots, ...publishedPosts, ...previousPublishedPosts].map(
          (row) => row.integrationId
        )
      ),
    ];
    const dbIntegrations = filterIds
      ? filterIntegrations
      : derivedIds.length
        ? await this.getIntegrations(org.id, derivedIds)
        : [];

    return this.assembleOverview(
      from,
      to,
      fromDate,
      toDate,
      dbIntegrations,
      snapshots,
      previousSnapshots,
      compare,
      'campaign-posts',
      baselines,
      prevBaselines,
      {
        ...EMPTY_GROUP_ACTIVITY,
        publishedPosts,
        previousPublishedPosts,
      }
    );
  }

  // R1.4/R1.5 shared baseline reader. Returns metric → (postId → level just
  // before `before`). The pure helpers take a per-metric `Map<postId, number>`,
  // so callers select `baselines.get(metric)` for the metric being aggregated —
  // a post's baseline is correctly metric-specific.
  private async getCampaignBaselines(
    orgId: string,
    campaignIds: string[],
    before: Date,
    integrationIds?: string[]
  ): Promise<Map<string, Map<string, number>>> {
    const rows =
      await this.analyticsRepository.getLatestPostSnapshotsBeforeByCampaigns(
        orgId,
        campaignIds,
        before,
        integrationIds
      );
    const byMetric = new Map<string, Map<string, number>>();
    for (const r of rows) {
      let m = byMetric.get(r.metric);
      if (!m) {
        m = new Map<string, number>();
        byMetric.set(r.metric, m);
      }
      m.set(r.postId, r.value);
    }
    return byMetric;
  }

  async getChannel(
    org: Organization,
    integrationId: string,
    from: string,
    to: string,
    compare: boolean
  ) {
    const overview = await this.getOverview(
      org,
      from,
      to,
      [integrationId],
      compare
    );
    const channelInfo = await this.getIntegrations(org.id, [integrationId]);
    const integration = channelInfo[0];

    return {
      ...overview,
      integrationId,
      name: integration?.name || '',
      identifier: integration?.providerIdentifier || '',
      providerName: integration?.providerIdentifier
        ? this.integrationManager.getSocialProviderName(
            integration.providerIdentifier
          )
        : 'Unavailable platform',
      picture: integration?.picture || null,
    };
  }

  private isValidTimezone(timezone: string): boolean {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: timezone });
      return true;
    } catch {
      return false;
    }
  }

  async getPosts(
    org: Organization,
    from: string,
    to: string,
    integrationIds: string[],
    sort?: string,
    dir?: string,
    page?: number,
    limit?: number,
    opts: { campaignIds?: string[]; timezone?: string } = {}
  ) {
    const campaignIds = opts.campaignIds ?? [];
    const scoped = campaignIds.length > 0;
    const timeZone =
      opts.timezone && this.isValidTimezone(opts.timezone)
        ? opts.timezone
        : 'UTC';
    const fromDate = dayjs.tz(from, timeZone).startOf('day').toDate();
    const toDate = dayjs.tz(to, timeZone).endOf('day').toDate();
    const snapshotFromDate = dayjs.utc(from).startOf('day').toDate();
    const snapshotToDate = dayjs.utc(to).endOf('day').toDate();

    const dbIntegrations =
      scoped && !integrationIds.length
        ? []
        : await this.getIntegrations(org.id, integrationIds);
    const ids = dbIntegrations.map((i) => i.id);
    // Under campaign scope the post list/metrics/count come from the
    // campaign-scoped repo reads (Post.campaignId); an explicit integration
    // filter, if any, narrows the metric snapshots. No live fallback here (the
    // posts path never had one).
    // KAN-1143: a supplied filter that resolves to no active org channel is []
    // (match nothing), not undefined (match the whole campaign).
    const filterIds = campaignChannelFilter(integrationIds, ids);

    // A stale/foreign/mistyped channel id must yield an empty campaign post
    // list, not the unfiltered campaign (KAN-1143).
    if (scoped && filterIds !== undefined && filterIds.length === 0) {
      return { posts: [], total: 0 };
    }

    const postSnapshots = scoped
      ? await this.analyticsRepository.getPostSnapshotsByCampaigns(
          org.id,
          campaignIds,
          snapshotFromDate,
          snapshotToDate,
          filterIds
        )
      : await this.getPostSnapshots(
          org.id,
          ids,
          snapshotFromDate,
          snapshotToDate
        );

    // Post-snapshot values are cumulative lifetime LEVELS (R1.2), so a post's
    // per-metric number is its LAST level in the window — never the sum of its
    // snapshot rows (which inflates by the number of snapshot days and biases
    // sort toward older posts). Rows arrive date-ascending, so last write wins.
    const postMetrics: Record<string, Record<string, number>> = {};
    for (const snap of postSnapshots) {
      if (!postMetrics[snap.postId]) postMetrics[snap.postId] = {};
      postMetrics[snap.postId][snap.metric] = snap.value;
    }

    const p = Math.max(1, page || 1);
    const l = Math.min(100, Math.max(1, limit || 20));

    const hasValidSort = sort && isKnownMetric(sort);

    const posts = scoped
      ? await this.analyticsRepository.getPostsByCampaigns(
          org.id,
          campaignIds,
          fromDate,
          toDate,
          hasValidSort ? undefined : (p - 1) * l,
          hasValidSort ? undefined : l,
          snapshotFromDate,
          snapshotToDate,
          dir === 'asc' ? 'asc' : 'desc',
          filterIds
        )
      : await this.analyticsRepository.findPosts(
          org.id,
          ids,
          fromDate,
          toDate,
          hasValidSort ? undefined : (p - 1) * l,
          hasValidSort ? undefined : l,
          snapshotFromDate,
          snapshotToDate,
          dir === 'asc' ? 'asc' : 'desc'
        );

    const enriched = posts.map((p) => {
      const metrics = postMetrics[p.id] || {};
      return {
        postId: p.id,
        content: postPreviewText(p.content),
        integration: {
          id: p.integration.id,
          name: p.integration.name,
          identifier: p.integration.providerIdentifier,
          providerName: this.integrationManager.getSocialProviderName(
            p.integration.providerIdentifier
          ),
          picture: p.integration.picture,
        },
        publishedAt: p.publishDate.toISOString(),
        publishedEarlier: p.publishDate < fromDate,
        metrics,
      };
    });

    if (hasValidSort) {
      enriched.sort((a, b) => {
        const aVal = (a.metrics as any)[sort!] || 0;
        const bVal = (b.metrics as any)[sort!] || 0;
        return dir === 'asc' ? aVal - bVal : bVal - aVal;
      });
    }

    const total = scoped
      ? await this.analyticsRepository.countPostsByCampaigns(
          org.id,
          campaignIds,
          fromDate,
          toDate,
          snapshotFromDate,
          snapshotToDate,
          filterIds
        )
      : await this.analyticsRepository.countPosts(
          org.id,
          ids,
          fromDate,
          toDate,
          snapshotFromDate,
          snapshotToDate
        );

    const paginated = hasValidSort
      ? enriched.slice((p - 1) * l, p * l)
      : enriched;

    return { posts: paginated, total };
  }

  async getPostDetail(org: Organization, postId: string, date?: string) {
    const post = await this.analyticsRepository.findPost(org.id, postId);

    if (!post) throw new NotFoundException('Post not found');

    const daysBack = Math.max(1, Math.min(365, parseInt(date || '30', 10) || 30));
    // Snapshot reads are @db.Date (UTC calendar days).
    const toDate = dayjs.utc().endOf('day').toDate();
    const fromDate = dayjs
      .utc()
      .subtract(daysBack, 'day')
      .startOf('day')
      .toDate();
    let snapshots = await this.analyticsRepository.getPostDetailSnapshots(org.id, postId, fromDate, toDate);

    if (snapshots.length === 0) {
      const failureKey = postAnalyticsFailureKey(org.id, postId, daysBack);
      let recentFailure: string | null | undefined;
      try {
        recentFailure = await ioRedis.get(failureKey);
      } catch {
        recentFailure = undefined;
      }
      if (!recentFailure) {
        try {
          const postAnalytics = await this.postsService.checkPostAnalytics(
            org.id,
            postId,
            daysBack
          );
          if (
            postAnalytics &&
            !('missing' in postAnalytics) &&
            Array.isArray(postAnalytics) &&
            postAnalytics.length > 0
          ) {
            const providerData = { [post.integrationId]: postAnalytics };
            const integrationMap = {
              [post.integrationId]: post.integration.providerIdentifier,
            };
            const liveRows = this.liveFallback.convertLiveToSnapshots(
              providerData,
              org.id,
              integrationMap,
              fromDate,
              toDate,
              true,
            );
            if (liveRows.length > 0) {
              snapshots = liveRows.map((r) => ({
                ...r,
                id: '',
                postId,
                createdAt: new Date(),
                integration: {} as any,
              }));
            }
          }
        } catch (err) {
          try {
            await ioRedis.set(
              failureKey,
              '1',
              'EX',
              postAnalyticsFailureTtlSeconds()
            );
          } catch {
            // Best-effort backoff marker.
          }
          this._logger.error(`getPostDetail live-fallback failed for post ${postId}: ${(err as Error)?.message}`);
        }
      }
    }

    const metrics: Record<string, MetricSeries[]> = {};
    for (const snap of snapshots) {
      if (!metrics[snap.metric]) metrics[snap.metric] = [];
      metrics[snap.metric].push({
        // Snapshot rows are UTC days (`@db.Date`).
        date: dayjs.utc(snap.date).format('YYYY-MM-DD'),
        value: snap.value,
      });
    }

    return {
      postId: post.id,
      content: post.content,
      integration: {
        id: post.integration.id,
        name: post.integration.name,
        identifier: post.integration.providerIdentifier,
        providerName: this.integrationManager.getSocialProviderName(
          post.integration.providerIdentifier
        ),
        picture: post.integration.picture,
      },
      publishedAt: post.publishDate.toISOString(),
      metrics,
    };
  }

  // ── 6.7: on-demand channel refresh ──
  // Calls the SAME IntegrationService.checkAnalytics the live fallback uses (its
  // integration:* ioRedis cache still applies) and persists the returned series
  // through the SAME upsert the daily sweep uses, so a refresh is durable — not
  // a cosmetic one-off read. Skip only the failure backoff so the KAN-97 marker
  // cannot block manual recovery for its 10-minute window; do NOT force a token
  // refresh, or healthy static-token channels would be disconnected. Provider
  // errors are surfaced (not swallowed) so the controller returns an HTTP error
  // the frontend can toast.
  async refreshChannel(org: Organization, integrationId: string) {
    const [integration] = await this.analyticsRepository.getIntegrations(
      org.id,
      [integrationId]
    );
    if (!integration) {
      throw new NotFoundException('Integration not found');
    }

    let data;
    try {
      data = await this.integrationService.checkAnalytics(
        org,
        integrationId,
        String(REFRESH_WINDOW_DAYS),
        false,
        true
      );
    } catch (err) {
      // Provider/token failures surface as a 502 (frontend toast) rather than a
      // 500 — the request itself was well-formed.
      throw new BadGatewayException(
        `Failed to refresh analytics: ${(err as Error)?.message || 'provider error'}`
      );
    }

    // Snapshot rows are @db.Date (UTC calendar days); refresh the UTC day window.
    const fromDate = dayjs
      .utc()
      .subtract(REFRESH_WINDOW_DAYS, 'day')
      .startOf('day')
      .toDate();
    const toDate = dayjs.utc().endOf('day').toDate();

    const rows = this.liveFallback.convertLiveToSnapshots(
      { [integrationId]: Array.isArray(data) ? data : [] },
      org.id,
      { [integrationId]: integration.providerIdentifier },
      fromDate,
      toDate,
      true
    );

    // R4.2: chunked concurrency instead of ~240 sequential upserts per click.
    const CHUNK = 20;
    for (let i = 0; i < rows.length; i += CHUNK) {
      await Promise.all(
        rows
          .slice(i, i + CHUNK)
          .map((row) => this.analyticsRepository.upsertChannelSnapshot(row))
      );
    }

    return { integrationId, refreshed: true, persisted: rows.length };
  }

  // ── 6.6: data-health panel (trust surface) ──
  // Per integration: analytics support, recent data coverage, collection lag,
  // and connection state. Disabled rows are included only on this health surface.
  async getDataHealth(org: Organization): Promise<DataHealthItem[]> {
    const integrations = await this.integrationService.getIntegrationsHealth(
      org.id
    );
    if (integrations.length === 0) return [];

    const supportingIds = new Set(
      this.liveFallback.analyticsSupportingIds(integrations)
    );

    const from = dayjs
      .utc()
      .subtract(HEALTH_WINDOW_DAYS - 1, 'day')
      .startOf('day')
      .toDate();
    const to = dayjs.utc().endOf('day').toDate();
    const ids = integrations.map((i) => i.id);

    const [coveragePairs, lastDates, lastSynced] = await Promise.all([
      this.analyticsRepository.checkCoverage(org.id, ids, from, to),
      this.analyticsRepository.getLastSnapshotDates(org.id, ids),
      this.analyticsRepository.getLastSyncedDates(org.id, ids, from),
    ]);

    // distinct dates present per integration in the window.
    const daysCovered: Record<string, number> = {};
    for (const pair of coveragePairs) {
      daysCovered[pair.integrationId] =
        (daysCovered[pair.integrationId] || 0) + 1;
    }

    const lastByInt: Record<string, Date> = {};
    for (const row of lastDates) {
      if (row.date) lastByInt[row.integrationId] = row.date;
    }

    const lastSyncedByInt: Record<string, Date> = {};
    for (const row of lastSynced) {
      if (row.createdAt) lastSyncedByInt[row.integrationId] = row.createdAt;
    }

    const staleCutoff = dayjs().subtract(48, 'hour');

    return integrations.map((int) => {
      const supportsAnalytics = supportingIds.has(int.id);
      const last = lastByInt[int.id] || null;
      const synced = lastSyncedByInt[int.id] || null;
      const coverage = supportsAnalytics
        ? (daysCovered[int.id] || 0) / HEALTH_WINDOW_DAYS
        : 0;
      const stale =
        supportsAnalytics && (!last || dayjs(last).isBefore(staleCutoff));

      return {
        integrationId: int.id,
        name: int.name,
        identifier: int.providerIdentifier,
        providerName: this.integrationManager.getSocialProviderName(
          int.providerIdentifier
        ),
        picture: int.picture,
        supportsAnalytics,
        lastSnapshotDate: last ? dayjs.utc(last).format('YYYY-MM-DD') : null,
        lastSyncedAt: synced ? dayjs(synced).toISOString() : null,
        coverage,
        stale,
        refreshNeeded: int.refreshNeeded,
        disabled: int.disabled,
      };
    });
  }
}
