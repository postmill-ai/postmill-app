import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDesignerStore } from './designer.store';
import { aiRemoveBackground } from './ai-image-actions';
import { uploadBackgroundRemovalMask } from './background-removal-mask';
import { originalSubjectWithAlpha, rasterizeMediaFrame } from './image-edit-pixels';
import { prepareProductScene } from './product-scene';

vi.mock('./ai-image-actions', async (importOriginal) => ({
  ...await importOriginal<typeof import('./ai-image-actions')>(),
  aiRemoveBackground: vi.fn(),
}));

vi.mock('./background-removal-mask', async (importOriginal) => ({
  ...await importOriginal<typeof import('./background-removal-mask')>(),
  uploadBackgroundRemovalMask: vi.fn(),
}));

vi.mock('./image-edit-pixels', () => ({
  originalSubjectWithAlpha: vi.fn(),
  rasterizeMediaFrame: vi.fn(),
}));

vi.mock('./raster-layers', async (importOriginal) => ({
  ...await importOriginal<typeof import('./raster-layers')>(),
  commitCanvas: vi.fn(),
}));

describe('prepareProductScene cleanup', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('cleans an uploaded subject mask when request encoding fails', async () => {
    const context = {
      save: vi.fn(), restore: vi.fn(), translate: vi.fn(), rotate: vi.fn(), scale: vi.fn(),
      drawImage: vi.fn(), fillRect: vi.fn(), putImageData: vi.fn(),
      getImageData: vi.fn(() => ({ data: new Uint8ClampedArray([0, 0, 0, 128]) })),
      globalCompositeOperation: 'source-over', fillStyle: '',
    };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as any);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(() => {
      throw new Error('encoding failed');
    });
    vi.mocked(aiRemoveBackground).mockResolvedValue({
      asset: { url: '/cutout.png' },
      source: { src: '/product.png', fileId: 'product-file' },
    } as any);
    vi.mocked(originalSubjectWithAlpha).mockResolvedValue('/subject.png');
    vi.mocked(rasterizeMediaFrame).mockImplementation(async () => ({
      canvas: document.createElement('canvas'),
    }) as any);
    vi.mocked(uploadBackgroundRemovalMask).mockResolvedValue({
      src: '/masks/product.png', fileId: 'scene-mask',
    });

    const store = createDesignerStore();
    store.getState().addElement({
      id: 'product', type: 'image', src: '/product.png', fileId: 'product-file',
      x: 120, y: 180, width: 240, height: 300,
      naturalWidth: 800, naturalHeight: 1000,
      rotation: 0, opacity: 1, locked: false, hidden: false,
    });
    const fetch = vi.fn().mockResolvedValue({ ok: true });

    await expect(prepareProductScene(
      { fetch, store, elementId: 'product' },
      { style: 'minimalist' }
    )).rejects.toThrow('The product scene is too large for this browser.');

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe('/media/outpaint/cleanup');
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ fileId: 'scene-mask' });
  });
});
