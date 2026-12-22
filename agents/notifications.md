# Notifications: the single chokepoint

LLM-facing ruleset for user-facing notifications in the Postmill monorepo. Cross-refs:
`agents/backend.md`, `agents/jobs.md`, `agents/providers/email.md`.

## The chokepoint rule

- **`NotificationService` is the SINGLE chokepoint for user-facing email + in-app +
  push** — `libraries/nestjs-libraries/src/database/prisma/notifications/notification.service.ts`.
  Feature code MUST NOT call `EmailService`
  (`libraries/nestjs-libraries/src/services/email.service.ts`) directly. Why: only the
  chokepoint applies per-user master/category toggles, digest batching, member
  filtering, and HTML escaping; bypassing it sends mail users opted out of.
  (`EmailService` remains the transport used by `NotificationService` itself and by
  non-preference system mail such as auth/password flows.)
- Internal wiring (constructor, :35-42): `NotificationsRepository` (in-app rows),
  `EmailService` (email), `OrganizationRepository` (team lookup — a
  `// layering: sanctioned leaf-read`, :4-8), `NotificationPreferenceService`,
  `PushNotificationService`, `NotificationDigestService`.

## `notify()` API

`notify(options: NotifyOptions): Promise<NotifyResult>` — `notification.service.ts:105`.
`NotifyResult` is `{ inApp: boolean }`: it is `true` only when at least one targeted
recipient passed the in-app gate and the shared row was actually stored. `notify` still
resolves without a row (and `inApp: false`) when every recipient has the channel off, so
a caller that promises a persistent receipt must check it. `NotifyOptions` (:19-31):

| Field | Type | Required | Effect |
|---|---|---|---|
| `orgId` | `string` | yes | Org whose (active) members are fanned out to. |
| `category` | `NotificationCategory` | yes | One of the 10 categories; drives per-category toggles. |
| `title` | `string` | yes | In-app title, email subject, push title. |
| `message` | `string` | yes | In-app content, email body, push body. |
| `link` | `string` | no | Stored on the in-app row (deep link). |
| `metadata` | `Record<string, any>` | no | Stored on the in-app row; stringified into push `data`. |
| `channels` | `Partial<ChannelToggles> & { comms?: boolean }` | no | Caller cap per channel; merged over `{ email: true, push: true, inApp: true, comms: true }`. |
| `digest` | `boolean` | no | `true` ⇒ email obeys per-user `digestFrequency` (see Digest). Default `false`. |
| `override` | `boolean` | no | `true` ⇒ skip all preference gates (used by `broadcast`, the transactional cancellation email, and the confirmed-action comms receipt). Default `false`. |
| `targetUserIds` | `string[]` | no | Restrict fan-out to these members. |
| `inAppTargetUserId` | `string` | no | Address the shared in-app row to one member (list, unread count, read/delete). Use for personal activity; email/push still follow `targetUserIds`. |
| `html` | `string` | no | Trusted, already-escaped HTML body for the email (immediate or digest-queue). When omitted, `message` is escaped and used. |

Reads/counts/feeds in `NotificationsRepository` filter to
`targetUserId IS NULL OR targetUserId = caller`; the org-wide feed
(`getNotificationsPaginatedForOrg`) and public API only see untargeted rows, and
mark-read/delete apply the same visibility clause.

Fan-out mechanics (`notify`, :105-194):
1. `OrganizationRepository.getTeam(orgId)`; members with `disabled` membership or
   `user.activated === false` are skipped (:127-130).
2. Preferences batch-loaded via `NotificationPreferenceService.ensureDefaultsForUsers`
   (:134) — missing users get persisted defaults.
3. Per member per channel: enabled iff `channels[ch] && masters[ch] &&
   categories[category][ch]` (`_channelEnabled`, :92-103); `override: true` short-
   circuits to enabled; an unknown/legacy category gates on the master only. Email
   recipients also exclude placeholder login addresses (`isPlaceholderLoginEmail`) that
   can never be mailed.
4. In-app: ONE shared `Notification` row created only if ≥1 in-app recipient,
   with one `NotificationDelivery` delivery row per recipient and
   `recipientScoped = true` (:160-171; see "Recipient-scoped in-app state"). When `inAppTargetUserId` survived the
   fan-out filters, `Notifications.targetUserId` is also stored so the row is
   addressed only to that member; it is never stored for a filtered-out target.
   Email: immediate or digest-routed; delivery failures are logged and swallowed so a
   retried caller never duplicates the committed in-app row. Push: per-user FCM send.
5. **Comms (4th bucket)**: when `channels.comms`, the active-member ids are handed to
   `CommsDeliveryService.sendToUsers` (`libraries/nestjs-libraries/src/comms/`), which DMs
   linked chat apps (Slack/Telegram/Discord/Matrix/LINE). Gating is **only** each
   `CommsUserLink` row's `categories` JSON (admin-set checkboxes in settings → comms) —
   `NotificationPreference` masters/categories deliberately play NO part; `override` bypasses
   the checkboxes (broadcasts). Delivery failures are logged redacted and swallowed — a dead
   bot never fails `notify()`. See `agents/providers/comms.md`.
6. `notify` returns `{ inApp }` — whether step 4 actually stored the in-app row. Callers that
   must guarantee a persistent notice (the confirmed-action comms receipt) check it instead of
   assuming success because the call resolved.

### Recipient-scoped in-app state

