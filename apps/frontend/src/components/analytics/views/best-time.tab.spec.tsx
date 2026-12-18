import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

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

const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(
  (fallback, i) => ({ key: `day_${i}`, fallback }),
);
const HOUR_LABELS = Array.from({ length: 24 }, (_, i) => ({
  key: `hour_${i}`,
  fallback: `${i}`,
}));

describe('BestTimeTab', () => {
  beforeEach(() => vi.clearAllMocks());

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

  it('renders a request error with retry instead of an empty state', () => {
    const onContentStatus = vi.fn();
    const mutate = vi.fn();
    mockUseBestTime.mockReturnValue({
      data: undefined,
      error: new Error('boom'),
      isLoading: false,
      mutate,
      DAY_LABELS,
      HOUR_LABELS,
    });
    render(<BestTimeTab onContentStatus={onContentStatus} />);

    expect(screen.getByText('Failed to load best time data')).toBeTruthy();
    expect(screen.queryByText('No data available yet')).toBeNull();
    expect(onContentStatus).toHaveBeenCalledWith('error');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(mutate).toHaveBeenCalledOnce();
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
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const onContentStatus = vi.fn();
      render(<BestTimeTab integrations={['i1']} onContentStatus={onContentStatus} />);

      expect(mockUseBestTime).toHaveBeenCalledWith(['i1'], undefined);
      expect(screen.getByText(/Best Time to Post/i)).toBeTruthy();
      expect(onContentStatus).toHaveBeenCalledWith('content');
      expect(consoleError.mock.calls.flat().join(' ')).not.toContain('unique "key" prop');
    } finally {
      consoleError.mockRestore();
    }
  });

  it('renders one keyed header for every hour without duplicate-key warnings', () => {
    mockUseBestTime.mockReturnValue({
      data: {
        heatmap: [{ day: 0, hour: 0, engagement: 10, postCount: 3, avgEngagement: 10 }],
      },
      isLoading: false,
      DAY_LABELS,
      HOUR_LABELS,
    });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    window.localStorage.setItem('isUS', 'US');
    try {
      const { container } = render(<BestTimeTab integrations={['i1']} />);
      const headers = Array.from(
        container.querySelectorAll<HTMLElement>('.whitespace-nowrap'),
      );

      expect(headers).toHaveLength(24);
      expect(headers.map((header) => header.textContent)).toEqual(
        HOUR_LABELS.map((label) => label.fallback),
      );
      expect(new Set(headers.map((header) => header.textContent)).size).toBe(24);
      expect(consoleError.mock.calls.flat().join(' ')).not.toContain(
        'unique "key" prop',
      );
    } finally {
      consoleError.mockRestore();
      window.localStorage.clear();
    }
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

  it('drops a local channel selection excluded by a later dashboard filter', () => {
    mockUseIntegrationList.mockReturnValue({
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
    const view = render(<BestTimeTab integrations={['i1', 'i2']} />);

    fireEvent.change(screen.getByLabelText('Channel'), { target: { value: 'i1' } });
    expect(mockUseBestTime).toHaveBeenLastCalledWith(['i1', 'i2'], 'i1');

    view.rerender(<BestTimeTab integrations={['i2']} />);
    expect(mockUseBestTime).toHaveBeenLastCalledWith(['i2'], undefined);
  });

  it('shows an empty state with a singular sample when no cell has engagement', () => {
    mockUseBestTime.mockReturnValue({
      data: {
        heatmap: [{ day: 1, hour: 4, engagement: 0, postCount: 1, avgEngagement: 0 }],
        bestSlots: [],
        tz: 'Asia/Shanghai',
      },
      isLoading: false,
      DAY_LABELS,
      HOUR_LABELS,
    });
    render(<BestTimeTab />);
    expect(screen.getByText('No engagement data yet')).toBeTruthy();
    expect(screen.getByText(/Based on 1 post/)).toBeTruthy();
  });

  it('uses shared slot formatting, shows the zone, and populates the global tooltip', () => {
    const slot = {
      day: 1,
      hour: 4,
      engagement: 40,
      postCount: 4,
      avgEngagement: 10,
      confidence: 'medium' as const,
    };
    mockUseBestTime.mockReturnValue({
      data: {
        heatmap: [
          { day: 1, hour: 0, engagement: 0, postCount: 0, avgEngagement: 0 },
          slot,
        ],
        bestSlots: [slot],
        tz: 'Asia/Shanghai',
      },
      isLoading: false,
      DAY_LABELS,
      HOUR_LABELS,
    });
    const { container } = render(<BestTimeTab />);

    expect(screen.getAllByText('Monday · 4:00 AM').length).toBeGreaterThan(0);
    expect(screen.getByText(/Asia\/Shanghai time/)).toBeTruthy();
    const cell = container.querySelector(
      '[data-tooltip-content*="Monday · 4:00 AM"]',
    );
    expect(cell?.getAttribute('data-tooltip-content')).toContain('Monday · 4:00 AM');
    expect(cell?.getAttribute('data-tooltip-content')).toContain('Based on 4 posts');
    expect(cell?.getAttribute('data-tooltip-content')).toContain('10 avg engagement');
    expect(cell?.getAttribute('title')).toBeNull();
  });

  it('uses compact 24-hour header labels outside the US rule', () => {
    window.localStorage.setItem('isUS', 'GLOBAL');
    const slot = {
      day: 1,
      hour: 16,
      engagement: 40,
      postCount: 4,
      avgEngagement: 10,
      confidence: 'medium' as const,
    };
    mockUseBestTime.mockReturnValue({
      data: {
        heatmap: [
          { day: 1, hour: 0, engagement: 0, postCount: 0, avgEngagement: 0 },
          slot,
        ],
        bestSlots: [slot],
        tz: 'Asia/Manila',
      },
      isLoading: false,
      DAY_LABELS,
      HOUR_LABELS,
    });
    const { container } = render(<BestTimeTab />);

    expect(screen.getAllByText('Monday · 16:00').length).toBeGreaterThan(0);
    expect(container.querySelectorAll('.whitespace-nowrap').length).toBeGreaterThanOrEqual(24);
    expect(screen.getByText('16')).toBeTruthy();
    window.localStorage.clear();
  });

  it('does not name a slot below the minimum sample', () => {
    const slot = {
      day: 1,
      hour: 4,
      engagement: 10,
      postCount: 1,
      avgEngagement: 10,
      confidence: 'low' as const,
    };
    mockUseBestTime.mockReturnValue({
      data: { heatmap: [slot], bestSlots: [slot], tz: 'Asia/Shanghai' },
      isLoading: false,
      DAY_LABELS,
      HOUR_LABELS,
    });
    render(<BestTimeTab />);
    expect(screen.getByText('Not enough data yet')).toBeTruthy();
    // The slot is still tabulated; it just is not promoted to Top Posting Slots.
    expect(screen.getByRole('rowheader', { name: 'Monday · 4:00 AM' })).toBeTruthy();
  });

  it('exposes every heatmap cell, including low-sample cells, in a data table', () => {
    const high = {
      day: 0,
      hour: 0,
      engagement: 30,
      postCount: 5,
      avgEngagement: 6,
      confidence: 'high' as const,
    };
    const lowSample = {
      day: 4,
      hour: 22,
      engagement: 4,
      postCount: 1,
      avgEngagement: 4,
      confidence: 'low' as const,
    };
    mockUseBestTime.mockReturnValue({
      data: { heatmap: [high, lowSample], bestSlots: [high], tz: 'Asia/Shanghai' },
      isLoading: false,
      DAY_LABELS,
      HOUR_LABELS,
    });
    render(<BestTimeTab />);

    expect(screen.getByRole('button', { name: 'View data table' })).toBeTruthy();
    const table = screen.getByRole('table', {
      name: 'Best time heatmap: average engagement by day and hour',
    });
    expect(table).toBeTruthy();
    // The low-sample cell is not in Top Posting Slots, but it is in the table.
    expect(screen.getByRole('rowheader', { name: 'Thursday · 10:00 PM' })).toBeTruthy();
    expect(screen.getByRole('rowheader', { name: 'Sunday · 12:00 AM' })).toBeTruthy();
    expect(screen.getByRole('cell', { name: '4' })).toBeTruthy();
  });

  it('makes every heatmap cell focusable and navigable with the keyboard', () => {
    const heatmap = Array.from({ length: 7 }, (_, day) =>
      Array.from({ length: 24 }, (_, hour) => ({
        day,
        hour,
        engagement: 10,
        postCount: 4,
        avgEngagement: 10,
        confidence: 'medium' as const,
      }))
    ).flat();
    mockUseBestTime.mockReturnValue({
      data: { heatmap, bestSlots: [], tz: 'Asia/Shanghai' },
      isLoading: false,
      DAY_LABELS,
      HOUR_LABELS,
    });
    render(<BestTimeTab />);

    const first = screen.getByRole('gridcell', { name: /^Sunday · 12:00 AM/ });
    expect(first.tabIndex).toBe(0);
    expect(first.getAttribute('aria-label')).toContain('10 avg engagement');
    expect(first.getAttribute('aria-label')).toContain('Based on 4 posts');

    fireEvent.focus(first);
    fireEvent.keyDown(first, { key: 'ArrowRight' });
    const right = screen.getByRole('gridcell', { name: /^Sunday · 1:00 AM/ });
    expect(right.tabIndex).toBe(0);
    expect(document.activeElement).toBe(right);

    fireEvent.keyDown(right, { key: 'ArrowDown' });
    const down = screen.getByRole('gridcell', { name: /^Monday · 1:00 AM/ });
    expect(down.tabIndex).toBe(0);
    expect(document.activeElement).toBe(down);
  });
});
