import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, within } from '@testing-library/react';
import dayjs from 'dayjs';
import { CalendarColumn } from './grid';
import { hourRange } from './hour-date';

const state: { posts: { id: string; publishDate: string }[] } = { posts: [] };

vi.mock('./context', () => ({
  useCalendar: () => ({
    display: 'week',
    integrations: [],
    campaigns: [],
    platformNames: {},
    posts: state.posts,
    changeDate: vi.fn(),
    reloadCalendarView: vi.fn(),
    sets: [],
    signature: null,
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
    editPost: () => undefined,
    editTags: () => undefined,
    deletePost: () => undefined,
    deletePostFromPlatforms: () => undefined,
    copyDebugJson: () => undefined,
    openStatistics: () => undefined,
    openMissingRelease: () => undefined,
    openPostDetail: () => undefined,
    changeColor: () => undefined,
    postAnalyticsDrawer: null,
  }),
}));

vi.mock('react-dnd', () => ({
  useDrop: () => [{ canDrop: false }, () => undefined],
}));

vi.mock('@mantine/hooks', () => ({
  useInterval: () => ({ start: () => undefined, stop: () => undefined }),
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
  default: () => null,
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback?: string) => fallback || key,
}));

// Render a whole local day as the week/range views do, then report the rows each
// post actually renders in — i.e. CalendarColumn's real matching, not a copy.
const renderDay = (day: string, publishDates: string[]) => {
  state.posts = publishDates.map((publishDate, index) => ({
    id: `post-${index}`,
    publishDate,
  }));

  const rows = Array.from({ length: 24 }, (_, hour) =>
    hourRange(
      // A day column is a zone-local date at midnight, matching the views.
      dayjs.tz(day, 'America/Los_Angeles'),
      hour,
      'America/Los_Angeles'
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

  it('renders a fall-back post in the repeated hour exactly once', () => {
    const [postRows] = renderDay('2026-11-01', ['2026-11-01T09:30:00Z']);

    expect(postRows).toEqual([1]);
  });

  it('keeps boundary posts in the later row only', () => {
    const [postRows] = renderDay('2026-03-08', ['2026-03-08T10:00:00Z']);

    expect(postRows).toEqual([3]);
  });
});
