import React from 'react';
import { render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockFetch = vi.fn();
const mockShow = vi.fn();
const mockDeleteDialog = vi.fn();
const mockMutate = vi.fn();
let menuItems: any[];

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mockShow }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: vi.fn(), closeAll: vi.fn() }),
}));
vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({
  deleteDialog: (...args: any[]) => mockDeleteDialog(...args),
}));
vi.mock('@postmill-ai/frontend/components/campaigns/index/create-edit-campaign.modal', () => ({
  CreateEditCampaignModal: () => null,
}));
vi.mock('@postmill-ai/frontend/components/campaigns/index/copy-campaign.modal', () => ({
  CopyCampaignModal: () => null,
}));
vi.mock('@postmill-ai/frontend/components/ui/kebab-menu', () => ({
  KebabMenu: ({ items }: any) => {
    menuItems = items;
    return null;
  },
}));

import { DashboardHeader } from './dashboard-header';

const campaign = {
  id: 'campaign-1',
  name: 'Launch',
  archived: false,
  tags: [],
  createdAt: '2026-01-01T00:00:00.000Z',
};

const action = (label: string) => menuItems.find((item) => item.label === label).onClick;

beforeEach(() => {
  vi.clearAllMocks();
  menuItems = [];
  mockDeleteDialog.mockResolvedValue(true);
  render(
    <DashboardHeader
      campaign={campaign}
      onMutate={mockMutate}
      onNewPost={vi.fn()}
    />,
  );
});

describe('DashboardHeader mutation failures', () => {
  it('warns instead of reporting success when archive returns an HTTP error', async () => {
    mockFetch.mockResolvedValue({ ok: false });

    await action('Archive')();

    expect(mockShow).toHaveBeenCalledWith('Action failed', 'warning');
    expect(mockShow).not.toHaveBeenCalledWith('Campaign archived', 'success');
    expect(mockMutate).not.toHaveBeenCalled();
  });

  it('warns instead of reporting success when delete rejects', async () => {
    mockFetch.mockRejectedValue(new Error('offline'));

    await action('Delete')();

    expect(mockShow).toHaveBeenCalledWith('Action failed', 'warning');
    expect(mockShow).not.toHaveBeenCalledWith('Campaign deleted', 'success');
    expect(mockMutate).not.toHaveBeenCalled();
  });

  it('retains success behavior for archive and delete', async () => {
    mockFetch.mockResolvedValue({ ok: true });

    await action('Archive')();
    expect(mockShow).toHaveBeenCalledWith('Campaign archived', 'success');
    expect(mockMutate).toHaveBeenCalledOnce();

    await action('Delete')();
    expect(mockShow).toHaveBeenCalledWith('Campaign deleted', 'success');
    expect(mockMutate).toHaveBeenCalledTimes(2);
  });
});
