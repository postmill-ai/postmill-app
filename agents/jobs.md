# Background jobs: Inngest architecture & recipes

Inngest is **THE** background-job system in Postmill. The previous workflow orchestrator
(Temporal) was removed: there is **no `while(true)` poll loop, no `continueAsNew`, no
task-queue worker process**. All durable execution goes through the Inngest SDK against the
single served endpoint `/api/inngest`.

Cross-references: `agents/backend.md` (module wiring), `agents/database.md` (Prisma models),
`agents/security.md` (env/secrets invariants), `agents/testing.md` (Vitest setup),
`agents/notifications.md` (NotificationService chokepoint used by job side-effects).

## 1. Architecture

| Piece | Path | Role |
|---|---|---|
| Client singleton | `libraries/nestjs-libraries/src/inngest/inngest.client.ts` | `export const inngest = new Inngest({ id: 'postmill' })`; SDK reads `eventKey`/`signingKey`/`env`/`baseUrl` from env automatically (`INNGEST_DEV=1` selects dev mode — v4 defaults to cloud mode; `INNGEST_BASE_URL` also targets a production self-hosted engine with event/signing keys). Also exports `isInngestEnabled()` → `USE_INNGEST === 'true' \|\| USE_INNGEST === '1'`. Health checks probe the configured self-hosted URL when present, Cloud otherwise; only explicit loopback HTTP uses direct fetch. |
| Event types | `libraries/nestjs-libraries/src/inngest/inngest.types.ts` | `InngestEvents` record (`'post/publish'`, `'email/send'`, `'analytics/sync-org'`, …) plus one exported `eventType(name, { schema: staticSchema<...>() })` per trigger event (v4 — the client-level `EventSchemas` was removed; the eventType is passed directly as the function trigger so handlers keep a typed `event.data`). **Add new events here first.** |
| Nest module | `libraries/nestjs-libraries/src/inngest/inngest.module.ts` | Registers all `*Activity` classes + `InngestRunService` + `InngestService` as providers/exports; imports `DatabaseModule`. |
| Function builder | `libraries/nestjs-libraries/src/inngest/inngest.service.ts` | `InngestService` constructor injects every activity and calls `createFunctions({...})`; `getFunctions()` returns the array. Built in the **constructor** (not `onModuleInit`) so `InngestController` (instantiated after) sees the populated list. |
| Function factories | `apps/backend/src/inngest/functions/*.ts` | Each exports `createX(activity, ...) => inngest.createFunction(optsWithTriggers, handler)` — v4 moves the trigger into options as `triggers: [...]`. Wired in `apps/backend/src/inngest/functions/index.ts` via `InngestActivities` interface + `createFunctions(activities)` array. |
| Serve handler | `apps/backend/src/inngest/serve.ts` | `createInngestServeHandler(functions)` → `serve({ client: inngest, functions })` from `inngest/express`. |
| HTTP endpoint | `apps/backend/src/api/controllers/inngest.controller.ts` | `@Controller('/api/inngest')`, `@All()` delegating `req,res` to the handler built in its constructor. Registered in `apps/backend/src/app.module.ts`. |
| Domain logic | `libraries/nestjs-libraries/src/inngest/activities/*.activity.ts` | One `@Injectable()` per domain (`PostActivity`, `AnalyticsActivity`, `CommentsActivity`, `EmailActivity`, `IntegrationsActivity`, `AutopostActivity`, `MediaJobsActivity`, `DesignExportActivity`, `DigestActivity`, `CampaignActivity`, `RetentionActivity`, `AgentDigestActivity`). A few functions call a domain service directly instead (`PaymentsService`, `CommsInboundService`, `OrgPortabilityService`, `OrgImportService`). Activities use repositories/services; function files contain **zero** Prisma. |
| Run ledger | `libraries/nestjs-libraries/src/inngest/inngest-run.service.ts` | `InngestRunService` → `InngestRunRepository` (`libraries/nestjs-libraries/src/database/prisma/inngest-runs/inngest-run.repository.ts`). See §4. |
| Errors | `libraries/nestjs-libraries/src/inngest/errors/` | `RefreshTokenError` (extends `NonRetriableError`; the publish pipeline refreshes and explicitly re-runs the post), `BadBodyError` (extends `NonRetriableError`), barrel `index.ts`. |
| Test helpers | `apps/backend/src/inngest/test/step.mock.ts` | `createMockStep()`, `captureFunctionHandler()`. See §8. |

**Enable gate:** feature code only sends events when `isInngestEnabled()` is true
(`USE_INNGEST=true` or `'1'`). Emitters check it inline, e.g.
`posts.service.ts:847,887,908`, `email.service.ts:32`, `autopost.service.ts:104`,
`refresh.integration.service.ts:101`, `video-render.service.ts:187`. When disabled,
sends are skipped (email logs and returns `undefined`; no fallback worker).

## 2. Function catalog

All ids below are copied verbatim from `inngest.createFunction({ id: ... })` calls in
`apps/backend/src/inngest/functions/`. Do **not** use the stale ids `post/publish` or
`streak/start` as function ids — those are **event names**; the function ids are
`post-publish-${taskQueue}` and `streak-tracker`.

### Cron functions

