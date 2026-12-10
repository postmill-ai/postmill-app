import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CalendarWeekProvider, useCalendar } from './calendar.context';
import { NO_CAMPAIGN_FILTER } from './calendar/model';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  mutateBrands: vi.fn(),
  posts: [
    {
      id: 'post-1',
      group: 'group-1',
      state: 'QUEUE',
      campaignId: null,
      tags: [],
      integration: { id: 'int-1', providerIdentifier: 'x' },
    },
    {
      id: 'post-2',
      group: 'group-1',
      state: 'PUBLISHED',
      campaignId: null,
      tags: [],
      integration: { id: 'int-2', providerIdentifier: 'facebook' },
    },
  ],
  brands: [
    {
      id: 'brand-1',
      name: 'Client One',
      timezone: 'Australia/Sydney',
      isDefault: true,
      enabled: true,
      createdAt: '2026-01-01',
    },
    {
      id: 'brand-2',
      name: 'Client Two',
      timezone: null,
      isDefault: false,
      enabled: true,
      createdAt: '2026-01-02',
    },
  ],
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetch,
}));

vi.mock('@postmill-ai/frontend/components/settings/brand/use-brands', () => ({
  useBrands: () => ({
    data: mocks.brands,
    isLoading: false,
    mutate: mocks.mutateBrands,
  }),
}));

vi.mock('swr', () => ({
  default: (key: string) => ({
    data: key.startsWith('/posts-')
      ? { posts: mocks.posts, comments: [] }
      : key === 'undated-drafts'
      ? [{ id: 'undated-1', campaignId: null, tags: [] }]
      : [],
    isLoading: false,
    error: undefined,
    mutate: vi.fn(),
  }),
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => ({ get: () => null }),
}));

vi.mock('react-use-cookie', () => ({
  default: () => ['week', vi.fn()],
}));

const Consumer = () => {
  const calendar = useCalendar();
  return (
    <div>
      <span data-testid="timezone">{calendar.timezone}</span>
      <span data-testid="brand">{calendar.activeBrandId}</span>
      <span data-testid="undated-posts">
        {calendar.undatedPosts.map((post) => post.id).join(',')}
      </span>
      <span data-testid="visible-posts">
        {calendar.posts.map((post) => post.id).join(',')}
      </span>
      <span data-testid="all-posts">
        {calendar.allPosts.map((post) => post.id).join(',')}
      </span>
      <button onClick={() => calendar.setChannelFilter(['int-1'])}>One channel</button>
      <button onClick={() => calendar.setCampaignFilter([NO_CAMPAIGN_FILTER])}>
        No campaign
      </button>
      <button onClick={() => calendar.setActiveBrandId('brand-2')}>Second brand</button>
      <button onClick={() => void calendar.setTimezone('Asia/Manila')}>Save zone</button>
    </div>
  );
};

describe('CalendarWeekProvider brand timezone', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.setItem('timezone', 'Asia/Manila');
    mocks.brands[0].timezone = 'Australia/Sydney';
    mocks.brands[1].timezone = null;
    mocks.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ ...mocks.brands[0], timezone: 'Asia/Manila' }),
    });
    mocks.mutateBrands.mockImplementation(async (updater) => updater(mocks.brands));
  });

  it('uses the default brand zone and falls back to the user zone for another brand', async () => {
    render(
      <CalendarWeekProvider integrations={[]}>
        <Consumer />
      </CalendarWeekProvider>
    );

    expect(screen.getByTestId('timezone').textContent).toBe('Australia/Sydney');
    expect(screen.getByTestId('brand').textContent).toBe('brand-1');

    fireEvent.click(screen.getByText('Second brand'));
    expect(screen.getByTestId('timezone').textContent).toBe('Asia/Manila');
    expect(screen.getByTestId('brand').textContent).toBe('brand-2');
  });

  it('persists a zone on the active brand', async () => {
    render(
      <CalendarWeekProvider integrations={[]}>
        <Consumer />
      </CalendarWeekProvider>
    );

    fireEvent.click(screen.getByText('Save zone'));

    await waitFor(() =>
      expect(mocks.fetch).toHaveBeenCalledWith('/brands/brand-1', {
        method: 'PUT',
        body: JSON.stringify({ timezone: 'Asia/Manila' }),
      })
    );
    expect(mocks.mutateBrands).toHaveBeenCalled();
  });
});

describe('CalendarWeekProvider deletion post scope', () => {
  it('keeps complete group posts available while visible posts are filtered', () => {
    render(
      <CalendarWeekProvider integrations={[]}>
        <Consumer />
      </CalendarWeekProvider>
    );

    fireEvent.click(screen.getByText('One channel'));

    expect(screen.getByTestId('visible-posts').textContent).toBe('post-1');
    expect(screen.getByTestId('all-posts').textContent).toBe('post-1,post-2');
  });
});

describe('CalendarWeekProvider undated draft campaign filters', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('keeps undated drafts without a campaign when No campaign is selected', () => {
    render(
      <CalendarWeekProvider integrations={[]}>
        <Consumer />
      </CalendarWeekProvider>
    );

    expect(screen.getByTestId('undated-posts').textContent).toBe('undated-1');
    fireEvent.click(screen.getByText('No campaign'));
    expect(screen.getByTestId('undated-posts').textContent).toBe('undated-1');
  });
});
