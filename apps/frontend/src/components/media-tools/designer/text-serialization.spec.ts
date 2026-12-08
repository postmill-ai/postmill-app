import { describe, expect, it } from 'vitest';
import {
  serializedContentText,
  serializedNodeText,
  serializedOffsetBefore,
} from './text-serialization';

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

const serialized = (editor: HTMLElement): string => serializedContentText(editor);

describe('serialized text offsets', () => {
  it('counts a <br> as the newline the serializer emits', () => {
    const editor = editorWith('ab<br>cd');
    const cd = textNode(editor, 'cd');

    expect(serialized(editor)).toBe('ab\ncd');
    expect(serializedOffsetBefore(editor, cd, 0)).toBe(3);
    expect(serializedOffsetBefore(editor, cd, 2)).toBe(5);
  });

  it('puts a block newline between it and the content before it', () => {
    // Chrome wraps the rest of the line in a div when Enter is pressed: the
    // block starts a new line, so the break belongs before 'cd', not after it.
    const editor = editorWith('ab<div>cd</div>');
    const cd = textNode(editor, 'cd');

    expect(serialized(editor)).toBe('ab\ncd');
    expect(serializedOffsetBefore(editor, cd, 0)).toBe(3);
    expect(serializedOffsetBefore(editor, cd, 2)).toBe(5);
  });

  it('separates consecutive block lines without a trailing newline', () => {
    const editor = editorWith('ab<div>cd</div><div>ef</div>');
    const ef = textNode(editor, 'ef');

    expect(serialized(editor)).toBe('ab\ncd\nef');
    expect(serializedOffsetBefore(editor, ef, 0)).toBe(6);
    expect(serializedOffsetBefore(editor, ef, 2)).toBe(8);
  });

  it('counts the newline each block line adds before its content', () => {
    const editor = editorWith('<div>ab</div><div>cd</div><div>ef</div>');
    const ef = textNode(editor, 'ef');

    expect(serialized(editor)).toBe('ab\ncd\nef');
    expect(serializedOffsetBefore(editor, ef, 0)).toBe(6);
    expect(serializedOffsetBefore(editor, ef, 2)).toBe(8);
  });

  it('does not add a second newline when block content already ends in one', () => {
    const editor = editorWith('<div>ab<br></div><div>cd</div>');

    expect(serialized(editor)).toBe('ab\ncd');
  });

  it('serializes a nested block without an extra leading newline', () => {
    const editor = editorWith('<div><div>ab</div></div>');

    expect(serializedNodeText(editor.firstChild as Node)).toBe('ab');
  });
});
