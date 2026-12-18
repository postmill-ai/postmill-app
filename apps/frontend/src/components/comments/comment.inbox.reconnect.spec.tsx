import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback: string, vars?: Record<string, string>) =>
    Object.entries(vars || {}).reduce(
      (text, [name, value]) => text.replace(`{{${name}}}`, value),
      fallback
    ),
}));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  usePathname: () => '/replies',
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => vi.fn() }));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({ isResolved: true, hasPermission: () => true }),
}));
const inboxData = { comments: [] };
const emptyData: any[] = [];
vi.mock('swr', () => ({
  default: (key: string | null) =>
    key?.startsWith('/posts/inbox')
      ? { data: inboxData, isLoading: false, error: undefined, mutate: vi.fn() }
      : { data: emptyData, isLoading: false, error: undefined, mutate: vi.fn() },
}));
vi.mock('./comment.card', () => ({ CommentCard: () => null }));
vi.mock('./filters/replies.filter.bar', () => ({ RepliesFilterBar: () => null }));
const channels = [
  {
    id: 'int-slack',
    name: 'Acme Slack',
    identifier: 'slack',
    commentsRefreshNeeded: true,
  },
  {
    id: 'int-other',
    name: 'Other Channel',
    identifier: 'mastodon',
    commentsRefreshNeeded: false,
  },
];
vi.mock('@postmill-ai/frontend/components/launches/helpers/use.integration.list', () => ({
  useIntegrationList: () => ({ data: channels }),
}));
vi.mock('@postmill-ai/frontend/components/settings/roles/hooks/use-roles', () => ({
  useTeamMembers: () => ({ data: [] }),
}));
vi.mock('@postmill-ai/frontend/components/analytics/kit/reconnect-button', () => ({
  ReconnectButton: ({ integrationId }: { integrationId: string }) => (
    <button data-testid={`reconnect-${integrationId}`}>Reconnect</button>
  ),
}));

import { CommentInbox } from './comment.inbox';

describe('CommentInbox reconnect prompt', () => {
  it('lists only channels paused for comments and offers a reconnect', () => {
    render(<CommentInbox />);

    expect(
      screen.getByText(/Comment sync and replies are paused for Acme Slack/i)
    ).toBeTruthy();
    expect(screen.queryByText(/Other Channel/i)).toBeNull();
    expect(screen.getByTestId('reconnect-int-slack')).toBeTruthy();
    expect(screen.queryByTestId('reconnect-int-other')).toBeNull();
  });
});
