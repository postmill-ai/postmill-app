'use client';

import React, { FC, useCallback, useEffect, useRef } from 'react';
import type { DesignerElement, DesignerOutput, TextRun, VideoOutput } from './designer.store';
import type { SymbolDefinition } from '@postmill-ai/nestjs-libraries/media/designer-doc/symbols';
import {
  MAX_COLOR_LEN,
  MAX_FONT_FAMILY_LEN,
  MAX_FONT_SIZE,
  MAX_RICH_TEXT_RUNS,
  MAX_TEXT_LEN,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.limits';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { projectTextOrientation } from '@postmill-ai/nestjs-libraries/media/designer-doc/text-orientation';
import { resolveTextEditTarget } from './symbol-edit';
import { fittedFontSize } from './measure-text';
import { boundedFontSize, fontSizeShortcutDelta } from './text-shortcuts';
import {
  blockNeedsLeadingNewline,
  isBlockTag,
  serializedNodeText,
  serializedOffsetBefore,
  serializedTextLength,
} from './text-serialization';
import { alignEditorTexts, storeToDomOffset } from './text-run-map';
import { announceTextEditDiscarded } from './text-edit-session';

interface TextEditingProps {
  element: DesignerElement;
  stageRect: { x: number; y: number; scale: number };
  onUpdate: (id: string, updates: Partial<DesignerElement>) => void;
  onAdjustFontSize?: (delta: number) => void;
  onComplete: () => void;
}

const RUN_STYLE_PROPS = new Set([
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'color',
  'text-decoration',
]);

const primaryCssFontFamily = (value: string): string => {
  let quote = '';
  let escaped = false;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === '\\') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = '';
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === ',') {
      return value.slice(0, i).trim().replace(/^["']|["']$/g, '');
    }
  }
  return value.trim().replace(/^["']|["']$/g, '');
};

const normalizeRunFontFamily = (value: string | undefined): string | undefined => {
  if (!value) return undefined;
  const family = primaryCssFontFamily(value);
  return family && family !== 'inherit' && family.length <= MAX_FONT_FAMILY_LEN
    ? family
    : undefined;
};

/**
 * Values below are interpolated into a RAW `style` attribute, so they are
 * validated against the forms the Designer itself writes before they get
 * there. A stored document is not trusted: without this, a crafted run fill
 * such as `red"><img src=x onerror=...>` closes the attribute and becomes live
 * markup when the editor assigns its HTML. `runsToHtml` also escapes each
 * surviving value as a second line of defence.
 */
const HEX_COLOR = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const FUNCTIONAL_COLOR =
  /^(?:rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*(?:,\s*(?:0|1|0?\.\d+|\d{1,3}%)\s*)?\)|hsla?\(\s*(?:-?\d{1,3}(?:\.\d+)?(?:deg|rad|turn)?|0?\.\d+(?:deg|rad|turn)?)\s*,\s*\d{1,3}%\s*,\s*\d{1,3}%\s*(?:,\s*(?:0|1|0?\.\d+|\d{1,3}%)\s*)?\))$/i;
const NAMED_COLOR = /^[a-z]+$/i;
/**
 * A stored family may be any user-supplied name (localized or custom fonts),
 * so only the characters that can break out of the style attribute or add a
 * declaration are rejected: quotes/angle brackets (attribute termination),
 * semicolons/braces (declaration or block boundaries), backslashes and control
 * characters. `runsToHtml` HTML-escapes the surviving value.
 */
const UNSAFE_FONT_FAMILY = /["'<>;{}\\\u0000-\u001f\u007f]/;
/**
 * A family that is not a plain identifier sequence is a CSS string, so it is
 * quoted. That keeps names with parentheses or locale punctuation valid CSS
 * instead of letting the browser drop the declaration.
 */
const SIMPLE_FONT_FAMILY = /^-?[a-z_][a-z0-9_-]*(?: -?[a-z_][a-z0-9_-]*)*$/i;

const safeRunColor = (value: string | undefined): string | undefined => {
  const color = value?.trim();
  if (!color || color.length > MAX_COLOR_LEN) return undefined;
  if (HEX_COLOR.test(color) || FUNCTIONAL_COLOR.test(color)) return color;
  // Named colours and keywords such as `currentColor` cannot carry a quote,
  // semicolon, or function call.
  if (NAMED_COLOR.test(color)) return color;
  return undefined;
};

const safeRunFontFamily = (value: string | undefined): string | undefined => {
  const family = normalizeRunFontFamily(value);
  if (!family || UNSAFE_FONT_FAMILY.test(family)) return undefined;
  return family;
};

/** Quote a family when its name is not a plain CSS identifier sequence. */
const cssFontFamily = (family: string): string =>
  SIMPLE_FONT_FAMILY.test(family) ? family : `"${family}"`;

const capTextRuns = (
  runs: TextRun[]
): { runs: TextRun[]; truncated: boolean; coalesced: boolean } => {
  const bounded = runs.slice(0, MAX_RICH_TEXT_RUNS);
  const coalesced = runs.length > MAX_RICH_TEXT_RUNS;
  if (coalesced) {
    const last = bounded[bounded.length - 1];
    bounded[bounded.length - 1] = {
      ...last,
      text: runs.slice(MAX_RICH_TEXT_RUNS - 1).map((run) => run.text).join(''),
    };
  }

  let remaining = MAX_TEXT_LEN;
  let truncated = false;
  const capped: TextRun[] = [];
  for (const run of bounded) {
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    const text = run.text.slice(0, remaining);
    if (text.length < run.text.length) truncated = true;
    if (text) capped.push({ ...run, text });
    remaining -= text.length;
  }
  return { runs: capped, truncated, coalesced };
};

export const styleStringToRun = (
  style: CSSStyleDeclaration | undefined,
  base: Partial<TextRun>
): Partial<TextRun> => {
  if (!style) return base;
  const run: Partial<TextRun> = { ...base };
  const family = normalizeRunFontFamily(style.fontFamily);
  if (family) run.fontFamily = family;
  const size = style.fontSize;
  if (size) {
    const px = size.trim().endsWith('px') ? Number.parseFloat(size) : Number.NaN;
    if (Number.isFinite(px) && px >= 1 && px <= MAX_FONT_SIZE) run.fontSize = px;
  }
  const weight = style.fontWeight;
  if (weight) {
    const n = parseInt(weight, 10);
    if (!Number.isNaN(n)) run.fontWeight = n;
    else if (weight === 'bold') run.fontWeight = 700;
  }
  const styleVal = style.fontStyle;
  if (styleVal === 'italic') run.fontStyle = 'italic';
  const color = style.color;
  if (color && color.length <= MAX_COLOR_LEN) run.fill = color;
  const decoration = style.textDecoration;
  if (decoration?.includes('underline')) run.underline = true;
  if (decoration?.includes('line-through')) run.lineThrough = true;
  return run;
};

const runStyleToCss = (run: TextRun, el: DesignerElement): React.CSSProperties => {
  const css: React.CSSProperties = {};
  const fill = safeRunColor(run.fill);
  const fontFamily = safeRunFontFamily(run.fontFamily);
  if (fill && fill !== el.fill) css.color = fill;
  if (fontFamily && fontFamily !== el.fontFamily) css.fontFamily = cssFontFamily(fontFamily);
  if (
    typeof run.fontSize === 'number' &&
    Number.isFinite(run.fontSize) &&
    run.fontSize !== el.fontSize
  ) {
    css.fontSize = `${run.fontSize}px`;
  }
  if (
    typeof run.fontWeight === 'number' &&
    Number.isFinite(run.fontWeight) &&
    run.fontWeight !== el.fontWeight
  ) {
    css.fontWeight = run.fontWeight;
  }
  if ((run.fontStyle === 'italic' || run.fontStyle === 'normal') && run.fontStyle !== el.fontStyle) {
    css.fontStyle = run.fontStyle;
  }
  const decoration = [
    run.underline === true ? 'underline' : '',
    run.lineThrough === true ? 'line-through' : '',
  ]
    .filter(Boolean)
    .join(' ');
  if (decoration) css.textDecoration = decoration;
  return css;
};

const escapeHtml = (s: string): string =>
  s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

/** Count of newline characters that end `text`. */
const trailingNewlineCount = (text: string): number =>
  (text.match(/\n+$/) ?? [''])[0].length;

/**
 * Empty blocks for the lines a trailing newline leaves open. A contenteditable
 * does not draw a trailing `<br>` as a line, so `abcd\n` needs
 * `abcd<div><br></div>`: the block is the empty line and still serializes back
 * to one newline. Newline-only text starts on that empty line, so it needs one
 * block more than its newline count.
 */
const trailingEmptyLinesHtml = (trailing: number, hasContent: boolean): string =>
  trailing === 0
    ? ''
    : '<div><br></div>'.repeat(trailing + (hasContent ? 0 : 1));

/** Plain text as editor HTML, keeping a trailing empty line visible. */
const textToHtml = (text: string): string => {
  const trailing = trailingNewlineCount(text);
  const body = trailing ? text.slice(0, -trailing) : text;
  return (
    escapeHtml(body).replace(/\n/g, '<br>') +
    trailingEmptyLinesHtml(trailing, body.length > 0)
  );
};

export const runsToHtml = (runs: TextRun[], el: DesignerElement): string => {
  if (!runs.length) return '';
  // The content's trailing newlines can arrive across several runs — a styled
  // newline is its own run — so count them over the whole text, not just the
  // last non-empty run. They become empty blocks; internal newlines stay
  // `<br>`s.
  const trailing = trailingNewlineCount(runs.map((run) => run.text || '').join(''));
  // Strip those trailing newlines from the rendered run bodies (from the back)
  // so the empty-block tail below is the only representation of them. A style
  // on an empty trailing line has no glyphs to paint; the store runs keep it.
  const bodies = runs.map((run) => run.text || '');
  let budget = trailing;
  for (let index = bodies.length - 1; index >= 0 && budget > 0; index--) {
    const strip = Math.min(budget, bodies[index].length);
    bodies[index] = bodies[index].slice(0, bodies[index].length - strip);
    budget -= strip;
  }
  const html = runs
    .map((run, index) => {
      const text = escapeHtml(bodies[index]).replace(/\n/g, '<br>');
      const css = runStyleToCss(run, el);
      // A raw style attribute needs kebab-case CSS properties — camelCase
      // React keys such as `fontWeight` are dropped by the CSS parser, which
      // both hid run styling inside the editor and lost it on serialize.
      const style = Object.entries(css)
        .map(
          ([k, v]) =>
            `${k.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}:${escapeHtml(String(v))}`
        )
        .join(';');
      return style ? `<span style="${style}">${text}</span>` : text;
    })
    .join('');
  const hasContent = bodies.some((body) => body.length > 0);
  return html + trailingEmptyLinesHtml(trailing, hasContent);
};

const serializeNode = (
  node: Node,
  inherited: Partial<TextRun>
): TextRun[] => {
  if (node.nodeType === Node.TEXT_NODE) {
    const text = node.textContent || '';
    if (!text) return [];
    return [{ text, ...inherited } as TextRun];
  }

  if (node.nodeType !== Node.ELEMENT_NODE) return [];

  const el = node as HTMLElement;
  const tag = el.tagName.toLowerCase();

  if (tag === 'br') {
    return [{ text: '\n', ...inherited } as TextRun];
  }

  let nextInherited = { ...inherited };
  if (tag === 'b' || tag === 'strong') {
    nextInherited.fontWeight = 700;
  } else if (tag === 'i' || tag === 'em') {
    nextInherited.fontStyle = 'italic';
  } else if (tag === 'u') {
    nextInherited.underline = true;
  } else if (tag === 's' || tag === 'strike' || tag === 'del') {
    nextInherited.lineThrough = true;
  } else {
    nextInherited = styleStringToRun(el.style, nextInherited);
  }
  if (tag === 'font') {
    const color = el.getAttribute('color');
    if (color && color.length <= MAX_COLOR_LEN) nextInherited.fill = color;
  }

  return serializeChildren(el, nextInherited, isBlockTag(tag));
};

/**
 * Runs for `parent`'s children, with a `'\n'` run separating a `div`/`p`
 * block from content that precedes it on the same line. A block always ends
 * its line, so a sibling that follows one starts a new line even when the
 * block was empty. Chrome keeps an empty line open with a placeholder `<br>`
 * as the block's last child; that `<br>` is not an extra line.
 */
function serializeChildren(
  parent: Node,
  inherited: Partial<TextRun>,
  inBlock = false
): TextRun[] {
  const runs: TextRun[] = [];
  let afterBlock = false;
  parent.childNodes.forEach((child) => {
    const tag =
      child.nodeType === Node.ELEMENT_NODE ? (child as Element).tagName.toLowerCase() : '';
    // A trailing <br> is Chrome's placeholder for an empty line in a block.
    if (inBlock && tag === 'br' && child === parent.lastChild) return;
    const last = runs[runs.length - 1];
    if (afterBlock || blockNeedsLeadingNewline(tag, last?.text ?? '')) {
      runs.push({ text: '\n', ...inherited } as TextRun);
    }
    runs.push(...serializeNode(child, inherited));
    afterBlock = isBlockTag(tag);
  });
  return runs;
}

const serializeHtml = (html: string, el: DesignerElement): TextRun[] => {
  const tmp = document.createElement('div');
  tmp.innerHTML = html;
  return mergeRuns(serializeChildren(tmp, {}), el);
};

/**
 * Serialized-text offsets of the current non-collapsed selection inside the
 * editor. Measured with the same counting rule as the Text panel (see
 * `text-serialization.ts`): text node characters, one per `<br>`, plus the
 * `'\n'` that separates a `div`/`p` block from the content before it — the
 * text space the commit serializer and the run slices use. An Inspector edit
 * and this overlay must address the same characters.
 */
const editorSelectionOffsets = (
  editor: HTMLElement
): { start: number; end: number } | null => {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!editor.contains(range.commonAncestorContainer)) return null;
  const start = serializedOffsetBefore(editor, range.startContainer, range.startOffset);
  const end = serializedOffsetBefore(editor, range.endContainer, range.endOffset);
  if (start === end) return null;
  return { start, end };
};

/** Range for serialized-text offsets inside the editor, or null when they
 * don't fit. A block's leading separator has no DOM node of its own, so a
 * position on it attaches to the block's start. */
const offsetsToRange = (
  editor: HTMLElement,
  start: number,
  end: number
): Range | null => {
  const positionAt = (
    node: Node,
    target: number,
    inBlock = false
  ): { node: Node; offset: number } | null => {
    if (target < 0) return null;
    if (node.nodeType === Node.TEXT_NODE) {
      const length = (node.textContent || '').length;
      return target <= length ? { node, offset: target } : null;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return null;
    const children = Array.from((node as Element).childNodes);
    let before = 0;
    let precedingText = '';
    let afterBlock = false;
    for (let index = 0; index < children.length; index++) {
      const child = children[index];
      const tag =
        child.nodeType === Node.ELEMENT_NODE ? (child as Element).tagName.toLowerCase() : '';
      // Chrome's placeholder <br> is the empty line it keeps open, not width.
      if (inBlock && tag === 'br' && child === (node as Element).lastChild) continue;
      const separator =
        afterBlock || blockNeedsLeadingNewline(tag, precedingText) ? '\n' : '';
      if (separator) {
        // A separator has no DOM node of its own; attach it to the block start.
        if (target <= before + separator.length) return { node, offset: index };
        before += separator.length;
        precedingText += separator;
      }
      const length = serializedTextLength(child);
      if (target <= before + length) {
        const within = target - before;
        if (child.nodeType === Node.TEXT_NODE) return { node: child, offset: within };
        if (child.nodeType === Node.ELEMENT_NODE && (child as Element).tagName === 'BR') {
          return { node, offset: within >= 1 ? index + 1 : index };
        }
        const inner = positionAt(child, within, isBlockTag(tag));
        if (inner) return inner;
        return { node, offset: index + 1 };
      }
      before += length;
      precedingText += serializedNodeText(child);
      afterBlock = isBlockTag(tag);
    }
    return { node, offset: children.length };
  };

  const startPosition = positionAt(editor, start);
  const endPosition = positionAt(editor, end);
  if (!startPosition || !endPosition) return null;
  const range = document.createRange();
  range.setStart(startPosition.node, startPosition.offset);
  range.setEnd(endPosition.node, endPosition.offset);
  return range;
};

/** Run style keys the Text panel writes, and the overlay must rebase. */
const RUN_STYLE_DELTA_KEYS = [
  'fontFamily',
  'fontSize',
  'fontWeight',
  'fontStyle',
  'fill',
  'underline',
  'lineThrough',
] as const;

/** Style keys that differ between the runs at one offset in two run lists. */
const runStyleDelta = (
  prev: TextRun | null,
  next: TextRun | null
): Partial<TextRun> => {
  const delta: Partial<TextRun> = {};
  for (const key of RUN_STYLE_DELTA_KEYS) {
    if (prev?.[key] !== next?.[key]) (delta as Record<string, unknown>)[key] = next?.[key];
  }
  return delta;
};

const runAtOffset = (runs: TextRun[], offset: number): TextRun | null => {
  let pos = 0;
  for (const run of runs) {
    if (offset < pos + run.text.length) return run;
    pos += run.text.length;
  }
  return null;
};

/**
 * Maximal ranges over the text whose run styling differs between two run
 * lists of the same text — the delta an Inspector edit applied to the store
 * runs. Removed keys are carried as `undefined` so the rebased DOM drops the
 * old style instead of keeping it.
 */
const diffRunStyles = (
  prev: TextRun[],
  next: TextRun[]
): Array<{ start: number; end: number; style: Partial<TextRun> }> => {
  const length = next.reduce((sum, run) => sum + run.text.length, 0);
  const out: Array<{ start: number; end: number; style: Partial<TextRun> }> = [];
  let rangeStart = -1;
  let rangeStyle: Partial<TextRun> = {};
  for (let i = 0; i <= length; i++) {
    const delta = runStyleDelta(runAtOffset(prev, i), runAtOffset(next, i));
    const changed = Object.keys(delta).length > 0;
    if (changed && rangeStart === -1) {
      rangeStart = i;
      rangeStyle = delta;
    } else if (changed && JSON.stringify(delta) !== JSON.stringify(rangeStyle)) {
      out.push({ start: rangeStart, end: i, style: rangeStyle });
      rangeStart = i;
      rangeStyle = delta;
    } else if (!changed && rangeStart !== -1) {
      out.push({ start: rangeStart, end: i, style: rangeStyle });
      rangeStart = -1;
      rangeStyle = {};
    }
  }
  return out;
};

/** Slice style application over a run list — mirrors the Text panel's
 * applyStyleToRuns so the overlay rebases the store delta the same way the
 * panel computed it. */
const applyStyleToRunsRange = (
  runs: TextRun[],
  start: number,
  end: number,
  style: Partial<TextRun>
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
      if (s > rStart) out.push({ ...run, text: run.text.slice(0, s - rStart) });
      out.push({ ...run, text: run.text.slice(s - rStart, e - rStart), ...style });
      if (e < rEnd) out.push({ ...run, text: run.text.slice(e - rStart) });
    }
    pos += len;
  }
  return out;
};

