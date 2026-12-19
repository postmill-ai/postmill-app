'use client';

import { FC, ReactNode, useId, useState } from 'react';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';

export interface ChartTableAction {
  /** Accessible action name — say what the action opens, not just "Open". */
  label: string;
  onClick: () => void;
}

export interface ChartTableRow {
  /** Row header — the date, label or slot the values belong to. */
  label: string;
  values: string[];
  /** Optional drill-down exposed to keyboard and screen-reader users. */
  action?: ChartTableAction;
}

interface ChartDataTableProps {
  /**
   * The chart canvas. It fills the flex-1 plot area and the data table overlays
   * that area when opened, so the caller's fixed-height box never grows. Omit
   * children (Best Time) to render the table in normal document flow.
   */
  children?: ReactNode;
  /** Describes the table for screen readers; not shown visually. */
  caption: string;
  /** Header for the first (row-label) column. */
  labelHeader: string;
  columns: string[];
  rows: ChartTableRow[];
  /**
   * Render a "View data table" disclosure. When closed the table stays in the
   * accessibility tree (visually hidden) so screen-reader users always get the
   * values; opening it makes the values and drill-downs visible to keyboard
   * users too.
   */
  showToggle?: boolean;
  /** Localized disclosure labels; English defaults for chart internals. */
  toggleLabels?: { show: string; hide: string };
  /** Localized header for the action column (only used when a row has one). */
  actionsLabel?: string;
  className?: string;
}

const toggleClassName =
  'text-[12px] text-newTableText underline-offset-2 hover:text-textColor hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent/60 rounded-[2px]';

/**
 * The accessible equivalent of a canvas chart: a real table of the plotted
 * values, with one keyboard-operable control per pointer-only drill-down.
 * Every chart renders this alongside its canvas so no value or drill-down is
 * available only through colour, hover, or a mouse click.
 *
 * Layout: when a canvas child is given, the root fills the caller's sized chart
 * box. The canvas sits in the flex-1 plot area and the disclosure line comes out
 * of that height instead of overflowing it; the opened table is an overlay
 * inside the plot area, so it scrolls within the box rather than pushing later
 * content down. Without a canvas child (the Best Time table) it stays in flow.
 */
export const ChartDataTable: FC<ChartDataTableProps> = ({
  children,
  caption,
  labelHeader,
  columns,
  rows,
  showToggle = true,
  toggleLabels,
  actionsLabel,
  className,
}) => {
  const t = useT();
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const hasActions = rows.some((row) => row.action);
  const showLabel = toggleLabels?.show ?? t('chart_data_table_show', 'View data table');
  const hideLabel = toggleLabels?.hide ?? t('chart_data_table_hide', 'Hide data table');
  const actionsHeader = actionsLabel ?? t('chart_actions_column', 'Actions');
  // While the table is visually hidden it stays in the accessibility tree, but
  // its action buttons must not become invisible tab stops for sighted users.
  const actionsTabbable = open || !showToggle;

  const table = (
    <table className="w-full border-collapse text-[12px]">
      <caption className="sr-only">{caption}</caption>
      <thead>
        <tr>
          <th
            scope="col"
            className="border-b border-newTableBorder px-[8px] py-[6px] text-start font-medium text-newTableText"
          >
            {labelHeader}
          </th>
          {columns.map((column) => (
            <th
              key={column}
              scope="col"
              className="border-b border-newTableBorder px-[8px] py-[6px] text-start font-medium text-newTableText"
            >
              {column}
            </th>
          ))}
          {hasActions && (
            <th
              scope="col"
              className="border-b border-newTableBorder px-[8px] py-[6px] text-start font-medium text-newTableText"
            >
              <span className="sr-only">{actionsHeader}</span>
            </th>
          )}
        </tr>
      </thead>
      <tbody>
        {rows.map((row, index) => (
          <tr key={`${row.label}-${index}`}>
            <th
              scope="row"
              className="border-b border-newTableBorder px-[8px] py-[6px] text-start font-normal text-textColor"
            >
              {row.label}
            </th>
            {row.values.map((value, valueIndex) => (
              <td
                key={valueIndex}
                className="border-b border-newTableBorder px-[8px] py-[6px] text-start tabular-nums text-newTableText"
              >
                {value}
              </td>
            ))}
            {hasActions && (
              <td className="border-b border-newTableBorder px-[8px] py-[6px] text-start">
                {row.action && (
                  <button
                    type="button"
                    tabIndex={actionsTabbable ? 0 : -1}
                    onClick={row.action.onClick}
                    className="underline underline-offset-2 text-btnPrimaryAccent hover:text-textColor focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent/60 rounded-[2px]"
                  >
                    {row.action.label}
                  </button>
                )}
              </td>
            )}
          </tr>
        ))}
      </tbody>
    </table>
  );

  const toggle = showToggle && (
    <button
      type="button"
      aria-expanded={open}
      aria-controls={panelId}
      onClick={() => setOpen((value) => !value)}
      className={`mt-[8px] ${toggleClassName}`}
    >
      {open ? hideLabel : showLabel}
    </button>
  );

  if (!children) {
    return (
      <div className={className}>
        {toggle}
        <div
          id={panelId}
          className={open ? 'mt-[8px] overflow-x-auto' : 'sr-only'}
        >
          {table}
        </div>
      </div>
    );
  }

  return (
    <div className={`flex h-full min-h-0 w-full flex-col ${className ?? ''}`}>
      {/* Keep the disclosure before the panel in DOM/tab order so Tab enters the
          opened table's row actions; CSS order keeps it below the plot visually. */}
      {showToggle && <div className="order-2 shrink-0">{toggle}</div>}
      <div className="order-1 relative min-h-0 w-full flex-1">
        {children}
        <div
          id={panelId}
          className={
            open
              ? 'absolute inset-0 z-10 overflow-auto rounded-[8px] border border-newTableBorder bg-newBgColorInner p-[8px]'
              : 'sr-only'
          }
        >
          {table}
        </div>
      </div>
    </div>
  );
};
