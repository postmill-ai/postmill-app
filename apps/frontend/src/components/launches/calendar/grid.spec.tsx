import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import isSameOrAfter from 'dayjs/plugin/isSameOrAfter';

dayjs.extend(utc);
dayjs.extend(isSameOrAfter);

const useCalendarMock = vi.fn();
const fetchMock = vi.fn();
const changeDate = vi.fn();
const clearDateOverride = vi.fn();
const reloadCalendarView = vi.fn();
const showToast = vi.fn();
let dropFactory: (() => { drop: (item: any) => Promise<void> }) | undefined;

vi.mock('./context', () => ({
  useCalendar: () => useCalendarMock(),
}));

vi.mock('react-dnd', () => ({
  useDrop: (factory: typeof dropFactory) => {
    dropFactory = factory;
    return [{ canDrop: false }, vi.fn()];
  },
}));

vi.mock('@mantine/hooks', () => ({
  useInterval: () => ({ start: vi.fn(), stop: vi.fn() }),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock('@postmill-ai/frontend/components/layout/set.timezone', () => ({
  newDayjs: (...args: any[]) => dayjs(...args),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: vi.fn(), closeAll: vi.fn() }),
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

vi.mock('./card', () => ({
  CalendarItem: () => <div data-testid="calendar-card" />,
}));

import { CalendarColumn } from './grid';

const post = {
  id: 'post-1',
  group: 'group-1',
  state: 'QUEUE',
  publishDate: '2030-01-02T10:15:00.000Z',
  intervalInDays: null,
  integration: { id: 'integration-1' },
  tags: [],
};

describe('CalendarColumn drag rollback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dropFactory = undefined;
    useCalendarMock.mockReturnValue({
      integrations: [],
      posts: [post],
      changeDate,
      clearDateOverride,
      display: 'week',
      reloadCalendarView,
      sets: [],
      signature: undefined,
      loading: false,
    });
    render(<CalendarColumn getDate={dayjs('2030-01-02T10:00:00.000Z')} />);
  });

  it('clears the optimistic date before reloading after an HTTP failure', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      json: vi.fn().mockResolvedValue({ message: 'Rejected' }),
    });

    await dropFactory!().drop({ id: post.id, interval: false });

    expect(changeDate).toHaveBeenCalledWith(post.id, expect.anything());
    expect(clearDateOverride).toHaveBeenCalledWith(post.id);
    expect(reloadCalendarView).toHaveBeenCalledTimes(1);
    expect(clearDateOverride.mock.invocationCallOrder[0]).toBeLessThan(
      reloadCalendarView.mock.invocationCallOrder[0]
    );
    expect(showToast).toHaveBeenCalledWith('Rejected', 'warning');
  });

  it('clears the optimistic date before reloading after a network failure', async () => {
    fetchMock.mockRejectedValue(new Error('offline'));

    await dropFactory!().drop({ id: post.id, interval: false });

    expect(clearDateOverride).toHaveBeenCalledWith(post.id);
    expect(reloadCalendarView).toHaveBeenCalledTimes(1);
    expect(clearDateOverride.mock.invocationCallOrder[0]).toBeLessThan(
      reloadCalendarView.mock.invocationCallOrder[0]
    );
    expect(showToast).toHaveBeenCalledWith(
      'Network error, please try again',
      'warning'
    );
  });

  it('keeps the optimistic date after a successful request', async () => {
    fetchMock.mockResolvedValue({ ok: true });

    await dropFactory!().drop({ id: post.id, interval: false });

    expect(changeDate).toHaveBeenCalledWith(post.id, expect.anything());
    expect(clearDateOverride).not.toHaveBeenCalled();
    expect(reloadCalendarView).toHaveBeenCalledTimes(1);
  });
});
