// Live-fallback machinery extracted from analytics.service.ts (5.3, 0.7).
// When persisted snapshot coverage is thin the overview/detail reads fall back
// to a bounded live provider fetch. Injected directly with its own deps
// (IntegrationService + IntegrationManager + AnalyticsRepository) — it never
// reaches back into the facade, so there is no DI cycle.

import { Injectable } from '@nestjs/common';
import { IntegrationManager } from '@postmill-ai/nestjs-libraries/integrations/integration.manager';
import { mapWithConcurrency } from '@postmill-ai/nestjs-libraries/utils/concurrency';
import { IntegrationService } from '@postmill-ai/nestjs-libraries/database/prisma/integrations/integration.service';
import { AnalyticsRepository } from '@postmill-ai/nestjs-libraries/database/prisma/analytics/analytics.repository';
import { normalizeMetric } from '@postmill-ai/nestjs-libraries/integrations/social/analytics.metrics';
import { Organization } from '@prisma/client';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import { SnapshotLike } from './analytics.types';

dayjs.extend(utc);

export { SnapshotLike };

export const FALLBACK_THRESHOLD = 0.5;

export interface LiveFallbackResult {
  snapshots: SnapshotLike[];
  fallbackIntegrationIds: string[];
  failedIntegrationIds: string[];
}

@Injectable()
export class AnalyticsLiveFallbackService {
  constructor(
    private analyticsRepository: AnalyticsRepository,
    private integrationManager: IntegrationManager,
    private integrationService: IntegrationService,
  ) {}

  // Integrations whose provider actually implements analytics() — the only ones
  // the live fallback could ever populate. Channels on no-analytics providers
  // (Discord/Slack/…) must be excluded from the coverage denominator, else such
  // an org is permanently "under-covered" and hammers the fallback forever (0.6).
  analyticsSupportingIds(
    dbIntegrations: { id: string; providerIdentifier: string; providerVersion?: string | null }[],
  ): string[] {
    return dbIntegrations
      .filter((i) => {
        try {
          return !!this.integrationManager.getSocialIntegrationUnchecked(
            i.providerIdentifier,
            i.providerVersion ?? undefined,
          )?.analytics;
        } catch {
          return false;
        }
      })
      .map((i) => i.id);
  }

  // Coverage = distinct (integrationId, date) pairs ÷ (analytics-capable channel
  // count × window days), so one metric on one channel no longer masks entirely
  // missing channels (0.6). FALLBACK_THRESHOLD stays 0.5.
  async checkCoverage(
    orgId: string,
    dbIntegrations: { id: string; providerIdentifier: string; providerVersion?: string | null }[],
    from: Date,
    to: Date
  ): Promise<number> {
    if (!from || !to) return 0;
    const totalDays = dayjs(to).diff(dayjs(from), 'day') + 1;
    if (totalDays <= 0) return 0;

    const supportingIds = this.analyticsSupportingIds(dbIntegrations);
    // No analytics-capable channels → nothing the fallback could fetch; report
    // full coverage so it never fires (past prod CPU/mem incident guard).
    if (supportingIds.length === 0) return 1;

    const pairs = await this.analyticsRepository.checkCoverage(
      orgId,
      supportingIds,
      from,
      to,
    );

    return pairs.length / (supportingIds.length * totalDays);
  }

  async fetchLiveFallback(
    org: Organization,
    integrationIds: string[],
    from: Date,
    to: Date,
    dbIntegrations?: { id: string; providerIdentifier: string; providerVersion?: string | null }[]
  ) {
    const providerData: Record<string, any[]> = {};
    const failedIntegrationIds = new Set<string>();
    const integrationById = new Map(
      (dbIntegrations ?? []).map((integration) => [integration.id, integration])
    );

    // Bounded concurrency (5): this is the live-provider fan-out that caused a past prod
    // CPU/mem incident — an unbounded Promise.all here would re-create it. Each worker
    // writes a distinct integrationId key, so the shared record has no write race.
    await mapWithConcurrency(integrationIds, 5, async (integrationId) => {
      try {
        const requestedDays = Math.max(
          0,
          dayjs(to).diff(dayjs(from), 'day')
        );
        const dbIntegration = integrationById.get(integrationId);
        const maxWindowDays = dbIntegration
          ? this.analyticsMaxWindowDays(dbIntegration)
          : undefined;
        const days =
          maxWindowDays && requestedDays > maxWindowDays
            ? maxWindowDays
            : requestedDays;
        const data = await this.integrationService.checkAnalytics(
          org,
          integrationId,
          days.toString()
        );
        if (!Array.isArray(data)) {
          throw new Error('Invalid analytics response');
        }
        providerData[integrationId] = data;
      } catch {
        failedIntegrationIds.add(integrationId);
      }
    });

    return {
      providerData,
      failedIntegrationIds: [...failedIntegrationIds].sort(),
    };
  }

