'use client';
import { providerErrorFromBody, providerErrorToastText } from '@postmill-ai/frontend/components/ai/provider-error';

import React, { FC, useCallback, useRef, useState } from 'react';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { SavedRepliesMenu } from '@postmill-ai/frontend/components/comments/saved-replies';
import type { RecoverableChannel } from '@postmill-ai/frontend/components/launches/helpers/use.post.recovery';

interface CommentComposerProps {
  postId: string;
  replyToCommentId?: string;
  onClose: () => void;
  integrationName: string;
  onSubmitted: () => void;
  postContent?: string;
  parentCommentText?: string;
  /**
   * Channel the reply is sent as. Enables the reconnect prompt when the
   * backend rejects the reply because the channel needs reauthorizing.
   */
  channel?: RecoverableChannel | null;
  /** Starts the existing reconnect flow, preserving the named config. */
  onReconnect?: (channel: RecoverableChannel) => void | Promise<void>;
  /** True while the reconnect flow for `channel` is in progress. */
  reconnecting?: boolean;
  /** Brand voice for AI drafts; omitted falls back to the org default brand. */
  brandId?: string | null;
  /**
   * The inbox hides AI drafting when the org has no active AI provider.
   * Defaults on so the post-detail composer keeps its existing behaviour.
   */
  enableAiSuggestions?: boolean;
  /**
   * Saved replies are an Inbox affordance; the post-detail thread keeps its
   * existing composer. Defaults off so only the Inbox opts in.
   */
  enableSavedReplies?: boolean;
}

// Nest's ThrottlerGuard body, with or without the exception class prefix. It is
// framework internals: interpolating it into the AI rate-limit copy would show
// the user untranslated exception text instead of the shared notice.
const THROTTLER_REASON = /^(?:ThrottlerException:\s*)?Too Many Requests$/i;

