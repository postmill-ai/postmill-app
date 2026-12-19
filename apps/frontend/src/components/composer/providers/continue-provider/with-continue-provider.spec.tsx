import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  reload: vi.fn(),
  lastOptions: null as { enabled?: boolean } | null,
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
    useProviderFunctionList: (
      _endpoint: string,
      options: { enabled?: boolean } = {},
    ) => {
      mocks.lastOptions = options;
      return mocks.state;
    },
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

import { withContinueProvider } from './with-continue-provider';

const Continue = withContinueProvider<{ id: string; name: string }, string>({
  endpoint: 'pages',
  titleKey: 'select_page',
  titleDefault: 'Select Page:',
  emptyStateMessages: [{ key: 'no_pages', text: 'No pages found.' }],
  getItemId: (item) => item.id,
  getSelectionValue: (item) => item.id,
  transformSaveData: (selection) => ({ page: selection }),
  isSelected: (item, selection) => selection === item.id,
  renderItem: (item) => <div>{item.name}</div>,
});

describe('withContinueProvider', () => {
  afterEach(() => {
    cleanup();
    mocks.reload.mockReset();
    mocks.lastOptions = null;
  });

  it('shows the provider error and retries instead of an empty list', () => {
    mocks.state = {
      items: [],
      error: new Error('Failed to fetch'),
      loading: false,
      reload: mocks.reload,
    };

    render(<Continue onSave={vi.fn()} existingId={[]} />);

    expect(screen.getByText('Select Page:')).toBeTruthy();
    expect(screen.queryByText('No pages found.')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(mocks.reload).toHaveBeenCalledTimes(1);
  });

  it('renders the loaded accounts once the provider responds', () => {
    mocks.state = {
      items: [{ id: 'p1', name: 'Acme Page' }],
      error: null,
      loading: false,
      reload: mocks.reload,
    };

    render(<Continue onSave={vi.fn()} existingId={[]} />);

    expect(screen.getByText('Acme Page')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  it('explains that every provider account is already connected', () => {
    mocks.state = {
      items: [{ id: 'p1', name: 'Acme Page' }],
      error: null,
      loading: false,
      reload: mocks.reload,
    };

    render(<Continue onSave={vi.fn()} existingId={['p1']} />);

    expect(
      screen.getByText('All available accounts are already connected.'),
    ).toBeTruthy();
    expect(screen.queryByText('No pages found.')).toBeNull();
    expect(screen.queryByText('Acme Page')).toBeNull();
  });

  it('skips the provider call when initial data is supplied', () => {
    mocks.state = {
      items: [],
      error: null,
      loading: false,
      reload: mocks.reload,
    };

    render(
      <Continue
        onSave={vi.fn()}
        existingId={[]}
        initialData={[{ id: 'p2', name: 'Preselected Page' }]}
      />,
    );

    expect(mocks.lastOptions).toEqual({ enabled: false });
    expect(screen.getByText('Preselected Page')).toBeTruthy();
  });
});
