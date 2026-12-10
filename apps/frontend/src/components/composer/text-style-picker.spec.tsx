import React from 'react';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Editor } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import Bold from '@tiptap/extension-bold';
import Underline from '@tiptap/extension-underline';
import Link from '@tiptap/extension-link';
import { TextStylePicker } from './text-style-picker';
import {
  ItalicMark,
  MonospaceMark,
  SocialTextStyleMark,
  StrikeMark,
} from './text-style.marks';

const extensions = [
  Document,
  Paragraph,
  Text,
  Bold,
  Underline,
  ItalicMark,
  StrikeMark,
  MonospaceMark,
  SocialTextStyleMark,
  Link.configure({ openOnClick: false }),
];

const createEditor = (content = '<p>Hello</p>') =>
  new Editor({
    element: document.createElement('div'),
    extensions,
    content,
  });

describe('TextStylePicker', () => {
  let editor: Editor;

  beforeEach(() => {
    editor = createEditor();
    editor.commands.setTextSelection({ from: 1, to: 6 });
  });

  afterEach(() => {
    cleanup();
    editor.destroy();
  });

  const openMenu = () => {
    fireEvent.click(screen.getByRole('button', { name: 'Text style' }));
  };

  const apply = (label: string) => {
    fireEvent.click(screen.getByRole('menuitem', { name: label }));
  };

  it('renders every option in its own style and shows the accessibility note', () => {
    render(<TextStylePicker editor={editor} />);
    openMenu();

    expect(screen.getByText('Normal text')).toBeTruthy();
    expect(screen.getByText('Bold').className).toContain('font-bold');
    expect(screen.getByText('Italic').className).toContain('italic');
    expect(screen.getByText('Bold italic').className).toContain('font-bold');
    expect(screen.getByText('Script').getAttribute('data-text-style')).toBe(
      'script',
    );
    expect(screen.getByText('Small caps').getAttribute('data-text-style')).toBe(
      'small-caps',
    );
    expect(screen.getByText('Monospace').className).toContain('font-mono');
    expect(screen.getByText('Underline').className).toContain('underline');
    expect(screen.getByText('Strikethrough').className).toContain(
      'line-through',
    );
    expect(
      screen.getByText(
        'Works on Facebook, Instagram, LinkedIn, X and Threads. Use it for a few words: screen readers may skip styled letters.',
      ),
    ).toBeTruthy();
  });

  it.each([
    ['Bold', '<p><strong>Hello</strong></p>'],
    ['Italic', '<p><em>Hello</em></p>'],
    ['Bold italic', '<p><strong><em>Hello</em></strong></p>'],
    ['Script', '<p><span data-text-style="script">Hello</span></p>'],
    ['Small caps', '<p><span data-text-style="small-caps">Hello</span></p>'],
    ['Monospace', '<p><code>Hello</code></p>'],
    ['Underline', '<p><u>Hello</u></p>'],
    ['Strikethrough', '<p><s>Hello</s></p>'],
  ])('applies %s to the selected text', (label, expected) => {
    render(<TextStylePicker editor={editor} />);
    openMenu();
    apply(label);

    expect(editor.getHTML()).toBe(expected);
  });

  it('allows Bold and Underline together', () => {
    render(<TextStylePicker editor={editor} />);
    openMenu();
    apply('Bold');
    apply('Underline');

    expect(editor.isActive('bold')).toBe(true);
    expect(editor.isActive('underline')).toBe(true);
    expect(editor.getHTML()).toContain('<strong>');
    expect(editor.getHTML()).toContain('<u>');
  });

  it('Normal text removes every text style', () => {
    render(<TextStylePicker editor={editor} />);
    openMenu();
    apply('Bold italic');
    apply('Underline');
    apply('Strikethrough');
    apply('Normal text');

    expect(editor.getHTML()).toBe('<p>Hello</p>');
  });

  it('Normal text preserves unrelated marks such as links', () => {
    editor.destroy();
    editor = createEditor('<p><a href="https://example.com">Hello</a></p>');
    editor.commands.setTextSelection({ from: 1, to: 6 });
    render(<TextStylePicker editor={editor} />);
    openMenu();
    apply('Bold');
    apply('Normal text');

    expect(editor.getHTML()).toBe(
      '<p><a target="_blank" rel="noopener noreferrer nofollow" href="https://example.com">Hello</a></p>',
    );
  });

  it('ignores internal scroll and repositions after surrounding content scrolls', () => {
    render(<TextStylePicker editor={editor} />);
    const trigger = screen.getByRole('button', { name: 'Text style' });
    const anchor = trigger.parentElement!;
    const getBounds = vi
      .spyOn(anchor, 'getBoundingClientRect')
      .mockReturnValue({ left: 40, top: 300 } as DOMRect);
    fireEvent.click(trigger);
    const menu = screen
      .getByRole('menuitem', { name: 'Bold' })
      .closest('.overflow-y-auto')! as HTMLElement;
    expect(menu.style.maxHeight).toBe('284px');

    fireEvent.scroll(menu);
    expect(screen.getByRole('menuitem', { name: 'Bold' })).toBeTruthy();
    fireEvent.scroll(document);

    expect(screen.getByRole('menuitem', { name: 'Bold' })).toBeTruthy();
    expect(getBounds.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('closes on Escape and restores focus to the trigger', async () => {
    render(<TextStylePicker editor={editor} />);
    const trigger = screen.getByRole('button', { name: 'Text style' });
    fireEvent.click(trigger);
    apply('Bold italic');
    apply('Underline');
    fireEvent.keyDown(document, { key: 'Escape' });

    expect(screen.queryByRole('menuitem', { name: 'Normal text' })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });
});
