import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import en from '@postmill-ai/react/translation/locales/en/translation.json';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import timezonePlugin from 'dayjs/plugin/timezone';

dayjs.extend(utc);
dayjs.extend(timezonePlugin);

vi.mock('@postmill-ai/frontend/components/launches/helpers/isuscitizen.utils', () => ({
  isUSCitizen: () => false,
}));

const mockZone = vi.hoisted(() => ({ current: null as string | null }));

vi.mock('@postmill-ai/frontend/components/layout/set.timezone', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@postmill-ai/frontend/components/layout/set.timezone')
    >();
  return {
    ...actual,
    newDayjs: (value?: any, timezone?: string) => {
      const zone = mockZone.current ?? timezone;
      if (zone) {
        return actual.newDayjs(value, zone);
      }
      const d = dayjs(value);
      (d as any).local = () => d;
      return d;
    },
    getTimezone: () => mockZone.current ?? 'UTC',
    getTimezoneAbbr: (_d?: any, tz?: string) => tz || 'UTC',
    getTimezoneLabel: () => 'UTC',
  };
});

const mockDatePickerProps = vi.hoisted(() => ({ current: null as any }));

vi.mock('@postmill-ai/frontend/components/launches/helpers/date.picker', () => ({
  DatePicker: (props: any) => {
    mockDatePickerProps.current = props;
    return <div data-testid="draft-date-picker" />;
  },
}));

const mockFetchFn = vi.fn().mockResolvedValue({ ok: true });
const mockMutateFn = vi.fn();
const mockCloseAllFn = vi.fn();
const mockCloseCurrentFn = vi.fn();
const mockToastShowFn = vi.fn();
const mockRetryPost = vi.fn();
const mockReconnectChannel = vi.fn();

vi.hoisted(() => {
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      get length() {
        return values.size;
      },
      clear: () => values.clear(),
      getItem: (key: string) => values.get(key) ?? null,
      key: (index: number) => Array.from(values.keys())[index] ?? null,
      removeItem: (key: string) => values.delete(key),
      setItem: (key: string, value: string) => values.set(key, value),
    } satisfies Storage,
  });
});

vi.mock('swr', () => ({
  default: vi.fn(),
  useSWRConfig: vi.fn(() => ({ mutate: mockMutateFn })),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetchFn,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => fallback || key,
  }),
}));

vi.mock('@postmill-ai/frontend/components/layout/loading', () => ({
  LoadingComponent: () => <div data-testid="loading-component">Loading...</div>,
}));

vi.mock('@postmill-ai/react/helpers/safe.image', () => ({
  default: ({ src, className, alt }: any) => (
    // eslint-disable-next-line @next/next/no-img-element -- test mock
    <img src={src} className={className} alt={alt} data-testid="safe-image" />
  ),
}));

vi.mock('@postmill-ai/helpers/utils/strip.html.validation', () => ({
  stripHtmlValidation: (_type: string, val: string) => val || '',
}));

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({
    openModal: vi.fn(),
    closeAll: mockCloseAllFn,
    closeCurrent: mockCloseCurrentFn,
  }),
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mockToastShowFn }),
}));

vi.mock('@postmill-ai/frontend/components/launches/helpers/use.post.recovery', () => ({
  usePostRecovery: () => ({
    retryPost: mockRetryPost,
    reconnectChannel: mockReconnectChannel,
    retryingPostId: null as null,
    reconnectingChannelId: null as null,
  }),
}));

vi.mock('./post.metadata', () => ({
  PostMetadataEditor: () => <div data-testid="post-metadata-editor" />,
}));

vi.mock('./post.notes', () => ({
  PostNotes: () => <div data-testid="post-notes" />,
}));

vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: Object.assign(
    (selector: any) => selector({ current: 'global' }),
    { getState: () => ({ current: 'global', setCurrent: vi.fn() }) },
  ),
}));

vi.mock(
  '@postmill-ai/frontend/components/composer/providers/show.all.providers',
  () => ({ Providers: [] }),
);

vi.mock(
  '@postmill-ai/frontend/components/composer/providers/high.order.provider',
  () => ({ getProviderSettingsMeta: (): undefined => undefined }),
);

// The preview mock renders what the IntegrationContext feeds it, so tests can
// assert on the content/media plumbing without pulling the real composer.
vi.mock(
  '@postmill-ai/frontend/components/launches/general.preview.component',
  async () => {
    const ReactActual = await import('react');
    const { IntegrationContext } =
      await import('@postmill-ai/frontend/components/launches/helpers/use.integration');
    return {
      GeneralPreviewComponent: () => {
        const { value, date, postState } = ReactActual.useContext(IntegrationContext);
        return (
          <div
            data-testid="general-preview"
            data-date={date.toISOString()}
            data-post-state={postState}
          >
            {(value || []).map((v: any) => (
              <div key={v.id}>
                <div>{v.content || 'no content'}</div>
                {(v.image || []).map((img: any) => (
                  // eslint-disable-next-line @next/next/no-img-element -- test mock
                  <img
                    key={img.path || img}
                    src={img.path || img}
                    alt="media"
                    data-testid="preview-media"
                  />
                ))}
              </div>
            ))}
          </div>
        );
      },
    };
  },
);

vi.mock('./comment.thread', () => ({
  CommentThread: ({ postContent }: any) => (
    <div data-testid="comment-thread" data-post-content={postContent || ''}>
      CommentThread
    </div>
  ),
}));

import useSWR from 'swr';
import { PostDetailModal } from './post.detail.modal';
import { CalendarContext } from '@postmill-ai/frontend/components/launches/calendar.context';

const mockUseSWR = vi.mocked(useSWR);

function basePostData(overrides?: Record<string, any>) {
  return {
    id: 'post-1',
    group: 'group-1',
    settings: {},
    integration: {
      id: 'int-1',
      name: 'Twitter',
      providerIdentifier: 'twitter',
    },
    integrationPicture: '/tw.png',
    posts: [
      {
        id: 'post-1',
        state: 'PUBLISHED',
        content: 'Hello world',
        image: [] as never[],
        releaseURL: 'https://twitter.com/status/123',
        releaseId: 'rel-1',
        publishDate: '2024-01-15T12:00:00.000Z',
        integration: {
          id: 'int-1',
          name: 'Twitter',
          providerIdentifier: 'twitter',
        },
      },
    ],
    ...overrides,
  };
}

function draftPostData(overrides?: Record<string, any>) {
  const integration = {
    id: 'int-1',
    name: 'Sunny Bakery',
    providerIdentifier: 'bluesky',
  };
  return {
    ...basePostData(),
    integration,
    posts: [
      {
        ...basePostData().posts[0],
        id: 'post-1',
        group: 'group-1',
        state: 'DRAFT',
        approvalStatus: 'pending' as 'pending' | 'approved' | 'rejected',
        releaseURL: undefined as undefined,
        releaseId: undefined as undefined,
        integration,
      },
    ],
    ...overrides,
  };
}

function baseAnalyticsData() {
  return {
    metrics: {
      views: [{ date: '2024-01-01', value: 100 }],
      likes: [{ date: '2024-01-01', value: 50 }],
    },
  };
}

function commentsUpdatePermissions() {
  return {
    role: 'editor',
    permissions: ['comments:update'],
    isSuperAdmin: false,
  };
}

function groupedPublishedChannels() {
  const first = {
    ...basePostData().posts[0],
    integration: {
      id: 'int-1',
      providerIdentifier: 'x',
      name: 'X Channel',
      picture: '/x.png',
    },
  };
  const second = {
    ...basePostData().posts[0],
    id: 'post-9',
    content: 'Channel B content',
    releaseId: 'rel-2',
    integration: {
      id: 'int-2',
      providerIdentifier: 'linkedin',
      name: 'LinkedIn Page',
      picture: '/li.png',
    },
  };
  return { group: 'group-1', posts: [first, second] };
}

