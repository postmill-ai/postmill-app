'use client';

import { FC, useCallback, useMemo, useState } from 'react';
import dayjs from 'dayjs';
import localizedFormat from 'dayjs/plugin/localizedFormat';
import { Post, CANONICAL_METRICS } from '../utils';
import { usePostDetail } from '../hooks/usePostDetail';
import { PostDetailBody } from '../post-analytics.drawer';
import { Drawer } from '../kit/drawer';
import { ChannelIdentity } from '@postmill-ai/frontend/components/shared/channel-identity';
import { DataTable, StatusPill } from '@postmill-ai/frontend/components/ui/data-table';
import type { Column } from '@postmill-ai/frontend/components/ui/data-table';
import { TabSkeleton } from '../kit/states';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { OnboardingEmptyState } from '@postmill-ai/frontend/components/ui/onboarding-empty-state';
import { ChartIcon, FilterIcon } from '@postmill-ai/frontend/components/ui/icons';
import i18next from 'i18next';
import { zonedDayjsForLanguage } from '@postmill-ai/frontend/components/dashboard/dayjs-locale';
import { Button } from '@postmill-ai/react/form/button';

dayjs.extend(localizedFormat);

interface PostsTabProps {
  posts?: Post[];
  total: number;
  loading: boolean;
  error?: Error;
  page: number;
  limit: number;
  sort: string;
  dir: 'asc' | 'desc';
  overviewHasActivity?: boolean;
  onPageChange: (page: number) => void;
  onSortChange: (sort: string, dir: 'asc' | 'desc') => void;
  filtered?: boolean;
  onClearFilters?: () => void;
}

