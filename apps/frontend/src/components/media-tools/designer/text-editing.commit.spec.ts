import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import { buildTextEditCommit, runsToHtml, TextEditingOverlay } from './text-editing';
import { onTextEditDiscarded } from './text-edit-session';
import { createDesignerStore, type DesignerElement, type TextRun } from './designer.store';
import { adjustSelectedTextFontSize } from './text-shortcuts';
import { buildTextElementPatch } from './panels/text-format-panel';
import { serializedContentText } from './text-serialization';

const el = {
  id: 't1',
  type: 'text',
  x: 0,
  y: 0,
  width: 200,
  height: 50,
  fill: '#000000',
  fontFamily: 'Arial',
  fontSize: 16,
  fontWeight: 400,
  text: 'Big sale today',
  richText: [
    { text: 'Big sale', fontWeight: 700 },
    { text: ' today' },
  ],
} as unknown as DesignerElement;

describe('buildTextEditCommit', () => {
  it('clears richText when the edit collapses to a single base-styled run', () => {
    // The user deleted the bold "Big sale" — only plain " today" remains.
    const commit = buildTextEditCommit([{ text: ' today' } as TextRun], el);
    expect(commit.text).toBe(' today');
    expect(commit.richText).toBeUndefined();
  });

  it('clears richText for a single plain run even when none was set before', () => {
    const commit = buildTextEditCommit(
      [{ text: 'Big sale today' } as TextRun],
      { ...el, richText: undefined } as DesignerElement
    );
    expect(commit.richText).toBeUndefined();
  });

  it('keeps richText when multiple runs remain', () => {
    const runs = [
      { text: 'Big', fontWeight: 700 },
      { text: ' sale today' },
    ] as TextRun[];
    const commit = buildTextEditCommit(runs, el);
    expect(commit.text).toBe('Big sale today');
    expect(commit.richText).toEqual(runs);
  });

  it('keeps richText for a single styled run', () => {
    const runs = [{ text: 'Sale', fill: '#ff0000' }] as TextRun[];
    const commit = buildTextEditCommit(runs, el);
    expect(commit.richText).toEqual(runs);
  });

  it('preserves shrink-to-fit geometry after an ordinary flat text edit', () => {
    const flat = {
      ...el,
      text: '',
      richText: undefined,
      width: 100,
      height: 20,
      fontSize: 48,
    } as DesignerElement;
    expect(buildTextEditCommit([{ text: 'a much longer line of copy' } as TextRun], flat)).toEqual({
      text: 'a much longer line of copy',
      richText: undefined,
    });
  });
});

