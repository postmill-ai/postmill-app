import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';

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

describe('BarChart', () => {
  beforeEach(() => {
    instances.length = 0;
  });

  const lastConfig = () => instances[instances.length - 1].config;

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
});
