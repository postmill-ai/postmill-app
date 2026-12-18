'use client';

import { ReactNode, useCallback } from 'react';
import { SWRConfig } from 'swr';
import { FetchWrapperComponent } from '@postmill-ai/helpers/utils/custom.fetch';
import type { FetchRequestInit } from '@postmill-ai/helpers/utils/custom.fetch.func';
import { deleteDialog } from '@postmill-ai/react/helpers/delete.dialog';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useReturnUrl } from '@postmill-ai/frontend/app/(app)/auth/return.url.component';
import { signOutUrl } from '@postmill-ai/frontend/lib/return-url';
import { useVariables } from '@postmill-ai/react/helpers/variable.context';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import {
  completeSsoPopup,
  isSsoPopupCallback,
  navigateAfterAuth,
  SSO_CLOSE_FALLBACK_MS,
} from '@postmill-ai/frontend/components/auth/sso-popup';
import { isBudgetRefusal } from '@postmill-ai/frontend/components/ai/ai-error-message';
import {
  clearNoWorkspaceMediaNotices,
  flushExpiredNoWorkspaceBatchNotices,
  flushNoWorkspaceSavedMedia,
  isNoWorkspaceBatchActive,
  isNoWorkspaceSaveBatchActive,
  markNoWorkspaceRedirectPending,
  navigateToNoWorkspace,
  shouldDeferNoWorkspaceRedirect,
} from '@postmill-ai/frontend/components/layout/no.workspace';
import { isPaymentRequiredError } from '@postmill-ai/frontend/components/layout/payment-required';
export default function LayoutContext(params: { children: ReactNode }) {
  if (params?.children) {
    // eslint-disable-next-line react/no-children-prop
    return <LayoutContextInner children={params.children} />;
  }
  return <></>;
}
export function setClientCookie(cname: string, cvalue: string, exdays: number) {
  if (typeof document === 'undefined') {
    return;
  }
  if (cname === 'auth') {
    window.location.href = signOutUrl(
      window.location.pathname,
      window.location.search
    );
    return;
  }
  const d = new Date();
  d.setTime(d.getTime() + exdays * 24 * 60 * 60 * 1000);
  const expires = 'expires=' + d.toUTCString();
  document.cookie = cname + '=' + cvalue + ';' + expires + ';path=/';
}
export const setCookie = setClientCookie;

// A throttled burst can fire dozens of 429s in a second (every in-flight SWR poll
// fails at once). The toaster shows one message at a time, so without a window the
// user would get a stuttering wall of identical toasts. Module scope, because
// afterRequest is rebuilt whenever its deps change.
const RATE_LIMIT_TOAST_WINDOW_MS = 15000;
let lastRateLimitToastAt = 0;

// The provider bridge (/provider/...) opts out of the global response handlers
// below (logout, billing, trial, rate limit, auth completion). Match the route,
// not the full URL: `/auth?returnUrl=<…/provider/…>` is the auth page and must
// still process the `reload` header, or signing in from the bridge leaves the
// page stuck on its loading state.
function isResponseHandlingExempt(pathname: string): boolean {
  return pathname.startsWith('/provider/');
}

// The payment dialog is a chokepoint, so it has to be idempotent per user action.
// One click can produce many 402s: an export loop posts one render per output, a
// paywalled page mounts several SWR resources at once, and SWR retries a failing
// loader. Concurrent responses share one pending decision/dialog, and a later
// response from the same endpoint is suppressed; each suppressed retry refreshes
// the window, so a retry budget longer than one window still cannot re-prompt.
// Module scope, like the 429 toast window above, because afterRequest is rebuilt
// whenever its deps change.
const PAYMENT_PROMPT_WINDOW_MS = 60000;
const promptedEndpoints = new Map<string, number>();

type RefusalGate = 'payment' | 'trial';

// A multi-file Transloadit batch persists each artifact through its own POST
// /files/save-media, all in parallel. An org over its hosting cap (or on trial)
// therefore gets one 402/406 per artifact at almost the same instant. Without
// coalescing, every response opens its own decision dialog and every acceptance
// opens another billing tab. Keep one pending decision per gate at module scope
// (afterRequest is rebuilt whenever its deps change) and put the billing-tab
// side effect inside that shared decision, so N waiters still produce one prompt
// and at most one tab.
const pendingRefusalDecisions = new Map<RefusalGate, Promise<boolean>>();

