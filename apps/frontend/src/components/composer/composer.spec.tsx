import 'reflect-metadata';
import React from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExistingDataContextProvider } from '@postmill-ai/frontend/components/launches/helpers/use.existing.data';
import { Composer } from './composer';
import { useLaunchStore } from './store';
import { SWRConfig } from 'swr';
import { applyTemplateContent } from './template.content';
import dayjs from 'dayjs';

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

const mockManageModal = vi.hoisted(() => vi.fn());
const mockManageModalUnmount = vi.hoisted(() => vi.fn());
vi.mock('@postmill-ai/frontend/components/composer/manage.modal', () => ({
  ManageModal: (props: any): null => {
    React.useEffect(() => () => mockManageModalUnmount(), []);
    mockManageModal(props);
    return null;
  },
}));

vi.mock('@postmill-ai/frontend/components/layout/loading', () => ({
  LoadingComponent: (): null => null,
}));

const channel = {
  id: 'channel-1',
  identifier: 'x',
  name: 'Test channel',
  additionalSettings: '[]',
  editor: 'normal',
} as any;

const secondChannel = {
  id: 'channel-2',
  identifier: 'instagram',
  name: 'Second channel',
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
  group: 'group-1',
  integration: channel.id,
  settings: {},
  posts: [
    {
      id: 'post-1',
      integrationId: channel.id,
      content: 'Loaded existing content',
      delay: 0,
      image: [] as never[],
      tags: [] as never[],
    },
  ],
};

const healthyChannel = {
  ...channel,
  id: 'channel-2',
  name: 'Healthy scheduled channel',
} as any;

