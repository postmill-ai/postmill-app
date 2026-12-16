import { describe, it, expect, vi } from 'vitest';
import { escapeForScriptTag, FRAME_RENDERER_SCRIPT, stripExportsNamespace } from './frame-renderer-script';
import { interpolateClipKeyframes } from '../designer-doc/keyframes';
import { interpolateClipWithMotionPath } from '../designer-doc/motion-path';
import { sourceTimeForPlayhead } from '../designer-doc/speed-curve';
import { transitionAdjustment } from '../designer-doc/transitions';
import { planClipArrangement } from '../designer-doc/clip-arrangement';
import type { VideoOutput } from '../designer-doc/designer-doc.schema';

describe('escapeForScriptTag (0.2 </script> breakout)', () => {
  it('neutralizes a </script> breakout in a user-controlled composition value', () => {
    const output = { name: '</script><script>window.__pwned=1</script>' };
    const escaped = escapeForScriptTag(output);

    // The literal closing tag must not survive — no way to end the inline <script>.
    expect(escaped).not.toContain('</script>');
    expect(escaped.toLowerCase()).not.toContain('</script');
    expect(escaped).toContain('\\u003c');

    // Still valid JSON that parses back to the original string (browser sees inert data).
    expect(JSON.parse(escaped)).toEqual(output);
  });

  it('escapes U+2028 / U+2029 line separators that break JS string literals', () => {
    const LS = String.fromCharCode(0x2028);
    const PS = String.fromCharCode(0x2029);
    const raw = `a${LS}b${PS}c`;
    const escaped = escapeForScriptTag(raw);
    expect(escaped).toContain('\\u2028');
    expect(escaped).toContain('\\u2029');
    expect(escaped).not.toContain(LS);
    expect(escaped).not.toContain(PS);
    expect(JSON.parse(escaped)).toBe(raw);
  });

  it('leaves ordinary values intact (round-trips through JSON)', () => {
    const value = { width: 1080, tracks: [{ clips: [{ src: 'https://x/y.png' }] }] };
    expect(JSON.parse(escapeForScriptTag(value))).toEqual(value);
  });
});

/**
 * The third renderer is a string. Nothing type-checks it and nothing imports
 * it, so a broken edit is invisible until a video render fails in production —
 * these run it in a stub page instead.
 */
