import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const addChannelMock = vi.fn();
const openModalMock = vi.fn();
const { fetchMock, toastShow } = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  toastShow: vi.fn(),
}));
let permissions = { isResolved: true, isAdmin: false, isSuperAdmin: false };

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/frontend/components/launches/add.provider.component', () => ({
  useAddProvider: () => addChannelMock,
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({ ...permissions, hasPermission: () => true }),
}));
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ tier: { current: 'STARTER' } }),
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: openModalMock, closeAll: vi.fn() }),
}));
vi.mock('@postmill-ai/frontend/components/campaigns/hooks/campaign.hooks', () => ({
  useOrgEntities: () => ({ data: [], isLoading: false, error: undefined }),
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => fetchMock }));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({ useToaster: () => ({ show: toastShow }) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

import { CampaignChannelsSection } from './campaign-channels-section';
import { AddItemsModal, TaggedItemsPanels } from './tagged-items-panels';

const items = {
  brand: [{ id: 'b1', name: 'Brand', entityType: 'brand' as const }],
  signature: [],
  vpn: [{ id: 'v1', name: 'VPN', entityType: 'vpn' as const }],
  llm: [{ id: 'a1', name: 'AI', entityType: 'llm' as const }],
  storage: [{ id: 's1', name: 'Storage', entityType: 'storage' as const }],
};

beforeEach(() => {
  permissions = { isResolved: true, isAdmin: false, isSuperAdmin: false };
  addChannelMock.mockClear();
  openModalMock.mockClear();
  fetchMock.mockReset();
  toastShow.mockClear();
});
afterEach(cleanup);

describe('campaign Settings sections', () => {
  it('shows a neutral heading and visible Add channel action', () => {
    const { container } = render(
      <CampaignChannelsSection campaignId="c1" channels={[]} onMutate={vi.fn()} />
    );
    expect(container.querySelector('h2')).toBeNull();
    expect(container.querySelector('h3')?.textContent).toBe('Channels');
    fireEvent.click(screen.getByRole('button', { name: 'Add channel' }));
    expect(addChannelMock).toHaveBeenCalled();
  });

  it('hides technical tagged-item types from non-admin tabs and the Add modal', () => {
    render(<TaggedItemsPanels campaignId="c1" items={items} onMutate={vi.fn()} />);
    expect(screen.getByRole('tab', { name: /Brands/ })).toBeTruthy();
    for (const label of ['VPN', 'AI Providers', 'Storage']) {
      expect(screen.queryByRole('tab', { name: new RegExp(label) })).toBeNull();
    }
    fireEvent.click(screen.getByRole('button', { name: 'Add items' }));
    const modal = openModalMock.mock.calls[0][0];
    expect(modal.children.props.types).toEqual(['brand', 'signature']);
  });

  it('retains technical tagged-item types for admins', () => {
    permissions = { isResolved: true, isAdmin: true, isSuperAdmin: false };
    render(<TaggedItemsPanels campaignId="c1" items={items} onMutate={vi.fn()} />);
    for (const label of ['VPN', 'AI Providers', 'Storage']) {
      expect(screen.getByRole('tab', { name: new RegExp(label) })).toBeTruthy();
    }
  });

  it('refreshes the panels when untagging an already-removed item returns 404', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 404 });
    const onMutate = vi.fn();
    render(<TaggedItemsPanels campaignId="c1" items={items} onMutate={onMutate} />);

    fireEvent.click(screen.getAllByRole('button', { name: 'Remove' })[0]);

    await waitFor(() => expect(onMutate).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledWith('/campaigns/c1/items/brand/b1', {
      method: 'DELETE',
    });
    expect(toastShow).toHaveBeenCalledWith('Failed to remove item', 'warning');
  });

  it('uses plain No results wording in empty entity searches', () => {
    render(
      <AddItemsModal campaignId="c1" existingItems={{ brand: [] }} types={['brand']} onDone={vi.fn()} />
    );
    expect(screen.getByText('No results')).toBeTruthy();
    expect(screen.queryByText('No entities found')).toBeNull();
  });
});
