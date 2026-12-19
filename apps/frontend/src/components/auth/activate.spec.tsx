import React from 'react';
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

import { Activate } from './activate';

describe('Activate', () => {
  beforeEach(() => {
    mocks.fetch.mockReset();
  });

  it('shows the already-active state returned by resend', async () => {
    mocks.fetch.mockResolvedValue({
      json: async () => ({ success: false, message: 'Account is already activated' }),
    });
    render(<Activate />);

    fireEvent.change(screen.getByPlaceholderText('Email Address'), {
      target: { value: 'person@example.test' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Resend Activation Email' }));

    await screen.findByText('Great news! Your account is already activated.');
    expect(screen.getByRole('link', { name: 'Go to Login' }).getAttribute('href')).toBe('/auth/login');
  });
});
