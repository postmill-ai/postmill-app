import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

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

import { AreaChart } from './area.chart';

const gradient = { addColorStop: vi.fn() };

describe('AreaChart', () => {
  beforeEach(() => {
    instances.length = 0;
    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
      createLinearGradient: vi.fn(() => gradient),
    })) as any;
  });

  it('exposes every daily value in an accessible table', () => {
    const { container } = render(
      <AreaChart
        data={[
          { date: '2026-06-01', value: 1 },
          { date: '2026-06-02', value: 2 },
        ]}
      />
    );

    const canvas = container.querySelector('canvas');
    expect(canvas?.getAttribute('role')).toBe('img');
    expect(canvas?.getAttribute('aria-label')).toBe('Area chart with 2 data points');
    expect(screen.getByRole('button', { name: 'View data table' })).toBeTruthy();
    expect(screen.getByRole('table', { name: 'Area chart data by date' })).toBeTruthy();
    expect(screen.getByRole('rowheader', { name: '2026-06-01' })).toBeTruthy();
    expect(screen.getByRole('cell', { name: '1' })).toBeTruthy();
    expect(screen.getByRole('cell', { name: '2' })).toBeTruthy();
  });

  it('renders a decorative canvas without a data table when dataTable is false', () => {
    const { container } = render(
      <AreaChart
        data={[
          { date: '2026-06-01', value: 1 },
          { date: '2026-06-02', value: 2 },
        ]}
        dataTable={false}
      />
    );

    const canvas = container.querySelector('canvas');
    expect(canvas?.getAttribute('aria-hidden')).toBe('true');
    expect(canvas?.getAttribute('role')).toBeNull();
    expect(screen.queryByRole('button', { name: 'View data table' })).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('formats percent values in the table', () => {
    render(
      <AreaChart data={[{ date: '2026-06-01', value: 12.34 }]} format="percent" />
    );
    expect(screen.getByRole('cell', { name: '12.3%' })).toBeTruthy();
  });
});