// `crypto.randomUUID` only exists in a secure context (https or localhost); fall
// back so reply submission never crashes on a plain-http dev origin. An
// idempotency key needs uniqueness, not cryptographic strength.
function makeIdempotencyKey(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch {
    /* fall through to the non-crypto fallback */
  }
  return `idem-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * Read a reply failure body once and surface its message. Nest wraps thrown
 * errors as `{ statusCode, message }` and the missing-scopes filter as
 * `{ msg, code }`; showing either as raw JSON puts braces and quotes in the UI.
 * The authorization code is returned so the caller can offer a reconnect.
 */
export const parseReplyErrorBody = (
  text: string
): { message?: string; code?: string } => {
  const trimmed = text.trim();
  if (!trimmed || /<\/?[a-z][\s\S]*>/i.test(trimmed)) {
    return {};
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object') {
      return {};
    }
    const rawMessage = parsed.message ?? parsed.msg ?? parsed.error;
    const message = Array.isArray(rawMessage)
      ? rawMessage.join(', ')
      : rawMessage;
    return {
      ...(typeof message === 'string' && message.trim() ? { message } : {}),
      ...(typeof parsed.code === 'string' && parsed.code
        ? { code: parsed.code }
        : {}),
    };
  } catch {
    // Plain-text body — the caller shows it as-is.
    return {};
  }
};

const humanizeAiError = (
  t: ReturnType<typeof useT>,
  status: number,
  body: any
): React.ReactNode => {
  // 502 + envelope: the org's AI provider failed — attribute it to them.
  const providerError = providerErrorFromBody(body);
  if (providerError) {
    return providerErrorToastText(t, providerError);
  }
  if (body?.error === 'BudgetExceeded') {
    return t(
      'ai_budget_exceeded',
      'AI budget exceeded — contact your admin to increase limits.'
    );
  }
  if (status === 429) {
    const message = body?.message || body?.error;
    if (typeof message === 'string' && THROTTLER_REASON.test(message.trim())) {
      return t(
        'rate_limited',
        'Too many requests. Please slow down and try again in a moment.'
      );
    }
    return t('ai_rate_limited', 'Rate limited: {{message}}', {
      message:
        message ||
        t('please_try_again_later', 'please try again later.'),
    });
  }
  if (status === 403) {
    const policy = body?.policy;
    return policy
      ? t('ai_blocked_by_guardrail_policy', 'AI blocked by guardrail policy: {{policy}}', {
          policy,
        })
      : t(
          'ai_blocked_by_content_guardrail',
          'AI request blocked by content guardrail.'
        );
  }
  if (
    status === 422 ||
    status === 409 ||
    body?.error === 'CapabilityNotAvailable'
  ) {
    // 422 also carries "configure AI"; prefer the server's own explanation.
    const message = typeof body?.message === 'string' ? body.message.trim() : '';
    return (
      message ||
      t(
        'ai_comment_drafting_unavailable',
        'AI comment drafting is not available on this provider.'
      )
    );
  }
  if (status === 402) {
    return (
      <>
        {t(
          'feature_not_available_on_plan',
          'This feature is not available on your plan — upgrade to unlock it.'
        )}{' '}
        <a href="/billing" className="underline hover:text-textColor">
          {t('upgrade_now', 'Upgrade now')}
        </a>
      </>
    );
  }
  return t('ai_draft_failed', 'AI draft failed. Please try again.');
};

export const CommentComposer: FC<CommentComposerProps> = ({
  postId,
  replyToCommentId,
  onClose,
  integrationName,
  onSubmitted,
  postContent,
  parentCommentText,
  channel,
  onReconnect,
  reconnecting = false,
  brandId,
  enableAiSuggestions = true,
  enableSavedReplies = false,
}) => {
  const t = useT();
  const fetch = useFetch();
  const [message, setMessage] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<React.ReactNode>('');
  const [errorCode, setErrorCode] = useState<string | null>(null);
  // Keep one idempotency key while retrying the same message so a retry after a
  // partial/failed response cannot duplicate a comment already created on the
  // platform. Editing the message or succeeding starts a fresh attempt.
  const idempotencyKeyRef = useRef('');
  const submittedMessageRef = useRef<string | null>(null);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiDrafted, setAiDrafted] = useState(false);
  // Summarize prompts the model with the selected comment only. With no
  // context it would invent a summary and put it one click away from being
  // posted, so the action stays unavailable until the comment text is known.
  const canSummarize = Boolean(parentCommentText?.trim());

  const handleSend = async () => {
    const trimmedMessage = message.trim();
    if (!trimmedMessage || sending) return;
    if (submittedMessageRef.current !== trimmedMessage) {
      submittedMessageRef.current = trimmedMessage;
      idempotencyKeyRef.current = makeIdempotencyKey();
    }
    setSending(true);
    setError('');
    setErrorCode(null);
    try {
      const url = replyToCommentId
        ? `/posts/${postId}/social-comments/${replyToCommentId}/reply`
        : `/posts/${postId}/social-comments`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'X-Idempotency-Key': idempotencyKeyRef.current },
        body: JSON.stringify({ message: trimmedMessage }),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        const body = parseReplyErrorBody(text);
        if (body.code === 'CHANNEL_AUTHORIZATION_REJECTED') {
          setErrorCode(body.code);
          setError(
            t(
              'comment_reply_channel_reconnect_required',
              'This channel needs to be reconnected before you can reply. Reconnect to resume replies.'
            )
          );
          return;
        }
        const looksLikeHtml = /<\/?[a-z][\s\S]*>/i.test(text);
        throw new Error(body.message || (looksLikeHtml ? '' : text.trim()));
      }
      setMessage('');
      submittedMessageRef.current = null;
      onSubmitted();
    } catch (err: any) {
      setError(err.message || t('failed_to_send', 'Failed to send reply'));
    } finally {
      setSending(false);
    }
  };

  const handleAiDraft = useCallback(async () => {
    setAiLoading(true);
    setError('');
    try {
      const res = await fetch('/ai/comment-reply', {
        method: 'POST',
        body: JSON.stringify({
          commentId: replyToCommentId || '',
          postContent: postContent || '',
          ...(parentCommentText ? { commentContent: parentCommentText } : {}),
          ...(brandId ? { brandId } : {}),
        }),
      });
      if (!res.ok) {
        let body: any = null;
        try {
          body = await res.json();
        } catch {}
        throw { status: res.status, body };
      }
      const data = await res.json();
      setMessage(data.suggestion || '');
      setAiDrafted(true);
    } catch (err: any) {
      if (err.status) {
        setError(humanizeAiError(t, err.status, err.body));
      } else {
        setError(t('ai_draft_failed', 'AI draft failed. Please try again.'));
      }
    } finally {
      setAiLoading(false);
    }
  }, [fetch, replyToCommentId, postContent, parentCommentText, brandId, t]);

  return (
    <div className="flex flex-col gap-[6px] mt-[8px]">
      <div className="text-[11px] text-newTableText">
        {t('replying_as', 'Replying as')} {integrationName}
      </div>
      {aiDrafted && (
        <div className="text-[11px] text-btnPrimaryAccent">
          {t('ai_draft_label', 'AI draft — edit before sending')}
        </div>
      )}
      <textarea
        value={message}
        onChange={(e) => setMessage(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            handleSend();
          }
        }}
        aria-label={t('reply_input', 'Reply')}
        placeholder={t('write_a_reply', 'Write a reply...')}
        rows={2}
        className="bg-newBgColor border border-newTableBorder rounded-[6px] px-[10px] py-[6px] text-[13px] text-textColor outline-hidden resize-none"
      />
      {error && (
        <div className="flex flex-col gap-[4px]" role="alert">
          <div className="text-[12px] text-dangerText">{error}</div>
          {errorCode === 'CHANNEL_AUTHORIZATION_REJECTED' &&
            channel &&
            onReconnect && (
              <div>
                <button
                  type="button"
                  onClick={() => onReconnect(channel)}
                  disabled={reconnecting || sending}
                  className="text-[12px] font-[500] text-btnPrimaryAccent hover:underline disabled:opacity-50"
                >
                  {t('reconnect', 'Reconnect')}
                </button>
              </div>
            )}
        </div>
      )}
      <div className="flex flex-col gap-[6px]">
        <div className="flex flex-wrap items-center gap-[8px]">
          {enableAiSuggestions && (
            <button
              type="button"
              onClick={handleAiDraft}
              disabled={aiLoading || sending}
              className="text-[12px] text-btnPrimaryAccent hover:underline disabled:opacity-50"
            >
              {aiLoading
                ? t('ai_drafting', '✨ Drafting...')
                : t('ai_draft', '✨ Draft with AI')}
            </button>
          )}
          {enableSavedReplies && (
            <SavedRepliesMenu
              brandId={brandId}
              onInsert={(content) => setMessage(content)}
            />
          )}
          {enableAiSuggestions && (
          <button
            type="button"
            onClick={async () => {
              if (!canSummarize) return;
              setAiLoading(true);
              setError('');
              try {
                const res = await fetch('/ai/comment-reply', {
                  method: 'POST',
                  body: JSON.stringify({
                    commentId: replyToCommentId || '',
                    postContent: parentCommentText || '',
                    action: 'summary',
                  }),
                });
                if (!res.ok) throw { status: res.status, body: await res.json().catch(() => null) };
                const data = await res.json();
                if (!data?.summary) throw new Error('summary_missing');
                setMessage(data.summary);
              } catch (err: any) {
                if (err.status) {
                  setError(humanizeAiError(t, err.status, err.body));
                } else {
                  setError(t('summarize_failed', 'Summarize failed. Please try again.'));
                }
              } finally {
                setAiLoading(false);
              }
            }}
            disabled={aiLoading || sending || !canSummarize}
            className="text-[12px] text-btnPrimaryAccent hover:underline disabled:opacity-50"
          >
            {aiLoading
              ? t('summarizing', '📋 Summarizing...')
              : t('summarize', '📋 Summarize')}
          </button>
          )}
        </div>
        <div className="flex gap-[6px] justify-between items-center">
          <div />
          <div className="flex gap-[6px]">
            <button
              type="button"
              onClick={onClose}
              disabled={sending}
              className="text-[12px] text-newTableText hover:text-textColor px-[10px] py-[4px] disabled:opacity-50"
            >
              {t('cancel', 'Cancel')}
            </button>
            <button
              type="button"
              onClick={handleSend}
              disabled={!message.trim() || sending}
              className="bg-btnPrimary text-white text-[12px] rounded-[6px] px-[14px] py-[4px] disabled:opacity-50"
            >
              {sending
                ? t('sending', 'Sending...')
                : t('send', 'Send')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
