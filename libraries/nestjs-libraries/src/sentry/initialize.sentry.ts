import * as Sentry from '@sentry/nestjs';
import { nodeProfilingIntegration } from '@sentry/profiling-node';
import { capitalize } from 'lodash';
import { Logger } from '@nestjs/common';
import { isAbortedRequestEvent } from './aborted-request';
import { makeEpureTransport } from './epure-transport';
import { scrubEvent, scrubRequestBody } from './sentry-scrubber';

const logger = new Logger('Sentry');

export const initializeSentry = (appName: string, allowLogs = false) => {
  if (process.env.DEV_DISABLE_SENTRY === 'true' || process.env.DEV_DISABLE_SENTRY === '1') {
    return null;
  }

  if (!process.env.NEXT_PUBLIC_SENTRY_DSN) {
    return null;
  }

  const isDev = process.env.NODE_ENV === 'development';
  const profilingEnabled = process.env.SENTRY_PROFILING === '1' || !isDev;

  const tracesRateOverride = parseFloat(process.env.SENTRY_TRACES_SAMPLE_RATE ?? '');
  const tracesSampleRate = isDev
    ? 1.0
    : Number.isFinite(tracesRateOverride) &&
        tracesRateOverride >= 0 &&
        tracesRateOverride <= 1
      ? tracesRateOverride
      : 0.2;

  const epureDsn = process.env.EPURE_DSN;
  const transport = makeEpureTransport({
    sentryDsn: process.env.NEXT_PUBLIC_SENTRY_DSN,
    epureDsn,
    createTransport: (options) => Sentry.makeNodeTransport(options),
  });
  if (epureDsn && !transport) {
    logger.warn('Epure DSN is invalid; using Sentry only.');
  }

  try {
    Sentry.init({
      initialScope: {
        tags: {
          service: appName,
          component: 'nestjs',
        },
        contexts: {
          app: {
            name: `Postmill ${capitalize(appName)}`,
          },
        },
      },
      environment: process.env.NODE_ENV || 'development',
      dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,
      transport,
      spotlight: process.env.SENTRY_SPOTLIGHT === '1',
      integrations: [
        // Profiling is opt-in in development to avoid the CPU/memory overhead of
        // @sentry/profiling-node on every local boot. Production keeps it enabled.
        ...(profilingEnabled ? [nodeProfilingIntegration()] : []),
        ...(allowLogs
          ? [Sentry.consoleLoggingIntegration({ levels: ['warn', 'error'] })]
          : []),
        Sentry.openAIIntegration({
          recordInputs: false,
          recordOutputs: false,
        }),
      ],
      tracesSampleRate,
      enableLogs: true,

      // Profiling
      profileSessionSampleRate: profilingEnabled ? (isDev ? 1.0 : 0.1) : 0,
      profileLifecycle: 'trace',

      beforeSend(event, hint) {
        const original = hint?.originalException as
          | { type?: string; code?: string }
          | undefined;
        if (isAbortedRequestEvent(original, event.exception?.values)) return null;
        return scrubEvent(event);
      },

      beforeSendTransaction(event, _hint) {
        return scrubEvent(event);
      },

      beforeBreadcrumb(breadcrumb, _hint) {
        if (breadcrumb.data) {
          breadcrumb.data = scrubRequestBody(breadcrumb.data);
        }
        if (breadcrumb.message) {
          breadcrumb.message = breadcrumb.message.length > 500
            ? breadcrumb.message.slice(0, 500)
            : breadcrumb.message;
        }
        return breadcrumb;
      },
    });
  } catch (err) {
    logger.error(
      `Failed to initialize Sentry: ${(err as Error)?.message ?? String(err)}`
    );
  }
  return true;
};
