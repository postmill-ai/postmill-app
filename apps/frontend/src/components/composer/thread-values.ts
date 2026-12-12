/**
 * Merge a rewritten thread into the existing composer values.
 *
 * The composer's `id` is pinned to a thread slot: the server reconciles
 * scheduled posts by that id, the publish run is keyed by the root post's id,
 * and Designer catalogs/selections are keyed by `valueId:sourceFileId`.
 * Replacing every id on a Copilot rewrite therefore orphans scheduled children
 * and prunes the user's manual format choices.
 *
 * Keep every surviving slot's identity (id, delay, media, and any other
 * client-only fields) and replace only its `content`; mint an id only for
 * slots past the end of the old thread. This mirrors `deleteGlobalValue`'s
 * deliberate position-pinned id reuse in the store.
 */
export const mergeThreadValues = <T extends { id: string; content: string }>(
  previous: T[] | undefined,
  contents: string[],
  mint: (content: string) => T,
): T[] =>
  contents.map((content, index) => {
    const kept = previous?.[index];
    return kept ? { ...kept, content } : mint(content);
  });
