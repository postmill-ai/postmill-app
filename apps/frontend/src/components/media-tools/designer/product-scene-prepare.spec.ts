import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDesignerStore } from './designer.store';
import { aiRemoveBackground } from './ai-image-actions';
import { loadMaskImage, uploadBackgroundRemovalMask } from './background-removal-mask';
import { originalSubjectWithAlpha, rasterizeMediaFrame } from './image-edit-pixels';
import { commitCanvas } from './raster-layers';
import { prepareProductScene } from './product-scene';

vi.mock('./ai-image-actions', async (importOriginal) => ({
  ...await importOriginal<typeof import('./ai-image-actions')>(),
  aiRemoveBackground: vi.fn(),
}));

vi.mock('./background-removal-mask', async (importOriginal) => ({
  ...await importOriginal<typeof import('./background-removal-mask')>(),
  loadMaskImage: vi.fn(),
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
    vi.clearAllMocks();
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

  it('reuses one extraction while preparing separate canvases and masks per format', async () => {
    const context = {
      save: vi.fn(), restore: vi.fn(), translate: vi.fn(), rotate: vi.fn(), scale: vi.fn(),
      drawImage: vi.fn(), fillRect: vi.fn(), putImageData: vi.fn(),
      getImageData: vi.fn(() => ({ data: new Uint8ClampedArray([0, 0, 0, 255]) })),
      globalCompositeOperation: 'source-over', fillStyle: '',
    };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as any);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,AAAA');
    vi.mocked(aiRemoveBackground).mockResolvedValue({
      asset: { url: '/cutout.png' },
      source: { src: '/product.png', fileId: 'product-file' },
    } as any);
    vi.mocked(originalSubjectWithAlpha).mockResolvedValue('/subject.png');
    vi.mocked(rasterizeMediaFrame).mockImplementation(async () => ({
      canvas: document.createElement('canvas'),
    }) as any);
    vi.mocked(loadMaskImage).mockResolvedValue({ naturalWidth: 100, naturalHeight: 100 } as any);
    vi.mocked(uploadBackgroundRemovalMask).mockImplementation(async ({ id }) => ({
      src: `/masks/${id}.png`, fileId: `mask-${id}`,
    }));
    const uploadedSizes: string[] = [];
    vi.mocked(commitCanvas).mockImplementation(async (canvas, id) => {
      uploadedSizes.push(`${canvas.width}x${canvas.height}`);
      return { src: `/scenes/${id}.png`, fileId: `file-${id}` };
    });

    const store = createDesignerStore();
    store.getState().addElement({
      id: 'product', type: 'image', src: '/product.png', fileId: 'product-file',
      x: 120, y: 180, width: 240, height: 300,
      naturalWidth: 800, naturalHeight: 1000,
      rotation: 0, opacity: 1, locked: false, hidden: false,
    });
    store.getState().addOutput({ formatId: 'ig-story', name: 'Instagram Story', width: 1080, height: 1920 });
    store.getState().setCurrentOutput(0);
    const outputIds = store.getState().doc.outputs.map((output) => output.id);
    const fetch = vi.fn().mockImplementation(async (url: string) => url === '/media/inpaint'
      ? { ok: true, json: async () => ({ url: '/generated.png' }) }
      : { ok: true });

    const result = await prepareProductScene(
      { fetch, store, elementId: 'product' },
      { style: 'minimalist', targetOutputIds: outputIds }
    );

    expect(result.targets.map((target) => target.output)).toEqual([
      { width: 1080, height: 1080 },
      { width: 1080, height: 1920 },
    ]);
    expect(result.targets.every((target) => target.variations.length === 3)).toBe(true);
    expect(aiRemoveBackground).toHaveBeenCalledTimes(1);
    expect(uploadBackgroundRemovalMask).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls.filter(([url]) => url === '/media/inpaint')).toHaveLength(6);
    expect(uploadedSizes).toEqual([
      '1080x1080', '1080x1080', '1080x1080',
      '1080x1920', '1080x1920', '1080x1920',
    ]);
  });

  it('keeps successful formats when a later format fails', async () => {
    const context = {
      save: vi.fn(), restore: vi.fn(), translate: vi.fn(), rotate: vi.fn(), scale: vi.fn(),
      drawImage: vi.fn(), fillRect: vi.fn(), putImageData: vi.fn(),
      getImageData: vi.fn(() => ({ data: new Uint8ClampedArray([0, 0, 0, 255]) })),
      globalCompositeOperation: 'source-over', fillStyle: '',
    };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as any);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,AAAA');
    vi.mocked(aiRemoveBackground).mockResolvedValue({
      asset: { url: '/cutout.png' },
      source: { src: '/product.png', fileId: 'product-file' },
    } as any);
    vi.mocked(originalSubjectWithAlpha).mockResolvedValue('/subject.png');
    vi.mocked(rasterizeMediaFrame).mockImplementation(async () => ({ canvas: document.createElement('canvas') }) as any);
    vi.mocked(loadMaskImage).mockResolvedValue({ naturalWidth: 100, naturalHeight: 100 } as any);
    vi.mocked(uploadBackgroundRemovalMask).mockImplementation(async ({ id }) => ({
      src: `/masks/${id}.png`, fileId: `mask-${id}`,
    }));
    vi.mocked(commitCanvas).mockImplementation(async (_canvas, id) => ({
      src: `/scenes/${id}.png`, fileId: `file-${id}`,
    }));

    const store = createDesignerStore();
    store.getState().addElement({
      id: 'product', type: 'image', src: '/product.png', fileId: 'product-file',
      x: 120, y: 180, width: 240, height: 300,
      naturalWidth: 800, naturalHeight: 1000,
      rotation: 0, opacity: 1, locked: false, hidden: false,
    });
    store.getState().addOutput({ formatId: 'ig-story', name: 'Instagram Story', width: 1080, height: 1920 });
    store.getState().setCurrentOutput(0);
    const outputIds = store.getState().doc.outputs.map((output) => output.id);
    let inpaintCalls = 0;
    const fetch = vi.fn().mockImplementation(async (url: string) => {
      if (url !== '/media/inpaint') return { ok: true };
      inpaintCalls++;
      return inpaintCalls <= 3
        ? { ok: true, json: async () => ({ url: '/generated.png' }) }
        : { ok: false, json: async () => ({ message: 'rate limited' }) };
    });

    const result = await prepareProductScene(
      { fetch, store, elementId: 'product' },
      { style: 'minimalist', targetOutputIds: outputIds }
    );

    expect(result.targets.map((target) => target.outputId)).toEqual([outputIds[0]]);
    expect(result.targets[0].variations).toHaveLength(3);
    expect(result.failures).toEqual([{ outputId: outputIds[1], name: 'Instagram Story' }]);
    const failedMaskId = vi.mocked(uploadBackgroundRemovalMask).mock.calls[1][0].id;
    const cleanupIds = fetch.mock.calls.filter(([url]) => url === '/media/outpaint/cleanup')
      .map(([, init]) => JSON.parse(init.body).fileId);
    expect(cleanupIds).toEqual([`mask-${failedMaskId}`]);
  });

  it('rejects more than four formats before product extraction', async () => {
    const store = createDesignerStore();
    store.getState().addElement({
      id: 'product', type: 'image', src: '/product.png', fileId: 'product-file',
      x: 120, y: 180, width: 240, height: 300,
      naturalWidth: 800, naturalHeight: 1000,
      rotation: 0, opacity: 1, locked: false, hidden: false,
    });
    for (let index = 0; index < 4; index++) {
      store.getState().addOutput({ formatId: `custom-${index}`, name: `Custom ${index}`, width: 1000, height: 1000 });
    }
    store.getState().setCurrentOutput(0);
    const outputIds = store.getState().doc.outputs.map((output) => output.id);

    await expect(prepareProductScene(
      { fetch: vi.fn(), store, elementId: 'product' },
      { style: 'minimalist', targetOutputIds: outputIds }
    )).rejects.toThrow('Choose up to 4 formats per product scene run.');
    expect(aiRemoveBackground).not.toHaveBeenCalled();
  });
});
