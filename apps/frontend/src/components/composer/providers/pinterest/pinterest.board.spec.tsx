import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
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
    ProviderFunctionError: () => <div role="alert">error</div>,
  }),
);

vi.mock('@postmill-ai/frontend/components/launches/helpers/use.values', () => ({
  useSettings: () => ({ getValues: () => ({}) }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

import { PinterestBoard } from './pinterest.board';

const TestBoard = () => {
  const form = useForm();
  return (
    <FormProvider {...form}>
      <PinterestBoard name="board" onChange={vi.fn()} />
    </FormProvider>
  );
};

const emptyMessage = 'No boards found, you have to create a board first';

describe('PinterestBoard', () => {
  afterEach(() => {
    cleanup();
    mocks.reload.mockReset();
  });

  it('renders nothing while the initial board list is loading', () => {
    mocks.state = {
      items: [],
      error: null,
      loading: true,
      reload: mocks.reload,
    };

    render(<TestBoard />);

    expect(screen.queryByText(emptyMessage)).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows the empty-list message once loading finishes with no boards', () => {
    mocks.state = {
      items: [],
      error: null,
      loading: false,
      reload: mocks.reload,
    };

    render(<TestBoard />);

    expect(screen.getByText(emptyMessage)).toBeTruthy();
  });

  it('renders the boards once the lookup succeeds', () => {
    mocks.state = {
      items: [{ id: 'b1', name: 'Recipes' }],
      error: null,
      loading: false,
      reload: mocks.reload,
    };

    render(<TestBoard />);

    expect(screen.getByRole('combobox')).toBeTruthy();
    expect(screen.getByText('Recipes')).toBeTruthy();
  });
});