  private analyticsMaxWindowDays(integration: {
    providerIdentifier: string;
    providerVersion?: string | null;
  }): number | undefined {
    try {
      const provider = this.integrationManager.getSocialIntegrationUnchecked(
        integration.providerIdentifier,
        integration.providerVersion ?? undefined
      );
      return provider?.analyticsMaxWindowDays;
    } catch {
      return undefined;
    }
  }

  convertLiveToSnapshots(
    providerData: Record<string, any[]>,
    orgId: string,
    integrationMap: Record<string, string>,
    from: Date,
    to: Date,
    utcDayWindow = false
  ) {
    const rows: {
      organizationId: string;
      integrationId: string;
      metric: string;
      value: number;
      date: Date;
    }[] = [];

    // Provider datapoints are date-only strings, stamped as UTC midnight below.
    // Overview callers pass *local* start/end of the display days, so compare
    // calendar days in the host zone by default; callers whose windows are UTC
    // days (post detail, channel refresh) opt into UTC day strings.
    const dayOf = utcDayWindow ? dayjs.utc : dayjs;
    const fromDay = dayOf(from).format('YYYY-MM-DD');
    const toDay = dayOf(to).format('YYYY-MM-DD');

    for (const [integrationId, data] of Object.entries(providerData)) {
      if (!data) continue;
      const providerIdentifier = integrationMap[integrationId] || '';

      for (const item of data) {
        // R4.1(a): skip items without a usable label — a `label: undefined`
        // otherwise throws TypeError on `.toLowerCase()`, surfacing as an
        // uncaught 500 through refreshChannel (which only try/catches the
        // provider call, not this conversion).
        if (typeof item?.label !== 'string' || !item.label) continue;

        const normalized =
          normalizeMetric(providerIdentifier, item.label) ||
          item.label.toLowerCase().replace(/\s+/g, '_');

        for (const dp of item.data || []) {
          // R4.1(b): normalize to UTC midnight so a refresh persists on the same
          // (integrationId, metric, date) key the daily sweep uses — otherwise a
          // raw timestamp adds a second same-day row buildFilledDayMap
          // double-counts forever.
          const dpDate = dayjs.utc(dp.date).startOf('day').toDate();
          const dpDay = dayjs.utc(dp.date).format('YYYY-MM-DD');
          if (dpDay >= fromDay && dpDay <= toDay) {
            rows.push({
              organizationId: orgId,
              integrationId,
              metric: normalized,
              value: Number(dp.total) || 0,
              date: dpDate,
            });
          }
        }
      }
    }

    return rows;
  }

  async tryLiveFallback(
    snapshots: SnapshotLike[],
    org: Organization,
    integrationIds: string[],
    dbIntegrations: { id: string; providerIdentifier: string; providerVersion?: string | null }[],
    fromDate: Date,
    toDate: Date,
    metric?: string,
  ): Promise<LiveFallbackResult> {
    const requestedIds = new Set(integrationIds);
    const fallbackIntegrationIds = this.analyticsSupportingIds(dbIntegrations)
      .filter((id) => requestedIds.has(id))
      .sort();

    try {
      const { providerData, failedIntegrationIds } = await this.fetchLiveFallback(
        org,
        fallbackIntegrationIds,
        fromDate,
        toDate,
        dbIntegrations
      );
      const integrationMap = Object.fromEntries(
        dbIntegrations.map((i) => [i.id, i.providerIdentifier])
      );
      let liveRows = this.convertLiveToSnapshots(providerData, org.id, integrationMap, fromDate, toDate);
      if (metric) {
        liveRows = liveRows.filter((r) => r.metric === metric);
      }

      const merged = new Map<string, SnapshotLike>();
      const keyOf = (row: SnapshotLike) =>
        `${row.integrationId}:${row.metric}:${dayjs.utc(row.date).startOf('day').toISOString()}`;
      for (const row of snapshots) {
        merged.set(keyOf(row), row);
      }
      for (const row of liveRows) {
        merged.set(keyOf(row), row);
      }

      return {
        snapshots: liveRows.length
          ? [...merged.values()].sort((a, b) => a.date.getTime() - b.date.getTime())
          : snapshots,
        fallbackIntegrationIds,
        failedIntegrationIds,
      };
    } catch {
      return {
        snapshots,
        fallbackIntegrationIds,
        failedIntegrationIds: fallbackIntegrationIds,
      };
    }
  }

  async applyLiveFallbackIfNeeded(
    org: Organization,
    integrationIds: string[],
    dbIntegrations: { id: string; providerIdentifier: string; providerVersion?: string | null }[],
    fromDate: Date,
    toDate: Date,
    currentSnapshots: SnapshotLike[],
    metric?: string,
  ): Promise<LiveFallbackResult> {
    const coverage = await this.checkCoverage(org.id, dbIntegrations, fromDate, toDate);
    if (coverage >= FALLBACK_THRESHOLD) {
      return {
        snapshots: currentSnapshots,
        fallbackIntegrationIds: [],
        failedIntegrationIds: [],
      };
    }
    return this.tryLiveFallback(currentSnapshots, org, integrationIds, dbIntegrations, fromDate, toDate, metric);
  }
}
