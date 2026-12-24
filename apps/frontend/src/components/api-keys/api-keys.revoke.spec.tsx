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

const activeKey = {
  id: 'key-1',
  name: 'CI key',
  prefix: 'pm_live_abcd',
  lastUsedAt: null as string | null,
  expiresAt: null as string | null,
  revokedAt: null as string | null,
  createdAt: '2026-01-01T00:00:00.000Z',
};

const wrapper = ({ children }: { children: ReactNode }) => (
  <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
    {children}
  </SWRConfig>
);

const renderSection = async (
  deleteResponse: { ok: boolean; status?: number },
  keyAfterDelete = activeKey
) => {
  let deleteCalled = false;
  mockFetchFn.mockImplementation((url: string, init?: RequestInit) => {
    if (init?.method === 'DELETE') {
      deleteCalled = true;
      return Promise.resolve(deleteResponse);
    }
    return Promise.resolve({
      ok: true,
      json: async () => [deleteCalled ? keyAfterDelete : activeKey],
    });
  });

  render(<ApiKeysSection />, { wrapper });

  // Wait for the key list to load before acting on its row.
  await screen.findByText(activeKey.name);
  fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
};

beforeEach(() => {
  vi.clearAllMocks();
  mockDecisionOpen.mockResolvedValue(true);
  mockFetchFn.mockReset();
});

describe('ApiKeysSection revoke', () => {
  it.each([404, 500])(
    'shows the error toast and keeps the key when the DELETE answers %i',
    async (status) => {
      await renderSection({ ok: false, status });

      await waitFor(() =>
        expect(mockToasterShow).toHaveBeenCalledWith(
          'Failed to revoke API key',
          'warning'
        )
      );
      expect(mockToasterShow).not.toHaveBeenCalledWith(
        'API key revoked',
        'success'
      );
      // The key is still rendered as an active row.
      expect(screen.getByText(activeKey.name)).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Revoke' })).toBeTruthy();
    }
  );

  it('refetches after a 404 so a key revoked elsewhere shows as revoked', async () => {
    await renderSection(
      { ok: false, status: 404 },
      { ...activeKey, revokedAt: '2026-01-02T00:00:00.000Z' }
    );

    await waitFor(() =>
      expect(mockToasterShow).toHaveBeenCalledWith(
        'Failed to revoke API key',
        'warning'
      )
    );
    expect(await screen.findByText('Revoked')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Revoke' })).toBeNull();
  });

  it('shows the success toast only when the DELETE succeeds', async () => {
    await renderSection({ ok: true });

    await waitFor(() =>
      expect(mockToasterShow).toHaveBeenCalledWith('API key revoked', 'success')
    );
    expect(mockToasterShow).not.toHaveBeenCalledWith(
      'Failed to revoke API key',
      'warning'
    );
  });
});
