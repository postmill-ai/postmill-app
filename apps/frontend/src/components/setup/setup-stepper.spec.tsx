import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import React from 'react';

const mockT = vi.fn((_key: string, fallback?: string, opts?: Record<string, any>) => {
  if (!fallback) return _key;
  return fallback
    .replace('{{current}}', String(opts?.current ?? ''))
    .replace('{{total}}', String(opts?.total ?? ''));
});

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => mockT,
}));

import { SetupStepper, SetupStep } from './setup-stepper';

const steps: SetupStep[] = [
  { id: 'channels', label: 'Connect your accounts' },
  { id: 'brand', label: 'Your brand' },
  { id: 'llm', label: 'Turn on AI', required: true },
  { id: 'extras', label: 'Extras (optional)' },
];

describe('SetupStepper', () => {
  it('renders all step labels', () => {
    render(
      <SetupStepper
        steps={steps}
        currentStep={0}
        completedSteps={new Set()}
        skippedSteps={new Set()}
        onStepClick={vi.fn()}
      />
    );
    expect(screen.getAllByText('Connect your accounts').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('Your brand').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('Turn on AI').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('Extras (optional)').length).toBeGreaterThanOrEqual(1);
  });

  it('marks the active step with the accent style', () => {
    const { container } = render(
      <SetupStepper
        steps={steps}
        currentStep={1}
        completedSteps={new Set([0])}
        skippedSteps={new Set()}
        onStepClick={vi.fn()}
      />
    );
    const active = container.querySelector('[class*="bg-btnPrimary/15"]');
    expect(active).not.toBeNull();
  });

  it('shows step progress and a textual Required badge', () => {
    render(
      <SetupStepper
        steps={steps}
        currentStep={2}
        completedSteps={new Set([0, 1])}
        skippedSteps={new Set()}
        onStepClick={vi.fn()}
      />
    );

    expect(screen.getAllByText('Step 3 of 4')).toHaveLength(2);
    expect(screen.getAllByText('Required').length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText('●')).toBeNull();
  });

  it('renders skipped state when a step is also marked completed', () => {
    render(
      <SetupStepper
        steps={steps}
        currentStep={1}
        completedSteps={new Set([0])}
        skippedSteps={new Set([0])}
        onStepClick={vi.fn()}
      />
    );

    const skipped = screen.getAllByRole('button')[0];
    expect(skipped.className).toContain('text-newTableText');
    expect(skipped.querySelector('svg')).toBeNull();
  });

  it('keeps the active step active when it is also marked skipped and completed', () => {
    render(
      <SetupStepper
        steps={steps}
        currentStep={1}
        completedSteps={new Set([0, 1])}
        skippedSteps={new Set([0, 1])}
        onStepClick={vi.fn()}
      />
    );

    const active = screen.getAllByRole('button')[1];
    expect(active.className).toContain('bg-btnPrimary/15');
    expect(active.className).not.toContain('text-newTableText');
    expect((active as HTMLButtonElement).disabled).toBe(false);
  });

  it('calls onStepClick only for completed/visited steps', () => {
    const onClick = vi.fn();
    render(
      <SetupStepper
        steps={steps}
        currentStep={1}
        completedSteps={new Set([0])}
        skippedSteps={new Set()}
        onStepClick={onClick}
      />
    );
    const buttons = screen.getAllByRole('button');
    fireEvent.click(buttons[0]); // completed
    expect(onClick).toHaveBeenCalledWith(0);
    fireEvent.click(buttons[2]); // upcoming
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});
