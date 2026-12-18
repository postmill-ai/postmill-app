import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import { TextEditingOverlay } from './text-editing';
import type { DesignerElement } from './designer.store';

const base = {
  id: 't1',
  type: 'text',
  x: 0,
  y: 0,
  width: 24,
  height: 400,
  rotation: 0,
  opacity: 1,
  locked: false,
  hidden: false,
  text: 'SALE NOW',
  fontFamily: 'Arial',
  fontSize: 20,
  fontWeight: 400,
  fill: '#000000',
} as unknown as DesignerElement;

const renderOverlay = (element: DesignerElement) => {
  const onUpdate = vi.fn();
  const onComplete = vi.fn();
  const view = render(
    React.createElement(TextEditingOverlay, {
      element,
      stageRect: { x: 0, y: 0, scale: 1 },
      onUpdate,
      onComplete,
    })
  );
  const editor = view.container.querySelector<HTMLElement>('[data-text-editor-id="t1"]')!;
  return { editor, onUpdate, onComplete };
};

describe('TextEditingOverlay vertical orientation', () => {
  it('edits the source text in a vertical-writing editor that mirrors the canvas', () => {
    const { editor } = renderOverlay({ ...base, textOrientation: 'vertical' });
    expect(editor.style.writingMode).toBe('vertical-rl');
    expect(editor.style.textOrientation).toBe('upright');
    // The editable document stays the horizontal source string — never the
    // projected grapheme-per-line rendering the canvas draws.
    expect(editor.textContent).toBe('SALE NOW');
  });

  it('keeps horizontal layers in a horizontal editor', () => {
    const { editor } = renderOverlay(base);
    expect(editor.style.writingMode).toBe('');
    expect(editor.style.textOrientation).toBe('');
  });

  it('lets curved vertical text keep its own horizontal editing geometry', () => {
    const { editor } = renderOverlay({ ...base, textOrientation: 'vertical', curve: 20 });
    expect(editor.style.writingMode).toBe('');
  });

  it('commits the edited source text, unprojected', () => {
    const { editor, onUpdate, onComplete } = renderOverlay({
      ...base,
      textOrientation: 'vertical',
    });
    editor.textContent = 'WINTER';
    fireEvent.blur(editor);
    expect(onUpdate).toHaveBeenCalledWith('t1', { text: 'WINTER', richText: undefined });
    expect(onComplete).toHaveBeenCalled();
  });
});
