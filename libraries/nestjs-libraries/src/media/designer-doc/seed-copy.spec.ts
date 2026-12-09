import { describe, expect, it } from 'vitest';
import { restoreMissingPrimaryElements, seedChildren } from './seed-copy';
import type { DesignerElement, DesignerOutput } from './designer-doc.schema';
import { computeMediaDraw } from './media-geometry';

const expectDrawInsideCrop = (
  copy: DesignerElement,
  originalCrop: NonNullable<DesignerElement['crop']>
) => {
  const draw = computeMediaDraw({
    sourceWidth: 1600, sourceHeight: 900,
    targetWidth: copy.width, targetHeight: copy.height,
    crop: copy.crop, fitMode: copy.fitMode, focalPoint: copy.focalPoint,
  });
  expect(draw.destination.x).toBeCloseTo(0, 8);
  expect(draw.destination.y).toBeCloseTo(0, 8);
  expect(draw.destination.width).toBeCloseTo(copy.width, 8);
  expect(draw.destination.height).toBeCloseTo(copy.height, 8);
  expect(draw.source.x).toBeGreaterThanOrEqual(originalCrop.x);
  expect(draw.source.y).toBeGreaterThanOrEqual(originalCrop.y);
  expect(draw.source.x + draw.source.width).toBeLessThanOrEqual(originalCrop.x + originalCrop.width);
  expect(draw.source.y + draw.source.height).toBeLessThanOrEqual(originalCrop.y + originalCrop.height);
  return draw;
};

describe('seedChildren rich-text reflow', () => {
  it('scales explicit run sizes without mutating the source children', () => {
    const source: DesignerElement = {
      id: 'source-rich-text',
      originId: 'rich-text-origin',
      type: 'text',
      x: 100,
      y: 100,
      width: 600,
      height: 100,
      rotation: 0,
      opacity: 1,
      locked: false,
      hidden: false,
      text: 'Big rich headline',
      fontSize: 64,
      fontFamily: 'Inter',
      richText: [
        { text: 'Big ', fontSize: 64, fontWeight: 700, fill: '#112233' },
        { text: 'rich ', fontSize: 32, fontStyle: 'italic' },
        { text: 'headline', fontWeight: 500 },
      ],
    };
    const before = structuredClone(source);

    const [copy] = seedChildren(
      [source],
      { width: 1080, height: 1080 },
      { width: 600, height: 400, formatId: 'custom' },
      (element) => element.originId
    );

    expect(copy.id).not.toBe(source.id);
    expect(copy.originId).toBe(source.originId);
    expect(copy.fontSize).toBe(29);
    expect(copy.richText).toEqual([
      { text: 'Big ', fontSize: 29, fontWeight: 700, fill: '#112233' },
      { text: 'rich ', fontSize: 15, fontStyle: 'italic' },
      { text: 'headline', fontWeight: 500 },
    ]);
    expect(copy.richText?.[2]).not.toHaveProperty('fontSize');
    for (const [index, run] of copy.richText!.entries()) {
      expect(run).not.toBe(source.richText![index]);
    }
    expect(source).toEqual(before);
  });

  it.each([
    { type: 'shape', shape: 'ellipse' },
    { type: 'text', text: 'SALE' },
  ] as const)('fills a newly seeded $type photo mask instead of letterboxing it', (mask) => {
    const source: DesignerElement = {
      id: 'masked-photo', type: 'image', src: '/photo.png',
      x: 40, y: 80, width: 400, height: 200,
      naturalWidth: 1600, naturalHeight: 900,
      crop: { x: 300, y: 50, width: 600, height: 600 },
      fitMode: 'contain', mask,
      rotation: 0, opacity: 1, locked: false, hidden: false,
    };

    const [copy] = seedChildren(
      [source],
      { width: 1080, height: 1080 },
      { width: 1080, height: 1920, formatId: 'ig-story' },
      () => undefined
    );

    expect(copy.fitMode).toBe('cover');
    expect(copy.focalPoint).toBeDefined();
    const draw = expectDrawInsideCrop(copy, source.crop!);
    expect(draw.source.x + draw.source.width / 2).toBeCloseTo(600, 6);
    expect(source.fitMode).toBe('contain');
    expect(source.crop).toBeDefined();
  });

  it('normalizes an unmasked cover crop without letterboxing or exposing cropped pixels', () => {
    const source: DesignerElement = {
      id: 'cropped-photo', type: 'image', src: '/photo.png',
      x: 40, y: 80, width: 400, height: 200,
      naturalWidth: 1600, naturalHeight: 900,
      crop: { x: 500, y: 300, width: 800, height: 400 }, fitMode: 'cover',
      rotation: 0, opacity: 1, locked: false, hidden: false,
    };

    const [copy] = seedChildren(
      [source], { width: 1080, height: 1080 },
      { width: 1080, height: 1920, formatId: 'ig-story' }, () => undefined
    );
    const draw = expectDrawInsideCrop(copy, source.crop!);

    expect(draw.source.width).toBeLessThan(source.crop!.width);
    expect(draw.source.height).toBe(source.crop!.height);
    expect(draw.source.x + draw.source.width / 2).toBeCloseTo(900, 6);
    expect(draw.source.y + draw.source.height / 2).toBeCloseTo(500, 6);
  });

  it('fills a grouped masked photo with a source window inside its original crop', () => {
    const source: DesignerElement = {
      id: 'grouped-masked-photo', type: 'image', src: '/photo.png', groupId: 'photo-group',
      x: 40, y: 80, width: 400, height: 200,
      naturalWidth: 1600, naturalHeight: 900,
      crop: { x: 500, y: 300, width: 800, height: 400 },
      fitMode: 'contain', mask: { type: 'shape', shape: 'ellipse' },
      rotation: 0, opacity: 1, locked: false, hidden: false,
    };

    const [copy] = seedChildren(
      [source], { width: 1080, height: 1080 },
      { width: 1080, height: 1920, formatId: 'ig-story' }, () => undefined
    );

    expect(copy.groupId).toBe(source.groupId);
    expect(copy.fitMode).toBe('cover');
    expectDrawInsideCrop(copy, source.crop!);
  });

  it('remaps generated background ownership when seeding a product scene', () => {
    const product: DesignerElement = {
      id: 'product', type: 'image', src: '/product.png', productSceneId: 'scene-1',
      x: 40, y: 80, width: 400, height: 200,
      rotation: 0, opacity: 1, locked: false, hidden: false,
    };
    const background: DesignerElement = {
      id: 'generated-background', type: 'image', src: '/background.png',
      productSceneId: 'scene-1', productSceneProductId: 'product',
      x: 0, y: 0, width: 1080, height: 1080,
      rotation: 0, opacity: 1, locked: false, hidden: false,
    };

    const copies = seedChildren(
      [background, product], { width: 1080, height: 1080 },
      { width: 1080, height: 1920, formatId: 'ig-story' },
      (element) => element.id
    );
    const copiedBackground = copies.find((element) => element.src === '/background.png')!;
    const copiedProduct = copies.find((element) => element.src === '/product.png')!;
    expect(copiedBackground.productSceneProductId).toBe(copiedProduct.id);
    expect(copiedBackground.productSceneId).toBe(copiedProduct.productSceneId);
  });

  it('preserves a painted product mask and its aspect ratio across ad sizes', () => {
    const source: DesignerElement = {
      id: 'product', type: 'image', src: '/product.png', maskSrc: '/product-mask.png',
      x: 40, y: 80, width: 440, height: 550,
      naturalWidth: 800, naturalHeight: 1000, fitMode: 'cover',
      rotation: 0, opacity: 1, locked: false, hidden: false,
    };

    const [copy] = seedChildren(
      [source], { width: 1080, height: 1080 },
      { width: 1080, height: 1920, formatId: 'ig-story' }, () => undefined
    );

    expect(copy.width / copy.height).toBeCloseTo(source.width / source.height, 6);
    expect(copy.width).toBe(440);
    expect(copy.height).toBe(550);
    expect(copy.maskSrc).toBe('/product-mask.png');
    expect(copy.y).toBe(356);
  });

  it('preserves contain for an unmasked image', () => {
    const source: DesignerElement = {
      id: 'logo', type: 'image', src: '/logo.png',
      x: 40, y: 80, width: 400, height: 200,
      naturalWidth: 1600, naturalHeight: 900, fitMode: 'contain',
      rotation: 0, opacity: 1, locked: false, hidden: false,
    };

    const [copy] = seedChildren(
      [source],
      { width: 1080, height: 1080 },
      { width: 1080, height: 1920, formatId: 'ig-story' },
      () => undefined
    );

    expect(copy.fitMode).toBe('contain');
  });
});

