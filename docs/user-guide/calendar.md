# Calendar & Posts

The Calendar & Posts page (`/posts`) is your primary workspace for viewing, managing, and scheduling
social media posts. It provides a visual timeline of all your content across channels.

## Views

The schedule supports three view modes, switched with the **Day** / **Week** / **Month** tabs in the
header (on narrow screens, from the **Window** group in the **Filter** drawer):

### Month View

A traditional month grid. Each day cell shows up to 3 post cards with the channel icon and a
content preview. Days with more posts display a "+ Show more (N)" link. Navigate between months with
the arrow buttons or jump to a specific month via the date picker.

### Week View

A horizontal week layout with time-of-day columns. Posts are positioned vertically according to
their scheduled time, giving you a clear picture of publishing density throughout each day. Drag
posts vertically to reschedule them within the day (see [Rescheduling by drag](#rescheduling-by-drag)).

### Day View

A single-day detailed view showing all posts scheduled for that day. Posts are listed in
chronological order with full content previews. The day view is ideal for reviewing the day's
publishing plan at a glance.

## Navigation

- **Arrow buttons** move forward/backward by one unit (month, week, or day depending on active
  view), and the **Today** button returns to the current date. Both sit in the header on desktop and
  in the **Filter** drawer's **Timeframe** group on every screen size.
- **Custom** (in the **Filter** drawer) picks an arbitrary date range.
- **Channel**, **campaign**, and **status** dropdowns below the header (desktop) narrow the
  schedule. The **Filter** drawer holds the same filters plus more (engagement, tags, platform,
  media, creation method, approval, recurring posts, unread replies, and content search); applied
  filters show as removable chips.
- The calendar/list toggle (next to **Filter**) switches between the grid and a paginated list.
- The **Calendar time** button (shown when you have brands) sets the time zone the calendar uses
  (see [Timezone Handling](#timezone-handling)).
- **Pause all posts** stops all publishing for the organisation (see
  [Pausing all posts](#pausing-all-posts)).
- **Share with client** opens the client-link dialog (see [Sharing with clients](#sharing-with-clients)).
- The legend below the calendar lists **Draft**, **No campaign**, and each campaign with its colour.
  Click an entry to show only drafts or only that campaign; click it again to clear the filter.

When the current view has no posts, the page explains what the calendar is for and offers the next
step (**Connect a channel**, **Create your first post**, or **Create a post**). When filters hide
every post it reads **Nothing matches these filters** with **Clear filters**. Actions you lack
permission for are not shown: without `posts:create` you cannot open the composer from a slot, and
without `posts:update` you cannot drag posts.

## Card Anatomy

Each post card on the schedule provides at-a-glance information. A post sent to several channels at
the same time appears as **one card** for the whole group rather than one card per channel.

### Status

The card's coloured header band starts with a status chip (a coloured dot and a label) followed by
the post's tag names. A grouped card shows the most urgent status among its channels, in this order:
Failed, In review, Publishing, Scheduled, Draft, Published.

- **Scheduled** (blue dot): The post is queued and will publish at the scheduled time.
- **Publishing** (pulsing blue dot): The post is being published now.
- **Published** (green dot): The post has been successfully published. The card is slightly faded
  and cannot be dragged; hovering or focusing it shows "Already published. It can't be moved." with
  **View on {platform}** (when the platform link is known) and **Duplicate**.
- **Draft** (amber dot, dashed amber outline): The post is saved as a draft and not yet scheduled.
  A draft whose date has passed is greyed out and shows "Never posted · pick a new date" with a
  **Pick a new date** button that opens the composer.
- **In review** (amber dot): A campaign draft waiting for approval.
- **Failed** (red dot, red ring): The post failed to publish. An error badge with a "!" icon
  appears; hover to see the error message. The card also shows the error with a **Retry** button,
  plus **Reconnect** when the channel needs to be reconnected.
- **Paused** (header label, greyed card): Shown on scheduled posts while posting is paused (see
  [Pausing all posts](#pausing-all-posts)).
- **Unread comments** (red badge, top-right): Shows the count of unread social comments on this
  post.

If the post belongs to a campaign with a colour, a thin strip in that colour sits above the header
band and the campaign name appears under the content.

### Content Preview

The body of the card displays up to three lines of the post content. HTML formatting is stripped
for readability. Posts with no content show "no content."

### Channel Indicator

The top row of the card body shows the platform icon of every channel in the group, followed by
the platform names; a grouped card also shows the channel count (for example "3 channels"). Hover a
platform icon to see that channel's own status and any error. A single-channel card adds a row with
the account avatar, channel name, and handle. A dated draft saved without a channel shows **No
channel**.

### Stats Footer

Published posts display a footer row with performance metrics:

- **Views** (eye icon)
- **Likes** (heart icon)
- **Replies** (speech bubble icon)

Numbers are formatted compactly (e.g., 1.2K, 3.4M). Metrics are sourced from
`PostAnalyticsSnapshot` when available; if no snapshot exists yet (e.g., a just-published post), a
live-fallback enrich provides the latest data from the platform.

Card stats (views/likes/comments) populate from collected analytics snapshots; for very recent
posts or instances without background jobs configured, stats are fetched live on a best-effort
basis and may lag.

### Post Time

In the list view and on mobile, the post's scheduled time is shown on the right side of the card's
header band (12h or 24h format depending on your locale). When the calendar uses a client time zone,
every card shows the time in that zone with "your time" underneath.

### Post Actions Menu

The **⋮** button on the card's header band opens the post actions menu:

- **Edit Post**: Opens the post edit page at `/posts/post/<post-id>` (not offered for published
  posts)
- **Duplicate Post** (**Duplicate as new post** for a published post): Creates a copy of the post
- **View on {platform}**: Opens the published post on the platform, when its link is known
- **Statistics**: Opens the post's statistics (or **Link to published post** when the platform
  post could not be found)
- **Copy debug JSON**: Copies post data for debugging (super-admins only)
- **Change color**: Sets the card's header colour. Without a post colour, the card uses the
  campaign's colour, then the first tag's colour.
- **Delete from platforms too**: Shown for a published group (to members with `posts:delete`).
  See [Deleting published posts](#deleting-published-posts).
- **Delete Post**: Removes the post from the schedule. For a published post this reads **Remove
  from Postmill only** — the post stays live on the platform.

### Rescheduling by Drag

Drag a card to another slot to move it; a grouped card moves all of its channels. Published and
imported cards cannot be dragged, and a post that is currently publishing cannot be rescheduled. Dropping a scheduled post whose time has already passed
asks whether to **Just update the post details** (change the date only) or **Reschedule the post**.

### Drafts Without a Date

Drafts saved without a date are listed above the calendar under **Drafts without a date**. Drag one
onto the calendar to give it a time.

## Post Detail Modal

Clicking the **card body** (not the top strip) opens the post detail modal, which provides a
comprehensive view of a single post:

### KPI Header

The header displays key performance indicators sourced from `/public/v1/analytics/post/:postId`:

- Total views, likes, and comments across all channels
- Per-channel breakdown
- Engagement rate

If no analytics snapshot exists for the post (e.g., it was just published), the system falls back
to live platform data where available.

### Full Post Thread

The modal displays the complete post content and any threaded replies using `getPostsRecursively`.
This is especially useful for X threads, Reddit text posts, or multi-part content.

### Published and Failed Posts

For a published post the modal marks the time, channel, and media as **Posted · locked**; to change
the caption, edit it on the platform. You can still change its campaign and tags (**Save details**)
and add internal notes, open it with **View on {platform}**, or use **Duplicate as new post** —
the published original stays unchanged. The analytics header reads **Results so far** and, when known,
when the numbers were last updated. A failed post offers **Retry**, and **Reconnect** when its channel
needs it.

### Drafts

For a draft the modal replaces analytics and replies with a **Schedule** panel: the draft's date (or
"No date yet · pick a date and time"), a date picker, and **Best time**, which loads suggested times
for the channel on request. A campaign draft also shows an **Approval** panel with **Approve** and
**Reject**; a draft that still needs approval must be approved before it can be scheduled.
**Schedule** is disabled while the selected date is in the past; pick a future date first. If the
channel's checks fail, the draft stays a draft and the error is shown. The footer has **Edit draft**
and **Schedule**. Changing the date, approving, and scheduling require `posts:update`. The post ID and
group are available from **Copy post ID (for support)** in the **⋮** menu.

### Imported Posts

Posts imported from a channel (see [Imported posts](#imported-posts)) carry an **Imported** badge.
Their content, date, colour, and channel cannot be changed in Postmill and they cannot be deleted
from the calendar; you can still **Duplicate as new post**, change their campaign, **Edit tags**,
and add internal notes.

### Comments Section

A comments panel shows social comments received on the post, with reply and like actions available
for platforms that support them. Unread comments are highlighted. See [Social Comments](./social-comments.md) for
details on the unified comments inbox.

## Imported Posts

When you connect or reconnect an X, Threads, Bluesky, or Mastodon-compatible channel (Mastodon,
GoToSocial, Akkoma, Friendica), Postmill imports up to 50 of the account's own posts from the last
30 days in the background. They appear on the calendar as published posts with an **Imported**
badge. Importing never publishes anything, and a post already in Postmill is not imported twice.
Media previews load from the platform; no files are copied into your media library.

## Deleting Published Posts

**Delete from platforms too** (card or detail **⋮** menu, `posts:delete`) opens a confirmation that
lists each channel of the group as **Supported** or **Unavailable**. **Delete everywhere** deletes
the post on every platform and then removes it from Postmill. If some platforms fail, the post stays
in Postmill and **Retry failed deletions** tries the failed channels again; successful deletions
cannot be undone. When a channel does not support deletion, use **Remove from Postmill only**.
A Telegram album published before Postmill recorded every message ID is deleted partially: the
stored message is removed and Postmill asks you to remove the remaining photos or videos in
Telegram. Analytics and comments already collected are kept.

Deletion is supported for X, LinkedIn, LinkedIn Page, Facebook, Threads, Reddit, YouTube, Google
My Business, Pinterest, Mastodon, GoToSocial, Akkoma, Friendica, Misskey, Sharkey, Bluesky, Lemmy,
VK, Discord, Slack, Telegram, Tumblr, WordPress, Pixelfed, and PeerTube.

## Pausing All Posts

**Pause all posts** in the calendar header (owners, admins, and editors; it needs `posts:manage`)
asks for confirmation with the number of scheduled posts and channels, then stops all publishing
for the organisation. Posts that are already published stay up, but their scheduled follow-ups
(first comments, delayed comments, and plugs) wait until posting resumes, and repeating posts don't
schedule their next run while paused. While paused, a
banner shows when posting was paused, by whom, and how many scheduled posts are on hold; scheduled
cards are greyed out and marked **Paused**. Owners and admins receive a notification when posting
is paused or resumed.

**Resume posting** on the banner restarts publishing for posts still in the future. Posts whose time
passed during the pause are not published automatically: a **Missed while paused** dialog lists
them so you can pick a new date for each (**Reschedule post**, or **Reschedule series** for a
repeating post).

## Sharing with Clients

**Share with client** in the calendar header (shown to members who can update posts; requires a plan
that includes campaigns) creates a link that anyone can open without an account at
`/share/calendar/<token>`. In the dialog:

- **What to share** — **All posts**, **One campaign**, or **One brand**.
- **Expiry date** — defaults to 7 days ahead and can be up to a year out.
- **Allow clients to approve or request changes on posts in review** — optional. When on, a client
  can enter their name and **Approve** or **Request changes** (with an optional note) on a pending
  campaign draft. Approving marks the draft approved but never schedules it; the review shows in the
  post's detail modal and the campaign's Activity.

**Enable client link** creates the link and **Copy Link** copies it. **Disable link** cuts off
access immediately; enabling it again issues a new link. The shared page is a read-only weekly
calendar with post previews.

## Timezone Handling

All dates and times in the schedule respect the timezone configured in your **Profile**
(`/user/me`, from the avatar menu). The `timezones-list` library provides the list of available timezones, and the Day.js
timezone plugin handles all conversions. When you schedule a post for "9:00 AM," it means 9:00 AM
in your configured timezone.

When viewing the schedule, the grid displays dates in your local timezone. The current time
indicator (a red line in week/day views) also follows your timezone. Clicking an empty calendar
slot opens the create-post page (`/posts/post`) with the slot's date and time prefilled in
your timezone; the post is saved in UTC.

### Client time zones

To plan in a client's time zone, open **Calendar time** in the header, pick a **Brand**, and set its
**Time zone** (or **Use my time zone**). The zone is saved on the brand, so it applies to everyone
who selects that brand; only members with `brands:update` can change it. While a client zone is
active, the calendar grid, cards, post details, drag-and-drop, Best time, and the composer's date
picker all use it, and times also show the matching "your time" value. Posts are still saved in
UTC, so the publishing moment does not change.

> Verified against v2.0.0
