import React from 'react';
import i18next from 'i18next';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { PostsTab } from './posts.tab';
import { Post, PostDetail } from '../utils';

const mockUsePostDetail = vi.fn().mockReturnValue({
  data: undefined,
  isLoading: false,
  error: undefined,
});

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (_k: string, d: string, vars?: Record<string, unknown>) =>
      vars ? d.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(vars[k])) : d,
}));

vi.mock('../hooks/usePostDetail', () => ({
  usePostDetail: (...args: any[]) => mockUsePostDetail(...args),
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({ isResolved: true, hasPermission: () => true }),
}));
vi.mock('@postmill-ai/frontend/components/ui/onboarding-empty-state', () => ({
  OnboardingEmptyState: ({ title, description, filtered, onClearFilters }: any) => (
    <div>
      <span>{title}</span><span>{description}</span>
      {filtered && <button onClick={onClearFilters}>Clear filters</button>}
    </div>
  ),
}));

const samplePosts: Post[] = [
  {
    postId: 'p1',
    content: 'Hello world announcement post',
    integration: {
      id: 'i1',
      name: 'Twitter',
      identifier: '@twitter',
      picture: '/tw.png',
    },
    publishedAt: '2024-06-15T10:00:00Z',
    metrics: { impressions: 1000, engagement: 100, likes: 50, comments: 10, shares: 5 },
  },
  {
    postId: 'p2',
    content: 'Second post about product launch',
    integration: {
      id: 'i2',
      name: 'LinkedIn',
      identifier: 'linkedin',
      picture: '/li.png',
    },
    publishedAt: '2024-06-14T08:00:00Z',
    metrics: { impressions: 2000, engagement: 200, likes: 80, comments: 20, shares: 15 },
  },
];

const baseProps = {
  total: 2,
  loading: false,
  page: 1,
  limit: 25,
  sort: 'publishedAt',
  dir: 'desc' as const,
  onPageChange: vi.fn(),
  onSortChange: vi.fn(),
};

