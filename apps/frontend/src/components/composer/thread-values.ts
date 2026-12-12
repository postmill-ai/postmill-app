/**
 * Merge a rewritten thread into the existing composer values.
 *
 * The composer's `id` is pinned to a thread slot: the server reconciles
 * scheduled posts by that id, and Designer catalogs/selections are keyed by
 * `valueId:sourceFileId`. Replacing every id on a Copilot rewrite therefore
 * orphans scheduled children and prunes the user's manual format choices.
 *
 * Keep the identity of items that survived the rewrite, matching unchanged
 * content first (the assistant may add/remove a post without rewriting the
 * others), then the same slot position when the text changed. Only genuinely
 * new items get a fresh id.
 */
export const mergeThreadValues = <T extends { id: string; content: string }>(
  previous: T[] | undefined,
  contents: string[],
  mint: (content: string) => T,
): T[] => {
  const previousValues = previous || [];
  const claimed = new Set<number>();
  const matches: (T | undefined)[] = contents.map(() => undefined);

  // 1. Keep an item whose content is unchanged in its original slot.
  contents.forEach((content, index) => {
    const candidate = previousValues[index];
    if (candidate && candidate.content === content) {
      matches[index] = candidate;
      claimed.add(index);
    }
  });

  // 2. Carry an unchanged item to its new position when a post was inserted
  //    or removed around it.
  contents.forEach((content, index) => {
    if (matches[index]) return;
    const previousIndex = previousValues.findIndex(
      (candidate, candidateIndex) =>
        !claimed.has(candidateIndex) && candidate.content === content,
    );
    if (previousIndex === -1) return;
    matches[index] = previousValues[previousIndex];
    claimed.add(previousIndex);
  });

  // 3. The text changed but the slot survived: keep that slot's identity and
  //    its attachments.
  contents.forEach((_, index) => {
    if (matches[index]) return;
    const candidate = previousValues[index];
    if (!candidate || claimed.has(index)) return;
    matches[index] = candidate;
    claimed.add(index);
  });

  // 4. Anything left is a new thread item.
  return contents.map((content, index) => {
    const match = matches[index];
    return match ? { ...match, content } : mint(content);
  });
};
