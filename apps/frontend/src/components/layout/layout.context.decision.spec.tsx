import { fireEvent, render, screen } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';

// Render the real layout context (and therefore the real `deleteDialog` →
// `areYouSure` chain) and capture its afterRequest so a dialog dismissal can be
// driven end to end. Only the fetch wrapper itself is stubbed: the wrapper's
// own response semantics are covered by custom.fetch.func.spec and are not the
// subject here.
let capturedAfterRequest: (
  url: string,
  options: RequestInit,
  response: any,
) => Promise<boolean>;

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  FetchWrapperComponent: ({ children, afterRequest }: any) => {
    capturedAfterRequest = afterRequest;
    return <>{children}</>;
  },
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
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
      text,
    );
  },
}));

vi.mock('@postmill-ai/react/translation/i18next', () => ({
  default: { t: (_key: string, fallback?: string) => fallback ?? _key },
}));

// The old bug left this promise pending forever; racing a timer fails the
// regression legibly instead of waiting for the suite timeout.
const settleWithin = async <T,>(promise: Promise<T>, ms = 500): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('afterRequest never settled')),
          ms,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

const makeResponse = (status: number, body: Record<string, unknown> = {}) => ({
  status,
  ok: status >= 200 && status < 300,
  headers: { get: (): null => null },
  clone() {
    return this;
  },
  json: () => Promise.resolve(body),
});

import LayoutContext from './layout.context';
import {
  DecisionEverywhere,
  ModalManager,
} from '@postmill-ai/frontend/components/layout/new-modal';

const renderLayout = () =>
  render(
    <LayoutContext>
      <ModalManager>
        <DecisionEverywhere />
        <div>child</div>
      </ModalManager>
    </LayoutContext>,
  );

const closeOpenDialogs = () =>
  screen
    .queryAllByRole('dialog')
    .forEach((dialog) =>
      dialog.querySelector<HTMLButtonElement>('.mantine-Modal-close')?.click(),
    );

describe('LayoutContext afterRequest — billing/trial dialog dismissal', () => {
  beforeEach(() => {
    renderLayout();
  });

  afterEach(() => {
    closeOpenDialogs();
  });

  it('settles the awaited 402 request when the payment dialog is dismissed', async () => {
    const request = capturedAfterRequest(
      '/files/save-media',
      { method: 'POST' },
      makeResponse(402, { message: 'Your plan has reached its limit.' }),
    );

    const dialog = await screen.findByRole('dialog', {
      name: 'Payment Required',
    });
    expect(dialog.textContent).toContain('Your plan has reached its limit.');

    fireEvent.click(dialog.querySelector('.mantine-Modal-close')!);

    // 402 still lets the caller see the refusal response so it can explain
    // which files were not saved.
    await expect(settleWithin(request)).resolves.toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('settles the awaited 406 request when the trial dialog is dismissed', async () => {
    const request = capturedAfterRequest(
      '/brands',
      { method: 'POST' },
      makeResponse(406),
    );

    const dialog = await screen.findByRole('dialog', { name: 'Trial' });
    // Escape is one of the three dismissal routes that used to strand the
    // decision.
    fireEvent.keyDown(dialog, { key: 'Escape', code: 'Escape' });

    await expect(settleWithin(request)).resolves.toBe(false);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
