import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import dayjs from 'dayjs';
import 'dayjs/locale/de';
import i18next from 'i18next';

vi.mock('swr', () => ({
  default: vi.fn(),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn(),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback?: string) => fallback ?? _key,
}));

vi.mock('./comment.composer', () => ({
  CommentComposer: () => <div data-testid="comment-composer" />,
}));

import useSWR from 'swr';
import { CommentThread } from './comment.thread';

const mockUseSWR = vi.mocked(useSWR);

const buildComment = (overrides: Record<string, unknown> = {}) => ({
  id: 'c1',
  postId: 'p1',
  integrationId: 'i1',
  platformCommentId: 'pc-c1',
  parentPlatformCommentId: null as null,
  authorId: 'author-1',
  authorName: 'John',
  authorUsername: 'john123',
  authorPicture: null as null,
  content: 'Great post!',
  likeCount: 0,
  replyCount: 0,
  likedByMe: false,
  isOwn: false,
  platformCreatedAt: '2026-03-07T12:00:00Z',
  ...overrides,
});

describe('CommentThread relative time localization', () => {
  const originalLanguage = i18next.resolvedLanguage;

  beforeEach(() => {
    dayjs.locale('en');
    i18next.resolvedLanguage = 'de';
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-09T12:00:00Z'));

    mockUseSWR.mockReturnValue({
      data: { comments: [buildComment()] },
      error: undefined,
      isLoading: false,
      isValidating: false,
      mutate: vi.fn(),
    } as unknown as ReturnType<typeof useSWR>);
  });

  afterEach(() => {
    vi.useRealTimers();
    dayjs.locale('en');
    i18next.resolvedLanguage = originalLanguage;
    vi.clearAllMocks();
  });

  it('renders the comment age in the selected UI language, not the global locale', () => {
    render(
      <CommentThread
        postId="p1"
        integrationId="i1"
        releaseId="r1"
        integrationName="Twitter"
      />
    );

    expect(screen.getByText(/vor 2 Tagen/)).toBeTruthy();
    expect(dayjs.locale()).toBe('en');
  });
});