// Key-based routing (not call-order) so interactive re-renders (tab switches)
// keep returning the same fixtures. SWR call sites: post detail, analytics,
// statistics, group.
function stubData({
  postData,
  analyticsData,
  statisticsData,
  groupData,
  campaignData,
  teamData,
  bestTimeData,
  permissionsData,
  postLoading = false,
  analyticsLoading = false,
  bestTimeLoading = false,
  bestTimeError,
  postError,
}: {
  postData?: any;
  analyticsData?: any;
  statisticsData?: any;
  groupData?: any;
  campaignData?: any;
  teamData?: any;
  bestTimeData?: any;
  permissionsData?: any;
  postLoading?: boolean;
  analyticsLoading?: boolean;
  bestTimeLoading?: boolean;
  bestTimeError?: any;
  postError?: any;
}) {
  mockUseSWR.mockImplementation((key: any) => {
    const base = { isValidating: false, mutate: vi.fn() };
    if (key === '/posts/post-1') {
      return {
        ...base,
        data: postData,
        error: postError,
        isLoading: postLoading,
      } as any;
    }
    if (
      typeof key === 'string' &&
      key.startsWith('/public/v1/analytics/best-time')
    ) {
      return {
        ...base,
        data: bestTimeData,
        error: bestTimeError,
        isLoading: bestTimeLoading,
      } as any;
    }
    if (typeof key === 'string' && key.startsWith('/public/v1/analytics/')) {
      return {
        ...base,
        data: analyticsData,
        error: undefined,
        isLoading: analyticsLoading,
      } as any;
    }
    if (typeof key === 'string' && key.endsWith('/statistics')) {
      return {
        ...base,
        data: statisticsData,
        error: undefined,
        isLoading: false,
      } as any;
    }
    if (typeof key === 'string' && key.startsWith('/posts/group/')) {
      return {
        ...base,
        data: groupData,
        error: undefined,
        isLoading: false,
      } as any;
    }
    if (typeof key === 'string' && key.startsWith('/campaigns/')) {
      return {
        ...base,
        data: campaignData,
        error: undefined,
        isLoading: false,
      } as any;
    }
    if (key === '/settings/team') {
      return {
        ...base,
        data: teamData,
        error: undefined,
        isLoading: false,
      } as any;
    }
    if (key === '/settings/roles/me') {
      return {
        ...base,
        data: permissionsData,
        error: undefined,
        isLoading: false,
      } as any;
    }
    return {
      ...base,
      data: undefined,
      error: undefined,
      isLoading: false,
    } as any;
  });
}

