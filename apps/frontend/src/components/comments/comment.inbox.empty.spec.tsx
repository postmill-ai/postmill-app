import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

let searchParams = new URLSearchParams();
const mockPush = vi.fn();
vi.mock('next/navigation', () => ({
  useSearchParams: () => searchParams,
  useRouter: () => ({ push: mockPush }),
}));

const mockAddChannel = vi.fn();
vi.mock('@postmill-ai/frontend/components/launches/add.provider.component', () => ({
  useAddProvider: () => mockAddChannel,
}));
let permissionAllowed = true;
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({ isResolved: true, hasPermission: () => permissionAllowed }),
}));
let totalPosts = 0;
vi.mock('@postmill-ai/frontend/components/dashboard/hooks/useDashboardSummary', () => ({
  useDashboardSummary: () => ({ data: { totalPosts }, isLoading: false }),
}));

const mockFetch = vi.fn();
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));

let fetchStatus = 200;
let inboxResult: {
  data?: {
    comments: Array<{ id: string; content: string; authorName: string }>;
    nextCursor?: string;
  };
  isLoading: boolean;
  error?: Error;
  mutate: ReturnType<typeof vi.fn>;
};
const swrKeys: string[] = [];
const emptyResult = { data: [] as never[], isLoading: false, error: undefined as undefined, mutate: vi.fn() };

vi.mock('swr', () => ({
  default: (key: string | null, fetcher: (key: string) => Promise<unknown>) => {
    if (!key || !key.startsWith('/posts/inbox')) return emptyResult;
    swrKeys.push(key);
    if (inboxResult.error) void fetcher(key).catch(() => {});
    return inboxResult;
  },
}));

vi.mock('./comment.card', () => ({
  CommentCard: ({ comment }: { comment: { id: string; content: string } }) => (
    <div data-testid={`card-${comment.id}`}>{comment.content}</div>
  ),
}));

vi.mock('./filters/replies.filter.bar', () => ({
  RepliesFilterBar: ({
    actions,
    onStatusChange,
  }: {
    actions: React.ReactNode;
    onStatusChange: (status: string) => void;
  }) => (
    <div data-testid="filter-bar">
      <button onClick={() => onStatusChange('handled')}>Handled</button>
      {actions}
    </div>
  ),
}));

let integrationsData: any[] = [];
vi.mock('@postmill-ai/frontend/components/launches/helpers/use.integration.list', () => ({
  useIntegrationList: () => ({ data: integrationsData, isLoading: false }),
}));

vi.mock('@postmill-ai/frontend/components/settings/roles/hooks/use-roles', () => ({
  useTeamMembers: () => ({ data: [] as never[] }),
}));

import { CommentInbox } from './comment.inbox';

const setComments = (
  comments: Array<{
    id: string;
    content: string;
    authorName: string;
    platformCreatedAt?: string;
    post?: { id: string; content: string };
  }> = []
) => {
  inboxResult = { data: { comments }, isLoading: false, mutate: vi.fn() };
};

const inboxKeys = () => swrKeys.filter((key) => key.startsWith('/posts/inbox'));

beforeEach(() => {
  searchParams = new URLSearchParams();
  swrKeys.length = 0;
  fetchStatus = 200;
  integrationsData = [];
  totalPosts = 0;
  permissionAllowed = true;
  setComments();
  mockFetch.mockImplementation(async () => ({
    ok: fetchStatus < 400,
    status: fetchStatus,
    json: async () => ({}),
  }));
});

afterEach(cleanup);

