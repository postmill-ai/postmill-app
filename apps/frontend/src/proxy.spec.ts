import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import { proxy } from './proxy';

const savedEnv = { ...process.env };

beforeEach(() => {
  process.env.BACKEND_INTERNAL_URL = 'http://backend.internal:3000/';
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
  ])('turns the cold request for %s into a login redirect that remembers it', async (pathname) => {
    const response = await proxy(
      new NextRequest(`https://app.example.com${pathname}`)
    );
    const location = new URL(response.headers.get('location')!);

    expect(response.status).toBe(307);
    expect(location.origin).toBe('https://app.example.com');
    expect(location.pathname).toBe('/auth');
    expect(location.searchParams.get('returnUrl')).toBe(pathname);
    expect(response.headers.get('x-middleware-rewrite')).toBeNull();
  });

  it('keeps the complete deep-link pathname and query through login', async () => {
    const response = await proxy(
      new NextRequest(
        'https://app.example.com/posts/post/post-123?from=calendar'
      )
    );
    const location = new URL(response.headers.get('location')!);

    expect(location.pathname).toBe('/auth');
    expect(location.searchParams.get('from')).toBe('calendar');
    expect(location.searchParams.get('returnUrl')).toBe(
      '/posts/post/post-123?from=calendar'
    );
  });

  it('does not invent a destination for the app root', async () => {
    const response = await proxy(
      new NextRequest('https://app.example.com/')
    );
    const location = new URL(response.headers.get('location')!);

    expect(location.pathname).toBe('/auth');
    expect(location.searchParams.has('returnUrl')).toBe(false);
  });

  it('leaves invite links on their join flow', async () => {
    const response = await proxy(
      new NextRequest('https://app.example.com/?org=invite-token')
    );
    const location = new URL(response.headers.get('location')!);

    expect(location.pathname).toBe('/auth');
    expect(location.searchParams.get('org')).toBe('invite-token');
    expect(location.searchParams.has('returnUrl')).toBe(false);
  });

  it('lets the auth page render so it can park the destination', async () => {
    const response = await proxy(
      new NextRequest(
        'https://app.example.com/auth?returnUrl=%2Fposts%2Fpost%2Fpost-123'
      )
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('location')).toBeNull();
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
    // The one-shot code was never exchanged: replaying this URL after login
    // would fail, so it must not be parked as the destination.
    expect(location.searchParams.has('returnUrl')).toBe(false);
  });

  it('remembers a signed-out visit to the settings page itself without a login provider', async () => {
    const response = await proxy(
      new NextRequest('https://app.example.com/settings')
    );
    const location = new URL(response.headers.get('location')!);

    expect(location.pathname).toBe('/auth');
    expect(location.searchParams.get('provider')).toBeNull();
    expect(location.searchParams.get('returnUrl')).toBe('/settings');
  });

  it('remembers a signed-out settings deep link without a login provider', async () => {
    const response = await proxy(
      new NextRequest('https://app.example.com/settings/subscription')
    );
    const location = new URL(response.headers.get('location')!);

    expect(location.pathname).toBe('/auth');
    expect(location.searchParams.get('provider')).toBeNull();
    expect(location.searchParams.get('returnUrl')).toBe('/settings/subscription');
  });

  it('keeps the login provider for a real GitHub callback without parking the code', async () => {
    const response = await proxy(
      new NextRequest(
        'https://app.example.com/settings?code=github-code&state=login'
      )
    );
    const location = new URL(response.headers.get('location')!);

    expect(location.pathname).toBe('/auth');
    expect(location.searchParams.get('provider')).toBe('GITHUB');
    expect(location.searchParams.has('returnUrl')).toBe(false);
  });

  it.each([
    ['/settings', 'GITHUB'],
    ['/integrations/social/youtube', 'GOOGLE'],
  ])(
    'keeps the login provider for a denied %s callback',
    async (pathname, provider) => {
      const response = await proxy(
        new NextRequest(
          `https://app.example.com${pathname}?error=access_denied&state=login`
        )
      );
      const location = new URL(response.headers.get('location')!);

      expect(location.pathname).toBe('/auth');
      expect(location.searchParams.get('provider')).toBe(provider);
      expect(location.searchParams.has('returnUrl')).toBe(false);
    }
  );
});

describe('proxy logout redirect', () => {
  it('does not treat a query value that mentions /auth/logout as a logout request', async () => {
    const request = new NextRequest(
      'https://app.example.com/dashboard?href=/auth/logout'
    );
    request.cookies.set('auth', 'session');
    const response = await proxy(request);

    expect(response.headers.get('location')).toBeNull();
    expect(response.headers.get('set-cookie')).toBeNull();
  });

  it('carries the expired page into the login redirect and clears the cookie', async () => {
    const response = await proxy(
      new NextRequest(
        'https://app.example.com/auth/logout?returnUrl=%2Fposts%2Fpost%2Fpost-123%3Ffrom%3Dcalendar'
      )
    );
    const location = new URL(response.headers.get('location')!);

    expect(response.status).toBe(307);
    expect(location.pathname).toBe('/auth/login');
    expect(location.searchParams.get('returnUrl')).toBe(
      '/posts/post/post-123?from=calendar'
    );
    expect(response.headers.get('set-cookie')).toContain('auth=');
    expect(response.headers.get('set-cookie')).toContain('Max-Age=-1');
  });

  it('logs out plainly when no destination is supplied or safe', async () => {
    for (const target of [
      'https://app.example.com/auth/logout',
      'https://app.example.com/auth/logout?returnUrl=https%3A%2F%2Fevil.example.com%2F',
      'https://app.example.com/auth/logout?returnUrl=%2F%2Fevil.example.com%2F',
    ]) {
      const response = await proxy(new NextRequest(target));
      const location = new URL(response.headers.get('location')!);

      expect(location.pathname).toBe('/auth/login');
      expect(location.search).toBe('');
    }
  });
});

describe('proxy authenticated auth pages', () => {
  beforeEach(() => {
    process.env.POSTMILL_GENERIC_OAUTH = 'false';
  });

  const authenticated = (url: string) => {
    const request = new NextRequest(url);
    request.cookies.set('auth', 'session');
    return request;
  };

  it('resumes the destination parked on an auth link instead of the dashboard', async () => {
    const response = await proxy(
      authenticated(
        'https://app.example.com/auth?returnUrl=%2Fposts%2Fpost%2Fpost-123%3Ffrom%3Dcalendar'
      )
    );
    const location = new URL(response.headers.get('location')!);

    expect(location.pathname).toBe('/posts/post/post-123');
    expect(location.searchParams.get('from')).toBe('calendar');
  });

  it('ignores an off-origin destination', async () => {
    const response = await proxy(
      authenticated(
        'https://app.example.com/auth?returnUrl=https%3A%2F%2Fevil.example.com%2F'
      )
    );
    const location = new URL(response.headers.get('location')!);

    expect(location.origin).toBe('https://app.example.com');
    expect(location.pathname).toBe('/');
  });
});

