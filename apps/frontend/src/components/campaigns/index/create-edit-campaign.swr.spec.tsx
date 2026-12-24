import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import useSWR, { SWRConfig } from 'swr';
import { CreateEditCampaignModal } from './create-edit-campaign.modal';
import type { Campaign } from '../campaign-types';

const { fetchMock, toastShow } = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  toastShow: vi.fn(),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback?: string, params?: Record<string, string>) =>
    (fallback || _key).replace(/\{\{(\w+)\}\}/g, (_match, name) => params?.[name] || ''),
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: toastShow }),
}));

vi.mock('@postmill-ai/frontend/components/settings/brand/use-brands', () => ({
  useBrands: () => ({ data: [] as never[], isLoading: false }),
}));

vi.mock('@postmill-ai/frontend/components/ui/color-picker', () => ({
  ColorPicker: (): null => null,
}));

vi.mock('@postmill-ai/frontend/components/launches/helpers/date.picker', () => ({
  DatePicker: (): null => null,
}));

const editing: Campaign = {
  id: 'campaign-1',
  name: 'Launch',
  color: '#e5484d',
  description: 'Description',
  startDate: '2026-12-01T00:00:00.000Z',
  endDate: '2026-12-31T00:00:00.000Z',
  archived: false,
  utmEnabled: false,
  client: '',
  project: '',
  tags: [],
  goals: [],
  createdAt: '2026-11-01T00:00:00.000Z',
};

const CampaignList = ({ fetcher }: { fetcher: () => Promise<unknown> }) => {
  const { error } = useSWR('/campaigns', fetcher, { errorRetryCount: 0 });
  return <div>{error instanceof Error ? error.message : ''}</div>;
};

describe('CreateEditCampaignModal real SWR revalidation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockResolvedValue({ ok: true });
  });

  it('completes an edit when the mounted list fetcher fails and the dashboard key is unmounted', async () => {
    const listFetcher = vi.fn()
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('List refresh failed'));
    const onDone = vi.fn();
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, errorRetryCount: 0 }}>
        <CampaignList fetcher={listFetcher} />
        <CreateEditCampaignModal editing={editing} onDone={onDone} />
      </SWRConfig>,
    );

    await waitFor(() => expect(listFetcher).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(onDone).toHaveBeenCalledOnce());
    expect(listFetcher).toHaveBeenCalledTimes(2);
    expect(screen.getByText('List refresh failed')).toBeTruthy();
    expect(toastShow).toHaveBeenCalledWith('Campaign updated', 'success');
    expect(fetchMock).toHaveBeenCalledWith('/campaigns/campaign-1', expect.objectContaining({ method: 'PUT' }));
  });
});
