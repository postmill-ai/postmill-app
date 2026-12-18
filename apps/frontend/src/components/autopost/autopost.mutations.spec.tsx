import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import type { ReactNode } from 'react';

// KAN-1729 — the autopost settings mutations drop their responses. DELETE
// /autopost/:id and POST /autopost/:id/active carry only RBAC (403) and can
// fail with 5xx; the list read is ungated but can fail too. None of them ever
// checked `res.ok`, so Delete toasted success while the rule stayed, the active
// slider snapped back silently, and a failed read was spread as data.

const FORBIDDEN = 'Forbidden resource';

const mocks = vi.hoisted(() => ({
  fetchFn: vi.fn(),
  toasterShow: vi.fn(),
  openModal: vi.fn(),
  closeAll: vi.fn(),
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
    closeAll: mocks.closeAll,
    closeById: vi.fn(),
  }),
}));

vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({
  deleteDialog: mocks.deleteDialog,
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

let listRequests = 0;

const mockBackend = (handler: (url: string, options?: RequestInit) => Response | Promise<Response>) => {
  listRequests = 0;
  mocks.fetchFn.mockImplementation((url: string, options?: RequestInit) => {
    if (url === '/autopost' && !options?.method) {
      listRequests += 1;
      return Promise.resolve(response(200, [rule]));
    }
    return Promise.resolve(handler(url, options));
  });
};

const renderList = () => render(<Autopost />, { wrapper });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.deleteDialog.mockResolvedValue(true);
});

describe('Autopost delete — a refused delete is not reported as deleted', () => {
  it('keeps the rule and shows the refusal on a 403', async () => {
    mockBackend((url, options) => {
      if (url === `/autopost/${rule.id}` && options?.method === 'DELETE') {
        return response(403, { statusCode: 403, error: 'Forbidden', message: FORBIDDEN });
      }
      return response(200, {});
    });

    renderList();
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));

    await waitFor(() =>
      expect(mocks.toasterShow).toHaveBeenCalledWith(FORBIDDEN, 'warning')
    );
    expect(mocks.toasterShow).not.toHaveBeenCalledWith('Autopost rule deleted', 'success');
  });

  it('shows a failure warning and does not report deleted when the request rejects', async () => {
    mockBackend((url, options) => {
      if (url === `/autopost/${rule.id}` && options?.method === 'DELETE') {
        return Promise.reject(new TypeError('Failed to fetch'));
      }
      return response(200, {});
    });

    renderList();
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));

    await waitFor(() =>
      expect(mocks.toasterShow).toHaveBeenCalledWith(
        'Could not delete the autopost rule',
        'warning'
      )
    );
    expect(mocks.toasterShow).not.toHaveBeenCalledWith('Autopost rule deleted', 'success');
    expect(listRequests).toBe(1);
  });

  it('shows a generic refusal when the body cannot be read', async () => {
    mockBackend((url, options) => {
      if (url === `/autopost/${rule.id}` && options?.method === 'DELETE') {
        return {
          ok: false,
          status: 500,
          json: async () => {
            throw new TypeError('Unexpected end of JSON input');
          },
        } as unknown as Response;
      }
      return response(200, {});
    });

    renderList();
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));

    await waitFor(() =>
      expect(mocks.toasterShow).toHaveBeenCalledWith(
        'Could not delete the autopost rule',
        'warning'
      )
    );
    expect(mocks.toasterShow).not.toHaveBeenCalledWith('Autopost rule deleted', 'success');
  });

  it('leaves the shared 429 rate-limit notice alone on a throttled delete', async () => {
    mockBackend((url, options) => {
      if (url === `/autopost/${rule.id}` && options?.method === 'DELETE') {
        return response(429, {
          statusCode: 429,
          error: 'Too Many Requests',
          message: 'ThrottlerException: Too Many Requests',
        });
      }
      return response(200, {});
    });

    renderList();
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(mocks.fetchFn).toHaveBeenCalledWith(
      `/autopost/${rule.id}`,
      expect.objectContaining({ method: 'DELETE' })
    ));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mocks.toasterShow).not.toHaveBeenCalledWith(
      'ThrottlerException: Too Many Requests',
      'warning'
    );
    expect(mocks.toasterShow).not.toHaveBeenCalledWith('Autopost rule deleted', 'success');
  });

  it('still reports and refetches a successful delete', async () => {
    mockBackend((url, options) => {
      if (url === `/autopost/${rule.id}` && options?.method === 'DELETE') {
        return response(200, {});
      }
      return response(200, {});
    });

    renderList();
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));

    await waitFor(() =>
      expect(mocks.toasterShow).toHaveBeenCalledWith('Autopost rule deleted', 'success')
    );
    await waitFor(() => expect(listRequests).toBe(2));
  });
});

