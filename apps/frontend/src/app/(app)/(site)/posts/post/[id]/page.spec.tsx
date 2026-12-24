import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { SWRConfig } from 'swr';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import EditPostPage from './page';

dayjs.extend(utc);

const pushMock = vi.fn();
const fetchMock = vi.fn();
const composerPropsMock = vi.fn();
const composerExistingDataMock = vi.fn();
const addChannelMock = vi.fn();
const hasPermissionMock = vi.fn(() => true);
const searchParamsMock = vi.fn<(key: string) => string | null>();

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'group-1' }),
  useSearchParams: () => ({ get: searchParamsMock }),
  useRouter: () => ({ push: pushMock }),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

vi.mock('@postmill-ai/frontend/components/composer/composer', async () => {
  const { useExistingData } = await import(
    '@postmill-ai/frontend/components/launches/helpers/use.existing.data'
  );
  return {
    Composer: (props: any) => {
      composerPropsMock(props);
      composerExistingDataMock(useExistingData());
      return <div data-testid="composer" />;
    },
  };
});

vi.mock('@postmill-ai/frontend/components/layout/loading', () => ({
  LoadingComponent: () => <div data-testid="loading" />,
}));

vi.mock(
  '@postmill-ai/frontend/components/launches/add.provider.component',
  () => ({ useAddProvider: () => addChannelMock })
);

vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({
    isResolved: true,
    hasPermission: hasPermissionMock,
  }),
}));

const response = (ok: boolean, body: unknown) =>
  ({ ok, json: async () => body }) as Response;

const renderPage = () =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <EditPostPage />
    </SWRConfig>
  );

const stubGroup = (
  ok: boolean,
  body: unknown,
  integrations = [{ id: 'channel-1' }]
) => {
  fetchMock.mockImplementation(async (path: string) => {
    if (path === '/integrations/list') {
      return response(true, { integrations });
    }
    if (path === '/posts/group/group-1') {
      return response(ok, body);
    }
    throw new Error(`Unexpected request: ${path}`);
  });
};

const validGroup = {
  group: 'group-1',
  integration: 'channel-1',
  settings: {},
  posts: [
    {
      id: 'post-1',
      parentPostId: null as null,
      publishDate: '2026-11-04T12:00:00.000Z',
      content: '<p>Test</p>',
      image: [] as never[],
      integration: { id: 'channel-1' },
    },
  ],
};