const mergeRuns = (runs: TextRun[], el: DesignerElement): TextRun[] => {
  const normalized = runs
    .map((run) => ({
      text: run.text,
      fontFamily: run.fontFamily === el.fontFamily ? undefined : run.fontFamily,
      fontSize: run.fontSize === el.fontSize ? undefined : run.fontSize,
      fontWeight: run.fontWeight === el.fontWeight ? undefined : run.fontWeight,
      fontStyle: run.fontStyle === el.fontStyle ? undefined : run.fontStyle,
      fill: run.fill === el.fill ? undefined : run.fill,
      underline: run.underline ? true : undefined,
      lineThrough: run.lineThrough ? true : undefined,
    }))
    .filter((run) => run.text.length > 0);

  const out: TextRun[] = [];
  for (const run of normalized) {
    const last = out[out.length - 1];
    if (
      last &&
      last.fontFamily === run.fontFamily &&
      last.fontSize === run.fontSize &&
      last.fontWeight === run.fontWeight &&
      last.fontStyle === run.fontStyle &&
      last.fill === run.fill &&
      last.underline === run.underline &&
      last.lineThrough === run.lineThrough
    ) {
      last.text += run.text;
    } else {
      out.push({ ...run } as TextRun);
    }
  }
  return out;
};

export const buildTextEditCommit = (
  runs: TextRun[],
  _element: DesignerElement
): Partial<DesignerElement> => {
  const flat = runs.map((r) => r.text).join('');
  const hasStyle = runs.some(
    (r) =>
      r.fontFamily !== undefined ||
      r.fontSize !== undefined ||
      r.fontWeight !== undefined ||
      r.fontStyle !== undefined ||
      r.fill !== undefined ||
      r.underline ||
      r.lineThrough
  );
  // Always write richText: when an edit collapses the text to a single
  // base-styled run (e.g. the one bold word was deleted), the runs MUST be
  // cleared — the canvas prefers richText over text, so leaving the old runs
  // in place keeps rendering the deleted words.
  return {
    text: flat,
    richText: runs.length > 1 || hasStyle ? runs : undefined,
  };
};

