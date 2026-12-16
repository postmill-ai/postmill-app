import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  addChannel: vi.fn(),
  addProvider: vi.fn(),
  mutate: vi.fn(),
  show: vi.fn(),
  integrationResult: {} as any,
  permissions: {
    isResolved: true,
    hasPermission: vi.fn(() => true),
  },
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetch,
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mocks.show }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => mocks.permissions,
}));

vi.mock('@postmill-ai/frontend/components/launches/add.provider.component', () => ({
  useAddProvider: mocks.addProvider,
}));

vi.mock('@postmill-ai/frontend/components/launches/helpers/use.integration.list', () => ({
  useIntegrationList: () => mocks.integrationResult,
}));

vi.mock('@postmill-ai/frontend/components/settings/shared/use-provider-catalog', () => ({
  useProviderCatalog: () => ({
    data: [
      {
        providerId: 'instagram-standalone',
        displayName: 'Instagram\n(Standalone)',
        status: 'active',
      },
      { providerId: 'linkedin-page', displayName: 'LinkedIn', status: 'active' },
    ],
  }),
}));

vi.mock('@postmill-ai/frontend/components/analytics/kit/channel-avatar', () => ({
  ChannelAvatar: ({ name, identifier, src }: { name: string; identifier: string; src: string }) => (
    <div data-testid="channel-avatar" data-name={name} data-identifier={identifier} data-src={src} />
  ),
}));

vi.mock('@postmill-ai/frontend/components/analytics/kit/states', () => ({
  TabSkeleton: () => <div data-testid="tab-skeleton" />,
  ErrorState: ({ title, onRetry }: { title?: string; onRetry?: () => void }) => (
    <div data-testid="error-state">
      <span>{title}</span>
      <button type="button" onClick={onRetry}>Try again</button>
    </div>
  ),
  EmptyState: ({
    title,
    description,
    action,
  }: {
    title: string;
    description: string;
    action?: React.ReactNode;
  }) => (
    <div>
      <div>{title}</div>
      <div>{description}</div>
      {action}
    </div>
  ),
}));

import { ChannelsWidget, reconnectChannel } from './channels.widget';

const makeIntegration = (overrides: Record<string, unknown> = {}) => ({
  id: 'channel-1',
  name: '@postmill',
  identifier: 'instagram-standalone',
  disabled: false,
  inBetweenSteps: false,
  refreshNeeded: false,
  ...overrides,
});

const response = (ok: boolean, data: unknown) =>
  ({ ok, json: vi.fn().mockResolvedValue(data) }) as unknown as Response;

