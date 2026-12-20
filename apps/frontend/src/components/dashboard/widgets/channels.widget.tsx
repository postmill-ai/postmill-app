'use client';

import { FC, useMemo, useState } from 'react';
import Link from 'next/link';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { Button } from '@postmill-ai/react/form/button';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { ChannelAvatar } from '@postmill-ai/frontend/components/analytics/kit/channel-avatar';
import { EmptyState, ErrorState, TabSkeleton } from '@postmill-ai/frontend/components/analytics/kit/states';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';
import { useAddProvider } from '@postmill-ai/frontend/components/launches/add.provider.component';
import { useIntegrationList } from '@postmill-ai/frontend/components/launches/helpers/use.integration.list';
import { useProviderCatalog } from '@postmill-ai/frontend/components/settings/shared/use-provider-catalog';
import { resolveReconnectAction } from '@postmill-ai/frontend/components/launches/helpers/reconnect-url';

interface DashboardIntegration {
  id: string;
  name: string;
  identifier: string;
  providerName?: string;
  providerConfigId?: string | null;
  customFields?: unknown;
  isCustomFields?: boolean;
  disabled?: boolean;
  inBetweenSteps?: boolean;
  refreshNeeded?: boolean;
}

const singleLine = (value: string | undefined) =>
  value?.replace(/\s+/g, ' ').trim() || undefined;

export const reconnectChannel = async (
  request: ReturnType<typeof useFetch>,
  integration: Pick<
    DashboardIntegration,
    'id' | 'identifier' | 'providerConfigId' | 'customFields' | 'isCustomFields'
  >,
  navigate: (url: string) => void = (url) => window.location.assign(url)
) => {
  const action = resolveReconnectAction({
    providerIdentifier: integration.identifier,
    integrationId: integration.id,
    providerConfigId: integration.providerConfigId,
    customFields: integration.customFields,
    isCustomFields: integration.isCustomFields,
  });
  if (action.kind === 'settings') {
    navigate(action.path);
    return;
  }
  const response = await request(action.url);
  const data = await response.json().catch(() => null);
  if (!response.ok || data?.err || typeof data?.url !== 'string' || !data.url) {
    throw new Error('reconnect_failed');
  }
  navigate(data.url);
};

export const ChannelsWidget: FC = () => {
  const t = useT();
  const fetch = useFetch();
  const toaster = useToaster();
  const permissions = usePermissions();
  const { data, error, isLoading, mutate } = useIntegrationList();
  const { data: catalog } = useProviderCatalog('social');
  const addChannel = useAddProvider(() => mutate());
  const [reconnectingId, setReconnectingId] = useState<string | null>(null);

  const integrations = useMemo(
    () => (Array.isArray(data) ? (data as DashboardIntegration[]) : []),
    [data]
  );
  const platformNames = useMemo(() => {
    const names: Record<string, string> = {};
    for (const entry of catalog ?? []) {
      const name = singleLine(entry.displayName);
      if (name && (!names[entry.providerId] || entry.status === 'active')) {
        names[entry.providerId] = name;
      }
    }
    return names;
  }, [catalog]);

  const canCreate =
    !permissions.isResolved || permissions.hasPermission('channels', 'create');

  const reconnect = async (integration: DashboardIntegration) => {
    if (reconnectingId) return;
    setReconnectingId(integration.id);
    try {
      await reconnectChannel(fetch, integration);
    } catch {
      toaster.show(
        t('channel_reconnect_failed', 'Could not reconnect the channel'),
        'warning'
      );
      setReconnectingId(null);
    }
  };

  const addButton = (
    <Button secondary onClick={addChannel} className="h-[32px] px-[12px] text-[12px]">
      + {t('add_channel', 'Add Channel')}
    </Button>
  );

  if (isLoading) return <TabSkeleton variant="list" />;
  if (error && !integrations.length) {
    return (
      <ErrorState
        title={t('failed_to_load_channels', 'Failed to load channels')}
        onRetry={() => mutate()}
      />
    );
  }

  if (!integrations.length) {
    return (
      <EmptyState
        title={t('no_channels_connected_title', 'No channels connected')}
        description={t(
          'no_channels_connected_description',
          'Connect a social channel to start scheduling and publishing posts.'
        )}
        action={canCreate ? addButton : undefined}
      />
    );
  }

  return (
    <div className="flex flex-col gap-[12px]">
      <div className="grid grid-cols-1 gap-[8px] md:grid-cols-2 xl:grid-cols-3">
        {integrations.map((integration) => {
          const platformName =
            singleLine(integration.providerName) ??
            platformNames[integration.identifier] ??
            t('social_channel_fallback', 'Social channel');
          const needsReconnect = !!integration.refreshNeeded;
          const status = needsReconnect
            ? t('reconnect', 'Reconnect')
            : integration.disabled
              ? t('disabled', 'Disabled')
              : integration.inBetweenSteps
                ? t('setup_incomplete', 'Setup incomplete')
                : t('connected_status', 'Connected');

          return (
            <div
              key={integration.id}
              className="flex items-center gap-[12px] rounded-[10px] border border-newTableBorder bg-newTableHeader p-[10px]"
            >
              <ChannelAvatar
                src={integration.identifier === 'youtube'
                  ? '/icons/platforms/youtube.svg'
                  : `/icons/platforms/${integration.identifier}.png`}
                identifier={integration.identifier}
                name={platformName}
                size={32}
                className="rounded-full object-cover"
              />
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13px] font-medium text-textColor">
                  {platformName}
                </div>
                <div className="truncate text-[12px] text-newTableText">
                  {integration.name}
                </div>
              </div>
              <div className="shrink-0">
                {needsReconnect && canCreate ? (
                  <Button
                    danger
                    loading={reconnectingId === integration.id}
                    onClick={() => reconnect(integration)}
                    className="h-[30px] px-[10px] text-[12px]"
                  >
                    {t('reconnect', 'Reconnect')}
                  </Button>
                ) : (
                  <span
                    className={`text-[12px] font-medium ${
                      needsReconnect
                        ? 'text-dangerText'
                        : integration.disabled || integration.inBetweenSteps
                          ? 'text-newTableText'
                          : 'text-(--positive)'
                    }`}
                  >
                    {status}
                  </span>
                )}
              </div>
            </div>
          );
        })}
      </div>
      <div className="flex items-center justify-between gap-[12px] pt-[4px]">
        <Link
          href="/settings/channels"
          className="text-[12px] font-medium text-newTableText transition-colors hover:text-textColor"
        >
          {t('manage', 'Manage')}
        </Link>
        {canCreate && addButton}
      </div>
    </div>
  );
};
