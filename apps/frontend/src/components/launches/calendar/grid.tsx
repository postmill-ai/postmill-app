'use client';

import React, { FC, Fragment, memo, useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import clsx from 'clsx';
import { useDrop } from 'react-dnd';
import { Post } from '@prisma/client';
import { useCalendar } from './context';
import dayjs from 'dayjs';
import { random } from 'lodash';
import { useInterval } from '@mantine/hooks';
import { newDayjs } from '@postmill-ai/frontend/components/layout/set.timezone';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useModals } from '@postmill-ai/frontend/components/layout/new-modal';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useUser } from '@postmill-ai/frontend/components/layout/user.context';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useAddProvider } from '@postmill-ai/frontend/components/launches/add.provider.component';
import SafeImage from '@postmill-ai/react/helpers/safe.image';
import { usePostActions } from './helpers';
import { CalendarItem } from './card';
import {
  calendarPostStatus,
  clusterCalendarCards,
  groupCalendarPosts,
} from './model';
import { Button } from '@postmill-ai/react/form/button';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';
import { Composer } from '@postmill-ai/frontend/components/composer/composer';
import { isInHourRange } from './hour-date';

const startOfHourInstant = (date: dayjs.Dayjs) =>
  date.valueOf() -
  date.minute() * 60_000 -
  date.second() * 1_000 -
  date.millisecond();

export const SetSelectionModal: FC<{
  sets: any[];
  onSelect: (set: any) => void;
  onContinueWithoutSet: () => void;
}> = ({ sets, onSelect, onContinueWithoutSet }) => {
  const t = useT();

  return (
    <div className="flex flex-col gap-4">
      <div className="text-lg font-medium">
        {t('choose_set_or_continue', 'Choose a set or continue without one')}
      </div>

      <div className="flex flex-col gap-2 max-h-60 overflow-y-auto">
        {sets.map((set) => (
          <button
            type="button"
            key={set.id}
            onClick={() => onSelect(set)}
            className="w-full text-left m-0 p-0 border-0 bg-transparent p-3 border border-newTableBorder rounded-lg cursor-pointer hover:transition-colors"
          >
            <div className="font-medium">{set.name}</div>
            {set.description && (
              <div className="text-sm text-gray-400 mt-1">
                {set.description}
              </div>
            )}
          </button>
        ))}
      </div>

      <div className="flex gap-2 pt-2 border-t border-newTableBorder">
        <button
          onClick={onContinueWithoutSet}
          className="flex-1 px-4 py-2 text-textColor rounded-lg hover:transition-colors"
        >
          {t('continue_without_set', 'Continue without set')}
        </button>
      </div>
    </div>
  );
};

