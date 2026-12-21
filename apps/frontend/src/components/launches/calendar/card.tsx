'use client';

import React, { FC, memo, useState } from 'react';
import clsx from 'clsx';
import Image from 'next/image';
import { useDrag } from 'react-dnd';
import { State } from '@prisma/client';
import { useCalendar } from './context';
import type { Integrations } from './context';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { readableTextColor } from '@postmill-ai/frontend/components/shared/readable-text-color';
import { useMediaDirectory } from '@postmill-ai/react/helpers/use.media.directory';
import { VideoOrImage } from '@postmill-ai/react/helpers/video.or.image';
import { stripHtmlValidation } from '@postmill-ai/helpers/utils/strip.html.validation';
import { isVideoPath } from '@postmill-ai/helpers/utils/video.extensions';
import {
  releaseUrlDestinationLabel,
  splitReleaseUrls,
} from '@postmill-ai/helpers/utils/release.urls';
import { newDayjs } from '@postmill-ai/frontend/components/layout/set.timezone';
import { isUSCitizen } from '@postmill-ai/frontend/components/launches/helpers/isuscitizen.utils';
import { useVariables } from '@postmill-ai/react/helpers/variable.context';
import { useUser } from '@postmill-ai/frontend/components/layout/user.context';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';
import { CreationMethodBadge } from '@postmill-ai/frontend/components/launches/creation.method.badge';
import {
  formatCompactNumber,
  ViewsIcon,
  LikesIcon,
  CommentsIcon,
} from './helpers';
import {
  KebabMenu,
  KebabMenuItem,
} from '@postmill-ai/frontend/components/ui/kebab-menu';
import dayjs from 'dayjs';
import {
  CalendarCardModel,
  CalendarPost,
  calendarPostStatus,
  createCalendarCard,
} from './model';
import { Button } from '@postmill-ai/react/form/button';
import { getPostPlatformName } from '@postmill-ai/frontend/components/launches/helpers/post-platform';

