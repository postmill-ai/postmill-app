import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import dayjs from 'dayjs';

const mockShow = vi.fn();
const mockReplace = vi.fn();
const mockOpenModal = vi.fn();
let searchParams: Record<string, string> = {};
// Loading by default so the heavy calendar tree stays unmounted; the deep-link
// tests flip it to render the page body.
let integrationsLoading = true;
let brandsLoading = false;
const mockFetch = vi.fn();
const brands = [
  { id: 'brand-1', name: 'Sunny', timezone: 'America/New_York' },
];

const createMockCalendar = () => ({
  startDate: '2026-11-16',
  endDate: '2026-11-22',
  display: 'week',
  setFilters: vi.fn(),
  listState: 'all',
  setListState: vi.fn(),
  listRangeMode: 'week',
  setListRangeMode: vi.fn(),
  engagementFilter: 'all',
  setEngagementFilter: vi.fn(),
  integrations: [
    {
      id: 'channel-1',
      name: 'Instagram account',
      identifier: 'instagram',
      disabled: false,
      inBetweenSteps: false,
    },
  ],
  channelFilter: [] as string[],
  setChannelFilter: vi.fn(),
  campaigns: [{ id: 'campaign-1', name: 'Winter launch' }],
  timezone: 'Pacific/Kiritimati',
  campaignFilter: [] as string[],
  setCampaignFilter: vi.fn(),
  tags: [] as never[],
  tagFilter: [] as string[],
  setTagFilter: vi.fn(),
  metricFilter: {
    views: { op: 'gte', value: null as null },
    likes: { op: 'gte', value: null as null },
    comments: { op: 'gte', value: null as null },
  },
  setMetricFilter: vi.fn(),
  contentSearch: '',
  setContentSearch: vi.fn(),
  platformFilter: [] as string[],
  setPlatformFilter: vi.fn(),
  creationMethodFilter: [] as string[],
  setCreationMethodFilter: vi.fn(),
  approvalFilter: [] as string[],
  setApprovalFilter: vi.fn(),
  mediaTypeFilter: 'all',
  setMediaTypeFilter: vi.fn(),
  recurringOnly: false,
  setRecurringOnly: vi.fn(),
  unreadOnly: false,
  setUnreadOnly: vi.fn(),
  appliedFilterCount: 0,
  customRange: false,
  applyCustomRange: vi.fn(),
  pauseStatus: null as any,
  reloadCalendarView: vi.fn(),
  reloadPauseStatus: vi.fn(),
});
let mockCalendar = createMockCalendar();

// The heavy calendar tree never renders in these tests: `useIntegrationList`
// returns `isLoading: true`, so the component short-circuits to the loading
// state. The mount `useEffect` (which owns the `isSameOrigin` logic under test)
// still runs because it is declared above that early return.
vi.mock('@postmill-ai/frontend/components/launches/calendar.context', () => ({
  CalendarWeekProvider: ({ children }: any) => <>{children}</>,
  useCalendar: () => mockCalendar,
  DEFAULT_METRIC_FILTERS: {
    views: { op: 'gte', value: null },
    likes: { op: 'gte', value: null },
    comments: { op: 'gte', value: null },
  },
}));
vi.mock('@postmill-ai/frontend/components/launches/calendar', () => ({
  UndatedDraftsTray: (): null => null,
  useCalendar: () => ({ startDate: '', endDate: '', posts: [] as never[] }),
}));
// `LaunchesAgentContext` pulls useCalendar from the aliased path, which resolves
// to this same module — so the mock has to carry it too, or the component throws
// "No useCalendar export is defined" as soon as this file shares a worker with
// something that has already loaded the alias.
vi.mock('./calendar', () => ({
  Calendar: (): null => null,
  UndatedDraftsTray: (): null => null,
  useCalendar: () => ({ startDate: null as null, endDate: null as null, posts: [] as never[] }),
}));
vi.mock('@postmill-ai/frontend/components/agent/agent-context-bridge', () => ({
  pushAgentUiContext: () => () => {},
}));
vi.mock('@postmill-ai/frontend/components/layout/loading', () => ({
  LoadingComponent: () => <div data-testid="loading" />,
}));
vi.mock('next/navigation', () => ({
  useSearchParams: () => ({ get: (k: string) => searchParams[k] ?? null }),
  useRouter: () => ({ replace: mockReplace }),
  usePathname: () => '/posts',
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: mockOpenModal }),
  useDecisionModal: () => ({ open: vi.fn().mockResolvedValue(true) }),
}));
vi.mock('@postmill-ai/frontend/components/launches/post-detail/post.detail.modal', () => ({
  PostDetailModal: ({ postId }: { postId: string }) => (
    <div data-testid="post-detail" data-post-id={postId} />
  ),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mockShow }),
}));
vi.mock('@postmill-ai/helpers/utils/use.fire.events', () => ({
  useFireEvents: () => vi.fn(),
}));
vi.mock('@postmill-ai/frontend/components/launches/helpers/dnd.provider', () => ({
  DNDProvider: ({ children }: any) => <>{children}</>,
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback?: string) => fallback || key,
}));
vi.mock('@postmill-ai/frontend/components/layout/set.timezone', () => ({
  newDayjs: (...args: any[]) => dayjs(...args),
  getTimezone: () => 'UTC',
}));
vi.mock('@postmill-ai/frontend/components/launches/helpers/use.integration.list', () => ({
  useIntegrationList: () => ({
    isLoading: integrationsLoading,
    data: (integrationsLoading ? undefined : []) as undefined | never[],
    mutate: vi.fn(),
    error: undefined as undefined,
  }),
}));
vi.mock('@postmill-ai/frontend/components/settings/brand/use-brands', () => ({
  useBrands: () => ({
    data: brandsLoading ? undefined : brands,
    isLoading: brandsLoading,
  }),
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({ isResolved: true, hasPermission: () => true }),
}));
vi.mock('@postmill-ai/frontend/components/launches/add.provider.component', () => ({
  useAddProvider: () => vi.fn(),
}));
vi.mock('@postmill-ai/frontend/components/ui/onboarding-empty-state', () => ({
  OnboardingEmptyState: () => <div data-testid="onboarding-empty-state" />,
}));
vi.mock('@postmill-ai/react/helpers/safe.image', () => ({
  default: ({ alt }: any) => <span aria-label={alt} />,
}));
vi.mock('@postmill-ai/frontend/components/shared/platform-avatar', () => ({
  PlatformAvatar: (): null => null,

}));

