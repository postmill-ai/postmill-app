import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent } from '@testing-library/react';
import i18next from 'i18next';
import { dayjsForLanguage } from '../../dashboard/dayjs-locale';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', async () => {
  const i18next = (await import('i18next')).default;
  const de = (
    await import(
      '../../../../../../libraries/react-shared-libraries/src/translation/locales/de/translation.json'
    )
  ).default as Record<string, string>;
  return {
    useT:
      () =>
      (k: string, d: string, vars?: Record<string, unknown>) => {
        const template =
          i18next.resolvedLanguage === 'de' && de[k] ? de[k] : d;
        return vars
          ? template.replace(/\{\{(\w+)\}\}/g, (_m, key) => String(vars[key]))
          : template;
      },
  };
});

// Capture every chart.js instantiation so the specs can assert on the config
// (labels/datasets) and on how often the chart is torn down + recreated.
const instances: { config: any; update: ReturnType<typeof vi.fn> }[] = [];
vi.mock('chart.js/auto', () => ({
  default: class {
    config: any;
    destroyed = false;
    update = vi.fn(() => {
      if (this.destroyed) throw new Error('Cannot update a destroyed chart');
    });
    constructor(_el: unknown, config: any) {
      this.config = config;
      instances.push(this);
    }
    destroy() {
      this.destroyed = true;
    }
  },
}));

import { LineChart } from './line.chart';

const gradient = { addColorStop: vi.fn() };
const originalLanguage = i18next.resolvedLanguage;

