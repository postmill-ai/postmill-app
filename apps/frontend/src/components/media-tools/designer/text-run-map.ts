/**
 * Mapping between the text inside the live contenteditable editor and the
 * store run text of the element being edited.
 *
 * While an edit is in progress the two can diverge: characters typed into the
 * editor are only committed to the store on blur, so the DOM text may carry
 * insertions (or deletions) the store has never seen. Selection offsets are
 * measured against the DOM but run slices read store text, so both sides need
 * to translate offsets across the divergence.
 *
 * Both texts are compared in serialized-text space — see
 * `text-serialization.ts`, the single counting rule the panel, the overlay and
 * the commit serializer share (text node characters, one per `<br>`, and the
 * trailing newline a `div`/`p` block contributes).
 *
 * The alignment is the usual common-prefix/common-suffix split of the two
 * texts; offsets inside the divergent middle are clamped to its nearest edge
 * rather than guessed.
 */

export interface TextAlignment {
  /** Characters identical at the start of both texts. */
  prefix: number;
  /** Offset in the DOM text where the common suffix begins. */
  domSuffix: number;
  /** Offset in the store text where the common suffix begins. */
  storeSuffix: number;
}

export const alignTexts = (domText: string, storeText: string): TextAlignment => {
  let prefix = 0;
  const maxPrefix = Math.min(domText.length, storeText.length);
  while (prefix < maxPrefix && domText[prefix] === storeText[prefix]) prefix++;
  let suffix = 0;
  const maxSuffix = Math.min(domText.length - prefix, storeText.length - prefix);
  while (
    suffix < maxSuffix &&
    domText[domText.length - 1 - suffix] === storeText[storeText.length - 1 - suffix]
  ) {
    suffix++;
  }
  return { prefix, domSuffix: domText.length - suffix, storeSuffix: storeText.length - suffix };
};

const withoutTrailingNewline = (text: string): string =>
  text.endsWith('\n') ? text.slice(0, -1) : text;

/**
 * Alignment for the editor-vs-store comparison. A contenteditable that Chrome
 * has split into `div`/`p` blocks serializes with a trailing `'\n'` after the
 * last block (see `text-serialization.ts`), which the store has not seen until
 * the edit commits. Stripping one trailing newline from each side keeps that
 * synthetic break from breaking the common-suffix match, so a typed line
 * before the selection still maps onto the run text.
 */
export const alignEditorTexts = (domText: string, storeText: string): TextAlignment =>
  alignTexts(withoutTrailingNewline(domText), withoutTrailingNewline(storeText));

/**
 * Map a DOM-text offset into store-text space (panel side: the measured
 * selection is applied to store runs). Offsets inside the divergent middle
 * land at the shared prefix so a selection touching typed-but-uncommitted
 * characters addresses the store text just before them.
 */
export const domToStoreOffset = (align: TextAlignment, domOffset: number): number => {
  if (domOffset < align.prefix) return domOffset;
  if (domOffset >= align.domSuffix) {
    return domOffset + (align.storeSuffix - align.domSuffix);
  }
  return align.prefix;
};

/**
 * Map a store-text offset into DOM-text space (overlay side: the store's run
 * style delta is applied to the editor DOM). Range starts skip a pure
 * insertion while range ends stay before it, so characters typed inside the
 * divergent middle are not styled by a range that visually began after them.
 */
export const storeToDomOffset = (
  align: TextAlignment,
  storeOffset: number,
  isStart: boolean
): number => {
  if (storeOffset < align.prefix) return storeOffset;
  if (storeOffset === align.prefix) {
    // Pure insertion (empty store middle): a range edge at the insertion
    // point belongs after the inserted text for starts, before it for ends.
    if (align.storeSuffix === align.prefix) return isStart ? align.domSuffix : align.prefix;
    return storeOffset;
  }
  if (storeOffset >= align.storeSuffix) {
    return storeOffset - (align.storeSuffix - align.domSuffix);
  }
  return align.prefix;
};
