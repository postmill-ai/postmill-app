import * as Sentry from '@sentry/nextjs';
import { makeFetchTransport } from '@sentry/browser';
import {
  scrubBreadcrumb,
  scrubEvent,
  scrubLog,
} from '@postmill-ai/helpers/sentry/scrubber';
import { makeEpureTransport } from './epure-transport';

export const initializeSentryBasic = (
  environment: string,
  dsn: string,
  extension: any,
  createTransport = makeFetchTransport
) => {
  if (!dsn) {
    return;
  }

  const tracesRateOverride = parseFloat(
    process.env.NEXT_PUBLIC_SENTRY_TRACES_SAMPLE_RATE ?? ''
  );
  const tracesSampleRate =
    environment === 'development'
      ? 1.0
      : Number.isFinite(tracesRateOverride) &&
          tracesRateOverride >= 0 &&
          tracesRateOverride <= 1
        ? tracesRateOverride
        : 0.25;

  const ignorePatterns = [
    /^signal is aborted without reason$/i,
    /^Failed to fetch$/,
    /^Failed to fetch .*/i,
    /^Load failed$/i,
    /^Load failed .*/i,
    /^NetworkError when attempting to fetch resource\.$/i,
    /^NetworkError when attempting to fetch resource\. .*/i,
  ];

  const epureDsn = process.env.NEXT_PUBLIC_EPURE_DSN;
  const transport = makeEpureTransport({
    sentryDsn: dsn,
    epureDsn,
    createTransport,
  });
  if (epureDsn && !transport) {
    console.warn('Epure DSN is invalid; using Sentry only.');
  }

  try {
    Sentry.init({
      initialScope: {
        tags: {
          service: 'frontend',
          component: 'nextjs',
          replaysEnabled: 'true',
        },
        contexts: {
          app: {
            name: 'Postmill Frontend',
            version: process.env.NEXT_PUBLIC_APP_VERSION || '0.0.0',
          },
        },
      },
      integrations: [
        Sentry.consoleLoggingIntegration({ levels: ['warn', 'error'] }),
      ],
      environment: environment || 'development',
      spotlight: process.env.SENTRY_SPOTLIGHT === '1',
      dsn,
      transport,
      sendDefaultPii: false,
      ...extension,
      debug: environment === 'development',
      tracesSampleRate,

      beforeSend(event, hint) {
        if (event.exception && event.exception.values) {
          for (const exception of event.exception.values) {
            if (exception.value) {
              for (const pattern of ignorePatterns) {
                if (pattern.test(exception.value)) {
                  return null; // Ignore the event
                }
              }
            }
          }

          // If there's an exception and an event id, present the user report dialog.
          if (event.event_id) {
            // Only attempt to show the dialog in a browser environment.
            if (typeof window !== 'undefined' && window.document) {
              // Dynamically import the package that exports showReportDialog to avoid
              // bundler errors when this shared lib is used in non-browser builds.
              import('@sentry/react')
                .then((mod) => {
                  try {
                    mod.showReportDialog({ eventId: event.event_id });
                  } catch (err) {
                     
                    console.error('Sentry.showReportDialog failed:', err);
                  }
                })
                .catch((importErr) => {
                   
                  console.error('Failed to import @sentry/react for report dialog:', importErr);
                });
            }
          }
        }

        return scrubEvent(event); // Send the scrubbed event to Sentry
      },

      beforeSendTransaction(event) {
        return scrubEvent(event);
      },

      beforeSendLog(log) {
        return scrubLog(log);
      },

      beforeBreadcrumb(breadcrumb) {
        return scrubBreadcrumb(breadcrumb);
      },
    });
  } catch (err) {
    // Log initialization errors
     
    console.error('Sentry.init failed:', err);
  }
};
