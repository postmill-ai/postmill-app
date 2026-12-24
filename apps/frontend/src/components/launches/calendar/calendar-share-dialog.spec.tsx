import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import dayjs from 'dayjs';

const fetchMock = vi.fn();
const mutateMock = vi.fn();
const decisionOpenMock = vi.fn();
let shareData: any = null;
let shareError: any = null;

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback?: string) => fallback || key,
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => fetchMock }));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({ useToaster: () => ({ show: vi.fn() }) }));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useDecisionModal: () => ({ open: decisionOpenMock }),
}));
vi.mock('@postmill-ai/frontend/components/settings/brand/use-brands', () => ({
  useBrands: () => ({ data: [{ id: 'brand-1', name: 'Sunny' }] }),
}));
vi.mock('./calendar-sharing', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./calendar-sharing')>()),
  useCalendarShare: () => ({
    data: shareData,
    error: shareError,
    isLoading: false,
    mutate: mutateMock,
  }),
}));

import { CalendarShareDialog } from './calendar-share-dialog';

const campaigns = [{ id: 'campaign-1', name: 'Launch', color: null as null }];

const enabledShare = () => ({
  token: 'token', scope: 'ALL', campaignId: null as null, brandId: null as null,
  enabled: true, approvalsEnabled: true, expiresAt: dayjs().add(7, 'day').toISOString(),
});

describe('CalendarShareDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    shareData = null;
    shareError = null;
    mutateMock.mockResolvedValue(undefined);
    decisionOpenMock.mockResolvedValue(true);
    Object.assign(navigator, { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });
  });

  it('creates an all-posts link with approvals opt-in and a future expiry', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => enabledShare() });
    render(<CalendarShareDialog campaigns={campaigns} />);
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Enable client link' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe('/calendar-share?scope=ALL');
    const body = JSON.parse(options.body);
    expect(body).toMatchObject({ scope: 'ALL', enabled: true, approvalsEnabled: true });
    expect(dayjs(body.expiresAt).isAfter(dayjs())).toBe(true);
  });

  it('saves a campaign-scoped link only after a campaign is selected', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => enabledShare() });
    render(<CalendarShareDialog campaigns={campaigns} />);
    fireEvent.change(screen.getByLabelText('What to share'), { target: { value: 'CAMPAIGN' } });
    fireEvent.change(screen.getByLabelText('Campaign'), { target: { value: 'campaign-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Enable client link' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    expect(fetchMock.mock.calls[0][0]).toBe('/calendar-share?scope=CAMPAIGN&campaignId=campaign-1');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).campaignId).toBe('campaign-1');
  });

  it('copies the client URL and disables the link after confirmation', async () => {
    shareData = enabledShare();
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ ...enabledShare(), enabled: false }) });
    render(<CalendarShareDialog campaigns={campaigns} />);

    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith(`${window.location.origin}/share/calendar/token`));

    fireEvent.click(screen.getByRole('button', { name: 'Disable link' }));
    await waitFor(() => expect(decisionOpenMock).toHaveBeenCalledOnce());
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/calendar-share?scope=ALL', { method: 'DELETE' }));
  });

  it('rejects a past expiry without calling the API and exposes plan or role errors', async () => {
    render(<CalendarShareDialog campaigns={campaigns} />);
    fireEvent.change(screen.getByLabelText('Expiry date'), { target: { value: dayjs().subtract(2, 'day').format('YYYY-MM-DD') } });
    fireEvent.click(screen.getByRole('button', { name: 'Enable client link' }));
    expect(screen.getByRole('alert').textContent).toBe('Choose a future expiry date.');
    expect(fetchMock).not.toHaveBeenCalled();

    shareError = new Error('unavailable');
    render(<CalendarShareDialog campaigns={campaigns} />);
    expect(screen.getAllByText('Client sharing is unavailable for your plan or role.')).toHaveLength(1);
  });
});
