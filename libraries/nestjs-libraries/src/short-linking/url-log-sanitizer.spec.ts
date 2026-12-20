import { describe, expect, it } from 'vitest';
import { sanitizeFailureForLog, sanitizeUrlForLog } from './url-log-sanitizer';

describe('sanitizeUrlForLog', () => {
  it('keeps only scheme and host', () => {
    expect(sanitizeUrlForLog('https://example.com/reset/abc?token=secret#frag')).toBe(
      'https://example.com',
    );
  });

  it('drops userinfo, port-aware host retained', () => {
    expect(sanitizeUrlForLog('https://user:pass@example.com:8443/private?x=1')).toBe(
      'https://example.com:8443',
    );
  });

  it('returns a placeholder for malformed or non-http URLs', () => {
    expect(sanitizeUrlForLog('not a url')).toBe('[REDACTED_URL]');
    expect(sanitizeUrlForLog('javascript:alert(1)')).toBe('[REDACTED_URL]');
  });
});

describe('sanitizeFailureForLog', () => {
  it('redacts URLs embedded in error messages, including JSON-escaped URLs', () => {
    const message =
      'provider rejected https://example.com/reset?token=secret and ' +
      '"url":"https:\\/\\/cdn.example.com\\/asset?X-Amz-Signature=abc#frag"';

    const result = sanitizeFailureForLog(new Error(message));

    expect(result).not.toContain('secret');
    expect(result).not.toContain('X-Amz-Signature');
    expect(result).not.toContain('abc');
    expect(result).toContain('https://example.com');
    expect(result).toContain('https://cdn.example.com');
  });

  it('keeps non-URL failure context', () => {
    expect(sanitizeFailureForLog(new Error('HTTP 429: rate limited'))).toBe(
      'HTTP 429: rate limited',
    );
  });

  it('handles non-Error throws and caps the message length', () => {
    expect(sanitizeFailureForLog('plain failure')).toBe('plain failure');
    expect(sanitizeFailureForLog(new Error('x'.repeat(1000)))).toHaveLength(500);
  });
});
