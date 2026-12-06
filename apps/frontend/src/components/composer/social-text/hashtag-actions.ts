import type { Editor } from '@tiptap/core';
import type { Node } from '@tiptap/pm/model';
import {
  extractHashtags,
  hashtagsToText,
  normalizeHashtags,
} from './social-text';

export interface TrailingHashtagRange {
  from: number;
  to: number;
  hashtags: string[];
}

interface ChannelIdentity {
  integration: { id: string };
}

export const getEditorPlatform = (
  current: string | undefined,
  selected: { integration: { identifier: string } }[]
) => current || (selected.length === 1 ? selected[0].integration.identifier : 'global');

export const getFirstCommentTargets = <T extends ChannelIdentity>(
  current: string,
  selected: T[],
  overrides: ChannelIdentity[]
) => {
  if (current !== 'global') {
    return selected.filter((item) => item.integration.id === current);
  }

  const overridden = new Set(overrides.map((item) => item.integration.id));
  return selected.filter((item) => !overridden.has(item.integration.id));
};

const HASHTAG = String.raw`#(?!(?:\p{N}+|[\da-f]{3}|[\da-f]{4}|[\da-f]{6}|[\da-f]{8})(?:\s|$))[\p{L}_][\p{L}\p{N}_]*`;
const TRAILING_HASHTAGS = new RegExp(`(?:^|\\s)(${HASHTAG}(?:\\s+${HASHTAG})*)\\s*$`, 'iu');
const ONLY_HASHTAGS = new RegExp(`^\\s*${HASHTAG}(?:\\s+${HASHTAG})*\\s*$`, 'iu');

export const getTrailingHashtagRange = (
  doc: Node
): TrailingHashtagRange | null => {
  const textNodes: { pos: number; text: string }[] = [];
  let hasTrailingAtom = false;

  doc.descendants((node, pos) => {
    if (node.isText && node.text) {
      textNodes.push({ pos, text: node.text });
      hasTrailingAtom = false;
    } else if (node.isLeaf && !node.isText && node.type.name !== 'hardBreak') {
      hasTrailingAtom = true;
    }
  });

  if (hasTrailingAtom || !textNodes.length) return null;

  const last = textNodes[textNodes.length - 1];
  const match = last.text.match(TRAILING_HASHTAGS);
  if (!match || match.index === undefined) return null;

  let from = last.pos + match.index;
  const to = last.pos + last.text.length;
  let matchedText = last.text.slice(match.index);

  for (let index = textNodes.length - 2; index >= 0; index -= 1) {
    const node = textNodes[index];
    if (ONLY_HASHTAGS.test(node.text)) {
      from = node.pos;
      matchedText = `${node.text}\n${matchedText}`;
      continue;
    }

    const trailing = node.text.match(TRAILING_HASHTAGS);
    if (trailing?.index !== undefined) {
      from = node.pos + trailing.index;
      matchedText = `${node.text.slice(trailing.index)}\n${matchedText}`;
    }
    break;
  }

  const hashtags = extractHashtags(matchedText);
  if (!hashtags.length) return null;

  return { from, to, hashtags };
};

export const insertHashtagsAtEnd = (editor: Editor, values: string[]) => {
  const hashtags = hashtagsToText(values);
  if (!hashtags) return false;

  const text = editor.state.doc.textBetween(
    0,
    editor.state.doc.content.size,
    '\n',
    '\n'
  );
  const separator = text && !/\s$/.test(text) ? ' ' : '';

  return editor
    .chain()
    .focus('end')
    .insertContent(`${separator}${hashtags}`)
    .run();
};

export const appendHashtagsToComment = (
  existingComment: string,
  values: string[]
) => [existingComment.trim(), hashtagsToText(values)].filter(Boolean).join('\n');

export const moveTrailingHashtagsToComment = (
  editor: Editor,
  existingComment = ''
) => {
  const range = getTrailingHashtagRange(editor.state.doc);
  if (!range) return null;

  const hashtags = hashtagsToText(range.hashtags);
  const moved = editor
    .chain()
    .deleteRange(range)
    .command(({ state, tr }) => {
      const doc = state.doc;
      let index = doc.childCount - 1;
      let from = doc.content.size;
      while (index >= 0) {
        const node = doc.child(index);
        if (node.type.name !== 'paragraph' || node.content.size !== 0) break;
        from -= node.nodeSize;
        index -= 1;
      }
      if (from < doc.content.size) {
        tr.delete(from, doc.content.size);
      }
      return true;
    })
    .focus('end')
    .run();
  if (!moved) return null;

  return {
    hashtags: normalizeHashtags(range.hashtags),
    comment: appendHashtagsToComment(existingComment, range.hashtags),
  };
};
