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

describe('proxy shared /settings login callback', () => {
  it('exchanges a GitHub callback as GitHub even when generic OAuth is enabled', async () => {
    process.env.POSTMILL_GENERIC_OAUTH = 'true';
    const response = await proxy(
      new NextRequest(
        'https://app.example.com/settings?code=gh-code&state=postmill:github:nonce-1'
      )
    );
    const location = new URL(response.headers.get('location')!);

    expect(location.pathname).toBe('/auth');
    expect(location.searchParams.get('provider')).toBe('GITHUB');
    expect(location.searchParams.get('code')).toBe('gh-code');
    expect(location.searchParams.get('state')).toBe('postmill:github:nonce-1');
  });

  it('exchanges a generic OIDC callback as generic when only a DB config enables it', async () => {
    delete process.env.POSTMILL_GENERIC_OAUTH;
    const response = await proxy(
      new NextRequest(
        'https://app.example.com/settings?code=oidc-code&state=postmill:generic:nonce-2'
      )
    );
    const location = new URL(response.headers.get('location')!);

    expect(location.pathname).toBe('/auth');
    expect(location.searchParams.get('provider')).toBe('GENERIC');
    expect(location.searchParams.get('code')).toBe('oidc-code');
    expect(location.searchParams.get('state')).toBe('postmill:generic:nonce-2');
  });

  it.each([
    [undefined, 'GITHUB'],
    ['true', 'GENERIC'],
  ])(
    'routes an untagged callback through the env fallback (the adapter then refuses it) when generic OAuth is %s',
    async (generic, expected) => {
      if (generic === undefined) {
        delete process.env.POSTMILL_GENERIC_OAUTH;
      } else {
        process.env.POSTMILL_GENERIC_OAUTH = generic;
      }
      const response = await proxy(
        new NextRequest('https://app.example.com/settings?code=legacy-code')
      );
      const location = new URL(response.headers.get('location')!);

      expect(location.pathname).toBe('/auth');
      expect(location.searchParams.get('provider')).toBe(expected);
    }
  );
});

describe('proxy dual-use login callbacks', () => {
  it('routes a provider-tagged Google login callback to /auth with provider=GOOGLE', async () => {
    const response = await proxy(
      new NextRequest(
        'https://app.example.com/integrations/social/youtube?code=google-code&state=postmill%3Agoogle%3Aabcdefghijklmnop'
      )
    );
    const location = new URL(response.headers.get('location')!);

    expect(location.pathname).toBe('/auth');
    expect(location.searchParams.get('provider')).toBe('GOOGLE');
    expect(location.searchParams.get('state')).toBe(
      'postmill:google:abcdefghijklmnop'
    );
  });

  it('routes a provider-tagged Facebook login callback to /auth with provider=FACEBOOK', async () => {
    const response = await proxy(
      new NextRequest(
        'https://app.example.com/integrations/social/facebook?code=fb-code&state=postmill%3Afacebook%3Aabcdefghijklmnop'
      )
    );
    const location = new URL(response.headers.get('location')!);

    expect(location.pathname).toBe('/auth');
    expect(location.searchParams.get('provider')).toBe('FACEBOOK');
  });

  it('still routes X state=login.<nonce> callbacks to /auth', async () => {
    const response = await proxy(
      new NextRequest(
        'https://app.example.com/integrations/social/x?code=x-code&state=login.abcdefghijklmnop'
      )
    );
    const location = new URL(response.headers.get('location')!);

    expect(location.pathname).toBe('/auth');
    expect(location.searchParams.get('provider')).toBe('X');
  });

  it('passes a channel-connect callback without a login state through unchanged', async () => {
    const response = await proxy(
      new NextRequest(
        'https://app.example.com/integrations/social/youtube?code=channel-code&state=channel-random-state'
      )
    );

    expect(response.headers.get('location')).toBeNull();
    expect(response.headers.get('x-middleware-rewrite')).toBeNull();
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
