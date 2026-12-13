import type {
  DesignerElement,
  DesignerGradient,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.schema';

export interface GradientPoint { x: number; y: number }

export const defaultGradient = (color = '#2B5CD3'): DesignerGradient => ({
  type: 'linear',
  angle: 0,
  stops: [
    { offset: 0, color },
    { offset: 1, color: '#FFFFFF' },
  ],
});

export const gradientTargetSupported = (element: DesignerElement): boolean =>
  !element.locked && !element.hidden && (
    element.type === 'text' ||
    element.type === 'fill' ||
    (element.type === 'shape' && element.shape !== 'line') ||
    (element.type === 'path' && !!element.closed)
  );

export const gradientFromTarget = (element: DesignerElement): DesignerGradient => {
  if (element.fillGradient?.stops?.length) return element.fillGradient;
  if (element.type === 'fill' && element.fillStyle?.gradient?.stops?.length) {
    return element.fillStyle.gradient;
  }
  return defaultGradient(
    element.type === 'fill' ? element.fillStyle?.color : element.fill
  );
};

export const gradientPatch = (
  element: DesignerElement,
  gradient: DesignerGradient
): Partial<DesignerElement> => element.type === 'fill'
  ? {
      fillStyle: {
        ...(element.fillStyle || { type: 'solid', color: '#2B5CD3' }),
        type: 'gradient',
        gradient,
      },
    }
  : { fillGradient: gradient };

export const gradientForDrag = (
  configured: DesignerGradient,
  target: DesignerElement,
  start: GradientPoint,
  current: GradientPoint
): DesignerGradient => {
  if (configured.type === 'radial') {
    return {
      ...configured,
      focalX: Math.min(1, Math.max(0, (current.x - target.x) / Math.max(1, target.width))),
      focalY: Math.min(1, Math.max(0, (current.y - target.y) / Math.max(1, target.height))),
    };
  }
  const degrees = Math.atan2(current.y - start.y, current.x - start.x) * 180 / Math.PI;
  return { ...configured, angle: Math.round((degrees + 360) % 360) };
};

export const activateGradientTool = (store: any, target: DesignerElement): void => {
  store.getState().setToolOption('gradient', 'gradient', gradientFromTarget(target));
  store.getState().setActiveTool('gradient');
};

export const gradientMatchesTarget = (
  target: DesignerElement,
  gradient: DesignerGradient
): boolean => target.type === 'fill'
  ? target.fillStyle?.type === 'gradient' &&
    JSON.stringify(target.fillStyle.gradient) === JSON.stringify(gradient)
  : JSON.stringify(target.fillGradient) === JSON.stringify(gradient);
