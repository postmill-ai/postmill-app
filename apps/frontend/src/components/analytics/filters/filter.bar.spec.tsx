import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, fireEvent } from '@testing-library/react';
import dayjs from 'dayjs';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (k: string, fallback?: string, vars?: Record<string, unknown>) =>
      (fallback || k).replace(/\{\{(\w+)\}\}/g, (_m, key) => String(vars?.[key] ?? '')),
}));

vi.mock(
  '@postmill-ai/frontend/components/launches/channel-filter-select',
  () => ({ ChannelFilterSelect: () => <div /> })
);
vi.mock(
  '@postmill-ai/frontend/components/launches/campaign-filter-select',
  () => ({ CampaignFilterSelect: () => <div /> })
);

// window.matchMedia shim lives in apps/frontend/vitest.setup.ts (Mantine's
// use-color-scheme media queries need it).

import { AnalyticsFilterBar } from './filter.bar';

// Must track the component's defaultRange() (today-30d → today): hardcoded
// dates count as applied as soon as real time moves past them, which changes
// the Filter button's aria-label and breaks the queries below.
const props = {
  from: dayjs().subtract(30, 'day').format('YYYY-MM-DD'),
  to: dayjs().format('YYYY-MM-DD'),
  compare: false,
  onRangeChange: vi.fn(),
  integrations: [],
  selectedChannels: [],
  onChannelsChange: vi.fn(),
  campaigns: [],
  selectedCampaigns: [],
  onCampaignsChange: vi.fn(),
};

describe('AnalyticsFilterBar', () => {
  // Mantine throws "MantineProvider was not found in component tree" when its
  // components render outside a provider — the app tree has none, so the
  // custom-range picker carries its own. This spec deliberately does NOT mock
  // @mantine/dates (the dashboard spec does, which hid the /analytics crash).
  it('opens the custom-range DatePicker without a provider crash', () => {
    const view = render(<AnalyticsFilterBar {...props} />);

    expect(() =>
      fireEvent.click(view.getByRole('button', { name: 'Filter' }))
    ).not.toThrow();
    expect(() =>
      fireEvent.click(view.getByRole('button', { name: 'Custom' }))
    ).not.toThrow();

    // The real Mantine calendar grid actually mounted (drawer portals to body).
    expect(document.body.querySelector('table')).toBeTruthy();
  });

  it('always shows the current range and the previous range when comparing', () => {
    const view = render(
      <AnalyticsFilterBar
        {...props}
        from="2026-11-01"
        to="2026-11-20"
        compare={true}
      />
    );
    expect(view.getAllByText('Nov 1 – Nov 20, 2026').length).toBeGreaterThan(0);
    expect(view.getByText('vs Oct 12 – Oct 31, 2026')).toBeTruthy();
    expect(
      view.getByRole('button', { name: 'Filter (1 applied)' })
    ).toBeTruthy();
  });

  it('enables Clear all for a date-only filter and resets the date range', () => {
    const onRangeChange = vi.fn();
    const view = render(
      <AnalyticsFilterBar
        {...props}
        from="2026-11-01"
        to="2026-11-20"
        onRangeChange={onRangeChange}
      />
    );

    fireEvent.click(view.getByRole('button', { name: 'Clear all' }));
    expect(onRangeChange).toHaveBeenCalledWith({
      from: props.from,
      to: props.to,
      compare: false,
    });

    fireEvent.click(
      view.getByRole('button', { name: 'Filter (1 applied)' })
    );
    expect(
      (view.getByRole('button', { name: 'Clear all (1)' }) as HTMLButtonElement)
        .disabled
    ).toBe(false);
  });

  describe('when the configured timezone differs from the browser', () => {
    const originalTz = process.env.TZ;

    beforeEach(() => {
      process.env.TZ = 'America/Los_Angeles';
      vi.useFakeTimers({ toFake: ['Date'] });
      // 16:00 in Los Angeles is already the next calendar day in Auckland.
      vi.setSystemTime(new Date('2026-12-10T16:00:00.000Z'));
      localStorage.setItem('timezone', 'Pacific/Auckland');
    });

    afterEach(() => {
      vi.useRealTimers();
      process.env.TZ = originalTz;
      localStorage.clear();
    });

    it('resets to a range ending on the configured-zone today', () => {
      const onRangeChange = vi.fn();
      const view = render(
        <AnalyticsFilterBar
          {...props}
          from="2026-11-01"
          to="2026-11-20"
          onRangeChange={onRangeChange}
        />
      );

      fireEvent.click(view.getByRole('button', { name: 'Clear all' }));

      expect(onRangeChange).toHaveBeenCalledWith({
        from: '2026-11-11',
        to: '2026-12-11',
        compare: false,
      });
    });

    it('jumps Today to the configured-zone today', () => {
      const onRangeChange = vi.fn();
      const view = render(
        <AnalyticsFilterBar
          {...props}
          from="2026-11-01"
          to="2026-11-20"
          onRangeChange={onRangeChange}
        />
      );

      fireEvent.click(view.getByRole('button', { name: 'Filter (1 applied)' }));
      fireEvent.click(view.getByRole('button', { name: 'Day' }));
      fireEvent.click(view.getByRole('button', { name: 'Today' }));

      expect(onRangeChange.mock.calls.at(-1)?.[0]).toEqual({
        from: '2026-12-11',
        to: '2026-12-11',
        compare: false,
      });
    });
  });
});
