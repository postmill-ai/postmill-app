# Analytics

The Analytics dashboard (`/analytics`) provides multi-channel performance metrics, powered by daily
snapshots collected from all connected channels and presented in a unified, filterable dashboard.

## Data Population

Analytics data is collected by a background Inngest function (`analytics-collection` and its per-org/per-channel handlers).
The backend must have `USE_INNGEST=true` and valid Inngest Cloud credentials or a production self-hosted Inngest engine (or
`INNGEST_DEV=1` for local development). The sweep runs once per day, gathering metrics for all connected channels
and storing them as `AnalyticsSnapshot` and `PostAnalyticsSnapshot` records.

Snapshot freshness follows a 24-hour cycle. Data for "today" may be incomplete until the next
sweep.

For setup and operational details, see [Inngest and Cron](../operations-guide/inngest-and-cron.md).
For the underlying API endpoints, see [Analytics API](../developer-docs/analytics-api.md).

## Dashboard Tabs

The analytics page has seven tabs, accessible from the tab bar at the top: **Overview**,
**Channels**, **Posts**, **Insights**, **Links**, **Watchlist**, and **Usage**. (Older
`?tab=best-time` and `?tab=recommendations` deep links still work — they now resolve to the Insights
tab with the matching section selected.)

On a phone the first three tabs stay on screen and the rest move into the **⋮** menu at the end of
the bar, so nothing is cut off. Whichever tab you are on is always one of the ones shown.

### 1. Overview

The landing tab shows high-level KPIs for your organization:

- **Metric tiles**: six primary tiles — **Followers gained**, **Views**, **Reach**,
  **Engagement**, **Link clicks**, and **Posts published**. Each tile combines the matching
  platform metrics, shows a one-line definition, and lists any platform that does not report it
  ("Not reported by …"). **More metrics** reveals secondary tiles such as Comments, Shares, Likes,
  Saves, and Impressions. Click a tile to open its drill-down panel.
- **Period-over-Period Comparison**: Percentage change compared to the previous period of equal
  length (e.g., last 30 days vs. the 30 days before that). Displayed as a green up arrow or red
  down arrow on each tile, labelled with the previous date range; a dash means no comparison is
  available.
- **Channel scope note**: Unless a campaign is selected, totals cover all activity on connected
  channels, including posts made outside Postmill. If some channels could not be refreshed, a warning says so.