`NotificationDelivery` is the per-user delivery boundary, not just a read marker:
`notify()` inserts one row for every `inAppUserIds` entry (after target and
preference gating) with `readAt = NULL`, and stamps the `Notifications` row
`recipientScoped = true`. `readAt` is set only by that recipient's
mark-read/read-all call, and `deletedAt` is that recipient's own soft delete.
List, paginated list and unread-count queries require a live delivery row for a
`recipientScoped` row, so targeted alerts (e.g. owner-only quota warnings) and
alerts a member opted out of never appear in another member's bell. Deleting a
notification never hides it for other recipients. The public API's
organization-wide `/notifications` list deliberately ignores per-user delivery
state — its API key is the authorization boundary.

**Staged mixed-version compatibility (KAN-2308).** v2.0.0 deploys over v1.7.0
replicas that only know `Notifications` and `NotificationRead`, and base
`getUnreadCount` treats *any* `NotificationRead` row as "read". To keep a
rolling deployment safe:

- `NotificationRead` remains the legacy read-marker table. Its `readAt` stays
  `NOT NULL DEFAULT CURRENT_TIMESTAMP` so base Prisma clients read every row
  cleanly, and the migration does not backfill unread rows into it. Base writers
  create `Notifications` with `recipientScoped = false` (the column default).
- Head writers create `NotificationDelivery` rows and never create unread
  `NotificationRead` rows on create, so base readers still count new
  notifications as unread (`reads.none`) and see their list entries. Head
  mark-read/read-all also upserts the legacy `NotificationRead` marker, so base
  readers observe read state written by head replicas; head reads honor a legacy
  `NotificationRead.readAt` written by a base replica too.
- Head readers accept both shapes: `recipientScoped` rows require the caller's
  live `NotificationDelivery` row, while legacy rows (`recipientScoped = false`,
  including rows an old writer creates during the transition) keep pre-fix
  org-wide visibility and unread state. Head deletes on both legacy and scoped
  rows use a `NotificationDelivery.deletedAt` tombstone without hiding the row
  from other members and without writing a `NotificationRead` row (so a base
  reader still counts a head-deleted legacy row as unread rather than read).
- `BackfillService` runs a repeatable boot reconciliation
  (`backfillNotificationDeliveries`): for every legacy `Notifications` row with
  `recipientScoped = false`, it materializes one `NotificationDelivery` per
  current org member (or just `targetUserId` for a targeted row, skipping a
  missing addressee whose `User` row was deleted), copying existing legacy
  read/delete markers, then flips `recipientScoped = true`. Scoped rows are never
  re-expanded, so a scoped notification whose delivery rows were all removed
  (for example by a deleted user cascade) stays hidden. It is idempotent
  (`skipDuplicates`) and pages in batches so transition rows old replicas wrote
  after the previous boot are healed on the next boot. No full old-writer drain
  is required before the migration; draining old replicas and restarting a head
  replica (or any later deploy) runs the reconciliation after they are gone.
- Org export includes the `notificationDelivery` relation domain and org import
  preserves `Notifications.recipientScoped` plus `NotificationDelivery` rows
  (collapsed onto the destination owner, preserving `readAt` and `deletedAt`)
  alongside real legacy read/delete markers (not unread placeholders), so scoped
  notifications and head-deleted tombstones round-trip. Older archives without
  `NotificationDelivery` still import as legacy unrowed notifications visible
  and unread to the destination owner through the legacy fallback.

Convenience senders already on the service — use them when they fit instead of raw
`notify`: `notifyPostPublishFailure`, `notifyPostPublishOutcomeUnknown` (neutral review
notice for an unknown publish outcome; sends no `post.failed` webhook), `notifyPostPublished`
(digest), `notifyPostRescheduleFailure`, `notifyChannelError`, `notifyFirstCommentUnsupported/Failed`,
`notifyBudgetThreshold`, `notifyMediaProviderQuota`, `notifyDesignerExportCompleted`,
`notifyMediaSaved`, `notifyMediaBulkSaveFailed`, `notifyGeneratedImageSaved`, `notifyRecordedVoiceoverSaved`, `notifyMediaSaveFailed`, `notifyMagicGrabBackgroundNotSaved`, `notifyGeneratedImageNotSaved`,
`notifyAnalyticsAnomaly` (digest),
`notifyWeeklyAnalyticsSummary`, `notifyCommentDigest` (digest, escapes user content via
`_escapeHtml`, NOTIF-01), `notifyStreakReminder` (:293-566), `notifySubscriptionCancellation`,
`notifyUploadComplete` (personal, `inAppTargetUserId` + `media` category, in-app only,
links to the destination folder). Also `broadcast(orgId,
BroadcastNotificationDto)` (:201-240): `announcements` category, `override: true`,
optional `targetUserIds`/`targetRoles` filters.

`notifyMediaSaved({ orgId, userId, files, total? })` is the client-report companion to a
partially failed `/files/save-media` batch: it records the rows that did persist as one
in-app `media` notice for the uploader and links to `/files`. Email, push, and comms are
off because this is a library-state receipt, not a campaign; file names are HTML-escaped
before interpolation. The in-app row is addressed to the uploader with
`inAppTargetUserId`, so `Notifications.targetUserId` scopes it to that user. It is called
through `POST /notifications/media-saved`, which is rate-limited and reports only to the
caller's own user id.

`notifyGeneratedImageSaved(orgId, userId, file)` covers synchronous generation routes whose
caller may have left before the response: it addresses its in-app row to the requesting user
(`inAppTargetUserId`), uses `media`, is in-app only, and links to `/files?fileId=<id>` (the
Files page resolves that file and opens its preview, even when the file is not on the current
grid page). Callers treat it as best-effort — the saved file is already the durable result.

