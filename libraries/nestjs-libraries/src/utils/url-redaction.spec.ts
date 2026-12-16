import { describe, expect, it } from 'vitest';
import {
  redactErrorForTelemetry,
  redactUrlForTelemetry,
  redactUrlsInText,
} from './url-redaction';

describe('redactUrlForTelemetry', () => {
  it('keeps only scheme, host and port', () => {
    expect(
      redactUrlForTelemetry(
        'https://cdn.example.com:8443/private/clip.mp4?X-Amz-Signature=secret#frag',
      ),
    ).toBe('https://cdn.example.com:8443');
  });

  it('drops userinfo and signed query credentials', () => {
    expect(
      redactUrlForTelemetry(
        'https://user:pass@bucket.s3.amazonaws.com/object?X-Amz-Credential=key&X-Amz-Signature=sig',
      ),
    ).toBe('https://bucket.s3.amazonaws.com');
  });

  it('returns a placeholder for malformed or non-http URLs', () => {
    expect(redactUrlForTelemetry('not a url')).toBe('[REDACTED_URL]');
    expect(redactUrlForTelemetry('javascript:alert(1)')).toBe('[REDACTED_URL]');
  });
});

describe('redactUrlsInText', () => {
  it('redacts plain and JSON-escaped URLs while keeping failure context', () => {
    const message =
      'Render media download failed (403) for asset-0 from ' +
      'https://cdn.example.com/clip.mp4?token=secret and ' +
      '"url":"https:\\/\\/bucket.s3.amazonaws.com\\/clip.mp4?X-Amz-Signature=abc#frag"';

    const result = redactUrlsInText(message);

    expect(result).not.toContain('secret');
    expect(result).not.toContain('X-Amz-Signature');
    expect(result).not.toContain('abc');
    expect(result).not.toContain('/clip.mp4');
    expect(result).toContain('Render media download failed (403) for asset-0 from');
    expect(result).toContain('https://cdn.example.com');
    expect(result).toContain('https://bucket.s3.amazonaws.com');
  });

  it('leaves text without URLs untouched', () => {
    expect(redactUrlsInText('HTTP 503: upstream unavailable')).toBe(
      'HTTP 503: upstream unavailable',
    );
  });
});

describe('redactErrorForTelemetry', () => {
  it('handles Error objects, arbitrary throws, and bounds the message', () => {
    expect(
      redactErrorForTelemetry(
        new Error('Audio download failed (403): https://cdn.example.com/a.mp3?token=secret'),
      ),
    ).toBe('Audio download failed (403): https://cdn.example.com');

    expect(redactErrorForTelemetry('plain failure')).toBe('plain failure');
    expect(redactErrorForTelemetry(new Error('x'.repeat(2000)), 1000)).toHaveLength(
      1000,
    );
  });
});
