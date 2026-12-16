import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// KAN-2184 — the AddOrEditAutopost `/integrations/list` loader parsed every
// response as `{ integrations: [...] }`. A refusal envelope (500/403) or a
// malformed 200 handed `undefined` to PickPlatforms, which crashed the edit
// modal on `integrations.filter(...)`.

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
  integrations: JSON.stringify([{ id: 'int-1', name: 'Channel' }]),
};

const response = (status: number, body: unknown) =>
  ({ ok: status < 400, status, json: async () => body }) as unknown as Response;

const wrapper = ({ children }: { children: ReactNode }) => (
  <SWRConfig
    value={{ provider: () => new Map(), dedupingInterval: 0, errorRetryCount: 0 }}
  >
    {children}
  </SWRConfig>
);

// Mirrors the app-wide SWRConfig from layout.context.tsx (errorRetryCount: 3),
// with a retry interval short enough for a test.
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

const openEditForm = async (
  integrationsResponse: () => Promise<Response>,
  configWrapper = wrapper
) => {
  mocks.fetchFn.mockImplementation((url: string, options?: RequestInit) => {
    if (url === '/autopost' && !options?.method) {
      return Promise.resolve(response(200, [rule]));
    }
    if (url === '/integrations/list') {
      return integrationsResponse();
    }
    return Promise.resolve(response(200, {}));
  });

  render(<Autopost />, { wrapper: configWrapper });
  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
  await waitFor(() => expect(mocks.openModal).toHaveBeenCalled());
  const { children } = mocks.openModal.mock.calls[0][0];
  return render(<>{children}</>, { wrapper: configWrapper });
};

const integrationsListCalls = () =>
  mocks.fetchFn.mock.calls.filter(([url]) => url === '/integrations/list').length;

const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(cleanup);

describe('Autopost edit — a failed /integrations/list does not crash the form', () => {
  it('shows the server refusal and keeps the form open on a 500 envelope', async () => {
    const view = await openEditForm(() =>
      Promise.resolve(response(500, { statusCode: 500, message: 'Integrations unavailable' }))
    );

    expect((await screen.findByRole('alert')).textContent).toContain('Integrations unavailable');
    expect(screen.getByDisplayValue('Company blog')).toBeTruthy();
    expect(view.container.querySelector('[data-tooltip-content="Channel"]')).toBeNull();
  });

  it('renders safely when a 200 response carries no integrations array', async () => {
    const view = await openEditForm(() => Promise.resolve(response(200, {})));

    await waitFor(() =>
      expect(mocks.fetchFn).toHaveBeenCalledWith('/integrations/list')
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.getByDisplayValue('Company blog')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(view.container.querySelector('[data-tooltip-content="Channel"]')).toBeNull();
  });

  it('renders the integration picker on a valid response', async () => {
    const view = await openEditForm(() =>
      Promise.resolve(
        response(200, {
          integrations: [
            {
              id: 'int-1',
              name: 'Channel',
              identifier: 'x',
              picture: null,
              inBetweenSteps: false,
            },
          ],
        })
      )
    );

    await waitFor(() =>
      expect(
        view.container.querySelector('[data-tooltip-content="Channel"]')
      ).toBeTruthy()
    );
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('Autopost integrations load retry policy', () => {
  it('does not re-request a final 403 refusal', async () => {
    await openEditForm(
      () =>
        Promise.resolve(
          response(403, { statusCode: 403, error: 'Forbidden', message: 'Forbidden resource' })
        ),
      retryWrapper
    );

    expect((await screen.findByRole('alert')).textContent).toContain('Forbidden resource');
    await settle();
    expect(integrationsListCalls()).toBe(1);
  });

  it.each([
    ['a 5xx response', () => Promise.resolve(response(500, { statusCode: 500, message: 'boom' }))],
    ['a 429 throttle', () => Promise.resolve(response(429, { statusCode: 429, message: 'Too Many Requests' }))],
    ['a network failure', () => Promise.reject(new TypeError('Failed to fetch'))],
  ])('keeps retrying %s', async (_label, integrationsResponse) => {
    await openEditForm(integrationsResponse, retryWrapper);

    // Initial request + the three retries from errorRetryCount: 3.
    await waitFor(() => expect(integrationsListCalls()).toBe(4));
  });
});
