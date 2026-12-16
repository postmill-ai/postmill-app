import React from 'react';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FormProvider, useForm } from 'react-hook-form';
import { DribbbleTeams } from './dribbble.teams';

const get = vi.hoisted(() => vi.fn());
const onChange = vi.hoisted(() => vi.fn());

vi.mock(
  '@postmill-ai/frontend/components/launches/helpers/use.custom.provider.function',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@postmill-ai/frontend/components/launches/helpers/use.custom.provider.function')
      >();
    return {
      ...actual,
      useCustomProviderFunction: () => ({ get }),
    };
  },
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

const TestTeams = () => {
  const form = useForm();
  return (
    <FormProvider {...form}>
      <DribbbleTeams name="team" onChange={onChange} />
    </FormProvider>
  );
};

describe('DribbbleTeams', () => {
  afterEach(() => {
    cleanup();
    get.mockReset();
    onChange.mockReset();
  });

  it('renders an error with retry instead of nothing when the team lookup fails', async () => {
    get.mockRejectedValue(new Error('Failed to fetch'));
    render(<TestTeams />);

    await waitFor(() => expect(get).toHaveBeenCalledWith('teams', undefined));
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('renders the selector and reports the selected team when the lookup succeeds', async () => {
    get.mockResolvedValue([
      { id: 'team-1', name: 'Designers' },
      { id: 'team-2', name: 'Illustrators' },
    ]);
    render(<TestTeams />);

    const select = await screen.findByRole('combobox');
    expect(screen.getByRole('option', { name: 'Designers' })).toBeTruthy();
    expect(screen.getByRole('option', { name: 'Illustrators' })).toBeTruthy();

    fireEvent.change(select, { target: { value: 'team-1' } });

    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        target: expect.objectContaining({
          value: 'team-1',
          name: 'team',
        }),
      }),
    );
  });

  it('renders no selector when the account has no teams', async () => {
    get.mockResolvedValue([]);
    const { container } = render(<TestTeams />);

    await waitFor(() => expect(get).toHaveBeenCalledWith('teams', undefined));
    await waitFor(() => expect(container.firstChild).toBeNull());
    expect(screen.queryByRole('combobox')).toBeNull();
  });
});
