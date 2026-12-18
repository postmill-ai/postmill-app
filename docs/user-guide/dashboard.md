# Dashboard

The **Dashboard** (`/dashboard`) is the post-login landing page. It is designed as a command center that answers "what needs my attention now?" first and shows performance second.

> Verified against v2.0.0

## Layout

The page is a single responsive column of cards:

1. **Daily Brief** — on-demand AI summary of yesterday's performance, today's schedule, and recommended next actions (collapsed by default; only visible when your org has an active AI provider).
2. **Setup Checklist** — for new orgs: connect AI, media, storage, channels, create a first post, invite a team member. Dismissed automatically when all steps are complete.
3. **Needs Attention** — priority feed of issues across your org.
4. **Your channels** — each connected channel with its platform icon, account name, and connection
   state (Connected, Disabled, Setup incomplete, or Reconnect), plus a **Manage** link. Members who
   can add channels (`channels:create`) also get **Add Channel** and **Reconnect**.
5. **Next 7 Days** — a scrollable day-by-day schedule with gap-fill shortcuts and previous/next
   controls.
6. **At a Glance** — KPI tiles (published, scheduled, engagement, unread replies, channels).
7. **7-Day Engagement** — a chart of your primary engagement metric over the last 7 days.
8. **Inbox** — unread comments that need replies, with the true unread total. When nothing is
   unread it shows **No unread comments** and an **Open inbox** button.
9. **Active Campaigns** — running campaigns with post-state counts and goal progress.
10. **Media Queue** — in-flight and recently failed AI-media jobs.
11. **Usage & Budget** — plan usage for posts, channels, team members, competitors, webhooks, and
    brand kits (when billing is enabled), plus AI spend: monthly and daily totals with the
    remaining budget, and spend by provider. AI spend is month to date and today, in UTC.
12. **Recommendations** — top analytics-driven actions from the Insights engine.

On desktop the cards sit in a 12-column grid; on mobile they stack in the same priority order.

An empty card (for example **No upcoming posts**, **No media jobs**, or **No recommendations yet**)
explains what will appear there and offers the next step you have permission for: **Connect a
channel** when none is connected, **Create your first post** when nothing has been posted yet, or
the card's own action. Until a channel and a first post exist, the Inbox card offers those steps
instead of **Open inbox**.

If your workspace's first-run setup is not finished and you are not an owner or admin, a note at the
top says that your workspace owner or an admin still needs to finish setup.

## Customizing the dashboard

Click the **gear icon** in the header to show or hide sections. Your choices are saved in this browser's `localStorage` (`dashboard_prefs`), so they persist across reloads but are per-device for now.

Sections you do not have permission for are hidden automatically and do not appear in the Customize list.

## Attention feed

The feed groups signals into three severity levels:

- **Critical** — failed posts, channel health issues, budget overruns.
- **Warning** — pending draft approvals, unread comments, schedule gaps, failed media jobs, analytics anomalies.
- **Info** — anything else that needs a look.

Each row links to the relevant surface:

| Signal | Link |
|---|---|
| Failed posts | Posts list, with per-post **Retry** |
| Channel health | Settings → Channels |
| Pending approvals | Campaigns |
| Unread comments | Inbox |
| Schedule gaps | Composer pre-filled for the gap day |
| Budget | Billing |
| Failed media jobs | Media |
| Analytics anomalies | Analytics → Insights |

When everything is healthy, the feed shows an **All clear** state.

## Daily Brief

The brief is generated on demand by clicking **Daily Brief** in the header. It is cached per calendar day for everyone in your org with the same permissions and timezone, so repeated clicks return the same result until midnight local time. People with different permissions or timezones get their own brief, built only from data their role can see and their local schedule.

- Requires an active AI provider and the `analytics:read` permission.
- Generation checks the org's AI budget; if the cap is exceeded you will see a 429 message.
- If AI is not configured for your org, the brief card is hidden entirely.

## RBAC and data visibility

Dashboard data is filtered server-side by your effective permissions. If you do not have `billing:read`, the Usage & Budget widget receives no data; if you do not have `media:read`, the Media Queue is omitted. The frontend hides the matching cards so the layout never shows empty permission-gated holes.

## Related pages

- [Analytics](./analytics.md)
- [Campaigns](./campaigns.md)
- [Comment inbox](./social-comments.md)
- [Media library](./media-library.md)
