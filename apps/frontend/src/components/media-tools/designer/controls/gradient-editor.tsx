'use client';

import React, { FC, useRef } from 'react';
import { ColorSwatch, SegmentedControl, Slider } from './index';
import type { DesignerGradient } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.schema';
import { structurallyEqual } from '@postmill-ai/nestjs-libraries/media/designer-doc/output-freeze';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { trySetPointerCapture } from '../pointer-capture';
import { defaultGradient } from '../gradient-draft';

/**
 * The gradient editor.
 *
 * The schema allows `stops: {offset, color}[]` of any length, and this editor
 * owns stop creation, removal, color, and offset editing wherever a ramp exists.
 *
 * One editor, mounted everywhere a gradient exists, so a ramp authored on a
 * shape behaves the same as one on the page background or in a Gradient
 * Overlay.
 */

/** CSS for the preview strip — the same ramp, drawn by the browser. */
export const gradientCss = (g: DesignerGradient): string => {
  const stops = [...(g.stops || [])]
    .sort((a, b) => a.offset - b.offset)
    .map((s) => `${s.color} ${Math.round(s.offset * 100)}%`)
    .join(', ');
  if (!stops) return 'transparent';
  return g.type === 'radial'
    ? `radial-gradient(circle at ${Math.round((g.focalX ?? 0.5) * 100)}% ${Math.round(
        (g.focalY ?? 0.5) * 100
      )}%, ${stops})`
    : // Document angle 0 points right with y DOWN (canvas space), so theta
      // degrees maps to CSS `90 + theta`: 0 -> 90deg (to right), 90 (downward)
      // -> 180deg (to bottom). The minus form previewed every non-zero angle
      // mirrored about the horizontal.
      `linear-gradient(${90 + (g.angle ?? 0)}deg, ${stops})`;
};

