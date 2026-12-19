import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET, POST } from './route';

const fetchMock = vi.fn();
const savedEnv = { ...process.env };

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  process.env.BACKEND_INTERNAL_URL = 'http://127.0.0.1:4300/';
  delete process.env.FRONTEND_URL;
});
afterEach(() => {
  vi.unstubAllGlobals();
  process.env = { ...savedEnv };
});

const nativeLoginPost = (
  values: Record<string, string>,
  headers: Record<string, string> = {},
  url = 'https://app.example.com/auth/native/login',
) =>
  new Request(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      ...headers,
    },
    body: new URLSearchParams(values).toString(),
  });

const loginSuccess = () =>
  new Response(JSON.stringify({ login: true }), { status: 200 });

const withCookies = (...cookies: string[]) => {
  const headers = new Headers();
  for (const cookie of cookies) headers.append('set-cookie', cookie);
  return headers;
};

const sameOrigin = { 'sec-fetch-site': 'same-origin' };

describe('native login route handler', () => {
  it('forwards the native form to the auth API and relays the session cookies', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ login: true }), {
        status: 200,
        headers: withCookies(
          'auth=jwt; Path=/; HttpOnly',
          'refresh_token=refresh; Path=/; HttpOnly',
        ),
      }),
    );

    const res = await POST(
      nativeLoginPost(
        { email: 'person@example.test', password: 'secret' },
        { cookie: 'org=invite-token', ...sameOrigin },
      ),
    );

    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:4300/auth/login',
      expect.objectContaining({
        method: 'POST',
        cache: 'no-store',
        body: JSON.stringify({
          email: 'person@example.test',
          password: 'secret',
          provider: 'LOCAL',
          providerToken: '',
        }),
        headers: expect.objectContaining({
          'content-type': 'application/json',
          cookie: 'org=invite-token',
        }),
      }),
    );
    expect(res.status).toBe(303);
    expect(new URL(res.headers.get('location')!).pathname).toBe('/');
    expect(res.headers.getSetCookie()).toEqual(
      expect.arrayContaining([
        'auth=jwt; Path=/; HttpOnly',
        'refresh_token=refresh; Path=/; HttpOnly',
      ]),
    );
  });

  it('redirects a successful login to a safe same-origin returnUrl', async () => {
    fetchMock.mockResolvedValue(loginSuccess());

    const res = await POST(
      nativeLoginPost(
        {
          email: 'person@example.test',
          password: 'secret',
          returnUrl: '/settings/team?tab=members',
        },
        sameOrigin,
      ),
    );

    expect(res.status).toBe(303);
    const location = new URL(res.headers.get('location')!);
    expect(location.origin).toBe('https://app.example.com');
    expect(`${location.pathname}${location.search}`).toBe(
      '/settings/team?tab=members',
    );
  });

  it('falls back to / for an off-origin success returnUrl', async () => {
    fetchMock.mockResolvedValue(loginSuccess());

    const res = await POST(
      nativeLoginPost(
        {
          email: 'person@example.test',
          password: 'secret',
          returnUrl: 'https://evil.example.com/steal',
        },
        sameOrigin,
      ),
    );

    expect(res.status).toBe(303);
    expect(new URL(res.headers.get('location')!).pathname).toBe('/');
  });

  it('forwards the browser origin and referer for the invite-cookie guard', async () => {
    fetchMock.mockResolvedValue(loginSuccess());

    const res = await POST(
      nativeLoginPost(
        { email: 'person@example.test', password: 'secret' },
        {
          cookie: 'org=invite-token',
          origin: 'https://app.example.com',
          referer: 'https://app.example.com/auth/login',
        },
      ),
    );

    expect(res.status).toBe(303);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:4300/auth/login',
      expect.objectContaining({
        headers: expect.objectContaining({
          cookie: 'org=invite-token',
          origin: 'https://app.example.com',
          referer: 'https://app.example.com/auth/login',
        }),
      }),
    );
  });

  it('redirects a rejected login back to the form with a fixed error code', async () => {
    fetchMock.mockResolvedValue(
      new Response('Invalid credentials', { status: 400 }),
    );

    const res = await POST(
      nativeLoginPost(
        { email: 'person@example.test', password: 'wrong' },
        sameOrigin,
      ),
    );

    expect(res.status).toBe(303);
    const location = new URL(res.headers.get('location')!);
    expect(location.pathname).toBe('/auth/login');
    expect(location.searchParams.get('error')).toBe('credentials');
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  it('redirects a throttled login with the throttled code', async () => {
    fetchMock.mockResolvedValue(
      new Response('ThrottlerException: Too Many Requests', { status: 429 }),
    );

    const res = await POST(
      nativeLoginPost(
        { email: 'person@example.test', password: 'wrong' },
        sameOrigin,
      ),
    );

    const location = new URL(res.headers.get('location')!);
    expect(location.searchParams.get('error')).toBe('throttled');
  });

  it('redirects a failed API response with the unavailable code', async () => {
    fetchMock.mockResolvedValue(
      new Response('Internal Server Error', { status: 500 }),
    );

    const res = await POST(
      nativeLoginPost(
        { email: 'person@example.test', password: 'wrong' },
        sameOrigin,
      ),
    );

    const location = new URL(res.headers.get('location')!);
    expect(location.searchParams.get('error')).toBe('unavailable');
  });

  it('redirects back with the unavailable code when the auth API is unreachable', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));

    const res = await POST(
      nativeLoginPost(
        { email: 'x@example.test', password: 'x' },
        sameOrigin,
      ),
    );

    expect(res.status).toBe(303);
    const location = new URL(res.headers.get('location')!);
    expect(location.pathname).toBe('/auth/login');
    expect(location.searchParams.get('error')).toBe('unavailable');
  });

  it('refuses a cross-site submission without calling the API', async () => {
    const res = await POST(
      nativeLoginPost(
        { email: 'person@example.test', password: 'secret' },
        { 'sec-fetch-site': 'cross-site' },
      ),
    );

    expect(res.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  it('refuses a foreign origin when Sec-Fetch-Site is absent', async () => {
    const res = await POST(
      nativeLoginPost(
        { email: 'person@example.test', password: 'secret' },
        { origin: 'https://evil.example' },
      ),
    );

    expect(res.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a header-less submission without calling the API', async () => {
    const res = await POST(
      nativeLoginPost({ email: 'person@example.test', password: 'secret' }),
    );

    expect(res.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  it('refuses a foreign referer when Sec-Fetch-Site and Origin are absent', async () => {
    const res = await POST(
      nativeLoginPost(
        { email: 'person@example.test', password: 'secret' },
        { referer: 'https://evil.example/auth/login' },
      ),
    );

    expect(res.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  it('accepts a same-origin referer when Sec-Fetch-Site and Origin are absent', async () => {
    fetchMock.mockResolvedValue(loginSuccess());

    const res = await POST(
      nativeLoginPost(
        { email: 'person@example.test', password: 'secret' },
        { referer: 'https://app.example.com/auth/login' },
      ),
    );

    expect(res.status).toBe(303);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  it('accepts an origin that matches FRONTEND_URL behind a proxy', async () => {
    process.env.FRONTEND_URL = 'https://app.example.com';
    fetchMock.mockResolvedValue(loginSuccess());

    const res = await POST(
      nativeLoginPost(
        { email: 'person@example.test', password: 'secret' },
        { origin: 'https://app.example.com' },
        'http://127.0.0.1:4200/auth/native/login',
      ),
    );

    expect(res.status).toBe(303);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(new URL(res.headers.get('location')!).pathname).toBe('/');
  });

  it('accepts a same-origin submission', async () => {
    fetchMock.mockResolvedValue(loginSuccess());

    const res = await POST(
      nativeLoginPost(
        { email: 'person@example.test', password: 'secret' },
        { 'sec-fetch-site': 'same-origin' },
      ),
    );

    expect(res.status).toBe(303);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(new URL(res.headers.get('location')!).pathname).toBe('/');
  });

  it.each([
    'invitation_already_used',
    'workspace_plan_requires_upgrade',
  ])(
    'relays the session cookies and invite reason (%s) to the native invite-outcome page',
    async (inviteError) => {
      fetchMock.mockResolvedValue(
        new Response(JSON.stringify({ login: true, inviteError }), {
          status: 200,
          headers: withCookies(
            'auth=jwt; Path=/; HttpOnly',
            'refresh_token=refresh; Path=/; HttpOnly',
          ),
        }),
      );

      const res = await POST(
        nativeLoginPost(
          {
            email: 'person@example.test',
            password: 'secret',
            returnUrl: '/settings/team',
          },
          sameOrigin,
        ),
      );

      expect(res.status).toBe(303);
      const location = new URL(res.headers.get('location')!);
      expect(location.pathname).toBe('/auth/native/invite-outcome');
      expect(location.searchParams.get('inviteError')).toBe(inviteError);
      expect(location.searchParams.get('returnUrl')).toBe('/settings/team');
      expect(res.headers.getSetCookie()).toEqual(
        expect.arrayContaining([
          'auth=jwt; Path=/; HttpOnly',
          'refresh_token=refresh; Path=/; HttpOnly',
        ]),
      );
    },
  );

  it('takes the continue destination from the login page referer', async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({ login: true, inviteError: 'invitation_already_used' }),
        { status: 200 },
      ),
    );

    const res = await POST(
      nativeLoginPost(
        { email: 'person@example.test', password: 'secret' },
        {
          referer:
            'https://app.example.com/auth/login?returnUrl=%2Foauth%2Fauthorize%3Fclient_id%3Dx',
        },
      ),
    );

    const location = new URL(res.headers.get('location')!);
    expect(location.searchParams.get('returnUrl')).toBe(
      '/oauth/authorize?client_id=x',
    );
  });

  it('falls back to the dashboard for an off-origin continue destination', async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          login: true,
          inviteError: 'workspace_plan_requires_upgrade',
        }),
        { status: 200 },
      ),
    );

    const res = await POST(
      nativeLoginPost(
        {
          email: 'person@example.test',
          password: 'secret',
          returnUrl: 'https://evil.example.com/steal',
        },
        sameOrigin,
      ),
    );

    const location = new URL(res.headers.get('location')!);
    expect(location.pathname).toBe('/auth/native/invite-outcome');
    expect(location.searchParams.get('returnUrl')).toBe('/dashboard');
  });

  it.each([
    [400, 'credentials'],
    [429, 'throttled'],
    [500, 'unavailable'],
  ])(
    'preserves the safe returnUrl across a %i error redirect',
    async (status, code) => {
      fetchMock.mockResolvedValue(new Response('error', { status }));

      const res = await POST(
        nativeLoginPost(
          {
            email: 'person@example.test',
            password: 'wrong',
            returnUrl: '/settings/team',
          },
          sameOrigin,
        ),
      );

      const location = new URL(res.headers.get('location')!);
      expect(location.pathname).toBe('/auth/login');
      expect(location.searchParams.get('error')).toBe(code);
      expect(location.searchParams.get('returnUrl')).toBe('/settings/team');
    },
  );

  it('keeps the returnUrl after a failed attempt when the retry is invite-refused', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response('Invalid credentials', { status: 400 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            login: true,
            inviteError: 'invitation_already_used',
          }),
          { status: 200 },
        ),
      );

    const failed = await POST(
      nativeLoginPost(
        {
          email: 'person@example.test',
          password: 'wrong',
          returnUrl: '/settings/team',
        },
        sameOrigin,
      ),
    );
    const errorLocation = new URL(failed.headers.get('location')!);
    expect(errorLocation.searchParams.get('returnUrl')).toBe('/settings/team');

    const retried = await POST(
      nativeLoginPost(
        {
          email: 'person@example.test',
          password: 'secret',
          returnUrl: errorLocation.searchParams.get('returnUrl')!,
        },
        sameOrigin,
      ),
    );
    const outcomeLocation = new URL(retried.headers.get('location')!);
    expect(outcomeLocation.pathname).toBe('/auth/native/invite-outcome');
    expect(outcomeLocation.searchParams.get('inviteError')).toBe(
      'invitation_already_used',
    );
    expect(outcomeLocation.searchParams.get('returnUrl')).toBe('/settings/team');
  });

  it('GET is 405', async () => {
    const res = await GET();
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('POST');
  });
});
