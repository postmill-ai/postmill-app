# Composer

The composer is Postmill's post creation and scheduling interface. It supports multi-channel
publishing with platform-specific editing, media attachment, polls, first comments, short links,
per-channel overrides, and a preflight validation panel.

## Opening the Composer

The composer lives on dedicated pages:

- **`/posts/post`** — create a new post. **New post** in the header **+** create menu navigates
  here; clicking a calendar slot prefills the slot's date and time (in your timezone).
- **`/posts/post/<post-id>`** — edit an existing post. The edit action on a calendar card
  opens this page. If the post has been deleted or you no longer have access to it, the page
  shows **Post not found** with a **Back to posts** button instead of an empty screen.

Create and edit share the same composer form.

## Channel Multi-Select

The top section shows the channels selected for this post as tiles: an **All channels** tile, then
one tile per channel with the platform logo and the account avatar as a badge. Use **+** (**Add
channels**) or **Edit channels** to open the channel picker below the tiles, where you can search,
**Select all**, or **Clear**, then confirm with **Done** (**Cancel** discards the change). Removing
a channel from the post asks for confirmation; it never disconnects the channel. A tile whose
settings need attention is flagged. With many channels selected, up to seven tiles are shown on
desktop (three on mobile) and the rest move into a **⋮** menu; the tile you are editing always stays
visible. The 45 supported providers are:

X, LinkedIn, LinkedIn Page, Reddit, Instagram Business, Instagram Standalone, Facebook Page,
Threads, YouTube, Google My Business, TikTok, Pinterest, Dribbble, Discord, Slack, Kick, Twitch,
Mastodon, Bluesky, Lemmy, Farcaster, Telegram, Nostr, VK, Medium, Dev.to, Hashnode, WordPress,
ListMonk, Moltbook, Whop, Skool, MeWe, Tumblr, Pixelfed, PeerTube, GoToSocial, Akkoma, Friendica,
Misskey, Sharkey, LINE, Matrix, Discourse, Odysee.

## Text Editor

The main text area accepts rich content. Each provider defines its editor type — most use the
`normal` editor, which supports plain text with optional AI generation. The editor adapts to each
platform's content model:

- **Short-form platforms** (X, Bluesky, Mastodon) show character counts and enforce per-platform
  limits.
- **Long-form platforms** (LinkedIn, Medium, Dev.to, Hashnode, WordPress) provide full rich-text
  editing.
- **Chat platforms** (Discord, Slack, Telegram) strip HTML to plain text on publish.

The editor's character counter shows the count against each channel's limit. Its arrow
button (**Details** for one channel, or **+N** for more channels in the All channels view) opens the
full per-channel counts and warnings, such as an empty post or links that a platform will remove.
It opens by click, tap, or keyboard, and Escape closes it.

The **Aa Text style** menu applies bold, italic, bold italic, script, small caps, monospace,
underline, or strikethrough to selected text (or **Normal text** to clear it). Styles are converted
to Unicode letters where a platform has no native formatting, so use them sparingly: screen
readers may skip styled letters.

The **Hashtags** popover adds hashtags you type, inserts saved hashtag sets for the selected brand,
and can **Move to first comment** to move the post's trailing hashtags into the first comment.

AI tools are integrated into the composer toolbar — see [AI Tools](./ai-tools.md) for details on
generation, linting, and hashtag suggestions.

## Media Attachment

Drag and drop files into the upload area, or click to browse your media library. Postmill
validates:

- **Max media count per platform**: Ranges from 0 (text-only platforms like Kick, Twitch, Nostr)
  to 20 (LinkedIn).
- **File format compatibility**: Video support varies by platform — consult the
  [Supported Channels](./supported-channels.md) matrix.
- **File size limits**: Enforced per platform.

Attached media appear as numbered thumbnails. Each one's remove button appears on hover or keyboard
focus, and is always shown on touch devices. Drag a
thumbnail to reorder it; on platforms that use one, the first item is labelled **Cover**. Each
thumbnail's menu offers Move left / Move right, **Make it the cover**, **Edit in Designer**, **Media
Settings**, and **Remove**, and **View** opens an in-app media viewer with alt text, crop, replace,
and remove actions. Uploads into the post show a progress bar; uploads in the media picker also show
per-file progress with Cancel and Retry.

When you attach an image exported from the [Designer](./media/designer.md), the composer shows a
**Postmill design** card and uses the design's matching format for each selected platform (for
example a Story format for a story). **Change format** picks a different format of the same design
for one channel, and a platform the design has no format for is listed with an **Add {platform}
format** shortcut.

## Scheduling

### Date/Time Picker

