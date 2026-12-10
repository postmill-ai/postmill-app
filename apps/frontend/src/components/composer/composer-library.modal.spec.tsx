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

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => (url: string) => {
    const body = url === '/sets'
      ? [
          {
            id: 'template-1',
            name: 'Weekly template',
            content: JSON.stringify({
              posts: [
                {
                  integration: { id: 'channel-1' },
                  settings: {},
                  value: [{ content: 'Template body' }],
                },
              ],
            }),
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        ]
      : [];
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

describe('ComposerLibraryModal applyTemplate', () => {
  beforeEach(() => {
    const state = useLaunchStore.getState();
    state.reset();
    state.setAllIntegrations([channel]);
    state.setRepeater(7);
  });

  afterEach(() => {
    cleanup();
    useLaunchStore.getState().reset();
  });

  // Regression (KAN-748 review): applyTemplate calls reset(), which now also
  // clears `repeater`. Applying a template must keep the repeat interval that
  // was already chosen in this composer, or saving an edited repeating post
  // after applying a template would end its series.
  it('keeps the repeat interval chosen before applying a template', async () => {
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
