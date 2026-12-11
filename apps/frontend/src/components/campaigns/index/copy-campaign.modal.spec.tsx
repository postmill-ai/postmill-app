import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { CopyCampaignModal } from './copy-campaign.modal';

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

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => (...args: any[]) => h.fetchImpl(...args),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback?: string, options?: { count?: number }) =>
    options?.count === undefined
      ? fallback || _key
      : (fallback || _key).replace('{{count}}', String(options.count)),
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

  it('sends only one copy request while the first request is pending', async () => {
    let resolveFetch!: (response: unknown) => void;
    h.fetchImpl = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        })
    );

    renderModal();
    const button = copyButton();
    fireEvent.click(button);
    fireEvent.click(button);

    expect(h.fetchImpl).toHaveBeenCalledTimes(1);
    expect(button.disabled).toBe(true);

    resolveFetch({ ok: true, json: async () => ({ id: 'campaign-2' }) });
    await waitFor(() => expect(h.onDone).toHaveBeenCalledOnce());
    expect(h.routerPush).toHaveBeenCalledWith('/campaigns/campaign-2');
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
    expect(copyButton().disabled).toBe(false);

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

  it('allows another copy attempt after a failed request', async () => {
    h.fetchImpl = vi.fn(() => Promise.resolve({ ok: false }));
    renderModal();

    await clickCopy();
    await waitFor(() =>
      expect(h.toasterShow).toHaveBeenCalledWith(
        'Failed to copy campaign',
        'warning'
      )
    );
    expect(copyButton().disabled).toBe(false);

    await clickCopy();
    await waitFor(() => expect(h.fetchImpl).toHaveBeenCalledTimes(2));
  });

  it('treats a 2xx with an unreadable body as copied and falls back to the campaigns list', async () => {
    h.fetchImpl = vi.fn(() =>
      Promise.resolve({
        ok: true,
        status: 201,
        json: async () => {
          throw new SyntaxError('Unexpected token < in JSON');
        },
      })
    );

    renderModal();
    await clickCopy();

    // The server already created the campaign, so a body that cannot be read
    // must not be reported as a failed copy.
    await waitFor(() =>
      expect(h.toasterShow).toHaveBeenCalledWith('Campaign copied', 'success')
    );
    expect(h.toasterShow).not.toHaveBeenCalledWith(
      'Failed to copy campaign',
      'warning'
    );
    expect(h.fetchImpl).toHaveBeenCalledTimes(1);
    expect(h.onDone).toHaveBeenCalledTimes(1);
    expect(h.closeAll).toHaveBeenCalledTimes(1);
    // No id to deep-link to, so land on the list instead of inviting a retry.
    expect(h.routerPush).toHaveBeenCalledWith('/campaigns');
    expect(copyButton().getAttribute('aria-busy')).toBeNull();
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

  it('warns when drafts were copied without media that no longer exists', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ id: 'copy-1', draftsCopiedWithoutMedia: 2 }),
    });

    render(
      <CopyCampaignModal
        campaignId="campaign-1"
        name="Launch"
        onDone={vi.fn()}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Copy Campaign' }));

    await waitFor(() =>
      expect(toastShow).toHaveBeenCalledWith(
        '2 drafts were copied without images that no longer exist',
        'warning'
      )
    );
    expect(toastShow).toHaveBeenCalledWith('Campaign copied', 'success');
    expect(push).toHaveBeenCalledWith('/campaigns/copy-1');
    expect(closeAll).toHaveBeenCalled();
  });

  it('reports drafts that could not be copied before the missing-media warning', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        id: 'copy-1',
        draftsCopiedWithoutMedia: 1,
        draftsFailedToCopy: 2,
      }),
    });

    render(
      <CopyCampaignModal
        campaignId="campaign-1"
        name="Launch"
        onDone={vi.fn()}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Copy Campaign' }));

    await waitFor(() =>
      expect(toastShow).toHaveBeenCalledWith(
        '2 drafts could not be copied. 1 drafts were copied without images that no longer exist',
        'warning'
      )
    );
  });

  it('does not warn when every draft kept its media', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ id: 'copy-1', draftsCopiedWithoutMedia: 0 }),
    });

    render(
      <CopyCampaignModal
        campaignId="campaign-1"
        name="Launch"
        onDone={vi.fn()}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Copy Campaign' }));

    await waitFor(() =>
      expect(push).toHaveBeenCalledWith('/campaigns/copy-1')
    );
    expect(toastShow).not.toHaveBeenCalledWith(
      expect.stringContaining('copied without images'),
      'warning'
    );
  });
});