| id | Trigger | Concurrency | Purpose |
|---|---|---|---|
| `analytics-collection` | `TZ=UTC 0 2 * * *` | 1 | Daily sweep: fans out `analytics/sync-org` per org, then prunes email logs. |
| `analytics-sync-org`* | event | 5 | *(event-triggered, listed below)* |
| `comments-collection` | `TZ=UTC * * * * *` (minutely) | 1 | Fans out `comments/sync-org` per org; function-wide `rateLimit: { limit: 1, period: '${intervalMinutes}m' }` discards redundant cron runs. Sleeping does not hold a concurrency slot and must not be used as a sweep throttle. |
| `missing-post-finder` | `TZ=UTC 0 * * * *` (hourly) | 1 | Finds posts stuck in QUEUE and re-emits publish events. Only QUEUE posts under 2 days overdue are dispatched; older ones (including thread children that the root-only finder cannot dispatch) are flagged retryable `ERROR` (KAN-1084, KAN-2776). Also recovers stale `PUBLISHING` rows: never-attempted root rows within the 2-day floor reset to QUEUE; never-attempted thread children, attempted/unstamped rows and rows older than 2 days that have not been updated for 3 h are flagged `ERROR`. Each sweep claims at most `STALE_PUBLISHING_BATCH_SIZE` (50) stale rows oldest-first so a large outage backlog drains across hourly runs (KAN-2598). Recovery state writes are memoized in a durable step; each flagged row's `post/cancel` and review notice run in later retriable steps from that memoized list (KAN-2371), with at most `STALE_PUBLISHING_NOTIFY_CONCURRENCY` (5) side-effect steps in flight at once (KAN-2598) — see §3.5. |
| `media-jobs-poll` | `TZ=UTC * * * * *` (minutely) | 1 | Polls pending media-generation jobs; fans out `media/poll-job` per job. Also reclaims jobs stranded in the transient `landing` state and resumes unfinished extra-artifact batches (`resumePendingExtraArtifactBatches`) whose fan-out died mid-loop — their primary is already `completed`, so the pending-only pass below could never finish them. Also reconciles completed chargeable local renders that still carry `creditDueAt` after a `video_export` credit insert never committed (idempotent per `Credits.jobId`) and drives template-store submission recovery by re-dispatching `template-store/submit`. Selling requires working Inngest (`USE_INNGEST=true` and an engine that can reach `/api/inngest`); there is no Nest inline cron fallback. |
| `digest-email-daily` | `TZ=America/New_York 0 9 * * *` | — | Fans out `digest/send-one` per opted-in user (id `digest:daily:{userId}:{orgId}:{today}`). Also sweeps instant users with leftover queued rows as one-off digests (id `digest:instant:{userId}:{orgId}:{today}`) for KAN-1598. |
| `digest-email-weekly` | `TZ=America/New_York 0 9 * * 1` | — | Same, weekly (id `digest:weekly:...`); does not sweep instant leftovers. |
| `agent-digest` | `TZ=America/New_York 0 7 * * 1` | 1 | Weekly agent digest fan-out (`agent/digest-org` per org). Skips unless `AGENT_DIGEST_ENABLED === 'true'`. |
| `comms-matrix-sync` | `TZ=UTC * * * * *` (minutely) | 1 | Fans out `comms/matrix.sync-one` per enabled Matrix comms config (Matrix has no webhooks). |
| `campaign-tag-purge` | `TZ=UTC 0 3 * * *` | — | Purges expired campaign tags. |
| `retention-purge` | `TZ=UTC 30 3 * * *` | — | Data-retention purge over errors, notifications, upload stragglers, traces, soft-deleted records, IP/agent fields, and storage cleanup. |
| `media-queue-artifact-purge` | `TZ=UTC 15 * * * *` (hourly) | 1 | Expires jobs and hard-deletes job-owned `media-job-artifact` Files after `queueArtifactExpiresAt` (seven days for synchronous image queue copies), paging in 25-row batches for up to five minutes, backing off failed rows, and logging the expired backlog left after each run. Queue writes require the STORAGE plan and a separate 512 MiB/org cap over every retained copy, including expired rows awaiting deletion, not hosted library quota; bytes upload before the short capacity-check/insert transaction, and any failure after the insert starts reconciles `saveAttemptKey` outside the transaction so an uncommitted object is discarded. A missing/unpatchable job does not block artifact deletion. Promoting an artifact into Designer or Composer atomically clears its expiry only while no purge claim holds it, after permission and quota checks; permanent Files skip promotion. Caller-owned Designer intermediates opt out with `persistJobArtifact: false`. |
| `org-portability-expiry` | `17 * * * *` (hourly) | — | Re-dispatches interrupted organization exports whose `processing` claim has been stale for one hour (`OrgPortabilityService.recoverInterruptedExports`); recovery event ids derive from the job id and claim `updatedAt`, so a retried step after a lost checkpoint dedupes the repeated dispatch while a new claim gets a fresh id. An export past its original 24-hour window is failed with an actionable error instead of re-dispatched. Then marks expired organization-portability jobs `expired` (`OrgPortabilityRepository.expireJobs`), clears their temporary archive keys and removes their private spool archives (`OrgPortabilityService.purgeExpired`). It also deletes unreferenced regular files older than 24 hours from the spool root (`_purgeOrphanedSpoolFiles`) and skips directories. `ready`/`completed`/`failed` jobs expire at `expiresAt`; active `uploading`/`validating`/`pending`/`processing` jobs are kept past it until they have also been idle (no `updatedAt` bump) for a full 24h TTL, so a running job never loses its archive mid-run while a stuck one is still reaped. A completed export's `expiresAt` restarts at completion + 24h. `spoolPath` is cleared only after the unlink succeeds, and every sweep revisits expired rows that still point at an archive, so a transient filesystem error or a crash between the status write and the unlink is retried instead of abandoning the file. A failed unlink is recorded on the job (`error`) and fails the sweep so Inngest does not report cleanup complete. |
| `payments-expire-canceled` | `TZ=UTC 15 3 * * *` | — | Tears down subscriptions whose `cancelAt` passed (+1 day) for payment providers without period-end cancel (Stripe and manual rows are excluded at the query), then counts Stripe rows past `cancelAt` with no teardown webhook and warns with sample ids (observability only). Returns `{checked, tornDown, failed, staleStripe}`. `PaymentsService.expireCanceledSubscriptions`. |
| `payments-renewal-reminders` | `TZ=UTC 45 3 * * *` | — | Reconciles missing/elapsed PayPal, Apple, and Google billing schedules, then sends owner-only trial reminders within 3 days and annual renewal reminders within 7 days after refreshing live provider state. Stripe uses `trial_will_end`/`invoice.upcoming` webhooks. Per-charge `PaymentEvent` claims suppress duplicates across retries; returns `{checked, synced, reminded, failed}`. `PaymentsService.sendUpcomingReminders`. |

### Event-triggered functions

