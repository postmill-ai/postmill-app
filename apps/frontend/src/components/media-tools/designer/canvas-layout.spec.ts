import { describe, expect, it } from 'vitest';
import { fitCanvasToViewport } from './canvas-layout';

describe('fitCanvasToViewport', () => {
  it.each([
    { viewport: { width: 1200, height: 800 }, output: { width: 1080, height: 1080 }, zoom: 0.85 * 800 / 1080 },
    { viewport: { width: 880, height: 1000 }, output: { width: 1080, height: 1080 }, zoom: 0.85 * 880 / 1080 },
    { viewport: { width: 500, height: 700 }, output: { width: 1920, height: 1080 }, zoom: 0.85 * 500 / 1920 },
  ])('fits and centers $output.width×$output.height in $viewport.width×$viewport.height', ({ viewport, output, zoom }) => {
    const result = fitCanvasToViewport(viewport, output);
    expect(result.zoom).toBeCloseTo(zoom, 12);
    expect(result.x).toBeCloseTo((viewport.width - output.width * zoom) / 2, 12);
    expect(result.y).toBeCloseTo((viewport.height - output.height * zoom) / 2, 12);
  });

  it('uses the narrower viewport left by an open workspace', () => {
    const output = { width: 1920, height: 1080 };
    const open = fitCanvasToViewport({ width: 880, height: 800 }, output);
    const closed = fitCanvasToViewport({ width: 1200, height: 800 }, output);

    expect(open.zoom).toBeLessThan(closed.zoom);
    expect(open.x).toBeCloseTo(66);
  });
});
