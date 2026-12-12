'use client';

import { KeyboardEvent, ReactNode, useState } from 'react';

interface UseChartKeyboardOptions<T> {
  items: T[];
  /** Readable description of one item, announced as the selection moves. */
  describe: (item: T) => string;
  /** Drill-down for the focused item (Enter/Space). */
  onActivate?: (item: T) => void;
}

interface UseChartKeyboardResult {
  onFocus: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLCanvasElement>) => void;
  liveRegion: ReactNode;
}

/**
 * Keyboard equivalent for a pointer-only chart drill-down. The canvas is a
 * single tab stop; arrow keys/Home/End move a logical selection and Enter or
 * Space activates it, mirroring a click on the corresponding point or bar. The
 * selection is announced through an aria-live region because canvas pixels are
 * invisible to assistive technology.
 */
export function useChartKeyboard<T>({
  items,
  describe,
  onActivate,
}: UseChartKeyboardOptions<T>): UseChartKeyboardResult {
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const [announcement, setAnnouncement] = useState('');

  const announce = (index: number) => {
    const item = items[index];
    if (item !== undefined) setAnnouncement(describe(item));
  };

  const onFocus = () => {
    if (!items.length) return;
    const index =
      activeIndex !== null && activeIndex < items.length ? activeIndex : 0;
    setActiveIndex(index);
    announce(index);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLCanvasElement>) => {
    if (!items.length) return;
    const current = activeIndex ?? 0;
    let next = current;

    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      next = Math.min(current + 1, items.length - 1);
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      next = Math.max(current - 1, 0);
    } else if (event.key === 'Home') {
      next = 0;
    } else if (event.key === 'End') {
      next = items.length - 1;
    } else if (event.key === 'Enter' || event.key === ' ') {
      if (onActivate) {
        event.preventDefault();
        onActivate(items[current]);
      }
      return;
    } else {
      return;
    }

    event.preventDefault();
    setActiveIndex(next);
    announce(next);
  };

  return {
    onFocus,
    onKeyDown,
    liveRegion: (
      <span className="sr-only" role="status" aria-live="polite">
        {announcement}
      </span>
    ),
  };
}
