import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchMock, userState } = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  userState: {
    current: null as Record<string, unknown> | null,
  },
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => userState.current,
}));

import { EmailVerificationComponent } from './email-verification.component';

const response = (body: unknown, ok = true) =>
  ({ ok, json: vi.fn(async () => body) }) as unknown as Response;

describe('EmailVerificationComponent', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    userState.current = {
      email: 'jane@acme.com',
      emailVerified: false,
    };
  });

  afterEach(cleanup);

  it('shows the verified state without a resend button', () => {
    userState.current = { email: 'jane@acme.com', emailVerified: true };
    render(<EmailVerificationComponent />);

    expect(screen.getByText('Verified')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Send verification email' })).toBeNull();
  });

  it('requests a verification email and confirms it was sent', async () => {
    fetchMock.mockResolvedValue(response({ sent: true }));
    render(<EmailVerificationComponent />);

    fireEvent.click(screen.getByRole('button', { name: 'Send verification email' }));

    await screen.findByText('Verification email sent. Check your inbox for the link.');
    expect(fetchMock).toHaveBeenCalledWith('/user/email-verification', {
      method: 'POST',
    });
  });

  it('switches to verified when the server reports the address is already verified', async () => {
    fetchMock.mockResolvedValue(
      response({ sent: false, alreadyVerified: true })
    );
    render(<EmailVerificationComponent />);

    fireEvent.click(screen.getByRole('button', { name: 'Send verification email' }));

    await screen.findByText('Verified');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Send verification email' })).toBeNull();
  });

  it('shows the server error when the email cannot be sent', async () => {
    fetchMock.mockResolvedValue(
      response({ message: 'Email delivery is not configured' }, false)
    );
    render(<EmailVerificationComponent />);

    fireEvent.click(screen.getByRole('button', { name: 'Send verification email' }));

    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe(
        'Email delivery is not configured'
      )
    );
  });

  it('explains that placeholder addresses cannot be verified', () => {
    userState.current = {
      email: 'wallet_abc123',
      emailVerified: false,
    };
    render(<EmailVerificationComponent />);

    expect(
      screen.getByText(
        'This account uses a placeholder address that cannot receive email, so it cannot be verified.'
      )
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Send verification email' })).toBeNull();
  });
});
