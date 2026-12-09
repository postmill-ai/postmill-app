import { Mark, mergeAttributes } from '@tiptap/core';

export const ItalicMark = Mark.create({
  name: 'italic',

  parseHTML() {
    return [{ tag: 'em' }, { tag: 'i' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['em', mergeAttributes(HTMLAttributes), 0];
  },

  addKeyboardShortcuts() {
    return {
      'Mod-i': () => this.editor.commands.toggleMark(this.name),
    };
  },
});

export const StrikeMark = Mark.create({
  name: 'strike',

  parseHTML() {
    return [{ tag: 's' }, { tag: 'del' }, { tag: 'strike' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['s', mergeAttributes(HTMLAttributes), 0];
  },

  addKeyboardShortcuts() {
    return {
      'Mod-Shift-s': () => this.editor.commands.toggleMark(this.name),
    };
  },
});

export const MonospaceMark = Mark.create({
  name: 'monospace',

  parseHTML() {
    return [{ tag: 'code' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['code', mergeAttributes(HTMLAttributes), 0];
  },

  addKeyboardShortcuts() {
    return {
      'Mod-e': () => this.editor.commands.toggleMark(this.name),
    };
  },
});

export const SocialTextStyleMark = Mark.create({
  name: 'socialTextStyle',

  addAttributes() {
    return {
      textStyle: {
        default: null,
        parseHTML: (element) => element.getAttribute('data-text-style'),
        renderHTML: (attributes) =>
          attributes.textStyle
            ? { 'data-text-style': attributes.textStyle }
            : {},
      },
    };
  },

  parseHTML() {
    return [
      { tag: 'span[data-text-style="script"]' },
      { tag: 'span[data-text-style="small-caps"]' },
    ];
  },

  renderHTML({ HTMLAttributes }) {
    return ['span', mergeAttributes(HTMLAttributes), 0];
  },
});
