import { afterEach, describe, expect, it } from 'vitest';
import { Editor } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import { SocialTextDecoration } from './social-text-decoration.extension';

let editor: Editor | null = null;

const make = (content: string) => {
  editor = new Editor({
    element: document.createElement('div'),
    extensions: [Document, Paragraph, Text, SocialTextDecoration],
    content,
  });
  return editor;
};

afterEach(() => {
  editor?.destroy();
  editor = null;
});

describe('SocialTextDecoration', () => {
  it('decorates hashtags, mentions, and URLs without changing the document', () => {
    const e = make('<p>#Hello @user https://example.com/a#part</p>');
    const before = e.getHTML();

    expect(e.view.dom.querySelector('.social-text-hashtag')?.textContent).toBe('#Hello');
    expect(e.view.dom.querySelector('.social-text-mention')?.textContent).toBe('@user');
    expect(e.view.dom.querySelector('.social-text-url')?.textContent).toBe('https://example.com/a#part');
    expect(e.view.dom.querySelectorAll('.social-text-token')).toHaveLength(3);
    expect(e.getHTML()).toBe(before);
  });

  it('supports Unicode and does not treat email domains as mentions', () => {
    const e = make('<p>#lancé @用户 user@example.com</p>');
    expect(e.view.dom.querySelector('.social-text-hashtag')?.textContent).toBe('#lancé');
    expect(e.view.dom.querySelector('.social-text-mention')?.textContent).toBe('@用户');
    expect(e.view.dom.querySelectorAll('.social-text-mention')).toHaveLength(1);
  });

  it('decorates letter-containing tags but not numeric-only tokens', () => {
    const e = make('<p>We are still #1, use #42, #cafe, #100DaysOfCode, #5G or #fff</p>');
    expect(
      [...e.view.dom.querySelectorAll('.social-text-hashtag')].map(
        (node) => node.textContent
      )
    ).toEqual(['#cafe', '#100DaysOfCode', '#5G', '#fff']);
  });

  it('updates decorations after edits without changing their display-only nature', () => {
    const e = make('<p>Hello #old</p>');
    const before = e.getHTML();
    e.commands.setContent('<p>Hello #new</p>');

    const tokens = [...e.view.dom.querySelectorAll('.social-text-hashtag')];
    expect(tokens.map((node) => node.textContent)).toEqual(['#new']);
    expect(e.getHTML()).not.toBe(before);
    expect(e.getHTML()).not.toContain('social-text-token');
  });
});
