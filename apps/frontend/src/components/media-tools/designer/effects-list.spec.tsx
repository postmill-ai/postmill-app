import type { DesignerOutput } from './designer.store';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import React from 'react';
import { EffectsList } from './panels/effects-list';
import { createDesignerStore, type DesignerElement } from './designer.store';
import { LAYER_STYLE_DESCRIPTORS } from '@postmill-ai/nestjs-libraries/media/designer-doc/layer-style-descriptors';

/**
 * Layer styles were add-only: the Layer Style menu applied `defaultStyle` and
 * nothing could ever read or change a parameter again. These pin the editor
 * that was missing, and the schema bounds it has to stay inside.
 */

// jsdom has no PointerEvent constructor; React's pointer handlers only need
// the MouseEvent fields (clientX) that the stop-drag maths reads.
if (typeof window !== 'undefined' && typeof window.PointerEvent === 'undefined') {
  (window as unknown as { PointerEvent: typeof MouseEvent }).PointerEvent = window.MouseEvent;
}

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (_k: string, d: string, vars?: Record<string, unknown>) =>
      vars ? d.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(vars[k])) : d,
}));

vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ orgId: 'org-1' }),
}));

vi.mock('./panels/use-brand-colors', () => ({ useBrandColors: (): never[] => [] }));

afterEach(cleanup);

// The colour swatch records recents through the unqualified global, which the
// Vitest jsdom environment does not provide reliably (KAN-291, PR #738).
beforeEach(() => {
  vi.stubGlobal('localStorage', {
    getItem: (): null => null,
    setItem: () => {},
    removeItem: () => {},
    clear: () => {},
    key: (): null => null,
    length: 0,
  } as unknown as Storage);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** jsdom lays every element out at 0x0, so the strip needs a real width. */
const stubStripWidth = () =>
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: 100,
    bottom: 40,
    width: 100,
    height: 40,
    toJSON: () => ({}),
  } as DOMRect);

const withStyles = (styles: DesignerElement['styles']) => {
  const store = createDesignerStore();
  store.getState().addElement({
    id: '',
    type: 'shape',
    shape: 'rect',
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    rotation: 0,
    opacity: 1,
    locked: false,
    hidden: false,
    styles,
  } as DesignerElement);
  const el = (store.getState().doc.outputs[0] as DesignerOutput).children[0] as DesignerElement;
  return { store, el };
};

const current = (store: ReturnType<typeof createDesignerStore>) =>
  (store.getState().doc.outputs[0] as DesignerOutput).children[0] as DesignerElement;

const stopEl = (index: number) =>
  document.querySelector(`[data-stop-index="${index}"]`)!;

const gradientStops = (store: ReturnType<typeof createDesignerStore>) =>
  current(store).styles?.[0].gradient?.stops;

const withGradient = (stops: { offset: number; color: string }[]) =>
  withStyles([
    {
      type: 'gradient-overlay',
      enabled: true,
      gradient: { type: 'linear', angle: 0, stops },
    },
  ] as DesignerElement['styles']);

