import React from 'react';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  fetchData: vi.fn(),
  navigateAfterAuth: vi.fn(),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetchData,
}));
vi.mock('swr', () => ({
  default: () => ({ data: { providers: [] }, error: undefined }),
}));
vi.mock('next/dynamic', () => ({
  default: () => () => null,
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

afterEach(() => {
  cleanup();
  mocks.fetchData.mockReset();
  mocks.navigateAfterAuth.mockReset();
  window.localStorage.clear();
});

function mockLoginResponse(body: unknown) {
  mocks.fetchData.mockResolvedValue({
    status: 200,
    headers: { get: () => null },
    json: async () => body,
  });
}

async function submitLogin() {
  render(<Login />);
  fireEvent.change(screen.getByPlaceholderText('Email Address'), {
    target: { value: 'invitee@example.com' },
  });
  fireEvent.change(screen.getByPlaceholderText('Password'), {
    target: { value: 'secret123' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
}

describe('Login', () => {
  it('renders a native POST form before hydration', () => {
    const html = renderToString(<Login />);
    const form = new DOMParser().parseFromString(html, 'text/html').querySelector('form');

    expect(form?.getAttribute('method')).toBe('post');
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

      await submitLogin();

      expect(await screen.findByText(message)).toBeTruthy();
      expect(screen.getByText('Continue to dashboard')).toBeTruthy();
      expect(mocks.fetchData).toHaveBeenCalledWith(
        '/auth/login',
        expect.objectContaining({ method: 'POST' })
      );
    }
  );

  it('sends "Continue to dashboard" through the stored returnUrl', async () => {
    window.localStorage.setItem('returnUrl', '/oauth/authorize?client_id=x');
    mockLoginResponse({
      login: true,
      inviteError: 'invitation_already_used',
    });

    await submitLogin();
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

    await submitLogin();

    await waitFor(() =>
      expect(mocks.fetchData).toHaveBeenCalledWith(
        '/auth/login',
        expect.objectContaining({ method: 'POST' })
      )
    );
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
