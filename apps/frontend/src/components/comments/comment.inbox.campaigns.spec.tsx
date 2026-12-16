import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { SWRConfig } from 'swr';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback: string) => fallback,
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
}));

const mockFetch = vi.fn();

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));

vi.mock('./comment.card', () => ({
  CommentCard: () => <div data-testid="comment-card" />,
}));

vi.mock('@postmill-ai/frontend/components/ui/page-header', () => ({
  PageHeader: () => <div data-testid="page-header" />,
}));

// The empty inbox renders the onboarding state, which needs the router.
vi.mock('@postmill-ai/frontend/components/ui/onboarding-empty-state', () => ({
  OnboardingEmptyState: () => null,
}));

// Surface the campaign options the inbox passes to the real filter bar so the
// assertion is about the inbox's data handling, not filter-bar rendering.
vi.mock('./filters/replies.filter.bar', () => ({
  RepliesFilterBar: ({ campaigns }: { campaigns: { id: string; name: string }[] }) => (
    <div data-testid="campaign-count">{campaigns.length}</div>
  ),
}));

vi.mock('@postmill-ai/frontend/components/launches/helpers/use.integration.list', () => ({
  useIntegrationList: () => ({ data: [] }),
}));

vi.mock('@postmill-ai/frontend/components/settings/roles/hooks/use-roles', () => ({
  useTeamMembers: () => ({ data: [] }),
}));

import { CommentInbox } from './comment.inbox';

const renderInbox = () =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <CommentInbox />
    </SWRConfig>
  );

beforeEach(() => {
  mockFetch.mockReset();
  mockFetch.mockImplementation(async (url: string) => {
    if (url.startsWith('/campaigns')) {
      return { ok: true, status: 200, json: async () => [] };
    }
    if (url.startsWith('/posts/inbox')) {
      return { ok: true, status: 200, json: async () => ({ comments: [] }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  });
});

afterEach(cleanup);

describe('CommentInbox campaign filter options', () => {
  it.each([402, 500])(
    'renders the inbox with no campaign options when GET /campaigns returns %i',
    async (status) => {
      const parseErrorBody = vi.fn(async () => ({ statusCode: status, message: 'Request failed' }));
      mockFetch.mockImplementation(async (url: string) => {
        if (url.startsWith('/campaigns')) {
          return {
            ok: false,
            status,
            json: parseErrorBody,
          };
        }
        return { ok: true, status: 200, json: async () => ({ comments: [] }) };
      });

      renderInbox();

      expect(await screen.findByTestId('page-header')).toBeTruthy();
      expect(screen.getByTestId('campaign-count').textContent).toBe('0');
      expect(parseErrorBody).not.toHaveBeenCalled();
    }
  );

  it('treats a cached non-array /campaigns envelope as an empty list', () => {
    render(
      <SWRConfig
        value={{
          provider: () => new Map(),
          fallback: {
            '/campaigns': {
              statusCode: 402,
              error: 'Payment Required',
              message: 'You have reached your monthly posts limit',
            },
          },
          revalidateOnMount: false,
        }}
      >
        <CommentInbox />
      </SWRConfig>
    );

    expect(screen.getByTestId('page-header')).toBeTruthy();
    expect(screen.getByTestId('campaign-count').textContent).toBe('0');
  });

  it('treats a malformed non-array campaign payload as an empty list', async () => {
    mockFetch.mockImplementation(async (url: string) => {
      if (url.startsWith('/campaigns')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ message: 'Unexpected payload' }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ comments: [] }) };
    });

    renderInbox();

    expect(await screen.findByTestId('page-header')).toBeTruthy();
    expect(screen.getByTestId('campaign-count').textContent).toBe('0');
  });

  it('still lists campaign options for a valid array response', async () => {
    mockFetch.mockImplementation(async (url: string) => {
      if (url.startsWith('/campaigns')) {
        return {
          ok: true,
          status: 200,
          json: async () => [{ id: 'c1', name: 'Launch' }],
        };
      }
      return { ok: true, status: 200, json: async () => ({ comments: [] }) };
    });

    renderInbox();

    expect(await screen.findByTestId('page-header')).toBeTruthy();
    expect(screen.getByTestId('campaign-count').textContent).toBe('1');
  });
});
