import { describe, expect, it } from 'vitest';
import { createCanvas } from 'canvas';
import { applyTextReveal } from './text-reveal';
import { drawVideoText, layoutCaptionWords, layoutVideoText, videoTextLayoutSource } from './video-text-layout';
import { stripExportsNamespace } from '../design-render/frame-renderer-script';

const tenPx = (text: string) => [...text].length * 10;

describe('layoutVideoText', () => {
  it('wraps at word boundaries like Konva', () => {
    expect(layoutVideoText('one two three', 65, 100, 10, tenPx)).toEqual([
      { text: 'one', width: 30, lastInParagraph: false },
      { text: 'two', width: 30, lastInParagraph: false },
      { text: 'three', width: 50, lastInParagraph: true },
    ]);
  });

  it('splits long tokens and clips overflow lines to the box', () => {
    expect(layoutVideoText('abcdefgh', 40, 15, 10, tenPx)).toEqual([
      { text: 'abcd', width: 40, lastInParagraph: true },
    ]);
  });

  it('preserves explicit empty paragraphs', () => {
    expect(layoutVideoText('a\n\nb', 100, 30, 10, tenPx).map((line) => line.text)).toEqual([
      'a',
      '',
      'b',
    ]);
  });
});

describe('layoutCaptionWords', () => {
  it('keeps an oversized first word unsplit and reports it as overflow', () => {
    const layout = layoutCaptionWords([{ word: 'abcdefgh' }], 40, 100, 10, tenPx);
    expect(layout.words).toEqual([
      {
        word: 'abcdefgh', x: 0, y: 0, width: 80, fontSize: 10,
        paintedLeft: 0, paintedRight: 80, paintedTop: 0, paintedBottom: 10,
      },
    ]);
    expect(layout.contentWidth).toBe(80);
    expect(layout.contentHeight).toBe(10);
    expect(layout.paintedLeft).toBe(0);
    expect(layout.paintedRight).toBe(80);
    expect(layout.overflowX).toBe(true);
    expect(layout.overflowY).toBe(false);
  });

  it('wraps only after the line holds a word, using caption line height', () => {
    const layout = layoutCaptionWords(
      [{ word: 'one' }, { word: 'two' }, { word: 'three' }],
      65,
      100,
      10,
      tenPx
    );
    expect(layout.words.map((word) => [word.word, word.x, word.y])).toEqual([
      ['one', 0, 0],
      ['two', 0, 13.5],
      ['three', 0, 27],
    ]);
    expect(layout.overflowX).toBe(false);
    expect(layout.overflowY).toBe(false);
  });

  it('reports the painted top of a first-line scaled word above the authored box', () => {
    const layout = layoutCaptionWords([{ word: 'a', scale: 1.18 }], 100, 20, 10, tenPx);
    const word = layout.words[0];
    expect(word.fontSize).toBeCloseTo(11.8);
    // The renderer grows a word from its baseline, so it paints 1.8px above.
    expect(word.paintedTop).toBeCloseTo(-1.8);
    expect(word.paintedBottom).toBeCloseTo(10);
    expect(layout.paintedTop).toBeCloseTo(-1.8);
    expect(layout.paintedBottom).toBeCloseTo(10);
    expect(layout.contentHeight).toBe(10);
    expect(layout.overflowX).toBe(false);
    expect(layout.overflowY).toBe(true);
  });

  it('includes background and stroke ink in the painted extent', () => {
    const layout = layoutCaptionWords(
      [{ word: 'a', background: true }, { word: 'b' }],
      100,
      20,
      10,
      tenPx,
      { strokeWidth: 4 }
    );
    // Word "a": background starts 2px above the glyph top and ends 2px below
    // it; the 4px stroke adds 2px either side. Word "b" has only the stroke.
    expect(layout.words[0].paintedLeft).toBe(-2);
    expect(layout.words[0].paintedRight).toBe(12);
    expect(layout.words[0].paintedTop).toBe(-2);
    expect(layout.words[0].paintedBottom).toBe(12);
    expect(layout.words[1].paintedLeft).toBe(18);
    expect(layout.words[1].paintedRight).toBe(32);
    expect(layout.words[1].paintedTop).toBe(-2);
    expect(layout.words[1].paintedBottom).toBe(12);
    expect(layout.paintedLeft).toBe(-2);
    expect(layout.paintedRight).toBe(32);
    expect(layout.paintedTop).toBe(-2);
    expect(layout.paintedBottom).toBe(12);
    expect(layout.overflowX).toBe(true);
    expect(layout.overflowY).toBe(true);
  });

  it('reports a line below the authored box and measures scaled words', () => {
    const layout = layoutCaptionWords(
      [
        { word: 'a' },
        { word: 'b', scale: 1.18 },
        { word: 'c' },
      ],
      25,
      20,
      10,
      (text, size) => [...text].length * size
    );
    expect(layout.words[1]).toMatchObject({ word: 'b' });
    expect(layout.words[1].fontSize).toBeCloseTo(11.8);
    expect(layout.overflowX).toBe(false);
    expect(layout.overflowY).toBe(true);
  });
});

