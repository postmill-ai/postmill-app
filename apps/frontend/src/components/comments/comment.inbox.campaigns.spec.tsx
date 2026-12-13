import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

// KAN-1708 — GET /campaigns answers a JSON 402 envelope for an org at its
// monthly post cap. The inbox campaign filter is auxiliary: the envelope must
// never be treated as the campaign array, or `.map` throws and the whole inbox
// fails to render instead of showing the upgrade/empty state.
// Key-aware and referentially stable: the inbox consumes more than one SWR
// resource (the release branch also renders a brands filter), so every key
// other than the two under test must resolve to an empty list — never the
// inbox payload. Fresh objects per render would also spin the inbox's
// data-keyed page-reset effect.
vi.mock('swr', () => {
  const paymentRequiredEnvelope = {
    statusCode: 402,
    error: 'Payment Required',
    message: 'You have reached your monthly posts limit',
  };
  const inbox = {
    data: { comments: [{ id: 'c1', content: 'first', authorName: 'Ann' }] },
    isLoading: false,
    error: undefined,
    mutate: vi.fn(),
  };
  const campaigns = {
    data: paymentRequiredEnvelope,
    isLoading: false,
    error: undefined,
    mutate: vi.fn(),
  };
  const empty = { data: [], isLoading: false, error: undefined, mutate: vi.fn() };
  return {
    default: (key: string | null) => {
      if (typeof key === 'string' && key.startsWith('/posts/inbox')) return inbox;
      if (key === '/campaigns') return campaigns;
      return empty;
    },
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

// release/v1.7.0's inbox also renders a brands filter from a second SWR
// resource; keep it empty explicitly so this spec does not depend on that
// hook resolving a user/org key under the mocked SWR module.
vi.mock(
  '@postmill-ai/frontend/components/settings/brand/use-brands',
  () => ({ useBrands: () => ({ data: [], isLoading: false, error: undefined }) })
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
