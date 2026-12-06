import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import isSameOrAfter from 'dayjs/plugin/isSameOrAfter';

dayjs.extend(utc);
dayjs.extend(isSameOrAfter);

const useCalendarMock = vi.fn();
const fetchMock = vi.fn();
const changeDate = vi.fn();
const reloadCalendarView = vi.fn();
const showToast = vi.fn();
const openModal = vi.fn();
let dropFactory: (() => { drop: (item: any) => Promise<void> }) | undefined;

vi.mock('./context', () => ({ useCalendar: () => useCalendarMock() }));
vi.mock('react-dnd', () => ({
  useDrop: (factory: typeof dropFactory) => {
    dropFactory = factory;
    return [{ canDrop: false }, vi.fn()];
  },
}));
vi.mock('@mantine/hooks', () => ({
  useInterval: () => ({ start: vi.fn(), stop: vi.fn() }),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@postmill-ai/frontend/components/layout/set.timezone', () => ({
  newDayjs: (...args: any[]) => dayjs(...args),
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal, closeAll: vi.fn() }),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: showToast }),
}));
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => null,
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback?: string) => fallback || _key,
}));
vi.mock('@postmill-ai/frontend/components/launches/add.provider.component', () => ({
  useAddProvider: () => vi.fn(),
}));
vi.mock('./helpers', () => ({
  usePostActions: () => ({
    editPost: vi.fn(() => vi.fn()),
    deletePost: vi.fn(() => vi.fn()),
    copyDebugJson: vi.fn(() => vi.fn()),
    openStatistics: vi.fn(() => vi.fn()),
    openMissingRelease: vi.fn(() => vi.fn()),
    openPostDetail: vi.fn(() => vi.fn()),
    changeColor: vi.fn(() => vi.fn()),
    postAnalyticsDrawer: null,
  }),
}));
vi.mock('./card', () => ({ CalendarItem: () => <div data-testid="calendar-card" /> }));

import { CalendarColumn } from './grid';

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

const item = {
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
    dropFactory = undefined;
    useCalendarMock.mockReturnValue({
      integrations: [],
      platformNames: {},
      campaigns: [],
      posts: [first, second],
      changeDate,
      display: 'week',
      reloadCalendarView,
      sets: [],
      signature: undefined,
      loading: false,
    });
  });

  it('uses one group request and no optimistic single-post override', async () => {
    fetchMock.mockResolvedValue({ ok: true });
    render(<CalendarColumn getDate={dayjs('2030-01-03T11:00:00.000Z')} />);

    await dropFactory!().drop(item);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('/posts/group/group-1/date');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      date: '2030-01-03T11:00:00',
      action: 'schedule',
    });
    expect(changeDate).not.toHaveBeenCalled();
    expect(reloadCalendarView).toHaveBeenCalledTimes(1);
  });

  it('preserves the representative time of day in month view', async () => {
    fetchMock.mockResolvedValue({ ok: true });
    useCalendarMock.mockReturnValue({
      ...useCalendarMock(),
      display: 'month',
    });
    render(<CalendarColumn getDate={dayjs('2030-01-03T23:59:59.000Z')} />);

    await dropFactory!().drop(item);

    expect(JSON.parse(fetchMock.mock.calls[0][1].body).date).toBe(
      '2030-01-03T10:15:00'
    );
  });

  it('does not create an optimistic move when the group request fails', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      json: vi.fn().mockResolvedValue({ message: 'Rejected' }),
    });
    render(<CalendarColumn getDate={dayjs('2030-01-03T11:00:00.000Z')} />);

    await dropFactory!().drop(item);

    expect(changeDate).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith('Rejected', 'warning');
    expect(reloadCalendarView).toHaveBeenCalledTimes(1);
  });

  it('uses every channel state when deciding whether to prompt', async () => {
    let modalChildren: React.ReactNode = null;
    openModal.mockImplementation((options) => {
      modalChildren = options.children;
    });
    fetchMock.mockResolvedValue({ ok: true });
    render(<CalendarColumn getDate={dayjs('2030-01-03T11:00:00.000Z')} />);

    const dropping = dropFactory!().drop({
      ...item,
      states: [item.states[0], { ...item.states[1], state: 'PUBLISHED' }],
    });
    await waitFor(() => expect(openModal).toHaveBeenCalledTimes(1));
    render(<>{modalChildren}</>);
    fireEvent.click(screen.getByText('Just update the post details'));
    await dropping;

    expect(JSON.parse(fetchMock.mock.calls[0][1].body).action).toBe('update');
  });
});