describe('drawVideoText', () => {
  it('aligns left, center and right against measured line widths', () => {
    for (const [align, expectedX] of [['left', 0], ['center', 15], ['right', 30]] as const) {
      const calls: { text: string; x: number; y: number }[] = [];
      const ctx = {
        font: '',
        fillStyle: '',
        textBaseline: '',
        textAlign: '',
        measureText: (text: string) => ({ width: tenPx(text) }),
        fillText: (text: string, x: number, y: number) => calls.push({ text, x, y }),
      };
      drawVideoText(ctx, { text: 'ab', width: 50, height: 10, fontSize: 10, align });
      expect(calls).toEqual([{ text: 'ab', x: expectedX, y: 5 }]);
    }
  });

  it('draws vertical text one grapheme per line without changing the source', () => {
    const calls: { text: string; x: number; y: number }[] = [];
    const ctx = {
      font: '',
      fillStyle: '',
      textBaseline: '',
      textAlign: '',
      measureText: (text: string) => ({ width: tenPx(text) }),
      fillText: (text: string, x: number, y: number) => calls.push({ text, x, y }),
    };
    const options = {
      text: 'A🙂B', textOrientation: 'vertical' as const,
      width: 20, height: 30, fontSize: 10,
    };
    drawVideoText(ctx, options);
    expect(calls).toEqual([
      { text: 'A', x: 0, y: 5 },
      { text: '🙂', x: 0, y: 15 },
      { text: 'B', x: 0, y: 25 },
    ]);
    expect(options.text).toBe('A🙂B');
  });

  it('keeps vertical orientation in the serialized frame-renderer implementation', () => {
    const injectedDraw = new Function(
      `${stripExportsNamespace(videoTextLayoutSource())}\nreturn drawVideoText;`
    )() as typeof drawVideoText;
    const calls: string[] = [];
    injectedDraw({
      font: '', fillStyle: '', textBaseline: '', textAlign: '',
      measureText: (text: string) => ({ width: tenPx(text) }),
      fillText: (text: string) => { calls.push(text); },
    }, {
      text: 'AB', textOrientation: 'vertical', width: 20, height: 20, fontSize: 10,
    });
    expect(calls).toEqual(['A', 'B']);
  });

  it('includes italic and weight in the canvas font shorthand', () => {
    const ctx = {
      font: '',
      fillStyle: '',
      textBaseline: '',
      textAlign: '',
      measureText: (text: string) => ({ width: tenPx(text) }),
      fillText: () => undefined,
    };
    drawVideoText(ctx, {
      text: 'ab', width: 50, height: 10, fontSize: 10,
      fontFamily: 'Inter', fontWeight: 700, fontStyle: 'italic',
    });
    expect(ctx.font).toBe('italic 700 10px "Inter"');
  });

  it('justifies non-final lines with word offsets, leaving paragraph-final lines alone', () => {
    const calls: { text: string; x: number; y: number }[] = [];
    const ctx = {
      font: '',
      fillStyle: '',
      textBaseline: '',
      textAlign: '',
      measureText: (text: string) => ({ width: tenPx(text) }),
      fillText: (text: string, x: number, y: number) => calls.push({ text, x, y }),
    };
    drawVideoText(ctx, {
      text: 'a b c\nx y',
      width: 40,
      height: 30,
      fontSize: 10,
      align: 'justify',
    });
    expect(calls).toEqual([
      { text: 'a', x: 0, y: 5 },
      { text: ' ', x: 20, y: 5 },
      { text: 'b', x: 30, y: 5 },
      { text: 'c', x: 0, y: 15 },
      { text: 'x y', x: 0, y: 25 },
    ]);
  });

  it('paints a solid outline before a multi-stop gradient fill at the aligned position', () => {
    const calls: { kind: string; text: string; x: number; y: number }[] = [];
    const gradient = { stops: [0, 0.4, 1] };
    const ctx = {
      font: '',
      fillStyle: '' as unknown,
      strokeStyle: '' as unknown,
      lineWidth: 0,
      miterLimit: 10,
      textBaseline: '',
      textAlign: '',
      measureText: (text: string) => ({ width: tenPx(text) }),
      strokeText: (text: string, x: number, y: number) => calls.push({ kind: 'stroke', text, x, y }),
      fillText: (text: string, x: number, y: number) => calls.push({ kind: 'fill', text, x, y }),
    };
    drawVideoText(ctx, {
      text: 'ab', width: 50, height: 10, fontSize: 10, align: 'right',
      fontFamily: 'Inter', fontWeight: 700, fontStyle: 'italic',
      fill: gradient,
      textStroke: { color: '#123456', width: 3 },
    });
    expect(calls).toEqual([
      { kind: 'stroke', text: 'ab', x: 30, y: 5 },
      { kind: 'fill', text: 'ab', x: 30, y: 5 },
    ]);
    expect(ctx.fillStyle).toBe(gradient);
    expect(ctx.strokeStyle).toBe('#123456');
    expect(ctx.lineWidth).toBe(3);
    expect(ctx.miterLimit).toBe(2);
    expect(ctx.font).toBe('italic 700 10px "Inter"');
  });

  it('lays out the revealed prefix independently at each typewriter frame', () => {
    const text = 'ab cd';
    const revealed = applyTextReveal(text, { mode: 'chars', durationMs: 1000 }, 500, 1000);
    expect(revealed).toBe('ab ');
    expect(layoutVideoText(revealed, 45, 20, 10, tenPx).map((line) => line.text)).toEqual(['ab ']);
  });

  it.each([1, 2])('paints multiline and long-token text without export clipping at %sx', (scale) => {
    const canvas = createCanvas(120 * scale, 50 * scale);
    const ctx = canvas.getContext('2d');
    ctx.scale(scale, scale);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 120, 50);
    drawVideoText(ctx as never, {
      text: 'First line\nABCDEFGHIJKL',
      width: 120,
      height: 50,
      fontSize: 20,
      fontFamily: 'Custom Test Sans',
      fontWeight: 700,
      fill: '#000000',
      align: 'left',
    });

    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    let darkPixels = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i] < 100 && pixels[i + 3] > 0) darkPixels++;
    }
    expect(darkPixels).toBeGreaterThan(50 * scale * scale);
  });
});
