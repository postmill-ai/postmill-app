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
- **Share with client** opens the client-link dialog (see [Sharing with clients](#sharing-with-clients)).

## Card Anatomy

Each post card on the schedule provides at-a-glance information:

### Status

The card's coloured header band shows the post's current state:

- **Scheduled** (blue dot): The post is queued and will publish at the scheduled time. The dot
  pulses while the post is publishing.
- **Published** (green **Published** label): The post has been successfully published. The card is
  slightly faded and cannot be dragged; hovering or focusing it shows "Already published. It can't
  be moved." with **View on {platform}** (when the platform link is known) and **Duplicate**.
- **Draft** (**Draft** label, amber dot, dashed amber outline): The post is saved as a draft and not
  yet scheduled. A draft whose date has passed is greyed out and shows "Never posted · pick a new
  date" with a **Pick a new date** button that opens the composer.
- **Error** (red ring): The post failed to publish. An error badge with a "!" icon appears; hover
  to see the error message. The card also shows the error with a **Retry** button, plus
  **Reconnect** when the channel needs to be reconnected.
- **Unread comments** (red badge, top-right): Shows the count of unread social comments on this
  post.

### Content Preview

The body of the card displays a truncated one-line preview of the post content. HTML formatting is
stripped for readability. Posts with no content show "no content."

### Channel Indicator

The top-left of the card body shows the channel icon (e.g., X logo, LinkedIn logo) and the
platform provider icon overlay, so you can identify the target platform at a glance. A dated draft
saved without a channel shows **No channel**.

### Stats Footer

Published posts display a footer row with performance metrics:

- **Views** (eye icon)
- **Likes** (heart icon)
- **Comments** (speech bubble icon)

Numbers are formatted compactly (e.g., 1.2K, 3.4M). Metrics are sourced from
`PostAnalyticsSnapshot` when available; if no snapshot exists yet (e.g., a just-published post), a
live-fallback enrich provides the latest data from the platform.

Card stats (views/likes/comments) populate from collected analytics snapshots; for very recent
posts or instances without background jobs configured, stats are fetched live on a best-effort
basis and may lag.

### Post Time

In day and week views, the post's scheduled time is shown on the right side of the card in your
local timezone (12h or 24h format depending on your locale).

### Post Actions Menu

The **⋮** button on the card's header band opens the post actions menu:

- **Edit Post**: Opens the post edit page at `/posts/post/<post-id>` (not offered for published
  posts)
- **Duplicate Post** (**Duplicate as new post** for a published post): Creates a copy of the post
- **Preview Post**: Opens a live preview of how the post renders
- **View on {platform}**: Opens the published post on the platform, when its link is known
- **Statistics**: Opens the post's statistics (or **Link to published post** when the platform
  post could not be found)
- **Copy debug JSON**: Copies post data for debugging (super-admins only)
- **Change color**: Sets the card's header colour. Without a post colour, the card uses the
  campaign's colour, then the first tag's colour.
- **Delete Post**: Removes the post from the schedule. For a published post this reads **Remove
  from Postmill only** — the post stays live on the platform.

### Rescheduling by Drag

Drag a card to another slot to move it. Published cards cannot be dragged, and a post that is
currently publishing cannot be rescheduled. Dropping a scheduled post whose time has already passed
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

### Comments Section

A comments panel shows social comments received on the post, with reply and like actions available
for platforms that support them. Unread comments are highlighted. See [Social Comments](./social-comments.md) for
details on the unified comments inbox.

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

> Verified against v1.7.0
