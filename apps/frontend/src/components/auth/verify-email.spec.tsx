import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchMock } = vi.hoisted(() => ({
  fetchMock: vi.fn(),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

import { VerifyEmail } from './verify-email';

const response = (body: unknown, ok = true) =>
  ({ ok, json: vi.fn(async () => body) }) as unknown as Response;

describe('VerifyEmail', () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  afterEach(cleanup);

  it('posts the code and confirms the address is verified', async () => {
    fetchMock.mockResolvedValue(response({ verified: true }));
    render(<VerifyEmail code="verification-token" />);

    fireEvent.click(screen.getByRole('button', { name: 'Verify email address' }));

    await screen.findByText(
      'Your email address is verified. You can close this tab and return to your account.'
    );
    expect(fetchMock).toHaveBeenCalledWith('/auth/verify-email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'verification-token' }),
    });
    expect(
      screen.getByRole('link', { name: 'Go to account settings' }).getAttribute('href')
    ).toBe('/user/me/security');
  });

  it('shows an invalid-link message when the token is rejected', async () => {
    fetchMock.mockResolvedValue(response({ verified: false }));
    render(<VerifyEmail code="expired-token" />);

    fireEvent.click(screen.getByRole('button', { name: 'Verify email address' }));

    await screen.findByText('This verification link is invalid or has expired.');
    expect(
      screen.getByRole('link', { name: 'Request a new link' }).getAttribute('href')
    ).toBe('/user/me/security');
  });
});
