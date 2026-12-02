import { describe, expect, it } from 'vitest';
import { seedChildren } from './seed-copy';
import type { DesignerElement } from './designer-doc.schema';
import { computeMediaDraw } from './media-geometry';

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
    expect(copy.crop).toBeUndefined();
    expect(copy.focalPoint).toBeDefined();
    const draw = computeMediaDraw({
      sourceWidth: 1600, sourceHeight: 900,
      targetWidth: copy.width, targetHeight: copy.height,
      crop: copy.crop, fitMode: copy.fitMode, focalPoint: copy.focalPoint,
    });
    expect(draw.destination).toEqual({ x: 0, y: 0, width: copy.width, height: copy.height });
    expect(draw.source.x + draw.source.width / 2).toBeCloseTo(600, 6);
    expect(source.fitMode).toBe('contain');
    expect(source.crop).toBeDefined();
  });

  it('normalizes an unmasked cover crop without letterboxing or losing its centre', () => {
    const source: DesignerElement = {
      id: 'cropped-photo', type: 'image', src: '/photo.png',
      x: 40, y: 80, width: 400, height: 200,
      naturalWidth: 1600, naturalHeight: 900,
      crop: { x: 300, y: 50, width: 600, height: 600 }, fitMode: 'cover',
      rotation: 0, opacity: 1, locked: false, hidden: false,
    };

    const [copy] = seedChildren(
      [source], { width: 1080, height: 1080 },
      { width: 1080, height: 1920, formatId: 'ig-story' }, () => undefined
    );
    const draw = computeMediaDraw({
      sourceWidth: 1600, sourceHeight: 900,
      targetWidth: copy.width, targetHeight: copy.height,
      crop: copy.crop, fitMode: copy.fitMode, focalPoint: copy.focalPoint,
    });

    expect(copy.crop).toBeUndefined();
    expect(draw.destination).toEqual({ x: 0, y: 0, width: copy.width, height: copy.height });
    expect(draw.source.x + draw.source.width / 2).toBeCloseTo(600, 6);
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