describe('Autopost active toggle — a refused change is surfaced', () => {
  it('shows the refusal instead of snapping back silently on a 403', async () => {
    mockBackend((url, options) => {
      if (url === `/autopost/${rule.id}/active` && options?.method === 'POST') {
        return response(403, { statusCode: 403, error: 'Forbidden', message: FORBIDDEN });
      }
      return response(200, {});
    });

    const { container } = renderList();
    await screen.findByText('Company blog');

    // The shared Slider renders an unlabelled div (accessibility for it is
    // tracked separately), so target its distinctive sizing class.
    const slider = container.querySelector('div[class*="w-[57px]"]') as HTMLElement;
    expect(slider).toBeTruthy();
    fireEvent.click(slider);

    await waitFor(() =>
      expect(mocks.toasterShow).toHaveBeenCalledWith(FORBIDDEN, 'warning')
    );
    expect(mocks.fetchFn).toHaveBeenCalledWith(
      `/autopost/${rule.id}/active`,
      expect.objectContaining({ method: 'POST' })
    );
    // The row is re-read so the slider reflects the server state.
    await waitFor(() => expect(listRequests).toBe(2));
  });

  it('shows a failure warning and refetches when the request rejects', async () => {
    mockBackend((url, options) => {
      if (url === `/autopost/${rule.id}/active` && options?.method === 'POST') {
        return Promise.reject(new TypeError('Failed to fetch'));
      }
      return response(200, {});
    });

    const { container } = renderList();
    await screen.findByText('Company blog');

    const slider = container.querySelector('div[class*="w-[57px]"]') as HTMLElement;
    expect(slider).toBeTruthy();
    fireEvent.click(slider);

    await waitFor(() =>
      expect(mocks.toasterShow).toHaveBeenCalledWith(
        'Could not change the autopost rule',
        'warning'
      )
    );
    // The row is re-read so the slider reflects the server state.
    await waitFor(() => expect(listRequests).toBe(2));
  });

  it('leaves the shared 429 rate-limit notice alone on a throttled toggle', async () => {
    mockBackend((url, options) => {
      if (url === `/autopost/${rule.id}/active` && options?.method === 'POST') {
        return response(429, {
          statusCode: 429,
          error: 'Too Many Requests',
          message: 'ThrottlerException: Too Many Requests',
        });
      }
      return response(200, {});
    });

    const { container } = renderList();
    await screen.findByText('Company blog');

    const slider = container.querySelector('div[class*="w-[57px]"]') as HTMLElement;
    expect(slider).toBeTruthy();
    fireEvent.click(slider);

    await waitFor(() => expect(mocks.fetchFn).toHaveBeenCalledWith(
      `/autopost/${rule.id}/active`,
      expect.objectContaining({ method: 'POST' })
    ));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mocks.toasterShow).not.toHaveBeenCalledWith(
      'ThrottlerException: Too Many Requests',
      'warning'
    );
  });
});

describe('Autopost list — a failed read renders the error state', () => {
  it('shows "Failed to load auto post rules" instead of crashing on the envelope', async () => {
    mocks.fetchFn.mockResolvedValue(
      response(500, { statusCode: 500, error: 'Internal Server Error', message: 'boom' })
    );

    renderList();

    expect(await screen.findByText('Failed to load auto post rules')).toBeTruthy();
    expect(screen.queryByText('No auto post rules yet')).toBeNull();
  });
});
