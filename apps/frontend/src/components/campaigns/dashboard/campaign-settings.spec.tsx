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
let permissionMap: Record<string, boolean> = {};

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/frontend/components/launches/add.provider.component', () => ({
  useAddProvider: () => addChannelMock,
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({
    ...permissions,
    hasPermission: (resource: string, action: string) =>
      permissionMap[`${resource}:${action}`] !== false,
  }),
}));
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ tier: { current: 'STARTER' } }),
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: openModalMock, closeAll: vi.fn() }),
}));
vi.mock('@postmill-ai/frontend/components/campaigns/hooks/campaign.hooks', () => ({
  useOrgEntities: () => ({ data: [] as never[], isLoading: false, error: undefined as undefined }),
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => fetchMock }));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({ useToaster: () => ({ show: toastShow }) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('swr', () => ({ default: () => ({ data: [] as never[] }) }));
vi.mock('@postmill-ai/frontend/components/composer/composer', () => ({ Composer: (): null => null }));
vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: Object.assign(
    (selector: any) => selector({ setCampaignId: vi.fn() }),
    { getState: () => ({ setCampaignId: vi.fn() }) }
  ),
}));

import { CampaignChannelsSection } from './campaign-channels-section';
import { AddItemsModal, TaggedItemsPanels } from './tagged-items-panels';
import { CampaignTemplatesSection } from './campaign-templates-section';

const items = {
  brand: [{ id: 'b1', name: 'Brand', entityType: 'brand' as const }],
  signature: [] as never[],
  vpn: [{ id: 'v1', name: 'VPN', entityType: 'vpn' as const }],
  llm: [{ id: 'a1', name: 'AI', entityType: 'llm' as const }],
  storage: [{ id: 's1', name: 'Storage', entityType: 'storage' as const }],
};

beforeEach(() => {
  permissions = { isResolved: true, isAdmin: false, isSuperAdmin: false };
  permissionMap = {};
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

  it('caps the Channels panel at 10 and reveals the rest via +N more', () => {
    const channels = Array.from({ length: 11 }, (_, index) => ({
      id: `i${index}`,
      name: `Channel ${index}`,
      picture: null,
      providerIdentifier: 'x',
      postCount: 0,
    }));
    render(
      <CampaignChannelsSection campaignId="c1" channels={channels} onMutate={vi.fn()} />
    );

    expect(screen.getByText('Channel 9')).toBeTruthy();
    expect(screen.queryByText('Channel 10')).toBeNull();

    const moreButton = screen.getByRole('button', { name: '+1 more' });
    // RTL-safe label alignment: logical text-start, never physical text-left.
    expect(moreButton.className).toContain('text-start');
    expect(moreButton.className).not.toContain('text-left');

    fireEvent.click(moreButton);

    expect(screen.getByText('Channel 10')).toBeTruthy();
    const lessButton = screen.getByRole('button', { name: '- Show less' });
    expect(lessButton.className).toContain('text-start');
    expect(lessButton.className).not.toContain('text-left');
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

  it('keeps Settings content read-only without the required mutation permissions', () => {
    permissionMap = {
      'channels:create': false,
      'posts:create': false,
      'posts:update': false,
    };
    const templates = [{ id: 'set1', name: 'Launch template', entityType: 'set' as const }];
    render(
      <>
        <CampaignChannelsSection campaignId="c1" channels={[]} onMutate={vi.fn()} />
        <CampaignTemplatesSection campaignId="c1" templates={templates} onMutate={vi.fn()} />
        <TaggedItemsPanels campaignId="c1" items={items} onMutate={vi.fn()} />
      </>
    );

    expect(screen.queryByRole('button', { name: 'Add channel' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Channel actions' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add items' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Launch template/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull();
    expect(screen.getByText('Launch template')).toBeTruthy();
    expect(screen.getByText('Brand')).toBeTruthy();
  });

  it('offers Add channel to a role with channels:create but not posts:update', () => {
    permissionMap = { 'channels:create': true, 'posts:update': false };
    render(<CampaignChannelsSection campaignId="c1" channels={[]} onMutate={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Add channel' })).toBeTruthy();
  });

  it('separates template creation from tagged-item update permission', () => {
    permissionMap = { 'posts:create': true, 'posts:update': false };
    const templates = [{ id: 'set1', name: 'Launch template', entityType: 'set' as const }];
    const view = render(
      <CampaignTemplatesSection campaignId="c1" templates={templates} onMutate={vi.fn()} />
    );

    expect(screen.getByRole('button', { name: /Launch template/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Add' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull();

    permissionMap = { 'posts:create': false, 'posts:update': true };
    view.rerender(
      <CampaignTemplatesSection campaignId="c1" templates={templates} onMutate={vi.fn()} />
    );

    expect(screen.queryByRole('button', { name: /Launch template/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Add' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Remove' })).toBeTruthy();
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

  it('aligns tagged item labels with logical start-edge utilities', () => {
    render(<TaggedItemsPanels campaignId="c1" items={items} onMutate={vi.fn()} />);
    const label = screen.getByText('Brand').parentElement;
    expect(label?.className).toContain('text-start');
    expect(label?.className).not.toContain('text-left');
  });

  it('uses plain No results wording in empty entity searches', () => {
    render(
      <AddItemsModal campaignId="c1" existingItems={{ brand: [] }} types={['brand']} onDone={vi.fn()} />
    );
    expect(screen.getByText('No results')).toBeTruthy();
    expect(screen.queryByText('No entities found')).toBeNull();
  });
});
