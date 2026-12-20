'use client';

import React from 'react';
import { useDrag } from 'react-dnd';
import { useRouter } from 'next/navigation';
import { Button } from '@postmill-ai/react/form/button';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { stripHtmlValidation } from '@postmill-ai/helpers/utils/strip.html.validation';
import { CalendarPost, useCalendar } from './context';

const UndatedDraftChip: React.FC<{ post: CalendarPost }> = ({ post }) => {
  const t = useT();
  const router = useRouter();
  const [{ opacity }, dragRef] = useDrag(
    () => ({
      type: 'post',
      item: { id: post.id, interval: false, undated: true },
      collect: (monitor) => ({ opacity: monitor.isDragging() ? 0.5 : 1 }),
    }),
    [post.id]
  );
  const content = stripHtmlValidation('none', post.content, false, true, false);

  return (
    <div
      ref={dragRef as any}
      style={{ opacity }}
      className="max-w-full rounded-[8px] border border-dashed border-amber-500 bg-newBgColorInner"
    >
      <Button
        secondary
        onClick={() => router.push(`/posts/post/${post.group}`)}
        className="max-w-[320px] justify-start gap-[6px] px-[10px] text-start"
      >
        <span className="shrink-0 text-[11px] font-semibold text-amber-600 dark:text-amber-400">
          {t('draft', 'Draft')}
        </span>
        <span className="truncate text-[12px]">
          {content || t('empty_draft', 'Empty draft')}
        </span>
        <span className="shrink-0 text-[11px] text-newTableText">
          {post.integration?.name || t('no_channel', 'No channel')}
        </span>
      </Button>
    </div>
  );
};

export const UndatedDraftsTray = () => {
  const t = useT();
  const {
    undatedPosts,
    undatedLoading,
    undatedLimitReached,
    undatedError,
    reloadUndatedDrafts,
  } = useCalendar();

  if (undatedLoading) {
    return (
      <div className="h-[76px] shrink-0 animate-pulse rounded-[12px] border border-newTableBorder bg-newBgColorInner" />
    );
  }
  if (undatedError) {
    return (
      <section
        role="alert"
        aria-label={t('drafts_without_date_label', 'Drafts without a date')}
        className="shrink-0 rounded-[12px] border border-dangerText/30 bg-dangerText/5 p-[12px]"
      >
        <div className="flex flex-col gap-[10px] sm:flex-row sm:items-center sm:justify-between">
          <div className="flex flex-col gap-[2px]">
            <h2 className="text-[14px] font-semibold text-dangerText">
              {t(
                'could_not_load_undated_drafts',
                "Couldn't load undated drafts"
              )}
            </h2>
            <p className="text-[12px] text-newTableText">
              {t(
                'retry_or_check_connection',
                'Check your connection and retry'
              )}
            </p>
          </div>
          <Button secondary onClick={() => reloadUndatedDrafts()}>
            {t('retry', 'Retry')}
          </Button>
        </div>
      </section>
    );
  }
  if (!undatedPosts.length) return null;

  return (
    <section
      aria-label={t('drafts_without_date_label', 'Drafts without a date')}
      className="shrink-0 rounded-[12px] border border-newTableBorder bg-newBgColorInner p-[12px]"
    >
      <div className="mb-[10px] flex flex-col gap-[2px] sm:flex-row sm:items-center sm:justify-between">
        <h2 className="text-[14px] font-semibold text-textColor">
          {t(
            'drafts_without_date',
            'Drafts without a date ({{count}}{{suffix}})',
            {
              count: undatedPosts.length,
              suffix: undatedLimitReached ? '+' : '',
            }
          )}
        </h2>
        <p className="text-[12px] text-newTableText">
          {t(
            'drag_draft_to_calendar',
            'Drag one onto the calendar to give it a time'
          )}
        </p>
      </div>
      <div className="flex flex-wrap gap-[8px]">
        {undatedPosts.map((post) => (
          <UndatedDraftChip key={post.id} post={post} />
        ))}
      </div>
    </section>
  );
};
