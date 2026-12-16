# Analytics API

The Analytics API serves persisted multi-channel analytics from daily snapshots collected by the Inngest `analytics-collection` cron function.

There is one analytics surface: every route lives under `/public/v1/analytics/*` and is consumed by the dashboard (session cookie), integrators (API key), and MCP/OAuth clients (`pos_` tokens) alike, through the dual-auth public middleware. All endpoints are scoped to the org resolved from the credential or session. Public share report endpoints are unauthenticated and token-gated.

## Authorization

Three credential types reach the same routes:

| Credential | Presented as | Gates | Throttle |
|------------|--------------|-------|----------|
| API key (`pm_live_`) | `Authorization` header | Granting user's current RBAC permissions; reads retain throttled parity with entitlement waived, while **every mutating route requires the API entitlement** (`402` without it) | 60/min per route |
| OAuth token (`pos_`) | `Authorization` header | Granting user's current RBAC permissions plus OAuth scopes; reads retain throttled parity with entitlement waived, while **every mutating route requires the API entitlement** (`402` without it) | 60/min per route |
| Dashboard session cookie | Cookie | RBAC + route billing policies enforced; not API-entitlement-gated on this surface; `x-csrf-token` required on mutations | App-route limits |

- **Cookie-authenticated reads** are org routes. `/narrate` additionally requires the `analytics:read` RBAC permission.
- **Cookie-authenticated mutating routes** (`POST /public/v1/analytics/share`, `DELETE /public/v1/analytics/share`, `POST /public/v1/analytics/alert-rules`, `PUT/DELETE /public/v1/analytics/alert-rules/:id`, `POST /public/v1/analytics/anomalies/:id/dismiss`, `POST /public/v1/analytics/narrate`, `POST /public/v1/analytics/refresh/:integrationId`, and all `/public/v1/analytics/watchlist*` writes) require the `analytics:update` RBAC permission (narrate requires `analytics:read`) and the `x-csrf-token` header.
- **API-key/OAuth callers** are checked against the granting user's current effective RBAC permissions on every route that declares a permission. Role changes therefore apply without reissuing credentials. OAuth callers must also hold the required consented scope. Reads retain throttled parity with entitlement waived; every mutating route requires the API plan entitlement, so on a plan without API access (Starter) every mutating route returns `402`. Route-specific billing policies still apply too (for example, `POST /public/v1/analytics/watchlist` enforces the competitors limit).
- **Dashboard cookie callers stay ungated by the API entitlement on this surface** — the in-app analytics pages work on Starter. This is why the entitlement is declared as an integrator-only policy (`@CheckIntegratorPolicies`) rather than a regular route policy.
- **Public read route** (`/public/analytics-report/:token`) is unauthenticated and token-gated.

## Date validation

All date-range endpoints validate:

- `from` and `to` are required (400 if missing).
- Both must be valid dates parsable by dayjs.
- `to` must be greater than or equal to `from`.
- The window is capped at **400 days**.

`integrations` is a comma-separated list of integration ids. `campaigns` is a comma-separated list of campaign UUIDs; malformed ids return 400.

## Overview

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/public/v1/analytics/overview` | Dashboard overview |

Params: `from`, `to`, `integrations?`, `compare?`, `campaigns?`

Returns aggregated metrics across all or filtered integrations for a date range with optional period-over-period comparison, plus an optional `groups` array of plain-language metric groups (e.g. `followers_gained`, `views`, `engagement`, `posts_published`) with their own series and per-channel values. Results are **cached in Redis for 60s** using key `analytics:overview:{orgId}:{sha256(JSON params)}`. No cache in dev mode.

## Channel analytics

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/public/v1/analytics/channel/:integrationId` | Single channel analytics |
| GET | `/public/v1/analytics/channel/:integrationId/metric/:metric` | Specific metric for a channel |

Params: `from`, `to`, `compare?`

Returns channel-level analytics with daily breakdowns. The metric detail variant returns data for a single metric (e.g. `views`, `likes`, `comments`) across the date range.

