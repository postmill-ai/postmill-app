import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (_k: string, d: string, vars?: Record<string, unknown>) =>
      vars ? d.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(vars[k])) : d,
}));

const mockUseBestTime = vi.fn();
vi.mock('../hooks/useBestTime', () => ({
  useBestTime: (integrations?: string[], integration?: string) =>
    mockUseBestTime(integrations, integration),
}));

const mockUseIntegrationList = vi.fn(() => ({ data: [] as any[] }));
vi.mock('@postmill-ai/frontend/components/launches/helpers/use.integration.list', () => ({
  useIntegrationList: () => mockUseIntegrationList(),
}));

import { BestTimeTab } from './best-time.tab';

const DAY_LABELS = [
  { key: 'day_short_sun', fallback: 'Sun' },
  { key: 'day_short_mon', fallback: 'Mon' },
  { key: 'day_short_tue', fallback: 'Tue' },
  { key: 'day_short_wed', fallback: 'Wed' },
  { key: 'day_short_thu', fallback: 'Thu' },
  { key: 'day_short_fri', fallback: 'Fri' },
  { key: 'day_short_sat', fallback: 'Sat' },
];
const HOUR_LABELS = Array.from({ length: 24 }, (_, i) => ({
  key: `hour_label_clock_${i}`,
  fallback: String(i),
}));