const CalendarColumn: FC<{
  getDate: dayjs.Dayjs;
  getEndDate?: dayjs.Dayjs;
  randomHour?: boolean;
}> = memo((props) => {
  const t = useT();
  const permissions = usePermissions();
  const canCreatePosts = !permissions.isResolved || permissions.hasPermission('posts', 'create');
  const canUpdatePosts = !permissions.isResolved || permissions.hasPermission('posts', 'update');
  const canCreateChannels = !permissions.isResolved || permissions.hasPermission('channels', 'create');

  const { getDate, getEndDate, randomHour } = props;
  const user = useUser();
  const {
    integrations,
    platformNames,
    campaigns,
    posts,
    undatedPosts,
    changeDate,
    clearDateOverride,
    display,
    reloadCalendarView,
    sets,
    signature,
    loading,
    timezone,
    activeBrandId,
  } = useCalendar();
  const [now, setNow] = useState(() => newDayjs(undefined, timezone));
  const modal = useModals();
  const toaster = useToaster();
  const fetch = useFetch();

  const { editPost, editTags, deletePost, deletePostFromPlatforms, copyDebugJson, openStatistics, openMissingRelease, openPostDetail, changeColor, retryPost, reconnectChannel, postAnalyticsDrawer } = usePostActions();
  const postList = useMemo(() => {
    return posts.filter((post) => {
      const pList = newDayjs(post.publishDate, timezone);
      const check =
        display === 'day'
          ? pList.format('YYYY-MM-DD HH:mm') ===
            getDate.format('YYYY-MM-DD HH:mm')
          : display === 'week'
          ? isInHourRange(post.publishDate, {
              start: getDate,
              end: getEndDate ?? getDate.endOf('hour'),
            })
          : pList.format('DD/MM/YYYY') === getDate.format('DD/MM/YYYY');
      return check;
    });
  }, [posts, display, getDate, getEndDate, timezone]);
  const [showAll, setShowAll] = useState(false);
  const showAllFunc = useCallback(() => {
    setShowAll(true);
  }, []);
  const showLessFunc = useCallback(() => {
    setShowAll(false);
  }, []);
  const cards = useMemo(() => groupCalendarPosts(postList), [postList]);
  const list = useMemo(() => {
    if (showAll) {
      return cards;
    }
    return cards.slice(0, 3);
  }, [cards, showAll]);
  const rows = useMemo(() => clusterCalendarCards(list), [list]);

  const isBeforeNow = useMemo(
    // dayjs's zoned startOf/isBefore re-read the runtime zone's fields, so on a
    // DST transition day they land an hour off when the runtime zone differs
    // from the calendar zone. Truncate each instant to its own hour numerically.
    () => startOfHourInstant(getDate) < startOfHourInstant(now),
    [getDate, now]
  );

  const { start, stop } = useInterval(
    useCallback(() => {
      if (isBeforeNow) {
        return;
      }
      setNow(newDayjs(undefined, timezone));
    }, [isBeforeNow, timezone]),
    random(120000, 150000)
  );

  useEffect(() => {
    start();
    return () => {
      stop();
    };
  }, [start, stop]);
  const [{ canDrop }, drop] = useDrop(() => ({
    accept: 'post',
    drop: async (item: any) => {
      if (isBeforeNow || !canUpdatePosts) return;

      const post =
        posts.find((p) => p.id === item.id) ||
        undatedPosts.find((p) => p.id === item.id);
      const draggedStates =
        item.group && Array.isArray(item.states) ? item.states : post ? [post] : [];
      const needsScheduleDecision = draggedStates.some(
        (candidate: any) =>
          candidate.state === 'PUBLISHED' ||
          (candidate.state === 'QUEUE' &&
            newDayjs(undefined, timezone).isAfter(
              newDayjs(candidate.publishDate, timezone)
            ))
      );


      // Whole-day cells (month view) render `getDate` at 23:59:59 — preserve the
      // dragged post's original time-of-day instead of snapping to end-of-day.
      let targetDate = getDate;
      if (display === 'month' && post) {
        const orig = post.publishDate
          ? newDayjs(post.publishDate, timezone)
          : null;
        targetDate = orig
          ? getDate.startOf('day').hour(orig.hour()).minute(orig.minute())
          : getDate.startOf('day').hour(9).minute(0);
      }

      let action: 'schedule' | 'update' = 'schedule';

      if (needsScheduleDecision) {
        const isPublished = !item.group && post?.state === 'PUBLISHED';
        const whatToDo = await new Promise<
          'schedule' | 'update' | 'duplicate' | 'cancel'
        >((resolve) => {
          modal.openModal({
            title: t('what_do_you_want_to_do', 'What do you want to do?'),
            children: (
              <div className="flex flex-col">
                <div className="text-[20px] mb-[20px]">
                  {t(
                    'post_already_published_drag',
                    'This post was already published, what do you want to do?'
                  )}
                </div>
                <div className="flex w-full gap-[10px]">
                  <div className="flex-1 flex">
                    <Button
                      type="button"
                      className="flex-1"
                      onClick={() => {
                        modal.closeAll();
                        resolve('update');
                      }}
                    >
                      {t('just_update_post_details', 'Just update the post details')}
                    </Button>
                  </div>
                  <div className="flex-1 flex">
                    {isPublished ? (
                      <Button
                        type="button"
                        className="flex-1"
                        onClick={() => {
                          modal.closeAll();
                          resolve('duplicate');
                        }}
                      >
                        {t('duplicate_as_new_post', 'Duplicate as new post')}
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        className="flex-1"
                        onClick={() => {
                          modal.closeAll();
                          resolve('schedule');
                        }}
                      >
                        {t('reschedule_post', 'Reschedule the post')}
                      </Button>
                    )}
                  </div>
                </div>
              </div>
            ),
            onClose: () => resolve('cancel'),
          });
        });

        if (whatToDo === 'cancel') {
          return;
        }
        if (whatToDo === 'duplicate') {
          await editPost(post, true, targetDate.utc().toISOString())();
          return;
        }
        action = whatToDo;
      }

      if (!item.interval && !item.group) {
        changeDate(item.id, targetDate);
      }
      try {
        const endpoint = item.group
          ? `/posts/group/${encodeURIComponent(item.group)}/date`
          : `/posts/${item.id}/date`;
        const res = await fetch(endpoint, {
          method: 'PUT',
          body: JSON.stringify({
            date: targetDate.utc().format('YYYY-MM-DDTHH:mm:ss'),
            action,
          }),
        });
        if (!res.ok) {
          // Any non-2xx (500, 403/402/409/CSRF, …) is a failure: revert the
          // optimistic move and surface the server message.
          let message = t('failed_to_reschedule', 'Failed to reschedule the post');
          try {
            const body = await res.json();
            if (body?.message) {
              message = Array.isArray(body.message)
                ? body.message.join(', ')
                : body.message;
            }
          } catch {
            // non-JSON error body — keep the generic message
          }
          toaster.show(message, 'warning');
          clearDateOverride(item.id);
          reloadCalendarView();
          return;
        }
        if (item.undated) {
          toaster.show(
            t('draft_date_added', 'Draft date set to {{date}}', {
              date: newDayjs(targetDate).local().format('MMM D, YYYY HH:mm'),
            }),
            'success'
          );
        }
        // Drop the optimistic date only after the server-authoritative data is
        // back. Keeping it afterwards would mask a later date edit (or a
        // re-undated draft) until the whole calendar provider remounted. Pass
        // the date this drop set so a slower earlier drop cannot clear a newer
        // override for the same post.
        await reloadCalendarView();
        clearDateOverride(item.id, targetDate.utc().toISOString());
      } catch {
        // Network error — useFetch does not throw for HTTP status, so this is a
        // genuine connection failure. Revert the optimistic move.
        toaster.show(
          t('network_error_try_again', 'Network error, please try again'),
          'warning'
        );
        clearDateOverride(item.id);
        reloadCalendarView();
      }
    },
    collect: (monitor) => ({
      canDrop: isBeforeNow || !canUpdatePosts ? false : !!monitor.canDrop() && !!monitor.isOver(),
    }),
  }), [posts, undatedPosts, isBeforeNow, canUpdatePosts, changeDate, clearDateOverride, getDate, display, fetch, modal, toaster, t, reloadCalendarView, timezone, editPost]);

  const router = useRouter();
  const addModal = useCallback(async () => {
    if (!canCreatePosts) return;
    const set: any = !sets.length
      ? undefined
      : await new Promise((resolve) => {
          modal.openModal({
            title: t('select_set', 'Select a Set'),
            closeOnClickOutside: true,
            askClose: false,
            closeOnEscape: true,
            withCloseButton: true,
            onClose: () => resolve('exit'),
            children: (
              <SetSelectionModal
                sets={sets}
                onSelect={(selectedSet) => {
                  resolve(selectedSet);
                  modal.closeAll();
                }}
                onContinueWithoutSet={() => {
                  resolve(undefined);
                  modal.closeAll();
                }}
              />
            ),
          });
        });

    if (set === 'exit') return;

    const date =
      randomHour
        ? getDate.hour(Math.floor(Math.random() * 24))
        : getDate.format('YYYY-MM-DDTHH:mm:ss') ===
          newDayjs(undefined, timezone).startOf('hour').format('YYYY-MM-DDTHH:mm:ss')
        ? newDayjs(undefined, timezone).add(10, 'minute')
        : getDate;

    if (set) {
      // Open the composer in place with the full template — the same Set shape
      // Settings → Content → Sets applies. Passing only the first value's text
      // through the URL dropped the channels, repeat interval and media.
      let parsedSet: any;
      try {
        parsedSet = JSON.parse(set.content || '{}');
      } catch {
        // Malformed Set.content — open the composer with the slot's date only.
        parsedSet = undefined;
      }

      modal.openModal({
        id: 'add-edit-modal',
        closeOnClickOutside: false,
        removeLayout: true,
        closeOnEscape: false,
        withCloseButton: false,
        askClose: true,
        fullScreen: true,
        classNames: { modal: 'w-[100%] max-w-[1400px] text-textColor' },
        children: (
          <Composer
            integrations={integrations}
            allIntegrations={integrations.map((channel) => ({ ...channel }))}
            date={date}
            timezone={timezone}
            brandId={activeBrandId}
            set={parsedSet}
            mutate={reloadCalendarView}
            customClose={() => modal.closeAll()}
          />
        ),
        title: '',
      });
      return;
    }

    const params = new URLSearchParams();
    params.set('date', date.utc().toISOString());
    params.set('timezone', timezone);
    if (activeBrandId) params.set('brandId', activeBrandId);

    if (signature?.id) {
      params.set('content', encodeURIComponent('\n' + signature.content));
    }

    router.push(`/posts/post?${params.toString()}`);
  }, [getDate, sets, signature, router, modal, randomHour, t, timezone, activeBrandId, canCreatePosts, integrations, reloadCalendarView]);

  const addProvider = useAddProvider();
  const newPostTime = getDate.format('LT');
  const newPostLabel = t('new_post_at_time', 'New post · {{time}}', {
    time: newPostTime,
  });
  return (
    <div
      className={clsx(
        'flex flex-col w-full min-h-full relative',
        isBeforeNow && 'repeated-strip',
        loading && 'animate-pulse',
        isBeforeNow
          ? 'cursor-not-allowed'
          : 'border border-newTextColor/5 rounded-[8px]'
      )}
      ref={drop as any}
    >
      {postAnalyticsDrawer}
      {display === 'month' && (
        <div className={clsx('pt-[6px] text-[14px]')}>{getDate.date()}</div>
      )}
      <div
        className={clsx(
          'relative flex flex-col flex-1 text-white rounded-[8px] min-h-[60px]',
          canDrop && 'border border-[#2B5CD3]'
        )}
      >
        <div
          className={clsx(
            'flex-col text-[12px] pointer w-full flex scrollbar scrollbar-thumb-tableBorder scrollbar-track-secondary',
            isBeforeNow ? 'flex-1' : 'cursor-pointer'
          )}
        >
          {loading && (
            <div className="h-full w-full p-[5px] animate-pulse absolute left-0 top-0 z-50">
              <div className="h-full w-full bg-newSettings rounded-[10px]" />
            </div>
          )}
          {rows.map((row) => (
            <div
              key={row[0].minute}
              className="flex items-stretch text-textColor p-[2.5px] relative"
            >
              {row.map((card) => {
                const statusPost =
                  card.posts.find(
                    (candidate) => calendarPostStatus(candidate) === card.status
                  ) || card.post;
                return (
                  <div
                    key={card.key}
                    className="relative min-w-0 flex-1 flex flex-col p-[2.5px]"
                  >
                    <CalendarItem
                      display={display as 'day' | 'week' | 'month'}
                      isBeforeNow={isBeforeNow}
                      date={getDate}
                      state={card.status === 'FAILED' ? 'ERROR' : card.post.state}
                      statistics={openStatistics(card.post.id)}
                      missingRelease={openMissingRelease(card.post.id)}
                      editPost={editPost(card.post, false)}
                      editTags={editTags(card.post)}
                      duplicatePost={editPost(card.post, true)}
                      copyDebugJson={
                        user?.isSuperAdmin ? copyDebugJson(card.post) : undefined
                      }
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
                      retryPost={() => retryPost(statusPost.id)}
                      reconnectChannel={() =>
                        reconnectChannel(statusPost.integration)
                      }
                    />
                  </div>
                );
              })}
            </div>
          ))}
          {!showAll && cards.length > 3 && (
            <button
              type="button"
              className="w-full text-center hover:underline py-[5px] text-textColor m-0 p-0 border-0 bg-transparent"
              onClick={showAllFunc}
            >
              {t('show_more', '+ Show more')} ({cards.length - 3})
            </button>
          )}
          {showAll && cards.length > 3 && (
            <button
              type="button"
              className="w-full text-center hover:underline py-[5px] m-0 p-0 border-0 bg-transparent"
              onClick={showLessFunc}
            >
              {t('show_less', '- Show less')}
            </button>
          )}
        </div>
        {!isBeforeNow && (integrations.length ? canCreatePosts : canCreateChannels) && (
          <button
            type="button"
            aria-label={
              display === 'month'
                ? t('create_post', 'New post')
                : t('create_post_at', 'New post at {{time}}', {
                    time: newPostTime,
                  })
            }
            className="group pb-[2.5px] px-[5px] flex-1 flex m-0 p-0 border-0 bg-transparent"
            onClick={integrations.length ? addModal : addProvider}
          >
            <div
              className={clsx(
                display === ('month' as any)
                  ? 'flex-1 min-h-[40px] w-full'
                  : !postList.length
                  ? 'min-h-full w-full p-[5px]'
                  : 'min-h-[40px] w-full',
                'flex items-center justify-center cursor-pointer pb-[2.5px]'
              )}
            >
              {display !== 'day' && (
                <div className="w-full h-full rounded-[10px] flex justify-center items-center text-white">
                  <div
                    className={clsx(
                      'flex justify-center items-center rounded-[8px] transition-all group-hover:bg-btnPrimary group-focus-within:bg-btnPrimary w-full h-full max-h-[40px]',
                      !postList.length && display !== 'month'
                        ? 'w-max min-w-full max-w-[220px] px-[12px]'
                        : 'max-w-[40px]'
                    )}
                  >
                    <span className="opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 whitespace-nowrap text-[13px] font-[500]">
                      {!postList.length && display !== 'month'
                        ? `+ ${newPostLabel}`
                        : '+'}
                    </span>
                  </div>
                </div>
              )}
              {display === 'day' && (
                <div className="w-full h-full rounded-[10px] py-[10px] flex justify-center items-center">
                  {!postList.length ? (
                    <span className="opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 bg-btnPrimary text-white px-[12px] py-[8px] rounded-[8px] whitespace-nowrap text-[13px] font-[500]">
                      + {newPostLabel}
                    </span>
                  ) : (
                    <div className="flex flex-wrap justify-center items-center gap-[20px] opacity-30 grayscale group-hover:grayscale-0 group-hover:opacity-100 group-focus-within:grayscale-0 group-focus-within:opacity-100">
                      {integrations.map((selectedIntegrations) => (
                        <div
                          className="relative"
                          key={selectedIntegrations.identifier}
                        >
                          <div className="relative w-[34px] h-[34px] rounded-[8px] flex justify-center items-center filter transition-all duration-500">
                            <SafeImage
                              src={selectedIntegrations.picture || '/no-picture.jpg'}
                              className="rounded-[8px]"
                              alt={selectedIntegrations.identifier}
                              width={32}
                              height={32}
                            />
                            {selectedIntegrations.identifier === 'youtube' ? (
                              <SafeImage
                                src="/icons/platforms/youtube.svg"
                                alt={selectedIntegrations.identifier}
                                className="absolute z-10 bottom-[-5px] inset-e-[-5px]"
                                width={20}
                              />
                            ) : (
                              <SafeImage
                                src={`/icons/platforms/${selectedIntegrations.identifier}.png`}
                                className="rounded-[8px] absolute z-10 bottom-[-5px] inset-e-[-5px] border border-newTableBorder"
                                alt={selectedIntegrations.identifier}
                                width={20}
                                height={20}
                              />
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          </button>
        )}
      </div>
    </div>
  );
});

CalendarColumn.displayName = 'CalendarColumn';
export { CalendarColumn };
