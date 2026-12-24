import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const internalFetchMock = vi.hoisted(() => vi.fn());

vi.mock('@postmill-ai/helpers/utils/internal.fetch', () => ({
  internalFetch: internalFetchMock,
}));
import { proxy } from './proxy';

const mockedInternalFetch = internalFetchMock;

const savedEnv = { ...process.env };

beforeEach(() => {
  process.env.BACKEND_INTERNAL_URL = 'http://backend.internal:3000/';
  internalFetchMock.mockReset();
  internalFetchMock.mockResolvedValue({
    json: async () => ({ id: 'org-9' }),
  });
  process.env.FRONTEND_URL = 'https://app.example.com';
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
    // The orphaned `/p/[id]` preview page was removed (KAN-1987); its path is no
    // longer a public pass-through, so it falls back to the login redirect.
    '/p/post-1',
  ])('turns the cold request for %s into a login redirect that remembers it', async (pathname) => {
    const response = await proxy(
      new NextRequest(`https://app.example.com${pathname}`)
    );
    const location = new URL(response.headers.get('location')!);

    expect(response.status).toBe(307);
    expect(location.origin).toBe('https://app.example.com');
    expect(location.pathname).toBe('/auth/login');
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

    expect(location.pathname).toBe('/auth/login');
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

    expect(location.pathname).toBe('/auth/login');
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

describe('proxy invite cookie', () => {
  it.each([false, true])(
    'sets SameSite=Lax when NOT_SECURED is %s',
    async (notSecured) => {
      process.env.FRONTEND_URL = 'https://app.example.com';
      if (notSecured) {
        process.env.NOT_SECURED = 'true';
      } else {
        delete process.env.NOT_SECURED;
      }

      const response = await proxy(
        new NextRequest('https://app.example.com/auth/login?org=pending-invite')
      );

      expect(response.cookies.get('org')).toMatchObject({
        value: 'pending-invite',
        sameSite: 'lax',
      });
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

describe('proxy native invite-outcome page', () => {
  it('lets a signed-in user see the native invite-outcome page instead of redirecting', async () => {
    const request = new NextRequest(
      'https://app.example.com/auth/native/invite-outcome?inviteError=invitation_already_used&returnUrl=%2Fsettings'
    );
    request.cookies.set('auth', 'session');

    const response = await proxy(request);

    expect(response.headers.get('location')).toBeNull();
    expect(response.headers.get('x-middleware-rewrite')).toBeNull();
  });
});

describe('proxy email verification link', () => {
  it('lets a signed-in user open the emailed verification link instead of redirecting', async () => {
    const request = new NextRequest(
      'https://app.example.com/auth/verify-email/token-1'
    );
    request.cookies.set('auth', 'session');

    const response = await proxy(request);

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
    // The one-shot code was never exchanged: replaying this URL after login
    // would fail, so it must not be parked as the destination.
    expect(location.searchParams.has('returnUrl')).toBe(false);
  });

  it('remembers a signed-out visit to the settings page itself without a login provider', async () => {
    const response = await proxy(
      new NextRequest('https://app.example.com/settings')
    );
    const location = new URL(response.headers.get('location')!);

    expect(location.pathname).toBe('/auth/login');
    expect(location.searchParams.get('provider')).toBeNull();
    expect(location.searchParams.get('returnUrl')).toBe('/settings');
  });

  it('remembers a signed-out settings deep link without a login provider', async () => {
    const response = await proxy(
      new NextRequest('https://app.example.com/settings/subscription')
    );
    const location = new URL(response.headers.get('location')!);

    expect(location.pathname).toBe('/auth/login');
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

describe('proxy invite join', () => {
  it('logged-out /?org keeps the invitee on Register and stores a 1-hour org cookie', async () => {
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
    expect(second.headers.get('location')).toBe('https://app.example.com/auth');
    expect(second.cookies.get('org')?.value).toBe('invite-jwt');
    expect(setCookie).toBeDefined();
    const expires = /expires=([^;]+)/i.exec(setCookie!)?.[1];
    expect(expires).toBeDefined();
    const lifetimeMinutes = (new Date(expires!).getTime() - Date.now()) / 60000;
    expect(lifetimeMinutes).toBeGreaterThan(59);
    expect(lifetimeMinutes).toBeLessThan(61);

    const registerRequest = new NextRequest(second.headers.get('location')!);
    registerRequest.cookies.set('org', second.cookies.get('org')!.value);
    const third = await proxy(registerRequest);

    expect(third.status).toBe(200);
    expect(third.headers.get('location')).toBeNull();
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

describe('proxy NOT_SECURED cookie hardening', () => {
  const setEnv = (nodeEnv: string, notSecured: string) => {
    Reflect.set(process.env, 'NODE_ENV', nodeEnv);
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
