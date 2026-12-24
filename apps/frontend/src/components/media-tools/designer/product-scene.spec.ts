import type { DesignerOutput } from './designer.store';
import { describe, expect, it, vi } from 'vitest';
import { createDesignerStore } from './designer.store';
import {
  applyProductScene,
  buildProductScenePrompt,
  cleanupProductSceneCandidate,
  listProductSceneFormats,
  opaqueInteriorAlpha,
  type ProductSceneCandidate,
} from './product-scene';

const makeCandidate = (formatCount = 1) => {
  const store = createDesignerStore();
  store.getState().addElement({
    id: 'product', type: 'image', src: '/product.png', fileId: 'product-file',
    x: 120, y: 180, width: 240, height: 300,
    naturalWidth: 800, naturalHeight: 1000,
    rotation: 12, opacity: 1, locked: false, hidden: false,
  });
  if (formatCount > 1) {
    store.getState().addOutput({ formatId: 'ig-story', name: 'Instagram Story', width: 1080, height: 1920 });
    store.getState().setCurrentOutput(0);
  }
  const state = store.getState();
  const candidate: ProductSceneCandidate = {
    outputIndex: 0,
    pageNumber: 0,
    history: state.history,
    historyIndex: state.historyIndex,
    historyLength: state.history.length,
    failures: [],
    targets: state.doc.outputs.slice(0, formatCount).map((output, outputIndex) => {
      const suffix = outputIndex ? `-${outputIndex + 1}` : '';
      const before = (output as DesignerOutput).children.find((element) => element.originId === (state.doc.outputs[0] as DesignerOutput).children[0].originId)!;
      return {
        before,
        outputId: output.id,
        outputIndex,
        pageNumber: 0,
        name: output.name,
        output: { width: output.width, height: output.height },
        subjectMask: { src: `/masks/product${suffix}.png`, fileId: `scene-mask${suffix}` },
        variations: [1, 2, 3].map((number) => ({
          id: `variation-${number}${suffix}`,
          backgroundUrl: `/scenes/${['one', 'two', 'three'][number - 1]}${suffix}.png`,
          fileId: `scene-${number}${suffix}`,
          previewUrl: `data:image/jpeg;base64,${number}${suffix}`,
        })),
      };
    }),
  };
  return {
    store,
    candidate,
    fetch: vi.fn((_url: string, _init?: RequestInit) => Promise.resolve({ ok: true } as Response)),
  };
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
  it('excludes a linked copy that displays different source pixels', () => {
    const { store } = makeCandidate(2);
    store.getState().addOutput({ formatId: 'x-post', name: 'X', width: 1200, height: 675 });
    store.getState().setCurrentOutput(0);
    const state = store.getState();
    const sourceOrigin = (state.doc.outputs[0] as DesignerOutput).children[0].originId;
    const outputs = state.doc.outputs.map((output, index) => index !== 1 ? output : {
      ...output,
      children: (output as DesignerOutput).children.map((element) => element.originId === sourceOrigin
        ? { ...element, src: '/different-product.png' }
        : element),
    });
    state.setDoc({ ...state.doc, outputs });

    expect(listProductSceneFormats(store, 'product').map((format) => format.id)).toEqual([
      outputs[0].id,
      outputs[2].id,
    ]);
  });

  it('applies one background and the cutout atomically beneath the unchanged product', async () => {
    const { store, candidate, fetch } = makeCandidate();
    const historyLength = store.getState().history.length;
    await expect(applyProductScene({ fetch, store, candidate, variationIds: { [candidate.targets[0].outputId]: 'variation-2' } })).resolves.toBe(true);

    const children = (store.getState().doc.outputs[0] as DesignerOutput).children;
    expect(children).toHaveLength(2);
    expect(children[0]).toMatchObject({
      type: 'image', src: '/scenes/two.png', fileId: 'scene-2',
      x: 0, y: 0, width: candidate.targets[0].output.width, height: candidate.targets[0].output.height,
    });
    expect(children[0].originId).toBeUndefined();
    expect(children[0].fitMode).toBe('cover');
    expect(children[1]).toMatchObject({
      id: 'product', src: '/product.png', x: 120, y: 180, width: 240, height: 300,
      rotation: 12, originalSrc: '/product.png', originalFileId: 'product-file',
      maskSrc: '/masks/product.png', maskFileId: 'scene-mask', maskEnabled: true,
    });
    expect(store.getState().history).toHaveLength(historyLength + 1);
    expect(fetch.mock.calls.map((call) => JSON.parse(String(call[1]?.body)).fileId).sort()).toEqual(['scene-1', 'scene-3']);

    store.getState().undo();
    expect((store.getState().doc.outputs[0] as DesignerOutput).children).toEqual([candidate.targets[0].before]);
  });

  it('keeps visible foreground layers above the generated background and restores their exact order on Undo', async () => {
    const { store, candidate, fetch } = makeCandidate();
    const state = store.getState();
    const output = state.doc.outputs[0];
    const originalChildren = [
      { ...candidate.targets[0].before, id: 'old-background', x: 0, y: 0, width: output.width, height: output.height },
      { ...candidate.targets[0].before, id: 'headline', type: 'text' as const, text: 'Sale', src: undefined },
      { ...candidate.targets[0].before, id: 'logo', x: 40, y: 40, width: 100, height: 100 },
      { ...candidate.targets[0].before, id: 'shape', type: 'shape' as const, shape: 'rect' as const, src: undefined },
      candidate.targets[0].before,
    ];
    state.setDoc({ ...state.doc, outputs: [{ ...output, children: originalChildren }] });
    store.getState().pushHistory('Arrange test layers');
    const arranged = store.getState();
    candidate.history = arranged.history;
    candidate.historyIndex = arranged.historyIndex;
    candidate.historyLength = arranged.history.length;

    await expect(applyProductScene({ fetch, store, candidate, variationIds: { [candidate.targets[0].outputId]: 'variation-2' } })).resolves.toBe(true);
    const children = (store.getState().doc.outputs[0] as DesignerOutput).children;
    expect(children.map((element) => element.id)).toEqual([
      'old-background', children[1].id, 'headline', 'logo', 'shape', 'product',
    ]);
    expect(children[1].src).toBe('/scenes/two.png');

    store.getState().undo();
    expect((store.getState().doc.outputs[0] as DesignerOutput).children).toEqual(originalChildren);
  });

  it('places the background above only the bottom full-bleed backdrop run', async () => {
    for (const arrangement of ['rect', 'panel', 'overlay'] as const) {
      const { store, candidate, fetch } = makeCandidate();
      const state = store.getState();
      const output = state.doc.outputs[0];
      const product = candidate.targets[0].before;
      const fullBleed = { x: 0, y: 0, width: output.width, height: output.height };
      const photo = { ...product, id: 'photo', ...fullBleed };
      const rect = { ...product, id: 'rect', type: 'shape' as const, shape: 'rect' as const, src: undefined as undefined, ...fullBleed };
      const headline = { ...product, id: 'headline', type: 'text' as const, text: 'Sale', src: undefined as undefined };
      const texture = { ...product, id: 'texture', width: output.width * 0.3, opacity: 0.3 };
      const originalChildren = arrangement === 'rect'
        ? [rect, headline, product]
        : arrangement === 'panel'
          ? [photo, rect, headline, product]
          : [photo, headline, texture, product];
      state.setDoc({ ...state.doc, outputs: [{ ...output, children: originalChildren }] });
      store.getState().pushHistory('Arrange test layers');
      const arranged = store.getState();
      candidate.history = arranged.history;
      candidate.historyIndex = arranged.historyIndex;
      candidate.historyLength = arranged.history.length;

      await expect(applyProductScene({
        fetch, store, candidate,
        variationIds: { [candidate.targets[0].outputId]: 'variation-2' },
      })).resolves.toBe(true);
      const children = (store.getState().doc.outputs[0] as DesignerOutput).children;
      const ids = children.map((element) => element.src === '/scenes/two.png' ? 'AI' : element.id);
      expect(ids).toEqual(arrangement === 'rect'
        ? ['rect', 'AI', 'headline', 'product']
        : arrangement === 'panel'
          ? ['photo', 'rect', 'AI', 'headline', 'product']
          : ['photo', 'AI', 'headline', 'texture', 'product']);

      store.getState().undo();
      expect((store.getState().doc.outputs[0] as DesignerOutput).children).toEqual(originalChildren);
    }
  });

  it('applies and undoes independently sized formats with one history entry', async () => {
    const { store, candidate, fetch } = makeCandidate(2);
    const beforeOutputs = store.getState().doc.outputs;
    const historyLength = store.getState().history.length;
    const variationIds = Object.fromEntries(candidate.targets.map((target, index) => [
      target.outputId,
      `variation-2${index ? `-${index + 1}` : ''}`,
    ]));
    await expect(applyProductScene({ fetch, store, candidate, variationIds })).resolves.toBe(true);

    for (const target of candidate.targets) {
      const output = store.getState().doc.outputs[target.outputIndex];
      const background = (output as DesignerOutput).children.find((element) => element.id !== target.before.id && element.productSceneId);
      const product = (output as DesignerOutput).children.find((element) => element.id === target.before.id);
      expect(background).toMatchObject({
        src: variationIds[target.outputId].replace('variation-2', '/scenes/two').replace(/$/, '.png'),
        width: target.output.width,
        height: target.output.height,
        naturalWidth: target.output.width,
        naturalHeight: target.output.height,
        productSceneProductId: target.before.id,
      });
      expect(product?.maskFileId).toBe(target.subjectMask?.fileId);
      expect(product?.productSceneId).toBe(background?.productSceneId);
    }
    expect(store.getState().history).toHaveLength(historyLength + 1);
    store.getState().undo();
    expect(store.getState().doc.outputs).toEqual(beforeOutputs);
  });

  it('replaces the associated generated background on regeneration and preserves Undo', async () => {
    const { store, candidate, fetch } = makeCandidate();
    await applyProductScene({
      fetch, store, candidate,
      variationIds: { [candidate.targets[0].outputId]: 'variation-2' },
    });
    const appliedChildren = (store.getState().doc.outputs[0] as DesignerOutput).children;
    const state = store.getState();
    const output = state.doc.outputs[0];
    const product = (output as DesignerOutput).children.find((element) => element.id === 'product')!;
    const nextCandidate: ProductSceneCandidate = {
      outputIndex: 0,
      pageNumber: 0,
      history: state.history,
      historyIndex: state.historyIndex,
      historyLength: state.history.length,
    failures: [],
      targets: [{
        before: product,
        outputId: output.id,
        outputIndex: 0,
        pageNumber: 0,
        name: output.name,
        output: { width: output.width, height: output.height },
        variations: [
          { id: 'new', backgroundUrl: '/scenes/new.png', fileId: 'new-scene', previewUrl: 'data:image/jpeg;base64,new' },
          { id: 'unused', backgroundUrl: '/scenes/unused.png', fileId: 'unused-scene', previewUrl: 'data:image/jpeg;base64,unused' },
        ],
      }],
    };
    fetch.mockClear();

    await expect(applyProductScene({
      fetch, store, candidate: nextCandidate, variationIds: { [output.id]: 'new' },
    })).resolves.toBe(true);
    const children = (store.getState().doc.outputs[0] as DesignerOutput).children;
    expect(children).toHaveLength(2);
    expect(children[0]).toMatchObject({ src: '/scenes/new.png', fileId: 'new-scene' });
    expect(fetch.mock.calls.map((call) => JSON.parse(String(call[1]?.body)).fileId)).toEqual(['unused-scene']);

    store.getState().undo();
    expect((store.getState().doc.outputs[0] as DesignerOutput).children).toEqual(appliedChildren);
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
    expect(fetch.mock.calls.map((call) => JSON.parse(String(call[1]?.body)).fileId).sort()).toEqual([
      'scene-1', 'scene-2', 'scene-3', 'scene-mask',
    ]);
  });

  it('rejects a stale candidate without editing the document', async () => {
    const { store, candidate, fetch } = makeCandidate();
    store.getState().updateElement('product', { x: 130 });
    const before = store.getState().doc;
    await expect(applyProductScene({ fetch, store, candidate, variationIds: { [candidate.targets[0].outputId]: 'variation-1' } })).resolves.toBe(false);
    expect(store.getState().doc).toBe(before);
    expect(fetch.mock.calls.map((call) => JSON.parse(String(call[1]?.body)).fileId).sort()).toEqual([
      'scene-1', 'scene-2', 'scene-3', 'scene-mask',
    ]);
  });
});