Choose **Post now** or **Schedule** in the footer. In **Schedule** mode, select a date and time for
publication. The picker uses a calendar widget and time dropdown. The time is displayed and edited
**in your timezone**, with the zone shown beside it, and saved as UTC (the picker is timezone-aware
end-to-end, including dates prefilled from a calendar slot). When you open the composer from a
calendar set to a client time zone, the picker uses that zone and also shows the time in yours
("your time"); see [Client time zones](./calendar.md#client-time-zones).

**Best time** (Schedule mode) suggests upcoming slots from how your published posts on the selected
channels have performed; it does not need an AI provider. With too little history it shows **Not
enough data yet**.

### Brand Picker

If your organisation has [brands](./settings.md#brand-studio) configured, a brand picker in the
composer selects which brand voice AI generation uses for this post. Leaving it unset uses the
organisation's default brand.

### Scheduling Options

- **Post now**: In Post now mode, the primary button sends the post immediately.
- **Schedule post**: In Schedule mode, queues the post for the selected date/time (the button reads
  **Update** for an already-scheduled post).
- **Save draft**: Saves the post without scheduling it. A draft can be saved without a channel, and
  a new draft whose date you did not pick is saved without a date (it appears under **Drafts without
  a date** on the [calendar](./calendar.md#drafts-without-a-date)). Scheduling such a draft asks you
  to choose a date first. The **⋮** menu next to it offers **Save as Template**.

The footer also holds **Tags**, **Color on the calendar**, and the repeat control. On laptop-sized
or short screens these move into a **More** menu (**Tags**, **Post color**, **Repeat Post
Every...**) so the footer stays on one row.

## Per-Channel Overrides

By default, the composer edits content in **Global** mode (the **All channels** tile): one text and
media set is applied to all selected channels. Select a channel's tile to see its text, which uses
the same text as All channels until you click **Customize for {platform}**; the channel then gets its
own content and media. This is useful when a platform needs a different caption, image crop, or
media count. **Back to global** discards the customisation. The selected channel's platform
settings appear below the editor.

- Select a channel's tile to edit its customised version.
- Deselecting a channel discards its internal customisations.
- In edit mode, existing per-channel content is loaded into the internal values for that channel.

## First Comment

The first-comment feature auto-posts an additional comment immediately after the main post is
published. This is commonly used for:

- X: Posting a follow-up thread or link in the first reply.
- LinkedIn: Adding a call-to-action comment.
- Threads/Bluesky: Appending context that exceeded the character limit.

### Capability Gating

The first-comment textarea only appears when all selected channels support the feature.

### Behavior

- **Idempotent**: Once a first comment is posted, the `firstCommentPostedAt` timestamp is
  recorded. Retries or workflow replays of that occurrence will not double-post. A recurring post
  posts its first comment on **each** occurrence; a marker from an earlier occurrence does not
  suppress a later one.
- **Non-fatal**: If the first comment fails to post, the main post remains published. You receive
  an in-app notification about the failure.
- The first comment is posted only after the main post publishes successfully.

### Follow-up Comments

Follow-up comments (or thread posts) added below the main post each have a delay control: **Right
after**, a preset from 5 minutes to 2 hours, or **Custom…** up to 24 hours. Each row shows its
active delay. In the All channels view, a note lists any selected platforms that do not accept
comments from Postmill.

## Polls

Poll posts are supported on three providers: **X**, **LinkedIn**, and **LinkedIn Page**.

### Creating a Poll

When all selected channels support polls, the poll options panel appears below the text editor:

- **Options**: Enter 2 to 4 poll choices. Each option field has a character limit enforced by the
  platform.
- **Duration**: Set how long the poll stays open (e.g., 1 day, 3 days, 7 days).

### Validation

Polls are validated both client-side (in the preflight panel) and server-side before publishing.
Validation checks:

- Minimum 2 options, maximum 4 options.
- Option length within platform limits.
- Duration within allowed range.

If a poll is requested but a selected channel does not support it, the preflight panel shows a
blocker and the post cannot be published to that channel.

## Short Links

A footer pill controls whether URLs in the post are shortened:

- **No short links** — URLs are published unchanged.
- **Active provider** — if your org has a configured short-link provider, selecting it shortens
  links in the published post and activates that provider org-wide. The pill shows the provider
  name or custom domain.
- **Connect short-link** — if no provider is configured, the pill is a shortcut to
  [Settings → Shortlinks](./settings.md#shortlinks-tab).

The short-link choice is applied per post in the composer. No global ASK/YES/NO preference is
stored in Settings.

## Preflight Panel

Before publishing, the inline **Before you post** checklist runs validation checks across all
selected channels as you edit. Checks are grouped as **Good to check** (warnings — informational,
do not block publishing) or **Fix before posting** (blockers — publishing is prevented until
resolved). Identical findings are grouped by platform, and most have a fix action (for example
open settings, add a description, review media, or edit the caption).

### Character Limits

Each platform has a character limit. The preflight panel shows:
- Current character count per channel
- Whether the content exceeds the limit
- The excess amount if over the limit

### Alt Text

Alt text is supported on platforms with `altText: true`: Slack, Mastodon, Bluesky, Tumblr,
Pixelfed, GoToSocial, Akkoma, Friendica, Misskey, Sharkey, Matrix, and Discourse. The preflight panel warns if you attach images to these platforms without providing alt
text. You can add alt text per image in the media attachment section.

### Media Format Compatibility

Channels that do not support video (`video: false`) show a warning if a video is attached. The
preflight panel lists which channels accept each media type.

### Link Validation

URLs in post content are validated for reachability. Broken links generate a warning.

### AI Compliance Checks

If AI governance is configured, the preflight panel runs compliance checks on AI-generated
content, flagging potential issues with brand guidelines, prohibited keywords, or content policy
violations.

## Unsupported Controls

Controls that are not supported by all selected channels are hidden. For example:

- If you select X (supports polls) and LinkedIn (supports polls), the poll panel is visible.
- If you also select Facebook (does not support polls), the poll panel is hidden and the preflight
  panel notes the incompatibility.
- The first-comment textarea and poll options follow the same capability-gating logic.

For the full capability matrix, see [Supported Channels](./supported-channels.md).

## Bulk Import

You can import multiple posts at once via CSV. Each row is validated and created individually,
and per-row successes, warnings, and errors are reported. Failed rows do not block successful rows. See [Bulk Import](./bulk-import.md)
for details.

> Verified against v1.7.0
