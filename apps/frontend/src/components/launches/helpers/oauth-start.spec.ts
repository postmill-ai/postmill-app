import { describe, expect, it } from 'vitest';
import {
  isConnectableUrl,
  resolveOAuthStart,
} from './oauth-start';

const response = (ok: boolean) => ({ ok });

describe('isConnectableUrl', () => {
  it('accepts absolute http and https URLs', () => {
    expect(isConnectableUrl('https://mastodon.social/oauth/authorize?x=1')).toBe(
      true
    );
    expect(isConnectableUrl('http://localhost:3000/oauth')).toBe(true);
  });

  it('rejects missing, relative, non-web, and malformed values', () => {
    expect(isConnectableUrl(undefined)).toBe(false);
    expect(isConnectableUrl(null)).toBe(false);
    expect(isConnectableUrl('')).toBe(false);
    expect(isConnectableUrl('   ')).toBe(false);
    expect(isConnectableUrl(42)).toBe(false);
    expect(isConnectableUrl('/oauth/authorize')).toBe(false);
    expect(isConnectableUrl('javascript:alert(1)')).toBe(false);
    expect(isConnectableUrl('not a url')).toBe(false);
  });
});

describe('resolveOAuthStart', () => {
  it('returns the URL from a successful start response', () => {
    expect(
      resolveOAuthStart(response(true), {
        url: 'https://mastodon.social/oauth/authorize',
      })
    ).toEqual({ ok: true, url: 'https://mastodon.social/oauth/authorize' });
  });

  it('rejects non-OK responses and surfaces the API message', () => {
    expect(
      resolveOAuthStart(response(false), { message: 'Invalid external URL' })
    ).toEqual({ ok: false, message: 'Invalid external URL' });
    expect(
      resolveOAuthStart(response(false), {
        message: ['instance is required', 'instance is invalid'],
      })
    ).toEqual({ ok: false, message: 'instance is required' });
  });

  it('rejects a successful status that carries an err envelope', () => {
    expect(resolveOAuthStart(response(true), { err: true })).toEqual({
      ok: false,
      message: undefined,
    });
  });

  it('rejects successful responses without a connectable URL', () => {
    expect(resolveOAuthStart(response(true), {})).toEqual({
      ok: false,
      message: undefined,
    });
    expect(
      resolveOAuthStart(response(true), { url: 'undefined' })
    ).toEqual({ ok: false, message: undefined });
    expect(
      resolveOAuthStart(response(true), { url: '/relative/oauth' })
    ).toEqual({ ok: false, message: undefined });
  });
});
