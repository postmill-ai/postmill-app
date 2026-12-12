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
  lastUsedAt: null,
  expiresAt: null,
  revokedAt: null,
  createdAt: '2026-12-01T00:00:00.000Z',
};

const wrapper = ({ children }: { children: ReactNode }) => (
  <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
    {children}
  </SWRConfig>
);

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
