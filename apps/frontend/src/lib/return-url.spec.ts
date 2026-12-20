import { describe, expect, it } from 'vitest';
import { RETURN_URL_PARAM, sameOriginPath, signOutUrl } from './return-url';

const origin = 'https://app.example.com';

describe('sameOriginPath', () => {
  it.each([
    ['/dashboard', '/dashboard'],
    ['/posts/post/post-123?from=calendar', '/posts/post/post-123?from=calendar'],
    ['/oauth/authorize?client=federation&state=state-1', '/oauth/authorize?client=federation&state=state-1'],
    ['/a/../b', '/b'],
    ['/launches?x=1#comments', '/launches?x=1#comments'],
  ])('keeps the rooted destination %s', (value, expected) => {
    expect(sameOriginPath(value, origin)).toBe(expected);
  });

  it('keeps an absolute destination on our own origin as a path', () => {
    expect(sameOriginPath(`${origin}/launches?x=1`, origin)).toBe('/launches?x=1');
  });

  it.each([
    'https://evil.example.com/',
    '//evil.example.com/',
    '/\\evil.example.com/',
    '\\\\evil.example.com/',
    'javascript:alert(1)',
    'https://localhost:4200/oauth/authorize',
    '/posts/\r\nx',
    '',
    null,
    undefined,
  ])('rejects the unsafe destination %s', (value) => {
    expect(sameOriginPath(value, origin)).toBeNull();
  });

  it('needs an origin to accept an absolute value', () => {
    expect(sameOriginPath('https://app.example.com/x')).toBeNull();
  });

  it.each(['/auth', '/auth/login', '/auth/login?returnUrl=%2Fdashboard', '/auth/activate/code'])(
    'never returns to an auth page: %s',
    (value) => {
      expect(sameOriginPath(value, origin)).toBeNull();
    }
  );

  it('does not mistake a longer path for the auth prefix', () => {
    expect(sameOriginPath('/authors/42', origin)).toBe('/authors/42');
  });
});

describe('signOutUrl', () => {
  it('carries the page that lost its session into the sign-out redirect', () => {
    expect(signOutUrl('/posts/post/post-123', '?from=calendar')).toBe(
      `/auth/logout?${RETURN_URL_PARAM}=${encodeURIComponent(
        '/posts/post/post-123?from=calendar'
      )}`
    );
  });

  it.each([
    ['/', ''],
    ['/auth/login', ''],
    ['/auth/logout', ''],
  ])('keeps the plain logout URL for %s', (pathname, search) => {
    expect(signOutUrl(pathname, search)).toBe('/auth/logout');
  });

  it('ignores a destination that is not a rooted path', () => {
    expect(signOutUrl('//evil.example.com', '')).toBe('/auth/logout');
  });
});
