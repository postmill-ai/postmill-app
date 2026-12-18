import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { SWRConfig } from 'swr';
import type { ReactNode } from 'react';
import dayjs from 'dayjs';

const mockFetchFn = vi.fn();
const mockToasterShow = vi.fn();
const mockDecisionOpen = vi.fn();
const mockOpenModal = vi.fn();
const mockT = vi.fn(
  (_key: string, fallback?: string, opts?: Record<string, any>) => {
    if (!fallback) return _key;
    if (opts?.date) return fallback.replace('{{date}}', String(opts.date));
    if (opts?.name) return fallback.replace('{{name}}', String(opts.name));
    return fallback;
  }
);

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetchFn,
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mockToasterShow }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => mockT,
}));

// Keep the rest of new-modal real; only stub the hooks the suite calls. The
// rotation form opens through openModal, and this suite renders its children
// directly (no ModalManager is mounted).
vi.mock('@postmill-ai/frontend/components/layout/new-modal', async (importOriginal) => ({
  ...((await importOriginal()) as any),
  useDecisionModal: () => ({ open: mockDecisionOpen }),
  useModals: () => ({
    openModal: mockOpenModal,
    closeAll: vi.fn(),
    closeById: vi.fn(),
  }),
}));

import { ApiKeysSection } from './api-keys.component';

const expiringKey = {
  id: 'key-1',
  name: 'CI key',
  prefix: 'pm_live_abcd',
  lastUsedAt: null,
  expiresAt: '2030-01-01T00:00:00.000Z',
  revokedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z',
};

const permanentKey = {
  ...expiringKey,
  id: 'key-2',
  name: 'Permanent key',
  expiresAt: null,
};

const expiredKey = {
  ...expiringKey,
  id: 'key-3',
  name: 'Expired key',
  expiresAt: '2020-01-01T00:00:00.000Z',
};

const wrapper = ({ children }: { children: ReactNode }) => (
  <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
    {children}
  </SWRConfig>
);

const renderRotationModal = async (key: typeof expiringKey) => {
  mockFetchFn.mockImplementation((url: string) => {
    if (url === '/user/api-keys') {
      return Promise.resolve({ ok: true, json: async () => [key] });
    }
    return Promise.resolve({
      ok: true,
      json: async () => ({
        plaintext: 'pm_live_replacement',
        prefix: 'pm_live_zzzz',
        name: key.name,
      }),
    });
  });

  const view = render(<ApiKeysSection />, { wrapper });
  fireEvent.click(await screen.findByRole('button', { name: 'Rotate' }));

  expect(mockOpenModal).toHaveBeenCalledTimes(1);
  const params = mockOpenModal.mock.calls[0][0];
  const close = vi.fn();
  const modal = render(<>{params.children(close)}</>);
  return { view, modal, close };
};

beforeEach(() => {
  vi.clearAllMocks();
  mockDecisionOpen.mockResolvedValue(true);
  mockFetchFn.mockReset();
});

describe('ApiKeysSection rotation', () => {
  it('warns that rotating revokes the current key', async () => {
    const { modal } = await renderRotationModal(expiringKey);

    expect(
      within(modal.container).getByText(
        'This will revoke the current key and create a new one with the same name.'
      )
    ).toBeTruthy();
  });

  it('prefills and submits the existing expiry so the replacement stays time-bounded', async () => {
    const { modal, close } = await renderRotationModal(expiringKey);
    const expectedExpiry = dayjs(expiringKey.expiresAt).format('YYYY-MM-DDTHH:mm');

    expect(within(modal.container).getByDisplayValue('CI key')).toBeTruthy();
    expect(
      within(modal.container).getByDisplayValue(expectedExpiry)
    ).toBeTruthy();
    expect(
      within(modal.container).getByText(/will expire on/)
    ).toBeTruthy();

    fireEvent.click(
      within(modal.container).getByRole('button', { name: 'Rotate' })
    );

    await waitFor(() => expect(close).toHaveBeenCalled());
    const rotateCall = mockFetchFn.mock.calls.find(([url]) =>
      String(url).endsWith('/rotate')
    );
    expect(rotateCall).toBeTruthy();
    expect(JSON.parse(rotateCall![1].body)).toEqual({
      name: 'CI key',
      expiresAt: expiringKey.expiresAt,
    });
    expect(mockToasterShow).toHaveBeenCalledWith('API key rotated!', 'success');
  });

  it('sends a deliberately changed expiry as an ISO instant', async () => {
    const { modal, close } = await renderRotationModal(expiringKey);
    const expiryInput = within(modal.container).getByDisplayValue(
      dayjs(expiringKey.expiresAt).format('YYYY-MM-DDTHH:mm')
    );

    fireEvent.change(expiryInput, { target: { value: '2031-06-15T00:00' } });
    fireEvent.click(
      within(modal.container).getByRole('button', { name: 'Rotate' })
    );

    await waitFor(() => expect(close).toHaveBeenCalled());
    const rotateCall = mockFetchFn.mock.calls.find(([url]) =>
      String(url).endsWith('/rotate')
    );
    expect(JSON.parse(rotateCall![1].body)).toEqual({
      name: 'CI key',
      expiresAt: dayjs('2031-06-15T00:00').toISOString(),
    });
  });

  it('keeps a permanent key permanent and omits expiresAt', async () => {
    const { modal, close } = await renderRotationModal(permanentKey);

    expect(
      within(modal.container).getByDisplayValue('Permanent key')
    ).toBeTruthy();
    expect(
      within(modal.container).getByDisplayValue('', {
        selector: 'input[type="datetime-local"]',
      })
    ).toBeTruthy();
    expect(
      within(modal.container).getByText('The replacement key will not expire.')
    ).toBeTruthy();

    fireEvent.click(
      within(modal.container).getByRole('button', { name: 'Rotate' })
    );

    await waitFor(() => expect(close).toHaveBeenCalled());
    const rotateCall = mockFetchFn.mock.calls.find(([url]) =>
      String(url).endsWith('/rotate')
    );
    expect(JSON.parse(rotateCall![1].body)).toEqual({ name: 'Permanent key' });
  });

  it('refuses to submit an expiring key after its expiry is cleared', async () => {
    const { modal, close } = await renderRotationModal(expiringKey);
    const expiryInput = within(modal.container).getByDisplayValue(
      dayjs(expiringKey.expiresAt).format('YYYY-MM-DDTHH:mm')
    );

    fireEvent.change(expiryInput, { target: { value: '' } });
    fireEvent.click(
      within(modal.container).getByRole('button', { name: 'Rotate' })
    );

    expect(
      within(modal.container).getByText(
        'Choose an expiry date for the replacement key.'
      )
    ).toBeTruthy();
    expect(
      mockFetchFn.mock.calls.some(([url]) => String(url).endsWith('/rotate'))
    ).toBe(false);
    expect(close).not.toHaveBeenCalled();
  });

  it('opens an expired key with an empty expiry field and does not submit it', async () => {
    const { modal, close } = await renderRotationModal(expiredKey);

    expect(
      within(modal.container).getByDisplayValue('', {
        selector: 'input[type="datetime-local"]',
      })
    ).toBeTruthy();
    expect(
      within(modal.container).getByText(
        'Choose an expiry date for the replacement key.'
      )
    ).toBeTruthy();

    fireEvent.click(
      within(modal.container).getByRole('button', { name: 'Rotate' })
    );

    expect(
      mockFetchFn.mock.calls.some(([url]) => String(url).endsWith('/rotate'))
    ).toBe(false);
    expect(close).not.toHaveBeenCalled();
  });
});
