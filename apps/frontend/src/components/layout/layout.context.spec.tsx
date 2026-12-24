import { render } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import {
  customFetch,
  type FetchRequestInit,
} from '@postmill-ai/helpers/utils/custom.fetch.func';
import {
  NO_WORKSPACE_BATCH_MAX_DEFERRAL_MS,
  NO_WORKSPACE_EXPORT_BATCH_MAX_DEFERRAL_MS,
  NO_WORKSPACE_SAVE_BATCH_MAX_DEFERRAL_MS,
  beginNoWorkspaceBatch,
  beginNoWorkspaceSaveBatch,
  consumeNoWorkspaceRedirectPending,
  endNoWorkspaceBatch,
  endNoWorkspaceSaveBatch,
  flushExpiredNoWorkspaceBatchNotices,
  isNoWorkspaceBatchActive,
  isNoWorkspaceSaveBatchActive,
  renewNoWorkspaceSaveBatchDeferral,
} from '@postmill-ai/frontend/components/layout/no.workspace';
import { useSWRConfig } from 'swr';
import { PaymentRequiredError } from './payment-required';

const mockShow = vi.fn();
const mockDeleteDialog = vi.fn();
const mockNavigateToNoWorkspace = vi.hoisted(() => vi.fn());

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
  useReturnUrl: () => ({ getAndClear: (): null => null }),
}));

const signOutMock = vi.hoisted(() => ({ signOutUrl: vi.fn() }));
vi.mock('@postmill-ai/frontend/lib/return-url', () => ({
  signOutUrl: signOutMock.signOutUrl,
  sameOriginPath: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/layout/no.workspace', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@postmill-ai/frontend/components/layout/no.workspace')
    >();
  return {
    ...actual,
    navigateToNoWorkspace: mockNavigateToNoWorkspace,
  };
});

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
import LayoutContext, { setClientCookie } from './layout.context';
import {
  beginNoWorkspaceMediaSaveBatch,
  readNoWorkspaceSavedMedia,
} from '@postmill-ai/frontend/components/layout/no.workspace';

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

  it('does not show a throttling toast for an exhausted AI budget', async () => {
    const result = await capturedAfterRequest(
      '/ai/media',
      {},
      makeResponse(429, {}, {
        statusCode: 429,
        error: 'BudgetExceeded',
        message: 'org_budget_exceeded',
      })
    );

    // The panel that made the call renders the budget message itself; a
    // "too many requests" toast would misdescribe an org-state refusal.
    expect(mockShow).not.toHaveBeenCalled();
    expect(result).toBe(true);
  });

  it('does not show a throttling toast for a budget reason code without the type tag', async () => {
    await capturedAfterRequest(
      '/ai/media',
      {},
      makeResponse(429, {}, { message: 'provider_budget_exceeded' })
    );

    expect(mockShow).not.toHaveBeenCalled();
  });

  it('leaves non-429 responses alone', async () => {
    const result = await capturedAfterRequest('/user/self', {}, makeResponse(200));

    expect(mockShow).not.toHaveBeenCalled();
    expect(result).toBe(true);
  });

  it('does not toast the rate-limit warning for an exhausted AI budget', async () => {
    const result = await capturedAfterRequest(
      '/ai/hashtags',
      {},
      makeResponse(429, {}, { error: 'BudgetExceeded', message: 'org_budget_exceeded' })
    );

    expect(result).toBe(true);
    expect(mockShow).not.toHaveBeenCalled();
  });

  it('does not toast a budget refusal as rate limiting', async () => {
    const body = {
      statusCode: 429,
      error: 'BudgetExceeded',
      message: 'org_budget_exceeded',
    };

    const result = await capturedAfterRequest(
      '/media/replicate/run/sync',
      {},
      makeResponse(429, {}, body)
    );

    expect(mockShow).not.toHaveBeenCalled();
    expect(result).toBe(true);
  });
});

