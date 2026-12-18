import {
  replaceMentionSpans,
  stripHtmlValidation,
  stripUnsupportedTextStyles,
} from '@postmill-ai/helpers/utils/strip.html.validation';

/**
 * A mention rendered by a preview, before the provider preview swaps it for its
 * own styled span.
 */
export const previewMentionPlaceholder = (name: string): string =>
  `[[[${name}]]]`;

/**
 * The text a provider preview shows for a post.
 *
 * Uses the normal (Unicode) conversion so every style that publishes to a
 * normal-editor channel is visible, and degrades the styles that fall back to
 * plain text for Markdown/HTML channels so the preview matches what is
 * published. Mentions are replaced first because their spans are preview-only.
 */
export const toPreviewText = (
  content: string,
  editor: string | undefined
): string =>
  stripHtmlValidation(
    'normal',
    stripUnsupportedTextStyles(
      replaceMentionSpans(content, (_id, name) =>
        previewMentionPlaceholder(name)
      ),
      editor
    ),
    true
  );
