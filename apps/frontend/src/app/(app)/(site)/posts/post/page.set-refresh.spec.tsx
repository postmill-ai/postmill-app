import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';

const h = vi.hoisted(() => ({
  params: {} as Record<string, string>,
  composerProps: undefined as any,
  sets: [] as Array<{ id: string; name: string; content: string }>,
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (_k: string, d: string) =>
      d,
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => ({
    get: (key: string) => h.params[key] ?? null,
  }),
}));

const fetchImpl = vi.fn((url: string) => {
  if (url === '/sets') {
    return Promise.resolve({ json: async () => h.sets });
  }
  if (url === '/integrations/list') {
    return Promise.resolve({
      json: async () => ({ integrations: [{ id: 'int-1' }] }),
    });
  }
  return Promise.resolve({ json: async () => ({}) });
});

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchImpl,
}));

vi.mock('@postmill-ai/frontend/components/composer/composer', () => ({
  Composer: (props: any) => {
    h.composerProps = props;
    return <div data-testid="composer" />;
  },
}));

vi.mock('@postmill-ai/frontend/components/layout/loading', () => ({
  LoadingComponent: () => <div data-testid="loading" />,
}));

vi.mock('@postmill-ai/frontend/components/guided-tour/registration', () => ({
  useGuidedTourRegistration: (): undefined => undefined,
}));

vi.mock(
  '@postmill-ai/frontend/components/launches/add.provider.component',
  () => ({
    useAddProvider: () => vi.fn(),
  })
);

vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({ isResolved: true, hasPermission: () => true }),
}));

import CreatePostPage from './page';

const set = (id: string, body: string) => ({
  id,
  name: `Set ${id}`,
  content: JSON.stringify({ inter: 7, posts: [{ value: [{ content: body }] }] }),
});

const cache = new Map();
const wrapper = ({ children }: { children: React.ReactNode }) => (
  <SWRConfig value={{ provider: () => cache, dedupingInterval: 0 }}>
    {children}
  </SWRConfig>
);

describe('CreatePostPage set refresh', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.params = {};
    h.composerProps = undefined;
    h.sets = [];
  });

  it('loads a Set created after an earlier ?set= visit', async () => {
    h.sets = [set('set-a', 'Set A body')];
    h.params = { set: 'set-a' };
    const first = render(<CreatePostPage />, { wrapper });

    await waitFor(() => {
      expect(h.composerProps?.set?.posts?.[0]?.value?.[0]?.content).toBe(
        'Set A body'
      );
    });
    first.unmount();

    h.sets = [set('set-b', 'Set B body'), set('set-a', 'Set A body')];
    h.params = { set: 'set-b' };
    render(<CreatePostPage />, { wrapper });

    await waitFor(() => {
      expect(h.composerProps?.set?.posts?.[0]?.value?.[0]?.content).toBe(
        'Set B body'
      );
    });
  });

  it('loads the edited content of a Set picked again', async () => {
    h.sets = [set('set-a', 'Old body')];
    h.params = { set: 'set-a' };
    const first = render(<CreatePostPage />, { wrapper });

    await waitFor(() => {
      expect(h.composerProps?.set?.posts?.[0]?.value?.[0]?.content).toBe(
        'Old body'
      );
    });
    first.unmount();

    h.sets = [set('set-a', 'Edited body')];
    render(<CreatePostPage />, { wrapper });

    await waitFor(() => {
      expect(h.composerProps?.set?.posts?.[0]?.value?.[0]?.content).toBe(
        'Edited body'
      );
    });
    expect(screen.getAllByTestId('composer')).toHaveLength(1);
  });
});
