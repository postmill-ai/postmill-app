# Campaigns

Campaigns are org-scoped command centers for organising, planning, and reporting on a set of related social posts. A campaign groups posts together with goals, drafts, and a shareable report, and can tag related channels, files, brands, VPNs, AI providers, storage providers, post templates, and signatures.

## Creating a Campaign

1. Navigate to **Campaigns** (`/campaigns`).
2. Click **New** (or choose **New campaign** from the header **+** create menu).
3. Fill in the **New Campaign** form (details on the left, goals on the right; everything, including the name, can be changed later):
   - **Name** — a descriptive name (e.g. "Summer Product Launch").
   - **Brand** (optional) — links the campaign to a brand. Choosing a brand fills **Client** with the brand's name.
   - **Client (optional)** / **Project (optional)** — free-text labels for internal tracking.
   - **Description** (optional) — a short summary.
   - **Starts** / **Ends** (optional) — the campaign's dates (days only, no time).
   - **Tags** (optional) — a list of strings shown read-only on the dashboard header.
   - **Color on the calendar** — tints campaign cards in the schedule and the report header.
   - **Track link clicks from this campaign** — when enabled, links in campaign posts receive `utm_campaign`, `utm_source`, and `utm_medium` before short-linking.
   - **Goals** (optional) — **+ Add goal**, then pick a **Goal type** and **Target**. Each goal type has a short explanation. The types are Views, Reach, Likes, Comments, Shares, Saves, Link clicks (clicks on tracked short links), New followers (net follower growth across the campaign's channels), Engagement rate, Video views, and Posts published (drafts and scheduled posts are not counted). Progress appears on the dashboard.

Existing campaigns appear as cards with post count, engagement totals, and the linked brand; the filter bar can narrow the list by brand. Creating and copying a campaign needs `posts:create`, editing and archiving need `posts:update`, and deleting needs `posts:delete`; the matching buttons are hidden from members without them. With no campaigns yet, the page shows **Create your first campaign**; when filters hide every campaign it offers **Clear filters**.

## Campaign Dashboard

Click a campaign card to open its dashboard at `/campaigns/:id`. The page is organised into a header and six tabs; the selected tab (and any Posts filter or Settings section) is kept in the URL, so reloads and shared links reopen the same view.

- **Header** — name, dates, status, colour, a **Share report** button, a **New post** button that opens the composer with the campaign preselected, and an actions menu (Edit, Copy, Replies, Archive/Unarchive, Delete Share, Download CSV, Download PDF, Delete).

### Tabbed sections

- **Overview** — goal-first KPI cards (each goal shows its current value, target, and progress), the remaining views, likes, replies, and clicks totals, Draft/Scheduled/Published counts that open the matching Posts filter, the [analytics section](#campaign-analytics), an **Up next** list of scheduled posts, and the **Latest team note**. The **Replies** KPI (and a `comments` goal) counts the campaign's synced, replyable comments — not the platform-reported engagement total.
- **Posts** — all campaign posts with engagement, filtered by **All**, **Draft**, **In review**, **Scheduled**, or **Published**. The Draft and In review filters show the draft-approval workspace (see [below](#planning-workspace-and-draft-approval)).
- **Files** — campaign-tagged files rendered in a `/files`-style grid. Upload new files directly into the campaign, preview them, remove the tag, open a file in the Designer, or start a new post draft preloaded with the file.
- **Team notes** — the internal discussion thread (see [Discussion](#discussion)).
- **Activity** — a changelog of recent actions such as added tags, copies, approvals, client reviews, and promotions.
- **Settings** — three sections:
  - **Channels** — the deduplicated set of channels the campaign's posts publish to, plus explicitly tagged `INTEGRATION` items. Each channel shows its provider icon, name, and post count. Use **Add channel**, or **Invite Client** from the menu; connecting a channel from here automatically tags it to the campaign.
  - **Post Templates** — tagged set/template items.
  - **Tagged Items** — remaining entity types: brands, signatures, VPNs, LLMs, and storage providers. VPNs, LLMs, and storage providers are shown only to admins.

Older links to the former tabs still work: `?tab=channels`, `templates`, and `items` open the matching Settings section, `drafts` and `planning` open the Posts tab's Draft and In review filters, and `comments` opens the Inbox filtered to the campaign.

## Campaign Analytics

The **Performance** section on the Overview tab shows how the campaign is performing, scoped to the posts that belong to it, and labels the exact date range it covers:

- **Trend chart** — a headline metric over the campaign's date range.
- **Per-channel breakdown** — engagement split across the channels the campaign publishes to.

Campaign analytics are **post-scoped** — they aggregate only the campaign's posts, so channel-level metrics like followers (which belong to the channel, not the post) are not included. The default window is the campaign's start→end dates. The same trend and per-channel breakdown also appear on the [shareable public report](#reports-and-public-share) when analytics are available.

## Campaign Replies (Comments)

Choose **Replies** from the dashboard header's actions menu to open the Inbox (`/replies`) filtered to the campaign's posts. Replying, liking, assigning, status changes, and bulk actions work as described in [Social Comments](./social-comments.md).

Replies are posted to the live platform, so a channel must support comment replies for the action to succeed.

## Discussion

The **Team notes** tab holds the **Discussion** thread — an internal, team-only thread for talking *about* the campaign, separate from the platform replies above (which sync from your social posts). Nothing here is ever published or shown on a public report. The Overview tab shows the latest note.

- Write with a **rich-text editor**: bold, italic, underline, strike, headings, bullet/numbered lists, links, and emoji.
- **Embed media** — click the image button to pick a photo or video from your media library and drop it right into the note.
- **@mention** a teammate to notify them (respecting their notification preferences).
- **React** with emoji, **reply** to a note (one level of threading), **pin** an important note to the top, or **resolve** one to grey it out once it's handled.
- **Edit or delete** your own notes; each note shows the author, avatar, and how long ago it was posted (with an "edited" marker when changed).

## Planning Workspace and Draft Approval

Drafts created inside a campaign start with approval status **Pending**. A draft must be marked **Approved** before it can be promoted to the real publishing schedule. Manage them from the Posts tab's **Draft** filter (all drafts) or **In review** filter (pending drafts only):

- **Approve / Reject** per draft, or in bulk via row selection.
- **Promote** moves approved drafts from `DRAFT` to `QUEUE`. A draft whose date has passed, or whose content does not meet the channel's requirements (settings, required media, length), stays a draft, and the workspace shows why. Promote a single draft from its row actions, or promote many selected drafts with the bulk **Promote N** button.
- Rejected drafts stay in the workspace and can be approved later.
- If the campaign's posts are shared through a calendar client link with approvals turned on (see [Calendar & Posts](./calendar.md#sharing-with-clients)), the client can approve a pending draft or request changes on it. This sets the draft to Approved or Rejected and records the client's name in Activity; it never promotes or schedules the post.

## Copy / Clone a Campaign

Use **Copy** on the dashboard header or campaign card to clone a campaign:

- Choose a name for the clone.
- **Shift dates by 1 month** optionally moves the campaign dates and cloned draft publish dates.
- **Reset schedule to now** drafts the clones for "now" instead of shifting.
- The clone re-tags all non-post items and copies only **draft** posts; published or scheduled posts are not duplicated.

## Reports and Public Share

From the dashboard or `/campaigns/:id/report`:

- **Download CSV** or **Download PDF** (server-side rendered).
- **Share link** — **Share report** enables a public, read-only report at `/share/campaign/:token` (clicking it again copies the link; **Delete Share** in the actions menu turns it off). The link exposes only campaign name/dates, KPIs, goals, post titles/content/metrics, channel breakdown, and tagged-item names — no credentials, config, or internal ids. Disable sharing at any time.

## Composer and Bulk Import

- **New post** on the campaign dashboard opens the composer with the campaign preselected; the post records `campaignId`. A published post's campaign can be changed later from its detail view on the calendar.
- Bulk import accepts a `campaign_id` column; a problem with a row's campaign value is reported in that row's results and does not block the rest of the import. See [Bulk Import](./bulk-import.md).

## Media and Comments Grouping

Campaign-aware filters derive through the post's `campaignId`: the [Media Library](./media-library.md) groups a campaign's uploads, and the Inbox can be filtered to a campaign (the dashboard's **Replies** action opens it that way).

## Purging Old Tags

A daily cron (`campaign-tag-purge`) deletes a finished campaign's tagged items `CAMPAIGN_PURGE_DAYS` (default 30) after its `endDate`. Ongoing campaigns with no end date are never purged.

> Verified against v1.7.0
