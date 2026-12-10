import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SWRConfig } from 'swr';
import { useLaunchStore } from './store';
import { ComposerLibraryModal } from './composer-library.modal';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback?: string) => fallback ?? key,
}));

vi.mock('@postmill-ai/react/helpers/safe.image', () => ({
  default: () => null,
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

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => (url: string) => {
    const body = url === '/sets' ? templates : [];
    return Promise.resolve({ ok: true, json: async () => body });
  },
}));

const channel = {
  id: 'channel-1',
  identifier: 'x',
  name: 'Test channel',
  additionalSettings: '[]',
  editor: 'normal',
} as any;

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
