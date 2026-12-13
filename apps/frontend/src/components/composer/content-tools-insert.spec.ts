import { Editor } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import { History } from '@tiptap/extension-history';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import { afterEach, describe, expect, it } from 'vitest';
import { insertContentToolsResult } from './content-tools-insert';

let editor: Editor | null = null;
let element: HTMLDivElement | null = null;

const makeEditor = (content = '<p>Original post</p>') => {
  element = document.createElement('div');
  document.body.appendChild(element);
  editor = new Editor({
    element,
    extensions: [Document, Paragraph, Text, History],
    content,
  });
  return editor;
};

afterEach(() => {
  editor?.destroy();
  element?.remove();
  editor = null;
  element = null;
});

describe('insertContentToolsResult', () => {
  it('appends at the end with a blank line and restores the post on undo', () => {
    const target = makeEditor();
    const before = target.getHTML();

    expect(insertContentToolsResult(target, 'Generated result', 'append')).toBe(
      true
    );
    expect(target.getText()).toBe('Original post\n\nGenerated result');

    expect(target.commands.undo()).toBe(true);
    expect(target.getHTML()).toBe(before);
  });

  it('does not add a separator to an empty post', () => {
    const target = makeEditor('<p></p>');

    expect(insertContentToolsResult(target, 'Generated result', 'append')).toBe(
      true
    );

    expect(target.getText()).toBe('Generated result');
    expect(target.commands.undo()).toBe(true);
    expect(target.getHTML()).toBe('<p></p>');
  });

  it('replaces the whole post and restores it on undo', () => {
    const target = makeEditor('<p>Original post</p><p>Second paragraph</p>');
    const before = target.getHTML();

    expect(insertContentToolsResult(target, 'Replacement', 'replace')).toBe(true);
    expect(target.getHTML()).toBe('<p>Replacement</p>');

    expect(target.commands.undo()).toBe(true);
    expect(target.getHTML()).toBe(before);
  });
});
