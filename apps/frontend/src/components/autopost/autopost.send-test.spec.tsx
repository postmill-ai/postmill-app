import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import type { ReactNode } from 'react';

// KAN-2183 — POST /autopost/send is handled by the shared fetch, which returns
// non-2xx responses instead of throwing. Validate RSS parsed every response as
// the success envelope, so a refusal was reported as an invalid feed (or
// vanished when json() threw) and network failures were swallowed silently.

const mocks = vi.hoisted(() => ({
  fetchFn: vi.fn(),
  toasterShow: vi.fn(),
  openModal: vi.fn(),
  closeAll: vi.fn(),
  t: vi.fn((_key: string, fallback?: string) => fallback ?? _key),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetchFn,
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mocks.toasterShow }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => mocks.t,
}));

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({
    openModal: mocks.openModal,
    closeAll: mocks.closeAll,
    closeById: vi.fn(),
  }),
}));

import { Autopost } from '@postmill-ai/frontend/components/autopost/autopost';

const rule = {
  id: 'rule-1',
  title: 'Company blog',
  url: 'https://example.test/feed.xml',
  lastUrl: 'https://example.test/feed.xml?p=1',
  syncLast: false,
  active: true,
  generateContent: true,
  addPicture: false,
  onSlot: false,
  integrations: '[]',
};

const response = (status: number, body: unknown) =>
  ({
    ok: status < 400,
    status,
    json: async () => body,
  }) as unknown as Response;

const wrapper = ({ children }: { children: ReactNode }) => (
  <SWRConfig
    value={{ provider: () => new Map(), dedupingInterval: 0, errorRetryCount: 0 }}
  >
    {children}
  </SWRConfig>
);

const mockBackend = (sendResponse: () => Promise<Response>) => {
  mocks.fetchFn.mockImplementation((url: string, options?: RequestInit) => {
    if (url === '/autopost' && !options?.method) {
      return Promise.resolve(response(200, [rule]));
    }
    if (url === '/integrations/list') {
      return Promise.resolve(response(200, { integrations: [] }));
    }
    if (url.startsWith('/autopost/send?')) {
      return sendResponse();
    }
    return Promise.resolve(response(200, {}));
  });
};

const openEditForm = async () => {
  render(<Autopost />, { wrapper });
  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
  await waitFor(() => expect(mocks.openModal).toHaveBeenCalled());
  const { children } = mocks.openModal.mock.calls[0][0];
  render(<>{children}</>, { wrapper });
};

const validateRss = () =>
  fireEvent.click(screen.getByRole('button', { name: 'Validate RSS' }));

beforeEach(() => {
  vi.clearAllMocks();
});

describe('Autopost Validate RSS — HTTP and network failures are surfaced', () => {
  it('shows the server refusal on a non-2xx response', async () => {
    mockBackend(() =>
      Promise.resolve(
        response(403, {
          statusCode: 403,
          error: 'Forbidden',
          message: 'Forbidden resource',
        })
      )
    );

    await openEditForm();
    validateRss();

    await waitFor(() =>
      expect(mocks.toasterShow).toHaveBeenCalledWith('Forbidden resource', 'warning')
    );
    expect(mocks.toasterShow).not.toHaveBeenCalledWith('RSS valid!', 'success');
    expect(mocks.toasterShow).not.toHaveBeenCalledWith(
      'Could not use this RSS feed',
      'warning'
    );
  });

  it('falls back to a generic error when a refusal body cannot be read', async () => {
    mockBackend(() =>
      Promise.resolve({
        ok: false,
        status: 402,
        json: async () => {
          throw new TypeError('Body is unusable: Body has already been read');
        },
      } as unknown as Response)
    );

    await openEditForm();
    validateRss();

    await waitFor(() =>
      expect(mocks.toasterShow).toHaveBeenCalledWith(
        'An error occurred. Please try again.',
        'warning'
      )
    );
    expect(mocks.toasterShow).not.toHaveBeenCalledWith('RSS valid!', 'success');
  });

  it('shows a failure toast when the request rejects', async () => {
    mockBackend(() => Promise.reject(new TypeError('Failed to fetch')));

    await openEditForm();
    validateRss();

    await waitFor(() =>
      expect(mocks.toasterShow).toHaveBeenCalledWith(
        'An error occurred. Please try again.',
        'warning'
      )
    );
    expect(mocks.toasterShow).not.toHaveBeenCalledWith('RSS valid!', 'success');
  });

  it('leaves the shared 429 rate-limit notice alone on a throttled request', async () => {
    mockBackend(() =>
      Promise.resolve(
        response(429, {
          statusCode: 429,
          error: 'Too Many Requests',
          message: 'ThrottlerException: Too Many Requests',
        })
      )
    );

    await openEditForm();
    validateRss();

    await waitFor(() => expect(mocks.fetchFn).toHaveBeenCalledWith(
      expect.stringMatching(/^\/autopost\/send\?/),
      expect.objectContaining({ method: 'POST' })
    ));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mocks.toasterShow).not.toHaveBeenCalled();
  });

  it('still reports a valid feed on success', async () => {
    mockBackend(() =>
      Promise.resolve(
        response(200, { success: true, url: 'https://example.test/feed.xml?p=2' })
      )
    );

    await openEditForm();
    validateRss();

    await waitFor(() =>
      expect(mocks.toasterShow).toHaveBeenCalledWith('RSS valid!', 'success')
    );
  });
});