import { LaunchesComponent } from './launches.component';
import { Filters } from './filters';

describe('LaunchesComponent — isSameOrigin (3.5)', () => {
  const originalOpener = Object.getOwnPropertyDescriptor(window, 'opener');
  const originalClose = window.close;

  beforeEach(() => {
    vi.clearAllMocks();
    searchParams = {};
    integrationsLoading = true;
    window.close = vi.fn();
  });

  afterEach(() => {
    if (originalOpener) {
      Object.defineProperty(window, 'opener', originalOpener);
    } else {
      // @ts-ignore
      delete (window as any).opener;
    }
    window.close = originalClose;
  });

  it('does not throw when a cross-origin opener.location.origin getter throws', () => {
    const postMessage = vi.fn();
    const throwingOpener = {
      postMessage,
      get location(): Location {
        throw new DOMException('cross-origin', 'SecurityError');
      },
    };
    Object.defineProperty(window, 'opener', {
      configurable: true,
      value: throwingOpener,
    });
    searchParams = { msg: 'hello' };

    expect(() => render(<LaunchesComponent />)).not.toThrow();
    // isSameOrigin returned false → no cross-origin postMessage attempted.
    expect(postMessage).not.toHaveBeenCalled();
    // Toast for the `msg` param still fires.
    expect(mockShow).toHaveBeenCalledWith('hello', 'success');
  });

  it('posts a message back to a same-origin opener', () => {
    const postMessage = vi.fn();
    const sameOrigin = {
      postMessage,
      location: { origin: window.location.origin } as Location,
    };
    Object.defineProperty(window, 'opener', {
      configurable: true,
      value: sameOrigin,
    });
    searchParams = { added: '1' };

    render(<LaunchesComponent />);
    expect(postMessage).toHaveBeenCalled();
    expect(window.close).toHaveBeenCalled();
  });

  it('does not auto-close when there is no msg/added param', () => {
    const postMessage = vi.fn();
    Object.defineProperty(window, 'opener', {
      configurable: true,
      value: { postMessage, location: { origin: window.location.origin } },
    });
    searchParams = {};

    render(<LaunchesComponent />);
    expect(window.close).not.toHaveBeenCalled();
  });
});

describe('LaunchesComponent — ?post= deep link', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    searchParams = {};
    integrationsLoading = false;
    brandsLoading = false;
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ posts: [{ brandId: 'brand-1' }] }),
    });
  });

  it('opens the post detail modal for the linked post', async () => {
    searchParams = { post: 'post-42' };

    render(<LaunchesComponent />);

    await waitFor(() => expect(mockOpenModal).toHaveBeenCalledTimes(1));
    const children = mockOpenModal.mock.calls[0][0].children;
    expect(children.props.postId).toBe('post-42');
    expect(children.props.timezone).toBe('America/New_York');
    expect(mockFetch).toHaveBeenCalledWith('/posts/post-42');
    // The param is dropped, so closing the modal doesn't leave a URL that reopens it.
    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/posts', { scroll: false }));
  });

  it('waits for brands before resolving the linked post brand zone', async () => {
    searchParams = { post: 'post-42' };
    brandsLoading = true;
    const { rerender } = render(<LaunchesComponent />);

    expect(mockOpenModal).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();

    brandsLoading = false;
    rerender(<LaunchesComponent />);

    await waitFor(() => expect(mockOpenModal).toHaveBeenCalledTimes(1));
    expect(mockOpenModal.mock.calls[0][0].children.props.timezone).toBe(
      'America/New_York'
    );
  });

  it('opens nothing without the param', async () => {
    render(<LaunchesComponent />);

    await waitFor(() => expect(mockReplace).not.toHaveBeenCalled());
    expect(mockOpenModal).not.toHaveBeenCalled();
  });
});


