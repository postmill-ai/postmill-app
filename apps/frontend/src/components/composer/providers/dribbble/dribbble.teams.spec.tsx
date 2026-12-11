import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FormProvider, useForm } from 'react-hook-form';

const mocks = vi.hoisted(() => ({
  reload: vi.fn(),
  state: {
    items: [] as { id: string; name: string }[],
    error: null as Error | null,
    loading: false,
    reload: vi.fn(),
  },
}));

vi.mock(
  '@postmill-ai/frontend/components/launches/helpers/use.provider.function.list',
  () => ({
    useProviderFunctionList: () => mocks.state,
  }),
);

vi.mock(
  '@postmill-ai/frontend/components/composer/providers/shared/provider-function-error',
  () => ({
    ProviderFunctionError: ({ onRetry }: { onRetry: () => void }) => (
      <button type="button" onClick={onRetry}>
        Try again
      </button>
    ),
  }),
);

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

import { DribbbleTeams } from './dribbble.teams';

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
    mocks.reload.mockReset();
  });

  it('renders an error with retry instead of nothing when the team lookup fails', () => {
    mocks.state = {
      items: [],
      error: new Error('Failed to fetch'),
      loading: false,
      reload: mocks.reload,
    };

    render(<TestTeams />);

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(mocks.reload).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('renders the teams once the lookup succeeds', () => {
    mocks.state = {
      items: [{ id: 't1', name: 'Solstice' }],
      error: null,
      loading: false,
      reload: mocks.reload,
    };

    render(<TestTeams />);

    expect(screen.getByRole('combobox')).toBeTruthy();
    expect(screen.getByText('Solstice')).toBeTruthy();
  });
});