describe('restoreMissingPrimaryElements', () => {
  const baseElement = (id: string, patch: Partial<DesignerElement> = {}): DesignerElement => ({
    id, originId: id, type: 'image', src: `/${id}.png`, x: 20, y: 20, width: 100, height: 100,
    rotation: 0, opacity: 1, locked: false, hidden: false, ...patch,
  } as DesignerElement);
  const baseOutput = (id: string, children: DesignerElement[]): DesignerOutput => ({
    id, formatId: id, name: id, width: 1000, height: 500, background: '#fff',
    contentLinkGroup: 'linked', children,
  });

  it('restores only absent origins in primary z-order and preserves existing target geometry', () => {
    const primary = baseOutput('primary', [
      baseElement('headline', { type: 'text', text: 'Sale' }),
      baseElement('qr'),
      baseElement('logo'),
    ]);
    const existing = baseElement('target-headline', {
      type: 'text', text: 'Sale', originId: 'headline', x: 7, y: 11, width: 333,
    });
    const target = baseOutput('target', [existing]);
    const before = structuredClone(primary);

    const result = restoreMissingPrimaryElements(primary, target);

    expect(result.restored).toBe(2);
    expect(result.output.children.map((element) => element.originId)).toEqual(['headline', 'qr', 'logo']);
    expect(result.output.children[0]).toBe(existing);
    expect(result.output.children[0]).toMatchObject({ x: 7, y: 11, width: 333 });
    expect(result.output.children.slice(1).map((element) => element.id)).not.toContain('qr');
    expect(result.output.children.slice(1).map((element) => element.id)).not.toContain('logo');
    expect(primary).toEqual(before);
  });

  it('remaps a restored parent and leaves hidden primary elements absent', () => {
    const primary = baseOutput('primary', [
      baseElement('headline', { type: 'text', text: 'Sale' }),
      baseElement('folder', { type: 'group', width: 0, height: 0 }),
      baseElement('qr', { parentId: 'folder' }),
      baseElement('hidden', { hidden: true }),
    ]);
    const target = baseOutput('target', [
      baseElement('target-headline', { type: 'text', originId: 'headline' }),
    ]);

    const result = restoreMissingPrimaryElements(primary, target);
    const parent = result.output.children.find((element) => element.originId === 'folder')!;
    const child = result.output.children.find((element) => element.originId === 'qr')!;
    expect(result.restored).toBe(2);
    expect(child.parentId).toBe(parent.id);
    expect(result.output.children.some((element) => element.originId === 'hidden')).toBe(false);
  });
});
