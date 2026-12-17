import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import useSWR from 'swr';
import { ScheduleTimeline } from './schedule.timeline';

const mockPush = vi.fn();
let mockCanCreatePosts = true;

vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({
    isResolved: true,
    hasPermission: () => mockCanCreatePosts,
  }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn(),
}));

vi.mock('swr', () => ({
  default: vi.fn(),
}));

vi.mock('@postmill-ai/frontend/components/analytics/kit/states', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@postmill-ai/frontend/components/analytics/kit/states')>()),
  TabSkeleton: ({ variant }: { variant: string }) => (
    <div data-testid="tab-skeleton" data-variant={variant} />
  ),
}));
vi.mock('@postmill-ai/frontend/components/ui/onboarding-empty-state', () => ({
  OnboardingEmptyState: ({ title, description }: { title: string; description: string }) => (
    <div data-testid="empty-state">
      <span data-testid="empty-title">{title}</span>
      <span data-testid="empty-description">{description}</span>
    </div>
  ),
}));

vi.mock('@postmill-ai/frontend/components/analytics/kit/channel-avatar', () => ({
  ChannelAvatar: (props: { identifier?: string; name?: string; size?: number }) => (
    <div
      data-testid="channel-avatar"
      data-identifier={props.identifier}
      data-name={props.name}
      data-size={props.size}
    />
  ),
}));

