import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const { mockT } = vi.hoisted(() => ({ mockT: vi.fn() }));
// Default: return the English fallback (with {{var}} interpolation).
// Mimic i18next's HTML-escape behavior unless the caller opts out.
const defaultT = (_k: string, d: string, vars?: Record<string, unknown>) => {
  if (!vars) return d;
  const escape =
    (vars as any).interpolation?.escapeValue === false
      ? (s: string) => s
      : (s: string) =>
          s
            .replace(/&/g, '&amp;')
            .replace(/'/g, '&#39;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
  return d.replace(/\{\{(\w+)\}\}/g, (_m, k) =>
    escape(String(vars[k] ?? ''))
  );
};
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => mockT,
}));

const mockToasterShow = vi.fn();
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mockToasterShow }),
}));

const mockUseIntegrationList = vi.fn();
vi.mock('@postmill-ai/frontend/components/launches/helpers/use.integration.list', () => ({
  useIntegrationList: () => mockUseIntegrationList(),
}));

vi.mock('@postmill-ai/frontend/components/launches/calendar.context', () => ({}));

const mockCloseCurrent = vi.fn();
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ closeCurrent: mockCloseCurrent }),
}));

const mockCreate = vi.fn();
const mockUpdate = vi.fn();
const mockRemove = vi.fn();
const mockMutate = vi.fn();
const mockUseAlertRules = vi.fn();
vi.mock('../hooks/useAlertRules', () => ({
  useAlertRules: () => mockUseAlertRules(),
}));

import { AlertRulesModal } from './alert-rules.modal';

const INTEGRATIONS = [
  { id: 'i1', name: 'Insta', identifier: 'instagram', providerName: 'Instagram', picture: null as null },
  { id: 'i2', name: 'My X', identifier: 'x', providerName: 'X', picture: null as null },
];

const RULE = {
  id: 'r1',
  integrationId: 'i1',
  metric: 'followers',
  comparator: 'gte' as const,
  threshold: 1000,
  direction: 'up' as const,
  enabled: true,
  lastFiredAt: null as null,
};

function stub(over: any = {}) {
  mockUseAlertRules.mockReturnValue({
    data: [],
    isLoading: false,
    error: undefined,
    mutate: mockMutate,
    create: mockCreate,
    update: mockUpdate,
    remove: mockRemove,
    ...over,
  });
}

// Selects render in sentence order: metric, channel, condition.
const selects = (c: HTMLElement) =>
  Array.from(c.querySelectorAll('select')) as HTMLSelectElement[];

