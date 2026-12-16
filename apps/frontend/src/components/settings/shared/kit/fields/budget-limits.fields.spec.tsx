import { render, screen } from '@testing-library/react';
import { BudgetLimitsFields } from './budget-limits.fields';

const labels = {
  enabled: 'Enable budget',
  monthlyCap: 'Monthly cap',
  dailyCap: 'Daily cap',
  threshold: 'Alert threshold',
  thresholdHelp: 'Notify me at this percentage',
  monthlyPlaceholder: 'No monthly cap',
  dailyPlaceholder: 'No daily cap',
};

describe('BudgetLimitsFields', () => {
  it('shows a visible focus indicator on the enable switch', () => {
    render(
      <BudgetLimitsFields
        value={{ enabled: true, monthlyCap: '', dailyCap: '', thresholdPct: '80' }}
        labels={labels}
        onChange={() => undefined}
      />
    );

    const checkbox = screen.getByRole('checkbox', { name: 'Enable budget' });
    const track = checkbox.parentElement?.querySelector('div');

    expect(track?.className).toContain('peer-focus-visible:ring-2');
    expect(track?.className).toContain('peer-focus-visible:ring-btnPrimary');
    expect(track?.className).not.toContain('peer-focus:outline-hidden');
  });
});
