import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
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
const inboxData = { comments: [] as never[] };
const emptyData: any[] = [];
vi.mock('swr', () => ({
  default: (key: string | null) =>
    key?.startsWith('/posts/inbox')
      ? { data: inboxData, isLoading: false, error: undefined as undefined, mutate: vi.fn() }
      : { data: emptyData, isLoading: false, error: undefined as undefined, mutate: vi.fn() },
}));
vi.mock('./comment.card', () => ({ CommentCard: (): null => null }));
vi.mock('./filters/replies.filter.bar', () => ({ RepliesFilterBar: (): null => null }));
const customFields = [
  {
    key: 'service',
    label: 'Service',
    validation: '/.*/',
    type: 'password',
  },
];
const channels = [
  {
    id: 'int-slack',
    name: 'Acme Slack',
    identifier: 'slack',
    providerConfigId: 'cfg-slack',
    commentsRefreshNeeded: true,
  },
  {
    id: 'int-bluesky',
    name: 'Bluesky Custom',
    identifier: 'bluesky',
    providerConfigId: 'cfg-bluesky',
    customFields,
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
  useTeamMembers: () => ({ data: [] as never[] }),
}));
const reconnectProps = vi.hoisted(
  () => [] as Array<{
    integrationId: string;
    identifier: string;
    providerConfigId?: string | null;
    customFields?: unknown;
  }>
);
vi.mock('@postmill-ai/frontend/components/analytics/kit/reconnect-button', () => ({
  ReconnectButton: (props: {
    integrationId: string;
    identifier: string;
    providerConfigId?: string | null;
    customFields?: unknown;
  }) => {
    reconnectProps.push(props);
    return <button data-testid={`reconnect-${props.integrationId}`}>Reconnect</button>;
  },
}));

import { CommentInbox } from './comment.inbox';

describe('CommentInbox reconnect prompt', () => {
  beforeEach(() => {
    reconnectProps.length = 0;
  });

  it('lists only channels paused for comments and offers a reconnect', () => {
    render(<CommentInbox />);

    expect(
      screen.getByText(/Comment sync and replies are paused for Acme Slack, Bluesky Custom/i)
    ).toBeTruthy();
    expect(screen.queryByText(/Other Channel/i)).toBeNull();
    expect(screen.getByTestId('reconnect-int-slack')).toBeTruthy();
    expect(screen.getByTestId('reconnect-int-bluesky')).toBeTruthy();
    expect(screen.queryByTestId('reconnect-int-other')).toBeNull();
  });

  it('passes each channel credential config and custom fields to reconnect', () => {
    render(<CommentInbox />);

    expect(reconnectProps.find((props) => props.integrationId === 'int-slack')).toEqual(
      expect.objectContaining({
        identifier: 'slack',
        providerConfigId: 'cfg-slack',
      })
    );
    expect(reconnectProps.find((props) => props.integrationId === 'int-bluesky')).toEqual(
      expect.objectContaining({
        identifier: 'bluesky',
        providerConfigId: 'cfg-bluesky',
        customFields,
      })
    );
  });
});
