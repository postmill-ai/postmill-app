'use client';

import { FC, ReactNode, useEffect, useRef, useState } from 'react';
import clsx from 'clsx';

export type KebabMenuItem =
  | { divider: true }
  /**
   * Non-interactive group label, for menus long enough to need scanning — e.g.
   * the `/media` overflow, which can hold 40+ studios grouped by section.
   */
  | { header: ReactNode }
  | {
      divider?: false;
      header?: undefined;
      label: ReactNode;
      ariaLabel?: string;
      onClick?: () => void;
      /** Render as a link (e.g. a download) instead of a button. */
      href?: string;
      download?: boolean;
      danger?: boolean;
    };

interface KebabMenuProps {
  items: KebabMenuItem[];
  ariaLabel: string;
  /** Menu edge alignment relative to the trigger. */
  align?: 'left' | 'right';
  /** Menu width in px. */
  width?: number;
  /** When the trigger sits inside a clickable parent (e.g. a card <Link>),
   *  cancel that parent's click/navigation. */
  insideLink?: boolean;
  /** Highlight the trigger in the accent colour (e.g. when a hidden item is "active"). */
  active?: boolean;
  className?: string;
  /** Trigger button size in px (square). Default 28. */
  size?: number;
  /** Extra classes for the trigger button (e.g. `text-white!` on a coloured bar). */
  triggerClassName?: string;
  /** Extra data attributes for the trigger button (e.g. preflight focus hooks). */
  triggerDataAttributes?: Record<string, string | undefined>;
  /**
   * Replaces the kebab icon — e.g. a labelled "New Design" button. `size` and
   * the icon-button styling are skipped, so `triggerClassName` owns the look.
   */
  /** Open above the trigger for controls pinned to the bottom of the viewport. */
  openDirection?: 'up' | 'down';
  trigger?: ReactNode;
}

const KebabIcon = (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <circle cx="12" cy="5" r="1.6" />
    <circle cx="12" cy="12" r="1.6" />
    <circle cx="12" cy="19" r="1.6" />
  </svg>
);

const itemCls =
  'w-full text-left px-[12px] py-[8px] text-[13px] hover:bg-newTableBorder/40 transition-colors';

export const KebabMenu: FC<KebabMenuProps> = ({
  items,
  ariaLabel,
  align = 'right',
  width = 176,
  insideLink = false,
  active = false,
  className,
  size = 28,
  triggerClassName,
  openDirection = 'down',
  triggerDataAttributes,
  trigger,
}) => {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const initialFocus = useRef<'first' | 'last'>('first');

  const menuItems = () => Array.from(
    menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') || []
  );

  const closeAndFocusTrigger = () => {
    setOpen(false);
    triggerRef.current?.focus();
  };

  useEffect(() => {
    if (!open) return;
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') || []
    );
    (initialFocus.current === 'first' ? items[0] : items[items.length - 1])?.focus();
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const onMenuKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeAndFocusTrigger();
      return;
    }
    // Tab closes without preventDefault: items are tabIndex={-1}, so focus
    // falls through to the next control instead of the open menu overlaying it.
    if (e.key === 'Tab') {
      setOpen(false);
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
    e.preventDefault();
    const items = menuItems();
    if (!items.length) return;
    const current = items.indexOf(document.activeElement as HTMLElement);
    const next = e.key === 'Home'
      ? 0
      : e.key === 'End'
        ? items.length - 1
        : e.key === 'ArrowDown'
          ? (current + 1 + items.length) % items.length
          : (current - 1 + items.length) % items.length;
    items[next]?.focus();
  };

  const cancel = (e: React.MouseEvent) => {
    if (insideLink) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  return (
    <div className={clsx('relative shrink-0', className)} ref={ref}>
      <button
        ref={triggerRef}
        type="button"
        aria-label={ariaLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        {...triggerDataAttributes}
        onClick={(e) => {
          cancel(e);
          initialFocus.current = 'first';
          setOpen((v) => !v);
        }}
        onKeyDown={(e) => {
          if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
          e.preventDefault();
          initialFocus.current = e.key === 'ArrowDown' ? 'first' : 'last';
          setOpen(true);
        }}
        style={trigger ? undefined : { width: size, height: size }}
        className={clsx(
          'flex items-center justify-center rounded-[6px] transition-colors',
          !trigger && 'hover:bg-newTableBorder/40',
          !trigger && (active ? 'text-btnPrimaryAccent' : 'text-newTableText hover:text-textColor'),
          triggerClassName
        )}
      >
        {trigger ?? KebabIcon}
      </button>
      {open && (
        <div
          ref={menuRef}
          role="menu"
          tabIndex={-1}
          onKeyDown={onMenuKeyDown}
          style={{ width }}
          className={clsx(
            // Capped and scrollable: a grouped overflow menu can hold 40+ entries,
            // which would otherwise run straight off the bottom of a phone.
            'absolute z-50 py-[4px] bg-newBgColorInner border border-newTableBorder rounded-[8px] shadow-lg max-h-[70vh] overflow-y-auto',
            openDirection === 'up'
              ? 'bottom-[calc(100%+4px)]'
              : 'top-[calc(100%+4px)]',
            align === 'right' ? 'right-0' : 'left-0'
          )}
        >
          {items.map((item, i) => {
            if ('divider' in item && item.divider) {
              return <div key={`d-${i}`} className="my-[4px] border-t border-newTableBorder" />;
            }
            if ('header' in item && item.header !== undefined) {
              return (
                <div
                  key={`h-${i}`}
                  className="px-[12px] pt-[8px] pb-[4px] text-[10px] font-semibold uppercase tracking-wider text-newTableText select-none"
                >
                  {item.header}
                </div>
              );
            }
            const it = item as Exclude<KebabMenuItem, { divider: true } | { header: ReactNode }>;
            const cls = clsx(itemCls, it.danger ? 'text-red-700 dark:text-red-400 hover:bg-red-500/10' : 'text-textColor');
            const itemKey = `item-${i}`;
            if (it.href) {
              return (
                <a
                  key={itemKey}
                  role="menuitem"
                  tabIndex={-1}
                  href={it.href}
                  aria-label={it.ariaLabel}
                  download={it.download}
                  onClick={(e) => {
                    if (insideLink) e.stopPropagation();
                    closeAndFocusTrigger();
                    it.onClick?.();
                  }}
                  className={clsx(cls, 'block')}
                >
                  {it.label}
                </a>
              );
            }
            return (
              <button
                key={itemKey}
                type="button"
                role="menuitem"
                aria-label={it.ariaLabel}
                tabIndex={-1}
                onClick={(e) => {
                  cancel(e);
                  closeAndFocusTrigger();
                  it.onClick?.();
                }}
                className={cls}
              >
                {it.label}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};