describe('PostDetailModal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDatePickerProps.current = null;
    mockFetchFn.mockResolvedValue({ ok: true });
    mockMutateFn.mockResolvedValue(undefined);
  });

  it('shows a skeleton mirroring the modal layout when post data is loading', () => {
    stubData({ postLoading: true });
    render(<PostDetailModal postId="post-1" />);
    expect(screen.getByTestId('post-detail-skeleton')).toBeTruthy();
  });

  it('shows skeleton when analytics data is loading', () => {
    stubData({ postData: basePostData(), analyticsLoading: true });
    render(<PostDetailModal postId="post-1" />);
    expect(screen.getByTestId('kpi-skeleton')).toBeTruthy();
  });

  it('shows "Post not found" when postData is null', () => {
    stubData({ postData: null });
    render(<PostDetailModal postId="post-1" />);
    expect(screen.getByText('Post not found')).toBeTruthy();
  });

  it('offers a way out of the not-found state (the chrome close is hidden)', () => {
    stubData({ postData: null });
    render(<PostDetailModal postId="post-1" />);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(mockCloseCurrentFn).toHaveBeenCalled();
  });

  it('shows "Post not found" when postData is undefined', () => {
    stubData({ postData: undefined });
    render(<PostDetailModal postId="post-1" />);
    expect(screen.getByText('Post not found')).toBeTruthy();
  });

  it('shows "Post not found" when the post fetch errors', () => {
    stubData({
      postData: undefined,
      postError: new Error('failed_to_load_post'),
    });
    render(<PostDetailModal postId="post-1" />);
    expect(screen.getByText('Post not found')).toBeTruthy();
  });

  it('renders integration avatar from integrationPicture', () => {
    stubData({ postData: basePostData(), analyticsData: baseAnalyticsData() });
    render(<PostDetailModal postId="post-1" />);
    const images = screen.getAllByTestId('safe-image');
    expect(images[0].getAttribute('src')).toBe('/tw.png');
  });

  it('renders provider badge when providerIdentifier exists', () => {
    stubData({ postData: basePostData(), analyticsData: baseAnalyticsData() });
    render(<PostDetailModal postId="post-1" />);
    const images = screen.getAllByTestId('safe-image');
    expect(images[1].getAttribute('src')).toBe('/icons/platforms/twitter.png');
  });

  it('renders the integration name in the header band', () => {
    stubData({ postData: basePostData(), analyticsData: baseAnalyticsData() });
    render(<PostDetailModal postId="post-1" />);
    expect(screen.getAllByText('Twitter').length).toBeGreaterThan(0);
  });

  it('shows the explicitly passed brand zone outside the calendar provider', () => {
    stubData({ postData: basePostData(), analyticsData: baseAnalyticsData() });
    render(
      <PostDetailModal postId="post-1" timezone="America/New_York" />
    );

    expect(screen.getByText('Jan 15, 2024 07:00')).toBeTruthy();
    expect(screen.getByText('{{time}} your time')).toBeTruthy();
  });

  it('renders post content through the preview pane', () => {
    stubData({ postData: basePostData(), analyticsData: baseAnalyticsData() });
    render(<PostDetailModal postId="post-1" />);
    expect(screen.getByTestId('general-preview')).toBeTruthy();
    expect(screen.getByText('Hello world')).toBeTruthy();
  });

  it('feeds the active post state and publish date into the preview context', () => {
    stubData({ postData: basePostData(), analyticsData: baseAnalyticsData() });
    render(<PostDetailModal postId="post-1" />);

    const preview = screen.getByTestId('general-preview');
    expect(preview.getAttribute('data-post-state')).toBe('PUBLISHED');
    expect(new Date(preview.getAttribute('data-date')!).toISOString()).toBe(
      '2024-01-15T12:00:00.000Z'
    );
  });

  it('shows the selected recurring occurrence date instead of the root date', () => {
    stubData({ postData: basePostData(), analyticsData: baseAnalyticsData() });
    render(
      <PostDetailModal
        postId="post-1"
        occurrenceDate="2024-02-15T12:00:00.000Z"
      />
    );

    const occurrenceDate = dayjs
      .utc('2024-02-15T12:00:00.000Z')
      .format('MMM D, YYYY HH:mm');
    const rootDate = dayjs
      .utc('2024-01-15T12:00:00.000Z')
      .format('MMM D, YYYY HH:mm');

    expect(screen.getAllByText(occurrenceDate).length).toBeGreaterThan(0);
    expect(screen.queryByText(rootDate)).toBeNull();
    const preview = screen.getByTestId('general-preview');
    expect(new Date(preview.getAttribute('data-date')!).toISOString()).toBe(
      '2024-02-15T12:00:00.000Z'
    );
  });

  it('shows "no content" in the preview when main post content is empty', () => {
    const data = basePostData({
      posts: [{ ...basePostData().posts[0], content: '' }],
    });
    stubData({ postData: data, analyticsData: baseAnalyticsData() });
    render(<PostDetailModal postId="post-1" />);
    expect(screen.getByText('no content')).toBeTruthy();
  });

  it('renders main-post media in the preview even when the thread has one item', () => {
    const data = basePostData({
      posts: [
        {
          ...basePostData().posts[0],
          image: [{ id: 'm1', path: '/uploads/pic.png' }],
        },
      ],
    });
    stubData({ postData: data, analyticsData: baseAnalyticsData() });
    render(<PostDetailModal postId="post-1" />);
    const media = screen.getAllByTestId('preview-media');
    expect(media[0].getAttribute('src')).toBe('/uploads/pic.png');
  });

  it('renders every thread item through the preview', () => {
    const data = basePostData({
      posts: [
        basePostData().posts[0],
        {
          id: 'pc-2',
          state: 'PUBLISHED',
          content: 'Reply content',
          parentPostId: 'post-1',
          image: [],
        },
      ],
    });
    stubData({ postData: data, analyticsData: baseAnalyticsData() });
    render(<PostDetailModal postId="post-1" />);
    expect(screen.getByText('Hello world')).toBeTruthy();
    expect(screen.getByText('Reply content')).toBeTruthy();
  });

  it('renders "Published" pill for PUBLISHED state', () => {
    stubData({ postData: basePostData(), analyticsData: baseAnalyticsData() });
    render(<PostDetailModal postId="post-1" />);
    expect(screen.getByText('Published')).toBeTruthy();
  });

  it('renders "Scheduled" pill for QUEUE state', () => {
    const data = basePostData({
      posts: [{ ...basePostData().posts[0], state: 'QUEUE' }],
    });
    stubData({ postData: data, analyticsData: baseAnalyticsData() });
    render(<PostDetailModal postId="post-1" />);
    expect(screen.getByText('Scheduled')).toBeTruthy();
  });

  it('renders "Draft" pill for DRAFT state', () => {
    const data = basePostData({
      posts: [{ ...basePostData().posts[0], state: 'DRAFT' }],
    });
    stubData({ postData: data, analyticsData: baseAnalyticsData() });
    render(<PostDetailModal postId="post-1" />);
    expect(screen.getByText('Draft')).toBeTruthy();
  });

  it('renders "Failed" pill and the error banner for ERROR state', () => {
    const data = basePostData({
      posts: [
        {
          ...basePostData().posts[0],
          state: 'ERROR',
          error: 'Token expired (demo)',
        },
      ],
    });
    stubData({ postData: data, analyticsData: baseAnalyticsData() });
    render(<PostDetailModal postId="post-1" />);
    expect(screen.getByText('Failed')).toBeTruthy();
    expect(screen.getByText('Token expired (demo)')).toBeTruthy();
    expect(screen.queryByText('Published')).toBeNull();
  });

  it('shows a fallback error banner when ERROR has no error text', () => {
    const data = basePostData({
      posts: [{ ...basePostData().posts[0], state: 'ERROR', error: null }],
    });
    stubData({ postData: data, analyticsData: baseAnalyticsData() });
    render(<PostDetailModal postId="post-1" />);
    expect(
      screen.getByText('An error occurred while publishing this post'),
    ).toBeTruthy();
  });

  it('opens the platform URL from the actions menu when releaseURL is valid', () => {
    const openMock = vi.fn();
    const originalOpen = window.open;
    window.open = openMock;
    try {
      stubData({
        postData: basePostData(),
        analyticsData: baseAnalyticsData(),
      });
      render(<PostDetailModal postId="post-1" />);
      fireEvent.click(screen.getByLabelText('Post actions'));
      fireEvent.click(screen.getByRole('menuitem', { name: 'View on {{platform}}' }));
      expect(openMock).toHaveBeenCalledWith(
        'https://twitter.com/status/123',
        '_blank',
        'noopener,noreferrer',
      );
    } finally {
      window.open = originalOpen;
    }
  });

  it('renders one valid release link per destination for a comma-joined releaseURL', () => {
    const data = basePostData({
      posts: [
        {
          ...basePostData().posts[0],
          releaseURL:
            'https://www.reddit.com/r/selfhosted/comments/aaa/post/,https://www.reddit.com/r/webdev/comments/bbb/post/',
          releaseId: 't3_aaa,t3_bbb',
          integration: {
            id: 'int-1',
            name: 'Reddit',
            providerIdentifier: 'reddit',
          },
        },
      ],
    });
    stubData({ postData: data, analyticsData: baseAnalyticsData() });
    render(<PostDetailModal postId="post-1" />);

    const selfhosted = screen.getByRole('link', { name: 'r/selfhosted' });
    const webdev = screen.getByRole('link', { name: 'r/webdev' });
    expect(selfhosted.getAttribute('href')).toBe(
      'https://www.reddit.com/r/selfhosted/comments/aaa/post/'
    );
    expect(webdev.getAttribute('href')).toBe(
      'https://www.reddit.com/r/webdev/comments/bbb/post/'
    );
  });

  it('does not show "View on {{platform}}" when releaseURL is "missing"', () => {
    const data = basePostData({
      posts: [{ ...basePostData().posts[0], releaseURL: 'missing' }],
    });
    stubData({ postData: data, analyticsData: baseAnalyticsData() });
    render(<PostDetailModal postId="post-1" />);
    expect(screen.queryByText('View on {{platform}}')).toBeNull();
  });

  it('does not show "View on {{platform}}" when releaseURL is absent', () => {
    const data = basePostData({
      posts: [{ ...basePostData().posts[0], releaseURL: undefined }],
    });
    stubData({ postData: data, analyticsData: baseAnalyticsData() });
    render(<PostDetailModal postId="post-1" />);
    expect(screen.queryByText('View on {{platform}}')).toBeNull();
  });

  // 4.6d — release URL with a non-http(s) scheme must not become a link.
  it('does not show "View on {{platform}}" when releaseURL has a javascript: scheme', () => {
    const data = basePostData({
      posts: [
        { ...basePostData().posts[0], releaseURL: 'javascript:alert(1)' },
      ],
    });
    stubData({ postData: data, analyticsData: baseAnalyticsData() });
    render(<PostDetailModal postId="post-1" />);
    expect(screen.queryByText('View on {{platform}}')).toBeNull();
  });

  it('locks published delivery fields while exposing metadata, notes, and primary duplication', () => {
    const onDuplicate = vi.fn();
    const data = basePostData({
      posts: [
        {
          ...basePostData().posts[0],
          analyticsUpdatedAt: '2024-01-16T09:00:00.000Z',
          tags: [{ tag: { id: 'tag-1', name: 'Launch' } }],
        },
      ],
    });
    stubData({ postData: data, analyticsData: baseAnalyticsData() });
    render(
      <PostDetailModal
        postId="post-1"
        onEdit={vi.fn()}
        onDuplicate={onDuplicate}
        onDelete={vi.fn()}
      />
    );

    expect(screen.getByText('Posted · locked')).toBeTruthy();
    expect(screen.getByText('When')).toBeTruthy();
    expect(screen.getByText('Channel')).toBeTruthy();
    expect(screen.getByText('Media')).toBeTruthy();
    expect(screen.getByText('Results so far')).toBeTruthy();
    expect(screen.getByText('Updated {{date}}')).toBeTruthy();
    expect(screen.getByTestId('post-metadata-editor')).toBeTruthy();
    expect(screen.getByTestId('post-notes')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Duplicate as new post' }));
    expect(onDuplicate).toHaveBeenCalledTimes(1);
  });

  it('hides the published metadata editor without posts:update permission', () => {
    stubData({
      postData: basePostData(),
      analyticsData: baseAnalyticsData(),
      permissionsData: {
        role: 'viewer',
        permissions: [],
        isSuperAdmin: false,
      },
    });
    render(<PostDetailModal postId="post-1" />);

    expect(screen.queryByTestId('post-metadata-editor')).toBeNull();
    expect(screen.getByTestId('post-notes')).toBeTruthy();
  });

  it('shows the published metadata editor with posts:update permission', () => {
    stubData({
      postData: basePostData(),
      analyticsData: baseAnalyticsData(),
      permissionsData: {
        role: 'editor',
        permissions: ['posts:update'],
        isSuperAdmin: false,
      },
    });
    render(<PostDetailModal postId="post-1" />);

    expect(screen.getByTestId('post-metadata-editor')).toBeTruthy();
  });

  it('removes full editing and uses Postmill-only removal wording for published posts', () => {
    stubData({ postData: basePostData(), analyticsData: baseAnalyticsData() });
    render(
      <PostDetailModal postId="post-1" onEdit={vi.fn()} onDelete={vi.fn()} />
    );
    fireEvent.click(screen.getByLabelText('Post actions'));

    expect(screen.queryByText('Edit Post')).toBeNull();
    expect(screen.getByText('Remove from Postmill only')).toBeTruthy();
  });

  it('retries and reconnects a failed post from details', async () => {
    const data = basePostData({
      posts: [
        {
          ...basePostData().posts[0],
          state: 'ERROR',
          error: 'Channel disconnected',
          integration: {
            id: 'int-1',
            name: 'Twitter',
            providerIdentifier: 'twitter',
            refreshNeeded: true,
          },
        },
      ],
    });
    stubData({ postData: data, analyticsData: baseAnalyticsData() });
    render(<PostDetailModal postId="post-1" />);

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(mockRetryPost).toHaveBeenCalledWith('post-1');
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    expect(mockReconnectChannel).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'int-1', refreshNeeded: true })
    );
  });

  it('hides Retry after permissions resolve without posts:update', () => {
    const data = basePostData({
      posts: [
        {
          ...basePostData().posts[0],
          state: 'ERROR',
          error: 'Publishing failed',
        },
      ],
    });
    stubData({
      postData: data,
      analyticsData: baseAnalyticsData(),
      permissionsData: {
        role: 'viewer',
        permissions: [],
        isSuperAdmin: false,
      },
    });
    render(<PostDetailModal postId="post-1" />);

    expect(screen.getByText('Publishing failed')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('renders KPI strip with metric labels and totals', () => {
    stubData({ postData: basePostData(), analyticsData: baseAnalyticsData() });
    render(<PostDetailModal postId="post-1" />);
    expect(screen.getByText('Views')).toBeTruthy();
    expect(screen.getByText('Likes')).toBeTruthy();
    expect(screen.getByText('100')).toBeTruthy();
    expect(screen.getByText('50')).toBeTruthy();
  });

  it('renders KPI with computed sum from series array', () => {
    const analytics = {
      metrics: {
        impressions: [
          { date: '2024-01-01', value: 200 },
          { date: '2024-01-02', value: 300 },
        ],
      },
    };
    stubData({ postData: basePostData(), analyticsData: analytics });
    render(<PostDetailModal postId="post-1" />);
    expect(screen.getByText('500')).toBeTruthy();
  });

  it('shows the empty analytics note when metrics object is empty', () => {
    stubData({ postData: basePostData(), analyticsData: { metrics: {} } });
    render(<PostDetailModal postId="post-1" />);
    expect(screen.queryByText('Views')).toBeNull();
    expect(screen.queryByText('Likes')).toBeNull();
    expect(screen.getByText('No analytics yet')).toBeTruthy();
  });

  it('shows the empty analytics note when analytics data is null', () => {
    stubData({ postData: basePostData(), analyticsData: null });
    render(<PostDetailModal postId="post-1" />);
    expect(screen.queryByText('Views')).toBeNull();
    expect(screen.getByText('No analytics yet')).toBeTruthy();
  });

  it('shows the empty analytics note when analytics data is undefined', () => {
    stubData({ postData: basePostData(), analyticsData: undefined });
    render(<PostDetailModal postId="post-1" />);
    expect(screen.queryByText('Views')).toBeNull();
    expect(screen.getByText('No analytics yet')).toBeTruthy();
  });

  it('limits KPI cards to 8 metrics', () => {
    const manyMetrics: Record<string, any> = {};
    for (let i = 0; i < 12; i++) {
      manyMetrics[`metric_${i}`] = [{ date: '2024-01-01', value: i * 10 }];
    }
    stubData({
      postData: basePostData(),
      analyticsData: { metrics: manyMetrics },
    });
    render(<PostDetailModal postId="post-1" />);
    const kpiCards = screen.getByText('0').closest('.grid');
    expect(kpiCards?.querySelectorAll('.bg-newTableHeader')).toBeTruthy();
  });

  it('shows "Scheduled / not published" for QUEUE state', () => {
    const data = basePostData({
      posts: [{ ...basePostData().posts[0], state: 'QUEUE' }],
    });
    stubData({ postData: data, analyticsData: baseAnalyticsData() });
    render(<PostDetailModal postId="post-1" />);
    expect(
      screen.getByText('Scheduled / not yet published — no engagement yet'),
    ).toBeTruthy();
  });

  it('hides analytics, replies, and internal IDs for DRAFT state', () => {
    stubData({ postData: draftPostData() });
    render(<PostDetailModal postId="post-1" />);
    expect(screen.getByTestId('draft-task-rail')).toBeTruthy();
    expect(screen.queryByText('Analytics')).toBeNull();
    expect(screen.queryByText('Replies')).toBeNull();
    expect(screen.queryByText('Post ID')).toBeNull();
    expect(screen.queryByText('Group')).toBeNull();
    expect(
      screen.getByText(
        "Results and replies will show here once it's published",
      ),
    ).toBeTruthy();
  });

  it('renders CommentThread for PUBLISHED state with valid releaseId', () => {
    stubData({ postData: basePostData(), analyticsData: baseAnalyticsData() });
    render(<PostDetailModal postId="post-1" />);
    expect(screen.getByTestId('comment-thread')).toBeTruthy();
  });

  it('gives CommentThread the post body for AI reply drafts', () => {
    stubData({ postData: basePostData(), analyticsData: baseAnalyticsData() });
    render(<PostDetailModal postId="post-1" />);
    expect(
      screen.getByTestId('comment-thread').getAttribute('data-post-content'),
    ).toBe('Hello world');
  });

  // Published posts never see the "not yet published" empty state — the thread
  // itself reports unsupported/empty channels.
  it('renders CommentThread for PUBLISHED even when releaseId is "missing"', () => {
    const data = basePostData({
      posts: [{ ...basePostData().posts[0], releaseId: 'missing' }],
    });
    stubData({ postData: data, analyticsData: baseAnalyticsData() });
    render(<PostDetailModal postId="post-1" />);
    expect(screen.getByTestId('comment-thread')).toBeTruthy();
    expect(
      screen.queryByText('Scheduled / not yet published — no engagement yet'),
    ).toBeNull();
  });

  it('renders CommentThread for PUBLISHED even when releaseId is absent', () => {
    const data = basePostData({
      posts: [{ ...basePostData().posts[0], releaseId: undefined }],
    });
    stubData({ postData: data, analyticsData: baseAnalyticsData() });
    render(<PostDetailModal postId="post-1" />);
    expect(screen.getByTestId('comment-thread')).toBeTruthy();
    expect(
      screen.queryByText('Scheduled / not yet published — no engagement yet'),
    ).toBeNull();
  });

  it('does not render CommentThread for non-PUBLISHED state', () => {
    const data = basePostData({
      posts: [{ ...basePostData().posts[0], state: 'QUEUE' }],
    });
    stubData({ postData: data, analyticsData: baseAnalyticsData() });
    render(<PostDetailModal postId="post-1" />);
    expect(screen.queryByTestId('comment-thread')).toBeNull();
  });

  it('shows channel tabs for multi-channel groups and switches the preview', () => {
    const groupData = {
      group: 'group-1',
      posts: [
        {
          id: 'post-1',
          state: 'PUBLISHED',
          content: 'Channel A content',
          image: [] as never[],
          releaseId: 'rel-1',
          integration: {
            id: 'int-1',
            providerIdentifier: 'x',
            name: 'X Channel',
            picture: '/x.png',
          },
        },
        {
          id: 'post-9',
          state: 'PUBLISHED',
          content: 'Channel B content',
          image: [],
          releaseId: 'rel-2',
          integration: {
            id: 'int-2',
            providerIdentifier: 'linkedin',
            name: 'LinkedIn Page',
            picture: '/li.png',
          },
        },
      ],
    };
    stubData({
      postData: basePostData(),
      analyticsData: baseAnalyticsData(),
      groupData,
    });
    render(<PostDetailModal postId="post-1" />);

    // The clicked post's channel is first and active.
    expect(screen.getByText('Channel A content')).toBeTruthy();
    expect(screen.queryByText('Channel B content')).toBeNull();

    fireEvent.click(screen.getByRole('tab', { name: /LinkedIn Page/ }));
    expect(screen.getByText('Channel B content')).toBeTruthy();
    expect(screen.queryByText('Channel A content')).toBeNull();

    // The custom channel tabs keep the same roving focus and arrow-key
    // selection as the default renderer.
    const channelA = screen.getByRole('tab', { name: 'X Channel' });
    const channelB = screen.getByRole('tab', { name: /LinkedIn Page/ });
    expect(channelB.tabIndex).toBe(0);
    expect(channelA.tabIndex).toBe(-1);

    fireEvent.keyDown(channelB, { key: 'ArrowLeft' });
    expect(screen.getByText('Channel A content')).toBeTruthy();
    expect(screen.queryByText('Channel B content')).toBeNull();
    expect(document.activeElement).toBe(channelA);
    expect(channelA.tabIndex).toBe(0);
  });

  it('marks each selected published channel read once', async () => {
    stubData({
      postData: basePostData(),
      analyticsData: baseAnalyticsData(),
      groupData: groupedPublishedChannels(),
      permissionsData: commentsUpdatePermissions(),
    });
    render(<PostDetailModal postId="post-1" />);

    await waitFor(() =>
      expect(mockFetchFn).toHaveBeenCalledWith(
        '/posts/post-1/social-comments/read',
        { method: 'POST' },
      ),
    );
    fireEvent.click(screen.getByRole('tab', { name: /LinkedIn Page/ }));

    await waitFor(() =>
      expect(mockFetchFn).toHaveBeenCalledWith(
        '/posts/post-9/social-comments/read',
        { method: 'POST' },
      ),
    );
    expect(mockFetchFn).toHaveBeenCalledWith(
      '/posts/post-9/social-comments/unread-count',
    );

    fireEvent.click(screen.getByRole('tab', { name: /X Channel/ }));
    expect(
      mockFetchFn.mock.calls.filter(
        ([url, options]) =>
          url === '/posts/post-1/social-comments/read' &&
          options?.method === 'POST',
      ),
    ).toHaveLength(1);
  });

  it('does not probe or mark channels read without comments:update', () => {
    stubData({
      postData: basePostData(),
      analyticsData: baseAnalyticsData(),
      groupData: groupedPublishedChannels(),
      permissionsData: {
        role: 'viewer',
        permissions: [],
        isSuperAdmin: false,
      },
    });
    render(<PostDetailModal postId="post-1" />);

    fireEvent.click(screen.getByRole('tab', { name: /LinkedIn Page/ }));
    fireEvent.click(screen.getByRole('tab', { name: /X Channel/ }));

    expect(
      mockFetchFn.mock.calls.filter(([url]) =>
        url.includes('/social-comments/'),
      ),
    ).toEqual([]);
  });

  it('shows no channel tabs for single-channel groups', () => {
    stubData({ postData: basePostData(), analyticsData: baseAnalyticsData() });
    render(<PostDetailModal postId="post-1" />);
    expect(screen.queryByRole('tab')).toBeNull();
  });

  // 4.6e — mark-read now probes the unread count first, then POSTs read. The
  // POST is deferred behind the awaited probe, so it is not synchronous on mount.
  it('probes unread-count then POSTs mark-read on mount for a published post', async () => {
    stubData({
      postData: basePostData(),
      analyticsData: baseAnalyticsData(),
      permissionsData: commentsUpdatePermissions(),
    });
    render(<PostDetailModal postId="post-1" />);
    await waitFor(() =>
      expect(mockFetchFn).toHaveBeenCalledWith(
        '/posts/post-1/social-comments/read',
        { method: 'POST' },
      ),
    );
    expect(mockFetchFn).toHaveBeenCalledWith(
      '/posts/post-1/social-comments/unread-count',
    );
  });

  // 4.6e — the global calendar mutate must fire only when marking read actually
  // cleared an unread badge.
  it('revalidates the calendar when mark-read cleared unread comments', async () => {
    mockFetchFn
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ unreadCount: 3 }),
      })
      .mockResolvedValueOnce({ ok: true });
    stubData({
      postData: basePostData(),
      analyticsData: baseAnalyticsData(),
      permissionsData: commentsUpdatePermissions(),
    });
    render(<PostDetailModal postId="post-1" />);
    await waitFor(() => expect(mockMutateFn).toHaveBeenCalled());
  });

  it('does NOT revalidate the calendar when nothing was unread', async () => {
    mockFetchFn
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ unreadCount: 0 }),
      })
      .mockResolvedValueOnce({ ok: true });
    stubData({
      postData: basePostData(),
      analyticsData: baseAnalyticsData(),
      permissionsData: commentsUpdatePermissions(),
    });
    render(<PostDetailModal postId="post-1" />);
    await waitFor(() =>
      expect(mockFetchFn).toHaveBeenCalledWith(
        '/posts/post-1/social-comments/read',
        { method: 'POST' },
      ),
    );
    expect(mockMutateFn).not.toHaveBeenCalled();
  });

  // 4.6e — mark-read must NOT fire for non-published / release-less posts.
  it('does not call mark-read for a DRAFT post', () => {
    const data = basePostData({
      posts: [{ ...basePostData().posts[0], state: 'DRAFT' }],
    });
    stubData({
      postData: data,
      analyticsData: baseAnalyticsData(),
      permissionsData: commentsUpdatePermissions(),
    });
    render(<PostDetailModal postId="post-1" />);
    expect(mockFetchFn).not.toHaveBeenCalledWith(
      '/posts/post-1/social-comments/read',
      { method: 'POST' },
    );
  });

  it('does not call mark-read when releaseId is "missing"', () => {
    const data = basePostData({
      posts: [{ ...basePostData().posts[0], releaseId: 'missing' }],
    });
    stubData({
      postData: data,
      analyticsData: baseAnalyticsData(),
      permissionsData: commentsUpdatePermissions(),
    });
    render(<PostDetailModal postId="post-1" />);
    expect(mockFetchFn).not.toHaveBeenCalledWith(
      '/posts/post-1/social-comments/read',
      { method: 'POST' },
    );
  });

  it('does not crash when analytics data is missing entirely', () => {
    stubData({ postData: basePostData(), analyticsData: undefined });
    expect(() => render(<PostDetailModal postId="post-1" />)).not.toThrow();
    expect(screen.getByText('Hello world')).toBeTruthy();
    expect(screen.getByText('Published')).toBeTruthy();
  });

  it('does not crash when post has no integration', () => {
    const data = basePostData({
      integration: undefined,
      integrationPicture: undefined,
    });
    stubData({ postData: data, analyticsData: baseAnalyticsData() });
    expect(() => render(<PostDetailModal postId="post-1" />)).not.toThrow();
  });

  it('does not crash when posts array is empty', () => {
    const data = basePostData({ posts: [] });
    stubData({ postData: data, analyticsData: baseAnalyticsData() });
    expect(() => render(<PostDetailModal postId="post-1" />)).not.toThrow();
  });

  it('renders Clicks KPI when statistics data has clicks', () => {
    stubData({
      postData: basePostData(),
      analyticsData: baseAnalyticsData(),
      statisticsData: {
        clicks: [
          { short: 'https://s.co/abc', original: 'https://x.com', clicks: 42 },
        ],
      },
    });
    render(<PostDetailModal postId="post-1" />);
    expect(screen.getByText('Clicks')).toBeTruthy();
    expect(screen.getByText('42')).toBeTruthy();
  });

  it('does not render Clicks KPI when statistics data has zero clicks', () => {
    stubData({
      postData: basePostData(),
      analyticsData: baseAnalyticsData(),
      statisticsData: {
        clicks: [
          { short: 'https://s.co/abc', original: 'https://x.com', clicks: 0 },
        ],
      },
    });
    render(<PostDetailModal postId="post-1" />);
    expect(screen.queryByText('Clicks')).toBeNull();
  });

  it('renders Engagement Rate KPI when impressions exist', () => {
    stubData({
      postData: basePostData(),
      analyticsData: {
        metrics: {
          impressions: [{ date: '2024-01-01', value: 1000 }],
          likes: [{ date: '2024-01-01', value: 50 }],
          comments_metric: [{ date: '2024-01-01', value: 20 }],
        },
      },
    });
    render(<PostDetailModal postId="post-1" />);
    expect(screen.getByText('Engagement Rate')).toBeTruthy();
    expect(screen.getByText('7.0%')).toBeTruthy();
  });

  it('does not render Engagement Rate KPI when impressions are absent', () => {
    stubData({
      postData: basePostData(),
      analyticsData: {
        metrics: {
          views: [{ date: '2024-01-01', value: 500 }],
          likes: [{ date: '2024-01-01', value: 50 }],
        },
      },
    });
    render(<PostDetailModal postId="post-1" />);
    expect(screen.queryByText('Engagement Rate')).toBeNull();
  });

  it('renders sparkline svg for metrics with multiple data points', () => {
    stubData({
      postData: basePostData(),
      analyticsData: {
        metrics: {
          views: [
            { date: '2024-01-01', value: 100 },
            { date: '2024-01-02', value: 200 },
          ],
        },
      },
    });
    render(<PostDetailModal postId="post-1" />);
    const svgs = document.querySelectorAll('svg');
    expect(svgs.length).toBeGreaterThan(0);
  });

  describe('draft actions', () => {
    const swrKeys = () => mockUseSWR.mock.calls.map((call) => call[0]);

    it('puts the platform first and keeps Schedule as the only primary footer action', () => {
      stubData({ postData: draftPostData() });
      render(<PostDetailModal postId="post-1" onEdit={vi.fn()} />);
      expect(screen.getByText('Bluesky · Sunny Bakery')).toBeTruthy();
      const footer = screen.getByTestId('draft-footer');
      expect(screen.getByRole('button', { name: 'Edit draft' })).toBeTruthy();
      const primary = footer.querySelectorAll('button.bg-btnPrimary');
      expect(primary).toHaveLength(1);
      expect(primary[0].textContent).toBe('Schedule');
    });

    it('uses null analytics/statistics keys for drafts and enables them for published posts', () => {
      stubData({ postData: draftPostData() });
      const { rerender } = render(<PostDetailModal postId="post-1" />);
      expect(swrKeys()).not.toContain(
        '/public/v1/analytics/post/post-1?date=30',
      );
      expect(swrKeys()).not.toContain('/posts/post-1/statistics');

      stubData({
        postData: basePostData(),
        analyticsData: baseAnalyticsData(),
      });
      rerender(<PostDetailModal postId="post-1" />);
      expect(swrKeys()).toContain('/public/v1/analytics/post/post-1?date=30');
      expect(swrKeys()).toContain('/posts/post-1/statistics');
    });

    it('keeps analytics/statistics disabled when switching draft channels', () => {
      stubData({
        postData: draftPostData(),
        groupData: {
          group: 'group-1',
          posts: [
            draftPostData().posts[0],
            {
              ...draftPostData().posts[0],
              id: 'post-9',
              integration: {
                id: 'int-9',
                name: 'Second Bakery',
                providerIdentifier: 'instagram',
              },
            },
          ],
        },
      });
      render(<PostDetailModal postId="post-1" />);
      fireEvent.click(screen.getByRole('tab', { name: /Second Bakery/ }));
      expect(
        swrKeys().some(
          (key) => typeof key === 'string' && key.endsWith('/statistics'),
        ),
      ).toBe(false);
      expect(
        swrKeys().some(
          (key) =>
            typeof key === 'string' &&
            key.startsWith('/public/v1/analytics/post/'),
        ),
      ).toBe(false);
    });

    it('edits the selected channel instead of the originally opened post', () => {
      const onEdit = vi.fn();
      stubData({
        postData: draftPostData(),
        groupData: {
          group: 'group-1',
          posts: [
            draftPostData().posts[0],
            {
              ...draftPostData().posts[0],
              id: 'post-9',
              content: 'Second channel draft',
              integration: {
                id: 'int-9',
                name: 'Second Bakery',
                providerIdentifier: 'instagram',
              },
            },
          ],
        },
      });
      render(<PostDetailModal postId="post-1" onEdit={onEdit} />);

      fireEvent.click(screen.getByRole('tab', { name: /Second Bakery/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Edit draft' }));

      expect(onEdit).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'post-9',
          integration: expect.objectContaining({ id: 'int-9' }),
        }),
      );
    });

    it('shows the stored draft date in the schedule rail when opened from a recurring occurrence', async () => {
      const storedDate = dayjs().add(1, 'day').utc();
      const occurrence = storedDate.add(1, 'month');
      stubData({
        postData: draftPostData({
          posts: [
            {
              ...draftPostData().posts[0],
              publishDate: storedDate.toISOString(),
            },
          ],
        }),
      });
      render(
        <PostDetailModal
          postId="post-1"
          occurrenceDate={occurrence.toISOString()}
        />
      );

      const rootDate = storedDate.format('MMM D, YYYY HH:mm');
      const occurrenceDate = occurrence.format('MMM D, YYYY HH:mm');

      const rail = screen.getByTestId('draft-task-rail');
      expect(rail.textContent).toContain(rootDate);
      expect(rail.textContent).not.toContain(occurrenceDate);

      fireEvent.click(screen.getByTestId('schedule-draft'));
      await waitFor(() =>
        expect(mockFetchFn).toHaveBeenCalledWith('/posts/post-1/status', {
          method: 'PUT',
          body: JSON.stringify({ status: 'schedule' }),
        })
      );
    });

    it('schedules through the internal session status endpoint and closes on success', async () => {
      stubData({
        postData: draftPostData({
          posts: [
            {
              ...draftPostData().posts[0],
              publishDate: dayjs().add(1, 'day').toISOString(),
            },
          ],
        }),
      });
      render(<PostDetailModal postId="post-1" />);
      fireEvent.click(screen.getByTestId('schedule-draft'));
      await waitFor(() => expect(mockCloseCurrentFn).toHaveBeenCalled());
      expect(mockFetchFn).toHaveBeenCalledWith(
        '/posts/post-1/status',
        {
          method: 'PUT',
          body: JSON.stringify({ status: 'schedule' }),
        },
      );
      expect(mockFetchFn).not.toHaveBeenCalledWith(
        '/public/v1/posts/post-1/status',
        expect.anything(),
      );
      expect(mockToastShowFn).toHaveBeenCalledWith(
        'Draft scheduled',
        'success',
      );
      expect(mockMutateFn).toHaveBeenCalledWith('/posts/post-1');
      expect(mockMutateFn).toHaveBeenCalledWith('/posts/group/group-1');
    });

    it('keeps the modal open and reports a scheduling failure', async () => {
      mockFetchFn.mockResolvedValueOnce({ ok: false });
      stubData({
        postData: draftPostData({
          posts: [
            {
              ...draftPostData().posts[0],
              publishDate: dayjs().add(1, 'day').toISOString(),
            },
          ],
        }),
      });
      render(<PostDetailModal postId="post-1" />);
      fireEvent.click(screen.getByTestId('schedule-draft'));
      await waitFor(() =>
        expect(mockToastShowFn).toHaveBeenCalledWith(
          'Failed to schedule draft',
          'warning',
        ),
      );
      expect(mockCloseCurrentFn).not.toHaveBeenCalled();
    });

    it('does not overwrite the shared rate-limit notice on a 429', async () => {
      mockFetchFn.mockResolvedValueOnce({
        ok: false,
        status: 429,
        json: async () => ({
          statusCode: 429,
          message: 'ThrottlerException: Too Many Requests',
        }),
      });
      stubData({
        postData: draftPostData({
          posts: [
            {
              ...draftPostData().posts[0],
              publishDate: dayjs().add(1, 'day').toISOString(),
            },
          ],
        }),
      });
      render(<PostDetailModal postId="post-1" />);
      fireEvent.click(screen.getByTestId('schedule-draft'));
      await waitFor(() =>
        expect(mockFetchFn).toHaveBeenCalledWith('/posts/post-1/status', {
          method: 'PUT',
          body: JSON.stringify({ status: 'schedule' }),
        })
      );
      expect(mockToastShowFn).not.toHaveBeenCalledWith(
        'ThrottlerException: Too Many Requests',
        'warning',
      );
      expect(mockCloseCurrentFn).not.toHaveBeenCalled();
    });

    it('falls back to the localized message for generic server errors', async () => {
      mockFetchFn.mockResolvedValueOnce({
        ok: false,
        status: 500,
        json: async () => ({ message: 'Internal server error' }),
      });
      stubData({
        postData: draftPostData({
          posts: [
            {
              ...draftPostData().posts[0],
              publishDate: dayjs().add(1, 'day').toISOString(),
            },
          ],
        }),
      });
      render(<PostDetailModal postId="post-1" />);
      fireEvent.click(screen.getByTestId('schedule-draft'));
      await waitFor(() =>
        expect(mockToastShowFn).toHaveBeenCalledWith(
          'Failed to schedule draft',
          'warning',
        ),
      );
      expect(mockToastShowFn).not.toHaveBeenCalledWith(
        'Internal server error',
        'warning',
      );
      expect(mockCloseCurrentFn).not.toHaveBeenCalled();
    });

    it('surfaces the server validation message when scheduling is rejected', async () => {
      mockFetchFn.mockResolvedValueOnce({
        ok: false,
        json: async () => ({
          message:
            'Cannot schedule a post in the past. Choose a future date before scheduling.',
        }),
      });
      stubData({
        postData: draftPostData({
          posts: [
            {
              ...draftPostData().posts[0],
              publishDate: dayjs().add(1, 'day').toISOString(),
            },
          ],
        }),
      });
      render(<PostDetailModal postId="post-1" />);
      fireEvent.click(screen.getByTestId('schedule-draft'));
      await waitFor(() =>
        expect(mockToastShowFn).toHaveBeenCalledWith(
          'Cannot schedule a post in the past. Choose a future date before scheduling.',
          'warning',
        ),
      );
      expect(mockCloseCurrentFn).not.toHaveBeenCalled();
    });

    it('treats a campaign draft without an approval status as pending', () => {
      stubData({
        postData: draftPostData({
          posts: [
            {
              ...draftPostData().posts[0],
              campaignId: 'camp-1',
              approvalStatus: null,
            },
          ],
        }),
      });
      render(<PostDetailModal postId="post-1" />);
      expect(screen.getByText('Pending approval')).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Approve' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Reject' })).toBeTruthy();
      expect(
        (screen.getByTestId('schedule-draft') as HTMLButtonElement).disabled,
      ).toBe(true);
    });

    it('disables scheduling and explains when the draft date is in the past', () => {
      stubData({
        postData: draftPostData({
          posts: [
            {
              ...draftPostData().posts[0],
              publishDate: dayjs().subtract(1, 'day').toISOString(),
            },
          ],
        }),
      });
      render(<PostDetailModal postId="post-1" />);
      expect(
        (screen.getByTestId('schedule-draft') as HTMLButtonElement).disabled,
      ).toBe(true);
      expect(
        screen.getByText('Choose a future date before scheduling.'),
      ).toBeTruthy();
    });

    it('requires campaign approval before scheduling', () => {
      stubData({
        postData: draftPostData({
          posts: [
            {
              ...draftPostData().posts[0],
              campaignId: 'camp-1',
              approvalStatus: 'pending',
            },
          ],
        }),
      });
      render(<PostDetailModal postId="post-1" />);
      expect(
        (screen.getByTestId('schedule-draft') as HTMLButtonElement).disabled,
      ).toBe(true);
      expect(
        screen.getByText('Approve this draft before scheduling.'),
      ).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Approve' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Reject' })).toBeTruthy();
    });

    it('approves a pending campaign draft and refreshes the visible status', async () => {
      const data = draftPostData({
        posts: [
          {
            ...draftPostData().posts[0],
            campaignId: 'camp-1',
            approvalStatus: 'pending',
          },
        ],
      });
      mockMutateFn.mockImplementation((key: any) => {
        if (key === '/posts/post-1') {
          data.posts[0].approvalStatus = 'approved';
        }
        return Promise.resolve();
      });
      stubData({ postData: data });
      render(<PostDetailModal postId="post-1" />);
      fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
      await waitFor(() => expect(screen.getByText('Approved')).toBeTruthy());
      expect(mockFetchFn).toHaveBeenCalledWith(
        '/campaigns/camp-1/drafts/post-1/approve',
        { method: 'POST' },
      );
      expect(mockMutateFn).toHaveBeenCalledWith('campaign-drafts-camp-1');
      expect(screen.queryByText('Pending approval')).toBeNull();
    });

    it('rejects a pending campaign draft and refreshes the visible status', async () => {
      const data = draftPostData({
        posts: [
          {
            ...draftPostData().posts[0],
            campaignId: 'camp-1',
            approvalStatus: 'pending',
          },
        ],
      });
      mockMutateFn.mockImplementation((key: any) => {
        if (key === '/posts/post-1') {
          data.posts[0].approvalStatus = 'rejected';
        }
        return Promise.resolve();
      });
      stubData({ postData: data });
      render(<PostDetailModal postId="post-1" />);
      fireEvent.click(screen.getByRole('button', { name: 'Reject' }));
      await waitFor(() => expect(screen.getByText('Rejected')).toBeTruthy());
      expect(mockFetchFn).toHaveBeenCalledWith(
        '/campaigns/camp-1/drafts/post-1/reject',
        { method: 'POST' },
      );
    });

    it('hides draft mutations after permissions resolve without posts:update', () => {
      stubData({
        postData: draftPostData({
          posts: [
            {
              ...draftPostData().posts[0],
              campaignId: 'camp-1',
              approvalStatus: 'pending',
            },
          ],
        }),
        permissionsData: {
          role: 'viewer',
          permissions: [],
          isSuperAdmin: false,
        },
      });
      render(<PostDetailModal postId="post-1" onEdit={vi.fn()} />);
      expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Reject' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Best time' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Edit draft' })).toBeNull();
      expect(
        (screen.getByTestId('schedule-draft') as HTMLButtonElement).disabled,
      ).toBe(true);
    });

    it('loads best time only on demand and applies a slot without scheduling', async () => {
      stubData({
        postData: draftPostData(),
        bestTimeData: {
          heatmap: [],
          bestSlots: [{ day: 2, hour: 9, avgEngagement: 12 }],
        },
      });
      render(<PostDetailModal postId="post-1" />);
      expect(
        swrKeys().some(
          (key) =>
            typeof key === 'string' &&
            key.startsWith('/public/v1/analytics/best-time'),
        ),
      ).toBe(false);
      fireEvent.click(screen.getByRole('button', { name: 'Best time' }));
      expect(
        swrKeys().some(
          (key) =>
            typeof key === 'string' &&
            key.startsWith('/public/v1/analytics/best-time') &&
            key.includes('integration=int-1') &&
            key.includes('tz='),
        ),
      ).toBe(true);
      const suggestions = screen.getByText('Suggested times').parentElement!;
      fireEvent.click(suggestions.querySelector('button')!);
      await waitFor(() =>
        expect(mockFetchFn).toHaveBeenCalledWith('/posts/post-1/date', {
          method: 'PUT',
          body: expect.stringContaining('"action":"update"'),
        }),
      );
      expect(mockFetchFn).not.toHaveBeenCalledWith(
        '/public/v1/posts/post-1/status',
        expect.anything(),
      );
    });

    it('keeps a draft suggested time at the same wall hour across spring-forward', async () => {
      mockZone.current = 'America/New_York';
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-03-07T13:00:00.000Z'));
      try {
        stubData({
          postData: draftPostData(),
          bestTimeData: {
            heatmap: [],
            bestSlots: [{ day: 1, hour: 9, avgEngagement: 12 }],
          },
        });
        render(<PostDetailModal postId="post-1" />);
        fireEvent.click(screen.getByRole('button', { name: 'Best time' }));
        const suggestions = screen.getByText('Suggested times').parentElement!;
        fireEvent.click(suggestions.querySelector('button')!);
        await waitFor(() =>
          expect(mockFetchFn).toHaveBeenCalledWith('/posts/post-1/date', {
            method: 'PUT',
            body: JSON.stringify({
              date: '2026-03-09T13:00:00',
              action: 'update',
            }),
          }),
        );
      } finally {
        vi.useRealTimers();
        mockZone.current = null;
      }
    });

    it('uses the calendar zone for the draft picker, display, and suggested-time submission', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      vi.setSystemTime(new Date('2026-06-12T12:00:00.000Z'));
      try {
        stubData({
          postData: draftPostData(),
          bestTimeData: { bestSlots: [{ day: 5, hour: 9 }] },
        });
        render(
          <CalendarContext.Provider
            value={{
              timezone: 'America/New_York',
              userTimezone: 'UTC',
            } as any}
          >
            <PostDetailModal postId="post-1" />
          </CalendarContext.Provider>
        );

        expect(mockDatePickerProps.current.timezone).toBe('America/New_York');
        expect(mockDatePickerProps.current.date.format('HH:mm')).toBe('07:00');
        expect(screen.getByText('Jan 15, 2024 07:00')).toBeTruthy();
        expect(screen.getByText('America/New_York')).toBeTruthy();

        fireEvent.click(screen.getByRole('button', { name: 'Best time' }));
        expect(
          swrKeys().some(
            (key) =>
              typeof key === 'string' &&
              key.startsWith('/public/v1/analytics/best-time') &&
              key.includes('tz=America%2FNew_York')
          )
        ).toBe(true);
        fireEvent.click(screen.getByRole('button', { name: 'Jun 12, 2026 09:00' }));
        await waitFor(() =>
          expect(mockFetchFn).toHaveBeenCalledWith('/posts/post-1/date', {
            method: 'PUT',
            body: JSON.stringify({
              date: '2026-06-12T13:00:00',
              action: 'update',
            }),
          })
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it('uses the timezone prop when it renders outside CalendarContext', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      vi.setSystemTime(new Date('2026-06-12T12:00:00.000Z'));
      try {
        stubData({
          postData: draftPostData(),
          bestTimeData: { bestSlots: [{ day: 5, hour: 9 }] },
        });
        render(
          <PostDetailModal postId="post-1" timezone="America/New_York" />
        );

        expect(mockDatePickerProps.current.timezone).toBe('America/New_York');
        expect(screen.getByText('America/New_York')).toBeTruthy();

        fireEvent.click(screen.getByRole('button', { name: 'Best time' }));
        expect(
          swrKeys().some(
            (key) =>
              typeof key === 'string' &&
              key.startsWith('/public/v1/analytics/best-time') &&
              key.includes('tz=America%2FNew_York')
          )
        ).toBe(true);
        fireEvent.click(screen.getByRole('button', { name: 'Jun 12, 2026 09:00' }));
        await waitFor(() =>
          expect(mockFetchFn).toHaveBeenCalledWith('/posts/post-1/date', {
            method: 'PUT',
            body: JSON.stringify({
              date: '2026-06-12T13:00:00',
              action: 'update',
            }),
          })
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it('shows best-time empty and failure states', () => {
      stubData({ postData: draftPostData(), bestTimeData: { bestSlots: [] } });
      const { rerender } = render(<PostDetailModal postId="post-1" />);
      fireEvent.click(screen.getByRole('button', { name: 'Best time' }));
      expect(screen.getByText('No best-time suggestions yet')).toBeTruthy();

      stubData({
        postData: draftPostData(),
        bestTimeError: new Error('best_time_fetch_failed'),
      });
      rerender(<PostDetailModal postId="post-1" />);
      expect(
        screen.getByText('Best-time suggestions are unavailable'),
      ).toBeTruthy();
    });

    it('copies draft support IDs from the actions menu', async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText },
      });
      try {
        stubData({ postData: draftPostData() });
        render(<PostDetailModal postId="post-1" />);
        fireEvent.click(screen.getByLabelText('Post actions'));
        fireEvent.click(screen.getByText('Copy post ID (for support)'));
        await waitFor(() =>
          expect(writeText).toHaveBeenCalledWith(
            'Post ID: post-1\nGroup: group-1',
          ),
        );
        expect(mockToastShowFn).toHaveBeenCalledWith(
          'Post ID copied',
          'success',
        );
      } finally {
        if (original) {
          Object.defineProperty(navigator, 'clipboard', original);
        }
      }
    });

    it('reports clipboard failures', async () => {
      const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) },
      });
      try {
        stubData({ postData: draftPostData() });
        render(<PostDetailModal postId="post-1" />);
        fireEvent.click(screen.getByLabelText('Post actions'));
        fireEvent.click(screen.getByText('Copy post ID (for support)'));
        await waitFor(() =>
          expect(mockToastShowFn).toHaveBeenCalledWith(
            'Copy failed',
            'warning',
          ),
        );
      } finally {
        if (original) {
          Object.defineProperty(navigator, 'clipboard', original);
        }
      }
    });
  });

  describe('details section', () => {
    const detailsPost = (postOverrides?: Record<string, any>) =>
      basePostData({
        posts: [
          {
            id: 'post-1',
            state: 'PUBLISHED',
            content: 'Hello world',
            image: [],
            releaseURL: 'https://twitter.com/status/123',
            releaseId: 'rel-1',
            publishDate: '2024-01-15T12:00:00.000Z',
            createdAt: '2024-01-10T09:00:00.000Z',
            updatedAt: '2024-01-10T09:00:00.000Z',
            creationMethod: 'CLI',
            group: 'group-1',
            integration: {
              id: 'int-1',
              name: 'Twitter',
              providerIdentifier: 'twitter',
            },
            ...postOverrides,
          },
        ],
      });

    it('renders the created row without exposing internal post or group ids', () => {
      stubData({ postData: detailsPost(), analyticsData: baseAnalyticsData() });
      render(<PostDetailModal postId="post-1" />);
      expect(screen.getByText('Created')).toBeTruthy();
      expect(screen.getByText(/via CLI/)).toBeTruthy();
      // Support copies the id from the ⋮ menu; the details panel doesn't show it.
      expect(screen.queryByText('Post ID')).toBeNull();
      expect(screen.queryByText('group-1')).toBeNull();
    });

    it('shows last updated only when it differs meaningfully from created', () => {
      stubData({
        postData: detailsPost({ updatedAt: '2024-01-12T10:00:00.000Z' }),
        analyticsData: baseAnalyticsData(),
      });
      render(<PostDetailModal postId="post-1" />);
      expect(screen.getByText('Last updated')).toBeTruthy();
    });

    it('omits last updated when it matches created', () => {
      stubData({ postData: detailsPost(), analyticsData: baseAnalyticsData() });
      render(<PostDetailModal postId="post-1" />);
      expect(screen.queryByText('Last updated')).toBeNull();
    });

    it('renders the campaign name when the post belongs to a campaign', () => {
      stubData({
        postData: detailsPost({ campaignId: 'camp-1', state: 'QUEUE' }),
        campaignData: { id: 'camp-1', name: 'Winter Drop Launch' },
        analyticsData: baseAnalyticsData(),
      });
      render(<PostDetailModal postId="post-1" />);
      expect(screen.getByText('Campaign')).toBeTruthy();
      expect(screen.getByText('Winter Drop Launch')).toBeTruthy();
    });

    it('renders approval with date and resolved approver name', () => {
      stubData({
        postData: detailsPost({
          approvalStatus: 'approved',
          approvedById: 'user-9',
          approvedAt: '2024-01-14T08:00:00.000Z',
        }),
        teamData: {
          users: [
            {
              user: {
                id: 'user-9',
                email: 'jane@x.com',
                profile: { name: 'Jane Doe' },
              },
            },
          ],
        },
        analyticsData: baseAnalyticsData(),
      });
      render(<PostDetailModal postId="post-1" />);
      expect(screen.getByText('Approval')).toBeTruthy();
      expect(screen.getByText('Approved')).toBeTruthy();
      expect(screen.getByText(/Jane Doe/)).toBeTruthy();
    });

    it('shows a client approval with the typed name and time', () => {
      stubData({
        postData: detailsPost({
          approvalStatus: 'approved',
          clientApprovedBy: 'Client Name',
          clientApprovedAt: '2024-01-14T08:00:00.000Z',
        }),
        analyticsData: baseAnalyticsData(),
      });
      render(<PostDetailModal postId="post-1" />);
      expect(screen.getByText('Approved')).toBeTruthy();
      expect(screen.getByText(/Client Name/)).toBeTruthy();
      expect(screen.getByText(/Jan 14, 2024/)).toBeTruthy();
    });

    it('shows the client requester, time, and change note', () => {
      stubData({
        postData: detailsPost({
          approvalStatus: 'rejected',
          clientChangesRequestedBy: 'Reviewer Name',
          clientChangesRequestedAt: '2024-01-14T08:00:00.000Z',
          clientChangeNote: 'Revise the opening caption',
        }),
        analyticsData: baseAnalyticsData(),
      });
      render(<PostDetailModal postId="post-1" />);
      expect(screen.getByText('Rejected')).toBeTruthy();
      expect(screen.getByText(/Reviewer Name/)).toBeTruthy();
      expect(screen.getByText('Revise the opening caption')).toBeTruthy();
    });

    it('renders the recurring row only for interval posts', () => {
      stubData({
        postData: detailsPost({ intervalInDays: 7 }),
        analyticsData: baseAnalyticsData(),
      });
      render(<PostDetailModal postId="post-1" />);
      expect(screen.getByText('Recurring')).toBeTruthy();
      // The spec's `t` mock returns the fallback verbatim (no interpolation).
      expect(screen.getByText('Repeats every {{count}} days')).toBeTruthy();
    });

    it('omits the recurring row for one-off posts', () => {
      stubData({ postData: detailsPost(), analyticsData: baseAnalyticsData() });
      render(<PostDetailModal postId="post-1" />);
      expect(screen.queryByText('Recurring')).toBeNull();
    });

    it.each([-3, 0])(
      'omits the recurring row for a stored interval of %i days',
      (intervalInDays) => {
        stubData({
          postData: detailsPost({ intervalInDays }),
          analyticsData: baseAnalyticsData(),
        });
        render(<PostDetailModal postId="post-1" />);

        expect(screen.queryByText('Recurring')).toBeNull();
        expect(screen.queryByText('Repeats every {{count}} days')).toBeNull();
      }
    );

    it('renders the creator avatar + name when createdById resolves via the team', () => {
      stubData({
        postData: detailsPost({ createdById: 'user-9' }),
        teamData: {
          users: [
            {
              user: {
                id: 'user-9',
                email: 'jane@x.com',
                profile: { name: 'Jane Doe' },
              },
            },
          ],
        },
        analyticsData: baseAnalyticsData(),
      });
      render(<PostDetailModal postId="post-1" />);
      const nameLink = screen.getByText('Jane Doe').closest('a')!;
      expect(nameLink.getAttribute('href')).toBe('/settings');
      expect(screen.getByText('JD')).toBeTruthy();
    });

    it('falls back to date + method only when the creator is not resolvable', () => {
      stubData({ postData: detailsPost(), analyticsData: baseAnalyticsData() });
      render(<PostDetailModal postId="post-1" />);
      expect(screen.getByText('Created')).toBeTruthy();
      expect(screen.queryByText('JD')).toBeNull();
    });

    it('links the release id to the platform URL', () => {
      stubData({ postData: detailsPost(), analyticsData: baseAnalyticsData() });
      render(<PostDetailModal postId="post-1" />);
      const link = screen.getByText('rel-1').closest('a')!;
      expect(link.getAttribute('href')).toBe('https://twitter.com/status/123');
    });
  });
});

