'use client';

import { FC, useMemo, useState } from 'react';
import dayjs from 'dayjs';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { Button } from '@postmill-ai/react/form/button';
import { Select } from '@postmill-ai/react/form/select';
import { OverviewResponse, FetchError, OverviewMetricGroup, KPI } from '../utils';
import { StatTile } from '../kit/stat-tile';
import { TabSkeleton, EmptyState, ErrorState } from '../kit/states';
import { LineChart, CampaignBand } from '../charts/line.chart';
import { BarChart } from '../charts/bar.chart';
import { MetricDetailPanel } from '../drill/metric.detail.panel';
import { useMetricDrill } from '../hooks/useMetricDrill';
import { DayDetailPanel } from '../drill/day.detail.panel';
import { useDayDrill } from '../hooks/useDayDrill';
import { CHART_PALETTE } from '../kit/palette';
import { AnomalyOverviewStrip } from './alerts.section';
import { DerivedMetricTiles } from '../kit/derived-metrics';
import { useModals } from '@postmill-ai/frontend/components/layout/new-modal';
import { useAiActive } from '@postmill-ai/frontend/components/layout/use-ai-active';
import { NarrateModal } from './narrate.modal';
import { formatChannelCompactLabel } from '@postmill-ai/frontend/components/shared/channel-identity';
import { AnalyticsFreshness } from '../kit/analytics-freshness';
import { useHealth } from '../hooks/useHealth';
import { formatPreviousAnalyticsRange } from '../date-range';

interface OverviewTabProps {
  data?: OverviewResponse;
  loading: boolean;
  error?: Error;
  from: string;
  to: string;
  integrations: string[];
  compare: boolean;
  campaigns?: string[];
  campaignBands?: CampaignBand[];
  selectedMetric?: string;
  selectedDate?: string;
  focusIntegration?: string;
  onSelectMetric: (metric: string) => void;
  onSelectDate?: (date: string, metric?: string) => void;
  onSelectChannel?: (integrationId: string) => void;
}

const PLATFORM_LABELS: Record<string, string> = {
  x: 'X',
  instagram: 'Instagram',
  'instagram-standalone': 'Instagram',
  facebook: 'Facebook',
  'linkedin-page': 'LinkedIn',
  youtube: 'YouTube',
  tiktok: 'TikTok',
  threads: 'Threads',
  pinterest: 'Pinterest',
  bluesky: 'Bluesky',
  mastodon: 'Mastodon',
  reddit: 'Reddit',
  telegram: 'Telegram',
  discord: 'Discord',
  gmb: 'Google Business',
};

const platformLabel = (identifier: string) =>
  PLATFORM_LABELS[identifier] ||
  identifier
    .split('-')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');

const groupKpi = (group: OverviewMetricGroup): KPI => ({
  metric: group.metric,
  label: group.label,
  format: group.format,
  total: group.total,
  previousTotal: group.previousTotal,
  percentageChange: group.percentageChange,
  sparkline: group.series.map(({ date, value }) => ({ date, value })),
});

