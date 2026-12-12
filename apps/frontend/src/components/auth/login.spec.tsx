import React from 'react';
import { renderToString } from 'react-dom/server';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  storageSet: vi.fn(),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetch,
}));
vi.mock('@postmill-ai/frontend/lib/safe-storage', () => ({
  storageSet: mocks.storageSet,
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

import { Login } from './login';

const submitCredentials = () => {
  fireEvent.change(screen.getByPlaceholderText('Email Address'), {
    target: { value: 'person@example.test' },
  });
  fireEvent.change(screen.getByPlaceholderText('Password'), {
    target: { value: 'local-password' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
};

describe('Login', () => {
  beforeEach(() => {
    mocks.fetch.mockReset();
    mocks.storageSet.mockReset();
  });

  it('renders a native POST form before hydration', () => {
    const html = renderToString(<Login />);
    const form = new DOMParser()
      .parseFromString(html, 'text/html')
      .querySelector('form');

    expect(form?.getAttribute('method')).toBe('post');
    expect(form?.getAttribute('action')).toBe('/auth/native/login');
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

    fireEvent.change(screen.getByPlaceholderText('Email Address'), {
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
});
