import React from 'react';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useLaunchStore } from '@postmill-ai/frontend/components/composer/store';
import CreatePostPage from './page';

const h = vi.hoisted(() => ({
  params: {} as Record<string, string | string[]>,
  integrations: [] as any[],
  mutate: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => ({
    get: (key: string) => {
      const value = h.params[key];
      return Array.isArray(value) ? value[0] ?? null : value ?? null;
    },
    getAll: (key: string) => {
      const value = h.params[key];
      if (value === undefined) {
        return [];
      }
      return Array.isArray(value) ? value : [value];
    },
  }),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn(),
}));

vi.mock('swr', () => ({
  default: (key: unknown) =>
    key === null
      ? { data: undefined, isLoading: false, mutate: h.mutate }
      : { data: h.integrations, isLoading: false, mutate: h.mutate },
}));

vi.mock('@postmill-ai/frontend/components/composer/manage.modal', () => ({
  ManageModal: (): null => null,
}));

vi.mock('@postmill-ai/frontend/components/layout/loading', () => ({
  LoadingComponent: (): null => null,
}));

vi.mock('@postmill-ai/frontend/components/guided-tour/registration', () => ({
  useGuidedTourRegistration: (): undefined => undefined,
}));

vi.mock('@postmill-ai/frontend/components/composer/no-channels-banner', () => ({
  ComposerNoChannelsBanner: (): null => null,
}));

vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({ isResolved: true, hasPermission: () => true }),
}));

const channel = (id: string) =>
  ({
    id,
    identifier: 'x',
    name: `Channel ${id}`,
    additionalSettings: '[]',
    editor: 'normal',
  }) as any;

describe('CreatePostPage composer handoff', () => {
  beforeEach(() => {
    h.params = {};
    h.integrations = [channel('int-1')];
    useLaunchStore.getState().reset();
  });

  afterEach(() => {
    cleanup();
    useLaunchStore.getState().reset();
  });

  it('keeps the user edit when an integrations re-render happens', async () => {
    h.params = { content: encodeURIComponent('H\nhello') };

    const { rerender } = render(<CreatePostPage />);

    await waitFor(() => {
      expect(useLaunchStore.getState().global[0]?.content).toBe(
        '<p>H</p><p>hello</p>'
      );
    });

    // The user edits the generated text.
    useLaunchStore.getState().setGlobalValueText(0, '<p>Edited by user</p>');

    // A channel is added from the banner: mutate() hands the page a new
    // integrations array, re-rendering it (and the composer).
    h.integrations = [channel('int-1'), channel('int-2')];
    rerender(<CreatePostPage />);

    expect(useLaunchStore.getState().global[0]?.content).toBe(
      '<p>Edited by user</p>'
    );
  });
});
