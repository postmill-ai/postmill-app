import { describe, it, expect, vi } from 'vitest';
import {
  buildFontSizeUpdate,
  buildTextElementPatch,
  getSelectionOffsets,
  selectionForElement,
} from './text-format-panel';
import { growBoxFor } from '../measure-text';
import type { DesignerElement, TextRun } from '../designer.store';
import type { MeasureText } from '@postmill-ai/nestjs-libraries/media/designer-doc/fit-text';

vi.mock('../fonts', () => ({
  DESIGNER_FONTS: [],
  ensureFontLoaded: () => Promise.resolve(),
}));

vi.mock('../measure-text', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../measure-text')>()),
  fittedFontSize: (el: { fontSize?: number }) => el.fontSize ?? 16,
}));

/** Fixed-width glyphs (0.5em), so every measurement below is exact. */
const measure: MeasureText = (text, size) => text.length * size * 0.5;

const baseText = (over: Partial<DesignerElement> = {}): DesignerElement =>
  ({
    id: 't1',
    type: 'text',
    x: 0,
    y: 0,
    width: 100,
    height: 24,
    rotation: 0,
    opacity: 1,
    locked: false,
    hidden: false,
    text: 'hello world',
    fontSize: 16,
    fontFamily: 'Inter',
    fill: '#000000',
    ...over,
  } as DesignerElement);

describe('growBoxFor', () => {
  it('wraps at the REQUESTED size, not the current one', () => {
    // At the current 16px, 'hello world' measures 88px — one line. At the
    // requested 40px it measures 220px and wraps to two: the box has to grow
    // for the two-line wrap or the fitter shrinks the font right back.
    const patch = growBoxFor(baseText(), 40, measure);
    expect(patch.height).toBe(Math.ceil(2 * 1.2 * 40));
  });

  it('never shrinks the box', () => {
    const patch = growBoxFor(baseText({ height: 200 }), 16, measure);
    expect(patch.height).toBeUndefined();
    expect(patch.width).toBeUndefined();
  });

  it('grows the width when a single unwrapped word overflows', () => {
    // One 20-char word at 40px: 400px wide, and a word is never split, so
    // height alone could never make the size honest.
    const patch = growBoxFor(
      baseText({ text: 'supercalifragilistic' }),
      40,
      measure
    );
    expect(patch.width).toBe(400);
    expect(patch.height).toBe(Math.ceil(1.2 * 40));
  });

  it('counts paragraph spacing in the required height', () => {
    const patch = growBoxFor(
      baseText({ text: 'aa\nbb', paragraphSpacing: 10 }),
      20,
      measure
    );
    expect(patch.height).toBe(Math.ceil(2 * 1.2 * 20) + 10);
  });

  it('clamps explicit growth to the output and preserves alignment anchors', () => {
    const patch = growBoxFor(
      baseText({
        x: 50, y: 50, align: 'center', verticalAlign: 'middle',
        text: 'supercalifragilistic',
      }),
      40,
      measure,
      { width: 300, height: 100 }
    );
    expect(patch).toEqual({ width: 300, height: 48, x: 0, y: 38 });
  });

  it('does not move an oversized manual box when bounds prevent further growth', () => {
    expect(growBoxFor(
      baseText({
        x: 50, y: 50, width: 400, height: 200,
        align: 'center', verticalAlign: 'middle', text: 'supercalifragilistic',
      }),
      80,
      measure,
      { width: 300, height: 100 }
    )).toEqual({});
  });

  it('leaves rich, curved and on-path text alone — they render the authored size', () => {
    expect(
      growBoxFor(
        baseText({ richText: [{ text: 'hello world' } as TextRun] }),
        40,
        measure
      )
    ).toEqual({});
    expect(growBoxFor(baseText({ curve: 30 }), 40, measure)).toEqual({});
    expect(growBoxFor(baseText({ textPath: 'M 0,0 L 10,10' }), 40, measure)).toEqual(
      {}
    );
  });

  it('returns nothing for non-text elements or without a measure', () => {
    expect(growBoxFor(null, 40, measure)).toEqual({});
    expect(
      growBoxFor({ ...baseText(), type: 'shape' } as DesignerElement, 40, measure)
    ).toEqual({});
    // jsdom has no canvas backend, so the panel's own measure is unavailable —
    // the box is left exactly as authored rather than grown on a guess.
    expect(growBoxFor(baseText(), 40, null)).toEqual({});
  });
});

describe('buildFontSizeUpdate', () => {
  it('computes growth and position independently for each selected element', () => {
    const first = buildFontSizeUpdate(
      baseText({ x: 100, align: 'center', text: 'supercalifragilistic' }),
      40,
      { width: 1000, height: 400 },
      measure
    );
    const second = buildFontSizeUpdate(
      baseText({ x: 600, align: 'center', text: 'supercalifragilistic' }),
      40,
      { width: 1000, height: 400 },
      measure
    );

    expect(first).toMatchObject({ fontSize: 40, width: 400, x: 0 });
    expect(second).toMatchObject({ fontSize: 40, width: 400, x: 450 });
  });

  it('changes only the authored ceiling when auto-fit owns fitting', () => {
    const element = baseText({
      autoFit: true,
      text: 'supercalifragilistic',
      width: 200,
      height: 40,
    });
    expect(
      buildFontSizeUpdate(element, 40, { width: 1000, height: 400 }, measure)
    ).toEqual({ fontSize: 40 });
  });
});

