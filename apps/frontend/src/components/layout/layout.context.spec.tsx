import { render } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import type { FetchRequestInit } from '@postmill-ai/helpers/utils/custom.fetch.func';

const mockShow = vi.fn();
const mockDeleteDialog = vi.fn();

// afterRequest is handed to FetchWrapperComponent; capture it so the tests can drive it
// with synthetic responses instead of standing up a real fetch.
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

vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({
  deleteDialog: (...args: any[]) => mockDeleteDialog(...args),
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mockShow }),
}));

vi.mock('@postmill-ai/frontend/app/(app)/auth/return.url.component', () => ({
  useReturnUrl: () => ({ getAndClear: () => null }),
}));

vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({
    backendUrl: 'http://localhost:3000/api',
    isGeneral: true,
    isSecured: true,
  }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (_key: string, fallback?: string, opts?: Record<string, any>) => {
      const text = fallback ?? _key;
      if (!opts) return text;
      return Object.entries(opts).reduce(
        (acc, [k, v]) => acc.replace(`{{${k}}}`, String(v)),
        text
      );
    },
}));

import { readErrorMessage } from '@postmill-ai/frontend/components/media-tools/designer/read-error-message';
import LayoutContext from './layout.context';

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

// The 429 toast is windowed at module scope, so each test drives Date.now() forward past
// the window rather than fighting leftover state from the previous one.
let now = 1_000_000;

