import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import dayjs from 'dayjs';
import 'dayjs/locale/de';
import i18next from 'i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockFetch = vi.fn();
const mockMutate = vi.fn();
const mockShow = vi.fn();
let editorProps: any;

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mockShow }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/frontend/components/shared/safe-content', () => ({
  SafeContent: () => <div>Note body</div>,
}));
vi.mock('@postmill-ai/frontend/components/ui/kebab-menu', () => ({
  KebabMenu: ({ items }: any) => (
    <div>
      {items.filter((item: any) => item.label).map((item: any) => (
        <button key={item.label} onClick={item.onClick}>{item.label}</button>
      ))}
    </div>
  ),
}));
vi.mock('@postmill-ai/frontend/components/campaigns/dashboard/discussion-editor', () => ({
  DiscussionEditor: (props: any) => {
    editorProps = props;
    return <div>Active editor</div>;
  },
}));

import { NoteCard } from './note-card';

const note = {
  id: 'note-1',
  content: '<p>Original</p>',
  createdById: 'user-1',
  parentId: null as null,
  pinned: false,
  resolvedAt: null as null,
  editedAt: null as null,
  createdAt: '2026-06-01T00:00:00.000Z',
  isOwn: true,
  author: null as null,
  reactions: [] as never[],
  replies: [] as never[],
};

beforeEach(() => {
  vi.clearAllMocks();
  editorProps = undefined;
});

describe('NoteCard editor submission results', () => {
  it('keeps a reply open and reports failure to the editor', async () => {
    render(<NoteCard note={note} campaignId="campaign-1" loadList={vi.fn()} onMutate={mockMutate} />);
    fireEvent.click(screen.getByRole('button', { name: 'Reply' }));
    mockFetch.mockResolvedValue({ ok: false });

    let result: boolean | void;
    await act(async () => {
      result = await editorProps.onSubmit('<p>Reply</p>');
    });

    expect(result).toBe(false);
    expect(screen.getByText('Active editor')).toBeTruthy();
    expect(mockMutate).not.toHaveBeenCalled();
  });

  it('keeps an edit open and reports failure to the editor', async () => {
    render(<NoteCard note={note} campaignId="campaign-1" loadList={vi.fn()} onMutate={mockMutate} />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    mockFetch.mockResolvedValue({ ok: false });

    let result: boolean | void;
    await act(async () => {
      result = await editorProps.onSubmit('<p>Edited</p>');
    });

    expect(result).toBe(false);
    expect(screen.getByText('Active editor')).toBeTruthy();
    expect(mockMutate).not.toHaveBeenCalled();
  });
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
        note={{
          ...note,
          createdAt: '2026-03-09T11:55:00Z',
          author: { id: 'user-1', name: 'Alice', avatarUrl: null },
        }}
        campaignId="campaign-1"
        loadList={vi.fn()}
        onMutate={vi.fn()}
      />
    );

    expect(screen.getByText('vor 5 Minuten')).toBeTruthy();
    expect(dayjs.locale()).toBe('en');
  });
});

describe('NoteCard author fallback', () => {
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
