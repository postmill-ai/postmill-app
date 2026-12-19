'use client';

import { FC, useCallback, useEffect, useRef, useState } from 'react';
import dayjs from 'dayjs';
import localizedFormat from 'dayjs/plugin/localizedFormat';
import i18next from 'i18next';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import {
  dayjsForLanguage,
  formatDateForLanguage,
} from '@postmill-ai/frontend/components/dashboard/dayjs-locale';
import { Button } from '@postmill-ai/react/form/button';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { stripHtmlValidation } from '@postmill-ai/helpers/utils/strip.html.validation';
import { useCalendar } from '@postmill-ai/frontend/components/launches/calendar.context';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';
import {
  useDecisionModal,
  useModals,
} from '@postmill-ai/frontend/components/layout/new-modal';
import { DatePicker } from '@postmill-ai/frontend/components/launches/helpers/date.picker';
import { newDayjs } from '@postmill-ai/frontend/components/layout/set.timezone';
import { MissedPausedPost } from '@postmill-ai/frontend/components/launches/use-post-pause';

dayjs.extend(localizedFormat);

const MissedPostRow: FC<{
  post: MissedPausedPost;
  onSaved: (postId: string) => void;
}> = ({ post, onSaved }) => {
  const fetch = useFetch();
  const toaster = useToaster();
  const t = useT();
  const [date, setDate] = useState<dayjs.Dayjs>(() => newDayjs().add(1, 'hour'));
  const [saving, setSaving] = useState(false);

  const save = useCallback(async () => {
    if (!date.isAfter(newDayjs())) {
      toaster.show(t('choose_future_date', 'Choose a future date and time'), 'warning');
      return;
    }
    setSaving(true);
    try {
      const response = await fetch(`/posts/${post.id}/date`, {
        method: 'PUT',
        body: JSON.stringify({
          date: date.utc().toISOString(),
          action: 'schedule',
        }),
      });
      if (!response.ok) {
        throw new Error('reschedule_failed');
      }
      toaster.show(t('post_rescheduled', 'Post rescheduled'), 'success');
      onSaved(post.id);
    } catch {
      toaster.show(
        t('could_not_reschedule_post', 'Could not reschedule this post'),
        'warning'
      );
    } finally {
      setSaving(false);
    }
  }, [date, fetch, onSaved, post.id, t, toaster]);

  return (
    <div className="border border-newTableBorder rounded-[10px] p-[12px] flex flex-col gap-[10px]">
      <div className="flex items-start justify-between gap-[12px]">
        <div className="min-w-0">
          <div className="text-[13px] font-[600] text-textColor">
            {post.integration.name}
          </div>
          <div className="text-[13px] text-newTableText line-clamp-2 break-words">
            {stripHtmlValidation('none', post.content, false, true, false) ||
              t('no_content', 'No content')}
          </div>
        </div>
        <div className="shrink-0 text-[12px] text-newTableText">
          {formatDateForLanguage(newDayjs(post.publishDate).local(), 'lll')}
        </div>
      </div>
      <div className="flex items-end gap-[10px] mobile:flex-col mobile:items-stretch">
        <div className="flex-1">
          <div className="text-[12px] text-newTableText mb-[4px]">
            {post.kind === 'repeat'
              ? t('new_series_date', 'New date for the series')
              : t('new_publish_date', 'New publishing date')}
          </div>
          <DatePicker date={date} onChange={setDate} />
        </div>
        <Button onClick={save} loading={saving} className="shrink-0">
          {post.kind === 'repeat'
            ? t('reschedule_series', 'Reschedule series')
            : t('reschedule_post', 'Reschedule post')}
        </Button>
      </div>
    </div>
  );
};

const MissedPostList: FC<{
  posts: MissedPausedPost[];
  mode: 'paused' | 'held';
  onSaved: () => void;
  onClose: () => void;
}> = ({ posts, mode, onSaved, onClose }) => {
  const t = useT();
  const [remainingPosts, setRemainingPosts] = useState(posts);

  const handleSaved = useCallback(
    (postId: string) => {
      setRemainingPosts((current) => current.filter((post) => post.id !== postId));
      onSaved();
    },
    [onSaved]
  );

  useEffect(() => {
    if (!remainingPosts.length) onClose();
  }, [onClose, remainingPosts]);

  return (
    <div className="flex flex-col gap-[12px]">
      <div className="text-[14px] text-newTableText">
        {mode === 'paused'
          ? t(
              'missed_while_paused_description',
              'These posts were not published. Choose a new date to schedule them again.'
            )
          : t(
              'held_posts_description',
              'These posts are on hold and will not publish. Choose a new date to schedule them again.'
            )}
      </div>
      {remainingPosts.map((post) => (
        <MissedPostRow key={post.id} post={post} onSaved={handleSaved} />
      ))}
    </div>
  );
};

