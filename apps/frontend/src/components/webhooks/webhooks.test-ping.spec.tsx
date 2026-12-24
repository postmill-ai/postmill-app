import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import type { ReactNode } from 'react';

// KAN-2812 — the webhook Test Webhook button stored any JSON body as the
// result, so a 402 billing refusal rendered as "Unknown error" instead of the
// server's reason.

const WEBHOOK_CAP_MESSAGE =
  'You have reached the maximum number of webhooks for your subscription. Please upgrade your subscription to add more webhooks.';

const mocks = vi.hoisted(() => ({
  fetchFn: vi.fn(),
  openModal: vi.fn(),
  t: vi.fn((key: string, fallback?: string, options?: Record<string, any>) => {
    let out = fallback ?? key;
    for (const [name, value] of Object.entries(options ?? {})) {
      if (name !== 'interpolation' && value !== undefined) {
        out = out.replace(`{{${name}}}`, String(value));
      }
    }
    return out;
  }),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetchFn,
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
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
  <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, errorRetryCount: 0 }}>
    {children}
  </SWRConfig>
);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.fetchFn.mockImplementation((url: string, options?: RequestInit) => {
    if (url === '/webhooks' && !options?.method) {
      return Promise.resolve(response(200, [hook]));
    }
    if (url === '/integrations/list') {
      return Promise.resolve(response(200, { integrations: [] }));
    }
    if (url === `/webhooks/test-ping/${hook.id}` && options?.method === 'POST') {
      return Promise.resolve(
        response(402, {
          statusCode: 402,
          error: 'Payment Required',
          message: WEBHOOK_CAP_MESSAGE,
          url: 'https://app.test/billing',
        })
      );
    }
    return Promise.resolve(response(200, {}));
  });
});

const openEditForm = async () => {
  render(<Webhooks />, { wrapper });
  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
  await waitFor(() => expect(mocks.openModal).toHaveBeenCalled());
  const { children } = mocks.openModal.mock.calls[0][0];
  render(<>{children}</>, { wrapper });
};

describe('Webhooks test ping — a handled refusal is not stored as the result', () => {
  it('shows the 402 reason instead of the raw billing envelope', async () => {
    await openEditForm();

    fireEvent.click(screen.getByRole('button', { name: 'Test Webhook' }));

    expect(
      await screen.findByText(`Webhook test failed: ${WEBHOOK_CAP_MESSAGE}`)
    ).toBeTruthy();
    expect(screen.queryByText('Webhook test failed: Unknown error')).toBeNull();
    expect(screen.queryByText(/Webhook responded with status/)).toBeNull();
  });
});
