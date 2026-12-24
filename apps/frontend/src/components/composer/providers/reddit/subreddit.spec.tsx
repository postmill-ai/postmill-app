import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FormProvider, useForm } from 'react-hook-form';

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  onChange: vi.fn(),
}));

vi.mock(
  '@postmill-ai/frontend/components/launches/helpers/use.custom.provider.function',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@postmill-ai/frontend/components/launches/helpers/use.custom.provider.function')
      >();
    return {
      ...actual,
      useCustomProviderFunction: () => ({ get: mocks.get }),
    };
  },
);

vi.mock(
  '@postmill-ai/frontend/components/launches/helpers/use.integration',
  () => ({
    useIntegration: () => ({
      integration: { id: 'int-1', identifier: 'reddit' },
      date: undefined as undefined,
    }),
  }),
);

vi.mock(
  '@postmill-ai/frontend/components/launches/helpers/use.post.recovery',
  () => ({
    usePostRecovery: () => ({
      reconnectChannel: vi.fn(),
      reconnectingChannelId: null as null,
    }),
  }),
);

vi.mock('@postmill-ai/frontend/components/launches/helpers/use.values', () => ({
  useSettings: () => ({ formState: { errors: {} }, getValues: () => ({}) }),
}));

vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: (selector: (state: { dummy: boolean }) => unknown) =>
    selector({ dummy: false }),
}));

vi.mock(
  '@postmill-ai/frontend/components/post-url-selector/post.url.selector',
  () => ({
    useShowPostSelector: () => vi.fn(),
  }),
);

vi.mock('use-debounce', () => ({
  useDebouncedCallback: (callback: (...args: any[]) => unknown) => callback,
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

import { IntegrationFunctionError } from '@postmill-ai/frontend/components/launches/helpers/use.custom.provider.function';
import { Subreddit } from './subreddit';

const name = 'reddit.subreddit';

const TestSubreddit = () => {
  const form = useForm();
  return (
    <FormProvider {...form}>
      <Subreddit name={name} onChange={mocks.onChange} />
    </FormProvider>
  );
};

describe('Reddit Subreddit lookup', () => {
  beforeEach(() => {
    mocks.get.mockReset();
    mocks.onChange.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it('renders each search result as a keyboard-accessible button', async () => {
    mocks.get
      .mockResolvedValueOnce([{ id: '1', name: 'selfhosted' }])
      .mockResolvedValueOnce({
        subreddit: 'selfhosted',
        allow: ['self'],
        flairs: [],
      });

    render(<TestSubreddit />);

    fireEvent.input(screen.getByRole('textbox'), {
      target: { value: 'selfhosted' },
    });

    const option = await screen.findByRole('button', { name: 'selfhosted' });
    option.focus();
    expect(document.activeElement).toBe(option);
    expect(option.className).toContain('focus-visible:ring-2');
    fireEvent.click(option);

    await waitFor(() => expect(mocks.onChange).toHaveBeenCalled());
    expect(mocks.get).toHaveBeenCalledWith('subreddits', {
      word: 'selfhosted',
    });
    expect(mocks.get).toHaveBeenCalledWith('restrictions', {
      subreddit: 'selfhosted',
    });
  });

  it('shows a failed restrictions lookup with retry and keeps the input usable', async () => {
    mocks.get
      .mockResolvedValueOnce([{ id: '1', name: 'selfhosted' }])
      .mockRejectedValueOnce(
        new IntegrationFunctionError('Failed to fetch', {
          reason: 'provider',
          retryable: true,
          detail: 'Reddit restrictions failed: missing_scope',
        }),
      )
      .mockResolvedValueOnce({
        subreddit: 'selfhosted',
        allow: ['self'],
        flairs: [],
      });

    render(<TestSubreddit />);

    const input = screen.getByRole('textbox');
    fireEvent.input(input, { target: { value: 'selfhosted' } });

    fireEvent.click(await screen.findByText('selfhosted'));

    expect((await screen.findByRole('alert')).textContent).toContain(
      'Reddit restrictions failed: missing_scope',
    );
    expect((input as HTMLInputElement).readOnly).toBe(false);
    expect(mocks.onChange).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

    await waitFor(() =>
      expect(mocks.onChange).toHaveBeenCalledWith({
        target: {
          name,
          value: {
            subreddit: 'selfhosted',
            allow: ['self'],
            flairs: [],
            type: 'self',
            media: [],
          },
        },
      }),
    );
    expect(screen.queryByRole('alert')).toBeNull();
    expect(mocks.get).toHaveBeenCalledTimes(3);
  });

  it('shows a failed search with retry instead of leaving the rejection unhandled', async () => {
    mocks.get
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce([{ id: '1', name: 'selfhosted' }]);

    render(<TestSubreddit />);

    fireEvent.input(screen.getByRole('textbox'), {
      target: { value: 'self' },
    });

    expect((await screen.findByRole('alert')).textContent).toContain(
      'Could not load the options. Please try again.',
    );

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

    expect(await screen.findByText('selfhosted')).toBeTruthy();
    expect(mocks.get).toHaveBeenCalledTimes(2);
  });
});
