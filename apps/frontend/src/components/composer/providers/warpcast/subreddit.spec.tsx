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
  () => ({
    useCustomProviderFunction: () => ({ get: mocks.get }),
  }),
);

vi.mock('@postmill-ai/frontend/components/launches/helpers/use.values', () => ({
  useSettings: () => ({ formState: { errors: {} }, getValues: () => ({}) }),
}));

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
      <Subreddit name="warpcast.subreddit" onChange={mocks.onChange} />
    </FormProvider>
  );
};

describe('Warpcast channel lookup', () => {
  beforeEach(() => {
    mocks.get.mockReset();
    mocks.onChange.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it('makes each search result keyboard-focusable with a focus-visible ring', async () => {
    mocks.get.mockResolvedValueOnce([{ id: '1', name: 'selfhosted' }]);

    render(<TestSubreddit />);

    fireEvent.input(screen.getByRole('textbox'), {
      target: { value: 'selfhosted' },
    });

    const option = await screen.findByRole('button', { name: 'selfhosted' });
    option.focus();
    expect(document.activeElement).toBe(option);
    expect(option.className).toContain('focus-visible:ring-2');

    fireEvent.click(option);

    await waitFor(() =>
      expect(mocks.onChange).toHaveBeenCalledWith({
        target: {
          name: 'warpcast.subreddit',
          value: expect.objectContaining({
            id: '1',
            subreddit: 'selfhosted',
          }),
        },
      }),
    );
    expect(mocks.get).toHaveBeenCalledWith('subreddits', {
      word: 'selfhosted',
    });
  });
});
