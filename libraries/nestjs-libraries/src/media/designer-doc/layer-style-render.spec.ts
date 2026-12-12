import { describe, it, expect, vi } from 'vitest';
import { createCanvas } from 'canvas';
import { blurCanvas, buildStyleGradient, drawOverStyle, drawUnderStyle } from './layer-style-render';

/** Browser-native blur and the node-canvas pixel fallback share these semantics. */

const px = (canvas: any, x: number, y: number): number[] => {
  const d = canvas.getContext('2d').getImageData(x, y, 1, 1).data;
  return [d[0], d[1], d[2], d[3]];
};

const opaqueSquare = (size: number, colour: string) => {
  const canvas = createCanvas(size, size);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = colour;
  ctx.fillRect(size / 4, size / 4, size / 2, size / 2);
  return canvas;
};

describe('blurCanvas', () => {
  it('bleeds alpha past the edge of the shape', () => {
    const canvas = opaqueSquare(80, '#000000');
    // Just outside the square: empty before, softened into after.
    expect(px(canvas, 16, 40)[3]).toBe(0);
    blurCanvas(canvas, 6);
    expect(px(canvas, 16, 40)[3]).toBeGreaterThan(0);
  });

  it('softens the edge instead of leaving it hard', () => {
    const canvas = opaqueSquare(80, '#000000');
    blurCanvas(canvas, 6);
    const edge = px(canvas, 20, 40)[3];
    const middle = px(canvas, 40, 40)[3];
    expect(edge).toBeLessThan(middle);
    expect(edge).toBeGreaterThan(0);
  });

  it('does not drag black into a coloured glow', () => {
    // Premultiplication matters: blurring straight RGBA pulls the transparent
    // pixels' black into the result and every glow grows a dark halo.
    const canvas = opaqueSquare(80, '#ff0000');
    blurCanvas(canvas, 6);
    const [r, g, b, a] = px(canvas, 18, 40);
    expect(a).toBeGreaterThan(0);
    expect(r).toBeGreaterThan(200);
    expect(g).toBeLessThan(60);
    expect(b).toBeLessThan(60);
  });

  it('leaves the canvas alone for a zero or negative radius', () => {
    const canvas = opaqueSquare(40, '#000000');
    const before = px(canvas, 10, 20);
    blurCanvas(canvas, 0);
    blurCanvas(canvas, -3);
    expect(px(canvas, 10, 20)).toEqual(before);
  });

  it('uses the browser filter with neutral compositing instead of pixel reads', () => {
    const previous = (globalThis as any).HTMLCanvasElement;
    let appliedFilter = '';
    let appliedComposite = '';
    let appliedAlpha = 0;
    class BrowserCanvas {
      width = 80;
      height = 80;
      context = {
        filter: '',
        globalCompositeOperation: 'source-over',
        globalAlpha: 1,
        save: () => {},
        restore: () => {},
        clearRect: () => {},
        drawImage: () => {
          if (!this.context.filter) return;
          appliedFilter = this.context.filter;
          appliedComposite = this.context.globalCompositeOperation;
          appliedAlpha = this.context.globalAlpha;
        },
        getImageData: () => { throw new Error('pixel path should not run'); },
      };
      cloneNode() { return new BrowserCanvas(); }
      getContext() { return this.context; }
    }
    (globalThis as any).HTMLCanvasElement = BrowserCanvas;
    try {
      const canvas = new BrowserCanvas();
      canvas.context.globalCompositeOperation = 'destination-out';
      canvas.context.globalAlpha = 0.5;
      blurCanvas(canvas, 6);
      expect(appliedFilter).toBe('blur(6px)');
      expect(appliedComposite).toBe('source-over');
      expect(appliedAlpha).toBe(1);
    } finally {
      if (previous === undefined) delete (globalThis as any).HTMLCanvasElement;
      else (globalThis as any).HTMLCanvasElement = previous;
    }
  });
});