describe('buildTextElementPatch', () => {
  const richEl = () =>
    baseText({
      richText: [{ text: 'hello' } as TextRun],
    });

  it('writes run styles to the element too when the change covers the whole text', () => {
    const patch = buildTextElementPatch(richEl(), { fontFamily: 'Georgia' }, null);
    // The picker label, run fallbacks, newly typed chars and curved text all
    // read the ELEMENT-level style — writing only the runs left it at 'Inter'.
    expect(patch.fontFamily).toBe('Georgia');
    expect(patch.richText).toEqual([{ text: 'hello', fontFamily: 'Georgia' }]);
  });

  it('keeps a genuine sub-selection run-level only', () => {
    const patch = buildTextElementPatch(
      richEl(),
      { fontFamily: 'Georgia' },
      { start: 0, end: 2 }
    );
    expect(patch.fontFamily).toBeUndefined();
    expect(patch.richText).toEqual([
      { text: 'he', fontFamily: 'Georgia' },
      { text: 'llo' },
    ]);
  });

  it('creates rich runs for a partial selection in otherwise flat text', () => {
    const patch = buildTextElementPatch(
      baseText(),
      { fontWeight: 700 },
      { start: 0, end: 5 }
    );
    expect(patch.fontWeight).toBeUndefined();
    expect(patch.richText).toEqual([
      { text: 'hello', fontWeight: 700 },
      { text: ' world' },
    ]);
  });

  it('applies run styles straight to the element when it has no runs', () => {
    const patch = buildTextElementPatch(
      baseText(),
      { fontFamily: 'Georgia', fontWeight: 700 },
      null
    );
    expect(patch.fontFamily).toBe('Georgia');
    expect(patch.fontWeight).toBe(700);
    expect(patch.richText).toBeUndefined();
  });

  it('passes element-level keys through alongside the run split', () => {
    const patch = buildTextElementPatch(
      richEl(),
      { fontSize: 30, align: 'center' },
      null
    );
    expect(patch.align).toBe('center');
    expect(patch.fontSize).toBe(30);
    expect(patch.richText?.[0].fontSize).toBe(30);
  });

  it('touches nothing when the update has no run-style keys', () => {
    const patch = buildTextElementPatch(richEl(), { lineHeight: 1.5 }, null);
    expect(patch).toEqual({ lineHeight: 1.5 });
  });
});

describe('getSelectionOffsets', () => {
  const selectRange = (node: Node, start: number, end: number): Selection => {
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, end);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    return selection;
  };

  it('counts a line break so the selection after it styles the intended slice', () => {
    const element = baseText({
      id: 't1',
      text: 'ab\ncd',
      richText: [{ text: 'ab\ncd' } as TextRun],
    });
    const editor = document.createElement('div');
    editor.setAttribute('data-text-editor-id', 't1');
    // runsToHtml emits the run text's '\n' as a <br>.
    editor.innerHTML = 'ab<br>cd';
    document.body.appendChild(editor);
    const selection = selectRange(editor.childNodes[2], 0, 2);
    try {
      const offsets = getSelectionOffsets('t1');
      if (!offsets) throw new Error('selection offsets were not measured');
      // 'cd' starts at offset 3 of 'ab\ncd': 'ab' plus the break. Measuring
      // with Range.toString() skipped the break and styled '\nc' at [2, 4).
      expect(offsets).toEqual({ start: 3, end: 5 });

      const patch = buildTextElementPatch(element, { fontWeight: 700 }, offsets);
      expect(patch.richText).toEqual([
        { text: 'ab\n' },
        { text: 'cd', fontWeight: 700 },
      ]);
    } finally {
      selection.removeAllRanges();
      editor.remove();
    }
  });

  it('counts the newline a div block adds when Chrome splits lines', () => {
    const element = baseText({
      id: 't1',
      text: 'ab\ncd',
      richText: [{ text: 'ab\ncd' } as TextRun],
    });
    const editor = document.createElement('div');
    editor.setAttribute('data-text-editor-id', 't1');
    // What Enter inside the contenteditable produces in Chrome: a div starts
    // the rest of the line, and the commit serializer emits its '\n' first.
    editor.innerHTML = 'ab<div>cd</div>';
    document.body.appendChild(editor);
    const cd = editor.querySelector('div')!.firstChild as Text;
    const selection = selectRange(cd, 0, 2);
    try {
      const offsets = getSelectionOffsets('t1');
      if (!offsets) throw new Error('selection offsets were not measured');
      expect(offsets).toEqual({ start: 3, end: 5 });

      const patch = buildTextElementPatch(element, { fontWeight: 700 }, offsets);
      expect(patch.richText).toEqual([
        { text: 'ab\n' },
        { text: 'cd', fontWeight: 700 },
      ]);
    } finally {
      selection.removeAllRanges();
      editor.remove();
    }
  });
});

describe('selectionForElement', () => {
  it('styles the intended slice when typing has not been committed yet', () => {
    const element = baseText({
      id: 't1',
      text: 'abcd',
      richText: [{ text: 'abcd' } as TextRun],
    });
    const editor = document.createElement('div');
    editor.setAttribute('data-text-editor-id', 't1');
    // The user typed 'X' after 'ab' during the edit; the store still reads
    // 'abcd' because typing only commits on blur. Selecting 'cd' measures DOM
    // offsets [3, 5), which must be mapped onto store offsets [2, 4).
    editor.textContent = 'abXcd';
    document.body.appendChild(editor);
    try {
      const selection = selectionForElement(element, { start: 3, end: 5 });
      expect(selection).toEqual({ start: 2, end: 4 });

      const patch = buildTextElementPatch(element, { fontWeight: 700 }, selection);
      expect(patch.richText).toEqual([
        { text: 'ab' },
        { text: 'cd', fontWeight: 700 },
      ]);
    } finally {
      editor.remove();
    }
  });
});
