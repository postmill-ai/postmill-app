import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (_k: string, d: string, vars?: Record<string, unknown>) =>
      vars ? d.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(vars[k])) : d,
}));

// LineChart is chart.js-backed; stub so the growth overlay branch renders and
// record its props so tests can assert the plotted series.
const lineChartProps = vi.hoisted(() => ({ current: undefined as any }));
vi.mock('../charts/line.chart', () => ({
  LineChart: (props: any) => {
    lineChartProps.current = props;
    return (
      <div
        data-testid="line-chart"
        data-series-label={props.seriesLabel}
        data-comparison-label={props.comparisonLabel}
      />
    );
  },
}));

const mockFetch = vi.fn();
let permissionAllowed = true;
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({ isResolved: true, hasPermission: () => permissionAllowed }),
}));

const mockToasterShow = vi.fn();
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mockToasterShow }),
}));

const mockUseSWR = vi.fn();
const mockMutate = vi.fn();
vi.mock('swr', () => ({
  default: (...args: any[]) => mockUseSWR(...args),
  mutate: (...args: any[]) => mockMutate(...args),
}));

const mockUseWatchlistSeries = vi.fn();
vi.mock('../hooks/useWatchlistSeries', () => ({
  useWatchlistSeries: (...args: any[]) => mockUseWatchlistSeries(...args),
}));

import { WatchlistTab } from './watchlist.tab';

const account = (over: any = {}) => ({
  id: 'acc-1',
  provider: 'x',
  handle: '@rival',
  displayName: 'Rival Co',
  enabled: true,
  lastError: null,
  createdAt: '2026-06-01T00:00:00.000Z',
  metrics: [],
  ...over,
});

function stubAccounts(over: any = {}) {
  mockUseSWR.mockReturnValue({ data: undefined, error: undefined, ...over });
}

function stubSeries(over: any = {}) {
  mockUseWatchlistSeries.mockReturnValue({
    data: undefined,
    isLoading: false,
    error: undefined,
    mutate: vi.fn(),
    ...over,
  });
}

const RANGE = { from: '2026-06-01', to: '2026-06-30' };
const renderTab = () => render(<WatchlistTab {...RANGE} />);