describe('EditPostPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    searchParamsMock.mockReturnValue(null);
  });

  afterEach(() => {
    cleanup();
  });

  it('renders the loading state while the group is unresolved', () => {
    fetchMock.mockReturnValue(new Promise(() => {}));
    renderPage();
    expect(screen.getByTestId('loading')).toBeTruthy();
  });

  it('renders the composer for a valid group', async () => {
    stubGroup(true, validGroup);
    renderPage();
    expect(await screen.findByTestId('composer')).toBeTruthy();
  });

  it('loads the full group and focuses the channel named by the post ID', async () => {
    searchParamsMock.mockImplementation((key) =>
      key === 'postId' ? 'post-2' : null
    );
    const group = {
      ...validGroup,
      posts: [
        validGroup.posts[0],
        {
          ...validGroup.posts[0],
          id: 'post-2',
          content: '<p>Second channel</p>',
          integration: { id: 'channel-2' },
        },
      ],
    };
    fetchMock.mockImplementation(async (path: string) => {
      if (path === '/integrations/list') {
        return response(true, {
          integrations: [{ id: 'channel-1' }, { id: 'channel-2' }],
        });
      }
      if (path === '/posts/group/group-1') {
        return response(true, group);
      }
      throw new Error(`Unexpected request: ${path}`);
    });

    renderPage();

    expect(await screen.findByTestId('composer')).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith('/posts/group/group-1');
    expect(fetchMock).not.toHaveBeenCalledWith('/posts/post-2');
    expect(composerPropsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        integrations: [{ id: 'channel-1' }, { id: 'channel-2' }],
        focusedChannel: 'channel-2',
      })
    );
  });

  it('keeps the existing-data context stable across a page rerender', async () => {
    searchParamsMock.mockImplementation((key) =>
      key === 'postId' ? 'post-2' : null
    );
    const group = {
      ...validGroup,
      posts: [
        validGroup.posts[0],
        {
          ...validGroup.posts[0],
          id: 'post-2',
          content: '<p>Second channel</p>',
          integration: { id: 'channel-2' },
        },
      ],
    };
    fetchMock.mockImplementation(async (path: string) => {
      if (path === '/integrations/list') {
        return response(true, {
          integrations: [{ id: 'channel-1' }, { id: 'channel-2' }],
        });
      }
      if (path === '/posts/group/group-1') {
        return response(true, group);
      }
      throw new Error(`Unexpected request: ${path}`);
    });

    const tree = () => (
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <EditPostPage />
      </SWRConfig>
    );
    const { rerender } = render(tree());

    expect(await screen.findByTestId('composer')).toBeTruthy();
    const firstValue = composerExistingDataMock.mock.lastCall?.[0];

    rerender(tree());

    expect(composerExistingDataMock.mock.lastCall?.[0]).toBe(firstValue);
    expect(firstValue).toMatchObject({ integration: 'channel-2' });
  });

  it('keeps a disconnected stored channel in recovery scope when another group channel is connected', async () => {
    fetchMock.mockImplementation(async (path: string) => {
      if (path === '/integrations/list') {
        return response(true, {
          integrations: [{ id: 'channel-2' }],
        });
      }
      if (path === '/posts/group/group-1') {
        return response(true, {
          ...validGroup,
          integration: 'channel-1',
          posts: [
            {
              ...validGroup.posts[0],
              id: 'post-1',
              integrationId: 'channel-1',
              integration: { id: 'channel-1' },
            },
            {
              ...validGroup.posts[0],
              id: 'post-2',
              integrationId: 'channel-2',
              integration: { id: 'channel-2' },
            },
          ],
        });
      }
      throw new Error(`Unexpected request: ${path}`);
    });

    renderPage();

    expect(await screen.findByTestId('composer')).toBeTruthy();
    expect(composerPropsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        integrations: [],
        allIntegrations: [{ id: 'channel-2' }],
      })
    );
    expect(composerPropsMock.mock.lastCall?.[0].focusedChannel).toBeUndefined();
    expect(composerExistingDataMock.mock.lastCall?.[0]).toMatchObject({
      integration: 'channel-1',
    });
  });

  it('keeps the full mixed group context when postId names the healthy channel', async () => {
    searchParamsMock.mockImplementation((key) =>
      key === 'postId' ? 'post-2' : null
    );
    const mixedPosts = [
      {
        ...validGroup.posts[0],
        id: 'post-1',
        integrationId: 'channel-1',
        integration: { id: 'channel-1' },
      },
      {
        ...validGroup.posts[0],
        id: 'post-1-reply',
        parentPostId: 'post-1',
        integrationId: 'channel-1',
        integration: undefined as undefined,
      },
      {
        ...validGroup.posts[0],
        id: 'post-2',
        integrationId: 'channel-2',
        integration: { id: 'channel-2' },
      },
      {
        ...validGroup.posts[0],
        id: 'post-2-reply',
        parentPostId: 'post-2',
        integrationId: 'channel-2',
        integration: undefined as undefined,
      },
    ];
    fetchMock.mockImplementation(async (path: string) => {
      if (path === '/integrations/list') {
        return response(true, { integrations: [{ id: 'channel-2' }] });
      }
      if (path === '/posts/group/group-1') {
        return response(true, {
          ...validGroup,
          integration: 'channel-2',
          posts: mixedPosts,
        });
      }
      throw new Error(`Unexpected request: ${path}`);
    });

    renderPage();

    expect(await screen.findByTestId('composer')).toBeTruthy();
    expect(composerPropsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        integrations: [{ id: 'channel-2' }],
        focusedChannel: 'channel-2',
      })
    );
    expect(composerExistingDataMock.mock.lastCall?.[0]).toMatchObject({
      integration: 'channel-2',
    });
    expect(
      composerExistingDataMock.mock.lastCall?.[0].posts.map(
        (post: any) => post.id
      )
    ).toEqual(['post-1', 'post-1-reply', 'post-2', 'post-2-reply']);
  });

  it('opens a detached thread in recovery scope when postId names it and a connected root is first', async () => {
    searchParamsMock.mockImplementation((key) =>
      key === 'postId' ? 'post-1-reply' : null
    );
    fetchMock.mockImplementation(async (path: string) => {
      if (path === '/integrations/list') {
        return response(true, { integrations: [{ id: 'channel-2' }] });
      }
      if (path === '/posts/group/group-1') {
        return response(true, {
          ...validGroup,
          integration: 'channel-2',
          posts: [
            {
              ...validGroup.posts[0],
              id: 'post-2',
              integrationId: 'channel-2',
              integration: { id: 'channel-2' },
            },
            {
              ...validGroup.posts[0],
              id: 'post-1',
              integrationId: 'channel-1',
              integration: { id: 'channel-1' },
            },
            {
              ...validGroup.posts[0],
              id: 'post-1-reply',
              parentPostId: 'post-1',
              integrationId: 'channel-1',
              integration: undefined as undefined,
            },
          ],
        });
      }
      throw new Error(`Unexpected request: ${path}`);
    });

    renderPage();

    expect(await screen.findByTestId('composer')).toBeTruthy();
    expect(composerPropsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        integrations: [],
        allIntegrations: [{ id: 'channel-2' }],
      })
    );
    expect(composerPropsMock.mock.lastCall?.[0].focusedChannel).toBeUndefined();
    expect(composerExistingDataMock.mock.lastCall?.[0]).toMatchObject({
      integration: 'channel-1',
    });
  });

  it('opens a thread on its root channel', async () => {
    searchParamsMock.mockImplementation((key) =>
      key === 'postId' ? 'post-2-thread' : null
    );
    fetchMock.mockImplementation(async (path: string) => {
      if (path === '/integrations/list') {
        return response(true, {
          integrations: [{ id: 'channel-1' }, { id: 'channel-2' }],
        });
      }
      if (path === '/posts/group/group-1') {
        return response(true, {
          ...validGroup,
          posts: [
            validGroup.posts[0],
            {
              ...validGroup.posts[0],
              id: 'post-2',
              parentPostId: null,
              integration: { id: 'channel-2' },
            },
            {
              ...validGroup.posts[0],
              id: 'post-2-thread',
              parentPostId: 'post-2',
              integration: undefined as undefined,
            },
          ],
        });
      }
      throw new Error(`Unexpected request: ${path}`);
    });

    renderPage();

    expect(await screen.findByTestId('composer')).toBeTruthy();
    expect(composerPropsMock).toHaveBeenCalledWith(
      expect.objectContaining({ focusedChannel: 'channel-2' })
    );
  });

  it('opens an undated channel-less draft without requiring channels', async () => {
    stubGroup(
      true,
      {
        ...validGroup,
        integration: null,
        posts: [{ ...validGroup.posts[0], publishDate: null }],
      },
      []
    );
    renderPage();

    expect(await screen.findByTestId('composer')).toBeTruthy();
    expect(composerPropsMock).toHaveBeenCalledWith(
      expect.objectContaining({ date: undefined, integrations: [] })
    );
    expect(screen.getByText('No channels connected')).toBeTruthy();
    expect(screen.getByText('Add channel')).toBeTruthy();
  });

  it('renders Post not found for a non-OK group response', async () => {
    stubGroup(false, { statusCode: 404, message: 'Post not found' });
    renderPage();

    expect(await screen.findByText('Post not found')).toBeTruthy();
    fireEvent.click(screen.getByText('Back to posts'));
    expect(pushMock).toHaveBeenCalledWith('/posts');
  });

  it.each([{ posts: [] }, { statusCode: 500, message: 'Internal server error' }])(
    'renders Post not found for an invalid successful payload: %j',
    async (body) => {
      stubGroup(true, body);
      renderPage();
      expect(await screen.findByText('Post not found')).toBeTruthy();
      expect(screen.queryByTestId('composer')).toBeNull();
    }
  );
});