// The group endpoint returns every channel's thread in one payload: the root
// posts first, then their replies. Only the disconnected channel's thread is a
// recovery candidate.
const mixedGroup = {
  group: 'group-1',
  integration: channel.id,
  settings: {},
  posts: [
    {
      id: 'post-1',
      integrationId: channel.id,
      integration: { id: channel.id },
      content: 'Disconnected channel content',
      delay: 0,
      image: [] as never[],
      tags: [] as never[],
    },
    {
      id: 'post-2',
      integrationId: healthyChannel.id,
      integration: { id: healthyChannel.id },
      content: 'Healthy scheduled content',
      delay: 0,
      image: [] as never[],
      tags: [] as never[],
      state: 'QUEUE',
      publishDate: '2030-01-01T10:00:00.000Z',
    },
    {
      id: 'post-1-reply',
      integrationId: channel.id,
      content: 'Disconnected channel reply',
      delay: 10,
      image: [] as never[],
      tags: [] as never[],
    },
    {
      id: 'post-2-reply',
      integrationId: healthyChannel.id,
      content: 'Healthy scheduled reply',
      delay: 10,
      image: [] as never[],
      tags: [] as never[],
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
    mockManageModalUnmount.mockClear();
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

  it('selects a preselected channel before mounting with cached signatures', async () => {
    let selectedAtFirstRender: string[] | undefined;
    mockManageModal.mockImplementationOnce(() => {
      selectedAtFirstRender = useLaunchStore
        .getState()
        .selectedIntegrations.map((item) => item.integration.id);
    });

    render(
      <SWRConfig value={{ fallback: { 'signatures-auto': [] } }}>
        <ExistingDataContextProvider value={{} as any}>
          <Composer
            allIntegrations={[channel]}
            integrations={[channel]}
            selectedChannels={[channel.id]}
          />
        </ExistingDataContextProvider>
      </SWRConfig>
    );

    await waitFor(() => expect(mockManageModal).toHaveBeenCalled());
    expect(selectedAtFirstRender).toEqual([channel.id]);
  });

  it('mounts a switched group with its own content and composer context', async () => {
    const integrations = [channel];
    const initialDate = dayjs('2030-06-01T10:00:00Z');
    const initialGroup = {
      ...existingData,
      integration: undefined as undefined,
      posts: [
        {
          ...existingData.posts[0],
          integration: { id: channel.id },
        },
      ],
    };
    const view = render(
      <ExistingDataContextProvider value={initialGroup}>
        <Composer
          allIntegrations={integrations}
          integrations={integrations}
          date={initialDate}
          brandId="brand-1"
          campaignId="campaign-1"
        />
      </ExistingDataContextProvider>
    );
    await expectLoadedPost();
    await waitFor(() => expect(mockManageModal).toHaveBeenCalled());
    act(() => {
      useLaunchStore.getState().setDate(dayjs('2031-01-01T10:00:00Z'));
      useLaunchStore.getState().setDateUserPicked(true);
    });

    let firstNewGroupRender:
      | {
          content: string | undefined;
          selected: string[];
          integrations: string[];
          date: string;
          brandId: string | null;
          campaignId: string | null;
          dateUserPicked: boolean;
        }
      | undefined;
    mockManageModal.mockImplementationOnce(() => {
      const state = useLaunchStore.getState();
      firstNewGroupRender = {
        content: state.global[0]?.content,
        selected: state.selectedIntegrations.map(
          (item) => item.integration.id
        ),
        integrations: state.integrations.map((item) => item.id),
        date: state.date.toISOString(),
        brandId: state.brandId,
        campaignId: state.campaignId,
        dateUserPicked: state.dateUserPicked,
      };
    });
    const nextGroup = {
      ...initialGroup,
      group: 'group-2',
      posts: [
        {
          ...initialGroup.posts[0],
          id: 'post-2',
          content: 'Second group content',
        },
      ],
    };
    const nextDate = dayjs('2032-02-01T10:00:00Z');
    view.rerender(
      <ExistingDataContextProvider value={nextGroup}>
        <Composer
          allIntegrations={integrations}
          integrations={integrations}
          date={nextDate}
          brandId="brand-1"
          campaignId="campaign-1"
        />
      </ExistingDataContextProvider>
    );

    await waitFor(() =>
      expect(firstNewGroupRender).toEqual({
        content: '<p>Second group content</p>',
        selected: [channel.id],
        integrations: [channel.id],
        date: nextDate.toISOString(),
        brandId: 'brand-1',
        campaignId: 'campaign-1',
        dateUserPicked: false,
      })
    );
  });

  it.each(['stable', 'changing'] as const)(
    'preserves composer context when switching channels within a group with %s parent props',
    async (parentProps) => {
      const integrations = [channel, secondChannel];
      const initialDate = dayjs('2030-06-01T10:00:00Z');
      const groupPosts = [
        {
          ...existingData.posts[0],
          integration: { id: channel.id },
        },
        {
          ...existingData.posts[0],
          id: 'post-2',
          integration: { id: secondChannel.id },
          content: 'Second channel content',
        },
      ];
      const initialPost = {
        ...existingData,
        integration: channel.id,
        posts: groupPosts,
      };
      const view = render(
        <ExistingDataContextProvider value={initialPost}>
          <Composer
            allIntegrations={integrations}
            integrations={integrations}
            date={initialDate}
            brandId="brand-1"
          />
        </ExistingDataContextProvider>
      );
      await waitFor(() => {
        expect(mockManageModal).toHaveBeenCalled();
        expect(
          useLaunchStore.getState().internal.find(
            (item) => item.integration.id === secondChannel.id
          )?.integrationValue[0]?.content
        ).toBe('<p>Second channel content</p>');
        expect(
          useLaunchStore.getState().selectedIntegrations.map(
            (item) => item.integration.id
          )
        ).toEqual([channel.id, secondChannel.id]);
      });

      const nextPost = {
        ...initialPost,
        integration: secondChannel.id,
      };
      const nextDate =
        parentProps === 'changing'
          ? dayjs('2030-06-02T10:00:00Z')
          : initialDate;
      const nextComposer = () => (
        <ExistingDataContextProvider value={nextPost}>
          <Composer
            allIntegrations={integrations}
            integrations={integrations}
            date={nextDate}
            brandId="brand-1"
          />
        </ExistingDataContextProvider>
      );
      view.rerender(nextComposer());

      await waitFor(() => {
        const state = useLaunchStore.getState();
        expect(
          state.internal.find(
            (item) => item.integration.id === secondChannel.id
          )?.integrationValue[0]?.content
        ).toBe('<p>Second channel content</p>');
        expect(
          state.selectedIntegrations.map((item) => item.integration.id)
        ).toEqual([channel.id, secondChannel.id]);
        expect(state.current).toBe(secondChannel.id);
        expect(state.integrations.map((item) => item.id)).toEqual([
          channel.id,
          secondChannel.id,
        ]);
        expect(state.date.toISOString()).toBe(nextDate.toISOString());
        expect(state.brandId).toBe('brand-1');
      });
      const renderCount = mockManageModal.mock.calls.length;
      view.rerender(nextComposer());
      expect(mockManageModal.mock.calls.length).toBeGreaterThan(renderCount);
    }
  );

  it('re-seeds integration switches and prunes dropped channel state', async () => {
    const integrations = [channel, secondChannel];
    const initialDate = dayjs('2030-06-01T10:00:00Z');
    const initialPost = {
      ...existingData,
      posts: [
        {
          ...existingData.posts[0],
          integration: { id: channel.id },
          intervalInDays: 2,
          tags: [{ tag: { name: 'before-switch' } }],
        },
      ],
    };
    const view = render(
      <ExistingDataContextProvider value={initialPost}>
        <Composer
          allIntegrations={integrations}
          integrations={integrations}
          date={initialDate}
          brandId="brand-1"
        />
      </ExistingDataContextProvider>
    );
    await waitFor(() => expect(mockManageModal).toHaveBeenCalled());
    act(() => {
      useLaunchStore
        .getState()
        .setDesignManualSelection('post-1:media-1', channel.id, 'output-1');
      useLaunchStore.getState().setChannelPostType(channel.id, 'story');
    });

    const nextPost = {
      ...initialPost,
      integration: secondChannel.id,
      posts: [
        {
          ...existingData.posts[0],
          id: 'post-2',
          integration: { id: secondChannel.id },
          content: 'Second channel content',
          intervalInDays: 5,
          tags: [{ tag: { name: 'after-switch' } }],
        },
      ],
    };
    view.rerender(
      <ExistingDataContextProvider value={nextPost}>
        <Composer
          allIntegrations={integrations}
          integrations={integrations}
          date={initialDate}
          brandId="brand-1"
        />
      </ExistingDataContextProvider>
    );

    await waitFor(() => {
      const state = useLaunchStore.getState();
      expect(
        state.internal.find(
          (item) => item.integration.id === secondChannel.id
        )?.integrationValue[0]?.content
      ).toBe('<p>Second channel content</p>');
      expect(
        state.selectedIntegrations.map((item) => item.integration.id)
      ).toEqual([secondChannel.id]);
      expect(state.integrations.map((item) => item.id)).toEqual([
        channel.id,
        secondChannel.id,
      ]);
      expect(state.current).toBe(secondChannel.id);
      expect(state.internal.map((item) => item.integration.id)).toEqual([
        secondChannel.id,
      ]);
      expect(state.repeater).toBe(5);
      expect(state.tags).toEqual([
        { label: 'after-switch', value: 'after-switch' },
      ]);
      expect(state.channelPostTypes[channel.id]).toBeUndefined();
      expect(
        Object.keys(state.designManualSelections).some((key) =>
          key.endsWith(`:${channel.id}`)
        )
      ).toBe(false);
      expect(state.date.toISOString()).toBe('2030-06-01T10:00:00.000Z');
      expect(state.brandId).toBe('brand-1');
    });
  });

  it('renders the modal after an identity-only same-group refetch without moving the active tab', async () => {
    const integrations = [channel, secondChannel];
    const initialPost = {
      ...existingData,
      integration: channel.id,
      posts: [
        {
          ...existingData.posts[0],
          integration: { id: channel.id },
        },
        {
          ...existingData.posts[0],
          id: 'post-2',
          integration: { id: secondChannel.id },
          content: 'Second channel content',
        },
      ],
    };
    const view = render(
      <ExistingDataContextProvider value={initialPost}>
        <Composer
          allIntegrations={integrations}
          integrations={integrations}
          focusedChannel={channel.id}
        />
      </ExistingDataContextProvider>
    );
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations.map(
          (item) => item.integration.id
        )
      ).toEqual([channel.id, secondChannel.id])
    );
    act(() => {
      useLaunchStore.getState().setCurrent(secondChannel.id);
    });

    const refetchedPost = { ...initialPost };
    const refetchedComposer = () => (
      <ExistingDataContextProvider value={refetchedPost}>
        <Composer
          allIntegrations={integrations}
          integrations={integrations}
          focusedChannel={channel.id}
        />
      </ExistingDataContextProvider>
    );
    view.rerender(refetchedComposer());

    await waitFor(() => {
      const state = useLaunchStore.getState();
      expect(state.current).toBe(secondChannel.id);
      expect(
        state.selectedIntegrations.map((item) => item.integration.id)
      ).toEqual([channel.id, secondChannel.id]);
      expect(state.integrations.map((item) => item.id)).toEqual([
        channel.id,
        secondChannel.id,
      ]);
    });
    const renderCount = mockManageModal.mock.calls.length;
    view.rerender(refetchedComposer());
    expect(mockManageModal.mock.calls.length).toBeGreaterThan(renderCount);
  });

  it('preserves caller campaign context through the mount reset', async () => {
    render(
      <ExistingDataContextProvider value={{} as any}>
        <Composer
          campaignId="campaign-1"
          allIntegrations={[channel]}
          integrations={[channel]}
          onlyValues={[{ content: 'Campaign draft', image: [] }]}
        />
      </ExistingDataContextProvider>
    );

    await waitFor(() => expect(mockManageModal).toHaveBeenCalled());
    expect(useLaunchStore.getState().campaignId).toBe('campaign-1');
  });

  it('keeps the draft when a preselected channel is deselected', async () => {
    render(
      <ExistingDataContextProvider value={{} as any}>
        <Composer
          allIntegrations={[channel]}
          integrations={[channel]}
          selectedChannels={[channel.id]}
          onlyValues={[{ content: 'Initial draft', image: [] }]}
        />
      </ExistingDataContextProvider>
    );
    await waitFor(() => expect(mockManageModal).toHaveBeenCalled());

    act(() => {
      useLaunchStore.getState().setGlobalValue([
        { id: 'draft', key: 'draft', content: 'USER DRAFT', delay: 0, media: [] },
      ]);
      useLaunchStore
        .getState()
        .addOrRemoveSelectedIntegration(channel, {});
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(useLaunchStore.getState().selectedIntegrations).toEqual([]);
    expect(useLaunchStore.getState().global[0]?.content).toBe('USER DRAFT');
    expect(mockManageModalUnmount).not.toHaveBeenCalled();
  });

  it('opens normally when a requested preselected channel is unknown', async () => {
    render(
      <ExistingDataContextProvider value={{} as any}>
        <Composer
          allIntegrations={[channel]}
          integrations={[channel]}
          selectedChannels={['deleted-channel']}
          onlyValues={[{ content: 'Available draft', image: [] }]}
        />
      </ExistingDataContextProvider>
    );

    await waitFor(() => expect(mockManageModal).toHaveBeenCalled());
    expect(useLaunchStore.getState().selectedIntegrations).toEqual([]);
    expect(useLaunchStore.getState().global[0]?.content).toBe(
      '<p>Available draft</p>'
    );
  });

  it('blocks overlapping composers without changing the active session', async () => {
    const firstDate = dayjs('2030-06-01T10:00:00Z');
    const secondDate = dayjs('2032-04-04T10:00:00Z');
    const firstValues = [{ content: '<p>Original composer</p>', image: [] as never[] }];
    const secondValues = [{ content: '<p>Topmost composer</p>', image: [] as never[] }];
    const emptyExistingData = {} as any;
    const composerTree = (stacked: boolean) => (
      <ExistingDataContextProvider value={emptyExistingData}>
        <Composer
          key="first"
          allIntegrations={[channel]}
          integrations={[channel]}
          selectedChannels={[channel.id]}
          onlyValues={firstValues}
          date={firstDate}
          brandId="brand-A"
          campaignId="camp-A"
        />
        {stacked && (
          <Composer
            key="second"
            allIntegrations={[secondChannel]}
            integrations={[secondChannel]}
            selectedChannels={[secondChannel.id]}
            onlyValues={secondValues}
            date={secondDate}
            brandId="brand-B"
            campaignId="camp-B"
          />
        )}
      </ExistingDataContextProvider>
    );
    const view = render(composerTree(false));
    await waitFor(() => expect(mockManageModal).toHaveBeenCalled());
    const ownerRef = useLaunchStore.getState().selectedIntegrations[0]?.ref;
    act(() => {
      const state = useLaunchStore.getState();
      state.setGlobalValue([
        { id: 'draft', key: 'draft', content: 'A EDIT', delay: 0, media: [] },
      ]);
      state.acquireLock('A');
    });
    mockManageModalUnmount.mockClear();

    view.rerender(composerTree(true));
    await screen.findByText(
      'Close the current post before opening another composer.'
    );
    const state = useLaunchStore.getState();
    expect(state.activeComposerInstanceId).toBe(state.composerInstanceQueue[0]);
    expect(state.global[0]?.content).toBe('A EDIT');
    expect(state.date.toISOString()).toBe(firstDate.toISOString());
    expect(state.campaignId).toBe('camp-A');
    expect(state.brandId).toBe('brand-A');
    expect(state.lockedBy).toEqual(['A']);
    expect(state.selectedIntegrations).toHaveLength(1);
    expect(state.selectedIntegrations[0]?.ref).toBe(ownerRef);
    expect(mockManageModalUnmount).not.toHaveBeenCalled();
    expect(
      mockManageModal.mock.calls.some(
        ([props]) => props.onlyValues?.[0]?.content === '<p>Topmost composer</p>'
      )
    ).toBe(false);

    view.rerender(composerTree(false));
    await waitFor(() =>
      expect(
        screen.queryByText('Close the current post before opening another composer.')
      ).toBeNull()
    );
    expect(useLaunchStore.getState().global[0]?.content).toBe('A EDIT');
    expect(useLaunchStore.getState().selectedIntegrations[0]?.ref).toBe(ownerRef);
  });

  it('mounts only the replacement new-post session without a stale first render', async () => {
    const firstDate = dayjs('2030-06-01T10:00:00Z');
    const view = render(
      <ExistingDataContextProvider value={{} as any}>
        <Composer
          key="first"
          allIntegrations={[channel]}
          integrations={[channel]}
          selectedChannels={[channel.id]}
          onlyValues={[{ content: '<p>First session</p>', image: [] }]}
          date={firstDate}
          brandId="brand-1"
        />
      </ExistingDataContextProvider>
    );
    await waitFor(() => expect(mockManageModal).toHaveBeenCalled());

    const replacementDate = dayjs('2030-07-02T10:00:00Z');
    let firstReplacementRender:
      | {
          content: string | undefined;
          selected: string[];
          integrations: string[];
          date: string;
          brandId: string | null;
        }
      | undefined;
    mockManageModal.mockClear();
    mockManageModal.mockImplementation(() => {
      if (firstReplacementRender) return;
      const state = useLaunchStore.getState();
      firstReplacementRender = {
        content: state.global[0]?.content,
        selected: state.selectedIntegrations.map(
          (item) => item.integration.id
        ),
        integrations: state.integrations.map((item) => item.id),
        date: state.date.toISOString(),
        brandId: state.brandId,
      };
    });
    view.rerender(
      <ExistingDataContextProvider value={{} as any}>
        <Composer
          key="second"
          allIntegrations={[channel, secondChannel]}
          integrations={[channel]}
          selectedChannels={[secondChannel.id]}
          onlyValues={[{ content: '<p>Replacement session</p>', image: [] }]}
          date={replacementDate}
          brandId="brand-2"
          campaignId="campaign-replacement"
        />
      </ExistingDataContextProvider>
    );

    await waitFor(() => expect(firstReplacementRender).toEqual({
      content: '<p>Replacement session</p>',
      selected: [secondChannel.id],
      integrations: [channel.id, secondChannel.id],
      date: replacementDate.toISOString(),
      brandId: 'brand-2',
    }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(mockManageModal).toHaveBeenCalledTimes(1);
    expect(useLaunchStore.getState().campaignId).toBe('campaign-replacement');
  });

  it('clears the previous campaign on a keyed replacement without one', async () => {
    const composerTree = (replacement: boolean) => (
      <ExistingDataContextProvider value={{} as any}>
        <Composer
          key={replacement ? 'second' : 'first'}
          allIntegrations={[channel]}
          integrations={[channel]}
          onlyValues={[
            {
              content: replacement ? '<p>Replacement</p>' : '<p>Original</p>',
              image: [] as never[],
            },
          ]}
          campaignId={replacement ? undefined : 'camp-original'}
        />
      </ExistingDataContextProvider>
    );
    const view = render(composerTree(false));
    await waitFor(() =>
      expect(useLaunchStore.getState().campaignId).toBe('camp-original')
    );

    view.rerender(composerTree(true));
    await waitFor(() => {
      expect(useLaunchStore.getState().global[0]?.content).toBe(
        '<p>Replacement</p>'
      );
      expect(useLaunchStore.getState().campaignId).toBeNull();
    });
  });

  it('keeps unsaved channel content when same-group data is recreated', async () => {
    const integrations = [channel, secondChannel];
    const initialPost = {
      ...existingData,
      posts: [
        {
          ...existingData.posts[0],
          integration: { id: channel.id },
        },
      ],
    };
    const view = render(
      <ExistingDataContextProvider value={initialPost}>
        <Composer allIntegrations={integrations} integrations={integrations} />
      </ExistingDataContextProvider>
    );
    await expectLoadedPost();

    act(() => {
      useLaunchStore.getState().setInternalValue(channel.id, [
        {
          id: 'post-1',
          key: 'edited-post',
          content: '<p>Unsaved channel edit</p>',
          delay: 0,
          media: [],
        },
      ]);
      useLaunchStore.getState().setCurrent(channel.id);
      useLaunchStore.getState().setChannelPostType(channel.id, 'story');
      useLaunchStore.getState().setProviderValidation(channel.id, {
        valid: false,
        errors: ['Invalid while loading'],
      });
      useLaunchStore.getState().setEditor('normal');
    });
    mockManageModalUnmount.mockClear();
    mockManageModal.mockClear();
    const nextPost = {
      ...initialPost,
      posts: [{ ...initialPost.posts[0] }],
    };
    view.rerender(
      <ExistingDataContextProvider value={nextPost}>
        <Composer allIntegrations={integrations} integrations={integrations} />
      </ExistingDataContextProvider>
    );

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(
      useLaunchStore.getState().internal.find(
        (item) => item.integration.id === channel.id
      )?.integrationValue
    ).toEqual([
      expect.objectContaining({ content: '<p>Unsaved channel edit</p>' }),
    ]);
    expect(useLaunchStore.getState().integrations).toEqual(integrations);
    expect(useLaunchStore.getState().current).toBe(channel.id);
    expect(useLaunchStore.getState().channelPostTypes[channel.id]).toBe('story');
    expect(useLaunchStore.getState().providerValidation[channel.id]).toEqual({
      valid: false,
      errors: ['Invalid while loading'],
    });
    expect(useLaunchStore.getState().editor).toBe('normal');
  });

  it('reseeds new-post handoffs when onlyValues changes', async () => {
    const handoff = (onlyValues: any[]) => (
      <ExistingDataContextProvider value={{} as any}>
        <Composer
          allIntegrations={[channel]}
          integrations={[channel]}
          selectedChannels={[channel.id]}
          onlyValues={onlyValues}
        />
      </ExistingDataContextProvider>
    );
    const view = render(
      handoff([{ content: 'Handoff text', image: [] }])
    );
    await waitFor(() =>
      expect(useLaunchStore.getState().global[0]?.content).toBe(
        '<p>Handoff text</p>'
      )
    );

    const media = { id: 'media-1', path: '/uploads/media-1.png' };
    view.rerender(
      handoff([{ content: 'Handoff text', image: [media] }])
    );
    await waitFor(() =>
      expect(useLaunchStore.getState().global[0]?.media).toEqual([media])
    );

    expect(
      useLaunchStore.getState().selectedIntegrations.map(
        (selected) => selected.integration.id
      )
    ).toEqual([channel.id]);

    view.rerender(
      handoff([{ content: 'Second handoff', image: [media] }])
    );
    await waitFor(() =>
      expect(useLaunchStore.getState().global[0]?.content).toBe(
        '<p>Second handoff</p>'
      )
    );
  });

  it('keeps a picked date through a same-group prop-date refetch', async () => {
    const savedDate = dayjs('2030-06-01T10:00:00Z');
    const view = render(
      <ExistingDataContextProvider value={existingData}>
        <Composer
          allIntegrations={[channel]}
          integrations={[channel]}
          date={savedDate}
        />
      </ExistingDataContextProvider>
    );
    await expectLoadedPost();
    const pickedDate = dayjs('2031-02-02T12:00:00Z');
    act(() => {
      useLaunchStore.getState().setDate(pickedDate);
      useLaunchStore.getState().setDateUserPicked(true);
    });

    view.rerender(
      <ExistingDataContextProvider value={{ ...existingData }}>
        <Composer
          allIntegrations={[channel]}
          integrations={[channel]}
          date={dayjs(savedDate.valueOf())}
        />
      </ExistingDataContextProvider>
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(useLaunchStore.getState().date.toISOString()).toBe(
      pickedDate.toISOString()
    );
    expect(useLaunchStore.getState().dateUserPicked).toBe(true);
  });

  it('carries current channel settings through an integration focus switch', async () => {
    const integrations = [channel, secondChannel];
    const groupPosts = [
      {
        ...existingData.posts[0],
        integration: { id: channel.id },
      },
      {
        ...existingData.posts[0],
        id: 'post-2',
        integration: { id: secondChannel.id },
        content: 'Second channel content',
      },
    ];
    const initialPost = {
      ...existingData,
      integration: channel.id,
      posts: groupPosts,
    };
    const view = render(
      <ExistingDataContextProvider value={initialPost}>
        <Composer allIntegrations={integrations} integrations={integrations} />
      </ExistingDataContextProvider>
    );
    await waitFor(() =>
      expect(useLaunchStore.getState().selectedIntegrations).toHaveLength(2)
    );
    act(() => {
      useLaunchStore.setState((state) => ({
        selectedIntegrations: state.selectedIntegrations.map((selected) =>
          selected.integration.id === channel.id
            ? { ...selected, settings: { ...selected.settings, post_type: 'story' } }
            : selected
        ),
      }));
    });

    view.rerender(
      <ExistingDataContextProvider
        value={{ ...initialPost, integration: secondChannel.id }}
      >
        <Composer allIntegrations={integrations} integrations={integrations} />
      </ExistingDataContextProvider>
    );

    await waitFor(() => {
      const state = useLaunchStore.getState();
      expect(state.current).toBe(secondChannel.id);
      expect(state.selectedIntegrations).toHaveLength(2);
      expect(
        state.selectedIntegrations.find(
          (selected) => selected.integration.id === channel.id
        )?.settings.post_type
      ).toBe('story');
    });
  });

  it('keeps a user-picked date when a new-post composer re-initializes', async () => {
    const initialData = {} as any;
    const view = render(
      <ExistingDataContextProvider value={initialData}>
        <Composer allIntegrations={[channel]} integrations={[channel]} />
      </ExistingDataContextProvider>
    );
    await waitFor(() => expect(mockManageModal).toHaveBeenCalled());

    const pickedDate = dayjs('2031-07-02T12:00:00Z');
    act(() => {
      useLaunchStore.getState().setDate(pickedDate);
      useLaunchStore.getState().setDateUserPicked(true);
    });
    mockManageModalUnmount.mockClear();
    mockManageModal.mockClear();
    view.rerender(
      <ExistingDataContextProvider value={{} as any}>
        <Composer allIntegrations={[channel]} integrations={[channel]} />
      </ExistingDataContextProvider>
    );

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(useLaunchStore.getState().date.toISOString()).toBe(
      pickedDate.toISOString()
    );
    expect(useLaunchStore.getState().dateUserPicked).toBe(true);
  });

  it('keeps an applied template and the modal mounted after initialization', async () => {
    const integrations = [channel, secondChannel];
    render(
      <ExistingDataContextProvider value={existingData}>
        <Composer allIntegrations={integrations} integrations={integrations} />
      </ExistingDataContextProvider>
    );
    await waitFor(() => expect(mockManageModal).toHaveBeenCalled());

    const template = JSON.stringify([
      {
        integration: { id: secondChannel.id },
        settings: { post_type: 'post' },
        value: [{ content: 'Applied template', delay: 0, image: [] }],
      },
    ]);
    const pickedDate = dayjs('2031-07-02T12:00:00Z');
    act(() => {
      useLaunchStore.getState().setDate(pickedDate);
      useLaunchStore.getState().setDateUserPicked(true);
      applyTemplateContent(
        template,
        integrations,
        useLaunchStore.getState()
      );
      useLaunchStore.getState().setAllIntegrations(integrations);
    });

    await waitFor(() =>
      expect(useLaunchStore.getState().global[0]?.content).toBe(
        '<p>Applied template</p>'
      )
    );
    const state = useLaunchStore.getState();
    expect(state.integrations).toEqual(integrations);
    expect(
      state.selectedIntegrations.map((item) => item.integration.id)
    ).toEqual([secondChannel.id]);
    expect(state.date.toISOString()).toBe(pickedDate.toISOString());
    expect(state.dateUserPicked).toBe(true);
    expect(mockManageModalUnmount).not.toHaveBeenCalled();
  });

  it('keeps the edit channel selected when applying a channel-less template', async () => {
    render(
      <ExistingDataContextProvider value={existingData}>
        <Composer allIntegrations={[channel]} integrations={[channel]} />
      </ExistingDataContextProvider>
    );
    await expectLoadedPost();
    mockManageModalUnmount.mockClear();

    const template = JSON.stringify([
      {
        integration: { id: 'disconnected-channel' },
        settings: {},
        value: [{ content: 'Channel-less template', delay: 0, image: [] }],
      },
    ]);
    act(() => {
      applyTemplateContent(
        template,
        [channel],
        useLaunchStore.getState(),
        [
          {
            ...existingData.posts[0],
            integration: { id: channel.id },
            settings: existingData.settings,
          },
        ]
      );
      useLaunchStore.getState().setAllIntegrations([channel]);
    });

    await waitFor(() =>
      expect(useLaunchStore.getState().global[0]?.content).toBe(
        '<p>Channel-less template</p>'
      )
    );
    expect(
      useLaunchStore.getState().selectedIntegrations.map(
        (selected) => selected.integration.id
      )
    ).toEqual([channel.id]);
    expect(mockManageModalUnmount).not.toHaveBeenCalled();
  });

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

  it('opens a disconnected post as an editable channel-less draft', async () => {
    render(
      <ExistingDataContextProvider value={existingData}>
        <Composer allIntegrations={[]} integrations={[]} />
      </ExistingDataContextProvider>
    );

    await waitFor(() => expect(mockManageModal).toHaveBeenCalled());
    expect(useLaunchStore.getState().global).toEqual([
      expect.objectContaining({
        id: 'post-1',
        content: '<p>Loaded existing content</p>',
        media: [],
      }),
    ]);
    expect(useLaunchStore.getState().internal).toEqual([]);
    expect(useLaunchStore.getState().selectedIntegrations).toEqual([]);
  });

  it('recovers only the disconnected channel thread from a mixed group', async () => {
    render(
      <ExistingDataContextProvider value={mixedGroup}>
        <Composer allIntegrations={[healthyChannel]} integrations={[]} />
      </ExistingDataContextProvider>
    );

    await waitFor(() => expect(mockManageModal).toHaveBeenCalled());
    expect(
      useLaunchStore.getState().global.map((value) => value.id)
    ).toEqual(['post-1', 'post-1-reply']);
    expect(useLaunchStore.getState().internal).toEqual([]);
    expect(useLaunchStore.getState().selectedIntegrations).toEqual([]);
  });

  it('keeps disconnected recovery scope empty when other group channels are connected', async () => {
    render(
      <ExistingDataContextProvider value={mixedGroup}>
        <Composer
          allIntegrations={[healthyChannel]}
          integrations={[healthyChannel]}
        />
      </ExistingDataContextProvider>
    );

    await waitFor(() => expect(mockManageModal).toHaveBeenCalled());
    expect(
      useLaunchStore.getState().global.map((value) => value.id)
    ).toEqual(['post-1', 'post-1-reply']);
    expect(useLaunchStore.getState().internal).toEqual([]);
    expect(useLaunchStore.getState().selectedIntegrations).toEqual([]);
  });

  it('loads every channel of a group and opens the requested one', async () => {
    const post = (id: string, overrides: Record<string, unknown> = {}) => ({
      id,
      parentPostId: null as null,
      content: id,
      delay: 0,
      image: [] as never[],
      settings: '{}',
      tags: [] as never[],
      ...overrides,
    });
    const groupData = {
      group: 'group-1',
      integration: channel.id,
      settings: {},
      posts: [
        post('post-1', { integration: { id: channel.id } }),
        post('post-2', {
          integration: { id: secondChannel.id },
          settings: JSON.stringify({ post_type: 'reel' }),
        }),
        post('post-1-thread', { parentPostId: 'post-1' }),
        post('post-2-thread', { parentPostId: 'post-2' }),
      ],
    };

    render(
      <ExistingDataContextProvider value={groupData}>
        <Composer
          allIntegrations={[channel, secondChannel]}
          integrations={[channel, secondChannel]}
          focusedChannel={secondChannel.id}
        />
      </ExistingDataContextProvider>
    );

    await waitFor(() => {
      expect(useLaunchStore.getState().internal).toEqual([
        expect.objectContaining({
          integration: channel,
          integrationValue: [
            expect.objectContaining({ id: 'post-1' }),
            expect.objectContaining({ id: 'post-1-thread' }),
          ],
        }),
        expect.objectContaining({
          integration: secondChannel,
          integrationValue: [
            expect.objectContaining({ id: 'post-2' }),
            expect.objectContaining({ id: 'post-2-thread' }),
          ],
        }),
      ]);
    });
    expect(
      useLaunchStore
        .getState()
        .selectedIntegrations.map((item) => item.integration.id)
    ).toEqual([channel.id, secondChannel.id]);
    expect(useLaunchStore.getState().current).toBe(secondChannel.id);
  });

  it.each([channel.id, secondChannel.id])(
    'keeps null sibling settings empty when opening %s',
    async (openedChannelId) => {
      const groupData = {
        group: 'group-1',
        integration: openedChannelId,
        settings: { post_type: 'story' },
        posts: [
          {
            ...existingData.posts[0],
            integration: { id: channel.id },
            settings: JSON.stringify({ post_type: 'story' }),
          },
          {
            ...existingData.posts[0],
            id: 'post-2',
            integration: { id: secondChannel.id },
            settings: null,
          },
        ],
      };
      render(
        <ExistingDataContextProvider value={groupData}>
          <Composer
            allIntegrations={[channel, secondChannel]}
            integrations={[channel, secondChannel]}
          />
        </ExistingDataContextProvider>
      );

      await waitFor(() =>
        expect(useLaunchStore.getState().selectedIntegrations).toHaveLength(2)
      );
      expect(
        useLaunchStore.getState().selectedIntegrations.map((selected) => ({
          id: selected.integration.id,
          settings: selected.settings,
        }))
      ).toEqual([
        { id: channel.id, settings: { post_type: 'story' } },
        { id: secondChannel.id, settings: {} },
      ]);
    }
  );

  it('seeds a flat thread for one channel without clearing the channel', async () => {
    const flatThread = {
      group: 'group-1',
      integration: channel.id,
      settings: {},
      posts: [
        {
          id: 'post-1',
          parentPostId: null as null,
          content: 'First post',
          delay: 0,
          image: [] as never[],
          settings: '{}',
          tags: [] as never[],
          integration: { id: channel.id },
        },
        {
          id: 'post-2',
          parentPostId: null as null,
          content: 'Second post',
          delay: 0,
          image: [] as never[],
          settings: '{}',
          tags: [] as never[],
          integration: { id: channel.id },
        },
      ],
    };

    render(
      <ExistingDataContextProvider value={flatThread}>
        <Composer allIntegrations={[channel]} integrations={[channel]} />
      </ExistingDataContextProvider>
    );

    await waitFor(() => {
      expect(useLaunchStore.getState().internal).toEqual([
        expect.objectContaining({
          integration: channel,
          integrationValue: [
            expect.objectContaining({ id: 'post-1' }),
            expect.objectContaining({ id: 'post-2' }),
          ],
        }),
      ]);
    });
    expect(
      useLaunchStore
        .getState()
        .selectedIntegrations.map((item) => item.integration.id)
    ).toEqual([channel.id]);
    expect(useLaunchStore.getState().current).toBe(channel.id);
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

  it('restores a set’s channels and repeat interval', async () => {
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

  it('restores shared content and per-channel overrides from a v2 template', async () => {
    const template = {
      version: 2,
      posts: [
        {
          integration: { id: channel.id },
          settings: {},
          value: [{ content: '<p>X only</p>', delay: 0, image: [] as never[] }],
        },
        {
          integration: { id: linkedinChannel.id },
          settings: {},
          value: [{ content: '<p>Shared</p>', delay: 0, image: [] }],
        },
      ],
      global: [{ content: '<p>Shared</p>', delay: 0, image: [] as never[] }],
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

  it.each([-3, 0])(
    'loads a stored interval of %i days as no repeat',
    async (intervalInDays) => {
      renderComposer(intervalInDays);

      await expectLoadedPost();
      expect(useLaunchStore.getState().repeater).toBeUndefined();
    }
  );

  it('preserves a positive stored repeat interval', async () => {
    renderComposer(7);

    await expectLoadedPost();
    expect(useLaunchStore.getState().repeater).toBe(7);
  });
});
