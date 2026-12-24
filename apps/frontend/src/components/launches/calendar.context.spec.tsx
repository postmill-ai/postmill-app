import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  CalendarWeekProvider,
  DEFAULT_METRIC_FILTERS,
  useCalendar,
} from './calendar.context';
import { NO_CAMPAIGN_FILTER } from './calendar/model';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  mutateBrands: vi.fn(),
  undatedPosts: [
    {
      id: 'undated-1',
      campaignId: null,
      intervalInDays: null as number | null,
      tags: [],
      state: 'DRAFT',
      creationMethod: 'WEB',
      approvalStatus: 'pending',
      mediaType: 'image',
      unreadComments: 0,
      lastViews: 0,
      lastLikes: 0,
      lastComments: 0,
      commentCount: 0,
      content: 'Draft content',
      integration: null,
    },
  ],
  posts: [
    {
      id: 'post-1',
      group: 'group-1',
      state: 'QUEUE',
      campaignId: null,
      intervalInDays: null as number | null,
      tags: [],
      integration: { id: 'int-1', providerIdentifier: 'x' },
    },
    {
      id: 'post-2',
      group: 'group-1',
      state: 'PUBLISHED',
      campaignId: null,
      intervalInDays: null as number | null,
      tags: [],
      integration: { id: 'int-2', providerIdentifier: 'facebook' },
    },
  ],
  brands: [
    {
      id: 'brand-1',
      name: 'Client One',
      timezone: 'Australia/Sydney',
      isDefault: true,
      enabled: true,
      createdAt: '2026-01-01',
    },
    {
      id: 'brand-2',
      name: 'Client Two',
      timezone: null,
      isDefault: false,
      enabled: true,
      createdAt: '2026-01-02',
    },
  ],
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetch,
}));

vi.mock('@postmill-ai/frontend/components/settings/brand/use-brands', () => ({
  useBrands: () => ({
    data: mocks.brands,
    isLoading: false,
    mutate: mocks.mutateBrands,
  }),
}));

vi.mock('swr', () => ({
  default: (key: string) => ({
    data: key.startsWith('/posts-')
      ? { posts: mocks.posts, comments: [] as never[] }
      : key === 'undated-drafts'
        ? mocks.undatedPosts
        : [],
    isLoading: false,
    error: undefined as undefined,
    mutate: vi.fn(),
  }),
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => ({ get: (): null => null }),
}));

vi.mock('react-use-cookie', () => ({
  default: () => ['week', vi.fn()],
}));

const Consumer = () => {
  const calendar = useCalendar();
  return (
    <div>
      <span data-testid="timezone">{calendar.timezone}</span>
      <span data-testid="brand">{calendar.activeBrandId}</span>
      <span data-testid="posts">
        {calendar.posts.map((post) => post.id).join(',')}
      </span>
      <span data-testid="undated-posts">
        {calendar.undatedPosts.map((post) => post.id).join(',')}
      </span>
      <span data-testid="visible-posts">
        {calendar.posts.map((post) => post.id).join(',')}
      </span>
      <span data-testid="all-posts">
        {calendar.allPosts.map((post) => post.id).join(',')}
      </span>
      <button onClick={() => calendar.setChannelFilter(['int-1'])}>One channel</button>
      <button onClick={() => calendar.setCampaignFilter([NO_CAMPAIGN_FILTER])}>
        No campaign
      </button>
      <button onClick={() => calendar.setEngagementFilter('has_comments')}>
        Has comments
      </button>
      <button onClick={() => calendar.setEngagementFilter('errors')}>
        Errors
      </button>
      <button onClick={() => calendar.setEngagementFilter('top_performers')}>
        Top performers
      </button>
      <button
        onClick={() =>
          calendar.setMetricFilter({
            ...DEFAULT_METRIC_FILTERS,
            views: { op: 'gte', value: 1 },
          })
        }
      >
        Views at least 1
      </button>
      <button onClick={() => calendar.setCreationMethodFilter(['API'])}>
        API creation method
      </button>
      <button onClick={() => calendar.setApprovalFilter(['approved'])}>
        Approved
      </button>
      <button onClick={() => calendar.setMediaTypeFilter('video')}>
        Video media
      </button>
      <button onClick={() => calendar.setRecurringOnly(true)}>
        Recurring only
      </button>
      <button onClick={() => calendar.setUnreadOnly(true)}>Unread only</button>
      <button onClick={() => calendar.setActiveBrandId('brand-2')}>
        Second brand
      </button>
      <button onClick={() => void calendar.setTimezone('Asia/Manila')}>
        Save zone
      </button>
    </div>
  );
};

describe('CalendarWeekProvider brand timezone', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.setItem('timezone', 'Asia/Manila');
    mocks.brands[0].timezone = 'Australia/Sydney';
    mocks.brands[1].timezone = null;
    mocks.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ ...mocks.brands[0], timezone: 'Asia/Manila' }),
    });
    mocks.mutateBrands.mockImplementation(async (updater) =>
      updater(mocks.brands),
    );
  });

  it('uses the default brand zone and falls back to the user zone for another brand', async () => {
    render(
      <CalendarWeekProvider integrations={[]}>
        <Consumer />
      </CalendarWeekProvider>,
    );

    expect(screen.getByTestId('timezone').textContent).toBe('Australia/Sydney');
    expect(screen.getByTestId('brand').textContent).toBe('brand-1');

    fireEvent.click(screen.getByText('Second brand'));
    expect(screen.getByTestId('timezone').textContent).toBe('Asia/Manila');
    expect(screen.getByTestId('brand').textContent).toBe('brand-2');
  });

  it('persists a zone on the active brand', async () => {
    render(
      <CalendarWeekProvider integrations={[]}>
        <Consumer />
      </CalendarWeekProvider>,
    );

    fireEvent.click(screen.getByText('Save zone'));

    await waitFor(() =>
      expect(mocks.fetch).toHaveBeenCalledWith('/brands/brand-1', {
        method: 'PUT',
        body: JSON.stringify({ timezone: 'Asia/Manila' }),
      }),
    );
    expect(mocks.mutateBrands).toHaveBeenCalled();
  });
});

