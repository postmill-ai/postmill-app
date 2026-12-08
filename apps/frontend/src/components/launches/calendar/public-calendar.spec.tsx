import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import dayjs from 'dayjs';

const fetchMock = vi.fn();
const mutateMock = vi.fn();
let calendarData: any;
let calendarError: any = null;

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback?: string, params?: Record<string, any>) => {
    let text = fallback || key;
    const shouldEscape = params?.interpolation?.escapeValue !== false;
    Object.entries(params || {}).forEach(([name, value]) => {
      if (name === 'interpolation') return;
      const replaced = String(value ?? '');
      text = text.replace(`{{${name}}}`, shouldEscape ? replaced.replace(/&/g, '&amp;').replace(/'/g, '&#39;') : replaced);
    });
    return text;
  },
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => fetchMock }));
vi.mock('@postmill-ai/react/helpers/video.or.image', () => ({
  VideoOrImage: ({ src }: any) => <div data-testid="preview-media" data-src={src} />,
}));
vi.mock('@postmill-ai/react/helpers/safe.image', () => ({
  default: ({ alt, src }: any) => <span role="img" aria-label={alt} data-src={src} />,
}));
vi.mock('@postmill-ai/frontend/components/layout/set.timezone', () => ({
  getTimezoneAbbr: () => 'UTC',
  getTimezone: () => 'UTC',
  newDayjs: (config?: any) => dayjs(config),
}));
vi.mock('./calendar-sharing', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./calendar-sharing')>()),
  usePublicCalendar: () => ({ data: calendarData, error: calendarError, isLoading: false, mutate: mutateMock }),
}));

import { PublicCalendar } from './public-calendar';

const post = (overrides: Record<string, unknown> = {}) => ({
  reference: 'opaque-reference',
  content: '<p>Hello client</p>',
  media: [{ path: '/uploads/image.png', kind: 'image' }],
  platform: { identifier: 'instagram', name: 'Sunny Bakery', picture: '/avatar.png' },
  publishDate: dayjs().startOf('isoWeek').add(1, 'day').toISOString(),
  state: 'DRAFT',
  approvalStatus: 'pending',
  reviewable: true,
  clientApprovedBy: null,
  clientApprovedAt: null,
  clientChangesRequestedBy: null,
  clientChangesRequestedAt: null,
  clientChangeNote: null,
  ...overrides,
});
const data = (posts = [post()]) => ({
  title: 'Sunny Bakery', scope: 'ALL', expiresAt: dayjs().add(7, 'day').toISOString(),
  approvalsEnabled: true, posts,
});

const selectPost = () => {
  fireEvent.click(screen.getAllByText('Hello client')[0].closest('button')!);
};

describe('PublicCalendar', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    calendarData = data();
    calendarError = null;
    mutateMock.mockResolvedValue(undefined);
    fetchMock.mockResolvedValue({ ok: true });
  });

  it('shows a read-only calendar and post preview without app edit actions', () => {
    render(<PublicCalendar token="token" />);
    expect(screen.getByRole('heading', { name: 'Sunny Bakery' })).toBeTruthy();
    selectPost();
    expect(screen.getAllByTestId('preview-media').at(-1)!.getAttribute('data-src')).toBe('/uploads/image.png');
    expect(screen.queryByRole('button', { name: 'Edit Post' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete Post' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Schedule' })).toBeNull();
  });

  it('requires a typed name and submits an approval without scheduling', async () => {
    render(<PublicCalendar token="token" />);
    selectPost();
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(screen.getByRole('alert').textContent).toContain('Enter your name');

    fireEvent.change(screen.getByLabelText('Your name'), { target: { value: 'Client Name' } });
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/public/calendar-share/token/posts/opaque-reference/approve',
      { method: 'POST', body: JSON.stringify({ name: 'Client Name' }) },
    ));
    expect(mutateMock).toHaveBeenCalledOnce();
  });

  it('submits request changes with the optional note', async () => {
    render(<PublicCalendar token="token" />);
    selectPost();
    fireEvent.change(screen.getByLabelText('Your name'), { target: { value: 'Client Name' } });
    fireEvent.change(screen.getByLabelText('What should change? (optional)'), { target: { value: 'Revise the caption' } });
    fireEvent.click(screen.getByRole('button', { name: 'Request changes' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/public/calendar-share/token/posts/opaque-reference/request-changes',
      { method: 'POST', body: JSON.stringify({ name: 'Client Name', note: 'Revise the caption' }) },
    ));
  });

  it('shows saved client review details and removes completed approval actions', () => {
    calendarData = data([post({
      approvalStatus: 'approved',
      reviewable: false,
      clientApprovedBy: 'Client Name',
      clientApprovedAt: '2026-12-07T12:00:00.000Z',
    })]);
    render(<PublicCalendar token="token" />);
    selectPost();
    expect(screen.getByText(/Approved by Client Name/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Request changes' })).toBeNull();
  });

  it('renders client names with special characters without HTML escaping', () => {
    calendarData = data([post({
      approvalStatus: 'approved',
      reviewable: false,
      clientApprovedBy: "Siobhán O'Brien",
      clientApprovedAt: '2026-12-07T12:00:00.000Z',
    })]);
    render(<PublicCalendar token="token" />);
    selectPost();
    expect(screen.getByText(/Approved by Siobhán O'Brien on/)).toBeTruthy();
  });

  it('renders change-request client names with special characters without HTML escaping', () => {
    calendarData = data([post({
      approvalStatus: 'rejected',
      reviewable: false,
      clientChangesRequestedBy: "Siobhán O'Brien",
      clientChangesRequestedAt: '2026-12-07T12:00:00.000Z',
      clientChangeNote: 'Use a different image',
    })]);
    render(<PublicCalendar token="token" />);
    selectPost();
    expect(screen.getByText(/Siobhán O'Brien requested changes on/)).toBeTruthy();
  });

  it('uses a generic unavailable state for a disabled or expired link', () => {
    calendarData = undefined;
    calendarError = new Error('unavailable');
    render(<PublicCalendar token="token" />);
    expect(screen.getByText('This calendar is unavailable or has expired.')).toBeTruthy();
    expect(screen.queryByText('token')).toBeNull();
  });
});