export const GradientEditor: FC<{
  value?: DesignerGradient;
  /**
   * Write the ramp. Return `false` when the write was rejected — a frozen
   * format, a locked layer — so no history entry is pushed for a change that
   * never reached the document.
   */
  onChange: (next: DesignerGradient) => boolean | void;
  /** Called once when a change ends, for a single history entry. */
  onCommit?: () => void;
  brandColors?: string[];
  brandEnforcement?: boolean;
}> = ({ value, onChange, onCommit, brandColors, brandEnforcement }) => {
  const t = useT();
  const gradient = value?.stops?.length ? value : defaultGradient();
  const stops = gradient.stops;
  const stripRef = useRef<HTMLDivElement>(null);
  const dragging = useRef<number | null>(null);
  // Set on the first pointer-move of a drag: a plain click (down/up, no move)
  // changes nothing, so committing it would push an empty history entry —
  // the same guard Slider keeps with its `changed` ref.
  const moved = useRef(false);
  // The ramp captured at pointer-down and the latest ramp emitted during the
  // drag. Silent drag writes replace the inspector's live value on every tick,
  // so the gesture must be derived from and compared against the drag-start
  // snapshot rather than that already-updated live prop.
  const dragStart = useRef<DesignerGradient | null>(null);
  const dragLatest = useRef<DesignerGradient | null>(null);
  // Whether the most recent write reached the document. A frozen format
  // rejects every write, and committing after one would push an unchanged
  // snapshot — Undo would then appear to do nothing.
  const accepted = useRef(true);

  const write = (next: Partial<DesignerGradient>) => {
    const ok = onChange({ ...gradient, ...next }) !== false;
    accepted.current = ok;
    return ok;
  };

  // Discrete edits (add/remove stop, type switch, stop colour) are not part of
  // a drag/slider gesture: write silently, then commit one history entry —
  // otherwise Undo skips them and they fold into the next commit. Re-clicking
  // an already-active option or picking the same colour leaves the ramp
  // unchanged, so it writes and commits nothing.
  const commitPatch = (next: Partial<DesignerGradient>) => {
    const merged = { ...gradient, ...next };
    if (structurallyEqual(merged, gradient)) return;
    if (write(next)) onCommit?.();
  };

  /** Slider release: commit only when its ticks actually landed. */
  const commitSlider = () => {
    if (!accepted.current) return;
    onCommit?.();
  };

  const setStop = (index: number, next: Partial<(typeof stops)[number]>) =>
    write({ stops: stops.map((s, i) => (i === index ? { ...s, ...next } : s)) });

  const addStop = () => {
    // New stop in the widest gap, coloured by interpolating its neighbours —
    // the useful default, rather than a black stop the user must then fix.
    const sorted = [...stops].sort((a, b) => a.offset - b.offset);
    let gap = 0;
    let at = 0.5;
    for (let i = 0; i < sorted.length - 1; i++) {
      const size = sorted[i + 1].offset - sorted[i].offset;
      if (size > gap) {
        gap = size;
        at = sorted[i].offset + size / 2;
      }
    }
    const before = [...sorted].reverse().find((s) => s.offset <= at) || sorted[0];
    commitPatch({ stops: [...stops, { offset: at, color: before.color }] });
  };

  const removeStop = (index: number) => {
    // Two is the floor: one stop is a flat fill wearing a gradient's clothes.
    if (stops.length <= 2) return;
    commitPatch({ stops: stops.filter((_, i) => i !== index) });
  };

  const offsetFromEvent = (clientX: number): number => {
    const rect = stripRef.current?.getBoundingClientRect();
    if (!rect) return 0;
    // Layout-less environments (jsdom, or a strip not yet measured) report a
    // zero width; fall back to the viewport width so a pointer drag still maps
    // to a non-degenerate offset instead of collapsing every position to 0.
    const width = rect.width || (typeof window !== 'undefined' ? window.innerWidth : 0);
    if (!width) return 0;
    return Math.min(1, Math.max(0, (clientX - rect.left) / width));
  };

  const onPointerDown = (index: number) => (e: React.PointerEvent) => {
    e.preventDefault();
    dragging.current = index;
    moved.current = false;
    dragStart.current = gradient;
    dragLatest.current = gradient;
    accepted.current = false;
    trySetPointerCapture(e.target as HTMLElement, e.pointerId);
  };

  const onPointerMove = (e: React.PointerEvent) => {
    if (dragging.current === null) return;
    moved.current = true;
    const base = dragLatest.current ?? dragStart.current ?? gradient;
    const next = {
      ...base,
      stops: base.stops.map((s, i) =>
        i === dragging.current ? { ...s, offset: offsetFromEvent(e.clientX) } : s
      ),
    };
    dragLatest.current = next;
    write(next);
  };

  const endDrag = () => {
    if (dragging.current === null) return;
    dragging.current = null;
    // A click without a move, or a drag whose every tick was rejected,
    // changed nothing in the document: no history entry.
    if (!moved.current || !accepted.current) {
      moved.current = false;
      dragStart.current = null;
      dragLatest.current = null;
      return;
    }
    moved.current = false;
    dragStart.current = null;
    dragLatest.current = null;
    // A moved drag always ends through onCommit: pushHistory compares the
    // finished ramp with the drag-start snapshot at the history cursor and
    // either pushes the change or adopts a value-identical live doc in place
    // without adding an entry (keeping `doc === history[historyIndex]`).
    onCommit?.();
  };

  return (
    <div className="flex flex-col gap-3" data-testid="gradient-editor">
      <div
        ref={stripRef}
        className="relative w-full h-10 rounded-lg border border-studioBorder"
        style={{ background: gradientCss({ ...gradient, type: 'linear', angle: 0 }) }}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerLeave={endDrag}
      >
        {stops.map((stop, i) => (
          <button
            key={i}
            type="button"
            aria-label={t('designer_gradient_stop', 'Gradient stop {{n}}', { n: i + 1 })}
            data-stop-index={i}
            onPointerDown={onPointerDown(i)}
            onDoubleClick={() => removeStop(i)}
            className="absolute top-[-4px] w-[14px] h-[48px] -translate-x-1/2 rounded-[3px] border-2 border-white shadow-[0_0_0_1px_rgba(0,0,0,0.35)]"
            style={{ left: `${stop.offset * 100}%`, backgroundColor: stop.color }}
          />
        ))}
      </div>

      <div className="flex items-center justify-between">
        <SegmentedControl
          value={gradient.type}
          options={[
            { value: 'linear', label: t('designer_linear', 'Linear') },
            { value: 'radial', label: t('designer_radial', 'Radial') },
          ]}
          onChange={(v) => commitPatch({ type: v as 'linear' | 'radial' })}
        />
        <button
          type="button"
          onClick={addStop}
          className="ml-2 px-2 h-[26px] rounded-md border border-studioBorder text-[12px] text-textColor hover:border-designerAccent"
        >
          {t('designer_add_stop', 'Add stop')}
        </button>
      </div>

      <div className="flex flex-col gap-2">
        {stops.map((stop, i) => (
          <div key={i} className="flex items-center gap-2">
            <div className="flex-1">
              <ColorSwatch
                label={t('designer_gradient_stop', 'Gradient stop {{n}}', { n: i + 1 })}
                value={stop.color}
                onChange={(hex) =>
                  commitPatch({
                    stops: stops.map((s, j) => (j === i ? { ...s, color: hex } : s)),
                  })
                }
                brandColors={brandColors}
                brandEnforcement={brandEnforcement}
              />
            </div>
            <div className="w-[92px]">
              <Slider
                label={t('designer_gradient_position', 'Position')}
                min={0}
                max={100}
                value={Math.round(stop.offset * 100)}
                onChange={(n) => setStop(i, { offset: n / 100 })}
                onCommit={commitSlider}
                suffix="%"
              />
            </div>
            <button
              type="button"
              aria-label={t('designer_remove_stop', 'Remove stop')}
              disabled={stops.length <= 2}
              onClick={() => removeStop(i)}
              className="text-newTableText hover:text-textColor disabled:opacity-30 text-[14px] leading-none px-1"
            >
              ×
            </button>
          </div>
        ))}
      </div>

      {gradient.type === 'linear' ? (
        <Slider
          label={t('designer_label_angle', 'Angle')}
          min={0}
          max={360}
          suffix="°"
          value={gradient.angle ?? 0}
          onChange={(n) => write({ angle: n })}
          onCommit={commitSlider}
        />
      ) : (
        <div className="grid grid-cols-2 gap-2">
          <Slider
            label={t('designer_gradient_focal_x', 'Focal X')}
            min={0}
            max={100}
            suffix="%"
            value={Math.round((gradient.focalX ?? 0.5) * 100)}
            onChange={(n) => write({ focalX: n / 100 })}
            onCommit={commitSlider}
          />
          <Slider
            label={t('designer_gradient_focal_y', 'Focal Y')}
            min={0}
            max={100}
            suffix="%"
            value={Math.round((gradient.focalY ?? 0.5) * 100)}
            onChange={(n) => write({ focalY: n / 100 })}
            onCommit={commitSlider}
          />
        </div>
      )}
    </div>
  );
};
