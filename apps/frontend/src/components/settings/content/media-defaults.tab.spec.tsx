import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import {
  PaymentRequiredError,
  isPaymentRequiredError,
} from '@postmill-ai/frontend/components/layout/payment-required';

const mockFetchFn = vi.fn();

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetchFn,
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
// The error state renders before any category row, so the studio form (and its
// media-picker/timezone dependencies) should never load in this suite.
vi.mock('@postmill-ai/frontend/components/media-tools/studio-kit/studio-form', () => ({
  StudioForm: (): null => null,
}));

import { MediaDefaultsTab } from './media-defaults.tab';

// Mirrors the app-wide policy from LayoutContext: bounded retries, with a
// handled 402 skipped. The media-defaults loader must also skip final 4xx refusals.
const renderWithProductionRetries = (onError?: (error: unknown) => void) => {
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <SWRConfig
      value={{
        provider: () => new Map(),
        dedupingInterval: 0,
        errorRetryCount: 3,
        errorRetryInterval: 1,
        shouldRetryOnError: (error) => !isPaymentRequiredError(error),
        onError: onError ?? (() => {}),
      }}
    >
      {children}
    </SWRConfig>
  );
  return render(<MediaDefaultsTab />, { wrapper });
};

const defaultsCalls = () =>
  mockFetchFn.mock.calls.filter(([url]) => url === '/settings/content/media-defaults');

describe('MediaDefaultsTab', () => {
  beforeEach(() => {
    mockFetchFn.mockReset();
  });

  afterEach(cleanup);

  it('renders an error state and does not retry a 403 refusal', async () => {
    const forbiddenBody = {
      categories: [{ category: 'text-to-image', source: 'stored', providerId: 'openai' }],
    };
    let capturedError: unknown;
    mockFetchFn.mockImplementation((url: string) => {
      if (url === '/settings/content/media-defaults') {
        return Promise.resolve({
          ok: false,
          status: 403,
          json: async () => forbiddenBody,
        });
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => [] });
    });

    renderWithProductionRetries((error) => {
      capturedError = error;
    });

    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByText('Failed to load media defaults')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(screen.queryByText('Text to Image')).toBeNull();
    expect((capturedError as { status?: number }).status).toBe(403);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(defaultsCalls()).toHaveLength(1);
  });

  it('marks a 402 as payment-required and does not retry it', async () => {
    let capturedError: unknown;
    mockFetchFn.mockImplementation((url: string) => {
      if (url === '/settings/content/media-defaults') {
        return Promise.resolve({ ok: false, status: 402, json: async () => ({}) });
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => [] });
    });

    renderWithProductionRetries((error) => {
      capturedError = error;
    });

    expect(await screen.findByRole('alert')).toBeTruthy();
    await waitFor(() => expect(capturedError).toBeTruthy());
    expect(capturedError).toBeInstanceOf(PaymentRequiredError);
    expect(isPaymentRequiredError(capturedError)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(defaultsCalls()).toHaveLength(1);
  });

  it('keeps transient failures retryable', async () => {
    mockFetchFn.mockImplementation((url: string) => {
      if (url === '/settings/content/media-defaults') {
        return Promise.resolve({ ok: false, status: 500, json: async () => ({}) });
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => [] });
    });

    renderWithProductionRetries();

    expect(await screen.findByRole('alert')).toBeTruthy();
    await waitFor(() => expect(defaultsCalls().length).toBeGreaterThan(1));
  });
});
