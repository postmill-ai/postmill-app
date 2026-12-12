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