`notifyRecordedVoiceoverSaved(orgId, userId, file)` covers microphone voiceover recordings
uploaded through `POST /files/upload-simple` (form flag `voiceoverRecording`). The Designer can
unmount or switch designs before the upload completes, suppressing its toasts, so the server
records an uploader-addressed, in-app-only `media` notice linking to `/files` at save time,
mirroring the synchronous TTS voiceover notice. Notification failure never fails the upload.

`notifyMediaSaveFallback({ orgId, userId, names, folderId })` is the durable receipt for a paid
export that could not be copied into the selected folder and was filed at its owning storage root
instead. It targets only the uploading user, uses the `media` category, links to `/files`, and caps
delivery to in-app (`email`/`push`/`comms` off) so the transient uploader warning is backed by a
record that survives a reload or a later toast. A bulk save writes row-by-row, so a failed sibling
does not roll back the rows that committed; the sender still runs for those saved rows (and only
those) before the batch's error is returned.

`notifyMediaProviderQuota(orgId, provider)` targets only active organization owners, uses the
`media` category, links to `/settings/content/ai-media`, and respects normal delivery preferences
(no `override`). It sends each owner a separate in-app row addressed with `inAppTargetUserId`, so
the quota alert never appears for non-owners and owners have independent read state.
`notifyDesignerExportCompleted(orgId, userId, count)` addresses its in-app row to
the user who closed the export dialog (`inAppTargetUserId`), uses `media`, links to `/files`, and
caps delivery to in-app only; its self-scoped `POST /notifications/designer-export-complete` route
backs the Designer's late-completion notice. The composer's late saved-media notice (`POST /files/saved-notice` → `FileService.notifySavedMedia`) uses the same uploader-addressed, in-app-only `inAppTargetUserId` pattern for File rows that finish saving after the editor is gone. `notifyUploadComplete(orgId, userId, folderName,
link, fileCount)` addresses its in-app row to the uploader (`inAppTargetUserId`), uses the
`media` category, links to the destination folder (or `/files` for All Files), and caps delivery
to in-app only; its self-scoped `POST /notifications/upload-complete` route folds duplicate
destinations, resolves folder names through the org-scoped files service, and is gated on
`media/create`. A targeted row is returned by the list/unread queries
only for its addressee; org-wide rows (`targetUserId = NULL`) stay visible to every member.
The async `.pdesign` export job (`DesignExportService`) likewise sends the initiating member a
best-effort personal in-app-only `media` notice (`email: false`, `push: false`, `comms: false`,
linked to `/files` on completion) and on terminal failure/payload expiry/sweep timeout;
notification failures never change the job outcome. The
media-job lifecycle claims a Redis `SET NX EX` marker per org + provider for 24 hours before
calling it, including when the ordinary failure notification is suppressed with `notify: false`.
Redis and notification errors are best-effort and must not change job completion or failure
behavior.

Media-job lifecycle success notices are in-app only (`email: false`, `push: false`). A multi-artifact
generation keeps siblings silent (`notify: false`) so one batch cannot spam per-file notices, then
`landExtraArtifacts` sends **one** aggregate `media` in-app notice (`AI <operation> batch ready`,
with `link: '/files'` and metadata `{ extraCount, batchPrimaryJobId, mediaJobId, operation }`) naming
how many extra files were stored, so the paid extras are not discoverable only by browsing Files. It
counts only siblings whose `completeJob` returned true; a fan-out that stores nothing sends no
notice. The notice is sent once per primary job — the completion claim short-circuits re-runs. The
post generator's `AgentGraphService.uploadPictures` likewise sends one aggregate in-app `media`
notice addressed to the requesting user (`targetUserIds` and `inAppTargetUserId`), linking to
`/files?highlight=<first saved file id>`, after it saves one or more generated pictures
(best-effort; a failed notice never fails the generation). When `/posts/generator` or the agent
chat/MCP `runGenerator` tool skips picture generation because the member lacks media-create access,
the plan lacks STORAGE, hosted headroom is exhausted, or eligibility cannot be confirmed,
`generatePictures` sends one requester-targeted in-app `media` notice with the reason; post-text
generation continues and no File is written.

The agent chat/MCP `runGenerator` tool calls `notifyGeneratedPicturesSaved` after saving one or more
paid generated pictures to Files, sending one aggregate in-app `media` notice addressed to the
requesting member (`inAppTargetUserId` + `targetUserIds`, metadata `{ fileIds, operation: 'generator' }`)
linking to `/files?highlight=<first saved file id>`. It also returns `filesUrl` in its tool result so
the chat card can show a direct "View in library" link and MCP callers get the same link. Delivery is
best-effort: a notice failure is logged and never fails the tool or discards the saved picture ids.

Dropped multi-artifact batches take the plain `notify` path: `MediaJobLifecycleService.landExtraArtifacts`
aggregates every terminally failed sibling — and every artifact beyond the `MAX_EXTRA_ARTIFACTS`
fan-out cap, which is reported with a capped-batch reason instead of silently skipped — into one
in-app-only `media` notification (title/count, the first storage reason plus a bounded capped-batch
sentence when both kinds of loss occur, `/media/queue?job=<primary>` link,
`attemptedArtifacts`/`savedArtifacts`/`droppedArtifacts` metadata). `attemptedArtifacts` covers the
primary plus the whole provider-returned batch, so a capped batch states how many paid artifacts were
not stored even when every attempted sibling saved or when storage failures also occurred.
`savedArtifacts` counts only completions that returned true; a failed completion whose row cannot be
re-read is retried as an unknown state while a durable plan remains (bounded by
`MAX_EXTRA_ARTIFACT_BATCH_ATTEMPTS`) and, once exhausted or on a non-durable fan-out, reported as
dropped with a generic reason rather than counted as saved. Successful in-cap siblings and still-retryable siblings do not
notify.

