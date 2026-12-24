import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import dayjs from 'dayjs';
import localizedFormat from 'dayjs/plugin/localizedFormat';
import utc from 'dayjs/plugin/utc';
import 'dayjs/locale/de';
import i18next from 'i18next';

dayjs.extend(localizedFormat);
dayjs.extend(utc);

const calendarState = {
  pauseStatus: null as any,
  reloadCalendarView: vi.fn(),
  reloadPauseStatus: vi.fn(),
};
const permissionState = { isResolved: true, hasPermission: vi.fn((_resource: string, _action: string) => true) };
const fetchMock = vi.fn();
const decisionOpen = vi.fn();
const openModal = vi.fn();
const toastShow = vi.fn();
const routerReplace = vi.fn();
let searchParams: Record<string, string> = {};

vi.mock('next/navigation', () => ({
  useSearchParams: () => ({ get: (key: string) => searchParams[key] ?? null }),
  useRouter: () => ({ replace: routerReplace }),
  usePathname: () => '/posts',
}));
vi.mock('@postmill-ai/frontend/components/launches/calendar.context', () => ({
  useCalendar: () => calendarState,
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => permissionState,
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useDecisionModal: () => ({ open: decisionOpen }),
  useModals: () => ({ openModal }),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: toastShow }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback: string, params?: Record<string, unknown>) =>
    Object.entries(params || {}).reduce(
      (text, [name, value]) => text.replace(`{{${name}}}`, String(value)),
      fallback
    ),
}));
vi.mock('@postmill-ai/frontend/components/layout/set.timezone', () => ({
  getTimezone: () => 'UTC',
  getTimezoneLabel: () => 'UTC',
  newDayjs: (...args: any[]) => dayjs(...args).local(),
}));

import { HeldPostsHeaderAction, PauseBanner, PauseHeaderAction } from './post-pause';

describe('post pause controls', () => {
  const originalLanguage = i18next.resolvedLanguage;

  afterEach(() => {
    dayjs.locale('en');
    i18next.resolvedLanguage = originalLanguage;
  });

  beforeEach(() => {
    vi.clearAllMocks();
    calendarState.pauseStatus = null;
    searchParams = {};
    permissionState.hasPermission.mockReturnValue(true);
    decisionOpen.mockResolvedValue(true);
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) });
  });

  it('hides the action from members without posts:manage', () => {
    permissionState.hasPermission.mockReturnValue(false);
    calendarState.pauseStatus = { paused: false };

    const { container } = render(<PauseHeaderAction />);

    expect(container.innerHTML).toBe('');
  });

  it('shows the paused status chip to members without posts:manage', () => {
    permissionState.hasPermission.mockReturnValue(false);
    calendarState.pauseStatus = { paused: true };

    render(<PauseHeaderAction />);

    expect(screen.getByText('Paused')).toBeTruthy();
    expect(
      screen.queryByRole('button', { name: /pause all posts/i })
    ).toBeNull();
  });

  it('confirms with live counts and pauses through the API', async () => {
    calendarState.pauseStatus = {
      paused: false,
      organizationName: 'Sunny Bakery',
      scheduledCount: 6,
      channelCount: 4,
    };

    render(<PauseHeaderAction />);
    fireEvent.click(screen.getByRole('button', { name: /pause all posts/i }));

    await waitFor(() => expect(decisionOpen).toHaveBeenCalled());
    expect(decisionOpen.mock.calls[0][0].title).toBe('Pause all 6 scheduled posts?');
    expect(decisionOpen.mock.calls[0][0].approveDanger).toBe(true);
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('/posts/pause', { method: 'POST' })
    );
    expect(calendarState.reloadPauseStatus).toHaveBeenCalled();
  });

  it('shows the persistent banner and opens missed posts after resume', async () => {
    calendarState.pauseStatus = {
      paused: true,
      pausedAt: '2026-06-10T12:00:00.000Z',
      pausedByName: 'Joanna',
      scheduledCount: 6,
    };
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        missedPosts: [
          {
            id: 'post-1',
            kind: 'post',
            content: 'Held post',
            publishDate: '2026-06-10T11:00:00.000Z',
            integration: { name: 'Main', providerIdentifier: 'x' },
          },
        ],
      }),
    });

    render(<PauseBanner />);
    expect(screen.getByText(/All posts are paused since/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Resume posting' }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('/posts/resume', { method: 'POST' })
    );
    expect(openModal).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Missed while paused' })
    );
  });

  it('formats the pause time in the selected UI language, not the global dayjs locale', () => {
    // The calendar sets the global dayjs locale when it mounts. Before it is
    // opened the global locale is still English, but the banner must follow the
    // UI language.
    dayjs.locale('en');
    i18next.resolvedLanguage = 'de';
    calendarState.pauseStatus = {
      paused: true,
      pausedAt: '2026-06-10T15:00:00',
      scheduledCount: 6,
    };

    render(<PauseBanner />);

    expect(screen.getByText('All posts are paused since 15:00')).toBeTruthy();
    expect(screen.queryByText(/3:00 PM/)).toBeNull();
    expect(dayjs.locale()).toBe('en');
  });

  it('offers a retry when resume dispatch is still pending', async () => {
    calendarState.pauseStatus = {
      paused: false,
      resumeDispatchPending: true,
    };
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ resumeDispatchPending: true, missedPosts: [] as never[] }),
    });

    render(<PauseBanner />);
    expect(screen.getByText('Posting did not fully resume')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry resume' }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('/posts/resume', { method: 'POST' })
    );
    expect(toastShow).toHaveBeenCalledWith('Could not resume posting', 'warning');
    expect(calendarState.reloadPauseStatus).toHaveBeenCalled();
  });

  it('keeps remaining missed posts available and refreshes after each reschedule', async () => {
    calendarState.pauseStatus = { paused: true };
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          missedPosts: [
            {
              id: 'post-1',
              kind: 'post',
              content: 'First held post',
              publishDate: '2026-06-10T11:00:00.000Z',
              integration: { name: 'Main', providerIdentifier: 'x' },
            },
            {
              id: 'post-2',
              kind: 'post',
              content: 'Second held post',
              publishDate: '2026-06-10T11:30:00.000Z',
              integration: { name: 'Main', providerIdentifier: 'x' },
            },
          ],
        }),
      })
      .mockResolvedValue({ ok: true, json: async () => ({}) });

    render(<PauseBanner />);
    fireEvent.click(screen.getByRole('button', { name: 'Resume posting' }));
    await waitFor(() => expect(openModal).toHaveBeenCalled());

    const closeModal = vi.fn();
    const modal = openModal.mock.calls[0][0];
    render(modal.children(closeModal));

    fireEvent.click(screen.getAllByRole('button', { name: 'Reschedule post' })[0]);

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/posts/post-1/date',
        expect.objectContaining({ method: 'PUT' })
      )
    );
    await waitFor(() =>
      expect(calendarState.reloadCalendarView).toHaveBeenCalledTimes(2)
    );
    expect(calendarState.reloadPauseStatus).toHaveBeenCalledTimes(2);
    expect(closeModal).not.toHaveBeenCalled();
    expect(screen.queryByText('First held post')).toBeNull();
    expect(screen.getByText('Second held post')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Reschedule post' }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/posts/post-2/date',
        expect.objectContaining({ method: 'PUT' })
      )
    );
    await waitFor(() =>
      expect(calendarState.reloadCalendarView).toHaveBeenCalledTimes(3)
    );
    expect(calendarState.reloadPauseStatus).toHaveBeenCalledTimes(3);
    expect(screen.queryByText('Second held post')).toBeNull();
    expect(closeModal).toHaveBeenCalledTimes(1);
  });
});

