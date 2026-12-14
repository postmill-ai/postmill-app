import { describe, expect, it } from 'vitest';
import { isMetaGraphTokenError } from './meta-graph-errors';

describe('isMetaGraphTokenError', () => {
  it('matches any Graph OAuthException body with code 190', () => {
    const body = JSON.stringify({
      error: {
        code: 190,
        type: 'OAuthException',
        message: 'Invalid OAuth access token - Cannot parse access token',
      },
    });

    expect(isMetaGraphTokenError(body)).toBe(true);
  });

  it('matches a stringified code as well as a number', () => {
    expect(
      isMetaGraphTokenError(
        JSON.stringify({
          error: { code: '190', message: 'Session has expired' },
        }),
      ),
    ).toBe(true);
  });

  it('keeps the legacy text match for non-JSON bodies', () => {
    expect(
      isMetaGraphTokenError(
        'Error validating access token: Session has expired',
      ),
    ).toBe(true);
  });

  it('ignores other Graph error codes', () => {
    expect(
      isMetaGraphTokenError(
        JSON.stringify({ error: { code: 100, message: 'Invalid parameter' } }),
      ),
    ).toBe(false);
  });

  it('ignores a top-level HTTP-style code and malformed bodies', () => {
    expect(isMetaGraphTokenError(JSON.stringify({ code: 190 }))).toBe(false);
    expect(isMetaGraphTokenError('not json')).toBe(false);
    expect(isMetaGraphTokenError('')).toBe(false);
  });
});