The fan-out is crash-safe. The batch plan (`urls` + metadata + the full provider-returned count) is
persisted on the primary `AIMediaJob` in the same write that marks it `completed`
(`extraArtifactsJson` / `extraBatchPending`), before the first sibling is created. A process death
before or during the fan-out therefore leaves an outstanding plan that
`resumePendingExtraArtifactBatches` finishes on the media-jobs sweep: already-landed extras are
counted (never re-downloaded), the remaining paid extras are landed, and the batch notices are sent
only after every attemptable sibling is terminal. The plan is cleared only after every notice
succeeds, so a failed notification is retried instead of lost; the CAS that elects the notifier
prevents a live fan-out racing the sweep from sending duplicate notices. A sibling that is still in
flight (or awaiting the stale-`landing` reclaim) keeps the plan outstanding and is never reported as
lost. The stale-`landing` reclaim resets a sibling still referenced by an outstanding plan back to
`pending` (no failure, spend reversal, or per-sibling notice) so the batch resume re-downloads it
from the plan URL — or, if the crashed completion had already stored its File, completes the
sibling from that File without re-downloading, duplicating it, or sending a per-sibling notice.
A thrown sibling read/create/claim is an unknown state, not a confirmed loss:
the plan stays outstanding and the next sweep retries that sibling. Retries are bounded
(`MAX_EXTRA_ARTIFACT_BATCH_ATTEMPTS` resume passes), after which the unknown state is reported in the
batch notice and the plan is released, so a permanently failing batch cannot occupy the sweep
forever. The durable plan governs resumability, not whether the live fan-out notifies: a direct
caller whose best-effort plan write fails still sends the batch notice for the extras it landed
(there is no persisted state to claim or clear, and the sweep cannot discover that batch), and
reports any sibling it could not confirm as not saved in the same pass.

`notifyMagicGrabBackgroundNotSaved(orgId, userId, reason)` is the durable record for a Magic Grab
run whose background was reconstructed and billed by the inpainting provider but could not be
filed: `storage-quota` (hosted cap reached; links to `/billing`) or `save-failed` (links to
`/files`). It uses the `media` category, is in-app only, and is addressed to the requesting user via
`targetUserIds` + `inAppTargetUserId` (so the shared row is only visible to that member), with
`metadata.requestedBy`. `AiMediaService.magicGrab` calls it when assembling or
filing the reconstructed background fails after the paid provider call — a failure before the
paid call must not claim a loss. The caller treats it as best-effort: the original error is
rethrown regardless, so the notice never masks it.

`notifyGeneratedImageNotSaved(orgId, userId, reason)` records an in-app-only notice addressed to the
requester (`media` category, no email/push/comms) for a synchronous generation that was billed but
could not be filed: `storage-quota` (hosted cap reached; links to `/billing`) or `download-failed` /
`save-failed` (links to `/files`). The controller's notice call is best-effort; it must never mask the
original generation/save error. `AgentGraphService.generatePictures` sends the same `save-failed`
notice when centralized storage has an uncertain outcome, then leaves the image unset instead of
silently dropping the paid result or attempting a duplicate save.

Media-job ready/failure notices (`MediaJobLifecycleService._notify`) target only the initiating
member via `targetUserIds: [job.userId]` — never the whole organization, since failure text names
the operation, provider and provider error. Every authenticated entry point that can start an async
media job must record the request user on the job (`createPendingJob({ userId })`), including the
public API (`POST /public/v1/generate-video`): the middleware stamps the API-key/OAuth caller on
the request and the route threads it through. Jobs with no initiating user (template previews,
template-store submissions, system renders) skip the notice rather than falling back to an
org-wide fan-out.

`notifyMediaSaveFailed({ orgId, userId, files, total?, status? })` records the uploader's
client-observed `/files/save-media` refusals as one durable in-app `media` notification
for that user (link `/files`; email/push/comms off). The uploader calls it after a
non-2xx, a body without a persisted File row, or a dropped connection — failures the
server never sees, such as the billing guard's 402. The short toast is immediate
feedback only; this row is what survives a reload or a later toast.

`notifyMediaSaveFailed({ orgId, userId?, fileName, path, status?, detail?, removed?, sourcePathRemoved?, remainingPaths?, duplicateCopy? })`
is the durable record for a refused `POST /files/save-media` or a leftover cross-provider copy. Both
examples pass a single params object to `notifyMediaSaveFailed(params)`; the `files` array and the
single `fileName`/`path` fields are alternative shapes of that same object (the service checks for
`files` first and otherwise takes the single-file branch). The
assembly was already produced (and paid for) but no `File` row was written, so `FilesController`
persists one in-app `media` row naming the file, the refusal reason, and where the object remains
(or that cleanup removed it when `discardUntrackedStorageObject` succeeded) (link `/files`; email,
push, and comms off; `targetUserIds` and `inAppTargetUserId` limited to the uploader). When a
cross-provider save copies the export into the destination provider, `importFromPath().cleanup`
resolves `false` if that destination removal fails; the controller reports the copy's path in
`remainingPaths` (and `sourcePathRemoved` when only the source path was discarded) so the notice
discloses the remaining copied destination object and only marks `removed` when no untracked path
remains. On a `P2002` duplicate attempt, the winning row is still returned; if this attempt's
duplicate copy cannot be removed, `duplicateCopy: true` records a notice that the upload was saved
but the duplicate remains in storage at its path. It runs in the controller's catch block after the
best-effort cleanup, and a notification failure is logged rather than allowed to mask the original
save error. The uploader additionally refuses to hand a non-2xx/error-envelope response to its host.

