import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';
import 'dayjs/locale/de';
import i18next from 'i18next';

import { useInboxPreview, type InboxComment } from '../hooks/useInboxPreview';
import { InboxWidget } from './inbox.widget';

dayjs.extend(relativeTime);

const mockPush = vi.hoisted(() => vi.fn());

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (_key: string, fallback: string, vars?: Record<string, unknown>) =>
      vars
        ? fallback.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(vars[k] ?? ''))
        : fallback,
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn(),
}));

vi.mock('../hooks/useInboxPreview', () => ({
  useInboxPreview: vi.fn(),
}));

vi.mock('@postmill-ai/frontend/components/analytics/kit/channel-avatar', () => ({
  ChannelAvatar: ({ name, identifier }: { name?: string; identifier?: string }) => (
    <div data-testid="channel-avatar" data-name={name} data-identifier={identifier} />
  ),
}));

vi.mock('@postmill-ai/frontend/components/analytics/kit/states', () => ({
  TabSkeleton: () => <div data-testid="tab-skeleton">Loading</div>,
}));

vi.mock('@postmill-ai/frontend/components/ui/onboarding-empty-state', () => ({
  OnboardingEmptyState: () => <div data-testid="empty-state">Empty</div>,
}));

const mockUseInboxPreview = vi.mocked(useInboxPreview);

const makeComment = (overrides: Partial<InboxComment> = {}): InboxComment => ({
  id: `comment-${overrides.id ?? Math.random().toString(36).slice(2)}`,
  authorName: 'Author',
  authorPicture: null,
  content: 'Hello world',
  platformCreatedAt: new Date().toISOString(),
  post: {
    id: 'post-1',
    content: 'Post content',
    integration: {
      name: 'Test Channel',
      providerIdentifier: 'test-provider',
      providerName: 'Test Platform',
      picture: null,
    },
  },
  ...overrides,
});

describe('InboxWidget', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-06T12:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('renders a loading skeleton while inbox preview is loading', () => {
    mockUseInboxPreview.mockReturnValue({
      data: undefined,
      isLoading: true,
    } as ReturnType<typeof useInboxPreview>);

    render(<InboxWidget />);

    expect(screen.getByTestId('tab-skeleton')).toBeTruthy();
  });

  it('renders an onboarding empty state when there are no unread comments', () => {
    mockUseInboxPreview.mockReturnValue({
      data: { comments: [] },
      isLoading: false,
    } as ReturnType<typeof useInboxPreview>);

    render(<InboxWidget />);
    expect(screen.getByTestId('empty-state')).toBeTruthy();
  });

  it('renders unread count, author, content, time and channel for each comment', () => {
    const comments = [
      makeComment({
        id: '1',
        authorName: 'Alice',
        content: 'First comment',
        platformCreatedAt: '2026-07-06T11:59:55.000Z',
      }),
      makeComment({
        id: '2',
        authorName: 'Bob',
        content: 'Second comment',
        platformCreatedAt: '2026-07-06T11:59:50.000Z',
        post: {
          id: 'post-2',
          content: null,
          integration: null,
        },
      }),
    ];

    mockUseInboxPreview.mockReturnValue({
      data: { comments },
      isLoading: false,
    } as ReturnType<typeof useInboxPreview>);

    render(<InboxWidget />);

    expect(screen.getByText('2 unread')).toBeTruthy();
    expect(screen.getByText('Alice')).toBeTruthy();
    expect(screen.getByText('Bob')).toBeTruthy();
    expect(screen.getByText('First comment')).toBeTruthy();
    expect(screen.getByText('Second comment')).toBeTruthy();
    expect(screen.getAllByText(/a few seconds ago/)).toHaveLength(2);
    expect(screen.getByText('Test Platform · Test Channel')).toBeTruthy();
    expect(screen.queryByText('No channel')).toBeNull();
  });

  it('truncates long comment content with an ellipsis', () => {
    const longContent = 'a'.repeat(80);
    const comments = [
      makeComment({
        id: '3',
        content: longContent,
      }),
    ];

    mockUseInboxPreview.mockReturnValue({
      data: { comments },
      isLoading: false,
    } as ReturnType<typeof useInboxPreview>);

    render(<InboxWidget />);

    expect(screen.getByText(`${'a'.repeat(60)}…`)).toBeTruthy();
  });

  it('shows the true unread total and the preview hint when the API has more', () => {
    const comments = Array.from({ length: 4 }, (_, i) =>
      makeComment({ id: `c-${i}`, authorName: `User ${i}`, content: `Comment ${i}` })
    );

    mockUseInboxPreview.mockReturnValue({
      data: { comments, nextCursor: 'next-page' },
      isLoading: false,
    } as ReturnType<typeof useInboxPreview>);

    render(<InboxWidget unreadCount={10} />);

    expect(screen.getByText('10 unread')).toBeTruthy();
    expect(screen.getByText('showing 4')).toBeTruthy();
  });

  it('hides the preview hint when the preview contains the last unread comments', () => {
    const comments = Array.from({ length: 4 }, (_, i) =>
      makeComment({ id: `c-${i}`, authorName: `User ${i}`, content: `Comment ${i}` })
    );

    mockUseInboxPreview.mockReturnValue({
      data: { comments },
      isLoading: false,
    } as ReturnType<typeof useInboxPreview>);

    render(<InboxWidget unreadCount={4} />);

    expect(screen.getByText('4 unread')).toBeTruthy();
    expect(screen.queryByText('showing 4')).toBeNull();
  });

  it('opens that reply in the inbox when a comment row is clicked', () => {
    const comments = [
      makeComment({ id: '4', authorName: 'Charlie', content: 'Click me' }),
    ];

    mockUseInboxPreview.mockReturnValue({
      data: { comments },
      isLoading: false,
    } as ReturnType<typeof useInboxPreview>);

    render(<InboxWidget />);

    fireEvent.click(screen.getByText('Charlie').closest('button')!);
    expect(mockPush).toHaveBeenCalledTimes(1);
    // Unread-filtered so the target reply is on page one, plus the id to highlight.
    expect(mockPush).toHaveBeenCalledWith('/replies?unreadOnly=true&comment=4');
  });

  it('renders comment ages in the selected UI language, not the global locale', () => {
    const originalLanguage = i18next.resolvedLanguage;
    dayjs.locale('en');
    i18next.resolvedLanguage = 'de';
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-09T12:00:00Z'));

    try {
      mockUseInboxPreview.mockReturnValue({
        data: {
          comments: [
            makeComment({
              id: 'localized',
              platformCreatedAt: '2026-03-09T11:55:00Z',
            }),
          ],
        },
        isLoading: false,
      } as ReturnType<typeof useInboxPreview>);

      render(<InboxWidget />);

      expect(screen.getByText('vor 5 Minuten')).toBeTruthy();
      expect(dayjs.locale()).toBe('en');
    } finally {
      vi.useRealTimers();
      dayjs.locale('en');
      i18next.resolvedLanguage = originalLanguage;
    }
  });
});
