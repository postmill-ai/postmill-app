import 'reflect-metadata';
import React from 'react';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExistingDataContextProvider } from '@postmill-ai/frontend/components/launches/helpers/use.existing.data';
import { Composer } from './composer';
import { useLaunchStore } from './store';
import dayjs from 'dayjs';

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

const mockManageModal = vi.hoisted(() => vi.fn());
vi.mock('@postmill-ai/frontend/components/composer/manage.modal', () => ({
  ManageModal: (props: any) => {
    mockManageModal(props);
    return null;
  },
}));

vi.mock('@postmill-ai/frontend/components/layout/loading', () => ({
  LoadingComponent: () => null,
}));

const channel = {
  id: 'channel-1',
  identifier: 'x',
  name: 'Test channel',
  additionalSettings: '[]',
  editor: 'normal',
} as any;

const existingData = {
  integration: channel.id,
  settings: {},
  posts: [
    {
      id: 'post-1',
      content: 'Loaded existing content',
      delay: 0,
      image: [],
      tags: [],
    },
  ],
};

const renderComposer = () =>
  render(
    <ExistingDataContextProvider value={existingData}>
      <Composer allIntegrations={[channel]} integrations={[channel]} />
    </ExistingDataContextProvider>
  );

const renderNewComposer = (date?: dayjs.Dayjs) =>
  render(
    <ExistingDataContextProvider value={{} as any}>
      <Composer
        allIntegrations={[channel]}
        integrations={[channel]}
        date={date}
      />
    </ExistingDataContextProvider>
  );

const expectLoadedPost = async () => {
  await waitFor(() => {
    expect(useLaunchStore.getState().internal).toEqual([
      expect.objectContaining({
        integration: channel,
        integrationValue: [
          expect.objectContaining({
            id: 'post-1',
            content: '<p>Loaded existing content</p>',
          }),
        ],
      }),
    ]);
  });
};

describe('Composer existing-data initialization', () => {
  beforeEach(() => {
    mockManageModal.mockClear();
    useLaunchStore.getState().reset();
  });

  afterEach(() => {
    cleanup();
    // `repeater` is not part of the store's initial state yet, so reset() does
    // not clear it — clear it explicitly to keep tests isolated.
    useLaunchStore.setState({ repeater: undefined });
    useLaunchStore.getState().reset();
  });

  it('preserves loaded posts when the store is cold', async () => {
    renderComposer();

    await expectLoadedPost();
    expect(useLaunchStore.getState().selectedIntegrations).toHaveLength(1);
  });

  it('requests an automatic date only when no explicit date is supplied', async () => {
    renderNewComposer();
    await waitFor(() => expect(mockManageModal).toHaveBeenCalled());
    expect(mockManageModal.mock.lastCall?.[0].autoDate).toBe(true);
  });

  it('marks an explicit new-post date as authoritative', async () => {
    renderNewComposer(dayjs('2026-06-02T10:00:00Z'));
    await waitFor(() => expect(mockManageModal).toHaveBeenCalled());
    expect(mockManageModal.mock.lastCall?.[0].autoDate).toBe(false);
  });

  it('preserves loaded posts when a stale selection mounts the editor first', async () => {
    useLaunchStore
      .getState()
      .addOrRemoveSelectedIntegration({ ...channel, id: 'channel-2' }, {});

    renderComposer();

    await expectLoadedPost();
    expect(
      useLaunchStore
        .getState()
        .selectedIntegrations.some((item) => item.integration.id === channel.id)
    ).toBe(true);
  });

  it('restores a set\u2019s channels and repeat interval', async () => {
    render(
      <ExistingDataContextProvider value={{} as any}>
        <Composer
          allIntegrations={[channel]}
          integrations={[channel]}
          set={{
            inter: 7,
            posts: [
              {
                integration: { id: channel.id },
                settings: {},
                value: [{ content: 'Weekly launch', delay: 0 }],
              },
            ],
          }}
        />
      </ExistingDataContextProvider>
    );

    await waitFor(() => {
      const state = useLaunchStore.getState();
      expect(state.selectedIntegrations.map((item) => item.integration.id)).toEqual([
        channel.id,
      ]);
      expect(state.repeater).toBe(7);
      expect(state.global[0]?.content).toBe('<p>Weekly launch</p>');
    });
  });
});
