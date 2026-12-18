# Inngest & Cron Jobs

Postmill uses **Inngest** as its durable job engine. Background jobs — analytics collection, comment sync, missing-post scanning, email delivery, media rendering, retention pruning, and watched-account probing — run as Inngest functions with retries, concurrency controls, and observability through the Inngest dashboard.

The backend (`apps/backend`) serves the Inngest handler at `/api/inngest`. Functions are registered from modules in `apps/backend/src/inngest/functions/` and triggered by cron schedules or events.

For local development you can use the **Inngest dev server** (`inngest-cli`) pointed at `http://localhost:3000/api/inngest`.

## Required environment variables

### For Inngest Cloud (production / hosted)

| Variable | Purpose |
|----------|---------|
| `INNGEST_EVENT_KEY` | Inngest event key for sending events |
| `INNGEST_SIGNING_KEY` | Primary signing key for validating requests |
| `INNGEST_SIGNING_KEY_FALLBACK` | Optional fallback key for rotation |
| `INNGEST_ENV` | Optional branch environment name |
| `INNGEST_SERVE_ORIGIN` | Public backend origin (e.g. `https://postmill.example.com`) |
| `INNGEST_SERVE_PATH` | Optional path override (default `/api/inngest`) |
| `USE_INNGEST` | Feature flag — set `true` to enable the cutover |

### For local dev server

```bash
INNGEST_DEV=1
INNGEST_BASE_URL=http://localhost:8288
```

No `INNGEST_EVENT_KEY` or `INNGEST_SIGNING_KEY` is required when `INNGEST_DEV=1`.

### For production self-hosted

Leave `INNGEST_DEV` unset and configure the engine URL plus production keys:

```bash
USE_INNGEST=true
INNGEST_BASE_URL=http://127.0.0.1:8288
INNGEST_SERVE_ORIGIN=http://127.0.0.1:4300
INNGEST_SERVE_PATH=/api/inngest
INNGEST_EVENT_KEY=<generated-event-key>
INNGEST_SIGNING_KEY=<generated-hex-signing-key>
```

Run `inngest start` with external Postgres and Redis persistence, the matching event/signing keys, and the backend SDK URL. Keep credentials in a protected environment file rather than command-line arguments, include the engine database in backups, and do not expose the loopback listener publicly. Production self-hosted mode is durable; `inngest dev` uses development-only in-memory state and must not be used as the production engine. The health endpoint probes `INNGEST_BASE_URL` when set, using direct HTTP only for an explicit loopback URL and SSRF-safe fetch otherwise. Reachability therefore supports loopback HTTP or public HTTPS; a private Docker service name or LAN address reports `eventApiReachable: false` unless the SSRF policy explicitly permits it.

## Enabling background jobs

Inngest functions are scheduled by Inngest Cloud or a configured self-hosted engine. Ensure:

1. `USE_INNGEST=true` is set.
2. Cloud or self-hosted credentials (`INNGEST_EVENT_KEY`, `INNGEST_SIGNING_KEY`) are set for non-dev deployments.
3. The backend is reachable on the origin configured in `INNGEST_SERVE_ORIGIN`.
4. The Inngest app is registered with Cloud or the self-hosted engine and pointed at `<serve-origin>/api/inngest`.

Without this, the analytics dashboard, comment inbox, media render queue, and watchlist data will remain empty.

## Function inventory

### Cron-triggered functions

