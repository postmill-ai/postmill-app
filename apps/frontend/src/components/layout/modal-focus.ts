'use client';

import { useEffect, useRef } from 'react';

const FOCUSABLE_SELECTORS =
  'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

export function useModalFocusTrap(enabled: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const focusableRef = useRef<HTMLElement[]>([]);
  const firstRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!enabled) return;
    const container = ref.current;
    if (!container) return;

    const updateFocusable = () => {
      const focusable = Array.from(
        container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTORS)
      ).filter(
        (el) =>
          !(el as HTMLButtonElement | HTMLInputElement).disabled &&
          el.offsetParent !== null
      );
      focusableRef.current = focusable;
      firstRef.current = focusable[0] ?? container;
    };

    updateFocusable();
    const previouslyFocused = document.activeElement as HTMLElement | null;

    firstRef.current?.focus();

    const handler = (e: KeyboardEvent) => {
      const focusable = focusableRef.current;
      if (e.key !== 'Tab') return;
      if (focusable.length === 0) {
        e.preventDefault();
        container.focus();
        return;
      }

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (document.activeElement === container) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };

    container.addEventListener('keydown', handler);

    const observer = new MutationObserver(updateFocusable);
    observer.observe(container, {
      childList: true,
      subtree: true,
      attributes: true,
    });

    return () => {
      container.removeEventListener('keydown', handler);
      observer.disconnect();
      previouslyFocused?.focus();
    };
  }, [enabled]);

  return ref;
}
