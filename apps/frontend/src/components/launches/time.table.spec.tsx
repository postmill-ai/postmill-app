import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import timezone from 'dayjs/plugin/timezone';

dayjs.extend(utc);
dayjs.extend(timezone);

// deleteDialog always confirms so removeSlot proceeds.
vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({
  deleteDialog: vi.fn(() => Promise.resolve(true)),
}));

const fetchMock = vi.fn((_url: string, _init?: RequestInit) => Promise.resolve({ ok: true }));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));

const toastShow = vi.fn();
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: toastShow }),
}));

const closeAll = vi.fn();
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ closeAll }),
}));

vi.mock('react-use-keypress', () => ({ default: () => {} }));

vi.mock('@postmill-ai/react/helpers/use.prevent.window.unload', () => ({
  usePreventWindowUnload: () => {},
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (
    _key: string,
    fallback?: string,
    params?: Record<string, unknown>
  ) => {
    let message = fallback || _key;
    for (const [name, value] of Object.entries(params || {})) {
      message = message.replaceAll(`{{${name}}}`, String(value));
    }
    return message;
  },
}));

const mockTimezone = vi.hoisted(() => ({ value: 'America/Los_Angeles' }));

vi.mock('@postmill-ai/frontend/components/layout/set.timezone', () => ({
  newDayjs: (...args: any[]) => dayjs(...args),
  getTimezone: () => mockTimezone.value,
}));

vi.mock('@postmill-ai/react/form/select', () => ({
  Select: ({ children, value, onChange, name }: any) => (
    <select data-testid={name} value={value} onChange={onChange}>
      {children}
    </select>
  ),
}));

vi.mock('@postmill-ai/frontend/components/ui/icons', () => ({
  TrashIcon: () => <span data-testid="trash" />,
  PlusIcon: () => <span data-testid="plus" />,
  DelayIcon: () => <span data-testid="delay" />,
}));

import { TimeTable } from './time.table';

function integration(times: { time: number }[]) {
  return { id: 'int-1', time: times } as any;
}

