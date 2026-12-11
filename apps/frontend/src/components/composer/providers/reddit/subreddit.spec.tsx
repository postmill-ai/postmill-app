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
      date: undefined,
    }),
  }),
);

vi.mock(
  '@postmill-ai/frontend/components/launches/helpers/use.post.recovery',
  () => ({
    usePostRecovery: () => ({
      reconnectChannel: vi.fn(),
      reconnectingChannelId: null,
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

import { Subreddit } from './subreddit';

const TestSubreddit = () => {
  const form = useForm();
  return (
    <FormProvider {...form}>
      <Subreddit name="reddit.subreddit" onChange={mocks.onChange} />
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
});
