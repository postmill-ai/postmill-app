import React from 'react';
import { renderToString } from 'react-dom/server';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetch,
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

describe('Login', () => {
  beforeEach(() => {
    mocks.fetch.mockReset();
  });

  it('renders a native POST form before hydration', () => {
    const html = renderToString(<Login />);
    const form = new DOMParser().parseFromString(html, 'text/html').querySelector('form');

    expect(form?.getAttribute('method')).toBe('post');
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
