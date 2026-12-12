'use client';

import { FC, useCallback, useMemo, useState } from 'react';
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
import { Button } from '@postmill-ai/react/form/button';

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
        render: (post: Post) => (
          <span className="max-w-[240px] truncate block">{post.content}</span>
        ),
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
              {new Date(post.publishedAt).toLocaleDateString()}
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
              <div className="fixed inset-0 z-40" onClick={() => setShowMetrics(false)} />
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
