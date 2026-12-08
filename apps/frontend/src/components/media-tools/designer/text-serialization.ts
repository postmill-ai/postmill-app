/**
 * One definition of the text the rich-text editor serializes to runs, shared by
 * the commit serializer (`serializeNode` in text-editing.tsx) and the selection
 * offset helpers the Text panel uses.
 *
 * Run text has no markup: every text node contributes its characters, every
 * `<br>` contributes the `'\n'` the serializer emits for the break, and a
 * `div`/`p` block starts on a new line — one `'\n'` separates it from the
 * content before it, except when it is the first thing or the preceding text
 * already ends in a newline. Measuring a DOM selection with `Range.toString()`
 * skips both `<br>`s and those block newlines, which made the panel style the
 * wrong slice of multi-line text.
 */

/** Whether `tag` is a block whose content starts on a new line. */
export const isBlockTag = (tag: string): boolean => tag === 'div' || tag === 'p';

/**
 * Whether a block starting after `precedingText` needs a `'\n'` before its
 * content: only when something already precedes it on the same line.
 */
export const blockNeedsLeadingNewline = (tag: string, precedingText: string): boolean =>
  isBlockTag(tag) && precedingText.length > 0 && !precedingText.endsWith('\n');

const tagOf = (node: Node): string =>
  node.nodeType === Node.ELEMENT_NODE ? (node as Element).tagName.toLowerCase() : '';

/** Serialized text of `node`'s first `end` child nodes, separators included. */
const serializedChildrenTextBefore = (node: Node, end: number): string => {
  let content = '';
  Array.from(node.childNodes)
    .slice(0, end)
    .forEach((child) => {
      if (blockNeedsLeadingNewline(tagOf(child), content)) content += '\n';
      content += serializedNodeText(child);
    });
  return content;
};

/**
 * Serialized text of a DOM node — the character space run text lives in. Keep
 * this in lockstep with `serializeNode`, which uses `blockNeedsLeadingNewline`
 * for the same rule.
 */
export const serializedNodeText = (node: Node): string => {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent || '';
  if (node.nodeType !== Node.ELEMENT_NODE) return '';

  const el = node as HTMLElement;
  const tag = el.tagName.toLowerCase();
  if (tag === 'br') return '\n';

  return serializedChildrenTextBefore(el, el.childNodes.length);
};

export const serializedTextLength = (node: Node): number => serializedNodeText(node).length;

/**
 * Serialized text of a node's children — an editor's content without treating
 * the editor root as a block that contributes its own newline.
 * `serializedOffsetBefore` measures positions the same way.
 */
export const serializedContentText = (node: Node): string =>
  serializedChildrenTextBefore(node, node.childNodes.length);

/**
 * Serialized-text offset of a DOM position (container, offset) inside the
 * editor. Handles element containers (offset = child index) as well as text
 * nodes. A block's leading separator has no DOM position of its own; a
 * position on it attaches to the block's start.
 */
export const serializedOffsetBefore = (
  editor: Node,
  container: Node,
  offset: number
): number => {
  const offsetIn = (node: Node): number | null => {
    if (node === container) {
      if (node.nodeType === Node.TEXT_NODE) return offset;
      if (node.nodeType !== Node.ELEMENT_NODE) return 0;
      return serializedChildrenTextBefore(node, offset).length;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return null;

    let before = '';
    for (const child of Array.from(node.childNodes)) {
      const separator = blockNeedsLeadingNewline(tagOf(child), before) ? '\n' : '';
      if (child === container || child.contains(container)) {
        const inner = offsetIn(child);
        return inner === null ? null : before.length + separator.length + inner;
      }
      before += separator;
      before += serializedNodeText(child);
    }
    return null;
  };

  return offsetIn(editor) ?? 0;
};
