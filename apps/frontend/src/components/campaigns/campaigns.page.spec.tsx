import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import { CampaignsPage } from './campaigns.page';

const { openModal, replace, navState } = vi.hoisted(() => ({
  openModal: vi.fn(),
  replace: vi.fn(),
  navState: { query: 'new=1' },
}));

vi.mock('next/navigation', () => ({
  usePathname: () => '/campaigns',
  useRouter: () => ({ replace }),
  useSearchParams: () => new URLSearchParams(navState.query),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn().mockResolvedValue({ ok: true, json: async () => [] }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback?: string) => fallback || _key,
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({
    openModal,
    closeAll: vi.fn(),
    closeById: vi.fn(),
    closeCurrent: vi.fn(),
  }),
}));

vi.mock('swr', () => ({
  default: () => ({ data: [], error: undefined, isLoading: false }),
  mutate: vi.fn(),
}));

vi.mock('@postmill-ai/frontend/components/campaigns/index/create-edit-campaign.modal', () => ({
  CreateEditCampaignModal: () => <div>New campaign dialog</div>,
}));

vi.mock('@postmill-ai/frontend/components/campaigns/index/copy-campaign.modal', () => ({
  CopyCampaignModal: () => <div>Copy campaign dialog</div>,
}));

vi.mock('@postmill-ai/frontend/components/campaigns/index/campaign-filter-bar', () => ({
  CampaignFilterBar: () => <div>Campaign filters</div>,
  DEFAULT_CAMPAIGN_FILTERS: { search: '', status: 'active', client: '', tags: [], sort: 'created' },
}));

describe('CampaignsPage new query', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    navState.query = 'new=1';
  });

  it('opens once across rerenders and opens once again after the query is cleared', async () => {
    const view = render(<CampaignsPage />);

    await waitFor(() => expect(openModal).toHaveBeenCalledOnce());
    view.rerender(<CampaignsPage />);
    view.rerender(<CampaignsPage />);
    expect(openModal).toHaveBeenCalledOnce();
    expect(replace).toHaveBeenCalledWith('/campaigns');

    navState.query = '';
    view.rerender(<CampaignsPage />);
    navState.query = 'new=1';
    view.rerender(<CampaignsPage />);

    await waitFor(() => expect(openModal).toHaveBeenCalledTimes(2));
  });
});
