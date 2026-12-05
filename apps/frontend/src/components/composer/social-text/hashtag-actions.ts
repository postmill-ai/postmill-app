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

const TRAILING_HASHTAGS = /(?:^|\s)(#[\p{L}\p{N}_]+(?:\s+#[\p{L}\p{N}_]+)*)\s*$/u;
const ONLY_HASHTAGS = /^\s*#[\p{L}\p{N}_]+(?:\s+#[\p{L}\p{N}_]+)*\s*$/u;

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
  if (!editor.chain().deleteRange(range).focus('end').run()) return null;

  return {
    hashtags: normalizeHashtags(range.hashtags),
    comment: appendHashtagsToComment(existingComment, range.hashtags),
  };
};