describe('LineChart', () => {
  beforeEach(() => {
    i18next.resolvedLanguage = 'en';
    instances.length = 0;
    // jsdom has no canvas — stub the 2d context the component needs.
    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
      createLinearGradient: vi.fn(() => gradient),
    })) as any;
  });

  afterEach(() => {
    i18next.resolvedLanguage = originalLanguage;
  });

  const lastConfig = () => instances[instances.length - 1].config;

  it('uses the main series dates as labels when there is no comparison', () => {
    render(
      <LineChart
        series={[
          { date: '2026-06-01', value: 1 },
          { date: '2026-06-02', value: 2 },
        ]}
      />
    );
    const config = lastConfig();
    expect(config.data.labels).toEqual(['2026-06-01', '2026-06-02']);
    expect(config.data.datasets).toHaveLength(1);
    expect(config.data.datasets[0].data).toEqual([1, 2]);
  });

  it('aligns both series over the sorted union of dates when they differ (F1)', () => {
    render(
      <LineChart
        series={[
          { date: '2026-06-02', value: 20 },
          { date: '2026-06-04', value: 40 },
        ]}
        comparisonSeries={[
          { date: '2026-06-01', value: 1 },
          { date: '2026-06-02', value: 2 },
          { date: '2026-06-03', value: 3 },
        ]}
      />
    );
    const config = lastConfig();
    // Labels are the sorted union, not just the main series' dates.
    expect(config.data.labels).toEqual([
      '2026-06-01',
      '2026-06-02',
      '2026-06-03',
      '2026-06-04',
    ]);
    const [comparison, main] = config.data.datasets;
    expect(comparison.label).toBe('Previous period');
    expect(comparison.data).toEqual([1, 2, 3, null]);
    expect(main.label).toBe('This period');
    expect(main.data).toEqual([null, 20, null, 40]);
    // Chart.js default (spanGaps unset = false) breaks lines at nulls instead
    // of drawing misleading bridges.
    expect(main.spanGaps).toBeUndefined();
    expect(config.options.spanGaps).toBeUndefined();
  });

  it('uses caller-provided account labels in datasets and tooltips', () => {
    render(
      <LineChart
        series={[{ date: '2026-06-01', value: 10 }]}
        comparisonSeries={[{ date: '2026-06-01', value: 20 }]}
        seriesLabel="You"
        comparisonLabel="Rival Co"
      />
    );

    const config = lastConfig();
    expect(config.data.datasets[0].label).toBe('Rival Co');
    expect(config.data.datasets[1].label).toBe('You');
    expect(
      config.options.plugins.tooltip.callbacks.label({
        dataset: config.data.datasets[0],
        parsed: { y: 20 },
      })
    ).toBe('Rival Co: 20');
  });

  it('uses caller-provided account labels for comparison table headers', () => {
    render(
      <LineChart
        series={[{ date: '2026-06-01', value: 10 }]}
        comparisonSeries={[{ date: '2026-06-01', value: 20 }]}
        seriesLabel="You"
        comparisonLabel="Rival Co"
      />
    );

    expect(screen.getByRole('columnheader', { name: 'You' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: 'Rival Co' })).toBeTruthy();
  });

  it('localizes default comparison labels in datasets and table headers', () => {
    i18next.resolvedLanguage = 'de';
    render(
      <LineChart
        series={[{ date: '2026-06-01', value: 10 }]}
        comparisonSeries={[{ date: '2026-06-01', value: 20 }]}
      />
    );

    const config = lastConfig();
    expect(config.data.datasets[0].label).toBe('Vorheriger Zeitraum');
    expect(config.data.datasets[1].label).toBe('Aktueller Zeitraum');
    expect(
      screen.getByRole('columnheader', { name: 'Aktueller Zeitraum' })
    ).toBeTruthy();
    expect(
      screen.getByRole('columnheader', { name: 'Vorheriger Zeitraum' })
    ).toBeTruthy();
  });

  it('renders the watched line when the own series is empty (watchlist case)', () => {
    render(
      <LineChart
        series={[]}
        comparisonSeries={[
          { date: '2026-06-01', value: 100 },
          { date: '2026-06-02', value: 110 },
        ]}
      />
    );
    const config = lastConfig();
    expect(config.data.labels).toEqual(['2026-06-01', '2026-06-02']);
    expect(config.data.datasets[0].data).toEqual([100, 110]);
    // The empty own series maps to all-null over the union.
    expect(config.data.datasets[1].data).toEqual([null, null]);
  });

  it('does not recreate the chart when only onPointClick changes (F2)', () => {
    const series = [{ date: '2026-06-01', value: 1 }];
    const { rerender } = render(
      <LineChart series={series} onPointClick={() => {}} />
    );
    expect(instances).toHaveLength(1);
    // A new inline handler (what callers pass) must not tear the chart down.
    rerender(<LineChart series={series} onPointClick={() => {}} />);
    expect(instances).toHaveLength(1);
  });

  it('invokes the latest onPointClick handler with the clicked label', () => {
    const series = [{ date: '2026-06-01', value: 1 }];
    const first = vi.fn();
    const second = vi.fn();
    const { rerender } = render(
      <LineChart series={series} onPointClick={first} />
    );
    rerender(<LineChart series={series} onPointClick={second} />);
    lastConfig().options.onClick(undefined, [{ index: 0 }]);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledWith('2026-06-01');
  });

  it('formats ticks and the tooltip title with a caller formatDate, keeping ISO labels', () => {
    const formatDate = vi.fn((date: string, compact: boolean) => `${compact ? 'c' : 'f'}:${date}`);
    render(
      <LineChart
        series={[{ date: '2026-12-09', value: 1 }]}
        formatDate={formatDate}
      />
    );
    const config = lastConfig();
    expect(config.data.labels).toEqual(['2026-12-09']);
    expect(config.options.scales.x.ticks.callback(0)).toMatch(/^[cf]:2026-12-09$/);
    expect(config.options.plugins.tooltip.callbacks.title([{ label: '2026-12-09' }])).toBe('f:2026-12-09');
  });

  it('updates the preserved chart when the formatter changes', () => {
    const series = [{ date: '2026-12-09', value: 1 }];
    const formatter = (format: string) => (date: string) =>
      dayjsForLanguage(date, i18next.resolvedLanguage).format(format);
    const { rerender } = render(
      <LineChart series={series} formatDate={formatter('MMM D')} />
    );
    const chart = instances[0];

    expect(chart.config.options.scales.x.ticks.callback(0)).toBe('Dec 9');
    rerender(<LineChart series={series} formatDate={formatter('D.M')} />);

    expect(instances).toHaveLength(1);
    expect(chart.update).toHaveBeenCalledTimes(1);
    expect(chart.config.options.scales.x.ticks.callback(0)).toBe('9.12');
  });

  it('replaces a destroyed chart without updating it when series and formatter change together', () => {
    const formatter = (format: string) => (date: string) =>
      dayjsForLanguage(date, i18next.resolvedLanguage).format(format);
    const { rerender } = render(
      <LineChart
        series={[{ date: '2026-12-09', value: 1 }]}
        formatDate={formatter('MMM D')}
      />
    );

    rerender(
      <LineChart
        series={[{ date: '2026-12-10', value: 2 }]}
        formatDate={formatter('D.M')}
      />
    );

    expect(instances).toHaveLength(2);
    expect(instances[0].update).not.toHaveBeenCalled();
    expect(instances[1].config.options.scales.x.ticks.callback(0)).toBe('10.12');
  });

  it('falls back to the default analytics date format without formatDate', () => {
    render(<LineChart series={[{ date: '2026-12-09', value: 1 }]} />);
    expect(lastConfig().options.plugins.tooltip.callbacks.title([{ label: '2026-12-09' }])).toBe('Dec 9, 2026');
  });

  it('uses a dedicated tooltip formatter without changing wide tick formatting', () => {
    const formatDate = vi.fn(
      (date: string, compact: boolean) => `${compact ? 'compact' : 'wide'}:${date}`
    );
    const formatTooltipDate = vi.fn((date: string) => `tooltip:${date}`);
    render(
      <LineChart
        series={[{ date: '2026-12-09', value: 1 }]}
        formatDate={formatDate}
        formatTooltipDate={formatTooltipDate}
      />
    );
    const config = lastConfig();
    expect(config.options.scales.x.ticks.callback(0)).toBe('wide:2026-12-09');
    expect(config.options.plugins.tooltip.callbacks.title([{ label: '2026-12-09' }])).toBe(
      'tooltip:2026-12-09'
    );
  });

  it('updates the preserved chart and default tick labels when the UI language changes', () => {
    const series = [{ date: '2026-06-01', value: 1 }];
    render(<LineChart series={series} />);
    const chart = instances[0];

    expect(chart.config.options.scales.x.ticks.callback(0)).toBe('Jun 1, 2026');

    act(() => {
      i18next.resolvedLanguage = 'ru';
      i18next.emit('languageChanged', 'ru');
    });

    expect(instances).toHaveLength(1);
    expect(chart.update).toHaveBeenCalledTimes(1);
    expect(chart.config.options.scales.x.ticks.callback(0)).toBe('1 июн. 2026 г.');
  });

  it('forces integer ticks for count metrics', () => {
    render(<LineChart series={[{ date: '2026-06-01', value: 0.4 }]} format="number" />);

    expect(lastConfig().options.scales.y.ticks.precision).toBe(0);
  });

  it('does not force integer ticks for percent metrics', () => {
    render(<LineChart series={[{ date: '2026-06-01', value: 0.4 }]} format="percent" />);

    expect(lastConfig().options.scales.y.ticks.precision).toBeUndefined();
  });

  it('uses integer ticks for counts and preserves decimal ticks for rates', () => {
    const { rerender } = render(
      <LineChart series={[{ date: '2026-06-01', value: 0.2 }]} format="count" />
    );
    expect(lastConfig().options.scales.y.ticks.precision).toBe(0);
    expect(lastConfig().options.scales.y.ticks.callback(0.2)).toBe('0');
    rerender(<LineChart series={[{ date: '2026-06-01', value: 0.2 }]} format="percent" />);
    expect(lastConfig().options.scales.y.ticks.precision).toBeUndefined();
  });

  it('formats tick and tooltip dates while retaining ISO data labels', () => {
    render(<LineChart series={[{ date: '2026-06-01', value: 1 }]} />);
    const config = lastConfig();
    expect(config.data.labels).toEqual(['2026-06-01']);
    expect(config.options.scales.x.ticks.callback(0)).toBe('Jun 1, 2026');
    expect(config.options.plugins.tooltip.callbacks.title([{ label: '2026-06-01' }])).toBe(
      'Jun 1, 2026'
    );
  });

  it('keeps the current year in December tooltip dates', () => {
    render(<LineChart series={[{ date: '2026-12-09', value: 1 }]} />);
    const config = lastConfig();

    expect(config.options.plugins.tooltip.callbacks.title([{ label: '2026-12-09' }])).toBe(
      'Dec 9, 2026'
    );
  });

  it('exposes the plotted values in an accessible table', () => {
    const { container } = render(
      <LineChart
        series={[
          { date: '2026-06-01', value: 1 },
          { date: '2026-06-02', value: 2 },
        ]}
      />
    );

    const canvas = container.querySelector('canvas');
    expect(canvas?.getAttribute('role')).toBe('img');
    expect(canvas?.getAttribute('aria-label')).toBe('Line chart with 2 data points');
    expect(screen.getByRole('table', { name: 'Line chart data by date' })).toBeTruthy();
    expect(screen.getByRole('rowheader', { name: 'Jun 1, 2026' })).toBeTruthy();
    expect(screen.getByRole('rowheader', { name: 'Jun 2, 2026' })).toBeTruthy();
  });

  it('overlays the opened table inside the plot area instead of growing the box', () => {
    const { container } = render(
      <LineChart series={[{ date: '2026-06-01', value: 1 }]} />
    );

    const plot = container.querySelector('canvas')?.parentElement as HTMLElement;
    const panel = screen.getByRole('table', { name: 'Line chart data by date' })
      .parentElement as HTMLElement;
    const toggle = screen.getByRole('button', { name: 'View data table' });

    expect(panel.className).toContain('sr-only');
    expect(plot.contains(toggle)).toBe(false);

    fireEvent.click(toggle);
    expect(panel.className).toContain('absolute inset-0');
    expect(plot.contains(panel)).toBe(true);
  });

  it('labels table rows with the tooltip formatter when one is given', () => {
    render(
      <LineChart
        series={[{ date: '2026-12-09', value: 1 }]}
        formatDate={(date, compact) => `${compact ? 'compact' : 'wide'}:${date}`}
        formatTooltipDate={(date) => `tooltip:${date}`}
      />
    );

    expect(screen.getByRole('rowheader', { name: 'tooltip:2026-12-09' })).toBeTruthy();
  });

  it('tabulates both periods when a comparison series is present', () => {
    render(
      <LineChart
        series={[{ date: '2026-06-01', value: 2 }]}
        comparisonSeries={[{ date: '2026-06-01', value: 1 }]}
      />
    );

    expect(screen.getByRole('columnheader', { name: 'This period' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: 'Previous period' })).toBeTruthy();
    expect(screen.getByRole('cell', { name: '2' })).toBeTruthy();
    expect(screen.getByRole('cell', { name: '1' })).toBeTruthy();
  });

  it('keeps the disclosure before the table actions in DOM order', () => {
    render(
      <LineChart
        series={[{ date: '2026-06-01', value: 1 }]}
        onPointClick={vi.fn()}
      />
    );

    const toggle = screen.getByRole('button', { name: 'View data table' });
    const action = screen.getByRole('button', {
      name: 'Open details for Jun 1, 2026',
    });
    expect(
      toggle.compareDocumentPosition(action) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();

    fireEvent.click(toggle);
    expect(action.tabIndex).toBe(0);
  });

  it('opens the data table and drills into a point from its row action', () => {
    const onPointClick = vi.fn();
    render(
      <LineChart
        series={[
          { date: '2026-06-01', value: 1 },
          { date: '2026-06-02', value: 2 },
        ]}
        onPointClick={onPointClick}
      />
    );

    // The action is in the accessibility tree but is not an invisible tab stop
    // while the table is visually hidden.
    const action = screen.getByRole('button', {
      name: 'Open details for Jun 1, 2026',
    });
    expect(action.tabIndex).toBe(-1);

    fireEvent.click(screen.getByRole('button', { name: 'View data table' }));
    expect(action.tabIndex).toBe(0);

    // Enter/Space on a native button dispatches a click; jsdom does not
    // synthesise that default action, so dispatch the click it represents.
    action.focus();
    fireEvent.click(action);
    expect(onPointClick).toHaveBeenCalledWith('2026-06-01');
  });
});
