/**
 * One definition of the text the rich-text editor serializes to runs, shared by
 * the commit serializer (`serializeNode` in text-editing.tsx) and the selection
 * offset helpers the Text panel uses.
 *
 * Run text has no markup: every text node contributes its characters, every
 * `<br>` contributes the `'\n'` the serializer emits for the break, and a
 * `div`/`p` block starts on a new line — one `'\n'` separates it from the
 * content before it, except when it is the first thing or the preceding text
 * already ends in a newline. A block always ends its line, so a sibling after a
 * block starts a new line even when the block is empty. Chrome keeps an empty
 * line open with a placeholder `<br>` as the block's last child; that one
 * `<br>` is the empty line already, not an extra break. Measuring a DOM
 * selection with `Range.toString()` skips all of this, which made the panel
 * style the wrong slice of multi-line text.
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

/** Chrome's placeholder `<br>` keeping an otherwise empty block's line open. */
const isPlaceholderBreak = (node: Node, parent: Node, inBlock: boolean): boolean =>
  inBlock && tagOf(node) === 'br' && node === parent.lastChild;

/** Serialized text of `node`'s first `end` child nodes, separators included. */
const serializedChildrenTextBefore = (node: Node, end: number, inBlock = false): string => {
  let content = '';
  let afterBlock = false;
  Array.from(node.childNodes)
    .slice(0, end)
    .forEach((child) => {
      if (isPlaceholderBreak(child, node, inBlock)) return;
      if (afterBlock || blockNeedsLeadingNewline(tagOf(child), content)) content += '\n';
      content += serializedNodeText(child);
      afterBlock = isBlockTag(tagOf(child));
    });
  return content;
};

/**
 * Serialized text of a DOM node — the character space run text lives in. Keep
 * this in lockstep with `serializeNode`, which uses the same rules for blocks,
 * sibling blocks and Chrome's placeholder `<br>`.
 */
export const serializedNodeText = (node: Node): string => {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent || '';
  if (node.nodeType !== Node.ELEMENT_NODE) return '';

  const el = node as HTMLElement;
  const tag = el.tagName.toLowerCase();
  if (tag === 'br') return '\n';

  return serializedChildrenTextBefore(el, el.childNodes.length, isBlockTag(tag));
};

export const serializedTextLength = (node: Node): number => serializedNodeText(node).length;

/**
 * Serialized text of a node's children — an editor's content without treating
 * the editor root as a block that contributes its own newline.
 * `serializedOffsetBefore` measures positions the same way.
 */
export const serializedContentText = (node: Node): string =>
  serializedChildrenTextBefore(node, node.childNodes.length, false);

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
  const offsetIn = (node: Node, inBlock: boolean): number | null => {
    if (node === container) {
      if (node.nodeType === Node.TEXT_NODE) return offset;
      if (node.nodeType !== Node.ELEMENT_NODE) return 0;
      return serializedChildrenTextBefore(node, offset, inBlock).length;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return null;

    let before = '';
    let afterBlock = false;
    for (const child of Array.from(node.childNodes)) {
      const tag = tagOf(child);
      // The placeholder has no serialized width; a position inside it belongs
      // to the empty line it keeps open, i.e. right before it.
      if (isPlaceholderBreak(child, node, inBlock)) {
        if (child === container || child.contains(container)) return before.length;
        continue;
      }
      const separator =
        afterBlock || blockNeedsLeadingNewline(tag, before) ? '\n' : '';
      if (child === container || child.contains(container)) {
        const inner = offsetIn(child, isBlockTag(tag));
        return inner === null ? null : before.length + separator.length + inner;
      }
      before += separator;
      before += serializedNodeText(child);
      afterBlock = isBlockTag(tag);
    }
    return null;
  };

  return offsetIn(editor, false) ?? 0;
};
