/**
 * Human-readable one-liners for outward agent tool calls, shown to a user in a
 * chat app (Slack/Telegram/…) before the action runs. Pure and deterministic:
 * no I/O, so the same call always produces the same text. Channel ids are
 * shown as ids — the model has already listed channel names via
 * integrationList and is instructed to relay this summary in its own words.
 */

const PREVIEW_CHARS = 140;

const stripHtml = (html: unknown): string =>
  String(html ?? '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const preview = (text: unknown, full = false): string => {
  const plain = stripHtml(text);
  return !full && plain.length > PREVIEW_CHARS
    ? `${plain.slice(0, PREVIEW_CHARS)}…`
    : plain;
};

const quote = (value: unknown, full = false): string =>
  `"${preview(value, full)}"`;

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

type Summarizer = (args: any, full?: boolean) => string;

const SUMMARIZERS: Record<string, Summarizer> = {
  schedulePostTool: (a, full) => {
    const posts: any[] = Array.isArray(a?.socialPost) ? a.socialPost : [];
    if (!posts.length) return 'Schedule a post (no channels given)';
    const items = posts.map((p) => {
      const prefix =
        `${SCHEDULE_TYPE_WORDS[p?.type] ?? 'Schedule'} on channel ${p?.integrationId ?? '?'}` +
        ` at ${p?.date ?? '?'} (UTC) — `;
      if (full) {
        // The browser approval card is the human's only view of what will be
        // published, so show every body and attachment in full, not a count.
        const entries = (p?.postsAndComments ?? []).map(
          (entry: any, index: number) => {
            const attachments = (entry?.attachments ?? []).map((url: any) =>
              String(url),
            );
            return (
              `${index === 0 ? 'post' : `comment ${index}`}: ${quote(entry?.content, true)}` +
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
      }
      const first = p?.postsAndComments?.[0];
      const attachments = first?.attachments?.length ?? 0;
      const comments = Math.max((p?.postsAndComments?.length ?? 1) - 1, 0);
      return (
        prefix +
        quote(first?.content) +
        (attachments ? `, ${attachments} attachment(s)` : '') +
        (comments ? `, ${comments} comment(s)` : '')
      );
    });
    return `${posts.length} post(s): ${items.join('; ')}`;
  },
  deletePost: (a) => `Delete post group ${a?.group ?? '?'} (every channel in the group)`,
  approveDraft: (a) => `Approve draft post ${a?.postId ?? '?'}`,
  reschedulePost: (a) => `Move post ${a?.id ?? '?'} to ${a?.date ?? '?'} (UTC)`,
  commentReply: (a, full) =>
    `Reply ${a?.commentId ? `to comment ${a.commentId}` : 'as a new comment'} on post ${a?.postId ?? '?'}: ${quote(a?.message, full)}`,
  mediaStudioGenerate: (a, full) => {
    const prompt = a?.input?.prompt ?? a?.input?.text;
    return (
      `Generate ${a?.operation ?? 'media'} with ${a?.provider ?? '?'}${a?.model ? `/${a.model}` : ''}` +
      (prompt ? `: ${quote(prompt, full)}` : '') +
      ' (this starts a paid media job)'
    );
  },
  generateImageTool: (a, full) =>
    `Generate an image: ${quote(a?.prompt, full)} (uses AI credits)`,
  generateVideoTool: (a, full) =>
    `Generate a video: ${quote(a?.prompt, full)}${a?.imageUrl ? ` from ${a.imageUrl}` : ''} (uses AI credits)`,
  uploadFromUrlTool: (a) =>
    a?.stockId || a?.stockSource
      ? `Import licensed ${a?.stockSource ?? '?'} asset ${a?.stockId ?? '?'} into the media library (uses a content-pack download)`
      : `Upload ${a?.url ?? '?'} into the media library`,
  designerDesign: (a, full) =>
    `${a?.designId ? `Update design ${a.designId}` : `Create a design${a?.templateId ? ` from template ${a.templateId}` : ''}`}` +
    (a?.name ? ` named ${quote(a.name, full)}` : ''),
  campaignCreate: (a, full) =>
    `Create campaign ${quote(a?.name, full)}` +
    (a?.startDate || a?.endDate ? ` (${a?.startDate ?? '…'} → ${a?.endDate ?? '…'})` : ''),
  campaignUpdate: (a, full) => {
    const fields = Object.entries(a ?? {})
      .filter(([k, v]) => k !== 'id' && v !== undefined && v !== null)
      .map(([k, v]) => `${k}=${preview(formatValue(v), full)}`);
    return `Update campaign ${a?.id ?? '?'}: ${fields.join(', ') || 'no changes'}`;
  },
  campaignTag: (a) =>
    `${a?.action === 'untag' ? 'Untag' : 'Tag'} ${a?.entityType ?? 'item'} ${a?.entityId ?? '?'} ` +
    `${a?.action === 'untag' ? 'from' : 'to'} campaign ${a?.campaignId ?? '?'}`,
  brandMemoryReindex: () => 'Rebuild the brand memory index (re-embeds all brand content)',
  runGenerator: (a, full) =>
    `Run the research generator (${a?.format ?? 'post'}, ${a?.tone ?? 'default tone'}${a?.isPicture ? ', with pictures' : ''}) for: ${quote(a?.research, full)} (uses AI credits)`,
};

export function summarizeToolCall(
  toolId: string,
  args: unknown,
  options?: { full?: boolean },
): string {
  const full = options?.full === true;
  const summarizer = SUMMARIZERS[toolId];
  if (summarizer) {
    try {
      return summarizer(args, full);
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
  return `Run ${toolId} with ${!full && json.length > 400 ? `${json.slice(0, 400)}…` : json}`;
}
