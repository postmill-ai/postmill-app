'use client';

import React, { useCallback, useMemo, useState } from 'react';
import dayjs from 'dayjs';
import localizedFormat from 'dayjs/plugin/localizedFormat';
import i18next from 'i18next';
import { useIntegrationList } from '@postmill-ai/frontend/components/launches/helpers/use.integration.list';
import { useOverview } from '@postmill-ai/frontend/components/analytics/hooks/useOverview';
import { ErrorState } from '@postmill-ai/frontend/components/analytics/kit/states';
import { useDashboardSummary } from './hooks/useDashboardSummary';
import { LineChart } from '@postmill-ai/frontend/components/analytics/charts/line.chart';
import { OnboardingEmptyState } from '@postmill-ai/frontend/components/ui/onboarding-empty-state';
import { ChartIcon } from '@postmill-ai/frontend/components/ui/icons';
import { DashboardSetup } from './dashboard.setup';
import { SectionCard } from './kit/section-card';
import { DashboardHeader } from './dashboard.header';
import { DashboardSectionMeta } from './customize.popover';
import { greetingForUser } from './dashboard.utils';
import { dayjsForLanguage } from './dayjs-locale';
import { newDayjs } from '@postmill-ai/frontend/components/layout/set.timezone';
import { KpiStrip } from './widgets/kpi.strip';
import { ScheduleTimeline } from './widgets/schedule.timeline';
import { CampaignsWidget } from './widgets/campaigns.widget';
import { InboxWidget } from './widgets/inbox.widget';
import { MediaQueueWidget } from './widgets/media.queue';
import { UsageWidget } from './widgets/usage.widget';
import { RecommendationsStrip } from './widgets/recommendations.strip';
import { AttentionFeed } from './widgets/attention.feed';
import { ChannelsWidget } from './widgets/channels.widget';
import { useAiActive } from '@postmill-ai/frontend/components/layout/use-ai-active';
import { DailyBrief } from './widgets/daily.brief';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useAttention } from './hooks/useAttention';
import { useMediaJobs } from './hooks/useMediaJobs';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';
import { useUser } from '@postmill-ai/frontend/components/layout/user.context';
import { HelpCircleIcon } from '@postmill-ai/frontend/components/ui/icons';
import { ANALYTICS_USAGE_HREF, MEDIA_QUEUE_HREF } from './destinations';
import { useGuidedTourRegistration } from '@postmill-ai/frontend/components/guided-tour/registration';
import { DASHBOARD_TOUR } from '@postmill-ai/frontend/components/guided-tour/definitions';

dayjs.extend(localizedFormat);

export { greetingForUser };

