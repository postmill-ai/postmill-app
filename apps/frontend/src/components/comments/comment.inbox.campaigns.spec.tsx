import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { isPaymentRequiredError } from '@postmill-ai/frontend/components/layout/payment-required';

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
  OnboardingEmptyState: (): null => null,
}));

// Surface the campaign options the inbox passes to the real filter bar so the
// assertion is about the inbox's data handling, not filter-bar rendering.
vi.mock('./filters/replies.filter.bar', () => ({
  RepliesFilterBar: ({ campaigns }: { campaigns: { id: string; name: string }[] }) => (
    <div data-testid="campaign-count">{campaigns.length}</div>
  ),
}));

vi.mock('@postmill-ai/frontend/components/launches/helpers/use.integration.list', () => ({
  useIntegrationList: () => ({ data: [] as never[] }),
}));

vi.mock('@postmill-ai/frontend/components/settings/roles/hooks/use-roles', () => ({
  useTeamMembers: () => ({ data: [] as never[] }),
}));

import { CommentInbox } from './comment.inbox';

// Mirrors the app-wide policy from LayoutContext: bounded retries, with a
// handled 402 skipped. The hook itself must also skip final 4xx refusals.
const renderInbox = () =>
  render(
    <SWRConfig
      value={{
        provider: () => new Map(),
        dedupingInterval: 0,
        errorRetryCount: 3,
        errorRetryInterval: 1,
        shouldRetryOnError: (error) => !isPaymentRequiredError(error),
      }}
    >
      <CommentInbox />
    </SWRConfig>
  );

beforeEach(() => {
  mockFetch.mockReset();
  mockFetch.mockImplementation(async (url: string) => {
    if (url.startsWith('/campaigns')) {
      return { ok: true, status: 200, json: async (): Promise<never[]> => [] };
    }
    if (url.startsWith('/posts/inbox')) {
      return { ok: true, status: 200, json: async () => ({ comments: [] as never[] }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  });
});

afterEach(cleanup);

describe('CommentInbox campaign filter options', () => {
  it.each([402, 500])(
    'renders the inbox with no campaign options when GET /campaigns returns %i',
    async (status) => {
      mockFetch.mockImplementation(async (url: string) => {
        if (url.startsWith('/campaigns')) {
          return {
            ok: false,
            status,
            json: async () => ({ statusCode: status, message: 'Request failed' }),
          };
        }
        return { ok: true, status: 200, json: async () => ({ comments: [] as never[] }) };
      });

      renderInbox();

      expect(await screen.findByTestId('page-header')).toBeTruthy();
      expect(screen.getByTestId('campaign-count').textContent).toBe('0');
    }
  );

  it.each([402, 403])(
    'does not retry GET /campaigns after a final %i refusal',
    async (status) => {
      mockFetch.mockImplementation(async (url: string) => {
        if (url.startsWith('/campaigns')) {
          return {
            ok: false,
            status,
            json: async () => ({ statusCode: status, message: 'Request failed' }),
          };
        }
        return { ok: true, status: 200, json: async () => ({ comments: [] as never[] }) };
      });

      renderInbox();

      expect(await screen.findByTestId('page-header')).toBeTruthy();
      expect(screen.getByTestId('campaign-count').textContent).toBe('0');
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(
        mockFetch.mock.calls.filter(([url]) => String(url).startsWith('/campaigns'))
      ).toHaveLength(1);
    }
  );

  it('keeps transient campaign failures retryable', async () => {
    mockFetch.mockImplementation(async (url: string) => {
      if (url.startsWith('/campaigns')) {
        return {
          ok: false,
          status: 500,
          json: async () => ({ statusCode: 500, message: 'Request failed' }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ comments: [] as never[] }) };
    });

    renderInbox();

    expect(await screen.findByTestId('page-header')).toBeTruthy();
    await waitFor(() =>
      expect(
        mockFetch.mock.calls.filter(([url]) => String(url).startsWith('/campaigns')).length
      ).toBeGreaterThan(1)
    );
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
      return { ok: true, status: 200, json: async () => ({ comments: [] as never[] }) };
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
      return { ok: true, status: 200, json: async () => ({ comments: [] as never[] }) };
    });

    renderInbox();

    expect(await screen.findByTestId('page-header')).toBeTruthy();
    expect(screen.getByTestId('campaign-count').textContent).toBe('1');
  });
});