describe('LayoutContext afterRequest — payment required (402)', () => {
  const make402 = () =>
    new Response(JSON.stringify({ message: 'Your plan has reached its limit.' }), {
      status: 402,
      headers: { 'Content-Type': 'application/json' },
    });
  const makeBillingResponse = (body: Record<string, unknown>) =>
    new Response(JSON.stringify(body), {
      status: 402,
      headers: { 'Content-Type': 'application/json' },
    });

  beforeEach(() => {
    mockDeleteDialog.mockClear();
    mockDeleteDialog.mockResolvedValue(false);
    vi.spyOn(window, 'open').mockImplementation(() => null);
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
    expect(window.open).not.toHaveBeenCalled();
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

  it('falls back to the translated upgrade notice when the 402 body is not JSON', async () => {
    const response = new Response('Not JSON', {
      status: 402,
      headers: { 'Content-Type': 'text/plain' },
    });

    await capturedAfterRequest(
      '/kan-1866-non-json',
      { method: 'POST' },
      response
    );

    expect(mockDeleteDialog).toHaveBeenCalledWith(
      'You need to upgrade to use this feature',
      'Move to billing',
      'Payment Required'
    );
  });

  it('opens billing and withholds the response when the user confirms', async () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    mockDeleteDialog.mockResolvedValue(true);
    const response = makeBillingResponse({ message: 'Upgrade required.' });

    const result = await capturedAfterRequest(
      '/integrations/social-connect/confirm',
      { method: 'POST' },
      response
    );

    expect(result).toBe(false);
    expect(open).toHaveBeenCalledWith('/billing', '_blank');
  });

  it('opens billing when the user moves to billing and leaves the body readable', async () => {
    mockDeleteDialog.mockResolvedValueOnce(true);
    const response = make402();

    const result = await capturedAfterRequest(
      '/media/generate-image-with-prompt',
      { method: 'POST' },
      response
    );

    expect(mockDeleteDialog).toHaveBeenCalledWith(
      'Your plan has reached its limit.',
      'Move to billing',
      'Payment Required'
    );
    expect(window.open).toHaveBeenCalledWith('/billing', '_blank');
    // `false` tells the wrapper the dialog was handled; the caller still gets a
    // settled response and the original body must not have been consumed.
    expect(result).toBe(false);
    await expect(response.json()).resolves.toEqual({
      message: 'Your plan has reached its limit.',
    });
  });

  it('opens billing when the user accepts and leaves the body readable for the caller', async () => {
    mockDeleteDialog.mockResolvedValueOnce(true);
    vi.spyOn(window, 'open').mockImplementation(() => null);
    const body = { message: 'Hosted storage limit reached.' };
    const response = new Response(JSON.stringify(body), {
      status: 402,
      headers: { 'Content-Type': 'application/json' },
    });

    const result = await capturedAfterRequest(
      '/files/save-media-accept-test',
      { method: 'POST' },
      response
    );

    expect(mockDeleteDialog).toHaveBeenCalledWith(
      body.message,
      'Move to billing',
      'Payment Required'
    );
    expect(window.open).toHaveBeenCalledWith('/billing', '_blank');
    // `false` tells the wrapper the prompt was handled; the caller still gets
    // a settled response and the original body must stay readable.
    expect(result).toBe(false);
    await expect(response.json()).resolves.toEqual(body);
  });
});

describe('LayoutContext afterRequest — 402 settles the caller (KAN-1700)', () => {
  beforeEach(() => {
    mockDeleteDialog.mockReset();
    vi.spyOn(window, 'open').mockImplementation(() => null);
    render(
      <LayoutContext>
        <div>child</div>
      </LayoutContext>
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('resolves the panel request and keeps the storage reason readable after "Move to billing"', async () => {
    const message =
      'Hosted storage limit reached. Buy a storage add-on or upgrade your plan.';
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ statusCode: 402, message }), {
          status: 402,
          headers: { 'Content-Type': 'application/json' },
        })
      )
    );
    mockDeleteDialog.mockResolvedValueOnce(true);

    const fetch = customFetch({
      baseUrl: 'http://localhost:3000/api',
      afterRequest: capturedAfterRequest,
    });

    // The Designer AI panel awaits this: before the fix it never settled and the
    // panel stayed in its generating state.
    const response = await fetch('/media/studio/google/generate', {
      method: 'POST',
    });

    expect(mockDeleteDialog).toHaveBeenCalledWith(
      message,
      'Move to billing',
      'Payment Required'
    );
    expect(window.open).toHaveBeenCalledWith('/billing', '_blank');
    expect(response.status).toBe(402);
    // The caller still gets the reason to show inline (readApiError reads text).
    await expect(response.json()).resolves.toEqual({ statusCode: 402, message });
  });
});

