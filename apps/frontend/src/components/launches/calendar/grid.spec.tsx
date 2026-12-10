import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';

dayjs.extend(utc);

const mocks = vi.hoisted(() => ({
  dropOptions: undefined as any,
  posts: [] as any[],
  display: 'day',
  openModal: vi.fn(),
  closeAll: vi.fn(),
  fetch: vi.fn(),
  changeDate: vi.fn(),
  clearDateOverride: vi.fn(),
  reloadCalendarView: vi.fn(),
  editPost: vi.fn(),
  runEditPost: vi.fn(),
  show: vi.fn(),
  retryPost: vi.fn(),
  reconnectChannel: vi.fn(),
  cardProps: undefined as any,
  push: vi.fn(),
  sets: [] as any[],
  integrations: [] as any[],
}));

vi.mock('react-dnd', () => ({
  useDrag: () => [{ opacity: 1 }, vi.fn()],
  useDrop: (factory: () => any) => {
    mocks.dropOptions = factory();
    return [{ canDrop: false }, vi.fn()];
  },
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
}));

vi.mock('@mantine/hooks', () => ({
  useInterval: () => ({ start: vi.fn(), stop: vi.fn() }),
}));

vi.mock('@postmill-ai/frontend/components/layout/set.timezone', () => ({
  newDayjs: (...args: any[]) => dayjs(...args),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetch,
}));

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({
    openModal: mocks.openModal,
    closeAll: mocks.closeAll,
  }),
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mocks.show }),
}));

vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ isSuperAdmin: false }),
}));

vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({
    isResolved: true,
    hasPermission: () => true,
  }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback?: string) => fallback || key,
}));

vi.mock('@postmill-ai/frontend/components/launches/add.provider.component', () => ({
  useAddProvider: () => vi.fn(),
}));

vi.mock('@postmill-ai/react/helpers/safe.image', () => ({
  default: () => null,
}));

vi.mock('./context', () => ({
  useCalendar: () => ({
    integrations: mocks.integrations,
    platformNames: {},
    campaigns: [],
    posts: mocks.posts,
    changeDate: mocks.changeDate,
    clearDateOverride: mocks.clearDateOverride,
    display: mocks.display,
    reloadCalendarView: mocks.reloadCalendarView,
    sets: mocks.sets,
    signature: undefined,
    loading: false,
  }),
}));

vi.mock('./helpers', () => ({
  usePostActions: () => ({
    editPost: mocks.editPost,
    editTags: () => vi.fn(),
    deletePost: () => vi.fn(),
    deletePostFromPlatforms: () => vi.fn(),
    copyDebugJson: () => vi.fn(),
    openStatistics: () => vi.fn(),
    openMissingRelease: () => vi.fn(),
    openPostDetail: () => vi.fn(),
    changeColor: () => vi.fn(),
    retryPost: mocks.retryPost,
    reconnectChannel: mocks.reconnectChannel,
    postAnalyticsDrawer: null,
  }),
}));

vi.mock('./card', () => ({
  CalendarItem: (props: any) => {
    mocks.cardProps = props;
    return null;
  },
}));

vi.mock('@postmill-ai/frontend/components/composer/composer', () => ({
  Composer: () => null,
}));

vi.mock('@postmill-ai/react/form/button', () => ({
  Button: ({ children, onClick, type, className }: any) => (
    <button type={type} onClick={onClick} className={className}>
      {children}
    </button>
  ),
}));

import { CalendarColumn } from './grid';

function post(overrides: Record<string, any> = {}) {
  return {
    id: 'post-1',
    group: 'group-1',
    state: 'PUBLISHED',
    publishDate: new Date('2026-01-01T09:30:00.000Z'),
    intervalInDays: null,
    integration: { id: 'integration-1', providerIdentifier: 'x' },
    tags: [],
    ...overrides,
  };
}

function renderColumn() {
  return render(
    <CalendarColumn getDate={dayjs('2030-01-02T10:00:00.000Z')} />
  );
}

async function openDropDialog() {
  const dropPromise = mocks.dropOptions.drop({ id: 'post-1', interval: false });
  expect(mocks.openModal).toHaveBeenCalledTimes(1);
  render(<>{mocks.openModal.mock.calls[0][0].children}</>);
  return dropPromise;
}

