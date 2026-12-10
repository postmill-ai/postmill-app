import React from 'react';
import { renderToString } from 'react-dom/server';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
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

const submitValidPasswords = () => {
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

  it('keeps an expired reset form visible and retryable', async () => {
    mocks.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ reset: false }),
    });
    render(<ForgotReturn token="reset-token" />);

    submitValidPasswords();

    await screen.findByText('Your password reset link has expired. Please try again.');
    expect(screen.queryByText(/We successfully reset your password/)).toBeNull();
    expect(
      screen.getByRole('button', { name: 'Change Password' }).getAttribute('aria-busy')
    ).not.toBe('true');
  });

  it('shows the success view when reset succeeds', async () => {
    mocks.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ reset: true }),
    });
    render(<ForgotReturn token="reset-token" />);

    submitValidPasswords();

    await screen.findByText(/We successfully reset your password/);
    expect(
      screen.queryByText('Your password reset link has expired. Please try again.')
    ).toBeNull();
    expect(screen.queryByPlaceholderText('Password')).toBeNull();
  });

  it.each([
    ['non-OK response', { ok: false, status: 500, json: async () => ({}) }],
    ['network failure', new Error('offline')],
  ])('shows a retryable error after a $0', async (_name, result) => {
    if (result instanceof Error) {
      mocks.fetch.mockRejectedValue(result);
    } else {
      mocks.fetch.mockResolvedValue(result);
    }
    render(<ForgotReturn token="reset-token" />);

    submitValidPasswords();

    await screen.findByText('An error occurred. Please try again.');
    expect(screen.queryByText(/We successfully reset your password/)).toBeNull();
    expect(
      screen.getByRole('button', { name: 'Change Password' }).getAttribute('aria-busy')
    ).not.toBe('true');
  });
});
