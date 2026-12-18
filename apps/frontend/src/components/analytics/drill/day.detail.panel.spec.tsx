import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { DayDetailPanel } from './day.detail.panel';
import { DayDetailResponse } from '../utils';

vi.mock('../hooks/useDayDrill', () => ({
  useDayDrill: () => ({ data: undefined as DayDetailResponse | undefined }),
}));

// Mock the translation hook like the sibling panel specs do — the real hook
// suspends on i18next's async locale init, which races the synchronous render()
// assertions and flakes on cold-cache CI runners.
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_k: string, d: string) => d,
}));

const fullData: DayDetailResponse = {
  date: '2024-06-15',
  metric: 'Impressions',
  value: 5000,
  byChannel: [
    { integrationId: 'i1', name: 'Twitter', identifier: '@twitter', picture: '/tw.png', value: 3000 },
    { integrationId: 'i2', name: 'LinkedIn', identifier: 'linkedin', picture: '/li.png', value: 2000 },
  ],
  posts: [
    {
      postId: 'p1',
      content: 'Post content here',
      integration: { id: 'i1', name: 'Twitter', identifier: '@twitter', picture: '/tw.png' },
      publishedAt: '2024-06-15',
      metrics: { impressions: 1000 },
    },
    {
      postId: 'p2',
      content: 'Another post',
      integration: { id: 'i2', name: 'LinkedIn', identifier: 'linkedin', picture: '/li.png' },
      publishedAt: '2024-06-15',
      metrics: { impressions: 500 },
    },
  ],
};

const baseProps = {
  open: true,
  onClose: vi.fn(),
};

describe('DayDetailPanel', () => {
  it('renders nothing when closed', () => {
    const { container } = render(<DayDetailPanel {...baseProps} open={false} data={fullData} />);
    expect(container.innerHTML).toBe('');
  });

  it('renders nothing when no data (loading state)', () => {
    const { container } = render(<DayDetailPanel {...baseProps} data={undefined} />);
    expect(container.innerHTML).toBe('');
  });

  it('renders nothing when no data (empty state)', () => {
    const { container } = render(<DayDetailPanel {...baseProps} data={undefined} />);
    expect(container.innerHTML).toBe('');
  });

  it('renders date, metric, total value', () => {
    render(<DayDetailPanel {...baseProps} data={fullData} />);
    expect(screen.getByText('Impressions')).toBeTruthy();
    expect(screen.getByText('Jun 15, 2024')).toBeTruthy();
    expect(screen.getByText('5,000')).toBeTruthy();
  });

  it('renders percent values with one decimal and a % sign', () => {
    const data: DayDetailResponse = {
      ...fullData,
      metric: 'upvote_ratio',
      format: 'percent',
      value: 0.7,
      byChannel: [
        {
          integrationId: 'i1',
          name: 'Twitter',
          identifier: '@twitter',
          picture: '/tw.png',
          value: 0.9,
        },
      ],
    };
    render(<DayDetailPanel {...baseProps} data={data} />);
    expect(screen.getByText('0.7%')).toBeTruthy();
    expect(screen.getByText('0.9%')).toBeTruthy();
  });

  it('shows byChannel breakdown', () => {
    render(<DayDetailPanel {...baseProps} data={fullData} />);
    expect(screen.getByText('By Channel')).toBeTruthy();
    expect(screen.getByText('3,000')).toBeTruthy();
    expect(screen.getByText('2,000')).toBeTruthy();
  });

  it('hides byChannel section when empty', () => {
    const data: DayDetailResponse = { ...fullData, byChannel: [] };
    render(<DayDetailPanel {...baseProps} data={data} />);
    expect(screen.queryByText('By Channel')).toBeNull();
  });

  it('shows posts list with post content and integration', () => {
    render(<DayDetailPanel {...baseProps} data={fullData} />);
    expect(screen.getByText('Posts on this day')).toBeTruthy();
    expect(screen.getByText('Post content here')).toBeTruthy();
    expect(screen.getByText('Another post')).toBeTruthy();
  });

  it('hides posts section when empty', () => {
    const data: DayDetailResponse = { ...fullData, posts: [] };
    render(<DayDetailPanel {...baseProps} data={data} />);
    expect(screen.queryByText('Posts on this day')).toBeNull();
  });

  it('shows a retryable error instead of disappearing on failure', () => {
    const onRetry = vi.fn();
    render(
      <DayDetailPanel
        {...baseProps}
        data={undefined}
        error={new Error('boom')}
        onRetry={onRetry}
      />
    );
    expect(screen.getByText('Failed to fetch day drill')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});
