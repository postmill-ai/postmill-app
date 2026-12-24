import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import dayjs from 'dayjs';
import { CalendarColumn } from './grid';

vi.mock('./context', () => ({
  useCalendar: () => ({
    display: 'week',
    integrations: [] as never[],
    posts: [] as never[],
    changeDate: vi.fn(),
    reloadCalendarView: vi.fn(),
    sets: [] as never[],
    signature: null as null,
    loading: false,
  }),
}));

vi.mock('./card', () => ({ CalendarItem: (): null => null }));

vi.mock('./helpers', () => ({
  usePostActions: () => ({
    editPost: (): undefined => undefined,
    editTags: (): undefined => undefined,
    deletePost: (): undefined => undefined,
    deletePostFromPlatforms: (): undefined => undefined,
    copyDebugJson: (): undefined => undefined,
    openStatistics: (): undefined => undefined,
    openMissingRelease: (): undefined => undefined,
    openPostDetail: (): undefined => undefined,
    changeColor: (): undefined => undefined,
    postAnalyticsDrawer: null as null,
  }),
}));

vi.mock('react-dnd', () => ({
  useDrop: () => [{ canDrop: false }, (): undefined => undefined],
}));

vi.mock('@mantine/hooks', () => ({
  useInterval: () => ({ start: (): undefined => undefined, stop: (): undefined => undefined }),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: vi.fn(), closeAll: vi.fn() }),
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));

vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({}),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn(),
}));

vi.mock('@postmill-ai/frontend/components/launches/add.provider.component', () => ({
  useAddProvider: () => vi.fn(),
}));

vi.mock('@postmill-ai/react/helpers/safe.image', () => ({
  default: (): null => null,
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback?: string) => fallback || key,
}));

const renderRow = (start: dayjs.Dayjs, nowIso: string) => {
  vi.setSystemTime(new Date(nowIso));
  const { container } = render(
    <CalendarColumn getDate={start} />
  );
  return container.firstElementChild as HTMLElement;
};

const calendarZone = 'America/Los_Angeles';

describe('CalendarColumn past-row gating', () => {
  beforeEach(() => {
    // The calendar zone deliberately differs from the runtime zone: that is the
    // brand/client-zone case and the one where zoned startOf/isBefore go wrong.
    process.env.TZ = 'UTC';
    vi.stubGlobal('localStorage', {
      getItem: () => calendarZone,
    });
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('marks a row past once its hour has elapsed on a spring-forward day', () => {
    // 03:00 PDT is 10:00–11:00 UTC; at 04:30 PDT (11:30 UTC) it is past.
    const row = renderRow(
      dayjs.tz('2026-03-08T03:00', calendarZone),
      '2026-03-08T11:30:00Z'
    );

    expect(row.classList.contains('repeated-strip')).toBe(true);
  });

  it('marks the first repeated hour past on a fall-back day', () => {
    // The 01:00 row as the views build it: 00:00 PDT + 1 hour = 01:00 PDT,
    // 08:00–09:00 UTC.
    const row = renderRow(
      dayjs.tz('2026-11-01T00:00', calendarZone).add(1, 'hour'),
      '2026-11-01T09:30:00Z'
    );

    expect(row.classList.contains('repeated-strip')).toBe(true);
  });

  it('keeps the current row enabled', () => {
    // 04:00 PDT is 11:00–12:00 UTC; at 04:30 PDT it is the current row.
    const row = renderRow(
      dayjs.tz('2026-03-08T04:00', calendarZone),
      '2026-03-08T11:30:00Z'
    );

    expect(row.classList.contains('repeated-strip')).toBe(false);
  });

  it('marks the first repeated hour past when the runtime zone is the calendar zone', () => {
    // The ticket's single-zone case: with the runtime also on the calendar
    // zone, dayjs's zoned startOf adds the second occurrence's hour, so the
    // first 01:00 row (08:00-09:00 UTC) stayed enabled at 01:30 PST.
    process.env.TZ = calendarZone;

    try {
      const row = renderRow(
        dayjs.tz('2026-11-01T00:00', calendarZone).add(1, 'hour'),
        '2026-11-01T09:30:00Z'
      );

      expect(row.classList.contains('repeated-strip')).toBe(true);
    } finally {
      process.env.TZ = 'UTC';
    }
  });

  it('keeps normal-day past rows past', () => {
    const row = renderRow(
      dayjs.tz('2026-12-01T10:00', calendarZone),
      '2026-12-01T19:30:00Z'
    );

    expect(row.classList.contains('repeated-strip')).toBe(true);
  });
});
