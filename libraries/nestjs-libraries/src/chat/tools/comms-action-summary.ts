/**
 * Human-readable full summaries for outward agent tool calls, shown to a user
 * in a chat app (Slack/Telegram/…) or the browser approval card before the
 * action runs. Pure and deterministic: no I/O, so the same call always produces
 * the same text. This is the human's only view of what will run, so post and
 * comment bodies, attachment URLs and settings are rendered in full. Channel
 * ids are shown as ids — the model has already listed channel names via
 * integrationList.
 */

import { decodeHtmlEntities } from '@postmill-ai/helpers/utils/html.to.text';
import { normalizeHtml } from '@postmill-ai/helpers/utils/strip.html.validation';

const stripTagMarkup = (html: unknown): string =>
  String(html ?? '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * Read an attribute from an anchor's attribute list at true attribute
 * boundaries. A regex such as `/\bhref=/` also matches an href-shaped substring
 * inside another attribute (`class='x href="…"'`), so the summary could show a
 * decoy destination while the publishing channel keeps the real one.
 */
const getAttribute = (attrs: string, wanted: string): string => {
  let index = 0;
  while (index < attrs.length) {
    while (index < attrs.length && /\s/.test(attrs[index])) index++;
    if (index >= attrs.length) break;
    const nameStart = index;
    while (index < attrs.length && !/[\s=]/.test(attrs[index])) index++;
    const name = attrs.slice(nameStart, index).toLowerCase();
    while (index < attrs.length && /\s/.test(attrs[index])) index++;
    let value = '';
    if (attrs[index] === '=') {
      index++;
      while (index < attrs.length && /\s/.test(attrs[index])) index++;
      const quote = attrs[index];
      if (quote === '"' || quote === "'") {
        index++;
        const valueStart = index;
        while (index < attrs.length && attrs[index] !== quote) index++;
        value = attrs.slice(valueStart, index);
        index++;
      } else {
        const valueStart = index;
        while (index < attrs.length && !/\s/.test(attrs[index])) index++;
        value = attrs.slice(valueStart, index);
      }
    }
    if (name === wanted) return value;
  }
  return '';
};

const ANCHOR = /<a\b((?:"[^"]*"|'[^']*'|[^>"'])*)>([\s\S]*?)<\/a>/gi;

/**
 * An approval must show everything YES publishes. `stripTagMarkup` alone drops
 * an anchor's href, leaving only its visible label — so injected content could
 * publish an unseen link. Render the label and its destination instead.
 *
 * Normalize with the same allowlist/parser used when a post is published: that
 * removes attributes no channel publishes, repairs an unclosed anchor, and
 * applies the publish-time URI policy (keeping ftp:/tel: links while rejecting
 * javascript:/data:). Entities are decoded only after tags are stripped so the
 * decoded text cannot re-form markup.
 */
const stripHtml = (html: unknown): string => {
  const normalized = normalizeHtml(String(html ?? ''));
  const withAnchors = normalized.replace(
    ANCHOR,
    (_match, attrs: string, inner: string) => {
      const label = stripTagMarkup(inner);
      const hrefEncoded = getAttribute(attrs, 'href').trim();
      const href = decodeHtmlEntities(hrefEncoded).trim();
      if (!href) return label;
      const decodedLabel = decodeHtmlEntities(label).trim();
      if (!decodedLabel || decodedLabel === href) return hrefEncoded;
      return `${label} (${hrefEncoded})`;
    },
  );
  return decodeHtmlEntities(stripTagMarkup(withAnchors));
};

const quote = (value: unknown): string => `"${stripHtml(value)}"`;

// Objects and arrays (campaign goals, tags, settings values) would otherwise
// stringify to `[object Object]` in a summary the user is asked to approve.
const formatValue = (value: unknown): string => {
  if (typeof value === 'object' && value !== null) {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value ?? '');
};

const SCHEDULE_TYPE_WORDS: Record<string, string> = {
  now: 'Publish now',
  schedule: 'Schedule',
  draft: 'Save as draft',
};

type Summarizer = (args: any) => string;

const SUMMARIZERS: Record<string, Summarizer> = {
  schedulePostTool: (a) => {
    const posts: any[] = Array.isArray(a?.socialPost) ? a.socialPost : [];
    if (!posts.length) return 'Schedule a post (no channels given)';
    const items = posts.map((p) => {
      const prefix =
        `${SCHEDULE_TYPE_WORDS[p?.type] ?? 'Schedule'} on channel ${p?.integrationId ?? '?'}` +
        ` at ${p?.date ?? '?'} (UTC) — `;
      // The approval card and the chat app are the human's only view of what
      // will be published, so show every body and attachment in full.
      const entries = (p?.postsAndComments ?? []).map(
        (entry: any, index: number) => {
          const attachments = (entry?.attachments ?? []).map((url: any) =>
            String(url),
          );
          return (
            `${index === 0 ? 'post' : `comment ${index}`}: ${quote(entry?.content)}` +
            (attachments.length
              ? ` [attachments: ${attachments.join(', ')}]`
              : '')
          );
        },
      );
      const settings = (p?.settings ?? []).map(
        (setting: any) =>
          `${setting?.key ?? '?'}=${formatValue(setting?.value)}`,
      );
      return (
        prefix +
        entries.join('; ') +
        (settings.length ? ` [settings: ${settings.join(', ')}]` : '')
      );
    });
    return `${posts.length} post(s): ${items.join('; ')}`;
  },
  deletePost: (a) => `Delete post group ${a?.group ?? '?'} (every channel in the group)`,
  approveDraft: (a) => `Approve draft post ${a?.postId ?? '?'}`,
  reschedulePost: (a) => `Move post ${a?.id ?? '?'} to ${a?.date ?? '?'} (UTC)`,
  commentReply: (a) =>
    `Reply ${a?.commentId ? `to comment ${a.commentId}` : 'as a new comment'} on post ${a?.postId ?? '?'}: ${quote(a?.message)}`,
  mediaStudioGenerate: (a) => {
    const prompt = a?.input?.prompt ?? a?.input?.text;
    return (
      `Generate ${a?.operation ?? 'media'} with ${a?.provider ?? '?'}${a?.model ? `/${a.model}` : ''}` +
      (prompt ? `: ${quote(prompt)}` : '') +
      ' (this starts a paid media job)'
    );
  },
  generateImageTool: (a) =>
    `Generate an image: ${quote(a?.prompt)} (uses AI credits)`,
  generateVideoTool: (a) =>
    `Generate a video: ${quote(a?.prompt)}${a?.imageUrl ? ` from ${a.imageUrl}` : ''} (uses AI credits)`,
  uploadFromUrlTool: (a) =>
    a?.stockId || a?.stockSource
      ? `Import licensed ${a?.stockSource ?? '?'} asset ${a?.stockId ?? '?'} into the media library (uses a content-pack download)`
      : `Upload ${a?.url ?? '?'} into the media library`,
  designerDesign: (a) =>
    `${a?.designId ? `Update design ${a.designId}` : `Create a design${a?.templateId ? ` from template ${a.templateId}` : ''}`}` +
    (a?.name ? ` named ${quote(a.name)}` : ''),
  campaignCreate: (a) =>
    `Create campaign ${quote(a?.name)}` +
    (a?.startDate || a?.endDate ? ` (${a?.startDate ?? '…'} → ${a?.endDate ?? '…'})` : ''),
  campaignUpdate: (a) => {
    const fields = Object.entries(a ?? {})
      .filter(([k, v]) => k !== 'id' && v !== undefined && v !== null)
      .map(([k, v]) => `${k}=${stripHtml(formatValue(v))}`);
    return `Update campaign ${a?.id ?? '?'}: ${fields.join(', ') || 'no changes'}`;
  },
  campaignTag: (a) =>
    `${a?.action === 'untag' ? 'Untag' : 'Tag'} ${a?.entityType ?? 'item'} ${a?.entityId ?? '?'} ` +
    `${a?.action === 'untag' ? 'from' : 'to'} campaign ${a?.campaignId ?? '?'}`,
  brandMemoryReindex: () => 'Rebuild the brand memory index (re-embeds all brand content)',
  runGenerator: (a) =>
    `Run the research generator (${a?.format ?? 'post'}, ${a?.tone ?? 'default tone'}${a?.isPicture ? ', with pictures' : ''}) for: ${quote(a?.research)} (uses AI credits)`,
};

export function summarizeToolCall(toolId: string, args: unknown): string {
  const summarizer = SUMMARIZERS[toolId];
  if (summarizer) {
    try {
      return summarizer(args);
    } catch {
      /* fall through to the generic form */
    }
  }
  let json = '';
  try {
    json = JSON.stringify(args ?? {});
  } catch {
    json = '{}';
  }
  return `Run ${toolId} with ${json}`;
}
