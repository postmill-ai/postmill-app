import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import dayjs from 'dayjs';
import 'dayjs/locale/de';
import i18next from 'i18next';
import { DiscussionNote } from '@postmill-ai/frontend/components/campaigns/hooks/campaign.hooks';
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

vi.mock('@postmill-ai/frontend/components/campaigns/dashboard/discussion-editor', () => ({
  DiscussionEditor: () => <div data-testid="discussion-editor" />,
}));

const note = (overrides: Partial<DiscussionNote> = {}): DiscussionNote => ({
  id: 'note-1',
  content: 'Kickoff notes',
  createdById: 'user-1',
  parentId: null,
  pinned: false,
  resolvedAt: null,
  editedAt: null,
  createdAt: '2026-03-09T11:55:00Z',
  isOwn: true,
  author: { id: 'user-1', name: 'Alice', avatarUrl: null },
  reactions: [],
  replies: [],
  ...overrides,
});

describe('NoteCard relative time localization', () => {
  const originalLanguage = i18next.resolvedLanguage;

  beforeEach(() => {
    // The component must not depend on the global Dayjs locale, which the app
    // only sets on the calendar and launches filter bar.
    dayjs.locale('en');
    i18next.resolvedLanguage = 'de';
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-09T12:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    dayjs.locale('en');
    i18next.resolvedLanguage = originalLanguage;
  });

  it('renders the note age in the selected UI language, not the global locale', () => {
    render(
      <NoteCard
        note={note()}
        campaignId="campaign-1"
        loadList={vi.fn()}
        onMutate={vi.fn()}
      />
    );

    expect(screen.getByText('vor 5 Minuten')).toBeTruthy();
    expect(dayjs.locale()).toBe('en');
  });
});
