import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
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

import { AreaChart } from './area.chart';

const gradient = { addColorStop: vi.fn() };

describe('AreaChart', () => {
  beforeEach(() => {
    instances.length = 0;
    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
      createLinearGradient: vi.fn(() => gradient),
    })) as any;
  });

  const lastConfig = () => instances[instances.length - 1].config;

  it('keeps ISO dates as data labels', () => {
    render(<AreaChart data={[{ date: '2026-01-01', value: 10 }]} />);
    expect(lastConfig().data.labels).toEqual(['2026-01-01']);
  });

  it('formats the tooltip title with the app date style', () => {
    render(<AreaChart data={[{ date: '2026-01-01', value: 10 }]} />);
    expect(
      lastConfig().options.plugins.tooltip.callbacks.title([{ label: '2026-01-01' }])
    ).toBe('Jan 1, 2026');
  });
});
