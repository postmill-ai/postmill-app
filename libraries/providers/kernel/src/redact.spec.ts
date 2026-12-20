import { describe, it, expect } from 'vitest';
import {
  redactErrorFields,
  redactSecrets,
  redactSecretsDeep,
  redactUrl,
} from './redact';

describe('redactSecrets', () => {
  it('redacts access_token and other secret query params', () => {
    const out = redactSecrets(
      'Outbound request to https://graph.threads.net/v1.0/123/threads?media_type=IMAGE&access_token=SECRET123&client_secret=CLIENT456 timed out'
    );
    expect(out).not.toContain('SECRET123');
    expect(out).not.toContain('CLIENT456');
    expect(out).toContain('access_token=[REDACTED]');
    expect(out).toContain('client_secret=[REDACTED]');
  });

  it('redacts JSON-shaped secret values', () => {
    const out = redactSecrets(
      '{"message":"nope","access_token":"SECRET123","client_secret":"CLIENT456"}'
    );
    expect(out).not.toContain('SECRET123');
    expect(out).not.toContain('CLIENT456');
    expect(out).toContain('access_token":"[REDACTED]"');
    expect(out).toContain('client_secret":"[REDACTED]"');
  });

  it('redacts Authorization bearer and basic header values', () => {
    expect(redactSecrets('Authorization: Bearer SECRET123')).toBe(
      'Authorization: Bearer [REDACTED]'
    );
    expect(redactSecrets('Authorization: Basic dXNlcjpwYXNz')).toBe(
      'Authorization: Basic [REDACTED]'
    );
    expect(
      redactSecrets('Proxy-Authorization: Bearer PROXYSECRET')
    ).toBe('Proxy-Authorization: Bearer [REDACTED]');
  });

  it('does not redact ordinary basic/bearer prose', () => {
    const input =
      'This is basic information about the release and a bearer of good news.';
    expect(redactSecrets(input)).toBe(input);
  });

  it('leaves ordinary failure messages intact', () => {
    expect(redactSecrets('Post text exceeds 500 characters limit')).toBe(
      'Post text exceeds 500 characters limit'
    );
    expect(redactSecrets('Error code: 500, key: value, basic plan')).toBe(
      'Error code: 500, key: value, basic plan'
    );
  });

  it('is idempotent and preserves existing redaction markers', () => {
    const once = redactSecrets(
      'Outbound request to https://graph.threads.net/v1.0/1/threads?access_token=SECRET123 timed out'
    );
    expect(once).toContain('access_token=[REDACTED]');
    expect(redactSecrets(once)).toBe(once);
    expect(redactSecrets(redactSecrets(redactSecrets(once)))).toBe(once);
  });

  it('redacts adjacent credentials after an existing marker', () => {
    const out = redactSecrets(
      'https://example.com/cb?access_token=[REDACTED]&token=ADJACENT&code=AUTHCODE&key=APIKEY'
    );
    expect(out).toBe(
      'https://example.com/cb?access_token=[REDACTED]&token=[REDACTED]&code=[REDACTED]&key=[REDACTED]'
    );
    expect(redactSecrets(out)).toBe(out);
  });

  it('restricts ambiguous short keys to structured query and JSON contexts', () => {
    const json = redactSecrets(
      '{"token":"SECRET123","key":"KEY456","code":"CODE789","sig":"SIG000"}'
    );
    expect(json).not.toContain('SECRET');
    expect(json).not.toContain('KEY456');
    expect(json).not.toContain('CODE789');
    expect(json).not.toContain('SIG000');

    const query = redactSecrets(
      'https://example.com/cb?token=SECRET123&key=KEY456&code=CODE789&sig=SIG000'
    );
    expect(query).not.toContain('SECRET');
    expect(query).not.toContain('KEY456');
    expect(query).not.toContain('CODE789');
    expect(query).not.toContain('SIG000');
  });
});

