import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import dayjs from 'dayjs';

const translationKeys = vi.hoisted(() => [] as string[]);
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (
      key: string,
      fallback: string,
      params?: Record<string, string | number>,
    ) => {
      translationKeys.push(key);
      return Object.entries(params || {}).reduce(
        (text, [paramKey, value]) =>
          text.replaceAll(`{{${paramKey}}}`, String(value)),
        fallback,
      );
    },
}));

const mockUseBestTime = vi.fn();
vi.mock('@postmill-ai/frontend/components/analytics/hooks/useBestTime', () => ({
  useBestTime: (...args: any[]) => mockUseBestTime(...args),
}));

import { Component as ModalComponent } from '../../layout/new-modal';
import { BestTimePicker } from './best-time.picker';

const response = {
  data: {
    heatmap: [{ day: 1, hour: 9, postCount: 4 }],
    bestSlots: [{ day: 1, hour: 9, avgEngagement: 20, postCount: 4 }],
    tz: 'Asia/Manila',
  },
  error: undefined as undefined,
  isLoading: false,
  mutate: vi.fn(),
};

describe('BestTimePicker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    translationKeys.length = 0;
    window.localStorage.setItem('timezone', 'Asia/Manila');
    window.localStorage.setItem('isUS', 'US');
    mockUseBestTime.mockReturnValue(response);
  });

  it('loads selected-channel analytics only when opened and selects a date', () => {
    const onSelect = vi.fn();
    render(<BestTimePicker integrationIds={['int-1']} onSelect={onSelect} />);

    expect(mockUseBestTime).toHaveBeenLastCalledWith(
      ['int-1'],
      undefined,
      false,
      undefined,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Best time' }));
    expect(translationKeys).toContain('best_time_picker');
    expect(translationKeys).not.toContain('best_time');
    expect(mockUseBestTime).toHaveBeenLastCalledWith(
      ['int-1'],
      undefined,
      true,
      undefined,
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

  it('closes only the best-time popover on the first Escape and the modal on the second', () => {
    const closeModal = vi.fn();
    render(
      <ModalComponent
        closeModal={closeModal}
        zIndex={200}
        isLast={true}
        modal={{
          id: 'composer',
          title: 'Composer',
          children: (
            <BestTimePicker integrationIds={['int-1']} onSelect={vi.fn()} />
          ),
        }}
      />
    );

    const trigger = screen.getByRole('button', { name: 'Best time' });
    fireEvent.click(trigger);
    fireEvent.keyDown(screen.getByRole('dialog', { name: 'Best Time to Post' }), {
      key: 'Escape',
      code: 'Escape',
    });

    expect(screen.queryByRole('dialog', { name: 'Best Time to Post' })).toBeNull();
    expect(screen.getByRole('dialog', { name: 'Composer' })).toBeTruthy();
    expect(closeModal).not.toHaveBeenCalled();

    fireEvent.keyDown(trigger, { key: 'Escape', code: 'Escape' });
    expect(closeModal).toHaveBeenCalledTimes(1);
    expect(closeModal).toHaveBeenCalledWith('composer');
  });

  it('disables the action without selected channels', () => {
    render(<BestTimePicker integrationIds={[]} onSelect={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Best time' })).toHaveProperty(
      'disabled',
      true,
    );
  });
});