describe('PostsTab', () => {
  beforeEach(() => {
    localStorage.removeItem('timezone');
    mockUsePostDetail.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: undefined,
    });
  });

  it('renders loading skeletons', () => {
    const { container } = render(<PostsTab {...baseProps} loading={true} />);
    const skeletons = container.querySelectorAll('.animate-pulse');
    expect(skeletons.length).toBeGreaterThan(0);
  });

  it('renders error state', () => {
    render(
      <PostsTab {...baseProps} loading={false} error={new Error('fail')} />
    );
    expect(screen.getByText('Failed to load data')).toBeTruthy();
    expect(screen.getByText('fail')).toBeTruthy();
  });

  it('renders empty state', () => {
    render(<PostsTab {...baseProps} loading={false} posts={[]} total={0} />);
    expect(screen.getByText('No posts found in this period')).toBeTruthy();
  });

  it('distinguishes filtered empty results and clears filters', () => {
    const onClearFilters = vi.fn();
    render(<PostsTab {...baseProps} loading={false} posts={[]} total={0} filtered onClearFilters={onClearFilters} />);
    expect(screen.getByText('Nothing matches these filters')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(onClearFilters).toHaveBeenCalledTimes(1);
  });

  it('renders empty state with an Overview activity explanation', () => {
    render(
      <PostsTab
        {...baseProps}
        loading={false}
        posts={[]}
        total={0}
        overviewHasActivity={true}
      />
    );
    expect(
      screen.getByText('No posts published from Postmill in this period')
    ).toBeTruthy();
    expect(
      screen.getByText('Overview also counts activity on posts made elsewhere.')
    ).toBeTruthy();
  });

  it('offers a way back when the requested page is past the last page', () => {
    const onPageChange = vi.fn();
    render(
      <PostsTab
        {...baseProps}
        loading={false}
        posts={[]}
        total={26}
        page={3}
        limit={25}
        overviewHasActivity={true}
        onPageChange={onPageChange}
      />
    );

    expect(
      screen.queryByText('No posts published from Postmill in this period')
    ).toBeNull();
    expect(screen.getByText('This page has no posts')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Go to page 2' }));
    expect(onPageChange).toHaveBeenCalledWith(2);
  });

  it('shows the out-of-range page state ahead of a filtered empty state', () => {
    render(
      <PostsTab
        {...baseProps}
        loading={false}
        posts={[]}
        total={26}
        page={3}
        limit={25}
        filtered={true}
        onClearFilters={vi.fn()}
      />
    );

    expect(screen.queryByText('Nothing matches these filters')).toBeNull();
    expect(screen.getByText('This page has no posts')).toBeTruthy();
  });

  it('marks only posts flagged as published earlier', () => {
    render(
      <PostsTab
        {...baseProps}
        posts={[{ ...samplePosts[0], publishedEarlier: true }, samplePosts[1]]}
        total={2}
      />
    );

    expect(screen.getAllByText('Published earlier')).toHaveLength(1);
  });

  it('renders post dates in the configured timezone', () => {
    localStorage.setItem('timezone', 'America/Los_Angeles');
    render(
      <PostsTab
        {...baseProps}
        posts={[{ ...samplePosts[0], publishedAt: '2026-01-02T01:00:00.000Z' }]}
        total={1}
      />
    );

    expect(screen.getByText('01/01/2026')).toBeTruthy();
    expect(screen.queryByText('01/02/2026')).toBeNull();
  });

  it('renders post dates in the UI language and configured timezone', () => {
    const previousLanguage = i18next.resolvedLanguage;
    i18next.resolvedLanguage = 'de';
    localStorage.setItem('timezone', 'America/Los_Angeles');

    try {
      render(
        <PostsTab
          {...baseProps}
          posts={[{ ...samplePosts[0], publishedAt: '2026-01-02T01:00:00.000Z' }]}
          total={1}
        />
      );

      expect(screen.getByText('01.01.2026')).toBeTruthy();
    } finally {
      i18next.resolvedLanguage = previousLanguage;
    }
  });

  it('renders post table with content and metrics', () => {
    render(
      <PostsTab {...baseProps} posts={samplePosts} total={2} />
    );
    expect(screen.getByText('Hello world announcement post')).toBeTruthy();
    expect(screen.getByText('Second post about product launch')).toBeTruthy();
    expect(screen.getByText('1,000')).toBeTruthy();
    expect(screen.getByText('2,000')).toBeTruthy();
  });

  it('renders metric headers in table', () => {
    render(
      <PostsTab {...baseProps} posts={samplePosts} total={2} />
    );
    expect(screen.getByRole('columnheader', { name: 'Impressions' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: 'Engagement' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: 'Likes' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: 'Comments' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: 'Shares' })).toBeTruthy();
  });

  it('shows pagination when total exceeds limit', () => {
    render(
      <PostsTab
        {...baseProps}
        posts={samplePosts}
        total={50}
        limit={25}
        page={1}
      />
    );
    expect(screen.getByText('1–25 of 50')).toBeTruthy();
    expect(screen.getByText('Next')).toBeTruthy();
    expect(screen.getByText('Previous')).toBeTruthy();
  });

  it('hides pagination when totalPages <= 1', () => {
    render(
      <PostsTab
        {...baseProps}
        posts={samplePosts}
        total={10}
        limit={25}
        page={1}
      />
    );
    expect(screen.queryByText('Previous')).toBeNull();
    expect(screen.queryByText('Next')).toBeNull();
  });

  it('disables Previous on page 1', () => {
    render(
      <PostsTab
        {...baseProps}
        posts={samplePosts}
        total={50}
        page={1}
        limit={25}
      />
    );
    const prev = screen.getByText('Previous');
    expect((prev as HTMLButtonElement).disabled).toBe(true);
  });

  it('disables Next on last page', () => {
    render(
      <PostsTab
        {...baseProps}
        posts={samplePosts}
        total={50}
        page={2}
        limit={25}
      />
    );
    const next = screen.getByText('Next');
    expect((next as HTMLButtonElement).disabled).toBe(true);
  });

  it('calls onPageChange when Next is clicked', () => {
    const onPageChange = vi.fn();
    render(
      <PostsTab
        {...baseProps}
        posts={samplePosts}
        total={50}
        page={1}
        limit={25}
        onPageChange={onPageChange}
      />
    );
    screen.getByText('Next').click();
    expect(onPageChange).toHaveBeenCalledWith(2);
  });

  it('calls onSortChange when a sort header is clicked', () => {
    const onSortChange = vi.fn();
    render(
      <PostsTab
        {...baseProps}
        posts={samplePosts}
        total={2}
        onSortChange={onSortChange}
      />
    );
    screen.getByRole('button', { name: 'Engagement' }).click();
    expect(onSortChange).toHaveBeenCalledWith('engagement', 'desc');
  });

  it('calls onSortChange with reversed direction when same header is clicked', () => {
    const onSortChange = vi.fn();
    render(
      <PostsTab
        {...baseProps}
        posts={samplePosts}
        total={2}
        sort="engagement"
        dir="desc"
        onSortChange={onSortChange}
      />
    );
    screen.getByRole('button', { name: 'Engagement' }).click();
    expect(onSortChange).toHaveBeenCalledWith('engagement', 'asc');
  });

  it('changes the sort column from the mobile sort control', () => {
    const onSortChange = vi.fn();
    render(
      <PostsTab
        {...baseProps}
        posts={samplePosts}
        total={2}
        onSortChange={onSortChange}
      />
    );

    fireEvent.change(screen.getByLabelText('Sort by'), {
      target: { value: 'engagement' },
    });
    expect(onSortChange).toHaveBeenCalledWith('engagement', 'desc');
  });

  it('reverses the sort direction from the mobile sort control', () => {
    const onSortChange = vi.fn();
    render(
      <PostsTab
        {...baseProps}
        posts={samplePosts}
        total={2}
        sort="engagement"
        dir="desc"
        onSortChange={onSortChange}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Sort direction: Descending' }));
    expect(onSortChange).toHaveBeenCalledWith('engagement', 'asc');
  });

  it('lists every sortable column and shows the active direction', () => {
    render(
      <PostsTab
        {...baseProps}
        posts={samplePosts}
        total={2}
        sort="publishedAt"
        dir="asc"
      />
    );

    const select = screen.getByLabelText('Sort by') as HTMLSelectElement;
    expect(Array.from(select.options).map((option) => option.value)).toEqual([
      'publishedAt',
      'impressions',
      'engagement',
      'likes',
      'comments',
      'shares',
    ]);
    expect(screen.getByRole('button', { name: 'Sort direction: Ascending' })).toBeTruthy();
  });

  it('opens post detail panel on row click', () => {
    render(
      <PostsTab {...baseProps} posts={samplePosts} total={2} />
    );
    const rows = document.querySelectorAll('tbody tr');
    fireEvent.click(rows[0]);
    expect(screen.getByText('Post Detail')).toBeTruthy();
  });

  it('exposes a keyboard-focusable details action for every post', () => {
    render(
      <PostsTab {...baseProps} posts={samplePosts} total={2} />
    );

    const details = screen.getAllByRole('button', { name: /^View Post: / });
    expect(details).toHaveLength(2);
    expect(details[0].getAttribute('aria-label')).toBe(
      'View Post: Hello world announcement post'
    );
    expect((details[0] as HTMLButtonElement).type).toBe('button');

    details[0].focus();
    expect(document.activeElement).toBe(details[0]);

    fireEvent.click(details[0]);
    expect(screen.getByText('Post Detail')).toBeTruthy();
  });

  it('shows loading in post detail panel', () => {
    mockUsePostDetail.mockReturnValue({
      data: undefined,
      isLoading: true,
      error: undefined,
    });

    render(
      <PostsTab {...baseProps} posts={samplePosts} total={2} />
    );
    const rows = document.querySelectorAll('tbody tr');
    fireEvent.click(rows[0]);
    expect(screen.getByText('Loading...')).toBeTruthy();
  });

  it('shows post detail panel with data', () => {
    const postDetail: PostDetail = {
      postId: 'p1',
      content: 'Hello world announcement post',
      integration: {
        id: 'i1',
        name: 'Twitter',
        identifier: '@twitter',
        picture: '/tw.png',
      },
      publishedAt: '2024-06-15T10:00:00Z',
      metrics: { impressions: 1000, likes: 50 },
      series: {},
    };

    mockUsePostDetail.mockReturnValue({
      data: postDetail,
      isLoading: false,
      error: undefined,
    });

    render(
      <PostsTab {...baseProps} posts={samplePosts} total={2} />
    );
    const rows = document.querySelectorAll('tbody tr');
    fireEvent.click(rows[0]);
    expect(screen.getByText('impressions')).toBeTruthy();
    expect(screen.getByText('likes')).toBeTruthy();
  });

  it('shows error in post detail panel', () => {
    mockUsePostDetail.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error('Post not found'),
    });

    render(
      <PostsTab {...baseProps} posts={samplePosts} total={2} />
    );
    const rows = document.querySelectorAll('tbody tr');
    fireEvent.click(rows[0]);
    expect(screen.getByText('Failed to load post details')).toBeTruthy();
    expect(screen.getByText('Post not found')).toBeTruthy();
  });
});
