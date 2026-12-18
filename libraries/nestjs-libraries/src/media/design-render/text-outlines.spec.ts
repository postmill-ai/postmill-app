import { resolve } from 'path';
import { describe, expect, it } from 'vitest';
import type { DesignerElement } from '../designer-doc/designer-doc.schema';
import { textToOutlines } from './text-outlines';

const FONT_PATH = resolve(
  __dirname,
  '../../../../../apps/frontend/public/fonts/WendyOne-Regular.ttf'
);

const textElement = (patch: Partial<DesignerElement> = {}): DesignerElement => ({
  id: 'text-1',
  type: 'text',
  x: 10,
  y: 20,
  width: 100,
  height: 200,
  rotation: 0,
  opacity: 1,
  locked: false,
  hidden: false,
  text: 'AB',
  fontSize: 40,
  ...patch,
});

const outlines = (patch: Partial<DesignerElement> = {}) =>
  textToOutlines(textElement(patch), { fontPath: FONT_PATH, perGlyph: true });

describe('textToOutlines orientation', () => {
  it('projects vertical text before fitting and laying out glyphs', async () => {
    const vertical = await outlines({ textOrientation: 'vertical' });
    const explicitLines = await outlines({ text: 'A\nB', textOrientation: 'horizontal' });

    expect(vertical).toEqual(explicitLines);
    const firstA = vertical.find((path) => path.name === 'A outline');
    const firstB = vertical.find((path) => path.name === 'B outline');
    expect(firstA).toBeDefined();
    expect(firstB).toBeDefined();
    expect(firstB!.y).toBeGreaterThan(firstA!.y!);
  });

  it.each([
    ['curved', { curve: 40 }],
    ['on-path', { textPath: 'M 0 0 L 100 0' }],
  ])('keeps %s text on its existing layout', async (_layout, exception) => {
    const vertical = await outlines({ textOrientation: 'vertical', ...exception });
    const horizontal = await outlines({ textOrientation: 'horizontal', ...exception });

    expect(vertical).toEqual(horizontal);
  });
});
