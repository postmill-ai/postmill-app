import React from 'react';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FormProvider, useForm } from 'react-hook-form';
import { DribbbleTeams } from './dribbble.teams';

const get = vi.hoisted(() => vi.fn());

vi.mock(
  '@postmill-ai/frontend/components/launches/helpers/use.custom.provider.function',
  () => ({
    useCustomProviderFunction: () => ({ get }),
  }),
);

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

const TestTeams = () => {
  const form = useForm();
  return (
    <FormProvider {...form}>
      <DribbbleTeams name="team" onChange={vi.fn()} />
    </FormProvider>
  );
};

describe('DribbbleTeams', () => {
  afterEach(() => {
    cleanup();
    get.mockReset();
  });

  it('settles to no teams when the team lookup fails', async () => {
    get.mockRejectedValue(new Error('Failed to fetch'));
    const { container } = render(<TestTeams />);

    await waitFor(() => expect(get).toHaveBeenCalledWith('teams'));
    await waitFor(() => expect(container.firstChild).toBeNull());
  });
});
