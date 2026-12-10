import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const mockOpenModal = vi.fn();
const mockReplace = vi.fn();
const mockCampaignCard = vi.fn();
let searchParams = new URLSearchParams();
let campaigns: any[] = [];
let permissions: Record<string, boolean> = {};
let permissionsResolved = true;

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('next/navigation', () => ({
  usePathname: () => '/campaigns',
  useRouter: () => ({ replace: mockReplace }),
  useSearchParams: () => searchParams,
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => vi.fn() }));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: mockOpenModal, closeAll: vi.fn() }),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));
vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({ deleteDialog: vi.fn() }));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({
    isResolved: permissionsResolved,
    hasPermission: (resource: string, action: string) => permissions[`${resource}:${action}`] === true,
  }),
}));
vi.mock('swr', () => ({
  default: () => ({ data: campaigns, error: undefined, isLoading: false }),
  mutate: vi.fn(),
}));
vi.mock('@postmill-ai/frontend/components/campaigns/index/campaign-filter-bar', () => ({
  CampaignFilterBar: () => <div data-testid="campaign-filters" />,
  DEFAULT_CAMPAIGN_FILTERS: { search: '', status: 'active', client: '', tags: [], sort: 'created' },
}));
vi.mock('@postmill-ai/frontend/components/campaigns/index/create-edit-campaign.modal', () => ({
  CreateEditCampaignModal: () => <div data-testid="create-campaign-modal" />,
}));
vi.mock('@postmill-ai/frontend/components/campaigns/index/copy-campaign.modal', () => ({
  CopyCampaignModal: () => null,
}));
vi.mock('@postmill-ai/frontend/components/campaigns/index/campaign-card', () => ({
  CampaignCard: (props: any) => {
    mockCampaignCard(props);
    return <div data-testid="campaign-card" />;
  },
}));

import { CampaignsPage } from './campaigns.page';

const campaign = {
  id: 'campaign-1',
  name: 'Launch',
  archived: false,
  tags: [],
  _count: { posts: 0 },
  createdAt: '2026-01-01T00:00:00.000Z',
};

beforeEach(() => {
  vi.clearAllMocks();
  searchParams = new URLSearchParams();
  campaigns = [];
  permissionsResolved = true;
  permissions = {
    'posts:create': true,
    'posts:update': true,
    'posts:delete': true,
  };
});

describe('CampaignsPage RBAC', () => {
  it('hides New and does not open creation from ?new=1 for a viewer', async () => {
    permissions = {};
    searchParams = new URLSearchParams('new=1');
    render(<CampaignsPage />);

    expect(screen.queryByRole('button', { name: 'New' })).toBeNull();
    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/campaigns'));
    expect(mockOpenModal).not.toHaveBeenCalled();
  });

  it('opens the existing create modal when posts:create is allowed', () => {
    render(<CampaignsPage />);
    fireEvent.click(screen.getByRole('button', { name: 'New' }));
    expect(mockOpenModal).toHaveBeenCalledTimes(1);
  });

  it('allows copy with create-only permission but hides update and delete actions', () => {
    permissions = { 'posts:create': true };
    campaigns = [campaign];
    render(<CampaignsPage />);

    expect(mockCampaignCard).toHaveBeenCalledWith(expect.objectContaining({
      canCopy: true,
      canEdit: false,
      canArchive: false,
      canDelete: false,
    }));
  });

  it('passes no mutation actions to a viewer campaign card', () => {
    permissions = {};
    campaigns = [campaign];
    render(<CampaignsPage />);

    expect(mockCampaignCard).toHaveBeenCalledWith(expect.objectContaining({
      canCopy: false,
      canEdit: false,
      canArchive: false,
      canDelete: false,
    }));
  });
});


describe('CampaignsPage new query', () => {
  it('waits for a denied permission to resolve without opening or stripping the query', async () => {
    permissionsResolved = false;
    searchParams = new URLSearchParams('new=1');
    const view = render(<CampaignsPage />);

    expect(mockOpenModal).not.toHaveBeenCalled();
    expect(mockReplace).not.toHaveBeenCalled();

    permissions = {};
    permissionsResolved = true;
    view.rerender(<CampaignsPage />);

    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/campaigns'));
    expect(mockOpenModal).not.toHaveBeenCalled();
  });

  it('waits for an allowed permission to resolve before opening once', async () => {
    permissionsResolved = false;
    searchParams = new URLSearchParams('new=1');
    const view = render(<CampaignsPage />);

    expect(mockOpenModal).not.toHaveBeenCalled();
    expect(mockReplace).not.toHaveBeenCalled();

    permissionsResolved = true;
    view.rerender(<CampaignsPage />);

    await waitFor(() => expect(mockOpenModal).toHaveBeenCalledTimes(1));
    expect(mockReplace).toHaveBeenCalledWith('/campaigns');
  });

  it('opens once across rerenders and opens once again after the query is cleared', async () => {
    searchParams = new URLSearchParams('new=1');
    const view = render(<CampaignsPage />);

    await waitFor(() => expect(mockOpenModal).toHaveBeenCalledOnce());
    view.rerender(<CampaignsPage />);
    view.rerender(<CampaignsPage />);
    expect(mockOpenModal).toHaveBeenCalledOnce();
    expect(mockReplace).toHaveBeenCalledWith('/campaigns');

    searchParams = new URLSearchParams('');
    view.rerender(<CampaignsPage />);
    searchParams = new URLSearchParams('new=1');
    view.rerender(<CampaignsPage />);

    await waitFor(() => expect(mockOpenModal).toHaveBeenCalledTimes(2));
  });
});
