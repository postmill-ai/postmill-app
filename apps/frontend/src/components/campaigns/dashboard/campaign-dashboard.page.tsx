'use client';

import { FC, useEffect } from 'react';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { pushAgentUiContext } from '@postmill-ai/frontend/components/agent/agent-context-bridge';
import Link from 'next/link';
import { Button } from '@postmill-ai/react/form/button';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { OverflowTabs } from '@postmill-ai/frontend/components/ui/overflow-tabs';
import { useCampaignDashboard } from '@postmill-ai/frontend/components/campaigns/hooks/campaign.hooks';
import { DashboardHeader } from '@postmill-ai/frontend/components/campaigns/dashboard/dashboard-header';
import { CampaignFilesSection } from '@postmill-ai/frontend/components/campaigns/dashboard/campaign-files-section';
import { CampaignPostsSection } from '@postmill-ai/frontend/components/campaigns/dashboard/campaign-posts-section';
import { ChangelogPanel } from '@postmill-ai/frontend/components/campaigns/dashboard/changelog-panel';
import { CampaignDiscussionSection } from '@postmill-ai/frontend/components/campaigns/dashboard/campaign-discussion-section';
import { CampaignOverview } from '@postmill-ai/frontend/components/campaigns/dashboard/campaign-overview';
import { CampaignSettings } from '@postmill-ai/frontend/components/campaigns/dashboard/campaign-settings';
import { useCampaignNewPost } from '@postmill-ai/frontend/components/campaigns/dashboard/use-campaign-new-post';
import {
  CampaignPostFilter,
  CampaignSettingsSection,
  CampaignTab,
  campaignDashboardUrl,
  resolveCampaignDashboardLocation,
} from '@postmill-ai/frontend/components/campaigns/dashboard/campaign-dashboard-navigation';

export const CampaignDashboardPage: FC = () => {
  const t = useT();
  const router = useRouter();
  const searchParams = useSearchParams();
  const { id } = useParams<{ id: string }>();
  const { data, isLoading, error, mutate } = useCampaignDashboard(id);
  const { openNewPost, opening } = useCampaignNewPost(id, mutate);
  const location = resolveCampaignDashboardLocation(
    id,
    searchParams.get('tab'),
    searchParams.get('section'),
    searchParams.get('filter')
  );

  useEffect(() => {
    if (location.redirect) router.replace(location.redirect);
  }, [location.redirect, router]);

  useEffect(() => {
    return pushAgentUiContext({ view: 'campaigns', selectedCampaignId: id });
  }, [id]);

  const selectTab = (tab: CampaignTab) => {
    router.push(campaignDashboardUrl(id, tab));
  };
  const selectPostFilter = (filter: CampaignPostFilter) => {
    router.push(campaignDashboardUrl(id, 'posts', { postFilter: filter }));
  };
  const selectSettingsSection = (section: CampaignSettingsSection) => {
    router.push(campaignDashboardUrl(id, 'settings', { settingsSection: section }));
  };

  if (location.redirect) return null;

  if (error) {
    const notFound = (error as { status?: number })?.status === 404;
    return (
      <div className="w-full flex flex-col items-center justify-center gap-[14px] py-[80px] px-[24px] text-center">
        <div className="w-[56px] h-[56px] rounded-full bg-newBgColorInner border border-newTableBorder flex items-center justify-center text-newTableText">
          <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />
            {notFound ? <path d="m9.5 11.5 5 5m0-5-5 5" /> : <path d="M12 10v4m0 3h.01" />}
          </svg>
        </div>
        <div className="flex flex-col gap-[4px]">
          <h2 className="text-[18px] font-semibold text-textColor">
            {notFound
              ? t('campaign_not_found', 'Campaign not found')
              : t('campaign_load_failed_title', "We couldn't load this campaign")}
          </h2>
          <p className="text-[13px] text-newTableText max-w-[380px]">
            {notFound
              ? t('campaign_not_found_hint', 'This campaign may have been deleted or moved. Head back to pick another one.')
              : t('campaign_load_failed_hint', 'Something went wrong loading this campaign. Try again, or head back to your campaigns.')}
          </p>
        </div>
        <div className="flex items-center gap-[8px]">
          {!notFound && <Button secondary onClick={() => mutate()}>{t('retry', 'Retry')}</Button>}
          <Link href="/campaigns"><Button>{t('back_to_campaigns', 'Back to campaigns')}</Button></Link>
        </div>
      </div>
    );
  }
  if (isLoading || !data) {
    return <div className="p-[24px] text-center text-newTableText">{t('loading', 'Loading')}</div>;
  }

  const tabs: { key: CampaignTab; label: string }[] = [
    { key: 'overview', label: t('overview', 'Overview') },
    {
      key: 'posts',
      label: `${t('posts', 'Posts')}${data.posts?.length ? ` ${data.posts.length}` : ''}`,
    },
    { key: 'files', label: t('files', 'Files') },
    { key: 'team-notes', label: t('team_notes', 'Team notes') },
    { key: 'activity', label: t('activity', 'Activity') },
    { key: 'settings', label: t('settings', 'Settings') },
  ];

  return (
    <div className="w-full flex flex-col gap-[24px] p-[24px]">
      <DashboardHeader
        campaign={data.campaign}
        onMutate={mutate}
        onNewPost={openNewPost}
        newPostLoading={opening}
      />

      <OverflowTabs
        items={tabs}
        activeKey={location.tab}
        onSelect={(key) => selectTab(key as CampaignTab)}
        semantics="tabs"
        ariaLabel={t('more_sections', 'More sections')}
        listAriaLabel={t('campaign_sections', 'Campaign sections')}
      />

      {location.tab === 'overview' && (
        <CampaignOverview
          campaignId={id}
          dashboard={data}
          onSelectPosts={selectPostFilter}
        />
      )}
      {location.tab === 'posts' && (
        <CampaignPostsSection
          campaignId={id}
          posts={data.posts}
          filter={location.postFilter}
          onFilterChange={selectPostFilter}
          onMutate={mutate}
        />
      )}
      {location.tab === 'files' && (
        <CampaignFilesSection campaignId={id} onMutate={mutate} />
      )}
      {location.tab === 'team-notes' && <CampaignDiscussionSection campaignId={id} />}
      {location.tab === 'activity' && <ChangelogPanel logs={data.recentChangelog} />}
      {location.tab === 'settings' && (
        <CampaignSettings
          campaignId={id}
          dashboard={data}
          section={location.settingsSection}
          onSectionChange={selectSettingsSection}
          onMutate={mutate}
        />
      )}
    </div>
  );
};
