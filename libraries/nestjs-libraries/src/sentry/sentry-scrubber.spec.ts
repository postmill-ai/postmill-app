import { describe, expect, it } from 'vitest';
import { scrubEvent } from './sentry-scrubber';

const eventWithHeaders = (headers: Record<string, string>, type = 'event') => ({
  type,
  request: { url: 'https://app.example.test/api/v1/posts', headers },
});

describe('scrubEvent', () => {
  it.each([
    ['pm_live_1234567890'],
    ['pos_1234567890'],
  ])('redacts lowercase authorization header %s in error events', (credential) => {
    const event = scrubEvent(eventWithHeaders({ authorization: credential }));

    expect(event.request.headers.authorization).toBe('[REDACTED]');
    expect(JSON.stringify(event)).not.toContain(credential);
  });

  it.each([
    'authorization',
    'Authorization',
    'AUTHORIZATION',
  ])('redacts the authorization header regardless of casing (%s)', (header) => {
    const credential = 'pm_live_case_sensitive_secret';
    const event = scrubEvent(eventWithHeaders({ [header]: credential }));

    expect(event.request.headers[header]).toBe('[REDACTED]');
    expect(JSON.stringify(event)).not.toContain(credential);
  });

  it('redacts lowercase authorization on transaction events', () => {
    const credential = 'pos_transaction_secret';
    const event = scrubEvent(
      eventWithHeaders({ authorization: credential }, 'transaction')
    );

    expect(event.request.headers.authorization).toBe('[REDACTED]');
    expect(JSON.stringify(event)).not.toContain(credential);
  });

  it('matches other sensitive fields case-insensitively in bodies and extras', () => {
    const event = scrubEvent({
      type: 'event',
      request: {
        headers: { 'content-type': 'application/json', Cookie: 'session=secret' },
        data: JSON.stringify({
          APIKEY: 'key-in-body',
          AccessToken: 'token-in-body',
          password: 'password-in-body',
          keep: { value: 'visible' },
        }),
      },
      extra: {
        nested: {
          Authorization: 'header-in-extra',
          refresh_token: 'refresh-in-extra',
          other: 'visible',
        },
      },
    });

    expect(event.request.headers.Cookie).toBe('[REDACTED]');
    expect(event.request.headers['content-type']).toBe('application/json');
    expect(event.request.data).not.toContain('key-in-body');
    expect(event.request.data).not.toContain('token-in-body');
    expect(event.request.data).not.toContain('password-in-body');
    expect(event.request.data).toContain('visible');
    expect(event.extra.nested.Authorization).toBe('[REDACTED]');
    expect(event.extra.nested.refresh_token).toBe('[REDACTED]');
    expect(event.extra.nested.other).toBe('visible');
  });

  it('drops Inngest request bodies', () => {
    const event = scrubEvent({
      request: {
        url: 'https://app.example.test/api/inngest',
        headers: { 'x-inngest-signature': 'signature' },
        data: JSON.stringify({ secret: 'inngest-body' }),
      },
    });

    expect(event.request.data).toBeUndefined();
  });
});