describe('LayoutContext afterRequest — no workspace', () => {
  beforeEach(() => {
    mockNavigateToNoWorkspace.mockClear();
    render(
      <LayoutContext>
        <div>child</div>
      </LayoutContext>
    );
    window.history.pushState({}, '', '/no-workspace');
  });

  afterEach(() => {
    flushExpiredNoWorkspaceBatchNotices();
    while (isNoWorkspaceBatchActive()) {
      endNoWorkspaceBatch();
    }
    consumeNoWorkspaceRedirectPending();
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
    expect(mockNavigateToNoWorkspace).not.toHaveBeenCalled();
  });

  it('routes other pages to /no-workspace', async () => {
    window.history.pushState({}, '', '/files');

    const result = await capturedAfterRequest(
      '/files',
      {},
      makeResponse(403, {}, { error: 'NO_WORKSPACE' })
    );

    expect(result).toBe(false);
    expect(mockNavigateToNoWorkspace).toHaveBeenCalledTimes(1);
  });

  it('defers the redirect when the request handles NO_WORKSPACE itself', async () => {
    const result = await capturedAfterRequest(
      '/files/save-media',
      { method: 'POST', deferNoWorkspaceRedirect: true } as RequestInit,
      makeResponse(403, {}, { error: 'NO_WORKSPACE' })
    );

    // The uploader must finish the batch and confirm the rows that persisted
    // before the tab leaves; it owns the redirect from here.
    expect(result).toBe(true);
    expect(mockNavigateToNoWorkspace).not.toHaveBeenCalled();
  });

  it('defers an unmarked request while a save batch is in flight', async () => {
    window.history.pushState({}, '', '/files');
    const batch = beginNoWorkspaceSaveBatch();
    try {
      // The app-wide unread-count poll carries no marker. It must not unload
      // the tab before the uploader can stash what the batch already saved.
      const result = await capturedAfterRequest(
        '/notifications',
        {},
        makeResponse(403, {}, { error: 'NO_WORKSPACE' })
      );

      expect(result).toBe(true);
      expect(mockNavigateToNoWorkspace).not.toHaveBeenCalled();
    } finally {
      endNoWorkspaceSaveBatch(batch);
    }

    // The deferred poll recorded the lost workspace for the settling batch.
    expect(consumeNoWorkspaceRedirectPending()).toBe(true);

    const afterBatch = await capturedAfterRequest(
      '/notifications',
      {},
      makeResponse(403, {}, { error: 'NO_WORKSPACE' })
    );

    // Once the batch settles, ordinary requests route as before.
    expect(afterBatch).toBe(false);
    expect(mockNavigateToNoWorkspace).toHaveBeenCalledTimes(1);
  });

  it('reports an expired export batch before the cap-triggered redirect', async () => {
    vi.useFakeTimers();
    try {
      window.history.pushState({}, '', '/files');
      const flushNotice = vi.fn();
      const batch = beginNoWorkspaceBatch(
        NO_WORKSPACE_EXPORT_BATCH_MAX_DEFERRAL_MS,
        flushNotice
      );
      vi.advanceTimersByTime(NO_WORKSPACE_EXPORT_BATCH_MAX_DEFERRAL_MS + 1);

      // The export is still in flight but it already uploaded outputs; the
      // poll's NO_WORKSPACE must route and report them rather than drop them.
      const result = await capturedAfterRequest(
        '/notifications',
        {},
        makeResponse(403, {}, { error: 'NO_WORKSPACE' })
      );

      expect(result).toBe(false);
      expect(flushNotice).toHaveBeenCalledTimes(1);
      expect(mockNavigateToNoWorkspace).toHaveBeenCalledTimes(1);
      endNoWorkspaceBatch(flushNotice, batch);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops deferring unmarked requests once a batch overruns the deadline', async () => {
    vi.useFakeTimers();
    const batch = beginNoWorkspaceSaveBatch();
    try {
      window.history.pushState({}, '', '/files');
      vi.advanceTimersByTime(NO_WORKSPACE_SAVE_BATCH_MAX_DEFERRAL_MS + 1);

      // The save request never settled. The Deferred redirect must not hold the
      // tab hostage: the poll's NO_WORKSPACE routes as usual.
      const result = await capturedAfterRequest(
        '/notifications',
        {},
        makeResponse(403, {}, { error: 'NO_WORKSPACE' })
      );

      expect(result).toBe(false);
      expect(mockNavigateToNoWorkspace).toHaveBeenCalledTimes(1);
    } finally {
      endNoWorkspaceSaveBatch(batch);
      vi.useRealTimers();
    }
  });

  it('keeps deferring an unmarked request while a younger batch is inside its own deadline', async () => {
    vi.useFakeTimers();
    window.history.pushState({}, '', '/files');
    const older = beginNoWorkspaceSaveBatch();
    try {
      vi.advanceTimersByTime(NO_WORKSPACE_SAVE_BATCH_MAX_DEFERRAL_MS / 2);
      const younger = beginNoWorkspaceSaveBatch();
      try {
        // The older batch has crossed its cap, but the younger one started
        // halfway through that window and is still saving.
        vi.advanceTimersByTime(NO_WORKSPACE_SAVE_BATCH_MAX_DEFERRAL_MS / 2 + 1);

        const result = await capturedAfterRequest(
          '/notifications',
          {},
          makeResponse(403, {}, { error: 'NO_WORKSPACE' })
        );

        expect(result).toBe(true);
        expect(mockNavigateToNoWorkspace).not.toHaveBeenCalled();
      } finally {
        endNoWorkspaceSaveBatch(younger);
      }
    } finally {
      endNoWorkspaceSaveBatch(older);
      vi.useRealTimers();
    }

    // The deferred poll recorded the lost workspace for the settling batch.
    expect(consumeNoWorkspaceRedirectPending()).toBe(true);
  });

  it('gives a batch that starts after an older cap its own deferral', async () => {
    vi.useFakeTimers();
    window.history.pushState({}, '', '/files');
    const older = beginNoWorkspaceSaveBatch();
    // Nothing has checked the deadline since the first batch hung.
    vi.advanceTimersByTime(NO_WORKSPACE_SAVE_BATCH_MAX_DEFERRAL_MS + 1);
    const younger = beginNoWorkspaceSaveBatch();
    try {
      const result = await capturedAfterRequest(
        '/notifications',
        {},
        makeResponse(403, {}, { error: 'NO_WORKSPACE' })
      );

      // The younger batch's window starts when it begins saving, so an
      // unmarked poll must still defer instead of unloading the tab.
      expect(result).toBe(true);
      expect(mockNavigateToNoWorkspace).not.toHaveBeenCalled();
    } finally {
      endNoWorkspaceSaveBatch(younger);
      endNoWorkspaceSaveBatch(older);
      vi.useRealTimers();
    }
  });

  it('keeps deferring a poll while a local upload renews its window', async () => {
    vi.useFakeTimers();
    const batch = beginNoWorkspaceSaveBatch();
    try {
      window.history.pushState({}, '', '/files');

      // Two progress signals carry the upload past the original window.
      vi.advanceTimersByTime(NO_WORKSPACE_SAVE_BATCH_MAX_DEFERRAL_MS - 1000);
      renewNoWorkspaceSaveBatchDeferral(batch);
      vi.advanceTimersByTime(NO_WORKSPACE_SAVE_BATCH_MAX_DEFERRAL_MS - 1000);

      const result = await capturedAfterRequest(
        '/notifications',
        {},
        makeResponse(403, {}, { error: 'NO_WORKSPACE' })
      );

      // A 1 GB upload may take minutes; the poll must not unload the tab while
      // it is still storing rows.
      expect(result).toBe(true);
      expect(mockNavigateToNoWorkspace).not.toHaveBeenCalled();
    } finally {
      endNoWorkspaceSaveBatch(batch);
      vi.useRealTimers();
    }
  });
});

describe('LayoutContext afterRequest — payment and trial refusals', () => {
  let openSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    mockDeleteDialog.mockReset();
    openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    render(
      <LayoutContext>
        <div>child</div>
      </LayoutContext>
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reads the 402 message from its copy and opens billing when the user accepts', async () => {
    mockDeleteDialog.mockResolvedValue(true);

    const result = await capturedAfterRequest(
      '/files/save-media',
      {},
      makeResponse(402, {}, { message: 'Your plan has reached its limit.' })
    );

    expect(mockDeleteDialog).toHaveBeenCalledWith(
      'Your plan has reached its limit.',
      'Move to billing',
      'Payment Required'
    );
    expect(openSpy).toHaveBeenCalledWith('/billing', '_blank');
    // The wrapper ignores this boolean; the caller still receives the response.
    expect(result).toBe(false);
  });

  it('lets the 402 caller read the response when the user declines', async () => {
    mockDeleteDialog.mockResolvedValue(false);

    const result = await capturedAfterRequest(
      '/files/save-media',
      {},
      makeResponse(402, {}, { message: 'Your plan has reached its limit.' })
    );

    expect(openSpy).not.toHaveBeenCalled();
    expect(result).toBe(true);
  });

  it('opens the finish-trial flow for a 406 and still settles the caller', async () => {
    mockDeleteDialog.mockResolvedValue(true);

    const result = await capturedAfterRequest(
      '/files/save-media',
      {},
      makeResponse(406)
    );

    expect(openSpy).toHaveBeenCalledWith('/billing?finishTrial=true', '_blank');
    expect(result).toBe(false);
  });
});