/**
 * True while the target of an in-progress text edit still exists in the
 * document. An edit target can vanish MID-EDIT — an output switch, an undo, a
 * collab doc replace — and when it does the overlay unmounts without a blur,
 * so the edit was lost AND `editingTextId` leaked: the canvas keyboard handler
 * short-circuits on it and the Konva text node stays hidden, leaving an
 * unresponsive, invisible text box. The canvas clears the id whenever this
 * flips false.
 */
export const textEditTargetExists = (
  output: DesignerOutput | VideoOutput | undefined,
  symbols: SymbolDefinition[] | undefined,
  id: string,
  isVideo: boolean
): boolean => {
  if (isVideo) {
    return !!(output as VideoOutput | undefined)?.tracks?.some((track) =>
      track.clips.some((c) => c.id === id)
    );
  }
  return !!resolveTextEditTarget(output as DesignerOutput | undefined, symbols, id);
};

/**
 * Watches the resolved edit target and calls `onClear` the moment it stops
 * resolving — see `textEditTargetExists` for the deadlock this prevents.
 */
export const useTextEditTargetGuard = (args: {
  editingTextId: string | null;
  output: DesignerOutput | VideoOutput | undefined;
  symbols?: SymbolDefinition[];
  isVideo: boolean;
  onClear: () => void;
}) => {
  const { editingTextId, output, symbols, isVideo, onClear } = args;
  useEffect(() => {
    if (!editingTextId) return;
    if (!textEditTargetExists(output, symbols, editingTextId, isVideo)) onClear();
  }, [editingTextId, output, symbols, isVideo, onClear]);
};

