import type { DesignerOutput } from '../designer.store';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import {
  TextEffectPresets,
  clearTextEffectsPatch,
  isTextEffectActive,
  textEffectPatch,
  textEffectResetPatch,
} from './text-effect-presets';
import { createDesignerStore, type DesignerElement } from '../designer.store';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, vars?: Record<string, unknown>) =>
    vars
      ? fallback.replace(/\{\{(\w+)\}\}/g, (_match, name) => String(vars[name]))
      : fallback,
}));

vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ orgId: 'org-1' }),
}));

vi.mock('./use-brand-colors', () => ({ useBrandColors: (): never[] => [] }));

const element = {
  id: 'text-1',
  type: 'text',
  x: 0,
  y: 0,
  width: 400,
  height: 100,
  rotation: 0,
  opacity: 1,
  locked: false,
  hidden: false,
  text: 'Effect',
  styles: [{ type: 'drop-shadow' as const }],
} as DesignerElement;

describe('text effect presets', () => {
  it('drives the existing curved and path text fields', () => {
    expect(textEffectPatch('arc', element)).toEqual({ curve: 45, textPath: undefined });
    expect(textEffectPatch('wave', element).textPath).toContain('Q 100');
    expect(textEffectPatch('circle', element).textPath).toContain('A 40,40');
  });

  it('drives gradient, outline, and shadow without a renderer fork', () => {
    expect(textEffectPatch('gradient', element).fillGradient?.stops).toHaveLength(2);
    expect(textEffectPatch('outline', element).textStroke).toEqual({ color: '#000000', width: 2 });
    expect(textEffectPatch('shadow', element).textShadow?.blur).toBe(8);
  });

  it('adds one bounded 3D extrusion style without removing existing effects', () => {
    const patch = textEffectPatch('extrusion', element);
    expect(patch.styles).toHaveLength(2);
    expect(patch.styles?.[0].type).toBe('drop-shadow');
    expect(patch.styles?.[1]).toMatchObject({ type: 'extrusion', depth: 24 });
    expect(textEffectPatch('extrusion', { ...element, styles: patch.styles }).styles).toHaveLength(2);
  });

  it('sizes effects per selected element and commits one history entry', () => {
    const store = createDesignerStore();
    const second = { ...element, id: 'text-2', width: 800, height: 200 };
    store.getState().addElement(element);
    store.getState().addElement(second);
    const history = store.getState().history.length;
    render(<TextEffectPresets store={store} textElements={[element, second]} />);

    fireEvent.click(screen.getByRole('button', { name: 'Wave text' }));

    const children = (store.getState().doc.outputs[0] as DesignerOutput).children;
    expect(children[0].textPath).toContain('Q 100');
    expect(children[1].textPath).toContain('Q 200');
    expect(store.getState().history.length).toBe(history + 1);
  });

  it('previews and restores without history or dirty state, then commits once', () => {
    const store = createDesignerStore();
    store.getState().addElement(element);
    store.getState().markSaved();
    const before = store.getState().doc;
    const history = store.getState().history.length;
    render(<TextEffectPresets store={store} textElements={[element]} />);

    fireEvent.mouseEnter(screen.getByRole('button', { name: 'Text shadow' }));
    expect(store.getState().doc).toBe(before);
    expect(store.getState().previewPatches?.[element.id].textShadow?.blur).toBe(8);
    expect(store.getState().history.length).toBe(history);
    expect(store.getState().isDirty).toBe(false);
    fireEvent.mouseLeave(screen.getByRole('button', { name: 'Text shadow' }));
    expect(store.getState().doc).toBe(before);
    expect(store.getState().previewPatches).toBeNull();

    fireEvent.mouseEnter(screen.getByRole('button', { name: 'Text shadow' }));
    fireEvent.click(screen.getByRole('button', { name: 'Text shadow' }));
    expect(store.getState().history.length).toBe(history + 1);
    expect((store.getState().doc.outputs[0] as DesignerOutput).children[0].textShadow?.blur).toBe(8);
    expect(store.getState().previewPatches).toBeNull();
    store.getState().undo();
    expect((store.getState().doc.outputs[0] as DesignerOutput).children[0].textShadow).toBeUndefined();
  });

  it('clears only the projection when the previewing inspector unmounts', () => {
    const store = createDesignerStore();
    store.getState().addElement(element);
    const base = store.getState().doc;
    const rendered = render(<TextEffectPresets store={store} textElements={[element]} />);
    fireEvent.mouseEnter(screen.getByRole('button', { name: 'Arc text' }));
    expect(store.getState().previewPatches?.[element.id].curve).toBe(45);

    rendered.unmount();
    expect(store.getState().doc).toBe(base);
    expect(store.getState().previewPatches).toBeNull();
    expect(store.getState().isPreviewing).toBe(false);
  });

  it('restores the preview baseline before a real store edit', () => {
    const store = createDesignerStore();
    store.getState().addElement({ ...element, fontSize: 32 });
    const id = (store.getState().doc.outputs[0] as DesignerOutput).children[0].id;
    store.getState().previewElements({ [id]: { fontSize: 72 } });

    store.getState().updateElement(id, { fill: '#abcdef' });

    expect((store.getState().doc.outputs[0] as DesignerOutput).children[0]).toMatchObject({
      fontSize: 32,
      fill: '#abcdef',
    });
  });

  it('resets only the requested effect and never rasterizes the text', () => {
    const store = createDesignerStore();
    store.getState().addElement(element);
    render(<TextEffectPresets store={store} textElements={[element]} />);

    for (const name of ['Arc text', 'Wave text', 'Circle text', 'Text shadow']) {
      fireEvent.click(screen.getByRole('button', { name }));
    }
    expect((store.getState().doc.outputs[0] as DesignerOutput).children).toHaveLength(1);
    expect((store.getState().doc.outputs[0] as DesignerOutput).children[0].type).toBe('text');
    store.getState().undo();
    expect((store.getState().doc.outputs[0] as DesignerOutput).children[0].textShadow).toBeUndefined();

    fireEvent.click(screen.getByRole('button', { name: 'Circle text' }));
    const current = (store.getState().doc.outputs[0] as DesignerOutput).children[0];
    expect(current.textPath).toBeUndefined();
    expect(current.curve).toBe(0);
    expect(current.styles).toEqual(element.styles);
    expect(textEffectResetPatch('shadow', current).textPath).toBeUndefined();
  });

  it('detects existing effect values and toggles compatible effects independently', () => {
    const store = createDesignerStore();
    store.getState().addElement({
      ...element,
      fill: '#123456',
      richText: [{ text: 'Effect', fill: '#abcdef' }],
    });
    render(<TextEffectPresets store={store} textElements={[element]} />);

    const wave = screen.getByRole('button', { name: 'Wave text' });
    const shadow = screen.getByRole('button', { name: 'Text shadow' });
    const outline = screen.getByRole('button', { name: 'Text outline' });
    expect(wave.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(wave);
    fireEvent.click(shadow);
    fireEvent.click(outline);

    let current = (store.getState().doc.outputs[0] as DesignerOutput).children[0];
    expect(wave.getAttribute('aria-pressed')).toBe('true');
    expect(shadow.getAttribute('aria-pressed')).toBe('true');
    expect(outline.getAttribute('aria-pressed')).toBe('true');
    expect(current.textShadow?.blur).toBe(8);
    expect(current.textStroke?.width).toBe(2);
    expect(current.styles).toEqual(element.styles);

    fireEvent.click(wave);
    current = (store.getState().doc.outputs[0] as DesignerOutput).children[0];
    expect(current.textPath).toBeUndefined();
    expect(current.curve).toBe(0);
    expect(current.textShadow).toBeDefined();
    expect(current.textStroke).toBeDefined();
    expect(current.fill).toBe('#123456');
    expect(current.richText).toEqual([{ text: 'Effect', fill: '#abcdef' }]);
    expect(isTextEffectActive('arc', { ...current, curve: 20 })).toBe(true);
    expect(isTextEffectActive('custom', { ...current, textPath: 'M 0,0 L 1,1' })).toBe(true);
  });

  it('applies a mixed path state to every selected element before toggling it off', () => {
    const store = createDesignerStore();
    const second = { ...element, id: 'text-2', width: 800, height: 200 };
    store.getState().addElement({ ...element, ...textEffectPatch('wave', element) });
    store.getState().addElement(second);
    const selected = (store.getState().doc.outputs[0] as DesignerOutput).children;
    render(<TextEffectPresets store={store} textElements={selected} />);

    const wave = screen.getByRole('button', { name: 'Wave text' });
    expect(wave.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(wave);
    expect((store.getState().doc.outputs[0] as DesignerOutput).children.every((child) => isTextEffectActive('wave', child))).toBe(true);
    fireEvent.click(wave);
    expect((store.getState().doc.outputs[0] as DesignerOutput).children.every((child) => child.textPath === undefined)).toBe(true);
  });

  it('previews and clears every effect in one undoable commit without changing text formatting', () => {
    const store = createDesignerStore();
    const styled = {
      ...element,
      curve: 30,
      fill: '#123456',
      richText: [{ text: 'Effect', fontWeight: 700 }],
      fillGradient: textEffectPatch('gradient', element).fillGradient,
      textStroke: { color: '#111111', width: 3 },
      textShadow: { color: '#00000080', blur: 5, offsetX: 1, offsetY: 2 },
      styles: [
        { type: 'drop-shadow' as const },
        { type: 'extrusion' as const, depth: 24 },
      ],
    };
    store.getState().addElement(styled);
    const history = store.getState().history.length;
    render(<TextEffectPresets store={store} textElements={[styled]} />);

    const clear = screen.getByRole('button', { name: 'Clear effects' });
    const before = store.getState().doc;
    fireEvent.mouseEnter(clear);
    expect(store.getState().doc).toBe(before);
    expect(store.getState().previewPatches?.[element.id].styles).toBeUndefined();
    fireEvent.mouseLeave(clear);
    expect(store.getState().previewPatches).toBeNull();

    fireEvent.click(clear);
    const current = (store.getState().doc.outputs[0] as DesignerOutput).children[0];
    expect(current).toMatchObject({ curve: 0, fill: '#123456', richText: [{ text: 'Effect', fontWeight: 700 }] });
    expect(current.textPath).toBeUndefined();
    expect(current.fillGradient).toBeUndefined();
    expect(current.textStroke).toBeUndefined();
    expect(current.textShadow).toBeUndefined();
    expect(current.styles).toBeUndefined();
    expect(store.getState().history.length).toBe(history + 1);
    expect(clear).toHaveProperty('disabled', true);

    store.getState().undo();
    const restored = (store.getState().doc.outputs[0] as DesignerOutput).children[0];
    expect(restored.curve).toBe(30);
    expect(restored.fillGradient).toBeDefined();
    expect(restored.textStroke).toBeDefined();
    expect(restored.textShadow).toBeDefined();
    expect(restored.styles).toHaveLength(2);
    expect(clearTextEffectsPatch().richText).toBeUndefined();
  });

  it('keeps custom path editing and active-effect removal on the Effects surface', () => {
    const store = createDesignerStore();
    store.getState().addElement(element);
    render(<TextEffectPresets store={store} textElements={[element]} />);

    const custom = screen.getByRole('button', { name: 'Custom path' });
    fireEvent.click(custom);
    const input = screen.getByRole('textbox', { name: 'Custom' });
    fireEvent.change(input, { target: { value: 'M 0,0 L 20,20' } });
    expect((store.getState().doc.outputs[0] as DesignerOutput).children[0].textPath).toBe('M 0,0 L 20,20');
    expect(custom.getAttribute('aria-pressed')).toBe('true');

    fireEvent.mouseEnter(custom);
    expect(store.getState().previewPatches?.[element.id].textPath).toBeUndefined();
    fireEvent.mouseLeave(custom);
    fireEvent.click(custom);
    expect((store.getState().doc.outputs[0] as DesignerOutput).children[0].textPath).toBeUndefined();
  });

  it('labels effect commits, including slider releases, as edit_text_effects', () => {
    const store = createDesignerStore();
    store.getState().addElement(element);
    render(<TextEffectPresets store={store} textElements={[element]} />);

    fireEvent.click(screen.getByRole('button', { name: 'Wave text' }));
    expect(store.getState().historyLabels.at(-1)).toBe('edit_text_effects');

    fireEvent.click(screen.getByRole('button', { name: 'Text shadow' }));
    expect(store.getState().historyLabels.at(-1)).toBe('edit_text_effects');
    const blur = screen.getByRole('slider', { name: 'Blur' });
    fireEvent.change(blur, { target: { value: '12' } });
    fireEvent.blur(blur);
    expect(store.getState().historyLabels.at(-1)).toBe('edit_text_effects');
  });

  it('keeps shadow and outline detail controls on their existing document fields', () => {
    const store = createDesignerStore();
    store.getState().addElement(element);
    render(<TextEffectPresets store={store} textElements={[element]} />);

    fireEvent.click(screen.getByRole('button', { name: 'Text shadow' }));
    fireEvent.change(screen.getByRole('slider', { name: 'Blur' }), { target: { value: '12' } });
    fireEvent.blur(screen.getByRole('slider', { name: 'Blur' }));
    expect((store.getState().doc.outputs[0] as DesignerOutput).children[0].textShadow?.blur).toBe(12);

    fireEvent.click(screen.getByRole('switch', { name: 'Outline' }));
    expect((store.getState().doc.outputs[0] as DesignerOutput).children[0].textStroke).toEqual({ color: '#000000', width: 2 });
    fireEvent.click(screen.getByRole('switch', { name: 'Outline' }));
    expect((store.getState().doc.outputs[0] as DesignerOutput).children[0].textStroke).toBeUndefined();
  });
});