export const CalendarItem: FC<{
  date: dayjs.Dayjs;
  isBeforeNow: boolean;
  editPost: () => void;
  editTags?: () => void;
  duplicatePost: () => void;
  copyDebugJson?: () => void;
  deletePost?: () => void;
  deletePostFromPlatforms?: () => void;
  retryPost?: () => Promise<void>;
  reconnectChannel?: () => Promise<void>;
  statistics: () => void;
  missingRelease?: () => void;
  openPostDetail: (e?: React.MouseEvent) => void;
  changeColor: () => void;
  integrations: (Integrations & { refreshNeeded?: boolean })[];
  state: State;
  display: 'day' | 'week' | 'month';
  showTime?: boolean;
  card?: CalendarCardModel;
  campaignName?: string;
  platformNames?: Record<string, string>;
  post: CalendarPost;
}> = memo(function CalendarItem(props) {
  const t = useT();
  const { timezone, userTimezone, pauseStatus } = useCalendar();
  const {
    editPost,
    editTags,
    statistics,
    duplicatePost,
    copyDebugJson,
    post,
    date,
    isBeforeNow,
    state,
    display,
    deletePost,
    deletePostFromPlatforms,
    retryPost,
    reconnectChannel,
    showTime,
    missingRelease,
    openPostDetail,
    changeColor,
  } = props;
  const card = props.card || createCalendarCard(post);
  const cardPosts = card.posts;
  const statusPost =
    cardPosts.find((candidate) => calendarPostStatus(candidate) === card.status) ||
    post;
  const platformName = (identifier: string) =>
    props.platformNames?.[identifier] || identifier;
  const isPaused =
    calendarPostStatus(post) === 'SCHEDULED' &&
    (!!pauseStatus?.paused || !!post.pausedAt);
  // Post colour wins, then campaign colour, then the first tag colour.
  const headerColor = post.color || post.campaignColor || post?.tags?.[0]?.tag?.color;
  // WCAG-AA readable text on the coloured header band (was mix-blend-difference,
  // which could land on mid-contrast text).
  const headerTextColor = headerColor ? readableTextColor(headerColor) : '#ffffff';
  const mediaDir = useMediaDirectory();
  const { disableXAnalytics } = useVariables();
  const user = useUser();
  const permissions = usePermissions();
  // Mirrors the post-detail modal: keep controls optimistic until the
  // permission set resolves, then hide actions the backend would reject.
  const canUpdate =
    !permissions.isResolved || permissions.hasPermission('posts', 'update');
  const isImported = post.creationMethod === 'IMPORT';
  const showCreationMethodBadge =
    isImported ||
    (user?.impersonate &&
      post.creationMethod &&
      post.creationMethod !== 'UNKNOWN');
  const [recovering, setRecovering] = useState(false);
  const isPublished = state === 'PUBLISHED';
  const showsPublished =
    isPublished && calendarPostStatus(post) === 'PUBLISHED';
  const isMissedDraft =
    state === 'DRAFT' && newDayjs(post.publishDate).isBefore(newDayjs());
  const platform = getPostPlatformName(post.integration?.providerIdentifier);
  const releaseUrls = splitReleaseUrls(post.releaseURL);
  const hasValidReleaseUrl = releaseUrls.length > 0;
  const releaseLinkLabel = (url: string, index: number) => {
    const label = t('view_on_platform', 'View on {{platform}}', { platform });
    if (releaseUrls.length === 1) return label;
    const destination = releaseUrlDestinationLabel(url);
    return destination ? `${label} (${destination})` : `${label} (${index + 1})`;
  };
  const channel = props.integrations.find(
    (item) => item.id === statusPost.integration?.id
  );
  const needsReconnect = !!(
    channel?.refreshNeeded || statusPost.integration?.refreshNeeded
  );
  const runRecovery = async (action?: () => Promise<void>) => {
    if (!action || recovering) return;
    setRecovering(true);
    try {
      await action();
    } finally {
      setRecovering(false);
    }
  };

  const [{ opacity }, dragRef] = useDrag(
    () => ({
      type: 'post',
      canDrag: () => !isImported && !isPublished,
      item: {
        id: post.id,
        group: card.group,
        interval: cardPosts.some(
          (candidate) => (candidate.intervalInDays ?? 0) > 0
        ),
        states: cardPosts.map((candidate) => ({
          id: candidate.id,
          state: candidate.state,
          publishDate: candidate.publishDate,
        })),
        date,
      },
      collect: (monitor) => ({
        opacity: monitor.isDragging() ? 0 : 1,
      }),
    }),
    [card, date, isImported, isPublished]
  );

  // Card actions — a visible kebab menu (was hover-only icons, unusable on touch).
  // "View Post" is first so the card's primary action is the first thing a
  // keyboard user reaches after opening the menu (the card body itself is
  // pointer-only and sits outside the tab order).
  const actionItems: KebabMenuItem[] = [
    {
      label: t('view_post', 'View Post'),
      onClick: () => openPostDetail(),
    },
    ...(!isImported && !isPublished
      ? [{ label: t('edit_post', 'Edit post'), onClick: editPost }]
      : []),
    {
      label: isPublished
        ? t('duplicate_as_new_post', 'Duplicate as new post')
        : t('duplicate_post', 'Duplicate post'),
      onClick: duplicatePost,
    },
    ...(hasValidReleaseUrl
      ? releaseUrls.map((url, index) => ({
          label: releaseLinkLabel(url, index),
          onClick: () => window.open(url, '_blank', 'noopener,noreferrer'),
        }))
      : []),
  ];
  const analyticsHidden =
    !post.integration ||
    (post.integration.providerIdentifier === 'x' && disableXAnalytics) ||
    !post.releaseId;
  if (!analyticsHidden) {
    if (post.releaseId === 'missing' && missingRelease) {
      actionItems.push({
        label: t('link_release', 'Link to published post'),
        onClick: missingRelease,
      });
    } else if (post.releaseId !== 'missing') {
      actionItems.push({ label: t('statistics', 'Statistics'), onClick: statistics });
    }
  }
  if (isImported && editTags) {
    actionItems.push({ label: t('edit_tags', 'Edit tags'), onClick: editTags });
  }
  if (copyDebugJson) {
    actionItems.push({
      label: t('copy_debug_json', 'Copy debug JSON'),
      onClick: copyDebugJson,
    });
  }
  if (!isImported) {
    actionItems.push({
      label: t('change_color', 'Change color'),
      onClick: changeColor,
    });
    if (deletePost || deletePostFromPlatforms) {
      actionItems.push({ divider: true });
    }
    if (deletePostFromPlatforms) {
      actionItems.push({
        label: t('delete_from_platforms_menu', 'Delete from platforms too'),
        onClick: deletePostFromPlatforms,
        danger: true,
      });
    }
    if (deletePost) {
      actionItems.push({
        label: isPublished
          ? t('remove_from_postmill_only', 'Remove from Postmill only')
          : t('delete_post', 'Delete post'),
        onClick: deletePost,
        danger: true,
      });
    }
  }

  // Mini-post identity: the channel's real handle when it provides one. Page-style
  // profiles with whitespace (e.g. a Facebook page name) are shown as-is — they are
  // display names, not handles. No profile → no handle row segment (never a
  // placeholder handle).
  const profile = post.integration?.profile;
  const handle = profile
    ? profile.startsWith('@') || /\s/.test(profile)
      ? profile
      : `@${profile}`
    : undefined;

  const status = (() => {
    switch (card.status) {
      case 'PUBLISHED':
        return { cls: 'bg-green-500', label: t('published', 'Published') };
      case 'SCHEDULED':
        return { cls: 'bg-blue-500', label: t('scheduled', 'Scheduled') };
      case 'PUBLISHING':
        return {
          cls: 'bg-blue-500 animate-pulse',
          label: t('publishing', 'Publishing'),
        };
      case 'FAILED':
        return { cls: 'bg-red-500', label: t('failed', 'Failed') };
      case 'IN_REVIEW':
        return { cls: 'bg-amber-500', label: t('in_review', 'In review') };
      case 'DRAFT':
        return { cls: 'bg-amber-500', label: t('draft', 'Draft') };
    }
  })();
  const statusTip =
    card.status === 'FAILED'
      ? statusPost.error ||
        t(
          'post_error_occurred',
          'An error occurred while publishing this post'
        )
      : status.label;
  const statusLabelFor = (candidate: CalendarPost) => {
    switch (calendarPostStatus(candidate)) {
      case 'FAILED':
        return t('failed', 'Failed');
      case 'IN_REVIEW':
        return t('in_review', 'In review');
      case 'PUBLISHING':
        return t('publishing', 'Publishing');
      case 'SCHEDULED':
        return t('scheduled', 'Scheduled');
      case 'DRAFT':
        return t('draft', 'Draft');
      case 'PUBLISHED':
        return t('published', 'Published');
    }
  };

  const unreadComments = cardPosts.reduce(
    (total, candidate) => total + (candidate.unreadComments || 0),
    0
  );
  const hasStats =
    (post.lastViews !== undefined && post.lastViews !== null) ||
    (post.lastLikes !== undefined && post.lastLikes !== null) ||
    (post.lastComments !== undefined && post.lastComments !== null) ||
    !!post.commentCount;

  return (
    <div
      // @ts-ignore
      ref={dragRef}
      className={clsx(
        // text-left: past-day cells sit inside a `text-center` overlay wrapper —
        // keep every row of the mini post left-aligned regardless. No
        // overflow-hidden here: the unread/error/creation badges hang over the
        // card edges; the band and body carry the rounding instead.
        'w-full flex flex-col group relative rounded-[10px] text-left border',
        cardPosts.some((candidate) => candidate.state === 'DRAFT') ||
          state === 'DRAFT'
          ? 'border-dashed border-priorityMedium'
          : 'border-transparent',
        state === 'ERROR' && 'ring-2 ring-red-500'
      )}
      style={{
        opacity,
      }}
    >
      {state === 'ERROR' && (
        <div
          className="absolute top-[-6px] left-[-6px] z-20 w-[18px] h-[18px] rounded-full bg-red-500 flex items-center justify-center text-white text-[11px] font-bold cursor-pointer"
          data-tooltip-id="tooltip"
          data-tooltip-content={
            statusPost.error ||
            t(
              'post_error_occurred',
              'An error occurred while publishing this post'
            )
          }
        >
          !
        </div>
      )}
      {/* Clear of the post-actions (⋮) button in the card's top-right corner. */}
      {unreadComments > 0 && (
        <div
          className="absolute top-[-6px] inset-e-[26px] z-20 bg-red-500 text-white text-[10px] font-bold rounded-full min-w-[18px] h-[18px] flex items-center justify-center px-1"
          data-tooltip-id="tooltip"
          data-tooltip-content={t('unread_comments', '{{count}} unread reply', {
            count: unreadComments,
          })}
        >
          {unreadComments > 99 ? '99+' : unreadComments}
        </div>
      )}
      {showCreationMethodBadge && (
        <div className="absolute bottom-[-4px] right-[-4px] z-10">
          <CreationMethodBadge
            creationMethod={post.creationMethod}
            ringColor="var(--new-bgColor)"
          />
        </div>
      )}
      {post.campaignColor && (
        // Decorative colour strip: the campaign name is rendered as visible text
        // below. A bare div is generic, whose role forbids a name (axe:
        // aria-prohibited-attr), so it must not carry an aria-label.
        <div
          aria-hidden="true"
          data-testid="campaign-color-bar"
          className="h-[5px] min-h-[5px] w-full rounded-tr-[9px] rounded-tl-[9px]"
          style={{ backgroundColor: post.campaignColor }}
        />
      )}
      {/* Header band: status · tag names · time · actions. */}
      <div
        className={clsx(
          'h-[22px] min-h-[22px] w-full flex items-center justify-between gap-[4px] ps-[6px] pe-[2px] bg-btnPrimary',
          !post.campaignColor && 'rounded-tr-[9px] rounded-tl-[9px]'
        )}
        style={{
          backgroundColor: headerColor,
          color: headerTextColor,
        }}
      >
        <div className="flex items-center gap-[4px] min-w-0 text-[9px] font-medium leading-[20px]">
          <span className="flex items-center gap-[3px] shrink-0 rounded-[4px] bg-black/15 px-[4px] py-[1px] leading-[12px]">
            <span
              className={clsx('w-[6px] h-[6px] rounded-full', status.cls)}
              data-tooltip-id="tooltip"
              data-tooltip-content={statusTip}
            />
            <span>{status.label}</span>
          </span>
          <span className="truncate min-w-0">
            {post.tags.map((p) => p.tag.name).join(', ')}
          </span>
        </div>
        <div className="flex items-center gap-[3px] shrink-0">
          {isPaused && (
            <span className="text-[8px] font-[600] uppercase leading-none">
              {t('paused', 'Paused')}
            </span>
          )}
          {(showTime || timezone !== userTimezone) && post.publishDate && (
            <span className="flex flex-col items-end text-[9px] leading-none opacity-80 whitespace-nowrap">
              <span>
                {newDayjs(post.publishDate, timezone).format(
                  isUSCitizen() ? 'hh:mm A' : 'HH:mm'
                )}
              </span>
              {timezone !== userTimezone && (
                <span className="mt-[2px] text-[8px]">
                  {t('your_time', '{{time}} your time', {
                    time: newDayjs(post.publishDate, userTimezone).format(
                      isUSCitizen() ? 'hh:mm A' : 'HH:mm'
                    ),
                  })}
                </span>
              )}
            </span>
          )}
          <KebabMenu
            ariaLabel={t('post_actions', 'Post actions')}
            align="right"
            size={16}
            width={188}
            items={actionItems}
            triggerClassName={clsx(
              'text-inherit!',
              headerTextColor === '#000000'
                ? 'hover:bg-black/10!'
                : 'hover:bg-white/25!'
            )}
          />
        </div>
      </div>
      {/* Mini post body: identity · content · media · stats. Vertical stack with
          every row truncating/clamping — nothing can overflow the card. */}
      <div
        onClick={openPostDetail}
        className={clsx(
          'w-full flex flex-col gap-[3px] p-[5px] rounded-br-[10px] rounded-bl-[10px] bg-newColColor cursor-pointer',
          // Muted style only for missed QUEUE/DRAFT slots — published and
          // failed posts keep full colour.
          (isBeforeNow || isMissedDraft) &&
            (state === 'QUEUE' || state === 'DRAFT') &&
            'grayscale!',
          isPaused && 'grayscale! opacity-70',
          showsPublished && 'opacity-75'
        )}
      >
        <div className="flex items-center gap-[5px] min-w-0 text-[10px] font-semibold leading-[14px]">
          <div className="flex items-center shrink-0">
            {cardPosts.map((candidate, index) => {
              const identifier = candidate.integration?.providerIdentifier;
              if (!identifier) return null;
              const name = platformName(identifier);
              const tooltip = `${name}: ${statusLabelFor(candidate)}${
                candidate.state === 'ERROR' && candidate.error
                  ? ` — ${candidate.error}`
                  : ''
              }`;
              return (
                <Image
                  key={candidate.id}
                  alt={name}
                  className={clsx(
                    'w-[16px] h-[16px] rounded-[4px] border border-newTableBorder bg-newBgColorInner',
                    index > 0 && '-ms-[5px]'
                  )}
                  src={`/icons/platforms/${identifier}.${
                    identifier === 'youtube' ? 'svg' : 'png'
                  }`}
                  width={16}
                  height={16}
                  data-tooltip-id="tooltip"
                  data-tooltip-content={tooltip}
                />
              );
            })}
          </div>
          <span className="truncate min-w-0">
            {[
              ...new Set(
                cardPosts.map((candidate) =>
                  candidate.integration
                    ? platformName(candidate.integration.providerIdentifier)
                    : t('no_channel', 'No channel')
                )
              ),
            ].join(', ')}
          </span>
          {cardPosts.length > 1 && (
            <span className="shrink-0 text-[9px] font-medium text-textColor/65">
              {t('channel_count', '{{count}} channels', {
                count: cardPosts.length,
              })}
            </span>
          )}
        </div>
        {cardPosts.length === 1 && (
          <div className="flex items-center gap-[4px] min-w-0">
            <div className="relative shrink-0 w-[18px] h-[18px]">
              {/* eslint-disable-next-line @next/next/no-img-element -- external channel avatar */}
              <img
                alt=""
                className="w-[18px] h-[18px] rounded-full"
                src={post.integration?.picture || '/no-picture.jpg'}
              />
              {post.integration?.providerIdentifier && (
                <Image
                  alt=""
                  className="w-[9px] h-[9px] rounded-full absolute z-10 bottom-[-2px] inset-e-[-2px] border border-newTableBorder"
                  src={`/icons/platforms/${post.integration.providerIdentifier}.png`}
                  width={9}
                  height={9}
                />
              )}
            </div>
            <div className="shrink-0 max-w-[55%] truncate text-[10px] font-semibold leading-[12px]">
              {post.integration?.name || t('no_channel', 'No channel')}
            </div>
            {handle && (
              <div className="flex-1 min-w-0 truncate text-[9px] leading-[12px] text-textColor/60">
                {handle}
              </div>
            )}
          </div>
        )}
        <div className="min-w-0 text-[10px] leading-[13px] whitespace-pre-wrap wrap-break-word line-clamp-3">
          {stripHtmlValidation('none', post.content, false, true, false) ||
            t('no_content', 'no content')}
        </div>
        {props.campaignName && (
          <div className="truncate text-[9px] leading-[12px] font-medium text-textColor/65">
            {props.campaignName}
          </div>
        )}
        {state === 'ERROR' && (
          <div className="flex flex-col gap-[5px] rounded-[6px] border border-dangerText/30 bg-dangerText/10 p-[5px] text-[9px] leading-[12px] text-dangerText">
            <span className="wrap-break-word">
              {statusPost.error ||
                t(
                  'post_error_occurred',
                  'An error occurred while publishing this post'
                )}
            </span>
            <div className="flex flex-wrap gap-[4px]">
              {canUpdate && (
                <Button
                  secondary
                  disabled={recovering}
                  onClick={(event) => {
                    event.stopPropagation();
                    runRecovery(retryPost);
                  }}
                  className="px-[6px] py-[2px] text-[9px]"
                >
                  {t('retry', 'Retry')}
                </Button>
              )}
              {needsReconnect && (
                <Button
                  secondary
                  disabled={recovering}
                  onClick={(event) => {
                    event.stopPropagation();
                    runRecovery(reconnectChannel);
                  }}
                  className="px-[6px] py-[2px] text-[9px]"
                >
                  {t('reconnect', 'Reconnect')}
                </Button>
              )}
            </div>
          </div>
        )}
        {isMissedDraft && (
          <div className="flex flex-col gap-[4px] rounded-[6px] border border-newTableBorder bg-newTableHeader p-[5px] text-[9px] leading-[12px] text-newTableText">
            <span>{t('never_posted_pick_date', 'Never posted · pick a new date')}</span>
            <Button
              secondary
              onClick={(event) => {
                event.stopPropagation();
                editPost();
              }}
              className="self-start px-[6px] py-[2px] text-[9px]"
            >
              {t('pick_new_date', 'Pick a new date')}
            </Button>
          </div>
        )}
        {post.thumb && (
          <div className="relative shrink-0 w-full h-[56px] rounded-[6px] overflow-hidden border border-newTableBorder">
            <VideoOrImage
              autoplay={false}
              src={mediaDir.set(post.thumb.path)}
              videoClassName="object-cover"
            />
            {/* Videos without a poster render a black first frame — a play
                badge makes the strip read as a video either way. */}
            {isVideoPath(post.thumb.path) && (
              <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
                <div className="w-[18px] h-[18px] rounded-full bg-black/60 flex items-center justify-center">
                  <svg width="7" height="8" viewBox="0 0 7 8" fill="white" aria-hidden="true">
                    <path d="M1 0.8l5 3.2-5 3.2V0.8z" />
                  </svg>
                </div>
              </div>
            )}
            {post.thumb.count > 1 && (
              <div className="absolute bottom-[2px] inset-e-[2px] bg-black/60 text-white text-[8px] px-[3px] rounded-full leading-[11px]">
                +{post.thumb.count - 1}
              </div>
            )}
          </div>
        )}
        {isPublished && (
          <div className="hidden group-hover:flex group-focus-within:flex flex-col gap-[5px] border-t border-newTableBorder pt-[5px] text-[9px] leading-[12px]">
            {showsPublished && (
              <span className="text-newTableText">
                {t('published_cannot_move', "Already published. It can't be moved.")}
              </span>
            )}
            <div className="flex flex-wrap gap-[4px]">
              {releaseUrls.map((url, index) => (
                <a
                  key={`${url}-${index}`}
                  href={url}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={(event) => event.stopPropagation()}
                  className="px-[6px] py-[2px] rounded-[4px] border border-newTableBorder text-btnPrimaryAccent hover:underline"
                >
                  {releaseLinkLabel(url, index)}
                </a>
              ))}
              <Button
                secondary
                onClick={(event) => {
                  event.stopPropagation();
                  duplicatePost();
                }}
                className="px-[6px] py-[2px] text-[9px]"
              >
                {t('duplicate', 'Duplicate')}
              </Button>
            </div>
          </div>
        )}
        {hasStats && (
          <div className="flex items-center gap-[6px] overflow-hidden whitespace-nowrap text-[9px] leading-[12px] text-textColor/70 [&_svg]:h-[9px] [&_svg]:w-[9px]">
            {/* `aria-label` is prohibited on the generic role a bare span carries
                (axe: aria-prohibited-attr), so each metric gets an sr-only label
                alongside its visible count instead. */}
            {post.lastViews !== undefined && post.lastViews !== null && (
              <span
                className="flex items-center gap-[2px] shrink-0"
                title={t('views', 'Views')}
              >
                <ViewsIcon />{' '}
                <span className="sr-only">{t('views', 'Views')}</span>
                {formatCompactNumber(post.lastViews)}
              </span>
            )}
            {post.lastLikes !== undefined && post.lastLikes !== null && (
              <span
                className="flex items-center gap-[2px] shrink-0"
                title={t('likes', 'Likes')}
              >
                <LikesIcon />{' '}
                <span className="sr-only">{t('likes', 'Likes')}</span>
                {formatCompactNumber(post.lastLikes)}
              </span>
            )}
            {post.lastComments !== undefined && post.lastComments !== null ? (
              <span
                className="flex items-center gap-[2px] shrink-0"
                title={t('replies', 'Replies')}
              >
                <CommentsIcon />{' '}
                <span className="sr-only">{t('replies', 'Replies')}</span>
                {formatCompactNumber(post.lastComments)}
              </span>
            ) : post.commentCount ? (
              <span
                className="flex items-center gap-[2px] shrink-0"
                title={t('replies', 'Replies')}
              >
                <CommentsIcon />{' '}
                <span className="sr-only">{t('replies', 'Replies')}</span>
                {formatCompactNumber(post.commentCount)}
              </span>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}, arePropsEqual);

// The grid passes a fresh curried lambda for every action handler on each render
// (e.g. `editPost(post, false)`), plus a fresh `getDate` dayjs — which defeats the
// default shallow `memo` and re-renders (and re-registers `useDrag` on) every card
// whenever any calendar context value changes (a few hundred cards per keystroke in
// the filter search). Those handlers are semantically stable for a given post, so we
// compare the meaningful inputs (post identity + the primitive/value props) and skip
// re-render otherwise. `post` keeps object identity across filter re-renders; a data
// refresh mints new post objects, so a genuine change still re-renders.
function arePropsEqual(
  prev: React.ComponentProps<typeof CalendarItem>,
  next: React.ComponentProps<typeof CalendarItem>
) {
  return (
    prev.post === next.post &&
    prev.card === next.card &&
    prev.campaignName === next.campaignName &&
    prev.platformNames === next.platformNames &&
    prev.state === next.state &&
    prev.display === next.display &&
    prev.isBeforeNow === next.isBeforeNow &&
    prev.showTime === next.showTime &&
    prev.integrations === next.integrations &&
    prev.date.valueOf() === next.date.valueOf()
  );
}
