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

const linkedinChannel = {
  id: 'channel-2',
  identifier: 'linkedin',
  name: 'LinkedIn channel',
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

  it('restores shared content and per-channel overrides from a v2 template', async () => {
    const template = {
      version: 2,
      posts: [
        {
          integration: { id: channel.id },
          settings: {},
          value: [{ content: '<p>X only</p>', delay: 0, image: [] }],
        },
        {
          integration: { id: linkedinChannel.id },
          settings: {},
          value: [{ content: '<p>Shared</p>', delay: 0, image: [] }],
        },
      ],
      global: [{ content: '<p>Shared</p>', delay: 0, image: [] }],
      internal: [
        {
          integration: { id: channel.id },
          value: [
            {
              content: '<p>X only</p>',
              delay: 10,
              image: [{ id: 'media-1', path: 'x.jpg' }],
            },
          ],
        },
      ],
    };

    render(
      <ExistingDataContextProvider value={{} as any}>
        <Composer
          allIntegrations={[channel, linkedinChannel]}
          integrations={[channel, linkedinChannel]}
          set={template}
        />
      </ExistingDataContextProvider>
    );

    await waitFor(() => {
      expect(
        useLaunchStore.getState().selectedIntegrations.map(
          (item) => item.integration.id
        )
      ).toEqual([channel.id, linkedinChannel.id]);
      expect(
        useLaunchStore.getState().internal.map((item) => item.integration.id)
      ).toEqual([channel.id]);
    });

    const state = useLaunchStore.getState();
    expect(state.global.map((value) => value.content)).toEqual([
      '<p>Shared</p>',
    ]);
    const override = state.internal[0];
    expect(override.integrationValue).toHaveLength(1);
    expect(override.integrationValue[0]).toMatchObject({
      content: '<p>X only</p>',
      delay: 10,
      media: [expect.objectContaining({ id: 'media-1', path: 'x.jpg' })],
    });
    expect(
      state.internal.some(
        (item) => item.integration.id === linkedinChannel.id
      )
    ).toBe(false);
  });
});