describe('ChannelsWidget', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.integrationResult = {
      data: [makeIntegration()],
      isLoading: false,
      mutate: mocks.mutate,
    };
    mocks.permissions.isResolved = true;
    mocks.permissions.hasPermission.mockReturnValue(true);
    mocks.addProvider.mockReturnValue(mocks.addChannel);
  });

  it('renders a loading skeleton', () => {
    mocks.integrationResult = { data: [], isLoading: true, mutate: mocks.mutate };
    render(<ChannelsWidget />);
    expect(screen.getByTestId('tab-skeleton')).toBeTruthy();
  });

  it('renders an empty state with an authorized add action', () => {
    mocks.integrationResult = { data: [], isLoading: false, mutate: mocks.mutate };
    render(<ChannelsWidget />);

    expect(screen.getByText('No channels connected')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '+ Add Channel' }));
    expect(mocks.addChannel).toHaveBeenCalledTimes(1);
  });

  it('shows a retryable error instead of an empty account after an initial failure', () => {
    mocks.integrationResult = {
      data: [],
      error: new Error('Failed to load channels'),
      isLoading: false,
      mutate: mocks.mutate,
    };
    render(<ChannelsWidget />);

    expect(screen.queryByText('No channels connected')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(mocks.mutate).toHaveBeenCalledTimes(1);
  });

  it('shows clean platform names, account names, and each channel status', () => {
    mocks.integrationResult.data = [
      makeIntegration(),
      makeIntegration({
        id: 'channel-2',
        name: 'Postmill AI',
        identifier: 'linkedin-page',
        refreshNeeded: true,
      }),
      makeIntegration({
        id: 'channel-3',
        name: 'Disabled account',
        identifier: 'x',
        providerName: 'X',
        disabled: true,
      }),
      makeIntegration({
        id: 'channel-4',
        name: 'Incomplete account',
        identifier: 'youtube',
        providerName: 'YouTube',
        inBetweenSteps: true,
      }),
    ];
    render(<ChannelsWidget />);

    expect(screen.getByText('Instagram (Standalone)')).toBeTruthy();
    expect(screen.getByText('@postmill')).toBeTruthy();
    expect(screen.getAllByTestId('channel-avatar')[0].getAttribute('data-src')).toBe(
      '/icons/platforms/instagram-standalone.png'
    );
    expect(
      screen.getAllByTestId('channel-avatar').map((avatar) => avatar.getAttribute('data-src'))
    ).toContain('/icons/platforms/youtube.svg');
    expect(screen.getByText('LinkedIn')).toBeTruthy();
    expect(screen.getByText('Postmill AI')).toBeTruthy();
    expect(screen.getByText('Connected')).toBeTruthy();
    expect(screen.getByText('Disabled')).toBeTruthy();
    expect(screen.getByText('Setup incomplete')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reconnect' })).toBeTruthy();
    expect(screen.queryByText('instagram-standalone')).toBeNull();
  });

  it('uses a generic platform label instead of exposing an unknown identifier', () => {
    mocks.integrationResult.data = [
      makeIntegration({ identifier: 'unknown-technical-name' }),
    ];
    render(<ChannelsWidget />);

    expect(screen.getByText('Social channel')).toBeTruthy();
    expect(screen.queryByText('unknown-technical-name')).toBeNull();
  });

  it('keeps statuses and Manage visible to readers but hides mutation actions', () => {
    mocks.permissions.hasPermission.mockReturnValue(false);
    mocks.integrationResult.data = [makeIntegration({ refreshNeeded: true })];
    render(<ChannelsWidget />);

    expect(screen.getByText('Reconnect')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Reconnect' })).toBeNull();
    expect(screen.queryByRole('button', { name: '+ Add Channel' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Manage' }).getAttribute('href')).toBe(
      '/settings/channels'
    );
  });

  it('starts adding a channel and refreshes the integration list after completion', () => {
    render(<ChannelsWidget />);

    fireEvent.click(screen.getByRole('button', { name: '+ Add Channel' }));
    expect(mocks.addChannel).toHaveBeenCalledTimes(1);
    const update = mocks.addProvider.mock.calls[0][0] as () => void;
    update();
    expect(mocks.mutate).toHaveBeenCalledTimes(1);
  });

  it('reports a reconnect failure and allows another attempt', async () => {
    mocks.integrationResult.data = [makeIntegration({ refreshNeeded: true })];
    mocks.fetch.mockResolvedValue(response(false, { err: true }));
    render(<ChannelsWidget />);

    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    await waitFor(() =>
      expect(mocks.show).toHaveBeenCalledWith('Could not reconnect the channel', 'warning')
    );
    expect(screen.getByRole('button', { name: 'Reconnect' }).getAttribute('aria-busy')).toBeNull();
  });

  it('prevents duplicate reconnect requests while one is pending', async () => {
    mocks.integrationResult.data = [makeIntegration({ refreshNeeded: true })];
    let rejectRequest: (reason: Error) => void = () => undefined;
    mocks.fetch.mockReturnValue(
      new Promise((_, reject) => {
        rejectRequest = reject;
      })
    );
    render(<ChannelsWidget />);

    const button = screen.getByRole('button', { name: 'Reconnect' });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    rejectRequest(new Error('network'));
    await waitFor(() => expect(mocks.show).toHaveBeenCalled());
  });
});

describe('reconnectChannel', () => {
  beforeEach(() => vi.clearAllMocks());

  it('starts OAuth for the existing channel and navigates to the returned URL', async () => {
    const navigate = vi.fn();
    mocks.fetch.mockResolvedValue(response(true, { url: 'https://provider.example/oauth' }));

    await reconnectChannel(
      mocks.fetch,
      { id: 'channel 1', identifier: 'linkedin-page' },
      navigate
    );

    expect(mocks.fetch).toHaveBeenCalledWith(
      '/integrations/social/linkedin-page?refresh=channel%201'
    );
    expect(navigate).toHaveBeenCalledWith('https://provider.example/oauth');
  });

  it('reconnects a Mastodon-family channel without an external URL', async () => {
    const navigate = vi.fn();
    mocks.fetch.mockResolvedValue(
      response(true, { url: 'https://fosstodon.org/oauth/authorize' })
    );

    await reconnectChannel(
      mocks.fetch,
      { id: 'channel-1', identifier: 'mastodon' },
      navigate
    );

    expect(mocks.fetch).toHaveBeenCalledWith(
      '/integrations/social/mastodon?refresh=channel-1'
    );
    expect(navigate).toHaveBeenCalledWith('https://fosstodon.org/oauth/authorize');
  });

  it('forwards the channel credential config when reconnecting', async () => {
    const navigate = vi.fn();
    mocks.fetch.mockResolvedValue(response(true, { url: 'https://provider.example/oauth' }));

    await reconnectChannel(
      mocks.fetch,
      { id: 'channel-1', identifier: 'linkedin-page', providerConfigId: 'config-1' },
      navigate
    );

    expect(mocks.fetch).toHaveBeenCalledWith(
      '/integrations/social/linkedin-page?refresh=channel-1&config=config-1'
    );
    expect(navigate).toHaveBeenCalledWith('https://provider.example/oauth');
  });

  it.each([
    ['custom fields', { customFields: [{ key: 'password' }] }],
    ['the custom-fields flag', { isCustomFields: true }],
  ])(
    'opens channel settings instead of the provider state string for %s channels',
    async (_label, customFieldMetadata) => {
      const navigate = vi.fn();

      await reconnectChannel(
        mocks.fetch,
        { id: 'channel-1', identifier: 'bluesky', ...customFieldMetadata },
        navigate
      );

      expect(mocks.fetch).not.toHaveBeenCalled();
      expect(navigate).toHaveBeenCalledWith('/settings/channels');
      expect(navigate).not.toHaveBeenCalledWith(expect.stringMatching(/channel-1|state/));
    }
  );

  it.each([
    ['a non-OK response', response(false, { url: 'https://provider.example/oauth' })],
    ['a provider error', response(true, { err: true, url: 'https://provider.example/oauth' })],
    ['a missing URL', response(true, {})],
  ])('rejects for %s', async (_label, mockedResponse) => {
    mocks.fetch.mockResolvedValue(mockedResponse);
    await expect(
      reconnectChannel(mocks.fetch, { id: 'channel-1', identifier: 'x' }, vi.fn())
    ).rejects.toThrow('reconnect_failed');
  });
});
