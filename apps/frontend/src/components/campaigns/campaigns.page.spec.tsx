import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const mockOpenModal = vi.fn();
const mockReplace = vi.fn();
const mockCampaignCard = vi.fn();
const mockFetch = vi.fn();
const mockShow = vi.fn();
const mockDeleteDialog = vi.fn();
const mockSwrMutate = vi.fn();
const mockSwr = vi.fn();
let searchParams = new URLSearchParams();
let campaigns: any[] = [];
let permissions: Record<string, boolean> = {};
let permissionsResolved = true;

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
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => mockFetch }));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: mockOpenModal, closeAll: vi.fn() }),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mockShow }),
}));
vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({
  deleteDialog: (...args: any[]) => mockDeleteDialog(...args),
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({
    isResolved: permissionsResolved,
    hasPermission: (resource: string, action: string) => permissions[`${resource}:${action}`] === true,
  }),
}));
vi.mock('swr', () => ({
  default: (...args: any[]) => {
    mockSwr(...args);
    return { data: campaigns, error: undefined as undefined, isLoading: false };
  },
  mutate: (...args: any[]) => mockSwrMutate(...args),
}));
vi.mock('@postmill-ai/frontend/components/campaigns/index/campaign-filter-bar', () => ({
  CampaignFilterBar: () => <div data-testid="campaign-filters" />,
  DEFAULT_CAMPAIGN_FILTERS: { search: '', status: 'active', client: '', tags: [], sort: 'created' },
}));
vi.mock('@postmill-ai/frontend/components/campaigns/index/create-edit-campaign.modal', () => ({
  CreateEditCampaignModal: () => <div data-testid="create-campaign-modal" />,
}));
vi.mock('@postmill-ai/frontend/components/campaigns/index/copy-campaign.modal', () => ({
  CopyCampaignModal: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/campaigns/index/campaign-card', () => ({
  CampaignCard: (props: any) => {
    mockCampaignCard(props);
    return (
      <div>
        <button onClick={props.onDelete}>Delete {props.campaign.name}</button>
      </div>
    );
  },
}));

import { deleteDialog } from '@postmill-ai/react/helpers/delete.dialog';
import { CampaignsPage } from './campaigns.page';

const campaign = {
  id: 'campaign-1',
  name: 'Launch',
  archived: false,
  tags: [] as never[],
  _count: { posts: 0 },
  createdAt: '2026-01-01T00:00:00.000Z',
};

const response = (status: number, body: unknown = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  json: vi.fn(async () => body),
});

