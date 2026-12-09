import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';

const instances: { config: any }[] = [];
vi.mock('chart.js/auto', () => ({
  default: class {
    config: any;
    constructor(_element: unknown, config: any) {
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

  it('keeps every channel label and permits rotation in narrow containers', () => {
    render(
      <BarChart
        labels={['Instagram', 'Facebook', 'LinkedIn']}
        values={[10, 20, 30]}
      />
    );

    const config = instances[instances.length - 1].config;
    expect(config.data.labels).toEqual(['Instagram', 'Facebook', 'LinkedIn']);
    expect(config.options.scales.x.ticks.autoSkip).toBe(false);
    expect(config.options.scales.x.ticks.maxRotation).toBe(45);
  });
});
