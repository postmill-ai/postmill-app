import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { RecommendationsStrip } from './recommendations.strip';

const mockPush = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn(),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (_key: string, fallback: string, vars?: Record<string, unknown>) =>
      vars
        ? fallback.replace(/\{\{(\w+)\}\}/g, (_match, key) => String(vars[key]))
        : fallback,
}));

const mockUseRecommendations = vi.fn();

vi.mock('@postmill-ai/frontend/components/analytics/hooks/useRecommendations', () => ({
  useRecommendations: () => mockUseRecommendations(),
}));
vi.mock('@postmill-ai/frontend/components/ui/onboarding-empty-state', () => ({
  OnboardingEmptyState: ({ title }: { title: string }) => <div data-testid="empty-state">{title}</div>,
}));

describe('RecommendationsStrip', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const recommendations = [
    {
      type: 'best_time',
      title: 'Post on Tuesday mornings',
      description: 'Your audience is most active between 9am and 11am on Tuesdays.',
      action: 'Schedule now',
      link: '/posts?date=2024-01-01',
      priority: 1,
    },
    {
      type: 'channel_gap',
      title: 'Connect LinkedIn',
      description: 'You have no LinkedIn channel connected yet.',
      action: 'Add channel',
      link: '/settings?tab=channels',
      priority: 2,
    },
    {
      type: 'engagement_drop',
      title: 'Engagement is down',
      description: 'Your engagement dropped 12% this week.',
      action: 'View analytics',
      link: '/analytics',
      priority: 3,
    },
  ];

  it('renders the list skeleton while loading', () => {
    mockUseRecommendations.mockReturnValue({ data: undefined, isLoading: true });

    const { container } = render(<RecommendationsStrip />);

    expect(container.querySelector('.animate-pulse')).toBeTruthy();
  });

  it('renders recommendation cards with priority badges and content', () => {
    mockUseRecommendations.mockReturnValue({
      data: { recommendations },
      isLoading: false,
    });

    render(<RecommendationsStrip />);

    expect(screen.getByText('High')).toBeTruthy();
    expect(screen.getByText('Medium')).toBeTruthy();
    expect(screen.getByText('Low')).toBeTruthy();

    expect(screen.getByText('Post on Tuesday mornings')).toBeTruthy();
    expect(screen.getByText('Connect LinkedIn')).toBeTruthy();
    expect(screen.getByText('Engagement is down')).toBeTruthy();

    expect(screen.getByText('Your audience is most active between 9am and 11am on Tuesdays.')).toBeTruthy();

    expect(screen.getByText('Schedule now')).toBeTruthy();
    expect(screen.getByText('Add channel')).toBeTruthy();
    expect(screen.getByText('View analytics')).toBeTruthy();

    expect(screen.getByText('best time')).toBeTruthy();
    expect(screen.getByText('channel gap')).toBeTruthy();
  });

  it('shows a retryable error instead of no recommendations after an initial failure', () => {
    const mutate = vi.fn();
    mockUseRecommendations.mockReturnValue({
      data: undefined,
      error: new Error('Failed to fetch recommendations'),
      isLoading: false,
      mutate,
    });
    render(<RecommendationsStrip />);

    expect(screen.queryByTestId('empty-state')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(mutate).toHaveBeenCalledTimes(1);
  });

  it('renders an empty state when there are no recommendations', () => {
    mockUseRecommendations.mockReturnValue({
      data: { recommendations: [] },
      isLoading: false,
    });

    render(<RecommendationsStrip />);
    expect(screen.getByTestId('empty-state')).toBeTruthy();
  });

  it('renders an empty state when data is undefined', () => {
    mockUseRecommendations.mockReturnValue({
      data: undefined,
      isLoading: false,
    });

    render(<RecommendationsStrip />);
    expect(screen.getByTestId('empty-state')).toBeTruthy();
  });

  it('navigates to the recommendation link when the action button is clicked', () => {
    mockUseRecommendations.mockReturnValue({
      data: { recommendations },
      isLoading: false,
    });

    render(<RecommendationsStrip />);

    fireEvent.click(screen.getByText('Schedule now'));
    expect(mockPush).toHaveBeenCalledWith('/posts?date=2024-01-01');

    fireEvent.click(screen.getByText('Add channel'));
    expect(mockPush).toHaveBeenCalledWith('/settings?tab=channels');
  });

  it('renders the shared structured best-time answer', () => {
    mockUseRecommendations.mockReturnValue({
      data: {
        recommendations: [
          {
            type: 'best_time',
            title: 'Best time to post',
            description: 'Server copy',
            action: 'Schedule a post',
            link: '/posts',
            priority: 2,
            bestTime: {
              day: 1,
              hour: 4,
              tz: 'Asia/Shanghai',
              sampleSize: 4,
            },
          },
        ],
      },
      isLoading: false,
    });

    render(<RecommendationsStrip />);

    expect(screen.getByText('Monday · 4:00 AM')).toBeTruthy();
    expect(screen.getByText(/Asia\/Shanghai time/)).toBeTruthy();
    expect(screen.getByText(/Based on 4 posts/)).toBeTruthy();
  });

  it('does not name a thin-data best-time slot on Home', () => {
    mockUseRecommendations.mockReturnValue({
      data: {
        recommendations: [
          {
            type: 'best_time',
            title: 'Best time to post',
            description: 'Publish more posts.',
            action: 'View analytics',
            link: '/analytics/v2?tab=insights',
            priority: 2,
            bestTime: {
              day: null,
              hour: null,
              tz: 'Asia/Manila',
              sampleSize: 22,
            },
          },
        ],
      },
      isLoading: false,
    });

    render(<RecommendationsStrip />);

    expect(screen.getByText('Not enough data yet')).toBeTruthy();
    expect(screen.queryByText(/Monday/)).toBeNull();
    expect(screen.getByText(/Based on 22 posts/)).toBeTruthy();
  });

  it('limits the rendered cards to the first four recommendations without duplicate keys', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockUseRecommendations.mockReturnValue({
      data: { recommendations: [...recommendations, ...recommendations] },
      isLoading: false,
    });

    render(<RecommendationsStrip />);

    expect(screen.getAllByText(/Post on Tuesday mornings|Connect LinkedIn|Engagement is down/).length).toBeGreaterThanOrEqual(4);
    expect(screen.getAllByRole('button').length).toBe(4);
    expect(
      error.mock.calls.flat().some((value) => String(value).includes('same key'))
    ).toBe(false);
    error.mockRestore();
  });
});