| id | Event | Config | Purpose |
|---|---|---|---|
| `analytics-sync-org` | `analytics/sync-org` | concurrency 5 | Per-org analytics: `step.invoke`s one `analytics-sync-integration` child per channel in parallel and **joins on every invocation** (`Promise.allSettled`) before post snapshots (cursor-paginated durable steps), anomaly detection, prune/rollup, shortlink snapshots, side-effects and the Monday summary — those all read channel snapshots, so none may run while a channel write is still in flight. |
| `analytics-sync-integration` | `analytics/sync-integration` | concurrency 10 | Per-integration channel snapshot, 7 days back (`INTEGRATION_DAYS_BACK`). Normally invoked by `analytics-sync-org`; the event trigger remains for manually emitted/legacy runs. |
| `analytics-backfill` | `analytics/backfill` | concurrency 10 | Backfill one integration's history. The one-time `channel analytics attribution backfill` step in `BackfillService` also enqueues it once per X/Instagram/Threads/TikTok channel, with id `analytics-attribution-backfill:{integrationId}`. |
| `post-import-published` | `post/import-published` | concurrency 2 | Import up to 50 owned posts from the last 30 days on connect/reconnect for X, Threads, Mastodon, and Bluesky. Insert-only and deduped by `(integrationId, releaseId)`; no publish, webhook, notification, streak, storage, or quota side effects. Emission ids are unique per connect: `post_import_${orgId}_${integrationId}_${randomUUID()}`. |
| `comments-sync-org` | `comments/sync-org` | concurrency 5 | Per-org comment sync; each webhook/notify step is its own `step.run` (no double-send on retry). |
| `media-jobs-poll-job` | `media/poll-job` | concurrency 15 | Poll one provider media job. |
| `media-render` | `media/render` | `concurrency: { limit: getRenderConcurrency() }` (`VIDEO_RENDER_CONCURRENCY`, default 3) | Local video render (Designer timeline + clip-merge) in a resource-capped Podman container. |
| `media-design-export` | `media/design-export` | `concurrency: { limit: getRenderConcurrency() }` | Async `.pdesign` bundle export (doc + all referenced assets + used custom fonts → zip artifact File), plus Designer Bulk Create (`operation: 'design-bulk-create'`): up to 200 rows become editable Designs, per-output/page PNG Files and a ZIP with `results.json`. Both are uncosted (`creditType: 'none'`); `DesignExportActivity` branches by operation and the media-jobs sweep routes `provider: 'design-export'` jobs here (never to the provider poll path), including its inline fallback when Inngest is off — so a swept Bulk Create job still reads its own payload instead of being failed as an expired `.pdesign` export. Bulk Create retains only per-row source metadata and preflights unique row-owned remote raster images sequentially with `safeFetch`, a streamed 20 MiB cap and magic-byte validation before any job/folder/Redis/event/output side effect; unchanged template assets such as remote SVG icons are excluded. It writes heartbeat status after each successful row, stops on a confirmed terminal status, and re-checks `processing` before completion so a sweep-failed job cannot be resurrected. Any row failure after enqueue fails the job and suppresses ZIP completion rather than reporting a partial batch as complete. Every artifact write (row PNGs and `.pdesign`s, the source template, `data.csv`, persisted local row images, and the batch ZIP) checks the hosted storage meter **before** the paid write and removes the just-written object if the save-time check still refuses it, so a near-cap org keeps no unreferenced object in its bucket; the export thumbnail copy gates and cleans up the same way. A Bulk Create runner that dies before its own catch runs is failed by the media-jobs sweep past the export budget: the sweep atomically claims `processing → failed` with the sweep error, waits for any in-flight write lease, rolls back the partial batch (designs, previews, generated/imported files, owned folder, batch row), and sends the initiator a targeted in-app failure notice; a lost claim leaves the completed/failed outcome untouched and sends no notice. Artifact writes and the sweep rollback serialize on a per-job lease so deletion cannot overlap an in-flight write and no artifact lands after the rollback snapshot; the lease owner renews the owner-checked lease while a write is in flight and the job is still `processing` (so a slow ZIP upload can outlast the 30-second TTL), stops renewing as soon as a sweep owns the failed outcome, and after the write re-checks both lease ownership and a conditional `processing → processing` heartbeat, discarding the just-written artifact if either was lost instead of leaving a row/object the sweep's rollback snapshot missed; the sweep waits a bounded lease window for a sweep-declared-failed job, locks and rolls back the batch and sends one failure notice, and queues any still-held lease for a later sweep pass instead of blocking media-job recovery or abandoning cleanup; a deletion failure during sweep recovery keeps the batch metadata, Redis state, and cleanup marker (treating already-absent 404/P2025 artifacts as deleted) so a later pass retries the rollback and sends the single failure notice only after every required deletion succeeds; the runner re-checks `processing` before each row and, under the lease, before each artifact write. A completed `.pdesign` export writes a best-effort personal in-app-only (`comms: false`) `media` notice for the initiating member linking to `/files`; the same member gets a failure notice on payload expiry, post-claim failure, or a sweep-declared stuck timeout (Bulk Create jobs keep their own outcome notice path). Notification errors never change the job status. Both this operation and the `.pdesign` export persist an in-app `media` notice to the initiating member when the artifact lands, so closing the dialog/view before the job finishes does not leave the result discoverable only in Files. The export runner refreshes the job heartbeat on every progress tick and re-reads the job before its terminal update, so a sweep-failed job is neither resurrected nor announced as ready (a losing runner discards its just-written artifact, and skips its own outcome notice). A `.pdesign` export artifact is stamped with `mediaJobId`; if the runner fails after saving it, or dies before recording completion, the runner's failure path or the stuck-export sweep discards the File row, zip blob and copied thumbnail so the failed job leaves no passive library artifact behind. Failed rows commit their error and cleared `artifactUrl` atomically with the status; a failure claim that loses to a committed completion keeps the artifact, and a completion claim that loses to a sweep failure discards the runner's own artifact. Bulk Create heartbeats are conditional `processing → processing` claims; its start, terminal completion (with artifact + `results.json`) and failure transitions are conditional claims too, so a sweep-declared-dead batch stays failed with its own reason and a runner's late completion cannot resurrect it. The job row carries the batch folder/ownership in `inputJson`, so a pending job whose 24 h payload expired fails through a `pending → failed` claim and removes the empty `DesignBatch` and the folder enqueue auto-created (a caller-selected folder is preserved). `.pdesign` exports use the same atomic status claims (`pending → processing`, `processing → completed`/`failed` with the outcome patch, and the sweep's `processing → failed`), so a sweep-timeout failure is never overwritten by a late runner and only one outcome is recorded. |
| `template-store-submission` | `template-store/submit` | concurrency 2 | Advances one durable Seller intake intent: per-output full-resolution MP4 rendering, one exact `.pdesign` build, idempotent multipart upload, status enrichment, and permanent artifact cleanup. Video render job readiness is checked before packaging. Rebuilds/rerenders are forbidden on uncertain-upload replay; the original bytes and key are reused. Uploads are capped at eight attempts with stable expiry and exponential backoff spanning about two hours. A failed render or definitive store refusal is terminal and cleaned up; render failures require a new intent. The current buffered multipart implementation holds one archive plus its renders in memory (600 MiB per-submission artifact cap, two concurrent submissions), with additional transient memory for Undici Blob copies; the planned disk-backed streaming/stall-watchdog replacement remains a deliberate follow-up. |
| `media-video-thumbnail` | `media/video-thumbnail.generate` | concurrency 5 | Generate + persist one video File's `thumbnail` beside the source. Sources up to 256 MB use the bounded buffer path; larger sources up to just under 2 GB stream through a capped temp file (120 s download cap), with 30 s per-ffmpeg-run and 16 MB JPEG caps. A five-minute org/file Redis lock serializes duplicate upload, preview and backfill generation plus replacement cleanup. Enqueued fire-and-forget by `/files/upload-*` and `completeJob`; idempotent when a thumbnail exists. Worst-case transient use is about 10 GiB across five maximum-size jobs in `os.tmpdir()`; keep that headroom if upload limits increase. |
| `org-portability-export` | `org/portability.export` | concurrency 1 | Streams an owner-requested `postmill.org-export.v1.1` archive into a private spool: NDJSON domains with authenticated SHA-256 digests, SHA-256 file and custom-brand-font assets, passphrase-wrapped credential bundle and HMAC manifest. Claim is atomic on pending status or processing status stale for one hour; a retry that cannot claim a still-processing job throws instead of checkpointing a successful step, and the hourly `org-portability-expiry` sweep re-dispatches any claim left stale, so an interrupted export is rebuilt without a new owner request. Completion/failure/expiry clears the deployment-encrypted temporary archive key. Completion (export and import) is a conditional update on `processing`; a lost claim (job expired/failed meanwhile) discards the worker's archive/rolls back the import, so a row is never both expired and completed. The non-ZIP64 archive ceiling is 4 GiB minus 1 MiB and 65,000 entries; the default spool is `${TMPDIR}/postmill-org-archives`. |
| `org-portability-import` | `org/portability.import` | concurrency 1 per organization | Runs validation (`uploading → validating → ready`) and import (`ready → pending → processing → completed`) outside HTTP requests for v1 and v1.1 archives. Validation reads only the manifest centrally before unwrapping the key; the worker authenticates every domain/asset. Transient validation failures preserve the spool and return to `uploading` for a user retry with a fresh event ID; invalid archives fail permanently. Import extracts once, streams artifacts into destination base storage, re-encrypts secrets, remaps IDs and brand-font paths, and uses batched inserts in one transaction that also completes the job. Active members receive standard invites rather than auto-joining; disabled memberships are skipped. Imported channels/providers/automation are disabled, missing source assets clear their references, and missing font entries are removed. Template Store submission runtime state is excluded so an import cannot resume source-instance store jobs. |
| `send-email` | `email/send` | — (no `rateLimit`: the former 1-email/sec global bucket made the self-hosted executor silently drop same-second emails; flood control is the 24h notification dedup at the source) | Send one email via `EmailActivity.sendEmail`. |
| `digest-send-one` | `digest/send-one` | concurrency 5 | Claim and send one digest batch synchronously in the step; queue rows are deleted only after the provider reports success, so a failed or skipped delivery stays pending for the next sweep. Concurrency is bounded to 5 simultaneous deliveries so the 09:00 daily/weekly fan-outs and instant sweep cannot burst the email provider into throttling and retries; Inngest queues excess events (no function `rateLimit`, which would drop them). |
| `agent-digest-org` | `agent/digest-org` | concurrency 2 | Generate + notify one org's agent digest (two `step.run`s so an ack-loss retry never re-spends on the LLM). |
| `comms-inbound` | `comms/inbound.message` | `concurrency: { limit: 1, key: 'event.data.configId' }` | One inbound chat-app message: connect-code claim or agent turn + DM reply (`CommsInboundService.process`). Senders stamp event ids `comms-inbound:{configId}:{messageId}` so provider retries dedupe. |
| `comms-matrix-sync-one` | `comms/matrix.sync-one` | `concurrency: { limit: 1, key: 'event.data.configId' }` | One `/sync` round for one Matrix config; emits `comms/inbound.message` per event (Matrix `event_id` as the dedupe id), then commits the new cursor in a later step. A crash before emission replays the checkpointed poll result; a crash after emission re-sends the same dedupe ids instead of skipping the batch. Per-config concurrency 1 protects the cursor. |
| `autopost-process` | `autopost/process` | `cancelOn: [{ event: 'autopost/cancel', if: 'async.data.id == event.data.id' }]` | Process autopost, `step.sleep('wait-1h','1h')`, re-emit `autopost/process` (self-loop, **no event id** — a constant id would kill recurrence). |
| `refresh-token` | `integration/refresh-token` | `cancelOn: [{ event: 'integration/refresh-token/cancel', ... }]` | Refresh one integration token; self-chains with `retries` counter in event data, capped at `MAX_REFRESH_RETRIES = 5`; next cycle id `` `refresh_${integrationId}_${randomUUID()}` `` (unique per cycle — a constant id lands in the dedupe store and black-holes the chain). |
| `streak-tracker` | `streak/start` | `singleton: { key: 'event.data.organizationId', mode: 'cancel' }` | 22h sleep → streak reminder via `postActivity.notifyStreakReminder` (NotificationService, category `streak`) → 2h sleep → streak end. Every successful publish emits one `streak/start` event with an event-unique id (post id + uuid4) so a daily poster's new tracker supersedes the previous run without hitting Inngest's 24h event-id dedupe (KAN-2759). The org-scoped singleton cancels any prior run without relying on cross-event ordering, so concurrent publishes leave a single active tracker; a failed send leaves the previous tracker untouched. |
| `post-publish-${taskQueue}` | `post/publish` with `if: event.data.taskQueue == "${taskQueue}"` | `concurrency: { limit, key: 'event.data.organizationId' }`; `cancelOn: [{ event: 'post/cancel', if: 'async.data.postId == event.data.postId' }]` | One function per unique provider task-queue (base identifier, e.g. `post-publish-instagram`). Limits derived from `providerModules` (`apps/backend/src/providers.generated`) — the most conservative `maxConcurrentJob` wins when variants share a queue. Handles sleep-until-publish, atomic `claimForPublish`, per-channel publishing, plugs, repeat-post re-emission (id `` `post_${post.id}_repeat_${currentIndex}_${nextOccurrence.valueOf()}` ``). Once a provider accepts the post, post-publish bookkeeping (`update-post`, `notify-published`) is outside the publish try: a bookkeeping failure never flips the live post to ERROR or sends a false "post failed" notification. A terminal `update-post` failure retries the write once in `record-published` (never rethrown: a failed run would leave the row PUBLISHING for the stale-claim recovery to flag ERROR), while `notify-published` is best-effort. Re-reads the organization pause after scheduling sleeps and before claims/side effects; delayed comments/plugs wait for `post/resume`, while queued and repeat work exits without an error. Resume-dispatched repeats carry `scheduledAt`. A provider result with `status: 'outcome_unknown'` (accepted write, platform id unconfirmed) is not treated as a definite failure: any resolved partial ids are saved and named with their release URLs in the verification message, the row is marked `ERROR`, and `notifyPostPublishOutcomeUnknown` is sent without `post.failed` or published-notification side effects. |

## 3. Patterns

### 3.1 Cron fan-out

Cron does **no per-org work**. It reads org ids in one `step.run('get-org-ids', ...)`, then
`step.sendEvent('fan-out-*', orgIds.map(organizationId => ({ name: '<domain>/sync-org', data: { organizationId } })))`.
The per-org event function runs with its own concurrency cap, so a slow org never blocks the
sweep. Canonical example: `analytics-collection.ts` (mirrored by `comments-collection.ts`,
`agent-digest.ts`, `media-jobs-poll.ts`).

### 3.1a Joined fan-out (`step.invoke`)

When later steps in the **same** function read data written by fanned-out work, a
fire-and-forget `step.sendEvent` is not a fan-out — it is a race: the send returns once the
event is accepted, not once the child runs. `analytics-sync-org` therefore creates its
per-channel children with parallel `step.invoke` calls and joins them
(`Promise.allSettled`) before its dependent reads (anomaly detection, prune/rollup,
`analytics.snapshot_complete`, weekly summary). `step.invoke` is durable/memoized like any
other step, scopes retries to one child, and respects the child function's own
`concurrency`. The child is referenced by id with `referenceFunction({ functionId })` so the
factory does not need the child's `InngestFunction` object. Keep the child's event trigger if
manual/legacy emitters still use it. Use `allSettled`, not `all`, when a single failed child
must not discard the other channels' dependent work.

### 3.2 Steps & retries

- Every side effect gets its **own** `step.run('<unique-step-id>', fn)` — memoized, so a
  retry/resume skips completed steps (no double-send).
- **No `retries:` option is set in any function config.** Retry semantics come from:
  Inngest defaults; `BadBodyError extends NonRetriableError` (stop retrying);
  `RefreshTokenError extends NonRetriableError` (stop retrying a dead token — the publish
  pipeline refreshes it and explicitly re-runs the post step); self-chained loops carrying
  `retries` in event data (`refresh-token`).
- Non-fatal side-effect steps swallow errors: `await step.run(...).catch(() => {})`
  (e.g. `prune-email-logs`, the four side-effect steps in `analytics-sync-org`).
- `step.sleep` between steps is durable (autopost 1h loop, streak 22h/2h, post-publish
  wait-until-publish-date).
- Pure env parses are intentionally **not** wrapped in `step.run` (see `comments-collection`
  `getDaysBack`). The sweep interval is read synchronously at function registration to configure
  `rateLimit`; it is not a handler step.

### 3.3 Activity pattern

Function factories are thin: `createX(activity)` returns
`inngest.createFunction({ id, triggers: [...] }, ({ step, event }) => step.run(...activity.method...))`.
All domain logic (Prisma via repositories, provider calls, notifications) lives in
`libraries/nestjs-libraries/src/inngest/activities/*.activity.ts` `@Injectable()` classes.
Wiring in function files; logic in activities. Never import Prisma in
`apps/backend/src/inngest/functions/`.

### 3.4 Run ledger

`trackRun(step, runRepo, functionId, work)` (`apps/backend/src/inngest/functions/track-run.ts`)
wraps a **cron** function's work in three memoized steps: `${functionId}:track-start` →
`recordStart` (returns `startedAt` ISO), then on settle `track-complete` / `track-failed`
(the failure path re-throws so Inngest still sees the error). Keep trailing `step.sleep`
**outside** the wrapped `work` so sleep is excluded from the recorded duration.

Backed by Prisma model `InngestFunctionRun` (schema.prisma ~L1938): one row per function
(upsert on unique `functionId`), columns `startedAt`, `completedAt`, `durationMs`,
`status` (`running|completed|failed`), `error`. Bounded — never grows with run count.
Consumed by `HealthService` (`apps/backend/src/services/health.service.ts:131`,
`inngestRunRepository.getAllLatest()`) for `/health`. Used by: `analytics-collection`,
`comments-collection`, `media-jobs-poll`, `missing-post-finder`, `campaign-tag-purge`,
`retention-purge`, `payments-expire-canceled`, `payments-renewal-reminders`.

### 3.5 Stale `QUEUE` and `PUBLISHING` recovery (KAN-948, KAN-1084)

`claimForPublish` writes `state: PUBLISHING`, `publishClaimedAt` and `publishRunId` in one
atomic update. The top-level claim covers only the event row and stays `QUEUE`-only; each
follow-up thread child (including trailing children after a resumed child retry) claims itself
with `claimChildForPublish` in its own memoized step right before posting, after any comment
delay/resume and organization-pause wait, so stale recovery cannot reset a live
claimed-but-not-attempted child to `QUEUE` during the wait. The child claim accepts `QUEUE`,
`DRAFT` (a draft thread whose root was scheduled through `changePostStatus`) and `ERROR` (a
failed root's aged-out children after a retry), and stops on `PUBLISHING` so a child owned by
another run is never double-posted; `PUBLISHED` stays excluded so retried recurring occurrences
keep their repost rule (KAN-2817). When the
run reaches the provider, `markPublishAttempt` stamps `publishAttemptedAt` inside the existing
provider step — `post-social` for the root row and `post-comment` for every thread child — before
the provider call, so an in-flight run replays its memo instead of re-stamping. Without the child
claim and attempt stamp, a run that died after posting a follow-up comment would be seen as
claimed but never attempted (or left in an unreachable `QUEUE`) and the root-only finder and
retry paths could never recover it. When this run won a row's `QUEUE → PUBLISHING` claim and its
attempt stamp then matches zero rows (the claim was lost), the provider call is skipped rather than
publishing against a stale claim; once stamped, a retried follow-up comment that dies after posting
is therefore flagged `ERROR` for review rather than reset to a `QUEUE` the finder never
re-dispatches. Rows this run did not claim are never gated on the stamp: repeat occurrences keep
their row `PUBLISHED` (`claimForRepeat` only advances `lastRepeatOccurrence`), and a retried
recurring occurrence reposts already-`PUBLISHED` thread children from the earlier occurrence, so
their zero-row attempt stamp is expected and never skips the publish.

A stale `PUBLISHING` row is **never** put back on the automatic publish path just because its
run died — the run may have called the provider and then lost `update-post` and `mark-error`
(a long DB outage), so re-queueing would publish twice.

`PostsRepository.recoverStalePublishing()` (called by `PostActivity.recoverStalePublishing`
in its own memoized durable step in `missing-post-finder`, before the QUEUE finder step) uses
the same 2-day `publishDate` floor as the finder, but measures staleness from
`publishClaimedAt` (older than 3 h), not `publishDate`: a recovery-enqueued run already has an
old publish date and must not be flagged while it is still live. A row with no
`publishClaimedAt` was claimed before the column existed; it keeps the old clock (`publishDate`
older than 3 h), so a run in flight at deploy is not flagged. The step returns only the rows
this pass actually moved to `ERROR`; each flagged row's cancel and review notice then run in
its own `step.run` from that memoized list (KAN-2371), so a failed send retries instead of
being skipped after the rows have already left `PUBLISHING`. Those per-row steps are started
independently and allowed to settle before any failure is re-thrown (KAN-2410), so one row
that keeps failing cannot block later rows from receiving their cancel event and notice;
completed rows stay memoized on replay while failed rows retry. KAN-2598 bounds this sweep:
`recoverStalePublishing` selects at most `STALE_PUBLISHING_BATCH_SIZE` (50) stale rows per
hourly run, oldest first, and only moves that batch out of `PUBLISHING` — remaining rows stay
eligible for later sweeps (the state transition is the cursor), and the side-effect steps run
through a pool capped at `STALE_PUBLISHING_NOTIFY_CONCURRENCY` (5) in flight. A large outage
backlog therefore cannot exceed Inngest step capacity or flood cancel events / notifications.
It partitions stale rows:

- **claimed but never attempted** (`publishClaimedAt` set, `publishAttemptedAt` null) — the
  run died before reaching the provider (for example in `get-posts-list`, a pause check or a
  token refresh). A **root** row (`parentPostId` null) resets to `QUEUE` so the finder retries
  it. A **thread child** (`parentPostId` set) is flagged `ERROR` instead (KAN-2776): the
  finder only dispatches root rows and `Retry` accepts only `ERROR`, so a reset child would be
  stranded in an unreachable `QUEUE` state. It follows the same cancel/review-notice flagged
  path so a lingering run stops and the user can retry the follow-up. A retried child claims
  only after its comment-delay and resume wait, immediately before the provider attempt
  (KAN-2776), so a live delayed retry is never left claimed-but-unattempted during the wait;
  the claim → attempt gap remains the only window that can be flagged as dead.
- **attempted** (`publishAttemptedAt` set) — the outcome is unknown; the provider may have
  accepted the post. Move the row to `ERROR` with `STALE_PUBLISHING_REVIEW_MESSAGE`, send
  `post/cancel` so any lingering run stops, and send the neutral
  `notifyPostPublishOutcomeUnknown` notice (`post_failed` category, stating the outcome is
  unknown and the channel must be verified). It deliberately does **not** emit the
  `post.failed` webhook, because that signal means the post definitely failed and would
  invite a retry that could double-publish. An operator verifies the channel before
  rescheduling.
- **unstamped** (no `publishClaimedAt` at all, e.g. rows already `PUBLISHING` at deploy) —
  once their `publishDate` is more than 3 h old, treat as potentially published: flag
  `ERROR` the same way rather than re-queueing.

A stale release id is **not** evidence: `updatePost` writes `state: PUBLISHED` and the release
id together, so a `PUBLISHING` row with a release id holds one from an earlier cycle.

**Aged out (KAN-1084).** Two passes run before `recoverStalePublishing`, so neither the finder
nor the reset can leave a row nonterminal forever:

- `flagAgedOutQueueAsError` — eligible QUEUE rows whose `publishDate` is more than 2 days
  overdue move to `ERROR` with `AGED_OUT_QUEUE_ERROR` ("missed its scheduled time"), including
  thread children (KAN-2776), which the root-only finder never dispatches. Child rows share the
  root `publishDate` but are actually published after the run waits each child's `delay`
  sequentially, so a child is aged out only once its own due time (the freshest `publishDate`
  along its ancestor chain — the shared root date, or a retried child/ancestor's fresh
  `publishDate` — plus the cumulative comment delays from there through the child) is more
  than 2 days overdue, and never while an ancestor is actively `PUBLISHING` under a fresh
  claim; long active threads and later siblings of a resumed retry are therefore not flagged
  as missed-schedule errors. They are **not**
  dispatched, so a months-old post is never published unexpectedly on the first sweep after an
  outage or upgrade. There is no `post/cancel`, no notification burst, and `Retry` (which
  accepts `ERROR`) reschedules them when the user chooses.
- `flagAgedOutPublishingAsError` — PUBLISHING rows past `recoverStalePublishing`'s 2-day
  `publishDate` floor move to `ERROR` with `AGED_OUT_PUBLISHING_ERROR`, but only when
  `updatedAt` is also older than 3 h. The claim bumps `updatedAt` without changing an old
  `publishDate`, so the guard prevents flagging a recovered run that is still queued behind
  per-organization concurrency. No `post/cancel`, no notification; `Retry` is the recovery.

**Upgrade behavior.** The first hourly sweep after deploying will move existing eligible QUEUE
and PUBLISHING rows more than 2 days overdue to `ERROR`. They are retryable, but they are not
published automatically; review the channel and retry only the posts that should still go out.

Do not "simplify" this back to an unconditional `PUBLISHING → QUEUE` update: that was the
double-publish bug. The flagging pass removes rows from `PUBLISHING`, and the reset write
re-checks `publishAttemptedAt: null`, so re-running the sweep is idempotent and cannot race a
live attempt into a re-queue. The `ERROR` flags are committed in one conditional batch update
(`updateManyAndReturn`), so a mid-batch write failure commits none of them and the retried
Inngest recovery step still reports every eligible row for cancel/review-notice side effects.

## 4. Recipe: add a new function (5 steps)

Verified against `analytics-collection.ts`. Touch points in order:

1. **Domain logic** — add/extend a method on the matching activity in
   `libraries/nestjs-libraries/src/inngest/activities/<domain>.activity.ts` (e.g.
   `AnalyticsActivity.getAllOrganizationIds`). New domains: create a new `*.activity.ts`
   `@Injectable()`. Activities call repositories/services — never Prisma directly outside
   repositories (see `agents/backend.md`).
2. **Event type + factory** — if event-triggered, add the event to `InngestEvents` in
   `libraries/nestjs-libraries/src/inngest/inngest.types.ts` and export its
   `eventType(name, { schema: staticSchema<...>() })` (type-only schema; pass the eventType
   directly as the trigger). Create `apps/backend/src/inngest/functions/<name>.ts`:
   ```ts
   export const createMyJob = (myActivity: MyActivity, runRepo: InngestRunService) =>
     inngest.createFunction(
       { id: 'my-job', concurrency: 1, triggers: [{ cron: 'TZ=UTC 0 4 * * *' }] },
       // crons are 'TZ=<IANA> <expr>' strings; events: triggers: [myJobEvent]
       async ({ step }) =>
         trackRun(step, runRepo, 'my-job', async () => {
           const orgIds = await step.run('get-org-ids', () => myActivity.getAllIds());
           if (orgIds.length > 0) {
             await step.sendEvent('fan-out-my-job',
               orgIds.map((organizationId) => ({ name: 'my/job-org' as const, data: { organizationId } })));
           }
         })
     );
   ```
3. **Register the activity** in `libraries/nestjs-libraries/src/inngest/inngest.module.ts`
   `providers` **and** `exports` (both lists are kept identical).
4. **Thread through** `apps/backend/src/inngest/functions/index.ts`: add the activity to the
   `InngestActivities` interface and append `createMyJob(activities.myActivity, activities.inngestRunService)`
   to the `createFunctions` array.
5. **Inject in** `InngestService` (`libraries/nestjs-libraries/src/inngest/inngest.service.ts`):
   add the activity as a constructor parameter and pass it into the `createFunctions({...})`
   argument object. New services an activity needs are injected into the **activity's**
   constructor (registered via its own module or `InngestModule`), not the function factory.

If a new emitter sends the event from feature code, gate it: `if (isInngestEnabled()) { await inngest.send(...) }`.

## 5. Idempotency

**Event ids (the `id` field of `inngest.send`/`step.sendEvent`) must be event-unique or
deliberately deterministic — never a constant.** A constant id lands in Inngest's dedupe
store and black-holes every later send (reschedules silently never fire). Real patterns:

- **Recurring loops get NO id or a unique-per-cycle id.** `autopost-process` re-emits
  `autopost/process` with no `id` (comment: a constant id "would dedupe every hourly hop
  against the activation event, killing recurrence"). `refresh-token` uses
  `` `refresh_${integrationId}_${randomUUID()}` `` per cycle.
- **Cron fan-outs get NO id** — each sweep must produce a fresh sync; a stable id would
  dedupe all later sweeps into the first (`analytics-collection.ts:32`).
- **Once-per-period work gets a deterministic content key** so executor retries dedupe but
  later legit sends pass:
  - `email/send` enqueue (`email.service.ts:50`): `` `email_${sha256(to:subject:html).slice(0,32)}_${minuteBucket}` ``
    — body in the digest so two distinct same-minute mails (rotated reset tokens) are not collapsed.
  - Digest fan-out: `` `digest:daily:${userId}:${organizationId}:${today}` ``.
  - Digest delivery key: `` `digest_delivery_${deliveryId}` `` — not an event id. It is
    passed to `sendEmailSync` as the provider idempotency key; `sendOneDigest` claims the
    user/org's queue rows by moving them under one `deliveryId` into
    `NotificationDigestDelivery` with a single-owner claim token and lease
    (`deliveryClaimToken`, `deliveryLeaseUntil`), records `deliveryEnqueuedAt` only
    after the provider reports `sent`, then deletes the batch. The claim token is the
    stable `digest/send-one` event id, so an Inngest step retry resumes its own active
    claim; a competing caller with a different token gets no rows. `sendOneDigest` loops
    the claim until empty, so rows queued after the staged batch go out in the same run.
    Staging claimed rows out of `NotificationDigestQueue` keeps them invisible to v1.7.0
    workers during a rolling upgrade. The lease is heartbeated while the provider send is
    in flight so a slow send keeps ownership. Failed/skipped sends release the claim, and
    an expired lease allows exactly one takeover of the same `deliveryId`.
  - Per-integration analytics: `` `analytics:channel:${organizationId}:${integration.id}:${today}` ``.
  - Repeat-post re-emission: `` `post_${post.id}_repeat_${currentIndex}_${nextOccurrence.valueOf()}` ``.
    The event carries `occurrenceDate`; using the next occurrence timestamp keeps the id stable across
    retries of that occurrence while preventing different occurrences from deduping each other. Repeat
    events also carry `repeatGeneration`; each occurrence must win the atomic `claimForRepeat` guard,
    which rejects duplicate occurrences and generations superseded by an imperative restart.
  - Resume-dispatched future repeats: `` `post_${post.id}_resume_${uuidv4()}` `` with `scheduledAt`
    for the next strictly future occurrence. Missed repeat occurrences are never emitted. The restart's
    `post/cancel` and `post/publish` events are sent in one batch. Resume dispatch intents persist until
    all wake/restart sends succeed, so another Resume can retry them even after the organization pause
    has cleared. Retries are conditionally claimed and schedule repeats strictly after the retry time,
    never at the original transition cursor. The calendar pause status exposes unfinished dispatches
    and offers a Retry resume action.
- **Step ids** (`step.run('<id>', ...)`) must be unique within a function and stable across
  code versions — changing a step id re-runs that step on in-flight resumes.

## 6. Scheduling rule

**Inngest crons are the real scheduling path.** `@nestjs/schedule` exists as the exception:
`apps/backend/src/app.module.ts:37-40` loads `ScheduleModule.forRoot()` only when
`featureFlags.isEnabled('cron')` (`DEV_DISABLE_CRON` env, `feature-flags.service.ts:33`).
The sole `@Cron` user is `SessionCleanupService`
(`apps/backend/src/services/session-cleanup.service.ts`, `@Cron('0 3 * * *')`), which wraps
its sweep in a distributed Redis lock (`acquireLock('cron:session-cleanup', 3600)`) so only
one replica runs it. Prefer an Inngest cron function for anything new — it gives durable
steps, retries, the run ledger, and per-org fan-out for free.

## 7. Local dev

```bash
docker compose -f docker/docker-compose.dev.yaml --profile jobs up -d   # postgres + redis + Inngest dev server
```

- The `jobs` profile starts `postmill-inngest` (`inngest dev -u http://postmill-app:3000/api/inngest`),
  dev-server UI + event API on **http://localhost:8288**. It retries discovery until the
  backend is up, so start order doesn't matter.
- Set `USE_INNGEST=true` in the backend env or events are silently skipped at emit time
  (`isInngestEnabled()`).
- Functions **sync via the served endpoint**: the dev server hits `/api/inngest` (PUT) on
  connect/poll; restarting the backend (or hitting the endpoint) re-registers the current
  `getFunctions()` list. No separate worker process exists — the backend process executes steps.
- `DEV_DISABLE_CRON=true` disables the `@nestjs/schedule` module only; it has **no effect**
  on Inngest crons. To disable Inngest, unset `USE_INNGEST`.
- Health: `/health` surfaces per-cron latest-run status from the `InngestFunctionRun` ledger and reports `missingRequiredFunctions` when a required handler such as `template-store-submission` is absent. Sell Design preflight refuses new submissions while this list is non-empty. Boot Guard checks the built backend's health manifest, not merely the introspection HTTP status/function count. Separately, `media-jobs-poll` stops redispatching a submission that makes no progress for `TEMPLATE_STORE_QUEUED_TIMEOUT_MS` (default 30 minutes): an unconsumed `queued` intent (whether the handler is missing or the queue is busy), or a video intent stuck in `rendering` after all its renders finished, is marked `failed` with `handler_unavailable` and can be resumed after the app is re-synced. A video intent with a render still running stays active.

## 8. Testing

Specs live next to the code: `apps/backend/src/inngest/functions/*.spec.ts` (factories) and
`libraries/nestjs-libraries/src/inngest/activities/*.activity.spec.ts` (activities). Run with
`vitest run --root apps/backend` / `vitest run --root libraries/nestjs-libraries`
(see `agents/testing.md`).

Factory-spec pattern (canonical: `analytics-collection.spec.ts`):

1. Mock the client module so no real Inngest connection happens:
   ```ts
   vi.mock('@postmill-ai/nestjs-libraries/inngest/inngest.client', () => ({
     inngest: { send: vi.fn(), createFunction: vi.fn() },
   }));
   ```
2. Capture the handler and invoke it directly:
   `captureFunctionHandler(vi.mocked(inngest.createFunction))` (from
   `apps/backend/src/inngest/test/step.mock.ts`) stores the 2nd `createFunction` arg; call
   `createX(mockActivity, mockRunRepo)` then `getHandler()({ step, event })`.
3. `createMockStep()` executes `step.run(id, fn)` inline (`fn()` immediately), stubs
   `sleep`/`sendEvent`/`waitForEvent`.
4. Assert on three levels: registration (`expect(inngest.createFunction).toHaveBeenCalledWith(
   expect.objectContaining({ id: 'analytics-collection', concurrency: 1,
   triggers: [{ cron: 'TZ=UTC 0 2 * * *' }] }), expect.any(Function))`), step ids
   (`expect(step.run).toHaveBeenCalledWith('get-org-ids', ...)`), and activity calls
   (`expect(analyticsActivity.getAllOrganizationIds).toHaveBeenCalled()`).

Activity specs are plain service tests (mocked repositories); `inngest-run.repository`
has an integration spec (`inngest-run.repository.int-spec.ts`, run via
`pnpm run test:int`).

## Checklist

- [ ] Event added to `InngestEvents` in `inngest.types.ts` (event-triggered functions).
- [ ] Domain logic in `activities/*.activity.ts`; **no Prisma/provider calls in `apps/backend/src/inngest/functions/`**.
- [ ] Factory `createX(activity...)` in `apps/backend/src/inngest/functions/<name>.ts` with a **new unique function id** (never reuse `post/publish`-style event names as ids).
- [ ] Cron trigger uses `'TZ=<IANA-zone> <cron-expr>'` string form.
- [ ] Every side effect in its own `step.run('<unique-stable-step-id>', ...)`; trailing `step.sleep` outside `trackRun`.
- [ ] Event `id` field: absent for recurring/fan-out sends, or deterministic content key (`digest:...`, `email_<sha>_<bucket>`) — never a constant.
- [ ] Cron functions wrapped in `trackRun(step, runRepo, '<functionId>', ...)` (feeds `/health`).
- [ ] Activity registered in `inngest.module.ts` providers **and** exports.
- [ ] `InngestActivities` + `createFunctions` updated in `functions/index.ts`; constructor param added in `InngestService`.
- [ ] Emitters gated with `isInngestEnabled()`; `USE_INNGEST=true` set for local dev.
- [ ] Factory spec written with `vi.mock` on `inngest.client` + `captureFunctionHandler`/`createMockStep`; asserts id, trigger, step ids, activity calls.
- [ ] New function appears in the Inngest dev UI (http://localhost:8288) after backend restart.
- [ ] Did NOT add `@nestjs/schedule` `@Cron` for new work — Inngest cron instead.
