import { render } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import {
  NO_WORKSPACE_SAVE_BATCH_MAX_DEFERRAL_MS,
  beginNoWorkspaceSaveBatch,
  consumeNoWorkspaceRedirectPending,
  endNoWorkspaceSaveBatch,
  isNoWorkspaceSaveBatchActive,
  renewNoWorkspaceSaveBatchDeferral,
} from '@postmill-ai/frontend/components/layout/no.workspace';

const mockShow = vi.fn();
const mockDeleteDialog = vi.fn();
const mockNavigateToNoWorkspace = vi.hoisted(() => vi.fn());

// afterRequest is handed to FetchWrapperComponent; capture it so the tests can drive it
// with synthetic responses instead of standing up a real fetch.
let capturedAfterRequest: (
  url: string,
  options: RequestInit,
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
    while (isNoWorkspaceSaveBatchActive()) {
      endNoWorkspaceSaveBatch();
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
