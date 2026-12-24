import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AddProviderComponent, CustomVariables } from './add.provider.component';

const mock = vi.hoisted(() => ({
  fetch: vi.fn(),
  toasterShow: vi.fn(),
  openModal: vi.fn(),
  closeAll: vi.fn(),
  closeCurrent: vi.fn(),
  push: vi.fn(),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mock.fetch,
}));
vi.mock('swr', () => ({
  default: () => ({ data: [] as never[] }),
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({
    openModal: mock.openModal,
    closeAll: mock.closeAll,
    closeCurrent: mock.closeCurrent,
  }),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mock.toasterShow }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback?: string) => fallback || _key,
}));
vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({ isGeneral: true, extensionId: 'test-extension' }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mock.push }),
}));
vi.mock('next/image', () => ({
  default: ({ src, alt, className }: any) => (
    // eslint-disable-next-line @next/next/no-img-element -- test mock
    <img src={typeof src === 'string' ? src : ''} alt={alt} className={className} />
  ),
}));
vi.mock('@postmill-ai/frontend/components/launches/web3/web3.list', () => ({
  web3List: [],
}));

const originalLocation = window.location;

beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(window, 'location', {
    value: {
      href: 'https://app.postmill.test/posts',
      origin: 'https://app.postmill.test',
      search: '',
      pathname: '/posts',
    },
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
  vi.restoreAllMocks();
});

const customVariable = {
  key: 'handle',
  label: 'Handle',
  validation: '/^.+$/',
  type: 'text' as const,
};

const renderCustomVariables = (gotoUrl = vi.fn()) => {
  render(
    <CustomVariables
      identifier="bluesky"
      variables={[customVariable]}
      gotoUrl={gotoUrl}
    />
  );
  return gotoUrl;
};

const submitCustomVariables = async () => {
  const input = document.querySelector('input') as HTMLInputElement;
  fireEvent.change(input, { target: { value: 'me.bsky.social' } });
  fireEvent.click(screen.getByText('Connect'));
  await waitFor(() => expect(mock.fetch).toHaveBeenCalled());
};

describe('CustomVariables channel initialization failures', () => {
  it.each([
    ['an err envelope', { ok: true, status: 200, body: { err: true } }],
    ['a missing url', { ok: true, status: 200, body: {} }],
    ['an HTTP error', { ok: false, status: 400, body: { message: 'Bad Request' } }],
  ])('stays on the form and reports %s', async (_label, response) => {
    mock.fetch.mockResolvedValue({
      ok: response.ok,
      status: response.status,
      json: async () => response.body,
    });
    const gotoUrl = renderCustomVariables();

    await submitCustomVariables();

    await waitFor(() =>
      expect(mock.toasterShow).toHaveBeenCalledWith(
        'Failed to connect to provider',
        'warning'
      )
    );
    expect(gotoUrl).not.toHaveBeenCalled();
    expect(mock.closeAll).not.toHaveBeenCalled();
  });

  it('reports a network failure without navigating', async () => {
    mock.fetch.mockRejectedValue(new Error('socket hangup'));
    const gotoUrl = renderCustomVariables();

    await submitCustomVariables();

    await waitFor(() =>
      expect(mock.toasterShow).toHaveBeenCalledWith(
        'Failed to connect to provider',
        'warning'
      )
    );
    expect(gotoUrl).not.toHaveBeenCalled();
    expect(mock.closeAll).not.toHaveBeenCalled();
  });

  it('navigates to the callback only with a valid initialization url', async () => {
    mock.fetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ url: 'https://bsky.social/oauth/authorize?state=abc' }),
    });
    const gotoUrl = renderCustomVariables();

    await submitCustomVariables();

    await waitFor(() => expect(gotoUrl).toHaveBeenCalled());
    expect(gotoUrl).toHaveBeenCalledWith(
      expect.stringContaining(
        '/integrations/social/bluesky?state=https://bsky.social/oauth/authorize?state=abc&code='
      )
    );
    expect(mock.closeAll).toHaveBeenCalled();
    expect(mock.toasterShow).not.toHaveBeenCalled();
  });
});

const chromeProvider = {
  identifier: 'tiktok',
  name: 'TikTok',
  isExternal: false,
  isWeb3: false,
  isChromeExtension: true,
};

const confirmExtensionWarning = async () => {
  render(
    <AddProviderComponent social={[chromeProvider]} article={[]} invite={false} />
  );
  fireEvent.click(screen.getByRole('button', { name: 'TikTok' }));
  await waitFor(() => expect(mock.openModal).toHaveBeenCalled());
  // ChromeExtensionWarning: the modal renders onConfirm/onCancel props.
  (mock.openModal.mock.calls[0][0] as any).children.props.onConfirm();
  await waitFor(() => expect(mock.fetch).toHaveBeenCalled());
};

describe('browser-extension channel initialization failures', () => {
  beforeEach(() => {
    (globalThis as any).chrome = {
      runtime: {
        lastError: undefined,
        sendMessage: (_id: string, msg: any, callback: (r: any) => void) =>
          callback(
            msg?.type === 'PING'
              ? { status: 'ok' }
              : { success: true, cookies: [{ name: 'session', value: 'x' }] }
          ),
      },
    };
  });

  afterEach(() => {
    delete (globalThis as any).chrome;
  });

  it.each([
    ['an err envelope', { ok: true, status: 200, body: { err: true } }],
    ['a missing url', { ok: true, status: 200, body: {} }],
    ['an HTTP error', { ok: false, status: 502, body: { message: 'Bad Gateway' } }],
  ])('does not navigate or close on %s', async (_label, response) => {
    mock.fetch.mockResolvedValue({
      ok: response.ok,
      status: response.status,
      json: async () => response.body,
    });

    await confirmExtensionWarning();

    await waitFor(() =>
      expect(mock.toasterShow).toHaveBeenCalledWith(
        'Failed to connect to provider',
        'warning'
      )
    );
    expect(mock.closeAll).not.toHaveBeenCalled();
    expect(window.location.href).toBe('https://app.postmill.test/posts');
  });

  it('navigates to the callback only with a valid initialization url', async () => {
    mock.fetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ url: 'https://www.tiktok.com/auth?state=abc' }),
    });

    await confirmExtensionWarning();

    await waitFor(() =>
      expect(window.location.href).toContain(
        '/integrations/social/tiktok?state=https://www.tiktok.com/auth?state=abc&code='
      )
    );
    expect(mock.closeAll).toHaveBeenCalled();
    expect(mock.toasterShow).not.toHaveBeenCalled();
  });
});