describe('WatchlistTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    permissionAllowed = true;
    lineChartProps.current = undefined;
    mockFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });
    stubSeries();
  });

  it('renders the loading skeleton while accounts are undefined', () => {
    stubAccounts();
    const { container } = renderTab();
    expect(container.querySelector('.animate-pulse')).toBeTruthy();
  });

  it('renders the error state on load failure', () => {
    stubAccounts({ error: new Error('boom') });
    renderTab();
    expect(screen.getByText(/Failed to load watchlist/i)).toBeTruthy();
  });

  it('renders the empty message when there are no accounts', () => {
    stubAccounts({ data: [] });
    renderTab();
    expect(screen.getByText(/No watched accounts yet/i)).toBeTruthy();
  });

  it('rejects a non-OK error object instead of resolving it as account data', async () => {
    stubAccounts();
    mockFetch.mockResolvedValue({
      ok: false,
      json: () => Promise.resolve({ message: 'Internal server error' }),
    });
    renderTab();

    const load = mockUseSWR.mock.calls[0][1];
    await expect(load('/public/v1/analytics/watchlist')).rejects.toMatchObject({
      messageKey: 'watchlist_error',
      message: 'Failed to load watchlist',
    });
  });

  it('does not treat a malformed non-array payload as an account list', () => {
    stubAccounts({ data: { message: 'Internal server error' } });
    renderTab();

    expect(screen.getByText(/No watched accounts yet/i)).toBeTruthy();
  });

  it('hides add, toggle and remove controls from a read-only viewer', () => {
    permissionAllowed = false;
    stubAccounts({ data: [account()] });
    render(<WatchlistTab {...RANGE} />);

    expect(screen.queryByRole('button', { name: 'Add' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Enabled' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Growth' })).toBeTruthy();
  });

  it('focuses the handle input from the empty action and hides it from viewers', () => {
    stubAccounts({ data: [] });
    const { rerender } = render(<WatchlistTab {...RANGE} />);
    fireEvent.click(screen.getByRole('button', { name: 'Add your first account' }));
    expect(document.activeElement).toBe(screen.getByPlaceholderText('@username'));

    permissionAllowed = false;
    rerender(<WatchlistTab {...RANGE} />);
    expect(screen.queryByRole('button', { name: 'Add your first account' })).toBeNull();
  });

  it('offers one option per platform the public-profile probe supports', () => {
    stubAccounts({ data: [] });
    renderTab();
    expect(
      screen.getAllByRole('option').map((option) => option.textContent),
    ).toEqual(['X', 'Instagram', 'TikTok', 'YouTube']);
  });

  it('disables Add until a handle is entered, then keeps enabled after typing', () => {
    stubAccounts({ data: [] });
    renderTab();
    const add = screen.getByRole('button', { name: 'Add' }) as HTMLButtonElement;
    expect(add.disabled).toBe(true);
    fireEvent.change(screen.getByPlaceholderText('@username'), {
      target: { value: '@newone' },
    });
    expect(add.disabled).toBe(false);
  });

  it('posts a new account (with provider + trimmed display name) and revalidates', async () => {
    stubAccounts({ data: [] });
    renderTab();

    fireEvent.change(screen.getByDisplayValue('X'), {
      target: { value: 'tiktok' },
    });
    fireEvent.change(screen.getByPlaceholderText('@username'), {
      target: { value: '  @rival  ' },
    });
    // display name is the third text input (the one without a placeholder)
    const inputs = document.querySelectorAll('input[type="text"]');
    fireEvent.change(inputs[1], { target: { value: '  Rival  ' } });

    fireEvent.click(screen.getByRole('button', { name: 'Add' }));

    await waitFor(() => expect(mockFetch).toHaveBeenCalled());
    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toBe('/public/v1/analytics/watchlist');
    expect(opts.method).toBe('POST');
    const body = JSON.parse(opts.body);
    expect(body).toEqual({
      provider: 'tiktok',
      handle: '@rival',
      displayName: 'Rival',
    });
    await waitFor(() =>
      expect(mockMutate).toHaveBeenCalledWith('/public/v1/analytics/watchlist')
    );
  });

  it('keeps the form state and warns instead of clearing on a failed add (F5)', async () => {
    stubAccounts({ data: [] });
    mockFetch.mockResolvedValue({ ok: false, json: () => Promise.resolve({}) });
    renderTab();

    const handleInput = screen.getByPlaceholderText('@username') as HTMLInputElement;
    fireEvent.change(handleInput, { target: { value: '@rival' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));

    await waitFor(() =>
      expect(mockToasterShow).toHaveBeenCalledWith('Failed to add account', 'warning')
    );
    // Form is NOT cleared, so the user can retry.
    expect(handleInput.value).toBe('@rival');
    expect(mockMutate).not.toHaveBeenCalled();
  });

  it('warns and skips revalidation when a toggle fails (F5)', async () => {
    stubAccounts({ data: [account({ enabled: true })] });
    mockFetch.mockResolvedValue({ ok: false, json: () => Promise.resolve({}) });
    renderTab();
    fireEvent.click(screen.getByRole('button', { name: 'Enabled' }));
    await waitFor(() =>
      expect(mockToasterShow).toHaveBeenCalledWith('Failed to update account', 'warning')
    );
    expect(mockMutate).not.toHaveBeenCalled();
  });

  it('warns and skips revalidation when a remove fails (F5)', async () => {
    stubAccounts({ data: [account()] });
    mockFetch.mockResolvedValue({ ok: false, json: () => Promise.resolve({}) });
    renderTab();
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() =>
      expect(mockToasterShow).toHaveBeenCalledWith('Failed to remove account', 'warning')
    );
    expect(mockMutate).not.toHaveBeenCalled();
  });

  it('omits displayName when the field is blank', async () => {
    stubAccounts({ data: [] });
    renderTab();
    fireEvent.change(screen.getByPlaceholderText('@username'), {
      target: { value: '@rival' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(mockFetch).toHaveBeenCalled());
    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.displayName).toBeUndefined();
  });

  it('renders account rows with display name, error badge and latest metric', () => {
    stubAccounts({
      data: [
        account({
          lastError: 'rate limited',
          metrics: [
            { id: 'm1', metric: 'followers', value: 999, capturedAt: 'x' },
          ],
        }),
      ],
    });
    renderTab();
    expect(screen.getByText('Rival Co')).toBeTruthy();
    expect(screen.getByText('Error')).toBeTruthy();
    expect(screen.getByText(/followers: 999/)).toBeTruthy();
  });

  it('falls back to the handle when there is no display name', () => {
    stubAccounts({ data: [account({ displayName: null })] });
    renderTab();
    expect(screen.getByText('@rival')).toBeTruthy();
  });

  it('toggles enabled state via PUT and revalidates', async () => {
    stubAccounts({ data: [account({ enabled: true })] });
    renderTab();
    fireEvent.click(screen.getByRole('button', { name: 'Enabled' }));
    await waitFor(() => expect(mockFetch).toHaveBeenCalled());
    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toBe('/public/v1/analytics/watchlist/acc-1');
    expect(opts.method).toBe('PUT');
    expect(JSON.parse(opts.body)).toEqual({ enabled: false });
    await waitFor(() =>
      expect(mockMutate).toHaveBeenCalledWith('/public/v1/analytics/watchlist')
    );
  });

  it('shows a Disabled label for a disabled account', () => {
    stubAccounts({ data: [account({ enabled: false })] });
    renderTab();
    expect(screen.getByRole('button', { name: 'Disabled' })).toBeTruthy();
  });

  it('removes an account via DELETE and revalidates', async () => {
    stubAccounts({ data: [account()] });
    renderTab();
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(mockFetch).toHaveBeenCalled());
    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toBe('/public/v1/analytics/watchlist/acc-1');
    expect(opts.method).toBe('DELETE');
    await waitFor(() =>
      expect(mockMutate).toHaveBeenCalledWith('/public/v1/analytics/watchlist')
    );
  });

  it('renders nonempty watched.series from the controller response and requests the own series for the active range', () => {
    stubAccounts({ data: [account()] });
    stubSeries({
      data: {
        own: [{ date: '2026-06-01', value: 1 }],
        watched: {
          id: 'acc-1',
          provider: 'x',
          handle: '@rival',
          displayName: 'Rival Co',
          metric: 'followers',
          series: [{ date: '2026-06-01', value: 2 }],
        },
      },
    });
    renderTab();
    const growth = screen.getByRole('button', { name: 'Growth' });
    expect(growth.getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(growth);
    expect(growth.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('line-chart')).toBeTruthy();
    expect(screen.getByText(/Followers — you vs Rival Co/)).toBeTruthy();
    expect(mockUseWatchlistSeries).toHaveBeenLastCalledWith(
      'acc-1',
      'followers',
      '2026-06-01',
      '2026-06-30',
    );

    fireEvent.click(growth);
    expect(growth.getAttribute('aria-pressed')).toBe('false');
    expect(screen.queryByTestId('line-chart')).toBeNull();
  });

  it('passes account labels to the growth chart tooltip datasets', () => {
    stubAccounts({ data: [account()] });
    stubSeries({
      data: {
        own: [{ date: '2026-06-01', value: 1 }],
        watched: {
          id: 'acc-1',
          provider: 'x',
          handle: '@rival',
          displayName: 'Rival Co',
          metric: 'followers',
          series: [{ date: '2026-06-01', value: 2 }],
        },
      },
    });
    renderTab();
    fireEvent.click(screen.getByRole('button', { name: 'Growth' }));

    const chart = screen.getByTestId('line-chart');
    expect(chart.getAttribute('data-series-label')).toBe('You');
    expect(chart.getAttribute('data-comparison-label')).toBe('Rival Co');
  });

  it('plots only the watched points inside the active date range', () => {
    stubAccounts({ data: [account()] });
    stubSeries({
      data: {
        own: [],
        watched: {
          id: 'acc-1',
          provider: 'x',
          handle: '@rival',
          displayName: 'Rival Co',
          metric: 'followers',
          series: [
            { date: '2026-05-31', value: 10 },
            { date: '2026-06-01', value: 20 },
            { date: '2026-06-30', value: 30 },
            { date: '2026-07-01', value: 40 },
          ],
        },
      },
    });
    renderTab();

    fireEvent.click(screen.getByRole('button', { name: 'Growth' }));

    // The API returns the watched account's full history; only June belongs on
    // the comparison line so it covers the same days as own.
    expect(lineChartProps.current.comparisonSeries).toEqual([
      { date: '2026-06-01', value: 20 },
      { date: '2026-06-30', value: 30 },
    ]);
  });

  it('shows the growth loading skeleton while the series loads', () => {
    stubAccounts({ data: [account()] });
    stubSeries({ isLoading: true });
    const { container } = renderTab();
    fireEvent.click(screen.getByRole('button', { name: 'Growth' }));
    expect(container.querySelector('.animate-pulse')).toBeTruthy();
    expect(screen.queryByTestId('line-chart')).toBeNull();
  });

  it('shows the growth empty state when there is no series data', () => {
    stubAccounts({ data: [account()] });
    stubSeries({
      data: {
        own: [],
        watched: {
          id: 'acc-1',
          provider: 'x',
          handle: '@rival',
          displayName: 'Rival Co',
          metric: 'followers',
          series: [],
        },
      },
    });
    renderTab();
    fireEvent.click(screen.getByRole('button', { name: 'Growth' }));
    expect(screen.getByText(/No growth data yet/i)).toBeTruthy();
    expect(screen.queryByTestId('line-chart')).toBeNull();
  });

  it('shows a retryable growth error instead of the empty state', () => {
    const retry = vi.fn();
    stubAccounts({ data: [account()] });
    stubSeries({ error: new Error('boom'), mutate: retry });
    renderTab();
    fireEvent.click(screen.getByRole('button', { name: 'Growth' }));

    expect(screen.getByText('Failed to load watchlist series')).toBeTruthy();
    expect(screen.queryByText(/No growth data yet/i)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(retry).toHaveBeenCalledTimes(1);
  });
});