describe('LayoutContext afterRequest 429 handling (C4)', () => {
  beforeEach(() => {
    mockShow.mockClear();
    mockDeleteDialog.mockClear();
    now += 60_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    render(
      <LayoutContext>
        <div>child</div>
      </LayoutContext>
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('surfaces a warning toast and does not navigate', async () => {
    const before = window.location.href;

    const result = await capturedAfterRequest('/user/self', {}, makeResponse(429));

    expect(mockShow).toHaveBeenCalledTimes(1);
    expect(mockShow.mock.calls[0][0]).toContain('Too many requests');
    expect(mockShow.mock.calls[0][1]).toBe('warning');
    // Never eject the user off the page they're on because a background poll was throttled.
    expect(window.location.href).toBe(before);
    // `true` lets the caller see the response, so SWR can error and back off.
    expect(result).toBe(true);
  });

  it('echoes Retry-After when the throttler sends one', async () => {
    await capturedAfterRequest(
      '/user/self',
      {},
      makeResponse(429, { 'retry-after': '42' })
    );

    expect(mockShow).toHaveBeenCalledTimes(1);
    expect(mockShow.mock.calls[0][0]).toBe(
      'Too many requests. Please try again in 42 seconds.'
    );
  });

  it('does not stack a toast per 429 in a burst', async () => {
    for (let i = 0; i < 20; i++) {
      await capturedAfterRequest('/dashboard/media-jobs', {}, makeResponse(429));
      now += 100;
    }

    expect(mockShow).toHaveBeenCalledTimes(1);
  });

  it('toasts again once the dedupe window has elapsed', async () => {
    await capturedAfterRequest('/user/self', {}, makeResponse(429));
    now += 16_000;
    await capturedAfterRequest('/user/self', {}, makeResponse(429));

    expect(mockShow).toHaveBeenCalledTimes(2);
  });

  it('leaves non-429 responses alone', async () => {
    const result = await capturedAfterRequest('/user/self', {}, makeResponse(200));

    expect(mockShow).not.toHaveBeenCalled();
    expect(result).toBe(true);
  });
});

// A 402 comes from the billing gate. The shared handler shows the payment
// dialog and then hands the SAME Response back to the caller (return true), so
// the caller can report why the write was refused. Reading the dialog copy off
// the original body would lock it and force every caller's readErrorMessage
// into its generic fallback.
describe('LayoutContext afterRequest — payment required (402)', () => {
  const makeBillingResponse = (body: Record<string, unknown>) =>
    new Response(JSON.stringify(body), {
      status: 402,
      headers: { 'Content-Type': 'application/json' },
    });

  beforeEach(() => {
    mockDeleteDialog.mockClear();
    mockDeleteDialog.mockResolvedValue(false);
    render(
      <LayoutContext>
        <div>child</div>
      </LayoutContext>
    );
  });

  afterEach(() => vi.restoreAllMocks());

  it('leaves the original response body readable after dismissing the payment prompt', async () => {
    const body = { message: 'Your plan has reached its brand kit limit.' };
    const response = makeBillingResponse(body);

    const result = await capturedAfterRequest(
      '/brands',
      { method: 'POST' },
      response
    );

    expect(result).toBe(true);
    expect(mockDeleteDialog).toHaveBeenCalledWith(
      body.message,
      'Move to billing',
      'Payment Required'
    );
    // The caller still gets the reason instead of its translated generic fallback.
    await expect(
      readErrorMessage(response, 'generic warning')
    ).resolves.toBe(body.message);
  });

  it('falls back to the translated upgrade notice when the body carries no message', async () => {
    // The billing exception's own response is { section, action }; a 402 without
    // a message must not interpolate "undefined" into the payment dialog.
    const response = makeBillingResponse({
      section: 'channel',
      action: 'create',
    });

    await capturedAfterRequest(
      '/integrations/social-connect',
      { method: 'POST' },
      response
    );

    expect(mockDeleteDialog).toHaveBeenCalledWith(
      'You need to upgrade to use this feature',
      'Move to billing',
      'Payment Required'
    );
    await expect(
      readErrorMessage(response, 'generic warning')
    ).resolves.toBe('generic warning');
  });

  it('opens billing and withholds the response when the user confirms', async () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    mockDeleteDialog.mockResolvedValue(true);
    const response = makeBillingResponse({ message: 'Upgrade required.' });

    const result = await capturedAfterRequest(
      '/integrations/social-connect',
      { method: 'POST' },
      response
    );

    expect(result).toBe(false);
    expect(open).toHaveBeenCalledWith('/billing', '_blank');
  });
});

describe('LayoutContext afterRequest — no workspace', () => {
  beforeEach(() => {
    render(
      <LayoutContext>
        <div>child</div>
      </LayoutContext>
    );
    window.history.pushState({}, '', '/no-workspace');
  });

  afterEach(() => {
    window.history.pushState({}, '', '/');
    vi.restoreAllMocks();
  });

  it('keeps the session on the no-workspace screen instead of logging out', async () => {
    const result = await capturedAfterRequest(
      '/user/self',
      {},
      makeResponse(403, {}, { error: 'NO_WORKSPACE' })
    );

    expect(result).toBe(false);
    expect(window.location.pathname).toBe('/no-workspace');
  });
});

// Social sign-in popup: a `reload` / `onboarding` header arriving inside the
// popup must be handed to the opener (sso-popup handshake) instead of
// reloading / navigating the popup itself. window.location is not writable
// in jsdom, so the handshake module is mocked and only the routing asserted.
const ssoMock = vi.hoisted(() => ({
  isPopup: false,
  completeSsoPopup: vi.fn(),
  navigateAfterAuth: vi.fn(),
}));
vi.mock('@postmill-ai/frontend/components/auth/sso-popup', () => ({
  SSO_CLOSE_FALLBACK_MS: 400,
  isSsoPopupCallback: () => ssoMock.isPopup,
  completeSsoPopup: ssoMock.completeSsoPopup,
  navigateAfterAuth: ssoMock.navigateAfterAuth,
}));

describe('LayoutContext afterRequest — auth headers vs the sign-in popup', () => {
  beforeEach(() => {
    ssoMock.isPopup = false;
    ssoMock.completeSsoPopup.mockClear();
    ssoMock.navigateAfterAuth.mockClear();
    vi.useFakeTimers();
    render(
      <LayoutContext>
        <div>child</div>
      </LayoutContext>
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('navigates in place on `reload` outside a popup', async () => {
    const result = await capturedAfterRequest(
      '/auth/oauth/FACEBOOK/exists',
      {},
      makeResponse(200, { reload: 'true' })
    );

    expect(result).toBe(true);
    expect(ssoMock.completeSsoPopup).not.toHaveBeenCalled();
    expect(ssoMock.navigateAfterAuth).toHaveBeenCalledWith('reload', expect.any(Function));
  });

  it('prefers onboarding over reload when both headers are present', async () => {
    await capturedAfterRequest(
      '/auth/register',
      {},
      makeResponse(200, { reload: 'true', onboarding: 'true' })
    );

    expect(ssoMock.navigateAfterAuth).toHaveBeenCalledWith('onboarding', expect.any(Function));
  });

  it('inside the sign-in popup hands `reload` to the opener and only navigates as the "still here" fallback', async () => {
    ssoMock.isPopup = true;

    const result = await capturedAfterRequest(
      '/auth/oauth/FACEBOOK/exists',
      {},
      makeResponse(200, { reload: 'true' })
    );

    expect(result).toBe(true);
    expect(ssoMock.completeSsoPopup).toHaveBeenCalledWith({ action: 'reload' });
    expect(ssoMock.navigateAfterAuth).not.toHaveBeenCalled();
    vi.advanceTimersByTime(400);
    expect(ssoMock.navigateAfterAuth).toHaveBeenCalledWith('reload', expect.any(Function));
  });

  it('inside the sign-in popup hands `onboarding` (fresh registration) to the opener', async () => {
    ssoMock.isPopup = true;

    await capturedAfterRequest('/auth/register', {}, makeResponse(200, { onboarding: 'true' }));

    expect(ssoMock.completeSsoPopup).toHaveBeenCalledWith({ action: 'onboarding' });
  });
});


describe('LayoutContext afterRequest — background preflight feedback', () => {
  beforeEach(() => {
    mockShow.mockReset();
    mockDeleteDialog.mockReset();
    mockDeleteDialog.mockResolvedValue(false);
    render(
      <LayoutContext>
        <div>child</div>
      </LayoutContext>
    );
  });

  it('keeps an opted-in background 402 quiet', async () => {
    const result = await capturedAfterRequest(
      '/posts/preflight',
      { suppressPaymentDialog: true },
      makeResponse(402, {}, { message: 'Limit reached' })
    );

    expect(result).toBe(true);
    expect(mockDeleteDialog).not.toHaveBeenCalled();
  });

  it('preserves the payment dialog for an explicit preflight request', async () => {
    const result = await capturedAfterRequest(
      '/posts/preflight',
      {},
      makeResponse(402, {}, { message: 'Limit reached' })
    );

    expect(result).toBe(true);
    expect(mockDeleteDialog).toHaveBeenCalledTimes(1);
  });

  it('keeps an opted-in background 429 quiet', async () => {
    const result = await capturedAfterRequest(
      '/posts/preflight',
      { suppressRateLimitToast: true },
      makeResponse(429, { 'retry-after': '3540' })
    );

    expect(result).toBe(true);
    expect(mockShow).not.toHaveBeenCalled();
  });

  it('preserves the rate-limit toast for an explicit preflight request', async () => {
    const result = await capturedAfterRequest(
      '/posts/preflight',
      {},
      makeResponse(429, { 'retry-after': '42' })
    );

    expect(result).toBe(true);
    expect(mockShow).toHaveBeenCalledWith(
      'Too many requests. Please try again in 42 seconds.',
      'warning'
    );
  });
});
