import React from 'react';
import { renderToString } from 'react-dom/server';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SSO_COMPLETE_STORAGE_KEY } from '@postmill-ai/frontend/components/auth/sso-popup';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  storageSet: vi.fn(),
  navigateAfterAuth: vi.fn(),
  providers: [] as Array<{ provider: string }>,
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetch,
}));
vi.mock(
  '@postmill-ai/frontend/lib/safe-storage',
  async (importOriginal) => ({
    ...(await importOriginal<object>()),
    storageSet: mocks.storageSet,
  })
);
vi.mock('swr', () => ({
  default: () => ({ data: { providers: mocks.providers }, error: undefined as undefined }),
}));
vi.mock('next/dynamic', () => ({
  default: () => (): null => null,
}));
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
vi.mock(
  '@postmill-ai/frontend/components/auth/sso-popup',
  async (importOriginal) => ({
    ...(await importOriginal<object>()),
    navigateAfterAuth: mocks.navigateAfterAuth,
  })
);
// Plain DTO stand-ins: the real ones pull @prisma/client into jsdom.
vi.mock('@postmill-ai/nestjs-libraries/dtos/auth/login.user.dto', () => ({
  LoginUserDto: class LoginUserDto {},
}));
vi.mock('@hookform/resolvers/class-validator', () => ({
  classValidatorResolver: () => async (values: any) => ({ values, errors: {} }),
}));

import { Login } from './login';