describe('ScheduleTimeline', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    mockCanCreatePosts = true;
    (useSWR as ReturnType<typeof vi.fn>).mockReturnValue({
      data: undefined,
      error: undefined,
      isLoading: false,
      mutate: vi.fn(),
    });
  });

  it('renders a skeleton while loading', () => {
    (useSWR as ReturnType<typeof vi.fn>).mockReturnValue({
      data: undefined,
      error: undefined,
      isLoading: true,
      mutate: vi.fn(),
    });

    render(<ScheduleTimeline />);

    const skeleton = screen.getByTestId('tab-skeleton');
    expect(skeleton).toBeTruthy();
    expect(skeleton.getAttribute('data-variant')).toBe('list');
  });

  it('renders an error with retry when the request fails without cached data', () => {
    const mutate = vi.fn();
    (useSWR as ReturnType<typeof vi.fn>).mockReturnValue({
      data: undefined,
      error: new Error('Failed to load schedule'),
      isLoading: false,
      mutate,
    });

    render(<ScheduleTimeline />);

    expect(screen.getByText('Something went wrong')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(mutate).toHaveBeenCalledTimes(1);
  });

  it('renders the empty state when there are no schedule days', () => {
    (useSWR as ReturnType<typeof vi.fn>).mockReturnValue({
      data: { days: [], gaps: [] },
      error: undefined,
      isLoading: false,
      mutate: vi.fn(),
    });

    render(<ScheduleTimeline />);

    expect(screen.getByTestId('empty-state')).toBeTruthy();
    expect(screen.getByTestId('empty-title').textContent).toBe('No upcoming posts');
    expect(screen.getByTestId('empty-description').textContent).toBe(
      'Create a post to fill your calendar.'
    );
  });

  it('renders day cards with counts, labels, and upcoming posts', () => {
    window.localStorage.setItem('timezone', 'UTC');
    (useSWR as ReturnType<typeof vi.fn>).mockReturnValue({
      data: {
        days: [
          { date: '2026-07-06', count: 2 },
          { date: '2026-07-07', count: 1 },
        ],
        gaps: [],
      },
      error: undefined,
      isLoading: false,
      mutate: vi.fn(),
    });

    render(
      <ScheduleTimeline
        upcomingPosts={[
          {
            id: 'post-1',
            content: 'First post',
            publishDate: '2026-07-06T09:00:00Z',
            channelName: 'Channel A',
            providerIdentifier: 'twitter',
            providerName: 'X',
          },
          {
            id: 'post-2',
            content: null,
            publishDate: '2026-07-06T14:00:00Z',
            channelName: null,
            providerIdentifier: null,
          },
          {
            id: 'post-3',
            content: 'Solo post',
            publishDate: '2026-07-07T10:00:00Z',
            channelName: 'Channel B',
            providerIdentifier: 'linkedin',
            providerName: 'LinkedIn',
          },
        ]}
      />
    );

    // Day labels and numbers
    expect(screen.getByText('Mon')).toBeTruthy();
    expect(screen.getByText('6')).toBeTruthy();
    expect(screen.getByText('Tue')).toBeTruthy();
    expect(screen.getByText('7')).toBeTruthy();

    // Post counts
    expect(screen.getByText('2')).toBeTruthy();
    expect(screen.getByText('1')).toBeTruthy();

    // Pluralization
    expect(screen.getByText('posts')).toBeTruthy();
    expect(screen.getByText('post')).toBeTruthy();

    // Post rows (only first two per day)
    expect(screen.getByText('First post')).toBeTruthy();
    expect(screen.getByText('Untitled')).toBeTruthy();
    expect(screen.getByText('Solo post')).toBeTruthy();

    expect(screen.getByText('X · Channel A')).toBeTruthy();
    expect(screen.getByText('Unavailable platform · Unnamed channel')).toBeTruthy();
    expect(screen.getByText('LinkedIn · Channel B')).toBeTruthy();
  });

  it('groups upcoming posts by the profile timezone used for schedule days', () => {
    localStorage.setItem('timezone', 'America/New_York');
    (useSWR as ReturnType<typeof vi.fn>).mockReturnValue({
      data: {
        days: [
          { date: '2026-06-11', count: 1 },
          { date: '2026-06-12', count: 0 },
        ],
        gaps: [],
      },
      error: undefined,
      isLoading: false,
      mutate: vi.fn(),
    });

    render(
      <ScheduleTimeline
        upcomingPosts={[
          {
            id: 'post-boundary',
            content: 'Boundary post',
            publishDate: '2026-06-12T01:00:00Z',
            channelName: 'Channel A',
            providerIdentifier: 'twitter',
          },
        ]}
      />
    );

    const days = Array.from(
      screen.getByRole('region', { name: 'Upcoming schedule' }).children
    ) as HTMLElement[];
    expect(days[0].textContent).toContain('Boundary post');
    expect(days[1].textContent).not.toContain('Boundary post');
  });

  it('groups a near-midnight post by the profile timezone day', () => {
    window.localStorage.setItem('timezone', 'America/Los_Angeles');
    (useSWR as ReturnType<typeof vi.fn>).mockReturnValue({
      data: {
        days: [
          { date: '2026-07-06', count: 1 },
          { date: '2026-07-07', count: 0 },
        ],
        gaps: [],
      },
      error: undefined,
      isLoading: false,
      mutate: vi.fn(),
    });

    render(
      <ScheduleTimeline
        upcomingPosts={[
          {
            id: 'post-late',
            content: 'Late night post',
            publishDate: '2026-07-07T06:30:00Z',
            channelName: 'Channel A',
            providerIdentifier: 'twitter',
            providerName: 'X',
          },
        ]}
      />
    );

    const dayCards = screen.getByRole('region', { name: 'Upcoming schedule' }).children;
    expect(within(dayCards[0] as HTMLElement).getByText('Late night post')).toBeTruthy();
    expect(within(dayCards[1] as HTMLElement).queryByText('Late night post')).toBeNull();
  });

  it('opens the post a chip stands for', () => {
    (useSWR as ReturnType<typeof vi.fn>).mockReturnValue({
      data: { days: [{ date: '2026-07-06', count: 1 }], gaps: [] },
      error: undefined,
      isLoading: false,
      mutate: vi.fn(),
    });

    render(
      <ScheduleTimeline
        upcomingPosts={[
          {
            id: 'post-1',
            content: 'First post',
            publishDate: '2026-07-06T09:00:00Z',
            channelName: 'Channel A',
            providerIdentifier: 'twitter',
            providerName: 'X',
          },
        ]}
      />
    );

    // The chip already holds the post id — it used to be an inert div.
    fireEvent.click(screen.getByText('First post').closest('button')!);
    expect(mockPush).toHaveBeenCalledWith('/posts?post=post-1');
  });

  it('highlights gap days and navigates to the composer when Fill is clicked', () => {
    (useSWR as ReturnType<typeof vi.fn>).mockReturnValue({
      data: {
        days: [{ date: '2026-07-08', count: 0 }, { date: '2026-07-09', count: 1 }],
        gaps: ['2026-07-08'],
      },
      error: undefined,
      isLoading: false,
      mutate: vi.fn(),
    });

    render(<ScheduleTimeline />);

    const fillButton = screen.getByRole('button', { name: 'Fill' });
    expect(fillButton).toBeTruthy();

    fireEvent.click(fillButton);

    expect(mockPush).toHaveBeenCalledTimes(1);
    expect(mockPush).toHaveBeenCalledWith('/posts/post?date=2026-07-08T10:00:00');
  });

  it('hides the Fill mutation from a read-only viewer', () => {
    mockCanCreatePosts = false;
    (useSWR as ReturnType<typeof vi.fn>).mockReturnValue({
      data: {
        days: [
          { date: '2026-07-08', count: 1 },
          { date: '2026-07-09', count: 0 },
        ],
        gaps: ['2026-07-09'],
      },
      error: undefined,
      isLoading: false,
      mutate: vi.fn(),
    });

    render(<ScheduleTimeline />);
    // A non-empty day keeps the timeline rendered instead of the empty state.
    expect(screen.getByRole('region', { name: 'Upcoming schedule' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Fill' })).toBeNull();
  });

  it('provides scroll controls and disables them at the reachable boundaries', () => {
    (useSWR as ReturnType<typeof vi.fn>).mockReturnValue({
      data: {
        days: Array.from({ length: 7 }, (_, index) => ({
          date: `2026-07-${String(index + 1).padStart(2, '0')}`,
          count: index,
        })),
        gaps: [],
      },
      error: undefined,
      isLoading: false,
      mutate: vi.fn(),
    });

    render(<ScheduleTimeline />);
    const scroller = screen.getByRole('region', { name: 'Upcoming schedule' });
    const scrollBy = vi.fn();
    Object.defineProperties(scroller, {
      clientWidth: { configurable: true, value: 300 },
      scrollWidth: { configurable: true, value: 700 },
      scrollLeft: { configurable: true, value: 0, writable: true },
      scrollBy: { configurable: true, value: scrollBy },
    });
    fireEvent(window, new Event('resize'));

    const previous = screen.getByRole('button', { name: 'Previous days' }) as HTMLButtonElement;
    const next = screen.getByRole('button', { name: 'Next days' }) as HTMLButtonElement;
    expect(previous.disabled).toBe(true);
    expect(next.disabled).toBe(false);

    fireEvent.click(next);
    expect(scrollBy).toHaveBeenLastCalledWith({ left: 240 });

    scroller.scrollLeft = 400;
    fireEvent.scroll(scroller);
    expect(previous.disabled).toBe(false);
    expect(next.disabled).toBe(true);

    fireEvent.click(previous);
    expect(scrollBy).toHaveBeenLastCalledWith({ left: -240 });
  });

  it('does not show scroll controls when every day already fits', () => {
    (useSWR as ReturnType<typeof vi.fn>).mockReturnValue({
      data: { days: [{ date: '2026-07-06', count: 1 }], gaps: [] },
      error: undefined,
      isLoading: false,
      mutate: vi.fn(),
    });

    render(<ScheduleTimeline />);
    const scroller = screen.getByRole('region', { name: 'Upcoming schedule' });
    Object.defineProperties(scroller, {
      clientWidth: { configurable: true, value: 300 },
      scrollWidth: { configurable: true, value: 300 },
      scrollLeft: { configurable: true, value: 0 },
    });
    fireEvent(window, new Event('resize'));

    expect(screen.queryByRole('button', { name: 'Previous days' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Next days' })).toBeNull();
  });
});
