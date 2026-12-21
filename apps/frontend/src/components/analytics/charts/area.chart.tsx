'use client';

import { FC, useEffect, useRef } from 'react';
import DrawChart from 'chart.js/auto';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { hexToRgba, resolveCSSVar, useCSSToken, applyChartFont } from '../kit/chart-theme';
import { formatAnalyticsDate } from '../date-range';
import { ChartDataTable, ChartTableRow } from './chart-data-table';

interface AreaChartProps {
  data: { date: string; value: number }[];
  color?: string;
  height?: number;
  format?: 'number' | 'percent';
  /**
   * Render the accessible data table. Set false for decorative sparklines whose
   * parent already exposes the value (StatTile); the canvas is then aria-hidden.
   */
  dataTable?: boolean;
}

export const AreaChart: FC<AreaChartProps> = ({
  data,
  color = '#2b5cd3',
  height = 200,
  format = 'number',
  dataTable = true,
}) => {
  const t = useT();
  const ref = useRef<HTMLCanvasElement>(null);
  const chartRef = useRef<DrawChart | null>(null);
  const bgColor = useCSSToken('var(--new-bgColorInner)', '#1a1919');
  const textColor = useCSSToken('var(--new-btn-text)', '#ffffff');
  const tableText = useCSSToken('var(--new-table-text)', '#9c9c9c');
  const borderColor = useCSSToken('var(--new-table-border)', '#2b2b2b');

  useEffect(() => {
    if (!ref.current || !data.length) return;

    const ctx = ref.current.getContext('2d');
    if (!ctx) return;

    const resolvedColor = resolveCSSVar(color);
    const gradient = ctx.createLinearGradient(0, 0, 0, height);
    gradient.addColorStop(0, hexToRgba(resolvedColor, 0.2));
    gradient.addColorStop(1, hexToRgba(resolvedColor, 0.02));

    applyChartFont(DrawChart);

    chartRef.current = new DrawChart(ref.current, {
      type: 'line',
      data: {
        labels: data.map(p => p.date),
        datasets: [{
          label: 'Value',
          data: data.map(p => p.value),
          borderColor: resolvedColor,
          backgroundColor: gradient,
          borderWidth: 2,
          fill: true,
          pointRadius: 0,
          tension: 0.3,
        }],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: { duration: 500, easing: 'easeOutQuart' },
        interaction: { mode: 'index', intersect: false },
        layout: { padding: { top: 4, right: 4, bottom: 0, left: 0 } },
        scales: {
          y: {
            beginAtZero: true,
            display: false,
            grid: { display: false },
            border: { display: false },
          },
          x: {
            display: false,
            grid: { display: false },
            border: { display: false },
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
            displayColors: false,
            titleFont: { size: 12, weight: 'normal' },
            bodyFont: { size: 12, weight: 'bold' },
            callbacks: {
              title(items) {
                const label = items[0]?.label;
                return label ? formatAnalyticsDate(label) : '';
              },
              label(context) {
                const value = context.parsed.y;
                if (format === 'percent') return value.toFixed(1) + '%';
                return new Intl.NumberFormat().format(Math.round(value));
              },
            },
          },
        },
      },
    });

    return () => {
      chartRef.current?.destroy();
    };
  }, [data, color, height, format, bgColor, textColor, tableText, borderColor]);

  const formatValue = (value: number) => {
    if (format === 'percent') return value.toFixed(1) + '%';
    return new Intl.NumberFormat().format(Math.round(value));
  };

  const tableRows: ChartTableRow[] = data.map((point) => ({
    label: point.date,
    values: [formatValue(point.value)],
  }));

  if (!dataTable) {
    return (
      <canvas
        ref={ref}
        aria-hidden="true"
        style={{ width: '100%', height: '100%' }}
      />
    );
  }

  return (
    <ChartDataTable
      caption={t('chart_area_caption', 'Area chart data by date')}
      labelHeader={t('chart_date_column', 'Date')}
      columns={[t('chart_value_column', 'Value')]}
      rows={tableRows}
      toggleLabels={{
        show: t('chart_data_table_show', 'View data table'),
        hide: t('chart_data_table_hide', 'Hide data table'),
      }}
      actionsLabel={t('chart_actions_column', 'Actions')}
    >
      <canvas
        ref={ref}
        role="img"
        aria-label={t(
          'chart_area_aria_label',
          'Area chart with {{count}} data points',
          { count: data.length }
        )}
        style={{ width: '100%', height: '100%' }}
      />
    </ChartDataTable>
  );
};
