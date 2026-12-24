import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { CalendarColumn } from './grid';
import { CalendarContext } from './context';
import { newDayjs } from '@postmill-ai/frontend/components/layout/set.timezone';
import dayjs from 'dayjs';
import isSameOrAfter from 'dayjs/plugin/isSameOrAfter';
import isSameOrBefore from 'dayjs/plugin/isSameOrBefore';

dayjs.extend(isSameOrAfter);
dayjs.extend(isSameOrBefore);

const mocks = vi.hoisted(() => ({
  dropFactory: undefined as undefined | (() => { drop: (item: any) => Promise<void> }),
  fetch: vi.fn(),
  push: vi.fn(),
  changeDate: vi.fn(),
  clearDateOverride: vi.fn(),
  reload: vi.fn(),
}));

vi.mock('react-dnd', () => ({
  useDrop: (factory: () => any) => {
    mocks.dropFactory = factory;
    return [{ canDrop: false }, vi.fn()];
  },
  useDrag: () => [{ opacity: 1 }, vi.fn()],
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
}));

vi.mock('@mantine/hooks', () => ({
  useInterval: () => ({ start: vi.fn(), stop: vi.fn() }),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetch,
}));

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: vi.fn(), closeAll: vi.fn() }),
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));

vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ isSuperAdmin: false }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback?: string) => fallback || _key,
}));

vi.mock('@postmill-ai/frontend/components/launches/add.provider.component', () => ({
  useAddProvider: () => vi.fn(),
}));

vi.mock('./helpers', () => ({
  usePostActions: () => ({
    editPost: () => vi.fn(),
    deletePost: () => vi.fn(),
    deletePostFromPlatforms: () => vi.fn(),
    copyDebugJson: vi.fn(),
    openStatistics: vi.fn(),
    openMissingRelease: vi.fn(),
    openPostDetail: vi.fn(),
    changeColor: vi.fn(),
    postAnalyticsDrawer: null as null,
  }),
}));

vi.mock('./card', () => ({
  CalendarItem: () => <div data-testid="calendar-item" />,
}));

const post = {
  id: 'post-1',
  state: 'QUEUE',
  publishDate: '2026-12-06T22:00:00.000Z',
  intervalInDays: null as null,
  integration: { id: 'channel-1' },
};

const calendar = {
  integrations: [
    {
      id: 'channel-1',
      identifier: 'x',
      picture: '/x.png',
    },
  ],
  posts: [post],
  changeDate: mocks.changeDate,
  clearDateOverride: mocks.clearDateOverride,
  display: 'week',
  reloadCalendarView: mocks.reload,
  sets: [] as never[],
  signature: undefined as undefined,
  loading: false,
  timezone: 'Australia/Sydney',
  userTimezone: 'Asia/Manila',
  activeBrandId: 'brand-1',
};

const renderColumn = (date: string) =>
  render(
    <CalendarContext.Provider value={calendar as any}>
      <CalendarColumn getDate={newDayjs(date, 'Australia/Sydney')} />
    </CalendarContext.Provider>
  );

describe('CalendarColumn client timezone', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
    vi.clearAllMocks();
    mocks.fetch.mockResolvedValue({ ok: true, json: async () => ({}) });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('saves a dragged client wall time as the correct UTC instant', async () => {
    renderColumn('2026-12-08 10:30');

    await mocks.dropFactory!().drop({ id: 'post-1' });

    expect(mocks.fetch).toHaveBeenCalledWith('/posts/post-1/date', {
      method: 'PUT',
      body: JSON.stringify({
        date: '2026-12-07T23:30:00',
        action: 'schedule',
      }),
    });
    expect(mocks.changeDate).toHaveBeenCalledWith(
      'post-1',
      expect.objectContaining({
        $d: expect.any(Date),
      })
    );
    expect(mocks.changeDate.mock.calls[0][1].utc().toISOString()).toBe(
      '2026-12-07T23:30:00.000Z'
    );
  });

});
