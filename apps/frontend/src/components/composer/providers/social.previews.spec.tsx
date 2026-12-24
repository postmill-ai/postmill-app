import React from 'react';
import type { Post } from '@prisma/client';
import { cleanup, render, screen } from '@testing-library/react';
import dayjs from 'dayjs';
import { FC } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IntegrationContext } from '@postmill-ai/frontend/components/launches/helpers/use.integration';
import { FacebookPreview } from './facebook/facebook.preview';
import { InstagramPreview } from './instagram/instagram.preview';
import { LinkedinPreview } from './linkedin/linkedin.preview';

const isUSMock = vi.hoisted(() => vi.fn());

vi.mock('@postmill-ai/frontend/components/launches/helpers/isuscitizen.utils', () => ({
  isUSCitizen: isUSMock,
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, params?: Record<string, unknown>) =>
    fallback.replace(/\{\{(\w+)\}\}/g, (_match, key) => String(params?.[key] ?? '')),
}));

vi.mock('@postmill-ai/react/helpers/use.media.directory', () => ({
  useMediaDirectory: () => ({ set: (path: string) => path }),
}));

vi.mock('@postmill-ai/react/helpers/video.or.image', () => ({
  VideoOrImage: () => <div data-testid="preview-media" />,
}));

vi.mock('@postmill-ai/frontend/components/shared/safe-content', () => ({
  SafeContent: ({ content }: { content: string }) => (
    <div dangerouslySetInnerHTML={{ __html: content }} />
  ),
}));

vi.mock('@postmill-ai/frontend/components/ui/slider.component', () => ({
  SliderComponent: ({ list }: { list: React.ReactNode[] }) => <div>{list}</div>,
}));

const integration = {
  id: 'channel-1',
  identifier: 'facebook',
  name: 'Postmill AI',
  picture: '/avatar.png',
} as any;

const value = [
  { id: 'post-1', content: 'Main post', image: [] as never[] },
  { id: 'comment-1', content: 'Follow-up comment', image: [] },
];

const preview = (
  Component: FC<{ maximumCharacters?: number }>,
  date: dayjs.Dayjs,
  postState: Post['state'] = 'QUEUE'
) => (
  <IntegrationContext.Provider
    value={{
      date,
      postState,
      integration,
      allIntegrations: [integration],
      value,
    }}
  >
    <Component maximumCharacters={10000} />
  </IntegrationContext.Provider>
);

const cases = [
  {
    name: 'Facebook',
    Component: FacebookPreview,
    fabricated: ['30m', '9h', 'You & 12 other', '20 Comments', '2'],
    actions: ['Like', 'Comments', 'Share', 'Reply'],
  },
  {
    name: 'LinkedIn',
    Component: LinkedinPreview,
    fabricated: [
      '30m',
      '2,871 followers',
      '88',
      '4 Comments',
      '8 Reposts',
      '• 1st',
      '19',
      '1 reply',
    ],
    actions: ['Like', 'Comments', 'Repost', 'Send', 'Reply'],
  },
  {
    name: 'Instagram',
    Component: InstagramPreview,
    fabricated: ['121', '32', '30m', '8 Likes'],
    actions: ['Reply'],
  },
];

describe.each(cases)('$name preview', ({ Component, fabricated, actions }) => {
  beforeEach(() => {
    isUSMock.mockReturnValue(true);
  });

  afterEach(() => {
    cleanup();
  });

  it('shows the scheduled date', () => {
    render(preview(Component, dayjs('2026-11-20T10:00:00')));
    expect(screen.getByText('Scheduled · Nov 20 at 10:00 AM')).toBeTruthy();
  });

  it('updates when the composer date changes', () => {
    const view = (date: dayjs.Dayjs) => preview(Component, date);
    const { rerender } = render(view(dayjs('2026-11-20T10:00:00')));

    rerender(view(dayjs('2026-11-21T16:05:00')));

    expect(screen.getByText('Scheduled · Nov 21 at 04:05 PM')).toBeTruthy();
    expect(screen.queryByText('Scheduled · Nov 20 at 10:00 AM')).toBeNull();
  });

  it.each([
    { postState: 'DRAFT' as Post['state'], expected: 'Draft' },
    {
      postState: 'PUBLISHED' as Post['state'],
      expected: 'Published · Nov 20 at 10:00 AM',
    },
  ])('shows $expected for $postState posts', ({ postState, expected }) => {
    render(preview(Component, dayjs('2026-11-20T10:00:00'), postState));
    expect(screen.getByText(expected)).toBeTruthy();
  });

  it('does not invent engagement or relative times on posts and comments', () => {
    render(preview(Component, dayjs('2026-11-20T10:00:00')));

    for (const text of fabricated) {
      expect(screen.queryByText(text, { exact: true })).toBeNull();
    }
  });

  it('retains number-free action chrome', () => {
    render(preview(Component, dayjs('2026-11-20T10:00:00')));

    for (const action of actions) {
      expect(screen.getAllByText(action, { exact: true }).length).toBeGreaterThan(0);
    }
  });
});
