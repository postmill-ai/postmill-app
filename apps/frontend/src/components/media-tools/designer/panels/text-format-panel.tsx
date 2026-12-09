'use client';

import React, { FC, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DesignerElement,
  DesignerTextShadow,
  TextRun,
} from '../designer.store';
import { FillSection, TextStrokeSection } from './fill-section';
import { FontFamilyPicker } from './font-family-picker';
import {
  ColorSwatch,
  Slider,
  SegmentedControl,
  Stepper,
} from '../controls';
import { fittedFontSize, growBoxFor } from '../measure-text';
import { serializedContentText, serializedOffsetBefore } from '../text-serialization';
import { alignEditorTexts, domToStoreOffset } from '../text-run-map';
import { useBrandColors } from './use-brand-colors';
import { pageChildren } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.pages';
import type { MeasureText } from '@postmill-ai/nestjs-libraries/media/designer-doc/fit-text';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import {
  AlignCenterIcon,
  AlignJustifyIcon,
  AlignLeftIcon,
  AlignRightIcon,
} from '@postmill-ai/frontend/components/ui/icons';
import { TextStyleControl } from './text-style-control';
import { elementPatchHistoryLabel } from '../history-labels';

const RUN_STYLE_KEYS = new Set(['fill', 'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'underline', 'lineThrough']);

/**
 * Decorations have no element-level home (unlike weight/style, which the flat
 * renderer reads off the element) — they exist on runs only, so they must
 * never be spread onto the element the way the other run styles are.
 */
const DECORATION_KEYS = new Set(['underline', 'lineThrough']);

/** Panel updates: element fields plus the run-only decoration flags. */
export type TextElementUpdates = Partial<DesignerElement> &
  Partial<Pick<TextRun, 'underline' | 'lineThrough'>>;

/**
 * The patch one `update()` call writes to an element.
 *
 * Run-style keys go to `richText` runs, but a change that covers the WHOLE text
 * (no sub-selection inside the edit overlay) lands on the element too — the
 * picker label, run fallbacks, newly typed characters and curved text all read
 * the element-level style, which otherwise stayed at the creation defaults
 * forever once the element had runs.
 */
export const buildTextElementPatch = (
  el: DesignerElement,
  updates: TextElementUpdates,
  selection: { start: number; end: number } | null
): Partial<DesignerElement> => {
  const runUpdate: Partial<TextRun> = {};
  const elUpdate: Partial<DesignerElement> = {};
  for (const [k, v] of Object.entries(updates)) {
    if (RUN_STYLE_KEYS.has(k)) (runUpdate as any)[k] = v;
    else (elUpdate as any)[k] = v;
  }

  const merged: Partial<DesignerElement> = { ...elUpdate };
  if (!Object.keys(runUpdate).length) return merged;
  if (!el.richText?.length) {
    if (selection) {
      return {
        ...merged,
        richText: applyStyleToRuns(
          [{ text: el.text ?? '' }],
          selection.start,
          selection.end,
          runUpdate
        ),
      };
    }
    const decorations = Object.keys(runUpdate).filter((k) => DECORATION_KEYS.has(k));
    if (decorations.length) {
      // Flat text becomes a one-run rich text so the decoration has somewhere
      // to live; the other run styles keep their element-level home.
      const run: TextRun = { text: el.text ?? '' };
      for (const k of decorations) (run as any)[k] = (runUpdate as any)[k];
      for (const k of Object.keys(runUpdate)) {
        if (!DECORATION_KEYS.has(k)) (merged as any)[k] = (runUpdate as any)[k];
      }
      return { ...merged, richText: [run] };
    }
    return { ...merged, ...runUpdate };
  }

  const styledRuns = applyStyleToRuns(
    el.richText,
    selection?.start ?? 0,
    selection?.end ?? Infinity,
    runUpdate
  );
  // Whole-text changes land on the element too (see the doc comment above) —
  // except decorations, which are run-only.
  const elSafeUpdate = Object.fromEntries(
    Object.entries(runUpdate).filter(([k]) => !DECORATION_KEYS.has(k))
  );
  return selection
    ? { ...merged, richText: styledRuns }
    : { ...merged, ...elSafeUpdate, richText: styledRuns };
};

const runStylesEqual = (a: Partial<TextRun>, b: Partial<TextRun>): boolean => {
  return (
    a.fontFamily === b.fontFamily &&
    a.fontSize === b.fontSize &&
    a.fontWeight === b.fontWeight &&
    a.fontStyle === b.fontStyle &&
    a.fill === b.fill &&
    a.underline === b.underline &&
    a.lineThrough === b.lineThrough
  );
};

const mergeRuns = (runs: TextRun[]): TextRun[] => {
  const out: TextRun[] = [];
  for (const run of runs) {
    if (!run.text) continue;
    const last = out[out.length - 1];
    if (last && runStylesEqual(last, run)) {
      last.text += run.text;
    } else {
      out.push({ ...run });
    }
  }
  return out;
};

const applyStyleToRuns = (
  runs: TextRun[],
  start: number,
  end: number,
  style: Partial<TextRun>,
): TextRun[] => {
  const clampedStart = Math.max(0, start);
  const clampedEnd = Math.min(
    runs.reduce((sum, r) => sum + r.text.length, 0),
    end
  );
  if (clampedStart >= clampedEnd) return runs;

  let pos = 0;
  const out: TextRun[] = [];
  for (const run of runs) {
    const len = run.text.length;
    const rStart = pos;
    const rEnd = pos + len;
    if (rEnd <= clampedStart || rStart >= clampedEnd) {
      out.push(run);
    } else {
      const s = Math.max(clampedStart, rStart);
      const e = Math.min(clampedEnd, rEnd);
      if (s > rStart) {
        out.push({ ...run, text: run.text.slice(0, s - rStart) });
      }
      out.push({ ...run, text: run.text.slice(s - rStart, e - rStart), ...style });
      if (e < rEnd) {
        out.push({ ...run, text: run.text.slice(e - rStart) });
      }
    }
    pos += len;
  }
  return mergeRuns(out);
};

type PathMode = 'arc' | 'wave' | 'circle' | 'custom';

const WAVE_PATH_RE =
  /^M 0,\d+(\.\d+)? Q \d+(\.\d+)?,\d+(\.\d+)? \d+(\.\d+)?,\d+(\.\d+)? Q \d+(\.\d+)?,\d+(\.\d+)? \d+(\.\d+)?,\d+(\.\d+)?$/;
const CIRCLE_PATH_RE =
  /^M \d+(\.\d+)?,\d+(\.\d+)? A \d+(\.\d+)?,\d+(\.\d+)? 0 1,1 \d+(\.\d+)?,\d+(\.\d+)?$/;

const detectPathMode = (el: DesignerElement | null): PathMode => {
  if (el?.textPath === undefined) return 'arc';
  if (el.textPath === '') return 'custom';
  if (WAVE_PATH_RE.test(el.textPath)) return 'wave';
  if (CIRCLE_PATH_RE.test(el.textPath)) return 'circle';
  return 'custom';
};

const getSelectionOffsets = (elementId: string): { start: number; end: number } | null => {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  const editor = document.querySelector<HTMLElement>(
    `[data-text-editor-id="${elementId}"]`
  );
  if (!editor || !editor.contains(range.commonAncestorContainer)) return null;

  const start = serializedOffsetBefore(editor, range.startContainer, range.startOffset);
  const end = serializedOffsetBefore(editor, range.endContainer, range.endOffset);
  if (start === end) return null;
  return { start, end };
};

/** The text applyStyleToRuns will slice: run text when present, else flat text. */
const runsTextOf = (el: DesignerElement): string =>
  el.richText?.length ? el.richText.map((run) => run.text).join('') : (el.text ?? '');

/**
 * Selection offsets measured against the live editor DOM, translated into the
 * element's run text. While an edit is in progress the DOM can carry
 * characters the store has not seen yet (typing commits on blur), so offsets
 * measured in DOM text would style the wrong slice of the store runs; the
 * alignment maps them across the divergence instead.
 */
export const selectionForElement = (
  el: DesignerElement,
  selection: { start: number; end: number }
): { start: number; end: number } => {
  const editor = document.querySelector<HTMLElement>(
    `[data-text-editor-id="${el.id}"]`
  );
  if (!editor) return selection;
  const domText = serializedContentText(editor);
  const storeText = runsTextOf(el);
  if (domText === storeText) return selection;
  const align = alignEditorTexts(domText, storeText);
  return {
    start: domToStoreOffset(align, selection.start),
    end: domToStoreOffset(align, selection.end),
  };
};

// 100/200 included: the hairline cuts are the whole reason a condensed
// gothic reads as one, and without them the picker could offer the family but
// not the weight that makes it.
const WEIGHTS = [100, 200, 300, 400, 500, 600, 700, 800, 900];

interface TextFormatPanelProps {
  store: ReturnType<typeof import('../designer.store').createDesignerStore>;
  colorTriggerRef?: React.RefObject<HTMLButtonElement | null>;
}

const isValidHex = (value: string) => /^#[0-9a-fA-F]{6}$/.test(value);

const DEFAULT_SHADOW: DesignerTextShadow = {
  color: '#000000',
  blur: 4,
  offsetX: 2,
  offsetY: 2,
};

export const buildFontSizeUpdate = (
  element: DesignerElement,
  fontSize: number,
  bounds: { width: number; height: number },
  measure?: MeasureText | null
): Partial<DesignerElement> => ({
  fontSize,
  ...growBoxFor(element, fontSize, measure, bounds),
});

export const TextFormatPanel: FC<TextFormatPanelProps> = ({ store, colorTriggerRef }) => {
  const t = useT();
  const selectedIds = store((s) => s.selectedIds);
  const out = store(
    (s) =>
      s.doc.outputs[s.currentOutput] as import('../designer.store').DesignerOutput
  );
  const currentPage = store((s) => s.currentPage);

  const textElements = useMemo<DesignerElement[]>(() => {
    const children = out ? pageChildren(out, currentPage) : [];
    return children.filter(
      (c) => selectedIds.includes(c.id) && c.type === 'text'
    );
  }, [selectedIds, out, currentPage]);

  const element = textElements[0] ?? null;
  const pathMode = useMemo(() => detectPathMode(element), [element]);
  const panelRef = useRef<HTMLDivElement>(null);
  const [savedSelection, setSavedSelection] = useState<{
    elementId: string;
    start: number;
    end: number;
  } | null>(null);
  const elementId = element?.id;

  useEffect(() => {
    if (!elementId) return;
    const captureSelection = () => {
      const editor = document.querySelector(`[data-text-editor-id="${elementId}"]`);
      const selection = window.getSelection();
      if (!selection?.rangeCount || !editor) return;
      const range = selection.getRangeAt(0);
      if (!editor.contains(range.commonAncestorContainer)) return;
      if (range.collapsed) {
        setSavedSelection(null);
        return;
      }
      const offsets = getSelectionOffsets(elementId);
      if (offsets) setSavedSelection({ elementId, ...offsets });
    };
    const clearOutsideEdit = (target: EventTarget | null) => {
      const node = target as Node | null;
      const editor = document.querySelector(`[data-text-editor-id="${elementId}"]`);
      if (!node || (!editor?.contains(node) && !panelRef.current?.contains(node))) {
        setSavedSelection(null);
      }
    };
    const handlePointerDown = (event: PointerEvent) => clearOutsideEdit(event.target);
    const handleFocusOut = (event: FocusEvent) => {
      const editor = document.querySelector(`[data-text-editor-id="${elementId}"]`);
      const from = event.target as Node | null;
      if (!from || !editor?.contains(from)) return;
      clearOutsideEdit(event.relatedTarget);
    };
    document.addEventListener('selectionchange', captureSelection);
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('focusout', handleFocusOut);
    return () => {
      document.removeEventListener('selectionchange', captureSelection);
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('focusout', handleFocusOut);
    };
  }, [elementId]);

  const brandColors = useBrandColors();
  const brandEnforcement = store((s) => s.brandEnforcement);

  // Say so when the box is still forcing a smaller size than the field claims —
  // silence here is what made the Size field untrustworthy.
  const fittedNotice = useMemo(() => {
    if (!element) return null;
    const painted = fittedFontSize(element);
    return painted !== (element.fontSize ?? 16)
      ? t('designer_fitted_to', 'fitted to {{size}}px', { size: Math.round(painted) })
      : null;
  }, [element, t]);

  const update = useCallback(
    (updates: TextElementUpdates, commit = true, fitBox = false) => {
      if (!textElements.length) return;

      const selection =
        textElements.length === 1 && element
          ? getSelectionOffsets(element.id) ?? (
              savedSelection?.elementId === element.id
                ? { start: savedSelection.start, end: savedSelection.end }
                : null
            )
          : null;

      for (const el of textElements) {
        const elementUpdates = fitBox && updates.fontSize
          ? buildFontSizeUpdate(el, updates.fontSize, { width: out.width, height: out.height })
          : updates;
        // The overlay measures DOM selection offsets while uncommitted typing
        // can make the DOM text differ from the store runs; map them onto the
        // run text buildTextElementPatch will slice.
        const mappedSelection =
          selection && textElements.length === 1
            ? selectionForElement(el, selection)
            : selection;
        store
          .getState()
          .updateElement(el.id, buildTextElementPatch(el, elementUpdates, mappedSelection));
      }
      // Continuous controls (sliders) pass commit=false during the drag and push a
      // single history entry on release.
      if (commit) store.getState().pushHistory(elementPatchHistoryLabel(updates));
    },
    [store, textElements, element, out.width, out.height, savedSelection]
  );

  const toggleAutoFit = useCallback(() => {
    if (!textElements.length) return;
    const enabling = element?.autoFit !== true;
    for (const el of textElements) {
      const hasPrevious = el.autoFitPrevious !== undefined;
      store.getState().updateElement(
        el.id,
        enabling
          ? {
              autoFit: true,
              autoFitPrevious: el.autoFit ?? null,
              autoFitPreviousMinFontSize: el.autoFitMinFontSize,
            }
          : {
              autoFit: hasPrevious ? el.autoFitPrevious ?? undefined : false,
              autoFitMinFontSize: hasPrevious
                ? el.autoFitPreviousMinFontSize
                : el.autoFitMinFontSize,
              autoFitPrevious: undefined,
              autoFitPreviousMinFontSize: undefined,
            }
      );
    }
    store.getState().pushHistory('change_text_auto_fit');
  }, [store, textElements, element?.autoFit]);

  const currentFont = element?.fontFamily || 'Arial';

  if (!element) {
    return null;
  }


  // Decorations are run-level only; the toggle reads as ON when every run
  // carries it (flat text has no runs, so it always starts OFF).
  const runs = element.richText;
  const isUnderline = !!runs?.length && runs.every((r) => r.underline);
  const isLineThrough = !!runs?.length && runs.every((r) => r.lineThrough);

  const shadow = element.textShadow;

  return (
    <div
      ref={panelRef}
      className="flex flex-col gap-4"
      role="region"
      aria-label={t('designer_text_formatting', 'Text formatting')}
    >
      <div className="text-[12px] font-medium text-textColor/60 uppercase tracking-wider">
        {t('designer_text_format', 'Text Format')}
      </div>

      {/* Font family (C2) — grouped with search; the picker is shared with
          the video clip inspector (font-family-picker.tsx). */}
      <div className="flex flex-col gap-1.5">
        <label htmlFor="text-font-family" className="text-[11px] text-newTextColor/60">{t('designer_label_font_family', 'Font family')}</label>
        <FontFamilyPicker
          id="text-font-family"
          value={currentFont}
          brandEnforcement={brandEnforcement}
          onPick={(family) => update({ fontFamily: family })}
        />
      </div>

      <TextStyleControl
        id="text-style"
        fontWeight={element.fontWeight}
        fontStyle={element.fontStyle}
        onChange={update}
      />

      {/* Underline / Strikethrough — run-level decorations */}
      <div className="flex flex-col gap-1.5">
        <label className="text-[11px] text-newTextColor/60">{t('designer_label_decoration', 'Decoration')}</label>
        <div className="inline-flex self-start p-[3px] rounded-[8px] bg-newBgColor border border-studioBorder gap-[3px]">
          {([
            {
              on: isUnderline,
              label: <span className="underline">U</span>,
              title: t('designer_style_underline', 'Underline'),
              toggle: () => update({ underline: !isUnderline }),
            },
            {
              on: isLineThrough,
              label: <span className="line-through">S</span>,
              title: t('designer_style_strikethrough', 'Strikethrough'),
              toggle: () => update({ lineThrough: !isLineThrough }),
            },
          ]).map((b) => (
            <button
              key={b.title}
              type="button"
              aria-pressed={b.on}
              title={b.title}
              aria-label={b.title}
              onClick={b.toggle}
              className={`min-w-[34px] px-[10px] h-[28px] rounded-[6px] text-[13px] flex items-center justify-center transition-colors ${
                b.on
                  ? 'bg-designerAccent text-white'
                  : 'text-textColor/70 hover:text-textColor hover:bg-newBgColorInner'
              }`}
            >
              {b.label}
            </button>
          ))}
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3">
        <div className="flex flex-col gap-1.5">
          <label htmlFor="text-font-size" className="text-[11px] text-newTextColor/60">{t('size', 'Size')}</label>
          <input
            id="text-font-size"
            type="number"
            min={1}
            max={999}
            value={element.fontSize || 16}
            onChange={(e) => {
              const value = parseInt(e.target.value, 10);
              if (!Number.isNaN(value) && value > 0) {
                // Without auto-fit, grow the box to honour an explicit size.
                // Auto-fit keeps the box stable and uses this as its ceiling.
                update({ fontSize: value }, true, true);
              }
            }}
            className="w-full h-[34px] px-[8px] rounded-[6px] bg-newBgColor border border-studioBorder text-[13px] text-textColor outline-hidden focus:border-designerAccent"
          />
          {fittedNotice && (
            <span className="text-[10px] text-amber-400/80">{fittedNotice}</span>
          )}
        </div>

        <div className="flex flex-col gap-1.5">
          <label htmlFor="text-font-weight" className="text-[11px] text-newTextColor/60">{t('designer_label_weight', 'Weight')}</label>
          <select
            id="text-font-weight"
            value={element.fontWeight || 400}
            onChange={(e) => {
              const value = parseInt(e.target.value, 10);
              update({ fontWeight: value });
            }}
            className="w-full h-[34px] px-[8px] rounded-[6px] bg-newBgColor border border-studioBorder text-[13px] text-textColor outline-hidden focus:border-designerAccent"
          >
            {WEIGHTS.map((w) => (
              <option key={w} value={w}>
                {w}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="flex items-center justify-between gap-3">
        <span className="text-[11px] text-newTextColor/60">
          {t('designer_auto_fit_text', 'Auto-fit text')}
        </span>
        <button
          type="button"
          role="switch"
          aria-label={t('designer_auto_fit_text', 'Auto-fit text')}
          aria-checked={element.autoFit === true}
          onClick={toggleAutoFit}
          className={`relative w-[40px] h-[22px] rounded-full transition-colors ${
            element.autoFit === true ? 'bg-designerAccent' : 'bg-studioBorder'
          }`}
        >
          <span
            className={`absolute top-[3px] w-[16px] h-[16px] rounded-full bg-white transition-all ${
              element.autoFit === true ? 'left-[21px]' : 'left-[3px]'
            }`}
          />
        </button>
      </div>

      {element.autoFit === true && (
        <div className="flex flex-col gap-1.5">
          <label htmlFor="text-auto-fit-minimum" className="text-[11px] text-newTextColor/60">
            {t('designer_auto_fit_minimum', 'Minimum font size')}
          </label>
          <input
            id="text-auto-fit-minimum"
            type="number"
            min={1}
            max={element.fontSize || 16}
            value={Math.min(element.autoFitMinFontSize ?? 8, element.fontSize || 16)}
            onChange={(e) => {
              const value = parseInt(e.target.value, 10);
              if (!Number.isNaN(value) && value > 0) {
                update({
                  autoFitMinFontSize: Math.min(element.fontSize || 16, value),
                });
              }
            }}
            className="w-full h-[34px] px-[8px] rounded-[6px] bg-newBgColor border border-studioBorder text-[13px] text-textColor outline-hidden focus:border-designerAccent"
          />
        </div>
      )}

      <div className="flex flex-col gap-1.5">
        {/* A gradient headline is a staple of poster work; text was the only
            type that ignored `fillGradient` until this round. */}
        <FillSection
          element={element}
          set={update}
          onCommit={() => store.getState().pushHistory()}
          colorTriggerRef={colorTriggerRef}
          label={t('color', 'Color')}
          defaultColor="#000000"
          brandColors={brandColors}
          brandEnforcement={brandEnforcement}
        />
      </div>

      <div className="flex flex-col gap-1.5">
        <label htmlFor="text-align" className="text-[11px] text-newTextColor/60">{t('designer_label_align', 'Align')}</label>
        <SegmentedControl
          id="text-align"
          value={element.align || 'left'}
          options={([
            ['left', AlignLeftIcon, t('designer_align_left', 'Align left')],
            ['center', AlignCenterIcon, t('designer_align_center', 'Align center')],
            ['right', AlignRightIcon, t('designer_align_right', 'Align right')],
            ['justify', AlignJustifyIcon, t('designer_align_justify', 'Justify')],
          ] as const).map(([value, Icon, label]) => ({
            value,
            label: (
              <span title={label} aria-label={label} className="flex items-center">
                <Icon size={14} />
              </span>
            ),
          }))}
          onChange={(align) =>
            update({ align: align as DesignerElement['align'] })
          }
        />
      </div>

      <div className="flex flex-col gap-1.5">
        <label className="text-[11px] text-newTextColor/60">
          {t('designer_label_text_case', 'Case')}
        </label>
        {/* Applied before the wrap (see `fit-text`), so the line breaks are the
            ones the case actually produces. */}
        <SegmentedControl
          value={element.textTransform || 'none'}
          options={[
            { value: 'none', label: t('designer_case_none', 'As typed') },
            { value: 'uppercase', label: t('designer_case_upper', 'AA') },
            { value: 'lowercase', label: t('designer_case_lower', 'aa') },
            { value: 'capitalize', label: t('designer_case_title', 'Aa') },
          ]}
          onChange={(v) =>
            update({ textTransform: v as DesignerElement['textTransform'] })
          }
        />
      </div>

      <div className="grid grid-cols-2 gap-3">
        <div className="flex flex-col gap-1.5">
          <label htmlFor="text-paragraph-spacing" className="text-[11px] text-newTextColor/60">
            {t('designer_label_paragraph_spacing', 'Paragraph space')}
          </label>
          <input
            id="text-paragraph-spacing"
            type="number"
            step={2}
            min={0}
            max={500}
            value={element.paragraphSpacing ?? 0}
            onChange={(e) => {
              const value = parseFloat(e.target.value);
              if (!Number.isNaN(value) && value >= 0) update({ paragraphSpacing: value });
            }}
            className="w-full h-[34px] px-[8px] rounded-[6px] bg-newBgColor border border-studioBorder text-[13px] text-textColor outline-hidden focus:border-designerAccent"
          />
        </div>

        <div className="flex flex-col gap-1.5">
          <label htmlFor="text-first-line-indent" className="text-[11px] text-newTextColor/60">
            {t('designer_label_first_line_indent', 'First-line indent')}
          </label>
          <input
            id="text-first-line-indent"
            type="number"
            step={2}
            min={0}
            max={500}
            value={element.firstLineIndent ?? 0}
            onChange={(e) => {
              const value = parseFloat(e.target.value);
              if (!Number.isNaN(value) && value >= 0) update({ firstLineIndent: value });
            }}
            className="w-full h-[34px] px-[8px] rounded-[6px] bg-newBgColor border border-studioBorder text-[13px] text-textColor outline-hidden focus:border-designerAccent"
          />
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3">
        <div className="flex flex-col gap-1.5">
          <label htmlFor="text-line-height" className="text-[11px] text-newTextColor/60">{t('designer_label_line_height', 'Line height')}</label>
          <input
            id="text-line-height"
            type="number"
            step={0.1}
            min={0.1}
            max={5}
            value={element.lineHeight ?? 1.2}
            onChange={(e) => {
              const value = parseFloat(e.target.value);
              if (!Number.isNaN(value) && value > 0) {
                update({ lineHeight: value });
              }
            }}
            className="w-full h-[34px] px-[8px] rounded-[6px] bg-newBgColor border border-studioBorder text-[13px] text-textColor outline-hidden focus:border-designerAccent"
          />
        </div>

        <div className="flex flex-col gap-1.5">
          <label htmlFor="text-letter-spacing" className="text-[11px] text-newTextColor/60">
            {t('designer_label_letter_spacing', 'Letter spacing')}
          </label>
          <input
            id="text-letter-spacing"
            type="number"
            step={0.5}
            value={element.letterSpacing ?? 0}
            onChange={(e) => {
              const value = parseFloat(e.target.value);
              if (!Number.isNaN(value)) {
                update({ letterSpacing: value });
              }
            }}
            className="w-full h-[34px] px-[8px] rounded-[6px] bg-newBgColor border border-studioBorder text-[13px] text-textColor outline-hidden focus:border-designerAccent"
          />
        </div>
      </div>

      {/* Horizontal scale — the only way to condense, since the catalog has no
          condensed cut of most families and the document model has no
          scaleX to fall back on. */}
      <div className="grid grid-cols-2 gap-3">
        <div className="flex flex-col gap-1.5">
          <label htmlFor="text-scale-x" className="text-[11px] text-newTextColor/60">
            {t('designer_label_horizontal_scale', 'Horizontal scale')}
          </label>
          <input
            id="text-scale-x"
            type="number"
            step={0.05}
            min={0.1}
            max={10}
            value={element.textScaleX ?? 1}
            onChange={(e) => {
              const value = parseFloat(e.target.value);
              if (!Number.isNaN(value) && value >= 0.1 && value <= 10) {
                // Stored as 1 = unscaled, so a clean document never carries it.
                update({ textScaleX: value === 1 ? undefined : value });
              }
            }}
            className="w-full h-[34px] px-[8px] rounded-[6px] bg-newBgColor border border-studioBorder text-[13px] text-textColor outline-hidden focus:border-designerAccent"
          />
        </div>
      </div>

      {/* Text path (C2) — Arc slider, Wave, Circle presets + custom SVG path */}
      <div className="flex flex-col gap-2">
        <label htmlFor="text-path" className="text-[11px] text-newTextColor/60">{t('designer_label_text_path', 'Text Path')}</label>
        <SegmentedControl
          id="text-path"
          value={pathMode}
          options={[
            { value: 'arc', label: t('designer_path_arc', 'Arc') },
            { value: 'wave', label: t('designer_path_wave', 'Wave') },
            { value: 'circle', label: t('designer_mask_circle', 'Circle') },
            { value: 'custom', label: t('designer_path_custom', 'Custom') },
          ]}
          onChange={(v) => {
            const w = element.width;
            const h = element.height;
            if (v === 'arc') {
              update({ textPath: undefined, curve: element.curve ?? 0 });
            } else if (v === 'wave') {
              const cy = h / 2;
              const amp = Math.max(10, h * 0.15);
              const wavePath = `M 0,${cy} Q ${w / 4},${cy - amp} ${w / 2},${cy} Q ${(w * 3) / 4},${cy + amp} ${w},${cy}`;
              update({ textPath: wavePath, curve: 0 });
            } else if (v === 'circle') {
              const r = Math.min(w, h) * 0.4;
              const top = h * 0.1;
              const circlePath = `M ${w / 2},${top} A ${r},${r} 0 1,1 ${w / 2 - 0.01},${top}`;
              update({ textPath: circlePath, curve: 0 });
            } else {
              update({ textPath: '', curve: 0 });
            }
          }}
        />
        {pathMode === 'custom' && (
          <textarea
            value={element.textPath ?? ''}
            onChange={(e) => {
              const value = e.target.value;
              update({ textPath: value || undefined, curve: 0 });
            }}
            placeholder={t('designer_placeholder_custom_path', 'M 0,50 Q 50,0 100,50 ...')}
            className="w-full h-[80px] px-[8px] py-[6px] rounded-[6px] bg-newBgColor border border-studioBorder text-[12px] text-textColor outline-hidden focus:border-designerAccent resize-none font-mono"
          />
        )}
        {pathMode === 'arc' && (
          <Slider
            label={t('designer_label_arc_angle', 'Arc Angle')}
            min={-90}
            max={90}
            value={element.curve ?? 0}
            onChange={(n) => update({ curve: n }, false)}
            onCommit={() => store.getState().pushHistory('format_text')}
          />
        )}
      </div>

      {/* Text effects: drop shadow (C2) */}
      <div className="flex flex-col gap-2 pt-1 border-t border-studioBorder">
        <div className="flex items-center justify-between">
          <span className="text-[12px] font-medium text-textColor/60 uppercase tracking-wider">
            {t('designer_label_drop_shadow', 'Drop shadow')}
          </span>
          <button
            type="button"
            role="switch"
            aria-checked={!!shadow}
            onClick={() =>
              update({ textShadow: shadow ? undefined : { ...DEFAULT_SHADOW } })
            }
            className={`relative w-[40px] h-[22px] rounded-full transition-colors ${
              shadow ? 'bg-designerAccent' : 'bg-studioBorder'
            }`}
          >
            <span
              className={`absolute top-[2px] left-[2px] w-[18px] h-[18px] rounded-full bg-white transition-transform ${
                shadow ? 'translate-x-[18px]' : ''
              }`}
            />
          </button>
        </div>
        {shadow && (
          <div className="flex flex-col gap-3">
            <ColorSwatch
              label={t('designer_label_shadow_color', 'Shadow color')}
              value={isValidHex(shadow.color) ? shadow.color : '#000000'}
              onChange={(hex) =>
                update({ textShadow: { ...shadow, color: hex } })
              }
              brandColors={brandColors}
              brandEnforcement={brandEnforcement}
            />
            <Slider
              label={t('designer_label_blur', 'Blur')}
              min={0}
              max={40}
              value={shadow.blur}
              onChange={(n) => update({ textShadow: { ...shadow, blur: n } }, false)}
              onCommit={() => store.getState().pushHistory('edit_text_effects')}
            />
            <Slider
              label={t('designer_label_offset_x', 'Offset X')}
              min={-40}
              max={40}
              value={shadow.offsetX}
              onChange={(n) => update({ textShadow: { ...shadow, offsetX: n } }, false)}
              onCommit={() => store.getState().pushHistory('edit_text_effects')}
            />
            <Slider
              label={t('designer_label_offset_y', 'Offset Y')}
              min={-40}
              max={40}
              value={shadow.offsetY}
              onChange={(n) => update({ textShadow: { ...shadow, offsetY: n } }, false)}
              onCommit={() => store.getState().pushHistory('edit_text_effects')}
            />
          </div>
        )}
      </div>

      <TextStrokeSection
        element={element}
        set={update}
        brandColors={brandColors}
        brandEnforcement={brandEnforcement}
      />
    </div>
  );
};
