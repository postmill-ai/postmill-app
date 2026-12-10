import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const internalFetchMock = vi.hoisted(() => vi.fn());

vi.mock('@postmill-ai/helpers/utils/internal.fetch', () => ({
  internalFetch: internalFetchMock,
}));

import { proxy } from './proxy';

const savedEnv = { ...process.env };

beforeEach(() => {
  process.env.BACKEND_INTERNAL_URL = 'http://backend.internal:3000/';
  internalFetchMock.mockReset();
  internalFetchMock.mockResolvedValue({
    json: async () => ({ id: 'org-9' }),
  });
});

afterEach(() => {
  process.env = { ...savedEnv };
});

describe('proxy federation discovery', () => {
  it('rewrites only discovery to the internal backend without a login redirect', async () => {
    const response = await proxy(
      new NextRequest(
        'https://app.example.com/.well-known/postmill-identity?source=store'
      )
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('location')).toBeNull();
    expect(response.headers.get('x-middleware-rewrite')).toBe(
      'http://backend.internal:3000/.well-known/postmill-identity?source=store'
    );
  });

  it.each([
    '/.well-known/postmill-identity/other',
    '/dashboard',
  ])('keeps the generic unauthenticated redirect for %s', async (pathname) => {
    const response = await proxy(
      new NextRequest(`https://app.example.com${pathname}`)
    );

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('https://app.example.com/auth');
    expect(response.headers.get('x-middleware-rewrite')).toBeNull();
  });

  it('preserves the cold OAuth consent destination through login', async () => {
    const target =
      '/oauth/authorize?client=federation&redirect_uri=https%3A%2F%2Ftemplates.postmill.ai%2Fauth%2Fcallback%2Fpostmill&state=state-1';
    const response = await proxy(
      new NextRequest(`https://app.example.com${target}`)
    );
    const location = new URL(response.headers.get('location')!);

    expect(response.status).toBe(307);
    expect(location.origin).toBe('https://app.example.com');
    expect(location.pathname).toBe('/auth/login');
    expect(location.searchParams.get('returnUrl')).toBe(target);
  });

  it('does not leak the internal Next.js origin into the OAuth return URL', async () => {
    const target = '/oauth/authorize?client=federation&state=state-1';
    const response = await proxy(
      new NextRequest(`https://localhost:4200${target}`)
    );
    const location = new URL(response.headers.get('location')!);
    const returnUrl = location.searchParams.get('returnUrl');

    expect(returnUrl).toBe(target);
    expect(returnUrl).not.toContain('localhost');
  });
});

describe('proxy template-store callback', () => {
  it.each([undefined, 'true'])(
    'preserves the callback through login without a login provider when generic OAuth is %s',
    async (generic) => {
      process.env.POSTMILL_GENERIC_OAUTH = generic;
      const target =
        '/settings/templates/callback?code=store-code&state=store-state&error=access_denied&error_description=workspace+mismatch';
      const response = await proxy(new NextRequest(`https://app.example.com${target}`));
      const location = new URL(response.headers.get('location')!);

      expect(location.pathname).toBe('/auth/login');
      expect(location.searchParams.get('returnUrl')).toBe(target);
      expect(location.searchParams.has('provider')).toBe(false);
    }
  );

  it('passes an authenticated store callback through unchanged', async () => {
    const request = new NextRequest(
      'https://app.example.com/settings/templates/callback?code=store-code&state=store-state'
    );
    request.cookies.set('auth', 'session');
    const response = await proxy(request);

    expect(response.headers.get('location')).toBeNull();
    expect(response.headers.get('x-middleware-rewrite')).toBeNull();
  });

  it('keeps unrelated signed-out settings callbacks on the existing login-provider path', async () => {
    const response = await proxy(
      new NextRequest('https://app.example.com/settings/channels?code=github-code&state=login-state')
    );
    const location = new URL(response.headers.get('location')!);

    expect(location.pathname).toBe('/auth');
    expect(location.searchParams.get('provider')).toBe('GITHUB');
  });
});

describe('proxy invite join', () => {
  it('logged-out /?org → /auth?org stores a 1-hour org cookie', async () => {
    const first = await proxy(
      new NextRequest('https://app.example.com/?org=invite-jwt')
    );
    const authLocation = new URL(first.headers.get('location')!);

    expect(first.status).toBe(307);
    expect(authLocation.pathname).toBe('/auth');
    expect(authLocation.searchParams.get('org')).toBe('invite-jwt');

    // Follow the redirect the way a browser does; the org cookie is written on
    // the /auth hop. A 15-minute expiry here is the #228 regression.
    const second = await proxy(new NextRequest(authLocation.toString()));
    const setCookie = second.headers
      .getSetCookie()
      .find((cookie) => cookie.startsWith('org='));

    expect(second.status).toBe(307);
    expect(second.headers.get('location')).toBe('https://app.example.com/');
    expect(second.cookies.get('org')?.value).toBe('invite-jwt');
    expect(setCookie).toBeDefined();
    const expires = /expires=([^;]+)/i.exec(setCookie!)?.[1];
    expect(expires).toBeDefined();
    const lifetimeMinutes = (new Date(expires!).getTime() - Date.now()) / 60000;
    expect(lifetimeMinutes).toBeGreaterThan(59);
    expect(lifetimeMinutes).toBeLessThan(61);
  });

  it('logged-in /?org posts /user/join-org and sets showorg', async () => {
    const request = new NextRequest('https://app.example.com/?org=invite-jwt');
    request.cookies.set('auth', 'session-token');

    const response = await proxy(request);
    const location = new URL(response.headers.get('location')!);

    expect(internalFetchMock).toHaveBeenCalledWith('/user/join-org', {
      body: JSON.stringify({ org: 'invite-jwt' }),
      method: 'POST',
    });
    expect(response.status).toBe(307);
    expect(location.pathname).toBe('/');
    expect(location.searchParams.get('added')).toBe('true');
    expect(response.cookies.get('showorg')?.value).toBe('org-9');
  });
});
