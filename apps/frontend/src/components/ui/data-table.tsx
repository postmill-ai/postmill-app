'use client';

import React, { FC, useCallback, useMemo } from 'react';
import clsx from 'clsx';
import { EmptyState } from './empty-state';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';

export interface Column<T> {
  key: string;
  header: string;
  align?: 'left' | 'right' | 'center';
  width?: string;
  sortable?: boolean;
  render?: (item: T) => React.ReactNode;
}

interface DataTableProps<T> {
  columns: Column<T>[];
  data: T[];
  keyExtractor: (item: T) => string;
  loading?: boolean;
  error?: Error | null;
  onRetry?: () => void;
  sortKey?: string;
  sortDir?: 'asc' | 'desc';
  onSort?: (key: string, dir: 'asc' | 'desc') => void;
  selectedIds?: string[];
  onSelectionChange?: (ids: string[]) => void;
  /**
   * Per-row predicate for offering selection. Rows that return false render no
   * checkbox and are skipped by Select all; omit the prop to keep every row
   * selectable.
   */
  isSelectable?: (item: T) => boolean;
  page?: number;
  total?: number;
  limit?: number;
  onPageChange?: (page: number) => void;
  emptyState?: { icon?: React.ReactNode; title: string; description?: string; action?: React.ReactNode };
  onRowClick?: (item: T) => void;
  className?: string;
  /**
   * Extra `<tr>`s rendered above `data` — for rows of a different kind that must
   * stay outside selection and sorting (e.g. folders above files). Their
   * presence also suppresses the empty state.
   */
  leadingRows?: React.ReactNode;
  /**
   * Extra props spread onto each data `<tr>` — e.g. context-menu and long-press
   * handlers that need the whole row, not a single cell.
   */
  rowProps?: (item: T) => Record<string, unknown>;
}

export const StatusPill: FC<{
  status: 'green' | 'blue' | 'amber' | 'red';
  label: string;
}> = ({ status, label }) => {
  const colors: Record<string, string> = {
    green: 'bg-green-500/10 text-green-700 dark:text-green-400',
    blue: 'bg-blue-500/10 text-blue-700 dark:text-blue-400',
    amber: 'bg-amber-500/10 text-amber-700 dark:text-amber-400',
    red: 'bg-red-500/10 text-red-700 dark:text-red-400',
  };
  return (
    <span className={clsx('inline-flex items-center px-[8px] py-[2px] text-[12px] rounded-full font-medium', colors[status])}>
      {label}
    </span>
  );
};

export const AvatarCell: FC<{
  src?: string;
  name: string;
  subtitle?: string;
  size?: number;
}> = ({ src, name, subtitle, size = 28 }) => {
  return (
    <div className="flex items-center gap-[8px]">
      {src ? (
        // eslint-disable-next-line @next/next/no-img-element -- external avatar
        <img src={src} alt="" className="rounded-full object-cover" style={{ width: size, height: size }} />
      ) : (
        <div
          className="rounded-full bg-newTableHeader flex items-center justify-center text-[12px] font-medium text-newTableText"
          style={{ width: size, height: size }}
        >
          {name.charAt(0).toUpperCase()}
        </div>
      )}
      <div className="flex flex-col">
        <span className="text-[13px] text-textColor">{name}</span>
        {subtitle && <span className="text-[11px] text-newTableText">{subtitle}</span>}
      </div>
    </div>
  );
};

const SortIcon: FC<{ active: boolean; direction: 'asc' | 'desc' }> = ({ active, direction }) => (
  <svg
    width="10"
    height="12"
    viewBox="0 0 10 12"
    fill="none"
    aria-hidden="true"
    className={clsx('ml-[4px] shrink-0', active ? 'text-btnText' : 'text-newTableText/40')}
  >
    <path d="M5 1L9 5H1L5 1Z" fill="currentColor" opacity={!active || direction === 'asc' ? 1 : 0.3} />
    <path d="M5 11L1 7H9L5 11Z" fill="currentColor" opacity={!active || direction === 'desc' ? 1 : 0.3} />
  </svg>
);

