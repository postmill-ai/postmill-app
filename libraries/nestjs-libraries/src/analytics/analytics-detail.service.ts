// Metric / day / channel drill-down reads extracted from analytics.service.ts
// (5.3). Behaviour-neutral: identical logic, injected with the repo +
// live-fallback it needs, using the pure aggregation helpers (no DI cycle).
// The facade delegates getMetricDetail/getDayDetail/getChannelMetric here.

import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { AnalyticsRepository } from '@postmill-ai/nestjs-libraries/database/prisma/analytics/analytics.repository';
import { isKnownMetric } from '@postmill-ai/nestjs-libraries/integrations/social/analytics.metrics';
import { Organization } from '@prisma/client';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import {
  AnalyticsMetricDetailResponse,
  MetricSeries,
  SnapshotLike,
} from './analytics.types';
import {
  aggregatePostSnapshotTotal,
  aggregateSnapshots,
  buildFilledDayMap,
  buildPostPercentDayLevels,
  buildPostSnapshotSeries,
  computePercentageChange,
  getMetricDef,
  PostSnapshotLike,
  rankPostSnapshotContributions,
  tagSeriesGranularity,
} from './analytics-aggregation';
import { AnalyticsLiveFallbackService } from './analytics-live-fallback';
import { IntegrationManager } from '@postmill-ai/nestjs-libraries/integrations/integration.manager';
import { campaignChannelFilter } from './analytics-scope';
import { postPreviewText } from './post-preview';

dayjs.extend(utc);

@Injectable()
export class AnalyticsDetailService {
  private readonly _logger = new Logger(AnalyticsDetailService.name);

