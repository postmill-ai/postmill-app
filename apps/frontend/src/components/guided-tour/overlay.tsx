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

export const getGuidedTourTarget = (step: GuidedTourStep) => {
  if (typeof document === 'undefined') return null;
  const element = document.querySelector<HTMLElement>(
    `[data-tour="${step.target}"]`
  );
  if (!element || element.hidden || element.closest('[hidden], [aria-hidden="true"]')) {
    return null;
  }
  const style = window.getComputedStyle(element);
  if (style.display === 'none' || style.visibility === 'hidden') return null;
  const rect = element.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0 ? element : null;
};

export const resolveGuidedTourSteps = (definition: GuidedTourDefinition) =>
  definition.steps.filter((step) => getGuidedTourTarget(step));

const cardPosition = (target: Rect, cardWidth: number, cardHeight: number): Rect => {
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const gap = 18;
  const below = viewportHeight - (target.y + target.height + gap);
  const above = target.y - gap;
  const after = viewportWidth - (target.x + target.width + gap);
  const before = target.x - gap;

  if (below >= cardHeight) {
    return {
      x: clamp(target.x, 12, viewportWidth - cardWidth - 12),
      y: target.y + target.height + gap,
      width: cardWidth,
      height: cardHeight,
    };
  }
  if (above >= cardHeight) {
    return {
      x: clamp(target.x, 12, viewportWidth - cardWidth - 12),
      y: target.y - cardHeight - gap,
      width: cardWidth,
      height: cardHeight,
    };
  }
  if (after >= cardWidth) {
    return {
      x: target.x + target.width + gap,
      y: clamp(target.y, 12, viewportHeight - cardHeight - 12),
      width: cardWidth,
      height: cardHeight,
    };
  }
  if (before >= cardWidth) {
    return {
      x: target.x - cardWidth - gap,
      y: clamp(target.y, 12, viewportHeight - cardHeight - 12),
      width: cardWidth,
      height: cardHeight,
    };
  }
  return {
    x: viewportWidth - cardWidth - 12,
    y: viewportHeight - cardHeight - 12,
    width: cardWidth,
    height: cardHeight,
  };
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
      const rect = target.getBoundingClientRect();
      const padded = {
        x: Math.max(0, rect.left - 8),
        y: Math.max(0, rect.top - 8),
        width: Math.min(window.innerWidth - Math.max(0, rect.left - 8), rect.width + 16),
        height: Math.min(window.innerHeight - Math.max(0, rect.top - 8), rect.height + 16),
      };
      const cardWidth = Math.min(380, window.innerWidth - 24);
      const measuredHeight = cardRef.current?.getBoundingClientRect().height || 260;
      setGeometry({
        target: padded,
        card: cardPosition(padded, cardWidth, measuredHeight),
      });
    };
    const frame = requestAnimationFrame(update);
    const observer =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    observer?.observe(target);
    if (cardRef.current) observer?.observe(cardRef.current);
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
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
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeRef.current();
        return;
      }
      if (event.key !== 'Tab' || !cardRef.current) return;
      const focusable = Array.from(
        cardRef.current.querySelectorAll<HTMLElement>(FOCUSABLE)
      ).filter((element) => !element.closest('[hidden]'));
      if (!focusable.length) {
        event.preventDefault();
        cardRef.current.focus();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (event.shiftKey && (active === first || active === cardRef.current)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || !cardRef.current.contains(active))) {
        event.preventDefault();
        first.focus();
      }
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
