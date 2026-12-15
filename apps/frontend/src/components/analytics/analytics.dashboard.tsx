'use client';

import { FC, useCallback, useEffect, useMemo } from 'react';
import { useSearchParams, useRouter } from 'next/navigation';
import clsx from 'clsx';
import useSWR from 'swr';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useOverview } from './hooks/useOverview';
import { useIntegrationList } from '@postmill-ai/frontend/components/launches/helpers/use.integration.list';
import { Integrations } from '@postmill-ai/frontend/components/launches/calendar.context';
import { AnalyticsFilterBar } from './filters/filter.bar';
import { OverviewTab } from './views/overview.tab';
import { ChannelsTab } from './views/channels.tab';
import { PostsTab } from './views/posts.tab';
import { DrillBreadcrumb } from './drill/drill.breadcrumb';
import { createFetchError, DrillState, OverviewResponse } from './utils';
import { usePosts } from './hooks/usePosts';
import { ErrorBoundary } from './error.boundary';
import { ExportButton } from './export.button';
import { ShareButton } from './share.button';
import { CampaignBand } from './charts/line.chart';
import { InsightsTab } from './views/insights.tab';
import { InsightsSection } from './views/insights.types';
import { WatchlistTab } from './views/watchlist.tab';
import { ShortlinksTab } from './views/shortlinks.tab';
import { UsageTab } from './views/usage.tab';
import { PostAnalyticsDrawer } from './post-analytics.drawer';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { OverflowTabs } from '@postmill-ai/frontend/components/ui/overflow-tabs';
import { OnboardingEmptyState } from '@postmill-ai/frontend/components/ui/onboarding-empty-state';
import { ChartIcon, FilterIcon } from '@postmill-ai/frontend/components/ui/icons';
import {
  getTimezone,
  newDayjs,
} from '@postmill-ai/frontend/components/layout/set.timezone';
import { loadCampaignCatalog } from '@postmill-ai/frontend/components/campaigns/hooks/campaign-catalog';

// The default range and "Today" must agree with the Home tile: both read the
// configured timezone (browser only when it is unset).
function getDefaultFrom(): string {
  return newDayjs().subtract(29, 'day').format('YYYY-MM-DD');
}

function getDefaultTo(): string {
  return newDayjs().format('YYYY-MM-DD');
}

const POSTS_PAGE_SIZE = 25;

function isDataEmpty(data: OverviewResponse | undefined): boolean {
  if (!data) return true;
  const hasKpis = !!data.kpis?.length;
  const hasSeries = !!data.series && Object.keys(data.series).length > 0;
  const hasChannels = !!data.byChannel?.length;
  return !hasKpis && !hasSeries && !hasChannels;
}

interface CampaignListItem {
  id: string;
  name: string;
  integrationIds?: string[];
  startDate?: string | null;
  endDate?: string | null;
  color?: string | null;
}

// One hook per resource (repo SWR convention) — the org's campaign list used
// for the filter dropdown and the overview chart's campaign bands (6.5).
const useAnalyticsCampaigns = () => {
  const fetch = useFetch();
  return useSWR<CampaignListItem[]>('/campaigns', () =>
    loadCampaignCatalog(fetch, () => {
      throw createFetchError('campaigns_fetch_failed', 'Failed to load campaigns');
    })
  );
};