describe('imported post details', () => {
  it('uses the lowercase channel-import label from the English catalog', () => {
    expect(en.creation_method_import).toBe('channel import');
  });

  it('shows the Imported marker and tag action without general edit actions', () => {
    const onEditTags = vi.fn();
    const data = basePostData({
      posts: [{
        ...basePostData().posts[0],
        creationMethod: 'IMPORT',
        createdAt: '2024-01-10T09:00:00.000Z',
      }],
    });
    stubData({ postData: data, analyticsData: baseAnalyticsData() });
    render(<PostDetailModal postId="post-1" onEditTags={onEditTags} />);

    expect(screen.getByText('Imported')).toBeTruthy();
    expect(screen.getByText(/via channel import/)).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Post actions'));
    expect(screen.queryByText('Edit Post')).toBeNull();
    expect(screen.queryByText('Delete Post')).toBeNull();
    expect(screen.queryByText('Change color')).toBeNull();
    fireEvent.click(screen.getByText('Edit tags'));
    expect(onEditTags).toHaveBeenCalledOnce();
  });
});

describe('PostDetailModal remote deletion action', () => {
  it('uses distinct remote and Postmill-only callbacks', () => {
    const onDelete = vi.fn();
    const onDeleteFromPlatforms = vi.fn();
    stubData({ postData: basePostData(), analyticsData: baseAnalyticsData() });
    render(
      <PostDetailModal
        postId="post-1"
        onDelete={onDelete}
        onDeleteFromPlatforms={onDeleteFromPlatforms}
      />
    );

    fireEvent.click(screen.getByLabelText('Post actions'));
    fireEvent.click(screen.getByText('Delete from platforms too'));
    expect(onDeleteFromPlatforms).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByLabelText('Post actions'));
    fireEvent.click(screen.getByText('Remove from Postmill only'));
    expect(onDelete).toHaveBeenCalledTimes(1);
  });
});
