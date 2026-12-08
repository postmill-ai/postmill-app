/**
 * One definition of the text the rich-text editor serializes to runs, shared by
 * the commit serializer (`serializeNode` in text-editing.tsx) and the selection
 * offset helpers the Text panel uses.
 *
 * Run text has no markup: every text node contributes its characters, every
 * `<br>` contributes the `'\n'` the serializer emits for the break, and a
 * `div`/`p` block whose content does not already end in a newline contributes
 * one trailing `'\n'`. Measuring a DOM selection with `Range.toString()` skips
 * both `<br>`s and those block newlines, which made the panel style the wrong
 * slice of multi-line text.
 */

/** Whether a block tag takes the serializer's trailing newline. */
export const blockAddsTrailingNewline = (tag: string, content: string): boolean =>
  (tag === 'div' || tag === 'p') && content.length > 0 && !content.endsWith('\n');

/**
 * Serialized text of a DOM node — the character space run text lives in. Keep
 * this in lockstep with `serializeNode`, which uses `blockAddsTrailingNewline`
 * for the same rule.
 */
export const serializedNodeText = (node: Node): string => {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent || '';
  if (node.nodeType !== Node.ELEMENT_NODE) return '';

  const el = node as HTMLElement;
  const tag = el.tagName.toLowerCase();
  if (tag === 'br') return '\n';

  let content = '';
  el.childNodes.forEach((child) => {
    content += serializedNodeText(child);
  });
  return blockAddsTrailingNewline(tag, content) ? `${content}\n` : content;
};

export const serializedTextLength = (node: Node): number => serializedNodeText(node).length;

/**
 * Serialized text of a node's children — an editor's content without treating
 * the editor root as a block that contributes its own trailing newline.
 * `serializedOffsetBefore` measures positions the same way.
 */
export const serializedContentText = (node: Node): string => {
  let text = '';
  node.childNodes.forEach((child) => {
    text += serializedNodeText(child);
  });
  return text;
};

/**
 * Serialized-text offset of a DOM position (container, offset) inside the
 * editor. Handles element containers (offset = child index) as well as text
 * nodes. A position inside a block is measured before that block's synthetic
 * trailing newline; a complete block before the position counts it.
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
      let total = 0;
      Array.from(node.childNodes)
        .slice(0, offset)
        .forEach((child) => {
          total += serializedTextLength(child);
        });
      return total;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return null;

    let before = 0;
    for (const child of Array.from(node.childNodes)) {
      if (child === container || child.contains(container)) {
        const inner = offsetIn(child);
        return inner === null ? null : before + inner;
      }
      before += serializedTextLength(child);
    }
    return null;
  };

  return offsetIn(editor) ?? 0;
};
