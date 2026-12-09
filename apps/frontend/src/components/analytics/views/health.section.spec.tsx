import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (_k: string, d: string, vars?: Record<string, unknown>) =>
      vars ? d.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(vars[k])) : d,
}));

vi.mock('@postmill-ai/frontend/components/shared/channel-identity', () => ({
  ChannelIdentity: ({ accountName }: { accountName: string }) => (
    <div data-testid="channel-identity">{accountName}</div>
  ),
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

describe('HealthSection', () => {
  beforeEach(() => vi.clearAllMocks());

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
    expect(onContentStatus).toHaveBeenCalledWith('empty');
  });

  it('renders supported, stale, unsupported and no-snapshot rows', () => {
    stub({
      data: [
        {
          integrationId: 'a',
          name: 'Insta',
          identifier: 'instagram',
          providerName: 'Instagram',
          picture: null,
          supportsAnalytics: true,
          lastSnapshotDate: '2026-07-01',
          coverage: 0.86,
          stale: true,
        },
        {
          integrationId: 'b',
          name: 'My Discord',
          identifier: 'discord',
          providerName: 'Discord',
          picture: null,
          supportsAnalytics: false,
          lastSnapshotDate: null,
          coverage: 0,
          stale: false,
        },
        {
          integrationId: 'c',
          name: 'Fresh X',
          identifier: 'x',
          providerName: 'X',
          picture: null,
          supportsAnalytics: true,
          lastSnapshotDate: null,
          coverage: 0,
          stale: false,
        },
      ],
    });
    const onContentStatus = vi.fn();
    render(<HealthSection onContentStatus={onContentStatus} />);

    // supported + stale row: stale badge, last-snapshot line, coverage %
    expect(onContentStatus).toHaveBeenCalledWith('content');
    expect(screen.getByText('Stale')).toBeTruthy();
    expect(screen.getByText(/Last snapshot 2026-07-01/i)).toBeTruthy();
    expect(screen.getByText('86%')).toBeTruthy();

    // unsupported row: labeled, never zeros
    expect(
      screen.getByText(/Analytics not supported by Discord/i)
    ).toBeTruthy();

    // supported but no snapshot yet
    expect(screen.getByText(/No snapshot collected yet/i)).toBeTruthy();
  });
});
