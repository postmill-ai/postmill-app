import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import type { ReactNode } from 'react';

// KAN-1737 — DELETE /webhooks/:id carries RBAC only, and the view discarded the
// response: a 403 (a role without webhooks:delete can reach this tab) or a 5xx
// still refetched the list and toasted "Webhook deleted" while the hook stayed.

const FORBIDDEN = 'Forbidden resource';

const mocks = vi.hoisted(() => ({
  fetchFn: vi.fn(),
  toasterShow: vi.fn(),
  openModal: vi.fn(),
  deleteDialog: vi.fn(),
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
    closeAll: vi.fn(),
    closeById: vi.fn(),
  }),
}));

vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({
  deleteDialog: mocks.deleteDialog,
}));

import { Webhooks } from '@postmill-ai/frontend/components/webhooks/webhooks';

const hook = {
  id: 'hook-1',
  name: 'Ops alerts',
  url: 'https://example.test/hook',
  events: ['post.published'],
  integrations: [] as never[],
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

let listRequests = 0;

const mockBackend = (deleteResponse: () => Promise<Response>) => {
  listRequests = 0;
  mocks.fetchFn.mockImplementation((url: string, options?: RequestInit) => {
    if (url === '/webhooks' && !options?.method) {
      listRequests += 1;
      return Promise.resolve(response(200, [hook]));
    }
    if (url === `/webhooks/${hook.id}` && options?.method === 'DELETE') {
      return deleteResponse();
    }
    return Promise.resolve(response(200, {}));
  });
};

const clickDelete = async () => {
  render(<Webhooks />, { wrapper });
  fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.deleteDialog.mockResolvedValue(true);
});

describe('Webhooks delete — a refused delete is not reported as deleted', () => {
  it('keeps the webhook and shows the refusal on a 403', async () => {
    mockBackend(() =>
      Promise.resolve(response(403, { statusCode: 403, error: 'Forbidden', message: FORBIDDEN }))
    );

    await clickDelete();

    await waitFor(() =>
      expect(mocks.toasterShow).toHaveBeenCalledWith(FORBIDDEN, 'warning')
    );
    expect(mocks.toasterShow).not.toHaveBeenCalledWith('Webhook deleted', 'success');
    // No reload that would hide the still-present rule.
    expect(listRequests).toBe(1);
  });

  it('shows a generic refusal when the body cannot be read', async () => {
    mockBackend(() =>
      Promise.resolve({
        ok: false,
        status: 500,
        json: async () => {
          throw new TypeError('Unexpected end of JSON input');
        },
      } as unknown as Response)
    );

    await clickDelete();

    await waitFor(() =>
      expect(mocks.toasterShow).toHaveBeenCalledWith(
        'Could not delete the webhook',
        'warning'
      )
    );
    expect(mocks.toasterShow).not.toHaveBeenCalledWith('Webhook deleted', 'success');
  });

  it('still reports and refetches a successful delete', async () => {
    mockBackend(() => Promise.resolve(response(200, {})));

    await clickDelete();

    await waitFor(() =>
      expect(mocks.toasterShow).toHaveBeenCalledWith('Webhook deleted', 'success')
    );
    await waitFor(() => expect(listRequests).toBe(2));
  });
});
