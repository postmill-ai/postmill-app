import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (_k: string, d: string, vars?: Record<string, unknown>) =>
      vars ? d.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(vars[k])) : d,
}));

const instances: { config: any }[] = [];
vi.mock('chart.js/auto', () => ({
  default: class {
    config: any;
    constructor(_el: unknown, config: any) {
      this.config = config;
      instances.push(this);
    }
    destroy() {}
  },
}));

import { BarChart } from './bar.chart';

const lastConfig = () => instances[instances.length - 1].config;

describe('BarChart', () => {
  beforeEach(() => {
    instances.length = 0;
  });

  it('forces integer y-axis ticks for vertical count charts', () => {
    render(<BarChart labels={['A']} values={[0.4]} format="number" />);

    expect(lastConfig().options.scales.y.ticks.precision).toBe(0);
    expect(lastConfig().options.scales.x.ticks.precision).toBeUndefined();
  });

  it('forces integer x-axis ticks for horizontal count charts', () => {
    render(<BarChart labels={['A']} values={[0.4]} format="number" horizontal />);

    expect(lastConfig().options.scales.x.ticks.precision).toBe(0);
    expect(lastConfig().options.scales.y.ticks.precision).toBeUndefined();
  });

  it('does not force integer ticks for percent charts', () => {
    render(<BarChart labels={['A']} values={[0.4]} format="percent" />);

    expect(lastConfig().options.scales.y.ticks.precision).toBeUndefined();
  });

  it('formats numeric ticks with compact units', () => {
    render(<BarChart labels={['A']} values={[1200]} horizontal />);

    expect(lastConfig().options.scales.x.ticks.callback(1200)).toBe('1.2K');
  });

  it('uses integer precision on the vertical numeric count axis', () => {
    render(<BarChart labels={['A']} values={[0.2]} format="count" />);
    const config = lastConfig();
    expect(config.options.scales.y.ticks.precision).toBe(0);
    expect(config.options.scales.x.ticks.precision).toBeUndefined();
  });

  it('uses integer precision on the horizontal numeric axis and preserves labels', () => {
    render(<BarChart labels={['Instagram']} values={[0.2]} format="count" horizontal />);
    const config = lastConfig();
    expect(config.options.indexAxis).toBe('y');
    expect(config.options.scales.x.ticks.precision).toBe(0);
    expect(config.options.scales.y.ticks.precision).toBeUndefined();
    expect(config.options.scales.y.ticks.callback(0)).toBe('Instagram');
  });

  it('leaves rate axes decimal-capable', () => {
    render(<BarChart labels={['A']} values={[0.2]} format="percent" horizontal />);
    expect(lastConfig().options.scales.x.ticks.precision).toBeUndefined();
  });
  it('keeps every channel label and permits rotation in narrow containers', () => {
    render(
      <BarChart
        labels={['Instagram', 'Facebook', 'LinkedIn']}
        values={[10, 20, 30]}
      />
    );

    const config = lastConfig();
    expect(config.data.labels).toEqual(['Instagram', 'Facebook', 'LinkedIn']);
    expect(config.options.scales.x.ticks.autoSkip).toBe(false);
    expect(config.options.scales.x.ticks.maxRotation).toBe(45);
  });

  it('exposes bar values in an accessible table', () => {
    const { container } = render(
      <BarChart labels={['Instagram', 'Facebook']} values={[10, 1200]} />
    );

    const canvas = container.querySelector('canvas');
    expect(canvas?.getAttribute('role')).toBe('img');
    expect(canvas?.getAttribute('aria-label')).toBe('Bar chart with 2 bars');
    expect(screen.getByRole('table', { name: 'Bar chart data by category' })).toBeTruthy();
    expect(screen.getByRole('rowheader', { name: 'Instagram' })).toBeTruthy();
    expect(screen.getByRole('cell', { name: '10' })).toBeTruthy();
    expect(screen.getByRole('cell', { name: '1,200' })).toBeTruthy();
  });

  it('opens the data table and drills into a bar from its row action', () => {
    const onBarClick = vi.fn();
    render(
      <BarChart
        labels={['Instagram', 'Facebook']}
        values={[10, 20]}
        onBarClick={onBarClick}
      />
    );

    const action = screen.getByRole('button', {
      name: 'Open details for Facebook',
    });
    expect(action.tabIndex).toBe(-1);

    fireEvent.click(screen.getByRole('button', { name: 'View data table' }));
    expect(action.tabIndex).toBe(0);

    action.focus();
    fireEvent.click(action);
    expect(onBarClick).toHaveBeenCalledWith(1);
  });
});
