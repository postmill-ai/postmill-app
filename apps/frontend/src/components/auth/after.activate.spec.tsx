import React from 'react';
import { render, screen } from '@testing-library/react';
import { SWRConfig } from 'swr';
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
vi.mock('react-use-cookie', () => ({ default: () => [undefined] }));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

import { AfterActivate } from './after.activate';

const renderWithActivation = async (result: { can: boolean; reason?: string }) => {
  mocks.fetch.mockResolvedValue({ json: async () => result });
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <AfterActivate />
    </SWRConfig>
  );
};

describe('AfterActivate', () => {
  beforeEach(() => {
    mocks.fetch.mockReset();
  });

  it('reports an invalid activation link instead of an active account', async () => {
    await renderWithActivation({ can: false, reason: 'invalid' });

    await screen.findByText('This activation link is invalid or has expired. Please request a new one.');
    expect(screen.queryByText(/This user is already activated/)).toBeNull();
    expect(screen.getByRole('link', { name: 'Resend Activation Email' }).getAttribute('href')).toBe(
      '/auth/activate'
    );
  });

  it('retains the already-active state', async () => {
    await renderWithActivation({ can: false, reason: 'already_activated' });

    await screen.findByText(/This user is already activated/);
    expect(screen.queryByText(/This activation link is invalid/)).toBeNull();
  });
});
