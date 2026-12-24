import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { SWRConfig } from 'swr';
import type { ReactNode } from 'react';

const mockFetchFn = vi.fn();
const mockToasterShow = vi.fn();
const mockDecisionOpen = vi.fn();
const mockOpenModal = vi.fn();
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

// Keep the rest of new-modal real; only stub the hooks this suite calls. The
// rotation form opens through openModal, and this suite renders its children
// directly (no ModalManager is mounted).
vi.mock(
  '@postmill-ai/frontend/components/layout/new-modal',
  async (importOriginal) => ({
    ...((await importOriginal()) as any),
    useDecisionModal: () => ({ open: mockDecisionOpen }),
    useModals: () => ({
      openModal: mockOpenModal,
      closeAll: vi.fn(),
      closeById: vi.fn(),
    }),
  })
);

import { ApiKeysSection } from './api-keys.component';

interface MockResponse {
  ok: boolean;
  status?: number;
  json: () => Promise<unknown>;
}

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

const renderRotation = async (
  rotateResponse: MockResponse,
  keyAfterRotate = activeKey
) => {
  let posted = false;
  mockFetchFn.mockImplementation((url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      posted = true;
      return Promise.resolve(rotateResponse);
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      json: async () => [posted ? keyAfterRotate : activeKey],
    });
  });

  const view = render(<ApiKeysSection />, { wrapper });

  fireEvent.click(await screen.findByRole('button', { name: 'Rotate' }));

  expect(mockOpenModal).toHaveBeenCalledTimes(1);
  const params = mockOpenModal.mock.calls[0][0];
  const close = vi.fn();
  const modal = render(<>{params.children(close)}</>);

  fireEvent.change(within(modal.container).getByDisplayValue('CI key'), {
    target: { value: 'Renamed key' },
  });
  fireEvent.click(
    within(modal.container).getByRole('button', { name: 'Rotate' })
  );

  return { view, modal, close };
};

beforeEach(() => {
  vi.clearAllMocks();
  mockDecisionOpen.mockResolvedValue(true);
  mockFetchFn.mockReset();
});

describe('ApiKeysSection rotation failures', () => {
  it.each([
    [402, 'Upgrade to use the API', 'Upgrade to use the API'],
    [404, 'API key not found or already revoked', 'API key not found or already revoked'],
    [
      429,
      'ThrottlerException: Too Many Requests',
      'Too many requests. Please slow down and try again in a moment.',
    ],
  ])(
    'shows the failure for a %i and keeps the editor open with the entered name',
    async (status, serverMessage, shownMessage) => {
      const { modal, close } = await renderRotation({
        ok: false,
        status,
        json: async () => ({ statusCode: status, message: serverMessage }),
      });

      await waitFor(() =>
        expect(mockToasterShow).toHaveBeenCalledWith(shownMessage, 'warning')
      );
      expect(mockToasterShow).not.toHaveBeenCalledWith(
        'API key rotated!',
        'success'
      );
      expect(close).not.toHaveBeenCalled();
      expect(
        (within(modal.container).getByDisplayValue('Renamed key') as HTMLInputElement)
          .value
      ).toBe('Renamed key');
    }
  );

  it('refetches after a 404 so a key revoked elsewhere shows as revoked', async () => {
    const { view } = await renderRotation(
      {
        ok: false,
        status: 404,
        json: async () => ({
          statusCode: 404,
          message: 'API key not found or already revoked',
        }),
      },
      { ...activeKey, revokedAt: '2026-01-02T00:00:00.000Z' }
    );

    await waitFor(() =>
      expect(within(view.container).getByText('Revoked')).toBeTruthy()
    );
    expect(
      within(view.container).queryByRole('button', { name: 'Rotate' })
    ).toBeNull();
  });
});

describe('ApiKeysSection rotation success', () => {
  it('shows the key once and closes the editor when the POST succeeds', async () => {
    const { close } = await renderRotation({
      ok: true,
      status: 200,
      json: async () => ({
        plaintext: 'pm_live_secret_value',
        prefix: 'pm_live_abcd',
        name: 'Renamed key',
      }),
    });

    await waitFor(() =>
      expect(mockToasterShow).toHaveBeenCalledWith('API key rotated!', 'success')
    );
    expect(screen.getByText('pm_live_secret_value')).toBeTruthy();
    expect(close).toHaveBeenCalled();
    expect(mockToasterShow).not.toHaveBeenCalledWith(
      'Failed to rotate API key',
      'warning'
    );
  });
});
