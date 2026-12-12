import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@sentry/nestjs', () => ({
  init: vi.fn(),
  makeNodeTransport: vi.fn(),
  consoleLoggingIntegration: vi.fn(() => ({})),
  openAIIntegration: vi.fn(() => ({})),
}));
vi.mock('@sentry/profiling-node', () => ({
  nodeProfilingIntegration: vi.fn(() => ({})),
}));

import * as Sentry from '@sentry/nestjs';
import { initializeSentry } from './initialize.sentry';

const event = () => ({
  type: 'event',
  request: { headers: { authorization: 'pm_live_lowercase_secret' } },
});

describe('initializeSentry callbacks', () => {
  const originalDsn = process.env.NEXT_PUBLIC_SENTRY_DSN;

  beforeEach(() => {
    process.env.NEXT_PUBLIC_SENTRY_DSN = 'https://public@sentry.test/1';
    vi.mocked(Sentry.init).mockClear();
    initializeSentry('backend');
  });

  afterEach(() => {
    if (originalDsn === undefined) delete process.env.NEXT_PUBLIC_SENTRY_DSN;
    else process.env.NEXT_PUBLIC_SENTRY_DSN = originalDsn;
  });

  it('redacts lowercase authorization in error events before delivery', () => {
    const options = vi.mocked(Sentry.init).mock.calls[0][0]!;
    const scrubbed = options.beforeSend!(event(), {});

    expect(scrubbed!.request!.headers!.authorization).toBe('[REDACTED]');
    expect(JSON.stringify(scrubbed)).not.toContain('pm_live_lowercase_secret');
  });

  it('redacts lowercase authorization in transaction events before delivery', () => {
    const options = vi.mocked(Sentry.init).mock.calls[0][0]!;
    const scrubbed = options.beforeSendTransaction!(event(), {});

    expect(scrubbed!.request!.headers!.authorization).toBe('[REDACTED]');
    expect(JSON.stringify(scrubbed)).not.toContain('pm_live_lowercase_secret');
  });

  it('redacts OAuth code and state in the channel-connect request body', () => {
    const options = vi.mocked(Sentry.init).mock.calls[0][0]!;
    const scrubbed = options.beforeSend!(
      {
        type: 'event',
        request: {
          url: 'https://app.example.test/integrations/social/x/connect',
          data: JSON.stringify({
            code: 'oauth-code',
            state: 'oauth-state',
            keep: 'visible',
          }),
        },
      },
      {}
    );

    expect(JSON.parse(scrubbed!.request!.data!)).toEqual({
      code: '[REDACTED]',
      state: '[REDACTED]',
      keep: 'visible',
    });
    expect(JSON.stringify(scrubbed)).not.toContain('oauth-code');
    expect(JSON.stringify(scrubbed)).not.toContain('oauth-state');
  });

  it('keeps a body field named code on non-OAuth routes', () => {
    const options = vi.mocked(Sentry.init).mock.calls[0][0]!;
    const scrubbed = options.beforeSend!(
      {
        type: 'event',
        request: {
          url: '/integrations/provider/x/settings',
          data: JSON.stringify({ code: 'validation_error', keep: 'visible' }),
        },
      },
      {}
    );

    expect(JSON.parse(scrubbed!.request!.data!)).toEqual({
      code: 'validation_error',
      keep: 'visible',
    });
  });

  it('redacts prefixed password fields in the reset-confirm request body', () => {
    const options = vi.mocked(Sentry.init).mock.calls[0][0]!;
    const scrubbed = options.beforeSend!(
      {
        type: 'event',
        request: {
          url: '/auth/forgot-return',
          data: JSON.stringify({
            password: 'password-value',
            repeatPassword: 'repeat-password-value',
            keep: 'visible',
          }),
        },
      },
      {}
    );

    expect(JSON.parse(scrubbed!.request!.data!)).toEqual({
      password: '[REDACTED]',
      repeatPassword: '[REDACTED]',
      keep: 'visible',
    });
    expect(JSON.stringify(scrubbed)).not.toContain('repeat-password-value');
  });

  it('redacts prefixed password fields on the change-password route', () => {
    const options = vi.mocked(Sentry.init).mock.calls[0][0]!;
    const scrubbed = options.beforeSend!(
      {
        type: 'event',
        request: {
          url: '/users/change-password',
          data: JSON.stringify({
            currentPassword: 'current-password-value',
            newPassword: 'new-password-value',
            keep: 'visible',
          }),
        },
      },
      {}
    );

    expect(JSON.parse(scrubbed!.request!.data!)).toEqual({
      currentPassword: '[REDACTED]',
      newPassword: '[REDACTED]',
      keep: 'visible',
    });
    expect(JSON.stringify(scrubbed)).not.toContain('current-password-value');
    expect(JSON.stringify(scrubbed)).not.toContain('new-password-value');
  });

  it('redacts tokens in log messages and attributes before delivery', () => {
    const options = vi.mocked(Sentry.init).mock.calls[0][0]!;
    const log = {
      level: 'error' as const,
      message:
        'OAuth callback failed Authorization: Bearer pm_live_log_secret at https://app.example.test/callback?code=oauth-code&state=oauth-state',
      attributes: {
        'x-api-key': 'pm_live_attribute_secret',
        'http.url':
          'https://app.example.test/callback?code=attribute-code&keep=visible',
      },
    };

    const scrubbed = options.beforeSendLog!(log);

    expect(scrubbed!.message).not.toContain('pm_live_log_secret');
    expect(scrubbed!.message).not.toContain('oauth-code');
    expect(scrubbed!.message).not.toContain('oauth-state');
    expect(scrubbed!.message).toContain('[REDACTED]');
    expect(scrubbed!.attributes!['x-api-key']).toBe('[REDACTED]');
    expect(scrubbed!.attributes!['http.url']).not.toContain('attribute-code');
    expect(scrubbed!.attributes!['http.url']).toContain('keep=visible');
  });

  it('redacts query secrets from breadcrumb URLs before delivery', () => {
    const options = vi.mocked(Sentry.init).mock.calls[0][0]!;
    const scrubbed = options.beforeBreadcrumb!(
      {
        category: 'fetch',
        data: {
          url: 'https://app.example.test/auth/callback?code=oauth-code&state=oauth-state',
        },
      },
      {}
    );

    expect(scrubbed!.data!.url).not.toContain('oauth-code');
    expect(scrubbed!.data!.url).not.toContain('oauth-state');
    expect(scrubbed!.data!.url).toContain('[REDACTED]');
  });
});