describe('buildStyleGradient', () => {
  it('runs a linear ramp through the box at the requested angle', () => {
    const canvas = createCanvas(100, 100);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = buildStyleGradient(
      ctx,
      { type: 'linear', angle: 0, stops: [{ offset: 0, color: '#000000' }, { offset: 1, color: '#ffffff' }] },
      100,
      100
    );
    ctx.fillRect(0, 0, 100, 100);
    // At angle 0 the ramp runs left to right.
    expect(px(canvas, 5, 50)[0]).toBeLessThan(px(canvas, 95, 50)[0]);
  });

  it('maps radial focal and center points into a transformed glyph space', () => {
    const canvas = createCanvas(20, 40);
    const ctx = canvas.getContext('2d');
    const createRadialGradient = vi.spyOn(ctx, 'createRadialGradient');
    buildStyleGradient(
      ctx,
      { type: 'radial', stops: [{ offset: 0, color: '#000000' }, { offset: 1, color: '#ffffff' }] },
      20,
      40,
      (point) => ({ x: point.x + 5, y: point.y + 10 })
    );
    expect(createRadialGradient).toHaveBeenCalledWith(15, 30, 0, 15, 30, 20);
  });

  it('clamps a stop offset outside 0..1 rather than throwing', () => {
    const canvas = createCanvas(10, 10);
    const ctx = canvas.getContext('2d');
    expect(() =>
      buildStyleGradient(
        ctx,
        { type: 'radial', stops: [{ offset: -1, color: '#000000' }, { offset: 4, color: '#ffffff' }] },
        10,
        10
      )
    ).not.toThrow();
  });

  it('honours the alpha of an 8-digit hex stop', () => {
    const canvas = createCanvas(10, 10);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = buildStyleGradient(
      ctx,
      { type: 'linear', stops: [{ offset: 0, color: '#FF000080' }, { offset: 1, color: '#FF000080' }] },
      10,
      10
    );
    ctx.fillRect(0, 0, 10, 10);
    const [r, , , a] = px(canvas, 5, 5);
    expect(r).toBe(255);
    expect(a).toBeGreaterThan(100);
    expect(a).toBeLessThan(160);
  });
});

describe("the 'noise' layer style", () => {
  const el = { x: 0, y: 0, width: 40, height: 40 } as any;
  const surface = { x: 0, y: 0, width: 40, height: 40 };
  const deps = { createCanvas, patternTile: () => null };

  const renderNoise = () => {
    const layer = opaqueSquare(40, '#ffffff');
    const canvas = createCanvas(40, 40);
    const ctx = canvas.getContext('2d');
    // The painter composites the EFFECT alone; the layer's own pixels are
    // drawn by the caller, exactly as `drawElementWithStyles` orders them.
    ctx.drawImage(layer, 0, 0);
    drawOverStyle(
      ctx,
      layer,
      el,
      { type: 'noise', enabled: true, opacity: 1, scale: 1, color: '#000000' },
      1,
      surface,
      deps
    );
    return canvas;
  };

  it('scatters grain inside the silhouette and leaves the outside untouched', () => {
    const canvas = renderNoise();
    // The hash noise fills roughly half the cells — with a 40px square the
    // odds of an all-or-nothing draw are vanishing, so assert on both kinds.
    let dark = 0;
    let white = 0;
    for (let y = 10; y < 30; y++) {
      for (let x = 10; x < 30; x++) {
        const [r, , , a] = px(canvas, x, y);
        if (a === 255 && r === 0) dark++;
        else if (a === 255 && r === 255) white++;
      }
    }
    expect(dark).toBeGreaterThan(0);
    expect(white).toBeGreaterThan(0);
    // Outside the square nothing was composited.
    expect(px(canvas, 2, 2)).toEqual([0, 0, 0, 0]);
  });

  it('is deterministic — the same style paints the same grain twice', () => {
    const a = renderNoise().getContext('2d').getImageData(0, 0, 40, 40).data;
    const b = renderNoise().getContext('2d').getImageData(0, 0, 40, 40).data;
    expect(Array.from(a)).toEqual(Array.from(b));
  });
});

describe('the 3D extrusion layer style', () => {
  it('paints a tinted silhouette behind the original layer', () => {
    const layer = opaqueSquare(80, '#ffffff');
    const canvas = createCanvas(80, 80);
    const ctx = canvas.getContext('2d');
    drawUnderStyle(
      ctx,
      layer,
      { type: 'extrusion', depth: 8, angle: 0, color: '#ff0000', opacity: 1 },
      1,
      { x: 0, y: 0, width: 80, height: 80 },
      { createCanvas, patternTile: () => null }
    );
    ctx.drawImage(layer, 0, 0);

    expect(px(canvas, 14, 40)).toEqual([255, 0, 0, 255]);
    expect(px(canvas, 40, 40)).toEqual([255, 255, 255, 255]);
  });
});
