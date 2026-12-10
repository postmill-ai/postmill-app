import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { CampaignReportView } from './campaign-report-view';

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn(),
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

afterEach(cleanup);

describe('CampaignReportView campaign dates', () => {
  it('renders UTC campaign calendar dates without a local-day shift', () => {
    const previousTimezone = process.env.TZ;
    process.env.TZ = 'America/New_York';
    try {
      render(
        <CampaignReportView
          publicMode
          report={{
            campaign: {
              id: 'campaign-1',
              name: 'June Launch',
              startDate: '2026-06-01T00:00:00.000Z',
              endDate: '2026-06-02T00:00:00.000Z',
            },
            engagement: {
              totalViews: 0,
              totalLikes: 0,
              totalComments: 0,
              avgViews: 0,
              avgLikes: 0,
              avgComments: 0,
              clickTotal: 0,
            },
            posts: [],
            channelBreakdown: {},
            itemInventory: {},
            goals: [],
          }}
        />
      );

      expect(screen.getByText('Jun 1, 2026 — Jun 2, 2026')).toBeTruthy();
    } finally {
      process.env.TZ = previousTimezone;
    }
  });
});