const submitCredentials = () => {
  fireEvent.change(screen.getByPlaceholderText('Email address'), {
    target: { value: 'person@example.test' },
  });
  fireEvent.change(screen.getByPlaceholderText('Password'), {
    target: { value: 'local-password' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
};

function parkReturnUrl(url: string) {
  const attemptId = 'attempt-1';
  window.localStorage.setItem(
    `returnUrl:destination:${attemptId}`,
    JSON.stringify({ url, expiresAt: Date.now() + 60_000 })
  );
  window.sessionStorage.setItem('returnUrl:attempt', attemptId);
}

function mockLoginResponse(body: unknown) {
  mocks.fetch.mockResolvedValue({
    ok: true,
    status: 200,
    headers: { get: (): null => null },
    json: async () => body,
  });
}

describe('Login', () => {
  beforeEach(() => {
    mocks.fetch.mockReset();
    mocks.storageSet.mockReset();
  });

  afterEach(() => {
    cleanup();
    mocks.navigateAfterAuth.mockReset();
    mocks.providers = [];
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it('renders a native POST form before hydration', () => {
    const html = renderToString(<Login />);
    const form = new DOMParser()
      .parseFromString(html, 'text/html')
      .querySelector('form');

    expect(form?.getAttribute('method')).toBe('post');
    expect(form?.getAttribute('action')).toBe('/auth/native/login');
  });

  it('keeps the returnUrl in the native POST form as a hidden field', () => {
    const html = renderToString(
      <Login returnUrl="/oauth/authorize?client_id=x" />,
    );
    const document = new DOMParser().parseFromString(html, 'text/html');
    const input = document.querySelector(
      'input[type="hidden"][name="returnUrl"]',
    );

    expect(input?.getAttribute('value')).toBe(
      '/oauth/authorize?client_id=x',
    );
  });

  it('drops an off-origin returnUrl from the native POST form', () => {
    const html = renderToString(
      <Login returnUrl="https://evil.example.com/steal" />,
    );
    const document = new DOMParser().parseFromString(html, 'text/html');

    expect(
      document.querySelector('input[type="hidden"][name="returnUrl"]'),
    ).toBeNull();
  });

  it('renders the error relayed by the native form fallback', () => {
    const html = renderToString(<Login initialError="credentials" />);
    const document = new DOMParser().parseFromString(html, 'text/html');
    const alert = document.querySelector('[role="alert"]');

    expect(alert?.textContent).toContain('Invalid email or password.');
  });

  it('ignores an error value it does not know', () => {
    const html = renderToString(
      <Login initialError="Your account has been suspended, call this number" />,
    );
    const document = new DOMParser().parseFromString(html, 'text/html');

    expect(document.querySelector('[role="alert"]')).toBeNull();
  });

  it('keeps the submit button busy after a successful login', async () => {
    mocks.fetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ login: true }),
    });
    render(<Login />);

    submitCredentials();

    await waitFor(() => expect(mocks.storageSet).toHaveBeenCalled());
    expect(screen.getByRole('button', { name: 'Sign in' }).getAttribute('aria-busy')).toBe('true');
  });

  it.each([
    ['throttled response', { ok: false, status: 429, text: async () => 'Too many requests' }],
    ['network failure', new Error('offline')],
  ])('does not record success and allows retry after a $0', async (_name, result) => {
    if (result instanceof Error) {
      mocks.fetch.mockRejectedValue(result);
    } else {
      mocks.fetch.mockResolvedValue(result);
    }
    render(<Login />);

    submitCredentials();

    await screen.findByText('An error occurred. Please try again.');
    expect(mocks.storageSet).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Sign in' }).getAttribute('aria-busy')).not.toBe('true');
  });

  it('keeps invalid credentials generic without showing the pending-activation notice', async () => {
    mocks.fetch.mockResolvedValue({
      status: 400,
      text: async () => 'Invalid credentials',
    });
    render(<Login />);

    submitCredentials();

    await screen.findByText(/Invalid credentials/);
    expect(screen.queryByText(/Your account is not activated yet/)).toBeNull();
    expect(screen.queryByRole('link', { name: 'Resend Activation Email' })).toBeNull();
  });

  it('offers activation resend after the API confirms pending activation', async () => {
    mocks.fetch.mockResolvedValue({
      status: 400,
      text: async () => 'User is not activated',
    });
    render(<Login />);

    fireEvent.change(screen.getByPlaceholderText('Email address'), {
      target: { value: 'person@example.test' },
    });
    fireEvent.change(screen.getByPlaceholderText('Password'), {
      target: { value: 'verified-password' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));

    await screen.findByText(/Your account is not activated yet/);
    expect(screen.getByRole('link', { name: 'Resend Activation Email' }).getAttribute('href')).toBe(
      '/auth/activate'
    );
  });

  it.each([
    [
      'invitation_already_used',
      'This invitation has already been used.',
    ],
    [
      'workspace_plan_requires_upgrade',
      "This workspace can't add members on its current plan.",
    ],
  ])(
    'shows why a skipped invite (%s) did not join the workspace',
    async (inviteError, message) => {
      mockLoginResponse({ login: true, inviteError });
      render(<Login />);

      submitCredentials();

      expect(await screen.findByText(message)).toBeTruthy();
      expect(screen.getByText('Continue to dashboard')).toBeTruthy();
      expect(mocks.fetch).toHaveBeenCalledWith(
        '/auth/login',
        expect.objectContaining({ method: 'POST' })
      );
      await waitFor(() =>
        expect(
          screen.getByRole('button', { name: 'Sign in' }).getAttribute('aria-busy')
        ).not.toBe('true')
      );
    }
  );

  it('sends "Continue to dashboard" through the stored returnUrl', async () => {
    parkReturnUrl('/oauth/authorize?client_id=x');
    mockLoginResponse({
      login: true,
      inviteError: 'invitation_already_used',
    });
    render(<Login />);

    submitCredentials();
    fireEvent.click(await screen.findByText('Continue to dashboard'));

    expect(mocks.navigateAfterAuth).toHaveBeenCalledWith(
      'reload',
      expect.any(Function)
    );
    const getAndClearReturnUrl = mocks.navigateAfterAuth.mock.calls[0][1];
    expect(getAndClearReturnUrl()).toBe('/oauth/authorize?client_id=x');
  });

  it('does not show an invite notice on a normal login', async () => {
    mockLoginResponse({ login: true });
    render(<Login />);

    submitCredentials();

    await waitFor(() =>
      expect(mocks.fetch).toHaveBeenCalledWith(
        '/auth/login',
        expect.objectContaining({ method: 'POST' })
      )
    );
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows the reason an SSO sign-in did not join, and Continue honours the stored returnUrl', async () => {
    mocks.providers = [{ provider: 'GOOGLE' }];
    parkReturnUrl('/oauth/authorize?client_id=x');
    mocks.fetch.mockImplementation(async (url: string) => {
      if (url === '/auth/oauth/GOOGLE') {
        return {
          ok: true,
          text: async () => 'https://provider.example.com/oauth',
        };
      }
      throw new Error(`unexpected ${url}`);
    });
    const open = vi
      .spyOn(window, 'open')
      .mockReturnValue({ closed: false } as Window);

    render(<Login />);
    fireEvent.click(screen.getByText('Google'));
    await waitFor(() => expect(open).toHaveBeenCalled());

    // The popup completes with the reason the invite could not be joined.
    await act(async () => {
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: SSO_COMPLETE_STORAGE_KEY,
          newValue: JSON.stringify({
            action: 'reload',
            inviteError: 'invitation_already_used',
            ts: Date.now() + 1000,
          }),
        })
      );
    });

    expect(
      await screen.findByText('This invitation has already been used.')
    ).toBeTruthy();
    // Must not navigate away from the login page that is showing the notice.
    expect(mocks.navigateAfterAuth).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText('Continue to dashboard'));
    expect(mocks.navigateAfterAuth).toHaveBeenCalledWith(
      'reload',
      expect.any(Function)
    );
    const getAndClearReturnUrl = mocks.navigateAfterAuth.mock.calls[0][1];
    expect(getAndClearReturnUrl()).toBe('/oauth/authorize?client_id=x');
  });
});
