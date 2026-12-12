import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const fetchMock = vi.fn();
const showMock = vi.fn();

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => fetchMock }));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({ useToaster: () => ({ show: showMock }) }));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: vi.fn(), closeAll: vi.fn() }),
}));
vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({
  deleteDialog: vi.fn().mockResolvedValue(false),
}));
vi.mock('@postmill-ai/frontend/components/campaigns/index/create-edit-campaign.modal', () => ({
  CreateEditCampaignModal: () => null,
}));
vi.mock('@postmill-ai/frontend/components/campaigns/index/copy-campaign.modal', () => ({
  CopyCampaignModal: () => null,
}));

import { DashboardHeader } from './dashboard-header';

const campaign = {
  id: 'c1',
  name: 'Launch',
  color: null,
  description: null,
  startDate: null,
  endDate: null,
  archived: false,
  utmEnabled: false,
  tags: [],
  createdAt: '2026-01-01T00:00:00.000Z',
  shareEnabled: false,
  shareToken: null,
};

afterEach(() => {
  cleanup();
  fetchMock.mockReset();
  showMock.mockReset();
});

describe('DashboardHeader share control', () => {
  it('ignores a second click while the enable request is in flight', async () => {
    let resolveFetch: (value: unknown) => void = () => undefined;
    fetchMock.mockReturnValue(new Promise((resolve) => { resolveFetch = resolve; }));

    render(
      <DashboardHeader campaign={campaign as any} onMutate={vi.fn()} onNewPost={vi.fn()} />,
    );
    const button = screen.getByRole('button', { name: 'Share report' });

    fireEvent.click(button);
    fireEvent.click(button);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(button.getAttribute('aria-busy')).toBe('true'));

    resolveFetch({ ok: true, json: async () => ({ shareToken: 'minted-token' }) });

    await waitFor(() => expect(button.getAttribute('aria-busy')).toBeNull());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(showMock).toHaveBeenCalledWith('Public share link created', 'success');
  });
});
