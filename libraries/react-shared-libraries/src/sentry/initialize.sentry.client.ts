import * as Sentry from '@sentry/nextjs';
import {
  scrubReplayEvent,
  scrubUrl,
} from '@postmill-ai/helpers/sentry/scrubber';
import { initializeSentryBasic } from '@postmill-ai/react/sentry/initialize.sentry.next.basic';

export const POSTMILL_FEEDBACK_THEME = {
  themeLight: {
    background: '#ffffff',
    foreground: '#0e0e0e',
    accentBackground: '#2b5cd3',
    accentForeground: '#ffffff',
    outline: '1px solid #2b5cd3',
  },
  themeDark: {
    background: '#1a1919',
    foreground: '#ffffff',
    accentBackground: '#2b5cd3',
    accentForeground: '#ffffff',
    outline: '1px solid #6d95ec',
  },
} as const;

// OAuth, activation and reset callbacks land as full page loads that carry a
// one-time secret. Query-borne secrets: /integrations/social/<provider>, /auth,
// /settings and /settings/templates/callback all use ?code=…&state=…. Path-borne
// secrets: the activation link `/auth/activate/<jwt>`, the password-reset link
// `/auth/forgot/<token>`, and the email-verification link
// `/auth/verify-email/<jwt>` (see auth.service.ts). Replay's rrweb meta event
// and `replay_event.urls` carry that raw URL without passing through
// `beforeAddRecordingEvent`, so skip recording the page load entirely. Reuse
// the shared credential list via `scrubUrl` rather than keeping a second list.
// The next full page load starts a fresh Replay session.
export const shouldRecordSentryReplay = (
  pathname: string,
  search = ''
): boolean =>
  !/^\/(?:integrations\/social|auth\/(?:activate|forgot|verify-email))\//.test(pathname) &&
  scrubUrl(search) === search;

export const initializeSentryClient = (environment: string, dsn: string) => {
  const replayEnabled =
    typeof window === 'undefined' ||
    shouldRecordSentryReplay(
      window.location.pathname,
      window.location.search
    );

  return initializeSentryBasic(environment, dsn, {
    integrations: [
      // Add default integrations back
      Sentry.browserTracingIntegration(),
      Sentry.browserProfilingIntegration(),
      ...(replayEnabled
        ? [
            Sentry.replayIntegration({
              // Mask every text node and input: replays must never carry API
              // keys, OAuth codes or other secrets rendered on the page
              // (Settings → Developers shows a `pm_live_…` key in a <code>).
              maskAllText: true,
              maskAllInputs: true,
              // Replay frames are not events, so beforeSend/beforeBreadcrumb
              // never see them. Scrub credential and signed-URL query values
              // from the navigation, resource and breadcrumb frames here.
              beforeAddRecordingEvent: scrubReplayEvent,
            }),
          ]
        : []),
      Sentry.feedbackIntegration({
        // Disable the injection of the default widget
        autoInject: false,
        showBranding: false,
        showName: false,
        showEmail: false,
        ...POSTMILL_FEEDBACK_THEME,
      }),
      ...(replayEnabled ? [Sentry.replayCanvasIntegration()] : []),
    ],
    replaysSessionSampleRate: environment === 'development' ? 1.0 : 0.1,
    replaysOnErrorSampleRate: 1.0,

    profilesSampleRate: environment === 'development' ? 1.0 : 0.25,
  });
};
