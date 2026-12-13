import { describe, expect, it } from 'vitest';
import {
  activateGradientTool,
  defaultGradient,
  gradientForDrag,
  gradientFromTarget,
  gradientMatchesTarget,
  gradientPatch,
  gradientTargetSupported,
} from './gradient-draft';
import { createDesignerStore, type DesignerElement } from './designer.store';

const target = (patch: Partial<DesignerElement>): DesignerElement => ({
  id: 'target', type: 'shape', shape: 'rect', x: 20, y: 30, width: 100, height: 80,
  rotation: 0, opacity: 1, locked: false, hidden: false, fill: '#112233', ...patch,
} as DesignerElement);

describe('gradient drafts', () => {
  it('supports only layers with an existing fill rendering path', () => {
    expect(gradientTargetSupported(target({}))).toBe(true);
    expect(gradientTargetSupported(target({ type: 'text' }))).toBe(true);
    expect(gradientTargetSupported(target({ type: 'path', closed: true }))).toBe(true);
    expect(gradientTargetSupported(target({ type: 'fill', fillStyle: { type: 'solid', color: '#112233' } }))).toBe(true);
    expect(gradientTargetSupported(target({ shape: 'line' }))).toBe(false);
    expect(gradientTargetSupported(target({ type: 'path', closed: false }))).toBe(false);
    expect(gradientTargetSupported(target({ type: 'image' }))).toBe(false);
    expect(gradientTargetSupported(target({ locked: true }))).toBe(false);
  });

  it('seeds existing ramps and writes fillStyle only for fill layers', () => {
    const existing = { ...defaultGradient('#123456'), angle: 45 };
    expect(gradientFromTarget(target({ fillGradient: existing }))).toBe(existing);
    const fill = target({ type: 'fill', fillStyle: { type: 'solid', color: '#123456' } });
    expect(gradientPatch(fill, existing)).toEqual({
      fillStyle: { type: 'gradient', color: '#123456', gradient: existing },
    });
    expect(gradientMatchesTarget(target({ fillGradient: existing }), existing)).toBe(true);
  });

  it('maps linear drags to angle and radial drags to clamped focal points', () => {
    expect(gradientForDrag(defaultGradient(), target({}), { x: 20, y: 30 }, { x: 120, y: 30 }).angle).toBe(0);
    expect(gradientForDrag(defaultGradient(), target({}), { x: 20, y: 30 }, { x: 20, y: 110 }).angle).toBe(90);
    expect(gradientForDrag(
      { ...defaultGradient(), type: 'radial' }, target({}), { x: 20, y: 30 }, { x: 70, y: 110 }
    )).toMatchObject({ focalX: 0.5, focalY: 1 });
  });

  it('activates through tool options without changing the document or history', () => {
    const store = createDesignerStore();
    const layer = target({});
    store.getState().addElement(layer);
    const doc = store.getState().doc;
    const history = store.getState().history;
    activateGradientTool(store, layer);
    expect(store.getState().activeTool).toBe('gradient');
    expect(store.getState().toolOptions.gradient?.gradient).toMatchObject({
      stops: [{ color: '#112233' }, { color: '#FFFFFF' }],
    });
    expect(store.getState().doc).toBe(doc);
    expect(store.getState().history).toBe(history);
  });
});
