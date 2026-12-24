import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';

let allowedActions = new Set<string>();
let cardProps: Record<string, any> | undefined;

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
    hasPermission: (_resource: string, action: string) => allowedActions.has(action),
  }),
}));
const inboxData = {
  comments: [
    {
      id: 'c1',
      content: 'A comment',
      authorName: 'Alice',
      platformCreatedAt: new Date().toISOString(),
      isOwn: false,
      post: { id: 'p1', content: 'A post' },
    },
  ],
};
const emptyData: any[] = [];
vi.mock('swr', () => ({
  default: (key: string | null) => key?.startsWith('/posts/inbox')
    ? { data: inboxData, isLoading: false, error: undefined as undefined, mutate: vi.fn() }
    : { data: emptyData, isLoading: false, error: undefined as undefined, mutate: vi.fn() },
}));
vi.mock('./comment.card', () => ({
  CommentCard: (props: Record<string, any>): null => {
    cardProps = {
      enableReply: props.enableReply,
      enableLike: props.enableLike,
      enableStatusCycle: props.enableStatusCycle,
      enableMarkHandled: props.enableMarkHandled,
      enableSavedReplies: props.enableSavedReplies,
      teamMembers: props.teamMembers,
    };
    return null;
  },
}));
vi.mock('./filters/replies.filter.bar', () => ({ RepliesFilterBar: (): null => null }));
vi.mock('@postmill-ai/frontend/components/launches/helpers/use.integration.list', () => ({
  useIntegrationList: () => ({ data: [] as never[] }),
}));
vi.mock('@postmill-ai/frontend/components/settings/roles/hooks/use-roles', () => ({
  useTeamMembers: () => ({ data: [] as never[] }),
}));

import { CommentInbox } from './comment.inbox';

beforeEach(() => {
  allowedActions = new Set(['read', 'create', 'update', 'delete']);
  cardProps = undefined;
});

describe('CommentInbox RBAC', () => {
  it('shows Sync now with comments:update', () => {
    render(<CommentInbox />);
    expect(screen.getByRole('button', { name: 'Sync now' })).toBeTruthy();
  });

  it('hides every mutation control from a read-only viewer', () => {
    allowedActions = new Set(['read']);
    render(<CommentInbox />);

    expect(screen.queryByRole('button', { name: 'Sync now' })).toBeNull();
    expect(cardProps).toMatchObject({
      enableReply: false,
      enableLike: false,
      enableStatusCycle: false,
      enableMarkHandled: false,
    });
    expect(cardProps?.teamMembers).toBeUndefined();
  });

  it('allows reply without exposing update actions to a create-only role', () => {
    allowedActions = new Set(['read', 'create']);
    render(<CommentInbox />);

    expect(cardProps).toMatchObject({
      enableReply: true,
      enableSavedReplies: true,
      enableLike: false,
      enableStatusCycle: false,
      enableMarkHandled: false,
    });
    expect(cardProps?.teamMembers).toBeUndefined();
  });
});
