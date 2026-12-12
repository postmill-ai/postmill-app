import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';

let canSync = true;

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  usePathname: () => '/replies',
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => vi.fn() }));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({
    isResolved: true,
    hasPermission: () => canSync,
  }),
}));
const inboxData = { comments: [] };
const emptyData: any[] = [];
vi.mock('swr', () => ({
  default: (key: string | null) => key?.startsWith('/posts/inbox')
    ? { data: inboxData, isLoading: false, error: undefined, mutate: vi.fn() }
    : { data: emptyData, isLoading: false, error: undefined, mutate: vi.fn() },
}));
vi.mock('./comment.card', () => ({ CommentCard: () => null }));
vi.mock('./filters/replies.filter.bar', () => ({ RepliesFilterBar: () => null }));
vi.mock('@postmill-ai/frontend/components/launches/helpers/use.integration.list', () => ({
  useIntegrationList: () => ({ data: [] }),
}));
vi.mock('@postmill-ai/frontend/components/settings/roles/hooks/use-roles', () => ({
  useTeamMembers: () => ({ data: [] }),
}));

import { CommentInbox } from './comment.inbox';

beforeEach(() => {
  canSync = true;
});

describe('CommentInbox sync RBAC', () => {
  it('shows Sync now with comments:update', () => {
    render(<CommentInbox />);
    expect(screen.getByRole('button', { name: 'Sync now' })).toBeTruthy();
  });

  it('hides Sync now from a read-only viewer', () => {
    canSync = false;
    render(<CommentInbox />);
    expect(screen.queryByRole('button', { name: 'Sync now' })).toBeNull();
  });
});