export const OverviewTab: FC<OverviewTabProps> = ({
  data,
  loading,
  error,
  from,
  to,
  integrations,
  compare,
  campaigns,
  campaignBands,
  selectedMetric,
  selectedDate,
  onSelectMetric,
  onSelectDate,
  onSelectChannel,
}) => {
  const t = useT();
  const { data: health } = useHealth();
  const modal = useModals();
  const aiActive = useAiActive();
  const [showBands, setShowBands] = useState(true);
  const [showMore, setShowMore] = useState(false);
  const [chartMetric, setChartMetric] = useState('');

  const groups = useMemo<OverviewMetricGroup[]>(() => {
    if (!data) return [];
    if (data.groups?.length) return data.groups;
    return data.kpis.map((kpi) => ({
      metric: kpi.metric,
      label: kpi.label,
      definition: '',
      format: kpi.format,
      primary: true,
      sources: [kpi.metric],
      total: kpi.total,
      previousTotal: kpi.previousTotal,
      percentageChange: kpi.percentageChange,
      series: data.series[kpi.metric] || kpi.sparkline,
      byChannel: data.byChannel.map((channel) => {
        const value = channel.kpis.find((item) => item.metric === kpi.metric);
        return {
          integrationId: channel.integrationId,
          name: channel.name,
          identifier: channel.identifier,
          providerName: channel.providerName,
          picture: channel.picture,
          value: value?.total || 0,
          previousValue: value?.previousTotal || null,
          percentageChange: value?.percentageChange || null,
          reported: true,
          series: data.series[kpi.metric] || kpi.sparkline,
        };
      }),
    }));
  }, [data]);

  const secondaryGroups = useMemo<OverviewMetricGroup[]>(() => {
    if (!data?.groups?.length) return [];
    const groupedSources = new Set(groups.flatMap((group) => group.sources));
    const remaining = data.kpis
      .filter((kpi) => !groupedSources.has(kpi.metric))
      .map((kpi) => ({
        metric: kpi.metric,
        label: kpi.label,
        definition: '',
        format: kpi.format,
        primary: false,
        sources: [kpi.metric],
        total: kpi.total,
        previousTotal: kpi.previousTotal,
        percentageChange: kpi.percentageChange,
        series: data.series[kpi.metric] || kpi.sparkline,
        byChannel: data.byChannel.map((channel) => {
          const value = channel.kpis.find((item) => item.metric === kpi.metric);
          return {
            integrationId: channel.integrationId,
            name: channel.name,
            identifier: channel.identifier,
            providerName: channel.providerName,
            picture: channel.picture,
            value: value?.total || 0,
            previousValue: value?.previousTotal || null,
            percentageChange: value?.percentageChange || null,
            reported: true,
            series: data.series[kpi.metric] || kpi.sparkline,
          };
        }),
      }));
    return [...groups.filter((group) => !group.primary), ...remaining];
  }, [data, groups]);

  const primaryGroups = useMemo(() => groups.filter((group) => group.primary), [groups]);
  const mainMetric = useMemo(
    () =>
      groups.find((group) => group.metric === chartMetric) ||
      primaryGroups[0] ||
      groups[0],
    [groups, primaryGroups, chartMetric]
  );

  const series = useMemo(() => mainMetric?.series || [], [mainMetric]);
  const comparisonSeries = useMemo(() => {
    if (!compare || !series.some((point) => point.previousValue !== undefined)) return undefined;
    return series.map((point) => ({ date: point.date, value: point.previousValue ?? 0 }));
  }, [series, compare]);

  const providerNames = useMemo(() => {
    const byIdentifier = new Map<string, string>();
    const byIntegrationId = new Map<string, string>();
    for (const platform of data?.breakdown?.byPlatform || []) {
      if (platform.providerName) byIdentifier.set(platform.identifier, platform.providerName);
    }
    for (const channel of data?.byChannel || []) {
      if (!channel.providerName) continue;
      byIdentifier.set(channel.identifier, channel.providerName);
      byIntegrationId.set(channel.integrationId, channel.providerName);
    }
    return { byIdentifier, byIntegrationId };
  }, [data]);

  const breakdownData = useMemo(() => {
    if (!mainMetric) return [];
    const platforms = new Map<
      string,
      { value: number; reported: boolean; providerName?: string }
    >();
    for (const channel of mainMetric.byChannel) {
      const providerName =
        channel.providerName ||
        providerNames.byIdentifier.get(channel.identifier) ||
        providerNames.byIntegrationId.get(channel.integrationId);
      const current = platforms.get(channel.identifier) || {
        value: 0,
        reported: false,
        providerName,
      };
      platforms.set(channel.identifier, {
        value: current.value + channel.value,
        reported: current.reported || channel.reported,
        providerName: current.providerName || providerName,
      });
    }
    return [...platforms.entries()]
      .filter(([, platform]) => platform.reported)
      .map(([identifier, platform]) => ({
        identifier,
        label: platform.providerName || platformLabel(identifier),
        value: platform.value,
      }))
      .sort((a, b) => b.value - a.value);
  }, [mainMetric, providerNames]);

  const channelBarData = useMemo(() => {
    if (!mainMetric) return { labels: [], values: [], integrationIds: [] };
    const providerNameOf = (channel: {
      integrationId: string;
      identifier: string;
      providerName?: string;
    }) =>
      channel.providerName ||
      providerNames.byIdentifier.get(channel.identifier) ||
      providerNames.byIntegrationId.get(channel.integrationId) ||
      platformLabel(channel.identifier);
    const platformCounts = new Map<string, number>();
    for (const channel of mainMetric.byChannel) {
      const providerName = providerNameOf(channel);
      platformCounts.set(providerName, (platformCounts.get(providerName) || 0) + 1);
    }
    return {
      labels: mainMetric.byChannel.map((channel) =>
        formatChannelCompactLabel(
          { providerName: providerNameOf(channel), accountName: channel.name },
          (platformCounts.get(providerNameOf(channel)) || 0) > 1
        )
      ),
      values: mainMetric.byChannel.map((channel) => channel.value),
      integrationIds: mainMetric.byChannel.map((channel) => channel.integrationId),
    };
  }, [mainMetric, providerNames]);

  const openNarrate = () => {
    modal.openModal({
      title: t('analytics_explain_period', 'Explain this period'),
      withCloseButton: true,
      children: (
        <NarrateModal
          from={from}
          to={to}
          integrations={integrations}
          campaigns={campaigns}
        />
      ),
    });
  };

  const {
    data: metricDrillData,
    error: metricDrillError,
    mutate: retryMetricDrill,
  } = useMetricDrill({
    metric: selectedMetric || '',
    from,
    to,
    integrations,
    compare,
    campaigns,
  });

  const {
    data: dayDrillData,
    error: dayDrillError,
    mutate: retryDayDrill,
  } = useDayDrill({
    date: selectedDate || '',
    metric: selectedMetric || '',
    integrations,
    campaigns,
    from,
    to,
  });

  const oldestSync = useMemo(() => {
    // Only active channels that collect analytics; a channel without analytics
    // support (or a paused/disabled one) never gets a sync time and would blank
    // the whole org-level "Updated ..." line.
    const synced = (health || [])
      .filter(
        (item) =>
          integrations.includes(item.integrationId) &&
          item.supportsAnalytics &&
          !item.disabled &&
          item.lastSyncedAt,
      )
      .map((item) => item.lastSyncedAt as string);
    if (!synced.length) return null;
    return synced.reduce((oldest, at) =>
      dayjs(at).isBefore(dayjs(oldest)) ? at : oldest,
    );
  }, [health, integrations]);

  if (loading) return <TabSkeleton variant="cards" />;

  if (error) {
    const fe = error as FetchError;
    return (
      <ErrorState
        title={t('analytics_load_failed', 'Failed to load analytics data')}
        message={fe.messageKey ? t(fe.messageKey, fe.message) : fe.message}
      />
    );
  }

  if (!data) {
    return (
      <EmptyState
        title={t('analytics_no_data_title', 'No data available yet')}
        description={t('analytics_no_data_desc', 'Analytics will appear once snapshots start accumulating.')}
      />
    );
  }

  if (!data.kpis?.length && !data.byChannel?.length && !data.series) {
    return (
      <EmptyState
        title={t('analytics_no_channels_title', 'No channels connected')}
        description={t('analytics_no_channels_desc', 'Connect social media channels to see analytics.')}
      />
    );
  }

  const comparisonRange = formatPreviousAnalyticsRange(from, to);
  const hasBands = !!campaignBands?.length;

  const renderTile = (group: OverviewMetricGroup, index: number) => {
    const unreported = group.byChannel
      .filter((channel) => !channel.reported)
      .map((channel) => platformLabel(channel.identifier));
    return (
      <StatTile
        key={group.metric}
        kpi={groupKpi(group)}
        accent={CHART_PALETTE[index % CHART_PALETTE.length]}
        definition={t(
          `analytics_definition_${group.metric.replace('group:', '')}`,
          group.definition
        )}
        comparisonRange={compare ? comparisonRange : undefined}
        reported={group.byChannel.some((channel) => channel.reported)}
        unreportedPlatforms={[...new Set(unreported)]}
        onClick={() => onSelectMetric(group.metric)}
      />
    );
  };

  return (
    <div className="space-y-[16px]">
      <AnomalyOverviewStrip />
      <AnalyticsFreshness lastSyncedAt={oldestSync} showNote />

      {data.scope !== 'campaign-posts' && (
        <p className="text-[13px] text-newTableText">
          {t(
            'analytics_overview_channel_activity_note',
            'Totals cover all activity on connected channels, including posts made outside Postmill.'
          )}
        </p>
      )}

      {/* 7.5 — "Explain this period" is only rendered when AI is configured. */}
      {aiActive === true && (
        <div className="flex justify-end">
          <button
            type="button"
            onClick={openNarrate}
            className="inline-flex items-center gap-[6px] px-[12px] py-[6px] text-[13px] font-medium rounded-[8px] bg-newTableHeader border border-newTableBorder text-newTableText hover:text-textColor hover:border-newTableText transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent/60"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M12 3v3m0 12v3M3 12h3m12 0h3M5.6 5.6l2.1 2.1m8.6 8.6 2.1 2.1m0-12.8-2.1 2.1m-8.6 8.6-2.1 2.1" strokeLinecap="round" />
            </svg>
            {t('analytics_explain_period', 'Explain this period')}
          </button>
        </div>
      )}

      {(data.refresh?.fallbackUsed || data.refresh?.failed) && (
        <div
          role="status"
          className="flex items-center gap-[8px] px-[14px] py-[10px] rounded-[10px] bg-newTableHeader border border-newTableBorder text-[13px] text-newTableText"
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            className="text-amber-600 shrink-0"
            aria-hidden="true"
          >
            <circle cx="12" cy="12" r="10" />
            <path d="M12 8v4m0 4h.01" strokeLinecap="round" />
          </svg>
          <span>
            {t('analytics_partial_refresh_note', 'Some channels could not be refreshed')}
          </span>
        </div>
      )}

      <div className="grid grid-cols-2 lg:grid-cols-3 gap-[12px] mobile:gap-[8px]">
        {primaryGroups.map(renderTile)}
      </div>

      {secondaryGroups.length > 0 && (
        <div>
          <Button secondary onClick={() => setShowMore((value) => !value)} aria-expanded={showMore}>
            {showMore
              ? t('analytics_fewer_metrics', 'Fewer metrics')
              : t('analytics_more_metrics', 'More metrics')}
          </Button>
          {showMore && (
            <div className="grid grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-[12px] mobile:gap-[8px] mt-[12px]">
              {secondaryGroups.map(renderTile)}
            </div>
          )}
        </div>
      )}

      <DerivedMetricTiles derived={data.derived} />

      {mainMetric && (
        <div className="bg-newTableHeader border border-newTableBorder rounded-[12px] p-[16px]">
          <div className="flex flex-wrap items-end justify-between gap-[12px] mb-[12px]">
            <div>
              <h3 className="text-[15px] font-semibold text-textColor">
                {t('analytics_metric_over_time', '{{metric}} over time', { metric: mainMetric.label })}
              </h3>
              {comparisonSeries && (
                <div className="flex flex-wrap gap-[12px] mt-[6px] text-[12px] text-newTableText">
                  <span className="inline-flex items-center gap-[6px]">
                    <span className="w-[12px] h-[2px] bg-[var(--chart-1)]" />
                    {t('analytics_this_period', 'This period')}
                  </span>
                  <span className="inline-flex items-center gap-[6px]">
                    <span className="w-[12px] border-t-2 border-dashed border-[var(--chart-muted)]" />
                    {t('analytics_previous_period', 'Previous period')}
                  </span>
                </div>
              )}
            </div>
            <div className="flex items-end gap-[8px]">
              {hasBands && (
                <button
                  type="button"
                  onClick={() => setShowBands((value) => !value)}
                  aria-pressed={showBands}
                  className="inline-flex items-center gap-[6px] px-[10px] py-[5px] text-[12px] font-medium rounded-[8px] border border-newTableBorder text-newTableText hover:text-textColor transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent/60"
                >
                  <span className={`inline-block w-[10px] h-[10px] rounded-[2px] ${showBands ? 'bg-btnPrimary' : 'bg-newTableBorder'}`} />
                  {t('analytics_campaign_bands', 'Campaign bands')}
                </button>
              )}
              <div className="w-[170px]">
                <Select
                  label=""
                  name="overview-chart-metric"
                  aria-label={t('analytics_chart_metric', 'Chart metric')}
                  disableForm
                  hideErrors
                  value={mainMetric.metric}
                  onChange={(event) => setChartMetric(event.target.value)}
                  className="h-[36px]! px-[10px]! text-[13px]!"
                >
                  {groups.map((group) => (
                    <option key={group.metric} value={group.metric}>{group.label}</option>
                  ))}
                </Select>
              </div>
            </div>
          </div>
          <div className="w-full aspect-16/10 sm:aspect-[21/9] max-h-[360px]">
            <LineChart
              series={series}
              comparisonSeries={comparisonSeries}
              height={320}
              format={mainMetric.format}
              onPointClick={(date) => onSelectDate?.(date, mainMetric.metric)}
              campaignBands={showBands ? campaignBands : undefined}
            />
          </div>
        </div>
      )}

      {mainMetric && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-[12px]">
          {breakdownData.length > 0 && (
            <div className="bg-newTableHeader border border-newTableBorder rounded-[12px] p-[16px]">
              <h3 className="text-[13px] font-medium text-newTableText mb-[12px]">
                {t('analytics_metric_by_platform', '{{metric}} by platform', { metric: mainMetric.label })}
              </h3>
              <div style={{ height: Math.max(200, breakdownData.length * 44 + 60) }}>
                <BarChart
                  labels={breakdownData.map((item) => item.label)}
                  values={breakdownData.map((item) => item.value)}
                  height={250}
                  format={mainMetric.format === 'percent' ? 'percent' : 'number'}
                  horizontal
                  onBarClick={(index) => {
                    const identifier = breakdownData[index]?.identifier;
                    const integrationId = mainMetric.byChannel.find(
                      (channel) => channel.identifier === identifier
                    )?.integrationId;
                    if (integrationId) onSelectChannel?.(integrationId);
                  }}
                />
              </div>
            </div>
          )}
          {channelBarData.labels.length > 0 && (
            <div className="bg-newTableHeader border border-newTableBorder rounded-[12px] p-[16px]">
              <h3 className="text-[13px] font-medium text-newTableText mb-[12px]">
                {t('channel_comparison', 'Channel Comparison')}
              </h3>
              <div className="w-full aspect-4/3 max-h-[260px]">
                <BarChart
                  labels={channelBarData.labels}
                  values={channelBarData.values}
                  height={250}
                  format={mainMetric.format === 'percent' ? 'percent' : 'number'}
                  onBarClick={(index) => {
                    const integrationId = channelBarData.integrationIds[index];
                    if (integrationId) onSelectChannel?.(integrationId);
                  }}
                />
              </div>
            </div>
          )}
        </div>
      )}

      <MetricDetailPanel
        data={metricDrillData}
        error={metricDrillError}
        open={!!selectedMetric && !selectedDate}
        onClose={() => onSelectMetric('')}
        onRetry={() => retryMetricDrill()}
      />
      <DayDetailPanel
        data={dayDrillData}
        error={dayDrillError}
        open={!!selectedDate}
        onClose={() => onSelectDate?.('')}
        onRetry={() => retryDayDrill()}
      />
    </div>
  );
};
