'use client';

import React, { useMemo, useRef, useState } from 'react';
import dayjs from 'dayjs';
import { formatDateForLanguage } from '@postmill-ai/frontend/components/dashboard/dayjs-locale';
import isoWeek from 'dayjs/plugin/isoWeek';
import { Button } from '@postmill-ai/react/form/button';
import { Input } from '@postmill-ai/react/form/input';
import { Textarea } from '@postmill-ai/react/form/textarea';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { VideoOrImage } from '@postmill-ai/react/helpers/video.or.image';
import SafeImage from '@postmill-ai/react/helpers/safe.image';
import { SafeContent } from '@postmill-ai/frontend/components/shared/safe-content';
import { EmptyState } from '@postmill-ai/frontend/components/ui/empty-state';
import { LoadingRows } from '@postmill-ai/frontend/components/ui/loading-rows';
import {
  formatCalendarShareDate,
  usePublicCalendar,
  type PublicCalendarPost,
} from './calendar-sharing';

dayjs.extend(isoWeek);

// The public page formats instants with plain dayjs, so they render in the
// viewer's browser zone. Label them with that same zone — not the app's stored
// `timezone`, which a signed-in team member may have set to something else.
const browserTimezoneAbbr = (date: dayjs.Dayjs) =>
  new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' })
    .formatToParts(date.toDate())
    .find((part) => part.type === 'timeZoneName')?.value || '';

const stateLabel = (post: PublicCalendarPost) => {
  if (post.state === 'QUEUE' && post.paused) return 'paused';
  if (post.state === 'DRAFT') {
    return post.approvalStatus === 'rejected'
      ? 'changes_requested'
      : post.approvalStatus === 'approved'
        ? 'approved'
        : 'in_review';
  }
  return post.state.toLowerCase();
};

const occurrenceKey = (post: PublicCalendarPost) => `${post.reference}:${post.publishDate}`;

const PublicPostCard: React.FC<{
  post: PublicCalendarPost;
  selected: boolean;
  onSelect: () => void;
}> = ({ post, selected, onSelect }) => {
  const t = useT();
  const labels: Record<string, string> = {
    in_review: t('in_review', 'In review'),
    changes_requested: t('changes_requested', 'Changes requested'),
    approved: t('approved', 'Approved'),
    paused: t('paused', 'Paused'),
    queue: t('scheduled', 'Scheduled'),
    published: t('published', 'Published'),
    error: t('failed', 'Failed'),
    publishing: t('publishing', 'Publishing'),
  };
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={selected}
      className={`w-full rounded-[10px] border bg-newBgColorInner p-[10px] text-start text-textColor outline-hidden transition-colors focus-visible:ring-2 focus-visible:ring-btnPrimary ${
        selected ? 'border-btnPrimary' : 'border-newTableBorder hover:border-btnPrimary/60'
      }`}
    >
      <div className="mb-[6px] flex items-center justify-between gap-[8px] text-[11px]">
        <span className="truncate font-[600]">{post.platform?.name || t('post_without_channel', 'Post without a channel')}</span>
        <span className="shrink-0 text-newTableText">{dayjs(post.publishDate).format('HH:mm')}</span>
      </div>
      <SafeContent content={post.content} className="line-clamp-3 text-[12px] leading-[18px] text-newTableText" />
      {post.media[0] && (
        <div className="mt-[8px] h-[88px] overflow-hidden rounded-[6px] border border-newTableBorder">
          <VideoOrImage src={post.media[0].path} autoplay={false} />
        </div>
      )}
      <div className="mt-[8px] flex items-center justify-between gap-[8px]">
        <span className="text-[11px] text-newTableText">{labels[stateLabel(post)]}</span>
        {post.platform && (
          <SafeImage
            src={`/icons/platforms/${post.platform.identifier}.png`}
            width={18}
            height={18}
            alt={post.platform.identifier}
          />
        )}
      </div>
    </button>
  );
};

