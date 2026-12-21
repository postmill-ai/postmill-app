'use client';

import { FC, useCallback, useState } from 'react';
import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';
import i18next from 'i18next';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { dayjsForLanguage } from '@postmill-ai/frontend/components/dashboard/dayjs-locale';
import SafeImage from '@postmill-ai/react/helpers/safe.image';
import { CommentComposer } from '@postmill-ai/frontend/components/launches/post-detail/comment.composer';
import { useModals } from '@postmill-ai/frontend/components/layout/new-modal';
import { TeamMemberItem } from '@postmill-ai/frontend/components/settings/roles/hooks/use-roles';
import { useBrands } from '@postmill-ai/frontend/components/settings/brand/use-brands';

dayjs.extend(relativeTime);

// The inbox endpoint returns the full SocialComment row + a post preview, so a single
// shape backs both the standalone inbox and the campaign dashboard section.
export interface InboxComment {
  id: string;
  content: string;
  authorName: string;
  authorUsername?: string | null;
  authorPicture?: string | null;
  platformCreatedAt: string;
  status?: string | null;
  isOwn: boolean;
  likeCount?: number;
  likedByMe?: boolean;
  /** Provider supports liking comments (`commentsCapabilities.like`). */
  canLike?: boolean;
  /** Provider supports replying to comments (`commentsCapabilities.reply`). */
  canReply?: boolean;
  assigneeId?: string | null;
  sentiment?: 'positive' | 'neutral' | 'negative' | null;
  priority?: 'high' | 'medium' | 'low' | null;
  sentimentConfidence?: number | null;
  handledAt?: string | null;
  handledBy?: {
    id: string;
    email?: string | null;
    profile?: { name?: string | null } | null;
  } | null;
  post?: {
    id: string;
    content?: string;
    brandId?: string | null;
    brand?: { id: string; name?: string | null } | null;
    integration?: {
      name: string;
      providerIdentifier: string;
      picture?: string;
      commentsRefreshNeeded?: boolean;
    };
  };
}

interface CommentCardProps {
  comment: InboxComment;
  // Called after any mutation so the parent can revalidate its list.
  onChanged: () => void;
  // Opt-in mutation actions; the parent maps them to the user's permissions.
  enableReply?: boolean;
  enableLike?: boolean;
  enableStatusCycle?: boolean;
  enableMarkHandled?: boolean;
  teamMembers?: TeamMemberItem[];
  /** Ring and scroll to this card — the target of `/replies?comment=<id>`. */
  highlighted?: boolean;
  /** Hide "Draft with AI" for orgs with no active AI provider. Defaults on. */
  enableAiSuggestions?: boolean;
  /** Show the saved-replies picker in the reply composer (Inbox only). */
  enableSavedReplies?: boolean;
  /** Brand voice for AI drafts (falls back to the org default brand). */
  brandId?: string | null;
}

const STATUS_DOT: Record<string, string> = {
  needs_reply: 'bg-yellow-500',
  handled: 'bg-green-500',
  ignored: 'bg-gray-400',
};
const STATUS_CYCLE: Record<string, string> = {
  needs_reply: 'handled',
  handled: 'ignored',
  ignored: 'needs_reply',
};

const SENTIMENT_COLORS: Record<string, string> = {
  positive: 'bg-green-500/20 text-green-800 dark:text-green-400 border-green-500/30',
  negative: 'bg-red-500/20 text-dangerText border-red-500/30',
  neutral: 'bg-gray-500/20 text-gray-800 dark:text-gray-400 border-gray-500/30',
};

const PRIORITY_COLORS: Record<string, string> = {
  high: 'bg-red-500/20 text-dangerText border-red-500/30',
  medium: 'bg-yellow-500/20 text-yellow-800 dark:text-yellow-400 border-yellow-500/30',
  low: 'bg-green-500/20 text-green-800 dark:text-green-400 border-green-500/30',
};