describe('FRAME_RENDERER_SCRIPT', () => {
  const stubContext = () =>
    new Proxy(
      {},
      {
        get: (_t, prop) => {
          if (prop === 'canvas') return { width: 10, height: 10 };
          return () => undefined;
        },
        set: () => true,
      }
    );

  const run = (
    output: unknown,
    context = stubContext(),
    bufferContext = context,
    created: { width: number; height: number }[] = []
  ) => {
    const canvas = { width: 0, height: 0, getContext: () => context };
    const win: Record<string, unknown> = {
      __DATA: { output, baseUrl: 'https://example.test' },
    };
    const doc = {
      getElementById: () => canvas,
      // The background-texture overlay and text buffers build through this.
      createElement: () => {
        const element = { width: 0, height: 0, getContext: () => bufferContext };
        created.push(element);
        return element;
      },
    };
    const fn = new Function('window', 'document', 'Image', FRAME_RENDERER_SCRIPT);
    fn(win, doc, class {});
    return win.__FRAME_API as {
      preload: () => Promise<void>;
      renderFrame: (ms: number) => Promise<void>;
    };
  };

  const output = {
    id: 'o',
    width: 100,
    height: 100,
    fps: 30,
    durationMs: 1000,
    background: '#000000',
    tracks: [
      {
        id: 'tr',
        type: 'shape',
        clips: [
          {
            id: 'c',
            startMs: 0,
            endMs: 1000,
            shape: 'rect',
            fill: '#ff0000',
            x: 0, y: 0, width: 50, height: 50,
            keyframes: [
              { tMs: 0, props: { x: 0 }, ease: { out: [0.42, 0] } },
              { tMs: 1000, props: { x: 80 }, ease: { in: [0.58, 1] } },
            ],
          },
        ],
      },
    ],
  };

  it('parses and exposes its API', () => {
    const api = run(output);
    expect(typeof api.renderFrame).toBe('function');
    expect(typeof api.preload).toBe('function');
  });

  it('contains no CJS `exports.` references — the browser page has no module namespace', () => {
    // The ...Source() injectors serialize functions with String(fn) over the
    // CJS-compiled build, where tsc rewrites references to exported bindings
    // as `exports.X`. Any leak throws ReferenceError in the render page the
    // first time that code path runs (keyframe easing defaults, shape
    // geometry, caption karaoke). Guard the assembled script.
    expect(FRAME_RENDERER_SCRIPT).not.toMatch(/\bexports\./);
    expect(FRAME_RENDERER_SCRIPT).not.toMatch(/\brequire\(/);
  });

  it('strips tsc CommonJS import aliases from injected function source', () => {
    const source = 'const build = (x) => (0, canvas_color_1.canvasColor)(x);';
    expect(stripExportsNamespace(source)).toBe('const build = (x) => (0, canvasColor)(x);');
  });

  it('eases keyframes that carry NO explicit ease (default-handle path)', async () => {
    // Regression: default ease handles are the compiled-CJS `exports.*` path.
    // A clip keyframed by a canvas drag has no ease handles at all.
    const bare = {
      ...output,
      tracks: [
        {
          id: 'tr',
          type: 'shape',
          clips: [
            {
              ...output.tracks[0].clips[0],
              keyframes: [
                { tMs: 0, props: { x: 0 } },
                { tMs: 1000, props: { x: 80 } },
              ],
            },
          ],
        },
      ],
    };
    const api = run(bare);
    await expect(api.renderFrame(500)).resolves.toBeUndefined();
  });

  it('renders a frame without throwing', async () => {
    const api = run(output);
    await expect(api.renderFrame(500)).resolves.toBeUndefined();
  });

  it('rotates a clip about its origin, like the Konva video canvas', async () => {
    // The canvas never sets a Konva offset, so x/y/rotation mean top-left
    // pivot. Rotating about the centre here moved rotated clips in the export.
    const calls: (string | number)[][] = [];
    const context = new Proxy(
      {},
      {
        get: (_t, prop) => {
          if (prop === 'canvas') return { width: 100, height: 100 };
          if (prop === 'translate' || prop === 'rotate') {
            return (...args: number[]) => {
              calls.push([String(prop), ...args]);
              return undefined;
            };
          }
          return () => undefined;
        },
        set: () => true,
      }
    );
    const rotated = {
      ...output,
      tracks: [{
        id: 'tr',
        type: 'shape',
        clips: [{
          id: 'c', startMs: 0, endMs: 1000, shape: 'rect', fill: '#ff0000',
          x: 10, y: 20, width: 50, height: 40, rotation: 90,
        }],
      }],
    };
    const api = run(rotated, context);
    await api.renderFrame(500);
    expect(calls).toEqual([
      ['translate', 10, 20],
      ['rotate', Math.PI / 2],
    ]);
  });

  it('paints arranged same-time clips in document track order', async () => {
    const shared = {
      ...output,
      tracks: [
        {
          id: 'source', type: 'shape',
          clips: [
            { id: 'selected', startMs: 0, endMs: 1000, shape: 'rect', fill: '#ff0000', x: 0, y: 0, width: 100, height: 100 },
            { id: 'resident', startMs: 2000, endMs: 3000, shape: 'rect', fill: '#00ff00', x: 0, y: 0, width: 100, height: 100 },
          ],
        },
        {
          id: 'target', type: 'shape',
          clips: [{ id: 'target-clip', startMs: 0, endMs: 1000, shape: 'rect', fill: '#0000ff', x: 0, y: 0, width: 100, height: 100 }],
        },
      ],
    } as VideoOutput;
    const planned = planClipArrangement(shared, [
      { trackId: 'source', clipId: 'selected' },
    ], 'forward', () => 'arranged');
    expect(planned.status).toBe('ok');
    if (planned.status !== 'ok') return;

    const fills: string[] = [];
    const state: Record<string, unknown> = {
      canvas: { width: 100, height: 100 },
      fill: () => fills.push(String(state.fillStyle)),
    };
    const context = new Proxy(state, {
      get: (target, prop) => prop in target ? target[prop as string] : () => undefined,
      set: (target, prop, value) => { target[prop as string] = value; return true; },
    });
    await run({ ...shared, tracks: planned.tracks }, context as never).renderFrame(0);
    expect(fills).toEqual(['#0000ff', '#ff0000']);
  });

  it('paints only the incoming clip at a hard-cut frame', async () => {
    const fills: string[] = [];
    const state: Record<string, unknown> = {
      canvas: { width: 100, height: 100 },
      fill: () => fills.push(String(state.fillStyle)),
    };
    const context = new Proxy(state, {
      get: (target, prop) => prop in target ? target[prop as string] : () => undefined,
      set: (target, prop, value) => { target[prop as string] = value; return true; },
    });
    const hardCut = {
      ...output,
      durationMs: 10000,
      tracks: [{
        id: 'hard-cut',
        type: 'shape',
        clips: [
          { id: 'a', startMs: 0, endMs: 5000, shape: 'rect', fill: '#ff0000', x: 0, y: 0, width: 100, height: 100 },
          { id: 'b', startMs: 5000, endMs: 10000, shape: 'rect', fill: '#00ff00', x: 0, y: 0, width: 100, height: 100 },
        ],
      }],
    };

    await run(hardCut, context as never).renderFrame(150 * 1000 / 30);
    expect(fills).toEqual(['#00ff00']);
  });

  it('uses shared Konva-style wrapping, centered baselines and keyframed font size', async () => {
    const calls: { text: string; x: number; y: number }[] = [];
    const state: Record<string, unknown> = {
      canvas: { width: 100, height: 100 },
      measureText: (text: string) => ({ width: [...text].length * 10 }),
      fillText: (text: string, x: number, y: number) => calls.push({ text, x, y }),
    };
    const context = new Proxy(state, {
      get: (target, prop) => prop in target ? target[prop as string] : () => undefined,
      set: (target, prop, value) => { target[prop as string] = value; return true; },
    });
    const textOutput = {
      ...output,
      tracks: [{
        id: 'text-track',
        type: 'text',
        clips: [{
          id: 'text-clip',
          startMs: 0,
          endMs: 1000,
          text: 'ab cd',
          x: 0,
          y: 0,
          width: 45,
          height: 30,
          fontSize: 10,
          align: 'center',
          keyframes: [{ tMs: 0, props: { fontSize: 10 } }],
        }],
      }],
    };
    const api = run(textOutput, context as never);
    await api.renderFrame(0);

    expect(state.textBaseline).toBe('middle');
    expect(state.textAlign).toBe('left');
    expect(state.font).toBe('400 10px "Arial"');
    expect(calls).toEqual([
      { text: 'ab', x: 12.5, y: 5 },
      { text: 'cd', x: 12.5, y: 15 },
    ]);
  });

  it('passes italic and weight through the shared video text painter', async () => {
    const state: Record<string, unknown> = {
      canvas: { width: 100, height: 100 },
      measureText: (text: string) => ({ width: [...text].length * 10 }),
      fillText: () => undefined,
    };
    const context = new Proxy(state, {
      get: (target, prop) => prop in target ? target[prop as string] : () => undefined,
      set: (target, prop, value) => { target[prop as string] = value; return true; },
    });
    const api = run({
      ...output,
      tracks: [{
        id: 'text-track', type: 'text',
        clips: [{
          id: 'italic', startMs: 0, endMs: 1000, text: 'ab',
          x: 0, y: 0, width: 45, height: 30, fontSize: 10,
          fontWeight: 700, fontStyle: 'italic',
        }],
      }],
    }, context as never);
    await api.renderFrame(0);
    expect(state.font).toBe('italic 700 10px "Arial"');
  });

  it('paints revealed keyframed text with shared multi-stop gradients and an outline', async () => {
    const calls: { kind: string; text: string; x: number; y: number }[] = [];
    const stops: [number, string][] = [];
    const gradient = { addColorStop: (offset: number, color: string) => stops.push([offset, color]) };
    const state: Record<string, unknown> = {
      canvas: { width: 100, height: 100 },
      createLinearGradient: () => gradient,
      measureText: (text: string) => ({ width: [...text].length * 10 }),
      strokeText: (text: string, x: number, y: number) => calls.push({ kind: 'stroke', text, x, y }),
      fillText: (text: string, x: number, y: number) => calls.push({ kind: 'fill', text, x, y }),
    };
    const context = new Proxy(state, {
      get: (target, prop) => prop in target ? target[prop as string] : () => undefined,
      set: (target, prop, value) => { target[prop as string] = value; return true; },
    });
    const api = run({
      ...output,
      tracks: [{
        id: 'text-track', type: 'text',
        clips: [{
          id: 'styled-text', startMs: 0, endMs: 1000, text: 'ab cd',
          x: 0, y: 0, width: 45, height: 30, fontSize: 20,
          fontWeight: 700, fontStyle: 'italic', align: 'right',
          textReveal: { mode: 'chars', durationMs: 1000 },
          keyframes: [{ tMs: 0, props: { fontSize: 10 } }],
          textStroke: { color: '#123456', width: 3 },
          fillGradient: {
            type: 'linear', angle: 0,
            stops: [
              { offset: 0, color: '#000000' },
              { offset: 0.4, color: '#ff0000' },
              { offset: 1, color: '#ffffff' },
            ],
          },
        }],
      }],
    }, context as never);
    await api.renderFrame(500);

    expect(state.font).toBe('italic 700 10px "Arial"');
    expect(state.fillStyle).toBe(gradient);
    expect(state.strokeStyle).toBe('#123456');
    expect(state.lineWidth).toBe(3);
    expect(stops).toEqual([
      [0, '#000000'],
      [0.4, '#ff0000'],
      [1, '#ffffff'],
    ]);
    expect(calls).toEqual([
      { kind: 'stroke', text: 'ab ', x: 15, y: 5 },
      { kind: 'fill', text: 'ab ', x: 15, y: 5 },
    ]);
  });

  it('measures caption spacing with the caption font before laying out words', async () => {
    const measurements: { text: string; font: string; baseline: string; width: number }[] = [];
    const wordPositions: { text: string; x: number }[] = [];
    const state: Record<string, unknown> = {
      canvas: { width: 100, height: 100 },
      font: '10px sans-serif',
      textBaseline: 'alphabetic',
      measureText: (text: string) => {
        const font = state.font as string;
        const fontSize = Number.parseFloat(/([\d.]+)px/.exec(font)?.[1] || '10');
        const width = [...text].length * fontSize;
        measurements.push({ text, font, baseline: state.textBaseline as string, width });
        return { width };
      },
      fillText: (text: string, x: number) => wordPositions.push({ text, x }),
    };
    const context = new Proxy(state, {
      get: (target, prop) => prop in target ? target[prop as string] : () => undefined,
      set: (target, prop, value) => { target[prop as string] = value; return true; },
    });
    const api = run({
      ...output,
      tracks: [{
        id: 'caption-track', type: 'caption',
        clips: [{
          id: 'caption-spacing', startMs: 0, endMs: 1000,
          x: 0, y: 0, width: 200, height: 60, fontSize: 40,
          words: [
            { word: 'a', startMs: 0, endMs: 500 },
            { word: 'b', startMs: 500, endMs: 1000 },
          ],
        }],
      }],
    }, context as never);
    await api.renderFrame(0);

    expect(measurements).toEqual([
      { text: ' ', font: '700 40px "Arial"', baseline: 'top', width: 40 },
      { text: 'a', font: '700 40px "Arial"', baseline: 'top', width: 40 },
      { text: 'b', font: '700 40px "Arial"', baseline: 'top', width: 40 },
    ]);
    expect(wordPositions).toEqual([{ text: 'a', x: 0 }, { text: 'b', x: 80 }]);
  });

  it('outlines caption words while preserving active-word solid colors', async () => {
    const calls: { kind: string; text: string }[] = [];
    const gradient = { addColorStop: () => undefined };
    const state: Record<string, unknown> = {
      canvas: { width: 100, height: 100 },
      createLinearGradient: () => gradient,
      measureText: (text: string) => ({ width: [...text].length * 10 }),
      strokeText: (text: string) => calls.push({ kind: 'stroke', text }),
      fillText: (text: string) => calls.push({ kind: 'fill', text }),
    };
    const context = new Proxy(state, {
      get: (target, prop) => prop in target ? target[prop as string] : () => undefined,
      set: (target, prop, value) => { target[prop as string] = value; return true; },
    });
    const api = run({
      ...output,
      tracks: [{
        id: 'caption-track', type: 'caption',
        clips: [{
          id: 'caption', startMs: 0, endMs: 1000,
          x: 0, y: 0, width: 100, height: 30, fontSize: 10,
          words: [
            { word: 'hello', startMs: 0, endMs: 500 },
            { word: 'world', startMs: 500, endMs: 1000 },
          ],
          captionStyle: { preset: 'karaoke', activeColor: '#ff0000' },
          fill: '#ffffff',
          textStroke: { color: '#123456', width: 2 },
          fillGradient: {
            type: 'linear', angle: 0,
            stops: [{ offset: 0, color: '#000000' }, { offset: 1, color: '#ffffff' }],
          },
        }],
      }],
    }, context as never);
    await api.renderFrame(750);

    expect(calls).toEqual([
      { kind: 'stroke', text: 'hello' },
      { kind: 'fill', text: 'hello' },
      { kind: 'stroke', text: 'world' },
      { kind: 'fill', text: 'world' },
    ]);
    expect(state.strokeStyle).toBe('#123456');
    expect(state.lineWidth).toBe(2);
    expect(state.fillStyle).toBe('#ff0000');
  });

  it('samples a speed-0 caption hold at its wordsOffsetMs', async () => {
    const words = [
      { word: 'before', startMs: 0, endMs: 600 },
      { word: 'atcut', startMs: 1200, endMs: 1900 },
      { word: 'after', startMs: 2800, endMs: 3400 },
    ];
    const clip = {
      id: 'caption', startMs: 0, endMs: 4000,
      x: 0, y: 0, width: 100, height: 30, fontSize: 10,
      words,
      captionStyle: { preset: 'karaoke', activeColor: '#ff0000' },
      fill: '#ffffff',
    };
    const draw = async (renderClip: unknown, ms: number) => {
      const painted: { word: string; fill: unknown }[] = [];
      const state: Record<string, unknown> = {
        canvas: { width: 100, height: 100 },
        measureText: (text: string) => ({ width: [...text].length * 10 }),
        fillText: (text: string) => painted.push({ word: text, fill: state.fillStyle }),
      };
      const context = new Proxy(state, {
        get: (target, prop) => prop in target ? target[prop as string] : () => undefined,
        set: (target, prop, value) => { target[prop as string] = value; return true; },
      });
      const api = run({
        ...output,
        durationMs: 4000,
        tracks: [{ id: 'caption-track', type: 'caption', clips: [renderClip] }],
      }, context as never);
      await api.renderFrame(ms);
      return painted;
    };

    const original = await draw(clip, 1500);
    // The hold shows the cut's states: `before` is spoken, `atcut` is active.
    expect(original.find((item) => item.word === 'atcut')?.fill).toBe('#ff0000');
    expect(original.find((item) => item.word === 'before')?.fill).not.toBe('#ff0000');

    const hold = await draw({
      ...clip, id: 'hold', startMs: 1500, endMs: 3500, speed: 0, wordsOffsetMs: 1500,
    }, 2500);
    expect(hold).toEqual(original);
  });

  it.each(['text', 'caption'] as const)(
    'composites %s stroke and fill once at fade opacity with device-scale, overhang-safe bounds',
    async (type) => {
      const mainState: Record<string, unknown> = {
        canvas: { width: 100, height: 100 },
        measureText: (text: string) => ({ width: [...text].length * 10 }),
      };
      const bufferState: Record<string, unknown> = {
        canvas: { width: 100, height: 100 },
        globalAlpha: 1,
        measureText: (text: string) => ({ width: [...text].length * 10 }),
      };
      const composites: { alpha: number; x: number; y: number; width: number; height: number }[] = [];
      const bufferPaints: { kind: string; alpha: number }[] = [];
      const mainGlyphs: string[] = [];
      const created: { width: number; height: number }[] = [];
      mainState.drawImage = (
        _buffer: unknown, _sx: number, _sy: number, _sw: number, _sh: number,
        x: number, y: number, width: number, height: number
      ) => composites.push({ alpha: mainState.globalAlpha as number, x, y, width, height });
      mainState.fillText = () => mainGlyphs.push('fill');
      mainState.strokeText = () => mainGlyphs.push('stroke');
      bufferState.fillText = () => bufferPaints.push({ kind: 'fill', alpha: bufferState.globalAlpha as number });
      bufferState.strokeText = () => bufferPaints.push({ kind: 'stroke', alpha: bufferState.globalAlpha as number });
      const context = (state: Record<string, unknown>) => new Proxy(state, {
        get: (target, prop) => prop in target ? target[prop as string] : () => undefined,
        set: (target, prop, value) => { target[prop as string] = value; return true; },
      });
      const baseClip = {
        id: type, startMs: 0, endMs: 1000, opacity: 0.5,
        x: 0, y: 0, width: 100, height: 30, fontSize: 10,
        fill: '#ffffff', textStroke: { color: '#123456', width: 2 },
      };
      const clip = type === 'text'
        ? { ...baseClip, text: 'hello' }
        : { ...baseClip, words: [{ word: 'hello', startMs: 0, endMs: 1000 }] };

      const api = run({
        ...output,
        renderScale: 2,
        tracks: [{ id: `${type}-track`, type, clips: [clip] }],
      }, context(mainState) as never, context(bufferState) as never, created);
      await api.renderFrame(0);
      await api.renderFrame(200);

      expect(created.map(({ width, height }) => ({ width, height })))
        .toEqual([{ width: 256, height: 116 }]);
      expect(composites).toEqual([
        { alpha: 0.5, x: -14, y: -14, width: 128, height: 58 },
        { alpha: 0.5, x: -14, y: -14, width: 128, height: 58 },
      ]);
      expect(mainGlyphs).toEqual([]);
      expect(bufferPaints).toEqual([
        { kind: 'stroke', alpha: 1 }, { kind: 'fill', alpha: 1 },
        { kind: 'stroke', alpha: 1 }, { kind: 'fill', alpha: 1 },
      ]);
      expect(bufferState.miterLimit).toBe(2);
    }
  );

  it('flattens a faded caption background and glyph before compositing once', async () => {
    const created: { width: number; height: number }[] = [];
    const mainState: Record<string, unknown> = {
      canvas: { width: 100, height: 100 },
      measureText: (text: string) => ({ width: [...text].length * 10 }),
      fillRect: vi.fn(),
      fillText: vi.fn(),
      drawImage: vi.fn(),
    };
    const bufferState: Record<string, unknown> = {
      canvas: { width: 100, height: 100 },
      globalAlpha: 1,
      measureText: (text: string) => ({ width: [...text].length * 10 }),
      fillRect: vi.fn(),
      fillText: vi.fn(),
    };
    const context = (state: Record<string, unknown>) => new Proxy(state, {
      get: (target, prop) => prop in target ? target[prop as string] : () => undefined,
      set: (target, prop, value) => { target[prop as string] = value; return true; },
    });
    const api = run({
      ...output,
      tracks: [{
        id: 'caption-track', type: 'caption',
        clips: [{
          id: 'faded-caption', startMs: 0, endMs: 1000, opacity: 0.5,
          x: 0, y: 0, width: 100, height: 30, fontSize: 10,
          words: [{ word: 'hello', startMs: 0, endMs: 1000 }],
          captionStyle: { preset: 'box-highlight', highlightColor: '#123456' },
          fill: '#ffffff',
        }],
      }],
    }, context(mainState) as never, context(bufferState) as never, created);
    await api.renderFrame(0);

    expect(created).toHaveLength(1);
    expect(bufferState.fillRect).toHaveBeenCalledOnce();
    expect(bufferState.fillText).toHaveBeenCalledOnce();
    expect(bufferState.globalAlpha).toBe(1);
    expect(mainState.fillText).not.toHaveBeenCalled();
    expect(mainState.drawImage).toHaveBeenCalledOnce();
    expect(mainState.globalAlpha).toBe(0.5);
  });

  it('keeps every wrapped line when a faded caption overflows its authored box', async () => {
    const created: { width: number; height: number }[] = [];
    const mainState: Record<string, unknown> = {
      canvas: { width: 100, height: 100 },
      measureText: (text: string) => ({ width: [...text].length * 20 }),
      drawImage: vi.fn(),
    };
    const bufferState: Record<string, unknown> = {
      canvas: { width: 100, height: 100 },
      measureText: (text: string) => ({ width: [...text].length * 20 }),
      fillText: vi.fn(),
    };
    const context = (state: Record<string, unknown>) => new Proxy(state, {
      get: (target, prop) => prop in target ? target[prop as string] : () => undefined,
      set: (target, prop, value) => { target[prop as string] = value; return true; },
    });
    const api = run({
      ...output,
      renderScale: 2,
      tracks: [{
        id: 'caption-track', type: 'caption',
        clips: [{
          id: 'overflow-caption', startMs: 0, endMs: 1000, opacity: 0.5,
          x: 0, y: 0, width: 40, height: 10, fontSize: 10,
          words: ['aa', 'bb', 'cc', 'dd'].map((word) => ({ word, startMs: 0, endMs: 1000 })),
          captionStyle: { preset: 'box-highlight', highlightColor: '#123456' },
          fill: '#ffffff',
        }],
      }],
    }, context(mainState) as never, context(bufferState) as never, created);
    await api.renderFrame(0);

    expect(bufferState.fillText).toHaveBeenCalledTimes(4);
    expect(created).toMatchObject([{ width: 120, height: 145 }]);
    expect(mainState.drawImage).toHaveBeenCalledWith(
      expect.anything(), 0, 0, 120, 145, -10, -10, 60, 72.5
    );
  });

  it.each([
    { opacity: 1, textStroke: { color: '#123456', width: 2 } },
    { opacity: 0.5, textStroke: undefined },
  ])('draws text directly without a scratch bitmap unless an outlined fade needs it', async (style) => {
    const created: { width: number; height: number }[] = [];
    const state: Record<string, unknown> = {
      canvas: { width: 100, height: 100 },
      measureText: (text: string) => ({ width: [...text].length * 10 }),
      fillText: vi.fn(),
      strokeText: vi.fn(),
      drawImage: vi.fn(),
    };
    const context = new Proxy(state, {
      get: (target, prop) => prop in target ? target[prop as string] : () => undefined,
      set: (target, prop, value) => { target[prop as string] = value; return true; },
    });
    const api = run({
      ...output,
      tracks: [{
        id: 'text-track', type: 'text',
        clips: [{
          id: 'direct', startMs: 0, endMs: 1000, text: 'hello',
          x: 0, y: 0, width: 100, height: 30, fontSize: 10,
          fill: '#ffffff', ...style,
        }],
      }],
    }, context as never, context as never, created);
    await api.renderFrame(0);

    expect(created).toEqual([]);
    expect(state.fillText).toHaveBeenCalled();
    expect(state.drawImage).not.toHaveBeenCalled();
  });

  it('passes scalar and per-corner radii to roundRect without scalar coercion', async () => {
    const state: Record<string, unknown> = {
      canvas: { width: 100, height: 100 },
      roundRect: vi.fn(),
      rect: vi.fn(),
    };
    const context = new Proxy(state, {
      get: (target, prop) => prop in target ? target[prop as string] : () => undefined,
      set: (target, prop, value) => { target[prop as string] = value; return true; },
    });
    const withRadius = (borderRadius: number | number[]) => ({
      ...output,
      tracks: [{
        ...output.tracks[0],
        clips: [{ ...output.tracks[0].clips[0], borderRadius }],
      }],
    });
    await run(withRadius([10, 0, 20, 0]), context as never).renderFrame(0);
    expect(state.roundRect).toHaveBeenNthCalledWith(1, 0, 0, 50, 50, [10, 0, 20, 0]);
    await run(withRadius(12), context as never).renderFrame(0);
    expect(state.roundRect).toHaveBeenNthCalledWith(2, 0, 0, 50, 50, [12, 12, 12, 12]);
  });

  it('paints every closed shape stroke at scaled widths and suppresses explicit zero', async () => {
    for (const shape of ['rect', 'ellipse', 'star', 'triangle', 'polygon'] as const) {
      for (const strokeWidth of [0, 3, 12]) {
        const state: Record<string, unknown> = {
          canvas: { width: 100, height: 100 },
          stroke: vi.fn(),
        };
        const context = new Proxy(state, {
          get: (target, prop) => prop in target ? target[prop as string] : () => undefined,
          set: (target, prop, value) => { target[prop as string] = value; return true; },
        });
        const api = run({
          ...output,
          renderScale: 2,
          tracks: [{
            ...output.tracks[0],
            clips: [{
              ...output.tracks[0].clips[0],
              keyframes: undefined,
              shape,
              stroke: '#123456',
              strokeWidth,
            }],
          }],
        }, context as never);
        await api.renderFrame(0);

        expect(state.strokeStyle).toBe('#123456');
        expect(state.lineWidth).toBe(strokeWidth);
        expect(state.stroke).toHaveBeenCalledTimes(strokeWidth > 0 ? 1 : 0);
      }
    }
  });

  it('does not invent a non-line stroke from fill and retains the line default', async () => {
    const renderShape = async (shape: 'rect' | 'ellipse' | 'polygon' | 'line') => {
      const state: Record<string, unknown> = {
        canvas: { width: 100, height: 100 },
        stroke: vi.fn(),
      };
      const context = new Proxy(state, {
        get: (target, prop) => prop in target ? target[prop as string] : () => undefined,
        set: (target, prop, value) => { target[prop as string] = value; return true; },
      });
      await run({
        ...output,
        tracks: [{
          ...output.tracks[0],
          clips: [{
            ...output.tracks[0].clips[0],
            keyframes: undefined,
            shape,
            strokeWidth: shape === 'line' ? 0 : 4,
          }],
        }],
      }, context as never).renderFrame(0);
      return state;
    };

    for (const shape of ['rect', 'ellipse', 'polygon'] as const) {
      const closedShape = await renderShape(shape);
      expect(closedShape.lineWidth).toBe(4);
      expect(closedShape.stroke).not.toHaveBeenCalled();
    }
    const line = await renderShape('line');
    expect(line.strokeStyle).toBe('#ff0000');
    expect(line.lineWidth).toBe(2);
    expect(line.stroke).toHaveBeenCalledOnce();
  });

  it('builds shape fill gradients through the shared gradient painter', async () => {
    const stops: [number, string][] = [];
    const gradient = { addColorStop: (offset: number, color: string) => stops.push([offset, color]) };
    const state: Record<string, unknown> = {
      canvas: { width: 100, height: 100 },
      createLinearGradient: () => gradient,
    };
    const context = new Proxy(state, {
      get: (target, prop) => prop in target ? target[prop as string] : () => undefined,
      set: (target, prop, value) => { target[prop as string] = value; return true; },
    });
    const gradientOutput = {
      ...output,
      tracks: [{
        ...output.tracks[0],
        clips: [{
          ...output.tracks[0].clips[0],
          keyframes: undefined,
          fillGradient: {
            type: 'linear',
            angle: 0,
            stops: [{ offset: 0, color: '#000000' }, { offset: 1, color: '#FFFFFF80' }],
          },
        }],
      }],
    };
    const api = run(gradientOutput, context as never);
    await api.renderFrame(0);

    expect(state.fillStyle).toBe(gradient);
    expect(stops).toEqual([[0, '#000000'], [1, 'rgba(255, 255, 255, 0.5019607843137255)']]);
  });

  it('builds radial shape gradients with the stored focal point and alpha stops', async () => {
    const stops: [number, string][] = [];
    const gradient = { addColorStop: (offset: number, color: string) => stops.push([offset, color]) };
    const radialArgs: number[] = [];
    const state: Record<string, unknown> = {
      canvas: { width: 100, height: 100 },
      createRadialGradient: (...args: number[]) => {
        radialArgs.push(...args);
        return gradient;
      },
    };
    const context = new Proxy(state, {
      get: (target, prop) => prop in target ? target[prop as string] : () => undefined,
      set: (target, prop, value) => { target[prop as string] = value; return true; },
    });
    const gradientOutput = {
      ...output,
      tracks: [{
        ...output.tracks[0],
        clips: [{
          ...output.tracks[0].clips[0],
          keyframes: undefined,
          fillGradient: {
            type: 'radial',
            focalX: 0.25,
            focalY: 0.75,
            stops: [{ offset: 0, color: '#000000' }, { offset: 1, color: '#FFFFFF80' }],
          },
        }],
      }],
    };

    await run(gradientOutput, context as never).renderFrame(0);

    expect(radialArgs).toEqual([12.5, 37.5, 0, 25, 25, 25]);
    expect(state.fillStyle).toBe(gradient);
    expect(stops).toEqual([[0, '#000000'], [1, 'rgba(255, 255, 255, 0.5019607843137255)']]);
  });

  it('paints a background texture with the SHARED generator, not a copy', async () => {
    // The texture overlay must come from the injected background-texture
    // source — a hand-written grain here would drift from the page render.
    expect(FRAME_RENDERER_SCRIPT).toContain('drawTextureTile');
    expect(FRAME_RENDERER_SCRIPT).toContain('textureNoise');
    expect(FRAME_RENDERER_SCRIPT).toContain('drawTextureOverlay');

    const textured = {
      ...output,
      bg: { type: 'color', color: '#224488', texture: { type: 'grain', intensity: 0.5, seed: 4 } },
    };
    const api = run(textured);
    await expect(api.renderFrame(500)).resolves.toBeUndefined();
  });

  it('eases with the SHARED keyframe module, not a copy of it', async () => {
    // The injected source is the parity mechanism; if the script fell back to a
    // hand-written easing, an exported mp4 would move differently from the
    // preview it was authored in.
    expect(FRAME_RENDERER_SCRIPT).toContain('interpolateClipKeyframes');
    expect(FRAME_RENDERER_SCRIPT).toContain('cubicBezierEase');

    const fn = new Function(
      `${FRAME_RENDERER_SCRIPT.slice(
        FRAME_RENDERER_SCRIPT.indexOf('(function () {') + '(function () {'.length,
        FRAME_RENDERER_SCRIPT.indexOf('const output = window.__DATA.output')
      )}
      return interpolateClipKeyframes;`
    ) as () => typeof interpolateClipKeyframes;

    const injected = fn();
    const clip = output.tracks[0].clips[0] as never;
    for (const ms of [0, 250, 500, 750, 1000]) {
      expect(injected(clip, ms).x).toBeCloseTo(interpolateClipKeyframes(clip, ms).x, 6);
    }
  });

  it('seeks frames with the SHARED speed mapping, not a hand-mirrored copy', async () => {
    // The injected speed-curve source is the parity mechanism; the previous
    // hand-written copy here had already drifted (it never froze a speed:0
    // clip), so the script must not grow one again.
    expect(FRAME_RENDERER_SCRIPT).toContain('sourceTimeForClipTime');
    expect(FRAME_RENDERER_SCRIPT).toContain('curveIntegratedMs');
    expect(FRAME_RENDERER_SCRIPT).not.toContain('function sourceTimeForPlayhead');

    const fn = new Function(
      `${FRAME_RENDERER_SCRIPT.slice(
        FRAME_RENDERER_SCRIPT.indexOf('(function () {') + '(function () {'.length,
        FRAME_RENDERER_SCRIPT.indexOf('const output = window.__DATA.output')
      )}
      return sourceTimeForPlayhead;`
    ) as () => typeof sourceTimeForPlayhead;

    const injected = fn();
    const ramp = [
      { atMs: 0, speed: 1 },
      { atMs: 1000, speed: 3 },
    ];
    const cases = [
      { startMs: 0, endMs: 4000 },
      { startMs: 0, endMs: 4000, speed: 2, trimInMs: 100 },
      { startMs: 0, endMs: 4000, speed: 0, trimInMs: 250 },
      { startMs: 0, endMs: 4000, reverse: true, speed: 0.5 },
      { startMs: 0, endMs: 4000, freezeAtMs: 500, speed: 2 },
      { startMs: 0, endMs: 4000, speedCurve: ramp },
      { startMs: 0, endMs: 4000, speedCurve: ramp, reverse: true, trimInMs: 300 },
      { startMs: 0, endMs: 4000, speedCurve: ramp, freezeAtMs: 500 },
    ];
    for (const c of cases) {
      for (const ms of [-1, 0, 500, 1000, 2500, 4000, 4500, 5000]) {
        const a = sourceTimeForPlayhead(c, ms);
        const b = injected(c, ms);
        if (a === null || b === null) expect(b).toBe(a);
        else expect(b).toBeCloseTo(a, 9);
      }
    }
  });

  it.each(['multiply', 'screen', 'overlay', 'soft-light'])('sets globalCompositeOperation from clip.blendMode for the %s clip draw', async (blendMode) => {
    // A recording context (the Proxy stub swallows sets) pins the drawClip
    // contract: the clip's own draw composites under its blend mode, framed by
    // the frame-start 'source-over' reset.
    const gcoWrites: string[] = [];
    const recordingContext = () => {
      const ctx: Record<string, unknown> = { canvas: { width: 10, height: 10 } };
      return new Proxy(ctx, {
        get: (t, prop) => {
          if (prop in t) return t[prop as string];
          return () => undefined;
        },
        set: (t, prop, value) => {
          if (prop === 'globalCompositeOperation') gcoWrites.push(value as string);
          t[prop as string] = value;
          return true;
        },
      });
    };
    const canvas = { width: 0, height: 0, getContext: () => recordingContext() };
    const win: Record<string, unknown> = {
      __DATA: {
        output: {
          ...output,
          tracks: [
            {
              id: 'tr',
              type: 'shape',
              clips: [
                {
                  id: 'c',
                  startMs: 0,
                  endMs: 1000,
                  shape: 'rect',
                  fill: '#ff0000',
                  x: 0, y: 0, width: 50, height: 50,
                  blendMode,
                },
              ],
            },
          ],
        },
        baseUrl: 'https://example.test',
      },
    };
    const doc = {
      getElementById: () => canvas,
      createElement: () => ({ width: 0, height: 0, getContext: () => recordingContext() }),
    };
    const fn = new Function('window', 'document', 'Image', FRAME_RENDERER_SCRIPT);
    fn(win, doc, class {});
    const api = win.__FRAME_API as { renderFrame: (ms: number) => Promise<void> };
    await api.renderFrame(500);
    expect(gcoWrites[0]).toBe('source-over');
    expect(gcoWrites).toContain(blendMode);
  });

  it('draws a textReveal clip as a growing prefix, via the SHARED module', async () => {
    // Parity pin, same family as keyframes/speed-curve/transitions: the reveal
    // slice must come from the injected designer-doc/text-reveal source.
    expect(FRAME_RENDERER_SCRIPT).toContain('applyTextReveal');
    expect(FRAME_RENDERER_SCRIPT).toContain('textRevealProgress');

    const fillCalls: string[] = [];
    const recordingContext = () => {
      const ctx: Record<string, unknown> = {
        canvas: { width: 10, height: 10 },
        measureText: (s: string) => ({ width: (s || '').length * 10 }),
        fillText: (s: string) => {
          fillCalls.push(s);
        },
      };
      return new Proxy(ctx, {
        get: (t, prop) => {
          if (prop in t) return t[prop as string];
          return () => undefined;
        },
        set: (t, prop, value) => {
          t[prop as string] = value;
          return true;
        },
      });
    };
    const canvas = { width: 0, height: 0, getContext: () => recordingContext() };
    const win: Record<string, unknown> = {
      __DATA: {
        output: {
          id: 'o',
          width: 100,
          height: 100,
          fps: 30,
          durationMs: 1001,
          background: '#000000',
          tracks: [
            {
              id: 'tt',
              type: 'text',
              clips: [
                {
                  id: 'c',
                  startMs: 0,
                  endMs: 1001,
                  text: '0123456789',
                  x: 0, y: 0, width: 100, height: 40,
                  // 10 chars over a 1000ms window → one char per 100ms.
                  textReveal: { mode: 'chars', durationMs: 1000 },
                },
              ],
            },
          ],
        },
        baseUrl: 'https://example.test',
      },
    };
    const doc = {
      getElementById: () => canvas,
      createElement: () => ({ width: 0, height: 0, getContext: () => recordingContext() }),
    };
    const fn = new Function('window', 'document', 'Image', FRAME_RENDERER_SCRIPT);
    fn(win, doc, class {});
    const api = win.__FRAME_API as { renderFrame: (ms: number) => Promise<void> };

    await api.renderFrame(350);
    // Mid-reveal: only the 4-char prefix is wrapped/drawn.
    expect(fillCalls).toEqual(['0123']);

    await api.renderFrame(1000);
    // Fully revealed by the window end.
    expect(fillCalls[fillCalls.length - 1]).toBe('0123456789');
  });

  it('draws text extrusion through the injected shared offset math', async () => {
    const fillCalls: string[] = [];
    const recordingContext = () => {
      const ctx: Record<string, unknown> = {
        canvas: { width: 10, height: 10 },
        measureText: (s: string) => ({ width: (s || '').length * 10 }),
        fillText: (s: string) => {
          fillCalls.push(s);
        },
      };
      return new Proxy(ctx, {
        get: (target, prop) => prop in target ? target[prop as string] : () => undefined,
        set: (target, prop, value) => {
          target[prop as string] = value;
          return true;
        },
      });
    };
    const canvas = { width: 0, height: 0, getContext: () => recordingContext() };
    const win: Record<string, unknown> = {
      __DATA: {
        output: {
          id: 'o', width: 100, height: 100, fps: 30, durationMs: 1000, background: '#000000',
          tracks: [{
            id: 'tt', type: 'text',
            clips: [{
              id: 'c', startMs: 0, endMs: 1000, text: '3D', x: 0, y: 0, width: 100, height: 40,
              textExtrusion: { depth: 2, angle: 0, color: '#123456', opacity: 1 },
            }],
          }],
        },
        baseUrl: 'https://example.test',
      },
    };
    const doc = {
      getElementById: () => canvas,
      createElement: () => ({ width: 0, height: 0, getContext: () => recordingContext() }),
    };
    const fn = new Function('window', 'document', 'Image', FRAME_RENDERER_SCRIPT);
    fn(win, doc, class {});
    const api = win.__FRAME_API as { renderFrame: (ms: number) => Promise<void> };

    await api.renderFrame(0);
    expect(fillCalls).toEqual(['3D', '3D', '3D']);
  });
});

describe('FRAME_RENDERER_SCRIPT — transitions and hidden tracks', () => {
  // Same stub page as the main block above (scoped there, so re-declared).
  const stubContext = () =>
    new Proxy(
      {},
      {
        get: (_t, prop) => {
          if (prop === 'canvas') return { width: 10, height: 10 };
          return () => undefined;
        },
        set: () => true,
      }
    );

  it('composes transitions with the SHARED module, not a hand-mirrored copy', () => {
    // Same parity pin as keyframes/speed-curve: the injected source must BE
    // designer-doc/transitions, so the export cannot drift from the preview.
    expect(FRAME_RENDERER_SCRIPT).toContain('transitionAdjustment');
    expect(FRAME_RENDERER_SCRIPT).toContain('applyTransitionAdjustment');
    expect(FRAME_RENDERER_SCRIPT).toContain('TRANSITION_MAX_BLUR_PX');

    const fn = new Function(
      `${FRAME_RENDERER_SCRIPT.slice(
        FRAME_RENDERER_SCRIPT.indexOf('(function () {') + '(function () {'.length,
        FRAME_RENDERER_SCRIPT.indexOf('const output = window.__DATA.output')
      )}
      return transitionAdjustment;`
    ) as () => typeof transitionAdjustment;

    const injected = fn();
    const types = ['cut', 'fade', 'dissolve', 'slide', 'wipe', 'zoom', 'blur'] as const;
    for (const type of types) {
      for (const p of [0, 0.25, 0.5, 0.75, 1]) {
        for (const isIncoming of [true, false]) {
          expect(injected(type, 'left', p, isIncoming, 200, 100)).toEqual(
            transitionAdjustment(type, 'left', p, isIncoming, 200, 100)
          );
        }
      }
    }
  });

  it('renders a frame with wipe/zoom/blur transitions and a hidden track without throwing', async () => {
    const canvas = { width: 0, height: 0, getContext: () => stubContext() };
    const win: Record<string, unknown> = {
      __DATA: { output: null, baseUrl: 'https://example.test' },
    };
    const doc = {
      getElementById: () => canvas,
      createElement: () => ({ width: 0, height: 0, getContext: () => stubContext() }),
    };
    win.__DATA = {
      output: {
        id: 'o',
        width: 100,
        height: 100,
        fps: 30,
        durationMs: 2000,
        background: '#000000',
        tracks: [
          {
            id: 'tr1',
            type: 'shape',
            clips: [
              {
                id: 'a',
                startMs: 0,
                endMs: 1000,
                shape: 'rect',
                fill: '#ff0000',
                x: 0, y: 0, width: 50, height: 50,
                transitionOut: { type: 'wipe', durationMs: 400, direction: 'left' },
              },
              {
                id: 'b',
                startMs: 1000,
                endMs: 2000,
                shape: 'rect',
                fill: '#00ff00',
                x: 0, y: 0, width: 50, height: 50,
                transitionIn: { type: 'wipe', durationMs: 400, direction: 'left' },
              },
              {
                id: 'c',
                startMs: 600,
                endMs: 1400,
                shape: 'ellipse',
                fill: '#0000ff',
                x: 10, y: 10, width: 30, height: 30,
                transitionIn: { type: 'blur', durationMs: 300 },
              },
            ],
          },
          {
            id: 'tr2',
            type: 'shape',
            hidden: true,
            clips: [
              { id: 'h', startMs: 0, endMs: 2000, shape: 'rect', fill: '#ffffff', x: 0, y: 0, width: 20, height: 20 },
            ],
          },
        ],
      },
      baseUrl: 'https://example.test',
    };
    const fn = new Function('window', 'document', 'Image', FRAME_RENDERER_SCRIPT);
    fn(win, doc, class {});
    const api = win.__FRAME_API as { renderFrame: (ms: number) => Promise<void> };
    // Inside the wipe window (800-1000) and the blur window (600-900).
    await expect(api.renderFrame(850)).resolves.toBeUndefined();
  });
});

describe('FRAME_RENDERER_SCRIPT — video capture hardening', () => {
  const stubContext = () =>
    new Proxy(
      {},
      {
        get: (_t, prop) => {
          if (prop === 'canvas') return { width: 10, height: 10 };
          return () => undefined;
        },
        set: () => true,
      }
    );

  // A video element whose load succeeds (src assignment fires onloadeddata on a
  // microtask, like a fast cache hit). Seeking only fires 'seeked' when
  // `seekedOnSet` is on — off is the wedge that used to hang a capture stride
  // forever. `seekedOnLoad` models what a reload does to the wedge (null =
  // reload changes nothing).
  class FakeVideo {
    style: Record<string, string> = {};
    muted = false;
    playsInline = false;
    crossOrigin = '';
    preload = '';
    seekedOnSet = false;
    seekedOnLoad: boolean | null = null;
    loadCalls = 0;
    onloadeddata: (() => void) | null = null;
    onerror: (() => void) | null = null;
    listeners: Record<string, Array<() => void>> = {};
    private _src = '';
    private _currentTime = 0;
    get src() {
      return this._src;
    }
    set src(url: string) {
      this._src = url;
      this.fireLoaded();
    }
    load() {
      this.loadCalls++;
      // A real load() rewinds to the start and re-fires loadeddata.
      this._currentTime = 0;
      if (this.seekedOnLoad !== null) this.seekedOnSet = this.seekedOnLoad;
      this.fireLoaded();
    }
    private fireLoaded() {
      queueMicrotask(() => {
        this.onloadeddata?.();
        (this.listeners['loadeddata'] || []).forEach((fn) => fn());
      });
    }
    get currentTime() {
      return this._currentTime;
    }
    set currentTime(t: number) {
      this._currentTime = t;
      if (this.seekedOnSet) {
        queueMicrotask(() => (this.listeners['seeked'] || []).forEach((fn) => fn()));
      }
    }
    addEventListener(name: string, fn: () => void) {
      (this.listeners[name] ||= []).push(fn);
    }
    removeEventListener(name: string, fn: () => void) {
      this.listeners[name] = (this.listeners[name] || []).filter((f) => f !== fn);
    }
  }

  const runWithVideo = (seekedOnSet = false) => {
    const videos: FakeVideo[] = [];
    const canvas = { width: 0, height: 0, getContext: () => stubContext() };
    const win: Record<string, unknown> = {
      __DATA: {
        output: {
          id: 'o',
          width: 100,
          height: 100,
          fps: 30,
          durationMs: 1000,
          background: '#000000',
          tracks: [
            {
              id: 'tv',
              type: 'video',
              clips: [
                {
                  id: 'v',
                  type: 'video',
                  src: 'https://example.test/clip.mp4',
                  startMs: 0,
                  endMs: 1000,
                  x: 0, y: 0, width: 50, height: 50,
                },
              ],
            },
          ],
        },
        baseUrl: 'https://example.test',
      },
    };
    const doc = {
      getElementById: () => canvas,
      body: { appendChild: () => {} },
      createElement: (tag: string) => {
        if (tag === 'video') {
          const video = new FakeVideo();
          video.seekedOnSet = seekedOnSet;
          videos.push(video);
          return video;
        }
        return { width: 0, height: 0, getContext: () => stubContext() };
      },
    };
    const fn = new Function('window', 'document', 'Image', FRAME_RENDERER_SCRIPT);
    fn(win, doc, class {});
    return {
      api: win.__FRAME_API as {
        preload: () => Promise<void>;
        renderFrame: (ms: number) => Promise<void>;
      },
      videos,
    };
  };

  it('seekVideo resolves after a 5s timeout when seeked never fires', async () => {
    vi.useFakeTimers();
    try {
      const { api, videos } = runWithVideo();
      let settled = false;
      const p = api.renderFrame(500).then(() => {
        settled = true;
      });

      // Let the microtask-driven load land so the frame parks inside seekVideo.
      for (let i = 0; i < 10; i++) await Promise.resolve();
      expect(videos).toHaveLength(1);
      expect(videos[0].currentTime).toBe(0.5); // the seek was attempted
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(4999);
      expect(settled).toBe(false); // still parked just before the timeout
      await vi.advanceTimersByTimeAsync(1);
      await p; // resolves via the timeout, without a 'seeked' event
      expect(settled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('preload warms videos eagerly on every capture page', async () => {
    // Hidden headless pages cannot create media pipelines at all (the fetch
    // parks forever), so per-frame lazy video creation wedges at clip
    // switches; warmup must happen during setup, while the page is visible.
    const eager = runWithVideo();
    await eager.api.preload();
    expect(eager.videos).toHaveLength(1);
  });

  it('sets preload=auto so the browser keeps the clip buffered', async () => {
    // 'metadata' (the default) lets the browser discard the buffer under
    // memory pressure; every seek then re-fetches a CDN range — the wedge
    // pattern behind the 10s/frame render stall.
    const { api, videos } = runWithVideo(true);
    await api.preload();
    expect(videos).toHaveLength(1);
    expect(videos[0].preload).toBe('auto');
  });

  // Renders one frame, advancing fake time until it settles; returns the
  // rejection (null on success). A wedged frame settles after SEEK_TIMEOUT_MS,
  // a wedged reload+reseek after ~2x that.
  const frameOutcome = async (
    api: { renderFrame: (ms: number) => Promise<void> },
    ms: number,
  ): Promise<unknown> => {
    let error: unknown = null;
    let settled = false;
    const p = api.renderFrame(ms).then(
      () => {
        settled = true;
      },
      (e) => {
        settled = true;
        error = e;
      },
    );
    // Flush the microtask-driven load so the frame parks inside the seek.
    for (let i = 0; i < 20; i++) await Promise.resolve();
    for (let guard = 0; guard < 60 && !settled; guard++) {
      await vi.advanceTimersByTimeAsync(1000);
      for (let i = 0; i < 10; i++) await Promise.resolve();
    }
    await p;
    if (!settled) throw new Error('frame did not settle within 60s of fake time');
    return error;
  };

  it('reloads a wedged video element ONCE after 3 consecutive wedged seeks, then recovers', async () => {
    vi.useFakeTimers();
    try {
      const { api, videos } = runWithVideo();
      expect(await frameOutcome(api, 100)).toBeNull(); // wedge 1
      expect(await frameOutcome(api, 200)).toBeNull(); // wedge 2
      expect(videos[0].loadCalls).toBe(0); // streak below the threshold — no reload yet

      videos[0].seekedOnLoad = true; // the reload recovers the element
      expect(await frameOutcome(api, 300)).toBeNull(); // wedge 3 → reload + reseek succeeds
      expect(videos[0].loadCalls).toBe(1);

      // Recovered: further frames seek cleanly with no second reload.
      expect(await frameOutcome(api, 400)).toBeNull();
      expect(videos[0].loadCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('throws when the element still wedges after its one reload — the frame fails fast', async () => {
    vi.useFakeTimers();
    try {
      const { api, videos } = runWithVideo(); // seekedOnSet stays false: reload does NOT fix it
      expect(await frameOutcome(api, 100)).toBeNull(); // wedge 1
      expect(await frameOutcome(api, 200)).toBeNull(); // wedge 2

      // Wedge 3 → reload + wedged reseek → the frame REJECTS instead of
      // drawing stale pixels (the render then aborts/retries fast instead of
      // burning 2x5s per remaining frame until the job timeout).
      const err = await frameOutcome(api, 300);
      expect(err).toBeInstanceOf(Error);
      expect(String(err)).toContain('still wedged');
      expect(videos[0].loadCalls).toBe(1);

      // The one reload is never repeated: a later wedge throws straight away.
      const err2 = await frameOutcome(api, 400);
      expect(String(err2)).toContain('still wedged');
      expect(videos[0].loadCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a clean seek resets the consecutive-wedge counter', async () => {
    vi.useFakeTimers();
    try {
      const { api, videos } = runWithVideo();
      expect(await frameOutcome(api, 100)).toBeNull(); // wedge 1
      expect(await frameOutcome(api, 200)).toBeNull(); // wedge 2

      videos[0].seekedOnSet = true;
      expect(await frameOutcome(api, 300)).toBeNull(); // clean seek → streak reset

      videos[0].seekedOnSet = false;
      expect(await frameOutcome(api, 400)).toBeNull(); // wedge 1 again...
      expect(await frameOutcome(api, 500)).toBeNull(); // ...wedge 2 — still NO reload
      expect(videos[0].loadCalls).toBe(0);

      videos[0].seekedOnLoad = true;
      expect(await frameOutcome(api, 600)).toBeNull(); // wedge 3 → reload recovers
      expect(videos[0].loadCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('FRAME_RENDERER_SCRIPT — media draw geometry', () => {
  class DrawVideo {
    videoWidth = 800;
    videoHeight = 600;
    currentTime = 0;
    style: Record<string, string> = {};
    crossOrigin = '';
    preload = '';
    muted = false;
    playsInline = false;
    onloadeddata: (() => void) | null = null;
    onerror: (() => void) | null = null;
    listeners: Record<string, Array<() => void>> = {};
    set src(_value: string) {
      queueMicrotask(() => this.onloadeddata?.());
    }
    addEventListener(name: string, fn: () => void) {
      (this.listeners[name] ||= []).push(fn);
    }
    removeEventListener(name: string, fn: () => void) {
      this.listeners[name] = (this.listeners[name] || []).filter((item) => item !== fn);
    }
  }

  const drawArguments = async (clip: Record<string, unknown>): Promise<number[]> => {
    const calls: unknown[][] = [];
    const state: Record<string, unknown> = {
      canvas: { width: 200, height: 400 },
      drawImage: (...args: unknown[]) => calls.push(args),
    };
    const context = new Proxy(state, {
      get: (target, prop) => prop in target ? target[prop as string] : () => undefined,
      set: (target, prop, value) => { target[prop as string] = value; return true; },
    });
    const canvas = { width: 0, height: 0, getContext: () => context };
    const video = new DrawVideo();
    const win: Record<string, unknown> = {
      __DATA: {
        output: {
          id: 'o', width: 200, height: 400, fps: 30, durationMs: 1000,
          background: '#000000',
          tracks: [{
            id: 'tv', type: 'video',
            clips: [{
              id: 'v', type: 'video', mediaType: 'video', src: 'clip.mp4',
              startMs: 0, endMs: 1000, x: 0, y: 0, width: 200, height: 400,
              focalPoint: { x: 0.75, y: 0.25 },
              ...clip,
            }],
          }],
        },
        baseUrl: 'https://example.test',
      },
    };
    const doc = {
      getElementById: () => canvas,
      body: { appendChild: () => {} },
      createElement: (tag: string) => tag === 'video'
        ? video
        : { width: 0, height: 0, getContext: () => context },
    };
    const fn = new Function('window', 'document', 'Image', FRAME_RENDERER_SCRIPT);
    fn(win, doc, class {});
    const api = win.__FRAME_API as { renderFrame: (ms: number) => Promise<void> };
    await api.renderFrame(0);
    const call = calls.find((args) => args[0] === video);
    expect(call).toBeTruthy();
    return call!.slice(1).map(Number);
  };

  const cases = [
    {
      clip: {},
      expected: [375, 0, 300, 600, 0, 0, 200, 400],
    },
    {
      clip: { fitMode: 'cover' },
      expected: [375, 0, 300, 600, 0, 0, 200, 400],
    },
    {
      clip: { fitMode: 'contain' },
      expected: [0, 0, 800, 600, 0, 125, 200, 150],
    },
    {
      clip: { fitMode: 'fill' },
      expected: [0, 0, 800, 600, 0, 0, 200, 400],
    },
    {
      clip: { crop: { x: 40, y: 60, width: 200, height: 100 } },
      expected: [40, 60, 200, 100, 0, 150, 200, 100],
    },
  ];

  it.each([false, true])('matches preview arguments using natural video dimensions (filtered=%s)', async (filtered) => {
    for (const testCase of cases) {
      const clip = filtered ? { ...testCase.clip, filters: ['grayscale'] } : testCase.clip;
      expect(await drawArguments(clip)).toEqual(testCase.expected);
    }
  });
});


describe('motion path frame rendering', () => {
  it('matches shared evaluation at several timestamps without renderScale changing geometry', async () => {
    const translations: [number, number][] = [];
    const state: Record<string, unknown> = {
      canvas: { width: 100, height: 100 },
      translate: (x: number, y: number) => translations.push([x, y]),
    };
    const context = new Proxy(state, {
      get: (target, prop) => prop in target ? target[prop as string] : () => undefined,
      set: (target, prop, value) => { target[prop as string] = value; return true; },
    });
    const clip = {
      id: 'moving-shape', startMs: 0, endMs: 1001, shape: 'rect', fill: '#ff0000',
      x: 0, y: 0, width: 50, height: 50,
      motionPath: {
        points: [{ x: 0, y: 0, tMs: 0 }, { x: 100, y: 0, tMs: 500 }, { x: 100, y: 100, tMs: 1000 }],
      },
    };
    for (const renderScale of [1, 2]) {
      const canvas = { width: 0, height: 0, getContext: () => context };
      const win: Record<string, unknown> = {
        __DATA: {
          output: {
            id: 'motion-output', width: 200, height: 200, fps: 30, durationMs: 1001,
            background: '#000000', renderScale,
            tracks: [{ id: 'shape-track', type: 'shape', clips: [clip] }],
          },
        },
      };
      const doc = {
        getElementById: () => canvas,
        createElement: () => ({ width: 0, height: 0, getContext: () => context }),
      };
      const fn = new Function('window', 'document', 'Image', FRAME_RENDERER_SCRIPT);
      fn(win, doc, class {});
      const api = win.__FRAME_API as { renderFrame: (ms: number) => Promise<void> };
      for (const time of [250, 750, 1000]) {
        translations.length = 0;
        await api.renderFrame(time);
        const expected = interpolateClipWithMotionPath(clip as never, time);
        // Rotation pivots on the clip origin, so the transform translates to
        // the keyframed top-left and never re-centres the box.
        expect(translations).toEqual([[expected.x, expected.y]]);
      }
    }
  });
});