| Function | Trigger | Purpose |
|----------|---------|---------|
| `analytics-collection` | Daily at 02:00 UTC | Fans out one `analytics/sync-org` event per org |
| `comments-collection` | Every minute (function rate limit admits one run per `COMMENTS_SWEEP_INTERVAL_MINUTES`) | Fans out one `comments/sync-org` event per org |
| `missing-post-finder` | Hourly | Detect posts that should have published but are stuck |
| `media-jobs-poll` | Every minute | Poll pending external media-generation jobs, re-enqueue stale pending renders, and fail renders stuck in processing past their time budget |
| `campaign-tag-purge` | Daily at 03:00 UTC | Delete `CampaignItem` tags for campaigns whose `endDate` is older than `CAMPAIGN_PURGE_DAYS` |
| `payments-expire-canceled` | Daily at 03:15 UTC | Tear down subscriptions whose scheduled end has passed for providers that cannot keep a cancelled subscription alive until period end (e.g. PayPal); warns about Stripe subscriptions past their end with no teardown webhook |
| `retention-purge` | Daily at 03:30 UTC | Bounded retention sweep for errors, notifications, multipart uploads, mastra traces, file-usage events, soft-deleted posts/files/design versions, blank canvases, AI Designer sessions, and IP/agent columns, plus retries for storage objects left behind by organization/account erasure |
| `payments-renewal-reminders` | Daily at 03:45 UTC | Sends owner reminder emails three days before a trial ends and seven days before an annual renewal for PayPal, App Store and Google Play subscriptions, syncing their trial/period end from the provider first (Stripe reminders come from its webhooks). No-op when billing is off |
| `digest-email-daily` | Daily at 09:00 America/New_York | Fans out one `digest/send-one` event per target for daily digests |
| `digest-email-weekly` | Mondays at 09:00 America/New_York | Fans out one `digest/send-one` event per target for weekly digests |
| `agent-digest` | Mondays at 07:00 America/New_York | Fans out one `agent/digest-org` event per org (disabled unless `AGENT_DIGEST_ENABLED=true`) |
| `comms-matrix-sync` | Every minute | Fans out one `comms/matrix.sync-one` event per enabled Matrix comms config (Matrix has no webhooks) |
| `org-portability-expiry` | Hourly at minute 17 (`17 * * * *`) | Re-dispatches organization exports whose processing claim has been stale for one hour; an export past its original 24-hour window is failed with an actionable error instead of re-dispatched. Then marks organization export/import jobs expired and deletes their spooled archives. Finished and waiting jobs expire at `expiresAt` (a completed export gets a fresh 24 h from completion); active jobs are kept until they have also been idle for 24 h |

### Event-triggered functions

| Function | Trigger | Purpose |
|----------|---------|---------|
| `analytics-sync-org` | `analytics/sync-org` | Per-org channel/post snapshots, rollup/prune, anomaly detection, watched-account probes, short-link snapshots, weekly summary. Invokes one `analytics-sync-integration` per channel and joins on all of them before any channel-dependent read |
| `analytics-sync-integration` | `analytics/sync-integration` | Per-integration channel snapshot (normally invoked by `analytics-sync-org`; the event trigger remains for manual/legacy runs) |
| `comments-sync-org` | `comments/sync-org` | Per-org comment sync, best-effort sentiment/priority classification, webhook dispatch, pruning, notifications |
| `post-publish-<queue>` | `post/publish` | Publish a post to one or more channels, including first comment, plugs, repeats, and webhooks. One function is generated per provider task queue |
| `autopost-process` | `autopost/process` | Recurring autopost schedules; re-enqueues itself every hour |
| `refresh-token` | `integration/refresh-token` | Refresh OAuth tokens before expiry; re-enqueues itself with a **unique** idempotency id per cycle (`refresh_<integrationId>_<uuid>`; a constant id would be dedup-dropped for 24h and black-hole the chain). Cancelled by `integration/refresh-token/cancel` (emitted on channel delete and before every (re)start). A chain terminates on channel deletion, when the integration is flagged `refreshNeeded`, or after 5 consecutive failed refresh cycles (5-minute sleep floor between retries) — bounding failure notifications per dead chain |
| `streak-tracker` | `streak/start` | Update posting-streak gamification and send reminders |
| `analytics-backfill` | `analytics/backfill` | On-demand historical backfill for one integration |
| `post-import-published` | `post/import-published` | On channel connect or reconnect, import up to 50 of the account's own posts from the last 30 days as read-only `PUBLISHED` posts (X, Threads, Bluesky and Mastodon-family channels). Insert-only and deduplicated by channel and platform release id; no publishing, webhook, notification or post-quota side effects (concurrency 2) |
| `send-email` | `email/send` | Transactional email delivery (no function-level rate limit; flood control is the 24h notification dedup at the source) |
| `digest-send-one` | `digest/send-one` | Send a single daily/weekly digest email |
| `agent-digest-org` | `agent/digest-org` | Generate and notify the weekly headless AI digest for one org |
| `media-render` | `media/render` | Local video render (Designer timeline + clip-merge), capped at `VIDEO_RENDER_CONCURRENCY` |
| `media-design-export` | `media/design-export` | Build a `.pdesign` bundle export (doc + referenced assets + custom fonts) for `POST /media/designs/:id/export` / `POST /media/design-templates/:id/export`; storage-I/O bound, so it shares the `VIDEO_RENDER_CONCURRENCY` cap. Never consumes credits |
| `media-video-thumbnail` | `media/video-thumbnail.generate` | Generate a poster thumbnail for an uploaded or generated video file in the background (concurrency 5) |
| `media-jobs-poll-job` | `media/poll-job` | Poll a single external media job |
| `comms-inbound` | `comms/inbound.message` | Process one inbound chat message (connect-code claim or agent turn + reply); serialized per comms config |
| `comms-matrix-sync-one` | `comms/matrix.sync-one` | One Matrix `/sync` round for one comms config |
| `org-portability-export` | `org/portability.export` | Build one owner-requested, passphrase-encrypted organization export archive in the spool (concurrency 1). A retry that cannot reclaim a still-processing job fails the durable step, and the hourly expiry sweep re-dispatches stale claims so a crash does not silently strand the export |
| `org-portability-import` | `org/portability.import` | Validate or commit one setup-import archive into the destination organization (serialized per organization) |
| `template-store-submission` | `template-store/submit` | Package and upload one Sell Design submission (concurrency 2) |

