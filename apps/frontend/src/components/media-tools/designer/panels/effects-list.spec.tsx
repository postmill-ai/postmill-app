import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { EffectsList } from './effects-list';
import {
  createDesignerStore,
  type DesignerElement,
  type DesignerOutput,
} from '../designer.store';
import type { DesignerGradient } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.schema';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (_key: string, fallback: string, vars?: Record<string, unknown>) =>
      vars
        ? fallback.replace(/\{\{(\w+)\}\}/g, (_match, name) => String(vars[name]))
        : fallback,
}));

vi.mock('./use-brand-colors', () => ({
  useBrandColors: (): never[] => [],
}));

const gradient: DesignerGradient = {
  type: 'linear',
  angle: 0,
  stops: [
    { offset: 0, color: '#112233' },
    { offset: 1, color: '#FFFFFF' },
  ],
};

const layer = (): DesignerElement => ({
  id: 'layer-1',
  type: 'shape',
  shape: 'rect',
  x: 0,
  y: 0,
  width: 200,
  height: 200,
  rotation: 0,
  opacity: 1,
  locked: false,
  hidden: false,
  fill: '#112233',
  styles: [{ type: 'gradient-overlay', gradient }],
});

const setup = (frozen: boolean) => {
  const store = createDesignerStore(1080, 1080);
  store.getState().addElement(layer());
  const element = (store.getState().doc.outputs[0] as DesignerOutput).children[0];
  if (frozen) store.getState().setOutputFrozen(0, true);
  const historyIndex = store.getState().historyIndex;
  const doc = store.getState().doc;

  const output = () => store.getState().doc.outputs[0] as DesignerOutput;
  const style = () => output().children[0].styles![0];
  const ramp = () => style().gradient!;

  render(<EffectsList element={element} ids={[element.id]} store={store} />);

  // jsdom has no layout: give the strip a width so drags map to real offsets.
  const strip = screen.getByTestId('gradient-editor').firstElementChild as HTMLElement;
  strip.getBoundingClientRect = () =>
    ({ left: 0, top: 0, width: 200, height: 40, right: 200, bottom: 40, x: 0, y: 0 }) as DOMRect;

  const dragStop = (clientX: number) => {
    const stop = screen.getByRole('button', { name: 'Gradient stop 1' });
    fireEvent.pointerDown(stop, { pointerId: 1, clientX: 10 });
    // jsdom has no PointerEvent, so testing-library drops init fields (clientX);
    // dispatch a MouseEvent under the pointer-move type to carry the coordinate.
    fireEvent(
      stop,
      new MouseEvent('pointermove', {
        bubbles: true,
        cancelable: true,
        clientX,
      })
    );
    fireEvent.pointerUp(stop, { pointerId: 1 });
  };

  return { store, historyIndex, doc, ramp, dragStop };
};

describe('EffectsList gradient history on a frozen format', () => {
  it('does not write or push history when adding a stop is rejected', () => {
    const { store, historyIndex, doc, ramp } = setup(true);

    fireEvent.click(screen.getByRole('button', { name: 'Add stop' }));

    expect(store.getState().doc).toBe(doc);
    expect(ramp().stops).toHaveLength(2);
    expect(store.getState().historyIndex).toBe(historyIndex);
  });

  it('does not write or push history when a stop drag is rejected', () => {
    const { store, historyIndex, doc, ramp, dragStop } = setup(true);

    dragStop(120);

    expect(store.getState().doc).toBe(doc);
    expect(ramp().stops.map((s) => s.offset)).toEqual([0, 1]);
    expect(store.getState().historyIndex).toBe(historyIndex);
  });

  it('does not push history when the angle slider is rejected', () => {
    const { store, historyIndex, doc, ramp } = setup(true);

    const angle = screen.getByRole('slider', { name: 'Angle' });
    fireEvent.change(angle, { target: { value: '45' } });
    fireEvent.pointerUp(angle);

    expect(store.getState().doc).toBe(doc);
    expect(ramp().angle).toBe(0);
    expect(store.getState().historyIndex).toBe(historyIndex);
  });
});

describe('EffectsList gradient history on an editable format', () => {
  it('commits adding a stop once, and one Undo reverts it', () => {
    const { store, historyIndex, ramp } = setup(false);

    fireEvent.click(screen.getByRole('button', { name: 'Add stop' }));
    expect(ramp().stops).toHaveLength(3);
    expect(store.getState().historyIndex).toBe(historyIndex + 1);

    store.getState().undo();
    expect(ramp().stops).toHaveLength(2);
    expect(store.getState().historyIndex).toBe(historyIndex);
  });

  it('commits a stop drag once, and one Undo reverts it', () => {
    const { store, historyIndex, ramp, dragStop } = setup(false);

    dragStop(100);
    expect(ramp().stops[0].offset).toBe(0.5);
    expect(store.getState().historyIndex).toBe(historyIndex + 1);

    store.getState().undo();
    expect(ramp().stops[0].offset).toBe(0);
    expect(store.getState().historyIndex).toBe(historyIndex);
  });
});