- **Anomaly Alerts strip**: When the daily sweep detects an unusual spike or drop, a strip appears
  at the top of the Overview highlighting the affected channel and metric (see
  [Anomaly alerts](#anomaly-alerts) below).
- **Trend chart**: A time-series line chart for the metric chosen in its **Chart metric**
  selector (the first primary metric by default), with the previous period overlaid when comparison
  is on. Click a point to open that day's drill-down.
- **By platform and Channel Comparison**: Horizontal bars for the chart metric per platform, and a
  per-channel comparison bar chart. Click a bar to open that channel on the Channels tab.

Use the date range selector, channel filter, and campaign filter at the top to narrow the view (see
[Filters](#filters)). Overview data is cached in Redis for 60 seconds when the end date is not today.

### 2. Channels

A per-channel breakdown showing:

- **Channel List**: Each connected channel with current follower count, posts this period, and
  engagement total. Channels whose platform does not provide analytics are not listed.
- **Slide-Out Detail Panel**: Click a channel to open a detailed view with per-metric time-series
  charts (followers over time, engagement over time, posts per day).

The Channels and Overview tabs show when the data was last updated (for example "Updated 3 hours
ago"; hover for the exact time in your timezone) and note that numbers are collected once a day and
some platforms report results up to 48 hours late.

### 3. Posts

A sortable, filterable table of the posts published from Postmill. Drafts and failed posts are
excluded; a post published before the selected range still appears, marked **Published earlier**,
when it has metrics collected inside the range.

- **Metric Column Picker**: Choose which metrics to display as columns (views, likes, comments,
  shares, clicks).
- **Time-Series Charts**: Toggle a chart view for any post to see its metrics over time.
- **Sorting**: Sort by any metric column or by publish date, ascending or descending.
- **Pagination**: 25 posts per page on the dashboard (the API defaults to 20, up to 100).

### 4. Insights

The Insights tab contains five sub-tabs: **Best time**, **Recommendations**, **What works**,
**Alerts**, and **Channel health**. Selecting one updates `?section=` in the URL so reloads and
shared links reopen the same view. Without an explicit section, Insights opens the first view that
has data, falling back to Best time when all five are empty.

**Best time** — a day-by-hour heatmap showing when your audience engages most:

- **Heatmap Grid**: Days of the week (rows) vs. hours of the day (columns). Darker cells indicate
  higher average engagement.
- **Best Slots List**: A ranked list of the top time slots (day + hour) with their average
  engagement values and how many posts each is based on.

Only published posts count. Times are shown in your selected timezone, and a slot needs at least
four posts before it is named — otherwise it reads "Not enough data yet".

Use this data to schedule posts during peak engagement windows.

**Recommendations** — action cards that analyze your analytics and suggest improvements:

- **Underperforming Channels**: Channels with declining engagement, with a link to review their
  recent posts.
- **Top Patterns**: Content patterns (post type, time of day, media usage) correlated with high
  engagement.
- **Best-Time Opportunities**: Time slots where your audience is active but you are not publishing.
- **Missing Coverage**: Days of the week or hours where you have no scheduled posts.
- **Comment Backlog**: Channels with unanswered comments, with a link to the comments inbox.

Each card includes a deep link to the relevant view (e.g., clicking "Comment Backlog" opens the
comments inbox filtered to that channel).

**What works** — ranked content-attribute findings that compare post types, timing, and other
patterns with your organization's average engagement. Each finding links back to the related posts.

**Alerts** — the list of detected anomalies (spikes and drops) with the ability to dismiss each one.
**Manage alert rules** lets you add your own rules, written as a sentence: "Tell me when *metric* on
*channel* is at or above / is at or below / goes up by / goes down by *threshold*". Rules are
checked once a day. See [Anomaly alerts](#anomaly-alerts).

**Channel health** — one row per connected channel (including paused channels and channels whose
platform does not support analytics) with a plain status such as **Up to date**, **Not updated for
N days**, **No data collected yet**, **Paused**, **Disconnected: reconnect to resume**, or
**Analytics not supported by** the platform, plus **Data for N of the last 7 days**. A channel that
needs to be reconnected shows **Reconnect**; other channels with analytics show **Refresh now**,
which requires `analytics:update`.

### 5. Links

Short-link click analytics for the org's active short-link provider — total clicks and a click
time-series per shortened link. Empty when no short-link provider is configured (see
[Settings → Shortlinks](settings.md)).

### 6. Watchlist

Competitor tracking, integrated into the dashboard as a tab. Watched accounts are probed during the
daily sweep; the tab lists them and charts each one's follower growth against your own. See
[Watchlist](watchlist.md) for setup and configuration.

### 7. Usage

Plan usage for the current billing cycle (with a **Manage plan** link) and AI spend (with a
**Set budgets** link), including spend by scope and **Spend by Provider**. AI spend covers the
current month to date and today, in UTC. Without billing access the tab asks you to get it from
an admin.

## Filters

The filter bar at the top of the dashboard narrows every tab at once:

- **Date range** — pick the period to analyze. The bar always shows the selected range and, when
  comparison is on, the previous range it is compared with.
- **Channels** — restrict to one or more connected channels (empty = all).
- **Campaign** — scope the dashboard to a single campaign's posts. This is a true server-side
  scope: metrics are aggregated only from the posts that belong to the selected campaign.

  When a campaign is selected, a **"Post metrics only"** banner appears — channel-level metrics
  such as followers are not campaign-scoped (they belong to the channel, not the post), so only
  post-attributable metrics (views, likes, comments, shares, clicks) reflect the campaign filter.
  Campaign KPIs and daily chart points use the same signed counter changes: a dip (for example,
  lost likes or a corrected counter) is a negative day that nets against later growth, and the KPI
  sums those net changes without ever going negative.

## Anomaly alerts

Each daily sweep runs anomaly detection over your channel snapshots. For every
`(channel, metric)` series it compares the latest day against a trailing 28-day baseline (mean and
standard deviation); a point is flagged only when it clears both a z-score threshold **and** an
absolute floor, so low-volume channels do not fire on tiny wobbles. Flagged points are stored and
surfaced in two places:

- The **Overview alerts strip** (a summary of recent spikes/drops).
- The **Insights → Alerts** section (the full list; each alert can be dismissed).

Anomalies also generate notifications under the **Analytics alerts** category. You can toggle this
category per channel (email / push / in-app) at avatar menu → **Profile** → **Notifications** — email and in-app are
on by default. Notifications are cooldown-deduped and capped at three per organization per day so a
noisy day cannot flood your inbox.

## Export

Download analytics data for external reporting via the **Export** button on the dashboard:

- **Format**: Choose CSV or JSON.
- **Date Range**: Select the period to export.
- **Channel Filter**: Export data for specific channels or all channels.
- **Comparison**: Include period-over-period comparison data (`compare=true`).

The export returns a downloadable file with the appropriate content type and filename
(`analytics-export.csv` or `analytics-export.json`).

## Live Fallback

Analytics are primarily sourced from `AnalyticsSnapshot` and `PostAnalyticsSnapshot` tables.
However, for posts or channels that do not yet have snapshots, Postmill falls back to live
platform queries through the provider integration layer. This ensures you always see the most
current available data.

## Watchlist

Competitor tracking integrates with the analytics dashboard. Watched accounts are probed during
the analytics collection sweep, and their follower metrics appear on the **Watchlist** tab, charted
against your own. See [Watchlist](watchlist.md) for setup and configuration.

> Verified against v1.7.0
