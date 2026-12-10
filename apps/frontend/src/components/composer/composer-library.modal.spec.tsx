import React from 'react';
import dayjs from 'dayjs';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ComposerLibraryModal } from './composer-library.modal';
import { useLaunchStore } from './store';

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

vi.mock('@postmill-ai/react/helpers/safe.image', () => ({
  default: () => null,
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
        return { posts: [] };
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
});
