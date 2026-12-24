import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, renderHook } from '@testing-library/react';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';

dayjs.extend(utc);

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  openModal: vi.fn(),
  push: vi.fn(),
  composerProps: undefined as any,
  detailProps: undefined as any,
  calendar: {
    integrations: [],
    posts: [] as any[],
    allPosts: [] as any[],
    reloadCalendarView: vi.fn(),
    timezone: 'UTC',
  },
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetch,
}));

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({
    openModal: mocks.openModal,
    closeAll: vi.fn(),
  }),
}));

vi.mock('./context', () => ({
  useCalendar: () => mocks.calendar,
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));

vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({ isResolved: true, hasPermission: () => true }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback?: string) => fallback || key,
}));

vi.mock('@postmill-ai/frontend/components/composer/composer', () => ({
  Composer: (props: any) => {
    mocks.composerProps = props;
    return <div data-testid="composer" />;
  },
}));

vi.mock('@postmill-ai/frontend/components/ui/color-picker', () => ({
  ColorPicker: (): null => null,
}));

vi.mock('@postmill-ai/frontend/components/analytics/post-analytics.drawer', () => ({
  PostAnalyticsDrawer: (): null => null,
}));

vi.mock('@postmill-ai/frontend/components/launches/missing-release.modal', () => ({
  MissingReleaseModal: (): null => null,
}));

vi.mock('@postmill-ai/frontend/components/launches/post-detail/post.detail.modal', () => ({
  PostDetailModal: (props: any): null => {
    mocks.detailProps = props;
    return null;
  },
}));

vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({
  deleteDialog: vi.fn(),
}));

vi.mock('copy-to-clipboard', () => ({ default: vi.fn() }));

import { usePostActions } from './helpers';
import { deleteDialog } from '@postmill-ai/react/helpers/delete.dialog';

const sourcePost = {
  id: 'post-1',
  group: 'group-1',
  publishDate: new Date('2030-01-01T09:00:00.000Z'),
} as any;

describe('usePostActions filtered group deletion', () => {
  const visiblePost = {
    id: 'post-1',
    group: 'group-1',
    state: 'QUEUE',
    releaseId: null as null,
    integration: { id: 'int-1', providerIdentifier: 'x' },
  };
  const hiddenPublishedPost = {
    id: 'post-2',
    group: 'group-1',
    state: 'PUBLISHED',
    releaseId: 'release-2',
    integration: { id: 'int-2', providerIdentifier: 'facebook' },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.calendar.posts = [visiblePost];
    mocks.calendar.allPosts = [visiblePost, hiddenPublishedPost];
    mocks.fetch.mockResolvedValue({ ok: true, json: async () => ({}) });
    vi.mocked(deleteDialog).mockResolvedValue(true);
  });

  it('uses hidden group siblings for published and all-channel confirmation', async () => {
    const { result } = renderHook(() => usePostActions());

    await result.current.deletePost(visiblePost)!();

    expect(deleteDialog).toHaveBeenCalledWith(
      'Remove this post from Postmill only? It stays live on every platform, and this removes all of its channels from Postmill.'
    );
    expect(mocks.fetch).toHaveBeenCalledWith('/posts/group-1', { method: 'DELETE' });
  });

  it('offers platform deletion when only a hidden sibling has a release', () => {
    const { result } = renderHook(() => usePostActions());

    expect(result.current.deletePostFromPlatforms(visiblePost)).toEqual(expect.any(Function));
  });
});

describe('usePostActions duplicate date', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.composerProps = undefined;
    mocks.detailProps = undefined;
    mocks.fetch.mockImplementation((url: string) => {
      if (url === '/posts/find-slot') {
        return Promise.resolve({
          json: async () => ({ date: '2030-02-03T11:00:00.000Z' }),
        });
      }
      return Promise.resolve({ json: async () => ({ posts: [] }) });
    });
  });

  it('uses the dropped date without requesting another slot', async () => {
    const { result } = renderHook(() => usePostActions());

    await result.current.editPost(
      sourcePost,
      true,
      '2030-01-02T10:00:00.000Z'
    )();
    render(<>{mocks.openModal.mock.calls[0][0].children}</>);

    expect(mocks.composerProps.date.toISOString()).toBe('2030-01-02T10:00:00.000Z');
    expect(mocks.fetch).toHaveBeenCalledWith('/posts/group/group-1');
    expect(mocks.fetch).not.toHaveBeenCalledWith('/posts/find-slot');
  });

  it('keeps next-free-slot behavior for ordinary duplication', async () => {
    const { result } = renderHook(() => usePostActions());

    await result.current.editPost(sourcePost, true)();
    render(<>{mocks.openModal.mock.calls[0][0].children}</>);

    expect(mocks.composerProps.date.toISOString()).toBe('2030-02-03T11:00:00.000Z');
    expect(mocks.fetch).toHaveBeenCalledWith('/posts/find-slot');
  });

  it('passes the calendar timezone to the post detail modal', () => {
    const { result } = renderHook(() => usePostActions());

    result.current.openPostDetail(sourcePost)({
      stopPropagation: vi.fn(),
    } as any);

    const call = mocks.openModal.mock.calls.at(-1)!;
    expect(call[0].children.props.timezone).toBe('UTC');
  });

  it('keeps next-free-slot behavior when duplicating a recurring occurrence', async () => {
    const { result } = renderHook(() => usePostActions());

    await result.current.editPost(
      {
        ...sourcePost,
        publishDate: new Date('2030-01-29T09:00:00.000Z'),
        actualDate: '2029-06-05T09:00:00.000Z',
      },
      true
    )();
    render(<>{mocks.openModal.mock.calls[0][0].children}</>);

    expect(mocks.composerProps.date.toISOString()).toBe('2030-02-03T11:00:00.000Z');
    expect(mocks.fetch).toHaveBeenCalledWith('/posts/find-slot');
  });
});

describe('usePostActions edit', () => {
  it('includes the selected post ID in the edit route', async () => {
    const { result } = renderHook(() => usePostActions());

    await result.current.editPost(sourcePost, false)();

    expect(mocks.push).toHaveBeenCalledWith(
      '/posts/post/group-1?timezone=UTC&postId=post-1'
    );
  });
});

describe('usePostActions post detail occurrence date', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.detailProps = undefined;
  });

  const openDetail = (post: any) => {
    const { result } = renderHook(() => usePostActions());
    result.current.openPostDetail(post)({
      stopPropagation: vi.fn(),
    } as any);
    render(<>{mocks.openModal.mock.calls[0][0].children}</>);
  };

  it('forwards the selected recurring occurrence date to post details', () => {
    openDetail({
      ...sourcePost,
      publishDate: '2030-01-15T09:00:00.000Z',
      actualDate: '2030-01-01T09:00:00.000Z',
    });

    expect(mocks.detailProps.occurrenceDate).toBe('2030-01-15T09:00:00.000Z');
  });

  it('leaves the root date untouched for a non-recurring post', () => {
    openDetail({
      ...sourcePost,
      publishDate: '2030-01-01T09:00:00.000Z',
    });

    expect(mocks.detailProps.occurrenceDate).toBeUndefined();
  });
});