describe('TimeTable', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockResolvedValue({ ok: true } as any);
  });

  afterEach(() => {
    mockTimezone.value = 'America/Los_Angeles';
    dayjs.tz.setDefault();
    vi.useRealTimers();
  });

  // 3.4 — deletion is keyed by the slot value, not the sorted display index.
  it('deletes the correct slot (02:00) and keeps 18:00', async () => {
    // State insertion order: [18:00 (1080), 02:00 (120)]. The list renders sorted
    // ascending by value → row0 = smaller value (02:00), row1 = larger (18:00).
    render(
      <TimeTable integration={integration([{ time: 1080 }, { time: 120 }])} mutate={vi.fn()} />
    );

    let rows = document.querySelectorAll('span.tabular-nums');
    expect(rows.length).toBe(2);
    const survivorText = rows[1].textContent; // 18:00 (larger value)

    // Delete the FIRST rendered row (the smaller value). Under the old index-based
    // bug this removed state[0] (18:00); the fix removes the row's own value.
    const deleteButtons = screen.getAllByTestId('trash');
    fireEvent.click(deleteButtons[0].closest('button')!);

    await waitFor(() => {
      rows = document.querySelectorAll('span.tabular-nums');
      expect(rows.length).toBe(1);
    });
    expect(document.querySelector('span.tabular-nums')?.textContent).toBe(
      survivorText
    );
  });

  // 3.4 — every delete control is named for its slot and becomes visible on
  // keyboard focus, not only on pointer hover.
  it('names each delete control with its time and reveals it on focus', () => {
    render(
      <TimeTable
        integration={integration([{ time: 1080 }, { time: 120 }])}
        mutate={vi.fn()}
      />
    );

    const displayedTimes = Array.from(
      document.querySelectorAll('span.tabular-nums')
    ).map((node) => node.textContent);

    displayedTimes.forEach((time) => {
      const button = screen.getByRole('button', {
        name: `Delete ${time} time slot`,
      });
      expect(button.className).toContain('focus-visible:opacity-100');
      expect(button.className).toContain('group-focus-within:opacity-100');
      expect(button.getAttribute('type')).toBe('button');
    });
  });

  // 4.6a — a failed save must not close the modal or claim success.
  it('shows a warning and keeps the modal open when save fails', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false } as any);
    render(
      <TimeTable integration={integration([{ time: 600 }])} mutate={vi.fn()} />
    );

    fireEvent.click(screen.getByText('Save Changes'));

    await waitFor(() => {
      expect(toastShow).toHaveBeenCalledWith(
        'Failed to save time slots',
        'warning'
      );
    });
    expect(closeAll).not.toHaveBeenCalled();
  });

  it.each([
    ['2026-04-04T00:00:00Z', -120],
    ['2026-04-06T00:00:00Z', -60],
  ])('stores a 09:00 Sydney slot with the DST offset for %s', async (now, expected) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(now));
    mockTimezone.value = 'Australia/Sydney';
    render(<TimeTable integration={integration([])} mutate={vi.fn()} />);

    fireEvent.change(screen.getByTestId('hour'), { target: { value: '9' } });
    fireEvent.click(screen.getByText('Add'));
    fireEvent.click(screen.getByText('Save Changes'));

    expect(fetchMock).toHaveBeenCalled();
    const [, options] = fetchMock.mock.calls.at(-1)!;
    expect(JSON.parse(String(options?.body)).time).toEqual([{ time: expected }]);
  });

  it('saves and closes the modal on success', async () => {
    const mutate = vi.fn();
    render(
      <TimeTable integration={integration([{ time: 600 }])} mutate={mutate} />
    );

    fireEvent.click(screen.getByText('Save Changes'));

    await waitFor(() => {
      expect(mutate).toHaveBeenCalled();
    });
    expect(closeAll).toHaveBeenCalled();
  });

  describe('DST-aware posting-time conversion (KAN-273)', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('stores 09:00 PDT as 16:00 UTC (960 minutes)', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      vi.setSystemTime(new Date('2026-08-28T12:00:00.000Z')); // PDT (UTC-7)

      render(<TimeTable integration={integration([])} mutate={vi.fn()} />);

      fireEvent.change(screen.getByTestId('hour'), { target: { value: '9' } });
      fireEvent.change(screen.getByTestId('minutes'), { target: { value: '0' } });
      fireEvent.click(screen.getByText('Add'));

      await waitFor(() => {
        const rows = document.querySelectorAll('span.tabular-nums');
        expect(rows.length).toBe(1);
      });

      expect(screen.getByText('09:00')).toBeTruthy();
      // Saved payload is sent by the Save button; inspect the fetch call.
      fireEvent.click(screen.getByText('Save Changes'));
      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalled();
      });
      const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
      expect(body.time).toEqual([{ time: 960 }]);
    });

    it('stores 09:00 PST as 17:00 UTC (1020 minutes)', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      vi.setSystemTime(new Date('2026-12-28T12:00:00.000Z')); // PST (UTC-8)

      render(<TimeTable integration={integration([])} mutate={vi.fn()} />);

      fireEvent.change(screen.getByTestId('hour'), { target: { value: '9' } });
      fireEvent.change(screen.getByTestId('minutes'), { target: { value: '0' } });
      fireEvent.click(screen.getByText('Add'));

      await waitFor(() => {
        const rows = document.querySelectorAll('span.tabular-nums');
        expect(rows.length).toBe(1);
      });

      fireEvent.click(screen.getByText('Save Changes'));
      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalled();
      });
      const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
      expect(body.time).toEqual([{ time: 1020 }]);
    });

    // The display path must also use the configured zone. Two zones whose slot
    // minutes differ cannot both render as 09:00 through the runtime zone, so
    // this fails if the list falls back to the host/global zone.
    it.each([
      ['America/Los_Angeles', '2026-08-28T12:00:00.000Z', 960],
      ['Asia/Tokyo', '2026-01-15T12:00:00.000Z', 0],
    ])(
      'renders stored slots in the configured timezone (%s)',
      (tz, now, time) => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date(now));
        mockTimezone.value = tz;

        render(
          <TimeTable integration={integration([{ time }])} mutate={vi.fn()} />
        );

        expect(document.querySelector('span.tabular-nums')?.textContent).toBe(
          '09:00'
        );
      }
    );
  });
});