beforeEach(() => {
  vi.clearAllMocks();
  mockFetch.mockReset();
  mockDeleteDialog.mockReset();
  mockDeleteDialog.mockResolvedValue(true);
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
  it('hides New campaign and does not open creation from ?new=1 for a viewer', async () => {
    permissions = {};
    searchParams = new URLSearchParams('new=1');
    render(<CampaignsPage />);

    expect(screen.queryByRole('button', { name: 'New campaign' })).toBeNull();
    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/campaigns'));
    expect(mockOpenModal).not.toHaveBeenCalled();
  });

  it('opens the existing create modal when posts:create is allowed', () => {
    render(<CampaignsPage />);
    fireEvent.click(screen.getByRole('button', { name: 'New campaign' }));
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

describe('CampaignsPage mutation failures', () => {
  const cardProps = () => mockCampaignCard.mock.calls[mockCampaignCard.mock.calls.length - 1][0];

  beforeEach(() => {
    campaigns = [campaign];
    render(<CampaignsPage />);
  });

  it('warns instead of reporting success when archive returns an HTTP error', async () => {
    mockFetch.mockResolvedValue({ ok: false });

    await cardProps().onArchive();

    expect(mockShow).toHaveBeenCalledWith('Failed to update campaign', 'warning');
    expect(mockShow).not.toHaveBeenCalledWith('Campaign archived', 'success');
    expect(mockSwrMutate).not.toHaveBeenCalled();
  });

  it('keeps the campaign list as-is and shows the refusal when archiving is rejected', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 402,
      json: async () => ({ message: 'Your plan does not include archiving' }),
    });

    await cardProps().onArchive();

    expect(mockShow).toHaveBeenCalledWith('Your plan does not include archiving', 'warning');
    expect(mockShow).not.toHaveBeenCalledWith('Campaign archived', 'success');
    expect(mockSwrMutate).not.toHaveBeenCalled();
  });

  it('warns instead of reporting success when archive rejects', async () => {
    mockFetch.mockRejectedValue(new Error('offline'));

    await cardProps().onArchive();

    expect(mockShow).toHaveBeenCalledWith('Action failed', 'warning');
    expect(mockSwrMutate).not.toHaveBeenCalled();
  });

  it('warns instead of reporting success when delete returns an HTTP error', async () => {
    mockFetch.mockResolvedValue({ ok: false });

    await cardProps().onDelete();

    expect(mockShow).toHaveBeenCalledWith('Failed to delete campaign', 'warning');
    expect(mockShow).not.toHaveBeenCalledWith('Campaign deleted', 'success');
    expect(mockSwrMutate).not.toHaveBeenCalled();
  });

  it('keeps the campaign and shows the server refusal instead of claiming success', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 403,
      json: async () => ({ message: 'Your role cannot delete campaigns' }),
    });

    await cardProps().onDelete();

    expect(mockShow).toHaveBeenCalledWith('Your role cannot delete campaigns', 'warning');
    expect(mockShow).not.toHaveBeenCalledWith('Campaign deleted', 'success');
    expect(mockSwrMutate).not.toHaveBeenCalled();
  });

  it('reports deleted and refreshes only after the server accepts the delete', async () => {
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({}) });

    await cardProps().onDelete();

    expect(mockShow).toHaveBeenCalledWith('Campaign deleted', 'success');
    expect(mockSwrMutate).toHaveBeenCalledWith('/campaigns');
  });

  it('reports archived and refreshes only after the server accepts the update', async () => {
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({}) });

    await cardProps().onArchive();

    expect(mockShow).toHaveBeenCalledWith('Campaign archived', 'success');
    expect(mockSwrMutate).toHaveBeenCalledWith('/campaigns');
  });

  it('retains success behavior for archive and delete', async () => {
    mockFetch.mockResolvedValue({ ok: true });

    await cardProps().onArchive();
    expect(mockShow).toHaveBeenCalledWith('Campaign archived', 'success');
    expect(mockSwrMutate).toHaveBeenCalledWith('/campaigns');

    await cardProps().onDelete();
    expect(mockShow).toHaveBeenCalledWith('Campaign deleted', 'success');
    expect(mockSwrMutate).toHaveBeenCalledTimes(2);
  });
});


describe('CampaignsPage refresh contract', () => {
  it('revalidates the campaign list when the tab regains focus', () => {
    campaigns = [campaign];
    render(<CampaignsPage />);

    expect(mockSwr).toHaveBeenCalledWith(
      '/campaigns',
      expect.any(Function),
      expect.objectContaining({ revalidateOnFocus: true })
    );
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

describe('CampaignsPage — refused delete', () => {
  it('keeps the campaign and shows the server refusal instead of claiming success', async () => {
    campaigns = [campaign];
    mockFetch.mockResolvedValue(
      response(403, { message: 'Your role cannot delete campaigns' })
    );
    render(<CampaignsPage />);

    fireEvent.click(screen.getByText('Delete Launch'));

    await waitFor(() =>
      expect(mockShow).toHaveBeenCalledWith(
        'Your role cannot delete campaigns',
        'warning'
      )
    );
    expect(mockShow).not.toHaveBeenCalledWith('Campaign deleted', 'success');
    expect(mockSwrMutate).not.toHaveBeenCalledWith('/campaigns');
  });

  it('does not duplicate the shared rate-limit notice on a 429', async () => {
    campaigns = [campaign];
    mockFetch.mockResolvedValue(response(429, { message: 'Too many requests' }));
    render(<CampaignsPage />);

    fireEvent.click(screen.getByText('Delete Launch'));

    await waitFor(() => expect(mockFetch).toHaveBeenCalled());
    expect(mockShow).not.toHaveBeenCalled();
    expect(mockSwrMutate).not.toHaveBeenCalledWith('/campaigns');
  });

  it('reports deleted and refreshes only after the server accepts the delete', async () => {
    campaigns = [campaign];
    mockFetch.mockResolvedValue(response(204));
    render(<CampaignsPage />);

    fireEvent.click(screen.getByText('Delete Launch'));

    await waitFor(() =>
      expect(mockShow).toHaveBeenCalledWith('Campaign deleted', 'success')
    );
    expect(mockSwrMutate).toHaveBeenCalledWith('/campaigns');
  });
});