export const AnalyticsDashboard: FC = () => {
  const t = useT();
  const router = useRouter();
  const searchParams = useSearchParams();

  const from = searchParams.get('from') || getDefaultFrom();
  const to = searchParams.get('to') || getDefaultTo();
  const compare = searchParams.get('compare') !== 'false';
  const rawTab = searchParams.get('tab') || 'overview';
  // Legacy deep-links select the corresponding Insights panel. Older anomaly
  // notifications omitted section, but their metric identifies the Alerts view.
  const legacyInsights = rawTab === 'best-time' || rawTab === 'recommendations';
  const tab = (legacyInsights ? 'insights' : rawTab) as DrillState['tab'];
  const requestedInsightsSection = searchParams.get('section');
  const legacyNotificationInsights =
    rawTab === 'insights' && !requestedInsightsSection && !!searchParams.get('metric');
  const insightsSection = legacyInsights
    ? rawTab
    : requestedInsightsSection || (legacyNotificationInsights ? 'alerts' : undefined);
  const drillMetric = searchParams.get('metric') || undefined;
  const focusIntegration = searchParams.get('focusIntegration') || undefined;
  const focusDate = searchParams.get('focusDate') || undefined;
  const focusPost = searchParams.get('focusPost') || undefined;
  const postsPage = +(searchParams.get('page') || 1);

  const { data: integrationsData } = useIntegrationList();
  const integrations = useMemo(
    // Array guard: `/integrations/list` is a shared SWR key — a non-array in
    // the cache must never crash the page (Sentry POSTMILL-APP-K).
    () => (Array.isArray(integrationsData) ? integrationsData : []) as Integrations[],
    [integrationsData]
  );
  const allIntegrationIds = useMemo(
    () => integrations.map((i) => i.id),
    [integrations]
  );
  // Display shape consumed by ChannelsTab (name/picture lookup).
  const channels = useMemo(
    () =>
      integrations.map((i) => ({
        integrationId: i.id,
        name: i.name,
        identifier: i.identifier,
        providerName: i.providerName,
        picture: i.picture,
      })),
    [integrations]
  );

  // Channels & campaigns are URL-driven; empty selection means "all".
  const urlIntegrations = searchParams.get('integrations');
  const selectedChannels = useMemo(
    () => (urlIntegrations ? urlIntegrations.split(',') : []),
    [urlIntegrations]
  );

  const urlCampaigns = searchParams.get('campaigns');
  const selectedCampaigns = useMemo(
    () => (urlCampaigns ? urlCampaigns.split(',') : []),
    [urlCampaigns]
  );

  const { data: campaignData } = useAnalyticsCampaigns();
  const campaignList = useMemo(
    () => (Array.isArray(campaignData) ? campaignData : []),
    [campaignData]
  );
  const campaigns = useMemo(
    () => campaignList.map((c) => ({ id: c.id, name: c.name })),
    [campaignList]
  );

  // 6.5 — campaign date ranges for the overview chart annotations. The chart
  // plugin filters to intersecting bands + clamps, so we pass all dated
  // campaigns (ongoing ones extend to the visible end).
  const campaignBands = useMemo<CampaignBand[]>(
    () =>
      campaignList
        .filter((c) => c.startDate)
        .map((c) => ({
          name: c.name,
          from: (c.startDate as string).slice(0, 10),
          to: c.endDate ? (c.endDate as string).slice(0, 10) : to,
          color: c.color || undefined,
        })),
    [campaignList, to]
  );

  // The user's explicit channel selection rides into the fetches unchanged —
  // the server intersects campaign posts with the integration filter itself.
  // Client-side intersecting with the campaigns' channels sent an EMPTY
  // `integrations=` when the sets were disjoint, which the backend reads as
  // "no restriction" and silently returned every channel's campaign data.
  const activeIntegrations = useMemo(
    () => (selectedChannels.length ? selectedChannels : allIntegrationIds),
    [selectedChannels, allIntegrationIds]
  );

  const {
    data: overviewData,
    isLoading: overviewLoading,
    error: overviewError,
  } = useOverview({
    from,
    to,
    integrations: activeIntegrations,
    compare,
    campaigns: selectedCampaigns,
  });

  // Campaign scope (1.6): the overview response flags itself `campaign-posts`
  // when campaign-filtered, so metrics derive from post snapshots only.
  const campaignScoped = overviewData?.scope === 'campaign-posts';

  const {
    data: postsData,
    isLoading: postsLoading,
    error: postsError,
  } = usePosts(
    tab === 'posts'
      ? {
          from,
          to,
          integrations: activeIntegrations,
          sort: searchParams.get('sort') || 'publishedAt',
          dir: (searchParams.get('dir') as 'asc' | 'desc') || 'desc',
          page: postsPage,
          limit: POSTS_PAGE_SIZE,
          tz: getTimezone(),
          campaigns: selectedCampaigns,
        }
      : undefined
  );

  const updateParams = useCallback(
    (updates: Record<string, string | undefined>) => {
      const params = new URLSearchParams(searchParams.toString());
      Object.entries(updates).forEach(([key, value]) => {
        if (value === undefined || value === '') {
          params.delete(key);
        } else {
          params.set(key, value);
        }
      });
      router.replace(`/analytics?${params.toString()}`);
    },
    [router, searchParams]
  );

  // A stale or manually constructed deep link can point past the last page.
  // The API then returns an empty list with a positive total, which used to
  // render an unrecoverable "no posts" state. Clamp to the last valid page as
  // soon as the response tells us how many pages exist.
  useEffect(() => {
    if (tab !== 'posts' || postsLoading || postsError || !postsData) return;
    if (postsData.total <= 0) return;

    const lastPage = Math.max(1, Math.ceil(postsData.total / POSTS_PAGE_SIZE));
    if (postsPage > lastPage) {
      updateParams({ page: lastPage > 1 ? String(lastPage) : undefined });
    }
  }, [tab, postsLoading, postsError, postsData, postsPage, updateParams]);

  const handleChannelChange = useCallback(
    (ids: string[]) => {
      updateParams({
        integrations:
          ids.length && ids.length < allIntegrationIds.length
            ? ids.join(',')
            : undefined,
        page: '1',
      });
    },
    [allIntegrationIds, updateParams]
  );

  const handleCampaignsChange = useCallback(
    (ids: string[]) => {
      updateParams({ campaigns: ids.length ? ids.join(',') : undefined, page: '1' });
    },
    [updateParams]
  );

  const handleRangeChange = useCallback(
    (range: { from: string; to: string; compare: boolean }) => {
      updateParams({
        from: range.from,
        to: range.to,
        compare: String(range.compare),
        page: '1',
      });
    },
    [updateParams]
  );

  const handleTabChange = useCallback(
    (newTab: string) => {
      updateParams({ tab: newTab });
    },
    [updateParams]
  );

  const handleInsightsSectionChange = useCallback(
    (section: InsightsSection) => {
      updateParams({ tab: 'insights', section });
    },
    [updateParams]
  );

  const handleSelectMetric = useCallback(
    (metric: string) => {
      updateParams({ metric: metric || undefined });
    },
    [updateParams]
  );

  const handleSelectChannel = useCallback(
    (integrationId: string) => {
      updateParams({ focusIntegration: integrationId, tab: 'channels' });
    },
    [updateParams]
  );

  const handleSelectDate = useCallback(
    (date: string, metric?: string) => {
      if (date) {
        updateParams({
          focusDate: date,
          metric:
            metric ||
            drillMetric ||
            overviewData?.groups?.find((group) => group.primary)?.metric ||
            overviewData?.kpis?.[0]?.metric,
        });
        return;
      }
      // Closing the day drawer clears what the click set (date + metric).
      updateParams({ focusDate: undefined, metric: undefined });
    },
    [updateParams, drillMetric, overviewData]
  );

  const handleSelectPost = useCallback(
    (postId: string) => {
      updateParams({ focusPost: postId || undefined });
    },
    [updateParams]
  );

  // 6.1 — the post drawer is opened by a `focusPost` deep-link (alert "View top
  // post" / anomaly notification). Closing it clears `focusPost`; `metric` only
  // ever rides in via that same link, so drop it too.
  const handleCloseFocusPost = useCallback(() => {
    updateParams({ focusPost: undefined, metric: undefined });
  }, [updateParams]);

  const handleReset = useCallback(() => {
    updateParams({
      metric: undefined,
      focusIntegration: undefined,
      focusDate: undefined,
      focusPost: undefined,
      tab: undefined,
    });
  }, [updateParams]);

  const hasDateFilter = from !== getDefaultFrom() || to !== getDefaultTo();
  const hasActiveFilters = Boolean(
    selectedChannels.length ||
    selectedCampaigns.length ||
    hasDateFilter
  );

  const clearFilters = useCallback(() => {
    updateParams({
      from: undefined,
      to: undefined,
      compare: undefined,
      integrations: undefined,
      campaigns: undefined,
      page: undefined,
    });
  }, [updateParams]);

  const handlePageChange = useCallback(
    (page: number) => {
      updateParams({ page: String(page) });
    },
    [updateParams]
  );

  const handleSortChange = useCallback(
    (sort: string, dir: 'asc' | 'desc') => {
      updateParams({ sort, dir, page: '1' });
    },
    [updateParams]
  );

  // When the org-level empty block is shown, the tab content is skipped so the
  // user doesn't get a second, redundant empty chart card beneath it.
  const showEmptyBlock =
    !overviewLoading &&
    !overviewError &&
    (tab === 'overview' || tab === 'channels') &&
    isDataEmpty(overviewData);

  const drill: DrillState = {
    metric: drillMetric,
    focusIntegration,
    focusDate,
    focusPost,
    tab,
  };
  const tabLabels: Record<string, string> = {
    overview: t('analytics_tab_overview', 'Overview'),
    channels: t('analytics_tab_channels', 'Channels'),
    posts: t('analytics_tab_posts', 'Posts'),
    insights: t('analytics_tab_insights', 'Insights'),
    shortlinks: t('analytics_tab_shortlinks', 'Links'),
    watchlist: t('analytics_tab_watchlist', 'Watchlist'),
    usage: t('analytics_tab_usage', 'Usage'),
  };

  // Inline on desktop; on mobile the first three stay inline and the rest fold
  // into the ⋮ menu (OverflowTabs). Without it "Watchlist" and "Usage" were
  // clipped off the right edge with the scrollbar suppressed — unreachable.
  const tabItems = (
    ['overview', 'channels', 'posts', 'insights', 'shortlinks', 'watchlist', 'usage'] as const
  ).map((key) => ({ key, label: tabLabels[key] }));

  return (
    <ErrorBoundary>
      <div
        className="flex-1 flex flex-col min-h-0 min-w-0"
      >
        <div className="sticky top-0 z-40 bg-newBgColor border-b border-newTableBorder px-[24px] py-[12px] mobile:px-[16px]">
          <AnalyticsFilterBar
            from={from}
            to={to}
            compare={compare}
            onRangeChange={handleRangeChange}
            integrations={integrations}
            selectedChannels={selectedChannels}
            onChannelsChange={handleChannelChange}
            campaigns={campaigns}
            selectedCampaigns={selectedCampaigns}
            onCampaignsChange={handleCampaignsChange}
            onClearAll={clearFilters}
            exportSlot={
              <div className="flex items-center gap-[8px]">
                <ShareButton />
                <ExportButton
                  from={from}
                  to={to}
                  integrations={activeIntegrations}
                  compare={compare}
                  campaigns={selectedCampaigns}
                />
              </div>
            }
          />
        </div>

        <div className="flex-1 min-w-0 overflow-y-auto px-[24px] py-[16px] mobile:px-[16px]">
          {campaignScoped && (
            <div className="flex items-center gap-[8px] mb-[16px] px-[14px] py-[10px] rounded-[10px] bg-newTableHeader border border-newTableBorder text-[13px] text-newTableText">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="text-amber-600 shrink-0">
                <circle cx="12" cy="12" r="10" />
                <path d="M12 8v4m0 4h.01" strokeLinecap="round" />
              </svg>
              <span>
                {t(
                  'analytics_campaign_scope_note',
                  "Post metrics only — channel metrics like followers aren't campaign-scoped."
                )}
              </span>
            </div>
          )}
          <DrillBreadcrumb
            drill={drill}
            onReset={handleReset}
            onNavigate={(updates) =>
              updateParams(updates as Record<string, string>)
            }
          />

          <OverflowTabs
            items={tabItems.map((item) => ({ key: item.key, label: item.label }))}
            activeKey={tab}
            onSelect={handleTabChange}
            ariaLabel={t('more_analytics_tabs', 'More analytics tabs')}
            listAriaLabel={t('analytics_tabs', 'Analytics tabs')}
            className="mb-[16px]"
          />

          {showEmptyBlock && (
            <div className="mb-[16px] bg-newBgColorInner border border-newTableBorder rounded-[12px]">
              <OnboardingEmptyState
                panel
                icon={hasActiveFilters ? <FilterIcon /> : <ChartIcon />}
                title={hasActiveFilters
                  ? t('comment_inbox.no_filtered_results', 'Nothing matches these filters')
                  : t('analytics_empty_title', 'No analytics data yet')}
                description={hasActiveFilters
                  ? t('empty_state_clear_filters_description', 'Clear the filters to see your content again.')
                  : t('analytics_empty_desc', 'Analytics appears after your first scheduled collection (requires connected channels and background jobs configured).')}
                topic="analytics"
                filtered={hasActiveFilters}
                onClearFilters={clearFilters}
              />
            </div>
          )}

          {tab === 'overview' && !showEmptyBlock && (
            <ErrorBoundary>
              <OverviewTab
                data={overviewData}
                loading={overviewLoading}
                error={overviewError}
                from={from}
                to={to}
                integrations={activeIntegrations}
                compare={compare}
                campaigns={selectedCampaigns}
                campaignBands={campaignBands}
                selectedMetric={drillMetric}
                selectedDate={focusDate}
                focusIntegration={focusIntegration}
                onSelectMetric={handleSelectMetric}
                onSelectDate={handleSelectDate}
                onSelectChannel={handleSelectChannel}
              />
            </ErrorBoundary>
          )}
          {tab === 'channels' && !showEmptyBlock && (
            <ErrorBoundary>
              <ChannelsTab
                data={overviewData}
                loading={overviewLoading}
                error={overviewError}
                focusIntegration={focusIntegration}
                from={from}
                to={to}
                compare={compare}
                integrations={activeIntegrations}
                channels={channels}
                onSelectChannel={handleSelectChannel}
              />
            </ErrorBoundary>
          )}
          {tab === 'insights' && (
            <ErrorBoundary>
              <InsightsTab
                integrations={activeIntegrations}
                section={insightsSection}
                onSectionChange={handleInsightsSectionChange}
              />
            </ErrorBoundary>
          )}
          {tab === 'watchlist' && (
            <ErrorBoundary>
              <WatchlistTab from={from} to={to} />
            </ErrorBoundary>
          )}
          {tab === 'usage' && (
            <ErrorBoundary>
              <UsageTab />
            </ErrorBoundary>
          )}
          {tab === 'shortlinks' && (
            <ErrorBoundary>
              <ShortlinksTab from={from} to={to} filtered={hasDateFilter} onClearFilters={clearFilters} />
            </ErrorBoundary>
          )}
          {tab === 'posts' && (
            <ErrorBoundary>
              <PostsTab
                posts={postsData?.posts}
                total={postsData?.total || 0}
                loading={postsLoading}
                error={postsError}
                page={postsPage}
                limit={POSTS_PAGE_SIZE}
                sort={searchParams.get('sort') || 'publishedAt'}
                dir={(searchParams.get('dir') as 'asc' | 'desc') || 'desc'}
                overviewHasActivity={overviewData?.kpis.some((kpi) => kpi.total > 0)}
                onPageChange={handlePageChange}
                onSortChange={handleSortChange}
                filtered={hasActiveFilters}
                onClearFilters={clearFilters}
              />
            </ErrorBoundary>
          )}
        </div>
      </div>
      {focusPost && (
        <PostAnalyticsDrawer
          postId={focusPost}
          open
          onClose={handleCloseFocusPost}
        />
      )}
    </ErrorBoundary>
  );
};