describe('AlertRulesModal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockT.mockImplementation(defaultT);
    mockUseIntegrationList.mockReturnValue({ data: INTEGRATIONS });
  });

  it('renders the loading skeleton', () => {
    stub({ isLoading: true });
    const { container } = render(<AlertRulesModal />);
    expect(container.querySelector('.animate-pulse')).toBeTruthy();
  });

  it('renders the error state and retries via mutate', () => {
    stub({ error: new Error('boom') });
    render(<AlertRulesModal />);
    expect(screen.getByText(/Failed to load alert rules/i)).toBeTruthy();
    fireEvent.click(screen.getByText(/Try again/i));
    expect(mockMutate).toHaveBeenCalled();
  });

  it('renders the empty state when there are no rules', () => {
    stub({ data: [] });
    render(<AlertRulesModal />);
    expect(screen.getByText(/No alert rules yet/i)).toBeTruthy();
    // form still shows the "New rule" header
    expect(screen.getByText('New rule')).toBeTruthy();
  });

  it('uses one sentence without legacy condition or direction labels', () => {
    stub({ data: [] });
    const { container } = render(<AlertRulesModal />);
    expect(selects(container)).toHaveLength(3);
    expect(screen.getByText('Tell me when')).toBeTruthy();
    expect(screen.queryByText('Condition')).toBeNull();
    expect(screen.queryByText('Direction')).toBeNull();
    expect(screen.queryByText(/comparator/i)).toBeNull();
  });

  it('states delivery frequency and links to notification settings', () => {
    stub({ data: [] });
    render(<AlertRulesModal />);
    expect(screen.getByText(/Checked once a day/)).toBeTruthy();
    expect(screen.getByText(/in-app notification and an email digest/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'notification settings' }).getAttribute('href')).toBe(
      '/user/me/notifications'
    );
  });

  it('closes the modal when the notification settings link is clicked', () => {
    stub({ data: [] });
    render(<AlertRulesModal />);
    fireEvent.click(screen.getByRole('link', { name: 'notification settings' }));
    expect(mockCloseCurrent).toHaveBeenCalled();
  });

  it('does not HTML-escape channel names in the saved-rule sentence', () => {
    mockUseIntegrationList.mockReturnValue({
      data: [{ id: 'i3', name: "Rick's Café & Bar", identifier: 'instagram', providerName: 'Instagram', picture: null }],
    });
    stub({
      data: [{ ...RULE, integrationId: 'i3' }],
    });
    render(<AlertRulesModal />);
    expect(screen.getByText(/on Instagram · Rick's Café & Bar is at or above/)).toBeTruthy();
    expect(
      screen.queryByText(/Rick&#39;s Café &amp; Bar/)
    ).toBeNull();
  });

  it.each([
    ['gte', 'gte', 'up'],
    ['lte', 'lte', 'up'],
    ['change_up', 'change_pct', 'up'],
    ['change_down', 'change_pct', 'down'],
  ])('maps %s to the existing rule payload', async (condition, comparator, direction) => {
    stub({ data: [] });
    mockCreate.mockResolvedValue(undefined);
    const { container } = render(<AlertRulesModal />);
    fireEvent.change(selects(container)[2], { target: { value: condition } });
    fireEvent.click(screen.getByText('Add'));
    await waitFor(() =>
      expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ comparator, direction }))
    );
  });

  it('offers only channel-level metrics in the alert-rule selector', () => {
    stub({ data: [] });
    const { container } = render(<AlertRulesModal />);
    const options = Array.from(selects(container)[0].options).map((o) => o.value);
    expect(options).toContain('followers');
    expect(options).toContain('likes');
    for (const metric of [
      'unique_impressions',
      'reactions',
      'outbound_clicks',
      'favorites',
      'score',
      'upvote_ratio',
    ]) {
      expect(options).not.toContain(metric);
    }
  });

  it('renders a saved threshold rule as a sentence without a separate direction', () => {
    stub({ data: [RULE] });
    render(<AlertRulesModal />);
    expect(
      screen.getByText('Tell me when Followers on Instagram · Insta is at or above 1,000')
    ).toBeTruthy();
    expect(screen.queryByText(/increase/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Enabled' })).toBeTruthy();
  });

  it('renders a saved "at or below" threshold rule as a sentence', () => {
    stub({ data: [{ ...RULE, comparator: 'lte' }] });
    render(<AlertRulesModal />);
    expect(
      screen.getByText('Tell me when Followers on Instagram · Insta is at or below 1,000')
    ).toBeTruthy();
  });

  it('renders a saved "goes up by" percentage rule as a sentence', () => {
    stub({
      data: [{ ...RULE, comparator: 'change_pct', direction: 'up', threshold: 20 }],
    });
    render(<AlertRulesModal />);
    expect(
      screen.getByText('Tell me when Followers on Instagram · Insta goes up by 20%')
    ).toBeTruthy();
  });

  it('uses the translated full-sentence template in the rules list', () => {
    mockT.mockImplementation((k: string, d: string, vars?: Record<string, unknown>) =>
      k === 'alert_rule_sentence_gte'
        ? `XLATED ${vars?.metric} ${vars?.channel} ${vars?.threshold}`
        : defaultT(k, d, vars)
    );
    stub({ data: [RULE] });
    render(<AlertRulesModal />);
    expect(screen.getByText('XLATED Followers Instagram · Insta 1,000')).toBeTruthy();
    expect(screen.queryByText(/Tell me when Followers/)).toBeNull();
  });

  it('labels a null-integration rule as "Any channel" and % for change_pct', () => {
    stub({
      data: [
        {
          ...RULE,
          id: 'r2',
          integrationId: null,
          comparator: 'change_pct',
          direction: 'down',
          enabled: false,
        },
      ],
    });
    render(<AlertRulesModal />);
    expect(
      screen.getByText('Tell me when Followers on Any channel goes down by 1,000%')
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Disabled' })).toBeTruthy();
  });

  it('toggles a rule enabled state via update', async () => {
    stub({ data: [RULE] });
    mockUpdate.mockResolvedValue(undefined);
    render(<AlertRulesModal />);
    fireEvent.click(screen.getByRole('button', { name: 'Enabled' }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledWith('r1', { enabled: false }));
  });

  it('toasts a warning when toggle fails', async () => {
    stub({ data: [RULE] });
    mockUpdate.mockRejectedValue(new Error('x'));
    render(<AlertRulesModal />);
    fireEvent.click(screen.getByRole('button', { name: 'Enabled' }));
    await waitFor(() =>
      expect(mockToasterShow).toHaveBeenCalledWith('Failed to save alert rule', 'warning')
    );
  });

  it('deletes a rule and toasts success', async () => {
    stub({ data: [RULE] });
    mockRemove.mockResolvedValue(undefined);
    render(<AlertRulesModal />);
    fireEvent.click(screen.getByText('Delete'));
    await waitFor(() => expect(mockRemove).toHaveBeenCalledWith('r1'));
    expect(mockToasterShow).toHaveBeenCalledWith('Alert rule deleted', 'success');
  });

  it('toasts a warning when delete fails', async () => {
    stub({ data: [RULE] });
    mockRemove.mockRejectedValue(new Error('x'));
    render(<AlertRulesModal />);
    fireEvent.click(screen.getByText('Delete'));
    await waitFor(() =>
      expect(mockToasterShow).toHaveBeenCalledWith('Failed to delete alert rule', 'warning')
    );
  });

  it('enters edit mode, populating the form and switching the header/buttons', () => {
    stub({ data: [RULE] });
    const { container } = render(<AlertRulesModal />);
    fireEvent.click(screen.getByText('Edit'));
    expect(screen.getByText('Edit rule')).toBeTruthy();
    expect(screen.getByText('Save')).toBeTruthy();
    expect(screen.getByText('Cancel')).toBeTruthy();
    // form seeded from the rule
    expect(selects(container)[0].value).toBe('followers');
    expect(selects(container)[1].value).toBe('i1');
    expect(selects(container)[2].value).toBe('gte');
    const threshold = container.querySelector('input[type="number"]') as HTMLInputElement;
    expect(threshold.value).toBe('1000');
  });

  it('cancels edit mode back to the "New rule" form', () => {
    stub({ data: [RULE] });
    render(<AlertRulesModal />);
    fireEvent.click(screen.getByText('Edit'));
    fireEvent.click(screen.getByText('Cancel'));
    expect(screen.getByText('New rule')).toBeTruthy();
    expect(screen.queryByText('Cancel')).toBeFalsy();
  });

  it('updates an existing rule on submit in edit mode', async () => {
    stub({ data: [RULE] });
    mockUpdate.mockResolvedValue(undefined);
    render(<AlertRulesModal />);
    fireEvent.click(screen.getByText('Edit'));
    fireEvent.click(screen.getByText('Save'));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalled());
    expect(mockUpdate.mock.calls[0][0]).toBe('r1');
    expect(mockToasterShow).toHaveBeenCalledWith('Alert rule saved', 'success');
    // resets back to New rule after save
    expect(screen.getByText('New rule')).toBeTruthy();
  });

  it('preserves a threshold rule direction when changing its comparator', async () => {
    stub({ data: [{ ...RULE, direction: 'down' as const }] });
    mockUpdate.mockResolvedValue(undefined);
    const { container } = render(<AlertRulesModal />);
    fireEvent.click(screen.getByText('Edit'));
    fireEvent.change(selects(container)[2], { target: { value: 'lte' } });
    fireEvent.click(screen.getByText('Save'));
    await waitFor(() =>
      expect(mockUpdate).toHaveBeenCalledWith(
        'r1',
        expect.objectContaining({ comparator: 'lte', direction: 'down' })
      )
    );
  });

  it('shows the percent suffix only for percentage-change rules', () => {
    stub({ data: [] });
    const { container } = render(<AlertRulesModal />);
    expect(screen.queryByText('%')).toBeNull();
    fireEvent.change(selects(container)[2], { target: { value: 'change_up' } });
    expect(screen.getByText('%')).toBeTruthy();
  });

  it('resets an in-progress edit when its rule is deleted', async () => {
    stub({ data: [RULE] });
    mockRemove.mockResolvedValue(undefined);
    render(<AlertRulesModal />);
    fireEvent.click(screen.getByText('Edit'));
    expect(screen.getByText('Edit rule')).toBeTruthy();
    fireEvent.click(screen.getByText('Delete'));
    await waitFor(() => expect(screen.getByText('New rule')).toBeTruthy());
  });

  it('edits every form field and creates a new rule from them', async () => {
    stub({ data: [] });
    mockCreate.mockResolvedValue(undefined);
    const { container } = render(<AlertRulesModal />);

    fireEvent.change(selects(container)[0], { target: { value: 'likes' } }); // metric
    fireEvent.change(selects(container)[1], { target: { value: 'i2' } }); // channel
    fireEvent.change(selects(container)[2], { target: { value: 'change_down' } }); // condition
    fireEvent.change(container.querySelector('input[type="number"]')!, {
      target: { value: '55' },
    }); // threshold
    fireEvent.click(container.querySelector('input[type="checkbox"]')!); // enabled -> false

    fireEvent.click(screen.getByText('Add'));
    await waitFor(() => expect(mockCreate).toHaveBeenCalled());
    expect(mockCreate).toHaveBeenCalledWith({
      integrationId: 'i2',
      metric: 'likes',
      comparator: 'change_pct',
      threshold: 55,
      direction: 'down',
      enabled: false,
    });
    expect(mockToasterShow).toHaveBeenCalledWith('Alert rule created', 'success');
  });

  it('resets the channel back to null when "Any channel" is chosen', async () => {
    stub({ data: [] });
    mockCreate.mockResolvedValue(undefined);
    const { container } = render(<AlertRulesModal />);
    fireEvent.change(selects(container)[1], { target: { value: 'i1' } });
    fireEvent.change(selects(container)[1], { target: { value: '' } });
    fireEvent.click(screen.getByText('Add'));
    await waitFor(() => expect(mockCreate).toHaveBeenCalled());
    expect(mockCreate.mock.calls[0][0].integrationId).toBeNull();
  });

  it('toasts a warning when create fails', async () => {
    stub({ data: [] });
    mockCreate.mockRejectedValue(new Error('nope'));
    render(<AlertRulesModal />);
    fireEvent.click(screen.getByText('Add'));
    await waitFor(() =>
      expect(mockToasterShow).toHaveBeenCalledWith('Failed to save alert rule', 'warning')
    );
  });

  it('flags a legacy post-only rule and blocks saving until its metric is replaced', async () => {
    stub({ data: [{ ...RULE, metric: 'upvote_ratio' }] });
    mockUpdate.mockResolvedValue(undefined);
    const { container } = render(<AlertRulesModal />);

    expect(screen.getByText(/Post-only metric — this rule never fires/)).toBeTruthy();
    fireEvent.click(screen.getByText('Edit'));
    expect(screen.getByText(/only recorded for individual posts/)).toBeTruthy();

    const save = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(selects(container)[0].value).toBe('upvote_ratio');

    fireEvent.change(selects(container)[0], { target: { value: 'likes' } });
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await waitFor(() => expect(mockUpdate).toHaveBeenCalled());
    expect(mockUpdate.mock.calls[0][0]).toBe('r1');
    expect(mockUpdate.mock.calls[0][1].metric).toBe('likes');
  });

  it('blocks re-enabling a legacy post-only rule and opens the correction form', () => {
    stub({ data: [{ ...RULE, metric: 'upvote_ratio', enabled: false }] });
    render(<AlertRulesModal />);

    fireEvent.click(screen.getByRole('button', { name: 'Disabled' }));
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(screen.getByText('Edit rule')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('Choose a channel-level metric');
    expect(mockToasterShow).toHaveBeenCalledWith(
      'Choose a channel-level metric. Post-only metrics are never evaluated by alert rules.',
      'warning'
    );
  });

  it('disables a legacy post-only rule from the edit notice', async () => {
    stub({ data: [{ ...RULE, metric: 'upvote_ratio' }] });
    mockUpdate.mockResolvedValue(undefined);
    render(<AlertRulesModal />);

    fireEvent.click(screen.getByText('Edit'));
    fireEvent.click(screen.getByText('Disable rule'));
    await waitFor(() =>
      expect(mockUpdate).toHaveBeenCalledWith('r1', { enabled: false })
    );
    expect(mockToasterShow).toHaveBeenCalledWith('Alert rule disabled', 'success');
    expect(screen.getByText('New rule')).toBeTruthy();
  });

  it('surfaces the server validation message when a save is rejected', async () => {
    stub({ data: [] });
    mockCreate.mockRejectedValue(
      Object.assign(new Error('Failed to create alert rule'), {
        messageKey: 'alert_rule_create_failed',
        detail: 'metric must be a channel-level metric; one of: followers',
      })
    );
    render(<AlertRulesModal />);

    fireEvent.click(screen.getByText('Add'));
    await waitFor(() =>
      expect(mockToasterShow).toHaveBeenCalledWith(
        'metric must be a channel-level metric; one of: followers',
        'warning'
      )
    );
    expect(screen.getByRole('alert').textContent).toContain(
      'metric must be a channel-level metric'
    );
  });
});
