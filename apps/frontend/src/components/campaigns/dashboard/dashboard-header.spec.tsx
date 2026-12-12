import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const mockFetch = vi.fn();
const mockToastShow = vi.fn();

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mockToastShow }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: vi.fn(), closeAll: vi.fn() }),
}));

vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({
  deleteDialog: vi.fn(),
}));

vi.mock('@postmill-ai/frontend/components/campaigns/index/create-edit-campaign.modal', () => ({
  CreateEditCampaignModal: () => null,
}));

vi.mock('@postmill-ai/frontend/components/campaigns/index/copy-campaign.modal', () => ({
  CopyCampaignModal: () => null,
}));

import { DashboardHeader } from './dashboard-header';

const campaign = {
  id: 'campaign-1',
  name: 'Spring Launch',
  color: '#2b5cd3',
  description: null,
  startDate: null,
  endDate: null,
  archived: false,
  utmEnabled: false,
  createdAt: '2026-01-01T00:00:00.000Z',
};

const renderHeader = () => {
  render(<DashboardHeader campaign={campaign} onMutate={vi.fn()} onNewPost={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Campaign actions' }));
};

const clickDownload = (label: string) => {
  fireEvent.click(screen.getByRole('menuitem', { name: label }));
};

let clickSpy: ReturnType<typeof vi.spyOn>;

describe('DashboardHeader report downloads', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (URL as unknown as { createObjectURL: unknown }).createObjectURL = vi.fn(() => 'blob:report');
    (URL as unknown as { revokeObjectURL: unknown }).revokeObjectURL = vi.fn();
    clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  });

  afterEach(() => {
    clickSpy.mockRestore();
    cleanup();
  });

  it('downloads CSV through the authenticated fetch wrapper', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      blob: async () => new Blob(['date,views']),
    });

    renderHeader();
    clickDownload('Download CSV');

    await waitFor(() =>
      expect(mockFetch).toHaveBeenCalledWith('/campaigns/campaign-1/report?format=csv')
    );
    expect(URL.createObjectURL).toHaveBeenCalled();
    expect(clickSpy).toHaveBeenCalled();
    expect(mockToastShow).toHaveBeenCalledWith('Report downloaded', 'success');
  });

  it('downloads PDF through the authenticated fetch wrapper', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      blob: async () => new Blob(['%PDF-1.7']),
    });

    renderHeader();
    clickDownload('Download PDF');

    await waitFor(() =>
      expect(mockFetch).toHaveBeenCalledWith('/campaigns/campaign-1/report?format=pdf')
    );
    expect(URL.createObjectURL).toHaveBeenCalled();
    expect(clickSpy).toHaveBeenCalled();
    expect(mockToastShow).toHaveBeenCalledWith('Report downloaded', 'success');
  });

  it('shows a failure message and downloads nothing when the report request fails', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 404,
      blob: async () => new Blob(['not found']),
    });

    renderHeader();
    clickDownload('Download CSV');

    await waitFor(() =>
      expect(mockToastShow).toHaveBeenCalledWith('Download failed', 'warning')
    );
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(clickSpy).not.toHaveBeenCalled();
    expect(mockToastShow).not.toHaveBeenCalledWith('Report downloaded', 'success');
  });
});