describe('EffectsList', () => {
  it('says so plainly when a layer has no effects', () => {
    const { store, el } = withStyles(undefined);
    render(<EffectsList element={el} ids={[el.id]} store={store} />);
    expect(screen.getByText('No effects on this layer.')).toBeTruthy();
  });

  it('adds an effect at its defaults', () => {
    const { store, el } = withStyles(undefined);
    render(<EffectsList element={el} ids={[el.id]} store={store} />);

    fireEvent.change(screen.getByLabelText('Add effect'), { target: { value: 'outer-glow' } });

    const styles = current(store).styles || [];
    expect(styles).toHaveLength(1);
    expect(styles[0].type).toBe('outer-glow');
    // Visible, not a no-op.
    expect(styles[0].enabled).toBe(true);
    expect(styles[0].size).toBeGreaterThan(0);
  });

  it('writes a parameter change back onto the style', () => {
    const { store, el } = withStyles([
      { type: 'outer-glow', enabled: true, color: '#ffd966', size: 12, spread: 10, opacity: 0.75 },
    ]);
    render(<EffectsList element={el} ids={[el.id]} store={store} />);

    fireEvent.change(screen.getByLabelText('Size'), { target: { value: '40' } });

    expect(current(store).styles?.[0].size).toBe(40);
    // Sibling values are carried, not dropped.
    expect(current(store).styles?.[0].spread).toBe(10);
  });

  it('toggles an effect without discarding its settings', () => {
    const { store, el } = withStyles([
      { type: 'drop-shadow', enabled: true, color: '#000000', size: 8, distance: 6 },
    ]);
    render(<EffectsList element={el} ids={[el.id]} store={store} />);

    fireEvent.click(screen.getByLabelText('Hide effect'));

    expect(current(store).styles?.[0].enabled).toBe(false);
    expect(current(store).styles?.[0].size).toBe(8);
  });

  it('removes an effect', () => {
    const { store, el } = withStyles([
      { type: 'drop-shadow', enabled: true },
      { type: 'stroke', enabled: true },
    ]);
    render(<EffectsList element={el} ids={[el.id]} store={store} />);

    fireEvent.click(screen.getByLabelText('Remove Drop Shadow'));

    const types = (current(store).styles || []).map((s) => s.type);
    expect(types).toEqual(['stroke']);
  });

  it('retunes rather than stacking a second copy of the same effect', () => {
    const { store, el } = withStyles([{ type: 'stroke', enabled: true, size: 20 }]);
    render(<EffectsList element={el} ids={[el.id]} store={store} />);

    fireEvent.change(screen.getByLabelText('Add effect'), { target: { value: 'stroke' } });

    expect(current(store).styles).toHaveLength(1);
  });

  it('offers stroke placement, which only stroke has', () => {
    const { store, el } = withStyles([{ type: 'stroke', enabled: true, position: 'outside' }]);
    render(<EffectsList element={el} ids={[el.id]} store={store} />);

    fireEvent.click(screen.getByText('Inside'));

    expect(current(store).styles?.[0].position).toBe('inside');
  });

  it('hides the parameters of a switched-off effect', () => {
    const { store, el } = withStyles([{ type: 'outer-glow', enabled: false, size: 12 }]);
    render(<EffectsList element={el} ids={[el.id]} store={store} />);
    expect(screen.queryByLabelText('Size')).toBeNull();
  });
});

