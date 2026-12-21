'use client';

import { FC, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { stripHtmlValidation } from '@postmill-ai/helpers/utils/strip.html.validation';
import useSWR from 'swr';
import dayjs from 'dayjs';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { PaymentRequiredError } from '@postmill-ai/frontend/components/layout/payment-required';
import { shouldRetryReadError } from '@postmill-ai/frontend/components/shared/swr-read-retry';
import { CommentCard, InboxComment } from './comment.card';
import { PageHeader } from '@postmill-ai/frontend/components/ui/page-header';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';
import { OnboardingEmptyState } from '@postmill-ai/frontend/components/ui/onboarding-empty-state';
import { FilterIcon, InboxIcon } from '@postmill-ai/frontend/components/ui/icons';
import { RepliesFilterBar } from './filters/replies.filter.bar';
import { useIntegrationList } from '@postmill-ai/frontend/components/launches/helpers/use.integration.list';
import { Integrations } from '@postmill-ai/frontend/components/launches/calendar.context';
import {
  useTeamMembers,
  TeamMemberItem,
} from '@postmill-ai/frontend/components/settings/roles/hooks/use-roles';
import { useBrands, Brand } from '@postmill-ai/frontend/components/settings/brand/use-brands';
import { groupCommentsByPost } from './comment.grouping';
import { loadCampaignCatalog } from '@postmill-ai/frontend/components/campaigns/hooks/campaign-catalog';
import { ReconnectButton } from '@postmill-ai/frontend/components/analytics/kit/reconnect-button';

interface InboxResponse {
  comments: InboxComment[];
  nextCursor?: string;
  /** False when the org has no active AI provider — hides "Draft with AI". */
  aiSuggestionsEnabled?: boolean;
  nextCursorId?: string;
}

// Inbox-local filter shape. Channels/campaigns are multi-select (arrays) — sent to the
// server as comma-joined `integrationId` / `campaignId` (see buildParams). Distinct from the
// campaign section's shared `InboxFilters` (single integrationId), which is left untouched.
interface ReplyFilters {
  status?: string;
  assigneeId?: string;
  integrationIds: string[];
  campaignIds: string[];
  brandIds: string[];
  unreadOnly: boolean;
  sentiment?: 'positive' | 'neutral' | 'negative';
  priority?: 'high' | 'medium' | 'low';
  sortBy?: 'priority';
}

/**
 * Seed the filters from the URL so a link can land on a filtered inbox — and so
 * a filtered inbox can be linked to at all. `/replies?comment=<id>` (from the
 * dashboard inbox card) rides along: the comment is highlighted below.
 */
const filtersFromParams = (params: URLSearchParams): ReplyFilters => {
  const list = (key: string) =>
    (params.get(key) || '').split(',').map((v) => v.trim()).filter(Boolean);
  return {
    status: params.get('status') || undefined,
    assigneeId: params.get('assigneeId') || undefined,
    integrationIds: list('integrationId'),
    campaignIds: list('campaignId'),
    brandIds: list('brandId'),
    unreadOnly: params.get('unreadOnly') === 'true',
    sentiment: (params.get('sentiment') as ReplyFilters['sentiment']) || undefined,
    priority: (params.get('priority') as ReplyFilters['priority']) || undefined,
  };
};

export const CommentInbox: FC = () => {
  const t = useT();
  const fetch = useFetch();
  const toaster = useToaster();
  const permissions = usePermissions();
  const canCreate = !permissions.isResolved || permissions.hasPermission('comments', 'create');
  const canUpdate = !permissions.isResolved || permissions.hasPermission('comments', 'update');
  const canSync = canUpdate;
  const searchParams = useSearchParams();
  const highlightCommentId = searchParams.get('comment');
  // Initial state only — after mount the filter bar owns the filters, so
  // changing them doesn't fight the URL.
  const [filters, setFilters] = useState<ReplyFilters>(() =>
    filtersFromParams(new URLSearchParams(searchParams.toString()))
  );
  const [prioritySort, setPrioritySort] = useState(false);
  const [search, setSearch] = useState('');
  const [statusCode, setStatusCode] = useState<number | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [lastSynced, setLastSynced] = useState<string | null>(null);
  // Page 1 comes from SWR; "Load more" appends further cursor pages here so the list
  // accumulates instead of swapping (the cursor never enters the SWR key).
  const [extraPages, setExtraPages] = useState<InboxResponse[]>([]);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreFailed, setLoadMoreFailed] = useState(false);
  const filterGeneration = useRef(0);

  const updateFilters = useCallback((patch: Partial<ReplyFilters>) => {
    filterGeneration.current += 1;
    setExtraPages([]);
    setLoadMoreFailed(false);
    setFilters((prev) => ({ ...prev, ...patch }));
  }, []);

  const hasActiveFilters = Boolean(
    filters.status ||
      filters.assigneeId ||
      filters.integrationIds.length ||
      filters.campaignIds.length ||
      filters.brandIds.length ||
      filters.unreadOnly ||
      filters.sentiment ||
      filters.priority ||
      search.trim()
  );

  const clearFilters = useCallback(() => {
    setSearch('');
    filterGeneration.current += 1;
    setExtraPages([]);
    setLoadMoreFailed(false);
    setFilters((prev) => ({
      integrationIds: [],
      campaignIds: [],
      brandIds: [],
      unreadOnly: false,
      sortBy: prev.sortBy,
    }));
  }, []);

  // Query string for the current filters, plus an optional pagination cursor.
  const buildParams = useCallback(
    (cursor?: string, cursorId?: string) => {
      const params = new URLSearchParams();
      if (filters.status) params.set('status', filters.status);
      if (filters.unreadOnly) params.set('unreadOnly', 'true');
      if (filters.assigneeId) params.set('assigneeId', filters.assigneeId);
      if (filters.integrationIds.length) params.set('integrationId', filters.integrationIds.join(','));
      if (filters.campaignIds.length) params.set('campaignId', filters.campaignIds.join(','));
      if (filters.brandIds.length) params.set('brandId', filters.brandIds.join(','));
      if (filters.sentiment) params.set('sentiment', filters.sentiment);
      if (filters.priority) params.set('priority', filters.priority);
      if (filters.sortBy) params.set('sortBy', filters.sortBy);
      if (cursor) params.set('cursor', cursor);
      if (cursorId) params.set('cursorId', cursorId);
      return params.toString();
    },
    [filters]
  );

  const { data, isLoading, error, mutate } = useSWR<InboxResponse>(
    `/posts/inbox?${buildParams()}`,
    async (key: string) => {
      const res = await fetch(key);
      setStatusCode(res.status);
      if (!res.ok) {
        // The 402 already opened the payment dialog (LayoutContext.afterRequest);
        // marking it keeps SWR from retrying into the same prompt.
        if (res.status === 402) {
          throw new PaymentRequiredError('UPGRADE_REQUIRED');
        }
        // Tag the status so SWR skips retrying final 4xx refusals (e.g. 403)
        // while 5xx and network failures stay retryable.
        throw Object.assign(new Error('Failed to fetch inbox'), {
          status: res.status,
        });
      }
      return res.json();
    },
    { revalidateOnFocus: false, shouldRetryOnError: shouldRetryReadError }
  );

  // A fresh page-1 payload (filters changed / revalidation) resets accumulated pages.
  useEffect(() => {
    setExtraPages([]);
    setLoadMoreFailed(false);
  }, [data]);

  // Keep the sortBy filter in sync with the priority-sort toggle.
  useEffect(() => {
    updateFilters({ sortBy: prioritySort ? 'priority' : undefined });
  }, [prioritySort, updateFilters]);

  // --- Filter option sources -------------------------------------------------
  const { data: integrationsData } = useIntegrationList();
  const integrations = useMemo(
    () => (integrationsData || []) as Integrations[],
    [integrationsData]
  );
  const channelsPausedForComments = useMemo(
    () => integrations.filter((integration) => integration.commentsRefreshNeeded),
    [integrations]
  );
  const { data: campaignData } = useSWR(
    '/campaigns',
    () =>
      // A failed campaign list must not take down the inbox: the filter bar
      // simply shows no campaign options. Never decode an error body as a list.
      loadCampaignCatalog(fetch, (response) => {
        // The 402 already opened the payment dialog; tag it so SWR does not
        // retry into the same prompt (and skip other final 4xx refusals too).
        if (response.status === 402) {
          throw new PaymentRequiredError('UPGRADE_REQUIRED');
        }
        throw Object.assign(new Error('Failed to load campaigns'), {
          status: response.status,
        });
      }),
    { shouldRetryOnError: shouldRetryReadError }
  );
  const campaigns = useMemo(() => {
    // Shared SWR key: a malformed non-array payload must not crash on `.map`.
    const list = Array.isArray(campaignData) ? campaignData : [];
    return list.map((c) => ({ id: c.id, name: c.name }));
  }, [campaignData]);
  const { data: teamData } = useTeamMembers();
  const teamMembers = useMemo(() => (teamData || []) as TeamMemberItem[], [teamData]);
  const { data: brandData } = useBrands();
  const brands = useMemo(() => (brandData || []) as Brand[], [brandData]);

  // --- Pagination ------------------------------------------------------------
  const comments = useMemo(
    () => [...(data?.comments || []), ...extraPages.flatMap((p) => p.comments)],
    [data, extraPages]
  );

  // Quick search — client-side .filter() over the loaded replies (content +
  // author), same pattern as the /posts header search. Server pagination is
  // unaffected; the filter narrows what's been loaded.
  const visibleComments = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return comments;
    return comments.filter(
      (c) =>
        (c.content || '').toLowerCase().includes(q) ||
        (c.authorName || '').toLowerCase().includes(q) ||
        (c.authorUsername || '').toLowerCase().includes(q)
    );
  }, [comments, search]);

  // Group the loaded replies under their post, newest activity first by default.
  // Active priority sorting retains the API's priority/date ordering. Grouping
  // happens after pagination accumulation, so a group grows instead of forking.
  const groups = useMemo(
    () =>
      groupCommentsByPost(
        visibleComments,
        filters.sortBy === 'priority' && filters.status !== 'handled'
      ),
    [visibleComments, filters.sortBy, filters.status]
  );

  const moreCursor = extraPages.length
    ? extraPages[extraPages.length - 1].nextCursor
    : data?.nextCursor;
  const moreCursorId = extraPages.length
    ? extraPages[extraPages.length - 1].nextCursorId
    : data?.nextCursorId;

  const loadMore = useCallback(async () => {
    if (!moreCursor || loadingMore) return;
    const generation = filterGeneration.current;
    setLoadMoreFailed(false);
    setLoadingMore(true);
    try {
      const res = await fetch(`/posts/inbox?${buildParams(moreCursor, moreCursorId)}`);
      if (generation !== filterGeneration.current) return;
      if (!res.ok) {
        // Never decode the error body as a page; keep the cursor so the user
        // can retry the same request explicitly.
        setLoadMoreFailed(true);
        return;
      }
      const page: InboxResponse = await res.json();
      if (generation !== filterGeneration.current) return;
      setExtraPages((prev) => [...prev, { comments: page.comments || [], nextCursor: page.nextCursor, nextCursorId: page.nextCursorId }]);
    } catch {
      if (generation === filterGeneration.current) {
        setLoadMoreFailed(true);
      }
    } finally {
      setLoadingMore(false);
    }
  }, [moreCursor, moreCursorId, loadingMore, buildParams, fetch]);

  const handleSyncNow = useCallback(async () => {
    if (!canSync) return;
    setSyncing(true);
    try {
      const res = await fetch('/posts/inbox/sync', { method: 'POST' });
      if (!res.ok) {
        toaster.show(t('comment_inbox.sync_failed', 'Failed to sync comments'), 'warning');
        return;
      }
      const data = await res.json();
      setLastSynced(data.timestamp);
      mutate();
    } catch {
      toaster.show(t('comment_inbox.sync_failed', 'Failed to sync comments'), 'warning');
    } finally {
      setSyncing(false);
    }
  }, [fetch, mutate, canSync, toaster, t]);

  const syncAction = (
    <div className="flex items-center gap-[8px] shrink-0">
      {lastSynced && (
        <span className="text-[11px] text-newTableText">
          {t('comment_inbox.last_synced', 'Last synced')}: {dayjs(lastSynced).format('HH:mm')}
        </span>
      )}
      {canSync && (
        <button
          onClick={handleSyncNow}
          disabled={syncing}
          className="h-[36px] px-[14px] bg-btnPrimary text-white text-[13px] font-medium rounded-[8px] transition-colors hover:bg-btnPrimary/90 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {syncing
            ? t('comment_inbox.syncing', 'Syncing...')
            : t('comment_inbox.sync_now', 'Sync now')}
        </button>
      )}
    </div>
  );

  const filterBar = (
    <div className="flex items-center gap-[10px]">
      {/* Quick search — client-side .filter() over the loaded replies (same
          pattern as the /posts header search). Hidden on small screens. */}
      <div className="relative hidden sm:block shrink-0">
        <svg
          xmlns="http://www.w3.org/2000/svg"
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={2}
          className="absolute inset-s-[10px] top-1/2 -translate-y-1/2 pointer-events-none text-newTableText"
          aria-hidden="true"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M21 21l-4.35-4.35M11 19a8 8 0 100-16 8 8 0 000 16z"
          />
        </svg>
        <input
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={t('comment_inbox.search', 'Search the inbox…')}
          aria-label={t('comment_inbox.search', 'Search the inbox…')}
          className="w-[190px] h-[42px] ps-[32px] pe-[26px] rounded-[8px] bg-newBgColorInner border border-newTableBorder text-[14px] text-textColor outline-hidden focus:border-btnPrimary placeholder:text-newTableText"
        />
        {!!search && (
          <button
            type="button"
            aria-label={t('clear_search', 'Clear search')}
            onClick={() => setSearch('')}
            className="absolute inset-e-[7px] top-1/2 -translate-y-1/2 w-[18px] h-[18px] flex items-center justify-center rounded-full text-newTableText hover:bg-boxFocused hover:text-textColor transition-all"
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="9"
              height="9"
              viewBox="0 0 14 14"
              fill="none"
              aria-hidden="true"
            >
              <path
                d="M1 1L13 13M13 1L1 13"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
              />
            </svg>
          </button>
        )}
      </div>
      <div className="flex-1 min-w-0">
        <RepliesFilterBar
          status={filters.status}
          onStatusChange={(status) => updateFilters({ status })}
          integrations={integrations}
          selectedChannels={filters.integrationIds}
          onChannelsChange={(ids) => updateFilters({ integrationIds: ids })}
          campaigns={campaigns}
          selectedCampaigns={filters.campaignIds}
          onCampaignsChange={(ids) => updateFilters({ campaignIds: ids })}
          brands={brands.map((b) => ({ id: b.id, name: b.name }))}
          selectedBrands={filters.brandIds}
          onBrandsChange={(ids) => updateFilters({ brandIds: ids })}
          teamMembers={teamMembers}
          assigneeId={filters.assigneeId}
          onAssigneeChange={(assigneeId) => updateFilters({ assigneeId })}
          unreadOnly={filters.unreadOnly}
          onUnreadChange={(unreadOnly) => updateFilters({ unreadOnly })}
          sentiment={filters.sentiment}
          onSentimentChange={(sentiment) =>
            updateFilters({ sentiment: sentiment as ReplyFilters['sentiment'] })
          }
          priority={filters.priority}
          onPriorityChange={(priority) =>
            updateFilters({ priority: priority as ReplyFilters['priority'] })
          }
          actions={
            <label className="flex items-center gap-[8px] text-[13px] text-newTableText cursor-pointer select-none shrink-0">
              <input
                type="checkbox"
                className="sr-only peer"
                checked={prioritySort}
                onChange={(e) => setPrioritySort(e.target.checked)}
              />
              <div className="relative w-[36px] h-[20px] shrink-0 bg-newTableBorder rounded-full peer-checked:bg-btnPrimary after:content-[''] after:absolute after:top-[2px] after:inset-s-[2px] after:bg-white after:rounded-full after:h-[16px] after:w-[16px] after:transition-all peer-checked:after:translate-x-full peer-focus-visible:ring-2 peer-focus-visible:ring-btnPrimary peer-focus-visible:ring-offset-2 peer-focus-visible:ring-offset-newBgColorInner" />
              {t('comment_inbox.sort_priority_first', 'High priority first')}
            </label>
          }
        />
      </div>
    </div>
  );

  if (error && statusCode === 402) {
    return (
      <div className="flex flex-col items-center justify-center py-[48px] text-center">
        <div className="w-[48px] h-[48px] mb-[16px] rounded-full bg-(--negative,#f97066)/10 flex items-center justify-center">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="text-(--negative,#f97066)">
            <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
            <path d="M7 11V7a5 5 0 0 1 10 0v4" />
          </svg>
        </div>
        <p className="text-textColor text-[14px] font-medium mb-[8px]">
          {t('comment_inbox.upgrade_required', 'The inbox is a Pro, Team, and Agency feature')}
        </p>
        <p className="text-newTableText text-[12px] mb-[16px] max-w-[360px]">
          {t('comment_inbox.upgrade_description', 'Upgrade your plan to manage and reply to comments across all your social channels in one place.')}
        </p>
        <a
          href="/billing"
          className="px-[20px] py-[8px] bg-btnPrimary text-white text-[13px] font-medium rounded-[8px] transition-colors hover:opacity-80"
        >
          {t('comment_inbox.upgrade_cta', 'Upgrade Plan')}
        </a>
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex flex-col items-center justify-center py-[48px] text-center">
        <div className="w-[48px] h-[48px] mb-[16px] rounded-full bg-(--negative,#f97066)/10 flex items-center justify-center">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="text-(--negative,#f97066)">
            <circle cx="12" cy="12" r="10" />
            <path d="M12 8v4m0 4h.01" />
          </svg>
        </div>
        <p className="text-newTableText text-[14px] mb-[12px]">
          {t('comment_inbox.failed_to_load', 'Failed to load inbox')}
        </p>
        <p className="text-[12px] text-newTableText/60">{error.message}</p>
      </div>
    );
  }

  if (isLoading) {
    return (
      <div className="flex flex-col gap-[16px] min-w-0">
        {filterBar}
        <div className="space-y-[8px] animate-pulse">
          {[1, 2, 3].map((i) => (
            <div key={i} className="bg-newBgColorInner rounded-[8px] border border-newTableBorder p-[16px] flex items-start gap-[12px]">
              <div className="w-[36px] h-[36px] rounded-full bg-newTableHeader shrink-0" />
              <div className="flex-1 space-y-[8px]">
                <div className="h-[14px] w-[180px] bg-newTableHeader rounded-[4px]" />
                <div className="h-[12px] w-full bg-newTableHeader rounded-[4px]" />
                <div className="h-[12px] w-3/4 bg-newTableHeader rounded-[4px]" />
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-[16px] min-w-0">
      {/* The app header already names the page "Inbox". */}
      <PageHeader
        description={t(
          'inbox_description',
          'Comments and replies on your posts from every channel, in one place.'
        )}
        action={syncAction}
      />

      {channelsPausedForComments.length > 0 && (
        <div className="flex flex-wrap items-center gap-[12px] rounded-[8px] border border-priorityMedium/40 bg-priorityMedium/10 px-[14px] py-[12px]">
          <div className="min-w-[220px] flex-1">
            <p className="text-[13px] font-medium text-textColor">
              {t(
                'comment_inbox.reconnect_required_title',
                'Comment sync and replies are paused for {{channels}}',
                {
                  channels: channelsPausedForComments
                    .map((integration) => integration.name)
                    .join(', '),
                }
              )}
            </p>
            <p className="mt-[2px] text-[12px] text-newTableText">
              {t(
                'comment_inbox.reconnect_required_description',
                'Reconnect to grant the permissions comment sync needs. Scheduled publishing keeps working meanwhile.'
              )}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-[8px]">
            {channelsPausedForComments.map((integration) => (
              <ReconnectButton
                key={integration.id}
                integrationId={integration.id}
                identifier={integration.identifier}
                providerConfigId={integration.providerConfigId}
                customFields={integration.customFields}
              />
            ))}
          </div>
        </div>
      )}

      {filterBar}

      {visibleComments.length === 0 &&
        (hasActiveFilters ? (
          <OnboardingEmptyState
            icon={<FilterIcon />}
            title={t('comment_inbox.no_filtered_results', 'Nothing matches these filters')}
            description={t(
              'empty_state_clear_filters_description',
              'Clear the filters to see your content again.'
            )}
            topic="inbox"
            filtered
            onClearFilters={clearFilters}
            clearFiltersLabel={t('comment_inbox.clear_filters', 'Clear filters')}
          />
        ) : (
          <OnboardingEmptyState
            icon={<InboxIcon />}
            title={t('comment_inbox.no_comments', 'No comments yet.')}
            description={t(
              'comment_inbox.no_comments_description',
              'Comments on your published posts will show up here.'
            )}
            topic="inbox"
            isInboxPage
          />
        ))}

      <div className="flex flex-col gap-[14px]">
        {groups.map((group) => (
          <section key={group.key} className="flex flex-col gap-[8px]">
            {group.post && (
              <div className="flex items-start gap-[10px] rounded-[8px] border border-newTableBorder bg-newBgColor px-[12px] py-[10px]">
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-[8px] flex-wrap text-[11px] text-newTableText">
                    <span className="font-medium text-textColor">
                      {t('comment_inbox.on_this_post', 'On this post')}
                    </span>
                    {group.post.integration?.name && (
                      <span>{group.post.integration.name}</span>
                    )}
                    {group.post.brand?.name && (
                      <span className="px-[6px] py-px rounded-full border border-newTableBorder">
                        {group.post.brand.name}
                      </span>
                    )}
                  </div>
                  <p className="mt-[2px] text-[13px] text-textColor line-clamp-2">
                    {/* Post content is stored as HTML; show it as text. */}
                    {(group.post.content &&
                      stripHtmlValidation('none', group.post.content, false, true, false)) ||
                      t('comment_inbox.untitled_post', 'Untitled post')}
                  </p>
                </div>
                <span className="shrink-0 text-[11px] text-newTableText">
                  {group.comments.length}{' '}
                  {group.comments.length === 1
                    ? t('comment_inbox.reply_one', 'reply')
                    : t('comment_inbox.reply_many', 'replies')}
                </span>
              </div>
            )}
            {group.comments.map((comment) => (
              <CommentCard
                key={comment.id}
                comment={comment}
                onChanged={mutate}
                enableReply={canCreate}
                enableLike={canUpdate}
                enableStatusCycle={canUpdate}
                enableMarkHandled={canUpdate}
                teamMembers={canUpdate ? teamMembers : undefined}
                highlighted={comment.id === highlightCommentId}
                enableAiSuggestions={data?.aiSuggestionsEnabled !== false}
                enableSavedReplies
                brandId={group.post?.brandId}
              />
            ))}
          </section>
        ))}
      </div>

      {moreCursor && (
        <div className="flex flex-col items-center gap-[8px]">
          {loadMoreFailed && (
            <p role="alert" className="text-[13px] text-dangerText">
              {t('comment_inbox.load_more_failed', "Couldn't load more comments")}
            </p>
          )}
          <button
            onClick={loadMore}
            disabled={loadingMore}
            className="self-center px-[20px] py-[8px] bg-btnPrimary text-white text-[13px] font-medium rounded-[8px] transition-colors hover:bg-btnPrimary/90 disabled:opacity-50"
          >
            {loadingMore
              ? t('loading', 'Loading')
              : loadMoreFailed
                ? t('try_again', 'Try again')
                : t('comment_inbox.load_more', 'Load more')}
          </button>
        </div>
      )}
    </div>
  );
};
