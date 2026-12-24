import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DesignerOutput } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.schema';

const mocks = vi.hoisted(() => ({
  roots: [] as { render: ReturnType<typeof vi.fn>; unmount: ReturnType<typeof vi.fn> }[],
  stages: [] as Record<string, unknown>[],
  elements: [] as Record<string, unknown>[],
  capture: vi.fn((_canvas: HTMLCanvasElement, _maxDim?: number) => 'data:image/jpeg;base64,preview'),
  texture: vi.fn(() => ({ fill: 'texture' })),
  background: vi.fn((_props: Record<string, unknown>) => null),
}));

vi.mock('react-dom/client', async () => {
  const { render } = await import('@testing-library/react');
  return {
    createRoot: () => {
      const root = {
        render: vi.fn((element: React.ReactNode) => render(element as React.ReactElement)),
        unmount: vi.fn(),
      };
      mocks.roots.push(root);
      return root;
    },
  };
});

vi.mock('react-konva', async () => {
  const React = await import('react');
  const Stage = React.forwardRef((props: { children?: React.ReactNode }, ref) => {
    React.useImperativeHandle(ref, () => ({
      draw: vi.fn(),
      toCanvas: () => ({}),
    }));
    mocks.stages.push(props as Record<string, unknown>);
    return props.children ?? null;
  });
  Stage.displayName = 'Stage';
  return {
    Stage,
    Layer: ({ children }: { children: React.ReactNode }) => children,
    Rect: (): null => null,
  };
});

vi.mock('./elements', () => ({
  CanvasElements: (props: Record<string, unknown>): null => {
    mocks.elements.push(props);
    return null;
  },
  gradientFillProps: () => ({}),
}));
vi.mock('./export-background', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./export-background')>()),
  ExportBackgroundImage: mocks.background,
}));
vi.mock('./stage-thumbnail', () => ({ getThumbnailDataUrl: mocks.capture }));
vi.mock('./textures', () => ({ textureFillProps: mocks.texture }));

import { renderDesignLibraryPreview, renderLibraryPreview, renderOutputThumbnail } from './output-thumbnail';

const output = (): DesignerOutput => ({
  id: 'out', formatId: 'custom', name: 'Preview', width: 1600, height: 900,
  background: '#ffffff',
  bg: {
    type: 'color', color: '#ffffff',
    texture: { type: 'grain', scale: 1, intensity: 0.2 },
  },
  children: [{
    id: 'image', type: 'image', src: '', x: 0, y: 0, width: 400, height: 400,
    rotation: 0, opacity: 1, locked: false, hidden: false,
    filters: ['blur:2'],
    styles: [{ type: 'drop-shadow', enabled: true, opacity: 0.5 }],
  }],
});

const flush = async () => {
  await vi.runAllTimersAsync();
  await Promise.resolve();
};

