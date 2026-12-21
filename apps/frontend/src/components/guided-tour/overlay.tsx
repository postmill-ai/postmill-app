'use client';

import { FC, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '@postmill-ai/react/form/button';
import { Checkbox } from '@postmill-ai/react/form/checkbox';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { GuidedTourDefinition, GuidedTourStep } from './types';

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface Geometry {
  target: Rect;
  card: Rect;
}

const FOCUSABLE =
  'a[href], button:not([disabled]), [role="checkbox"]:not([aria-disabled="true"]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

const clamp = (value: number, min: number, max: number) =>
  Math.min(Math.max(value, min), Math.max(min, max));

const isVisibleElement = (element: HTMLElement) => {
  if (element.hidden || element.closest('[hidden], [aria-hidden="true"]')) {
    return false;
  }
  const style = window.getComputedStyle(element);
  if (style.display === 'none' || style.visibility === 'hidden') return false;
  const rect = element.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
};

export const getGuidedTourTarget = (step: GuidedTourStep) => {
  if (typeof document === 'undefined') return null;
  const element = document.querySelector<HTMLElement>(
    `[data-tour="${step.target}"]`
  );
  return element && isVisibleElement(element) ? element : null;
};

/**
 * Dialogs opened from inside a step's target — the channel picker opened from
 * "Edit channels", for example — are absolutely positioned outside the
 * target's layout box. They still belong to the step: the spotlight has to
 * cover them so they stay clickable, and the card has to be placed clear of
 * them instead of underneath their higher stacking order.
 */
export const getGuidedTourTargetDialogs = (target: HTMLElement) =>
  Array.from(target.querySelectorAll<HTMLElement>('[role="dialog"]')).filter(
    (dialog) => isVisibleElement(dialog)
  );

/**
 * Transient UI opened from a step (the channel picker behind "Edit channels",
 * for example) belongs to that step. When the tour leaves the step, commit it
 * through the control the component marks with `data-tour-commit`, so the next
 * step is not covered by a dismissed-but-still-open dialog and the user's draft
 * is preserved instead of silently dropped.
 */
export const commitGuidedTourStep = (target: HTMLElement) => {
  for (const dialog of getGuidedTourTargetDialogs(target)) {
    dialog.querySelector<HTMLElement>('[data-tour-commit]')?.click();
  }
};

export const getGuidedTourTargetBounds = (target: HTMLElement): Rect => {
  const rect = target.getBoundingClientRect();
  let left = rect.left;
  let top = rect.top;
  let right = rect.right;
  let bottom = rect.bottom;
  for (const dialog of getGuidedTourTargetDialogs(target)) {
    const dialogRect = dialog.getBoundingClientRect();
    left = Math.min(left, dialogRect.left);
    top = Math.min(top, dialogRect.top);
    right = Math.max(right, dialogRect.right);
    bottom = Math.max(bottom, dialogRect.bottom);
  }
  return { x: left, y: top, width: right - left, height: bottom - top };
};

export const resolveGuidedTourSteps = (definition: GuidedTourDefinition) =>
  definition.steps.filter((step) => getGuidedTourTarget(step));

const overlaps = (a: Rect, b: Rect) =>
  a.x < b.x + b.width &&
  a.x + a.width > b.x &&
  a.y < b.y + b.height &&
  a.y + a.height > b.y;

const overlapArea = (a: Rect, b: Rect) => {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return width > 0 && height > 0 ? width * height : 0;
};

const cardPosition = (target: Rect, cardWidth: number, cardHeight: number): Rect => {
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const gap = 18;
  const margin = 12;
  const place = (x: number, y: number): Rect => ({
    x: clamp(x, margin, viewportWidth - cardWidth - margin),
    y: clamp(y, margin, viewportHeight - cardHeight - margin),
    width: cardWidth,
    height: cardHeight,
  });
  // Prefer the four sides, then fall back to a corner. Every candidate is
  // measured against the full spotlight, including any dialog opened from the
  // target, so the card never paints under the control the step just opened.
  const candidates = [
    place(target.x, target.y + target.height + gap),
    place(target.x, target.y - cardHeight - gap),
    place(target.x + target.width + gap, target.y),
    place(target.x - cardWidth - gap, target.y),
    place(margin, margin),
    place(viewportWidth - cardWidth - margin, margin),
    place(margin, viewportHeight - cardHeight - margin),
    place(viewportWidth - cardWidth - margin, viewportHeight - cardHeight - margin),
  ];
  return (
    candidates.find((candidate) => !overlaps(candidate, target)) ??
    // A viewport too small for a clear placement still gets the least-covered
    // corner rather than the previous fixed bottom-right slot.
    candidates.reduce((best, candidate) =>
      overlapArea(candidate, target) < overlapArea(best, target)
        ? candidate
        : best
    )
  );
};

export const GuidedTourOverlay: FC<{
  definition: GuidedTourDefinition;
  disabled: boolean;
  onDisableChange: (disabled: boolean) => void;
  onStarted: () => void;
  onClose: () => void;
}> = ({ definition, disabled, onDisableChange, onStarted, onClose }) => {
  const t = useT();
  const [steps] = useState(() => resolveGuidedTourSteps(definition));
  const [currentIndex, setCurrentIndex] = useState(0);
  const [target, setTarget] = useState<HTMLElement | null>(null);
  const [geometry, setGeometry] = useState<Geometry | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const directionRef = useRef<'forward' | 'backward'>('forward');
  const closeRef = useRef(onClose);
  const startedRef = useRef(false);
  const titleId = useId();
  const descriptionId = useId();
  useEffect(() => {
    closeRef.current = onClose;
  }, [onClose]);

  const step = steps[currentIndex];

  useEffect(() => {
    if (!step) {
      closeRef.current();
      return;
    }
    const frame = requestAnimationFrame(() => {
      const nextTarget = getGuidedTourTarget(step);
      if (!nextTarget) {
        if (directionRef.current === 'backward' && currentIndex > 0) {
          setCurrentIndex((index) => index - 1);
        } else if (currentIndex < steps.length - 1) {
          setCurrentIndex((index) => index + 1);
        } else {
          closeRef.current();
        }
        return;
      }
      nextTarget.scrollIntoView({ block: 'center', inline: 'center' });
      setGeometry(null);
      setTarget(nextTarget);
    });
    return () => cancelAnimationFrame(frame);
  }, [currentIndex, step, steps.length]);

  useEffect(() => {
    if (!target || !step) return;
    const update = () => {
      if (!getGuidedTourTarget(step)) {
        setTarget(null);
        const increment = directionRef.current === 'backward' ? -1 : 1;
        let next = currentIndex + increment;
        while (steps[next] && !getGuidedTourTarget(steps[next])) next += increment;
        if (steps[next]) setCurrentIndex(next);
        else closeRef.current();
        return;
      }
      const rect = getGuidedTourTargetBounds(target);
      const padded = {
        x: Math.max(0, rect.x - 8),
        y: Math.max(0, rect.y - 8),
        width: Math.min(window.innerWidth - Math.max(0, rect.x - 8), rect.width + 16),
        height: Math.min(window.innerHeight - Math.max(0, rect.y - 8), rect.height + 16),
      };
      const cardWidth = Math.min(380, window.innerWidth - 24);
      const measuredHeight = cardRef.current?.getBoundingClientRect().height || 260;
      setGeometry({
        target: padded,
        card: cardPosition(padded, cardWidth, measuredHeight),
      });
    };
    const frame = requestAnimationFrame(update);
    // Content loading above the target can move it without resizing it or
    // scrolling (the /posts toolbar settles once the calendar's data arrives),
    // which none of the observers below see. Follow its position each frame.
    let lastBox = '';
    let followFrame = 0;
    const follow = () => {
      const box = target.getBoundingClientRect();
      const key = `${box.x},${box.y},${box.width},${box.height}`;
      if (key !== lastBox) {
        lastBox = key;
        update();
      }
      followFrame = requestAnimationFrame(follow);
    };
    followFrame = requestAnimationFrame(follow);
    const observer =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    observer?.observe(target);
    if (cardRef.current) observer?.observe(cardRef.current);
    // Opening the picker from the target does not resize the target itself,
    // so watch its subtree to pick up the popover and re-place the card.
    let mutationFrame = 0;
    const mutations =
      typeof MutationObserver === 'undefined' ? null : new MutationObserver(() => {
        cancelAnimationFrame(mutationFrame);
        mutationFrame = requestAnimationFrame(update);
      });
    mutations?.observe(target, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'style', 'hidden', 'aria-hidden'],
    });
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    return () => {
      cancelAnimationFrame(frame);
      cancelAnimationFrame(followFrame);
      cancelAnimationFrame(mutationFrame);
      observer?.disconnect();
      mutations?.disconnect();
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
    };
  }, [currentIndex, steps, target, step]);

  useEffect(() => {
    if (!target || startedRef.current) return;
    startedRef.current = true;
    onStarted();
  }, [onStarted, target]);

  const overlayReady = !!target && !!geometry;
  useEffect(() => {
    if (!overlayReady || !target) return;
    const previouslyFocused = document.activeElement as HTMLElement | null;
    const frame = requestAnimationFrame(() => cardRef.current?.focus());
    const focusRoots = () => {
      const roots: HTMLElement[] = [];
      if (cardRef.current) roots.push(cardRef.current);
      // A picker opened from the spotlight is part of the step, not of the
      // dimmed page, so it stays inside the keyboard cycle.
      roots.push(...getGuidedTourTargetDialogs(target));
      return roots;
    };
    const focusable = () =>
      focusRoots().flatMap((root) =>
        Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
          (element) => !element.closest('[hidden]')
        )
      );
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeRef.current();
        return;
      }
      if (event.key !== 'Tab' || !cardRef.current) return;
      const items = focusable();
      if (!items.length) {
        event.preventDefault();
        cardRef.current.focus();
        return;
      }
      const active = document.activeElement as HTMLElement | null;
      const index = active ? items.indexOf(active) : -1;
      event.preventDefault();
      if (index === -1) {
        (event.shiftKey ? items[items.length - 1] : items[0]).focus();
        return;
      }
      const delta = event.shiftKey ? -1 : 1;
      items[(index + delta + items.length) % items.length].focus();
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('keydown', onKeyDown, true);
      if (previouslyFocused?.isConnected) {
        previouslyFocused.focus();
      } else {
        document
          .querySelector<HTMLElement>('[data-tour="account-menu"]')
          ?.focus();
      }
    };
  }, [overlayReady, target]);

  if (!target || !step || !geometry || typeof document === 'undefined') {
    return null;
  }

  const move = (direction: 'forward' | 'backward') => {
    directionRef.current = direction;
    if (target) commitGuidedTourStep(target);
    setTarget(null);
    const increment = direction === 'forward' ? 1 : -1;
    let next = currentIndex + increment;
    while (steps[next] && !getGuidedTourTarget(steps[next])) next += increment;
    if (!steps[next]) {
      if (direction === 'forward') onClose();
      else setCurrentIndex(0);
      return;
    }
    setCurrentIndex(next);
  };

  const { target: spotlight, card } = geometry;
  const targetCenter = {
    x: spotlight.x + spotlight.width / 2,
    y: spotlight.y + spotlight.height / 2,
  };
  const cardCenter = { x: card.x + card.width / 2, y: card.y + card.height / 2 };
  const layer = definition.id === 'designer-start' ? 450 : 150;
  const panels: Rect[] = [
    { x: 0, y: 0, width: window.innerWidth, height: spotlight.y },
    {
      x: 0,
      y: spotlight.y + spotlight.height,
      width: window.innerWidth,
      height: Math.max(0, window.innerHeight - spotlight.y - spotlight.height),
    },
    { x: 0, y: spotlight.y, width: spotlight.x, height: spotlight.height },
    {
      x: spotlight.x + spotlight.width,
      y: spotlight.y,
      width: Math.max(0, window.innerWidth - spotlight.x - spotlight.width),
      height: spotlight.height,
    },
  ];

  return createPortal(
    <>
      {panels.map((panel, index) => (
        <div
          key={index}
          aria-hidden="true"
          className="fixed bg-newBackdrop/60"
          style={{
            zIndex: layer,
            left: panel.x,
            top: panel.y,
            width: panel.width,
            height: panel.height,
          }}
        />
      ))}
      <div
        aria-hidden="true"
        className="fixed pointer-events-none border-2 border-btnPrimary rounded-[12px]"
        style={{
          zIndex: layer + 1,
          left: spotlight.x,
          top: spotlight.y,
          width: spotlight.width,
          height: spotlight.height,
        }}
      />
      <svg
        aria-hidden="true"
        className="fixed inset-0 w-full h-full pointer-events-none text-btnPrimary"
        style={{ zIndex: layer + 1 }}
      >
        <line
          x1={cardCenter.x}
          y1={cardCenter.y}
          x2={targetCenter.x}
          y2={targetCenter.y}
          stroke="currentColor"
          strokeWidth="2"
          strokeDasharray="5 5"
        />
        <circle cx={targetCenter.x} cy={targetCenter.y} r="4" fill="currentColor" />
      </svg>
      <div
        ref={cardRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        data-testid="guided-tour-dialog"
        tabIndex={-1}
        className="fixed bg-newBgColorInner border border-newTableBorder rounded-[12px] shadow-menu p-[20px] text-start outline-hidden focus-visible:ring-2 focus-visible:ring-btnPrimary/40"
        style={{ left: card.x, top: card.y, width: card.width, zIndex: layer + 2 }}
      >
        <div className="text-[12px] font-[500] text-newTableText">
          {t('guided_tour_step_count', 'Step {{current}} of {{total}}', {
            current: currentIndex + 1,
            total: steps.length,
          })}
        </div>
        <h2
          id={titleId}
          aria-live="polite"
          className="mt-[6px] text-[20px] font-[600] text-textColor"
        >
          {t(step.titleKey, step.title)}
        </h2>
        <p id={descriptionId} className="mt-[8px] text-[14px] leading-[22px] text-newTableText">
          {t(step.descriptionKey, step.description)}
        </p>
        <div className="mt-[16px] flex items-center gap-[6px]" aria-hidden="true">
          {steps.map((item, index) => (
            <span
              key={item.id}
              className={`h-[6px] rounded-full ${
                index === currentIndex ? 'w-[20px] bg-btnPrimary' : 'w-[6px] bg-newTableBorder'
              }`}
            />
          ))}
        </div>
        <div className="mt-[18px] text-[13px] text-textColor">
          <Checkbox
            disableForm
            variant="hollow"
            checked={disabled}
            onChange={(event) => onDisableChange(event.target.value)}
            label={t('guided_tour_disable_all', "Don't show tours again")}
          />
        </div>
        <div className="mt-[20px] flex items-center justify-between gap-[8px]">
          <Button secondary className="px-[12px]" onClick={onClose}>
            {t('guided_tour_skip', 'Skip tour')}
          </Button>
          <div className="flex gap-[8px]">
            {currentIndex > 0 && (
              <Button secondary className="px-[14px]" onClick={() => move('backward')}>
                {t('guided_tour_back', 'Back')}
              </Button>
            )}
            <Button
              className="px-[16px]"
              onClick={() =>
                currentIndex === steps.length - 1 ? onClose() : move('forward')
              }
            >
              {currentIndex === steps.length - 1
                ? t('guided_tour_finish', 'Finish')
                : t('guided_tour_next', 'Next')}
            </Button>
          </div>
        </div>
      </div>
    </>,
    document.body
  );
};