## Post analytics

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/public/v1/analytics/posts` | Paginated post list with metrics |
| GET | `/public/v1/analytics/post/:postId` | Single post detail |

Params (`posts`): `from`, `to`, `integrations?`, `campaigns?`, `sort?`, `dir?`, `page?`, `limit?`, `tz?`  
Params (`post`): `date?`

- **Posts list**: paginated list of published (non-deleted) posts with aggregated metrics. Posts published before `from` that have snapshots inside the window are included with `publishedEarlier: true`; `total` uses the same predicate. `tz` (IANA) sets the local-day publish boundaries. Sort by engagement, views, date, etc. Max 100 per page.
- **Post detail**: returns post KPI header plus daily metric breakdown. Has a **live fallback** — if no `PostAnalyticsSnapshot` exists for the post, it fetches from the live provider using the `checkPostAnalytics()` path.

## Metric and day detail

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/public/v1/analytics/metric/:metric` | Metric detail across date range |
| GET | `/public/v1/analytics/day` | Day-level detail |

Params (`metric`): `from`, `to`, `integrations?`, `compare?`, `campaigns?`  
Params (`day`): `date`, `metric`, `integrations`, `campaigns?`, `from?`, `to?`

The metric endpoint provides cross-channel detail for a single metric. The day endpoint provides a per-channel breakdown for one metric on one date. Pass `from`/`to` (both together) with `campaigns` so percent metrics use the chart window's post set and carried levels; without them the day falls back to that day's own rows. Both also accept a metric-group id from the overview `groups` (`libraries/nestjs-libraries/src/analytics/analytics-groups.ts`) in place of a metric.

## Insights

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/public/v1/analytics/best-time` | Best-time-to-post heatmap |
| GET | `/public/v1/analytics/recommendations` | AI-powered recommendations |
| GET | `/public/v1/analytics/content-insights` | Content-attribute intelligence |
| POST | `/public/v1/analytics/narrate` | LLM-narrated summary |

- **Best time**: `?integrations=&integration=&tz=` returns a structured day × hour engagement heatmap plus a list of `bestSlots`. Only published posts up to now are counted. Pass `tz` as an IANA timezone; without it, post dates are interpreted as UTC.
- **Recommendations**: `?tz=` (IANA) applies the same timezone to its best-time slot; returns prioritized actions (underperforming channels, top patterns, best-time opportunities, missing coverage, comment backlog), each deep-linking to the relevant view.
- **Content insights**: surfaces which post attributes are correlated with performance.
- **Narrate**: budget-gated (returns 429 if AI budget exceeded). Requires `analytics:read` for cookie callers. The no-provider rule is enforced in the service.

## Health and refresh

| Method | Path | Permission | Purpose |
|--------|------|------------|---------|
| GET | `/public/v1/analytics/health` | — | Data-health panel |
| POST | `/public/v1/analytics/refresh/:integrationId` | `analytics:update` | On-demand live channel refresh (~6/hour) |

## Export

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/public/v1/analytics/export` | CSV/JSON export |

Params: `from`, `to`, `integrations?`, `format?` (`csv` or `json`), `compare?`, `campaigns?`

Returns a file download with `Content-Disposition: attachment`.

