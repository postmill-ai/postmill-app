import * as Sentry from '@sentry/nextjs';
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

export const initializeSentryClient = (environment: string, dsn: string) =>
  initializeSentryBasic(environment, dsn, {
    integrations: [
      // Add default integrations back
      Sentry.browserTracingIntegration(),
      Sentry.browserProfilingIntegration(),
      Sentry.replayIntegration({
        maskAllText: false,
        maskAllInputs: true,
      }),
      Sentry.feedbackIntegration({
        // Disable the injection of the default widget
        autoInject: false,
        showBranding: false,
        showName: false,
        showEmail: false,
        ...POSTMILL_FEEDBACK_THEME,
      }),
      Sentry.replayCanvasIntegration(),
    ],
    replaysSessionSampleRate: environment === 'development' ? 1.0 : 0.1,
    replaysOnErrorSampleRate: 1.0,

    profilesSampleRate: environment === 'development' ? 1.0 : 0.25,
  });
