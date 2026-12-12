import React from 'react';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';

// vi.mock factories are hoisted, so the mutable state they close over has to be
// created with vi.hoisted as well. Per-test overrides assign onto `h`.
const h = vi.hoisted(() => ({
  fetchImpl: (..._args: any[]) =>
    Promise.resolve({ ok: true, json: async () => ({ id: 'copied-id' }) }) as any,
  toasterShow: vi.fn(),
  closeAll: vi.fn(),
  routerPush: vi.fn(),
  onDone: vi.fn(),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback?: string) => fallback || key,
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => (...args: any[]) => h.fetchImpl(...args),
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: (...args: any[]) => h.toasterShow(...args) }),
}));

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ closeAll: (...args: any[]) => h.closeAll(...args) }),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: (...args: any[]) => h.routerPush(...args) }),
}));

import { CopyCampaignModal } from './copy-campaign.modal';

const renderModal = () =>
  render(
    <CopyCampaignModal
      campaignId="campaign-1"
      name="Launch"
      onDone={h.onDone}
    />
  );

const copyButton = () =>
  screen.getByRole('button', { name: /copy campaign/i }) as HTMLButtonElement;

const clickCopy = async () => {
  await act(async () => {
    fireEvent.click(copyButton());
  });
};

describe('CopyCampaignModal', () => {
  beforeEach(() => {
    h.fetchImpl = vi.fn(() =>
      Promise.resolve({ ok: true, json: async () => ({ id: 'copied-id' }) })
    );
    h.toasterShow = vi.fn();
    h.closeAll = vi.fn();
    h.routerPush = vi.fn();
    h.onDone = vi.fn();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('clears the pending state and reports a failure when the copy request rejects', async () => {
    h.fetchImpl = vi.fn(() =>
      Promise.reject(new TypeError('Failed to fetch'))
    );

    renderModal();
    await clickCopy();

    // A rejected fetch and a non-OK response get the same feedback.
    await waitFor(() =>
      expect(h.toasterShow).toHaveBeenCalledWith(
        'Failed to copy campaign',
        'warning'
      )
    );
    expect(h.toasterShow).toHaveBeenCalledTimes(1);

    // The spinner/disabled state is gone, so the action can be retried.
    expect(copyButton().getAttribute('aria-busy')).toBeNull();
    expect(copyButton().className).not.toContain('pointer-events-none');

    // A failure must not look like a successful copy.
    expect(h.onDone).not.toHaveBeenCalled();
    expect(h.closeAll).not.toHaveBeenCalled();
    expect(h.routerPush).not.toHaveBeenCalled();
  });

  it('keeps non-OK responses consistent and retryable', async () => {
    h.fetchImpl = vi.fn(() =>
      Promise.resolve({ ok: false, status: 500, json: async () => ({}) })
    );

    renderModal();
    await clickCopy();

    await waitFor(() =>
      expect(h.toasterShow).toHaveBeenCalledWith(
        'Failed to copy campaign',
        'warning'
      )
    );
    expect(copyButton().getAttribute('aria-busy')).toBeNull();
    expect(copyButton().className).not.toContain('pointer-events-none');
    expect(h.routerPush).not.toHaveBeenCalled();
  });

  it('lets the user retry after a rejected request without reopening the modal', async () => {
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(() => Promise.reject(new TypeError('Failed to fetch')))
      .mockImplementationOnce(() =>
        Promise.resolve({ ok: true, json: async () => ({ id: 'copied-id' }) })
      );
    h.fetchImpl = fetchMock;

    renderModal();
    await clickCopy();

    await waitFor(() =>
      expect(h.toasterShow).toHaveBeenCalledWith(
        'Failed to copy campaign',
        'warning'
      )
    );

    await clickCopy();

    await waitFor(() =>
      expect(h.toasterShow).toHaveBeenCalledWith('Campaign copied', 'success')
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toBe('/campaigns/campaign-1/copy');
    expect(h.routerPush).toHaveBeenCalledWith('/campaigns/copied-id');
    expect(h.closeAll).toHaveBeenCalledTimes(1);
  });
});