export function DataTable<T>({
  columns,
  data,
  keyExtractor,
  loading,
  error,
  onRetry,
  sortKey,
  sortDir = 'desc',
  onSort,
  selectedIds = [],
  onSelectionChange,
  isSelectable,
  page,
  total,
  limit = 10,
  onPageChange,
  emptyState,
  onRowClick,
  className,
  leadingRows,
  rowProps,
}: DataTableProps<T>) {
  const t = useT();
  const totalPages = total !== undefined ? Math.ceil(total / limit) : 0;

  const selectableData = useMemo(
    () => (isSelectable ? data.filter((item) => isSelectable(item)) : data),
    [data, isSelectable],
  );

  const allSelected = useMemo(() => {
    if (!selectableData.length) return false;
    return selectableData.every((item) => selectedIds.includes(keyExtractor(item)));
  }, [selectableData, selectedIds, keyExtractor]);

  const handleSelectAll = useCallback(() => {
    if (!onSelectionChange) return;
    if (allSelected) {
      onSelectionChange([]);
    } else {
      onSelectionChange(selectableData.map((item) => keyExtractor(item)));
    }
  }, [onSelectionChange, allSelected, selectableData, keyExtractor]);

  const handleSelect = useCallback(
    (id: string) => {
      if (!onSelectionChange) return;
      if (selectedIds.includes(id)) {
        onSelectionChange(selectedIds.filter((sid) => sid !== id));
      } else {
        onSelectionChange([...selectedIds, id]);
      }
    },
    [onSelectionChange, selectedIds],
  );

  const handleSort = useCallback(
    (key: string) => {
      if (!onSort) return;
      if (sortKey === key) {
        onSort(key, sortDir === 'asc' ? 'desc' : 'asc');
      } else {
        onSort(key, 'asc');
      }
    },
    [onSort, sortKey, sortDir],
  );

  if (loading) {
    return (
      <div className={clsx('bg-newBgColorInner border border-newTableBorder rounded-[12px] overflow-hidden', className)}>
        <div className="animate-pulse flex flex-col">
          <div className="flex gap-[12px] py-[14px] px-[16px] bg-newTableHeader">
            {onSelectionChange && <div className="w-[40px]" />}
            {columns.map((col) => (
              <div key={col.key} className="h-[12px] bg-newTableBorder rounded-[4px] flex-1" />
            ))}
          </div>
          {Array.from({ length: 5 }).map((_, i) => (
            <div
              key={i}
              className="flex gap-[12px] py-[14px] px-[16px] border-b border-newTableBorder/60 last:border-b-0"
            >
              {onSelectionChange && <div className="w-[40px]" />}
              {columns.map((col) => (
                <div
                  key={col.key}
                  className="h-[12px] bg-newTableHeader rounded-[4px] flex-1"
                  style={{ opacity: 1 - i * 0.15 }}
                />
              ))}
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div
        className={clsx(
          'bg-newBgColorInner border border-newTableBorder rounded-[12px] p-[32px] flex flex-col items-center gap-[12px] text-center',
          className,
        )}
      >
        <div className="text-(--negative,#f97066) text-[14px]">{t('failed_to_load_data', 'Failed to load data')}</div>
        {error.message && <div className="text-[12px] text-newTableText">{error.message}</div>}
        {onRetry && (
          <button
            onClick={onRetry}
            className="px-[12px] py-[6px] text-[12px] rounded-[6px] bg-newTableHeader border border-newTableBorder hover:border-newTableText/30 transition-colors"
          >
            {t('try_again', 'Try again')}
          </button>
        )}
      </div>
    );
  }

  // `leadingRows` are real content, so a table with folders but no files must
  // still render rather than claiming it is empty.
  if (!data.length && !leadingRows) {
    return (
      <div className={clsx(className)}>
        <EmptyState
          icon={emptyState?.icon}
          title={emptyState?.title || t('no_data', 'No data')}
          description={emptyState?.description}
          action={emptyState?.action}
        />
      </div>
    );
  }

  const displayTotal = total ?? data.length;
  const startItem = page !== undefined ? (page - 1) * limit + 1 : 1;
  const endItem = page !== undefined ? Math.min(page * limit, displayTotal) : displayTotal;
  const hasPrevPage = page !== undefined ? page > 1 : false;
  const hasNextPage = page !== undefined ? page < totalPages : false;

  return (
    <div className={clsx('bg-newBgColorInner border border-newTableBorder rounded-[12px] overflow-hidden', className)}>
      <div className="overflow-x-auto">
        {/* On mobile (<=1025px, the app-wide breakpoint) the table reflows to stacked
            cards: the header row is hidden and each cell shows its column label inline
            (via data-label + the before: pseudo on the td below). */}
        <table className="w-full border-collapse mobile:block">
          <thead className="mobile:hidden">
            <tr className="bg-newTableHeader">
              {onSelectionChange && (
                <th className="w-[40px] py-[14px] px-[16px] text-left">
                  {selectableData.length > 0 && (
                    <input
                      type="checkbox"
                      aria-label={t('select_all_rows', 'Select all rows')}
                      checked={allSelected}
                      onChange={handleSelectAll}
                      className="w-[16px] h-[16px] rounded-[4px] accent-btnPrimary cursor-pointer"
                    />
                  )}
                </th>
              )}
              {columns.map((col) => {
                const active = sortKey === col.key;
                const alignment = clsx(
                  col.align === 'right'
                    ? 'justify-end text-right'
                    : col.align === 'center'
                      ? 'justify-center text-center'
                      : 'justify-start text-left',
                );
                return (
                  <th
                    key={col.key}
                    className={clsx(
                      'text-[12px] font-medium text-newTableText uppercase tracking-wide',
                      col.align === 'right'
                        ? 'text-right'
                        : col.align === 'center'
                          ? 'text-center'
                          : 'text-left',
                    )}
                    style={col.width ? { width: col.width } : undefined}
                    aria-sort={
                      col.sortable
                        ? active
                          ? sortDir === 'asc'
                            ? 'ascending'
                            : 'descending'
                          : 'none'
                        : undefined
                    }
                  >
                    {col.sortable ? (
                      <button
                        type="button"
                        onClick={() => handleSort(col.key)}
                        className={clsx(
                          'flex w-full items-center gap-[2px] py-[14px] px-[16px] text-inherit uppercase tracking-wide select-none',
                          'hover:text-textColor transition-colors',
                          'focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-btnPrimary',
                          alignment,
                        )}
                      >
                        {col.header}
                        <SortIcon active={active} direction={sortDir} />
                      </button>
                    ) : (
                      <div className={clsx('flex items-center gap-[2px] py-[14px] px-[16px]', alignment)}>
                        {col.header}
                      </div>
                    )}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody className="mobile:block">
            {leadingRows}
            {data.map((item) => {
              const id = keyExtractor(item);
              const isSelected = selectedIds.includes(id);
              return (
                <tr
                  key={id}
                  {...(rowProps?.(item) ?? {})}
                  className={clsx(
                    'border-b border-newTableBorder/60 last:border-b-0 hover:bg-boxHover transition-colors',
                    'mobile:flex mobile:flex-col mobile:gap-[6px] mobile:p-[14px] mobile:rounded-[10px] mobile:border mobile:border-newTableBorder mobile:mb-[10px] mobile:last:mb-0',
                    isSelected && 'bg-btnPrimary/5',
                    onRowClick && 'cursor-pointer',
                  )}
                  onClick={() => onRowClick?.(item)}
                >
                  {onSelectionChange && (
                    <td className="py-[14px] px-[16px] mobile:hidden" onClick={(e) => e.stopPropagation()}>
                      {(!isSelectable || isSelectable(item)) && (
                        <input
                          type="checkbox"
                          aria-label={t('select_row', 'Select row')}
                          checked={isSelected}
                          onChange={() => handleSelect(id)}
                          className="w-[16px] h-[16px] rounded-[4px] accent-btnPrimary cursor-pointer"
                        />
                      )}
                    </td>
                  )}
                  {columns.map((col) => (
                    <td
                      key={col.key}
                      data-label={typeof col.header === 'string' ? col.header : undefined}
                      className={clsx(
                        'py-[14px] px-[16px] text-[13px]',
                        // Phone card layout: label (from data-label) on the left, value on the right.
                        'mobile:flex mobile:items-center mobile:justify-between mobile:gap-[12px] mobile:py-[4px] mobile:px-0',
                        'mobile:before:content-[attr(data-label)] mobile:before:shrink-0 mobile:before:text-[11px] mobile:before:font-medium mobile:before:uppercase mobile:before:tracking-wide mobile:before:text-newTableText',
                        col.align === 'right'
                          ? 'text-right tabular-nums mobile:text-right'
                          : col.align === 'center'
                            ? 'text-center mobile:text-right'
                            : 'text-left',
                      )}
                    >
                      {col.render ? col.render(item) : (item as any)[col.key] ?? '—'}
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {total !== undefined && totalPages > 1 && (
        <div className="flex items-center justify-between px-[16px] py-[12px] border-t border-newTableBorder/60">
          <div className="text-[12px] text-newTableText">
            {t('data_table_range_of_total', '{{startItem}}–{{endItem}} of {{total}}', { startItem, endItem, total })}
          </div>
          <div className="flex items-center gap-[8px]">
            <button
              disabled={!hasPrevPage}
              onClick={() => onPageChange?.(page! - 1)}
              className="px-[8px] py-[4px] text-[12px] rounded-[6px] bg-newTableHeader border border-newTableBorder disabled:opacity-30 hover:border-newTableText/30 transition-colors"
            >
              {t('previous', 'Previous')}
            </button>
            <button
              disabled={!hasNextPage}
              onClick={() => onPageChange?.(page! + 1)}
              className="px-[8px] py-[4px] text-[12px] rounded-[6px] bg-newTableHeader border border-newTableBorder disabled:opacity-30 hover:border-newTableText/30 transition-colors"
            >
              {t('next', 'Next')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