function decideRefusal(
  gate: RefusalGate,
  ask: () => Promise<boolean>
): Promise<boolean> {
  const pending = pendingRefusalDecisions.get(gate);
  if (pending) {
    return pending;
  }
  const decision = ask();
  pendingRefusalDecisions.set(gate, decision);
  const clear = () => {
    if (pendingRefusalDecisions.get(gate) === decision) {
      pendingRefusalDecisions.delete(gate);
    }
  };
  decision.then(clear, clear);
  return decision;
}

// Key by endpoint, not full URL: a retried or repeated request keeps the same
// path while its query string may differ (analytics windows, pagination cursors).
const paymentEndpointKey = (url: string) => url.split('?')[0];

const wasPaymentPrompted = (endpoint: string) => {
  const until = promptedEndpoints.get(endpoint) ?? 0;
  return until > Date.now();
};

const markPaymentPrompted = (endpoint: string) => {
  const now = Date.now();
  promptedEndpoints.set(endpoint, now + PAYMENT_PROMPT_WINDOW_MS);
  if (promptedEndpoints.size > 50) {
    for (const [key, until] of promptedEndpoints) {
      if (until <= now) promptedEndpoints.delete(key);
    }
  }
};

function LayoutContextInner(params: { children: ReactNode }) {
  const returnUrl = useReturnUrl();
  // useReturnUrl returns a fresh object per render, but its getAndClear member is a
  // stable useCallback — destructure it so afterRequest's deps stay stable.
  const { getAndClear: getAndClearReturnUrl } = returnUrl;
  const { backendUrl, isGeneral, isSecured } = useVariables();
  const t = useT();
  const toaster = useToaster();
  const afterRequest = useCallback(
    async (url: string, options: RequestInit, response: Response) => {
      if (
        typeof window !== 'undefined' &&
        isResponseHandlingExempt(window.location.pathname)
      ) {
        return true;
      }
      const logout =
        response?.headers?.get('logout') || response?.headers?.get('Logout');
      if (logout && !isSecured) {
        clearNoWorkspaceMediaNotices();
        setClientCookie('showorg', '', -10);
        setClientCookie('impersonate', '', -10);
        window.location.href = signOutUrl(
          window.location.pathname,
          window.location.search
        );
        return true;
      }
      const authAction = response?.headers?.get('onboarding')
        ? 'onboarding'
        : response?.headers?.get('reload')
          ? 'reload'
          : null;
      if (authAction) {
        if (isSsoPopupCallback()) {
          // Social sign-in running inside the login popup: hand the result to
          // the opener and close. Still here after a beat → this is the
          // user's own tab (close() ignored), land the normal way.
          completeSsoPopup({ action: authAction });
          window.setTimeout(() => {
            // close() took (window.closed flips synchronously) → nothing to do.
            if (window.closed) return;
            navigateAfterAuth(authAction, getAndClearReturnUrl);
          }, SSO_CLOSE_FALLBACK_MS);
          return true;
        }
        navigateAfterAuth(authAction, getAndClearReturnUrl);
        return true;
      }

      if (response.status === 403) {
        const error = await response
          .clone()
          .json()
          .then((body) => body?.error)
          .catch(() => null);
        if (error === 'NO_WORKSPACE') {
          // A batch that persists files one request at a time (media saves, a
          // Designer export) can have already written files when a later call
          // reports NO_WORKSPACE. Let that request settle so its caller can
          // confirm them, then route with a notice reporting what was saved.
          // The marker covers the batch's own requests; the batch-wide flag
          // covers any other request (e.g. the unread-count poll) that loses
          // the workspace at the same moment.
          if (
            shouldDeferNoWorkspaceRedirect(options) ||
            isNoWorkspaceBatchActive() ||
            isNoWorkspaceSaveBatchActive()
          ) {
            // A poll may be the only request that sees the lost workspace.
            // Record it so the settling batch still routes away.
            markNoWorkspaceRedirectPending();
            return true;
          }
          if (window.location.pathname !== '/no-workspace') {
            // A batch may have overrun its deferral bound while still holding
            // files that already reached the Files library. Record them now:
            // the redirect unloads the tab before the batch can settle.
            flushNoWorkspaceSavedMedia();
            flushExpiredNoWorkspaceBatchNotices();
            navigateToNoWorkspace();
          }
          return false;
        }
      }
      if (response.status === 401 || response?.headers?.get('logout')) {
        clearNoWorkspaceMediaNotices();
        if (!isSecured) {
          setClientCookie('showorg', '', -10);
          setClientCookie('impersonate', '', -10);
        }
        // Session expired or was revoked: remember the page that made the
        // failing request so sign-in can resume it (the proxy forwards this
        // return URL to /auth/login).
        window.location.href = signOutUrl(
          window.location.pathname,
          window.location.search
        );
      }
      if (response.status === 406) {
        await decideRefusal('trial', async () => {
          const finishTrial = await deleteDialog(
            t(
              'currently_on_trial_finish_to_use_feature',
              'You are currently on trial, in order to use the feature you must finish the trial'
            ),
            t('finish_the_trial_charge_me_now', 'Finish the trial, charge me now'),
            t('trial', 'Trial')
          );
          if (finishTrial) {
            window.open('/billing?finishTrial=true', '_blank');
          }
          return finishTrial;
        });
        return false;
      }

      if (response.status === 402) {
        if ((options as FetchRequestInit).suppressPaymentDialog) {
          return true;
        }
        const endpoint = paymentEndpointKey(url);
        const prompted = wasPaymentPrompted(endpoint);
        const decisionInFlight = pendingRefusalDecisions.has('payment');
        if (prompted && !decisionInFlight) {
          // Already surfaced for this user action (retry/loop/parallel panel).
          // Refresh the window so retries that outlive it still stay suppressed,
          // leave the body untouched for the caller, and do not re-prompt.
          markPaymentPrompted(endpoint);
          return true;
        }
        markPaymentPrompted(endpoint);
        const moveToBilling = await decideRefusal('payment', async () => {
          // Clone before reading so the caller can still report the server's
          // reason after the dialog is dismissed.
          const paymentMessage =
            (await response
              .clone()
              .json()
              .then((body) =>
                typeof body?.message === 'string' && body.message
                  ? body.message
                  : null
              )
              .catch(() => null)) ||
            t('upgrade_required', 'You need to upgrade to use this feature');
          const approved = await deleteDialog(
            t('payment_required_message', '{{message}}', {
              message: paymentMessage,
            }),
            t('move_to_billing', 'Move to billing'),
            t('payment_required', 'Payment Required')
          );
          if (approved) {
            // Only the request that owns the shared dialog opens a tab, so a
            // burst cannot open one /billing tab per response.
            window.open('/billing', '_blank');
          }
          return approved;
        });
        return !moveToBilling;
      }

      // Rate limited. Tell the user what happened instead of letting the caller
      // silently render an error/empty state — and never navigate: a 429 on a
      // background poll is not a reason to move someone off the page they're on.
      if (response.status === 429) {
        if ((options as FetchRequestInit).suppressRateLimitToast) {
          return true;
        }
        // An exhausted AI budget is also a 429, but it is an organization-state
        // refusal with its own message — the calling panel renders it. Toasting
        // "too many requests" here would contradict that and imply the user is
        // being throttled for making requests too quickly.
        const budgetRefusal = await response
          .clone()
          .json()
          .then((body) => isBudgetRefusal(body))
          .catch(() => false);
        if (budgetRefusal) {
          return true;
        }
        const now = Date.now();
        if (now - lastRateLimitToastAt > RATE_LIMIT_TOAST_WINDOW_MS) {
          lastRateLimitToastAt = now;
          const retryAfter = Number(response?.headers?.get('retry-after'));
          toaster.show(
            retryAfter > 0
              ? t(
                  'rate_limited_retry_after',
                  'Too many requests. Please try again in {{seconds}} seconds.',
                  { seconds: retryAfter }
                )
              : t(
                  'rate_limited',
                  'Too many requests. Please slow down and try again in a moment.'
                ),
            'warning'
          );
        }
        return true;
      }
      return true;
    },
    [t, isSecured, getAndClearReturnUrl, toaster]
  );
  return (
    // Bound SWR's retry loop app-wide. The default is unlimited exponential
    // retries, which keeps a saturated throttle bucket saturated. Per-hook
    // options still win over these context defaults. A handled 402 is not a
    // transient failure — retrying it only re-enters the payment dialog with the
    // paywall still in force — so loaders mark it and it never retries.
    <SWRConfig
      value={{
        errorRetryCount: 3,
        shouldRetryOnError: (error) => !isPaymentRequiredError(error),
      }}
    >
      <FetchWrapperComponent baseUrl={backendUrl} afterRequest={afterRequest}>
        {params?.children || <></>}
      </FetchWrapperComponent>
    </SWRConfig>
  );
}