const HeartIcon: FC<{ filled: boolean }> = ({ filled }) => (
  <svg width="13" height="13" viewBox="0 0 32 32" fill={filled ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.5">
    <path d="M22.5 4C19.48 4 16.92 5.84 16 8.26C15.08 5.84 12.52 4 9.5 4C5.92 4 3 6.92 3 10.5C3 17.32 9.08 22.46 15.08 27.48L16 28.28L16.92 27.46C22.92 22.46 29 17.32 29 10.5C29 6.92 26.08 4 22.5 4ZM16 25.12C11.02 20.88 5 16.3 5 10.5C5 7.98 6.98 6 9.5 6C12.24 6 14.12 7.94 14.12 10.5H17.88C17.88 7.94 19.76 6 22.5 6C25.02 6 27 7.98 27 10.5C27 16.3 20.98 20.88 16 25.12Z" />
  </svg>
);

export const CommentCard: FC<CommentCardProps> = ({
  comment,
  onChanged,
  enableReply,
  enableLike,
  enableStatusCycle,
  enableMarkHandled = true,
  teamMembers,
  highlighted,
  enableAiSuggestions = true,
  enableSavedReplies = false,
  brandId,
}) => {
  const t = useT();
  const fetch = useFetch();
  const { show: showToast } = useToaster();
  const modal = useModals();
  const { data: brands } = useBrands();
  const postId = comment.post?.id;
  const integration = comment.post?.integration;
  const brandTimezone = brands?.find(
    (brand) => brand.id === comment.post?.brandId
  )?.timezone || undefined;

  // A stable callback identity matters here: an inline ref is detached and
  // re-attached on every render, so scrollIntoView would re-fire (smooth
  // scrolling the viewport back to this card) on each unrelated inbox state
  // change. A stable ref runs once, on mount.
  const scrollIntoViewRef = useCallback((el: HTMLDivElement | null) => {
    el?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
  }, []);

  // Open the post command-center modal (same chrome as the calendar's
  // openPostDetail: flush header band, own close button, no card actions).
  // The modal is lazy-loaded at click time — a static import would pull the
  // whole composer/provider tree into the inbox bundle (and break vitest).
  const openPost = useCallback(async () => {
    if (!postId) return;
    const { PostDetailModal } = await import(
      '@postmill-ai/frontend/components/launches/post-detail/post.detail.modal'
    );
    modal.openModal({
      title: '',
      closeOnClickOutside: true,
      closeOnEscape: true,
      withCloseButton: false,
      flush: true,
      classNames: {
        modal: 'w-[100%] max-w-[1100px] text-textColor',
      },
      children: <PostDetailModal postId={postId} timezone={brandTimezone} />,
      size: '80%',
    });
  }, [modal, postId, brandTimezone]);

  const [replying, setReplying] = useState(false);
  const [assigning, setAssigning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [liked, setLiked] = useState(!!comment.likedByMe);
  const [likeCount, setLikeCount] = useState(comment.likeCount || 0);

  const currentStatus = comment.status || 'needs_reply';

  const markHandled = useCallback(async () => {
    setBusy(true);
    const failedMessage = t(
      'comment_inbox.mark_handled_failed',
      "Couldn't mark this comment as handled — please try again"
    );
    try {
      const res = await fetch('/posts/inbox/bulk-read', {
        method: 'POST',
        body: JSON.stringify({ commentIds: [comment.id] }),
      });
      if (!res.ok) {
        showToast(failedMessage, 'warning');
        return;
      }
      onChanged();
    } catch {
      showToast(failedMessage, 'warning');
    } finally {
      setBusy(false);
    }
  }, [fetch, comment.id, onChanged, showToast, t]);

  const cycleStatus = useCallback(async () => {
    if (!postId) return;
    const next = STATUS_CYCLE[currentStatus] || 'needs_reply';
    setBusy(true);
    const failedMessage = t(
      'comment_inbox.status_update_failed',
      "Couldn't update the comment status — please try again"
    );
    try {
      const res = await fetch(`/posts/${postId}/social-comments/${comment.id}/status`, {
        method: 'POST',
        body: JSON.stringify({ status: next }),
      });
      if (!res.ok) {
        showToast(failedMessage, 'warning');
        return;
      }
      onChanged();
    } catch {
      showToast(failedMessage, 'warning');
    } finally {
      setBusy(false);
    }
  }, [fetch, postId, comment.id, currentStatus, onChanged, showToast, t]);

  const toggleLike = useCallback(async () => {
    if (!postId) return;
    const next = !liked;
    // optimistic
    setLiked(next);
    setLikeCount((c) => Math.max(0, c + (next ? 1 : -1)));
    try {
      const res = await fetch(`/posts/${postId}/social-comments/${comment.id}/like`, {
        method: 'POST',
        body: JSON.stringify({ like: next }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null) as { code?: string } | null;
        throw new Error(
          body?.code === 'legacy_linkedin_comment_id'
            ? 'legacy_linkedin_comment_id'
            : 'like_failed'
        );
      }
      const json = await res.json().catch(() => null);
      if (json && typeof json.likeCount === 'number') setLikeCount(json.likeCount);
    } catch (err) {
      // Revert the optimistic update, then surface the failure — providers
      // rethrow reaction errors, so a silent revert leaves users guessing.
      setLiked(!next);
      setLikeCount((c) => Math.max(0, c + (next ? -1 : 1)));
      showToast(
        err instanceof Error && err.message === 'legacy_linkedin_comment_id'
          ? t(
              'like_failed_legacy_linkedin_comment_id',
              "This LinkedIn reply was saved before v1.7.0 and can't be liked on LinkedIn. Like it directly on LinkedIn instead."
            )
          : t('like_failed', "Couldn't update like — please try again"),
        'warning'
      );
    }
  }, [fetch, postId, comment.id, liked, showToast, t]);

  const assign = useCallback(
    async (assigneeId: string | null) => {
      if (!postId) return;
      setBusy(true);
      const failedMessage = t(
        'comment_inbox.assign_failed',
        "Couldn't update the comment assignment — please try again"
      );
      try {
        const res = await fetch(`/posts/${postId}/social-comments/${comment.id}/assign`, {
          method: 'POST',
          body: JSON.stringify({ assigneeId }),
        });
        if (!res.ok) {
          showToast(failedMessage, 'warning');
          return;
        }
        setAssigning(false);
        onChanged();
      } catch {
        showToast(failedMessage, 'warning');
      } finally {
        setBusy(false);
      }
    },
    [fetch, postId, comment.id, onChanged, showToast, t]
  );

  return (
    <div
      ref={highlighted ? scrollIntoViewRef : undefined}
      className={`bg-newBgColorInner rounded-[8px] border p-[16px] flex items-start gap-[12px] transition-colors ${
        highlighted ? 'border-btnPrimary ring-2 ring-btnPrimary/40' : 'border-newTableBorder'
      }`}
    >
      {comment.authorPicture ? (
        // eslint-disable-next-line @next/next/no-img-element -- external comment author avatar
        <img
          src={comment.authorPicture}
          alt={comment.authorName}
          className="w-[36px] h-[36px] rounded-full object-cover shrink-0"
        />
      ) : (
        <div className="w-[36px] h-[36px] rounded-full bg-btnPrimary flex items-center justify-center text-white text-[14px] font-bold shrink-0">
          {comment.authorName?.[0]?.toUpperCase() || '?'}
        </div>
      )}
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-[8px] mb-[4px] flex-wrap">
          <span className="text-[13px] font-semibold text-textColor">{comment.authorName}</span>
          {comment.authorUsername && (
            <span className="text-[11px] text-newTableText">@{comment.authorUsername}</span>
          )}
          {integration && (
            <span className="flex items-center gap-[4px] text-[11px] text-newTableText">
              {/* The social platform's own logo; ProviderIcon only knows AI and
                  media providers, so every channel fell back to cramped initials. */}
              <SafeImage
                src={
                  integration.providerIdentifier === 'youtube'
                    ? '/icons/platforms/youtube.svg'
                    : `/icons/platforms/${integration.providerIdentifier}.png`
                }
                alt=""
                width={16}
                height={16}
                className="rounded-[4px] shrink-0"
              />
              {integration.name}
            </span>
          )}
          <span className="text-[11px] text-newTableText ml-auto flex items-center gap-[6px]">
            {comment.sentiment && (
              <span
                className={`text-[10px] px-[6px] py-px rounded-full border ${SENTIMENT_COLORS[comment.sentiment] || SENTIMENT_COLORS.neutral}`}
              >
                {t(`sentiment_${comment.sentiment}`, comment.sentiment)}
              </span>
            )}
            {comment.priority && (
              <span
                className={`text-[10px] px-[6px] py-px rounded-full border ${PRIORITY_COLORS[comment.priority] || PRIORITY_COLORS.medium}`}
              >
                {t(`priority_${comment.priority}`, comment.priority)}
              </span>
            )}
            <button
              type="button"
              onClick={enableStatusCycle && postId ? cycleStatus : undefined}
              disabled={busy || !enableStatusCycle || !postId}
              className={`inline-block w-[8px] h-[8px] rounded-full ${STATUS_DOT[currentStatus] || STATUS_DOT.needs_reply} ${
                enableStatusCycle && postId ? 'cursor-pointer hover:opacity-80' : ''
              }`}
              title={t(`comment_status_${currentStatus}`, currentStatus.replace(/_/g, ' '))}
            />
            {dayjsForLanguage(
              comment.platformCreatedAt,
              i18next.resolvedLanguage
            ).fromNow()}
          </span>
        </div>

        <p className="text-[13px] text-textColor wrap-break-word whitespace-pre-wrap mb-[8px]">{comment.content}</p>

        {currentStatus === 'handled' && comment.handledAt && (
          <p className="text-[11px] text-newTableText mb-[8px]">
            {t('comment_inbox.handled_by', 'Handled by')}{' '}
            {comment.handledBy?.profile?.name || t('comment_inbox.a_teammate', 'a teammate')}{' '}
            · {dayjsForLanguage(comment.handledAt, i18next.resolvedLanguage).fromNow()}
          </p>
        )}

        {postId && (
          <button
            type="button"
            onClick={openPost}
            className="inline-flex items-center gap-[3px] text-[11px] text-btnPrimaryAccent hover:underline mb-[8px]"
          >
            {t('view_post', 'View Post')}
            <svg
              width="10"
              height="10"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M7 17L17 7" />
              <path d="M7 7h10v10" />
            </svg>
          </button>
        )}

        <div className="flex items-center gap-[14px] flex-wrap">
          {enableLike && comment.canLike === true && postId && (
            <button
              type="button"
              onClick={toggleLike}
              aria-pressed={liked}
              aria-label={liked ? t('unlike', 'Unlike') : t('like', 'Like')}
              className={`flex items-center gap-[3px] text-[11px] ${
                liked ? 'text-red-600 dark:text-red-500' : 'text-newTableText'
              } hover:text-dangerText transition-colors`}
            >
              <HeartIcon filled={liked} />
              {likeCount > 0 && likeCount}
            </button>
          )}
          {enableReply && comment.canReply !== false && postId && !integration?.commentsRefreshNeeded && (
            <button
              type="button"
              onClick={() => setReplying((v) => !v)}
              className="text-[11px] text-newTableText hover:text-textColor transition-colors"
            >
              {t('reply', 'Reply')}
            </button>
          )}
          {teamMembers && postId && (
            <button
              type="button"
              onClick={() => setAssigning((v) => !v)}
              className="text-[11px] text-newTableText hover:text-textColor transition-colors"
            >
              {t('assign', 'Assign')}
            </button>
          )}
          {enableMarkHandled && currentStatus !== 'handled' && (
            <button
              type="button"
              onClick={markHandled}
              disabled={busy}
              className="text-[12px] text-textColor hover:underline disabled:opacity-50"
            >
              {t('comment_inbox.mark_handled', 'Mark handled')}
            </button>
          )}
          <span className="text-[11px] text-newTableText capitalize">
            {t(`comment_status_${currentStatus}`, currentStatus.replace(/_/g, ' '))}
          </span>
        </div>

        {integration?.commentsRefreshNeeded && (
          <p className="mt-[8px] text-[11px] text-priorityMedium">
            {t(
              'comment_inbox.channel_reconnect_required',
              'Reconnect this channel to resume comment sync and replies. Publishing keeps working.'
            )}
          </p>
        )}

        {assigning && teamMembers && (
          <div className="mt-[8px]">
            <select
              value={comment.assigneeId || ''}
              onChange={(e) => assign(e.target.value || null)}
              disabled={busy}
              className="bg-newBgColor border border-newTableBorder rounded-[6px] px-[8px] py-[4px] text-[12px] text-textColor outline-hidden"
            >
              <option value="">{t('unassigned', 'Unassigned')}</option>
              {teamMembers.map((m) => (
                <option key={m.user.id} value={m.user.id}>
                  {m.user.profile?.name || m.user.email}
                </option>
              ))}
            </select>
          </div>
        )}

        {replying && comment.canReply !== false && postId && integration && (
          <CommentComposer
            postId={postId}
            replyToCommentId={comment.id}
            integrationName={integration.name}
            postContent={comment.post?.content || ''}
            parentCommentText={comment.content}
            brandId={brandId ?? comment.post?.brandId}
            enableAiSuggestions={enableAiSuggestions}
            enableSavedReplies={enableSavedReplies}
            onClose={() => setReplying(false)}
            onSubmitted={() => {
              setReplying(false);
              onChanged();
            }}
          />
        )}
      </div>
    </div>
  );
};
