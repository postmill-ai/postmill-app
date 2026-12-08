import { describe, expect, it } from 'vitest';
import { serializedNodeText, serializedOffsetBefore } from './text-serialization';

const editorWith = (html: string): HTMLElement => {
  const editor = document.createElement('div');
  editor.innerHTML = html;
  return editor;
};

const textNode = (root: Node, text: string): Text => {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node) {
    if (node.textContent === text) return node as Text;
    node = walker.nextNode();
  }
  throw new Error(`text node "${text}" not found`);
};

const serialized = (editor: HTMLElement): string =>
  Array.from(editor.childNodes)
    .map((child) => serializedNodeText(child))
    .join('');

describe('serialized text offsets', () => {
  it('counts a <br> as the newline the serializer emits', () => {
    const editor = editorWith('ab<br>cd');
    const cd = textNode(editor, 'cd');

    expect(serialized(editor)).toBe('ab\ncd');
    expect(serializedOffsetBefore(editor, cd, 0)).toBe(3);
    expect(serializedOffsetBefore(editor, cd, 2)).toBe(5);
  });

  it('counts the newline serializeNode appends after a div', () => {
    const editor = editorWith('ab<div>cd</div><div>ef</div>');
    const ef = textNode(editor, 'ef');

    expect(serialized(editor)).toBe('abcd\nef\n');
    expect(serializedOffsetBefore(editor, ef, 0)).toBe(5);
    expect(serializedOffsetBefore(editor, ef, 2)).toBe(7);
  });

  it('counts the newline each block line appends', () => {
    const editor = editorWith('<div>ab</div><div>cd</div><div>ef</div>');
    const ef = textNode(editor, 'ef');

    expect(serialized(editor)).toBe('ab\ncd\nef\n');
    expect(serializedOffsetBefore(editor, ef, 0)).toBe(6);
    expect(serializedOffsetBefore(editor, ef, 2)).toBe(8);
  });

  it('does not add a second newline when block content already ends in one', () => {
    const editor = editorWith('<div>ab<br></div><div>cd</div>');

    expect(serialized(editor)).toBe('ab\ncd\n');
  });
});
