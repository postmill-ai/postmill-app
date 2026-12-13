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
