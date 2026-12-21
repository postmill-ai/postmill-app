import { stripHtmlTags } from '@postmill-ai/helpers/utils/strip.tags';
import { decodeHtmlEntities } from '@postmill-ai/helpers/utils/html.to.text';

/**
 * Post content is stored as editor HTML. Analytics lists show it as a one-line
 * preview, so strip the markup before cutting it short (cutting first could
 * leave half a tag) — otherwise the UI shows "<p>Our winter blend…".
 */
export const postPreviewText = (content?: string | null, max = 200) =>
  content
    ? decodeHtmlEntities(
        // Paragraph and line breaks become spaces so "<p>a</p><p>b</p>" reads "a b".
        stripHtmlTags(content.replace(/<\/(p|div|li|h[1-6])>|<br\s*\/?>/gi, ' '))
      )
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, max)
    : '';
