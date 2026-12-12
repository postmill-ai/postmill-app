import * as Sentry from '@sentry/nextjs';
import { scrubReplayEvent } from '@postmill-ai/helpers/sentry/scrubber';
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

// OAuth callbacks land on /integrations/social/<provider>?code=…&state=…
// Replay's rrweb meta event carries that raw URL and is not passed through
// `beforeAddRecordingEvent`, so skip recording this page load entirely. The
// next full page load starts a fresh Replay session.
export const shouldRecordSentryReplay = (pathname: string): boolean =>
  !/^\/integrations\/social\//.test(pathname);

export const initializeSentryClient = (environment: string, dsn: string) => {
  const replayEnabled =
    typeof window === 'undefined' ||
    shouldRecordSentryReplay(window.location.pathname);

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
              // never see them. Scrub OAuth code/state/token query values from
              // the navigation and resource frames here.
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
