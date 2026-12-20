'use client';

import React, {
  FC,
  ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import clsx from 'clsx';
import useCookie from 'react-use-cookie';
import { DropdownArrowIcon } from '@postmill-ai/frontend/components/ui/icons';

// A single row inside a ToolbarDropdown. It renders one of the existing composer
// toolbar icon-buttons (`children`) unchanged — the `.tb-menu-item` rule in
// global.scss stretches that button's clickable box to fill the row, and the
// label below is overlaid with pointer-events-none so clicking anywhere on the
// row hits the button's native handler. Set `nested` for buttons wrapped in a
// `<div className="relative">` (all the AI buttons), whose clickable box sits
// one level deeper.
export const MenuItem: FC<{
  label: ReactNode;
  nested?: boolean;
  children: ReactNode;
}> = ({ label, nested, children }) => {
  return (
    <div
      className="tb-menu-item rounded-[6px] hover:bg-newBgColor"
      data-nested={nested ? 'true' : undefined}
    >
      {children}
      <span className="absolute inset-s-[40px] top-1/2 -translate-y-1/2 pointer-events-none text-[13px] font-[500] text-textColor whitespace-nowrap">
        {label}
      </span>
    </div>
  );
};

// A compact toolbar pill that collapses a group of buttons into an upward-opening
// popover (matches the Insert Media / Design Media pill styling). Used to group
// the AI tools and the text-formatting buttons so the composer toolbar stops
// wrapping into multiple ragged rows on narrow widths.
const MENU_WIDTH = 210;

export const ToolbarDropdown: FC<{
  label: string;
  icon: ReactNode;
  children: ReactNode;
  width?: number;
  // Release keeps the menu open when a picker needs to apply several marks in
  // a row (e.g. the text-style picker); every other toolbar menu closes on
  // select.
  closeOnSelect?: boolean;
}> = ({ label, icon, children, width = MENU_WIDTH, closeOnSelect = true }) => {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; bottom: number } | null>(null);
  // Portaled to <body>, outside the app's `.dark`/`.light` theme wrapper, so
  // stamp the current mode onto the popover for the CSS vars to resolve.
  const [mode] = useCookie('mode', 'dark');
  const triggerRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  // The toolbar row is a horizontal-scroll container (overflow-x forces
  // overflow-y:auto), which would clip an in-flow popover. Portal it to <body>
  // with fixed positioning above the trigger so no ancestor overflow clips it.
  const place = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8));
    setPos({ left, bottom: window.innerHeight - r.top + 8 });
  }, [width]);

  const close = useCallback(() => {
    triggerRef.current?.querySelector('button')?.focus();
    setOpen(false);
  }, []);

  const getMenuItems = useCallback(() => {
    const menu = popoverRef.current;
    if (!menu) return [];
    const items = Array.from(
      menu.querySelectorAll<HTMLElement>(
        '.tb-menu-item > button:not([disabled]), .tb-menu-item[data-nested="true"] > div > button:not([disabled])'
      )
    );
    for (const item of items) {
      item.setAttribute('role', 'menuitem');
      item.tabIndex = -1;
    }
    return items;
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    const first = getMenuItems()[0];
    if (!first) return;
    first.tabIndex = 0;
    first.focus();
  }, [open, getMenuItems]);

  const toggle = useCallback(() => {
    setOpen((o) => {
      if (!o) place();
      return !o;
    });
  }, [place]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        triggerRef.current?.contains(target) ||
        popoverRef.current?.contains(target)
      ) {
        return;
      }
      setOpen(false);
    };
    const onReflow = () => setOpen(false);
    const onScroll = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && popoverRef.current?.contains(target)) {
        return;
      }
      place();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        close();
      }
    };
    document.addEventListener('mousedown', onDown);
    // Capture phase: the modal's Escape hotkey is a document bubble listener
    // registered when the modal mounts. A bubble listener here would run after
    // it (the menu's listener registers later), so the modal would close before
    // this handler could prevent the event. Capturing runs first and marks the
    // event handled wherever focus is, including outside the portaled menu.
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onReflow);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', onReflow);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [open, place, close]);

  return (
    <div ref={triggerRef} className="relative shrink-0">
      <button
        type="button"
        onClick={toggle}
        aria-label={label}
        aria-expanded={open}
        aria-haspopup="menu"
        className={clsx(
          'cursor-pointer h-[30px] rounded-[6px] justify-center items-center flex px-[8px] gap-[6px] select-none',
          open ? 'bg-newBgColor' : 'bg-newColColor'
        )}
      >
        <span className="flex items-center">{icon}</span>
        <span className="text-[10px] font-[600] whitespace-nowrap">{label}</span>
        <DropdownArrowIcon rotated={open} />
      </button>
      {open &&
        pos &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={popoverRef}
            role="menu"
            aria-label={label}
            tabIndex={-1}
            onClick={closeOnSelect ? close : undefined}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                close();
                return;
              }
              const items = getMenuItems();
              const current = items.indexOf(document.activeElement as HTMLElement);
              let next: number | undefined;
              if (event.key === 'ArrowDown') next = (current + 1 + items.length) % items.length;
              if (event.key === 'ArrowUp') next = (current - 1 + items.length) % items.length;
              if (event.key === 'Home') next = 0;
              if (event.key === 'End') next = items.length - 1;
              if (next === undefined || !items.length) return;
              event.preventDefault();
              for (const item of items) item.tabIndex = -1;
              items[next].tabIndex = 0;
              items[next].focus();
            }}
            style={{
              position: 'fixed',
              left: pos.left,
              bottom: pos.bottom,
              width,
              maxHeight: Math.max(0, window.innerHeight - pos.bottom - 8),
            }}
            className={clsx(
              mode,
              'z-400 bg-newBgColorInner text-textColor menu-shadow rounded-[8px] p-[6px] flex flex-col gap-px overflow-y-auto'
            )}
          >
            {children}
          </div>,
          document.body
        )}
    </div>
  );
};

export const SparkleIcon: FC = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
    <path
      d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z"
      fill="currentColor"
    />
    <path d="M19 14l.9 2.1L22 17l-2.1.9L19 20l-.9-2.1L16 17l2.1-.9L19 14z" fill="currentColor" />
  </svg>
);