describe('TextEditingOverlay Inspector edits', () => {
  it('does not serialize stale flat DOM over a new Inspector rich-run edit', () => {
    const flat = { ...el, richText: undefined } as DesignerElement;
    const onUpdate = vi.fn();
    const view = render(
      React.createElement(TextEditingOverlay, {
        element: flat,
        stageRect: { x: 0, y: 0, scale: 1 },
        onUpdate,
        onComplete: vi.fn(),
      })
    );
    const editor = view.container.querySelector<HTMLElement>('[data-text-editor-id="t1"]')!;
    const styled = {
      ...flat,
      richText: [{ text: 'Big sale' }, { text: ' today', fontWeight: 700 }],
    } as DesignerElement;
    view.rerender(
      React.createElement(TextEditingOverlay, {
        element: styled,
        stageRect: { x: 0, y: 0, scale: 1 },
        onUpdate,
        onComplete: vi.fn(),
      })
    );

    fireEvent.blur(editor);
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it('does not rewrite Inspector hex colors on plain blur', () => {
    const flat = { ...el, richText: undefined } as DesignerElement;
    const onUpdate = vi.fn();
    const view = render(
      React.createElement(TextEditingOverlay, {
        element: flat,
        stageRect: { x: 0, y: 0, scale: 1 },
        onUpdate,
        onComplete: vi.fn(),
      })
    );
    const editor = view.container.querySelector<HTMLElement>('[data-text-editor-id="t1"]')!;
    const styled = {
      ...flat,
      richText: [{ text: 'Big sale', fill: '#ff0000' }, { text: ' today' }],
    } as DesignerElement;
    view.rerender(
      React.createElement(TextEditingOverlay, {
        element: styled,
        stageRect: { x: 0, y: 0, scale: 1 },
        onUpdate,
        onComplete: vi.fn(),
      })
    );

    fireEvent.blur(editor);
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it('preserves inline formatting applied after an Inspector rich-run edit', () => {
    const flat = { ...el, richText: undefined } as DesignerElement;
    const onUpdate = vi.fn();
    const view = render(
      React.createElement(TextEditingOverlay, {
        element: flat,
        stageRect: { x: 0, y: 0, scale: 1 },
        onUpdate,
        onComplete: vi.fn(),
      })
    );
    const editor = view.container.querySelector<HTMLElement>('[data-text-editor-id="t1"]')!;
    const styled = {
      ...flat,
      richText: [{ text: 'Big sale', fill: '#ff0000' }, { text: ' today' }],
    } as DesignerElement;
    view.rerender(
      React.createElement(TextEditingOverlay, {
        element: styled,
        stageRect: { x: 0, y: 0, scale: 1 },
        onUpdate,
        onComplete: vi.fn(),
      })
    );

    editor.innerHTML = '<span style="color:#ff0000">Big sale</span><b> today</b>';
    fireEvent.input(editor);
    fireEvent.blur(editor);

    expect(onUpdate).toHaveBeenCalledWith('t1', {
      text: 'Big sale today',
      richText: [
        { text: 'Big sale', fill: 'rgb(255, 0, 0)' },
        { text: ' today', fontWeight: 700 },
      ],
    });
  });

  it('keeps the Inspector rich-run edit when the user keeps typing before blur', () => {
    const flat = { ...el, richText: undefined } as DesignerElement;
    const onUpdate = vi.fn();
    const view = render(
      React.createElement(TextEditingOverlay, {
        element: flat,
        stageRect: { x: 0, y: 0, scale: 1 },
        onUpdate,
        onComplete: vi.fn(),
      })
    );
    const editor = view.container.querySelector<HTMLElement>('[data-text-editor-id="t1"]')!;
    const styled = {
      ...flat,
      richText: [{ text: 'Big sale' }, { text: ' today', fontWeight: 700 }],
    } as DesignerElement;
    view.rerender(
      React.createElement(TextEditingOverlay, {
        element: styled,
        stageRect: { x: 0, y: 0, scale: 1 },
        onUpdate,
        onComplete: vi.fn(),
      })
    );

    editor.innerHTML += '!';
    fireEvent.input(editor);
    fireEvent.blur(editor);

    expect(onUpdate).toHaveBeenCalledWith('t1', {
      text: 'Big sale today!',
      richText: [
        { text: 'Big sale' },
        { text: ' today', fontWeight: 700 },
        { text: '!' },
      ],
    });
  });

  it('rebases the Inspector style delta when typing has diverged the DOM', () => {
    const flat = {
      ...el,
      text: 'abcd',
      richText: undefined,
    } as DesignerElement;
    const onUpdate = vi.fn();
    const view = render(
      React.createElement(TextEditingOverlay, {
        element: flat,
        stageRect: { x: 0, y: 0, scale: 1 },
        onUpdate,
        onComplete: vi.fn(),
      })
    );
    const editor = view.container.querySelector<HTMLElement>('[data-text-editor-id="t1"]')!;
    // Uncommitted typing: the DOM reads 'abXcd', the store still 'abcd'.
    editor.textContent = 'abXcd';
    fireEvent.input(editor);
    const styled = {
      ...flat,
      richText: [{ text: 'ab' }, { text: 'cd', fontWeight: 700 }],
    } as DesignerElement;
    view.rerender(
      React.createElement(TextEditingOverlay, {
        element: styled,
        stageRect: { x: 0, y: 0, scale: 1 },
        onUpdate,
        onComplete: vi.fn(),
      })
    );

    // The typed character survives and only the visually selected 'cd' —
    // not the typed 'X' — picks up the weight.
    expect(editor.textContent).toBe('abXcd');
    expect(editor.innerHTML).toContain('font-weight:700');

    fireEvent.blur(editor);
    expect(onUpdate).toHaveBeenCalledWith('t1', {
      text: 'abXcd',
      richText: [
        { text: 'abX' },
        { text: 'cd', fontWeight: 700 },
      ],
    });
  });

  it('keeps a Chrome div line break when an Inspector edit styles its text', () => {
    const flat = {
      ...el,
      text: 'abcd',
      richText: undefined,
    } as DesignerElement;
    const onUpdate = vi.fn();
    const view = render(
      React.createElement(TextEditingOverlay, {
        element: flat,
        stageRect: { x: 0, y: 0, scale: 1 },
        onUpdate,
        onComplete: vi.fn(),
      })
    );
    const editor = view.container.querySelector<HTMLElement>('[data-text-editor-id="t1"]')!;
    // Pressing Enter after 'ab' wraps the rest of the line in a div.
    editor.innerHTML = 'ab<div>cd</div>';
    fireEvent.input(editor);
    const styled = {
      ...flat,
      richText: [{ text: 'ab' }, { text: 'cd', fontWeight: 700 }],
    } as DesignerElement;
    view.rerender(
      React.createElement(TextEditingOverlay, {
        element: styled,
        stageRect: { x: 0, y: 0, scale: 1 },
        onUpdate,
        onComplete: vi.fn(),
      })
    );

    // The break belongs between the lines, so the Inspector rewrite must not
    // merge them; only the visually selected 'cd' picks up the weight.
    expect(editor.innerHTML).toContain('ab<br>');
    expect(editor.innerHTML).toContain('<span style="font-weight:700">cd</span>');

    fireEvent.blur(editor);
    expect(onUpdate).toHaveBeenCalledWith('t1', {
      text: 'ab\ncd',
      richText: [{ text: 'ab\n' }, { text: 'cd', fontWeight: 700 }],
    });
  });
});

describe('TextEditingOverlay custom font families', () => {
  const renderFamily = (fontFamily: string) => {
    const rich = {
      ...el,
      richText: [{ text: 'Big sale today', fontFamily }],
    } as DesignerElement;
    const onUpdate = vi.fn();
    const view = render(
      React.createElement(TextEditingOverlay, {
        element: rich,
        stageRect: { x: 0, y: 0, scale: 1 },
        onUpdate,
        onComplete: vi.fn(),
      })
    );
    const editor = view.container.querySelector<HTMLElement>('[data-text-editor-id="t1"]')!;
    return { editor, onUpdate };
  };

  it('keeps a non-ASCII custom family across an open/close round trip', () => {
    const { editor, onUpdate } = renderFamily('思源黑体');

    expect(editor.querySelector('span')?.style.fontFamily).toBe('"思源黑体"');

    fireEvent.blur(editor);
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it('keeps a family with parentheses across an open/close round trip', () => {
    const { editor, onUpdate } = renderFamily('Brand (Display)');

    expect(editor.querySelector('span')?.style.fontFamily).toBe('"Brand (Display)"');

    fireEvent.blur(editor);
    expect(onUpdate).not.toHaveBeenCalled();
  });
});

describe('TextEditingOverlay font-size shortcuts', () => {
  it('handles a focused contenteditable once without bubbling a duplicate history commit', () => {
    const store = createDesignerStore();
    store.getState().addElement({ ...el, locked: false, hidden: false });
    const history = store.getState().history.length;
    const onAdjustFontSize = vi.fn((delta: number) => {
      adjustSelectedTextFontSize(store, delta);
    });
    const onParentKeyDown = vi.fn((event: React.KeyboardEvent) => {
      adjustSelectedTextFontSize(store, event.key === '>' ? 1 : -1);
    });
    const { container } = render(
      React.createElement(
        'div',
        { onKeyDown: onParentKeyDown },
        React.createElement(TextEditingOverlay, {
          element: el,
          stageRect: { x: 0, y: 0, scale: 1 },
          onUpdate: vi.fn(),
          onAdjustFontSize,
          onComplete: vi.fn(),
        })
      )
    );
    const editor = container.querySelector<HTMLElement>('[data-text-editor-id="t1"]')!;
    editor.focus();
    expect(document.activeElement).toBe(editor);

    fireEvent.keyDown(editor, { key: '>', ctrlKey: true, shiftKey: true });
    fireEvent.keyDown(editor, { key: '<', metaKey: true, shiftKey: true });

    expect(onAdjustFontSize.mock.calls).toEqual([[1], [-1]]);
    expect(onParentKeyDown).not.toHaveBeenCalled();
    expect(store.getState().history).toHaveLength(history + 2);
    expect(store.getState().doc.outputs[0]).toMatchObject({ children: [{ fontSize: 16 }] });
  });

  it('supports ISO decrease and does not restore stale rich-run sizes on blur', () => {
    const store = createDesignerStore();
    const rich = {
      ...el,
      locked: false,
      hidden: false,
      richText: [{ text: 'Big', fontSize: 20 }, { text: ' sale today', fontSize: 40 }],
    } as DesignerElement;
    store.getState().addElement(rich);
    const onUpdate = vi.fn();
    const onAdjustFontSize = (delta: number) => adjustSelectedTextFontSize(store, delta);
    const view = render(
      React.createElement(TextEditingOverlay, {
        element: rich,
        stageRect: { x: 0, y: 0, scale: 1 },
        onUpdate,
        onAdjustFontSize,
        onComplete: vi.fn(),
      })
    );
    const editor = view.container.querySelector<HTMLElement>('[data-text-editor-id="t1"]')!;
    fireEvent.keyDown(editor, { key: '<', code: 'IntlBackslash', ctrlKey: true, shiftKey: false });

    const adjusted = (store.getState().doc.outputs[0] as import('./designer.store').DesignerOutput).children[0];
    expect(adjusted.fontSize).toBe(15);
    expect(adjusted.richText?.map((run) => run.fontSize)).toEqual([19, 39]);
    view.rerender(
      React.createElement(TextEditingOverlay, {
        element: adjusted,
        stageRect: { x: 0, y: 0, scale: 1 },
        onUpdate,
        onAdjustFontSize,
        onComplete: vi.fn(),
      })
    );
    editor.innerHTML = '<span style="font-size:20px">Big!</span><span style="font-size:40px"> sale today</span>';
    fireEvent.blur(editor);

    expect(onUpdate).toHaveBeenCalledWith('t1', expect.objectContaining({
      richText: [
        expect.objectContaining({ fontSize: 19 }),
        expect.objectContaining({ fontSize: 39 }),
      ],
    }));
  });
});

describe('TextEditingOverlay block line breaks', () => {
  const renderFlat = (text: string) => {
    const flat = { ...el, text, richText: undefined } as DesignerElement;
    const onUpdate = vi.fn();
    const view = render(
      React.createElement(TextEditingOverlay, {
        element: flat,
        stageRect: { x: 0, y: 0, scale: 1 },
        onUpdate,
        onComplete: vi.fn(),
      })
    );
    const editor = view.container.querySelector<HTMLElement>('[data-text-editor-id="t1"]')!;
    return { editor, onUpdate };
  };

  it('puts a block newline between it and the content before it', () => {
    const { editor, onUpdate } = renderFlat('abcd');
    // Pressing Enter after 'ab' wraps the rest of the line in a div.
    editor.innerHTML = 'ab<div>cd</div>';
    fireEvent.blur(editor);

    expect(onUpdate).toHaveBeenCalledWith('t1', {
      text: 'ab\ncd',
      richText: undefined,
    });
  });

  it('separates consecutive block lines without a trailing newline', () => {
    const { editor, onUpdate } = renderFlat('abcd');
    editor.innerHTML = 'ab<div>cd</div><div>ef</div>';
    fireEvent.blur(editor);

    expect(onUpdate).toHaveBeenCalledWith('t1', {
      text: 'ab\ncd\nef',
      richText: undefined,
    });
  });

  it('treats a trailing placeholder <br> as the empty line it shows', () => {
    const { editor, onUpdate } = renderFlat('abcd');
    // Enter at the end of the line leaves an empty block with a placeholder.
    editor.innerHTML = 'ab<div><br></div>';
    fireEvent.blur(editor);

    expect(onUpdate).toHaveBeenCalledWith('t1', {
      text: 'ab\n',
      richText: undefined,
    });
  });

  it('counts one newline per line when an empty block follows text', () => {
    const { editor, onUpdate } = renderFlat('abcd');
    editor.innerHTML = 'ab<div>cd</div><div><br></div>';
    fireEvent.blur(editor);

    expect(onUpdate).toHaveBeenCalledWith('t1', {
      text: 'ab\ncd\n',
      richText: undefined,
    });
  });

  it.each([
    ['ab<br><div>cd</div>', 'ab\ncd'],
    ['<div>ab<br></div><div>cd</div>', 'ab\ncd'],
    ['ab<div>cd<br><br></div>', 'ab\ncd\n'],
    ['ab<br>', 'ab\n'],
    ['<div><br></div>', ''],
    ['<div><br></div><div><br></div>', '\n'],
  ])('commits %j as %j', (html, text) => {
    const { editor, onUpdate } = renderFlat('abcd');
    editor.innerHTML = html;
    fireEvent.blur(editor);

    expect(onUpdate).toHaveBeenCalledWith('t1', { text, richText: undefined });
  });
});

describe('TextEditingOverlay discarded sessions', () => {
  const renderOverlay = () => {
    const onUpdate = vi.fn();
    const onComplete = vi.fn();
    const view = render(
      React.createElement(TextEditingOverlay, {
        element: el,
        stageRect: { x: 0, y: 0, scale: 1 },
        onUpdate,
        onComplete,
      })
    );
    const editor = view.container.querySelector<HTMLElement>('[data-text-editor-id="t1"]')!;
    return { view, editor, onUpdate, onComplete };
  };

  it('announces a discarded session on Escape and does not commit', () => {
    const { editor, onUpdate, onComplete } = renderOverlay();
    const discarded = vi.fn();
    const unsubscribe = onTextEditDiscarded(discarded);

    fireEvent.keyDown(editor, { key: 'Escape' });

    expect(discarded).toHaveBeenCalledWith('t1');
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onUpdate).not.toHaveBeenCalled();
    unsubscribe();
  });

  it('does not announce a discarded session on a blur commit', () => {
    const { editor } = renderOverlay();
    const discarded = vi.fn();
    const unsubscribe = onTextEditDiscarded(discarded);

    fireEvent.blur(editor);

    expect(discarded).not.toHaveBeenCalled();
    unsubscribe();
  });

  it('announces a discarded session when the overlay unmounts without a blur', () => {
    const { view } = renderOverlay();
    const discarded = vi.fn();
    const unsubscribe = onTextEditDiscarded(discarded);

    view.unmount();

    expect(discarded).toHaveBeenCalledWith('t1');
    unsubscribe();
  });
});

describe('TextEditingOverlay trailing empty lines', () => {
  it('keeps the empty line when an Inspector edit rebuilds the editor HTML', () => {
    const flat = { ...el, text: 'abcd\n', richText: undefined } as DesignerElement;
    const onUpdate = vi.fn();
    const props = {
      stageRect: { x: 0, y: 0, scale: 1 },
      onUpdate,
      onComplete: vi.fn(),
    };
    const view = render(React.createElement(TextEditingOverlay, { ...props, element: flat }));
    const editor = view.container.querySelector<HTMLElement>('[data-text-editor-id="t1"]')!;
    // The committed trailing newline is an empty line, not a disappearing one.
    expect(editor.innerHTML).toBe('abcd<div><br></div>');

    const styled = {
      ...flat,
      richText: [{ text: 'abcd\n', fontWeight: 700 }],
    } as DesignerElement;
    view.rerender(React.createElement(TextEditingOverlay, { ...props, element: styled }));

    expect(editor.innerHTML).toBe('<span style="font-weight:700">abcd</span><div><br></div>');
    // The store already holds the Inspector runs, so blur has nothing to
    // write back; the point is that the visible empty line survived the sync.
    fireEvent.blur(editor);
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it('keeps a tail split across runs when the Inspector patch styles one newline', () => {
    const flat = { ...el, text: 'abcd\n\n', richText: undefined } as DesignerElement;
    // A serialized selection from the end of the line into the first blank line
    // (offsets 4-5) makes the Text panel split the tail: the styled newline is
    // its own run, so the element's text ends with a run that is not the only
    // one holding the trailing newlines.
    const patch = buildTextElementPatch(flat, { fontWeight: 700 }, { start: 4, end: 5 });
    expect(patch.richText).toEqual([
      { text: 'abcd' },
      { text: '\n', fontWeight: 700 },
      { text: '\n' },
    ]);
    const rebuilt = { ...flat, ...patch } as DesignerElement;

    // The rebuilt markup must serialize back to the whole text, not drop the
    // newline that arrives in an earlier run.
    const host = document.createElement('div');
    host.innerHTML = runsToHtml(rebuilt.richText!, rebuilt);
    expect(serializedContentText(host)).toBe('abcd\n\n');

    // The Inspector applies that patch mid-edit, so the overlay rewrites the
    // DOM from the store runs. The empty lines must survive the rewrite.
    const onUpdate = vi.fn();
    const props = {
      stageRect: { x: 0, y: 0, scale: 1 },
      onUpdate,
      onComplete: vi.fn(),
    };
    const view = render(React.createElement(TextEditingOverlay, { ...props, element: flat }));
    const editor = view.container.querySelector<HTMLElement>('[data-text-editor-id="t1"]')!;
    view.rerender(React.createElement(TextEditingOverlay, { ...props, element: rebuilt }));
    expect(serializedContentText(editor)).toBe('abcd\n\n');

    // A blur with no further typing must not shorten the element.
    fireEvent.blur(editor);
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it('does not rewrite stored split-tail runs when the editor is untouched', () => {
    const flat = { ...el, text: 'abcd\n\n', richText: undefined } as DesignerElement;
    const rebuilt = {
      ...flat,
      ...buildTextElementPatch(flat, { fontWeight: 700 }, { start: 4, end: 5 }),
    } as DesignerElement;
    const onUpdate = vi.fn();
    const view = render(
      React.createElement(TextEditingOverlay, {
        element: rebuilt,
        stageRect: { x: 0, y: 0, scale: 1 },
        onUpdate,
        onComplete: vi.fn(),
      })
    );
    const editor = view.container.querySelector<HTMLElement>('[data-text-editor-id="t1"]')!;
    expect(serializedContentText(editor)).toBe('abcd\n\n');

    // Nothing changed, so reopening and blurring writes nothing — the style on
    // the empty trailing line stays in the store runs.
    fireEvent.blur(editor);
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it.each([
    // Copy the markup escapes (`'` → `&#39;`, `"` → `&quot;`) but the browser
    // serializes back as raw characters. The untouched-editor gate must compare
    // DOM-normalized markup, or every such blur counts as an edit.
    ["Don't", 5],
    ['Say "hi"', 8],
    // The serializer also writes a non-breaking space as `&nbsp;`.
    ['a\u00a0b', 3],
  ])(
    'does not rewrite stored split-tail runs when an untouched editor holds %j',
    (copy, offset) => {
      const flat = { ...el, text: `${copy}\n\n`, richText: undefined } as DesignerElement;
      const rebuilt = {
        ...flat,
        ...buildTextElementPatch(
          flat,
          { fontWeight: 700 },
          { start: offset, end: offset + 1 }
        ),
      } as DesignerElement;
      expect(rebuilt.richText).toEqual([
        { text: copy },
        { text: '\n', fontWeight: 700 },
        { text: '\n' },
      ]);
      const onUpdate = vi.fn();
      const view = render(
        React.createElement(TextEditingOverlay, {
          element: rebuilt,
          stageRect: { x: 0, y: 0, scale: 1 },
          onUpdate,
          onComplete: vi.fn(),
        })
      );
      const editor = view.container.querySelector<HTMLElement>('[data-text-editor-id="t1"]')!;
      expect(serializedContentText(editor)).toBe(`${copy}\n\n`);

      // Reopening and blurring without typing must keep the full text and the
      // stored runs: reserializing cannot recover the style on the empty line.
      fireEvent.blur(editor);
      expect(onUpdate).not.toHaveBeenCalled();
    }
  );
});
