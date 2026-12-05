import { afterEach, describe, expect, it } from 'vitest';
import { Editor } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import {
  appendHashtagsToComment,
  getTrailingHashtagRange,
  insertHashtagsAtEnd,
  moveTrailingHashtagsToComment,
} from './hashtag-actions';

let editor: Editor | null = null;
const make = (content: string) => {
  editor = new Editor({
    element: document.createElement('div'),
    extensions: [Document, Paragraph, Text],
    content,
  });
  return editor;
};

afterEach(() => {
  editor?.destroy();
  editor = null;
});

describe('hashtag editor actions', () => {
  it('inserts normalized tags at the end of the focused row', () => {
    const e = make('<p>Hello world</p>');
    expect(insertHashtagsAtEnd(e, ['#one', 'two', 'ONE'])).toBe(true);
    expect(e.getText()).toBe('Hello world #one #two');
    expect(e.state.selection.head).toBe(e.state.doc.content.size - 1);
  });

  it('does not insert an empty or invalid selection', () => {
    const e = make('<p>Hello</p>');
    const before = e.getHTML();
    expect(insertHashtagsAtEnd(e, ['bad-tag'])).toBe(false);
    expect(e.getHTML()).toBe(before);
  });

  it('moves only trailing tags and appends to an existing comment', () => {
    const e = make('<p>Hello #one #two</p>');
    const result = moveTrailingHashtagsToComment(e, 'Read more');
    expect(result?.hashtags).toEqual(['one', 'two']);
    expect(result?.comment).toBe('Read more\n#one #two');
    expect(e.getText()).toBe('Hello');
  });

  it('moves a trailing run spread across paragraphs', () => {
    const e = make('<p>Hello #one</p><p>#two #three</p>');
    const result = moveTrailingHashtagsToComment(e);
    expect(result?.comment).toBe('#one #two #three');
    expect(e.getText()).toBe('Hello');
  });

  it('does nothing when tags are not trailing or none exist', () => {
    for (const content of [
      '<p>Hello #one world</p>',
      '<p>Hello #one https://example.com</p>',
      '<p>Hello world</p>',
    ]) {
      const e = make(content);
      const before = e.getHTML();
      expect(getTrailingHashtagRange(e.state.doc)).toBeNull();
      expect(moveTrailingHashtagsToComment(e)).toBeNull();
      expect(e.getHTML()).toBe(before);
    }
  });

  it('joins tags into an empty first comment without a leading newline', () => {
    expect(appendHashtagsToComment('', ['one'])).toBe('#one');
  });
});
