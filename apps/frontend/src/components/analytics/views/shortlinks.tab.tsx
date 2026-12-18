'use client';

import React, { useMemo } from 'react';
import { useRouter } from 'next/navigation';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useShortLinks, useShortLinksTimeseries } from '../hooks/useShortLinks';
import { StatTile } from '../kit/stat-tile';
import { TabSkeleton, ErrorState } from '../kit/states';
import { useShortlinksConfig } from '@postmill-ai/frontend/components/settings/shortlinks/hooks/useShortlinksConfig';
import { DataTable } from '@postmill-ai/frontend/components/ui/data-table';
import type { Column } from '@postmill-ai/frontend/components/ui/data-table';
import { EmptyState } from '../kit/states';
import { EmptyStateAction } from '@postmill-ai/frontend/components/ui/empty-state-action';
import { FilterIcon, LinkIcon } from '@postmill-ai/frontend/components/ui/icons';
import { useOnboardingState } from '@postmill-ai/frontend/components/ui/use-onboarding-state';
import { useAddProvider } from '@postmill-ai/frontend/components/launches/add.provider.component';

interface ShortlinksTabProps {
  from: string;
  to: string;
  filtered?: boolean;
  onClearFilters?: () => void;
}

export const ShortlinksTab = ({ from, to, filtered, onClearFilters }: ShortlinksTabProps) => {
  const t = useT();
  const router = useRouter();
  const addChannel = useAddProvider();
  const { hasChannels, isLoading: onboardingLoading } = useOnboardingState();
  const { data: links, isLoading, error } = useShortLinks(from, to);
  const {
    data: timeseries,
    error: timeseriesError,
    isLoading: timeseriesLoading,
    mutate: retryTimeseries,
  } = useShortLinksTimeseries(from, to);

  const { data: shortlinksConfig, isLoading: shortlinksConfigLoading } = useShortlinksConfig();
  const activeProviderHasStats = shortlinksConfig?.active?.capabilities?.statistics ?? true;
  const actionStateLoading = onboardingLoading || shortlinksConfigLoading;

  const totalClicks = timeseries?.reduce((sum, p) => sum + p.clicks, 0) || 0;
  const totalLinks = links?.length || 0;

  const columns = useMemo<Column<any>[]>(
    () => [
      {
        key: 'shortUrl',
        header: t('short_url', 'Short URL'),
        render: (link: any) => (
          <a href={link.shortUrl} target="_blank" rel="noopener noreferrer" className="text-btnPrimaryAccent hover:underline">
            {link.shortUrl}
          </a>
        ),
      },
      {
        key: 'originalUrl',
        header: t('original_url', 'Original URL'),
        render: (link: any) => (
          <span className="max-w-[300px] truncate block text-newTableText" title={link.originalUrl}>
            {link.originalUrl}
          </span>
        ),
      },
      {
        key: 'clicks',
        header: t('clicks', 'Clicks'),
        align: 'right',
        render: (link: any) => <span className="font-medium">{link.clicks}</span>,
      },
    ],
    [t]
  );

  const topLinks = useMemo(
    () => (links ? [...links].sort((a, b) => b.clicks - a.clicks).slice(0, 50) : []),
    [links]
  );

  if (error) {
    return <ErrorState title={t('failed_to_load_short_links', 'Failed to load short links')} />;
  }

  if (isLoading) {
    return <TabSkeleton variant="list" />;
  }

  if (!links || links.length === 0) {
    const title = filtered
      ? t('shortlinks_no_filtered_results', 'No short links match these filters')
      : activeProviderHasStats
        ? t('no_links_yet', 'No short links have been created yet.')
        : t('no_stats_for_provider', 'Your active short-link provider doesn\'t expose click analytics.');
    const description = filtered
      ? t('empty_state_clear_filters_description', 'Clear the filters to see your content again.')
      : activeProviderHasStats
        ? t('shortlinks_empty_description', 'Short links replace long URLs in your posts and count the clicks. They are created when you post a link.')
        : t('shortlinks_no_stats_description', 'Short links still replace long URLs in your posts. They are created when you post a link.');
    let action: React.ReactNode;

    if (filtered && onClearFilters) {
      action = (
        <EmptyStateAction secondary onClick={onClearFilters}>
          {t('clear_filters', 'Clear filters')}
        </EmptyStateAction>
      );
    } else if (!actionStateLoading && !hasChannels) {
      action = (
        <EmptyStateAction permission={['channels', 'create']} onClick={addChannel}>
          {t('connect_a_channel', 'Connect a channel')}
        </EmptyStateAction>
      );
    } else if (!actionStateLoading && !shortlinksConfig?.active) {
      action = (
        <EmptyStateAction
          permission={['shortlink-config', 'manage']}
          onClick={() => router.push('/settings/shortlinks')}
        >
          {t('set_up_short_links', 'Set up short links')}
        </EmptyStateAction>
      );
    } else if (!actionStateLoading) {
      action = (
        <EmptyStateAction permission={['posts', 'create']} onClick={() => router.push('/posts/post')}>
          {t('create_post_with_link', 'Create a post with a link')}
        </EmptyStateAction>
      );
    }

    return (
      <EmptyState
        icon={filtered ? <FilterIcon /> : <LinkIcon />}
        title={title}
        description={description}
        action={action}
      />
    );
  }

  return (
    <div className="flex flex-col gap-[16px]">
      <div className="flex gap-[16px]">
        {timeseriesError ? (
          <ErrorState
            title={t('short_links_timeseries_fetch_failed', 'Failed to load short link timeseries')}
            onRetry={() => retryTimeseries()}
          />
        ) : (
          <StatTile
            label={t('total_clicks', 'Total Clicks')}
            value={timeseriesLoading ? '—' : String(totalClicks)}
          />
        )}
        <StatTile label={t('total_links', 'Total Links')} value={String(totalLinks)} />
      </div>

      <div className="flex flex-col gap-[8px]">
        <div className="text-[14px] font-semibold">{t('top_links', 'Top Links')}</div>
        {totalLinks > 50 && (
          <div className="text-[12px] text-newTableText">
            {t('top_n_of_m', 'Top 50 of {{count}}', { count: totalLinks })}
          </div>
        )}
        <DataTable
          columns={columns}
          data={topLinks}
          keyExtractor={(link: any) => link.id}
        />
      </div>
    </div>
  );
};
