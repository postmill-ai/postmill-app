import { describe, expect, it } from 'vitest';
import { maskSceneProps, maskSceneRect } from './layer-render';

describe('maskSceneProps', () => {
  it('matches the layer origin rotation and centered flips', () => {
    expect(maskSceneProps({
      x: 40, y: 60, width: 300, height: 200,
      rotation: 35, flipX: true, flipY: false,
    })).toEqual({
      x: 40, y: 60, rotation: 35,
      scaleX: -1, scaleY: 1, offsetX: 300, offsetY: 0,
    });
  });
});

describe('maskSceneRect', () => {
  it('draws in shape-local coordinates so the element transform is applied once', () => {
    expect(maskSceneRect({ width: 300, height: 200 })).toEqual({
      x: 0,
      y: 0,
      width: 300,
      height: 200,
    });
  });
});
