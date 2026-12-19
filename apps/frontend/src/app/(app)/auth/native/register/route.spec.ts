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

const nativeRegisterPost = (
  values: Record<string, string>,
  headers: Record<string, string> = {},
) =>
  new Request('https://app.example.com/auth/native/register', {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      ...headers,
    },
    body: new URLSearchParams(values).toString(),
  });

const registration = {
  email: 'person@example.test',
  password: 'local-password',
  name: 'Local Person',
  company: 'Local Org',
};

const withCookies = (...cookies: string[]) => {
  const headers = new Headers();
  for (const cookie of cookies) headers.append('set-cookie', cookie);
  return headers;
};

const sameOrigin = { 'sec-fetch-site': 'same-origin' };

describe('native registration route handler', () => {
  it('creates the account through the auth API, relays cookies and lands in the app', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ register: true }), {
        status: 200,
        headers: withCookies(
          'auth=jwt; Path=/; HttpOnly',
          'refresh_token=refresh; Path=/; HttpOnly',
        ),
      }),
    );

    const res = await POST(
      nativeRegisterPost(registration, {
        cookie:
          'i18next=fr-CA; datafast_visitor_id=visitor-123; org=invite-token',
        ...sameOrigin,
      }),
    );

    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:4300/auth/register',
      expect.objectContaining({
        method: 'POST',
        cache: 'no-store',
        body: JSON.stringify({
          ...registration,
          provider: 'LOCAL',
          providerToken: '',
          preferredLanguage: 'fr',
          datafast_visitor_id: 'visitor-123',
        }),
        headers: expect.objectContaining({
          'content-type': 'application/json',
          cookie:
            'i18next=fr-CA; datafast_visitor_id=visitor-123; org=invite-token',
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

  it('sends an account that needs email activation to the activation screen', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ activate: true }), {
        status: 200,
        headers: { activate: 'true' },
      }),
    );

    const res = await POST(nativeRegisterPost(registration, sameOrigin));

    expect(res.status).toBe(303);
    expect(new URL(res.headers.get('location')!).pathname).toBe(
      '/auth/activate',
    );
  });

  it('redirects a rejected registration back to the form with a fixed error code', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ message: 'Email already exists' }), {
        status: 400,
      }),
    );

    const res = await POST(nativeRegisterPost(registration, sameOrigin));

    expect(res.status).toBe(303);
    const location = new URL(res.headers.get('location')!);
    expect(location.pathname).toBe('/auth');
    expect(location.searchParams.get('error')).toBe('registration');
  });

  it('redirects a throttled registration with the throttled code', async () => {
    fetchMock.mockResolvedValue(
      new Response('ThrottlerException: Too Many Requests', { status: 429 }),
    );

    const res = await POST(nativeRegisterPost(registration, sameOrigin));

    const location = new URL(res.headers.get('location')!);
    expect(location.searchParams.get('error')).toBe('throttled');
  });

  it('redirects back with the unavailable code when the auth API is unreachable', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));

    const res = await POST(nativeRegisterPost(registration, sameOrigin));

    expect(res.status).toBe(303);
    const location = new URL(res.headers.get('location')!);
    expect(location.pathname).toBe('/auth');
    expect(location.searchParams.get('error')).toBe('unavailable');
  });

  it('refuses a cross-site submission without calling the API', async () => {
    const res = await POST(
      nativeRegisterPost(registration, { 'sec-fetch-site': 'cross-site' }),
    );

    expect(res.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  it('refuses a header-less submission without calling the API', async () => {
    const res = await POST(nativeRegisterPost(registration));

    expect(res.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  it('GET is 405', async () => {
    const res = await GET();
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('POST');
  });
});
