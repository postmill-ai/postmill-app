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

import { Forgot } from './forgot';

const submitEmail = () => {
  fireEvent.change(screen.getByPlaceholderText('Email Address'), {
    target: { value: 'person@example.test' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Send Password Reset Email' }));
};

describe('Forgot', () => {
  beforeEach(() => {
    mocks.fetch.mockReset();
  });

  it.each([
    ['throttled response', { ok: false, status: 429, json: async () => ({}) }],
    ['network failure', new Error('offline')],
  ])('keeps the form retryable after a $0', async (_name, result) => {
    if (result instanceof Error) {
      mocks.fetch.mockRejectedValue(result);
    } else {
      mocks.fetch.mockResolvedValue(result);
    }
    render(<Forgot />);

    submitEmail();

    await screen.findByText('An error occurred. Please try again.');
    expect(screen.queryByText(/We have send you an email/)).toBeNull();
    expect(
      screen.getByRole('button', { name: 'Send Password Reset Email' }).getAttribute('aria-busy')
    ).not.toBe('true');
  });
});