`notifyMediaBulkSaveFailed({ orgId, userId?, saved, refused: [{ name, path, removed }], status?, detail? })`
is the durable per-user receipt for a failed or partially failed `POST /files/bulk/save`. Row writes
are independent, so `bulkSaveWithOutcomes` returns the committed rows alongside the failed item
indexes; `FilesController` persists one in-app-only `media` notice (link `/files`; email, push, and
comms off; `targetUserIds` and `inAppTargetUserId` limited to the uploader) naming the saved rows
and every refused export with whether best-effort cleanup removed its stored object or it remains
in storage (including a copied destination object when cross-provider cleanup failed, so the
reported `removed` flag is true only when no untracked path remains). File names, paths, and refusal
details are HTML-escaped with URL schemes defused before
interpolation. The controller runs this after cleanup in its catch block, treats a notification
failure as a logged warning, and always rethrows the original save refusal.

Media-job lifecycle notices (ready/failure and the `AI <operation> batch ready` aggregate) are
in-app only (`email: false`, `push: false`) and addressed to the initiating member via both
`targetUserIds: [job.userId]` and `inAppTargetUserId: job.userId`. Jobs without an initiating user
skip the notice rather than falling back to an org-wide row. The synchronous `Voiceover ready`
(`textToSpeechAndSave`) and `Transcript ready` (`storeTranscript`) notices use the same targeting
for the requesting user and likewise skip when no requester is known. Multi-artifact generations
send the single aggregate batch-ready notice described in the media-job lifecycle success notices
above (with all four metadata fields). Every authenticated media/render route (`MediaController`
generate/edit/video routes, `DesignController.renderVideo`, Deepgram transcript save) captures
`@GetUserFromRequest()` and threads that requester id through the defaults/media/job services into
`createPendingJob`; template-store video renders attribute their jobs to
`submission.submittedByUserId`. Genuinely system-created jobs (e.g. template animated previews)
intentionally have no requester and therefore stay silent.

## The 10 categories — three lockstep places

Declared order: `post_published`, `post_failed`, `channels`, `comments`, `budget`,
`media`, `announcements`, `streak`, `agent`, `analytics`. Hardcoded in three places
that MUST change together:

1. **DTO** — `libraries/nestjs-libraries/src/dtos/notifications/notification-preference.dto.ts`:
   `NotificationCategory` union (:15-25), `NOTIFICATION_CATEGORIES` array (:27-38), and
   an `@IsOptional @ValidateNested` field per category in
   `NotificationPreferenceCategoriesDto` (:86-136) — the global whitelist pipe rejects
   undeclared category keys.
2. **Defaults** — `DEFAULT_CATEGORY_TOGGLES` in
   `libraries/nestjs-libraries/src/database/prisma/notifications/notification-preference.service.ts:23-34`
   (per-category default `ChannelToggles`; `DEFAULT_MASTERS` all-true, :36-40).
3. **Frontend panel** — `apps/frontend/src/components/settings/notifications/notification-preferences.panel.tsx`:
   `NotificationCategory` union (:11-21), `CATEGORY_ORDER` (:49-60),
   `CATEGORY_LABEL_KEYS` (:62-73). (`EMPTY_TOGGLES`, :32, keeps a stale frontend from
   crashing on an unknown category.)

Changing the set is **code-only** — preferences are stored as JSON
(`notificationPreference.masters` / `.categories` / `.digestFrequency`), so no Prisma
migration; existing rows merge over defaults in `toData` (`notification-preference.service.ts:60-72`).

## Preference writes (patching + serialization)

`POST /notifications/preferences` is a **patch**, not a snapshot: clients send only the
field the user changed (one master channel, one category channel, or the digest). The DTO's
channel toggles are optional for this reason, and the service merges the patch over the
latest persisted row. The frontend panel queues its saves so at most one request is in
flight; the last queued response is authoritative, and failed saves roll the optimistic UI
back to the persisted state.

Server-side, `NotificationPreferenceService.updatePreferences` runs the read-merge-write in
one transaction under a per-user `pg_advisory_xact_lock`. A transaction alone is not enough
under READ COMMITTED — concurrent requests could both read the pre-lock JSON and the later
write would restore fields the earlier one changed. Any new writer to
`NotificationPreference` must take the same lock (and merge only its own patch) or it can
reintroduce the lost-update race.

Digest routing is the other side of that decision: `_routeDigestEmails` reads
`digestFrequency` and inserts `NotificationDigestQueue` rows under the same per-user lock
(`NotificationPreferenceService.withUserLocks`, locks acquired in sorted order). The
callback receives the transaction client, and both the frequency read and the queue insert
run on it, so a routing pass holds one pooled connection rather than borrowing a second
while it waits. A frequency change therefore cannot commit between the read and the
enqueue.

The change handler's queue reconciliation is split so the locked window stays DB-only. A
`beforePersist` callback — after the committed frequency is read, before the upsert —
performs the discards (`→ never`, and `instant`/`never` → batched) on the transaction
client; it observes rows queued by a routing pass that held the lock first. The
`daily`/`weekly` → `instant` flush runs as an `afterCommit` callback, after the preference
write commits and the advisory lock is released, because it calls the email provider. If
that flush fails, the write rejects and `restoreDigestFrequency` puts the previous frequency
back (when the row still holds the value this write persisted), leaving the queued rows for
a retry. Instant routing sends also happen after the lock releases, so no provider I/O runs
inside either critical section.

## Channel routing & digest

- Channel selection is per user: master toggle AND category toggle (see fan-out step
  3). There are **no quiet hours and no per-user timezone scheduling** — digest timing
  is a fixed server cron (below).
