import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

let searchParams = new URLSearchParams();
vi.mock('next/navigation', () => ({
  useSearchParams: () => searchParams,
}));

const mockFetch = vi.fn();
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));

let fetchStatus = 200;
let inboxResult: {
  data?: { comments: Array<{ id: string; content: string; authorName: string }> };
  isLoading: boolean;
  error?: Error;
  mutate: ReturnType<typeof vi.fn>;
};
const swrKeys: string[] = [];
const emptyResult = { data: [], isLoading: false, error: undefined, mutate: vi.fn() };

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
  RepliesFilterBar: ({ actions }: { actions: React.ReactNode }) => (
    <div data-testid="filter-bar">{actions}</div>
  ),
}));

vi.mock('@postmill-ai/frontend/components/launches/helpers/use.integration.list', () => ({
  useIntegrationList: () => ({ data: [] }),
}));

vi.mock('@postmill-ai/frontend/components/settings/roles/hooks/use-roles', () => ({
  useTeamMembers: () => ({ data: [] }),
}));

import { CommentInbox } from './comment.inbox';

const setComments = (comments: Array<{ id: string; content: string; authorName: string }> = []) => {
  inboxResult = { data: { comments }, isLoading: false, mutate: vi.fn() };
};

const inboxKeys = () => swrKeys.filter((key) => key.startsWith('/posts/inbox'));

beforeEach(() => {
  searchParams = new URLSearchParams();
  swrKeys.length = 0;
  fetchStatus = 200;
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

    expect(screen.getByRole('heading', { name: 'Inbox' })).toBeTruthy();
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

  it('shows and clears a filtered empty state seeded by the URL', () => {
    searchParams = new URLSearchParams('status=needs_reply');
    render(<CommentInbox />);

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

  it('does not treat priority sorting alone as a filter', () => {
    render(<CommentInbox />);

    fireEvent.click(screen.getByRole('checkbox', { name: 'High priority first' }));

    expect(screen.getByText('No comments yet.')).toBeTruthy();
    expect(screen.queryByText('Nothing matches these filters')).toBeNull();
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