## Retention and data lifecycle

### Analytics data

| Configuration | Default | Effect |
|---------------|---------|--------|
| Channel lookback | 7 days | Analytics sweep fetches 7 days of channel metrics per run |
| Post lookback | 30 days | Analytics sweep fetches 30 days of post metrics per run |
| `ANALYTICS_DAILY_RETENTION_DAYS` | 548 days (~18 months) | Daily `AnalyticsSnapshot` rows older than this are rolled into weekly rows |
| `ANALYTICS_POST_RETENTION_DAYS` | 90 days | `PostAnalyticsSnapshot` rows older than this are pruned |
| `ANALYTICS_ANOMALY_Z` | 3 | Z-score threshold for anomaly detection on fresh channel snapshots |
| `ANALYTICS_ANOMALY_COOLDOWN_DAYS` | 3 | Suppress repeat anomaly notifications for the same (channel, metric) |

Analytics, short-link, and email-log retention values may be fractional (for example `0.5` = 12 hours). A value that is not positive and finite, or that is too small to produce a cutoff before the current time, falls back to its documented default.

Rollup behaviour:

- Only **complete ISO weeks** are compacted; the week containing the cutoff stays daily until all of its days are older than the cutoff.
- **Count flow metrics** (likes, comments, views) — **summed** within each ISO week.
- **Percent flow metrics** (`avg_view_percentage`, `pin_click_rate`) — **averaged** over the week's daily rows.
- **Stock metrics** (follower count, reach) — keep the **latest** value in the week.

### Comment data

| Configuration | Default | Effect |
|---------------|---------|--------|
| `POST_DAYS_BACK` | 30 days | Comments fetched for posts published within this window |
| `SOCIAL_COMMENT_RETENTION_DAYS` | 90 days | Comments soft-deleted after this age |
| `COMMENTS_SWEEP_INTERVAL_MINUTES` | 30 minutes | Interval between comment collection sweeps |

