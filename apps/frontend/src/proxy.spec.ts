import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { internalFetch } from '@postmill-ai/helpers/utils/internal.fetch';
import { proxy } from './proxy';

vi.mock('@postmill-ai/helpers/utils/internal.fetch', () => ({
  internalFetch: vi.fn(),
}));

const mockedInternalFetch = vi.mocked(internalFetch);

const savedEnv = { ...process.env };

beforeEach(() => {
  process.env.BACKEND_INTERNAL_URL = 'http://backend.internal:3000/';
  process.env.FRONTEND_URL = 'https://app.example.com';
  mockedInternalFetch.mockReset();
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

describe('proxy NOT_SECURED cookie hardening', () => {
  const setEnv = (nodeEnv: string, notSecured: string) => {
    process.env.NODE_ENV = nodeEnv;
    process.env.NOT_SECURED = notSecured;
  };

  it('keeps Secure/HttpOnly on the logout cookie in production even when NOT_SECURED is set', async () => {
    setEnv('production', 'true');
    const response = await proxy(
      new NextRequest('https://app.example.com/auth/logout')
    );
    const cookie = response.cookies.get('auth');

    expect(cookie?.secure).toBe(true);
    expect(cookie?.httpOnly).toBe(true);
  });

  it('relaxes the logout cookie only in development with NOT_SECURED', async () => {
    setEnv('development', 'true');
    const response = await proxy(
      new NextRequest('https://app.example.com/auth/logout')
    );
    const cookie = response.cookies.get('auth');

    expect(cookie?.secure).toBeFalsy();
    expect(cookie?.httpOnly).toBeFalsy();
  });

  it('keeps Secure/HttpOnly on the invite org cookie in production even when NOT_SECURED is set', async () => {
    setEnv('production', 'true');
    const response = await proxy(
      new NextRequest('https://app.example.com/auth?org=invite-org')
    );
    const cookie = response.cookies.get('org');

    expect(cookie?.secure).toBe(true);
    expect(cookie?.httpOnly).toBe(true);
  });

  it('relaxes the invite org cookie only in development with NOT_SECURED', async () => {
    setEnv('development', 'true');
    const response = await proxy(
      new NextRequest('https://app.example.com/auth?org=invite-org')
    );
    const cookie = response.cookies.get('org');

    expect(cookie?.secure).toBeFalsy();
    expect(cookie?.httpOnly).toBeFalsy();
  });

  it('keeps Secure/HttpOnly on the showorg cookie in production even when NOT_SECURED is set', async () => {
    setEnv('production', 'true');
    mockedInternalFetch.mockResolvedValue(
      new Response(JSON.stringify({ id: 'org-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    const request = new NextRequest(
      'https://app.example.com/dashboard?org=invite-org'
    );
    request.cookies.set('auth', 'session');
    const response = await proxy(request);
    const cookie = response.cookies.get('showorg');

    expect(cookie?.secure).toBe(true);
    expect(cookie?.httpOnly).toBe(true);
  });

  it('relaxes the showorg cookie only in development with NOT_SECURED', async () => {
    setEnv('development', 'true');
    mockedInternalFetch.mockResolvedValue(
      new Response(JSON.stringify({ id: 'org-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    const request = new NextRequest(
      'https://app.example.com/dashboard?org=invite-org'
    );
    request.cookies.set('auth', 'session');
    const response = await proxy(request);
    const cookie = response.cookies.get('showorg');

    expect(cookie?.secure).toBeFalsy();
    expect(cookie?.httpOnly).toBeFalsy();
  });
});