## Short links

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/public/v1/analytics/shortlinks` | Short-link aggregate stats |
| GET | `/public/v1/analytics/shortlinks/timeseries` | Short-link click time series |

Both accept `from?` and `to?` and default to the last 30 days.

## Anomalies

| Method | Path | Permission | Purpose |
|--------|------|------------|---------|
| GET | `/public/v1/analytics/anomalies` | — | List detected anomalies |
| POST | `/public/v1/analytics/anomalies/:id/dismiss` | `analytics:update` | Dismiss an anomaly |

`GET /public/v1/analytics/anomalies` returns stored `AnalyticsAnomaly` rows with `integrationId`, `metric`, `date`, `value`, `baseline`, signed `deviation`, `direction` (`spike` | `drop`), and optional `topPostId`. `includeDismissed=true` includes already-dismissed rows.

## Alert rules

| Method | Path | Permission | Purpose |
|--------|------|------------|---------|
| GET | `/public/v1/analytics/alert-rules` | — | List user-defined alert rules |
| POST | `/public/v1/analytics/alert-rules` | `analytics:update` | Create a rule |
| PUT | `/public/v1/analytics/alert-rules/:id` | `analytics:update` | Update a rule |
| DELETE | `/public/v1/analytics/alert-rules/:id` | `analytics:update` | Delete a rule |

Rule body:

| Field | Type | Notes |
|-------|------|-------|
| `integrationId` | string? | cuid; omit for "all channels". |
| `metric` | string | Must be a channel-level metric. Post-only metrics (`score`, `upvote_ratio`, `favorites`, `reactions`, `outbound_clicks`, `unique_impressions`) are rejected with 400 because rules are evaluated against channel snapshots only. |
| `comparator` | string | `gte`, `lte`, or `change_pct`. |
| `threshold` | number | 0 to 1,000,000,000. |
| `direction` | string? | `up` or `down`; required for `change_pct`. |
| `enabled` | boolean? | Defaults true. |

`gte`/`lte` compare the latest snapshot value against `threshold`. `change_pct` compares trailing-7-day sum vs prior-7-day sum and fires when the signed percentage change crosses `threshold` in the specified `direction`.

## Watchlist

| Method | Path | Permission | Purpose |
|--------|------|------------|---------|
| GET | `/public/v1/analytics/watchlist` | — | List watched accounts |
| POST | `/public/v1/analytics/watchlist` | `analytics:update` + competitors | Add account |
| GET | `/public/v1/analytics/watchlist/:id/series` | — | Watched-account series + own follower series |
| PUT | `/public/v1/analytics/watchlist/:id` | `analytics:update` | Update account |
| DELETE | `/public/v1/analytics/watchlist/:id` | `analytics:update` | Remove account |

Body (`POST`): `{ provider, handle, displayName? }`. Supported probing is limited to `x`, `instagram`, `instagram-standalone`, `youtube`, and `tiktok`; unsupported providers are rejected at creation rather than being saved only to fail the next sweep. `handle` is trimmed and a leading `@` is removed; what remains may contain only letters, digits, dots, underscores and hyphens (1–100 characters), otherwise the request is rejected with 400. Posting an account that is already watched returns the existing row unchanged; posting one that was removed restores it.

Body (`PUT`): `{ displayName?, enabled? }`

Watched accounts have their public metrics probed during the analytics collection sweep. Probe failures (403/unsupported) auto-disable the capability and record `lastError` without crashing the sweep.

## Public share

| Method | Path | Auth | Purpose |
|--------|------|------|---------|
| GET | `/public/v1/analytics/share` | cookie + `analytics:update` | Get current share token |
| POST | `/public/v1/analytics/share` | cookie + `analytics:update` | Mint or rotate share token |
| DELETE | `/public/v1/analytics/share` | cookie + `analytics:update` | Disable sharing |
| GET | `/public/analytics-report/:token` | none | Read-only public share report |

`POST /public/v1/analytics/share` body: `{ integrations?: string[], rangePreset?: '7d' | '30d' | '90d' }`.

`GET /public/analytics-report/:token` returns the org's public analytics report if sharing is enabled and the token is valid; otherwise `404`.

## Campaign analytics

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/campaigns/:id/analytics` | Campaign-scoped analytics (cookie-authed campaign hub) |
| GET | `/public/v1/analytics/campaign/:id` | Campaign-scoped analytics (unified surface) |

Params: `from?`, `to?` (default to the last 90 days, clamped to snapshot retention).

Campaign scoping runs only over `PostAnalyticsSnapshot` rows for posts belonging to the campaign. The live provider fallback is skipped, so a campaign view never fans out to live platform queries. Channel-level metrics (e.g. `followers`) are omitted.

