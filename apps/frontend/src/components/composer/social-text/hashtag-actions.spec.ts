import { afterEach, describe, expect, it } from 'vitest';
import { Editor } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import {
  appendHashtagsToComment,
  getEditorPlatform,
  getFirstCommentTargets,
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
    expect(
      insertHashtagsAtEnd(e, ['#one', 'two', 'ONE', '#cafe', '#100DaysOfCode'])
    ).toBe(true);
    expect(e.getText()).toBe('Hello world #one #two #cafe #100DaysOfCode');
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

  it('removes trailing paragraphs emptied by the move', () => {
    const e = make('<p>Our launch is Friday.</p><p></p><p>#launch #product</p>');
    expect(moveTrailingHashtagsToComment(e)?.comment).toBe('#launch #product');
    expect(e.getHTML()).toBe('<p>Our launch is Friday.</p>');
    expect(e.getText()).toBe('Our launch is Friday.');
  });

  it('moves tags when the post contains nothing else', () => {
    const e = make('<p>#launch</p>');
    const result = moveTrailingHashtagsToComment(e);
    expect(result?.comment).toBe('#launch');
    expect(result?.hashtags).toEqual(['launch']);
    expect(e.getHTML()).toBe('<p></p>');
  });

  it('moves letter-containing words and digit-leading tags', () => {
    const e = make('<p>Hello #coffee #cafe</p><p>#100DaysOfCode #5G #fff</p>');
    const result = moveTrailingHashtagsToComment(e);
    expect(result?.comment).toBe('#coffee #cafe #100DaysOfCode #5G #fff');
    expect(e.getHTML()).toBe('<p>Hello</p>');
  });

  it('does not move numeric-only tokens or adjacent valid tags', () => {
    for (const content of [
      '<p>We are still #1</p>',
      '<p>Use #42 for the answer</p>',
      '<p>Hello #one #1</p>',
      '<p>Hello #one #42</p>',
    ]) {
      const e = make(content);
      const before = e.getHTML();
      expect(moveTrailingHashtagsToComment(e)).toBeNull();
      expect(e.getHTML()).toBe(before);
    }
  });

  it('uses the only selected channel for platform-aware suggestions', () => {
    expect(getEditorPlatform(undefined, [
      { integration: { identifier: 'linkedin-page' } },
    ])).toBe('linkedin-page');
    expect(getEditorPlatform(undefined, [
      { integration: { identifier: 'instagram' } },
      { integration: { identifier: 'x' } },
    ])).toBe('global');
    expect(getEditorPlatform('x', [])).toBe('x');
  });

  it('limits global first comments to channels without caption overrides', () => {
    const one = { integration: { id: 'one' } };
    const two = { integration: { id: 'two' } };
    expect(getFirstCommentTargets('global', [one, two], [two])).toEqual([one]);
    expect(getFirstCommentTargets('two', [one, two], [])).toEqual([two]);
  });

  it('joins tags into an empty first comment without a leading newline', () => {
    expect(appendHashtagsToComment('', ['one'])).toBe('#one');
  });
});
