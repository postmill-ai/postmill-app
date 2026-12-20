import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

vi.mock('@postmill-ai/react/form/button', () => ({
  Button: ({ children, loading, secondary, ...props }: any) => (
    <button {...props} disabled={loading || props.disabled}>{children}</button>
  ),
}));

const mockFetch = vi.fn();
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));

const mockShow = vi.fn();
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mockShow }),
}));

const mockOpenModal = vi.fn();
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: mockOpenModal }),
}));

vi.mock('@postmill-ai/frontend/components/launches/add.provider.component', () => ({
  CustomVariables: () => <div>Custom credentials</div>,
}));

import { ReconnectButton } from './reconnect-button';

const mockAssign = vi.fn();

describe('ReconnectButton', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('location', { assign: mockAssign });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('starts the existing OAuth reconnect flow', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ url: 'https://provider.example/oauth' }),
    });
    render(<ReconnectButton integrationId="channel 1" identifier="facebook" />);

    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));

    await waitFor(() => expect(mockAssign).toHaveBeenCalledWith('https://provider.example/oauth'));
    expect(mockFetch).toHaveBeenCalledWith('/integrations/social/facebook?refresh=channel%201');
  });

  it('includes the channel credential config in the reconnect URL', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ url: 'https://provider.example/oauth' }),
    });
    render(
      <ReconnectButton integrationId="channel-1" identifier="facebook" providerConfigId="config-1" />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));

    await waitFor(() => expect(mockAssign).toHaveBeenCalledWith('https://provider.example/oauth'));
    expect(mockFetch).toHaveBeenCalledWith(
      '/integrations/social/facebook?refresh=channel-1&config=config-1'
    );
  });

  it('reconnects a Mastodon-family channel without supplying an external URL', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ url: 'https://fosstodon.org/oauth/authorize' }),
    });
    render(<ReconnectButton integrationId="channel-1" identifier="mastodon" />);

    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));

    await waitFor(() =>
      expect(mockAssign).toHaveBeenCalledWith('https://fosstodon.org/oauth/authorize')
    );
    expect(mockFetch).toHaveBeenCalledWith(
      '/integrations/social/mastodon?refresh=channel-1'
    );
  });

  it('shows a warning instead of redirecting when reconnect cannot start', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ err: true }),
    });
    render(<ReconnectButton integrationId="i1" identifier="facebook" />);

    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));

    await waitFor(() => expect(mockShow).toHaveBeenCalledWith(
      'Could not start reconnecting this channel. Try again.',
      'warning'
    ));
    expect(mockAssign).not.toHaveBeenCalled();
    expect((screen.getByRole('button', { name: 'Reconnect' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('opens the existing custom-credential flow without requesting an OAuth URL', () => {
    const customFields = [{ key: 'service', label: 'Service', validation: '/.*/', type: 'text' as const }];
    render(<ReconnectButton integrationId="i1" identifier="bluesky" customFields={customFields} />);

    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));

    expect(mockOpenModal).toHaveBeenCalledWith(expect.objectContaining({ title: 'Reconnect' }));
    expect(mockOpenModal.mock.calls[0][0].children.props).toEqual(
      expect.objectContaining({ integrationId: 'i1' })
    );
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockAssign).not.toHaveBeenCalled();
  });

  it('hands the channel credential config to the custom-credential flow', () => {
    const customFields = [{ key: 'service', label: 'Service', validation: '/.*/', type: 'text' as const }];
    render(
      <ReconnectButton
        integrationId="i1"
        identifier="bluesky"
        providerConfigId="config-1"
        customFields={customFields}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));

    expect(mockOpenModal.mock.calls[0][0].children.props).toEqual(
      expect.objectContaining({
        identifier: 'bluesky',
        config: 'config-1',
      })
    );
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockAssign).not.toHaveBeenCalled();
  });
});