- Org-wide eligibility checks (`NotificationPreferenceService.orgHasCategoryEnabled`,
  used by the weekly agent digest) mirror delivery eligibility: they count only
  activated users with a non-disabled membership, and a linked comms app whose
  per-link `categories[category]` is on counts as an opt-in even when every
  `NotificationPreference` toggle is off. Conversely, inactive/disabled members or
  undeliverable links must not keep an org-wide AI job alive on their own.
- Digest (`digest: true`, email channel only) — `_routeDigestEmails` (:242-279):
  gated by `hasEmailProvider()` (no provider ⇒ no queue row or immediate send) and skips
  placeholder login addresses (`isPlaceholderLoginEmail`: wallet/Farcaster synthetic ids
  without `@`, and `*.login.postmill.local`) because they can never be mailed. Then
  per-user `digestFrequency` (`'instant' | 'daily' | 'weekly' | 'never'`,
  `NotificationPreferenceService.getDigestFrequencies`), read and applied under the same
  per-user advisory lock as preference saves:
  - `never` → skipped; `instant` → sent immediately via `sendEmail` after the lock releases;
  - `daily`/`weekly` → `NotificationDigestService.enqueueMany` writes
    `notificationDigestQueue` rows while the lock is held
    (`libraries/nestjs-libraries/src/database/prisma/notifications/notification-digest.service.ts`).
- Queue drain (Inngest, see `agents/jobs.md`):
  `apps/backend/src/inngest/functions/digest-email-daily.ts` (cron
  `TZ=America/New_York 0 9 * * *`) and `digest-email-weekly.ts` fetch targets
  (`DigestActivity.getPendingDigestTargets`), then fan out `digest/send-one` events
  with id `` `digest:{daily|weekly}:{userId}:{orgId}:{YYYY-MM-DD}` `` →
  `DigestActivity.sendOneDigest` claims the user/org's unclaimed queue rows as one durable
  single-owner delivery and moves the batch into the staged `NotificationDigestDelivery`
  table (`deliveryId`, `deliveryClaimToken`, `deliveryLeaseUntil`). It passes the stable
  `digest/send-one` event id as the claim token, so an Inngest step retry resumes its own
  active claim and sends the batch immediately instead of treating the dead step's lease
  as another caller's and returning an empty batch. It delivers
  synchronously through `EmailService.sendEmailSync` with
  `digest_delivery_{deliveryId}` as the provider idempotency key; it marks
  `deliveryEnqueuedAt` after the provider reports `sent`, then deletes that batch.
  Only the caller that wins the claim (or owns the active lease) receives the rows: a
  concurrent caller with a different token gets no batch instead of the winner's rows, so
  SMTP/SendGrid cannot send a duplicate. A thrown provider error or a `status: 'skipped'`
  send releases its claim while keeping the batch rows for the retry or the next sweep on
  the same delivery id. An `undefined` send result is permanent (unmailable recipient or
  missing sender identity): the batch is deleted so it cannot sit at the head of the queue
  forever and block later rows. Both drain paths also discard placeholder login recipients
  before calling the provider, and `EmailService.sendEmailSync` returns `undefined` for them
  (covering `*.login.postmill.local` rows left by a pre-upgrade replica). A cleanup failure
  releases the claim and rethrows.
  While a provider send is in flight the owner heartbeats the token-scoped lease (every
  third of the 10-minute lease), so a slow SMTP/SendGrid call cannot outlive its claim
  and be taken over mid-send; a crashed owner stops heartbeating and a different caller
  can take over only after the lease expires 10 minutes later. A retry that only has
  to finish cleanup does not send again. `sendOneDigest` repeats the claim until it gets
  an empty batch, so rows queued after the staged batch are sent in the same run rather
  than waiting for the next cron. Digest mail does not use the `email/send` path.
  - **Mixed-version claim staging (KAN-2485).** v1.7.0 digest workers read every
    `NotificationDigestQueue` row for a user/organization without looking at claim
    columns, then send without a stable provider key and delete the selected ids. To
    keep a claimed batch invisible to those workers, the claim transaction moves the
    rows from `NotificationDigestQueue` into `NotificationDigestDelivery` (adding
    `deliveryId`, claim/lease, and enqueued columns there). Pre-claim workers therefore
    see no rows for a HEAD-owned batch and cannot send or delete it. The migration
    also moves batches already claimed by an earlier HEAD replica. `getOrganizationIdsForUser`,
    queue discard paths, member removal/leave, org erasure, and the instant-leftover
    preference check all cover both tables. For a fully safe rollout from v1.7.0,
    stop pre-claim digest workers and drain their queued sends before letting HEAD
    digest workers run; that closes the small window where a v1.7.0 worker selected
    unclaimed rows just before HEAD moved them.
  - **Instant leftovers are swept by the daily run.** If the process dies after a
    daily/weekly → instant preference commit but before its post-commit flush, the
    user is on `instant` with queued rows that no scheduled cadence owns. The daily
    cron also fetches `getPendingDigestTargets('instant')` and fans out one
    `[Postmill] Notifications digest` as a one-off, with id
    `` `digest:instant:{userId}:{orgId}:{YYYY-MM-DD}` ``. Only the daily run does
    this, so the weekly run cannot fan out the same leftovers. The preference query
    is narrowed to instant users who actually have queued rows. Delivery uses the
    same claim/delivery-id protocol as a scheduled digest, so a retry or the next
    day's sweep does not send a completed batch again.
  - **Drain-time eligibility is re-checked** (enqueue-time checks are not
    authoritative): `getOrganizationIdsForUser` only returns queued organizations
    where the user still has an enabled membership on an activated account, and
    `sendOneDigest` re-reads current `NotificationPreference` **before claiming** the
    batch. No email master ⇒ the organization's queue rows are discarded; a changed
    digest frequency is left for the matching run (never sent on the wrong schedule).
    A category whose email toggle is now off is omitted from the email, and its
    withheld items are deleted together with the claimed batch. This prevents mail to
    former members or to users who opted out after the item was queued.
