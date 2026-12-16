import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import dayjs from 'dayjs';
import { WeekView } from './week.view';
import { isInHourRange } from './hour-date';

type Row = { start: dayjs.Dayjs; end: dayjs.Dayjs };

const capturedRows: Row[] = [];
const state = {
  startDate: '2026-03-08',
  timezone: 'America/Los_Angeles',
};

vi.mock('./context', () => ({
  useCalendar: () => ({
    ...state,
    endDate: state.startDate,
  }),
}));

vi.mock('./grid', () => ({
  CalendarColumn: ({
    getDate,
    getEndDate,
  }: {
    getDate: dayjs.Dayjs;
    getEndDate: dayjs.Dayjs;
  }) => {
    capturedRows.push({ start: getDate, end: getEndDate });
    return (
      <div
        data-testid="calendar-cell"
        data-start={getDate.toISOString()}
        data-end={getEndDate.toISOString()}
      />
    );
  },
}));

// Importing the real helpers pulls in the composer and its UI kit, which cannot
// load in this unit test. Only the two exports WeekView uses matter here.
vi.mock('./helpers', () => ({
  convertTimeFormatBasedOnLocality: (hour: number) => `${hour}:00`,
  hours: Array.from({ length: 24 }, (_, i) => i),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback?: string) => fallback || key,
}));

const rowsForDay = (dayIndex: number) =>
  Array.from({ length: 24 }, (_, hour) => capturedRows[hour * 7 + dayIndex]);

const rowsContaining = (iso: string, rows: Row[]) =>
  rows.filter((row) => isInHourRange(iso, row)).length;

// A local day's rows must tile it: each row starts where the previous ended, the
// first starts at the day's first instant, and the last ends at the next day's
// first instant. Empty rows (a skipped wall hour) are allowed — that is how a
// 23-hour day is represented.
const expectContiguousCoverage = (
  rows: Row[],
  dayStartIso: string,
  nextDayStartIso: string
) => {
  expect(rows[0].start.toISOString()).toBe(dayStartIso);
  for (let i = 1; i < rows.length; i++) {
    expect(rows[i].start.toISOString()).toBe(rows[i - 1].end.toISOString());
  }
  expect(rows[rows.length - 1].end.toISOString()).toBe(nextDayStartIso);
};

