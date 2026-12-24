import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import type { ReactNode } from 'react';

const mockFetchFn = vi.fn();
const mockToasterShow = vi.fn();
const mockDecisionOpen = vi.fn();
const mockT = vi.fn((_key: string, fallback?: string) => fallback ?? _key);

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetchFn,
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mockToasterShow }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => mockT,
}));

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useDecisionModal: () => ({ open: mockDecisionOpen }),
  useModals: () => ({ openModal: vi.fn(), closeAll: vi.fn() }),
}));

import { ApiKeysSection } from './api-keys.component';

interface MockResponse {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}

const apiKey = {
  id: 'key-1',
  name: 'CI key',
  prefix: 'pm_live_abcd',
  lastUsedAt: null as null,
  expiresAt: null as null,
  revokedAt: null as null,
  createdAt: '2026-12-01T00:00:00.000Z',
};

const wrapper = ({ children }: { children: ReactNode }) => (
  <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
    {children}
  </SWRConfig>
);

const deferredResponse = () => {
  let resolve!: (response: MockResponse) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<MockResponse>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const mockList = (response: MockResponse) => {
  mockFetchFn.mockImplementation((url: string) => {
    if (url === '/user/api-keys') {
      return Promise.resolve(response);
    }
    return Promise.resolve({ ok: true, status: 200, json: async () => [] });
  });
};

beforeEach(() => {
  vi.clearAllMocks();
  mockDecisionOpen.mockResolvedValue(true);
  mockFetchFn.mockReset();
});

describe('ApiKeysSection list load', () => {
  it.each([429, 500])(
    'shows a recoverable error instead of the empty state when GET answers %i',
    async (status) => {
      mockList({
        ok: false,
        status,
        json: async () => ({ statusCode: status, message: 'Request failed' }),
      });

      render(<ApiKeysSection />, { wrapper });

      expect(await screen.findByText('Failed to load API keys')).toBeTruthy();
      expect(screen.getByRole('alert')).toBeTruthy();
      expect(
        screen.getByRole('button', { name: 'Try again' })
      ).toBeTruthy();
      expect(
        screen.queryByText('No API keys yet. Create one to get started.')
      ).toBeNull();
    }
  );

  it('shows the error state when the list request rejects at the network level', async () => {
    mockFetchFn.mockImplementation((url: string) => {
      if (url === '/user/api-keys') {
        return Promise.reject(new TypeError('Failed to fetch'));
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => [] });
    });

    render(<ApiKeysSection />, { wrapper });

    expect(await screen.findByText('Failed to load API keys')).toBeTruthy();
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Try again' })
    ).toBeTruthy();
    expect(
      screen.queryByText('No API keys yet. Create one to get started.')
    ).toBeNull();
  });

  it('retries the list and renders the keys after a transient failure', async () => {
    let listCalls = 0;
    mockFetchFn.mockImplementation((url: string) => {
      if (url === '/user/api-keys') {
        listCalls += 1;
        if (listCalls === 1) {
          return Promise.resolve({
            ok: false,
            status: 429,
            json: async () => ({ statusCode: 429, message: 'Too many requests' }),
          });
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => [apiKey],
        });
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => [] });
    });

    render(<ApiKeysSection />, { wrapper });

    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));

    expect(await screen.findByText('CI key')).toBeTruthy();
    await waitFor(() =>
      expect(screen.queryByText('Failed to load API keys')).toBeNull()
    );
    expect(listCalls).toBe(2);
    expect(
      screen.queryByText('No API keys yet. Create one to get started.')
    ).toBeNull();
  });

  it('clears the alert and renders the empty state when a retry succeeds with no keys', async () => {
    let listCalls = 0;
    mockFetchFn.mockImplementation((url: string) => {
      if (url === '/user/api-keys') {
        listCalls += 1;
        if (listCalls === 1) {
          return Promise.resolve({
            ok: false,
            status: 500,
            json: async () => ({ statusCode: 500, message: 'Request failed' }),
          });
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => [],
        });
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => [] });
    });

    render(<ApiKeysSection />, { wrapper });

    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));

    expect(
      await screen.findByText('No API keys yet. Create one to get started.')
    ).toBeTruthy();
    await waitFor(() =>
      expect(screen.queryByText('Failed to load API keys')).toBeNull()
    );
    expect(listCalls).toBe(2);
  });

  it('keeps the error card and re-enables Try again when a retry fails, then recovers on the next one', async () => {
    let listCalls = 0;
    mockFetchFn.mockImplementation((url: string) => {
      if (url === '/user/api-keys') {
        listCalls += 1;
        if (listCalls < 3) {
          return Promise.resolve({
            ok: false,
            status: 500,
            json: async () => ({ statusCode: 500, message: 'Request failed' }),
          });
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => [apiKey],
        });
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => [] });
    });

    render(<ApiKeysSection />, { wrapper });

    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(listCalls).toBe(2));
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Try again' }).hasAttribute('disabled')
      ).toBe(false)
    );

    expect(screen.getByRole('alert')).toBeTruthy();
    expect(
      screen.queryByText('No API keys yet. Create one to get started.')
    ).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

    expect(await screen.findByText('CI key')).toBeTruthy();
    await waitFor(() =>
      expect(screen.queryByText('Failed to load API keys')).toBeNull()
    );
    expect(listCalls).toBe(3);
  });

  it('keeps the error card and Create action mounted while the retry request is pending', async () => {
    const pendingList = deferredResponse();
    let listCalls = 0;
    mockFetchFn.mockImplementation((url: string) => {
      if (url === '/user/api-keys') {
        listCalls += 1;
        if (listCalls === 1) {
          return Promise.resolve({
            ok: false,
            status: 500,
            json: async () => ({ statusCode: 500, message: 'Request failed' }),
          });
        }
        return pendingList.promise;
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => [] });
    });

    render(<ApiKeysSection />, { wrapper });

    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(listCalls).toBe(2));

    expect(screen.getByRole('alert')).toBeTruthy();
    expect(screen.getByText('Failed to load API keys')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Create Key' })).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Try again' }).getAttribute('aria-busy')
    ).toBe('true');
    expect(
      screen.getByRole('button', { name: 'Try again' }).hasAttribute('disabled')
    ).toBe(true);

    pendingList.resolve({
      ok: true,
      status: 200,
      json: async () => [apiKey],
    });

    expect(await screen.findByText('CI key')).toBeTruthy();
    expect(screen.queryByText('Failed to load API keys')).toBeNull();
  });

  it('shows retry progress when a cached key list revalidation is in flight', async () => {
    const pendingRetry = deferredResponse();
    let listCalls = 0;
    mockFetchFn.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/user/api-keys') {
        if (init?.method === 'DELETE') {
          return Promise.resolve({ ok: true, status: 200, json: async () => ({}) });
        }
        listCalls += 1;
        if (listCalls === 1) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => [apiKey],
          });
        }
        if (listCalls === 2) {
          return Promise.resolve({
            ok: false,
            status: 500,
            json: async () => ({ statusCode: 500, message: 'Request failed' }),
          });
        }
        return pendingRetry.promise;
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => [] });
    });

    render(<ApiKeysSection />, { wrapper });

    expect(await screen.findByText('CI key')).toBeTruthy();

    // A failed revalidation keeps the cached keys and shows the alert.
    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    expect(await screen.findByText('Failed to load API keys')).toBeTruthy();
    expect(screen.getByText('CI key')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(listCalls).toBe(3));

    expect(
      screen.getByRole('button', { name: 'Try again' }).getAttribute('aria-busy')
    ).toBe('true');
    expect(
      screen.getByRole('button', { name: 'Try again' }).hasAttribute('disabled')
    ).toBe(true);

    pendingRetry.resolve({
      ok: true,
      status: 200,
      json: async () => [apiKey],
    });

    await waitFor(() =>
      expect(screen.queryByText('Failed to load API keys')).toBeNull()
    );
  });

  it('keeps cached keys visible when a cached-list retry fails again, then recovers on the next retry', async () => {
    let listCalls = 0;
    mockFetchFn.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/user/api-keys') {
        if (init?.method === 'DELETE') {
          return Promise.resolve({ ok: true, status: 200, json: async () => ({}) });
        }
        listCalls += 1;
        if (listCalls === 1 || listCalls === 4) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => [apiKey],
          });
        }
        if (listCalls === 2) {
          return Promise.resolve({
            ok: false,
            status: 500,
            json: async () => ({ statusCode: 500, message: 'Request failed' }),
          });
        }
        return Promise.resolve({
          ok: false,
          status: 429,
          json: async () => ({ statusCode: 429, message: 'Too many requests' }),
        });
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => [] });
    });

    render(<ApiKeysSection />, { wrapper });

    expect(await screen.findByText('CI key')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    expect(await screen.findByText('Failed to load API keys')).toBeTruthy();
    expect(screen.getByText('CI key')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(listCalls).toBe(3));
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Try again' }).hasAttribute('disabled')
      ).toBe(false)
    );

    expect(screen.getByRole('alert')).toBeTruthy();
    expect(screen.getByText('CI key')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() =>
      expect(screen.queryByText('Failed to load API keys')).toBeNull()
    );
    expect(screen.getByText('CI key')).toBeTruthy();
    expect(listCalls).toBe(4);
  });

  it('keeps the created-key plaintext modal mounted while the post-create list revalidation is pending', async () => {
    const pendingList = deferredResponse();
    let listCalls = 0;
    mockFetchFn.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/user/api-keys') {
        if (init?.method === 'POST') {
          return Promise.resolve({
            ok: true,
            status: 201,
            json: async () => ({
              plaintext: 'pm_live_new_secret',
              prefix: 'pm_live_new',
              name: 'Leaked key',
            }),
          });
        }
        listCalls += 1;
        if (listCalls === 1) {
          return Promise.resolve({
            ok: false,
            status: 500,
            json: async () => ({ statusCode: 500, message: 'Request failed' }),
          });
        }
        return pendingList.promise;
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => [] });
    });

    render(<ApiKeysSection />, { wrapper });

    fireEvent.click(await screen.findByRole('button', { name: 'Create Key' }));
    fireEvent.change(screen.getByPlaceholderText('My API Key'), {
      target: { value: 'Leaked key' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    expect(await screen.findByText('API Key Created')).toBeTruthy();
    expect(screen.getByText('pm_live_new_secret')).toBeTruthy();
    await waitFor(() => expect(listCalls).toBe(2));

    expect(screen.getByText('API Key Created')).toBeTruthy();
    expect(screen.getByText('pm_live_new_secret')).toBeTruthy();

    pendingList.resolve({
      ok: true,
      status: 200,
      json: async () => [],
    });
  });

  it('does not automatically retry a permanent 403 list failure', async () => {
    let listCalls = 0;
    mockFetchFn.mockImplementation((url: string) => {
      if (url === '/user/api-keys') {
        listCalls += 1;
        return Promise.resolve({
          ok: false,
          status: 403,
          json: async () => ({ statusCode: 403, error: 'Forbidden', message: 'Forbidden' }),
        });
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => [] });
    });

    const retryWrapper = ({ children }: { children: ReactNode }) => (
      <SWRConfig
        value={{
          provider: () => new Map(),
          dedupingInterval: 0,
          errorRetryCount: 3,
          errorRetryInterval: 1,
        }}
      >
        {children}
      </SWRConfig>
    );

    render(<ApiKeysSection />, { wrapper: retryWrapper });

    expect(await screen.findByText('Failed to load API keys')).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(listCalls).toBe(1);
    expect(
      screen.getByRole('button', { name: 'Try again' })
    ).toBeTruthy();
    expect(
      screen.queryByText('No API keys yet. Create one to get started.')
    ).toBeNull();
  });

  it('renders the key list when loading succeeds', async () => {
    mockList({
      ok: true,
      status: 200,
      json: async () => [apiKey],
    });

    render(<ApiKeysSection />, { wrapper });

    expect(await screen.findByText('CI key')).toBeTruthy();
    expect(screen.queryByText('Failed to load API keys')).toBeNull();
  });

  it('renders the empty state only for a successful empty list', async () => {
    mockList({
      ok: true,
      status: 200,
      json: async () => [],
    });

    render(<ApiKeysSection />, { wrapper });

    expect(
      await screen.findByText('No API keys yet. Create one to get started.')
    ).toBeTruthy();
    expect(screen.queryByText('Failed to load API keys')).toBeNull();
  });
});
