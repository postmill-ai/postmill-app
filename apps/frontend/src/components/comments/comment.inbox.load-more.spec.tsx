import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
}));

const mockFetch = vi.hoisted(() => vi.fn());
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));

// The returned inbox object MUST be referentially stable: the inbox resets its
// accumulated pages in an effect keyed on `data`.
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
    default: (key: string) =>
      typeof key === 'string' && key.startsWith('/posts/inbox') ? inbox : empty,
  };
});

vi.mock('./comment.card', () => ({
  CommentCard: ({ comment }: { comment: { id: string } }) => (
    <div data-testid={`card-${comment.id}`} />
  ),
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

const firstCursorUrl = '/posts/inbox?cursor=cursor-1&cursorId=c2';
const loadedPage = {
  comments: [{ id: 'c2', content: 'second', authorName: 'Bo' }],
  nextCursor: 'cursor-2',
  nextCursorId: 'c3',
};

beforeEach(() => {
  inboxData = {
    comments: [{ id: 'c1', content: 'first', authorName: 'Ann' }],
    nextCursor: 'cursor-1',
    nextCursorId: 'c2',
  };
  mockFetch.mockReset();
});

afterEach(cleanup);

describe('CommentInbox Load more failures', () => {
  it.each([403, 500])(
    'shows a safe warning on a %i response and retries the same cursor',
    async (status) => {
      const failingJson = vi.fn(async () => ({
        message: 'provider secret details should not be shown',
      }));
      mockFetch
        .mockResolvedValueOnce({ ok: false, status, json: failingJson })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => loadedPage,
        });
      render(<CommentInbox />);

      fireEvent.click(screen.getByRole('button', { name: 'Load more' }));

      expect((await screen.findByRole('alert')).textContent).toBe(
        "Couldn't load more comments"
      );
      expect(failingJson).not.toHaveBeenCalled();
      expect(screen.queryByText(/provider secret details/)).toBeNull();

      fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

      await waitFor(() => {
        expect(screen.getByTestId('card-c2')).toBeTruthy();
      });
      expect(screen.queryByRole('alert')).toBeNull();
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(mockFetch.mock.calls[0]).toEqual([firstCursorUrl]);
      expect(mockFetch.mock.calls[1]).toEqual([firstCursorUrl]);
      expect(screen.getByRole('button', { name: 'Load more' })).toBeTruthy();
    }
  );

  it('shows a warning when Load more rejects and keeps the cursor for retry', async () => {
    mockFetch
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => loadedPage,
      });
    render(<CommentInbox />);

    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));

    expect((await screen.findByRole('alert')).textContent).toBe(
      "Couldn't load more comments"
    );
    expect(screen.getByTestId('card-c1')).toBeTruthy();
    expect(screen.queryByTestId('card-c2')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

    await waitFor(() => {
      expect(screen.getByTestId('card-c2')).toBeTruthy();
    });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockFetch.mock.calls[0]).toEqual([firstCursorUrl]);
    expect(mockFetch.mock.calls[1]).toEqual([firstCursorUrl]);
  });
});
