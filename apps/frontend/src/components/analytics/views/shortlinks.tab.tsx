'use client';

import React, { useMemo } from 'react';
import { useRouter } from 'next/navigation';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { Button } from '@postmill-ai/react/form/button';
import { useShortLinks, useShortLinksTimeseries } from '../hooks/useShortLinks';
import { StatTile } from '../kit/stat-tile';
import { TabSkeleton, ErrorState } from '../kit/states';
import { useShortlinksConfig } from '@postmill-ai/frontend/components/settings/shortlinks/hooks/useShortlinksConfig';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';
import { DataTable } from '@postmill-ai/frontend/components/ui/data-table';
import type { Column } from '@postmill-ai/frontend/components/ui/data-table';
import { EmptyState } from '@postmill-ai/frontend/components/ui/empty-state';
import { LinkIcon } from '@postmill-ai/frontend/components/ui/icons';

interface ShortlinksTabProps {
  from: string;
  to: string;
}

export const ShortlinksTab = ({ from, to }: ShortlinksTabProps) => {
  const t = useT();
  const router = useRouter();
  const permissions = usePermissions();
  const { data: links, isLoading, error } = useShortLinks(from, to);
  const { data: timeseries } = useShortLinksTimeseries(from, to);

  const { data: shortlinksConfig, isLoading: shortlinksConfigLoading } = useShortlinksConfig();
  const activeProviderHasStats = shortlinksConfig?.active?.capabilities?.statistics ?? true;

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
    const canManageShortlinks =
      !permissions.isResolved || permissions.hasPermission('shortlink-config', 'manage');
    const canCreatePost = !permissions.isResolved || permissions.hasPermission('posts', 'create');
    let action: React.ReactNode;

    if (!shortlinksConfigLoading && shortlinksConfig !== undefined) {
      if (!shortlinksConfig?.active && canManageShortlinks) {
        action = (
          <Button onClick={() => router.push('/settings/shortlinks')}>
            {t('set_up_short_links', 'Set up short links')}
          </Button>
        );
      } else if (shortlinksConfig?.active && canCreatePost) {
        action = (
          <Button onClick={() => router.push('/posts/post')}>
            {t('create_post_with_link', 'Create a post with a link')}
          </Button>
        );
      }
    }

    return (
      <EmptyState
        icon={<LinkIcon />}
        title={
          activeProviderHasStats
            ? t('no_links_yet', 'No short links have been created yet.')
            : t('no_stats_for_provider', 'Your active short-link provider doesn\'t expose click analytics.')
        }
        description={t(
          'shortlinks_empty_description',
          'Short links replace long URLs in your posts and count the clicks. They are created when you post a link.'
        )}
        action={action}
      />
    );
  }

  return (
    <div className="flex flex-col gap-[16px]">
      <div className="flex gap-[16px]">
        <StatTile label={t('total_clicks', 'Total Clicks')} value={String(totalClicks)} />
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
