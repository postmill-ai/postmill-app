import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_k: string, d: string, params?: Record<string, unknown>) =>
    d.replace(/\{\{(\w+)\}\}/g, (_match, name: string) =>
      String(params?.[name] ?? '')
    ),
}));

vi.mock('@postmill-ai/frontend/components/shared/channel-identity', () => ({
  ChannelIdentity: ({ accountName }: { accountName?: string }) => (
    <div data-testid="channel-identity">{accountName}</div>
  ),
}));

const mockDismiss = vi.fn();
const mockMutate = vi.fn();
const mockUseAnomalies = vi.fn();
const mockUseAlertRules = vi.fn();
vi.mock('../hooks/useAnomalies', () => ({
  useAnomalies: () => mockUseAnomalies(),
}));
vi.mock('../hooks/useAlertRules', () => ({
  useAlertRules: () => mockUseAlertRules(),
}));

import { AlertsSection, AnomalyOverviewStrip } from './alerts.section';
import type { AnomalyRow } from '../hooks/useAnomalies';
import type { AlertRule } from '../hooks/useAlertRules';

const row = (over: Partial<AnomalyRow> = {}): AnomalyRow => ({
  id: 'a1',
  integrationId: 'int-1',
  metric: 'impressions',
  direction: 'spike',
  value: 12000,
  baseline: 5000,
  deviation: 1.4,
  topPostId: null,
  notifiedAt: null,
  dismissedAt: null,
  createdAt: '2024-01-15T00:00:00.000Z',
  integration: {
    id: 'int-1',
    name: 'Twitter',
    providerIdentifier: 'x',
    providerName: 'X',
    picture: null,
  },
  ...over,
});

function stub(
  over: Partial<ReturnType<typeof mockUseAnomalies>> = {},
  rules: AlertRule[] = []
) {
  mockUseAnomalies.mockReturnValue({
    data: undefined,
    isLoading: false,
    error: undefined,
    dismiss: mockDismiss,
    mutate: mockMutate,
    ...over,
  });
  mockUseAlertRules.mockReturnValue({
    data: rules,
    isLoading: false,
    error: undefined,
    mutate: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(),
  });
}

const rule = (over: Partial<AlertRule> = {}): AlertRule => ({
  id: 'rule-1',
  integrationId: null,
  metric: 'impressions',
  comparator: 'gte',
  threshold: 1000,
  direction: 'up',
  enabled: true,
  lastFiredAt: null,
  ...over,
});

