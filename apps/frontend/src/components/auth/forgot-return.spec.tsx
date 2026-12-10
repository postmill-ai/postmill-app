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
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

import { ForgotReturn } from './forgot-return';

const successText =
  'We successfully reset your password. You can now login with your';
const expiredText =
  'Your password reset link has expired. Please try again.';

const submitPasswordReset = () => {
  fireEvent.change(screen.getByPlaceholderText('Password'), {
    target: { value: 'new-password' },
  });
  fireEvent.change(screen.getByPlaceholderText('Repeat Password'), {
    target: { value: 'new-password' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Change Password' }));
};

describe('ForgotReturn', () => {
  beforeEach(() => {
    mocks.fetch.mockReset();
  });

  it('renders a native POST form before hydration', () => {
    const html = renderToString(<ForgotReturn token="reset-token" />);
    const form = new DOMParser().parseFromString(html, 'text/html').querySelector('form');

    expect(form?.getAttribute('method')).toBe('post');
  });

  it('keeps the form and shows the expired-link error when reset fails', async () => {
    mocks.fetch.mockResolvedValue({
      json: vi.fn().mockResolvedValue({ reset: false }),
    });
    render(<ForgotReturn token="reset-token" />);

    submitPasswordReset();

    expect(await screen.findByText(expiredText)).toBeTruthy();
    expect(screen.queryByText(successText)).toBeNull();
    expect(screen.getByPlaceholderText('Password')).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Change Password' }).getAttribute('aria-busy')
    ).not.toBe('true');
  });

  it('shows the success view when reset succeeds', async () => {
    mocks.fetch.mockResolvedValue({
      json: vi.fn().mockResolvedValue({ reset: true }),
    });
    render(<ForgotReturn token="reset-token" />);

    submitPasswordReset();

    expect(await screen.findByText(successText)).toBeTruthy();
    expect(screen.queryByText(expiredText)).toBeNull();
    expect(screen.queryByPlaceholderText('Password')).toBeNull();
  });
});
