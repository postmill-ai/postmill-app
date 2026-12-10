import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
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

// Must track the component's inclusive defaultRange() (today-29d → today):
// hardcoded dates count as applied as soon as real time moves past them, which
// changes the Filter button's aria-label and breaks the queries below.
const props = {
  from: dayjs().subtract(29, 'day').format('YYYY-MM-DD'),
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
  afterEach(() => {
    vi.useRealTimers();
  });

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

  it('enables Clear all for a date-only filter and resets to an inclusive 30-day range', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2024-01-31T12:00:00Z'));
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
      from: '2024-01-02',
      to: '2024-01-31',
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
});
