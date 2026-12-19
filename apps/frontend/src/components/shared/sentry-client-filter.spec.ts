import { beforeEach, describe, expect, it, vi } from 'vitest';
import { initializeSentryBasic } from '@postmill-ai/react/sentry/initialize.sentry.next.basic';

const sentryInit = vi.hoisted(() => vi.fn());

vi.mock('@sentry/nextjs', () => ({
  init: sentryInit,
  consoleLoggingIntegration: vi.fn(),
}));

const exceptionEvent = (type: string, value: string) => ({
  exception: { values: [{ type, value }] },
});

const initCallbacks = () => {
  initializeSentryBasic(
    'production',
    'https://public@sentry.test/123',
    {}
  );
  expect(sentryInit).toHaveBeenCalledOnce();
  return sentryInit.mock.calls[0][0];
};

const beforeSend = () => initCallbacks().beforeSend;

describe('frontend Sentry exception filtering', () => {
  beforeEach(() => {
    sentryInit.mockReset();
  });

  it('drops the confirmed navigation cancellation signature', () => {
    const event = exceptionEvent('AbortError', 'signal is aborted without reason');
    expect(beforeSend()(event, {})).toBeNull();
  });

  it('keeps existing network-noise filtering', () => {
    const event = exceptionEvent('TypeError', 'Failed to fetch');
    expect(beforeSend()(event, {})).toBeNull();
  });

  it.each([
    ['AbortError', 'The operation failed for another reason'],
    ['Error', 'Upload failed: signal is aborted without reason'],
    ['TypeError', 'Unexpected application failure'],
  ])('keeps unrelated %s exceptions', (type, value) => {
    const event = exceptionEvent(type, value);
    expect(beforeSend()(event, {})).toBe(event);
  });

  it('redacts auth, refresh_token and cookie data from events', () => {
    const auth = 'raw-auth-jwt';
    const refresh = 'raw-refresh-token';
    const event = {
      request: {
        url: 'https://app.example.test/api?access_token=raw-query-token&keep=1',
        headers: {
          cookie: `auth=${auth}; refresh_token=${refresh}`,
          authorization: `Bearer ${auth}`,
        },
        cookies: { auth, refresh_token: refresh },
        data: JSON.stringify({ auth, refresh_token: refresh, keep: 'visible' }),
      },
      extra: { refresh_token: refresh, nested: { auth } },
    };

    const scrubbed = beforeSend()(event, {});

    expect(scrubbed.request.headers.cookie).toBe('[REDACTED]');
    expect(scrubbed.request.headers.authorization).toBe('[REDACTED]');
    expect(scrubbed.request.cookies).toBe('[REDACTED]');
    expect(scrubbed.request.url).toBe(
      'https://app.example.test/api?access_token=[REDACTED]&keep=1'
    );
    expect(scrubbed.request.data).toContain('visible');
    expect(scrubbed.extra.refresh_token).toBe('[REDACTED]');
    expect(scrubbed.extra.nested.auth).toBe('[REDACTED]');
    expect(JSON.stringify(scrubbed)).not.toContain(auth);
    expect(JSON.stringify(scrubbed)).not.toContain(refresh);
    expect(JSON.stringify(scrubbed)).not.toContain('raw-query-token');
  });

  it('redacts sensitive query parameters in breadcrumb URLs', () => {
    const breadcrumb = initCallbacks().beforeBreadcrumb({
      category: 'fetch',
      data: {
        url: 'https://app.example.test/api?token=raw-breadcrumb-token&keep=1',
        method: 'GET',
      },
    });

    expect(breadcrumb.data.url).toBe(
      'https://app.example.test/api?token=[REDACTED]&keep=1'
    );
    expect(breadcrumb.data.method).toBe('GET');
  });

  it('redacts tokens in log messages and attributes', () => {
    const log = initCallbacks().beforeSendLog({
      level: 'error',
      message: 'request failed token=raw-log-token',
      attributes: {
        'x-api-key': 'raw-log-key',
        'http.url':
          'https://app.example.test/api?access_token=raw-log-query&keep=1',
      },
    });

    expect(log.message).not.toContain('raw-log-token');
    expect(log.message).toContain('[REDACTED]');
    expect(log.attributes['x-api-key']).toBe('[REDACTED]');
    expect(log.attributes['http.url']).not.toContain('raw-log-query');
    expect(log.attributes['http.url']).toContain('keep=1');
  });
});