Because `PostAnalyticsSnapshot.value` is a **cumulative lifetime level**, a campaign KPI is the signed `lastLevelInWindow − baseline(post)` counter change per post, floored at zero per post, and summed across posts. Series are signed per-day level changes: a dip after an unlike, score correction, or provider counter revision is a negative point that nets against a later recovery, so the daily points sum to the KPI for a post that ends the window at or above its baseline. The per-post zero floor is the only case where they differ (a post whose window ends below its baseline). This makes a campaign KPI the net window delta, not the running total or the gross positive activity.

The weekly analytics digest applies the same level semantics to its top-post selection: distinct posts are ranked by their contribution during the summarized week (`lastLevelInWindow − preWindowLevel`, clamped at zero), so a long-lived post with a high lifetime total cannot outrank the post that actually drove the week.

## Collection and anomaly pipeline

Analytics are collected by the Inngest `analytics-collection` cron function (`apps/backend/src/inngest/functions/analytics-collection.ts`, daily 02:00 UTC — requires `USE_INNGEST=true`). Each sweep runs snapshot collection, prune/rollup, and anomaly detection.

Anomaly detection (`AnalyticsActivity.detectAnomalies`):

1. Loads ~35 days of channel snapshots.
2. Per `(integration, metric)` series, tests the newest complete day (yesterday, or an older provider-lagged day whose snapshot was written since the start of yesterday) against a trailing 28-day baseline (mean/σ). A persisted last point that never gets a newer snapshot is **stale** and is not re-tested.
3. Flow metrics test the raw value; stock metrics are day-over-day differenced first.
4. A point fires when both the z-test (`|z| ≥ ANALYTICS_ANOMALY_Z`) and an absolute per-kind floor pass.
5. Fired points are persisted idempotently on `(integrationId, metric, date)`. Side effects dispatch only for rows this sweep actually inserted — a duplicate key is a no-op.
6. Webhooks and in-app notifications are cooldown-deduped by **delivery time** (`ANALYTICS_ANOMALY_COOLDOWN_DAYS`) so an old metric date cannot re-open the window; in-app notifications are additionally capped at **3 per org per day** and dispatched via `NotificationService.notifyAnalyticsAnomaly`.
7. Detection never throws; a failure logs and returns without failing the sweep.

### Backfill on connect

Connecting a new social channel emits an `analytics/backfill` Inngest event, gated on `isInngestEnabled()` (`USE_INNGEST=true`), so a fresh channel gets ~90 days of history immediately. The send is non-fatal.

### Rollup and retention

- Daily `AnalyticsSnapshot` rows older than `ANALYTICS_DAILY_RETENTION_DAYS` (default 548) are rolled into one weekly row per `(integration, metric, ISO week)`. Only complete ISO weeks are compacted: the week containing the cutoff stays daily until all of its days are older than the cutoff. Count flow metrics are summed; percent flow metrics (`avg_view_percentage`, `pin_click_rate`) are averaged over the week's daily rows; stock metrics keep the week's latest.
- Daily `PostAnalyticsSnapshot` rows older than `ANALYTICS_POST_RETENTION_DAYS` (default 90) are pruned after weekly rollup. Because post-snapshot values are cumulative levels, weekly rows keep the week's latest level so read-time level-differencing works unchanged across the daily→weekly seam.

## Environment variables

| Var | Default | Purpose |
|-----|---------|---------|
| `ANALYTICS_ANOMALY_Z` | `3` | z-score threshold for anomaly detection |
| `ANALYTICS_ANOMALY_COOLDOWN_DAYS` | `3` | Cooldown between anomaly notifications for the same `(channel, metric)` |
| `ANALYTICS_DAILY_RETENTION_DAYS` | `548` | Keep raw daily channel snapshots this long before weekly rollup |
| `ANALYTICS_POST_RETENTION_DAYS` | `90` | Prune per-post daily snapshots older than this |

> Verified against v1.7.0
