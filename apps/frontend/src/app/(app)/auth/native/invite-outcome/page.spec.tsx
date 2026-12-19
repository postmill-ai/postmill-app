import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: any) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

import { POST as nativeLoginPost } from '../login/route';
import NativeInviteOutcomePage from './page';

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

const loginForm = (returnUrl: string) =>
  new Request('https://app.example.com/auth/native/login', {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'sec-fetch-site': 'same-origin',
    },
    body: new URLSearchParams({
      email: 'person@example.test',
      password: 'secret',
      provider: 'LOCAL',
      providerToken: '',
      returnUrl,
    }).toString(),
  });

const withCookies = (...cookies: string[]) => {
  const headers = new Headers();
  for (const cookie of cookies) headers.append('set-cookie', cookie);
  return headers;
};

const renderOutcomeFromLocation = async (location: URL) =>
  renderToStaticMarkup(
    await NativeInviteOutcomePage({
      searchParams: Promise.resolve({
        inviteError: location.searchParams.get('inviteError') ?? undefined,
        returnUrl: location.searchParams.get('returnUrl') ?? undefined,
      }),
    }),
  );

describe('native invite-outcome cold flow (no JavaScript)', () => {
  it.each([
    ['invitation_already_used', 'This invitation has already been used.'],
    [
      'workspace_plan_requires_upgrade',
      "This workspace can't add members on its current plan.",
    ],
  ])(
    'shows %s and the safe continue destination after a native login',
    async (inviteError, message) => {
      fetchMock.mockResolvedValue(
        new Response(JSON.stringify({ login: true, inviteError }), {
          status: 200,
          headers: withCookies(
            'auth=jwt; Path=/; HttpOnly',
            'refresh_token=refresh; Path=/; HttpOnly',
          ),
        }),
      );

      const response = await nativeLoginPost(loginForm('/settings/team'));
      expect(response.status).toBe(303);
      expect(response.headers.getSetCookie()).toEqual(
        expect.arrayContaining([
          'auth=jwt; Path=/; HttpOnly',
          'refresh_token=refresh; Path=/; HttpOnly',
        ]),
      );

      const location = new URL(response.headers.get('location')!);
      expect(location.pathname).toBe('/auth/native/invite-outcome');

      const html = await renderOutcomeFromLocation(location);
      expect(html.replace(/&#x27;/g, "'")).toContain(message);
      expect(html).toContain('href="/settings/team"');
      expect(html).toContain('Continue to dashboard');
    },
  );

  it('ignores an off-origin continue destination and lands on /dashboard', async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          login: true,
          inviteError: 'invitation_already_used',
        }),
        { status: 200 },
      ),
    );

    const response = await nativeLoginPost(
      loginForm('https://evil.example.com/steal'),
    );
    const location = new URL(response.headers.get('location')!);
    const html = await renderOutcomeFromLocation(location);

    expect(html).toContain('href="/dashboard"');
    expect(html).not.toContain('evil.example.com');
  });

  it('renders nothing for an unknown invite error code it does not know', async () => {
    const html = renderToStaticMarkup(
      await NativeInviteOutcomePage({
        searchParams: Promise.resolve({
          inviteError: 'Not a code with arbitrary text',
          returnUrl: '/settings',
        }),
      }),
    );

    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain('Not a code with arbitrary text');
  });
});
