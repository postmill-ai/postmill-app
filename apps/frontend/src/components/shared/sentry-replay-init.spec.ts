import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sentryInit = vi.hoisted(() => vi.fn());
const replayIntegration = vi.hoisted(() =>
  vi.fn((options: Record<string, any>) => ({ name: 'Replay', options }))
);

vi.mock('@sentry/nextjs', () => ({
  init: sentryInit,
  browserTracingIntegration: vi.fn(() => ({})),
  browserProfilingIntegration: vi.fn(() => ({})),
  replayIntegration,
  feedbackIntegration: vi.fn(() => ({})),
  replayCanvasIntegration: vi.fn(() => ({})),
  consoleLoggingIntegration: vi.fn(() => ({})),
}));

import {
  initializeSentryClient,
  shouldRecordSentryReplay,
} from '@postmill-ai/react/sentry/initialize.sentry.client';

const initialize = () => {
  initializeSentryClient('production', 'https://public@sentry.test/123');
  expect(replayIntegration).toHaveBeenCalledOnce();
  return replayIntegration.mock.calls[0][0];
};

describe('frontend Sentry Replay privacy', () => {
  beforeEach(() => {
    sentryInit.mockClear();
    replayIntegration.mockClear();
  });

  afterEach(() => {
    window.history.replaceState({}, '', '/');
  });

  it('masks all replay text and inputs', () => {
    const options = initialize();

    expect(options.maskAllText).toBe(true);
    expect(options.maskAllInputs).toBe(true);
    expect(options.beforeAddRecordingEvent).toBeTypeOf('function');
  });

  it.each([
    '/integrations/social/facebook?code=oauth-code&state=oauth-state',
    '/auth?code=login-code&state=login&provider=GOOGLE',
    '/settings?code=shortlink-code&state=shortlink-state',
    '/settings/templates/callback?code=store-code&state=store-state',
    '/auth/activate/activation-jwt',
    '/auth/forgot/reset-token',
    '/auth/verify-email/verification-jwt',
  ])('does not record credential callback page loads (%s)', (url) => {
    window.history.replaceState({}, '', url);

    initializeSentryClient('production', 'https://public@sentry.test/123');

    expect(sentryInit).toHaveBeenCalledOnce();
    expect(replayIntegration).not.toHaveBeenCalled();
    expect(
      shouldRecordSentryReplay(
        window.location.pathname,
        window.location.search
      )
    ).toBe(false);
  });

  it('records a page load whose query has no credential parameter', () => {
    window.history.replaceState({}, '', '/launches?week=3');

    initializeSentryClient('production', 'https://public@sentry.test/123');

    expect(sentryInit).toHaveBeenCalledOnce();
    expect(replayIntegration).toHaveBeenCalledOnce();
    expect(shouldRecordSentryReplay('/launches', '?week=3')).toBe(true);
    expect(shouldRecordSentryReplay('/posts')).toBe(true);
    expect(shouldRecordSentryReplay('/auth/activate')).toBe(true);
    expect(shouldRecordSentryReplay('/auth/forgot')).toBe(true);
  });

  it('redacts OAuth code/state query values from recording frames', () => {
    const { beforeAddRecordingEvent } = initialize();
    const frame = beforeAddRecordingEvent({
      type: 5,
      timestamp: 1,
      data: {
        tag: 'performanceSpan',
        payload: {
          op: 'navigation.push',
          description:
            'https://app.example.test/integrations/social/facebook?code=oauth-code&state=oauth-state&keep=1',
          startTimestamp: 1,
          endTimestamp: 1,
          data: {
            previous: '/posts?token=raw-token&page=2',
          },
        },
      },
    });

    expect(frame.data.payload.description).toBe(
      'https://app.example.test/integrations/social/facebook?code=[REDACTED]&state=[REDACTED]&keep=1'
    );
    expect(frame.data.payload.data.previous).toBe(
      '/posts?token=[REDACTED]&page=2'
    );
    expect(JSON.stringify(frame)).not.toContain('oauth-code');
    expect(JSON.stringify(frame)).not.toContain('oauth-state');
    expect(JSON.stringify(frame)).not.toContain('raw-token');
  });
});
