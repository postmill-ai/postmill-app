import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

const mockOpenModal = vi.fn();
let campaigns: any[] = [];
let allowed = true;

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('next/navigation', () => ({
  usePathname: () => '/campaigns',
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => vi.fn() }));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: mockOpenModal, closeAll: vi.fn() }),
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({ isResolved: true, hasPermission: () => allowed }),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({ useToaster: () => ({ show: vi.fn() }) }));
vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({ deleteDialog: vi.fn() }));
vi.mock('swr', () => ({ default: () => ({ data: campaigns, isLoading: false }), mutate: vi.fn() }));
vi.mock('@postmill-ai/frontend/components/campaigns/index/campaign-filter-bar', () => ({
  CampaignFilterBar: () => <div />,
  DEFAULT_CAMPAIGN_FILTERS: { search: '', status: 'active', client: '', tags: [], sort: 'created' },
}));
vi.mock('@postmill-ai/frontend/components/campaigns/index/create-edit-campaign.modal', () => ({
  CreateEditCampaignModal: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/campaigns/index/copy-campaign.modal', () => ({
  CopyCampaignModal: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/campaigns/index/campaign-card', () => ({
  CampaignCard: () => <div data-testid="campaign-card" />,
}));

import { CampaignsPage } from './campaigns.page';

const archivedCampaign = {
  id: 'c1', name: 'Old', archived: true, tags: [] as never[], _count: { posts: 0 }, createdAt: '2026-01-01',
};

beforeEach(() => {
  vi.clearAllMocks();
  campaigns = [];
  allowed = true;
});

describe('CampaignsPage empty states', () => {
  it('opens campaign creation from the unfiltered empty state', () => {
    render(<CampaignsPage />);
    fireEvent.click(screen.getByRole('button', { name: 'Create your first campaign' }));
    expect(mockOpenModal).toHaveBeenCalledTimes(1);
  });

  it('hides campaign creation from a viewer', () => {
    allowed = false;
    render(<CampaignsPage />);
    expect(screen.queryByRole('button', { name: 'Create your first campaign' })).toBeNull();
  });

  it('distinguishes filtered results and clears the filters', () => {
    campaigns = [archivedCampaign];
    render(<CampaignsPage />);
    expect(screen.getByText('No campaigns match your filters')).toBeTruthy();
    expect(screen.queryByText('No campaigns yet')).toBeNull();
    expect(screen.getByRole('button', { name: 'Clear filters' })).toBeTruthy();
  });
});