describe('AlertsSection', () => {
  beforeEach(() => vi.clearAllMocks());

  it('renders the empty state when there are no alerts', () => {
    stub({ data: [] });
    const onContentStatus = vi.fn();
    render(<AlertsSection onContentStatus={onContentStatus} />);
    expect(screen.getByText('No alerts')).toBeTruthy();
    expect(onContentStatus).toHaveBeenCalledWith('empty');
  });

  it('renders the error state with a retry', () => {
    stub({ error: new Error('boom') });
    const onContentStatus = vi.fn();
    render(<AlertsSection onContentStatus={onContentStatus} />);
    expect(screen.getByText('Failed to load alerts')).toBeTruthy();
    expect(onContentStatus).toHaveBeenCalledWith('error');
    expect(screen.getByRole('button', { name: /Try again/i })).toBeTruthy();
  });

  it('renders a list of alerts with channel, metric label and direction', () => {
    stub({
      data: [
        row(),
        row({ id: 'a2', direction: 'drop', metric: 'likes', deviation: -0.6 }),
      ],
    });
    const onContentStatus = vi.fn();
    render(<AlertsSection onContentStatus={onContentStatus} />);
    expect(screen.getAllByTestId('channel-identity').length).toBe(2);
    expect(onContentStatus).toHaveBeenCalledWith('content');
    expect(screen.getByText('Impressions')).toBeTruthy();
    expect(screen.getByText('Likes')).toBeTruthy();
    expect(screen.getByText('Spike')).toBeTruthy();
    expect(screen.getByText('Drop')).toBeTruthy();
    // deviation rendered as a signed percentage
    expect(screen.getByText('+140%')).toBeTruthy();
    expect(screen.getByText('-60%')).toBeTruthy();
  });

  it('calls dismiss(id) when the dismiss button is clicked', () => {
    stub({ data: [row()] });
    render(<AlertsSection />);
    fireEvent.click(screen.getByRole('button', { name: /Dismiss alert/i }));
    expect(mockDismiss).toHaveBeenCalledWith('a1');
  });

  it('shows a root-cause post link only when topPostId is present', () => {
    stub({ data: [row({ topPostId: 'post-9' })] });
    render(<AlertsSection />);
    const link = screen.getByText('View top post') as HTMLAnchorElement;
    expect(link.getAttribute('href')).toContain('focusPost=post-9');
  });

  it('deep-links the metric view consistently with the bell notification', () => {
    stub({ data: [row()] });
    render(<AlertsSection />);
    const link = screen.getByText('View metric') as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe(
      '/analytics?tab=insights&section=alerts&integrations=int-1&metric=impressions'
    );
  });

  it('badges rule-fired alerts (7.3) and exposes a Manage rules button', () => {
    stub({ data: [row({ ruleId: 'rule-1' }), row({ id: 'a2' })] });
    render(<AlertsSection />);
    // Exactly one rule-fired row is badged.
    expect(screen.getAllByText('Rule').length).toBe(1);
    expect(screen.getByRole('button', { name: /Manage alert rules/i })).toBeTruthy();
  });

  it('labels a threshold rule baseline as its threshold, not an average', () => {
    stub(
      { data: [row({ ruleId: 'rule-1', baseline: 1000 })] },
      [rule({ id: 'rule-1', comparator: 'gte', threshold: 1000 })]
    );
    render(<AlertsSection />);
    expect(screen.getByText('vs 1.0K threshold')).toBeTruthy();
    expect(screen.queryByText('vs 1.0K avg')).toBeNull();
  });

  it('labels an lte rule baseline as its threshold', () => {
    stub(
      { data: [row({ ruleId: 'rule-1', baseline: 250, direction: 'drop' })] },
      [rule({ id: 'rule-1', comparator: 'lte', threshold: 250, direction: 'down' })]
    );
    render(<AlertsSection />);
    expect(screen.getByText('vs 250 threshold')).toBeTruthy();
  });

  it('labels a change_pct rule baseline as the prior 7-day total', () => {
    stub(
      {
        data: [
          row({ ruleId: 'rule-1', value: 875, baseline: 700, deviation: 0.25 }),
        ],
      },
      [rule({ id: 'rule-1', comparator: 'change_pct', threshold: 20 })]
    );
    render(<AlertsSection />);
    expect(screen.getByText('vs 700 prior 7 days')).toBeTruthy();
    expect(screen.queryByText('vs 700 avg')).toBeNull();
  });

  it('labels the rule evaluation stored on a merged detector row by its source', () => {
    // A rule that fired on the same key as a detector anomaly persists the
    // rule's evaluation (900 vs the 500 threshold), not the detector mean.
    // The card must use the STORED baseline — the rule may have been edited
    // since it fired (here its current threshold is 1.0K).
    stub(
      {
        data: [
          row({ ruleId: 'rule-1', value: 900, baseline: 500, deviation: 0.8 }),
        ],
      },
      [rule({ id: 'rule-1', comparator: 'gte', threshold: 1000 })]
    );
    render(<AlertsSection />);
    expect(screen.getByText('vs 500 threshold')).toBeTruthy();
    expect(screen.queryByText('vs 500 avg')).toBeNull();
  });

  it('keeps the average label for detector alerts', () => {
    stub({ data: [row({ baseline: 5000 })] });
    render(<AlertsSection />);
    expect(screen.getByText('vs 5.0K avg')).toBeTruthy();
  });

  it('falls back to the average label when the fired rule no longer exists', () => {
    stub({ data: [row({ ruleId: 'deleted-rule', baseline: 5000 })] });
    render(<AlertsSection />);
    expect(screen.getByText('vs 5.0K avg')).toBeTruthy();
  });
});

describe('AnomalyOverviewStrip', () => {
  beforeEach(() => vi.clearAllMocks());

  it('renders a strip deep-linking to Insights → Alerts when anomalies exist', () => {
    stub({ data: [row(), row({ id: 'a2' })] });
    const { container } = render(<AnomalyOverviewStrip />);
    const link = container.querySelector('a') as HTMLAnchorElement;
    expect(link).toBeTruthy();
    expect(link.getAttribute('href')).toBe(
      '/analytics?tab=insights&section=alerts'
    );
  });

  it('renders nothing when there are no undismissed anomalies', () => {
    stub({ data: [] });
    const { container } = render(<AnomalyOverviewStrip />);
    expect(container.querySelector('a')).toBeNull();
  });

  it('ignores already-dismissed rows in the count', () => {
    stub({ data: [row({ dismissedAt: '2024-01-16T00:00:00.000Z' })] });
    const { container } = render(<AnomalyOverviewStrip />);
    expect(container.querySelector('a')).toBeNull();
  });
});
