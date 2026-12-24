import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

let searchParams = new URLSearchParams();
vi.mock('next/navigation', () => ({
  useSearchParams: () => searchParams,
}));

const mockFetch = vi.hoisted(() => vi.fn());
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));

// Every SWR key this component asks for, so the inbox request can be inspected.
// The returned objects MUST be referentially stable: the inbox resets its
// accumulated pages in an effect keyed on `data`, so a fresh object per render
// spins forever.
const swrKeys: string[] = [];
let inboxData: Record<string, any>;
vi.mock('swr', () => {
  const inbox = {
    get data() {
      return inboxData;
    },
    isLoading: false,
    error: undefined as undefined,
    mutate: vi.fn(),
  };
  const empty = { data: [] as never[], isLoading: false, error: undefined as undefined, mutate: vi.fn() };
  return {
    default: (key: string) => {
      swrKeys.push(key);
      return typeof key === 'string' && key.startsWith('/posts/inbox') ? inbox : empty;
    },
  };
});

vi.mock('./comment.card', () => ({
  CommentCard: ({ comment, highlighted }: { comment: { id: string }; highlighted?: boolean }) => (
    <div data-testid={`card-${comment.id}`} data-highlighted={highlighted ? 'yes' : 'no'} />
  ),
}));

vi.mock('@postmill-ai/frontend/components/ui/page-header', () => ({
  PageHeader: () => <div data-testid="page-header" />,
}));

vi.mock('./filters/replies.filter.bar', () => ({
  RepliesFilterBar: () => <div data-testid="filter-bar" />,
}));

vi.mock('@postmill-ai/frontend/components/launches/helpers/use.integration.list', () => ({
  useIntegrationList: () => ({ data: [] as never[] }),
}));

vi.mock('@postmill-ai/frontend/components/settings/roles/hooks/use-roles', () => ({
  useTeamMembers: () => ({ data: [] as never[] }),
}));

import { CommentInbox } from './comment.inbox';

const inboxKey = () => swrKeys.find((k) => typeof k === 'string' && k.startsWith('/posts/inbox'))!;

beforeEach(() => {
  swrKeys.length = 0;
  searchParams = new URLSearchParams();
  inboxData = {
    comments: [
      { id: 'c1', content: 'first', authorName: 'Ann' },
      { id: 'c2', content: 'second', authorName: 'Bo' },
    ],
  };
  mockFetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });
});
afterEach(cleanup);

describe('CommentInbox deep links', () => {
  it('seeds its filters from the URL', () => {
    searchParams = new URLSearchParams(
      'unreadOnly=true&status=needs_reply&integrationId=i1,i2&priority=high'
    );

    render(<CommentInbox />);

    const key = inboxKey();
    expect(key).toContain('unreadOnly=true');
    expect(key).toContain('status=needs_reply');
    expect(key).toContain('integrationId=i1%2Ci2');
    expect(key).toContain('priority=high');
  });

  it('highlights the linked reply and nothing else', () => {
    searchParams = new URLSearchParams('comment=c2');

    render(<CommentInbox />);

    expect(screen.getByTestId('card-c2').getAttribute('data-highlighted')).toBe('yes');
    expect(screen.getByTestId('card-c1').getAttribute('data-highlighted')).toBe('no');
  });

  it('asks for the unfiltered inbox when the URL carries nothing', () => {
    render(<CommentInbox />);

    expect(inboxKey()).toBe('/posts/inbox?');
    expect(screen.getByTestId('card-c1').getAttribute('data-highlighted')).toBe('no');
  });

  it('sends both cursor parts when loading another page', async () => {
    inboxData.nextCursor = '2024-01-01T12:00:00.000Z';
    inboxData.nextCursorId = 'c2';
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ comments: [] as never[], nextCursor: undefined as undefined }),
    });
    render(<CommentInbox />);

    fireEvent.click(screen.getByText('Load more'));

    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledWith(
        '/posts/inbox?cursor=2024-01-01T12%3A00%3A00.000Z&cursorId=c2'
      );
    });
  });
});
