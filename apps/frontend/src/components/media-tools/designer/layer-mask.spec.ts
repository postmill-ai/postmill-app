import { describe, expect, it } from 'vitest';
import { maskSceneProps, maskSceneRect } from './layer-render';
import { maskPaintPoint } from './mask-paint';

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

describe('maskPaintPoint', () => {
  it.each([
    { rotation: 0, flipX: false, flipY: false },
    { rotation: 35, flipX: false, flipY: false },
    { rotation: 0, flipX: true, flipY: false },
    { rotation: 0, flipX: false, flipY: true },
    { rotation: 125, flipX: true, flipY: true },
  ])('inverts the rendered mask transform for %o', ({ rotation, flipX, flipY }) => {
    const target = { x: 40, y: 60, width: 300, height: 200, rotation, flipX, flipY };
    const local = { x: 75, y: 120 };
    const props = maskSceneProps(target);
    const angle = props.rotation * Math.PI / 180;
    const scaledX = props.scaleX * (local.x - props.offsetX);
    const scaledY = props.scaleY * (local.y - props.offsetY);
    const point = {
      x: props.x + scaledX * Math.cos(angle) - scaledY * Math.sin(angle),
      y: props.y + scaledX * Math.sin(angle) + scaledY * Math.cos(angle),
    };

    const result = maskPaintPoint(point, target);
    expect(result.x).toBeCloseTo(local.x, 8);
    expect(result.y).toBeCloseTo(local.y, 8);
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
