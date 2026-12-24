import React from 'react';
import dayjs from 'dayjs';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (_k: string, d: string, vars?: Record<string, unknown>) =>
      vars ? d.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(vars[k])) : d,
}));

vi.mock('@postmill-ai/frontend/components/shared/channel-identity', () => ({
  ChannelIdentity: ({ providerName, accountName }: { providerName: string; accountName: string }) => (
    <div data-testid="channel-identity">{providerName} / {accountName}</div>
  ),
}));

vi.mock('../kit/refresh-button', () => ({
  RefreshButton: ({ label }: { label: string }) => <button>{label}</button>,
}));

const mockReconnect = vi.hoisted(() => vi.fn());
vi.mock('../kit/reconnect-button', () => ({
  ReconnectButton: (props: { integrationId: string }) => {
    mockReconnect(props);
    return <button>Reconnect {props.integrationId}</button>;
  },
}));

const mockPermissions = { isResolved: true, canUpdate: true };
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({
    isResolved: mockPermissions.isResolved,
    hasPermission: () => mockPermissions.canUpdate,
  }),
}));

const mockIntegrations = { data: [] as never[], isLoading: false };
vi.mock('@postmill-ai/frontend/components/launches/helpers/use.integration.list', () => ({
  useIntegrationList: () => mockIntegrations,
}));

const mockUseHealth = vi.fn();
vi.mock('../hooks/useHealth', () => ({
  useHealth: () => mockUseHealth(),
}));

import { HealthSection } from './health.section';

function stub(over: any = {}) {
  mockUseHealth.mockReturnValue({
    data: undefined,
    isLoading: false,
    error: undefined,
    mutate: vi.fn(),
    ...over,
  });
}

function row(overrides: Record<string, unknown> = {}) {
  return {
    integrationId: 'fresh',
    name: 'Postmill AI',
    identifier: 'instagram',
    providerName: 'Instagram',
    picture: null as null,
    supportsAnalytics: true,
    lastSnapshotDate: dayjs().format('YYYY-MM-DD'),
    lastSyncedAt: dayjs().toISOString(),
    coverage: 5 / 7,
    stale: false,
    refreshNeeded: false,
    disabled: false,
    ...overrides,
  };
}

