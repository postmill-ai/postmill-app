/**
 * Preview text pipeline for @-mentions.
 *
 * Composer content stores a mention as `<span data-mention-id="…">@Name</span>`.
 * Previews first swap those spans for a `[[[…]]]` placeholder so the text can be
 * stripped, sliced and cropped while the mention label survives, then render the
 * placeholders as styled spans. Both replacement passes are global on purpose: a
 * post can mention more than one person, and every placeholder — in the visible
 * slice and in the cropped tail alike — has to be rendered.
 */

export const replaceMentionsWithPlaceholders = (content: string): string =>
  content.replace(
    /<span.*?data-mention-id="([.\s\S]*?)"[.\s\S]*?>([.\s\S]*?)<\/span>/gi,
    (_match, _id, label: string) => `[[[${label}]]]`
  );

export const renderMentionPlaceholders = (text: string): string =>
  text.replace(
    /\[\[\[([.\s\S]*?)]]]/g,
    (_match, label: string) =>
      `<span class="font-bold font-[arial]" style="color: #2b5cd3">${label}</span>`
  );

/**
 * Move a crop offset back to the start of a mention placeholder it would split.
 *
 * Previews slice the text at a channel character limit and render the remainder
 * inside the "will be cropped" mark. If that offset lands inside
 * `[[[@Name]]]`, neither half of the placeholder can be rendered and the user
 * sees the literal brackets. Starting the crop before the whole placeholder
 * keeps the mention intact.
 */
export const alignSliceEndToMentions = (text: string, end: number): number => {
  if (end <= 0 || end >= text.length) {
    return end;
  }

  const placeholderStart = text.lastIndexOf('[[[', end);
  if (placeholderStart === -1) {
    return end;
  }

  const placeholderClose = text.indexOf(']]]', placeholderStart);
  if (placeholderClose === -1) {
    return end;
  }

  return end > placeholderStart && end < placeholderClose + 3
    ? placeholderStart
    : end;
};
