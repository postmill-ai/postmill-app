'use client';

import { FC, KeyboardEvent, ReactNode } from 'react';
import { KPI, formatCompactNumber } from '../utils';
import { useCountUp } from '../hooks/useCountUp';
import { AreaChart } from '../charts/area.chart';
import { ACCENT } from './palette';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';

interface StatTileProps {
  kpi?: KPI;
  label?: string;
  value?: string;
  accent?: string;
  /** Optional content below the metric, such as campaign goal progress. */
  footer?: ReactNode;
  onClick?: () => void;
  definition?: string;
  comparisonRange?: string;
  reported?: boolean;
  unreportedPlatforms?: string[];
}

interface RichTileProps {
  kpi: KPI;
  color: string;
  footer?: ReactNode;
  onClick?: () => void;
  definition?: string;
  comparisonRange?: string;
  reported: boolean;
  unreportedPlatforms: string[];
}

export const StatTile: FC<StatTileProps> = ({
  kpi,
  label,
  value,
  accent,
  footer,
  onClick,
  definition,
  comparisonRange,
  reported = true,
  unreportedPlatforms = [],
}) => {
  if (kpi) {
    return (
      <RichTile
        kpi={kpi}
        color={accent ?? `var(--chart-1, ${ACCENT})`}
        footer={footer}
        onClick={onClick}
        definition={definition}
        comparisonRange={comparisonRange}
        reported={reported}
        unreportedPlatforms={unreportedPlatforms}
      />
    );
  }
  return (
    <div className="group relative flex-1 overflow-hidden bg-newBgColorInner border border-newTableBorder rounded-[12px] px-[16px] py-[14px] flex flex-col gap-[6px] transition-all duration-200 hover:border-newTableText">
      {accent && (
        <>
          <span className="pointer-events-none absolute inset-x-0 top-0 h-[3px]" style={{ background: accent }} />
          <span
            className="pointer-events-none absolute inset-0 opacity-[0.07] transition-opacity duration-200 group-hover:opacity-[0.12]"
            style={{ background: accent }}
          />
        </>
      )}
      <span className="relative text-[13px] font-medium text-newTableText uppercase tracking-wide">{label}</span>
      <span
        title={value}
        className="relative block truncate text-[32px] mobile:text-[24px] xs:text-[20px] leading-[40px] mobile:leading-[32px] xs:leading-[28px] font-semibold tracking-tight tabular-nums"
      >
        {value}
      </span>
      {footer && <div className="relative">{footer}</div>}
    </div>
  );
};

