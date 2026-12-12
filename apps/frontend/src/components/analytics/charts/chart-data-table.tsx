'use client';

import { FC, useId, useState } from 'react';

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

/**
 * The accessible equivalent of a canvas chart: a real table of the plotted
 * values, with one keyboard-operable control per pointer-only drill-down.
 * Every chart renders this alongside its canvas so no value or drill-down is
 * available only through colour, hover, or a mouse click.
 */
export const ChartDataTable: FC<ChartDataTableProps> = ({
  caption,
  labelHeader,
  columns,
  rows,
  showToggle = true,
  toggleLabels = { show: 'View data table', hide: 'Hide data table' },
  actionsLabel = 'Actions',
  className,
}) => {
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const hasActions = rows.some((row) => row.action);

  return (
    <div className={className}>
      {showToggle && (
        <button
          type="button"
          aria-expanded={open}
          aria-controls={panelId}
          onClick={() => setOpen((value) => !value)}
          className="mt-[8px] text-[12px] text-newTableText underline-offset-2 hover:text-textColor hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent/60 rounded-[2px]"
        >
          {open ? toggleLabels.hide : toggleLabels.show}
        </button>
      )}
      <div
        id={panelId}
        className={open ? 'mt-[8px] overflow-x-auto' : 'sr-only'}
      >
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
                  <span className="sr-only">{actionsLabel}</span>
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
      </div>
    </div>
  );
};