describe('BestTimeTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.setItem('isUS', 'US');
  });

  it('renders the loading state', () => {
    mockUseBestTime.mockReturnValue({ data: undefined, isLoading: true, DAY_LABELS, HOUR_LABELS });
    const { container } = render(<BestTimeTab />);
    expect(container.querySelector('.animate-pulse')).toBeTruthy();
  });

  it('renders the empty state when there is no heatmap', () => {
    mockUseBestTime.mockReturnValue({ data: { heatmap: [] }, isLoading: false, DAY_LABELS, HOUR_LABELS });
    const onContentStatus = vi.fn();
    render(<BestTimeTab onContentStatus={onContentStatus} />);
    expect(screen.getByText(/No data available yet/i)).toBeTruthy();
    expect(onContentStatus).toHaveBeenCalledWith('empty');
  });

  it('reports a settled request error', () => {
    const onContentStatus = vi.fn();
    mockUseBestTime.mockReturnValue({
      data: undefined,
      error: new Error('boom'),
      isLoading: false,
      DAY_LABELS,
      HOUR_LABELS,
    });
    render(<BestTimeTab onContentStatus={onContentStatus} />);
    expect(onContentStatus).toHaveBeenCalledWith('error');
  });

  it('renders the heatmap grid across the full engagement colour range', () => {
    // Varied avgEngagement / maxAvg ratios exercise every getColorClass branch.
    const heatmap = [0, 0.05, 0.2, 0.4, 0.6, 0.9].map((ratio, i) => ({
      day: i % 7,
      hour: i,
      engagement: ratio * 100,
      postCount: 3,
      avgEngagement: ratio * 100,
    }));
    mockUseBestTime.mockReturnValue({ data: { heatmap }, isLoading: false, DAY_LABELS, HOUR_LABELS });
    const onContentStatus = vi.fn();
    render(<BestTimeTab integrations={['i1']} onContentStatus={onContentStatus} />);

    expect(mockUseBestTime).toHaveBeenCalledWith(['i1'], undefined);
    expect(screen.getByText(/Best Time to Post/i)).toBeTruthy();
    expect(onContentStatus).toHaveBeenCalledWith('content');
  });

  it('shows a "based on N posts" caption and mutes low-confidence cells (6.4)', () => {
    const heatmap = [
      { day: 0, hour: 0, engagement: 100, postCount: 10, avgEngagement: 100, confidence: 'high' as const },
      { day: 0, hour: 1, engagement: 5, postCount: 1, avgEngagement: 5, confidence: 'low' as const },
    ];
    mockUseBestTime.mockReturnValue({ data: { heatmap }, isLoading: false, DAY_LABELS, HOUR_LABELS });
    const { container } = render(<BestTimeTab integrations={['i1']} />);
    expect(screen.getByText(/Based on 11 posts/i)).toBeTruthy();
    expect(container.querySelector('.opacity-40')).toBeTruthy();
  });

  it('shows an empty state when every cell has zero engagement', () => {
    mockUseBestTime.mockReturnValue({
      data: {
        heatmap: [{ day: 0, hour: 0, engagement: 0, postCount: 2, avgEngagement: 0 }],
        bestSlots: [],
      },
      isLoading: false,
      DAY_LABELS,
      HOUR_LABELS,
    });
    render(<BestTimeTab />);

    expect(screen.getByText(/No data available yet/i)).toBeTruthy();
  });

  it('uses the shared slot format and global tooltip contract', () => {
    mockUseBestTime.mockReturnValue({
      data: {
        heatmap: [
          { day: 0, hour: 0, engagement: 0, postCount: 0, avgEngagement: 0 },
          { day: 1, hour: 0, engagement: 0, postCount: 0, avgEngagement: 0 },
          { day: 1, hour: 4, engagement: 30, postCount: 3, avgEngagement: 10 },
        ],
        bestSlots: [{ day: 1, hour: 4, postCount: 3, avgEngagement: 10 }],
      },
      isLoading: false,
      DAY_LABELS,
      HOUR_LABELS,
    });
    const { container } = render(<BestTimeTab />);

    expect(screen.getByText('Monday · 4:00 AM')).toBeTruthy();
    expect(screen.getAllByText(/Based on 3 posts/i)).toHaveLength(2);
    expect(
      Array.from(container.querySelectorAll('[data-tooltip-id="tooltip"]')).some(
        (cell) =>
          cell.getAttribute('data-tooltip-content')?.includes('Mon 4:00 AM')
      )
    ).toBe(true);
    expect(container.querySelector('[title]')).toBeNull();
  });

  it('renders compact single-line header labels outside the US rule', () => {
    window.localStorage.setItem('isUS', 'GLOBAL');
    mockUseBestTime.mockReturnValue({
      data: {
        heatmap: [
          { day: 1, hour: 0, engagement: 0, postCount: 0, avgEngagement: 0 },
          { day: 1, hour: 4, engagement: 30, postCount: 3, avgEngagement: 10 },
        ],
        bestSlots: [{ day: 1, hour: 4, postCount: 3, avgEngagement: 10 }],
      },
      isLoading: false,
      DAY_LABELS,
      HOUR_LABELS,
    });
    const { container } = render(<BestTimeTab />);

    expect(screen.getByText('Monday · 04:00')).toBeTruthy();
    const headerCells = container.querySelectorAll('.whitespace-nowrap');
    expect(headerCells.length).toBeGreaterThanOrEqual(24);
    expect(
      Array.from(container.querySelectorAll('[data-tooltip-id="tooltip"]')).some(
        (cell) =>
          cell.getAttribute('data-tooltip-content')?.includes('Mon 04:00')
      )
    ).toBe(true);
  });

  it('does not name a slot with fewer than three posts', () => {
    mockUseBestTime.mockReturnValue({
      data: {
        heatmap: [{ day: 1, hour: 4, engagement: 10, postCount: 1, avgEngagement: 10 }],
        bestSlots: [{ day: 1, hour: 4, postCount: 1, avgEngagement: 10 }],
      },
      isLoading: false,
      DAY_LABELS,
      HOUR_LABELS,
    });
    render(<BestTimeTab />);

    expect(screen.getByText('Based on 1 post')).toBeTruthy();
    expect(screen.getByText('Not enough data yet')).toBeTruthy();
    expect(screen.queryByText('Monday · 4:00 AM')).toBeNull();
  });

  it('renders a channel select when more than one channel is available (6.4)', () => {
    mockUseIntegrationList.mockReturnValueOnce({
      data: [
        { id: 'i1', name: 'Twitter', identifier: 'x', picture: '' },
        { id: 'i2', name: 'Insta', identifier: 'instagram', picture: '' },
      ],
    } as any);
    mockUseBestTime.mockReturnValue({
      data: { heatmap: [{ day: 0, hour: 0, engagement: 1, postCount: 3, avgEngagement: 1 }] },
      isLoading: false,
      DAY_LABELS,
      HOUR_LABELS,
    });
    render(<BestTimeTab integrations={['i1', 'i2']} />);
    expect(screen.getByLabelText('Channel')).toBeTruthy();
  });
});