const RichTile: FC<RichTileProps> = ({
  kpi,
  color,
  footer,
  onClick,
  definition,
  comparisonRange,
  reported,
  unreportedPlatforms,
}) => {
  const t = useT();
  const animatedTotal = useCountUp(kpi.total, 800, true);
  const hasChange = kpi.percentageChange !== null && kpi.percentageChange !== 0;
  const isPositive = (kpi.percentageChange ?? 0) >= 0;

  const displayValue = (() => {
    if (!reported) return '—';
    if (kpi.format === 'percent') return animatedTotal.toFixed(1) + '%';
    if (kpi.format === 'currency') return '$' + formatCompactNumber(Math.round(animatedTotal));
    return formatCompactNumber(Math.round(animatedTotal));
  })();

  const valueSizeClass = (() => {
    const settled = !reported
      ? '—'
      : kpi.format === 'percent'
        ? kpi.total.toFixed(1) + '%'
        : (kpi.format === 'currency' ? '$' : '') + formatCompactNumber(Math.round(kpi.total));
    if (settled.length > 6) return 'text-[22px] leading-[32px]';
    if (settled.length > 4) return 'text-[26px] leading-[36px]';
    return 'text-[32px] leading-[40px]';
  })();

  const exactValue = (() => {
    if (!reported) return '—';
    if (kpi.format === 'percent') return kpi.total.toFixed(1) + '%';
    if (kpi.format === 'currency') {
      return new Intl.NumberFormat('en-US', {
        style: 'currency',
        currency: 'USD',
        minimumFractionDigits: 0,
      }).format(Math.round(kpi.total));
    }
    return new Intl.NumberFormat().format(Math.round(kpi.total));
  })();

  const interactiveProps = onClick
    ? {
        role: 'button' as const,
        tabIndex: 0,
        'aria-label': t('view_metric_details', 'View {{label}} details', { label: kpi.label }),
        onClick,
        onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onClick();
          }
        },
      }
    : {};

  return (
    <div
      {...interactiveProps}
      className={`group bg-newBgColorInner border border-newTableBorder rounded-[12px] overflow-hidden transition-all duration-200 hover:border-newTableText flex flex-col ${
        onClick
          ? 'cursor-pointer focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent/60'
          : ''
      }`}
    >
      <div className="px-[16px] pt-[14px] pb-[8px] mobile:px-[12px] mobile:pt-[10px] mobile:pb-[4px] flex items-start justify-between gap-[6px] mobile:flex-col mobile:gap-[4px]">
        <span className="text-[13px] mobile:text-[11px] font-medium text-newTableText truncate">{kpi.label}</span>
        {kpi.percentageChange == null ? (
          <span
            className="text-[13px] mobile:text-[11px] font-medium text-newTableText shrink-0"
            title={t('comparison_unavailable', 'Comparison unavailable')}
            aria-label={t('comparison_unavailable', 'Comparison unavailable')}
          >
            —
          </span>
        ) : (
          hasChange && (
            <div className="flex flex-col items-end mobile:items-start shrink-0">
              <div
                className={`flex items-center gap-[4px] text-[13px] mobile:text-[11px] font-medium ${
                  isPositive ? 'text-(--positive,#32d583)' : 'text-(--negative,#f97066)'
                }`}
              >
                <svg width="10" height="10" viewBox="0 0 12 12" fill="none" className={isPositive ? '' : 'rotate-180'}>
                  <path d="M6 2.5L10 7.5H2L6 2.5Z" fill="currentColor" />
                </svg>
                <span className="tabular-nums">
                  {Math.abs(kpi.percentageChange!).toFixed(1)}{kpi.format === 'percent' ? 'pp' : '%'}
                </span>
              </div>
              {comparisonRange && (
                <span className="text-[10px] text-newTableText whitespace-nowrap mobile:whitespace-normal">
                  {t('analytics_vs_range', 'vs {{range}}', { range: comparisonRange })}
                </span>
              )}
            </div>
          )
        )}
      </div>
      <div className="px-[16px] mobile:px-[12px]">
        <div
          title={exactValue}
          className={`${valueSizeClass} mobile:text-[22px] mobile:leading-[28px] font-semibold tracking-tight tabular-nums truncate`}
        >
          {displayValue}
        </div>
      </div>
      {definition && (
        <div className="px-[16px] mobile:px-[12px] pt-[4px] text-[11px] leading-[16px] text-newTableText min-h-[36px]">
          {definition}
        </div>
      )}
      {reported && kpi.sparkline.length > 1 && (
        <div className="mt-[8px] mobile:mt-[4px] px-[4px]">
          <div className="h-[48px] mobile:h-[30px]">
            <AreaChart
              data={kpi.sparkline}
              color={color}
              height={48}
              format={kpi.format === 'percent' ? 'percent' : 'number'}
              dataTable={false}
            />
          </div>
        </div>
      )}
      {unreportedPlatforms.length > 0 && (
        <div className="px-[16px] mobile:px-[12px] pt-[6px] text-[11px] leading-[16px] text-newTableText">
          {t('analytics_not_reported_by', 'Not reported by {{platforms}}', {
            platforms: unreportedPlatforms.join(', '),
          })}
        </div>
      )}
      {footer ? (
        <div className="px-[16px] pb-[14px] mobile:px-[12px] mobile:pb-[10px]">{footer}</div>
      ) : (
        <div className="px-[16px] pb-[14px] mobile:pb-[10px]" />
      )}
    </div>
  );
};