describe('EffectsList gradient history', () => {
  it('records one entry when a stop is double-clicked away, and Undo restores it', () => {
    const { store, el } = withGradient([
      { offset: 0, color: '#112233' },
      { offset: 0.5, color: '#445566' },
      { offset: 1, color: '#FFFFFF' },
    ]);
    render(<EffectsList element={el} ids={[el.id]} store={store} />);

    const before = store.getState().history.length;
    // Two plain clicks must not add history; the removal is the only edit.
    fireEvent.click(stopEl(1));
    fireEvent.click(stopEl(1));
    fireEvent.dblClick(stopEl(1));

    expect(gradientStops(store)).toHaveLength(2);
    expect(store.getState().history.length).toBe(before + 1);

    store.getState().undo();
    expect(gradientStops(store)).toHaveLength(3);
  });

  it('records one entry when a stop is added, and Undo removes it', () => {
    const { store, el } = withGradient([
      { offset: 0, color: '#112233' },
      { offset: 1, color: '#FFFFFF' },
    ]);
    render(<EffectsList element={el} ids={[el.id]} store={store} />);

    const before = store.getState().history.length;
    fireEvent.click(screen.getByText('Add stop'));

    expect(gradientStops(store)).toHaveLength(3);
    expect(store.getState().history.length).toBe(before + 1);

    store.getState().undo();
    expect(gradientStops(store)).toHaveLength(2);
  });

  it('records one entry when the gradient type changes, and Undo restores it', () => {
    const { store, el } = withGradient([
      { offset: 0, color: '#112233' },
      { offset: 1, color: '#FFFFFF' },
    ]);
    render(<EffectsList element={el} ids={[el.id]} store={store} />);

    const before = store.getState().history.length;
    fireEvent.click(screen.getByText('Radial'));

    expect(current(store).styles?.[0].gradient?.type).toBe('radial');
    expect(store.getState().history.length).toBe(before + 1);

    store.getState().undo();
    expect(current(store).styles?.[0].gradient?.type).toBe('linear');
  });

  it('records one entry when a gradient stop colour changes, and Undo restores it', () => {
    const { store, el } = withGradient([
      { offset: 0, color: '#112233' },
      { offset: 1, color: '#FFFFFF' },
    ]);
    render(<EffectsList element={el} ids={[el.id]} store={store} />);

    const before = store.getState().history.length;
    fireEvent.click(screen.getByText('#112233'));
    const hex = screen.getByLabelText('Hex color');
    fireEvent.change(hex, { target: { value: '#00FF00' } });
    fireEvent.blur(hex);

    expect(gradientStops(store)?.[0].color).toBe('#00FF00');
    expect(store.getState().history.length).toBe(before + 1);

    store.getState().undo();
    expect(gradientStops(store)?.[0].color).toBe('#112233');
  });

  it('leaves history alone when the already-active gradient type is clicked again', () => {
    const { store, el } = withGradient([
      { offset: 0, color: '#112233' },
      { offset: 1, color: '#FFFFFF' },
    ]);
    render(<EffectsList element={el} ids={[el.id]} store={store} />);

    const before = store.getState().history.length;
    fireEvent.click(screen.getByText('Linear'));

    expect(current(store).styles?.[0].gradient?.type).toBe('linear');
    expect(store.getState().history.length).toBe(before);

    // One Undo still reverts the last real change rather than a phantom entry.
    fireEvent.click(screen.getByText('Add stop'));
    expect(store.getState().history.length).toBe(before + 1);
    store.getState().undo();
    expect(gradientStops(store)).toHaveLength(2);
  });

  it('leaves history alone when a dragged stop returns to its original offset', () => {
    const { store, el } = withGradient([
      { offset: 0, color: '#112233' },
      { offset: 0.5, color: '#445566' },
      { offset: 1, color: '#FFFFFF' },
    ]);
    render(<EffectsList element={el} ids={[el.id]} store={store} />);
    // The strip spans 0..100px, so a clientX of 50 is the middle stop's 0.5.
    stubStripWidth();

    const before = store.getState().history.length;
    fireEvent.pointerDown(stopEl(1), { pointerId: 1, clientX: 50 });
    fireEvent.pointerMove(stopEl(1), { pointerId: 1, clientX: 10 });
    fireEvent.pointerMove(stopEl(1), { pointerId: 1, clientX: 50 });
    fireEvent.pointerUp(stopEl(1), { pointerId: 1 });

    expect(gradientStops(store)?.[1].offset).toBe(0.5);
    expect(store.getState().history.length).toBe(before);

    // The phantom entry would have been the top of the stack; a real edit
    // afterwards must still be the one Undo reverts.
    fireEvent.pointerDown(stopEl(1), { pointerId: 1, clientX: 50 });
    fireEvent.pointerMove(stopEl(1), { pointerId: 1, clientX: 80 });
    fireEvent.pointerUp(stopEl(1), { pointerId: 1 });
    expect(store.getState().history.length).toBe(before + 1);
    store.getState().undo();
    expect(gradientStops(store)?.[1].offset).toBe(0.5);
  });

  it('records one entry for a drag, not one per pointer move', () => {
    const { store, el } = withGradient([
      { offset: 0, color: '#112233' },
      { offset: 0.5, color: '#445566' },
      { offset: 1, color: '#FFFFFF' },
    ]);
    render(<EffectsList element={el} ids={[el.id]} store={store} />);

    const before = store.getState().history.length;
    fireEvent.pointerDown(stopEl(1), { pointerId: 1, clientX: 10 });
    fireEvent.pointerMove(stopEl(1), { pointerId: 1, clientX: 20 });
    fireEvent.pointerMove(stopEl(1), { pointerId: 1, clientX: 30 });
    fireEvent.pointerUp(stopEl(1), { pointerId: 1 });

    expect(store.getState().history.length).toBe(before + 1);
    store.getState().undo();
    expect(gradientStops(store)?.[1].offset).toBe(0.5);
  });
});

describe('LAYER_STYLE_DESCRIPTORS', () => {
  it('covers every style type exactly once', () => {
    const types = LAYER_STYLE_DESCRIPTORS.map((d) => d.type);
    expect(new Set(types).size).toBe(types.length);
    expect(types).toHaveLength(12);
  });

  it('keeps every slider inside what the schema accepts', () => {
    // The schema is stricter than it looks: opacity is 0-1, spread is a
    // percentage, distance and size are capped by MAX_DIMENSION.
    for (const d of LAYER_STYLE_DESCRIPTORS) {
      for (const p of d.params) {
        expect(p.min).toBeGreaterThanOrEqual(0);
        if (p.key === 'opacity') expect(p.max).toBe(1);
        if (p.key === 'spread') expect(p.max).toBe(100);
        if (p.key === 'depth') expect(p.max).toBeLessThanOrEqual(1000);
        expect(p.step).toBeGreaterThan(0);
      }
    }
  });
});
