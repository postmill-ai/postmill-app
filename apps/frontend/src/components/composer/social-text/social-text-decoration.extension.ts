import { Extension } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import type { Node } from '@tiptap/pm/model';
import { findSocialTextTokens } from './social-text';

export const SocialTextDecorationPluginKey = new PluginKey<DecorationSet>(
  'socialTextDecoration'
);

export const buildSocialTextDecorations = (doc: Node) => {
  const decorations: Decoration[] = [];

  doc.descendants((node, pos) => {
    if (!node.isText || !node.text) return;

    for (const token of findSocialTextTokens(node.text)) {
      decorations.push(
        Decoration.inline(
          pos + token.index,
          pos + token.index + token.text.length,
          {
            class: `social-text-token social-text-${token.kind}`,
          }
        )
      );
    }
  });

  return DecorationSet.create(doc, decorations);
};

export const SocialTextDecoration = Extension.create({
  name: 'socialTextDecoration',

  addProseMirrorPlugins() {
    return [
      new Plugin<DecorationSet>({
        key: SocialTextDecorationPluginKey,
        state: {
          init: (_, { doc }) => buildSocialTextDecorations(doc),
          apply: (tr, decorations) =>
            tr.docChanged
              ? buildSocialTextDecorations(tr.doc)
              : decorations.map(tr.mapping, tr.doc),
        },
        props: {
          decorations(state) {
            return SocialTextDecorationPluginKey.getState(state);
          },
        },
      }),
    ];
  },
});
