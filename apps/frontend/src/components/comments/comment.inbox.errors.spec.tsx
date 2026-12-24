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

vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({
    isResolved: true,
    hasPermission: () => true,
  }),
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));

vi.mock('./comment.card', () => ({
  CommentCard: () => <div data-testid="comment-card" />,
}));

vi.mock('@postmill-ai/frontend/components/ui/page-header', () => ({
  PageHeader: () => <div data-testid="page-header" />,
}));

vi.mock('@postmill-ai/frontend/components/ui/onboarding-empty-state', () => ({
  OnboardingEmptyState: (): null => null,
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

vi.mock('@postmill-ai/frontend/components/settings/brand/use-brands', () => ({
  useBrands: () => ({ data: [] as never[] }),
}));

vi.mock('@postmill-ai/frontend/components/analytics/kit/reconnect-button', () => ({
  ReconnectButton: (): null => null,
}));

import { CommentInbox } from './comment.inbox';

// Mirrors the app-wide policy from LayoutContext: bounded retries, with a
// handled 402 skipped. The inbox loader must also skip final 4xx refusals.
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

const inboxCalls = () =>
  mockFetch.mock.calls.filter(([url]) => String(url).startsWith('/posts/inbox'));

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

describe('CommentInbox fetch error handling', () => {
  it.each([402, 403])(
    'does not retry GET /posts/inbox after a final %i refusal',
    async (status) => {
      mockFetch.mockImplementation(async (url: string) => {
        if (url.startsWith('/posts/inbox')) {
          return {
            ok: false,
            status,
            json: async () => ({ statusCode: status, message: 'Request failed' }),
          };
        }
        return { ok: true, status: 200, json: async (): Promise<never[]> => [] };
      });

      renderInbox();

      if (status === 402) {
        expect(await screen.findByText(/Pro, Team, and Agency feature/i)).toBeTruthy();
      } else {
        expect(await screen.findByText('Failed to load inbox')).toBeTruthy();
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(inboxCalls()).toHaveLength(1);
    }
  );

  it('keeps transient inbox failures retryable', async () => {
    mockFetch.mockImplementation(async (url: string) => {
      if (url.startsWith('/posts/inbox')) {
        return {
          ok: false,
          status: 500,
          json: async () => ({ statusCode: 500, message: 'Request failed' }),
        };
      }
      return { ok: true, status: 200, json: async (): Promise<never[]> => [] };
    });

    renderInbox();

    expect(await screen.findByText('Failed to load inbox')).toBeTruthy();
    await waitFor(() => expect(inboxCalls().length).toBeGreaterThan(1));
  });
});
