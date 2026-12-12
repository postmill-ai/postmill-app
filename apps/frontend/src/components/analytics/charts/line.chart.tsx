'use client';

import { FC, useEffect, useRef } from 'react';
import DrawChart from 'chart.js/auto';
import { SeriesPoint } from '../utils';
import { hexToRgba, resolveCSSVar, useCSSToken } from '../kit/chart-theme';
import { formatAnalyticsDate } from '../date-range';
import { ChartDataTable, ChartTableRow } from './chart-data-table';
import { useChartKeyboard } from './use-chart-keyboard';

/** A campaign shaded band drawn over the overview chart (6.5). */
export interface CampaignBand {
  name: string;
  /** Inclusive YYYY-MM-DD start (clamp to first visible label if earlier). */
  from: string;
  /** Inclusive YYYY-MM-DD end (clamp to last visible label if later). */
  to: string;
  /** Optional hex accent (campaign colour); defaults to the brand accent. */
  color?: string;
}

interface LineChartProps {
  series: SeriesPoint[];
  comparisonSeries?: SeriesPoint[];
  color?: string;
  comparisonColor?: string;
  height?: number;
  format?: 'number' | 'count' | 'percent' | 'currency' | 'time';
  onPointClick?: (date: string) => void;
  /**
   * Campaign annotations (6.5). Only bands intersecting the visible date range
   * are drawn; passing an empty/undefined array (the toggle-off state) draws
   * none. The tooltip/data are unaffected — this is a pure background layer.
   */
  campaignBands?: CampaignBand[];
  /**
   * Optional display formatter for the x-axis ticks and tooltip title. Series
   * dates stay ISO `YYYY-MM-DD` (so the year is never guessed); callers that
   * need localized labels (Home's `chart_date_format`) pass one here. Defaults
   * to `formatAnalyticsDate`.
   */
  formatDate?: (date: string, compact: boolean) => string;
}

