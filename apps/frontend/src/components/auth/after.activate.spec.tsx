import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetch,
}));
vi.mock('next/navigation', () => ({
  useParams: () => ({ code: 'activation-code' }),
}));
vi.mock('react-use-cookie', () => ({ default: () => ['visitor-1'] }));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

import { AfterActivate } from './after.activate';

const submitWithActivation = async (result: { can: boolean; reason?: string }) => {
  mocks.fetch.mockResolvedValue({ json: async () => result });
  const { container } = render(<AfterActivate />);
  const [password, repeat] = Array.from(
    container.querySelectorAll('input[type="password"]')
  ) as HTMLInputElement[];
  fireEvent.change(password, { target: { value: 'new-password' } });
  fireEvent.change(repeat, { target: { value: 'new-password' } });
  fireEvent.click(screen.getByRole('button', { name: 'Activate' }));
  await waitFor(() => expect(mocks.fetch).toHaveBeenCalled());
};

describe('AfterActivate', () => {
  beforeEach(() => {
    mocks.fetch.mockReset();
  });

  it('shows a set-password form instead of activating with the stored password', () => {
    const html = renderToString(<AfterActivate />);
    const form = new DOMParser()
      .parseFromString(html, 'text/html')
      .querySelector('form');
    const passwordInputs = html.match(/type="password"/g) ?? [];

    expect(form?.getAttribute('method')).toBe('post');
    expect(passwordInputs).toHaveLength(2);
    expect(html).toContain('Choose a password to activate your account.');
    expect(html).toContain('This replaces any password set before activation.');
    expect(html).not.toContain('This user is already activated');
  });

  it('reports an invalid activation link instead of an active account', async () => {
    await submitWithActivation({ can: false, reason: 'invalid' });

    await screen.findByText('This activation link is invalid or has expired. Please request a new one.');
    expect(screen.queryByText(/This user is already activated/)).toBeNull();
    expect(screen.getByRole('link', { name: 'Resend Activation Email' }).getAttribute('href')).toBe(
      '/auth/activate'
    );
  });

  it('retains the already-active state', async () => {
    await submitWithActivation({ can: false, reason: 'already_activated' });

    await screen.findByText(/This user is already activated/);
    expect(screen.queryByText(/This activation link is invalid/)).toBeNull();
  });
});