/**
 * Opens the held/missed reschedule list. Shared by the resume flow (which lists
 * posts the pause caught) and the calendar's Held posts action (which lists every
 * held root, including a recurring series re-held after a failed redispatch).
 */
const useOpenMissedPosts = () => {
  const t = useT();
  const modals = useModals();
  const { reloadCalendarView, reloadPauseStatus } = useCalendar();

  const refresh = useCallback(() => {
    reloadCalendarView();
    reloadPauseStatus();
  }, [reloadCalendarView, reloadPauseStatus]);

  return useCallback(
    (posts: MissedPausedPost[], mode: 'paused' | 'held' = 'paused') => {
      if (!posts.length) return;
      modals.openModal({
        title:
          mode === 'paused'
            ? t('missed_while_paused', 'Missed while paused')
            : t('held_posts', 'Held posts'),
        size: 720,
        children: (close) => (
          <MissedPostList
            posts={posts}
            mode={mode}
            onSaved={refresh}
            onClose={close}
          />
        ),
      });
    },
    [modals, refresh, t]
  );
};

const usePauseActions = () => {
  const fetch = useFetch();
  const toaster = useToaster();
  const t = useT();
  const decision = useDecisionModal();
  const { pauseStatus, reloadCalendarView, reloadPauseStatus } = useCalendar();
  const openMissed = useOpenMissedPosts();
  const [loading, setLoading] = useState(false);

  const refresh = useCallback(() => {
    reloadCalendarView();
    reloadPauseStatus();
  }, [reloadCalendarView, reloadPauseStatus]);

  const pause = useCallback(async () => {
    if (!pauseStatus) return;
    const approved = await decision.open({
      title: t(
        'pause_all_scheduled_posts',
        'Pause all {{count}} scheduled posts?',
        { count: pauseStatus.scheduledCount }
      ),
      description: (
        <div className="flex flex-col gap-[10px] text-[14px]">
          <div>
            {t(
              'pause_all_posts_explanation',
              'Nothing will be published from {{organization}} until you resume. Your posts stay safe on the calendar.',
              { organization: pauseStatus.organizationName }
            )}
          </div>
          <div className="text-newTableText">
            {t(
              'pause_all_posts_counts',
              '{{posts}} scheduled posts on {{channels}} channels (this week and later)',
              {
                posts: pauseStatus.scheduledCount,
                channels: pauseStatus.channelCount,
              }
            )}
          </div>
          <div className="text-newTableText">
            {t(
              'published_content_unaffected',
              'Published posts, replies and comments are not affected'
            )}
          </div>
        </div>
      ),
      approveLabel: t('yes_pause_all', 'Yes, pause all'),
      cancelLabel: t('cancel', 'Cancel'),
      approveDanger: true,
    });
    if (!approved) return;

    setLoading(true);
    try {
      const response = await fetch('/posts/pause', { method: 'POST' });
      if (!response.ok) throw new Error('pause_failed');
      refresh();
      toaster.show(t('all_posts_paused', 'All posts are paused'), 'success');
    } catch {
      toaster.show(t('could_not_pause_posts', 'Could not pause posts'), 'warning');
    } finally {
      setLoading(false);
    }
  }, [decision, fetch, pauseStatus, refresh, t, toaster]);

  const resume = useCallback(async () => {
    setLoading(true);
    try {
      const response = await fetch('/posts/resume', { method: 'POST' });
      if (!response.ok) throw new Error('resume_failed');
      const status = await response.json();
      refresh();
      if (status.resumeDispatchPending) {
        toaster.show(
          t('could_not_resume_posts', 'Could not resume posting'),
          'warning'
        );
      } else {
        toaster.show(t('posting_resumed', 'Posting resumed'), 'success');
      }
      openMissed(status.missedPosts || []);
    } catch {
      toaster.show(t('could_not_resume_posts', 'Could not resume posting'), 'warning');
    } finally {
      setLoading(false);
    }
  }, [fetch, openMissed, refresh, t, toaster]);

  return { loading, pause, resume };
};

/**
 * The calendar's only route into the held list. A held root (including a
 * recurring series re-held after a failed redispatch) keeps `state = PUBLISHED`,
 * so its calendar card cannot be dragged and its menu offers no edit action; the
 * reschedule control lives in this list. Shown whenever the held list is
 * non-empty, independent of the organization pause state — `?held=1` (the
 * reschedule-failure notice's link) opens the same list on arrival.
 */
