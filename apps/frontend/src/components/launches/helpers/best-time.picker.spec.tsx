import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import dayjs from 'dayjs';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (
      _key: string,
      fallback: string,
      params?: Record<string, string | number>,
    ) =>
      Object.entries(params || {}).reduce(
        (text, [key, value]) => text.replaceAll(`{{${key}}}`, String(value)),
        fallback,
      ),
}));

const mockUseBestTime = vi.fn();
vi.mock('@postmill-ai/frontend/components/analytics/hooks/useBestTime', () => ({
  useBestTime: (...args: any[]) => mockUseBestTime(...args),
}));

import { BestTimePicker } from './best-time.picker';

const response = {
  data: {
    heatmap: [{ day: 1, hour: 9, postCount: 3 }],
    bestSlots: [{ day: 1, hour: 9, avgEngagement: 20, postCount: 3 }],
    tz: 'Asia/Manila',
  },
  error: undefined,
  isLoading: false,
  mutate: vi.fn(),
};

describe('BestTimePicker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.setItem('timezone', 'Asia/Manila');
    mockUseBestTime.mockReturnValue(response);
  });

  it('loads selected-channel analytics only when opened and selects a date', () => {
    const onSelect = vi.fn();
    render(<BestTimePicker integrationIds={['int-1']} onSelect={onSelect} />);

    expect(mockUseBestTime).toHaveBeenLastCalledWith(
      ['int-1'],
      undefined,
      false,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Best time' }));
    expect(mockUseBestTime).toHaveBeenLastCalledWith(
      ['int-1'],
      undefined,
      true,
    );

    fireEvent.click(screen.getByRole('button', { name: /Monday · 9:00 AM/ }));
    expect(onSelect).toHaveBeenCalledWith(expect.anything());
    expect(dayjs.isDayjs(onSelect.mock.calls[0][0])).toBe(true);
  });

  it('explains when there is too little data', () => {
    mockUseBestTime.mockReturnValue({
      ...response,
      data: {
        heatmap: [{ day: 1, hour: 9, postCount: 1 }],
        bestSlots: [{ day: 1, hour: 9, avgEngagement: 5, postCount: 1 }],
        tz: 'Asia/Manila',
      },
    });
    render(<BestTimePicker integrationIds={['int-1']} onSelect={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Best time' }));

    expect(screen.getByText('Not enough data yet')).toBeTruthy();
    expect(screen.getByText('Based on 1 post')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Monday/ })).toBeNull();
  });

  it('disables the action without selected channels', () => {
    render(<BestTimePicker integrationIds={[]} onSelect={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Best time' })).toHaveProperty(
      'disabled',
      true,
    );
  });
});
