import { describe, expect, it, vi } from 'vitest';
import { createDesignerStore } from './designer.store';
import {
  applyProductScene,
  buildProductScenePrompt,
  cleanupProductSceneCandidate,
  opaqueInteriorAlpha,
  type ProductSceneCandidate,
} from './product-scene';

const makeCandidate = (): { store: ReturnType<typeof createDesignerStore>; candidate: ProductSceneCandidate; fetch: ReturnType<typeof vi.fn> } => {
  const store = createDesignerStore();
  store.getState().addElement({
    id: 'product', type: 'image', src: '/product.png', fileId: 'product-file',
    x: 120, y: 180, width: 240, height: 300,
    naturalWidth: 800, naturalHeight: 1000,
    rotation: 12, opacity: 1, locked: false, hidden: false,
  });
  const state = store.getState();
  const before = state.doc.outputs[0].children[0];
  const output = state.doc.outputs[0];
  const candidate: ProductSceneCandidate = {
    before,
    outputIndex: 0,
    pageNumber: 0,
    history: state.history,
    historyIndex: state.historyIndex,
    historyLength: state.history.length,
    output: { width: output.width, height: output.height },
    subjectMask: { src: '/masks/product.png', fileId: 'scene-mask' },
    variations: [
      { id: 'variation-1', backgroundUrl: '/scenes/one.png', fileId: 'scene-1', previewUrl: 'data:image/jpeg;base64,one' },
      { id: 'variation-2', backgroundUrl: '/scenes/two.png', fileId: 'scene-2', previewUrl: 'data:image/jpeg;base64,two' },
      { id: 'variation-3', backgroundUrl: '/scenes/three.png', fileId: 'scene-3', previewUrl: 'data:image/jpeg;base64,three' },
    ],
  };
  return { store, candidate, fetch: vi.fn().mockResolvedValue({ ok: true }) };
};

describe('buildProductScenePrompt', () => {
  it('combines style and custom direction with product-preservation constraints', () => {
    const prompt = buildProductScenePrompt({ style: 'luxury', prompt: 'warm travertine plinth' });
    expect(prompt).toContain('premium luxury');
    expect(prompt).toContain('warm travertine plinth');
    expect(prompt).toContain('Keep the product area unchanged');
    expect(prompt).toContain('Do not add text');
  });
});

describe('product scene candidates', () => {
  it('applies one background and the cutout atomically beneath the unchanged product', async () => {
    const { store, candidate, fetch } = makeCandidate();
    const historyLength = store.getState().history.length;
    await expect(applyProductScene({ fetch, store, candidate, variationId: 'variation-2' })).resolves.toBe(true);

    const children = store.getState().doc.outputs[0].children;
    expect(children).toHaveLength(2);
    expect(children[0]).toMatchObject({
      type: 'image', src: '/scenes/two.png', fileId: 'scene-2',
      x: 0, y: 0, width: candidate.output.width, height: candidate.output.height,
    });
    expect(children[0].originId).toBeUndefined();
    expect(children[0].fitMode).toBe('cover');
    expect(children[1]).toMatchObject({
      id: 'product', src: '/product.png', x: 120, y: 180, width: 240, height: 300,
      rotation: 12, originalSrc: '/product.png', originalFileId: 'product-file',
      maskSrc: '/masks/product.png', maskFileId: 'scene-mask', maskEnabled: true,
    });
    expect(store.getState().history).toHaveLength(historyLength + 1);
    expect(fetch.mock.calls.map((call) => JSON.parse(call[1].body).fileId).sort()).toEqual(['scene-1', 'scene-3']);

    store.getState().undo();
    expect(store.getState().doc.outputs[0].children).toEqual([candidate.before]);
  });

  it('keeps visible foreground layers above the generated background and restores their exact order on Undo', async () => {
    const { store, candidate, fetch } = makeCandidate();
    const state = store.getState();
    const output = state.doc.outputs[0];
    const originalChildren = [
      { ...candidate.before, id: 'old-background', x: 0, y: 0, width: output.width, height: output.height },
      { ...candidate.before, id: 'headline', type: 'text' as const, text: 'Sale', src: undefined },
      { ...candidate.before, id: 'logo', x: 40, y: 40, width: 100, height: 100 },
      { ...candidate.before, id: 'shape', type: 'shape' as const, shape: 'rect' as const, src: undefined },
      candidate.before,
    ];
    state.setDoc({ ...state.doc, outputs: [{ ...output, children: originalChildren }] });
    store.getState().pushHistory('Arrange test layers');
    const arranged = store.getState();
    candidate.history = arranged.history;
    candidate.historyIndex = arranged.historyIndex;
    candidate.historyLength = arranged.history.length;

    await expect(applyProductScene({ fetch, store, candidate, variationId: 'variation-2' })).resolves.toBe(true);
    const children = store.getState().doc.outputs[0].children;
    expect(children.map((element) => element.id)).toEqual([
      'old-background', children[1].id, 'headline', 'logo', 'shape', 'product',
    ]);
    expect(children[1].src).toBe('/scenes/two.png');

    store.getState().undo();
    expect(store.getState().doc.outputs[0].children).toEqual(originalChildren);
  });

  it('keeps antialiased product edges opaque over a dark page', () => {
    for (const alpha of [1, 64, 128, 254]) {
      const productAlpha = alpha / 255;
      const generatedAlpha = opaqueInteriorAlpha(alpha) === 255 ? 0 : 1;
      const compositeAlpha = productAlpha + generatedAlpha * (1 - productAlpha);
      expect(compositeAlpha).toBe(1);
    }
    expect(opaqueInteriorAlpha(255)).toBe(255);
    expect(opaqueInteriorAlpha(0)).toBe(0);
  });

  it('cleans every unretained generated asset on cancel', async () => {
    const { candidate, fetch } = makeCandidate();
    await cleanupProductSceneCandidate(fetch, candidate);
    expect(fetch.mock.calls.map((call) => JSON.parse(call[1].body).fileId).sort()).toEqual([
      'scene-1', 'scene-2', 'scene-3', 'scene-mask',
    ]);
  });

  it('rejects a stale candidate without editing the document', async () => {
    const { store, candidate, fetch } = makeCandidate();
    store.getState().updateElement('product', { x: 130 });
    const before = store.getState().doc;
    await expect(applyProductScene({ fetch, store, candidate, variationId: 'variation-1' })).resolves.toBe(false);
    expect(store.getState().doc).toBe(before);
    expect(fetch.mock.calls.map((call) => JSON.parse(call[1].body).fileId).sort()).toEqual([
      'scene-1', 'scene-2', 'scene-3', 'scene-mask',
    ]);
  });
});