export const PostsTab: FC<PostsTabProps> = ({
  posts,
  total,
  loading,
  error,
  page,
  limit,
  sort,
  dir,
  overviewHasActivity,
  onPageChange,
  onSortChange,
  filtered,
  onClearFilters,
}) => {
  const t = useT();
  const [selectedPostId, setSelectedPostId] = useState<string | null>(null);
  const [showMetrics, setShowMetrics] = useState(false);
  const [selectedColumns, setSelectedColumns] = useState<string[]>([
    'impressions',
    'engagement',
    'likes',
    'comments',
    'shares',
  ]);
  const {
    data: postDetail,
    isLoading: postDetailLoading,
    error: postDetailError,
  } = usePostDetail(selectedPostId || '');

  const totalPages = Math.max(1, Math.ceil(total / limit));
  // The API returns `posts: []` with a positive `total` when the requested
  // page is past the end. Keep that distinct from a genuinely empty period so
  // the table can offer a way back instead of a dead-end empty state.
  const outOfRange =
    !loading && !error && !!posts && posts.length === 0 && total > 0 && page > totalPages;

  const handleSort = useCallback(
    (key: string) => {
      if (sort === key) {
        onSortChange(key, dir === 'asc' ? 'desc' : 'asc');
      } else {
        onSortChange(key, 'desc');
      }
    },
    [sort, dir, onSortChange]
  );

  const metricHeaders = selectedColumns.map((key) => {
    const found = CANONICAL_METRICS.find((m) => m.key === key);
    return { key, label: found?.label || key };
  });

  const METRICS_LIST = CANONICAL_METRICS;

  const columns: Column<Post>[] = useMemo(() => {
    const base: Column<Post>[] = [
      {
        key: 'content',
        header: t('content', 'Content'),
        render: (post: Post) => {
          const label =
            post.content?.trim() || t('post_detail', 'Post Detail');
          return (
            <button
              type="button"
              onClick={(event) => {
                // The row also opens the drawer for pointer users; keep this
                // action independent so keyboard activation runs it exactly once.
                event.stopPropagation();
                setSelectedPostId(post.postId);
              }}
              aria-label={`${t('view_post', 'View Post')}: ${label}`}
              className="max-w-[240px] truncate block text-left cursor-pointer rounded-[2px] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent/60"
            >
              {post.content}
            </button>
          );
        },
      },
      {
        key: 'channel',
        header: t('label_channel', 'Channel'),
        render: (post: Post) => (
          <ChannelIdentity
            variant="compact"
            identifier={post.integration.identifier}
            providerName={post.integration.providerName}
            accountName={post.integration.name}
            size={16}
            className="text-[12px]"
          />
        ),
      },
      {
        key: 'publishedAt',
        header: t('date', 'Date'),
        sortable: true,
        render: (post: Post) => (
          <div className="flex flex-col items-start gap-[4px]">
            <span className="text-[12px] text-newTableText tabular-nums whitespace-nowrap">
              {zonedDayjsForLanguage(
                post.publishedAt,
                i18next.resolvedLanguage
              ).format('L')}
            </span>
            {post.publishedEarlier && (
              <StatusPill
                status="blue"
                label={t('published_earlier', 'Published earlier')}
              />
            )}
          </div>
        ),
      },
    ];

    selectedColumns.forEach((key) => {
      const found = CANONICAL_METRICS.find((m) => m.key === key);
      base.push({
        key,
        header: found ? t(found.labelKey, found.label) : key,
        align: 'right',
        sortable: true,
        render: (post: Post) =>
          new Intl.NumberFormat().format(Math.round(post.metrics[key] || 0)),
      });
    });

    return base;
  }, [selectedColumns, t]);

  // The card layout hides the table header at the mobile breakpoint, so it
  // needs its own way to pick a sort column and direction. Keep the current
  // sort visible even when its metric column was deselected.
  const sortableColumns = useMemo(() => {
    const options = columns
      .filter((column) => column.sortable)
      .map((column) => ({ key: column.key, label: column.header }));
    if (!options.some((option) => option.key === sort)) {
      const metric = CANONICAL_METRICS.find((m) => m.key === sort);
      options.push({
        key: sort,
        label: metric ? t(metric.labelKey, metric.label) : sort,
      });
    }
    return options;
  }, [columns, sort, t]);

  // Initial load: show the shared skeleton (matching the other tabs) before any
  // rows exist. Subsequent paginated loads keep the DataTable's own loading row.
  if (loading && !posts) {
    return <TabSkeleton variant="list" />;
  }

  if (
    !loading &&
    !error &&
    posts &&
    posts.length === 0 &&
    !outOfRange &&
    !(overviewHasActivity && !filtered)
  ) {
    return (
      <OnboardingEmptyState
        panel
        icon={filtered ? <FilterIcon /> : <ChartIcon />}
        title={filtered
          ? t('comment_inbox.no_filtered_results', 'Nothing matches these filters')
          : t('no_posts_found_period', 'No posts found in this period')}
        description={filtered
          ? t('empty_state_clear_filters_description', 'Clear the filters to see your content again.')
          : t('analytics_posts_empty_description', 'Publish posts to compare their reach and engagement here.')}
        filtered={filtered}
        onClearFilters={onClearFilters}
      />
    );
  }

  return (
    <div>
      <div className="hidden mobile:flex items-center gap-[6px] mb-[8px]">
        <label
          htmlFor="analytics-posts-sort"
          className="shrink-0 text-[12px] font-medium text-newTableText"
        >
          {t('sort_by', 'Sort by')}
        </label>
        <select
          id="analytics-posts-sort"
          value={sort}
          onChange={(event) => handleSort(event.target.value)}
          className="h-[32px] min-w-0 flex-1 rounded-[6px] border border-newTableBorder bg-newTableHeader px-[8px] text-[12px] text-textColor outline-hidden focus-visible:border-btnPrimary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-btnPrimary"
        >
          {sortableColumns.map((column) => (
            <option key={column.key} value={column.key}>
              {column.label}
            </option>
          ))}
        </select>
        <button
          type="button"
          onClick={() => handleSort(sort)}
          aria-label={t('sort_direction_named', 'Sort direction: {{direction}}', {
            direction:
              dir === 'asc' ? t('ascending', 'Ascending') : t('descending', 'Descending'),
          })}
          className="inline-flex h-[32px] shrink-0 items-center gap-[4px] rounded-[6px] border border-newTableBorder bg-newTableHeader px-[10px] text-[12px] font-medium text-newTableText transition-colors hover:border-newTableText hover:text-btnText focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-btnPrimary"
        >
          <svg width="9" height="10" viewBox="0 0 9 10" fill="none" aria-hidden="true">
            <path
              d={dir === 'asc' ? 'M1 6L4.5 2.5L8 6' : 'M1 4L4.5 7.5L8 4'}
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          {dir === 'asc' ? t('ascending', 'Ascending') : t('descending', 'Descending')}
        </button>
      </div>

      <div className="flex items-center justify-end mb-[8px]">
        <div className="relative">
          <button
            onClick={() => setShowMetrics(!showMetrics)}
            className="px-[10px] py-[5px] text-[12px] font-medium rounded-[6px] bg-newTableHeader border border-newTableBorder text-newTableText hover:text-btnText hover:border-newTableText transition-colors flex items-center gap-[6px]"
          >
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
              <rect x="1" y="1" width="4" height="4" rx="1" stroke="currentColor" strokeWidth="1.5" />
              <rect x="7" y="1" width="4" height="4" rx="1" stroke="currentColor" strokeWidth="1.5" />
              <rect x="1" y="7" width="4" height="4" rx="1" stroke="currentColor" strokeWidth="1.5" />
              <rect x="7" y="7" width="4" height="4" rx="1" stroke="currentColor" strokeWidth="1.5" />
            </svg>
            {t('columns_count', 'Columns ({{count}})', { count: selectedColumns.length })}
          </button>
          {showMetrics && (
            <>
              <button
                type="button"
                tabIndex={-1}
                aria-hidden="true"
                className="fixed inset-0 z-40 cursor-default"
                onClick={() => setShowMetrics(false)}
              />
              <div className="absolute right-0 top-full mt-[4px] z-50 bg-newBgColorInner border border-newTableBorder rounded-[8px] shadow-lg overflow-hidden min-w-[200px] max-h-[320px] overflow-y-auto">
                {METRICS_LIST.map((m) => {
                  const checked = selectedColumns.includes(m.key);
                  return (
                    <label
                      key={m.key}
                      className="flex items-center gap-[8px] px-[12px] py-[6px] text-[12px] cursor-pointer hover:bg-boxHover transition-colors"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => {
                          setSelectedColumns((prev) =>
                            checked
                              ? prev.filter((k) => k !== m.key)
                              : [...prev, m.key]
                          );
                        }}
                        className="accent-btnPrimary"
                      />
                      {t(m.labelKey, m.label)}
                    </label>
                  );
                })}
              </div>
            </>
          )}
        </div>
      </div>

      <DataTable
        columns={columns}
        data={posts || []}
        keyExtractor={(post: Post) => post.postId}
        loading={loading}
        error={error || undefined}
        sortKey={sort}
        sortDir={dir}
        onSort={handleSort}
        page={page}
        total={total}
        limit={limit}
        onPageChange={onPageChange}
        onRowClick={(post: Post) => setSelectedPostId(post.postId)}
        emptyState={
          outOfRange
            ? {
                title: t(
                  'analytics_posts_page_out_of_range_title',
                  'This page has no posts'
                ),
                description: t(
                  'analytics_posts_page_out_of_range_description',
                  'The posts list changed while you were browsing. Go to the last page to see the remaining posts.'
                ),
                action: (
                  <Button
                    secondary
                    size="compact"
                    onClick={() => onPageChange(totalPages)}
                  >
                    {t('analytics_posts_go_to_page', 'Go to page {{page}}', {
                      page: String(totalPages),
                    })}
                  </Button>
                ),
              }
            : overviewHasActivity
              ? {
                  title: t(
                    'no_postmill_posts_period',
                    'No posts published from Postmill in this period'
                  ),
                  description: t(
                    'overview_counts_elsewhere',
                    'Overview also counts activity on posts made elsewhere.'
                  ),
                }
              : { title: t('no_posts_found_period', 'No posts found in this period') }
        }
      />

      <Drawer
        open={!!selectedPostId}
        onClose={() => setSelectedPostId(null)}
        ariaLabel={postDetail?.content || t('post_detail', 'Post Detail')}
      >
        <PostDetailBody
          postDetail={postDetail}
          isLoading={postDetailLoading}
          error={postDetailError as Error | undefined}
          onClose={() => setSelectedPostId(null)}
        />
      </Drawer>
    </div>
  );
};
