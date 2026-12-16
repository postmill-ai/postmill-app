'use client';

import { FC, useEffect } from 'react';
import dayjs from 'dayjs';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';
import { useIntegrationList } from '@postmill-ai/frontend/components/launches/helpers/use.integration.list';
import { useHealth, HealthItem } from '../hooks/useHealth';
import { TabSkeleton, EmptyState, ErrorState } from '../kit/states';
import { ChannelIdentity } from '@postmill-ai/frontend/components/shared/channel-identity';
import { RefreshButton } from '../kit/refresh-button';
import { ReconnectButton, ReconnectField } from '../kit/reconnect-button';
import { FetchError } from '../utils';
import { InsightsContentStatus } from './insights.types';

const HealthRow: FC<{
  item: HealthItem;
  canRefresh: boolean;
  providerConfigId?: string | null;
  customFields?: ReconnectField[];
}> = ({
  item,
  canRefresh,
  providerConfigId,
  customFields,
}) => {
  const t = useT();
  const daysBehind = item.lastSnapshotDate
    ? Math.max(
        0,
        dayjs()
          .startOf('day')
          .diff(dayjs(item.lastSnapshotDate).startOf('day'), 'day')
      )
    : 0;
  const daysCollected = Math.round(item.coverage * 7);

  const status = item.refreshNeeded
    ? t('analytics_health_disconnected', 'Disconnected: reconnect to resume')
    : item.disabled
      ? t('analytics_health_paused', 'Paused')
      : !item.supportsAnalytics
        ? t('analytics_health_unsupported', 'Analytics not supported by {{provider}}', {
            provider: item.providerName || t('unavailable_platform', 'Unavailable platform'),
          })
        : !item.lastSnapshotDate
          ? t('analytics_health_no_data', 'No data collected yet')
          : item.stale
            ? t('analytics_health_not_updated', 'Not updated for {{count}} days', {
                count: daysBehind,
              })
            : t('analytics_health_up_to_date', 'Up to date');

  return (
    <div
      data-testid={`health-row-${item.integrationId}`}
      className="flex flex-wrap items-center gap-[12px] p-[16px] bg-newBgColorInner border border-newTableBorder rounded-[12px]"
    >
      <div className="min-w-[220px] flex-1">
        <ChannelIdentity
          identifier={item.identifier}
          providerName={item.providerName}
          accountName={item.name}
          size={32}
        />
        <div
          className={`text-[12px] mt-[6px] ${
            item.refreshNeeded
              ? 'text-dangerText'
              : item.stale && !item.disabled
                ? 'text-priorityMedium'
                : 'text-newTableText'
          }`}
        >
          {status}
        </div>
      </div>

      {item.supportsAnalytics && (
        <div className="shrink-0 text-[12px] text-newTableText text-end">
          {t('analytics_health_days_available', 'Data for {{days}} of the last 7 days', {
            days: daysCollected,
          })}
        </div>
      )}

      <div className="shrink-0 ms-auto">
        {item.refreshNeeded ? (
          <ReconnectButton
            integrationId={item.integrationId}
            identifier={item.identifier}
            providerConfigId={providerConfigId}
            customFields={customFields}
          />
        ) : item.supportsAnalytics && canRefresh ? (
          <RefreshButton
            integrationId={item.integrationId}
            label={t('analytics_refresh_now', 'Refresh now')}
          />
        ) : null}
      </div>
    </div>
  );
};

interface HealthSectionProps {
  onContentStatus?: (status: InsightsContentStatus) => void;
}

export const HealthSection: FC<HealthSectionProps> = ({ onContentStatus }) => {
  const t = useT();
  const permissions = usePermissions();
  const { data, isLoading, error, mutate } = useHealth();
  const { data: integrations, isLoading: integrationsLoading } = useIntegrationList();
  const canRefresh =
    !permissions.isResolved || permissions.hasPermission('analytics', 'update');
  const hasContent = !!data?.length;

  useEffect(() => {
    if (isLoading) return;
    onContentStatus?.(error ? 'error' : hasContent ? 'content' : 'empty');
  }, [error, hasContent, isLoading, onContentStatus]);

  if (isLoading || integrationsLoading) {
    return <TabSkeleton variant="list" />;
  }

  if (error) {
    const fe = error as FetchError;
    return (
      <ErrorState
        title={t('analytics_health_error', 'Failed to load channel health')}
        message={fe.messageKey ? t(fe.messageKey, fe.message) : fe.message}
        onRetry={() => mutate()}
      />
    );
  }

  if (!data || data.length === 0) {
    return (
      <EmptyState
        title={t('analytics_health_empty_title', 'No channels connected')}
        description={t(
          'analytics_health_empty_desc',
          'Connect a channel to start collecting analytics.'
        )}
      />
    );
  }

  return (
    <div className="flex flex-col gap-[12px]">
      <p className="text-[12px] text-newTableText">
        {t(
          'analytics_health_intro',
          'See which channels are current, behind, paused, or need to be reconnected, and how many of the last 7 days have data.'
        )}
      </p>
      <div className="flex flex-col gap-[10px]">
        {data.map((item) => {
          const integration = integrations?.find(
            (candidate: {
              id: string;
              providerConfigId?: string | null;
              customFields?: ReconnectField[];
            }) => candidate.id === item.integrationId
          );
          return (
            <HealthRow
              key={item.integrationId}
              item={item}
              canRefresh={canRefresh}
              providerConfigId={integration?.providerConfigId}
              customFields={integration?.customFields}
            />
          );
        })}
      </div>
    </div>
  );
};
