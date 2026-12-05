import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { TemplateStoreCallback } from './template-store-callback';

const mocks = vi.hoisted(() => ({
  params: new URLSearchParams(),
  fetch: vi.fn(),
  signal: vi.fn(),
  replace: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => mocks.params,
  useRouter: () => ({ replace: mocks.replace }),
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => mocks.fetch }));
vi.mock('./use-template-store-pairing', () => ({ signalTemplateStorePairing: mocks.signal }));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, params?: Record<string, unknown>) =>
    Object.entries(params || {}).reduce((text, [key, value]) => text.replace(`{{${key}}}`, String(value)), fallback),
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.params = new URLSearchParams('code=store-code&state=store-state');
  mocks.fetch.mockResolvedValue({
    ok: true,
    json: async () => ({
      paired: true,
      accountName: 'Acme Store',
      returnTo: '/settings/templates',
      storeOrigin: 'https://templates.postmill.ai',
    }),
  });
});

describe('TemplateStoreCallback', () => {
  it('posts the store code and state to the dedicated completion endpoint', async () => {
    render(<TemplateStoreCallback />);
    await waitFor(() => expect(mocks.fetch).toHaveBeenCalled());
    const [url, init] = mocks.fetch.mock.calls[0];
    expect(url).toBe('/template-store/pairing/complete');
    expect(JSON.parse(init.body)).toEqual({ state: 'store-state', code: 'store-code' });
    expect(await screen.findByText('Store connected')).toBeTruthy();
    expect(screen.getByText('✓').classList.contains('text-(--positive)')).toBe(true);
    expect(screen.getByText('✓').classList.contains('text-positive')).toBe(false);
    expect(screen.getByText('✓').classList.contains('bg-(--positive)/10')).toBe(true);
    expect(screen.getByText('✓').classList.contains('bg-positive/10')).toBe(false);
  });

  it('forwards denial details and renders the dedicated wrong-organization recovery', async () => {
    mocks.params = new URLSearchParams('error=access_denied&error_description=workspace+mismatch&state=store-state');
    mocks.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        paired: false,
        reason: 'organization_mismatch',
        returnTo: '/settings/templates',
        storeOrigin: 'https://templates.postmill.ai',
      }),
    });
    render(<TemplateStoreCallback />);
    expect(await screen.findByText('The store is signed in for another workspace')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open store sign-out' })).toBeTruthy();
    expect(JSON.parse(mocks.fetch.mock.calls[0][1].body)).toEqual({
      state: 'store-state',
      error: 'access_denied',
      errorDescription: 'workspace mismatch',
    });
  });

  it('shows an expired/invalid callback state instead of spinning', async () => {
    mocks.params = new URLSearchParams();
    render(<TemplateStoreCallback />);
    expect(await screen.findByText('Could not finish the connection')).toBeTruthy();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});
