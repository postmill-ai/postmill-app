import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

const mockFetch = vi.fn();
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));

const mockCloseAll = vi.fn();
const mockOpenModal = vi.fn();
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({
    closeAll: mockCloseAll,
    openModal: mockOpenModal,
    closeCurrent: vi.fn(),
  }),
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

vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({ isGeneral: false, extensionId: '' }),
}));

vi.mock('swr', () => ({
  default: () => ({ data: undefined }),
}));

// Replace the real web3 components (they pull in @neynar/react); the parent
// under test owns the credential staging and callback navigation.
vi.mock('@postmill-ai/frontend/components/launches/web3/web3.list', () => ({
  web3List: [
    {
      identifier: 'moltbook',
      component: ({ onComplete, nonce }: any) => (
        <button onClick={() => onComplete('MOLTBOOK_API_KEY', nonce)}>
          complete-moltbook
        </button>
      ),
    },
    {
      identifier: 'wrapcast',
      component: ({ onComplete, nonce }: any) => (
        <button onClick={() => onComplete('NEYNAR_SIGNER_PAYLOAD', nonce)}>
          complete-wrapcast
        </button>
      ),
    },
  ],
}));

import { AddProviderComponent, CustomVariables } from './add.provider.component';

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
      '/integrations/social/bluesky?state=state-token&code=state-token&refresh=channel+1'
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

describe('web3 connect staging', () => {
  const location = { href: '', origin: 'http://localhost' };
  const originalLocation = window.location;

  beforeEach(() => {
    vi.clearAllMocks();
    location.href = '';
    Object.defineProperty(window, 'location', {
      value: location,
      writable: true,
      configurable: true,
    });
  });

  afterEach(() => {
    Object.defineProperty(window, 'location', {
      value: originalLocation,
      writable: true,
      configurable: true,
    });
  });

  const completeWeb3 = async (
    identifier: 'moltbook' | 'wrapcast',
    secret: string
  ) => {
    mockFetch.mockImplementation(async (url: string) => {
      if (url.endsWith('/credentials')) {
        return { ok: true, json: () => Promise.resolve({ ok: true }) };
      }

      return { ok: true, json: () => Promise.resolve({ url: 'state-token' }) };
    });

    render(
      <AddProviderComponent
        social={[
          {
            identifier,
            name: identifier,
            isExternal: false,
            isWeb3: true,
            usesStagedConnectCode: true,
          },
        ]}
        article={[]}
        invite={false}
      />
    );

    fireEvent.click(screen.getByText(identifier));
    await waitFor(() => expect(mockOpenModal).toHaveBeenCalled());

    const modal = mockOpenModal.mock.calls[0][0];
    render(modal.children);
    fireEvent.click(screen.getByText(`complete-${identifier}`));

    await waitFor(() => expect(location.href).toContain(`/integrations/social/${identifier}`));

    return secret;
  };

  it.each([
    ['moltbook', 'MOLTBOOK_API_KEY'],
    ['wrapcast', 'NEYNAR_SIGNER_PAYLOAD'],
  ] as const)(
    '%s stages the connect code in a POST body and never puts it in a URL',
    async (identifier, secret) => {
      await completeWeb3(identifier, secret);

      expect(mockFetch).toHaveBeenCalledWith(
        `/integrations/social/${identifier}/credentials`,
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            state: 'state-token',
            credentials: { code: secret },
          }),
        })
      );

      expect(location.href).toBe(
        `/integrations/social/${identifier}?state=state-token&code=state-token`
      );
      expect(location.href).not.toContain(secret);

      for (const [url] of mockFetch.mock.calls) {
        expect(String(url)).not.toContain(secret);
      }
      expect(mockCloseAll).toHaveBeenCalled();
    }
  );

  it('does not navigate when the staged credential is rejected', async () => {
    mockFetch.mockImplementation(async (url: string) => {
      if (url.endsWith('/credentials')) {
        return { ok: false, json: () => Promise.resolve({}) };
      }
      return { ok: true, json: () => Promise.resolve({ url: 'state-token' }) };
    });

    render(
      <AddProviderComponent
        social={[
          {
            identifier: 'moltbook',
            name: 'moltbook',
            isExternal: false,
            isWeb3: true,
            usesStagedConnectCode: true,
          },
        ]}
        article={[]}
        invite={false}
      />
    );
    fireEvent.click(screen.getByText('moltbook'));
    await waitFor(() => expect(mockOpenModal).toHaveBeenCalled());

    render(mockOpenModal.mock.calls[0][0].children);
    fireEvent.click(screen.getByText('complete-moltbook'));

    await waitFor(() => expect(mockShow).toHaveBeenCalled());
    expect(location.href).toBe('');
    expect(mockCloseAll).not.toHaveBeenCalled();
  });
});