describe('HealthSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPermissions.isResolved = true;
    mockPermissions.canUpdate = true;
    mockIntegrations.data = [];
    mockIntegrations.isLoading = false;
  });

  it('renders the loading skeleton', () => {
    stub({ isLoading: true });
    const { container } = render(<HealthSection />);
    expect(container.querySelector('.animate-pulse')).toBeTruthy();
  });

  it('renders the error state with retry', () => {
    const mutate = vi.fn();
    stub({ error: new Error('boom'), mutate });
    const onContentStatus = vi.fn();
    render(<HealthSection onContentStatus={onContentStatus} />);
    expect(screen.getByText(/Failed to load channel health/i)).toBeTruthy();
    expect(onContentStatus).toHaveBeenCalledWith('error');
    expect(screen.getByText('boom')).toBeTruthy();
    fireEvent.click(screen.getByText(/Try again/i));
    expect(mutate).toHaveBeenCalled();
  });

  it('renders the empty state when no channels', () => {
    stub({ data: [] });
    const onContentStatus = vi.fn();
    render(<HealthSection onContentStatus={onContentStatus} />);
    expect(screen.getByText(/No channels connected/i)).toBeTruthy();
    expect(screen.getByText(/Connect a channel to start collecting analytics\./i)).toBeTruthy();
    expect(onContentStatus).toHaveBeenCalledWith('empty');
  });

  it('renders plain statuses, platform-first identity, and the correct actions', () => {
    stub({
      data: [
        row(),
        row({
          integrationId: 'stale',
          name: 'Sunny Bakery',
          identifier: 'facebook',
          providerName: 'Facebook',
          lastSnapshotDate: dayjs().subtract(3, 'day').format('YYYY-MM-DD'),
          stale: true,
        }),
        row({ integrationId: 'empty', lastSnapshotDate: null, stale: true, coverage: 0 }),
        row({
          integrationId: 'unsupported',
          identifier: 'discord',
          providerName: 'Discord',
          supportsAnalytics: false,
          lastSnapshotDate: null,
          coverage: 0,
        }),
        row({ integrationId: 'paused', disabled: true }),
        row({ integrationId: 'disconnected', refreshNeeded: true, stale: true }),
      ],
    });
    const onContentStatus = vi.fn();
    const { container } = render(<HealthSection onContentStatus={onContentStatus} />);

    expect(onContentStatus).toHaveBeenCalledWith('content');
    expect(screen.getAllByTestId('channel-identity')[0].textContent).toBe('Instagram / Postmill AI');
    expect(within(screen.getByTestId('health-row-fresh')).getByText('Up to date')).toBeTruthy();
    expect(within(screen.getByTestId('health-row-stale')).getByText('Not updated for 3 days')).toBeTruthy();
    expect(within(screen.getByTestId('health-row-empty')).getByText('No data collected yet')).toBeTruthy();
    expect(within(screen.getByTestId('health-row-unsupported')).getByText('Analytics not supported by Discord')).toBeTruthy();
    expect(within(screen.getByTestId('health-row-paused')).getByText('Paused')).toBeTruthy();
    expect(within(screen.getByTestId('health-row-disconnected')).getByText('Disconnected: reconnect to resume')).toBeTruthy();

    expect(within(screen.getByTestId('health-row-disconnected')).getByText('Reconnect disconnected')).toBeTruthy();
    expect(within(screen.getByTestId('health-row-disconnected')).queryByText('Refresh now')).toBeNull();
    expect(within(screen.getByTestId('health-row-stale')).getByText('Refresh now')).toBeTruthy();
    expect(within(screen.getByTestId('health-row-paused')).getByText('Refresh now')).toBeTruthy();
    expect(within(screen.getByTestId('health-row-unsupported')).queryByText('Refresh now')).toBeNull();
    expect(screen.getAllByText('Data for 5 of the last 7 days')).toHaveLength(4);
    expect(container.textContent).not.toMatch(/snapshot|coverage|STALE/);
  });

  it('hides Refresh now without analytics:update but keeps Reconnect', () => {
    mockPermissions.canUpdate = false;
    stub({
      data: [
        row(),
        row({ integrationId: 'disconnected', refreshNeeded: true }),
      ],
    });
    const onContentStatus = vi.fn();
    render(<HealthSection onContentStatus={onContentStatus} />);

    expect(screen.queryByText('Refresh now')).toBeNull();
    expect(screen.getByText('Reconnect disconnected')).toBeTruthy();
  });

  it('passes custom-credential metadata to Reconnect', () => {
    const customFields = [{ key: 'service', label: 'Service', validation: '/.*/', type: 'text' }];
    mockIntegrations.data = [{ id: 'disconnected', customFields }] as any;
    stub({ data: [row({ integrationId: 'disconnected', refreshNeeded: true })] });
    render(<HealthSection />);

    expect(screen.getByText('Reconnect disconnected')).toBeTruthy();
    expect(mockReconnect).toHaveBeenCalledWith(expect.objectContaining({ customFields }));
  });

  it('passes the channel credential config to Reconnect', () => {
    mockIntegrations.data = [{ id: 'disconnected', providerConfigId: 'config-1' }] as any;
    stub({ data: [row({ integrationId: 'disconnected', refreshNeeded: true })] });
    render(<HealthSection />);

    expect(screen.getByText('Reconnect disconnected')).toBeTruthy();
    expect(mockReconnect).toHaveBeenCalledWith(
      expect.objectContaining({ providerConfigId: 'config-1' })
    );
  });
});
