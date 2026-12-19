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

// vi.mock factories are hoisted, so the mutable state they close over has to be
// created with vi.hoisted as well. Per-test overrides assign onto `h`.
const h = vi.hoisted(() => ({
  fetchImpl: (..._args: any[]) =>
    Promise.resolve({ ok: true, status: 201, json: async () => ({ id: 'copy-1' }) }) as any,
  toasterShow: vi.fn(),
  closeAll: vi.fn(),
  routerPush: vi.fn(),
  onDone: vi.fn(),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback?: string, options?: { count?: number }) =>
    options?.count === undefined
      ? fallback || _key
      : (fallback || _key).replace('{{count}}', String(options.count)),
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
  screen.getByRole('button', { name: /copy campaign|retry copy/i }) as HTMLButtonElement;

const nameInput = () =>
  screen.getByPlaceholderText('Campaign name') as HTMLInputElement;

const checkboxes = () =>
  screen.getAllByRole('checkbox') as HTMLInputElement[];

const startNewCopyButton = () =>
  screen.getByRole('button', { name: /start new copy/i }) as HTMLButtonElement;

const sentBody = (call: number) =>
  JSON.parse((h.fetchImpl as any).mock.calls[call][1].body);

const clickCopy = async () => {
  await act(async () => {
    fireEvent.click(copyButton());
  });
};

const ok = (id = 'copy-1') => ({
  ok: true,
  status: 201,
  json: async () => ({ id }),
});

const fail = (status = 500) => ({
  ok: false,
  status,
  json: async () => ({ message: 'boom' }),
});

const sentKey = (call: number) =>
  (h.fetchImpl as any).mock.calls[call][1].headers['X-Idempotency-Key'];

describe('CopyCampaignModal — KAN-2004', () => {
  beforeEach(() => {
    h.fetchImpl = vi.fn(() => Promise.resolve(ok()));
    h.toasterShow = vi.fn();
    h.closeAll = vi.fn();
    h.routerPush = vi.fn();
    h.onDone = vi.fn();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('copies with an idempotency key and opens the created campaign', async () => {
    renderModal();
    await clickCopy();

    await waitFor(() =>
      expect(h.toasterShow).toHaveBeenCalledWith('Campaign copied', 'success')
    );
    expect(sentKey(0)).toEqual(expect.any(String));
    expect(h.onDone).toHaveBeenCalledTimes(1);
    expect(h.closeAll).toHaveBeenCalledTimes(1);
    expect(h.routerPush).toHaveBeenCalledWith('/campaigns/copy-1');
  });

  it('retries a rejected request with the SAME key so the server replays instead of duplicating', async () => {
    h.fetchImpl = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(ok());

    renderModal();
    await clickCopy();

    await waitFor(
      () => expect(h.toasterShow).toHaveBeenCalledWith('Campaign copied', 'success'),
      { timeout: 3000 }
    );
    expect(h.fetchImpl).toHaveBeenCalledTimes(2);
    expect(sentKey(0)).toEqual(expect.any(String));
    expect(sentKey(1)).toBe(sentKey(0));
    expect(h.routerPush).toHaveBeenCalledWith('/campaigns/copy-1');
    expect(h.onDone).toHaveBeenCalledTimes(1);
  });

  it('points at the campaigns list when the response is lost and the retry also fails', async () => {
    h.fetchImpl = vi.fn(() => Promise.reject(new TypeError('Failed to fetch')));

    renderModal();
    await clickCopy();

    await waitFor(
      () =>
        expect(h.toasterShow).toHaveBeenCalledWith(
          "We couldn't confirm the copy. If it completed, you can find it in your campaigns list.",
          'warning',
          '/campaigns',
          'View campaigns'
        ),
      { timeout: 3000 }
    );
    expect(h.fetchImpl).toHaveBeenCalledTimes(2);
    expect(sentKey(1)).toBe(sentKey(0));

    // The failure must not look like a successful copy, and the action is no
    // longer pending so the user can retry (same key, no duplicate).
    expect(h.onDone).not.toHaveBeenCalled();
    expect(h.closeAll).not.toHaveBeenCalled();
    expect(h.routerPush).not.toHaveBeenCalled();
    expect(copyButton().className).not.toContain('pointer-events-none');
  });

  it('freezes submitted options after an unconfirmed copy and retries them identically with the same key', async () => {
    h.fetchImpl = vi.fn(() => Promise.reject(new TypeError('Failed to fetch')));

    renderModal();
    await clickCopy();

    await waitFor(
      () =>
        expect(h.toasterShow).toHaveBeenCalledWith(
          "We couldn't confirm the copy. If it completed, you can find it in your campaigns list.",
          'warning',
          '/campaigns',
          'View campaigns'
        ),
      { timeout: 3000 }
    );

    expect(h.fetchImpl).toHaveBeenCalledTimes(2);
    const firstKey = sentKey(0);
    const originalBody = sentBody(0);

    // The submitted form is locked, and trying to edit it does not change what
    // would be sent.
    expect(nameInput().disabled).toBe(true);
    expect(checkboxes().every((box) => box.disabled)).toBe(true);
    fireEvent.change(nameInput(), { target: { value: 'Changed name' } });
    fireEvent.click(checkboxes()[0]);
    expect(nameInput().value).toBe('Launch (Copy)');
    expect(checkboxes()[0].checked).toBe(false);

    h.fetchImpl = vi.fn(() => Promise.resolve(ok('copy-retried')));
    await clickCopy();

    await waitFor(
      () => expect(h.routerPush).toHaveBeenCalledWith('/campaigns/copy-retried'),
      { timeout: 3000 }
    );
    expect(sentKey(0)).toBe(firstKey);
    expect(sentBody(0)).toEqual(originalBody);
  });

  it('requires starting a new copy with a fresh key before changed options are sent', async () => {
    h.fetchImpl = vi.fn(() => Promise.reject(new TypeError('Failed to fetch')));

    renderModal();
    await clickCopy();

    await waitFor(
      () =>
        expect(h.toasterShow).toHaveBeenCalledWith(
          "We couldn't confirm the copy. If it completed, you can find it in your campaigns list.",
          'warning',
          '/campaigns',
          'View campaigns'
        ),
      { timeout: 3000 }
    );

    const oldKey = sentKey(0);
    expect(startNewCopyButton().disabled).toBe(false);

    h.fetchImpl = vi.fn(() => Promise.resolve(ok('fresh-copy')));
    fireEvent.click(startNewCopyButton());

    expect(nameInput().disabled).toBe(false);
    expect(checkboxes().every((box) => !box.disabled)).toBe(true);
    expect(screen.queryByRole('button', { name: /start new copy/i })).toBeNull();

    fireEvent.change(nameInput(), { target: { value: 'Renamed copy' } });
    fireEvent.click(checkboxes()[0]);
    fireEvent.click(checkboxes()[1]);
    await clickCopy();

    await waitFor(() =>
      expect(h.routerPush).toHaveBeenCalledWith('/campaigns/fresh-copy')
    );
    expect(sentKey(0)).not.toBe(oldKey);
    expect(sentBody(0)).toEqual({
      name: 'Renamed copy',
      shiftDates: true,
      resetSchedule: true,
    });
  });

  it('retries an ambiguous 5xx response with the same key', async () => {
    h.fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(fail(500))
      .mockResolvedValueOnce(ok('copy-2'));

    renderModal();
    await clickCopy();

    await waitFor(
      () => expect(h.routerPush).toHaveBeenCalledWith('/campaigns/copy-2'),
      { timeout: 3000 }
    );
    expect(h.fetchImpl).toHaveBeenCalledTimes(2);
    expect(sentKey(1)).toBe(sentKey(0));
  });

  it('reports a second ambiguous 5xx as unconfirmed instead of a definitive failure', async () => {
    h.fetchImpl = vi.fn(() => Promise.resolve(fail(503)));

    renderModal();
    await clickCopy();

    await waitFor(
      () =>
        expect(h.toasterShow).toHaveBeenCalledWith(
          "We couldn't confirm the copy. If it completed, you can find it in your campaigns list.",
          'warning',
          '/campaigns',
          'View campaigns'
        ),
      { timeout: 3000 }
    );
    expect(h.toasterShow).not.toHaveBeenCalledWith(
      'Failed to copy campaign',
      'warning'
    );
    expect(h.fetchImpl).toHaveBeenCalledTimes(2);
    expect(sentKey(1)).toBe(sentKey(0));
    expect(h.onDone).not.toHaveBeenCalled();
    expect(h.closeAll).not.toHaveBeenCalled();
    expect(h.routerPush).not.toHaveBeenCalled();
  });

  it('reports the in-progress 409 from an interrupted same-key copy as unconfirmed', async () => {
    h.fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(fail(500))
      .mockResolvedValueOnce(fail(409));

    renderModal();
    await clickCopy();

    await waitFor(
      () =>
        expect(h.toasterShow).toHaveBeenCalledWith(
          "We couldn't confirm the copy. If it completed, you can find it in your campaigns list.",
          'warning',
          '/campaigns',
          'View campaigns'
        ),
      { timeout: 3000 }
    );
    expect(h.toasterShow).not.toHaveBeenCalledWith(
      'Failed to copy campaign',
      'warning'
    );
    expect(h.onDone).not.toHaveBeenCalled();
    expect(h.closeAll).not.toHaveBeenCalled();
    expect(h.routerPush).not.toHaveBeenCalled();
  });

  it('does not present an unreadable 2xx body as a failure', async () => {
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
    await clickCopy();
    await clickCopy();

    expect(h.fetchImpl).toHaveBeenCalledTimes(1);
    expect(copyButton().disabled).toBe(true);

    await act(async () => {
      resolveFetch(ok('campaign-2'));
    });
    await waitFor(() => expect(h.onDone).toHaveBeenCalledTimes(1));
    expect(h.routerPush).toHaveBeenCalledWith('/campaigns/campaign-2');
  });

  it('does not retry a definitive 4xx failure', async () => {
    h.fetchImpl = vi.fn(() => Promise.resolve(fail(403)));

    renderModal();
    await clickCopy();

    await waitFor(() =>
      expect(h.toasterShow).toHaveBeenCalledWith(
        'Failed to copy campaign',
        'warning'
      )
    );
    expect(h.fetchImpl).toHaveBeenCalledTimes(1);
    expect(h.routerPush).not.toHaveBeenCalled();

    // A definitive failure leaves the action available for another attempt.
    expect(copyButton().disabled).toBe(false);
    await clickCopy();
    await waitFor(() => expect(h.fetchImpl).toHaveBeenCalledTimes(2));
    expect(sentKey(1)).toBe(sentKey(0));
  });

  it('warns when drafts were copied without media that no longer exists', async () => {
    h.fetchImpl = vi.fn(() =>
      Promise.resolve({
        ok: true,
        json: async () => ({ id: 'copy-1', draftsCopiedWithoutMedia: 2 }),
      })
    );

    renderModal();
    await clickCopy();

    await waitFor(() =>
      expect(h.toasterShow).toHaveBeenCalledWith(
        '2 drafts were copied without images that no longer exist',
        'warning'
      )
    );
    expect(h.toasterShow).toHaveBeenCalledWith('Campaign copied', 'success');
    expect(h.routerPush).toHaveBeenCalledWith('/campaigns/copy-1');
    expect(h.closeAll).toHaveBeenCalled();
  });

  it('reports drafts that could not be copied before the missing-media warning', async () => {
    h.fetchImpl = vi.fn(() =>
      Promise.resolve({
        ok: true,
        json: async () => ({
          id: 'copy-1',
          draftsCopiedWithoutMedia: 1,
          draftsFailedToCopy: 2,
        }),
      })
    );

    renderModal();
    await clickCopy();

    await waitFor(() =>
      expect(h.toasterShow).toHaveBeenCalledWith(
        '2 drafts could not be copied. 1 drafts were copied without images that no longer exist',
        'warning'
      )
    );
  });

  it('does not warn when every draft kept its media', async () => {
    h.fetchImpl = vi.fn(() =>
      Promise.resolve({
        ok: true,
        json: async () => ({ id: 'copy-1', draftsCopiedWithoutMedia: 0 }),
      })
    );

    renderModal();
    await clickCopy();

    await waitFor(() =>
      expect(h.routerPush).toHaveBeenCalledWith('/campaigns/copy-1')
    );
    expect(h.toasterShow).not.toHaveBeenCalledWith(
      expect.stringContaining('copied without images'),
      'warning'
    );
  });
});
