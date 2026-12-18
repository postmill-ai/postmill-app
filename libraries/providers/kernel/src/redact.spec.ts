import { describe, it, expect } from 'vitest';
import { redactSecrets, redactSecretsDeep, redactUrl } from './redact';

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
    expect(out).toContain('[REDACTED]');
  });

  it('redacts Authorization bearer and basic header values', () => {
    expect(redactSecrets('Authorization: Bearer SECRET123')).not.toContain('SECRET123');
    expect(redactSecrets('Authorization: Basic dXNlcjpwYXNz')).not.toContain('dXNlcjpwYXNz');
  });

  it('leaves ordinary failure messages intact', () => {
    expect(redactSecrets('Post text exceeds 500 characters limit')).toBe(
      'Post text exceeds 500 characters limit'
    );
  });
});

describe('redactSecretsDeep', () => {
  it('redacts nested strings without changing the payload shape', () => {
    const out = redactSecretsDeep({
      error: 'timeout at https://example.com/x?access_token=SECRET123',
      nested: { list: ['token=SECRET456', 7, null] },
    });
    expect(out).toEqual({
      error: 'timeout at https://example.com/x?access_token=[REDACTED]',
      nested: { list: ['token=[REDACTED]', 7, null] },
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
  });
});
