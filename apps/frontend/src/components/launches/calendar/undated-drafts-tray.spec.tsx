import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

const h = vi.hoisted(() => ({
  posts: [] as any[],
  loading: false,
  limitReached: false,
  error: null as Error | null,
  reload: vi.fn(),
  push: vi.fn(),
  dragItem: undefined as any,
}));

vi.mock('react-dnd', () => ({
  useDrag: (spec: any) => {
    h.dragItem = spec().item;
    return [{ opacity: 1 }, vi.fn()];
  },
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: h.push }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, params?: any) =>
    fallback.replace(/\{\{(\w+)\}\}/g, (_match, key) =>
      String(params?.[key] ?? '')
    ),
}));
vi.mock('@postmill-ai/helpers/utils/strip.html.validation', () => ({
  stripHtmlValidation: (_mode: string, content: string) => content,
}));
vi.mock('./context', () => ({
  useCalendar: () => ({
    undatedPosts: h.posts,
    undatedLoading: h.loading,
    undatedLimitReached: h.limitReached,
    undatedError: h.error,
    reloadUndatedDrafts: h.reload,
  }),
}));

import { UndatedDraftsTray } from './undated-drafts-tray';

describe('UndatedDraftsTray', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.loading = false;
    h.limitReached = false;
    h.error = null;
    h.dragItem = undefined;
    h.posts = [
      {
        id: 'post-1',
        group: 'group-1',
        content: 'Draft text',
        integration: null,
      },
    ];
  });

  it('lists draggable drafts and opens the existing composer route', () => {
    render(<UndatedDraftsTray />);

    expect(screen.getByText('Drafts without a date (1)')).toBeTruthy();
    expect(screen.getByText('Draft text')).toBeTruthy();
    expect(screen.getByText('No channel')).toBeTruthy();
    expect(h.dragItem).toEqual({
      id: 'post-1',
      interval: false,
      undated: true,
    });

    fireEvent.click(screen.getByText('Draft text'));
    expect(h.push).toHaveBeenCalledWith('/posts/post/group-1');
  });

  it('shows that more drafts exist when the endpoint limit is reached', () => {
    h.posts = Array.from({ length: 100 }, (_, index) => ({
      id: `post-${index}`,
      group: `group-${index}`,
      content: 'Draft text',
      integration: null,
    }));
    h.limitReached = true;
    render(<UndatedDraftsTray />);

    expect(screen.getByText('Drafts without a date (100+)')).toBeTruthy();
  });

  it('renders nothing when there are no undated drafts', () => {
    h.posts = [];
    const { container } = render(<UndatedDraftsTray />);
    expect(container.childNodes).toHaveLength(0);
  });

  it('shows a draft-specific error with a retry when the request fails', () => {
    h.posts = [];
    h.error = new Error('could_not_load_undated_drafts');
    render(<UndatedDraftsTray />);

    expect(screen.getByText("Couldn't load undated drafts")).toBeTruthy();
    expect(screen.getByText('Check your connection and retry')).toBeTruthy();

    fireEvent.click(screen.getByText('Retry'));
    expect(h.reload).toHaveBeenCalledTimes(1);
  });

  it('keeps the error visible instead of rendering a misleading empty tray', () => {
    h.posts = [];
    h.error = new Error('could_not_load_undated_drafts');
    const { container } = render(<UndatedDraftsTray />);

    expect(container.childNodes).toHaveLength(1);
    expect(screen.queryByText(/Drafts without a date \(/)).toBeNull();
  });
});
