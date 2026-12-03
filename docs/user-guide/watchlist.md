# Watchlist

The Watchlist feature lets you track public metrics for competitor or influencer accounts across
supported platforms. Watched account data integrates with the Analytics dashboard so you can compare
your own performance against external accounts.

## Supported Platforms

Watchlist probing is supported on five providers where public profile metrics can be extracted:

| Provider   | Identifier               | Profile URL Pattern                    |
|------------|--------------------------|----------------------------------------|
| X          | `x`                      | `https://x.com/{handle}`               |
| Instagram  | `instagram`              | `https://www.instagram.com/{handle}/`  |
| Instagram  | `instagram-standalone`   | `https://www.instagram.com/{handle}/`  |
| YouTube    | `youtube`                | `https://www.youtube.com/@{handle}`    |
| TikTok     | `tiktok`                 | `https://www.tiktok.com/@{handle}`     |

All other providers have `watchlist: false` in the capability matrix and are not available for
watchlist tracking.

## Adding a Watched Account

1. Navigate to the **Analytics** dashboard (`/analytics`).
2. Open the **Watchlist** tab (or use the `/public/v1/analytics/watchlist` API).
3. Fill in the form and click **Add**:
   - **Provider**: Select X/Twitter, Instagram, TikTok, or YouTube.
   - **Handle**: Enter the account's public handle (with or without the `@` prefix).
   - **Display Name (optional)**: A friendly label for the account in your dashboard.

The handle is validated to contain only alphanumeric characters, dots, underscores, and hyphens
(1–100 characters). Handles are sanitized: the `@` prefix is stripped, and whitespace is trimmed.

Adding an account that is already on your watchlist leaves it unchanged. Re-adding an account you
removed restores it, with its earlier history.

## Metrics Collected

Postmill probes the public profile page of each watched account and extracts follower/subscriber
counts. The metric recorded depends on what the profile page exposes:

- **followers_count**, **followerCount**, or X's **followers** field: Follower count from JSON metadata.
- **subscriberCount**: Subscriber count (YouTube).
- **Text pattern matching**: Falls back to the visible follower/subscriber count in the page HTML.
  When the platform shows a rounded figure such as `104M Followers` or `15.1M subscribers`, that
  rounded value is what is recorded (104,000,000 and 15,100,000).

Metrics are stored as `WatchedAccountMetric` records and displayed as time-series data on the
Analytics **Watchlist** tab.

## Probe Schedule

Watched account probes run as part of the standard analytics collection sweep
(`analytics-collection` / `analytics-sync-org`). Each enabled watched account is probed once per sweep (daily cycle).
The backend must have `USE_INNGEST=true` and valid Inngest Cloud credentials or a production self-hosted Inngest engine (or
`INNGEST_DEV=1` for local development).

## Auto-Disable on Failure

Probes are designed to be graceful and non-disruptive:

- If a probe receives a **403 Forbidden**, the account is automatically disabled and the `lastError`
  field records the failure reason.
- If the platform returns an **unsupported response** or the profile page cannot be parsed, the
  account is disabled with the error message.
- A **failed probe never crashes** the analytics sweep — the error is logged and the sweep
  continues with the next account.
- Disabled accounts remain in your watchlist but are skipped in future sweeps until you manually
  re-enable them.

The probe uses `safeFetch` for all outbound HTTP requests, with SSRF protection and per-hop
redirect validation.

## Viewing Watchlist Data

Watched account metrics appear on the Analytics dashboard's **Watchlist** tab, which lists each
watched account with its status; its **Growth** button opens a chart comparing your followers
against the watched account's. Watched accounts have no post-level data, so they do not
appear in the Overview, Channels, Posts, or Insights tabs.

You can manage your watched accounts (enable/disable, remove) from the Watchlist tab, or edit the
display name too via the watchlist API endpoints under `/public/v1/analytics/watchlist`.

> Verified against v1.6.0
