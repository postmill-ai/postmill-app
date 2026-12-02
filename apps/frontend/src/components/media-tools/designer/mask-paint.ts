import type { DesignerElement } from './designer.store';

type MaskPaintTarget = Pick<
  DesignerElement,
  'x' | 'y' | 'width' | 'height' | 'rotation' | 'flipX' | 'flipY'
>;

export const maskPaintPoint = (
  point: { x: number; y: number },
  target: MaskPaintTarget
): { x: number; y: number } => {
  const angle = -(target.rotation || 0) * Math.PI / 180;
  const dx = point.x - target.x;
  const dy = point.y - target.y;
  const unrotatedX = dx * Math.cos(angle) - dy * Math.sin(angle);
  const unrotatedY = dx * Math.sin(angle) + dy * Math.cos(angle);
  return {
    x: (target.flipX ? -unrotatedX : unrotatedX) + (target.flipX ? target.width : 0),
    y: (target.flipY ? -unrotatedY : unrotatedY) + (target.flipY ? target.height : 0),
  };
};