export const DashboardComponent = () => {
  const [briefOpen, setBriefOpen] = useState(false);
  useGuidedTourRegistration({ definition: DASHBOARD_TOUR, enabled: true });
  const aiActive = useAiActive();
  const t = useT();
  const { data: summary, isLoading: summaryLoading } = useDashboardSummary();
  const { data: integrations } = useIntegrationList();
  // Same SWR keys the widgets use, so these are cache reads, not extra requests.
  const { data: attention } = useAttention();
  // Same optimistic gate SectionCard applies to the media widget: fetch until
  // permissions resolve, then stop if the user lacks media:read — otherwise a
  // restricted user's dashboard fires (and SWR retries) a 403 on every mount.
  const permissions = usePermissions();
  const user = useUser();
  const canCompleteSetup =
    permissions.isSuperAdmin || permissions.isOwner || permissions.isAdmin;
  const showSetupIncompleteNotice =
    user?.setupCompleted === false && permissions.isResolved && !canCompleteSetup;
  const canReadMedia =
    !permissions.isResolved || permissions.hasPermission('media', 'read');
  const { data: mediaJobs } = useMediaJobs(canReadMedia);

  const DASHBOARD_SECTIONS: DashboardSectionMeta[] = useMemo(
    () => [
      { id: 'setup', label: t('setup_checklist_label', 'Setup checklist') },
      { id: 'attention', label: t('needs_attention', 'Needs attention') },
      {
        id: 'channels',
        label: t('your_channels', 'Your channels'),
        permission: ['channels', 'read'],
      },
      {
        id: 'kpi',
        label: t('kpi_at_a_glance', 'At a glance'),
        permission: ['analytics', 'read'],
      },
      {
        id: 'trend',
        label: t('trend_label', 'Engagement trend'),
        permission: ['analytics', 'read'],
      },
      {
        id: 'schedule',
        label: t('next_7_days', 'Next 7 days'),
        permission: ['posts', 'read'],
      },
      {
        id: 'campaigns',
        label: t('active_campaigns', 'Active campaigns'),
        permission: ['posts', 'read'],
      },
      { id: 'inbox', label: t('inbox', 'Inbox'), permission: ['comments', 'read'] },
      {
        id: 'media',
        label: t('media_queue', 'Media queue'),
        permission: ['media', 'read'],
      },
      {
        id: 'usage',
        label: t('usage_budget', 'Usage & budget'),
        permission: ['billing', 'read'],
      },
      {
        id: 'recommendations',
        label: t('recommendations_label', 'Recommendations'),
        permission: ['posts', 'read'],
      },
      {
        id: 'brief',
        label: t('daily_brief_section_label', 'Daily brief'),
        permission: ['analytics', 'read'],
      },
    ],
    [t]
  );

  const activeIntegrationIds = useMemo(
    // Array guard: `/integrations/list` is a shared SWR key — a non-array in
    // the cache must never crash the page (Sentry POSTMILL-APP-E).
    () => (Array.isArray(integrations) ? integrations : []).map((i: { id: string }) => i.id),
    [integrations]
  );

  // Home and Analytics share one "today": the configured timezone, not the
  // browser's. The brief window resolves the same zone server-side.
  const from = newDayjs().subtract(6, 'day').format('YYYY-MM-DD');
  const to = newDayjs().format('YYYY-MM-DD');

  const {
    data: overviewData,
    error: overviewError,
    isLoading: overviewLoading,
    mutate: retryOverview,
  } = useOverview({
    from,
    to,
    integrations: activeIntegrationIds,
    compare: false,
  });

  const mainKPI = overviewData?.kpis?.[0];
  const series = useMemo(() => {
    if (!overviewData?.series || !mainKPI) return [];
    return overviewData.series[mainKPI.metric] || [];
  }, [overviewData, mainKPI]);

  const hasOverview = !!overviewData && series.length > 0;

  // Keep the series ISO (KAN-396: the year must not be guessed), with short
  // catalog-formatted ticks and a localized year-bearing full date.
  const chartDateFormat = t('chart_date_format', 'MMM D');
  const resolvedLanguage = i18next.resolvedLanguage;
  const formatChartDate = useCallback(
    (date: string) =>
      dayjsForLanguage(date, resolvedLanguage).format(chartDateFormat),
    [chartDateFormat, resolvedLanguage]
  );
  const formatChartTooltipDate = useCallback(
    (date: string) => dayjsForLanguage(date, resolvedLanguage).format('ll'),
    [resolvedLanguage]
  );

  return (
    <div className="flex-1 min-w-0 p-[16px] mobile:p-[24px] overflow-x-hidden">
      <DashboardHeader
        sections={DASHBOARD_SECTIONS}
        showBriefButton={aiActive === true}
        onBriefClick={() => setBriefOpen((o) => !o)}
      />

      {showSetupIncompleteNotice && (
        <div
          role="note"
          className="mb-[12px] flex items-start gap-[10px] rounded-[12px] border border-newTableBorder bg-newBgColorInner px-[16px] py-[12px] text-[13px] leading-[1.5] text-textColor"
        >
          <HelpCircleIcon size={18} className="mt-[1px] shrink-0 text-btnPrimaryAccent" aria-hidden="true" />
          {t(
            'setup_incomplete_member_notice',
            'Your workspace owner or an admin still needs to finish setup.',
          )}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-[12px]">
        <div className="lg:col-span-12 order-first lg:order-1">
          <DailyBrief open={briefOpen} onOpenChange={setBriefOpen} />
        </div>

        <div className="lg:col-span-12 order-first lg:order-1">
          <DashboardSetup />
        </div>

        <div data-tour="dashboard-attention" className="lg:col-span-12 order-1 lg:order-2">
          <SectionCard
            id="attention"
            title={t('needs_attention', 'Needs attention')}
            badge={attention?.items?.length}
          >
            <AttentionFeed />
          </SectionCard>
        </div>

        <div className="lg:col-span-12 order-2 lg:order-3">
          <SectionCard
            id="channels"
            title={t('your_channels', 'Your channels')}
            permission={['channels', 'read']}
          >
            <ChannelsWidget />
          </SectionCard>
        </div>

        <div data-tour="dashboard-schedule" className="lg:col-span-12 order-2 lg:order-5">
          <SectionCard
            id="schedule"
            title={t('next_7_days', 'Next 7 days')}
            viewAllHref="/posts"
            permission={['posts', 'read']}
          >
            {summaryLoading ? (
              <div className="animate-pulse h-[40px] bg-newTableHeader rounded-[4px]" />
            ) : (
              <ScheduleTimeline upcomingPosts={summary?.upcomingPosts ?? []} />
            )}
          </SectionCard>
        </div>

        <div data-tour="dashboard-performance" className="lg:col-span-4 order-3 lg:order-4">
          <SectionCard
            id="kpi"
            title={t('kpi_at_a_glance', 'At a glance')}
            viewAllHref="/analytics"
            permission={['analytics', 'read']}
          >
            <KpiStrip
              from={from}
              to={to}
              integrationIds={activeIntegrationIds}
            />
          </SectionCard>
        </div>

        <div className="lg:col-span-8 order-4 lg:order-4">
          <SectionCard
            id="trend"
            title={t('trend_title', '7-day engagement')}
            viewAllHref="/analytics"
            permission={['analytics', 'read']}
          >
            {overviewLoading ? (
              <div className="h-[240px] bg-newTableHeader rounded-[12px] animate-pulse" />
            ) : overviewError && !overviewData ? (
              <ErrorState
                title={t('overview_fetch_failed', 'Failed to fetch overview')}
                onRetry={() => retryOverview()}
              />
            ) : hasOverview ? (
              <div className="h-[240px] relative w-full min-w-0">
                <LineChart
                  series={series}
                  height={240}
                  format={mainKPI?.format}
                  formatDate={formatChartDate}
                  formatTooltipDate={formatChartTooltipDate}
                />
              </div>
            ) : (
              <OnboardingEmptyState
                panel
                icon={<ChartIcon />}
                title={t('no_trend_data_title', 'No trend data yet')}
                description={t(
                  'no_trend_data_description',
                  'Publish posts and connect channels to see engagement over time.'
                )}
                topic="analytics"
              />
            )}
          </SectionCard>
        </div>

        <div className="lg:col-span-6 order-6 lg:order-6">
          <SectionCard
            id="campaigns"
            title={t('active_campaigns', 'Active campaigns')}
            viewAllHref="/campaigns"
            permission={['posts', 'read']}
          >
            <CampaignsWidget />
          </SectionCard>
        </div>

        <div className="lg:col-span-6 order-5 lg:order-6">
          <SectionCard
            id="inbox"
            title={t('inbox', 'Inbox')}
            badge={summary?.commentUnreadCount}
            viewAllHref="/replies"
            permission={['comments', 'read']}
          >
            <InboxWidget unreadCount={summary?.commentUnreadCount} />
          </SectionCard>
        </div>

        <div className="lg:col-span-6 order-7 lg:order-7">
          <SectionCard
            id="media"
            title={t('media_queue', 'Media queue')}
            badge={mediaJobs?.counts?.failed7d}
            viewAllHref={MEDIA_QUEUE_HREF}
            permission={['media', 'read']}
          >
            <MediaQueueWidget />
          </SectionCard>
        </div>

        <div className="lg:col-span-6 order-8 lg:order-7">
          <SectionCard
            id="usage"
            title={t('usage_budget', 'Usage & budget')}
            viewAllHref={ANALYTICS_USAGE_HREF}
            permission={['billing', 'read']}
          >
            <UsageWidget />
          </SectionCard>
        </div>

        <div className="lg:col-span-12 order-9 lg:order-8">
          <SectionCard
            id="recommendations"
            title={t('recommendations_label', 'Recommendations')}
            viewAllHref="/analytics?tab=insights"
            permission={['posts', 'read']}
          >
            <RecommendationsStrip />
          </SectionCard>
        </div>
      </div>
    </div>
  );
};
