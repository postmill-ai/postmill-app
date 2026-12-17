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
  status?: number;
  json: () => Promise<unknown>;
}

const wrapper = ({ children }: { children: ReactNode }) => (
  <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
    {children}
  </SWRConfig>
);

const renderSection = async (createResponse: MockResponse, expiry?: string) => {
  mockFetchFn.mockImplementation((url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      return Promise.resolve(createResponse);
    }
    return Promise.resolve({ ok: true, status: 200, json: async () => [] });
  });

  const { container } = render(<ApiKeysSection />, { wrapper });

  // The section renders nothing until the key list has loaded.
  fireEvent.click(await screen.findByRole('button', { name: 'Create Key' }));
  fireEvent.change(screen.getByPlaceholderText('My API Key'), {
    target: { value: 'CI key' },
  });
  if (expiry) {
    fireEvent.change(
      container.querySelector('input[type="datetime-local"]') as HTMLInputElement,
      { target: { value: expiry } },
    );
  }
  fireEvent.click(screen.getByRole('button', { name: 'Create' }));
};

beforeEach(() => {
  vi.clearAllMocks();
  mockDecisionOpen.mockResolvedValue(true);
  mockFetchFn.mockReset();
});

describe('ApiKeysSection create', () => {
  it.each([
    [402, 'Upgrade to use the API', 'Upgrade to use the API'],
    [
      429,
      'ThrottlerException: Too Many Requests',
      'Too many requests. Please slow down and try again in a moment.',
    ],
  ])(
    'shows the server message and keeps the form when POST answers %i',
    async (status, message, shown) => {
      await renderSection({
        ok: false,
        status,
        json: async () => ({ statusCode: status, message }),
      });

      await waitFor(() =>
        expect(mockToasterShow).toHaveBeenCalledWith(shown, 'warning')
      );
      expect(mockToasterShow).not.toHaveBeenCalledWith(
        'API key created!',
        'success'
      );
      // The form and the entered name are still there.
      expect(screen.getByText('Create API Key')).toBeTruthy();
      expect(
        (screen.getByPlaceholderText('My API Key') as HTMLInputElement).value
      ).toBe('CI key');
    }
  );

  it('falls back to the generic failure message when the error body is unusable', async () => {
    await renderSection({
      ok: false,
      status: 500,
      json: async () => {
        throw new Error('not json');
      },
    });

    await waitFor(() =>
      expect(mockToasterShow).toHaveBeenCalledWith(
        'Failed to create API key',
        'warning'
      )
    );
    expect(screen.getByText('Create API Key')).toBeTruthy();
  });

  it('sends the selected local expiry as an ISO instant', async () => {
    await renderSection(
      {
        ok: true,
        status: 201,
        json: async () => ({
          plaintext: 'pm_live_secret_value',
          prefix: 'pm_live_abcd',
          name: 'CI key',
        }),
      },
      '2031-06-15T00:00'
    );

    await waitFor(() => {
      const postCall = mockFetchFn.mock.calls.find(
        ([url, init]) => url === '/user/api-keys' && init?.method === 'POST'
      );
      expect(postCall).toBeTruthy();
      expect(JSON.parse(postCall![1].body)).toEqual({
        name: 'CI key',
        expiresAt: new Date('2031-06-15T00:00').toISOString(),
      });
    });
  });

  it('shows the key once and closes the form when the POST succeeds', async () => {
    await renderSection({
      ok: true,
      status: 201,
      json: async () => ({
        plaintext: 'pm_live_secret_value',
        prefix: 'pm_live_abcd',
        name: 'CI key',
      }),
    });

    await waitFor(() =>
      expect(mockToasterShow).toHaveBeenCalledWith('API key created!', 'success')
    );
    expect(screen.getByText('pm_live_secret_value')).toBeTruthy();
    expect(screen.queryByText('Create API Key')).toBeNull();
    expect(mockToasterShow).not.toHaveBeenCalledWith(
      'Failed to create API key',
      'warning'
    );
  });
});
