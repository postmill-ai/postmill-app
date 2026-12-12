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
});
