'use client';

import { FC, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import dayjs from 'dayjs';
import { stripHtmlValidation } from '@postmill-ai/helpers/utils/strip.html.validation';
import { formatDateForLanguage } from '@postmill-ai/frontend/components/dashboard/dayjs-locale';
import { useRouter } from 'next/navigation';
import { useSchedule } from '../hooks/useSchedule';
import { ErrorState, TabSkeleton } from '@postmill-ai/frontend/components/analytics/kit/states';
import { ChannelIdentity } from '@postmill-ai/frontend/components/shared/channel-identity';
import { OnboardingEmptyState } from '@postmill-ai/frontend/components/ui/onboarding-empty-state';
import { CalendarIcon } from '@postmill-ai/frontend/components/ui/icons';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';
import {
  getTimezone,
  newDayjs,
} from '@postmill-ai/frontend/components/layout/set.timezone';
import { Button } from '@postmill-ai/react/form/button';
import {
  ChevronLeftIcon,
  ChevronRightIcon,
} from '@postmill-ai/frontend/components/ui/icons';

interface UpcomingPost {
  id: string;
  content: string | null;
  publishDate: string;
  channelName: string | null;
  providerIdentifier: string | null;
  providerName?: string | null;
}

interface ScheduleTimelineProps {
  upcomingPosts?: UpcomingPost[];
}

const ComposerFillButton: FC<{ date: string }> = ({ date }) => {
  const router = useRouter();
  const t = useT();
  const permissions = usePermissions();
  if (permissions.isResolved && !permissions.hasPermission('posts', 'create')) {
    return null;
  }
  return (
    <button
      type="button"
      onClick={() => router.push(`/posts/post?date=${date}T10:00:00`)}
      className="mt-[8px] inline-flex items-center justify-center min-h-[40px] px-[12px] py-[8px] text-[12px] font-medium rounded-[6px] bg-btnPrimary text-white hover:bg-btnPrimary/90 transition-colors"
    >
      {t('fill_button', 'Fill')}
    </button>
  );
};


// Post content is stored as HTML; the preview shows it as plain text.
const postText = (content: string) =>
  stripHtmlValidation('none', content, false, true, false);

export const ScheduleTimeline: FC<ScheduleTimelineProps> = ({ upcomingPosts = [] }) => {
  const t = useT();
  const router = useRouter();
  const { data: schedule, error, isLoading, mutate } = useSchedule(7);
  const timezone = useSyncExternalStore(
    () => () => {},
    getTimezone,
    () => 'UTC'
  );
  const scrollRef = useRef<HTMLDivElement>(null);
  const [scrollBounds, setScrollBounds] = useState({ previous: false, next: false });

  const updateScrollBounds = useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    const offset = Math.abs(element.scrollLeft);
    const maxOffset = Math.max(0, element.scrollWidth - element.clientWidth);
    setScrollBounds({
      previous: offset > 1,
      next: offset < maxOffset - 1,
    });
  }, []);

  useEffect(() => {
    const element = scrollRef.current;
    if (!element || !schedule?.days.length) return;

    updateScrollBounds();
    element.addEventListener('scroll', updateScrollBounds, { passive: true });
    window.addEventListener('resize', updateScrollBounds);
    const observer =
      typeof ResizeObserver === 'undefined'
        ? undefined
        : new ResizeObserver(updateScrollBounds);
    observer?.observe(element);

    return () => {
      element.removeEventListener('scroll', updateScrollBounds);
      window.removeEventListener('resize', updateScrollBounds);
      observer?.disconnect();
    };
  }, [schedule?.days.length, updateScrollBounds]);

  const scrollTimeline = useCallback((direction: -1 | 1) => {
    const element = scrollRef.current;
    if (!element) return;
    const rtl = getComputedStyle(element).direction === 'rtl';
    element.scrollBy({
      left: direction * element.clientWidth * 0.8 * (rtl ? -1 : 1),
    });
  }, []);

  const postsByDay = useMemo(() => {
    const map = new Map<string, UpcomingPost[]>();
    if (!upcomingPosts) return map;
    for (const post of upcomingPosts) {
      const day = newDayjs(post.publishDate, timezone).format('YYYY-MM-DD');
      if (!map.has(day)) map.set(day, []);
      map.get(day)!.push(post);
    }
    return map;
  }, [timezone, upcomingPosts]);

  if (isLoading) {
    return <TabSkeleton variant="list" />;
  }

  if (error && !schedule) {
    return <ErrorState onRetry={() => mutate()} />;
  }

  if (
    !schedule ||
    !schedule.days.length ||
    (schedule.days.every((day) => day.count === 0) && upcomingPosts.length === 0)
  ) {
    return (
      <OnboardingEmptyState
        panel
        icon={<CalendarIcon />}
        title={t('home_schedule_empty_title', 'No upcoming posts')}
        description={t('no_schedule_data_description', 'Create a post to fill your calendar.')}
      />
    );
  }

  return (
    <div>
      <div className="relative">
        <div
          ref={scrollRef}
          role="region"
          aria-label={t('schedule_timeline_region', 'Upcoming schedule')}
          className="flex gap-[8px] overflow-x-auto pb-[8px] rounded-[4px] focus-visible:ring-2 ring-btnPrimary/40 outline-hidden"
        >
          {schedule.days.map((day) => {
            const isGap = schedule.gaps.includes(day.date);
            const dayPosts = postsByDay.get(day.date) ?? [];
            const label = formatDateForLanguage(day.date, t('schedule_day_abbrev_format', 'ddd'));
            const dateNum = formatDateForLanguage(day.date, t('schedule_day_number_format', 'D'));
            return (
              <div
                key={day.date}
                className={`shrink-0 w-[120px] mobile:w-[100px] rounded-[10px] border p-[10px] flex flex-col gap-[8px] ${
                  isGap ? 'border-amber-500/40 bg-amber-500/5' : 'border-newTableBorder bg-newTableHeader'
                }`}
              >
                <div className="flex items-baseline justify-between">
                  <span className="text-[12px] font-medium text-textColor">{label}</span>
                  <span className="text-[16px] font-semibold text-textColor">{dateNum}</span>
                </div>
                <div className="text-[24px] font-semibold text-textColor leading-none">
                  {day.count}
                </div>
                <div className="text-[11px] text-newTableText">
                  {day.count === 1 ? t('post_lower', 'post') : t('posts_lower', 'posts')}
                </div>

                <div className="flex flex-col gap-[6px] min-h-[44px]">
                  {dayPosts.slice(0, 2).map((post) => (
                    // The chip holds a real post id, so it opens that post.
                    <button
                      key={post.id}
                      type="button"
                      onClick={() => router.push(`/posts?post=${post.id}`)}
                      className="flex flex-col items-start gap-[3px] text-[11px] text-newTableText hover:text-textColor transition-colors text-start w-full min-w-0"
                      title={post.content ? postText(post.content) : undefined}
                    >
                      <ChannelIdentity
                        variant="compact"
                        identifier={post.providerIdentifier || ''}
                        providerName={post.providerName}
                        accountName={post.channelName}
                        size={14}
                        className="w-full text-[10px]"
                      />
                      <span className="truncate w-full">{(post.content && postText(post.content)) || t('untitled', 'Untitled')}</span>
                    </button>
                  ))}
                </div>

                {isGap && <ComposerFillButton date={day.date} />}
              </div>
            );
          })}
        </div>
        {scrollBounds.previous && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 start-0 w-[28px] bg-gradient-to-r from-newBgColorInner to-transparent rtl:-scale-x-100"
          />
        )}
        {scrollBounds.next && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 end-0 w-[28px] bg-gradient-to-l from-newBgColorInner to-transparent rtl:-scale-x-100"
          />
        )}
      </div>
      {(scrollBounds.previous || scrollBounds.next) && (
        <div className="mt-[4px] flex items-center justify-end gap-[6px]">
          <Button
            secondary
            disabled={!scrollBounds.previous}
            onClick={() => scrollTimeline(-1)}
            aria-label={t('previous_days', 'Previous days')}
            className="h-[32px] w-[32px] shrink-0 px-0"
            innerClassName="flex-none"
          >
            <ChevronLeftIcon size={16} />
          </Button>
          <Button
            secondary
            disabled={!scrollBounds.next}
            onClick={() => scrollTimeline(1)}
            aria-label={t('next_days', 'Next days')}
            className="h-[32px] w-[32px] shrink-0 px-0"
            innerClassName="flex-none"
          >
            <ChevronRightIcon size={16} />
          </Button>
        </div>
      )}
    </div>
  );
};