describe('CalendarColumn published-post drops', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.posts = [post()];
    mocks.display = 'day';
    mocks.fetch.mockResolvedValue({ ok: true, json: async () => ({}) });
    mocks.editPost.mockReturnValue(mocks.runEditPost);
    mocks.runEditPost.mockResolvedValue(undefined);
  });

  it('offers update and duplicate instead of reschedule for a published post', async () => {
    renderColumn();
    mocks.editPost.mockClear();
    const dropPromise = openDropDialog();

    expect(screen.getByRole('button', { name: 'Just update the post details' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Duplicate as new post' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Reschedule the post' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Duplicate as new post' }));
    await dropPromise;

    expect(mocks.editPost).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'post-1' }),
      true,
      '2030-01-02T10:00:00.000Z'
    );
    expect(mocks.runEditPost).toHaveBeenCalledTimes(1);
    expect(mocks.changeDate).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('keeps date-only updates on the published post', async () => {
    renderColumn();
    const dropPromise = openDropDialog();

    fireEvent.click(screen.getByRole('button', { name: 'Just update the post details' }));
    await dropPromise;

    expect(mocks.changeDate).toHaveBeenCalledWith('post-1', expect.anything());
    expect(mocks.fetch).toHaveBeenCalledWith('/posts/post-1/date', {
      method: 'PUT',
      body: JSON.stringify({
        date: '2030-01-02T10:00:00',
        action: 'update',
      }),
    });
  });

  it('retains reschedule for an overdue queued post', async () => {
    mocks.posts = [post({ state: 'QUEUE', publishDate: new Date('2020-01-01T09:30:00.000Z') })];
    renderColumn();
    const dropPromise = openDropDialog();

    expect(screen.queryByRole('button', { name: 'Duplicate as new post' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Reschedule the post' }));
    await dropPromise;

    expect(mocks.fetch).toHaveBeenCalledWith('/posts/post-1/date', {
      method: 'PUT',
      body: JSON.stringify({
        date: '2030-01-02T10:00:00',
        action: 'schedule',
      }),
    });
  });
});

const first = {
  id: 'post-1',
  group: 'group-1',
  state: 'QUEUE',
  publishDate: '2030-01-02T10:15:00.000Z',
  intervalInDays: null,
  integration: { id: 'integration-1', providerIdentifier: 'instagram' },
  tags: [],
};
const second = {
  ...first,
  id: 'post-2',
  integration: { id: 'integration-2', providerIdentifier: 'facebook' },
};

const groupItem = {
  id: first.id,
  group: first.group,
  interval: false,
  states: [first, second].map(({ id, state, publishDate }) => ({
    id,
    state,
    publishDate,
  })),
};

describe('CalendarColumn grouped drag', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.dropOptions = undefined;
    mocks.posts = [first, second];
    mocks.display = 'week';
    mocks.fetch.mockResolvedValue({ ok: true, json: async () => ({}) });
  });

  it('uses one group request and no optimistic single-post override', async () => {
    renderColumn();

    await mocks.dropOptions.drop(groupItem);

    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.fetch.mock.calls[0][0]).toBe('/posts/group/group-1/date');
    expect(JSON.parse(mocks.fetch.mock.calls[0][1].body)).toEqual({
      date: '2030-01-02T10:00:00',
      action: 'schedule',
    });
    expect(mocks.changeDate).not.toHaveBeenCalled();
    expect(mocks.reloadCalendarView).toHaveBeenCalledTimes(1);
  });

  it('preserves the representative time of day in month view', async () => {
    mocks.display = 'month';
    // Month cells are wall dates in the calendar zone. A local wall time keeps
    // the cell's local day on 2030-01-03 in every host zone; a Z instant is
    // already the next local day on hosts east of UTC.
    render(<CalendarColumn getDate={dayjs('2030-01-03T23:00:00')} />);

    await mocks.dropOptions.drop(groupItem);

    // The request is serialized as UTC, so the expected value depends on the
    // host offset. Round-trip the request and assert the cell kept its local
    // day while the post kept its local time of day. This holds from UTC-12
    // through UTC+14, including fractional offsets such as +13:45.
    const requestDate = dayjs
      .utc(JSON.parse(mocks.fetch.mock.calls[0][1].body).date)
      .local();
    const publishTime = dayjs(first.publishDate);

    expect(requestDate.format('YYYY-MM-DD')).toBe('2030-01-03');
    expect(requestDate.format('HH:mm')).toBe(publishTime.format('HH:mm'));
  });

  it('does not create an optimistic move when the group request fails', async () => {
    mocks.fetch.mockResolvedValue({
      ok: false,
      json: vi.fn().mockResolvedValue({ message: 'Rejected' }),
    });
    renderColumn();

    await mocks.dropOptions.drop(groupItem);

    expect(mocks.changeDate).not.toHaveBeenCalled();
    expect(mocks.show).toHaveBeenCalledWith('Rejected', 'warning');
    expect(mocks.reloadCalendarView).toHaveBeenCalledTimes(1);
  });

  it('uses every channel state when deciding whether to prompt', async () => {
    let modalChildren: React.ReactNode = null;
    mocks.openModal.mockImplementation((options) => {
      modalChildren = options.children;
    });
    renderColumn();

    const dropping = mocks.dropOptions.drop({
      ...groupItem,
      states: [groupItem.states[0], { ...groupItem.states[1], state: 'PUBLISHED' }],
    });
    await waitFor(() => expect(mocks.openModal).toHaveBeenCalledTimes(1));
    render(<>{modalChildren}</>);
    fireEvent.click(screen.getByText('Just update the post details'));
    await dropping;

    expect(JSON.parse(mocks.fetch.mock.calls[0][1].body).action).toBe('update');
  });
});

