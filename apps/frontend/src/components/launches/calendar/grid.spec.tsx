import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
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
}));

vi.mock('react-dnd', () => ({
  useDrag: () => [{ opacity: 1 }, vi.fn()],
  useDrop: (factory: () => any) => {
    mocks.dropOptions = factory();
    return [{ canDrop: false }, vi.fn()];
  },
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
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
    integrations: [],
    posts: mocks.posts,
    changeDate: mocks.changeDate,
    clearDateOverride: mocks.clearDateOverride,
    display: mocks.display,
    reloadCalendarView: mocks.reloadCalendarView,
    sets: [],
    signature: undefined,
    loading: false,
  }),
}));

vi.mock('./helpers', () => ({
  usePostActions: () => ({
    editPost: mocks.editPost,
    deletePost: () => vi.fn(),
    copyDebugJson: () => vi.fn(),
    openStatistics: () => vi.fn(),
    openMissingRelease: () => vi.fn(),
    openPostDetail: () => vi.fn(),
    changeColor: () => vi.fn(),
    postAnalyticsDrawer: null,
  }),
}));

vi.mock('./card', () => ({
  CalendarItem: () => null,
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

  it('keeps the optimistic date after a successful request', async () => {
    mocks.fetch.mockResolvedValue({ ok: true });

    await mocks.dropOptions.drop({ id: 'post-1', interval: false });

    expect(mocks.changeDate).toHaveBeenCalledWith('post-1', expect.anything());
    expect(mocks.clearDateOverride).not.toHaveBeenCalled();
    expect(mocks.reloadCalendarView).toHaveBeenCalledTimes(1);
  });
});