- **Frequency transitions reconcile the queue** (`NotificationService.updatePreferences`,
  the preference POST route): switching daily/weekly → instant flushes pending rows as a
  final digest email per organization through the same claim protocol and drain-time
  gates as `sendOneDigest` (no email master discards the queue; disabled categories are
  withheld and deleted with the batch). It sends synchronously through `sendEmailSync`
  with the `digest_delivery_{deliveryId}` delivery key, repeating until no claimable
  batch is left. Only the owner of a batch may send or delete it: an in-flight cron
  claim is left untouched (the flush gets no rows and stops, and the daily instant
  sweep drains anything left after cleanup). A thrown provider error or a skipped send
  releases its claim while keeping the batch rows and stops for that organization; an
  `undefined` send result deletes that batch and continues to the next batch. Switching
  any → never discards them; daily ↔ weekly keeps them for the newly selected cadence;
  instant/never → daily/weekly deletes stale rows so old content cannot resurface.
  Discards run inside the locked preference transaction; the daily/weekly → instant
  flush runs after the frequency write commits, outside the lock and the transaction's
  5 s timeout. If the flush fails, the write rejects and compensates by restoring the
  previous frequency, so the old cadence and the queued rows remain for a retry. Together
  with the routing lock this means an item emitted during a batched→instant switch is
  either delivered instantly (the change committed first) or flushed with the queue
  (routing committed first); it cannot be stranded in a frequency no cron drains, and if
  the process dies between that commit and the flush, the next daily run sweeps the
  leftovers as a one-off digest. `NotificationDigestQueue` deliberately stores no
  frequency: rows are always interpreted under the user's current cadence, and a
  batched→instant switch is the only transition that consumes them immediately.
  `BackfillService` also runs a ledger-gated one-time cleanup
  (`digest rows for placeholder recipients`) that removes queued and staged rows for
  placeholder login addresses left over from before enqueue-side filtering.
- Queue rows are membership-scoped. Removing a member
  (`OrganizationRepository.deleteTeamMember`) deletes the member's
  `notificationDigestQueue` and staged `notificationDigestDelivery` rows for that
  organization in the same transaction as the membership, so re-inviting or
  re-joining cannot deliver items queued before the removal. Rows for the
  user's other organizations are kept.

## Email delivery path

`NotificationService.sendEmail(to, subject, html)` (:288-290) →
`EmailService.sendEmail` → Inngest event `email/send` with deterministic id
`` `email_${sha256(`${to}:${subject}:${html}`).slice(0,32)}_${minuteBucket}` ``
(`email.service.ts:43-54`; enqueue skipped when Inngest is disabled) →
`createSendEmail` (`apps/backend/src/inngest/functions/send-email.ts`; no function-level
rate limit — flood control belongs at the source) → `EmailActivity.sendEmail`
(`libraries/nestjs-libraries/src/inngest/activities/email.activity.ts:12-14`) →
`EmailService.sendEmailSync` → provider adapter via
`EmailAdapterRegistry.getActiveAdapter().send` (adapter selection:
`agents/providers/email.md`), wrapped in the standard template; an `EmailLog` row is
created BEFORE send and then `markSent`/`markFailed`
(`EmailLogService`, `email.service.ts:126-171`); provider errors retried 3× in-band so
Inngest sees a terminal failure. The send retry loop covers provider calls only:
once the adapter acknowledges a message, `markSent` runs after it (with its own
short retry and an error log carrying the provider message id) so a bookkeeping
failure can never re-trigger delivery. Every send carries an idempotency key — the
claimed log id for campaigns, or the Inngest event id for ordinary mail — so outer
step retries are deduplicated by providers that support idempotency (Resend).
Enqueue is gated on the complete delivery path — a configured adapter plus
`EMAIL_FROM_ADDRESS`/`EMAIL_FROM_NAME` and `USE_INNGEST=true` — so
`EmailService.hasProvider()` is false (and `sendEmail()` returns `skipped`) when any
piece is missing. When it is false, LOCAL signups are created activated and a pending LOCAL account is
activated on its next successful password login. `sendEmailSync` also no-ops if the sender env disappears before the
worker runs. Recipient addresses are never logged — only a truncated sha256
(`_redactedId`).

### HTML escaping (KAN-1401)

The email body is the notification `message`: `NotificationService._sendNotificationEmail`
escapes it with the shared `escapeHtml` helper at the single send choke point, so
callers pass plain text and never pre-escape it. A caller-built `html` payload
(`notify({ html })`, e.g. `notifyCommentDigest` or the transactional cancellation
email) is trusted markup, used verbatim for the email body, and must already be
escaped before it reaches `notify`. The `title`/subject stays raw — `EmailService`
escapes it only where it becomes the `<h1>` heading (KAN-1133) and uses it verbatim
for the SMTP subject/header and log. In-app, push, and comms receive the raw
title/message. Queued digest titles/messages are stored raw and escaped by
`DigestActivity` when they become digest HTML.

