import 'reflect-metadata';
import React from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import dayjs from 'dayjs';
import { useLaunchStore } from '@postmill-ai/frontend/components/composer/store';
import { ExistingDataContextProvider } from '@postmill-ai/frontend/components/launches/helpers/use.existing.data';
import { PostComment } from '@postmill-ai/frontend/components/composer/providers/post-comment.enum';
import { useFormContext } from 'react-hook-form';
import { withProvider } from './high.order.provider';

const fetchMock = vi.fn();

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));

vi.mock('swr', () => ({
  default: () => ({ data: { internalPlugs: [] }, isLoading: false }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

vi.mock(
  '@postmill-ai/frontend/components/launches/general.preview.component',
  async () => {
    const ReactActual = await import('react');
    const { IntegrationContext } = await import(
      '@postmill-ai/frontend/components/launches/helpers/use.integration'
    );
    return {
      GeneralPreviewComponent: () => {
        const { date, postState } = ReactActual.useContext(IntegrationContext);
        return (
          <div
            data-testid="preview"
            data-date={date.toISOString()}
            data-post-state={postState}
          />
        );
      },
    };
  }
);

vi.mock('@postmill-ai/frontend/components/composer/providers/channel.global.plugs', () => ({
  ChannelGlobalPlugs: () => null,
}));

vi.mock('@postmill-ai/frontend/components/launches/internal.channels', () => ({
  InternalChannels: () => null,
}));

vi.mock('@postmill-ai/react/helpers/safe.image', () => ({
  default: () => null,
}));

const channel = {
  id: 'channel-1',
  identifier: 'x',
  name: 'Test channel',
  picture: null,
  additionalSettings: '[]',
  editor: 'normal',
} as any;

const TestProvider = withProvider({
  postComment: PostComment.ALL,
  minimumCharacters: [],
  SettingsComponent: null,
  maximumCharacters: 100,
});

const TestSettings = () => {
  const { register } = useFormContext();
  return <input aria-label="Title" {...register('title')} />;
};

const TestProviderWithSettings = withProvider({
  postComment: PostComment.ALL,
  minimumCharacters: [],
  SettingsComponent: TestSettings,
  maximumCharacters: 100,
});

const selectChannel = () => {
  useLaunchStore.getState().addOrRemoveSelectedIntegration(channel, {});
};

describe('withProvider selection lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useLaunchStore.getState().reset();
    useLaunchStore.getState().setAllIntegrations([channel]);
    useLaunchStore.getState().setDummy(true);
    selectChannel();
  });

  afterEach(() => {
    cleanup();
    useLaunchStore.getState().reset();
  });

  it('unmounts cleanly when its channel is removed and can be selected again', () => {
    const { container } = render(<TestProvider id={channel.id} />);
    expect(container.firstChild).not.toBeNull();

    act(() => selectChannel());
    expect(container.firstChild).toBeNull();

    act(() => selectChannel());
    expect(container.firstChild).not.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('focuses the requested provider settings field', () => {
    vi.useFakeTimers();
    const settingsRoot = document.createElement('div');
    settingsRoot.id = 'social-settings';
    document.body.appendChild(settingsRoot);
    const ref = useLaunchStore.getState().selectedIntegrations[0].ref;
    render(<TestProviderWithSettings id={channel.id} ref={ref} />);

    act(() => ref?.current.fix('title'));
    act(() => vi.runAllTimers());

    expect(document.activeElement).toBe(document.querySelector('input[aria-label="Title"]'));
    settingsRoot.remove();
    vi.useRealTimers();
  });

  it('provides the existing post state and current composer date to the preview', () => {
    const initialDate = dayjs('2026-11-20T10:00:00');
    act(() => {
      useLaunchStore.getState().setCurrent(channel.id);
      useLaunchStore.getState().setDate(initialDate);
      useLaunchStore.getState().setGlobalValue([
        { id: 'post-1', content: 'Main post', delay: 0, media: [] },
      ]);
    });

    const { getByTestId } = render(
      <ExistingDataContextProvider
        value={{
          integration: channel.id,
          posts: [{ id: 'post-1', state: 'DRAFT' }],
          settings: {},
        }}
      >
        <TestProvider id={channel.id} />
      </ExistingDataContextProvider>
    );

    expect(getByTestId('preview').getAttribute('data-post-state')).toBe('DRAFT');
    expect(getByTestId('preview').getAttribute('data-date')).toBe(
      initialDate.toISOString()
    );

    const nextDate = dayjs('2026-11-21T16:05:00');
    act(() => useLaunchStore.getState().setDate(nextDate));
    expect(getByTestId('preview').getAttribute('data-date')).toBe(
      nextDate.toISOString()
    );
  });
});
