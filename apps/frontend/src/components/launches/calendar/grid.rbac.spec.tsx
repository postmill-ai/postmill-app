import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import dayjs from 'dayjs';

const mockUseDrop = vi.fn();
const mockChangeDate = vi.fn();
const mockFetch = vi.fn();
let dropConfig: any;

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({
    isResolved: true,
    hasPermission: () => false,
  }),
}));
vi.mock('react-dnd', () => ({
  useDrop: (factory: any) => {
    dropConfig = factory();
    return [{ canDrop: false }, vi.fn()];
  },
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@mantine/hooks', () => ({ useInterval: () => ({ start: vi.fn(), stop: vi.fn() }) }));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => mockFetch }));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({ useModals: () => ({}) }));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({ useToaster: () => ({ show: vi.fn() }) }));
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({ useUser: (): null => null }));
vi.mock('@postmill-ai/frontend/components/launches/add.provider.component', () => ({
  useAddProvider: () => vi.fn(),
}));
vi.mock('@postmill-ai/react/helpers/safe.image', () => ({ default: (): null => null }));
vi.mock('./context', () => ({
  useCalendar: () => ({
    integrations: [{ id: 'channel-1', identifier: 'x' }],
    campaigns: [] as never[],
    platformNames: {},
    posts: [{ id: 'post-1', state: 'QUEUE', publishDate: dayjs().add(1, 'day').toISOString() }],
    changeDate: mockChangeDate,
    display: 'day',
    reloadCalendarView: vi.fn(),
    sets: [] as never[],
    signature: undefined as undefined,
    loading: false,
  }),
}));
vi.mock('./helpers', () => ({
  usePostActions: () => ({
    editPost: () => vi.fn(),
    editTags: () => vi.fn(),
    deletePost: () => vi.fn(),
    deletePostFromPlatforms: () => vi.fn(),
    copyDebugJson: () => vi.fn(),
    openStatistics: (): undefined => undefined,
    openMissingRelease: (): undefined => undefined,
    openPostDetail: () => vi.fn(),
    changeColor: () => vi.fn(),
    postAnalyticsDrawer: null as null,
  }),
}));
vi.mock('./card', () => ({ CalendarItem: (): null => null }));

import { CalendarColumn } from './grid';

beforeEach(() => {
  vi.clearAllMocks();
  dropConfig = undefined;
});

describe('CalendarColumn mutation RBAC', () => {
  it('hides composer controls and rejects drops for a read-only viewer', async () => {
    render(<CalendarColumn getDate={dayjs().add(1, 'day')} />);

    expect(screen.queryByRole('button', { name: 'Add post in a thread' })).toBeNull();
    await dropConfig.drop({ id: 'post-1' });
    expect(mockChangeDate).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
