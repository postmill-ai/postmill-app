import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import React, { useEffect } from 'react';
import type { FetchRequestInit } from '@postmill-ai/helpers/utils/custom.fetch.func';

const mockShow = vi.fn();

// afterRequest is handed to FetchWrapperComponent; capture it so these tests
// can drive real refusal batches through the real decision dialog.
let capturedAfterRequest: (
  url: string,
  options: FetchRequestInit,
  response: any
) => Promise<boolean>;

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  FetchWrapperComponent: ({ children, afterRequest }: any) => {
    capturedAfterRequest = afterRequest;
    return <>{children}</>;
  },
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mockShow }),
}));

vi.mock('@postmill-ai/frontend/app/(app)/auth/return.url.component', () => ({
  useReturnUrl: () => ({ getAndClear: (): null => null }),
}));

vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({
    backendUrl: 'http://localhost:3000/api',
    isGeneral: true,
    isSecured: true,
  }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback?: string, opts?: Record<string, any>) => {
    const text = fallback ?? _key;
    if (!opts) return text;
    return Object.entries(opts).reduce(
      (acc, [k, v]) => acc.replace(`{{${k}}}`, String(v)),
      text
    );
  },
}));

vi.mock('@postmill-ai/react/translation/i18next', () => ({
  default: { t: (_key: string, fallback?: string) => fallback ?? _key },
}));

vi.mock('@postmill-ai/frontend/components/auth/sso-popup', () => ({
  SSO_CLOSE_FALLBACK_MS: 400,
  isSsoPopupCallback: () => false,
  completeSsoPopup: vi.fn(),
  navigateAfterAuth: vi.fn(),
}));

import LayoutContext from './layout.context';
import { DecisionEverywhere, ModalManager, useModals } from './new-modal';

const makeResponse = (
  status: number,
  headers: Record<string, string> = {},
  body: Record<string, unknown> = {}
) => ({
  status,
  headers: {
    get: (key: string) => headers[key.toLowerCase()] ?? null,
  },
  clone() {
    return this;
  },
  json: () => Promise.resolve(body),
});

let closeAllModals: (() => void) | null = null;

// Reaches the store-wide close the way completion flows do (`closeAll` from
// the composer / manage modal), not the dialog's own close path.
const CaptureCloseAll = (): null => {
  const { closeAll } = useModals();
  useEffect(() => {
    closeAllModals = closeAll;
  }, [closeAll]);
  return null;
};

const tree = (withHost: boolean) => (
  <LayoutContext>
    {withHost ? (
      <ModalManager>
        <CaptureCloseAll />
        <DecisionEverywhere />
      </ModalManager>
    ) : null}
    <div>child</div>
  </LayoutContext>
);

const renderHost = (withHost = true) => render(tree(withHost));

let batchUrlSeq = 0;
const startBatch = (status: number, url?: string) => {
  const target = url ?? `/files/save-media-${status}-${++batchUrlSeq}`;
  return Array.from({ length: 5 }, () =>
    capturedAfterRequest(
      target,
      { method: 'POST' },
      makeResponse(status, {}, { message: 'Storage limit reached' })
    )
  );
};

// A store-wide close (or a modal-host teardown) removes the shared refusal
// dialog without the dialog's own answer. The coalesced decision must still
// settle, or the latch outlives the batch and every later refusal of that gate
// joins a dead promise: no dialog, no error, no settlement until a reload.
describe('LayoutContext afterRequest — abandoned refusal decisions', () => {
  afterEach(() => {
    act(() => closeAllModals?.());
    vi.restoreAllMocks();
  });

  it('settles a closed 402 batch as declined and prompts again afterwards', async () => {
    renderHost();
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);

    const batch = startBatch(402);
    await screen.findByRole('dialog', { name: 'Payment Required' });
    expect(screen.getAllByRole('dialog')).toHaveLength(1);

    act(() => closeAllModals?.());

    await expect(Promise.all(batch)).resolves.toEqual([
      true,
      true,
      true,
      true,
      true,
    ]);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(openSpy).not.toHaveBeenCalled();

    // The latch is released: a later refusal prompts instead of joining the
    // abandoned decision, and its acceptance still opens exactly one tab.
    const later = startBatch(402);
    await screen.findByRole('dialog', { name: 'Payment Required' });
    fireEvent.click(screen.getByRole('button', { name: 'Move to billing' }));

    await expect(Promise.all(later)).resolves.toEqual([
      false,
      false,
      false,
      false,
      false,
    ]);
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(openSpy).toHaveBeenCalledWith('/billing', '_blank');
  });

  it('settles a closed 406 batch as declined and prompts again afterwards', async () => {
    renderHost();
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);

    const batch = startBatch(406);
    await screen.findByRole('dialog', { name: 'Trial' });
    expect(screen.getAllByRole('dialog')).toHaveLength(1);

    act(() => closeAllModals?.());

    await expect(Promise.all(batch)).resolves.toEqual([
      false,
      false,
      false,
      false,
      false,
    ]);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(openSpy).not.toHaveBeenCalled();

    const later = startBatch(406);
    await screen.findByRole('dialog', { name: 'Trial' });
    fireEvent.click(
      screen.getByRole('button', { name: 'Finish the trial, charge me now' })
    );

    await expect(Promise.all(later)).resolves.toEqual([
      false,
      false,
      false,
      false,
      false,
    ]);
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(openSpy).toHaveBeenCalledWith('/billing?finishTrial=true', '_blank');
  });

  it('settles parked waiters when the modal host unmounts', async () => {
    const view = renderHost();

    const batch = startBatch(402);
    await screen.findByRole('dialog', { name: 'Payment Required' });

    view.rerender(tree(false));

    await expect(Promise.all(batch)).resolves.toEqual([
      true,
      true,
      true,
      true,
      true,
    ]);
    expect(screen.queryByRole('dialog')).toBeNull();

    // Once the host is back, the gate prompts again rather than staying latched.
    view.rerender(tree(true));
    const later = startBatch(402);
    await screen.findByRole('dialog', { name: 'Payment Required' });

    act(() => closeAllModals?.());
    await expect(Promise.all(later)).resolves.toEqual([
      true,
      true,
      true,
      true,
      true,
    ]);
  });
});
