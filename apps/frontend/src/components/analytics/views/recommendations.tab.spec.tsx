import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

const mockPush = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: mockPush }) }));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (_k: string, d: string, vars?: Record<string, unknown>) =>
      vars ? d.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(vars[k])) : d,
}));

const mockUseRecommendations = vi.fn();
vi.mock('../hooks/useRecommendations', () => ({
  useRecommendations: () => mockUseRecommendations(),
}));

import { RecommendationsTab } from './recommendations.tab';

describe('RecommendationsTab', () => {
  beforeEach(() => vi.clearAllMocks());

  it('renders the loading state', () => {
    mockUseRecommendations.mockReturnValue({ data: undefined, isLoading: true, error: undefined });
    // Now uses the shared kit TabSkeleton (F5) — assert the pulsing placeholder,
    // matching the sibling tab specs (best-time, channels, content-insights).
    const { container } = render(<RecommendationsTab />);
    expect(container.querySelector('.animate-pulse')).toBeTruthy();
  });

  it('renders the error state', () => {
    mockUseRecommendations.mockReturnValue({ data: undefined, isLoading: false, error: new Error('x') });
    const onContentStatus = vi.fn();
    render(<RecommendationsTab onContentStatus={onContentStatus} />);
    expect(screen.getByText(/Failed to load recommendations/i)).toBeTruthy();
    expect(onContentStatus).toHaveBeenCalledWith('error');
  });

  it('renders the empty state', () => {
    mockUseRecommendations.mockReturnValue({ data: { recommendations: [] }, isLoading: false, error: undefined });
    const onContentStatus = vi.fn();
    render(<RecommendationsTab onContentStatus={onContentStatus} />);
    expect(screen.getByText(/No recommendations yet/i)).toBeTruthy();
    expect(onContentStatus).toHaveBeenCalledWith('empty');
  });

  it('renders items with priority labels and navigates on action click', () => {
    mockUseRecommendations.mockReturnValue({
      data: {
        recommendations: [
          { type: 'best_time', title: 'Post earlier', description: 'd1', action: 'View', link: '/x', priority: 1 },
          { type: 'coverage_gap', title: 'Add a channel', description: 'd2', action: 'Go', link: '/y', priority: 9 },
        ],
      },
      isLoading: false,
      error: undefined,
    });
    const onContentStatus = vi.fn();
    render(<RecommendationsTab onContentStatus={onContentStatus} />);
    expect(screen.getByText('Post earlier')).toBeTruthy();
    expect(onContentStatus).toHaveBeenCalledWith('content');
    expect(screen.getByText('best time')).toBeTruthy();
    expect(screen.getByText('High')).toBeTruthy();
    expect(screen.getByText('Info')).toBeTruthy(); // priority 9 → fallback label

    fireEvent.click(screen.getByText('View'));
    expect(mockPush).toHaveBeenCalledWith('/x');
  });

  it('renders repeated recommendation entries without React duplicate-key warnings', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const recommendations = [
      { type: 'best_time', title: 'Post earlier', description: 'd1', action: 'View', link: '/x', priority: 1 },
      { type: 'coverage_gap', title: 'Add a channel', description: 'd2', action: 'Go', link: '/y', priority: 9 },
    ];
    mockUseRecommendations.mockReturnValue({
      data: { recommendations: [...recommendations, ...recommendations] },
      isLoading: false,
      error: undefined,
    });

    render(<RecommendationsTab />);

    expect(screen.getAllByText(/Post earlier|Add a channel/)).toHaveLength(4);
    expect(
      error.mock.calls.flat().some((value) => String(value).includes('same key'))
    ).toBe(false);
    error.mockRestore();
  });

  it('formats a structured best-time recommendation with its zone and sample', () => {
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
      error: undefined,
    });
    render(<RecommendationsTab />);

    expect(screen.getByText('Monday · 4:00 AM')).toBeTruthy();
    expect(screen.getByText(/Asia\/Shanghai time/)).toBeTruthy();
    expect(screen.getByText(/Based on 4 posts/)).toBeTruthy();
  });

  it('does not name a slot when the server reports no well-sampled day/hour', () => {
    mockUseRecommendations.mockReturnValue({
      data: {
        recommendations: [
          {
            type: 'best_time',
            title: 'Best time to post',
            description: 'Publish more posts to get a reliable best-time recommendation.',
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
      error: undefined,
    });
    render(<RecommendationsTab />);

    expect(screen.getByText('Not enough data yet')).toBeTruthy();
    expect(screen.queryByText(/Monday/)).toBeNull();
    expect(screen.getByText(/Based on 22 posts/)).toBeTruthy();
  });

  it('shows a singular thin-data note instead of naming the slot', () => {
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
              sampleSize: 1,
            },
          },
        ],
      },
      isLoading: false,
      error: undefined,
    });
    render(<RecommendationsTab />);

    expect(screen.getByText('Not enough data yet')).toBeTruthy();
    expect(screen.getByText(/Based on 1 post/)).toBeTruthy();
    expect(screen.queryByText('Monday · 4:00 AM')).toBeNull();
  });
});
