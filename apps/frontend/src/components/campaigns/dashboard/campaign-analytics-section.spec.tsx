import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';

dayjs.extend(utc);

const analyticsMock = vi.fn();
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, params?: Record<string, unknown>) =>
    Object.entries(params || {}).reduce(
      (text, [key, value]) => text.replaceAll(`{{${key}}}`, String(value)),
      fallback
    ),
}));
vi.mock('@postmill-ai/frontend/components/campaigns/hooks/campaign.hooks', async (original) => {
  const actual = await original<typeof import('@postmill-ai/frontend/components/campaigns/hooks/campaign.hooks')>();
  return { ...actual, useCampaignAnalytics: (...args: unknown[]) => analyticsMock(...args) };
});

import { CampaignAnalyticsSection } from './campaign-analytics-section';

beforeEach(() => {
  analyticsMock.mockReset();
  analyticsMock.mockReturnValue({ data: { series: {}, byChannel: [] }, isLoading: false });
});
afterEach(cleanup);

describe('CampaignAnalyticsSection', () => {
  it('labels the chart with the exact campaign range sent to the API', () => {
    render(<CampaignAnalyticsSection campaignId="c1" startDate="2024-01-01" endDate="2024-02-01" />);
    expect(analyticsMock).toHaveBeenCalledWith('c1', '2024-01-01', '2024-02-01');
    expect(screen.getByText('Post metrics · Jan 1 – Feb 1, 2024')).toBeTruthy();
  });

  it('reads stored UTC-midnight campaign dates in UTC west of UTC', () => {
    const previousTz = process.env.TZ;
    process.env.TZ = 'America/Los_Angeles';
    try {
      render(
        <CampaignAnalyticsSection
          campaignId="c1"
          startDate="2024-01-01T00:00:00.000Z"
          endDate="2024-02-01T00:00:00.000Z"
        />
      );
    } finally {
      if (previousTz === undefined) delete process.env.TZ;
      else process.env.TZ = previousTz;
    }
    expect(analyticsMock).toHaveBeenCalledWith('c1', '2024-01-01', '2024-02-01');
    expect(screen.getByText('Post metrics · Jan 1 – Feb 1, 2024')).toBeTruthy();
  });

  it('bounds an old campaign and explains the truncated window', () => {
    render(<CampaignAnalyticsSection campaignId="c1" startDate="2020-01-01" endDate={null} />);
    const [, from, to] = analyticsMock.mock.calls[0];
    const expectedFrom = dayjs.utc().subtract(400, 'day').format('YYYY-MM-DD');
    expect(to).toBe(dayjs.utc().format('YYYY-MM-DD'));
    expect(from).toBe(expectedFrom);
    const expected = `Post metrics · ${dayjs(from).format('MMM D')} – ${dayjs(to).format(
      'MMM D, YYYY'
    )} · limited to the last 400 days`;
    expect(screen.getByText(expected)).toBeTruthy();
  });

  it('labels the no-start-date fallback with the same 90-day request range', () => {
    render(<CampaignAnalyticsSection campaignId="c1" startDate={null} endDate={null} />);
    const [id, from, to] = analyticsMock.mock.calls[0];
    expect(id).toBe('c1');
    expect(to).toBe(dayjs.utc().format('YYYY-MM-DD'));
    expect(from).toBe(dayjs.utc().subtract(90, 'day').format('YYYY-MM-DD'));
    const expected = `Post metrics · ${dayjs(from).format('MMM D')} – ${dayjs(to).format('MMM D, YYYY')}`;
    expect(screen.getByText(expected)).toBeTruthy();
    expect(screen.queryByText(/last 90 days/i)).toBeNull();
  });
});
