import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const mockOpenModal = vi.fn();
const mockReplace = vi.fn();
const mockCampaignCard = vi.fn();
let searchParams = new URLSearchParams();
let campaigns: any[] = [];
let permissions: Record<string, boolean> = {};

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (_key: string, fallback: string, vars?: Record<string, unknown>) =>
      vars
        ? fallback.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(vars[k] ?? ''))
        : fallback,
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
    isResolved: true,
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

import { deleteDialog } from '@postmill-ai/react/helpers/delete.dialog';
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

const makeCampaign = (index: number) => ({
  ...campaign,
  id: `campaign-${index}`,
  name: `Campaign ${index}`,
  createdAt: new Date(Date.UTC(2024, 0, 1, 0, 0, index)).toISOString(),
});

const makeCampaigns = (count: number, start = 1) =>
  Array.from({ length: count }, (_, i) => makeCampaign(start + i));

const renderedNames = () =>
  mockCampaignCard.mock.calls.map(([props]) => props.campaign.name);

const lastCardProps = () =>
  mockCampaignCard.mock.calls[mockCampaignCard.mock.calls.length - 1][0];

describe('CampaignsPage pagination', () => {
  it('keeps the last nonempty page visible after archiving the only campaign on the current page', async () => {
    campaigns = makeCampaigns(26);
    const view = render(<CampaignsPage />);

    // Newest first: page 1 holds Campaign 26..2 and page 2 holds Campaign 1.
    expect(screen.getByText('Page 1 of 2')).toBeTruthy();
    expect(renderedNames()).toHaveLength(25);
    expect(renderedNames()).toContain('Campaign 26');
    expect(renderedNames()).not.toContain('Campaign 1');

    mockCampaignCard.mockClear();
    fireEvent.click(screen.getByText('Next'));
    expect(screen.getByText('Page 2 of 2')).toBeTruthy();
    expect(renderedNames()).toEqual(['Campaign 1']);

    await act(async () => {
      await lastCardProps().onArchive();
    });

    // Revalidation after a successful archive returns the remaining 25 campaigns.
    campaigns = makeCampaigns(25, 2);
    mockCampaignCard.mockClear();
    view.rerender(<CampaignsPage />);

    expect(renderedNames()).toHaveLength(25);
    expect(renderedNames()).toContain('Campaign 26');
    expect(renderedNames()).not.toContain('Campaign 1');
    expect(screen.queryByText('Page 2 of 2')).toBeNull();
  });

  it('falls back to the new last page after deleting the only campaign on the last page', async () => {
    // #1028 mocks deleteDialog through a shared vi.fn() that confirms in
    // beforeEach. On earlier bases deleteDialog is a bare vi.fn(), so seed it
    // only when the shared resolving mock is absent.
    if (typeof (deleteDialog as any).mockResolvedValue === 'function') {
      vi.mocked(deleteDialog).mockResolvedValue(true);
    }
    campaigns = makeCampaigns(51);
    const view = render(<CampaignsPage />);

    mockCampaignCard.mockClear();
    fireEvent.click(screen.getByText('Next'));
    mockCampaignCard.mockClear();
    fireEvent.click(screen.getByText('Next'));
    expect(screen.getByText('Page 3 of 3')).toBeTruthy();
    expect(renderedNames()).toEqual(['Campaign 1']);

    await act(async () => {
      await lastCardProps().onDelete();
    });

    // Revalidation after a successful delete returns the remaining 50 campaigns.
    campaigns = makeCampaigns(50, 2);
    mockCampaignCard.mockClear();
    view.rerender(<CampaignsPage />);

    expect(screen.getByText('Page 2 of 2')).toBeTruthy();
    expect(renderedNames()).toHaveLength(25);
    expect(renderedNames()).toContain('Campaign 26');
    expect(renderedNames()).not.toContain('Campaign 1');
  });
});