describe('CommentInbox empty states', () => {
  it('uses Inbox copy and a no-comments state when no filters are active', () => {
    render(<CommentInbox />);

    // The app header names the page; the inbox doesn't repeat it.
    expect(screen.queryByRole('heading', { name: 'Inbox' })).toBeNull();
    expect(
      screen.getByText('Comments and replies on your posts from every channel, in one place.')
    ).toBeTruthy();
    expect(screen.getByPlaceholderText('Search the inbox…')).toBeTruthy();
    expect(screen.getByText('No comments yet.')).toBeTruthy();
    expect(
      screen.getByText('Comments on your published posts will show up here.')
    ).toBeTruthy();
    expect(screen.queryByText('Nothing matches these filters')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();
  });

  it('connects a channel from a new organization empty state', () => {
    render(<CommentInbox />);
    fireEvent.click(screen.getByRole('button', { name: 'Connect a channel' }));
    expect(mockAddChannel).toHaveBeenCalledTimes(1);
  });

  it('offers first-post creation with channels and no posts, but no same-route inbox action', () => {
    integrationsData = [{ id: 'channel-1' }];
    const { rerender } = render(<CommentInbox />);
    fireEvent.click(screen.getByRole('button', { name: 'Create your first post' }));
    expect(mockPush).toHaveBeenCalledWith('/posts/post');

    totalPosts = 2;
    rerender(<CommentInbox />);
    expect(screen.queryByRole('button', { name: 'Open inbox' })).toBeNull();
  });

  it('hides the onboarding mutation from a viewer', () => {
    permissionAllowed = false;
    render(<CommentInbox />);
    expect(screen.queryByRole('button', { name: 'Connect a channel' })).toBeNull();
  });

  it('shows and clears a filtered empty state seeded by the URL', () => {
    searchParams = new URLSearchParams('status=needs_reply');
    render(<CommentInbox />);

    expect(screen.getByText('Nothing matches these filters')).toBeTruthy();
    expect(screen.queryByText('No comments yet.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));

    expect(inboxKeys().at(-1)).toBe('/posts/inbox?');
    expect(screen.getByText('No comments yet.')).toBeTruthy();
  });

  it('treats a brand-only filter as active and clears it', () => {
    searchParams = new URLSearchParams('brandId=brand-1');
    render(<CommentInbox />);

    expect(inboxKeys().at(-1)).toContain('brandId=brand-1');
    expect(screen.getByText('Nothing matches these filters')).toBeTruthy();
    expect(screen.queryByText('No comments yet.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));

    expect(inboxKeys().at(-1)).toBe('/posts/inbox?');
    expect(screen.getByText('No comments yet.')).toBeTruthy();
  });

  it('treats search as a filter and restores loaded comments when cleared', () => {
    setComments([{ id: 'c1', content: 'First comment', authorName: 'Ann' }]);
    render(<CommentInbox />);

    const input = screen.getByPlaceholderText('Search the inbox…');
    fireEvent.change(input, { target: { value: 'missing' } });
    expect(screen.queryByTestId('card-c1')).toBeNull();
    expect(screen.getByText('Nothing matches these filters')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect((input as HTMLInputElement).value).toBe('');
    expect(screen.getByTestId('card-c1')).toBeTruthy();
    expect(screen.queryByText('Nothing matches these filters')).toBeNull();
  });

  it('keeps an older high-priority post ahead of a newer low-priority post', () => {
    setComments([
      {
        id: 'high',
        content: 'High priority comment',
        authorName: 'Ann',
        platformCreatedAt: '2024-01-01T10:00:00Z',
        post: { id: 'post-a', content: 'Post A' },
      },
      {
        id: 'low',
        content: 'Low priority comment',
        authorName: 'Ben',
        platformCreatedAt: '2024-01-05T10:00:00Z',
        post: { id: 'post-b', content: 'Post B' },
      },
    ]);
    render(<CommentInbox />);

    fireEvent.click(screen.getByRole('checkbox', { name: 'High priority first' }));

    expect(
      screen.getAllByTestId(/^card-/).map((card) => card.getAttribute('data-testid'))
    ).toEqual(['card-high', 'card-low']);
  });

  it('preserves priority sorting when filters are cleared', () => {
    searchParams = new URLSearchParams('status=needs_reply');
    render(<CommentInbox />);

    const priority = screen.getByRole('checkbox', { name: 'High priority first' });
    fireEvent.click(priority);
    expect(inboxKeys().at(-1)).toContain('sortBy=priority');

    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(inboxKeys().at(-1)).toBe('/posts/inbox?sortBy=priority');
    expect((priority as HTMLInputElement).checked).toBe(true);
  });

  it('shows a visible focus indicator on the high-priority switch', () => {
    render(<CommentInbox />);

    const checkbox = screen.getByRole('checkbox', { name: 'High priority first' });
    const track = checkbox.parentElement?.querySelector('div');

    expect(track?.className).toContain('peer-focus-visible:ring-2');
    expect(track?.className).toContain('peer-focus-visible:ring-btnPrimary');
    expect(track?.className).not.toContain('peer-focus:outline-hidden');
  });

  it('does not treat priority sorting alone as a filter', () => {
    render(<CommentInbox />);

    fireEvent.click(screen.getByRole('checkbox', { name: 'High priority first' }));

    expect(screen.getByText('No comments yet.')).toBeTruthy();
    expect(screen.queryByText('Nothing matches these filters')).toBeNull();
  });

  it('discards a Load more response when its filters are no longer active', async () => {
    let resolveOldPage: (response: unknown) => void;
    const oldPage = new Promise((resolve) => {
      resolveOldPage = resolve;
    });
    mockFetch.mockImplementation((url: string) =>
      url.includes('cursor=old-cursor') ? oldPage : Promise.resolve({})
    );
    setComments([{ id: 'old-page-one', content: 'Old first page', authorName: 'Ann' }]);
    inboxResult.data!.nextCursor = 'old-cursor';
    render(<CommentInbox />);

    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(mockFetch).toHaveBeenCalledWith('/posts/inbox?cursor=old-cursor');

    inboxResult = {
      data: { comments: [{ id: 'new-page-one', content: 'New first page', authorName: 'Ben' }] },
      isLoading: false,
      mutate: vi.fn(),
    };
    fireEvent.click(screen.getByRole('button', { name: 'Handled' }));
    expect(screen.getByTestId('card-new-page-one')).toBeTruthy();

    await act(async () => {
      resolveOldPage!({
        ok: true,
        json: async () => ({
          comments: [{ id: 'stale-page', content: 'Stale cursor page', authorName: 'Old' }],
        }),
      });
      await oldPage;
    });

    expect(screen.queryByTestId('card-stale-page')).toBeNull();
    expect(screen.getByTestId('card-new-page-one')).toBeTruthy();
  });

  it('uses Inbox wording in the upgrade state', async () => {
    fetchStatus = 402;
    inboxResult = {
      isLoading: false,
      error: new Error('UPGRADE_REQUIRED'),
      mutate: vi.fn(),
    };
    render(<CommentInbox />);

    expect(
      await screen.findByText('The inbox is a Pro, Team, and Agency feature')
    ).toBeTruthy();
  });
});