describe('CalendarColumn grouped recovery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.cardProps = undefined;
    mocks.display = 'week';
    // Keep the cell and the fixtures in local wall time so both posts fall
    // inside the week cell's hour on every host, including fractional offsets.
    // With the shared UTC fixtures, Pacific/Chatham (+13:45) puts the cell near
    // the end of the local day and the 10:15Z post on the next local day, so no
    // card renders and the recovery bindings cannot be asserted.
    const recoveryPost = { publishDate: '2030-01-02T10:15:00' };
    mocks.posts = [
      { ...first, ...recoveryPost, state: 'PUBLISHED' },
      { ...second, ...recoveryPost, state: 'ERROR' },
    ];
    render(<CalendarColumn getDate={dayjs('2030-01-02T10:00:00')} />);
  });

  it('binds retry and reconnect to the failed channel instead of the first post', async () => {
    await mocks.cardProps.retryPost();
    await mocks.cardProps.reconnectChannel();

    expect(mocks.retryPost).toHaveBeenCalledWith('post-2');
    expect(mocks.reconnectChannel).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'integration-2' })
    );
  });
});

describe('CalendarColumn drag rollback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.dropOptions = undefined;
    mocks.posts = [post({ state: 'QUEUE', publishDate: '2030-01-02T10:15:00.000Z' })];
    mocks.display = 'week';
    renderColumn();
  });

  it('clears the optimistic date before reloading after an HTTP failure', async () => {
    mocks.fetch.mockResolvedValue({
      ok: false,
      json: vi.fn().mockResolvedValue({ message: 'Rejected' }),
    });

    await mocks.dropOptions.drop({ id: 'post-1', interval: false });

    expect(mocks.changeDate).toHaveBeenCalledWith('post-1', expect.anything());
    expect(mocks.clearDateOverride).toHaveBeenCalledWith('post-1');
    expect(mocks.reloadCalendarView).toHaveBeenCalledTimes(1);
    expect(mocks.clearDateOverride.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.reloadCalendarView.mock.invocationCallOrder[0]
    );
    expect(mocks.show).toHaveBeenCalledWith('Rejected', 'warning');
  });

  it('clears the optimistic date before reloading after a network failure', async () => {
    mocks.fetch.mockRejectedValue(new Error('offline'));

    await mocks.dropOptions.drop({ id: 'post-1', interval: false });

    expect(mocks.clearDateOverride).toHaveBeenCalledWith('post-1');
    expect(mocks.reloadCalendarView).toHaveBeenCalledTimes(1);
    expect(mocks.clearDateOverride.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.reloadCalendarView.mock.invocationCallOrder[0]
    );
    expect(mocks.show).toHaveBeenCalledWith(
      'Network error, please try again',
      'warning'
    );
  });

  it('drops the optimistic date after the successful reload so later edits show', async () => {
    mocks.fetch.mockResolvedValue({ ok: true });

    await mocks.dropOptions.drop({ id: 'post-1', interval: false });

    expect(mocks.changeDate).toHaveBeenCalledWith('post-1', expect.anything());
    expect(mocks.reloadCalendarView).toHaveBeenCalledTimes(1);
    expect(mocks.clearDateOverride).toHaveBeenCalledWith(
      'post-1',
      mocks.changeDate.mock.calls[0][1].utc().toISOString()
    );
    expect(mocks.reloadCalendarView.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.clearDateOverride.mock.invocationCallOrder[0]
    );
  });
});

describe('CalendarColumn set selection', () => {
  const channel = {
    id: 'channel-1',
    identifier: 'x',
    name: 'Test channel',
    picture: null,
  };
  const slotDate = dayjs('2030-01-02T10:00:00.000Z');

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.dropOptions = undefined;
    mocks.posts = [];
    mocks.display = 'day';
    mocks.integrations = [channel];
    mocks.sets = [
      {
        id: 'set-1',
        name: 'Weekly launch',
        content: JSON.stringify({
          inter: 7,
          posts: [
            {
              integration: { id: channel.id },
              settings: { some: 'setting' },
              value: [{ content: 'Weekly launch body', delay: 0 }],
            },
          ],
        }),
      },
    ];
  });

  afterEach(() => {
    mocks.integrations = [];
    mocks.sets = [];
  });

  it('opens the composer with the set\u2019s channels, repeat interval and slot date', async () => {
    render(<CalendarColumn getDate={slotDate} />);

    fireEvent.click(screen.getByRole('button', { name: /New post at/ }));

    await waitFor(() => expect(mocks.openModal).toHaveBeenCalledTimes(1));
    render(<>{mocks.openModal.mock.calls[0][0].children}</>);
    fireEvent.click(screen.getByRole('button', { name: /Weekly launch/ }));

    await waitFor(() => expect(mocks.openModal).toHaveBeenCalledTimes(2));
    const composer = mocks.openModal.mock.calls[1][0].children;

    expect(composer.props.set).toEqual({
      inter: 7,
      posts: [
        {
          integration: { id: channel.id },
          settings: { some: 'setting' },
          value: [{ content: 'Weekly launch body', delay: 0 }],
        },
      ],
    });
    expect(composer.props.date.valueOf()).toBe(slotDate.valueOf());
    expect(mocks.push).not.toHaveBeenCalled();
  });
});