In-app rows store the raw `message`; `NotificationRow` renders it as plain text
after decoding HTML entities, so no markup survives (KAN-1539). The text
tokenizer turns only explicit `http://`/`https://` URLs into safe external
anchors (`target="_blank"`, `rel="noopener noreferrer"`), including message-only
admin broadcasts; markup and all other URL schemes stay literal (KAN-2626).
User-controlled names and post text must render literally, with no elements or
remote images beyond those explicit HTTP(S) links.

### Transactional cancellation email

`notifySubscriptionCancellation(orgId, plan, cancelAt)` targets each active organization owner separately so the subject/body use that owner's `UserProfile.preferredLanguage` and the access-end date uses their valid timezone (English/UTC fallback). Each call uses `category: 'budget'` only to satisfy the existing envelope type, `override: true`, no digest, and `channels: { email: true, push: false, inApp: false, comms: false }`. This is deliberate transactional billing mail, not a new preference category. `PaymentsService` invokes it only for a null-to-set `cancelAt` transition and treats delivery failure as non-fatal; duplicate snapshots and resume do not send it.

### One-time operator campaigns

`NotificationService.sendCampaignEmail` is the chokepoint for explicitly operator-triggered announcement campaigns. It calls `EmailService.sendEmailSync` directly with a campaign id, plain-text alternative, and notification-footer content; no digest, push, in-app, or comms delivery is involved. This path deliberately has broadcast-style preference override semantics and must only be used by an explicit operator command, not ordinary feature notifications.

`EmailLog.campaignId` has a unique `(campaignId, toAddress)` constraint. The repository atomically claims that row before the provider call; a rerun skips an existing non-failed claim and atomically re-claims a failed row with the same id. Resend also receives the stable log id as its idempotency key. Full sends wait 600 ms between recipients to stay below Resend's default 2 requests/second API limit. Queued or otherwise ambiguous deliveries are not automatically retried — inspect provider/log state first. Recipient addresses remain redacted from logs and command output is aggregate-only.

## Push specifics (verified)

- Push is **Firebase Cloud Messaging** via `firebase-admin` — there is **no
  `web-push`/VAPID subsystem** (no such package or model; do not invent one).
- `PushNotificationService`
  (`libraries/nestjs-libraries/src/database/prisma/notifications/push-notification.service.ts`):
  gated on `FCM_PROJECT_ID` + `FCM_CLIENT_EMAIL` + `FCM_PRIVATE_KEY` (`hasProvider`,
  :20-26; silently skips when unset, :137-140). Device tokens live in the `pushToken`
  Prisma model, registered via `RegisterPushTokenDto`
  (`notification-preference.dto.ts:154-164`); a token registered to another user is
  never reassigned (:64-69). FCM failures with
  `messaging/invalid-registration-token` / `messaging/registration-token-not-registered`,
  plus `messaging/invalid-argument` whose message names the registration token,
  deactivate the affected token for both single-token sends and multicast responses
  (`sendPushNotification` through `_deactivateTokens`, :132-242). Transient errors and
  unrelated `invalid-argument` payload errors leave tokens active.
- `NotificationService.hasEmailProvider()` / `hasPushProvider()` (:568-574) expose
  transport availability to callers/UI.

## Recipe — send a notification from feature code

1. Inject `NotificationService` through the normal
   Controller → Service → (Manager) → Repository layering (`agents/backend.md`).
2. Call `notify` with an existing category, e.g.:

```ts
await this._notificationService.notify({
  orgId,
  category: 'media',
  title: 'Your video is ready',
  message: `Render ${jobId} finished.`,
  link: `/media/${jobId}`,
  metadata: { jobId },
  channels: { email: true, push: false, inApp: true },
  digest: true, // only if the item is digest-eligible
});
```

3. Pass raw `title`/`message` — `NotificationService` escapes `message` for the email
   HTML body and `EmailService` escapes the subject where it becomes the `<h1>`
   heading, so pre-escaping either double-escapes it. Only escape user-controlled
   strings yourself when embedding them in a caller-built `html` payload (use the
   shared `escapeHtml` helper in `libraries/nestjs-libraries/src/utils/escape.html.ts`;
   `NotificationService._escapeHtml` delegates to it); never interpolate raw user
   content into email HTML. The `subject` remains plain text for the header and log.

## Recipe — add a new category (3 lockstep edits, no migration)

1. `notification-preference.dto.ts` — add to the `NotificationCategory` union,
   `NOTIFICATION_CATEGORIES`, and a matching `@IsOptional @ValidateNested` field on
   `NotificationPreferenceCategoriesDto`.
2. `notification-preference.service.ts` — add the default toggles to
   `DEFAULT_CATEGORY_TOGGLES`.
3. `notification-preferences.panel.tsx` — add to the union, `CATEGORY_ORDER`, and
   `CATEGORY_LABEL_KEYS`.
Then call `notify({ category: '<new>', … })` from feature code. Existing preference
rows merge over the new default automatically (`toData`).

## Checklist

- [ ] Feature code calls `NotificationService.notify` (or a convenience sender) — never `EmailService` directly.
- [ ] Category used is one of the 10 declared in `NOTIFICATION_CATEGORIES`.
- [ ] `channels` cap set deliberately (e.g. push off for high-frequency categories).
- [ ] `digest: true` only for digest-eligible, non-urgent items; `override` left `false` except broadcasts, the dedicated transactional cancellation sender, and the confirmed-action comms receipt.
- [ ] User-controlled strings escaped before entering email HTML.
- [ ] New category added in all three lockstep places (DTO, `DEFAULT_CATEGORY_TOGGLES`, frontend panel).
- [ ] No quiet-hours/per-user-timezone behavior assumed — digests run on the fixed server cron.
- [ ] Push assumptions match FCM (`pushToken` model, `FCM_*` env) — no web-push references introduced.
