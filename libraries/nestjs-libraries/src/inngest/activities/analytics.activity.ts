import { Injectable, Logger } from '@nestjs/common';
import { Integration } from '@prisma/client';
import { IntegrationManager } from '@postmill-ai/nestjs-libraries/integrations/integration.manager';
import { OrgProviderConfigManager } from '@postmill-ai/nestjs-libraries/integrations/org-provider-config.manager';
import { OrganizationService } from '@postmill-ai/nestjs-libraries/database/prisma/organizations/organization.service';
import { IntegrationService } from '@postmill-ai/nestjs-libraries/database/prisma/integrations/integration.service';
import { RefreshIntegrationService } from '@postmill-ai/nestjs-libraries/integrations/refresh.integration.service';
import { WebhooksService } from '@postmill-ai/nestjs-libraries/database/prisma/webhooks/webhooks.service';
import { WatchlistService } from '@postmill-ai/nestjs-libraries/database/prisma/watchlist/watchlist.service';
import { PROVIDER_CAPABILITIES } from '@postmill-ai/nestjs-libraries/integrations/social/provider-capabilities';
import {
  normalizeMetric,
  pickPostCounters,
  POST_COUNTER_METRICS,
  METRIC_REGISTRY,
  type MetricFormat,
} from '@postmill-ai/nestjs-libraries/integrations/social/analytics.metrics';
import dayjs from 'dayjs';
import isoWeek from 'dayjs/plugin/isoWeek';
import utc from 'dayjs/plugin/utc';
import { timer } from '@postmill-ai/helpers/utils/timer';
import { RefreshToken } from '@postmill-ai/nestjs-libraries/integrations/social.abstract';
import { decryptIntegrationTokens, decryptPostIntegrationTokens } from '@postmill-ai/nestjs-libraries/database/prisma/integrations/integration-token.utils';
import { OrgShortLinkSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/short-links/org-shortlink-settings.service';
import { ProviderResolutionService } from '@postmill-ai/nestjs-libraries/providers/provider-resolution.service';
import { EmailLogService } from '@postmill-ai/nestjs-libraries/database/prisma/emails/email-log.service';
import { NotificationService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification.service';
import { AnalyticsService } from '@postmill-ai/nestjs-libraries/analytics/analytics.service';
import {
  computePercentageChange,
  getRetentionDays,
} from '@postmill-ai/nestjs-libraries/analytics/analytics-aggregation';
import { stripHtmlTags } from '@postmill-ai/helpers/utils/strip.tags';
import { decodeHtmlEntities } from '@postmill-ai/helpers/utils/html.to.text';
import { isAnalyticsIncomplete } from '@postmill-ai/provider-kernel';
import { ChannelEgressService } from '@postmill-ai/nestjs-libraries/vpn/channel-egress.service';

dayjs.extend(isoWeek);
dayjs.extend(utc);

// A `type` (not an `interface`) because Inngest v4's `staticSchema<T>` requires
// `T extends Record<string, unknown>`, which interfaces don't satisfy.
export type ChannelSnapshotIntegrationRef = {
  id: string;
  organizationId: string;
};

// Pre-deploy events and memoized steps can still replay this full-row shape.
export type LegacyChannelSnapshotIntegration = {
  id: string;
  type: string;
  disabled: boolean;
  deletedAt: Date | null;
  providerIdentifier: string;
  providerVersion?: string | null;
  internalId: string;
  token: string;
  tokenExpiration?: Date | null;
  refreshToken: string;
  name: string;
  picture: string | null;
  rootInternalId: string;
  organizationId: string;
  providerConfigId?: string | null;
};

const CHANNEL_DAYS_BACK = 7;
const POST_SNAPSHOT_BATCH_SIZE = 500;
export const ANALYTICS_BACKFILL_TOTAL_DAYS = 90;

// Identity a short link is recorded with (ShortLink.provider/providerVersion).
// Config rows use the same identity, so this key maps a link group to the
// configuration that can actually query it.
function shortLinkKey(provider: string, version: string): string {
  return `${provider}@${version}`;
}

// 6.9: structured "your week in numbers" summary returned by buildWeeklySummary.
export interface WeeklyAnalyticsSummary {
  orgId: string;
  weekStart: Date;
  weekEnd: Date;
  metrics: {
    metric: string;
    label: string;
    // The metric's display format drives the change calculation: percentages
    // compare as point differences, everything else as relative change.
    format: MetricFormat;
    thisWeek: number;
    lastWeek: number;
    changePct: number | null;
  }[];
  topPost: { postId: string; title: string; metric: string; value: number } | null;
  bestChannel: { integrationId: string; name: string; total: number } | null;
  anomalyRecap: string | null;
  hasData: boolean;
}


@Injectable()
export class AnalyticsActivity {
  private readonly logger = new Logger(AnalyticsActivity.name);

  constructor(
    private readonly _analyticsService: AnalyticsService,
    private readonly _integrationManager: IntegrationManager,
    private readonly _orgProviderConfigManager: OrgProviderConfigManager,
    private readonly _organizationService: OrganizationService,
    private readonly _integrationService: IntegrationService,
    private readonly _refreshIntegrationService: RefreshIntegrationService,
    private readonly _webhooksService: WebhooksService,
    private readonly _watchlistService: WatchlistService,
    private readonly _shortLinkSettingsService: OrgShortLinkSettingsService,
    private readonly _resolution: ProviderResolutionService,
    private readonly _emailLogService: EmailLogService,
    private readonly _notificationService: NotificationService,
    private readonly _channelEgressService?: ChannelEgressService,
  ) {}

  // Analytics cron fetches (and the refresh they can trigger) are channel
  // egress, so they must use the channel VPN exactly like publishing does.
  private _runWithChannelEgress<T>(
    integration: LegacyChannelSnapshotIntegration | Integration,
    operation: () => Promise<T> | T
  ) {
    return this._channelEgressService
      ? this._channelEgressService.run(integration as Integration, operation)
      : operation();
  }

  async getAllOrganizationIds(): Promise<string[]> {
    const orgs = await this._organizationService.getAllIds();
    return orgs.map((o) => o.id);
  }

  async getChannelSnapshotIntegrationIds(
    orgId: string
  ): Promise<ChannelSnapshotIntegrationRef[]> {
    await this._orgProviderConfigManager.ensureFresh(orgId);

    const integrations = await this._integrationService.getIntegrationsList(
      orgId
    );
    return integrations
      .filter((i) => i.type === 'social' && !i.disabled && !i.deletedAt)
      .map(({ id, organizationId }) => ({ id, organizationId }));
  }

  async collectChannelSnapshots(
    orgId: string,
    daysBack: number = CHANNEL_DAYS_BACK
  ): Promise<void> {
    await this._orgProviderConfigManager.ensureFresh(orgId);

    const integrations = await this._integrationService.getIntegrationsList(
      orgId
    );
    const socialIntegrations = integrations.filter(
      (i) => i.type === 'social' && !i.disabled && !i.deletedAt
    );

    for (const integration of socialIntegrations) {
      await this.collectChannelSnapshotForIntegration(
        orgId,
        integration,
        daysBack
      );
    }
  }

  async collectChannelSnapshotForIntegration(
    orgId: string,
    integrationRef: ChannelSnapshotIntegrationRef | LegacyChannelSnapshotIntegration,
    daysBack: number = CHANNEL_DAYS_BACK
  ): Promise<void> {
    const integration =
      'type' in integrationRef
        ? integrationRef
        : decryptIntegrationTokens(
            await this._analyticsService.findIntegrationByIdRaw(
              integrationRef.id,
              orgId
            )
          );
    if (!integration) return;

    await this._orgProviderConfigManager.ensureFresh(orgId);

    if (
      integration.type !== 'social' ||
      integration.disabled ||
      integration.deletedAt
    ) {
      return;
    }

    const provider = this._integrationManager.getSocialIntegrationUnchecked(
      integration.providerIdentifier,
      integration.providerVersion ?? undefined
    );
    if (!provider?.analytics) return;

    let token = integration.token;
    if (
      integration.tokenExpiration &&
      dayjs(integration.tokenExpiration).isBefore(dayjs())
    ) {
      const refreshed = await this._runWithChannelEgress(integration, () =>
        this._refreshIntegrationService.refresh(integration as Integration)
      );
      if (!refreshed || !refreshed.accessToken) return;
      token = refreshed.accessToken;
      if (provider.refreshWait) {
        await timer(10000);
      }
    }

    const channelRows: {
      organizationId: string;
      integrationId: string;
      metric: string;
      value: number;
      date: Date;
    }[] = [];

    try {
      const clientInformation = this._integrationManager.mergeExternalInstanceDetails(
        integration,
        await this._integrationManager.requireClientInformation(
          integration.providerIdentifier,
          integration.organizationId,
          integration.providerConfigId
        ).catch(() => undefined)
      );

      const data = await this._runWithChannelEgress(integration, () =>
        provider.analytics(
          integration.internalId,
          token,
          daysBack,
          clientInformation
        )
      );

      if (isAnalyticsIncomplete(data)) {
        this.logger.warn(
          `AnalyticsActivity: Skipping incomplete analytics snapshot for ${integration.id}`,
          {
            integrationId: integration.id,
            providerId: integration.providerIdentifier,
            reason:
              data.incompleteReason ||
              'provider returned an incomplete analytics window',
          }
        );
        return;
      }

      for (const entry of data) {
        const canonical = normalizeMetric(
          integration.providerIdentifier,
          entry.label
        );
        if (!canonical) continue;

        for (const point of entry.data) {
          const val = parseFloat(String(point.total));
          if (isNaN(val)) continue;

          channelRows.push({
            organizationId: orgId,
            integrationId: integration.id,
            metric: canonical,
            value: val,
            date: dayjs.utc(point.date).startOf('day').toDate(),
          });
        }
      }

      if (channelRows.length > 0) {
        await this._analyticsService.upsertChannelSnapshots(channelRows);
      }
    } catch (err: any) {
      if (err instanceof RefreshToken) {
        return;
      }
      this.logger.error(
        `AnalyticsActivity: Error collecting analytics for ${integration.id}:`,
        { integrationId: integration.id, providerId: integration.providerIdentifier, error: err?.message }
      );
    }
  }

  // Process one keyset page of posts for snapshot collection. Durable callers
  // (the Inngest sync-org function) loop over this with a per-page step.run so
  // the cursor is checkpointed across retries; the all-pages wrapper below stays
  // available for callers that don't need durability.
  async collectPostSnapshotsPage(
    orgId: string,
    daysBack: number,
    cursor?: string
  ): Promise<{ nextCursor?: string; processed: number }> {
    await this._orgProviderConfigManager.ensureFresh(orgId);
    const since = dayjs().subtract(daysBack, 'day').startOf('day').toDate();

    const posts = (
      await this._analyticsService.findPostsForSnapshots(
        orgId,
        since,
        POST_SNAPSHOT_BATCH_SIZE,
        cursor
      )
    ).map(decryptPostIntegrationTokens);

    for (const post of posts) {
      if (!post.releaseId || post.releaseId === 'missing') continue;

      const postRows: {
        organizationId: string;
        postId: string;
        integrationId: string;
        metric: string;
        value: number;
        date: Date;
      }[] = [];

      try {
        const provider = this._integrationManager.getSocialIntegrationUnchecked(
          post.integration.providerIdentifier,
          post.integration.providerVersion ?? undefined
        );
        if (!provider?.postAnalytics) continue;

        let token = post.integration.token;
        if (
          post.integration.tokenExpiration &&
          dayjs(post.integration.tokenExpiration).isBefore(dayjs())
        ) {
          const refreshed = await this._runWithChannelEgress(
            post.integration,
            () => this._refreshIntegrationService.refresh(post.integration)
          );
          if (!refreshed || !refreshed.accessToken) continue;
          token = refreshed.accessToken;
          if (provider.refreshWait) {
            await timer(10000);
          }
        }

        const clientInformation = this._integrationManager.mergeExternalInstanceDetails(
          post.integration,
          await this._integrationManager.requireClientInformation(
            post.integration.providerIdentifier,
            post.integration.organizationId,
            post.integration.providerConfigId
          ).catch(() => undefined)
        );

        const data = await this._runWithChannelEgress(
          post.integration,
          () =>
            provider.postAnalytics(
              post.integration.internalId,
              token,
              post.releaseId,
              2,
              clientInformation
            )
        );

        for (const entry of data) {
          const canonical = normalizeMetric(
            post.integration.providerIdentifier,
            entry.label
          );
          if (!canonical) continue;

          for (const point of entry.data) {
            const val = parseFloat(String(point.total));
            if (isNaN(val)) continue;

            postRows.push({
              organizationId: orgId,
              postId: post.id,
              integrationId: post.integrationId,
              metric: canonical,
              value: val,
              date: dayjs.utc(point.date).startOf('day').toDate(),
            });
          }
        }

        if (postRows.length > 0) {
          await this._analyticsService.upsertPostSnapshots(postRows);
        }

        // Update denormalized counters on the Post record
        const latestSnapshots =
          await this._analyticsService.getLatestPostSnapshots(
            orgId,
            [post.id],
            POST_COUNTER_METRICS
          );

        const latestByMetric: Record<string, number> = {};
        for (const snap of latestSnapshots) {
          if (!(snap.metric in latestByMetric)) {
            latestByMetric[snap.metric] = snap.value;
          }
        }

        const counters = pickPostCounters(latestByMetric);
        const updateData: Record<string, number> = {};
        if (counters.views !== undefined) updateData.lastViews = counters.views;
        if (counters.likes !== undefined) updateData.lastLikes = counters.likes;
        if (counters.comments !== undefined) {
          updateData.lastComments = counters.comments;
        }

        if (Object.keys(updateData).length > 0) {
          await this._analyticsService.updatePostCounters(
            orgId,
            post.id,
            updateData
          );
        }
      } catch (err: any) {
        if (err instanceof RefreshToken) {
          continue;
        }
        this.logger.error(
          `AnalyticsActivity: Error collecting post analytics for ${post.id}:`,
          { postId: post.id, integrationId: post.integrationId, providerId: post.integration?.providerIdentifier, error: err?.message }
        );
      }
    }

    return {
      nextCursor:
        posts.length === POST_SNAPSHOT_BATCH_SIZE
          ? posts[posts.length - 1].id
          : undefined,
      processed: posts.length,
    };
  }

  // Non-durable all-pages wrapper. Keeps the original contract for callers and
  // tests that don't need per-page checkpointing.
  async collectPostSnapshots(orgId: string, daysBack: number): Promise<void> {
    let cursor: string | undefined;
    do {
      const result = await this.collectPostSnapshotsPage(orgId, daysBack, cursor);
      cursor = result.nextCursor;
    } while (cursor);
  }

  async pruneAndRollupSnapshots(orgId: string): Promise<void> {
    return this._analyticsService.pruneAndRollupSnapshots(orgId);
  }

  async notifySnapshotComplete(orgId: string): Promise<void> {
    try {
      await this._webhooksService.dispatchEvent(orgId, 'analytics.snapshot_complete', {
        orgId,
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      this.logger.error('notifySnapshotComplete error:', { error: (err as Error)?.message });
    }
  }

  // ── Anomaly detection (Phase 4) ──
  // Loads 35d of channel snapshots, runs the pure detector per (integration,
  // metric), persists anomaly rows idempotently, and fires notifications
  // (cooldown-gated, capped 3/org/day). Never throws — a detection failure must
  // not fail the sweep (same posture as notifySnapshotComplete).
  async detectAnomalies(orgId: string): Promise<void> {
    return this._analyticsService.detectAnomalies(orgId);
  }

  // ── Weekly "your week in numbers" summary (6.9) ──
  // Composes this-week-vs-last-week FLOW-metric totals from two non-overlapping
  // 7-day windows of complete days of channel snapshots (grouped/summed here —
  // never through AnalyticsService), plus a top post, the best channel, and a
  // one-line anomaly recap, then fires the weekly `analytics`-category digest
  // notification. Only
  // reads existing repo methods. Non-fatal: never throws, so it can ride the
  // daily sweep as a swallowed step.
  async buildWeeklySummary(
    orgId: string
  ): Promise<WeeklyAnalyticsSummary | null> {
    try {
      const integrations =
        await this._analyticsService.getBestTimeIntegrations(orgId);
      if (integrations.length === 0) return null;
      const integrationIds = integrations.map((i) => i.id);
      const nameById = new Map(
        integrations.map((i) => [i.id, i.name || 'a channel'])
      );

      // Two non-overlapping 7-day windows of COMPLETE days: the week ending
      // yesterday vs the week before it. This runs during the 02:00 UTC sweep,
      // when today's provider data is only a ~2-hour partial day. Ending the
      // window at `endOf('day')` today would compare that partial day against a
      // full prior weekday and can fabricate a week-over-week decline even when
      // completed-day activity is flat. Yesterday is the newest complete day.
      // Snapshot rows are UTC days, so bound the windows on UTC days too.
      const thisFrom = dayjs.utc().subtract(7, 'day').startOf('day').toDate();
      const thisTo = dayjs.utc().subtract(1, 'day').endOf('day').toDate();
      const lastFrom = dayjs.utc().subtract(14, 'day').startOf('day').toDate();
      const lastTo = dayjs.utc().subtract(8, 'day').endOf('day').toDate();

      const [thisWeekRows, lastWeekRows] = await Promise.all([
        this._analyticsService.getSnapshots(
          orgId,
          integrationIds,
          thisFrom,
          thisTo
        ),
        this._analyticsService.getSnapshots(
          orgId,
          integrationIds,
          lastFrom,
          lastTo
        ),
      ]);

      // Aggregate FLOW metrics only — stock metrics (followers) aren't
      // meaningfully summed across a window. Counts sum; percentages average so
      // the weekly digest stays on the metric's own scale.
      const isFlow = (metric: string) =>
        (METRIC_REGISTRY[metric]?.kind ?? 'flow') !== 'stock';
      const isPercent = (metric: string) =>
        METRIC_REGISTRY[metric]?.format === 'percent';

      const aggregateByMetric = (
        rows: { metric: string; value: number }[]
      ): Map<string, number> => {
        const totals = new Map<string, { sum: number; count: number }>();
        for (const r of rows) {
          if (!isFlow(r.metric)) continue;
          const current = totals.get(r.metric) || { sum: 0, count: 0 };
          current.sum += r.value;
          current.count += 1;
          totals.set(r.metric, current);
        }
        const m = new Map<string, number>();
        for (const [metric, { sum, count }] of totals) {
          m.set(
            metric,
            isPercent(metric) && count > 0 ? sum / count : sum
          );
        }
        return m;
      };

      const thisByMetric = aggregateByMetric(thisWeekRows);
      const lastByMetric = aggregateByMetric(lastWeekRows);

      const metrics = Array.from(thisByMetric.entries())
        .map(([metric, thisWeek]) => {
          const lastWeek = lastByMetric.get(metric) || 0;
          const format = METRIC_REGISTRY[metric]?.format ?? 'count';
          // Share the KPI's classification: percent metrics compare as point
          // differences (50% → 60% is +10), count metrics as relative change.
          const changePct = computePercentageChange(
            thisWeek,
            lastWeek,
            format
          );
          return {
            metric,
            label: METRIC_REGISTRY[metric]?.label || metric,
            format,
            thisWeek,
            lastWeek,
            changePct,
          };
        })
        .sort((a, b) => b.thisWeek - a.thisWeek);

      // Best channel: largest summed flow count this week. Percent metrics are
      // levels, not additive events, so they must not inflate a channel's total.
      const byIntegration = new Map<string, number>();
      for (const r of thisWeekRows) {
        if (!isFlow(r.metric) || isPercent(r.metric)) continue;
        byIntegration.set(
          r.integrationId,
          (byIntegration.get(r.integrationId) || 0) + r.value
        );
      }
      let bestChannel: WeeklyAnalyticsSummary['bestChannel'] = null;
      for (const [integrationId, total] of byIntegration.entries()) {
        if (!bestChannel || total > bestChannel.total) {
          bestChannel = {
            integrationId,
            name: nameById.get(integrationId) || 'a channel',
            total,
          };
        }
      }

      // Top post by its contribution to the headline metric during this week.
      // Post snapshots are cumulative lifetime levels, so rank by the week's
      // delta (pre-window level as baseline) rather than the raw lifetime value.
      let topPost: WeeklyAnalyticsSummary['topPost'] = null;
      const headline = metrics[0]?.metric;
      if (headline) {
        try {
          const topPosts =
            await this._analyticsService.getTopPostContributions(
              orgId,
              integrationIds,
              headline,
              thisFrom,
              thisTo,
              1
            );
          const top = topPosts[0];
          if (top) {
            const content = (top as any).post?.content as string | undefined;
            const title = content
              ? decodeHtmlEntities(stripHtmlTags(content)).slice(0, 80).trim()
              : '';
            topPost = { postId: top.postId, title, metric: headline, value: top.value };
          }
        } catch {
          // top post is best-effort — never block the summary on it
        }
      }

      // One-line anomaly recap (best-effort; skip gracefully on any read failure).
      let anomalyRecap: string | null = null;
      try {
        const anomalies = await this._analyticsService.listAnomalies(orgId, {
          limit: 5,
        });
        // The daily sweep flags each day's alerts on the previous complete day,
        // so the alert raised on this window's first day (last Monday) is about
        // the Sunday before it and was already counted in last week's digest.
        // Start the recap after that sweep so a shift in the window does not
        // double-count it.
        const flaggedFrom = dayjs(thisFrom).add(1, 'day');
        const weekAnoms = anomalies.filter((a: any) =>
          dayjs(a.createdAt).isAfter(flaggedFrom)
        );
        if (weekAnoms.length > 0) {
          anomalyRecap = `${weekAnoms.length} analytics alert${
            weekAnoms.length === 1 ? '' : 's'
          } flagged this week`;
        }
      } catch {
        // anomaly recap is optional — a missing/failing read just drops the line
      }

      const summary: WeeklyAnalyticsSummary = {
        orgId,
        weekStart: thisFrom,
        weekEnd: thisTo,
        metrics,
        topPost,
        bestChannel,
        anomalyRecap,
        hasData: metrics.length > 0,
      };

      if (summary.hasData) {
        try {
          await this._notificationService.notifyWeeklyAnalyticsSummary({
            orgId,
            metrics: metrics.slice(0, 3).map((m) => ({
              label: m.label,
              format: m.format,
              thisWeek: m.thisWeek,
              changePct: m.changePct,
            })),
            topPostTitle: topPost?.title || undefined,
            bestChannelName: bestChannel?.name,
            anomalyRecap: anomalyRecap || undefined,
          });
        } catch (err) {
          this.logger.warn('notifyWeeklyAnalyticsSummary failed', {
            error: (err as Error)?.message,
          });
        }
      }

      return summary;
    } catch (err) {
      this.logger.error('buildWeeklySummary error:', {
        error: (err as Error)?.message,
      });
      return null;
    }
  }

  async backfillIntegration(payload: {
    integrationId: string;
    organizationId: string;
    /** Days to shift this batch backward from today (durable backfill loop). */
    offsetDays?: number;
    /** Total days to backfill across all batches. Defaults to 90. */
    totalDays?: number;
  }): Promise<{ nextOffsetDays?: number } | undefined> {
    const { integrationId, organizationId } = payload;
    const offsetDays = Math.max(0, Math.floor(payload.offsetDays ?? 0));
    const totalDays = Math.max(
      0,
      Math.floor(payload.totalDays ?? ANALYTICS_BACKFILL_TOTAL_DAYS)
    );

    const integration = decryptIntegrationTokens(
      await this._analyticsService.findIntegrationByIdRaw(
        integrationId,
        organizationId
      )
    );
    if (!integration || integration.type !== 'social') return;

    await this._orgProviderConfigManager.ensureFresh(integration.organizationId);

    const provider = this._integrationManager.getSocialIntegrationUnchecked(
      integration.providerIdentifier,
      integration.providerVersion ?? undefined
    );
    if (!provider?.analytics) return;

    const remainingDays = totalDays - offsetDays;
    if (remainingDays <= 0) return;
    const providerMaxWindow = provider.analyticsMaxWindowDays;
    // Providers that request one day at a time publish a bounded per-call
    // window; the durable wrapper loops on nextOffsetDays and persists each
    // batch before fetching the next. Other providers can fetch all 90 days in
    // one call as before.
    const windowDays = providerMaxWindow
      ? Math.min(remainingDays, Math.max(1, Math.floor(providerMaxWindow)))
      : remainingDays;
    const nextOffsetDays =
      offsetDays + windowDays < totalDays ? offsetDays + windowDays : undefined;

    let token = integration.token;
    if (
      integration.tokenExpiration &&
      dayjs(integration.tokenExpiration).isBefore(dayjs())
    ) {
      const refreshed = await this._runWithChannelEgress(integration, () =>
        this._refreshIntegrationService.refresh(integration)
      );
      if (!refreshed || !refreshed.accessToken) return;
      token = refreshed.accessToken;
      if (provider.refreshWait) {
        await timer(10000);
      }
    }

    const backfillRows: {
      organizationId: string;
      integrationId: string;
      metric: string;
      value: number;
      date: Date;
    }[] = [];

    try {
      const clientInformation = this._integrationManager.mergeExternalInstanceDetails(
        integration,
        await this._integrationManager.requireClientInformation(
          integration.providerIdentifier,
          integration.organizationId,
          integration.providerConfigId
        ).catch(() => undefined)
      );

      const data = await this._runWithChannelEgress(integration, () =>
        offsetDays > 0
          ? provider.analytics!(
              integration.internalId,
              token,
              windowDays,
              clientInformation,
              { offsetDays }
            )
          : provider.analytics!(
              integration.internalId,
              token,
              windowDays,
              clientInformation
            )
      );

      if (isAnalyticsIncomplete(data)) {
        this.logger.warn(
          `AnalyticsActivity: Aborting incomplete analytics backfill for ${integration.id}`,
          {
            integrationId: integration.id,
            providerId: integration.providerIdentifier,
            reason:
              data.incompleteReason ||
              'provider returned an incomplete analytics window',
          }
        );
        return undefined;
      }

      for (const entry of data) {
        const canonical = normalizeMetric(
          integration.providerIdentifier,
          entry.label
        );
        if (!canonical) continue;

        for (const point of entry.data) {
          const val = parseFloat(String(point.total));
          if (isNaN(val)) continue;

          backfillRows.push({
            organizationId: integration.organizationId,
            integrationId: integration.id,
            metric: canonical,
            value: val,
            date: dayjs.utc(point.date).startOf('day').toDate(),
          });
        }
      }

      if (backfillRows.length > 0) {
        await this._analyticsService.upsertChannelSnapshots(backfillRows);
      }
      return nextOffsetDays ? { nextOffsetDays } : undefined;
    } catch (err: any) {
      if (err instanceof RefreshToken) return;
      this.logger.error(`AnalyticsActivity: Error backfilling ${integration.id}:`, {
        integrationId: integration.id, providerId: integration.providerIdentifier, error: err?.message,
      });
      // Rethrow so Inngest retries this bounded window instead of memoizing
      // the failed step as complete and permanently skipping its 30/60 days.
      // Earlier step.run windows stay memoized.
      throw err;
    }
  }

  async probeWatchedAccounts(orgId: string): Promise<void> {
    try {
      const accounts = await this._watchlistService.getEnabledAccounts(orgId);
      for (const account of accounts) {
        try {
          const capabilities =
            PROVIDER_CAPABILITIES[
              account.provider as keyof typeof PROVIDER_CAPABILITIES
            ];
          if (!capabilities?.watchlist) {
            await this._watchlistService.markProbeFailed(
              account.id,
              orgId,
              `Watchlist probes are not supported for ${account.provider}`
            );
            continue;
          }

          await this._watchlistService.probeAndRecord({
            watchedAccountId: account.id,
            organizationId: orgId,
            provider: account.provider,
            handle: account.handle,
            metric: 'followers',
          });
        } catch (err: any) {
          this.logger.error(
            `AnalyticsActivity: watchlist probe failed for ${account.provider}:${account.handle}`,
            { error: err?.message }
          );
          await this._watchlistService.markProbeFailed(
            account.id,
            orgId,
            err?.message || 'Probe failed'
          );
        }
      }
    } catch (err: any) {
      this.logger.error(
        `AnalyticsActivity: probeWatchedAccounts failed for org ${orgId}`,
        { error: err?.message }
      );
    }
  }

  async collectShortLinkSnapshots(orgId: string): Promise<void> {
    const configs = await this._shortLinkSettingsService.getCollectionConfigs(orgId);
    if (configs.length === 0) return;

    const links = await this._shortLinkSettingsService.getLinksForOrg(orgId);
    if (links.length === 0) return;

    // A link belongs to the provider+version that created it. The org may have
    // switched its active provider since, so group by that recorded identity
    // and resolve each group through its own stored configuration. When an org
    // carries more than one row for the same provider+version, prefer the
    // active one (the row link creation itself uses).
    const configByKey = new Map<string, (typeof configs)[number]>();
    for (const config of configs) {
      const key = shortLinkKey(config.identifier, config.version);
      const existing = configByKey.get(key);
      if (!existing || (config.isActive && !existing.isActive)) {
        configByKey.set(key, config);
      }
    }

    const linksByKey = new Map<string, typeof links>();
    for (const link of links) {
      const key = shortLinkKey(link.provider, link.providerVersion ?? 'v1');
      const group = linksByKey.get(key);
      if (group) {
        group.push(link);
      } else {
        linksByKey.set(key, [link]);
      }
    }

    const batchSize = 20;
    const today = dayjs.utc().startOf('day').toDate();

    for (const [key, providerLinks] of linksByKey) {
      const config = configByKey.get(key);
      if (!config) {
        // The recorded configuration is gone (provider removed or version
        // retired). Never submit these links to another provider — that would
        // produce misleading zero-click snapshots.
        this.logger.debug(
          `AnalyticsActivity: no stored short-link configuration for ${key} in org ${orgId}; skipping ${providerLinks.length} link(s)`,
        );
        continue;
      }

      let adapter;
      try {
        adapter = this._resolution.resolveShortLink(config.identifier, {
          version: config.version,
          credentials: config.credentials || {},
          orgId,
        });
      } catch (err) {
        this.logger.warn(
          `AnalyticsActivity: short-link provider ${key} unavailable for org ${orgId}: ${(err as Error).message}`,
        );
        continue;
      }
      if (!adapter) continue;
      if (!adapter.capabilities.statistics) continue;
      if (!adapter.linkStatistics) continue;

      const credentials = config.credentials || {};
      const hasRequiredCredentials = adapter.credentialFields
        .filter((field) => field.required)
        .every(
          (field) =>
            typeof credentials[field.key] === 'string' &&
            credentials[field.key].trim().length > 0,
        );
      if (!hasRequiredCredentials) {
        this.logger.debug(
          `AnalyticsActivity: short-link configuration for ${key} in org ${orgId} is missing required credentials; skipping ${providerLinks.length} link(s)`,
        );
        continue;
      }

      for (let i = 0; i < providerLinks.length; i += batchSize) {
        const batch = providerLinks.slice(i, i + batchSize);
        const shortUrls = batch.map((l) => l.shortUrl);

        try {
          const stats = await adapter.linkStatistics(
            {
              orgId,
              credentials,
              customDomain: config.customDomain || undefined,
            },
            shortUrls,
          );

          const rows: {
            shortLinkId: string;
            organizationId: string;
            date: Date;
            clicks: number;
          }[] = [];
          for (const stat of stats) {
            const link = batch.find((l) => l.shortUrl === stat.short);
            if (!link) continue;
            rows.push({
              shortLinkId: link.id,
              organizationId: orgId,
              date: today,
              clicks: parseInt(stat.clicks, 10) || 0,
            });
          }

          // N6: one transaction per batch instead of one upsert per link.
          await this._shortLinkSettingsService.upsertSnapshotsBatch(rows);
        } catch (err) {
          this.logger.warn(
            `AnalyticsActivity: short-link snapshot batch failed for org ${orgId}, provider ${config.identifier}: ${(err as Error).message}`,
          );
        }
      }
    }
  }

  async pruneShortLinkSnapshots(orgId: string): Promise<void> {
    const retentionDays = getRetentionDays('ANALYTICS_POST_RETENTION_DAYS', 90);

    // Snapshot rows are UTC days (KAN-731/KAN-802). Compute the cutoff in UTC
    // so it is DST-stable and still honors fractional retention in hours.
    const before = dayjs
      .utc()
      .subtract(retentionDays * 24, 'hour')
      .startOf('day')
      .toDate();
    await this._shortLinkSettingsService.pruneSnapshots(orgId, before);
  }

  async pruneEmailLogs(): Promise<void> {
    const days = getRetentionDays('EMAIL_LOG_RETENTION_DAYS', 90);
    await this._emailLogService.prune(days);
  }
}
