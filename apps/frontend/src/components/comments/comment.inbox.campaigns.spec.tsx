import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

// KAN-1708 — GET /campaigns answers a JSON 402 envelope for an org at its
// monthly post cap. The inbox campaign filter is auxiliary: the envelope must
// never be treated as the campaign array, or `.map` throws and the whole inbox
// fails to render instead of showing the upgrade/empty state.
const paymentRequiredEnvelope = {
  statusCode: 402,
  error: 'Payment Required',
  message: 'You have reached your monthly posts limit',
};

vi.mock('swr', () => {
  const inbox = {
    data: { comments: [{ id: 'c1', content: 'first', authorName: 'Ann' }] },
    isLoading: false,
    error: undefined,
    mutate: vi.fn(),
  };
  return {
    default: (key: string) =>
      key === '/campaigns'
        ? {
            data: paymentRequiredEnvelope,
            isLoading: false,
            error: undefined,
            mutate: vi.fn(),
          }
        : inbox,
  };
});

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn(),
}));

vi.mock('./comment.card', () => ({
  CommentCard: ({ comment }: { comment: { id: string } }) => (
    <div data-testid={`card-${comment.id}`} />
  ),
}));

vi.mock('@postmill-ai/frontend/components/ui/page-header', () => ({
  PageHeader: () => <div data-testid="page-header" />,
}));

vi.mock('./filters/replies.filter.bar', () => ({
  RepliesFilterBar: ({ campaigns }: { campaigns: unknown[] }) => (
    <div data-testid="filter-bar" data-campaigns={campaigns.length} />
  ),
}));

vi.mock(
  '@postmill-ai/frontend/components/launches/helpers/use.integration.list',
  () => ({ useIntegrationList: () => ({ data: [] }) })
);

vi.mock(
  '@postmill-ai/frontend/components/settings/roles/hooks/use-roles',
  () => ({ useTeamMembers: () => ({ data: [] }) })
);

import { CommentInbox } from './comment.inbox';

describe('CommentInbox campaign list 402 (KAN-1708)', () => {
  it('renders with an empty campaign filter instead of crashing on the 402 envelope', () => {
    render(<CommentInbox />);

    expect(screen.getByTestId('card-c1')).toBeTruthy();
    expect(screen.getByTestId('filter-bar').getAttribute('data-campaigns')).toBe(
      '0'
    );
  });
});
