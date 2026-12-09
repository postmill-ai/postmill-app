import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

const mockPush = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: mockPush }) }));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () =>
    (_k: string, d: string, params?: Record<string, string | number>) =>
      Object.entries(params || {}).reduce(
        (text, [key, value]) => text.replaceAll(`{{${key}}}`, String(value)),
        d
      ),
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

  it('says when a best-time recommendation has too little data', () => {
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
            bestTime: { day: null, hour: null, tz: 'Asia/Manila', sampleSize: 1 },
          },
        ],
      },
      isLoading: false,
      error: undefined,
    });

    render(<RecommendationsTab />);

    expect(screen.getByText('Not enough data yet')).toBeTruthy();
    expect(screen.getByText(/Based on 1 post/)).toBeTruthy();
  });

  it('formats a structured best-time answer with its sample and zone', () => {
    window.localStorage.setItem('timezone', 'Asia/Manila');
    mockUseRecommendations.mockReturnValue({
      data: {
        recommendations: [
          {
            type: 'best_time',
            title: 'Legacy English title',
            description: 'Highest engagement window.',
            action: 'Schedule a post',
            link: '/posts',
            priority: 2,
            bestTime: { day: 1, hour: 4, tz: 'Asia/Manila', sampleSize: 3 },
          },
        ],
      },
      isLoading: false,
      error: undefined,
    });

    render(<RecommendationsTab />);

    expect(screen.getByText('Best Time to Post: Monday · 4:00 AM')).toBeTruthy();
    expect(screen.getByText('Based on 3 posts · GMT+8 Manila')).toBeTruthy();
    expect(screen.queryByText('Legacy English title')).toBeNull();
  });
});
