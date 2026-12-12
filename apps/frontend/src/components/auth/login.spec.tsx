import React from 'react';
import { renderToString } from 'react-dom/server';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.hoisted(() => vi.fn());

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));
vi.mock('swr', () => ({
  default: () => ({ data: { providers: [] }, error: undefined }),
}));
vi.mock('next/dynamic', () => ({
  default: () => () => null,
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
// The DTO pulls @prisma/client into jsdom; the resolver only needs to let the
// submitted values through for this interaction test.
vi.mock('@postmill-ai/nestjs-libraries/dtos/auth/login.user.dto', () => ({
  LoginUserDto: class LoginUserDto {},
}));
vi.mock('@hookform/resolvers/class-validator', () => ({
  classValidatorResolver: () => async (values: unknown) => ({ values, errors: {} }),
}));

import { Login } from './login';

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => ({
    ok: true,
    status: 200,
    json: async () => ({}),
    text: async () => '',
  }));
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('Login', () => {
  it('renders a native POST form before hydration', () => {
    const html = renderToString(<Login />);
    const form = new DOMParser().parseFromString(html, 'text/html').querySelector('form');

    expect(form?.getAttribute('method')).toBe('post');
  });

  it('keeps the resend activation link visible after a failed login', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/auth/login') {
        return { status: 400, text: async () => 'Invalid credentials' };
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
    });

    render(<Login />);

    const initialLink = screen.getByRole('link', { name: 'Resend Activation Email' });
    expect(initialLink.getAttribute('href')).toBe('/auth/activate');

    fireEvent.change(screen.getByPlaceholderText('Email Address'), {
      target: { value: 'person@example.com' },
    });
    fireEvent.change(screen.getByPlaceholderText('Password'), {
      target: { value: 'secret' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('/auth/login', expect.anything())
    );
    await waitFor(() => expect(screen.getByText('Invalid credentials')).toBeTruthy());

    expect(screen.getByRole('link', { name: 'Resend Activation Email' })).toBeTruthy();
    expect(screen.queryByText('Your account is not activated yet. Please check your email for the activation link.')).toBeNull();
  });
});