describe('LayoutContext afterRequest — session expiry keeps the page', () => {
  // window.location is not writable in jsdom; swap in a stub so the navigation
  // the 401 handler performs can be asserted.
  const location = {
    pathname: '/posts/post/post-123',
    search: '?from=calendar',
    href: '',
    origin: 'https://app.example.com',
    reload: vi.fn(),
  };
  const originalLocation = window.location;

  beforeEach(() => {
    signOutMock.signOutUrl.mockReset().mockReturnValue('/auth/logout?returnUrl=stub');
    Object.defineProperty(window, 'location', {
      value: location,
      writable: true,
      configurable: true,
    });
    render(
      <LayoutContext>
        <div>child</div>
      </LayoutContext>
    );
  });

  afterEach(() => {
    Object.defineProperty(window, 'location', {
      value: originalLocation,
      writable: true,
      configurable: true,
    });
  });

  it('signs out through a URL that remembers the current page', async () => {
    const result = await capturedAfterRequest('/user/self', {}, makeResponse(401));

    expect(result).toBe(true);
    expect(signOutMock.signOutUrl).toHaveBeenCalledWith(
      '/posts/post/post-123',
      '?from=calendar'
    );
    expect(location.href).toBe('/auth/logout?returnUrl=stub');
  });

  it('keeps the same destination when clearing the cookie forces a re-login', () => {
    setClientCookie('auth', '', -10);

    expect(signOutMock.signOutUrl).toHaveBeenCalledWith(
      '/posts/post/post-123',
      '?from=calendar'
    );
    expect(location.href).toBe('/auth/logout?returnUrl=stub');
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

// The provider-bridge exemption is a route check. It used to be a raw
// `window.location.href.includes('/p/')`, so a query parameter in the auth
// page's URL disabled every global handler there — sign-in completed on the
// backend but the page stayed on its loading state.
describe('LayoutContext afterRequest — provider bridge exemption', () => {
  beforeEach(() => {
    ssoMock.isPopup = false;
    ssoMock.completeSsoPopup.mockClear();
    ssoMock.navigateAfterAuth.mockClear();
    mockShow.mockClear();
    render(
      <LayoutContext>
        <div>child</div>
      </LayoutContext>
    );
  });

  afterEach(() => {
    window.history.pushState({}, '', '/');
    vi.restoreAllMocks();
  });

  it('completes auth on the auth page when only the returnUrl query points at /provider/', async () => {
    window.history.pushState(
      {},
      '',
      '/auth?returnUrl=https://app.example.com/provider/github/callback'
    );

    const result = await capturedAfterRequest(
      '/auth/login',
      {},
      makeResponse(200, { reload: 'true' })
    );

    expect(result).toBe(true);
    expect(ssoMock.navigateAfterAuth).toHaveBeenCalledWith('reload', expect.any(Function));
  });

  it('keeps global handlers active when an unrelated route carries /provider/ in its query', async () => {
    // The 429 toast window is module state and an earlier block toasts on the
    // real clock: step past that window.
    const later = Date.now() + 60_000;
    vi.spyOn(Date, 'now').mockReturnValue(later);
    window.history.pushState({}, '', '/dashboard?next=/provider/github/callback');

    await capturedAfterRequest('/user/self', {}, makeResponse(429));

    expect(mockShow).toHaveBeenCalledTimes(1);
  });

  it('does not treat the removed public preview route as exempt', async () => {
    window.history.pushState({}, '', '/p/post-id?share=true');

    const result = await capturedAfterRequest(
      '/public/posts/post-id',
      {},
      makeResponse(200, { reload: 'true' })
    );

    expect(result).toBe(true);
    expect(ssoMock.navigateAfterAuth).toHaveBeenCalledWith('reload', expect.any(Function));
  });

  it('still exempts the provider bridge route', async () => {
    window.history.pushState({}, '', '/provider/github/callback');

    const result = await capturedAfterRequest(
      '/provider/github/callback',
      {},
      makeResponse(200, { reload: 'true' })
    );

    expect(result).toBe(true);
    expect(ssoMock.navigateAfterAuth).not.toHaveBeenCalled();
  });
});

// 402 is handled app-wide, so the handler must be idempotent: one user action
// (an export loop, a page mounting several paywalled hooks, SWR retries) can
// produce many responses. Regression: each pass stacked another modal and
// opened another /billing tab.
describe('LayoutContext afterRequest — 402 payment prompt', () => {
  let capturedConfig: any;

  const ConfigProbe = (): null => {
    const config = useSWRConfig();
    React.useEffect(() => {
      capturedConfig = config;
    }, [config]);
    return null;
  };

  const renderContext = () =>
    render(
      <LayoutContext>
        <ConfigProbe />
      </LayoutContext>
    );

  beforeEach(() => {
    mockDeleteDialog.mockReset();
    mockShow.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('shares one dialog and opens one /billing tab for a concurrent burst', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    let approveDialog!: (value: boolean) => void;
    mockDeleteDialog.mockImplementation(
      () => new Promise<boolean>((resolve) => (approveDialog = resolve))
    );
    renderContext();

    const first = capturedAfterRequest('/kan-1691-burst/render-video', {}, makeResponse(402, {}, { message: 'Video export cap reached' }));
    const second = capturedAfterRequest('/kan-1691-burst/dashboard', {}, makeResponse(402, {}, { message: 'Upgrade required' }));

    await vi.waitFor(() => expect(mockDeleteDialog).toHaveBeenCalledTimes(1));
    approveDialog(true);

    // Confirmed: both callers are told the response was handled.
    await expect(first).resolves.toBe(false);
    await expect(second).resolves.toBe(false);
    expect(mockDeleteDialog).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith('/billing', '_blank');
  });

  it('does not prompt a retry from the same endpoint again', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    mockDeleteDialog.mockResolvedValue(false);
    renderContext();

    // Dismissed: the request settles so the caller can back out.
    await expect(
      capturedAfterRequest('/kan-1691-retry/campaigns', {}, makeResponse(402, {}, { message: 'Upgrade required' }))
    ).resolves.toBe(true);

    const retried = makeResponse(402, {}, { message: 'Upgrade required' });
    const json = vi.spyOn(retried, 'json');
    await expect(capturedAfterRequest('/kan-1691-retry/campaigns', {}, retried)).resolves.toBe(true);

    expect(mockDeleteDialog).toHaveBeenCalledTimes(1);
    expect(open).not.toHaveBeenCalled();
    // Suppressed responses keep their body for the caller.
    expect(json).not.toHaveBeenCalled();
  });

  it('keeps suppressing retries whose budget outlives one prompt window', async () => {
    let now = 5_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.spyOn(window, 'open').mockReturnValue(null);
    mockDeleteDialog.mockResolvedValue(false);
    renderContext();
    const url = '/kan-1691-refresh/campaigns';

    await capturedAfterRequest(url, {}, makeResponse(402, {}, { message: 'Upgrade required' }));
    // A late SWR retry inside the window is suppressed and refreshes it.
    now += 59_000;
    await capturedAfterRequest(url, {}, makeResponse(402, {}, { message: 'Upgrade required' }));
    // More than 60 s after the first prompt, but inside the refreshed window.
    now += 59_000;
    await capturedAfterRequest(url, {}, makeResponse(402, {}, { message: 'Upgrade required' }));

    expect(mockDeleteDialog).toHaveBeenCalledTimes(1);
  });

  it('still prompts for a different endpoint', async () => {
    vi.spyOn(window, 'open').mockReturnValue(null);
    mockDeleteDialog.mockResolvedValue(false);
    renderContext();

    await capturedAfterRequest('/kan-1691-distinct/campaigns', {}, makeResponse(402, {}, { message: 'Upgrade required' }));
    await capturedAfterRequest('/kan-1691-distinct/files', {}, makeResponse(402, {}, { message: 'Upgrade required' }));

    expect(mockDeleteDialog).toHaveBeenCalledTimes(2);
  });

  it('suppresses SWR retries for a marked 402 but keeps retrying transient errors', () => {
    renderContext();

    expect(capturedConfig.shouldRetryOnError(new PaymentRequiredError('Upgrade required'))).toBe(false);
    expect(capturedConfig.shouldRetryOnError(Object.assign(new Error('limited'), { status: 402 }))).toBe(false);
    expect(capturedConfig.shouldRetryOnError(new Error('Backend restarting'))).toBe(true);
  });
});


describe('LayoutContext afterRequest — NO_WORKSPACE saved-media handoff', () => {
  const originalLocation = window.location;
  let locationStub: { pathname: string; href: string };

  beforeEach(() => {
    mockNavigateToNoWorkspace.mockClear();
    window.sessionStorage.clear();
    locationStub = { pathname: '/posts/post', href: '' };
    Object.defineProperty(window, 'location', {
      value: locationStub,
      writable: true,
      configurable: true,
    });
    render(
      <LayoutContext>
        <div>child</div>
      </LayoutContext>
    );
  });

  afterEach(() => {
    window.sessionStorage.clear();
    Object.defineProperty(window, 'location', {
      value: originalLocation,
      writable: true,
      configurable: true,
    });
    vi.restoreAllMocks();
  });

  it('hands rows saved by an unfinished media batch to the redirect target', async () => {
    const batch = beginNoWorkspaceMediaSaveBatch();
    batch.recordSaved('a.png');
    try {
      const result = await capturedAfterRequest(
        '/user/self',
        {},
        makeResponse(403, {}, { error: 'NO_WORKSPACE' })
      );

      expect(result).toBe(false);
      expect(mockNavigateToNoWorkspace).toHaveBeenCalledTimes(1);
      expect(readNoWorkspaceSavedMedia()).toEqual({
        count: 1,
        names: ['a.png'],
      });
    } finally {
      batch.settle();
    }
  });

  it('redirects without a notice when no rows were saved', async () => {
    const result = await capturedAfterRequest(
      '/user/self',
      {},
      makeResponse(403, {}, { error: 'NO_WORKSPACE' })
    );

    expect(result).toBe(false);
    expect(mockNavigateToNoWorkspace).toHaveBeenCalledTimes(1);
    expect(readNoWorkspaceSavedMedia()).toBeNull();
  });
});

// A multi-file Transloadit batch saves every artifact in parallel, so an account
// level refusal arrives as one 402/406 per artifact. The user must answer once,
// and accepting must open at most one billing tab.
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('LayoutContext afterRequest — one decision per refusal batch', () => {
  beforeEach(() => {
    mockDeleteDialog.mockReset();
    mockShow.mockClear();
    window.history.pushState({}, '', '/');
    render(
      <LayoutContext>
        <div>child</div>
      </LayoutContext>
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const startBatch = (
    status: number,
    body: Record<string, unknown> = {},
    url = '/files/save-media'
  ) =>
    Array.from({ length: 5 }, () =>
      capturedAfterRequest(url, { method: 'POST' }, makeResponse(status, {}, body))
    );

  it('asks once for a parallel 402 batch and opens a single billing tab', async () => {
    const decision = deferred<boolean>();
    mockDeleteDialog.mockReturnValue(decision.promise);
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);

    const pending = startBatch(402, { message: 'Storage limit reached' }, '/files/refusal-batch-accept');
    await vi.waitFor(() => expect(mockDeleteDialog).toHaveBeenCalledTimes(1));
    expect(mockDeleteDialog).toHaveBeenCalledWith(
      'Storage limit reached',
      'Move to billing',
      'Payment Required'
    );

    decision.resolve(true);

    await expect(Promise.all(pending)).resolves.toEqual([false, false, false, false, false]);
    expect(mockDeleteDialog).toHaveBeenCalledTimes(1);
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(openSpy).toHaveBeenCalledWith('/billing', '_blank');
  });

  it('delivers the refused 402 to every sibling when the single prompt is declined', async () => {
    const decision = deferred<boolean>();
    mockDeleteDialog.mockReturnValue(decision.promise);
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);

    const pending = startBatch(402, { message: 'Storage limit reached' }, '/files/refusal-batch-decline');
    await vi.waitFor(() => expect(mockDeleteDialog).toHaveBeenCalledTimes(1));

    decision.resolve(false);

    await expect(Promise.all(pending)).resolves.toEqual([true, true, true, true, true]);
    expect(mockDeleteDialog).toHaveBeenCalledTimes(1);
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('asks once for a parallel 406 trial batch and opens a single finish-trial tab', async () => {
    const decision = deferred<boolean>();
    mockDeleteDialog.mockReturnValue(decision.promise);
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);

    const pending = startBatch(406, {}, '/files/refusal-batch-trial');
    await vi.waitFor(() => expect(mockDeleteDialog).toHaveBeenCalledTimes(1));

    decision.resolve(true);

    await expect(Promise.all(pending)).resolves.toEqual([false, false, false, false, false]);
    expect(mockDeleteDialog).toHaveBeenCalledTimes(1);
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(openSpy).toHaveBeenCalledWith('/billing?finishTrial=true', '_blank');
  });

  it('prompts again for a later refusal once the batch decision has settled', async () => {
    mockDeleteDialog.mockResolvedValue(false);
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);

    await Promise.all(
      startBatch(402, { message: 'Storage limit reached' }, '/files/refusal-batch-later')
    );
    expect(mockDeleteDialog).toHaveBeenCalledTimes(1);

    const later = await capturedAfterRequest(
      '/files/refusal-batch-later-2',
      { method: 'POST' },
      makeResponse(402, {}, { message: 'Storage limit reached' })
    );

    expect(later).toBe(true);
    expect(mockDeleteDialog).toHaveBeenCalledTimes(2);
    expect(openSpy).not.toHaveBeenCalled();
  });
});