export const HeldPostsHeaderAction: FC = () => {
  const { pauseStatus } = useCalendar();
  const permissions = usePermissions();
  const t = useT();
  const openMissed = useOpenMissedPosts();
  const search = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const openedForDeepLink = useRef(false);

  const heldPosts = pauseStatus?.missedPosts;
  // Rescheduling calls PUT /posts/:id/date, which requires posts:update (not
  // posts:manage). Gating the whole held list on manage locked out members
  // who can reschedule a post from the calendar.
  const canReschedule =
    !permissions.isResolved || permissions.hasPermission('posts', 'update');
  const deepLink = search.get('held') === '1';

  useEffect(() => {
    if (
      !deepLink ||
      openedForDeepLink.current ||
      !canReschedule ||
      !heldPosts?.length
    ) {
      return;
    }
    openedForDeepLink.current = true;
    openMissed(heldPosts, 'held');
    router.replace(pathname, { scroll: false });
  }, [canReschedule, deepLink, heldPosts, openMissed, pathname, router]);

  if (!canReschedule || !heldPosts?.length) return null;

  return (
    <Button
      secondary
      onClick={() => openMissed(heldPosts, 'held')}
      className="h-[42px] px-[12px] shrink-0"
    >
      <span className="inline-flex items-center gap-[7px] whitespace-nowrap">
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
          <circle cx="7" cy="7" r="5.4" stroke="currentColor" strokeWidth="1.5" />
          <path d="M7 4.2V7l2 1.2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        {t('held_posts_count', 'Held posts ({{count}})', {
          count: heldPosts.length,
        })}
      </span>
    </Button>
  );
};

export const PauseHeaderAction: FC = () => {
  const { pauseStatus } = useCalendar();
  const permissions = usePermissions();
  const t = useT();
  const { loading, pause } = usePauseActions();

  if (!pauseStatus) {
    return null;
  }
  // The paused chip is status, not an action: every member who can open the
  // calendar must see it, even when they cannot pause or resume.
  if (pauseStatus.paused) {
    return (
      <span className="h-[32px] px-[12px] rounded-full bg-dangerText/10 text-dangerText text-[12px] font-[600] inline-flex items-center">
        {t('paused', 'Paused')}
      </span>
    );
  }
  if (permissions.isResolved && !permissions.hasPermission('posts', 'manage')) {
    return null;
  }

  return (
    <Button secondary onClick={pause} loading={loading} className="h-[42px] px-[12px]">
      <span className="inline-flex items-center gap-[7px] whitespace-nowrap">
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
          <path d="M4 3v8M10 3v8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        </svg>
        {t('pause_all_posts', 'Pause all posts')}
      </span>
    </Button>
  );
};

export const PauseBanner: FC = () => {
  const { pauseStatus } = useCalendar();
  const permissions = usePermissions();
  const t = useT();
  const { loading, resume } = usePauseActions();

  if (
    !pauseStatus ||
    (!pauseStatus.paused && !pauseStatus.resumeDispatchPending)
  ) {
    return null;
  }

  const retrying = !pauseStatus.paused;

  return (
    <div
      role="status"
      className="border border-dangerText/25 bg-dangerText/10 rounded-[10px] px-[14px] py-[12px] flex items-center gap-[12px] mobile:flex-col mobile:items-stretch"
    >
      <div className="flex-1 min-w-0 text-[13px] text-textColor flex flex-col gap-[4px]">
        {retrying ? (
          <>
            <div className="font-[600] text-dangerText">
              {t(
                'posting_resume_incomplete',
                'Posting did not fully resume'
              )}
            </div>
            <span className="text-newTableText">
              {t(
                'posting_resume_incomplete_description',
                'Some scheduled posts still need to be restarted. Retry to finish resuming.'
              )}
            </span>
          </>
        ) : (
          <>
            <div className="break-words">
              <span className="font-[600] text-dangerText">
                {t('all_posts_paused_since', 'All posts are paused since {{time}}', {
                  time: pauseStatus.pausedAt
                    ? dayjsForLanguage(
                        newDayjs(pauseStatus.pausedAt).local(),
                        i18next.resolvedLanguage
                      ).format('LT')
                    : '',
                })}
              </span>
              {pauseStatus.pausedByName && (
                <span> {t('paused_by', 'by {{name}}', { name: pauseStatus.pausedByName })}</span>
              )}
            </div>
            <span className="text-newTableText">
              {t('scheduled_posts_on_hold', '{{count}} scheduled posts on hold', {
                count: pauseStatus.scheduledCount,
              })}
            </span>
          </>
        )}
      </div>
      {(!permissions.isResolved || permissions.hasPermission('posts', 'manage')) && (
        <Button onClick={resume} loading={loading} className="shrink-0">
          {retrying
            ? t('retry_resume', 'Retry resume')
            : t('resume_posting', 'Resume posting')}
        </Button>
      )}
    </div>
  );
};
