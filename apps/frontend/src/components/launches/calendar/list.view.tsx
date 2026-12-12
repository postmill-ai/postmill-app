'use client';

import React, { Fragment, useMemo, useState } from 'react';
import clsx from 'clsx';
import { useCalendar } from './context';
import { CalendarItem } from './card';
import { CalendarCardModel, groupCalendarPosts } from './model';
import dayjs from 'dayjs';
import { newDayjs } from '@postmill-ai/frontend/components/layout/set.timezone';
import { formatDisplayDate } from '@postmill-ai/frontend/components/launches/helpers/date.display';
import { usePostActions } from './helpers';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useUser } from '@postmill-ai/frontend/components/layout/user.context';
import { PostsEmptyState } from './posts-empty-state';

export const ListView = () => {
  const t = useT();
  const user = useUser();
  const {
    integrations,
    platformNames,
    campaigns,
    loading,
    posts,
    timezone,
  } = useCalendar();

  const { editPost, editTags, deletePost, deletePostFromPlatforms, copyDebugJson, openStatistics, openMissingRelease, openPostDetail, changeColor, retryPost, reconnectChannel, postAnalyticsDrawer } = usePostActions();

  // The list renders the same date-range window as the calendar. Both the state
  // filter (Scheduled/Draft/Published) and engagement filter are already applied
  // upstream in the context, so `posts` is the final set to show here.
  const groupedPosts = useMemo(() => {
    const groups: { [key: string]: any[] } = {};
    posts.forEach((post) => {
      const dateKey = newDayjs(post.publishDate, timezone).format('YYYY-MM-DD');
      if (!groups[dateKey]) {
        groups[dateKey] = [];
      }
      groups[dateKey].push(post);
    });
    return Object.entries(groups)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(
        ([dateKey, datePosts]) =>
          [dateKey, groupCalendarPosts(datePosts)] as [string, CalendarCardModel[]]
      );
  }, [posts, timezone]);

  // Client-side pagination over the current window: one week (7 days) of dates
  // per page. Does not touch the window/filters — a month window just spans
  // multiple pages.
  const DAYS_PER_PAGE = 7;
  const [page, setPage] = useState(0);
  const totalPages = Math.max(1, Math.ceil(groupedPosts.length / DAYS_PER_PAGE));
  // Clamp the page in case the underlying set shrinks (window/filters); no
  // effect-derived reset is needed because `safePage` is derived from state.
  const safePage = Math.min(page, totalPages - 1);
  const pageGroups = groupedPosts.slice(
    safePage * DAYS_PER_PAGE,
    safePage * DAYS_PER_PAGE + DAYS_PER_PAGE
  );

  return (
    <div className="flex flex-col gap-[10px] flex-1 relative min-h-0">
      {postAnalyticsDrawer}
      <div className="flex-1 relative">
        <div className="absolute inset-0 flex flex-col overflow-auto scrollbar scrollbar-thumb-fifth scrollbar-track-newBgColor">
          {loading ? (
            <div className="flex-1 flex items-center justify-center text-textColor">
              {t('loading', 'Loading')}
            </div>
          ) : posts.length === 0 ? (
            <div className="flex-1 flex items-center justify-center p-[16px]">
              <PostsEmptyState />
            </div>
          ) : (
            pageGroups.map(([dateKey, dateCards]) => (
              <Fragment key={dateKey}>
                <div className="text-start px-[10px] text-[14px] min-h-[21px] text-textColor font-[600] mt-[10px] mb-[6px]">
                  {newDayjs(dateKey, timezone).format('dddd')},{' '}
                  {formatDisplayDate(newDayjs(dateKey, timezone))}
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-[10px] mb-[20px] px-[10px] items-start">
                  {dateCards.map((card) => (
                    <CalendarItem
                      key={card.key}
                      display="day"
                      isBeforeNow={false}
                      date={newDayjs(card.post.publishDate, timezone)}
                      state={card.post.state}
                      statistics={openStatistics(card.post.id)}
                      missingRelease={openMissingRelease(card.post.id)}
                      editPost={editPost(card.post, false)}
                      editTags={editTags(card.post)}
                      duplicatePost={editPost(card.post, true)}
                      copyDebugJson={user?.isSuperAdmin ? copyDebugJson(card.post) : undefined}
                      openPostDetail={openPostDetail(card.post)}
                      changeColor={changeColor(card.post)}
                      post={card.post}
                      card={card}
                      campaignName={
                        campaigns.find(
                          (campaign) => campaign.id === card.post.campaignId
                        )?.name
                      }
                      platformNames={platformNames}
                      integrations={integrations}
                      deletePost={deletePost(card.post)}
                      deletePostFromPlatforms={deletePostFromPlatforms(card.post)}
                      retryPost={() => retryPost(card.post.id)}
                      reconnectChannel={() => reconnectChannel(card.post.integration)}
                      showTime={true}
                    />
                  ))}
                </div>
              </Fragment>
            ))
          )}
        </div>
      </div>

      {totalPages > 1 && (
        <div className="shrink-0 flex items-center justify-center gap-[10px] select-none text-textColor pt-[4px]">
          <div className="border h-[36px] border-newTableBorder bg-newTableBorder gap-px flex items-center rounded-[8px] overflow-hidden">
            <button
              type="button"
              aria-label={t('previous_page', 'Previous page')}
              onClick={() => setPage((p) => Math.max(0, p - 1))}
              disabled={safePage === 0}
              className={clsx(
                'rtl:rotate-180 px-[10px] bg-newBgColorInner h-full flex items-center justify-center focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-btnPrimary/60',
                safePage > 0
                  ? 'cursor-pointer text-textColor hover:text-textItemFocused hover:bg-boxFocused'
                  : 'opacity-40 cursor-not-allowed text-textColor'
              )}
            >
              <svg
                aria-hidden="true"
                width="8"
                height="12"
                viewBox="0 0 8 12"
                fill="none"
              >
                <path
                  d="M6.5 11L1.5 6L6.5 1"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
            <div className="min-w-[130px] text-center bg-newBgColorInner h-full flex items-center justify-center text-[13px] px-[9px]">
              {t('page_of', 'Page {{page}} of {{total}}', {
                page: String(safePage + 1),
                total: String(totalPages),
              })}
            </div>
            <button
              type="button"
              aria-label={t('next_page', 'Next page')}
              onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
              disabled={safePage >= totalPages - 1}
              className={clsx(
                'rtl:rotate-180 px-[10px] bg-newBgColorInner h-full flex items-center justify-center focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-btnPrimary/60',
                safePage < totalPages - 1
                  ? 'cursor-pointer text-textColor hover:text-textItemFocused hover:bg-boxFocused'
                  : 'opacity-40 cursor-not-allowed text-textColor'
              )}
            >
              <svg
                aria-hidden="true"
                width="8"
                height="12"
                viewBox="0 0 8 12"
                fill="none"
              >
                <path
                  d="M1.5 11L6.5 6L1.5 1"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
