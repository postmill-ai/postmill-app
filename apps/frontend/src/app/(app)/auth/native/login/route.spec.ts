import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET, POST } from './route';

const fetchMock = vi.fn();
const savedEnv = { ...process.env };

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  process.env.BACKEND_INTERNAL_URL = 'http://127.0.0.1:4300/';
});
afterEach(() => {
  vi.unstubAllGlobals();
  process.env = { ...savedEnv };
});

const nativeLoginPost = (values: Record<string, string>, headers: Record<string, string> = {}) =>
  new Request('https://app.example.com/auth/native/login', {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      ...headers,
    },
    body: new URLSearchParams(values).toString(),
  });

const withCookies = (...cookies: string[]) => {
  const headers = new Headers();
  for (const cookie of cookies) headers.append('set-cookie', cookie);
  return headers;
};

describe('native login route handler', () => {
  it('forwards the native form to the auth API and relays the session cookies', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ login: true }), {
        status: 200,
        headers: withCookies(
          'auth=jwt; Path=/; HttpOnly',
          'refresh_token=refresh; Path=/; HttpOnly'
        ),
      })
    );

    const res = await POST(
      nativeLoginPost(
        { email: 'person@example.test', password: 'secret' },
        { cookie: 'org=invite-token' }
      )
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
      })
    );
    expect(res.status).toBe(303);
    expect(new URL(res.headers.get('location')!).pathname).toBe('/');
    expect(res.headers.getSetCookie()).toEqual(
      expect.arrayContaining([
        'auth=jwt; Path=/; HttpOnly',
        'refresh_token=refresh; Path=/; HttpOnly',
      ])
    );
  });

  it('redirects a rejected login back to the form with the API error', async () => {
    fetchMock.mockResolvedValue(new Response('Invalid credentials', { status: 400 }));

    const res = await POST(
      nativeLoginPost({ email: 'person@example.test', password: 'wrong' })
    );

    expect(res.status).toBe(303);
    const location = new URL(res.headers.get('location')!);
    expect(location.pathname).toBe('/auth/login');
    expect(location.searchParams.get('error')).toBe('Invalid credentials');
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  it('redirects back with a usable error when the auth API is unreachable', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));

    const res = await POST(nativeLoginPost({ email: 'x@example.test', password: 'x' }));

    expect(res.status).toBe(303);
    const location = new URL(res.headers.get('location')!);
    expect(location.pathname).toBe('/auth/login');
    expect(location.searchParams.get('error')).toContain('temporarily unavailable');
  });

  it('GET is 405', async () => {
    const res = await GET();
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('POST');
  });
});
