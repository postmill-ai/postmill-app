import React from 'react';
import dayjs from 'dayjs';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ComposerLibraryModal } from './composer-library.modal';
import { useLaunchStore } from './store';
import { ExistingDataContextProvider } from '@postmill-ai/frontend/components/launches/helpers/use.existing.data';

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

vi.mock('@postmill-ai/react/helpers/safe.image', () => ({
  default: (): null => null,
}));

const channel = {
  id: 'channel-1',
  identifier: 'x',
  name: 'X account',
  additionalSettings: '[]',
} as any;

const otherChannel = {
  id: 'channel-2',
  identifier: 'threads',
  name: 'Threads account',
  additionalSettings: '[]',
} as any;

describe('ComposerLibraryModal templates', () => {
  beforeEach(() => {
    useLaunchStore.getState().reset();
    useLaunchStore.getState().setAllIntegrations([channel, otherChannel]);
    useLaunchStore.getState().addOrRemoveSelectedIntegration(otherChannel, {});
    useLaunchStore.getState().setBrandId('brand-1');
    useLaunchStore.getState().setCampaignId('campaign-1');
    useLaunchStore.getState().setDate(dayjs.utc('2027-03-09T15:00:00Z'));
    useLaunchStore
      .getState()
      .setTags([{ label: 'Launch', value: 'Launch' }]);
    fetchMock.mockImplementation(async (url: string) => ({
      ok: true,
      json: async () => {
        if (url === '/sets') {
          return [
            {
              id: 'template-1',
              name: 'Launch template',
              content: JSON.stringify([
                {
                  integration: { id: channel.id },
                  settings: { who_can_reply_post: 'following' },
                  value: [
                    {
                      content: 'Template body',
                      delay: 15,
                      image: [],
                    },
                  ],
                },
              ]),
            },
          ];
        }
        if (url === '/signatures') return [];
        return { posts: [] as never[] };
      },
    }));
  });

  afterEach(() => {
    cleanup();
    useLaunchStore.getState().reset();
    vi.clearAllMocks();
  });

  it('preserves composer session context when applying a template', async () => {
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ComposerLibraryModal onLoadDraft={vi.fn()} onClose={vi.fn()} />
      </SWRConfig>
    );

    fireEvent.click(screen.getByRole('tab', { name: 'Post Templates' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Apply' }));

    const state = useLaunchStore.getState();
    expect(state.integrations).toEqual([channel, otherChannel]);
    expect(state.brandId).toBe('brand-1');
    expect(state.campaignId).toBe('campaign-1');
    expect(state.date.toISOString()).toBe('2027-03-09T15:00:00.000Z');
    expect(state.tags).toEqual([{ label: 'Launch', value: 'Launch' }]);
    expect(state.selectedIntegrations).toHaveLength(1);
    expect(state.selectedIntegrations[0]).toMatchObject({
      integration: channel,
      settings: { who_can_reply_post: 'following' },
    });
    expect(state.global).toHaveLength(1);
    expect(state.global[0]).toMatchObject({
      content: '<p>Template body</p>',
      delay: 15,
      media: [],
    });
  });

  it('applies a channel-less template through the library handler with edit fallbacks', async () => {
    const editData = {
      group: 'group-1',
      integration: channel.id,
      settings: { post_type: 'post' },
      posts: [
        {
          id: 'post-1',
          integrationId: channel.id,
          settings: { post_type: 'post' },
        },
      ],
    } as any;
    fetchMock.mockImplementation(async (url: string) => ({
      ok: true,
      json: async () => {
        if (url === '/sets') {
          return [
            {
              id: 'template-channel-less',
              name: 'Channel-less template',
              content: JSON.stringify([
                {
                  integration: { id: 'disconnected-channel' },
                  value: [{ content: 'Channel-less template' }],
                },
              ]),
            },
          ];
        }
        return [];
      },
    }));
    render(
      <ExistingDataContextProvider value={editData}>
        <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
          <ComposerLibraryModal
            onLoadDraft={vi.fn()}
            onClose={vi.fn()}
            templateFallbackPosts={editData.posts.map((post: { id: string; integrationId: string; settings: { post_type: string } }) => ({
              ...post,
              integration: { id: channel.id },
            }))}
          />
        </SWRConfig>
      </ExistingDataContextProvider>
    );

    fireEvent.click(screen.getByRole('tab', { name: 'Post Templates' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Apply' }));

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
  });

  it('warns instead of applying a channel-less template to an unsafe mixed group', async () => {
    const onTemplateFallbackUnavailable = vi.fn();
    const onClose = vi.fn();
    useLaunchStore.getState().setGlobalValue([
      {
        id: 'original',
        key: 'original',
        content: '<p>Original content</p>',
        delay: 0,
        media: [],
      },
    ]);
    fetchMock.mockImplementation(async (url: string) => ({
      ok: true,
      json: async () => {
        if (url === '/sets') {
          return [
            {
              id: 'template-channel-less',
              name: 'Channel-less template',
              content: JSON.stringify([
                {
                  integration: { id: 'disconnected-channel' },
                  value: [{ content: 'Template replacement' }],
                },
              ]),
            },
          ];
        }
        return [];
      },
    }));
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ComposerLibraryModal
          onLoadDraft={vi.fn()}
          onClose={onClose}
          onTemplateFallbackUnavailable={onTemplateFallbackUnavailable}
        />
      </SWRConfig>
    );

    fireEvent.click(screen.getByRole('tab', { name: 'Post Templates' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Apply' }));

    expect(onTemplateFallbackUnavailable).toHaveBeenCalledOnce();
    expect(onClose).not.toHaveBeenCalled();
    expect(useLaunchStore.getState().global[0]?.content).toBe(
      '<p>Original content</p>'
    );
    expect(
      useLaunchStore.getState().selectedIntegrations.map(
        (selected) => selected.integration.id
      )
    ).toEqual([otherChannel.id]);
  });

  // Regression (KAN-748 review): applyTemplate calls reset(), which now also
  // clears `repeater`. Applying a template must keep the repeat interval that
  // was already chosen in this composer, or saving an edited repeating post
  // after applying a template would end its series.
  it('keeps the repeat interval chosen before applying a template', async () => {
    useLaunchStore.getState().setRepeater(7);

    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ComposerLibraryModal onLoadDraft={vi.fn()} onClose={vi.fn()} />
      </SWRConfig>
    );

    fireEvent.click(await screen.findByRole('tab', { name: 'Post Templates' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Apply' }));

    await waitFor(() =>
      expect(useLaunchStore.getState().global[0]).toEqual(
        expect.objectContaining({ content: '<p>Template body</p>' })
      )
    );
    expect(useLaunchStore.getState().repeater).toBe(7);
  });
});

vi.mock('@postmill-ai/react/helpers/safe.image', () => ({
  default: (): null => null,
}));

const templates = [
  {
    id: 'template-weekly',
    name: 'Weekly template',
    content: JSON.stringify({
      inter: 7,
      posts: [
        {
          integration: { id: 'channel-1' },
          settings: {},
          value: [{ content: 'Weekly body' }],
        },
      ],
    }),
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'template-legacy',
    name: 'Legacy template',
    content: JSON.stringify({
      posts: [
        {
          integration: { id: 'channel-1' },
          settings: {},
          value: [{ content: 'Legacy body' }],
        },
      ],
    }),
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'template-zero',
    name: 'Zero interval template',
    content: JSON.stringify({
      inter: 0,
      posts: [
        {
          integration: { id: 'channel-1' },
          settings: {},
          value: [{ content: 'Zero body' }],
        },
      ],
    }),
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'template-negative',
    name: 'Negative interval template',
    content: JSON.stringify({
      inter: -3,
      posts: [
        {
          integration: { id: 'channel-1' },
          settings: {},
          value: [{ content: 'Negative body' }],
        },
      ],
    }),
    createdAt: '2026-01-01T00:00:00.000Z',
  },
];

const renderLibrary = () =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <ComposerLibraryModal onLoadDraft={vi.fn()} onClose={vi.fn()} />
    </SWRConfig>
  );

const applyTemplate = async (index: number, marker: string) => {
  renderLibrary();
  fireEvent.click(await screen.findByRole('tab', { name: 'Post Templates' }));
  const buttons = await screen.findAllByRole('button', { name: 'Apply' });
  fireEvent.click(buttons[index]);

  await waitFor(() =>
    expect(useLaunchStore.getState().global[0]?.content).toContain(marker)
  );
};

describe('ComposerLibraryModal applyTemplate', () => {
  beforeEach(() => {
    const state = useLaunchStore.getState();
    state.reset();
    state.setAllIntegrations([channel]);
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (url: string) => ({
      ok: true,
      json: async () => (url === '/sets' ? templates : []),
    }));
  });

  afterEach(() => {
    cleanup();
    useLaunchStore.getState().reset();
  });

  // Regression (KAN-748 review): applyTemplate calls reset(), which also clears
  // `repeater`. A template saved without an interval must keep the interval
  // already chosen in this composer, or saving an edited repeating post after
  // applying a template would end its series.
  it('keeps the repeat interval chosen before applying a template without one', async () => {
    useLaunchStore.getState().setRepeater(7);

    await applyTemplate(1, 'Legacy body');

    expect(useLaunchStore.getState().repeater).toBe(7);
  });

  // Regression (KAN-803): templates store their repeat interval in the saved
  // content. Applying one must restore it instead of leaving the composer with
  // no repeat.
  it('restores the repeat interval saved in the template', async () => {
    await applyTemplate(0, 'Weekly body');

    expect(useLaunchStore.getState().repeater).toBe(7);
  });

  // Nonpositive intervals are not recurring (KAN-499/KAN-687), so a legacy
  // template carrying one must load as "no repeat" rather than setting it.
  it.each([
    [2, 'Zero body'],
    [3, 'Negative body'],
  ])(
    'ignores a nonpositive saved interval (template %i)',
    async (index, marker) => {
      await applyTemplate(index, marker);

      expect(useLaunchStore.getState().repeater).toBeUndefined();
    }
  );
});
