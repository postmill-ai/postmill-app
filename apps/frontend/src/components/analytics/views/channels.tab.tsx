'use client';

import { FC, useMemo } from 'react';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { OverviewResponse } from '../utils';
import { useChannelDetail } from '../hooks/useChannelDetail';
import { ChannelDetailPanel } from '../drill/channel.detail.panel';
import { TabSkeleton, EmptyState, ErrorState } from '../kit/states';
import { ChannelIdentity } from '@postmill-ai/frontend/components/shared/channel-identity';
import { DerivedMetricInline } from '../kit/derived-metrics';
import { RefreshButton } from '../kit/refresh-button';
import { AnalyticsFreshness } from '../kit/analytics-freshness';
import { useHealth } from '../hooks/useHealth';
import { PROVIDER_CAPABILITIES } from '@postmill-ai/provider-kernel/domains/social-capabilities';

interface ChannelsTabProps {
  data?: OverviewResponse;
  loading: boolean;
  error?: Error;
  focusIntegration?: string;
  from: string;
  to: string;
  compare: boolean;
  integrations: string[];
  channels: { integrationId: string; name: string; identifier: string; providerName?: string; picture: string }[];
  onSelectChannel: (integrationId: string) => void;
}

const formatChannelKpiValue = (total: number | undefined, format?: string) => {
  const value = total ?? 0;
  if (format === 'percent') return `${value.toFixed(1)}%`;
  if (format === 'currency') {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: 'USD',
      minimumFractionDigits: 0,
    }).format(Math.round(value));
  }
  return new Intl.NumberFormat().format(Math.round(value));
};

const formatChannelKpiChange = (change: number, format?: string) =>
  `${change >= 0 ? '+' : ''}${change.toFixed(1)}${format === 'percent' ? 'pp' : '%'}`;

export const ChannelsTab: FC<ChannelsTabProps> = ({
  data,
  loading,
  error,
  focusIntegration,
  from,
  to,
  compare,
  integrations,
  channels,
  onSelectChannel,
}) => {
  const t = useT();
  const { data: health } = useHealth();
  const healthById = useMemo(
    () => new Map((health || []).map((item) => [item.integrationId, item])),
    [health]
  );

  // Filter here rather than in the shared overview payload: byChannel also feeds
  // campaign reports, public share reports and the agent tool, where a channel
  // may still need to be named even when it cannot report analytics. Capability,
  // not identity, decides — LINE implements analytics() and stays; Slack does not.
  const measurableChannels = useMemo(
    () =>
      data?.byChannel?.filter(
        (channel) => PROVIDER_CAPABILITIES[channel.identifier]?.analytics
      ),
    [data]
  );

  const focusedChannel = useMemo(() => {
    if (!focusIntegration) return undefined;
    return channels.find(
      (channel) =>
        channel.integrationId === focusIntegration &&
        PROVIDER_CAPABILITIES[channel.identifier]?.analytics
    );
  }, [focusIntegration, channels]);

  const {
    data: channelDetail,
    error: channelDetailError,
    mutate: retryChannelDetail,
  } = useChannelDetail({
    integrationId: focusedChannel?.integrationId || '',
    from,
    to,
    compare,
  });

  if (loading) {
    return <TabSkeleton variant="list" />;
  }

  if (error) {
    return <ErrorState title={t('channels_load_failed', 'Failed to load channel data')} />;
  }

  if (!measurableChannels?.length) {
    return <EmptyState title={t('channels_no_data', 'No channel data available')} />;
  }

  return (
    <div className="space-y-[8px]">
      <AnalyticsFreshness showTime={false} showNote />
      {measurableChannels.map((ch) => {
        const mainKpi = ch.kpis?.[0];
        return (
          <div
            key={ch.integrationId}
            className="w-full flex items-center gap-[12px] px-[16px] py-[12px] bg-newTableHeader border border-newTableBorder rounded-[10px] hover:border-newTableText transition-colors"
          >
            <button
              type="button"
              onClick={() => onSelectChannel(ch.integrationId)}
              aria-label={t('view_channel', 'View {{name}}', { name: ch.name, interpolation: { escapeValue: false } })}
              className="flex-1 min-w-0 text-left flex items-center gap-[12px] cursor-pointer focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent/60 rounded-[8px]"
            >
              <ChannelIdentity
                identifier={ch.identifier}
                providerName={ch.providerName}
                accountName={ch.name}
                size={32}
                className="flex-1"
              />
            </button>
            {mainKpi && (
              <div className="text-right">
                <div className="text-[16px] font-semibold tabular-nums">
                  {formatChannelKpiValue(mainKpi.total, mainKpi.format)}
                </div>
                {mainKpi.percentageChange != null && mainKpi.percentageChange !== 0 && (
                  <div
                    className={`text-[12px] tabular-nums ${
                      mainKpi.percentageChange >= 0
                        ? 'text-(--positive,#32d583)'
                        : 'text-(--negative,#f97066)'
                    }`}
                  >
                    {formatChannelKpiChange(
                      mainKpi.percentageChange,
                      mainKpi.format
                    )}
                  </div>
                )}
              </div>
            )}
            {/* 6.2 — derived secondary metrics for this channel (hidden when none). */}
            <DerivedMetricInline derived={ch.derived} />
            <div className="flex flex-wrap items-center justify-end gap-[8px]">
              <AnalyticsFreshness
                lastSyncedAt={healthById.get(ch.integrationId)?.lastSyncedAt}
              />
              <RefreshButton integrationId={ch.integrationId} />
            </div>
          </div>
        );
      })}

      <ChannelDetailPanel
        channel={focusedChannel || { integrationId: '', name: '', identifier: '', picture: '' }}
        data={channelDetail}
        error={channelDetailError}
        open={!!focusIntegration && !!focusedChannel}
        onClose={() => onSelectChannel('')}
        onRetry={() => retryChannelDetail()}
        from={from}
        to={to}
        compare={compare}
      />
    </div>
  );
};