describe('WeekView hours', () => {
  beforeEach(() => {
    capturedRows.length = 0;
    state.startDate = '2026-03-08';
    state.timezone = 'America/Los_Angeles';
    vi.stubGlobal('localStorage', {
      getItem: () => 'America/New_York',
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows every instant of a spring-forward day in exactly one row', () => {
    render(<WeekView />);

    const rows = rowsForDay(0);

    // America/Los_Angeles skips 02:00 on 8 March 2026. The 02:00 row is empty
    // rather than duplicating the 03:00 row.
    expect(rows[2].start.toISOString()).toBe('2026-03-08T10:00:00.000Z');
    expect(rows[2].end.toISOString()).toBe('2026-03-08T10:00:00.000Z');

    // 03:30 PDT (10:30 UTC) lands in the 03:00 row only.
    expect(rowsContaining('2026-03-08T10:30:00.000Z', rows)).toBe(1);
    expect(isInHourRange('2026-03-08T10:30:00.000Z', rows[3])).toBe(true);

    expectContiguousCoverage(rows, '2026-03-08T08:00:00.000Z', '2026-03-09T07:00:00.000Z');
  });

  it('shows every instant of a fall-back day in exactly one row', () => {
    state.startDate = '2026-11-01';
    render(<WeekView />);

    const rows = rowsForDay(0);

    // America/Los_Angeles repeats 01:00 on 1 November 2026. The 01:00 row starts
    // at the first occurrence (08:00 UTC), so it owns both 01:xx occurrences and
    // the 00:00 row stays one wall hour long.
    expect(rows[0].start.toISOString()).toBe('2026-11-01T07:00:00.000Z');
    expect(rows[0].end.toISOString()).toBe('2026-11-01T08:00:00.000Z');
    expect(rows[1].start.toISOString()).toBe('2026-11-01T08:00:00.000Z');
    expect(rows[1].end.toISOString()).toBe('2026-11-01T10:00:00.000Z');

    // Both 01:30 PDT (08:30 UTC) and 01:30 PST (09:30 UTC) show, once each, in
    // the row labelled 01:00.
    expect(rowsContaining('2026-11-01T08:30:00.000Z', rows)).toBe(1);
    expect(isInHourRange('2026-11-01T08:30:00.000Z', rows[1])).toBe(true);
    expect(rowsContaining('2026-11-01T09:30:00.000Z', rows)).toBe(1);
    expect(isInHourRange('2026-11-01T09:30:00.000Z', rows[1])).toBe(true);

    expectContiguousCoverage(rows, '2026-11-01T07:00:00.000Z', '2026-11-02T08:00:00.000Z');
  });

  it('starts two-hour fall-back rows at their first occurrences', () => {
    state.startDate = '2026-10-25';
    state.timezone = 'Antarctica/Troll';
    render(<WeekView />);

    const rows = rowsForDay(0);

    // Troll falls back two hours at 01:00 UTC on 25 October 2026. The 00:00 row
    // is one wall hour and the repeated 01:00 and 02:00 rows start at their first
    // occurrences (23:00 and 00:00 UTC). The second 01:xx occurrences join the
    // second 02:xx in the 02:00 row, which is the only place a 26-hour day can
    // absorb them with 24 fixed row labels.
    expect(rows[0].start.toISOString()).toBe('2026-10-24T22:00:00.000Z');
    expect(rows[0].end.toISOString()).toBe('2026-10-24T23:00:00.000Z');
    expect(rows[1].start.toISOString()).toBe('2026-10-24T23:00:00.000Z');
    expect(rows[1].end.toISOString()).toBe('2026-10-25T00:00:00.000Z');
    expect(rows[2].start.toISOString()).toBe('2026-10-25T00:00:00.000Z');
    expect(rows[2].end.toISOString()).toBe('2026-10-25T03:00:00.000Z');
    expect(rows[3].start.toISOString()).toBe('2026-10-25T03:00:00.000Z');

    // The first occurrence of 01:30 (23:30 UTC) shows once, in the 01:00 row.
    expect(rowsContaining('2026-10-24T23:30:00.000Z', rows)).toBe(1);
    expect(isInHourRange('2026-10-24T23:30:00.000Z', rows[1])).toBe(true);

    // The first occurrence of 02:30 (00:30 UTC) shows once, in the 02:00 row.
    expect(rowsContaining('2026-10-25T00:30:00.000Z', rows)).toBe(1);
    expect(isInHourRange('2026-10-25T00:30:00.000Z', rows[2])).toBe(true);

    expectContiguousCoverage(
      rows,
      '2026-10-24T22:00:00.000Z',
      '2026-10-26T00:00:00.000Z'
    );
  });

  it('leaves every skipped row of a two-hour spring-forward empty', () => {
    state.startDate = '2026-03-29';
    state.timezone = 'Antarctica/Troll';
    render(<WeekView />);

    const rows = rowsForDay(0);

    // Troll skips two hours at 01:00 UTC on 29 March 2026, so the 01:00 and
    // 02:00 rows are both empty instead of one of them duplicating the 03:00
    // row's instants.
    expect(rows[1].start.toISOString()).toBe('2026-03-29T01:00:00.000Z');
    expect(rows[1].start.toISOString()).toBe(rows[1].end.toISOString());
    expect(rows[2].start.toISOString()).toBe('2026-03-29T01:00:00.000Z');
    expect(rows[2].start.toISOString()).toBe(rows[2].end.toISOString());

    // 03:30 +02:00 (01:30 UTC) lands in the 03:00 row only.
    expect(rowsContaining('2026-03-29T01:30:00.000Z', rows)).toBe(1);
    expect(isInHourRange('2026-03-29T01:30:00.000Z', rows[3])).toBe(true);

    expectContiguousCoverage(
      rows,
      '2026-03-29T00:00:00.000Z',
      '2026-03-29T22:00:00.000Z'
    );
  });
});