  constructor(
    private analyticsRepository: AnalyticsRepository,
    private liveFallback: AnalyticsLiveFallbackService,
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

  private async getIntegrations(orgId: string, integrationIds: string[]) {
    return this.analyticsRepository.getIntegrations(orgId, integrationIds);
  }

  // AnalyticsSnapshot.date / PostAnalyticsSnapshot.date are @db.Date (UTC
  // calendar days). Snapshot reads therefore use UTC day windows; response
  // series still fill/label the requested calendar days using a local display
  // window, matching AnalyticsOverviewService (KAN-802).
  private getSnapshotWindow(from: string, to: string) {
    return {
      fromDate: dayjs.utc(from).startOf('day').toDate(),
      toDate: dayjs.utc(to).endOf('day').toDate(),
    };
  }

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

  // R1.5: per-post baseline (level just before `before`) for ONE metric under
  // campaign scope — Map<postId, value>. Missing (post, metric) ⇒ absent ⇒ the
  // level helpers treat it as baseline 0.
  private async postBaselines(
    orgId: string,
    campaignIds: string[],
    before: Date,
    integrationIds: string[] | undefined,
    metric: string
  ): Promise<Map<string, number>> {
    const rows =
      await this.analyticsRepository.getLatestPostSnapshotsBeforeByCampaigns(
        orgId,
        campaignIds,
        before,
        integrationIds
      );
    const map = new Map<string, number>();
    for (const r of rows) {
      if (r.metric === metric) map.set(r.postId, r.value);
    }
    return map;
  }

  async getMetricDetail(
    org: Organization,
    metric: string,
    from: string,
    to: string,
    integrationIds: string[],
    compare: boolean,
    opts: { campaignIds?: string[] } = {}
  ): Promise<AnalyticsMetricDetailResponse> {
    if (!isKnownMetric(metric)) {
      throw new NotFoundException(`Unknown metric: ${metric}`);
    }

    const campaignIds = opts.campaignIds ?? [];
    const scoped = campaignIds.length > 0;
    const def = getMetricDef(metric);
    const fromDate = dayjs(from).startOf('day').toDate();
    const toDate = dayjs(to).endOf('day').toDate();
    const { fromDate: snapshotFromDate, toDate: snapshotToDate } =
      this.getSnapshotWindow(from, to);
    let dbIntegrations =
      scoped && !integrationIds.length
        ? []
        : await this.getIntegrations(org.id, integrationIds);
    let ids = dbIntegrations.map((i) => i.id);
    // R1.6: the explicit channel filter captured BEFORE `ids` is reassigned to
    // the campaign's derived channel set, so the previous window is filtered by
    // the same explicit filter (or none) the current window used — matching
    // computeCampaignOverview, which passes the original filterIds both windows.
    // KAN-1143: a supplied filter that resolves to no active org channel is []
    // (match nothing), not undefined (match everything).
    const explicitFilter = campaignChannelFilter(integrationIds, ids);

    // R1.5: per-post baselines (level just before each window) for level-
    // semantics differencing under campaign scope. Single metric here, so a
    // plain Map<postId, value>.
    let baselines = new Map<string, number>();
    let prevBaselines = new Map<string, number>();

    // Level-aware aggregation strategy: campaign scope differences post-snapshot
    // levels against a baseline; the channel path is byte-identical.
    const sumOf = (rows: SnapshotLike[], base: Map<string, number>) =>
      scoped
        ? aggregatePostSnapshotTotal(
            rows as unknown as PostSnapshotLike[],
            base,
            metric
          )
        : aggregateSnapshots(rows, metric);
    const dayMapOf = (
      rows: SnapshotLike[],
      f: Date,
      t: Date,
      offset: number,
      base: Map<string, number>
    ) =>
      scoped
        ? buildPostSnapshotSeries(
            rows as unknown as PostSnapshotLike[],
            base,
            metric,
            f,
            t,
            offset
          )
        : buildFilledDayMap(rows, metric, f, t, def.kind, offset);

    let snapshots: SnapshotLike[];
    if (scoped) {
      // Campaign scope (1.3): post snapshots via Post.campaignId, no live
      // fallback. When no explicit channel filter is passed, derive the channel
      // set from the campaign's own snapshots.
      snapshots = await this.analyticsRepository.getPostSnapshotsByCampaigns(
        org.id, campaignIds, snapshotFromDate, snapshotToDate, explicitFilter
      );
      baselines = await this.postBaselines(
        org.id, campaignIds, snapshotFromDate, explicitFilter, metric
      );
      // Only an OMITTED filter derives channels from the rows. A supplied
      // filter that resolved to [] must stay empty (KAN-1143) — deriving here
      // would re-add every campaign channel.
      if (explicitFilter === undefined) {
        const derived = [...new Set(snapshots.map((s) => s.integrationId))];
        dbIntegrations = derived.length ? await this.getIntegrations(org.id, derived) : [];
        ids = dbIntegrations.map((i) => i.id);
      }
    } else {
      snapshots = await this.getSnapshots(
        org.id, ids, snapshotFromDate, snapshotToDate
      );
      snapshots = (await this.liveFallback.applyLiveFallbackIfNeeded(
        org, ids, dbIntegrations, fromDate, toDate, snapshots
      )).snapshots;
    }

    const {
      windowSize,
      prevFromDate: prevSnapshotFromDate,
      prevToDate: prevSnapshotToDate,
    } = this.getPreviousSnapshotWindow(snapshotFromDate, snapshotToDate);
    const {
      prevFromDate: prevDisplayFromDate,
      prevToDate: prevDisplayToDate,
    } = this.getPreviousDisplayWindow(fromDate, toDate);
    let previousSnapshots: any[] = [];
    if (compare) {
      if (scoped) {
        // R1.6: previous window uses explicitFilter (not the derived channel
        // set), matching the current window and computeCampaignOverview.
        previousSnapshots = (
          await this.analyticsRepository.getPostSnapshotsByCampaigns(
            org.id, campaignIds, prevSnapshotFromDate, prevSnapshotToDate, explicitFilter
          )
        ).filter((s) => s.metric === metric);
        prevBaselines = await this.postBaselines(
          org.id, campaignIds, prevSnapshotFromDate, explicitFilter, metric
        );
      } else {
        previousSnapshots = (
          await this.getSnapshots(
            org.id, ids, prevSnapshotFromDate, prevSnapshotToDate
          )
        ).filter((s) => s.metric === metric);

        previousSnapshots = (await this.liveFallback.applyLiveFallbackIfNeeded(
          org, ids, dbIntegrations, prevDisplayFromDate, prevDisplayToDate, previousSnapshots, metric
        )).snapshots;
      }
    }

    const metricSnapshots = snapshots.filter((s) => s.metric === metric);

    const total = sumOf(snapshots, baselines);
    const previousTotal = compare
      ? sumOf(previousSnapshots, prevBaselines)
      : null;
    const percentageChange = computePercentageChange(
      total,
      previousTotal,
      def.format
    );

    const currentMap = dayMapOf(snapshots, fromDate, toDate, 0, baselines);

    let prevOffsetMap: Record<string, number> = {};
    if (compare) {
      const dateOffset = windowSize + 1;
      prevOffsetMap = dayMapOf(
        previousSnapshots,
        prevDisplayFromDate,
        prevDisplayToDate,
        dateOffset,
        prevBaselines
      );
    }

    const series: MetricSeries[] = [];
    let cursor = dayjs(fromDate);
    const end = dayjs(toDate);
    while (cursor.isBefore(end) || cursor.isSame(end, 'day')) {
      const key = cursor.format('YYYY-MM-DD');
      series.push({
        date: key,
        value: currentMap[key] || 0,
        ...(compare ? { previousValue: prevOffsetMap[key] || 0 } : {}),
      });
      cursor = cursor.add(1, 'day');
    }

    // 6.1 — under campaign scope this series can span past the post-snapshot
    // retention window (weekly rollup rows beyond it); label each point's
    // granularity so charts render the daily/weekly seam.
    if (scoped) {
      tagSeriesGranularity(series);
    }

    const channelTotals: Record<string, number> = {};
    for (const int of dbIntegrations) {
      channelTotals[int.id] = sumOf(
        metricSnapshots.filter((s) => s.integrationId === int.id),
        baselines
      );
    }

    const totalValue =
      Object.values(channelTotals).reduce((a, b) => a + b, 0) || 1;

    const byChannel = dbIntegrations.map((int) => {
      const channelTotal = channelTotals[int.id] || 0;
      const channelPrevSnapshots = compare
        ? previousSnapshots.filter((s) => s.integrationId === int.id)
        : [];
      const channelPrevious = compare
        ? sumOf(channelPrevSnapshots, prevBaselines)
        : null;
      return {
        integrationId: int.id,
        name: int.name,
        identifier: int.providerIdentifier,
        providerName: this.integrationManager.getSocialProviderName(
          int.providerIdentifier
        ),
        picture: int.picture,
        value: channelTotal,
        percentageChange: computePercentageChange(
          channelTotal,
          channelPrevious,
          def.format
        ),
        share: Math.round((channelTotal / totalValue) * 10000) / 100,
      };
    });

    let topPosts: any[] = [];
    try {
      // Secondary, best-effort list. Under campaign scope it is scoped to the
      // selected campaigns as well as their derived channels — a channel-only
      // read would leak sibling campaigns that share the channel.
      // Post snapshots are cumulative lifetime LEVELS, so rank distinct posts
      // by their in-window contribution against the pre-window baseline
      // (absent ⇒ 0) instead of by raw lifetime value. Percent metrics rank by
      // their latest level, matching aggregatePostSnapshotTotal.
      let topPostsSnapshots: Awaited<
        ReturnType<AnalyticsRepository['getMetricDetailTopPosts']>
      >;
      let topPostBaselines: Map<string, number>;
      if (scoped) {
        topPostBaselines = baselines;
        topPostsSnapshots = await this.analyticsRepository.getMetricDetailTopPosts(
          org.id, ids, metric, snapshotFromDate, snapshotToDate, campaignIds
        );
      } else {
        const [rows, baselineRows] = await Promise.all([
          this.analyticsRepository.getMetricDetailTopPosts(
            org.id, ids, metric, snapshotFromDate, snapshotToDate
          ),
          this.analyticsRepository.getLatestPostSnapshotsBeforeByIntegrations(
            org.id, ids, metric, snapshotFromDate
          ),
        ]);
        topPostsSnapshots = rows;
        topPostBaselines = new Map(
          baselineRows.map((row) => [row.postId, row.value])
        );
      }
      topPosts = rankPostSnapshotContributions(
        topPostsSnapshots,
        topPostBaselines,
        metric
      )
        .slice(0, 10)
        .map(({ row, value }) => ({
          postId: row.postId,
          content: postPreviewText(row.post?.content),
          publishedAt: row.post?.publishDate?.toISOString() || '',
          value,
          integrationId: row.integrationId,
        }));
    } catch (err) {
      this._logger.error(`getMetricDetail top-posts fallback: ${(err as Error)?.message}`);
    }

    const movers: { up: any[]; down: any[] } = { up: [], down: [] };
    if (compare) {
      const changes = dbIntegrations.map((int) => {
        const currentVal = sumOf(
          metricSnapshots.filter((s) => s.integrationId === int.id),
          baselines
        );
        const prevVal = sumOf(
          previousSnapshots.filter((s) => s.integrationId === int.id),
          prevBaselines
        );
        const pctChange = computePercentageChange(
          currentVal,
          prevVal,
          def.format
        );
        return {
          integrationId: int.id,
          name: int.name,
          identifier: int.providerIdentifier,
          providerName: this.integrationManager.getSocialProviderName(
            int.providerIdentifier
          ),
          picture: int.picture,
          value: currentVal,
          previousValue: prevVal,
          percentageChange: pctChange,
        };
      });

      changes.sort(
        (a, b) => (b.percentageChange || 0) - (a.percentageChange || 0)
      );
      movers.up = changes
        .filter((c) => (c.percentageChange || 0) > 0)
        .slice(0, 3);
      movers.down = changes
        .filter((c) => (c.percentageChange || 0) < 0)
        .reverse()
        .slice(0, 3);
    }

    return {
      metric,
      label: def.label,
      format: def.format,
      total,
      previousTotal,
      percentageChange,
      series,
      byChannel,
      topPosts,
      movers,
    };
  }

  // Weekly digest top-post selection (6.9): post snapshots are cumulative
  // lifetime levels, so ordering by raw `value` ranks an old post by its
  // lifetime total. Rank distinct posts by their in-window contribution
  // instead, using the latest pre-window level as the baseline (absent ⇒ 0).
  // Rows keep their `post` relation so callers can render the title; `value` is
  // replaced with the contribution.
  async getTopPostContributions(
    orgId: string,
    integrationIds: string[],
    metric: string,
    from: Date,
    to: Date,
    take = 10
  ) {
    if (integrationIds.length === 0) return [];
    // Snapshot rows are UTC days (`@db.Date`), and the weekly digest passes
    // UTC window boundaries. Bound the read on UTC days too so a non-UTC
    // server cannot pull the partial current day into the ranking or shift
    // the pre-window baseline.
    const fromDate = dayjs.utc(from).startOf('day').toDate();
    const toDate = dayjs.utc(to).endOf('day').toDate();
    const [rows, baselineRows] = await Promise.all([
      this.analyticsRepository.getDayPostSnapshots(
        orgId,
        integrationIds,
        metric,
        fromDate,
        toDate
      ),
      this.analyticsRepository.getLatestPostSnapshotsBeforeByIntegrations(
        orgId,
        integrationIds,
        metric,
        fromDate
      ),
    ]);
    const baselines = new Map<string, number>();
    for (const row of baselineRows) {
      baselines.set(row.postId, row.value);
    }
    return rankPostSnapshotContributions(rows, baselines, metric)
      .slice(0, Math.max(0, take))
      .map(({ row, value }) => ({ ...row, value }));
  }

  async getDayDetail(
    org: Organization,
    date: string,
    metric: string,
    integrationIds: string[],
    opts: { campaignIds?: string[]; from?: string; to?: string } = {}
  ) {
    if (!isKnownMetric(metric)) {
      throw new NotFoundException(`Unknown metric: ${metric}`);
    }

    const campaignIds = opts.campaignIds ?? [];
    const scoped = campaignIds.length > 0;
    const dateStart = dayjs(date).startOf('day').toDate();
    const dateEnd = dayjs(date).endOf('day').toDate();
    // Unscoped snapshot/day reads use UTC days (`@db.Date`). Campaign scope
    // keeps integration's day-only local-bound contract (KAN-1416).
    const snapshotDateStart = dayjs.utc(date).startOf('day').toDate();
    const snapshotDateEnd = dayjs.utc(date).endOf('day').toDate();
    let dbIntegrations =
      scoped && !integrationIds.length
        ? []
        : await this.getIntegrations(org.id, integrationIds);
    let ids = dbIntegrations.map((i) => i.id);

    const explicitFilter = campaignChannelFilter(integrationIds, ids);
    const def = getMetricDef(metric);
    // Percent day values are carried levels, so their post set is the SERIES
    // window's, not the clicked day's. The dashboard passes the chart's
    // from/to; without them we keep the old day-only behaviour for API
    // back-compat. Count metrics ignore the window (their day delta needs only
    // the clicked day and its baseline).
    // Percent chart series rows are read as UTC snapshot days, so the drill
    // window and its UTC day keys must use the same UTC boundaries on a
    // non-UTC host.
    const seriesFrom = opts.from
      ? dayjs.utc(opts.from).startOf('day').toDate()
      : snapshotDateStart;
    const seriesTo = opts.to
      ? dayjs.utc(opts.to).endOf('day').toDate()
      : snapshotDateEnd;
    const percentSeriesWindow =
      scoped && def.format === 'percent' && !!opts.from && !!opts.to;

    // `valueRows` feeds day total + byChannel. Unscoped = channel
    // AnalyticsSnapshot (true dailies — summed as-is); campaign scope = post
    // snapshots via Post.campaignId (LEVELS — R1.5-differenced against the level
    // just before this day so the drilled day-value is a delta, not the running
    // total). Channel metrics are not campaign-attributable, so they're excluded.
    let valueRows: {
      integrationId: string;
      postId?: string;
      value: number;
      date?: Date;
      metric?: string;
    }[];
    let postSnapshots: Awaited<
      ReturnType<AnalyticsRepository['getDayPostSnapshots']>
    >;
    let dayBaselines = new Map<string, number>();
    let windowRows: PostSnapshotLike[] | undefined;
    let windowBaselines = new Map<string, number>();
    if (scoped) {
      const campaignRows = (
        await this.analyticsRepository.getPostSnapshotsByCampaigns(
          org.id,
          campaignIds,
          percentSeriesWindow ? seriesFrom : dateStart,
          percentSeriesWindow ? seriesTo : dateEnd,
          explicitFilter
        )
      ).filter((s) => s.metric === metric);
      if (percentSeriesWindow) {
        // Seeding from before the chart window mirrors buildPostSnapshotSeries.
        windowRows = campaignRows;
        windowBaselines = await this.postBaselines(
          org.id, campaignIds, seriesFrom, explicitFilter, metric
        );
      } else {
        dayBaselines = await this.postBaselines(
          org.id, campaignIds, dateStart, explicitFilter, metric
        );
      }
      // KAN-1143: derive channels only when the filter was omitted; a supplied
      // filter with no resolved channels stays [] and reads nothing.
      if (explicitFilter === undefined && !ids.length) {
        const derived = [...new Set(campaignRows.map((s) => s.integrationId))];
        dbIntegrations = derived.length ? await this.getIntegrations(org.id, derived) : [];
        ids = dbIntegrations.map((i) => i.id);
      }
      valueRows = campaignRows;
      // Secondary post list keeps content via the day post read, scoped to the
      // selected campaigns as well as their derived channels — a channel-only
      // read would leak sibling campaigns that share the channel.
      const dayPostStart = percentSeriesWindow ? snapshotDateStart : dateStart;
      const dayPostEnd = percentSeriesWindow ? snapshotDateEnd : dateEnd;
      postSnapshots = ids.length
        ? await this.analyticsRepository.getDayPostSnapshots(
            org.id, ids, metric, dayPostStart, dayPostEnd, campaignIds
          )
        : [];
    } else {
      const [snapshots, ps] = await Promise.all([
        this.analyticsRepository.getDayAnalyticsSnapshots(
          org.id, ids, metric, snapshotDateStart, snapshotDateEnd
        ),
        this.analyticsRepository.getDayPostSnapshots(
          org.id, ids, metric, snapshotDateStart, snapshotDateEnd
        ),
      ]);
      valueRows = snapshots;
      postSnapshots = ps;
    }

    let totalValue: number;
    const channelTotals: Record<string, number> = {};
    if (scoped && def.format !== 'percent') {
      // Level differencing: this day's contribution = level − baseline, signed,
      // so a drilled day matches its point in buildPostSnapshotSeries.
      totalValue = 0;
      for (const row of valueRows) {
        const c = row.value - (dayBaselines.get(row.postId!) ?? 0);
        totalValue += c;
        channelTotals[row.integrationId] =
          (channelTotals[row.integrationId] || 0) + c;
      }
    } else if (def.format === 'percent') {
      // Percent metrics average, never sum/difference — both campaign levels
      // and unscoped channel dailies (two channels at 50% and 70% = 60%).
      // With the chart window available, reconstruct the chart's post set and
      // each post's last known level on or before this day; otherwise average
      // the day's rows (legacy day-only drill).
      const levels = scoped
        ? windowRows
          ? buildPostPercentDayLevels(
              windowRows,
              windowBaselines,
              metric,
              snapshotDateEnd
            )
          : valueRows.map((row) => ({
              postId: row.postId!,
              integrationId: row.integrationId,
              value: row.value,
            }))
        : valueRows.map((row) => ({
            postId: row.postId ?? '',
            integrationId: row.integrationId,
            value: row.value,
          }));
      totalValue = levels.length
        ? levels.reduce((a, b) => a + b.value, 0) / levels.length
        : 0;
      const perInt: Record<string, number[]> = {};
      for (const level of levels) {
        (perInt[level.integrationId] ||= []).push(level.value);
      }
      for (const [intId, vals] of Object.entries(perInt)) {
        channelTotals[intId] = vals.reduce((a, b) => a + b, 0) / vals.length;
      }
    } else {
      totalValue = valueRows.reduce((a, b) => a + b.value, 0);
      for (const snap of valueRows) {
        channelTotals[snap.integrationId] =
          (channelTotals[snap.integrationId] || 0) + snap.value;
      }
    }

    const byChannel = dbIntegrations.map((int) => ({
      integrationId: int.id,
      name: int.name,
      identifier: int.providerIdentifier,
      providerName: this.integrationManager.getSocialProviderName(
        int.providerIdentifier
      ),
      picture: int.picture,
      value: channelTotals[int.id] || 0,
    }));

    const posts = postSnapshots.map((snap) => {
      const int = dbIntegrations.find((i) => i.id === snap.integrationId);
      return {
        postId: snap.postId,
        content: postPreviewText((snap.post as any)?.content),
        integration: int
          ? {
              id: int.id,
              name: int.name,
              identifier: int.providerIdentifier,
              providerName: this.integrationManager.getSocialProviderName(
                int.providerIdentifier
              ),
              picture: int.picture,
            }
          : null,
        value: snap.value,
        publishedAt: (snap.post as any)?.publishDate?.toISOString() || '',
        metrics: { [metric]: snap.value },
      };
    });

    return {
      date,
      metric,
      format: def.format,
      value: totalValue,
      byChannel,
      posts,
    };
  }

  async getChannelMetric(
    org: Organization,
    integrationId: string,
    metric: string,
    from: string,
    to: string,
    compare: boolean
  ) {
    if (!isKnownMetric(metric)) {
      throw new NotFoundException(`Unknown metric: ${metric}`);
    }

    const def = getMetricDef(metric);
    const fromDate = dayjs(from).startOf('day').toDate();
    const toDate = dayjs(to).endOf('day').toDate();
    const { fromDate: snapshotFromDate, toDate: snapshotToDate } =
      this.getSnapshotWindow(from, to);
    const dbIntegrations = await this.getIntegrations(org.id, [integrationId]);
    if (dbIntegrations.length === 0) {
      throw new NotFoundException('Integration not found');
    }

    let snapshots: SnapshotLike[] = await this.analyticsRepository.getChannelAnalyticsSnapshots(
      org.id, integrationId, metric, snapshotFromDate, snapshotToDate
    );

    snapshots = (await this.liveFallback.applyLiveFallbackIfNeeded(
      org, [integrationId], dbIntegrations, fromDate, toDate, snapshots, metric
    )).snapshots;

    const {
      windowSize,
      prevFromDate: prevSnapshotFromDate,
      prevToDate: prevSnapshotToDate,
    } = this.getPreviousSnapshotWindow(snapshotFromDate, snapshotToDate);
    const {
      prevFromDate: prevDisplayFromDate,
      prevToDate: prevDisplayToDate,
    } = this.getPreviousDisplayWindow(fromDate, toDate);
    const dateOffset = windowSize + 1;
    let previousSnapshots: any[] = [];
    if (compare) {
      previousSnapshots = await this.analyticsRepository.getChannelAnalyticsSnapshots(
        org.id, integrationId, metric, prevSnapshotFromDate, prevSnapshotToDate
      );

      previousSnapshots = (await this.liveFallback.applyLiveFallbackIfNeeded(
        org, [integrationId], dbIntegrations, prevDisplayFromDate, prevDisplayToDate, previousSnapshots, metric
      )).snapshots;
    }

    const dailyMap = buildFilledDayMap(
      snapshots,
      metric,
      fromDate,
      toDate,
      def.kind,
      0
    );

    let prevDailyMap: Record<string, number> = {};
    if (compare) {
      prevDailyMap = buildFilledDayMap(
        previousSnapshots,
        metric,
        prevDisplayFromDate,
        prevDisplayToDate,
        def.kind,
        dateOffset
      );
    }

    const series: MetricSeries[] = [];
    let cursor = dayjs(fromDate);
    const end = dayjs(toDate);
    while (cursor.isBefore(end) || cursor.isSame(end, 'day')) {
      const key = cursor.format('YYYY-MM-DD');
      series.push({
        date: key,
        value: dailyMap[key] || 0,
        ...(compare ? { previousValue: prevDailyMap[key] || 0 } : {}),
      });
      cursor = cursor.add(1, 'day');
    }

    const [postSnapshots, baselineRows] = await Promise.all([
      this.analyticsRepository.getChannelPostSnapshots(
        org.id, integrationId, metric, snapshotFromDate, snapshotToDate
      ),
      this.analyticsRepository.getLatestPostSnapshotsBeforeByIntegrations(
        org.id, [integrationId], metric, snapshotFromDate
      ),
    ]);

    // Post snapshots are cumulative lifetime LEVELS: rank distinct posts by
    // their in-window contribution against the pre-window baseline (absent ⇒ 0)
    // instead of by raw lifetime value.
    const topPostBaselines = new Map(
      baselineRows.map((row) => [row.postId, row.value])
    );
    const topPosts = rankPostSnapshotContributions(
      postSnapshots,
      topPostBaselines,
      metric
    )
      .slice(0, 10)
      .map(({ row, value }) => ({
        postId: row.postId,
        content: postPreviewText((row.post as any)?.content),
        publishedAt: (row.post as any)?.publishDate?.toISOString() || '',
        value,
      }));

    const dayTotals: Record<string, number> = {};
    for (const row of snapshots) {
      // Snapshot rows are UTC days (`@db.Date`); key them in UTC so a
      // UTC-midnight row never lands on the previous local day.
      const key = dayjs.utc(row.date).format('YYYY-MM-DD');
      dayTotals[key] = (dayTotals[key] || 0) + row.value;
    }
    const byDay = Object.entries(dayTotals).map(([date, value]) => ({
      date,
      value,
    }));

    return { series, topPosts, byDay };
  }
}
