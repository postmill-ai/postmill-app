'use client';

import { FC } from 'react';
import Link from 'next/link';
import dayjs from 'dayjs';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { DashboardKpis } from '@postmill-ai/frontend/components/campaigns/dashboard/dashboard-kpis';
import { CampaignAnalyticsSection } from '@postmill-ai/frontend/components/campaigns/dashboard/campaign-analytics-section';
import { useCampaignNotes } from '@postmill-ai/frontend/components/campaigns/hooks/campaign.hooks';
import { SafeContent } from '@postmill-ai/frontend/components/shared/safe-content';
import { ErrorState } from '@postmill-ai/frontend/components/analytics/kit/states';
import {
  CampaignPostFilter,
  campaignDashboardUrl,
} from '@postmill-ai/frontend/components/campaigns/dashboard/campaign-dashboard-navigation';
import { withClockPreference } from '@postmill-ai/frontend/components/launches/helpers/date.display';

interface UpcomingPost {
  id: string;
  title?: string | null;
  content?: string | null;
  publishDate?: string | null;
  integration?: { name?: string | null } | null;
}

const plainText = (value?: string | null) =>
  (value || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

export const CampaignOverview: FC<{
  campaignId: string;
  dashboard: any;
  onSelectPosts: (filter: CampaignPostFilter) => void;
}> = ({ campaignId, dashboard, onSelectPosts }) => {
  const t = useT();
  const {
    data: notes,
    error: notesError,
    isLoading: notesLoading,
    mutate: retryNotes,
  } = useCampaignNotes(campaignId);
  const upcoming = (dashboard.upcoming || []) as UpcomingPost[];
  const latestNote = notes?.[0];
  const teamNotesUrl = campaignDashboardUrl(campaignId, 'team-notes');

  return (
    <>
      <DashboardKpis dashboard={dashboard} onSelectPosts={onSelectPosts} />
      <CampaignAnalyticsSection
        campaignId={campaignId}
        startDate={dashboard.campaign?.startDate}
        endDate={dashboard.campaign?.endDate}
      />
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-[16px]">
        <section className="p-[16px] border border-newTableBorder rounded-[12px] bg-newBgColor flex flex-col gap-[12px]">
          <div className="flex items-center justify-between gap-[8px]">
            <h3 className="text-[16px] font-semibold text-textColor">
              {t('up_next', 'Up next')}
            </h3>
            {(dashboard.stateCounts?.DRAFT || 0) > 0 && (
              <Link
                href={campaignDashboardUrl(campaignId, 'posts', {
                  postFilter: 'in-review',
                })}
                className="text-[12px] text-btnPrimaryAccent hover:underline"
              >
                {t('review_drafts', 'Review drafts')}
              </Link>
            )}
          </div>
          {upcoming.length === 0 ? (
            <p className="text-[13px] text-newTableText">
              {t('no_upcoming_campaign_posts', 'No scheduled posts are coming up.')}
            </p>
          ) : (
            <div className="flex flex-col gap-[8px]">
              {upcoming.map((post) => (
                <Link
                  key={post.id}
                  href={campaignDashboardUrl(campaignId, 'posts', {
                    postFilter: 'scheduled',
                  })}
                  className="flex flex-col gap-[4px] rounded-[8px] border border-newTableBorder bg-newBgColorInner p-[12px] hover:border-newTableText"
                >
                  <span className="text-[13px] text-textColor line-clamp-2">
                    {post.title || plainText(post.content) || t('untitled_post', 'Untitled post')}
                  </span>
                  <span className="text-[12px] text-newTableText">
                    {post.publishDate
                      ? dayjs(post.publishDate).format(
                          withClockPreference(t('campaign_post_date_format', 'MMM D, YYYY HH:mm'))
                        )
                      : t('unscheduled', 'Unscheduled')}
                    {post.integration?.name ? ` · ${post.integration.name}` : ''}
                  </span>
                </Link>
              ))}
            </div>
          )}
        </section>

        <section className="p-[16px] border border-newTableBorder rounded-[12px] bg-newBgColor flex flex-col gap-[12px]">
          <div className="flex items-center justify-between gap-[8px]">
            <h3 className="text-[16px] font-semibold text-textColor">
              {t('latest_team_note', 'Latest team note')}
            </h3>
            <Link
              href={teamNotesUrl}
              className="text-[12px] text-btnPrimaryAccent hover:underline"
            >
              {t('view_team_notes', 'View team notes')}
            </Link>
          </div>
          {notesLoading ? (
            <p className="text-[13px] text-newTableText">{t('loading', 'Loading')}</p>
          ) : notesError && !notes ? (
            <ErrorState
              title={t('failed_to_load_discussion', 'Failed to load discussion')}
              onRetry={() => retryNotes()}
            />
          ) : latestNote ? (
            <div className="flex flex-col gap-[8px] rounded-[8px] border border-newTableBorder bg-newBgColorInner p-[12px]">
              <SafeContent
                content={latestNote.content}
                className="text-[13px] text-textColor line-clamp-4"
              />
              <span className="text-[12px] text-newTableText">
                {latestNote.author?.name || t('team_member_fallback', 'Team member')}
                {' · '}
                {dayjs(latestNote.createdAt).format(
                  t('campaign_date_format', 'MMM D, YYYY')
                )}
              </span>
            </div>
          ) : (
            <p className="text-[13px] text-newTableText">
              {t('no_team_notes_overview', 'No team notes yet. Start the conversation in Team notes.')}
            </p>
          )}
        </section>
      </div>
    </>
  );
};
