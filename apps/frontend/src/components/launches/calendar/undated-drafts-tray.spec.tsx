import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

const h = vi.hoisted(() => ({
  posts: [] as any[],
  loading: false,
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
    fallback.replace('{{count}}', params?.count),
}));
vi.mock('@postmill-ai/helpers/utils/strip.html.validation', () => ({
  stripHtmlValidation: (_mode: string, content: string) => content,
}));
vi.mock('./context', () => ({
  useCalendar: () => ({ undatedPosts: h.posts, undatedLoading: h.loading }),
}));

import { UndatedDraftsTray } from './undated-drafts-tray';

describe('UndatedDraftsTray', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.loading = false;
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

  it('renders nothing when there are no undated drafts', () => {
    h.posts = [];
    const { container } = render(<UndatedDraftsTray />);
    expect(container.childNodes).toHaveLength(0);
  });
});
