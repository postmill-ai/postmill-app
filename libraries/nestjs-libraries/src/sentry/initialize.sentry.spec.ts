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

  it.each(['beforeSend', 'beforeSendTransaction'] as const)(
    'redacts MCP path API keys from %s events before delivery',
    (hook) => {
      const options = vi.mocked(Sentry.init).mock.calls[0][0]!;
      const handler = options[hook] as unknown as (
        event: any,
        hint: any
      ) => any;
      const scrubbed = handler(
        {
          type: 'transaction',
          transaction: 'GET /sse/SECRETKEY123',
          request: {
            url: 'https://app.example.test/message/SECRETKEY123?keep=visible',
          },
        },
        {}
      );

      expect(scrubbed.transaction).toBe('GET /sse/[REDACTED]');
      expect(scrubbed.request.url).toBe(
        'https://app.example.test/message/[REDACTED]?keep=visible'
      );
      expect(JSON.stringify(scrubbed)).not.toContain('SECRETKEY123');
    }
  );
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

  it('redacts the activation code on the /auth/activate request body', () => {
    const options = vi.mocked(Sentry.init).mock.calls[0][0]!;
    const scrubbed = options.beforeSend!(
      {
        type: 'event',
        request: {
          url: 'https://app.example.test/auth/activate',
          data: JSON.stringify({
            code: 'activation-token',
            datafast_visitor_id: 'visitor-1',
            keep: 'visible',
          }),
        },
      },
      {}
    );

    expect(JSON.parse(scrubbed!.request!.data!)).toEqual({
      code: '[REDACTED]',
      datafast_visitor_id: 'visitor-1',
      keep: 'visible',
    });
    expect(JSON.stringify(scrubbed)).not.toContain('activation-token');
  });

  it('redacts the password-reset token on the /auth/forgot-return request body', () => {
    const options = vi.mocked(Sentry.init).mock.calls[0][0]!;
    const scrubbed = options.beforeSend!(
      {
        type: 'event',
        request: {
          url: '/auth/forgot-return',
          data: JSON.stringify({ token: 'reset-token', keep: 'visible' }),
        },
      },
      {}
    );

    expect(JSON.parse(scrubbed!.request!.data!)).toEqual({
      token: '[REDACTED]',
      keep: 'visible',
    });
    expect(JSON.stringify(scrubbed)).not.toContain('reset-token');
  });

  it('redacts the activation token in the Referer of the /auth/activate request', () => {
    const options = vi.mocked(Sentry.init).mock.calls[0][0]!;
    const scrubbed = options.beforeSend!(
      {
        type: 'event',
        request: {
          url: '/auth/activate',
          headers: {
            referer: 'https://app.example.test/auth/activate/activation-jwt',
          },
          data: JSON.stringify({ code: 'activation-token' }),
        },
      },
      {}
    );

    expect(scrubbed!.request!.headers!.referer).toBe(
      'https://app.example.test/auth/activate/[REDACTED]'
    );
    expect(JSON.stringify(scrubbed)).not.toContain('activation-jwt');
    expect(JSON.stringify(scrubbed)).not.toContain('activation-token');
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
    expect(scrubbed!.attributes!['http.url']).toBe(
      'https://app.example.test/callback?code=[REDACTED]&keep=visible'
    );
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

    expect(scrubbed!.data!.url).toBe(
      'https://app.example.test/auth/callback?code=[REDACTED]&state=[REDACTED]'
    );
  });

  it('redacts OAuth query secrets from transaction trace and span data', () => {
    const options = vi.mocked(Sentry.init).mock.calls[0][0]!;
    const scrubbed = options.beforeSendTransaction!(
      {
        type: 'transaction',
        contexts: {
          trace: {
            data: {
              'http.target': '/auth/callback?code=abc&state=def&keep=visible',
              'http.query': 'code=abc&state=def&keep=visible',
              url: 'https://app.example.test/auth/callback?code=abc&state=def',
              'url.full':
                'https://app.example.test/auth/callback?code=abc&state=def',
              'http.url':
                'https://app.example.test/auth/callback?code=abc&state=def',
            },
          },
        },
        spans: [
          {
            data: {
              'http.target': '/auth/callback?code=abc&state=def',
              'http.query': 'code=abc&state=def&keep=visible',
              url: 'https://app.example.test/auth/callback?code=abc&state=def',
              'url.full':
                'https://app.example.test/auth/callback?code=abc&state=def',
              'url.query': '?code=abc&state=def&keep=visible',
              'http.url':
                'https://app.example.test/auth/callback?code=abc&state=def',
            },
          },
        ],
      },
      {}
    );

    const serialized = JSON.stringify(scrubbed);
    expect(serialized).not.toContain('code=abc');
    expect(serialized).not.toContain('state=def');
    expect(serialized).toContain('[REDACTED]');
    expect(serialized).toContain('keep=visible');
  });
});
