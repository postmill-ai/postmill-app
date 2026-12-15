import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';

const { fetchMock, storageSetMock, showMock } = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  storageSetMock: vi.fn(),
  showMock: vi.fn(),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));
vi.mock('@postmill-ai/frontend/lib/safe-storage', () => ({
  storageSet: storageSetMock,
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: showMock }),
}));

import { OAuthBlockField } from './oauth-block.field';

const location = {
  href: 'https://app.example.com/settings?tab=shortlinks',
  origin: 'https://app.example.com',
};
const originalLocation = window.location;

const renderField = () =>
  render(
    <OAuthBlockField
      {...({
        state: { extra: {} },
        setExtra: vi.fn(),
        meta: {
          authType: 'oauth2',
          isConfigured: true,
          oauthSessionKey: 'oauth_shortlink_provider',
          oauthTab: 'shortlinks',
        },
        identifier: 'bitly',
        basePath: '/settings/shortlinks',
      } as any)}
    />,
  );

describe('OAuthBlockField', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    location.href = 'https://app.example.com/settings?tab=shortlinks';
    Object.defineProperty(window, 'location', {
      value: location,
      writable: true,
      configurable: true,
    });
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ url: 'https://provider.example.com/oauth' }),
    });
  });

  afterEach(() => {
    Object.defineProperty(window, 'location', {
      value: originalLocation,
      writable: true,
      configurable: true,
    });
  });

  it('redirects after the return identifier is stored', async () => {
    storageSetMock.mockReturnValue(true);
    renderField();

    fireEvent.click(screen.getByRole('button', { name: 'Connect with Bitly' }));

    await waitFor(() => {
      expect(location.href).toBe('https://provider.example.com/oauth');
    });
    expect(storageSetMock).toHaveBeenCalledWith(
      'session',
      'oauth_shortlink_provider',
      'bitly',
    );
  });

  it('does not redirect when the return identifier cannot be stored', async () => {
    storageSetMock.mockReturnValue(false);
    renderField();

    fireEvent.click(screen.getByRole('button', { name: 'Connect with Bitly' }));

    await waitFor(() => {
      expect(showMock).toHaveBeenCalledWith(
        'Browser storage is unavailable. Enable site storage and try again.',
        'warning',
      );
    });
    expect(location.href).toBe('https://app.example.com/settings?tab=shortlinks');
    expect(
      (screen.getByRole('button', { name: 'Connect with Bitly' }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
  });

  it('restores the Connect action after a non-OK response and allows a retry', async () => {
    storageSetMock.mockReturnValue(true);
    fetchMock
      .mockResolvedValueOnce({ ok: false })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ url: 'https://provider.example.com/oauth' }),
      });
    renderField();

    fireEvent.click(screen.getByRole('button', { name: 'Connect with Bitly' }));

    await waitFor(() => {
      expect(showMock).toHaveBeenCalledWith('Failed to start OAuth flow', 'warning');
    });
    const retryButton = screen.getByRole('button', {
      name: 'Connect with Bitly',
    }) as HTMLButtonElement;
    expect(retryButton.disabled).toBe(false);
    expect(storageSetMock).not.toHaveBeenCalled();
    expect(location.href).toBe('https://app.example.com/settings?tab=shortlinks');

    fireEvent.click(retryButton);

    await waitFor(() => {
      expect(location.href).toBe('https://provider.example.com/oauth');
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('shows an error and restores Connect when the response has no URL', async () => {
    storageSetMock.mockReturnValue(true);
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) });
    renderField();

    fireEvent.click(screen.getByRole('button', { name: 'Connect with Bitly' }));

    await waitFor(() => {
      expect(showMock).toHaveBeenCalledWith('Failed to start OAuth flow', 'warning');
    });
    expect(location.href).toBe('https://app.example.com/settings?tab=shortlinks');
    expect(storageSetMock).not.toHaveBeenCalled();
    expect(
      (screen.getByRole('button', { name: 'Connect with Bitly' }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
  });
});
