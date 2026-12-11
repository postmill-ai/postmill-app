import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';

const h = vi.hoisted(() => ({
  fetchImpl: (..._a: any[]) => Promise.resolve({ ok: true, json: async () => ({}) }) as any,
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
  useT: () => (key: string, fallback: string) => fallback,
}));

vi.mock('@postmill-ai/react/form/button', () => ({
  Button: ({ children, loading, ...props }: any) => (
    <button {...props} data-loading={loading ? 'true' : undefined}>
      {children}
    </button>
  ),
}));

vi.mock('swr', () => ({
  default: () => ({
    data: [
      { id: 'release-1', url: '/one.png' },
      { id: 'release-2', url: '/two.png' },
    ],
    isLoading: false,
  }),
}));

import { MissingReleaseModal } from './missing-release.modal';

const renderModal = () =>
  render(
    <MissingReleaseModal
      postId="post-1"
      onSuccess={h.onSuccess}
      onShowStatistics={h.onShowStatistics}
    />
  );

const selectFirst = () => fireEvent.click(screen.getByAltText('release-1'));

const connectButton = () =>
  screen.getByRole('button', { name: 'Connect Post' });

const res = (ok: boolean, body: any = {}) => ({
  ok,
  json: async () => body,
});

describe('MissingReleaseModal save', () => {
  beforeEach(() => {
    h.closeAll = vi.fn();
    h.show = vi.fn();
    h.onSuccess = vi.fn();
    h.onShowStatistics = vi.fn();
    h.fetchImpl = vi.fn(async () => res(true));
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('connects, closes and shows statistics only after a confirmed save', async () => {
    renderModal();
    selectFirst();
    fireEvent.click(connectButton());

    await waitFor(() => expect(h.onSuccess).toHaveBeenCalledTimes(1));
    expect(h.fetchImpl).toHaveBeenCalledWith(
      '/posts/post-1/release-id',
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({ releaseId: 'release-1' }),
      })
    );
    expect(h.closeAll).toHaveBeenCalledTimes(1);
    expect(h.onShowStatistics).toHaveBeenCalledWith('post-1');
    expect(h.show).not.toHaveBeenCalled();
  });

  it('keeps the dialog open and shows the server message on an HTTP failure', async () => {
    h.fetchImpl = vi.fn(async () =>
      res(false, { message: 'Release id is invalid' })
    );

    renderModal();
    selectFirst();
    fireEvent.click(connectButton());

    await waitFor(() =>
      expect(h.show).toHaveBeenCalledWith(
        'Release id is invalid',
        'warning'
      )
    );
    expect(h.onSuccess).not.toHaveBeenCalled();
    expect(h.closeAll).not.toHaveBeenCalled();
    expect(h.onShowStatistics).not.toHaveBeenCalled();
    await waitFor(() =>
      expect((connectButton() as HTMLButtonElement).disabled).toBe(false)
    );
  });

  it('falls back to a localized error when the failure has no message', async () => {
    h.fetchImpl = vi.fn(async () => res(false, {}));

    renderModal();
    selectFirst();
    fireEvent.click(connectButton());

    await waitFor(() =>
      expect(h.show).toHaveBeenCalledWith(
        'Failed to connect post',
        'warning'
      )
    );
    expect(h.onSuccess).not.toHaveBeenCalled();
    expect(h.closeAll).not.toHaveBeenCalled();
  });

  it('keeps the dialog open when the request rejects', async () => {
    h.fetchImpl = vi.fn(async () => {
      throw new Error('network down');
    });

    renderModal();
    selectFirst();
    fireEvent.click(connectButton());

    await waitFor(() =>
      expect(h.show).toHaveBeenCalledWith(
        'Failed to connect post',
        'warning'
      )
    );
    expect(h.onSuccess).not.toHaveBeenCalled();
    expect(h.closeAll).not.toHaveBeenCalled();
    expect(h.onShowStatistics).not.toHaveBeenCalled();
  });
});
