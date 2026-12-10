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

const renderComposer = (intervalInDays?: number) =>
  render(
    <ExistingDataContextProvider
      value={{
        ...existingData,
        posts: existingData.posts.map((post) => ({ ...post, intervalInDays })),
      }}
    >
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

const renderTemplateComposer = (inter?: number) =>
  render(
    <ExistingDataContextProvider value={{} as any}>
      <Composer
        allIntegrations={[channel]}
        integrations={[channel]}
        set={{
          ...(inter === undefined ? {} : { inter }),
          posts: [
            {
              integration: { id: channel.id },
              settings: {},
              value: [{ content: 'Template body' }],
            },
          ],
        }}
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

  // Regression (KAN-748): after editing a repeating post and closing the
  // composer, a brand-new post inherited the repeat interval. `ManageModal`
  // only adds `inter` to the create payload when the store's `repeater` is
  // truthy (manage.modal.tsx), so the new post was silently created repeating.
  it('does not carry the previous post repeat interval into a new post', async () => {
    const edited = renderComposer(7);
    await expectLoadedPost();
    expect(useLaunchStore.getState().repeater).toBe(7);

    // Closing the composer unmounts it and runs the init effect's cleanup.
    edited.unmount();

    renderNewComposer();
    await waitFor(() =>
      expect(useLaunchStore.getState().global.length).toBeGreaterThan(0)
    );
    expect(useLaunchStore.getState().repeater).toBeUndefined();
  });

  // Regression (KAN-803): opening a saved template never read its `inter` back,
  // so a template saved with "Repeat weekly" loaded with no repeat.
  it('restores a positive repeat interval when opening a template', async () => {
    renderTemplateComposer(7);

    await waitFor(() =>
      expect(useLaunchStore.getState().global.length).toBeGreaterThan(0)
    );
    expect(useLaunchStore.getState().repeater).toBe(7);
  });

  it.each([0, -3])(
    'loads a template with a nonpositive interval (%i days) as no repeat',
    async (inter) => {
      renderTemplateComposer(inter);

      await waitFor(() =>
        expect(useLaunchStore.getState().global.length).toBeGreaterThan(0)
      );
      expect(useLaunchStore.getState().repeater).toBeUndefined();
    }
  );
});
