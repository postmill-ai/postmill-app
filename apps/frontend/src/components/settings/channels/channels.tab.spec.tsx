import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  openModal: vi.fn(),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetch,
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: mocks.openModal }),
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({ hasPermission: () => true }),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/frontend/components/settings/shared/use-provider-catalog', () => ({
  useProviderCatalog: () => ({
    data: [{ providerId: 'telegram', version: 'v1', status: 'deprecated' }],
  }),
  latestActiveVersion: () => 'v1',
}));
vi.mock('@postmill-ai/frontend/components/shared/use-social-provider-catalog', () => ({
  useSocialProviderCatalog: () => ({
    data: [
      {
        identifier: 'telegram',
        name: 'telegram',
        providerName: 'Telegram',
        description: '',
        scopes: '',
        capabilities: null as null,
        setup: null as null,
        callbackUrl: '',
      },
    ],
  }),
}));
vi.mock('@postmill-ai/frontend/components/shared/platform-icon', () => ({
  PlatformIcon: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/settings/shared/provider-modal-title', () => ({
  default: (): null => null,
}));
vi.mock('./channel-edit.modal', () => ({
  ChannelConfigForm: ({ config }: { config?: { id: string; name: string } }) => (
    <div data-testid="opened-config">{config ? `${config.id}:${config.name}` : 'new'}</div>
  ),
}));

import { ChannelsTab } from './channels.tab';

const configs = [
  {
    id: 'cfg-a',
    identifier: 'telegram',
    name: 'A',
    enabled: true,
    isConfigured: true,
    version: 'v1',
    scopes: null as null,
    redirectUri: null as null,
    setupNotes: null as null,
    updatedAt: null as null,
    capabilities: null as null,
  },
  {
    id: 'cfg-b',
    identifier: 'telegram',
    name: 'B',
    enabled: true,
    isConfigured: true,
    version: 'v1',
    scopes: null as null,
    redirectUri: null as null,
    setupNotes: null as null,
    updatedAt: null as null,
    capabilities: null as null,
  },
];

function renderOpenedConfig() {
  const modal = mocks.openModal.mock.calls.at(-1)?.[0] as {
    children: (close: () => void) => React.ReactNode;
  };
  render(modal.children(vi.fn()));
  return screen.getByTestId('opened-config').textContent;
}

describe('ChannelsTab credential-set identity', () => {
  beforeEach(() => {
    mocks.fetch.mockReset();
    mocks.openModal.mockReset();
    mocks.fetch.mockImplementation((url: string) =>
      Promise.resolve({
        ok: true,
        json: async () =>
          url === '/channels/config'
            ? configs
            : url === '/integrations/list'
              ? { integrations: [] }
              : {},
      })
    );
  });

  afterEach(cleanup);

  it('opens the clicked row config instead of the first config with the same identifier', async () => {
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ChannelsTab />
      </SWRConfig>
    );

    fireEvent.click(await screen.findByText('B'));

    expect(renderOpenedConfig()).toBe('cfg-b:B');
  });

  it('opens the lifecycle banner row config instead of the first identifier match', async () => {
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ChannelsTab />
      </SWRConfig>
    );

    await screen.findByText('B');
    fireEvent.click(screen.getAllByRole('button', { name: 'Upgrade' })[1]);

    expect(renderOpenedConfig()).toBe('cfg-b:B');
  });
});
