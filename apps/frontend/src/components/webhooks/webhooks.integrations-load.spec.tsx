import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// KAN-2816 — the Webhook form parsed /integrations/list unconditionally, so a
// refusal envelope became SWR data under the shared `'integrations'` key. That
// crashed the Webhook form and poisoned the cache for the Autopost form, which
// reads the same key before its own loader runs.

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
import { Autopost } from '@postmill-ai/frontend/components/autopost/autopost';

const hook = {
  id: 'hook-1',
  name: 'Ops alerts',
  url: 'https://example.test/hook',
  events: ['post.published'],
  integrations: [{ id: 'int-1', name: 'Channel' }],
  active: true,
  createdAt: '2026-01-01T00:00:00.000Z',
};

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
  integrations: JSON.stringify([{ id: 'int-1', name: 'Channel' }]),
};

const response = (status: number, body: unknown) =>
  ({ ok: status < 400, status, json: async () => body }) as unknown as Response;

const throttled = () =>
  Promise.resolve(
    response(429, {
      statusCode: 429,
      error: 'Too Many Requests',
      message: 'ThrottlerException: Too Many Requests',
    })
  );

const makeWrapper = (cache: Map<unknown, unknown>) =>
  function Wrapper({ children }: { children: ReactNode }) {
    return (
      <SWRConfig
        value={{ provider: () => cache as any, dedupingInterval: 0, errorRetryCount: 0 }}
      >
        {children}
      </SWRConfig>
    );
  };

const renderModalChildren = (Wrapper: ReturnType<typeof makeWrapper>) => {
  const { children } = mocks.openModal.mock.calls.at(-1)![0];
  return render(<>{children}</>, { wrapper: Wrapper });
};

const openWebhookEditForm = async (Wrapper: ReturnType<typeof makeWrapper>) => {
  render(<Webhooks />, { wrapper: Wrapper });
  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
  await waitFor(() => expect(mocks.openModal).toHaveBeenCalled());
  return renderModalChildren(Wrapper);
};

const openAutopostEditForm = async (Wrapper: ReturnType<typeof makeWrapper>) => {
  render(<Autopost />, { wrapper: Wrapper });
  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
  await waitFor(() => expect(mocks.openModal).toHaveBeenCalled());
  return renderModalChildren(Wrapper);
};

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(cleanup);

describe('Webhook integrations — a throttled /integrations/list shows an error state', () => {
  it('shows the refusal and keeps the form usable on a 429', async () => {
    mocks.fetchFn.mockImplementation((url: string, options?: RequestInit) => {
      if (url === '/webhooks' && !options?.method) {
        return Promise.resolve(response(200, [hook]));
      }
      if (url === '/integrations/list') {
        return throttled();
      }
      return Promise.resolve(response(200, {}));
    });

    const Wrapper = makeWrapper(new Map());
    const view = await openWebhookEditForm(Wrapper);

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/Too many requests/i);
    expect(alert.textContent).not.toContain('statusCode');
    expect(screen.getByDisplayValue('Ops alerts')).toBeTruthy();
    expect(view.container.querySelector('[data-tooltip-content="Channel"]')).toBeNull();
  });
});

describe('Shared integrations SWR cache — a failed Webhook read does not poison Autopost', () => {
  it('leaves no error envelope for the Autopost form opened afterwards', async () => {
    mocks.fetchFn.mockImplementation((url: string, options?: RequestInit) => {
      if (url === '/webhooks' && !options?.method) {
        return Promise.resolve(response(200, [hook]));
      }
      if (url === '/autopost' && !options?.method) {
        return Promise.resolve(response(200, [rule]));
      }
      if (url === '/integrations/list') {
        return throttled();
      }
      return Promise.resolve(response(200, {}));
    });

    const cache = new Map<unknown, unknown>();
    const Wrapper = makeWrapper(cache);

    await openWebhookEditForm(Wrapper);
    expect((await screen.findByRole('alert')).textContent).toMatch(/Too many requests/i);
    const cachedAfterWebhook = cache.get('integrations') as
      | { data?: unknown; error?: unknown }
      | undefined;
    expect(cachedAfterWebhook?.data).toBeUndefined();
    expect(cachedAfterWebhook?.error).toBeInstanceOf(Error);

    cleanup();
    mocks.openModal.mockClear();

    const view = await openAutopostEditForm(Wrapper);
    expect((await screen.findByRole('alert')).textContent).toMatch(/Too many requests/i);
    expect(screen.getByDisplayValue('Company blog')).toBeTruthy();
    expect(screen.queryByText(/statusCode/)).toBeNull();
    expect(view.container.querySelector('[data-tooltip-content="Channel"]')).toBeNull();
    const cachedAfterAutopost = cache.get('integrations') as
      | { data?: unknown }
      | undefined;
    expect(cachedAfterAutopost?.data).toBeUndefined();
  });
});
