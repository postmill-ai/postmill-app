import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import type { ReactNode } from 'react';

// KAN-1897 — POST/PUT /autopost is billing-gated (WEBHOOKS) and the save
// callback never checked `res.ok`. The shared fetch returns the 402/403/406
// instead of throwing, so the callback used to toast success and close the
// modal even though the server refused the write.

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
let saveResponse: () => Promise<Response>;

const mockBackend = (responseFactory: () => Promise<Response>) => {
  listRequests = 0;
  saveResponse = responseFactory;
  mocks.fetchFn.mockImplementation((url: string, options?: RequestInit) => {
    if (url === '/autopost' && !options?.method) {
      listRequests += 1;
      return Promise.resolve(response(200, [rule]));
    }
    if (url === '/integrations/list') {
      return Promise.resolve(response(200, { integrations: [] }));
    }
    if (url === `/autopost/${rule.id}`) {
      return saveResponse();
    }
    return Promise.resolve(response(200, {}));
  });
};

// The edit form opens through the bespoke modal manager; render the captured
// children so the form itself is under test.
const openEditForm = async () => {
  render(<Autopost />, { wrapper });
  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
  await waitFor(() => expect(mocks.openModal).toHaveBeenCalled());
  const { children } = mocks.openModal.mock.calls[0][0];
  render(<>{children}</>, { wrapper });
};

const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save' }));

beforeEach(() => {
  vi.clearAllMocks();
});

describe('Autopost save — a handled refusal is not reported as success', () => {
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

    await openEditForm();
    save();

    await waitFor(() =>
      expect(mocks.toasterShow).toHaveBeenCalledWith(WEBHOOK_CAP_MESSAGE, 'warning')
    );
    expect(mocks.toasterShow).not.toHaveBeenCalledWith(
      'Autopost updated successfully',
      'success'
    );
    expect(mocks.closeAll).not.toHaveBeenCalled();
    expect(screen.getByDisplayValue('Company blog')).toBeTruthy();
    // No reload of the list after a failed save.
    expect(listRequests).toBe(1);
  });

  it('keeps the form open and shows a failure warning when the request rejects', async () => {
    mockBackend(() => Promise.reject(new TypeError('Failed to fetch')));

    await openEditForm();
    save();

    await waitFor(() =>
      expect(mocks.toasterShow).toHaveBeenCalledWith(
        'Could not save the autopost rule',
        'warning'
      )
    );
    expect(mocks.toasterShow).not.toHaveBeenCalledWith(
      'Autopost updated successfully',
      'success'
    );
    expect(mocks.closeAll).not.toHaveBeenCalled();
    expect(screen.getByDisplayValue('Company blog')).toBeTruthy();
    expect(listRequests).toBe(1);
  });

  it('still refuses the success toast when the refusal body was already spent by the dialog', async () => {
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
    save();

    await waitFor(() =>
      expect(mocks.toasterShow).toHaveBeenCalledWith(
        'Could not save the autopost rule',
        'warning'
      )
    );
    expect(mocks.toasterShow).not.toHaveBeenCalledWith(
      'Autopost updated successfully',
      'success'
    );
    expect(mocks.closeAll).not.toHaveBeenCalled();
  });

  it('does not duplicate the shared rate-limit notice on a throttled save', async () => {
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
    save();

    await waitFor(() =>
      expect(mocks.fetchFn).toHaveBeenCalledWith(
        `/autopost/${rule.id}`,
        expect.objectContaining({ method: 'PUT' })
      )
    );
    // Let the save callback settle before asserting that it stayed silent.
    await new Promise((resolve) => setTimeout(resolve, 0));

    // LayoutContext.afterRequest already showed the shared localized notice.
    expect(mocks.toasterShow).not.toHaveBeenCalled();
    expect(mocks.closeAll).not.toHaveBeenCalled();
    expect(screen.getByDisplayValue('Company blog')).toBeTruthy();
    expect(listRequests).toBe(1);
  });

  it('closes the modal and reloads the list on a successful save', async () => {
    mockBackend(() => Promise.resolve(response(200, { id: rule.id })));

    await openEditForm();
    save();

    await waitFor(() =>
      expect(mocks.toasterShow).toHaveBeenCalledWith(
        'Autopost updated successfully',
        'success'
      )
    );
    expect(mocks.closeAll).toHaveBeenCalled();
    await waitFor(() => expect(listRequests).toBe(2));
  });

  it('keeps the create form open and shows the server refusal when POST /autopost is refused', async () => {
    let createListRequests = 0;
    mocks.fetchFn.mockImplementation((url: string, options?: RequestInit) => {
      if (url === '/autopost' && !options?.method) {
        createListRequests += 1;
        return Promise.resolve(response(200, []));
      }
      if (url === '/autopost' && options?.method === 'POST') {
        return Promise.resolve(
          response(402, {
            statusCode: 402,
            error: 'Payment Required',
            message: WEBHOOK_CAP_MESSAGE,
          })
        );
      }
      if (url.startsWith('/autopost/send')) {
        return Promise.resolve(
          response(200, { success: true, url: 'https://example.test/new.xml?p=1' })
        );
      }
      if (url === '/integrations/list') {
        return Promise.resolve(response(200, { integrations: [] }));
      }
      return Promise.resolve(response(200, {}));
    });

    render(<Autopost />, { wrapper });
    fireEvent.click(await screen.findByRole('button', { name: 'Add Auto Post Rule' }));
    await waitFor(() => expect(mocks.openModal).toHaveBeenCalled());
    const { children } = mocks.openModal.mock.calls[0][0];
    render(<>{children}</>, { wrapper });

    const textboxes = screen
      .getAllByRole('textbox')
      .filter((input) => !(input as HTMLInputElement).placeholder);
    fireEvent.change(textboxes[0], { target: { value: 'New blog' } });
    fireEvent.change(textboxes[1], { target: { value: 'https://example.test/new.xml' } });
    fireEvent.click(screen.getByRole('button', { name: 'Validate RSS' }));
    await waitFor(() =>
      expect(mocks.toasterShow).toHaveBeenCalledWith('RSS valid!', 'success')
    );
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() =>
      expect(mocks.toasterShow).toHaveBeenCalledWith(WEBHOOK_CAP_MESSAGE, 'warning')
    );
    expect(mocks.fetchFn).toHaveBeenCalledWith(
      '/autopost',
      expect.objectContaining({ method: 'POST' })
    );
    expect(mocks.toasterShow).not.toHaveBeenCalledWith(
      'Autopost added successfully',
      'success'
    );
    expect(mocks.closeAll).not.toHaveBeenCalled();
    expect(screen.getByDisplayValue('New blog')).toBeTruthy();
    expect(createListRequests).toBe(1);
  });
});

describe('Autopost list — a failed read renders the error state', () => {
  it('shows "Failed to load auto post rules" instead of crashing on the envelope', async () => {
    mocks.fetchFn.mockResolvedValue(
      response(500, {
        statusCode: 500,
        error: 'Internal Server Error',
        message: 'boom',
      })
    );

    render(<Autopost />, { wrapper });

    expect(await screen.findByText('Failed to load auto post rules')).toBeTruthy();
    expect(screen.queryByText('No auto post rules yet')).toBeNull();
  });

  it('does not re-request a handled 402 under the app-wide retry budget', async () => {
    let requests = 0;
    mocks.fetchFn.mockImplementation((url: string) => {
      if (url === '/autopost') {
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

    render(<Autopost />, { wrapper: retryWrapper });

    expect(await screen.findByText('Failed to load auto post rules')).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(requests).toBe(1);
  });
});