describe('held posts action', () => {
  const heldSeries = {
    id: 'post-1',
    kind: 'repeat',
    content: 'Weekly series',
    publishDate: '2030-01-01T00:00:00.000Z',
    pausedAt: '2026-12-14T09:00:00.000Z',
    intervalInDays: 7,
    integration: { name: 'Main', providerIdentifier: 'x', providerVersion: 'v1' },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    calendarState.pauseStatus = null;
    searchParams = {};
    permissionState.hasPermission.mockReturnValue(true);
  });

  it('lists held posts for an unpaused organization so the series stays reschedulable', async () => {
    calendarState.pauseStatus = { paused: false, missedPosts: [heldSeries] };

    render(<HeldPostsHeaderAction />);
    fireEvent.click(screen.getByRole('button', { name: 'Held posts (1)' }));

    expect(openModal).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Held posts' })
    );

    const closeModal = vi.fn();
    render(openModal.mock.calls[0][0].children(closeModal));

    expect(
      screen.getByText('These posts are on hold and will not publish. Choose a new date to schedule them again.')
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reschedule series' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Reschedule series' }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/posts/post-1/date',
        expect.objectContaining({ method: 'PUT' })
      )
    );
  });

  it('opens the held list from the ?held=1 reschedule-failure link', async () => {
    searchParams = { held: '1' };
    calendarState.pauseStatus = { paused: false, missedPosts: [heldSeries] };

    render(<HeldPostsHeaderAction />);

    await waitFor(() =>
      expect(openModal).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Held posts' })
      )
    );
    expect(routerReplace).toHaveBeenCalledWith('/posts', { scroll: false });
  });

  it('stays hidden when the held list is empty', () => {
    calendarState.pauseStatus = { paused: false, missedPosts: [] };

    const { container } = render(<HeldPostsHeaderAction />);

    expect(container.innerHTML).toBe('');
  });

  it('shows the held list to members with posts:update but not posts:manage', () => {
    permissionState.hasPermission.mockImplementation(
      (resource: string, action: string) =>
        resource === 'posts' && action === 'update'
    );
    calendarState.pauseStatus = { paused: false, missedPosts: [heldSeries] };

    render(<HeldPostsHeaderAction />);

    expect(screen.getByRole('button', { name: 'Held posts (1)' })).toBeTruthy();
  });

  it('opens the ?held=1 deep link for members with posts:update but not posts:manage', async () => {
    permissionState.hasPermission.mockImplementation(
      (resource: string, action: string) =>
        resource === 'posts' && action === 'update'
    );
    searchParams = { held: '1' };
    calendarState.pauseStatus = { paused: false, missedPosts: [heldSeries] };

    render(<HeldPostsHeaderAction />);

    await waitFor(() =>
      expect(openModal).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Held posts' })
      )
    );
    expect(routerReplace).toHaveBeenCalledWith('/posts', { scroll: false });
  });

  it('hides the held action and blocks the deep link without posts:update', () => {
    permissionState.hasPermission.mockReturnValue(false);
    searchParams = { held: '1' };
    calendarState.pauseStatus = { paused: false, missedPosts: [heldSeries] };

    const { container } = render(<HeldPostsHeaderAction />);

    expect(container.innerHTML).toBe('');
    expect(openModal).not.toHaveBeenCalled();
    expect(routerReplace).not.toHaveBeenCalled();
  });
});
