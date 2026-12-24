import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const showMock = vi.fn();
const fetchMock = vi.fn();

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: showMock }),
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => fetchMock }));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: vi.fn(), closeAll: vi.fn() }),
}));
vi.mock('@postmill-ai/frontend/components/campaigns/index/create-edit-campaign.modal', () => ({
  CreateEditCampaignModal: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/campaigns/index/copy-campaign.modal', () => ({
  CopyCampaignModal: (): null => null,
}));
vi.mock('next/link', () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));

import { DashboardHeader } from './dashboard-header';

const baseCampaign = {
  id: 'c1',
  name: 'Launch',
  color: '#2B5CD3',
  description: null as null,
  startDate: null as null,
  endDate: null as null,
  archived: false,
  utmEnabled: false,
  createdAt: '2024-01-01T00:00:00.000Z',
  tags: [] as never[],
  createdBy: null as null,
};

function clickShareReport() {
  fireEvent.click(screen.getByRole('button', { name: 'Share report' }));
}

function clickDeleteShare() {
  fireEvent.click(screen.getByRole('button', { name: 'Campaign actions' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Delete Share' }));
}

beforeEach(() => {
  showMock.mockReset();
  fetchMock.mockReset();
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: vi.fn() },
    configurable: true,
  });
});

afterEach(cleanup);

describe('DashboardHeader share mutations', () => {
  it('reports a failed share enable when the request rejects', async () => {
    fetchMock.mockRejectedValue(new Error('offline'));
    render(
      <DashboardHeader campaign={{ ...baseCampaign, shareEnabled: false }} onMutate={vi.fn()} onNewPost={vi.fn()} />
    );

    clickShareReport();

    await waitFor(() =>
      expect(showMock).toHaveBeenCalledWith('Failed to create share link', 'warning')
    );
    expect(showMock).not.toHaveBeenCalledWith('Public share link created', 'success');
  });

  it('keeps warning on a non-OK share enable response', async () => {
    fetchMock.mockResolvedValue({ ok: false });
    render(
      <DashboardHeader campaign={{ ...baseCampaign, shareEnabled: false }} onMutate={vi.fn()} onNewPost={vi.fn()} />
    );

    clickShareReport();

    await waitFor(() =>
      expect(showMock).toHaveBeenCalledWith('Failed to create share link', 'warning')
    );
  });

  it('reports a failed share delete when the request rejects', async () => {
    fetchMock.mockRejectedValue(new Error('offline'));
    render(
      <DashboardHeader
        campaign={{ ...baseCampaign, shareEnabled: true, shareToken: 'tok123' }}
        onMutate={vi.fn()} onNewPost={vi.fn()}
      />
    );

    clickDeleteShare();

    await waitFor(() =>
      expect(showMock).toHaveBeenCalledWith('Failed to remove share link', 'warning')
    );
    expect(showMock).not.toHaveBeenCalledWith('Public share link removed', 'success');
  });

  it('keeps warning on a non-OK share delete response', async () => {
    fetchMock.mockResolvedValue({ ok: false });
    render(
      <DashboardHeader
        campaign={{ ...baseCampaign, shareEnabled: true, shareToken: 'tok123' }}
        onMutate={vi.fn()} onNewPost={vi.fn()}
      />
    );

    clickDeleteShare();

    await waitFor(() =>
      expect(showMock).toHaveBeenCalledWith('Failed to remove share link', 'warning')
    );
  });
});
