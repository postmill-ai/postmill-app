import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import dayjs from 'dayjs';

const useCalendarMock = vi.fn();

vi.mock('./context', () => ({
  useCalendar: () => useCalendarMock(),
}));

vi.mock('./card', () => ({
  CalendarItem: ({ post }: any) => (
    <div data-testid="calendar-item">{post.content}</div>
  ),
}));

vi.mock('./helpers', () => ({
  usePostActions: () => ({
    editPost: () => vi.fn(),
    editTags: () => vi.fn(),
    deletePost: () => vi.fn(),
    deletePostFromPlatforms: () => vi.fn(),
    copyDebugJson: () => vi.fn(),
    openStatistics: () => vi.fn(),
    openMissingRelease: () => vi.fn(),
    openPostDetail: () => vi.fn(),
    changeColor: () => vi.fn(),
    retryPost: () => vi.fn(),
    reconnectChannel: () => vi.fn(),
    postAnalyticsDrawer: null as null,
  }),
}));

vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ id: 'user-1', isSuperAdmin: false }),
}));

vi.mock('@postmill-ai/frontend/components/layout/set.timezone', () => ({
  newDayjs: (...args: any[]) => (dayjs as any)(...args),
}));

vi.mock(
  '@postmill-ai/frontend/components/launches/helpers/isuscitizen.utils',
  () => ({
    isUSCitizen: () => false,
  })
);

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback?: string, params?: Record<string, string>) => {
    let text = fallback || key;
    Object.entries(params || {}).forEach(([name, value]) => {
      text = text
        .replaceAll(`{{${name}}}`, value)
        .replaceAll(`{${name}}`, value);
    });
    return text;
  },
}));

import { ListView } from './list.view';

function makePost(day: number) {
  return {
    id: `post-${day}`,
    group: `group-${day}`,
    content: `Post ${day}`,
    publishDate: new Date(2024, 0, day, 12, 0, 0),
    state: 'QUEUE',
    integration: {
      id: 'int-1',
      providerIdentifier: 'x',
      picture: '/x.png',
      name: 'X',
    },
    tags: [] as never[],
  };
}

function calendarValue(days = 8) {
  return {
    integrations: [] as never[],
    platformNames: {},
    campaigns: [] as never[],
    loading: false,
    posts: Array.from({ length: days }, (_, index) => makePost(index + 1)),
    listState: 'scheduled',
  };
}

function renderView(days = 8) {
  useCalendarMock.mockReturnValue(calendarValue(days));
  return render(<ListView />);
}

describe('ListView pagination', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('groups seven days per page', () => {
    renderView();

    expect(screen.getByText('Post 1')).toBeTruthy();
    expect(screen.getByText('Post 7')).toBeTruthy();
    expect(screen.queryByText('Post 8')).toBeNull();
    expect(screen.getByText('Page 1 of 2')).toBeTruthy();
  });

  it('renders accessible native Previous/Next controls with boundary state', () => {
    renderView();

    const previous = screen.getByRole('button', { name: 'Previous page' });
    const next = screen.getByRole('button', { name: 'Next page' });

    expect(previous.tagName).toBe('BUTTON');
    expect(next.tagName).toBe('BUTTON');
    expect(previous.getAttribute('type')).toBe('button');
    expect(next.getAttribute('type')).toBe('button');
    expect((previous as HTMLButtonElement).disabled).toBe(true);
    expect((next as HTMLButtonElement).disabled).toBe(false);

    next.focus();
    expect(document.activeElement).toBe(next);
  });

  it('advances to the next page and disables Next on the last page', () => {
    renderView();

    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));

    expect(screen.queryByText('Post 1')).toBeNull();
    expect(screen.getByText('Post 8')).toBeTruthy();
    expect(screen.getByText('Page 2 of 2')).toBeTruthy();

    const previous = screen.getByRole('button', {
      name: 'Previous page',
    }) as HTMLButtonElement;
    const next = screen.getByRole('button', {
      name: 'Next page',
    }) as HTMLButtonElement;
    expect(previous.disabled).toBe(false);
    expect(next.disabled).toBe(true);
  });

  it('returns to the previous page when Previous is activated', () => {
    renderView();

    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    fireEvent.click(screen.getByRole('button', { name: 'Previous page' }));

    expect(screen.getByText('Post 1')).toBeTruthy();
    expect(screen.queryByText('Post 8')).toBeNull();
    expect(screen.getByText('Page 1 of 2')).toBeTruthy();
  });

  it('steps from the visible page after the result set shrinks', () => {
    const { rerender } = renderView(22);

    for (let i = 0; i < 3; i++) {
      fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    }
    expect(screen.getByText('Page 4 of 4')).toBeTruthy();

    useCalendarMock.mockReturnValue(calendarValue(8));
    rerender(<ListView />);
    expect(screen.getByText('Page 2 of 2')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Previous page' }));
    expect(screen.getByText('Page 1 of 2')).toBeTruthy();
  });
});
