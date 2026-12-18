import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CalendarTimezoneSelect } from './timezone-select';

const mocks = vi.hoisted(() => ({
  setActiveBrandId: vi.fn(),
  setTimezone: vi.fn(),
  show: vi.fn(),
  tKeys: [] as string[],
  calendar: {
    brands: [
      {
        id: 'brand-1',
        name: 'Client One',
        timezone: 'Australia/Sydney',
        isDefault: true,
        enabled: true,
        createdAt: '2026-01-01',
      },
      {
        id: 'brand-2',
        name: 'Client Two',
        timezone: null,
        isDefault: false,
        enabled: true,
        createdAt: '2026-01-02',
      },
    ],
    activeBrandId: 'brand-1',
    userTimezone: 'Asia/Manila',
    timezone: 'Australia/Sydney',
    timezoneSaving: false,
  },
}));

vi.mock('./context', () => ({
  useCalendar: () => ({
    ...mocks.calendar,
    setActiveBrandId: mocks.setActiveBrandId,
    setTimezone: mocks.setTimezone,
  }),
}));

vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({
    isResolved: true,
    hasPermission: () => true,
  }),
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mocks.show }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback: string, params?: Record<string, string>) => {
    mocks.tKeys.push(key);
    return Object.entries(params || {}).reduce(
      (text, [key, value]) => text.replace(`{{${key}}}`, value),
      fallback
    );
  },
}));

describe('CalendarTimezoneSelect', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.tKeys.length = 0;
    mocks.calendar.timezone = 'Australia/Sydney';
    mocks.setTimezone.mockResolvedValue(true);
  });

  it('uses a calendar-specific key when the zone is the client zone', () => {
    render(<CalendarTimezoneSelect />);

    expect(
      screen.getByRole('button', { name: 'Calendar time' }).textContent
    ).toContain('(client)');
    expect(mocks.tKeys).toContain('calendar_zone_owner_client');
    expect(mocks.tKeys).not.toContain('client');
  });

  it('uses a calendar-specific key when the zone is the user zone', () => {
    mocks.calendar.timezone = 'Asia/Manila';

    render(<CalendarTimezoneSelect />);

    expect(
      screen.getByRole('button', { name: 'Calendar time' }).textContent
    ).toContain('(you)');
    expect(mocks.tKeys).toContain('calendar_zone_owner_you');
    expect(mocks.tKeys).not.toContain('you');
  });

  it('switches the brand context without filtering posts', () => {
    const view = render(<CalendarTimezoneSelect />);
    fireEvent.click(screen.getByRole('button', { name: 'Calendar time' }));

    fireEvent.change(view.container.querySelector('select[name="calendar-brand"]')!, {
      target: { value: 'brand-2' },
    });

    expect(mocks.setActiveBrandId).toHaveBeenCalledWith('brand-2');
  });

  it('persists the selected zone and supports the user-zone fallback', async () => {
    const view = render(<CalendarTimezoneSelect />);
    fireEvent.click(screen.getByRole('button', { name: 'Calendar time' }));

    fireEvent.change(
      view.container.querySelector('select[name="calendar-timezone"]')!,
      { target: { value: 'Asia/Manila' } }
    );
    await waitFor(() => expect(mocks.setTimezone).toHaveBeenCalledWith('Asia/Manila'));

    fireEvent.click(screen.getByRole('button', { name: 'Calendar time' }));
    fireEvent.change(
      view.container.querySelector('select[name="calendar-timezone"]')!,
      { target: { value: '' } }
    );
    await waitFor(() => expect(mocks.setTimezone).toHaveBeenCalledWith(null));
  });

  it('shows a warning when persistence fails', async () => {
    mocks.setTimezone.mockResolvedValue(false);
    const view = render(<CalendarTimezoneSelect />);
    fireEvent.click(screen.getByRole('button', { name: 'Calendar time' }));

    fireEvent.change(
      view.container.querySelector('select[name="calendar-timezone"]')!,
      { target: { value: 'Asia/Manila' } }
    );

    await waitFor(() =>
      expect(mocks.show).toHaveBeenCalledWith(
        'Failed to save calendar time zone',
        'warning'
      )
    );
  });
});
