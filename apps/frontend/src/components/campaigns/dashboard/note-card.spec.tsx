import React from 'react';
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { NoteCard } from './note-card';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn(),
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));

vi.mock('@postmill-ai/frontend/components/shared/safe-content', () => ({
  SafeContent: () => null,
}));

vi.mock('@postmill-ai/frontend/components/ui/kebab-menu', () => ({
  KebabMenu: () => null,
}));

vi.mock('@postmill-ai/frontend/components/campaigns/dashboard/discussion-editor', () => ({
  DiscussionEditor: () => null,
}));

describe('NoteCard', () => {
  it('uses the translated teammate fallback for a null author name', () => {
    render(
      <NoteCard
        note={{
          id: 'n1',
          content: '<p>Hello</p>',
          createdById: 'u2',
          parentId: null,
          pinned: false,
          resolvedAt: null,
          editedAt: null,
          createdAt: '2026-01-01T00:00:00.000Z',
          isOwn: false,
          author: { id: 'u2', name: null, avatarUrl: null },
          reactions: [],
          replies: [],
        }}
        campaignId="c1"
        loadList={vi.fn()}
        onMutate={vi.fn()}
      />
    );

    expect(screen.getByText('Team member')).toBeTruthy();
    expect(screen.getByRole('img', { name: 'Team member' })).toBeTruthy();
    expect(screen.queryByText('Unknown')).toBeNull();
  });
});