export const PublicCalendar: React.FC<{ token: string }> = ({ token }) => {
  const t = useT();
  const fetch = useFetch();
  const [referenceDate, setReferenceDate] = useState(() => dayjs());
  const startDate = useMemo(() => referenceDate.startOf('isoWeek'), [referenceDate]);
  const endDate = useMemo(() => referenceDate.endOf('isoWeek'), [referenceDate]);
  const { data, error, isLoading, mutate } = usePublicCalendar(
    token,
    startDate.toISOString(),
    endDate.toISOString(),
  );
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState<'approve' | 'request-changes' | null>(null);
  const reviewInFlight = useRef(false);
  const [actionError, setActionError] = useState('');
  const [actionMessage, setActionMessage] = useState('');
  const days = useMemo(() => Array.from({ length: 7 }, (_, index) => startDate.add(index, 'day')), [startDate]);
  const selectedPost = data?.posts.find((post) => occurrenceKey(post) === selectedKey) || null;

  const selectPost = (post: PublicCalendarPost) => {
    setSelectedKey(occurrenceKey(post));
    setActionError('');
    setActionMessage('');
  };

  const review = async (action: 'approve' | 'request-changes') => {
    if (reviewInFlight.current) return;
    if (!selectedPost || !name.trim()) {
      setActionError(t('designer_approval_name_required', 'Enter your name before approving.'));
      return;
    }
    reviewInFlight.current = true;
    setBusy(action);
    setActionError('');
    setActionMessage('');
    try {
      const response = await fetch(
        `/public/calendar-share/${token}/posts/${selectedPost.reference}/${action}`,
        {
          method: 'POST',
          body: JSON.stringify({ name: name.trim(), ...(action === 'request-changes' ? { note } : {}) }),
        },
      );
      if (!response.ok) throw new Error('Review failed');
      await mutate();
      setNote('');
      setActionMessage(action === 'approve'
        ? t('post_approved', 'Post approved.')
        : t('changes_requested', 'Changes requested.'));
    } catch {
      setActionError(t('review_failed', 'Could not save your review. Please try again.'));
    } finally {
      reviewInFlight.current = false;
      setBusy(null);
    }
  };

  if (isLoading) {
    return <div className="mx-auto max-w-[1200px] p-[24px]"><LoadingRows rows={5} columns={1} /></div>;
  }
  if (error || !data) {
    return (
      <div className="mx-auto max-w-[560px] p-[24px]">
        <EmptyState
          title={t('calendar_unavailable', 'This calendar is unavailable or has expired.')}
          description={t('calendar_unavailable_hint', 'Ask the team for an active link.')}
          action={<Button secondary onClick={() => mutate()}>{t('retry', 'Retry')}</Button>}
        />
      </div>
    );
  }

  const postsForDay = (day: dayjs.Dayjs) => data.posts.filter((post) => dayjs(post.publishDate).isSame(day, 'day'));
  const reviewEnabled = !!selectedPost && data.approvalsEnabled && selectedPost.reviewable;

  return (
    <div className="min-h-screen bg-newBgColor text-textColor">
      <header className="border-b border-newTableBorder bg-newBgColorInner px-[16px] py-[16px] lg:px-[24px]">
        <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-[12px]">
          <div>
            <h1 className="text-[20px] font-[600]">{data.title}</h1>
            <p className="text-[12px] text-newTableText">{t('view_only_calendar', 'View-only calendar')}</p>
          </div>
          <p className="text-[12px] text-newTableText">
            {t('calendar_share_expires_on', 'Link expires {{date}}.', { date: formatCalendarShareDate(data.expiresAt) })}
          </p>
        </div>
      </header>

      <main className="mx-auto grid max-w-[1440px] grid-cols-1 gap-[16px] p-[16px] lg:grid-cols-[minmax(0,1fr)_360px] lg:p-[24px]">
        <section className="min-w-0" aria-label={t('shared_calendar', 'Shared calendar')}>
          <div className="mb-[12px] flex flex-wrap items-center justify-between gap-[8px]">
            <h2 className="text-[15px] font-[600]">{formatDateForLanguage(startDate, 'MMM D')} – {formatDateForLanguage(endDate, 'MMM D, YYYY')} ({browserTimezoneAbbr(startDate)})</h2>
            <div className="flex gap-[6px]">
              <Button secondary onClick={() => setReferenceDate(referenceDate.subtract(1, 'week'))}>{t('previous', 'Previous')}</Button>
              <Button secondary onClick={() => setReferenceDate(dayjs())}>{t('today', 'Today')}</Button>
              <Button secondary onClick={() => setReferenceDate(referenceDate.add(1, 'week'))}>{t('next', 'Next')}</Button>
            </div>
          </div>

          {data.posts.length === 0 ? (
            <EmptyState
              title={t('no_posts_this_week', 'No posts in this date range.')}
              description={t('try_another_week', 'Move to another week or return to the current one.')}
            />
          ) : (
            <>
              <div className="hidden grid-cols-7 gap-[8px] lg:grid">
                {days.map((day) => {
                  const posts = postsForDay(day);
                  return (
                    <div key={day.toISOString()} className="min-w-0">
                      <div className="mb-[6px] rounded-[8px] bg-newTableHeader px-[6px] py-[10px] text-center">
                        <div className="text-[11px] text-newTableText">{formatDateForLanguage(day, 'ddd')}</div>
                        <div className="text-[14px] font-[600]">{day.format('D')}</div>
                      </div>
                      <div className="flex flex-col gap-[6px]">
                        {posts.map((post) => (
                          <PublicPostCard
                            key={occurrenceKey(post)}
                            post={post}
                            selected={occurrenceKey(post) === selectedKey}
                            onSelect={() => selectPost(post)}
                          />
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
              <div className="flex flex-col gap-[16px] lg:hidden">
                {days.map((day) => {
                  const posts = postsForDay(day);
                  if (!posts.length) return null;
                  return (
                    <section key={day.toISOString()} className="flex flex-col gap-[6px]">
                      <h3 className="text-[13px] font-[600]">{formatDateForLanguage(day, 'dddd, MMM D')}</h3>
                      {posts.map((post) => (
                        <PublicPostCard
                          key={occurrenceKey(post)}
                          post={post}
                          selected={occurrenceKey(post) === selectedKey}
                          onSelect={() => selectPost(post)}
                        />
                      ))}
                    </section>
                  );
                })}
              </div>
            </>
          )}
        </section>

        <aside className="h-fit rounded-[12px] border border-newTableBorder bg-newBgColorInner p-[16px] lg:sticky lg:top-[24px]" aria-label={t('post_preview_review', 'Post preview and review')}>
          {!selectedPost ? (
            <div className="py-[24px] text-center">
              <h2 className="text-[15px] font-[600]">{t('select_post_preview', 'Select a post to preview it')}</h2>
              <p className="mt-[6px] text-[12px] text-newTableText">{t('select_post_hint', 'Review the content, media, platform, and schedule.')}</p>
            </div>
          ) : (
            <div className="flex flex-col gap-[14px]">
              <div>
                <div className="flex items-center gap-[8px]">
                  {selectedPost.platform?.picture && (
                    <SafeImage src={selectedPost.platform.picture} width={32} height={32} alt="" className="rounded-full" />
                  )}
                  <div className="min-w-0">
                    <h2 className="truncate text-[15px] font-[600]">{selectedPost.platform?.name || t('post_without_channel', 'Post without a channel')}</h2>
                    <p className="text-[12px] text-newTableText">{formatCalendarShareDate(selectedPost.publishDate)} ({browserTimezoneAbbr(dayjs(selectedPost.publishDate))})</p>
                  </div>
                </div>
              </div>
              <SafeContent content={selectedPost.content} className="whitespace-pre-wrap break-words text-[14px] leading-[22px]" />
              {!!selectedPost.media.length && (
                <div className="grid grid-cols-1 gap-[8px]">
                  {selectedPost.media.map((media, index) => (
                    <div key={`${media.path}-${index}`} className="overflow-hidden rounded-[8px] border border-newTableBorder">
                      <VideoOrImage src={media.path} autoplay={false} isContain />
                    </div>
                  ))}
                </div>
              )}

              {selectedPost.clientApprovedAt && (
                <div className="rounded-[8px] bg-(--positive)/10 p-[12px] text-[12px] text-(--positive)" role="status">
                  {t('approved_by_on', 'Approved by {{name}} on {{date}}.', {
                    name: selectedPost.clientApprovedBy || t('client', 'Client'),
                    date: formatCalendarShareDate(selectedPost.clientApprovedAt),
                    // The client's typed name is plain text; i18next would HTML-escape it.
                    interpolation: { escapeValue: false },
                  })}
                </div>
              )}
              {selectedPost.clientChangesRequestedAt && (
                <div className="rounded-[8px] border border-newTableBorder p-[12px] text-[12px]" role="status">
                  <strong>{t('changes_requested', 'Changes requested')}</strong>
                  <p className="mt-[4px] text-newTableText">
                    {t('changes_requested_by_on', '{{name}} requested changes on {{date}}.', {
                      name: selectedPost.clientChangesRequestedBy || t('client', 'Client'),
                      date: formatCalendarShareDate(selectedPost.clientChangesRequestedAt),
                      // The client's typed name is plain text; i18next would HTML-escape it.
                      interpolation: { escapeValue: false },
                    })}
                  </p>
                  {selectedPost.clientChangeNote && <p className="mt-[8px] whitespace-pre-wrap">{selectedPost.clientChangeNote}</p>}
                </div>
              )}

              {reviewEnabled && (
                <div className="flex flex-col gap-[12px] border-t border-newTableBorder pt-[14px]">
                  <div>
                    <h3 className="text-[14px] font-[600]">{t('your_review', 'Your review')}</h3>
                    <p className="text-[12px] text-newTableText">{t('approval_no_schedule', 'Approving marks this post as approved. Your team still schedules it.')}</p>
                  </div>
                  <Input
                    name="reviewerName"
                    label={t('your_name', 'Your name')}
                    aria-label={t('your_name', 'Your name')}
                    disableForm
                    removeError
                    required
                    maxLength={80}
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                  />
                  <Textarea
                    name="reviewNote"
                    label={t('requested_changes_note', 'What should change? (optional)')}
                    aria-label={t('requested_changes_note', 'What should change? (optional)')}
                    disableForm
                    maxLength={2000}
                    value={note}
                    onChange={(event) => setNote(event.target.value)}
                  />
                  <div className="flex flex-wrap gap-[8px]">
                    <Button disabled={busy !== null} loading={busy === 'approve'} onClick={() => review('approve')}>{t('approve', 'Approve')}</Button>
                    <Button secondary disabled={busy !== null} loading={busy === 'request-changes'} onClick={() => review('request-changes')}>
                      {t('request_changes', 'Request changes')}
                    </Button>
                  </div>
                </div>
              )}
              {actionMessage && <p className="text-[12px] text-(--positive)" role="status">{actionMessage}</p>}
              {actionError && <p className="text-[12px] text-dangerText" role="alert">{actionError}</p>}
            </div>
          )}
        </aside>
      </main>
    </div>
  );
};