export const TextEditingOverlay: FC<TextEditingProps> = ({
  element,
  stageRect,
  onUpdate,
  onAdjustFontSize,
  onComplete,
}) => {
  const editorRef = useRef<HTMLDivElement>(null);
  const savedRangeRef = useRef<Range | null>(null);
  // Last non-empty selection offsets inside the editor (null once collapsed),
  // so an Inspector-driven DOM rewrite can put the highlight back where the
  // user had it. Measured in serialized text space, the same space the Text
  // panel uses, so both address the same characters.
  const savedOffsetsRef = useRef<{ start: number; end: number } | null>(null);
  // Store runs the editor DOM currently reflects. The DOM is built once at
  // edit start; an Inspector edit changes the store runs mid-edit, and the
  // difference is what triggers the rewrite below. Null until initialized.
  const syncedRunsRef = useRef<TextRun[] | null>(null);
  // Our own handle on the editor node: React detaches `editorRef` BEFORE the
  // passive unmount cleanup runs, but the DOM object outlives removal, so the
  // unmount commit can still read the final innerHTML from this one.
  const editorNodeRef = useRef<HTMLDivElement | null>(null);
  const initialElementRef = useRef(element);
  const fontSizeDeltaRef = useRef(0);
  // The editor's starting markup, computed once — React must never own it:
  // with dangerouslySetInnerHTML every rerender re-applies the initial HTML
  // and discards anything typed since editing started (see the mount effect).
  const initialHtmlRef = useRef<string | null>(null);
  // The browser's own serialization of that markup, captured right after the
  // mount assignment. `initialHtmlRef` is the escaped source (`'` → `&#39;`),
  // while `innerHTML` gives those characters back raw and writes a literal
  // non-breaking space as `&nbsp;`, so the untouched-editor gate below must
  // compare against this normalized form or every blur on such copy counts as
  // an edit.
  const initialDomHtmlRef = useRef<string | null>(null);
  if (initialHtmlRef.current === null) {
    initialHtmlRef.current = element.richText?.length
      ? runsToHtml(element.richText, element)
      : textToHtml(element.text || '');
  }
  const scale = stageRect.scale || 1;
  const toaster = useToaster();
  const t = useT();

  useEffect(() => {
    const el = editorRef.current;
    if (!el) return;
    editorNodeRef.current = el;
    el.innerHTML = initialHtmlRef.current ?? '';
    initialDomHtmlRef.current = el.innerHTML;
    el.focus();
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  }, []);

  useEffect(() => {
    const capture = () => {
      const editor = editorRef.current;
      if (!editor) return;
      savedOffsetsRef.current = editorSelectionOffsets(editor);
    };
    document.addEventListener('selectionchange', capture);
    return () => document.removeEventListener('selectionchange', capture);
  }, []);

  /**
   * An Inspector edit (Text panel) writes run changes through the store while
   * this overlay owns the editor DOM, which was built once at edit start.
   * Sync the store's runs into the DOM so a later commit — including one after
   * the user keeps typing — serializes them instead of the stale flat DOM.
   *
   * When uncommitted typing has diverged the DOM text from the store text, the
   * DOM stays the source of truth for the characters and the editing overlay
   * does NOT overwrite them. Instead only the style delta between the previous
   * and new store runs is applied, mapped across the divergence, so typed
   * characters survive and pick up the style only when the selection visually
   * covered them.
   */
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    const nextRuns = element.richText ?? [];
    if (syncedRunsRef.current === null) {
      // The DOM was built from the initial runs, or from the flat text as a
      // single run — that flat run is the baseline for the first sync.
      syncedRunsRef.current = nextRuns.length
        ? nextRuns
        : [{ text: element.text ?? '' } as TextRun];
      return;
    }
    const prevRuns = syncedRunsRef.current;
    if (JSON.stringify(prevRuns) === JSON.stringify(nextRuns)) return;
    const prevText = prevRuns.map((run) => run.text).join('');
    const nextText = nextRuns.map((run) => run.text).join('');
    // Only styling changed in the store — the panel never edits text. A text
    // change here means a store-side replace this overlay should not fight.
    if (prevText !== nextText) {
      syncedRunsRef.current = nextRuns;
      return;
    }
    syncedRunsRef.current = nextRuns;
    const domRuns = serializeHtml(editor.innerHTML, element);
    const domText = domRuns.map((run) => run.text).join('');
    if (domText === nextText) {
      const nextHtml = nextRuns.length
        ? runsToHtml(nextRuns, element)
        : textToHtml(element.text || '');
      if (nextHtml !== editor.innerHTML) editor.innerHTML = nextHtml;
    } else if (nextRuns.length) {
      const align = alignEditorTexts(domText, nextText);
      let rebased = domRuns;
      for (const range of diffRunStyles(prevRuns, nextRuns)) {
        rebased = applyStyleToRunsRange(
          rebased,
          storeToDomOffset(align, range.start, true),
          storeToDomOffset(align, range.end, false),
          range.style
        );
      }
      const rebasedHtml = runsToHtml(mergeRuns(rebased, element), element);
      if (rebasedHtml !== editor.innerHTML) editor.innerHTML = rebasedHtml;
    }
    // When runs were cleared while the text diverged, the DOM keeps whatever
    // the user typed; the commit serializes it as flat text.
    const offsets = savedOffsetsRef.current;
    if (!offsets) return;
    const range = offsetsToRange(editor, offsets.start, offsets.end);
    const selection = window.getSelection();
    if (range && selection) {
      selection.removeAllRanges();
      selection.addRange(range);
    }
  });

  /**
   * An overlay settles exactly once. `settled` guards the three exits (blur
   * commit, Escape discard, unmount) against each other: a blur commits and
   * unmounts the overlay, and the unmount must not commit the same edit a
   * second time — nor commit at all after an Escape discard.
   */
  const settledRef = useRef(false);

  const commit = useCallback(() => {
    if (settledRef.current) return;
    settledRef.current = true;
    const currentHtml =
      editorRef.current?.innerHTML ?? editorNodeRef.current?.innerHTML ?? '';
    const initial = initialElementRef.current;
    const inspectorRunsChanged =
      JSON.stringify(element.richText ?? []) !== JSON.stringify(initial.richText ?? []);
    // Nothing touched the editor and the store runs: the DOM is exactly the
    // markup the overlay built. Reserializing it cannot gain anything — a
    // style that only lives on an empty trailing line has no glyphs, and so no
    // DOM node to serialize back — and would clear the run style it carries
    // for no edit. Compare the DOM's own serialization, not the escaped source
    // (quotes and non-breaking spaces come back raw from `innerHTML`).
    if (
      currentHtml === (initialDomHtmlRef.current ?? initialHtmlRef.current ?? '') &&
      !inspectorRunsChanged &&
      !fontSizeDeltaRef.current
    ) {
      onComplete();
      return;
    }
    const serializedRuns = serializeHtml(currentHtml, initial);
    const serializedText = serializedRuns.map((run) => run.text).join('');
    const initialRuns = serializeHtml(initialHtmlRef.current ?? '', initial);
    const domFormattingChanged =
      JSON.stringify(serializedRuns) !== JSON.stringify(initialRuns);
    const domMatchesInspectorRuns =
      JSON.stringify(serializedRuns) ===
      JSON.stringify(serializeHtml(runsToHtml(element.richText ?? [], element), initial));
    const useInspectorRuns =
      inspectorRunsChanged &&
      serializedText === (initial.text ?? '') &&
      (!domFormattingChanged || domMatchesInspectorRuns);
    const baseRuns = useInspectorRuns ? element.richText ?? serializedRuns : serializedRuns;
    const adjustedRuns = !useInspectorRuns && initial.richText?.length && fontSizeDeltaRef.current
      ? baseRuns.map((run) => ({
          ...run,
          fontSize: boundedFontSize(
            run.fontSize ?? initial.fontSize ?? 16,
            fontSizeDeltaRef.current
          ),
        }))
      : baseRuns;
    const { runs, truncated, coalesced } = capTextRuns(adjustedRuns);
    if (truncated) {
      toaster.show(
        t('designer_text_paste_limit', 'Pasted text was shortened to the 20,000-character limit.'),
        'warning'
      );
    }
    if (coalesced) {
      toaster.show(
        t('designer_run_paste_limit', 'Pasted rich text was simplified to the 1,000-run limit.'),
        'warning'
      );
    }
    const next = buildTextEditCommit(runs, element);
    if (
      next.text !== (element.text ?? '') ||
      JSON.stringify(next.richText ?? []) !== JSON.stringify(element.richText ?? [])
    ) {
      onUpdate(element.id, next);
    }
    onComplete();
  }, [element, onUpdate, onComplete, toaster, t]);

  // Read through a ref so the unmount cleanup (mounted once) always runs the
  // CURRENT commit closure rather than the first render's.
  const commitRef = useRef(commit);
  useEffect(() => {
    commitRef.current = commit;
  });

  /**
   * End the session without a commit. The overlay is about to unmount with no
   * blur, so the Text panel's remembered highlight no longer addresses any
   * visible text — tell it to forget the range before the editor node goes.
   */
  const discard = useCallback(() => {
    if (settledRef.current) return;
    settledRef.current = true;
    announceTextEditDiscarded(element.id);
    onComplete();
  }, [element.id, onComplete]);

  useEffect(
    () => () => {
      // Unmount without a blur means the edit target vanished mid-edit
      // (output switch, undo, a collab doc replace). Commit through the same
      // path rather than dropping the typed text; the canvas's onUpdate
      // re-resolves the target, so a genuinely gone element is a no-op and
      // only the state cleanup matters. The panel must not keep styling a
      // remembered range for a session that ended this way either.
      if (settledRef.current) return;
      commitRef.current();
      announceTextEditDiscarded(element.id);
    },
    [element.id]
  );

  const handleBlur = (e: React.FocusEvent<HTMLDivElement>) => {
    if ((e.relatedTarget as HTMLElement | null)?.closest('[data-text-editing-toolbar]')) return;
    commit();
  };

  const applyTextColor = (color: string) => {
    const editor = editorRef.current;
    if (!editor) return;
    const selection = window.getSelection();
    const liveRange = selection?.rangeCount && editor.contains(selection.anchorNode)
      ? selection.getRangeAt(0)
      : null;
    const range = liveRange ?? savedRangeRef.current;
    editor.focus();
    if (range && selection) {
      selection.removeAllRanges();
      selection.addRange(range);
    }
    if (range && !range.collapsed) {
      document.execCommand('styleWithCSS', false, 'true');
      document.execCommand('foreColor', false, color);
    } else {
      editor.style.color = color;
      onUpdate(element.id, { fill: color });
    }
    savedRangeRef.current = range;
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      // Discard: settle WITHOUT committing, but always complete — a settled
      // overlay that stayed mounted would keep the Konva text hidden.
      discard();
      return;
    }
    const fontSizeDelta = fontSizeShortcutDelta(e);
    if (fontSizeDelta) {
      e.preventDefault();
      e.stopPropagation();
      fontSizeDeltaRef.current += fontSizeDelta;
      onAdjustFontSize?.(fontSizeDelta);
      return;
    }
    // Inline style toggles, straight on the contentEditable DOM: the blur
    // commit serialises the <b>/<i>/<u>/<strike> the browser wraps the
    // selection in, so the runs pick the style up without leaving the editor.
    if (e.ctrlKey || e.metaKey) {
      const key = e.key.toLowerCase();
      const command =
        key === 'b'
          ? 'bold'
          : key === 'i'
          ? 'italic'
          : key === 'u'
          ? 'underline'
          : key === 'x' && e.shiftKey
          ? 'strikeThrough'
          : null;
      if (command) {
        e.preventDefault();
        document.execCommand(command);
      }
    }
  };

  // Match the canvas HUD: the Stage is offset by the viewport (stageRect.x/y),
  // which is a screen-space translation applied AFTER scaling the element coords.
  // No inset: the canvas paints the text box edge-to-edge, so an offset or a
  // narrower wrap here is what made the glyphs sit off the canvas rendering.
  const left = element.x * scale + stageRect.x;
  const top = element.y * scale + stageRect.y;
  const width = element.width * scale;
  const minHeight = Math.max(element.height * scale, 20);
  // Vertical Type keeps the horizontal source string editable — the committed
  // text stays the source — but the editor mirrors what the renderers draw:
  // upright glyphs stacked in vertical-rl columns, measured at the projected
  // (grapheme-per-line) fit so an auto-fit layer matches the canvas size.
  // Curved/on-path layers keep their own geometry and edit horizontally.
  const vertical =
    element.textOrientation === 'vertical' && !element.textPath && !(element.curve || 0);

  return (
    <>
      <div
        data-text-editing-toolbar
        className="absolute flex items-center gap-1 rounded-md border border-studioBorder bg-newBgColorInner p-1 shadow-lg"
        style={{ left: `${left}px`, top: `${Math.max(4, top - 36)}px`, zIndex: 101 }}
      >
        <input
          type="color"
          aria-label={t('designer_text_color', 'Text color')}
          title={t('designer_text_color_selection', 'Color selected text')}
          onMouseDown={(e) => {
            const selection = window.getSelection();
            savedRangeRef.current = selection?.rangeCount
              ? selection.getRangeAt(0).cloneRange()
              : null;
            e.preventDefault();
            e.stopPropagation();
          }}
          defaultValue={/^#[0-9a-f]{6}$/i.test(element.fill || '') ? element.fill : '#000000'}
          onChange={(e) => applyTextColor(e.currentTarget.value)}
          className="h-7 w-8 cursor-pointer rounded-sm border border-studioBorder bg-transparent p-0.5"
        />
      </div>
      <div
        ref={editorRef}
        data-text-editor-id={element.id}
        contentEditable
        suppressContentEditableWarning
        onBlur={handleBlur}
        onKeyDown={handleKeyDown}
        style={{
          position: 'absolute',
          left: `${left}px`,
          top: `${top}px`,
          // Condensed the same way the canvas paints it, from the same origin the
          // box is positioned at — otherwise the glyphs jump on blur.
          transform: element.textScaleX ? `scaleX(${element.textScaleX})` : undefined,
          transformOrigin: 'left top',
          writingMode: vertical ? 'vertical-rl' : undefined,
          textOrientation: vertical ? 'upright' : undefined,
          width: `${Math.max(width, 20) / (element.textScaleX || 1)}px`,
          minHeight: `${minHeight}px`,
          fontFamily: element.fontFamily || 'Arial',
          // The canvas paints flat text at the FITTED size (shrink-to-fit), so the
          // overlay must match it or the string reflows the moment editing ends.
          // Vertical layers fit the projected grapheme lines, not the source.
          fontSize: `${fittedFontSize(vertical ? projectTextOrientation(element) : element) * scale}px`,
          fontWeight: element.fontWeight ?? 400,
          fontStyle: element.fontStyle === 'italic' ? 'italic' : 'normal',
          color: element.fill || '#000000',
          textAlign: element.align || 'left',
          lineHeight: element.lineHeight || 1.2,
          letterSpacing: `${(element.letterSpacing || 0) * scale}px`,
          background: 'transparent',
          border: 'none',
          outline: 'none',
          resize: 'none',
          overflow: 'hidden',
          whiteSpace: 'pre-wrap',
          wordWrap: 'break-word',
          zIndex: 100,
        }}
      />
    </>
  );
};
