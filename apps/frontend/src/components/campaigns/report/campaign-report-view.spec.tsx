import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const showMock = vi.fn();
const fetchMock = vi.fn();
let canUpdate = true;
let permissionsResolved = true;


vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: showMock }),
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => fetchMock }));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({
    isResolved: permissionsResolved,
    hasPermission: (resource: string, action: string) =>
      resource === 'posts' && action === 'update' ? canUpdate : false,
  }),
}));
vi.mock('@postmill-ai/frontend/components/analytics/charts/line.chart', () => ({
  LineChart: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/analytics/charts/bar.chart', () => ({
  BarChart: (): null => null,
}));

import { CampaignReportView } from './campaign-report-view';

const report = {
  campaign: { id: 'c1', name: 'Launch', color: '#2B5CD3' },
  engagement: {
    totalViews: 0,
    totalLikes: 0,
    totalComments: 0,
    avgViews: 0,
    avgLikes: 0,
    avgComments: 0,
    clickTotal: 0,
  },
  posts: [] as never[],
  channelBreakdown: {},
  itemInventory: {},
  goals: [] as never[],
};

const manualCopyWarning =
  'Could not copy automatically — select the link and copy it manually';

const shareResponse = (body: Record<string, unknown>, ok = true) => ({
  ok,
  json: async () => body,
});

beforeEach(() => {
  showMock.mockReset();
  fetchMock.mockReset();
  canUpdate = true;
  permissionsResolved = true;
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: vi.fn() },
    configurable: true,
  });
});

afterEach(cleanup);

describe('CampaignReportView share creation', () => {
  it('creates the share, copies the link and keeps it visible', async () => {
    fetchMock.mockResolvedValue(shareResponse({ shareToken: 'tok123' }));
    vi.mocked(navigator.clipboard.writeText).mockResolvedValue(undefined);
    const { container } = render(<CampaignReportView report={report} />);

    fireEvent.click(screen.getByRole('button', { name: /Share Report/ }));

    await waitFor(() =>
      expect(showMock).toHaveBeenCalledWith('Share link copied', 'success')
    );
    expect(container.querySelector('input')?.value).toBe(
      `${window.location.origin}/share/campaign/tok123`
    );
  });

  it('never reports creation failure when only the clipboard write rejects', async () => {
    fetchMock.mockResolvedValue(shareResponse({ shareToken: 'tok123' }));
    vi.mocked(navigator.clipboard.writeText).mockRejectedValue(new Error('denied'));
    const { container } = render(<CampaignReportView report={report} />);

    fireEvent.click(screen.getByRole('button', { name: /Share Report/ }));

    await waitFor(() => expect(showMock).toHaveBeenCalledWith(manualCopyWarning, 'warning'));
    expect(showMock).not.toHaveBeenCalledWith('Could not create share link', 'warning');
    // The generated link stays available for manual copying.
    expect(container.querySelector('input')?.value).toBe(
      `${window.location.origin}/share/campaign/tok123`
    );
  });

  it('falls back to the manual-copy warning when the Clipboard API is unavailable', async () => {
    fetchMock.mockResolvedValue(shareResponse({ shareToken: 'tok123' }));
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    const { container } = render(<CampaignReportView report={report} />);

    fireEvent.click(screen.getByRole('button', { name: /Share Report/ }));

    await waitFor(() => expect(showMock).toHaveBeenCalledWith(manualCopyWarning, 'warning'));
    expect(showMock).not.toHaveBeenCalledWith('Could not create share link', 'warning');
    expect(container.querySelector('input')?.value).toBe(
      `${window.location.origin}/share/campaign/tok123`
    );
  });

  it('reports creation failure and does not show a link when the POST fails', async () => {
    fetchMock.mockResolvedValue(shareResponse({}, false));
    const { container } = render(<CampaignReportView report={report} />);

    fireEvent.click(screen.getByRole('button', { name: /Share Report/ }));

    await waitFor(() =>
      expect(showMock).toHaveBeenCalledWith('Could not create share link', 'warning')
    );
    expect(container.querySelector('input')).toBeNull();
    expect(showMock).not.toHaveBeenCalledWith(manualCopyWarning, 'warning');
  });

  it('reports creation failure when the share request rejects', async () => {
    fetchMock.mockRejectedValue(new Error('network down'));
    const { container } = render(<CampaignReportView report={report} />);

    fireEvent.click(screen.getByRole('button', { name: /Share Report/ }));

    await waitFor(() =>
      expect(showMock).toHaveBeenCalledWith('Could not create share link', 'warning')
    );
    expect(container.querySelector('input')).toBeNull();
  });

  it('hides Share Report without posts:update while keeping exports', () => {
    canUpdate = false;
    render(<CampaignReportView report={report} />);

    expect(screen.queryByRole('button', { name: /Share Report/ })).toBeNull();
    expect(screen.getByRole('button', { name: /Download CSV/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Download PDF/ })).toBeTruthy();
  });

  it('retains Share Report while permissions are unresolved', () => {
    canUpdate = false;
    permissionsResolved = false;
    render(<CampaignReportView report={report} />);

    expect(screen.getByRole('button', { name: /Share Report/ })).toBeTruthy();
  });
});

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