describe('output thumbnail render lifecycles', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.roots.length = 0;
    mocks.stages.length = 0;
    mocks.elements.length = 0;
    mocks.capture.mockClear();
    mocks.texture.mockClear();
    mocks.background.mockClear();
    document.body.innerHTML = '';
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('serializes scaled thumbnails through one shared root and stage lifecycle', async () => {
    const first = renderOutputThumbnail(output(), undefined, 72);
    const second = renderOutputThumbnail(output(), undefined, 96);
    await flush();

    await expect(first).resolves.toBe('data:image/jpeg;base64,preview');
    await expect(second).resolves.toBe('data:image/jpeg;base64,preview');
    expect(mocks.roots).toHaveLength(1);
    expect(mocks.roots[0].unmount).not.toHaveBeenCalled();
    expect(mocks.stages).toHaveLength(2);
    expect(mocks.stages[0]).toMatchObject({ width: 72, height: 41 });
    expect(mocks.stages[1]).toMatchObject({ width: 96, height: 54 });
    expect(mocks.capture.mock.calls.map((call) => call[1])).toEqual([72, 96]);
  });

  it('releases the queue when an image never finishes loading', async () => {
    const doc = output();
    doc.children[0].src = 'https://example.com/stalled.png';
    const pending = renderOutputThumbnail(doc, undefined, 72);

    await vi.advanceTimersByTimeAsync(4999);
    expect(mocks.stages).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    await flush();

    await expect(pending).resolves.toBe('data:image/jpeg;base64,preview');
    expect(mocks.stages).toHaveLength(1);
  });

  it('uses the fallback background when an image fails to load', async () => {
    class BrokenImage {
      complete = true;
      naturalWidth = 0;
      naturalHeight = 0;
      crossOrigin: string | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      addEventListener() {}
      set src(_value: string) {
        this.onerror?.();
      }
    }
    vi.stubGlobal('Image', BrokenImage);
    const doc = output();
    doc.bg = { type: 'image', src: 'https://example.com/broken.png' };

    const pending = renderOutputThumbnail(doc, undefined, 72);
    await flush();

    await expect(pending).resolves.toBe('data:image/jpeg;base64,preview');
    expect(mocks.background).not.toHaveBeenCalled();
    expect(mocks.stages).toHaveLength(1);
  });

  it('keeps a successfully loaded dimensionless SVG background', async () => {
    class SvgImage {
      complete = false;
      naturalWidth = 0;
      naturalHeight = 0;
      crossOrigin: string | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_value: string) {
        this.complete = true;
        this.onload?.();
      }
    }
    vi.stubGlobal('Image', SvgImage);
    const doc = output();
    doc.bg = { type: 'image', src: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>' };

    const pending = renderOutputThumbnail(doc, undefined, 72);
    await flush();

    await expect(pending).resolves.toBe('data:image/jpeg;base64,preview');
    expect(mocks.background).toHaveBeenCalledTimes(1);
    expect(mocks.background.mock.calls[0][0]).toMatchObject({
      loadFailed: false,
      image: { naturalWidth: 0, naturalHeight: 0, complete: true },
    });
  });

  it('keeps saved library previews on the original full-size effects path', async () => {
    const doc = output();
    const preview = renderLibraryPreview(doc);
    await flush();

    await expect(preview).resolves.toBe('data:image/jpeg;base64,preview');
    expect(mocks.roots).toHaveLength(1);
    expect(mocks.stages[0]).toMatchObject({
      width: 1600,
      height: 900,
      scaleX: 1,
      scaleY: 1,
      pixelRatio: 1,
    });
    expect(mocks.elements[0].elements).toBe(doc.children);
    expect((mocks.elements[0].elements as DesignerOutput['children'])[0]).toMatchObject({
      filters: ['blur:2'],
      styles: [{ type: 'drop-shadow', enabled: true, opacity: 0.5 }],
    });
    expect(mocks.texture).toHaveBeenCalledWith(doc.bg?.texture);
    expect(mocks.capture.mock.calls[0][1]).toBe(300);
    expect(mocks.roots[0].unmount).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector('div[style*="-100000px"]')).toBeNull();
  });

  it('renders library documents from output 0 page 1 rather than the active editor output', async () => {
    const first = output();
    const second = { ...output(), id: 'second', width: 400, height: 400, children: [] as never[] };
    const pending = renderDesignLibraryPreview({
      mode: 'image',
      outputs: [first, second],
    } as any);
    await flush();

    await expect(pending).resolves.toBe('data:image/jpeg;base64,preview');
    expect(mocks.stages[0]).toMatchObject({ width: 1600, height: 900 });
    expect(mocks.elements[0].elements).toBe(first.children);
    expect(mocks.capture.mock.calls[0][1]).toBe(300);
  });

  it('leaves video document previews to the server renderer', async () => {
    await expect(renderDesignLibraryPreview({
      mode: 'video', outputs: [{ id: 'video', tracks: [] }],
    } as any)).resolves.toBeUndefined();
    expect(mocks.roots).toHaveLength(0);
  });
});
