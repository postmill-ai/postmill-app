import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, within } from '@testing-library/react';
import { newDayjs } from '@postmill-ai/frontend/components/layout/set.timezone';
import { CalendarColumn } from './grid';
import { hourRange } from './hour-date';

const state: { posts: { id: string; publishDate: string }[] } = { posts: [] };

vi.mock('./context', () => ({
  useCalendar: () => ({
    display: 'week',
    integrations: [] as never[],
    campaigns: [] as never[],
    platformNames: {},
    posts: state.posts,
    changeDate: vi.fn(),
    reloadCalendarView: vi.fn(),
    sets: [] as never[],
    signature: null as null,
    loading: false,
  }),
}));

vi.mock('./card', () => ({
  CalendarItem: ({ post }: { post: { id: string } }) => (
    <div data-testid="post">{post.id}</div>
  ),
}));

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

// Render a whole local day as the week/range views do, then report the rows each
// post actually renders in — i.e. CalendarColumn's real matching, not a copy.
const renderDay = (
  day: string,
  publishDates: string[],
  timezone = 'America/Los_Angeles'
) => {
  state.posts = publishDates.map((publishDate, index) => ({
    id: `post-${index}`,
    publishDate,
  }));

  const rows = Array.from({ length: 24 }, (_, hour) =>
    hourRange(
      // A day column is a zone-local date at midnight, matching the views.
      newDayjs(day, timezone),
      hour,
      timezone
    )
  );

  const { container } = render(
    <>
      {rows.map((row, index) => (
        <div key={index} data-row={index}>
          <CalendarColumn getDate={row.start} getEndDate={row.end} />
        </div>
      ))}
    </>
  );

  const rowElements = Array.from(
    container.querySelectorAll<HTMLElement>('[data-row]')
  );

  return publishDates.map((publishDate, index) =>
    rowElements
      .map((element, rowIndex) =>
        within(element).queryAllByText(`post-${index}`).length
          ? rowIndex
          : -1
      )
      .filter((rowIndex) => rowIndex !== -1)
  );
};

describe('CalendarColumn hour matching', () => {
  beforeEach(() => {
    state.posts = [];
    vi.stubGlobal('localStorage', {
      getItem: () => 'America/New_York',
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders a spring-forward post in exactly one row', () => {
    const [postRows] = renderDay('2026-03-08', ['2026-03-08T10:30:00Z']);

    expect(postRows).toEqual([3]);
  });

  it('renders both fall-back occurrences in the repeated hour row', () => {
    const [first, second] = renderDay('2026-11-01', [
      '2026-11-01T08:30:00Z',
      '2026-11-01T09:30:00Z',
    ]);

    // 01:30 PDT is the first occurrence of the repeated wall hour; it belongs to
    // the 01:00 row, not the 00:00 row. 01:30 PST is the second occurrence.
    expect(first).toEqual([1]);
    expect(second).toEqual([1]);
  });

  it('renders two-hour fall-back first occurrences in their wall-hour rows', () => {
    const [firstOne, firstTwo] = renderDay(
      '2026-10-25',
      ['2026-10-24T23:30:00Z', '2026-10-25T00:30:00Z'],
      'Antarctica/Troll'
    );

    // Troll falls back two hours at 01:00 UTC on 25 October 2026, so 01:30
    // (+02:00) is the first occurrence of the repeated wall hour. It belongs to
    // the 01:00 row, not the previous day's 00:00 row, and the first 02:30
    // occurrence belongs to the 02:00 row.
    expect(firstOne).toEqual([1]);
    expect(firstTwo).toEqual([2]);
  });

  it('renders three-hour fall-back first occurrences in their wall-hour rows', () => {
    const [firstZero, firstOne, firstTwo] = renderDay(
      '2023-03-09',
      [
        '2023-03-08T13:30:00Z',
        '2023-03-08T14:30:00Z',
        '2023-03-08T15:30:00Z',
      ],
      'Antarctica/Casey'
    );

    // Casey moved from +11 to +08 at 16:00 UTC on 8 March 2023, repeating
    // 00:00, 01:00 and 02:00 on 9 March. Every first occurrence belongs to its
    // own wall-hour row instead of trailing the previous day's 23:00 row.
    expect(firstZero).toEqual([0]);
    expect(firstOne).toEqual([1]);
    expect(firstTwo).toEqual([2]);
  });

  it('renders a two-hour spring-forward post in exactly one row', () => {
    // Antarctica/Troll skips 01:00 and 02:00 at 01:00 UTC on 29 March 2026, so
    // 03:30 +02:00 (01:30 UTC) must render once, in the 03:00 row.
    const [postRows] = renderDay(
      '2026-03-29',
      ['2026-03-29T01:30:00Z'],
      'Antarctica/Troll'
    );

    expect(postRows).toEqual([3]);
  });

  it('keeps boundary posts in the later row only', () => {
    const [postRows] = renderDay('2026-03-08', ['2026-03-08T10:00:00Z']);

    expect(postRows).toEqual([3]);
  });
});
