import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CampaignDiscussionSection } from './campaign-discussion-section';

let canUpdate = true;

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({
    isResolved: true,
    hasPermission: () => canUpdate,
  }),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn(),
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));

vi.mock('@postmill-ai/frontend/components/campaigns/dashboard/discussion-editor', () => ({
  DiscussionEditor: () => <div data-testid="discussion-editor" />,
}));

const note = {
  id: 'n1',
  content: '<p>Launch note</p>',
  createdById: 'u1',
  parentId: null,
  pinned: false,
  resolvedAt: null,
  editedAt: null,
  createdAt: '2026-01-01T00:00:00Z',
  isOwn: true,
  author: { id: 'u1', name: 'Maya', avatarUrl: null },
  reactions: [{ emoji: '👍', count: 2, reactedByMe: false }],
  replies: [],
};

vi.mock('@postmill-ai/frontend/components/campaigns/hooks/campaign.hooks', () => ({
  useCampaignNotes: () => ({
    data: [note],
    isLoading: false,
    error: undefined,
    mutate: vi.fn(),
  }),
  useTeamMembers: () => ({ data: [] }),
}));

describe('campaign discussion permissions', () => {
  beforeEach(() => {
    canUpdate = true;
  });

  it('keeps notes and reaction counts read-only without posts:update', () => {
    canUpdate = false;
    render(<CampaignDiscussionSection campaignId="c1" />);

    expect(screen.getByText('Launch note')).toBeTruthy();
    expect(screen.getByText('2')).toBeTruthy();
    expect(screen.queryByTestId('discussion-editor')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Note actions' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reply' })).toBeNull();
    expect((screen.getByRole('button', { name: '👍 2' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('retains discussion mutations with posts:update', () => {
    render(<CampaignDiscussionSection campaignId="c1" />);

    expect(screen.getByTestId('discussion-editor')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Note actions' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reply' })).toBeTruthy();
    expect((screen.getByRole('button', { name: '👍 2' }) as HTMLButtonElement).disabled).toBe(false);
  });
});
