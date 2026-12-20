import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';

const h = vi.hoisted(() => ({
  fetchImpl: (..._a: any[]) => Promise.resolve({ ok: true, json: async () => [] }) as any,
  closeAll: vi.fn(),
  show: vi.fn(),
  onSuccess: vi.fn(),
  onShowStatistics: vi.fn(),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => (...args: any[]) => h.fetchImpl(...args),
}));

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ closeAll: h.closeAll }),
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: h.show }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback: string) =>
    key === 'failed_to_load_data' ? 'Failed to load data' : fallback,
}));

vi.mock('@postmill-ai/react/form/button', () => ({
  Button: ({ children, loading, ...props }: any) => (
    <button {...props} data-loading={loading ? 'true' : undefined}>
      {children}
    </button>
  ),
}));

import { MissingReleaseModal } from './missing-release.modal';

const renderModal = () =>
  render(
    <SWRConfig
      value={{
        provider: () => new Map(),
        shouldRetryOnError: false,
        dedupingInterval: 0,
      }}
    >
      <MissingReleaseModal
        postId="post-1"
        onSuccess={h.onSuccess}
        onShowStatistics={h.onShowStatistics}
      />
    </SWRConfig>
  );

const res = (ok: boolean, body: any = {}) => ({
  ok,
  json: async () => body,
});

describe('MissingReleaseModal missing-content load', () => {
  beforeEach(() => {
    h.closeAll = vi.fn();
    h.show = vi.fn();
    h.onSuccess = vi.fn();
    h.onShowStatistics = vi.fn();
    h.fetchImpl = vi.fn(async () => res(true, []));
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('shows the server message when the missing-content request fails', async () => {
    h.fetchImpl = vi.fn(async () =>
      res(false, { message: 'Could not load missing content' })
    );

    renderModal();

    await waitFor(() =>
      expect(screen.getByText('Could not load missing content')).toBeTruthy()
    );
    expect(
      screen.queryByText(/No content found from this provider/)
    ).toBeNull();
  });

  it('falls back to a localized error when the failure has no message', async () => {
    h.fetchImpl = vi.fn(async () => res(false, {}));

    renderModal();

    await waitFor(() =>
      expect(screen.getByText('Failed to load data')).toBeTruthy()
    );
    expect(
      screen.queryByText(/No content found from this provider/)
    ).toBeNull();
  });

  it('shows a localized error when the request rejects', async () => {
    h.fetchImpl = vi.fn(async () => {
      throw new Error('network down');
    });

    renderModal();

    await waitFor(() =>
      expect(screen.getByText('Failed to load data')).toBeTruthy()
    );
    expect(
      screen.queryByText(/No content found from this provider/)
    ).toBeNull();
  });

  it('renders the missing content after a successful load', async () => {
    h.fetchImpl = vi.fn(async () =>
      res(true, [{ id: 'release-1', url: '/one.png' }])
    );

    renderModal();

    await waitFor(() => expect(screen.getByAltText('release-1')).toBeTruthy());
    expect(screen.queryByText('Failed to load data')).toBeNull();
  });
});
