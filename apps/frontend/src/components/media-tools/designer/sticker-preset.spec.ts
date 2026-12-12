import { describe, expect, it } from 'vitest';
import { DEFAULT_STICKER_SETTINGS, stickerExportOutput, stickerPatch } from './sticker-preset';

describe('sticker preset', () => {
  it('creates the default white 12px outside stroke without a shape mask', () => {
    const patch = stickerPatch(DEFAULT_STICKER_SETTINGS);

    expect(patch.styles).toEqual([{
      type: 'stroke', enabled: true, color: '#FFFFFF', size: 12, position: 'outside', opacity: 1,
    }]);
    expect(patch.mask).toBeUndefined();
  });

  it('retains unrelated effects while replacing the preset-owned effects', () => {
    const patch = stickerPatch(
      { color: '#112233', thickness: 20, shadow: true, shape: 'rounded' },
      [
        { type: 'outer-glow', color: '#ffffff' },
        { type: 'stroke', color: '#000000', size: 2 },
        { type: 'drop-shadow', distance: 30 },
      ],
    );

    expect(patch.styles?.map((style) => style.type)).toEqual(['outer-glow', 'stroke', 'drop-shadow']);
    expect(patch.styles?.[1]).toMatchObject({ color: '#112233', size: 20, position: 'outside' });
    expect(patch.mask).toEqual({ type: 'shape', shape: 'rounded-rect', cornerRadius: 8 });
  });

  it('maps Circle to the existing ellipse mask', () => {
    expect(stickerPatch({ ...DEFAULT_STICKER_SETTINGS, shape: 'circle' }).mask)
      .toEqual({ type: 'shape', shape: 'ellipse', cornerRadius: undefined });
  });

  it('builds a one-cutout output with room for outside effects', () => {
    const output = stickerExportOutput(
      { url: '/cutout.png', fileId: 'cutout-file', naturalWidth: 100, naturalHeight: 80 },
      { ...DEFAULT_STICKER_SETTINGS, shadow: true },
    );

    expect(output).toMatchObject({ width: 128, height: 108, background: '#ffffff00' });
    expect(output.children).toHaveLength(1);
    expect(output.children[0]).toMatchObject({
      src: '/cutout.png', fileId: 'cutout-file', x: 14, y: 14, width: 100, height: 80,
    });
  });
});