describe('redactSecretsDeep', () => {
  it('redacts nested strings without changing the payload shape', () => {
    const out = redactSecretsDeep({
      error:
        'timeout at https://example.com/x?access_token=SECRET123',
      nested: { list: ['https://example.com/cb?token=SECRET456', 7, null] },
    });
    expect(out).toEqual({
      error: 'timeout at https://example.com/x?access_token=[REDACTED]',
      nested: { list: ['https://example.com/cb?token=[REDACTED]', 7, null] },
    });
  });

  it('redacts credential-named properties including nested objects and arrays', () => {
    const out = redactSecretsDeep({
      postId: 'p1',
      title: 'Release notes',
      key: 'not-a-secret',
      code: 'E123',
      access_token: 'SECRET123',
      nested: {
        client_secret: 'SECRET456',
        credentials: { refresh_token: 'REFRESH789' },
        list: [{ apiKey: 'APIKEY000', label: 'safe' }],
      },
      authorization: { value: 'Bearer SECRET' },
      token: ['ARRAY_SECRET'],
    });

    const json = JSON.stringify(out);
    expect(json).not.toContain('SECRET');
    expect(json).not.toContain('APIKEY000');
    expect(json).not.toContain('REFRESH789');
    expect(json).not.toContain('Bearer SECRET');
    expect(out).toEqual({
      postId: 'p1',
      title: 'Release notes',
      key: 'not-a-secret',
      code: 'E123',
      access_token: '[REDACTED]',
      nested: {
        client_secret: '[REDACTED]',
        credentials: { refresh_token: '[REDACTED]' },
        list: [{ apiKey: '[REDACTED]', label: 'safe' }],
      },
      authorization: '[REDACTED]',
      token: '[REDACTED]',
    });
  });

  it('redacts fb_exchange_token and fbExchangeToken properties in nested objects', () => {
    const out = redactSecretsDeep({
      fb_exchange_token: 'SECRET',
      nested: { fbExchangeToken: 'SECRET2' },
      access_token: 'SECRET3',
    });

    expect(out).toEqual({
      fb_exchange_token: '[REDACTED]',
      nested: { fbExchangeToken: '[REDACTED]' },
      access_token: '[REDACTED]',
    });
    expect(JSON.stringify(out)).not.toContain('SECRET');
    expect(redactSecretsDeep(out)).toEqual(out);
  });

  it('is idempotent across repeated passes', () => {
    const once = redactSecretsDeep({
      error: 'timeout at https://example.com/x?access_token=SECRET123',
      access_token: 'SECRET456',
      nested: { client_secret: 'SECRET789' },
    });
    expect(redactSecretsDeep(once)).toEqual(once);
  });
});

describe('redactErrorFields', () => {
  it('redacts only provider-error fields and leaves user-authored fields untouched', () => {
    const prose = 'Use https://shop.example/?code=X password: y — Signature: Bob';
    const out = redactErrorFields({
      content: prose,
      authorName: 'Signature: Bob',
      replyMessage: 'password: y',
      signature: 'Bob',
      error:
        'Outbound request to https://graph.threads.net/v1.0/1/threads?access_token=SECRET123 timed out',
      nested: {
        errMessage: 'client_secret=SECRET456',
        content: prose,
      },
    });

    expect(out).toEqual({
      content: prose,
      authorName: 'Signature: Bob',
      replyMessage: 'password: y',
      signature: 'Bob',
      error:
        'Outbound request to https://graph.threads.net/v1.0/1/threads?access_token=[REDACTED] timed out',
      nested: {
        errMessage: 'client_secret=[REDACTED]',
        content: prose,
      },
    });
  });

  it('deep-redacts structured error values', () => {
    const out = redactErrorFields({
      error: {
        message: 'access_token=SECRET123',
        access_token: 'SECRET2',
        keep: 'plain',
      },
    });
    expect(out).toEqual({
      error: {
        message: 'access_token=[REDACTED]',
        access_token: '[REDACTED]',
        keep: 'plain',
      },
    });
  });

  it('redacts errorMessage, error_message, and other punctuation variants', () => {
    const out = redactErrorFields({
      errorMessage: 'Outbound request https://api.example/?access_token=SECRET123 timed out',
      error_message: 'client_secret=SECRET456',
      'Error-Message': 'api_key=SECRET789',
      errMessage: 'access_token=SECRET000',
      failureMessage: 'refresh_token=SECRET111',
      failure_error: 'password=SECRET222',
      content: 'errorMessage: keep user text password: y',
      errorDetails: 'keep unrelated field access_token=SECRET333',
    });

    expect(out).toEqual({
      errorMessage: 'Outbound request https://api.example/?access_token=[REDACTED] timed out',
      error_message: 'client_secret=[REDACTED]',
      'Error-Message': 'api_key=[REDACTED]',
      errMessage: 'access_token=[REDACTED]',
      failureMessage: 'refresh_token=[REDACTED]',
      failure_error: 'password=[REDACTED]',
      content: 'errorMessage: keep user text password: y',
      errorDetails: 'keep unrelated field access_token=SECRET333',
    });
  });
});

describe('redactUrl', () => {
  it('redacts credentials and secret query params', () => {
    const out = redactUrl('https://user:pass@example.com/path?access_token=SECRET123');
    expect(out).not.toContain('user');
    expect(out).not.toContain('pass');
    expect(out).not.toContain('SECRET123');
    expect(out).toContain('access_token=[REDACTED]');
    expect(redactUrl(out)).toBe(out);
  });
});