describe('CalendarWeekProvider deletion post scope', () => {
  it('keeps complete group posts available while visible posts are filtered', () => {
    render(
      <CalendarWeekProvider integrations={[]}>
        <Consumer />
      </CalendarWeekProvider>
    );

    fireEvent.click(screen.getByText('One channel'));

    expect(screen.getByTestId('visible-posts').textContent).toBe('post-1');
    expect(screen.getByTestId('all-posts').textContent).toBe('post-1,post-2');
  });
});

describe('CalendarWeekProvider undated draft campaign filters', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('keeps undated drafts without a campaign when No campaign is selected', () => {
    render(
      <CalendarWeekProvider integrations={[]}>
        <Consumer />
      </CalendarWeekProvider>,
    );

    expect(screen.getByTestId('undated-posts').textContent).toBe('undated-1');
    fireEvent.click(screen.getByText('No campaign'));
    expect(screen.getByTestId('undated-posts').textContent).toBe('undated-1');
  });
});

const makeUndatedPost = (overrides: Record<string, unknown> = {}) => ({
  id: 'undated-1',
  campaignId: null as null,
  tags: [] as never[],
  state: 'DRAFT',
  creationMethod: 'WEB',
  approvalStatus: 'pending',
  mediaType: 'image',
  intervalInDays: null as null,
  unreadComments: 0,
  lastViews: 0,
  lastLikes: 0,
  lastComments: 0,
  commentCount: 0,
  content: 'Draft content',
  integration: null as null,
  ...overrides,
});

const undatedFilterCases = [
  { label: 'Has comments', matchingPost: { commentCount: 1 } },
  { label: 'Errors', matchingPost: { state: 'ERROR' } },
  { label: 'Views at least 1', matchingPost: { lastViews: 1 } },
  { label: 'API creation method', matchingPost: { creationMethod: 'API' } },
  {
    label: 'Approved',
    matchingPost: { campaignId: 'campaign-1', approvalStatus: 'approved' },
  },
  { label: 'Video media', matchingPost: { mediaType: 'video' } },
  { label: 'Recurring only', matchingPost: { intervalInDays: 7 } },
  { label: 'Unread only', matchingPost: { unreadComments: 1 } },
];

describe('CalendarWeekProvider undated draft shared filters', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.undatedPosts = [makeUndatedPost()];
  });

  it.each(undatedFilterCases)(
    '$label excludes nonmatching drafts and keeps matches',
    ({ label, matchingPost }) => {
      const view = render(
        <CalendarWeekProvider integrations={[]}>
          <Consumer />
        </CalendarWeekProvider>,
      );

      fireEvent.click(screen.getByText(label));
      expect(screen.getByTestId('undated-posts').textContent).toBe('');
      view.unmount();

      mocks.undatedPosts = [makeUndatedPost(matchingPost)];
      render(
        <CalendarWeekProvider integrations={[]}>
          <Consumer />
        </CalendarWeekProvider>,
      );
      fireEvent.click(screen.getByText(label));
      expect(screen.getByTestId('undated-posts').textContent).toBe('undated-1');
    },
  );

  it('excludes detached non-campaign drafts with a stale approved status', () => {
    mocks.undatedPosts = [
      makeUndatedPost({ campaignId: null, approvalStatus: 'approved' }),
    ];
    render(
      <CalendarWeekProvider integrations={[]}>
        <Consumer />
      </CalendarWeekProvider>,
    );

    fireEvent.click(screen.getByText('Approved'));
    expect(screen.getByTestId('undated-posts').textContent).toBe('');
  });

  it('sorts undated drafts by engagement for Top performers', () => {
    mocks.undatedPosts = [
      makeUndatedPost({ id: 'lower', lastViews: 1 }),
      makeUndatedPost({ id: 'higher', lastViews: 10 }),
    ];
    render(
      <CalendarWeekProvider integrations={[]}>
        <Consumer />
      </CalendarWeekProvider>,
    );

    fireEvent.click(screen.getByText('Top performers'));
    expect(screen.getByTestId('undated-posts').textContent).toBe(
      'higher,lower',
    );
  });
});

describe('CalendarWeekProvider recurring filter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([-3, 0])(
    'excludes a stored interval of %i days and keeps positive intervals',
    (intervalInDays) => {
      mocks.posts = [
        { id: 'nonpositive', group: 'group-1', state: 'QUEUE', intervalInDays, campaignId: null, tags: [], integration: { id: 'int-1', providerIdentifier: 'x' } },
        { id: 'positive', group: 'group-1', state: 'QUEUE', intervalInDays: 7, campaignId: null, tags: [], integration: { id: 'int-1', providerIdentifier: 'x' } },
      ];
      render(
        <CalendarWeekProvider integrations={[]}>
          <Consumer />
        </CalendarWeekProvider>
      );

      fireEvent.click(screen.getByText('Recurring only'));

      expect(screen.getByTestId('posts').textContent).toBe('positive');
    }
  );
});