describe('Filters — visible calendar navigation and quick filters', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCalendar = createMockCalendar();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-18T12:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('navigates backward, forward, and to today without opening the drawer', () => {
    render(<Filters />);

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(mockCalendar.setFilters).toHaveBeenCalledWith({
      startDate: '2026-11-23',
      endDate: '2026-11-29',
      display: 'week',
    });

    fireEvent.click(screen.getByRole('button', { name: 'Previous' }));
    expect(mockCalendar.setFilters).toHaveBeenCalledWith({
      startDate: '2026-11-09',
      endDate: '2026-11-15',
      display: 'week',
    });

    mockCalendar.startDate = '2026-11-23';
    mockCalendar.endDate = '2026-11-29';
    fireEvent.click(screen.getByRole('button', { name: 'Today' }));
    expect(mockCalendar.setFilters).toHaveBeenCalledWith({
      startDate: '2026-11-16',
      endDate: '2026-11-22',
      display: 'week',
    });
  });

  it('switches between day, week, and month from the header tabs', () => {
    render(<Filters />);

    fireEvent.click(screen.getByRole('tab', { name: 'Day' }));
    expect(mockCalendar.setFilters).toHaveBeenLastCalledWith({
      startDate: '2026-11-18',
      endDate: '2026-11-18',
      display: 'day',
    });

    fireEvent.click(screen.getByRole('tab', { name: 'Week' }));
    expect(mockCalendar.setFilters).toHaveBeenLastCalledWith({
      startDate: '2026-11-16',
      endDate: '2026-11-22',
      display: 'week',
    });

    fireEvent.click(screen.getByRole('tab', { name: 'Month' }));
    expect(mockCalendar.setFilters).toHaveBeenLastCalledWith({
      startDate: '2026-11-01',
      endDate: '2026-11-30',
      display: 'month',
    });
  });

  it('uses the shared channel, campaign, and status handlers', () => {
    render(<Filters />);

    fireEvent.click(screen.getByRole('button', { name: 'All channels' }));
    fireEvent.click(screen.getByRole('option', { name: /Instagram account/ }));
    expect(mockCalendar.setChannelFilter).toHaveBeenCalledWith(['channel-1']);

    fireEvent.click(screen.getByRole('button', { name: 'All campaigns' }));
    fireEvent.click(screen.getByRole('option', { name: 'Winter launch' }));
    expect(mockCalendar.setCampaignFilter).toHaveBeenCalledWith(['campaign-1']);

    fireEvent.click(screen.getByRole('button', { name: 'All statuses' }));
    fireEvent.click(screen.getByRole('option', { name: 'Published' }));
    expect(mockCalendar.setListState).toHaveBeenCalledWith('published');
  });

  it('offers the held list while the organization is not paused', () => {
    mockCalendar.pauseStatus = {
      paused: false,
      missedPosts: [
        {
          id: 'post-1',
          kind: 'repeat',
          content: 'Weekly series',
          publishDate: '2030-01-01T00:00:00.000Z',
          pausedAt: '2026-12-14T09:00:00.000Z',
          intervalInDays: 7,
          integration: {
            name: 'Main',
            providerIdentifier: 'x',
            providerVersion: 'v1',
          },
        },
      ],
    };
    render(<Filters />);

    fireEvent.click(screen.getByRole('button', { name: /Held posts/ }));

    expect(mockOpenModal).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Held posts' })
    );
  });

  it('keeps the drawer status control on the same shared handler', () => {
    mockCalendar.listState = 'published';
    mockCalendar.appliedFilterCount = 1;
    render(<Filters />);

    fireEvent.click(screen.getByRole('button', { name: /Filter/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Draft' }));

    expect(mockCalendar.setListState).toHaveBeenCalledWith('draft');
  });

  it('uses logical padding for applied filter chips in RTL', () => {
    mockCalendar.listState = 'published';
    render(
      <div dir="rtl">
        <Filters />
      </div>
    );

    const chip = screen.getByRole('button', { name: 'Remove filter' })
      .parentElement!;
    expect(chip.className).toContain('ps-[12px]');
    expect(chip.className).toContain('pe-[6px]');
    expect(chip.className).not.toMatch(/\bpl-\[/);
    expect(chip.className).not.toMatch(/\bpr-\[/);
  });

  it('uses logical start/end utilities for the drawer content search in RTL', () => {
    render(
      <div dir="rtl">
        <Filters />
      </div>
    );

    const input = screen.getByPlaceholderText('Search post content...');
    expect(input.className).toContain('ps-[38px]');
    expect(input.className).toContain('pe-[10px]');
    expect(input.className).not.toMatch(/\bpl-\[/);
    expect(input.className).not.toMatch(/\bpr-\[/);

    const icon = input.parentElement?.querySelector('svg');
    expect(icon).toBeTruthy();
    expect(icon!.getAttribute('class')).toContain('start-[12px]');
    expect(icon!.getAttribute('class')).not.toMatch(/\bleft-\[/);
  });
});
