import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

const mockFetch = vi.fn();
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));

const mockCloseAll = vi.fn();
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ closeAll: mockCloseAll }),
}));

const mockShow = vi.fn();
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mockShow }),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock('next/image', () => ({
  default: () => null,
}));

import { CustomVariables } from './add.provider.component';

const customFields = [
  { key: 'service', label: 'Service', validation: '/.+/', type: 'text' as const },
];

const submitCredentials = async (integrationId?: string) => {
  const gotoUrl = vi.fn();
  mockFetch.mockImplementation(async (url: string) => {
    if (url.endsWith('/credentials')) {
      return { ok: true, json: () => Promise.resolve({ ok: true }) };
    }

    return { ok: true, json: () => Promise.resolve({ url: 'state-token' }) };
  });

  render(
    <CustomVariables
      identifier="bluesky"
      variables={customFields}
      integrationId={integrationId}
      gotoUrl={gotoUrl}
    />
  );
  fireEvent.change(screen.getByRole('textbox'), {
    target: { value: 'https://bsky.social' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

  await waitFor(() => expect(gotoUrl).toHaveBeenCalled());
  return gotoUrl;
};

const expectCredentialsInBody = () => {
  expect(mockFetch).toHaveBeenLastCalledWith(
    '/integrations/social/bluesky/credentials',
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        state: 'state-token',
        credentials: { service: 'https://bsky.social' },
      }),
    })
  );
};

describe('CustomVariables', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('keeps credentials out of the callback URL and threads the integration ID through a reconnect', async () => {
    const gotoUrl = await submitCredentials('channel 1');

    expect(mockFetch).toHaveBeenCalledWith(
      '/integrations/social/bluesky?refresh=channel%201'
    );
    expectCredentialsInBody();
    expect(gotoUrl).toHaveBeenCalledWith(
      '/integrations/social/bluesky?state=state-token&code=state-token&refresh=channel%201'
    );
    expect(mockCloseAll).toHaveBeenCalled();
  });

  it('keeps the ordinary custom-credential connect URL unchanged', async () => {
    const gotoUrl = await submitCredentials();

    expect(mockFetch).toHaveBeenCalledWith('/integrations/social/bluesky');
    expectCredentialsInBody();
    expect(gotoUrl).toHaveBeenCalledWith(
      '/integrations/social/bluesky?state=state-token&code=state-token'
    );
    expect(mockCloseAll).toHaveBeenCalled();
  });

  it('does not navigate when the credential payload is rejected', async () => {
    const gotoUrl = vi.fn();
    mockFetch.mockImplementation(async (url: string) => {
      if (url.endsWith('/credentials')) {
        return { ok: false, json: () => Promise.resolve({}) };
      }

      return { ok: true, json: () => Promise.resolve({ url: 'state-token' }) };
    });

    render(
      <CustomVariables
        identifier="bluesky"
        variables={customFields}
        gotoUrl={gotoUrl}
      />
    );
    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: 'https://bsky.social' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

    await waitFor(() => expect(mockShow).toHaveBeenCalled());
    expect(gotoUrl).not.toHaveBeenCalled();
    expect(mockCloseAll).not.toHaveBeenCalled();
  });
});
