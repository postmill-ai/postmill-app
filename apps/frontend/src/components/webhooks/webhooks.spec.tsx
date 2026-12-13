import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import type { ReactNode } from 'react';

// KAN-1731 — POST/PUT /webhooks is billing-gated (WEBHOOKS) and the view never
// checked `res.ok`. The shared fetch returns the 402 instead of throwing, so the
// save callback toasted success and closed the modal, and the list loader parsed
// a refusal envelope as the webhook list.

const WEBHOOK_CAP_MESSAGE =
  'You have reached the maximum number of webhooks for your subscription. Please upgrade your subscription to add more webhooks.';

// vi.hoisted: the factories below are hoisted above the imports, so they may
// only close over this hoisted object.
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

import { Webhooks } from '@postmill-ai/frontend/components/webhooks/webhooks';

const hook = {
  id: 'hook-1',
  name: 'Ops alerts',
  url: 'https://example.test/hook',
  events: ['post.published'],
  integrations: [],
  active: true,
  createdAt: '2026-01-01T00:00:00.000Z',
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

// The app-wide SWRConfig uses errorRetryCount: 3; a handled 402 must not be
// retried, or the dismissed payment dialog re-opens on every backoff.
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

let listRequests = 0;

const mockBackend = (saveResponse: () => Promise<Response>) => {
  listRequests = 0;
  mocks.fetchFn.mockImplementation((url: string, options?: RequestInit) => {
    if (url === '/webhooks' && !options?.method) {
      listRequests += 1;
      return Promise.resolve(response(200, [hook]));
    }
    if (url === '/integrations/list') {
      return Promise.resolve(response(200, { integrations: [] }));
    }
    if (url === '/webhooks' && options?.method === 'POST') {
      return saveResponse();
    }
    return Promise.resolve(response(200, {}));
  });
};

// The form opens through the bespoke modal manager; render the captured
// children so the form itself is under test.
const openAddForm = async () => {
  render(<Webhooks />, { wrapper });
  fireEvent.click(await screen.findByRole('button', { name: 'Add webhook' }));
  await waitFor(() => expect(mocks.openModal).toHaveBeenCalled());
  const { children } = mocks.openModal.mock.calls[0][0];
  render(<>{children}</>, { wrapper });
  fireEvent.change(document.querySelector('input[name="name"]') as HTMLInputElement, {
    target: { value: 'New hook' },
  });
  fireEvent.change(document.querySelector('input[name="url"]') as HTMLInputElement, {
    target: { value: 'https://example.test/new-hook' },
  });
};

const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save' }));

beforeEach(() => {
  vi.clearAllMocks();
});

describe('Webhooks save — a handled 402 refusal is not reported as success', () => {
  it('keeps the form open and shows the server refusal when the webhook cap is hit', async () => {
    mockBackend(() =>
      Promise.resolve(
        response(402, {
          statusCode: 402,
          error: 'Payment Required',
          message: WEBHOOK_CAP_MESSAGE,
        })
      )
    );

    await openAddForm();
    save();

    await waitFor(() =>
      expect(mocks.toasterShow).toHaveBeenCalledWith(WEBHOOK_CAP_MESSAGE, 'warning')
    );
    expect(mocks.toasterShow).not.toHaveBeenCalledWith(
      'Webhook added successfully',
      'success'
    );
    expect(mocks.closeAll).not.toHaveBeenCalled();
    expect(screen.getByDisplayValue('New hook')).toBeTruthy();
    // No reload of the list after a failed save.
    expect(listRequests).toBe(1);
  });

  it('still refuses the success toast when the 402 body was already spent by the dialog', async () => {
    mockBackend(() =>
      Promise.resolve({
        ok: false,
        status: 402,
        json: async () => {
          throw new TypeError('Body is unusable: Body has already been read');
        },
      } as unknown as Response)
    );

    await openAddForm();
    save();

    await waitFor(() =>
      expect(mocks.toasterShow).toHaveBeenCalledWith(
        'Could not save the webhook',
        'warning'
      )
    );
    expect(mocks.toasterShow).not.toHaveBeenCalledWith(
      'Webhook added successfully',
      'success'
    );
    expect(mocks.closeAll).not.toHaveBeenCalled();
  });

  it('closes the modal and reloads the list on a successful save', async () => {
    mockBackend(() => Promise.resolve(response(200, { id: 'hook-2' })));

    await openAddForm();
    save();

    await waitFor(() =>
      expect(mocks.toasterShow).toHaveBeenCalledWith(
        'Webhook added successfully',
        'success'
      )
    );
    expect(mocks.closeAll).toHaveBeenCalled();
    await waitFor(() => expect(listRequests).toBe(2));
  });
});

describe('Webhooks list — a failed read renders the error state', () => {
  it('shows "Failed to load webhooks" instead of an empty list on a 500', async () => {
    mocks.fetchFn.mockResolvedValue(
      response(500, {
        statusCode: 500,
        error: 'Internal Server Error',
        message: 'boom',
      })
    );

    render(<Webhooks />, { wrapper });

    expect(await screen.findByText('Failed to load webhooks')).toBeTruthy();
    expect(screen.queryByText('No webhooks configured yet')).toBeNull();
  });

  it('does not re-request a handled 402 under the app-wide retry budget', async () => {
    let requests = 0;
    mocks.fetchFn.mockImplementation((url: string) => {
      if (url === '/webhooks') {
        requests += 1;
        return Promise.resolve(
          response(402, {
            statusCode: 402,
            error: 'Payment Required',
            message: WEBHOOK_CAP_MESSAGE,
          })
        );
      }
      return Promise.resolve(response(200, {}));
    });

    render(<Webhooks />, { wrapper: retryWrapper });

    expect(await screen.findByText('Failed to load webhooks')).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(requests).toBe(1);
  });
});