A successful empty provider response is authoritative and can reconcile on-platform deletions. Fetch, authentication, parsing, malformed-response, and HTTP-200 error-payload failures do not delete stored comments. Channels already marked `refreshNeeded` (publishing/token-refresh lifecycle) or `commentsRefreshNeeded` are skipped. Comment sync can pause comment collection for a channel without pausing publishing: when a provider reports missing OAuth scopes (Slack's `missing_scope` after the history scopes were added), the channel is marked `commentsRefreshNeeded`, comment sync and inbox replies for it stop, and the channel shows a reconnect prompt. Publishing continues until the user reconnects; a successful reconnect clears the flag. `COMMENTS_SWEEP_INTERVAL_MINUTES` is read at function registration, so changing it requires a backend restart and app re-sync. `SOCIAL_COMMENT_RETENTION_DAYS` may be fractional (for example `0.5` = 12 hours); unusable values fall back to 90 days. Sync never creates or restores a comment older than `SOCIAL_COMMENT_RETENTION_DAYS`; the retention sweep owns pruning those rows even when the platform keeps returning them for a post inside `POST_DAYS_BACK`.

### Retention purge

| Configuration | Default | Effect |
|---------------|---------|--------|
| `ERRORS_RETENTION_DAYS` | 90 days | `Errors` rows hard-deleted |
| `NOTIFICATIONS_RETENTION_DAYS` | 180 days | Notifications and `NotificationRead` rows hard-deleted |
| `MULTIPART_UPLOAD_RETENTION_DAYS` | 7 days | Abandoned multipart uploads hard-deleted |
| `MASTRA_TRACE_RETENTION_DAYS` | 30 days | Mastra traces/scorers hard-deleted |
| `FILE_USAGE_EVENT_RETENTION_DAYS` | 30 days | `FileUsageEvent` idempotency-ledger rows hard-deleted (usage counters on `File` unaffected) |
| `SOFT_DELETE_RETENTION_DAYS` | 30 days | Soft-deleted posts/files/design versions hard-purged |
| `BLANK_DESIGN_RETENTION_DAYS` | 1 day | Content-free canvases that were never renamed (`isUserNamed = false`, or legacy `Untitled Design` rows) soft-deleted |
| `AI_DESIGNER_SESSION_RETENTION_DAYS` | 90 days | AI Designer chat sessions hard-deleted |
| `IP_RETENTION_DAYS` | 90 days | `User`/`Session` IP and user agent nulled |

**Storage-object cleanup retries.** Organization and sole-member account erasure records every owned storage object in `StorageCleanupTask` inside the teardown transaction, then removes the bytes after commit. If any live object's storage owner or adapter snapshot cannot be resolved, the erasure transaction aborts before deleting the identifying `File` / `StorageProviderConfig` rows rather than committing with untracked bytes. Any removal that fails after commit (provider outage, revoked credentials) stays queued and is retried by this same daily sweep: up to 10 batches of 50 objects per run, never-attempted rows first, with exponential backoff capped at 7 days so permanently failing rows cannot crowd out new erasures. Missing objects count as removed.

Retention values may be fractional (for example `0.5` = 12 hours) and are honored as written. A value that is not positive and finite, or that is too small to produce a cutoff before the current time, is rejected in favor of the documented default so recently deleted data is never purged immediately.

### Campaign tags

| Configuration | Default | Effect |
|---------------|---------|--------|
| `CAMPAIGN_PURGE_DAYS` | 30 days | `CampaignItem` tags purged after this many days past `endDate` |

`CAMPAIGN_PURGE_DAYS` may be fractional (for example `0.5` = 12 hours); unusable values fall back to 30 days.

## Local development

Start the Inngest dev server:

```bash
pnpm dlx inngest-cli@latest dev -u http://localhost:3000/api/inngest
```

The dev server UI is available at `http://localhost:8288`. Run the backend with `INNGEST_DEV=1` and `INNGEST_BASE_URL=http://localhost:8288`.

## Verifying jobs

In the Inngest dashboard (Cloud or local dev server) you should see scheduled runs for:

- `analytics-collection` — daily
- `comments-collection` — every minute (the rate limit lets one run through per `COMMENTS_SWEEP_INTERVAL_MINUTES`, default 30)
- `missing-post-finder` — hourly
- `media-jobs-poll` — every minute
- `campaign-tag-purge` — daily
- `payments-expire-canceled` — daily
- `payments-renewal-reminders` — daily
- `retention-purge` — daily
- `digest-email-daily` — daily
- `digest-email-weekly` — weekly
- `agent-digest` — weekly (only when enabled)
- `comms-matrix-sync` — every minute
- `org-portability-expiry` — hourly (minute 17)

Event-triggered functions (`post-publish-*`, `autopost-process`, `refresh-token`, `streak-tracker`, `send-email`, `digest-send-one`, `analytics-backfill`, `post-import-published`, `media-render`, `media-design-export`, `media-video-thumbnail`, `media-jobs-poll-job`, `agent-digest-org`, `analytics-sync-org`, `analytics-sync-integration`, `comments-sync-org`, `comms-inbound`, `comms-matrix-sync-one`, `org-portability-export`, `org-portability-import`, `template-store-submission`) appear as they are triggered.

If scheduled functions are not running, check that `USE_INNGEST=true` is set and that the backend `/api/inngest` endpoint returns HTTP 200. Also inspect `/health`: a non-empty `inngest.missingRequiredFunctions` means the built backend is missing a required handler. Sell Design preflight rejects new submissions in that state instead of creating an intent that cannot advance.

### Re-syncing after deployment

A backend update can add a function without updating an already-connected Inngest app. After deploying, re-sync the app from the Inngest dashboard, or with the default unauthenticated-sync configuration run this against the backend's configured serve origin:

```bash
curl --fail-with-body --request PUT \
  "${INNGEST_SERVE_ORIGIN}${INNGEST_SERVE_PATH:-/api/inngest}"
```

Confirm that `template-store-submission` appears in the connected app's registered function list with the `template-store/submit` trigger. Do not create a replacement submission. Submissions that are still active are redispatched by the next `media-jobs-poll` sweep; processing retains the original archive, stable store idempotency key and upload state. Once a submission reaches `pending_review`, `live`, or another inactive status, the sweep no longer selects or redispatches it. Expired active submissions move to `needs_reconciliation` rather than being uploaded again.

The redispatch loop is bounded: a submission that makes no progress for `TEMPLATE_STORE_QUEUED_TIMEOUT_MS` (default 30 minutes) is marked `failed` with error code `handler_unavailable` and is no longer selected by the sweep. This covers an unconsumed `queued` intent — including a missing handler or a queue backlog longer than the window — and a video intent still `rendering` after all its renders finished; a video intent with a render still running stays active. This turns an unconsumed handler into an actionable state instead of an indefinite progress bar. After re-syncing the app, use **Resume submission** on that failed submission (or `POST /template-store/submissions/:id/retry`); it returns to `queued` and is redispatched with the same submission id and store idempotency key. For a video submission, Resume also reserves replacements for deleted or missing renders. It rechecks the video-export allowance only for outputs whose previous job did not complete and therefore was not charged; an unavailable allowance moves the submission to `awaiting_credits`. Replacements for previously completed jobs do not consume a second video-export credit.

### Repairing submissions from the pre-cleanupErrorCode bug

Older Template Store builds overwrote a failed submission's original error code with
`cleanup_pending` when a cleanup was retried. A successful cleanup could then settle the submission as
`failed` with no error code at all, which hid **Resume submission** for a `handler_unavailable`
submission. The cleanup fix stores the original code in `cleanupErrorCode`, and the one-time,
ledger-gated boot backfill `template store cleanup errors` repairs the rows that were already stuck:

- a row still waiting for cleanup gets `cleanupErrorCode = 'handler_unavailable'`, so the next
  `media-jobs-poll` sweep removes its artifacts and restores the original code;
- a row already settled with a null `errorCode` gets `handler_unavailable` written back directly.

The backfill uses the failure message preserved by cleanup (`The submission never started
processing.`) as its evidence, so it runs automatically on the first boot after the migration and
needs no manual SQL. The cleanup path uses the same message as a fallback when it settles an older
`cleanup_pending` row, so a sweep racing the boot backfill cannot drop the code again. To repair the
data without restarting the new image, run the equivalent idempotent
[`tools/db/backfill-template-store-cleanup-errors.sql`](https://github.com/postmill-ai/postmill-app/blob/main/tools/db/backfill-template-store-cleanup-errors.sql)
after the migration. After the next `media-jobs-poll` sweep, this audit query must return no rows:

```sql
SELECT id, status, "errorCode", "cleanupErrorCode"
FROM "TemplateStoreSubmission"
WHERE status = 'failed'
  AND "errorMessage" LIKE 'The submission never started processing.%'
  AND ("errorCode" IS NULL OR "errorCode" = 'cleanup_pending');
```

## Agent digest

The weekly agent digest (`agent-digest` → `agent/digest-org`) is **disabled by default**.

| Variable | Purpose |
|----------|---------|
| `AGENT_DIGEST_ENABLED` | Set to `true` to enable the Monday 07:00 ET agent digest cron |

Behaviour:

- The main cron fans out one `agent/digest-org` event per organisation.
- The per-org handler (`concurrency: 2`) runs only if at least one active organisation member (activated account, membership not disabled) has **Agent briefs** enabled: either the notification category in Settings → Notifications, or ticked under **Send these notifications** on a linked chat-app member in Settings → Comms.
- The run is skipped if the organisation's AI budget is exhausted.
- The agent runs in **headless, read-only mode** (`access.mode: 'headless'`): it can only call analytics/comments/read tools and cannot schedule posts or create media jobs.
- A finished digest creates a thread and sends an in-app notification linking to `/agents/<threadId>`.

Enable in `.env`:

```bash
AGENT_DIGEST_ENABLED=true
```

> Verified against v2.0.0