export const LineChart: FC<LineChartProps> = ({
  series,
  comparisonSeries,
  color = 'var(--chart-1, #2b5cd3)',
  comparisonColor = 'var(--chart-muted, #71767b)',
  height = 300,
  format = 'number',
  onPointClick,
  campaignBands,
  formatDate,
}) => {
  const ref = useRef<HTMLCanvasElement>(null);
  const chartRef = useRef<DrawChart | null>(null);
  const resolvedColor = useCSSToken(color, '#2b5cd3');
  const resolvedComparisonColor = useCSSToken(comparisonColor, '#71767b');
  const bgColor = useCSSToken('var(--new-bgColorInner)', '#1a1919');
  const textColor = useCSSToken('var(--new-btn-text)', '#ffffff');
  const tableText = useCSSToken('var(--new-table-text)', '#9c9c9c');
  const borderColor = useCSSToken('var(--new-table-border)', '#2b2b2b');
  const gridColor = useCSSToken('var(--new-bgLineColor)', '#212121');
  const gridDottedColor = (() => {
    const c = resolveCSSVar('var(--new-table-border)', '#2b2b2b');
    return hexToRgba(c, 0.4);
  })();
  const countFormat = format === 'number' || format === 'count';

  // Keep the latest click handler in a ref so the chart doesn't have to be
  // destroyed/recreated whenever the parent passes a new inline callback.
  const onPointClickRef = useRef(onPointClick);
  useEffect(() => {
    onPointClickRef.current = onPointClick;
  }, [onPointClick]);
  // Same for the date formatter: a new formatter must not recreate the chart.
  const formatDateRef = useRef(formatDate);
  useEffect(() => {
    formatDateRef.current = formatDate;
  }, [formatDate]);

  const displayDate = (date: string) =>
    (formatDate ?? formatAnalyticsDate)(date, false);

  // The accessible table is the source of truth for screen-reader users; the
  // canvas remains the visual rendering. With a comparison series the rows are
  // the sorted union of both date sets, exactly like the plotted labels.
  const tableDates =
    comparisonSeries && comparisonSeries.length
      ? Array.from(
          new Set([...series.map((point) => point.date), ...comparisonSeries.map((point) => point.date)])
        ).sort()
      : series.map((point) => point.date);

  const formatValue = (value: number | null | undefined) => {
    if (value === null || value === undefined) return '—';
    if (format === 'percent') return value.toFixed(1) + '%';
    if (format === 'currency') {
      return new Intl.NumberFormat('en-US', {
        style: 'currency',
        currency: 'USD',
        minimumFractionDigits: 0,
      }).format(value);
    }
    return new Intl.NumberFormat().format(Math.round(value));
  };

  const tableRows: ChartTableRow[] = tableDates.map((date) => {
    const current = series.find((point) => point.date === date)?.value;
    const previous = comparisonSeries?.find((point) => point.date === date)?.value;
    const values = [formatValue(current)];
    if (comparisonSeries && comparisonSeries.length) values.push(formatValue(previous));
    return { label: displayDate(date), values };
  });

  const chartItems = tableDates.map((date) => ({
    date,
    value: series.find((point) => point.date === date)?.value,
    previous: comparisonSeries?.find((point) => point.date === date)?.value,
  }));

  const keyboard = useChartKeyboard({
    items: chartItems,
    describe: (item) => {
      const current = `${displayDate(item.date)}: ${formatValue(item.value)}`;
      const previous =
        comparisonSeries && comparisonSeries.length
          ? `. Previous period: ${formatValue(item.previous)}`
          : '';
      return onPointClick
        ? `${current}${previous}. Press Enter to open details.`
        : `${current}${previous}`;
    },
    onActivate: onPointClick
      ? (item) => onPointClickRef.current?.(item.date)
      : undefined,
  });

  useEffect(() => {
    if (!ref.current) return;

    const ctx = ref.current.getContext('2d');
    if (!ctx) return;

    // With a comparison series the chart labels are the sorted union of both
    // series' dates and each series is mapped over that union (null where a
    // date is missing) — index-pairing the raw arrays misaligns whenever the
    // date sets differ (e.g. watchlist own-vs-watched). Chart.js's default
    // `spanGaps: false` breaks the line at nulls instead of bridging them.
    const mainLabels = series.map(p => p.date);
    const labels =
      comparisonSeries && comparisonSeries.length
        ? Array.from(
            new Set([...mainLabels, ...comparisonSeries.map(p => p.date)])
          ).sort()
        : mainLabels;

    const datasets: Record<string, unknown>[] = [];

    if (comparisonSeries && comparisonSeries.length) {
      datasets.push({
        label: 'Previous period',
          data: labels.map(d => comparisonSeries.find(p => p.date === d)?.value ?? null),
          borderColor: resolvedComparisonColor,
          backgroundColor: 'transparent',
          borderWidth: 2,
          borderDash: [6, 3],
          pointRadius: 0,
          pointHoverRadius: 4,
          tension: 0.3,
          fill: false,
        });
      }

      datasets.push({
        label: 'Current period',
        data:
          comparisonSeries && comparisonSeries.length
            ? labels.map(d => series.find(p => p.date === d)?.value ?? null)
            : series.map(p => p.value),
          borderColor: resolvedColor,
          backgroundColor: (() => {
            if (!ctx) return 'transparent';
            const g = ctx.createLinearGradient(0, 0, 0, height);
            g.addColorStop(0, hexToRgba(resolvedColor, 0.15));
            g.addColorStop(1, hexToRgba(resolvedColor, 0.01));
            return g;
          })(),
          borderWidth: 2.5,
          pointRadius: 0,
          pointHoverRadius: 5,
          pointHoverBackgroundColor: resolvedColor,
          pointHoverBorderColor: bgColor,
          pointHoverBorderWidth: 2,
          tension: 0.3,
          fill: true,
      });

      // 6.5 — inline plugin drawing shaded x-ranges for campaigns intersecting
      // the visible range. No new npm dep; behind the overview toggle (empty
      // `campaignBands` = off). Labels are YYYY-MM-DD, so lexical compare works.
      const campaignBandPlugin = {
        id: 'campaignBands',
        beforeDatasetsDraw(chart: DrawChart) {
          const bands = campaignBands;
          if (!bands?.length || !labels.length) return;
          const xScale = (chart.scales as any).x;
          const area = chart.chartArea;
          if (!xScale || !area) return;
          const ctx2 = chart.ctx;
          bands.forEach((band) => {
            const startIdx = labels.findIndex((l) => l >= band.from);
            if (startIdx === -1) return; // starts after the visible range
            let endIdx = -1;
            for (let j = labels.length - 1; j >= 0; j--) {
              if (labels[j] <= band.to) {
                endIdx = j;
                break;
              }
            }
            if (endIdx === -1 || startIdx > endIdx) return; // no intersection
            const left = xScale.getPixelForValue(startIdx);
            const right = xScale.getPixelForValue(endIdx);
            const bandColor = band.color || '#2b5cd3';
            ctx2.save();
            ctx2.fillStyle = hexToRgba(bandColor, 0.1);
            ctx2.fillRect(left, area.top, Math.max(right - left, 2), area.bottom - area.top);
            ctx2.fillStyle = hexToRgba(bandColor, 0.9);
            ctx2.font = '10px sans-serif';
            ctx2.textBaseline = 'top';
            ctx2.fillText(band.name, left + 4, area.top + 2);
            ctx2.restore();
          });
        },
      };

      chartRef.current = new DrawChart(ref.current, {
        type: 'line',
        plugins: [campaignBandPlugin],
        data: {
          labels,
          datasets: datasets as any[],
        },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        onClick: (_event: unknown, elements: { index: number }[]) => {
          if (elements.length > 0 && onPointClickRef.current) {
            onPointClickRef.current(labels[elements[0].index]);
          }
        },
        animation: { duration: 600, easing: 'easeOutQuart' },
        interaction: {
          mode: 'index',
          intersect: false,
        },
        layout: {
          padding: { top: 8, right: 16, bottom: 4, left: 4 },
        },
        scales: {
          y: {
            beginAtZero: true,
            grid: {
              color: gridDottedColor,
            },
            border: { display: false },
            ticks: {
              ...(countFormat ? { precision: 0 } : {}),
              color: tableText,
              font: { size: 12 },
              maxTicksLimit: 6,
              callback(value) {
                const v = Number(value);
                if (v >= 1_000_000) return (v / 1_000_000).toFixed(1) + 'M';
                if (v >= 1_000) return (v / 1_000).toFixed(1) + 'K';
                return countFormat ? Math.round(v).toLocaleString() : v.toLocaleString();
              },
            },
          },
          x: {
            grid: { display: false },
            border: { display: false },
            ticks: {
              color: tableText,
              font: { size: 12 },
              maxTicksLimit: labels.length > 120 ? 12 : 6,
              maxRotation: 0,
              callback(value) {
                const label = labels[Number(value)];
                return label
                  ? (formatDateRef.current ?? formatAnalyticsDate)(
                      label,
                      (ref.current?.clientWidth || 600) < 500
                    )
                  : value;
              },
            },
          },
        },
        plugins: {
          legend: { display: false },
          tooltip: {
            enabled: true,
            backgroundColor: bgColor,
            titleColor: textColor,
            bodyColor: tableText,
            borderColor,
            borderWidth: 1,
            padding: 12,
            cornerRadius: 8,
            displayColors: true,
            boxPadding: 4,
            titleFont: { size: 12, weight: 'normal' },
            bodyFont: { size: 12, weight: 'bold' },
            callbacks: {
              title(items) {
                const label = items[0]?.label;
                return label ? (formatDateRef.current ?? formatAnalyticsDate)(label, false) : '';
              },
              label(context) {
                const label = context.dataset.label || '';
                const value = context.parsed.y;
                let formatted: string;
                if (format === 'percent') {
                  formatted = value.toFixed(1) + '%';
                } else if (format === 'currency') {
                  formatted = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 0 }).format(value);
                } else {
                  formatted = new Intl.NumberFormat().format(Math.round(value));
                }
                return label ? `${label}: ${formatted}` : formatted;
              },
            },
          },
        },
      },
    });

    return () => {
      chartRef.current?.destroy();
    };
  }, [series, comparisonSeries, color, comparisonColor, height, format, countFormat, campaignBands, resolvedColor, resolvedComparisonColor, bgColor, textColor, tableText, gridColor, borderColor, gridDottedColor]);

  return (
    <>
      <canvas
        ref={ref}
        role="img"
        aria-label={
          onPointClick
            ? `Line chart with ${tableDates.length} data points. Use arrow keys to move between points and press Enter to open details.`
            : `Line chart with ${tableDates.length} data points`
        }
        tabIndex={onPointClick ? 0 : undefined}
        onFocus={onPointClick ? keyboard.onFocus : undefined}
        onKeyDown={onPointClick ? keyboard.onKeyDown : undefined}
        className={
          onPointClick
            ? 'rounded-[4px] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent/60'
            : undefined
        }
        style={{ width: '100%', height: '100%' }}
      />
      {onPointClick && keyboard.liveRegion}
      <ChartDataTable
        caption="Line chart data by date"
        labelHeader="Date"
        columns={
          comparisonSeries && comparisonSeries.length
            ? ['This period', 'Previous period']
            : ['Value']
        }
        rows={tableRows}
        showToggle={false}
      />
    </>
  );
};
