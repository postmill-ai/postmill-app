# Upgrading

## Clean upgrade path

The recommended upgrade process follows the immutable-infrastructure model: new container image,
same data volumes.

```
1. Read CHANGELOG → 2. Back up → 3. Bump image tag → 4. Redeploy → 5. Verify migrations → 6. Set new env vars
```

### 1. Read the CHANGELOG

Before every upgrade, read `CHANGELOG.md` at the new version tag. Note:

- **Breaking changes** — env var renames, Docker identifier changes, config relocation
- **New required env vars** — boot will fail if missing
- **Schema changes** — additive columns are safe; renames/drops need a manual plan
- **Pre-upgrade checks** — a version section below may list queries to run first. Run them against
  the current database before step 4; redeploying applies that version's migrations immediately.

### 2. Back up

Take a full backup before every upgrade. See [Backup & Retention](./backup-and-retention.md).

```bash
docker exec postmill-postgres pg_dump -U postmill-user postmill-db-local > pre_upgrade_$(date +%Y%m%d).sql
```

### 3. Bump the image tag

```yaml
# docker-compose.yaml or your deployment config
services:
  postmill:
    image: ghcr.io/postmill-ai/postmill-app:v2.0.0  # pin a specific tag, not :latest
    # image: postmillai/postmill-app:v2.0.0         # the same image on Docker Hub
```

Pinning specific tags gives you a known rollback target. Using `:latest` means every restart may
pull an untested version. Both registries carry the same release — see
[Container images](./docker.md#container-images).

### 4. Redeploy

```bash
# Docker Compose
docker compose pull postmill
docker compose up -d postmill

# Coolify / Portainer / Kubernetes
# Trigger a redeploy of the postmill service with the new image tag
```

### 5. Verify migrations

The image applies the committed migrations automatically **before it starts the backend, frontend or
nginx**. The Prisma client is generated at image build time to match the schema baked into the image,
so the entrypoint first runs `prisma migrate deploy` (through `tools/db/migrate-deploy-safe.mjs`).
A new image therefore cannot answer requests against the previous schema. If a migration fails, the
container exits without serving traffic and the restart policy retries it. A crash-looping container
cannot run `docker exec` or `tools/db/postmill-migrate.sh`, so resolve the failure with a one-off
container first (below), then redeploy or restart.

Check the container log for `migrate-deploy-safe: migrations applied.` and confirm the database is
current:

```bash
# Run inside the healthy container, using the Prisma CLI already installed in the image
# (pnpm is not installed in the runtime image; no download needed)
docker exec -w /app postmill node_modules/.bin/prisma migrate status \
  --schema ./libraries/nestjs-libraries/src/database/prisma/schema.prisma
```

If the container is crash-looping on a failed migration, `docker exec` and the helper script cannot
reach it because nothing is running. Stop the service and run a one-off container against the same
database instead. Use `migrate resolve --rolled-back <migration_name>` after fixing or removing the
failed migration's partial effects; use `migrate status` in place of `migrate resolve …` to inspect
only:

```bash
docker compose stop postmill
docker compose run --rm --no-deps --entrypoint /app/node_modules/.bin/prisma postmill \
  migrate resolve --rolled-back <migration_name> \
  --schema /app/libraries/nestjs-libraries/src/database/prisma/schema.prisma
docker compose up -d postmill
```

If the log shows P3005, the database has tables but no migration history. Check that `DATABASE_URL`
points at Postmill's database; if it does, open an issue with the `prisma migrate status` output
before changing anything. The entrypoint passes `--no-baseline`, so it refuses to record a baseline
on its own.

Postmill ships committed Prisma migrations under
`libraries/nestjs-libraries/src/database/prisma/migrations/`. To apply them to a running container
outside the normal upgrade path (for example after resolving a failed migration), run:

```bash
docker exec -w /app postmill node_modules/.bin/prisma migrate deploy \
  --schema ./libraries/nestjs-libraries/src/database/prisma/schema.prisma
```

For a quick local reset only, you can use `pnpm run prisma-db-push` / `pnpm run prisma-reset`. Never
use `db push` against a shared or production database.

If a release includes destructive changes (column/table drops, in-place renames), read the
CHANGELOG carefully, take a backup, and follow the expand-contract path documented in
[Database](../developer-docs/database.md).

**Mixed-version / rolling deploys.** Migrations run on the first new replica while old replicas
may still serve and write traffic. v2.0.0 stages notification recipient delivery in the new
`NotificationDelivery` table while keeping the legacy `NotificationRead` read-marker contract
intact, so v1.7.x replicas continue to see new notifications as unread and v2.0.0 readers keep
v1.7.x-written notifications visible and unread. No full old-writer drain is required before
applying the migration; once old replicas are gone, restart a v2.0.0 replica (or let the next
deploy boot) so the boot reconciliation materializes delivery rows for legacy rows written during
the transition. It is idempotent and safe to run on every boot. See
`agents/notifications.md` § Recipient-scoped in-app state.

**Provider-identity migration.** Stop all pre-v2.0.0 replicas before applying
`20261219120000_user_provider_identity_partial_unique`. Pre-v2 binaries write `User.providerId = ''`
for LOCAL accounts; the migration installs a partial unique `(providerName, providerId)` index that
ignores blank subjects (replacing the earlier pre-v2 plain unique index), normalizes blank rows to
`NULL`, and the repeatable boot reconciliation normalizes any blanks written by an old replica.
Stopping old replicas first prevents them from continuing to serve or write against the new index
contract.

Digest delivery has its own mixed-version boundary: v2.0.0 moves claimed batches from
`NotificationDigestQueue` into the additive `NotificationDigestDelivery` table so v1.7.0 workers
never select a batch a v2.0.0 worker owns. To close the remaining select-before-move window,
stop any pre-claim v1.7.0 digest workers and let their queued sends finish before the v2.0.0
daily/weekly digest workers run.

Lifetime codes also carry a legacy-visible compatibility receipt across the rolling boundary:
`20261220000026_lifetime_code_legacy_receipt` relaxes `UsedCodes.orgId` to nullable and installs
triggers that turn a direct or cascaded delete of an attached receipt into a detach (`orgId` ->
NULL) and mirror every `UsedCodes` insert into `RedeemedLifetimeCode` (`ON CONFLICT DO NOTHING`).
The migration also backfills `RedeemedLifetimeCode` from existing `UsedCodes` rows, including
receipts written by v1.7.0 replicas after `20261220000004_redeemed_lifetime_code`. Organization/
account teardown therefore detaches the `UsedCodes` row instead of deleting it, so v1.7.0 replicas
(which check only `UsedCodes`) still see the code as used after a v2.0.0 deletion; the unique
`UsedCodes.code` index also rejects an old-replica insert that skips the pre-check.
`RedeemedLifetimeCode` remains the permanent tombstone. Do not delete detached `UsedCodes` receipts
until every v1.7.0 replica has drained. After that, clean up detached rows while keeping the
tombstones (the explicit backfill is idempotent and also covers any receipt that predates the
mirror trigger):

```sql
BEGIN;
INSERT INTO "RedeemedLifetimeCode" ("code", "createdAt")
SELECT "code", "createdAt" FROM "UsedCodes"
ON CONFLICT ("code") DO NOTHING;
DELETE FROM "UsedCodes" WHERE "orgId" IS NULL;
COMMIT;
```

### 6. Set new env vars

Check the CHANGELOG for any new env vars required by the release. Add them to your `.env` file,
Docker Compose environment, or deployment config, then redeploy if needed.

## v2.0.0

- **Migrations.** v2.0.0 adds ninety-five migrations since v1.6.0. Stop old pre-v2.0.0 replicas
  before migrating; they write blank `User.providerId` values that
  `20261219120000_user_provider_identity_partial_unique` normalizes. They are schema-additive or
  scoped data repairs/backfills; some data repairs delete rows, as called out in their entries
  below. None drops tables or columns, adds a required column without a default, or needs
  `ALLOW_DESTRUCTIVE_SCHEMA`. Migration `20261220000026_lifetime_code_legacy_receipt` itself
  deletes no rows. The container applies them automatically before it starts serving traffic; if one
  fails it exits rather than serving the v1.6.x schema.
  Take a full backup before upgrading, stop the old backend (or its mail sending) before
  `migrate deploy` as described under `EmailLog` below, run the duplicate release-id check below,
  review the data migrations listed here, and see [Verify migrations](#_5-verify-migrations) for
  the log line and manual recovery commands. While the backend is stopped on the maintained
  host, build the render image with
  `node tools/release/verify-deploy.mjs --build-render-image --skip-sentry`; with `--skip-sentry`
  and an inactive unit it reads render configuration from the repo `.env` (`--env-file .env` also
  works).
  - `20261204172758_template_store_pairing` creates `TemplateStoreRegistration` and
    `TemplateStorePairing` for Template Store pairing.
  - `20261204182512_template_store_submissions` creates `TemplateStoreSubmission` for Sell Design
    submissions.
  - `20261205174352_add_brand_hashtag_sets` creates `BrandHashtagSet` for saved hashtag sets per
    Brand Kit.
  - `20261206125000_allow_undated_channelless_drafts` makes `Post.publishDate` and
    `Post.integrationId` nullable so a draft can be saved without a date or channel.
  - `20261206210341_add_organization_post_pause` adds nullable `Organization.pausedAt` and
    `pausedById` (a foreign key to `User` with `ON DELETE SET NULL`) and nullable `Post.pausedAt`, for
    pausing all scheduled posts.
  - `20261206224037_add_campaign_brand` adds nullable, indexed `Campaign.brandId`, a foreign key to
    `AIBrandProfile` with `ON DELETE SET NULL`.
  - `20261207022357_add_subscription_reminder_schedule` adds nullable `Subscription.currentPeriodEnd`,
    `trialEndsAt` and `scheduleCheckedAt`, each indexed.
  - `20261207022459_add_subscription_cancellation_feedback` creates `SubscriptionCancellationFeedback`.
  - `20261207123621_add_file_usage` adds `File.lastUsedAt` and `File.usageCount` (default `0`) and
    creates `FileUsageEvent`.
  - `20261207145957_add_design_folders` adds nullable `Design.folderId`, a foreign key to `FileFolder`
    with `ON DELETE SET NULL`.
  - `20261207161542_add_calendar_share` creates the `CalendarShareScope` enum and the `CalendarShare`
    table, and adds five nullable client-review columns to `Post`.
  - `20261207164530_add_brand_timezone` adds nullable `AIBrandProfile.timezone` for the calendar's
    per-brand time zone.
  - `20261207210000_add_imported_posts` adds the `IMPORT` value to the `CreationMethod` enum for posts
    imported when a channel is connected.
  - `20261208040848_add_subscription_expiry_checked_at` adds a nullable, indexed
    `Subscription.expiryCheckedAt`.
  - `20261208120001_add_design_user_named` adds `Design.isUserNamed`. Existing rows read `true` and
    new rows default to `false`; Postgres stores the constant default as metadata, so the table is not
    rewritten.
  - `20261208125420_add_subscription_stale_stripe_checked_at` adds a nullable, indexed
    `Subscription.staleStripeCheckedAt`.
  - `20261208222653_inbox_phase1` adds nullable `SocialComment.handledAt` and `handledById` and
    creates `InboxSavedReply`.
  - `20261210121500_repeat_execution_claims` adds `Post.repeatGeneration` (default `0`) and nullable
    `Post.lastRepeatOccurrence`.
  - `20261210123200_add_comment_digest_high_water` adds nullable
    `Organization.commentDigestLastNotifiedAt`.
  - `20261210124000_resume_dispatch_recovery` adds nullable `Organization.resumeDispatchPausedAt`,
    `resumeDispatchPendingAt`, and `resumeDispatchClaimedAt`.
  - `20261210150000_oauth_refresh_token_reuse` adds nullable `OAuthAuthorization.previousRefreshToken`
    plus an index for refresh-token reuse detection.
  - `20261220000001_add_template_store_cleanup_error_code` adds nullable
    `TemplateStoreSubmission.cleanupErrorCode`.
  - `20261210195000_video_render_idempotency` adds nullable `AIMediaJob.idempotencyKey` and a unique
    `(organizationId, idempotencyKey)` index.
  - `20261210200000_rename_reserved_custom_role_keys` renames existing custom roles whose keys collide
    with reserved system keys (`owner`, `admin`, `editor`, `member`, `viewer`) to `custom-<key>`
    (adding a numeric suffix on an organization collision); see Permission changes below.
  - `20261220000002_add_integration_comments_refresh_needed` adds `Integration.commentsRefreshNeeded`
    (default `false`) and an index.
  - `20261211120000_used_codes_unique_code` deletes duplicate `UsedCodes` rows (keeping the earliest
    redemption per code), drops the old non-unique lookup index, and makes `UsedCodes.code` unique.
  - `20261220000003_add_publish_claim_marker` adds nullable `Post.publishClaimedAt`, `Post.publishRunId`,
    and `Post.publishAttemptedAt`.
  - `20261220000004_redeemed_lifetime_code` creates `RedeemedLifetimeCode` and backfills every code
    previously recorded in `UsedCodes` with its earliest redemption time.
  - `20261220000009_add_file_storage_provider` adds nullable `File.storageProviderId` with a foreign
    key to `StorageProviderConfig` (`ON DELETE SET NULL`) so each File records the storage provider
    holding its bytes.
  - `20261212000000_reconcile_system_roles` collapses duplicate system roles per key onto the oldest
    row (merging grants and moving memberships), then adds a partial unique index on
    `AppRole(key) WHERE organizationId IS NULL AND isSystem = true`.
  - `20261220000005_ai_rag_source_version` creates `AIRagSourceVersion` for ordering concurrent
    Knowledge index jobs.
  - `20261220000010_file_storage_provider_backfill` backfills `File.storageProviderId` from the
    closest ancestor folder's storage-provider mount. `BackfillService` then runs a one-time,
    ledger-gated full repair of non-NULL provenance rows from their stored URL (rewriting only when
    the path matches a different owner and does not also match the current provider's own prefix),
    and reconciles NULL rows on every boot for organizations that own at least one non-LOCAL
    `StorageProviderConfig`.
  - `20261220000006_design_template_preview_revision` adds `DesignTemplate.previewRevision` (default
    `0`).
  - `20261220000011_file_storage_provider_concurrent_idx` builds the `File.storageProviderId` index
    with `CREATE INDEX CONCURRENTLY IF NOT EXISTS`.
  - `20261220000007_storage_cleanup_tasks` creates `StorageCleanupTask` for retrying failed
    storage-object deletions after organization/account erasure.
  - `20261219120000_user_provider_identity_partial_unique` locks `User`, normalizes blank
    `User.providerId` rows to `NULL`, unlinks duplicate real identities (keeping the oldest linked),
    and creates a partial unique `(providerName, providerId)` index
    `WHERE "providerId" IS NOT NULL AND "providerId" <> ''` so pre-v2 replicas writing blank
    subjects cannot collide. It folds in the earlier pre-v2 provider-identity cleanup so fresh
    upgrades apply cleanly, and drops any plain unique index left by the earlier migration
    (`DROP INDEX IF EXISTS`). Stop old pre-v2.0.0 replicas before migrating; the repeatable boot
    reconciliation also normalizes blank subjects to `NULL`.
  - `20261212020000_provider_config_single_active` locks `AIOrgProviderConfig`, `MediaProviderConfig`,
    and `OrgShortLinkConfig`, deactivates duplicate active configs per organization (keeping the most
    recently updated row), and adds partial unique indexes on active configs for each table.
  - `20261220000012_add_digest_delivery_retry` adds nullable `NotificationDigestQueue.deliveryId` and
    `deliveryEnqueuedAt` plus an index on `deliveryId`.
  - `20261220000013_timeline_job_design_scope` adds nullable `AIMediaJob.designId` and
    `AIMediaJob.designTarget` plus an `(organizationId, designId, createdAt)` index.
  - `20261220000014_add_payment_event_lease` adds nullable `StripeEvent.leaseUntil`.
  - `20261220000015_add_post_additional_releases` adds nullable `Post.additionalReleases` JSONB for
    posts published to several destinations.
  - `20261212091500_instance_identity_singleton` keeps the oldest `InstanceIdentity` as the single
    signing identity (other rows stay with `singletonKey = NULL` and are ignored), adds
    `singletonKey` with default `'instance'`, and a unique index.
  - `20261212100000_template_store_reserved_artifact_bytes` adds
    `TemplateStoreSubmission.reservedBytes` (default `0`).
  - `20261220000021_add_user_email_verified` adds `User.emailVerified` (default `false`). There is no
    prior stored proof, so existing accounts start unverified; provider assertions and activation
    flows set it explicitly.
  - `20261212120000_analytics_org_cascade` deletes orphan `AnalyticsShare` and `AnalyticsAlertRule`
    rows whose organization no longer exists, and makes their organization foreign keys
    `ON DELETE CASCADE`.
  - `20261220000022_manual_org_customer_ids` rewrites existing manual-billing organization
    `paymentId` values to the org-unique form `manual:<orgId>` (idempotent).
  - `20261220000023_subscription_provider_subscription_ref` adds nullable
    `Subscription.providerSubscriptionRef` and backfills PayPal, Apple and Google rows from
    `Organization.paymentId`; Stripe rows learn it from their next vendor event.
  - `20261220000016_notification_recipients` only adds a nullable `NotificationRead.deletedAt`
    column (a legacy/imported tombstone); `readAt` stays `NOT NULL` with its default. Per-recipient
    delivery is staged in `NotificationDelivery` by `20261217130000_notification_deliveries`, and
    the `BackfillService` boot reconciliation materializes delivery rows for legacy notifications.
  - `20261220000017_add_ai_budget_reservations` creates `AIBudgetReservation` for in-flight AI budget
    leases.
  - `20261220000018_template_store_submission_destination` adds nullable
    `TemplateStoreSubmission.storeOrigin` and `storeAccountId` and leaves existing rows unbound
    (`NULL`); it does not backfill from each organization's mutable current
    `TemplateStorePairing`, because that pairing may have changed since the row was created.
    Legacy unbound submissions cannot upload or enrich and must be reconciled through a new
    submission.
  - `20261220000019_remove_whisper_text_defaults` deletes stored `whisper-1` AI text defaults from
    `OrgDefaultModel` and clears `defaultModel`/`reasoningModel` on `AIOrgProviderConfig` rows that
    reference `whisper-1`.
  - `20261220000020_backfill_upvote_ratio_percent` multiplies historical `upvote_ratio` values that
    are still in the old 0–1 range by 100 in `PostAnalyticsSnapshot`, `AnalyticsSnapshot`, and
    `AnalyticsAnomaly`.
  - `20261212130000_brand_default_singleton` keeps the earliest default brand per organization,
    demotes extra defaults, and promotes the earliest brand for organizations with brands but no
    default.
  - `20261220000024_campaign_copy_idempotency` adds `Campaign.copyIdempotencyKey` and
    `copyCompletedAt` plus a unique `(organizationId, copyIdempotencyKey)` index so copied campaigns
    are idempotent across retries.
  - `20261213150000_notification_target_user` adds nullable `Notifications.targetUserId` and an
    `(organizationId, targetUserId, createdAt)` index.
  - `20261214100000_audit_log_org_deletion_tombstone` drops `NOT NULL` from `AuditLog.organizationId`
    so an organization-deletion tombstone can be inserted.
  - `20261215000000_media_job_credit_metering` adds nullable `AIMediaJob.creditDueAt` and
    `Credits.jobId`, an index on `(status, creditDueAt)`, and a unique `(jobId, type)` index on
    `Credits`.
  - `20261215120000_file_storage_identity_keys` adds `File.storageIdentityKeys` (`TEXT[]`, default
    empty) for indexed refused-save reference lookups; `BackfillService` populates it on boot.
  - `20261215120100_file_storage_identity_keys_gin_idx` builds a concurrent GIN index on
    `File.storageIdentityKeys`.
  - `20261215120200_file_path_idx` and `20261215120300_file_thumbnail_idx` build concurrent indexes on
    `File.path` and `File.thumbnail`.
  - `20261216000000_file_storage_identity_keys_empty_idx` builds a concurrent partial index over rows
    with an empty `storageIdentityKeys` array for the fail-closed legacy lookup; it is dropped
    concurrently by `20261218234500_drop_unused_file_storage_identity_keys_empty_idx`.
  - `20261216000001_media_job_extra_artifact_batch` adds nullable `AIMediaJob.extraArtifactsJson`,
    `extraBatchPending` (default `false`) and an `(extraBatchPending, updatedAt)` index for
    crash-recovery of extra-artifact fan-out.
  - `20261217000000_file_save_attempt_key` adds nullable `File.saveAttemptKey` so a retried
    save-media request reconciles to the same row; the unique `(organizationId, saveAttemptKey)`
    constraint is attached by `20261220000027_file_save_attempt_key_unique_constraint`, which
    builds the index under a blocking table lock on `File` (maintenance window). Existing rows
    keep `NULL` (multiple `NULL` values are allowed) and are unaffected.
  - `20261217120000_subscription_pending_approval_period` adds nullable
    `Subscription.pendingPeriod`, `pendingApprovalTier` and `pendingApprovalPeriod` so PayPal plan
    revisions wait for the next billing cycle and an abandoned approval is not applied at renewal.
  - `20261217121000_file_storage_identity_keys_current_idx` builds a concurrent partial index on
    `File.id` for rows whose `storageIdentityKeys` array lacks the current identity schema marker,
    backing the fail-closed lookup and paged reconciliation; boot reconciliation heals the rows.
  - `20261217130000_notification_deliveries` adds `Notifications.recipientScoped` (default
    `false`) and creates `NotificationDelivery` for staged per-recipient in-app delivery while
    legacy `NotificationRead` rows stay readable across mixed-version deploys. Boot reconciliation
    materializes delivery rows for legacy notifications.
  - `20261217140100_add_digest_delivery_claim_lease` adds nullable
    `NotificationDigestQueue.deliveryClaimToken` and `deliveryLeaseUntil` for the single-owner
    digest delivery claim lease.
  - `20261220000025_add_digest_delivery_claims` creates `NotificationDigestDelivery` and moves
    any already-claimed `NotificationDigestQueue` rows into it so v1.7.0 digest workers cannot
    see or delete a batch claimed by a v2.0.0 worker.
  - `20261217140000_file_purge_claimed_at` adds nullable `File.purgeClaimedAt` so a purge claim
    is persisted before storage objects are deleted.
  - `20261217140200_social_comment_platform_comment_id_idx` builds a concurrent index on
    `SocialComment.platformCommentId` for bot-wide comment queue nested-reply lookups.
  - `20261218090000_org_portability_export_claim_token` adds nullable
    `OrgPortabilityJob.claimToken`, fencing organization export claims with a unique owner token so
    a stale recovery cannot complete, fail, or share temporary files with a live worker.
  - `20261218100000_file_storage_identity_keys_v4_idx` builds the concurrent partial index
    `File_storageIdentityKeys_v4_current_idx` over rows whose `storageIdentityKeys` lack the v4
    marker; `20261218100100_drop_file_storage_identity_keys_legacy_idx` drops the superseded v2
    `File_storageIdentityKeys_current_idx` index and `20261218100200_drop_file_storage_identity_keys_v3_idx`
    drops any intermediate v3 index. Boot reconciliation rewrites legacy v2/v3 basename, suffix, and
    origin-scoped identities to the bucket- and per-object-provider-scoped v4 format.
  - `20261220000030_file_storage_identity_keys_v5_idx` builds the concurrent partial index
    `File_storageIdentityKeys_v5_current_idx` over rows whose `storageIdentityKeys` lack the v5
    marker after retained legacy-TIFF paths (`metadata.originalTiffPath`) joined the identity
    shape; `20261220000031_drop_file_storage_identity_keys_v4_idx` drops the superseded v4
    `File_storageIdentityKeys_v4_current_idx` index. Boot reconciliation rewrites v2/v3/v4 rows to
    the v5 format including the retained-TIFF identity.
  - `20261220000026_lifetime_code_legacy_receipt` relaxes `UsedCodes.orgId` to nullable, backfills
    `RedeemedLifetimeCode` from existing `UsedCodes` receipts, and adds triggers that detach
    attached receipts on delete and mirror every `UsedCodes` insert into `RedeemedLifetimeCode`,
    so a v2.0.0 organization deletion leaves a legacy-visible `UsedCodes` row for v1.7.0 replicas
    while the permanent tombstone survives cleanup of detached rows.
  - `20261218140000_email_log_delivery_identity` normalizes legacy synthetic
    `EmailLog.providerMessageId` sentinels (`'no-id'` and Mailgun's `'Queued. Thank you.'`) to
    `NULL`, merges non-null metadata from duplicate rows onto the surviving row for each
    `(provider, providerMessageId, toAddress)` delivery identity, and **deletes the duplicate
    `EmailLog` rows** (a row-deleting step). The old backend (or its mail sending) must be stopped
    before `migrate deploy`: a pre-v2.0.0 backend sending between this cleanup and
    `20261218150000_email_log_delivery_identity_unique_idx` can insert new sentinel duplicates and
    make the unique-constraint build fail.
  - `20261218150000_email_log_delivery_identity_unique_idx` attaches the unique table constraint
    `EmailLog_provider_providerMessageId_toAddress_key` on
    `EmailLog(provider, providerMessageId, toAddress)` with `ALTER TABLE ... ADD CONSTRAINT ...
    UNIQUE`. It runs in its own transaction after the dedup above and blocks writes to `EmailLog`
    while PostgreSQL builds the index; if a duplicate still exists the migration rolls back and
    leaves no index behind.
  - `20261218170000_subscription_grant_intent` creates `SubscriptionGrantIntent` for durable recovery
    of operator plan grants, with a unique `organizationId` index and a `status` index.
  - `20261218180000_media_job_post_completion_state` adds nullable
    `AIMediaJob.postCompletionState` and a `(postCompletionState, updatedAt)` index for durable
    reconciliation of post-completion side effects.
  - `20261218220000_add_payment_event_applied_at` adds nullable `StripeEvent.appliedAt`, marking that
    a webhook event's side effects have committed.
  - `20261218230000_add_payment_event_effect` creates `PaymentEventEffect`, a durable ledger of
    completed webhook side effects keyed by `(paymentEventId, effectKey)`.
  - `20261218233000_add_payment_event_effect_completed_at` adds nullable
    `PaymentEventEffect.completedAt`, distinguishing a recorded effect intent from a completed
    marker.
  - `20261218234000_email_log_provider_message_idx_drop` drops the old non-unique
    `EmailLog_provider_providerMessageId_idx` concurrently; the unique index from
    `20261218150000_email_log_delivery_identity_unique_idx` covers its `(provider, providerMessageId)`
    prefix lookups. If the unique index is invalid or skipped, keeping this old index is essential
    until the unique index is rebuilt.
  - `20261218234500_drop_unused_file_storage_identity_keys_empty_idx` drops the superseded
    empty-array partial index `File_storageIdentityKeys_empty_idx` concurrently; lookups use the
    current marker predicate instead, so the index had no reader but was maintained on every `File`
    write.
  - `20261219100000_file_ready_notice_pending_idx` builds the concurrent partial index
    `File_readyNoticePending_createdAt_idx` on `File(createdAt)` for rows whose
    `metadata.readyNoticePending` is `true` or a `'claimed:…'` lease, so the minutely ready-notice
    sweep scans the index instead of the whole `File` table.
  - `20261219130000_organization_deletion_intent` creates `OrganizationDeletionIntent` with a unique
    `organizationId` index, a `status` index, and an `organizationId` foreign key to `Organization`
    (`ON DELETE CASCADE`) for durable vendor-cancellation tracking before account or organization
    teardown.
  - `20261220000000_payment_refund_decision` creates `PaymentRefundDecision` (unique per
    `(provider, chargeId)`, indexed by `organizationId`) to record the operator's
    cancel-or-keep decision for each refunded charge.
  - Sixteen index-only migrations use `CREATE INDEX CONCURRENTLY`, plus five concurrent
    `DROP INDEX` migrations:
    `20261207120001_post_paused_at_concurrent_idx` (`Post_pausedAt_idx`),
    `20261207210001_post_integration_release_concurrent_idx` (`Post_integrationId_releaseId_key`, a
    unique index), `20261208120001_file_org_last_used_concurrent_idx`
    (`File_organizationId_lastUsedAt_idx`), `20261208120002_file_org_usage_count_concurrent_idx`
    (`File_organizationId_usageCount_idx`), `20261208120002_design_folderId_concurrent_idx`
    (`Design_folderId_idx`), `20261208223000_inbox_handled_by_concurrent_idx`
    (`SocialComment_handledById_idx`), `20261220000011_file_storage_provider_concurrent_idx`
    (`File_storageProviderId_idx`), `20261215120100_file_storage_identity_keys_gin_idx`
    (`File_storageIdentityKeys_idx`), `20261215120200_file_path_idx` (`File_path_idx`),
    `20261215120300_file_thumbnail_idx` (`File_thumbnail_idx`),
    `20261216000000_file_storage_identity_keys_empty_idx` (`File_storageIdentityKeys_empty_idx`),
    `20261217121000_file_storage_identity_keys_current_idx` (`File_storageIdentityKeys_current_idx`),
    `20261217140200_social_comment_platform_comment_id_idx`
    (`SocialComment_platformCommentId_idx`),
    `20261218100000_file_storage_identity_keys_v4_idx`
    (`File_storageIdentityKeys_v4_current_idx`),
    `20261219100000_file_ready_notice_pending_idx`
    (`File_readyNoticePending_createdAt_idx`),
    `20261220000030_file_storage_identity_keys_v5_idx`
    (`File_storageIdentityKeys_v5_current_idx`). The concurrent drops are
    `20261218100100_drop_file_storage_identity_keys_legacy_idx`
    (`File_storageIdentityKeys_current_idx`), `20261218100200_drop_file_storage_identity_keys_v3_idx`
    (`File_storageIdentityKeys_v3_current_idx`),
    `20261218234000_email_log_provider_message_idx_drop`
    (`EmailLog_provider_providerMessageId_idx`),
    `20261218234500_drop_unused_file_storage_identity_keys_empty_idx`
    (`File_storageIdentityKeys_empty_idx`), and
    `20261220000031_drop_file_storage_identity_keys_v4_idx`
    (`File_storageIdentityKeys_v4_current_idx`).
- **Check for duplicate release ids before upgrading.**
  `20261207210001_post_integration_release_concurrent_idx` creates a unique index on
  `Post ("integrationId", "releaseId")` for every row whose `releaseId` is set and is not the
  `missing` placeholder. The index has no `deletedAt` condition, so soft-deleted posts count too.
  If two existing rows share a channel and a release id, the index build fails and leaves an
  `INVALID` index. Run this on the v1.6.x database first; it must return no rows:
  ```sql
  SELECT "integrationId", "releaseId", count(*) FROM "Post"
  WHERE "integrationId" IS NOT NULL AND "releaseId" IS NOT NULL AND "releaseId" <> 'missing'
  GROUP BY 1, 2 HAVING count(*) > 1;
  ```
  If it returns rows, don't redeploy with the v2.0.0 image yet. Deleting one of the posts in the app does not
  help, because deletion is a soft delete and the row still counts. Postmill has no built-in cleanup
  for duplicate release ids, so
  [open an issue](https://github.com/postmill-ai/postmill-app/issues) with the query output before you
  upgrade.
- **Concurrent index builds.** The fifteen concurrent `CREATE INDEX` migrations do not block
  writes to `Post`, `File`, `Design` or `SocialComment`, but they take longer on large
  tables (`Post` and `EmailLog` are usually the largest), and the new container serves nothing until
  every migration, including these index builds, has finished, so redeploy in a maintenance window.
  `CONCURRENTLY` cannot run inside a transaction, so each is a single-statement migration that Prisma
  runs outside a transaction. If a build fails or is interrupted, Postgres can leave an `INVALID`
  index behind. List any invalid indexes and check `pg_index.indisvalid` with:
  ```sql
  SELECT indexrelid::regclass AS index, indisvalid FROM pg_index WHERE NOT indisvalid;
  ```
  Twelve of the fifteen `CREATE INDEX CONCURRENTLY` migrations use `IF NOT EXISTS`, so a plain
  retry would keep the invalid index; the other three fail because the index already exists. In
  either case, drop the invalid index named above, mark the migration rolled back, then rerun
  [Verify migrations](#_5-verify-migrations). For example:
  ```bash
  docker exec postmill-postgres psql -U postmill-user postmill-db-local \
    -c 'DROP INDEX CONCURRENTLY IF EXISTS "File_organizationId_lastUsedAt_idx";'
  docker compose stop postmill
  docker compose run --rm --no-deps --entrypoint /app/node_modules/.bin/prisma postmill \
    migrate resolve --rolled-back 20261208120001_file_org_last_used_concurrent_idx \
    --schema /app/libraries/nestjs-libraries/src/database/prisma/schema.prisma
  docker compose up -d postmill
  ```
  The two unique table constraints, `20261218150000_email_log_delivery_identity_unique_idx`
  (`EmailLog`) and `20261220000027_file_save_attempt_key_unique_constraint` (`File`), are not
  concurrent builds: each runs in a transaction and blocks writes to its table while PostgreSQL
  builds the index, so stop the old backend before `migrate deploy`. If one fails (a duplicate
  row, for example a sentinel `EmailLog` row a pre-v2.0.0 backend wrote after `20261218140000`),
  it rolls back without leaving an index; remove the duplicate, mark the migration rolled back
  with `migrate resolve --rolled-back`, and rerun [Verify migrations](#_5-verify-migrations).
  See [Schema rollback](./schema-rollback.md#_2-recover-a-half-applied-failed-migration). While the
  backend is stopped on the maintained host, build the render image with
  `node tools/release/verify-deploy.mjs --build-render-image --skip-sentry`.
- **Rolling back to v1.6.x needs dated drafts.** Older images declare `Post.publishDate` and
  `Post.integrationId` as required, so this query must return no rows before you roll back:
  ```sql
  SELECT id, "organizationId", "deletedAt" FROM "Post"
  WHERE "publishDate" IS NULL OR "integrationId" IS NULL;
  ```
  For rows where `deletedAt` is empty, give each draft a date and a channel in the app. Deleting it
  in the app does not help: deletion is a soft delete that only sets `deletedAt`, and the row stays.
  Rows that are already soft-deleted can't be edited in the app, so remove them with an explicit
  hard delete. Take a backup first. Their tag assignments (`TagsPosts` links; the tags themselves
  are kept), internal comments, and error records block the delete, so they are removed with them.
  Other dependent rows cascade, and posts threaded under them lose their parent link.
  ```sql
  BEGIN;
  CREATE TEMP TABLE rollback_posts ON COMMIT DROP AS
    SELECT id FROM "Post"
    WHERE "deletedAt" IS NOT NULL
      AND ("publishDate" IS NULL OR "integrationId" IS NULL);
  DELETE FROM "TagsPosts" WHERE "postId" IN (SELECT id FROM rollback_posts);
  DELETE FROM "Comments"  WHERE "postId" IN (SELECT id FROM rollback_posts);
  DELETE FROM "Errors"    WHERE "postId" IN (SELECT id FROM rollback_posts);
  DELETE FROM "Post"      WHERE id IN (SELECT id FROM rollback_posts);
  COMMIT;
  ```
- **Rolling back to v1.6.x with imported posts.** The v1.6.x Prisma client does not know the
  `IMPORT` creation method, and Prisma fails a query that returns an enum value missing from its
  client. Before rolling back, move imported posts to `UNKNOWN`, a value v1.6.x already has. This
  drops their imported marker. PostgreSQL cannot remove an enum value, so the `IMPORT` value itself
  stays and is harmless.
  ```sql
  UPDATE "Post" SET "creationMethod" = 'UNKNOWN' WHERE "creationMethod" = 'IMPORT';
  ```
- **DesignerDoc v18.** v18 adds optional vertical text orientation (`textOrientation`) to static text
  and video clips, and new designs are stamped v18. The v1.6.0 notes on v17 apply again: upgrade the
  frontend and backend together, treat rollback as forward-only for v18 documents (a pre-v18 image
  rejects them), and import organization archives that contain v18 documents only into a v2.0.0
  destination.
- **Re-sync the Inngest app.** Three new functions must register: the daily cron
  `payments-renewal-reminders` (`TZ=UTC 45 3 * * *`), `template-store-submission` (event
  `template-store/submit`) and `post-import-published` (event `post/import-published`, which imports
  recent published posts when an X, Threads, Bluesky or Mastodon-family channel is connected or
  reconnected). `/health` now also lists any required handler missing from the build in
  `inngest.missingRequiredFunctions` (currently `template-store-submission`), and Sell Design rejects
  new submissions while it is missing. Re-sync the app after the redeploy and
  confirm all three functions are registered. Until `post-import-published` is registered, connecting a
  channel does not import its recent posts. See
  [Inngest & Cron → Re-syncing after deployment](./inngest-and-cron.md#re-syncing-after-deployment).
- **Renewal reminder emails.** On billing-enabled deployments, organization owners now get an email
  three days before a trial ends and seven days before an annual renewal (monthly renewals get none).
  For Stripe they are triggered by webhooks: subscribe the Stripe endpoint to
  `customer.subscription.trial_will_end` and `invoice.upcoming`, and set **Billing → Subscriptions and
  emails → Upcoming renewal events** to 7 days. PayPal, App Store and Google Play subscriptions use the
  daily `payments-renewal-reminders` job instead. If a provider also sends its own reminder emails,
  customers get both. See [Subscriptions → Renewal reminders](./subscriptions.md#renewal-reminders).
- **Reconcile add-on subscriptions orphaned before v2.0.0.** v2.0.0 cancels an organization's add-on
  subscriptions when its base subscription ends, but organizations whose base ended before the
  upgrade can still have live add-ons that keep billing. After upgrading, list them with the one-off
  operator tool — from a source checkout, or inside the running container with
  `docker exec -w /app postmill node tools/stripe/reconcile-orphaned-addons.mjs`:
  ```bash
  STRIPE_SECRET_KEY=sk_live_... node tools/stripe/reconcile-orphaned-addons.mjs
  ```
  It selects live Postmill add-on subscriptions (`metadata.service: postmill` with `metadata.addon`)
  whose customer has no live base subscription. A base subscription still in Stripe, including one in
  dunning, counts as live; only a base that is absent or terminal (`canceled` / `incomplete_expired`)
  makes its add-ons orphans. The default is a dry run; add `--cancel` to cancel them immediately
  (and `--json` for machine-readable output). Cancelling does not refund past charges — decide
  refunds separately in the Stripe dashboard.
- **No new required env vars.** The new variables are optional. See [Configuration](./configuration.md):
  - `BILLING_CONTACT_EMAIL` shows a billing-contact email link on `/billing` and Settings →
    Subscription. Unset = no contact line.
  - `TEMPLATE_STORE_QUEUED_TIMEOUT_MS` (default `1800000`, 30 minutes) fails a Sell Design submission
    that no Inngest handler has claimed, with `handler_unavailable`.
  - `FILE_USAGE_EVENT_RETENTION_DAYS` (default `30`) sets how long `retention-purge` keeps
    `FileUsageEvent` rows.
  - Template store (Sell Design): `TEMPLATE_STORE_URL` (default `https://templates.postmill.ai`),
    `TEMPLATE_STORE_MAX_PART_BYTES` (default `209715200`), `TEMPLATE_STORE_MAX_SUBMISSION_BYTES`
    (default `629145600`), and `TEMPLATE_STORE_UPLOAD_TIMEOUT_MS` (default `1800000`, 30 minutes).
  - `ALLOW_LOOPBACK_PUBLIC_URL` (default `false`): set it to `true` only to test production mode
    against a loopback HTTP `TEMPLATE_STORE_URL`. Public HTTP origins are still rejected.
  - `TEMPLATE_RESEED_BACKUP_DIRECTORY` (default `postmill-template-reseed` in the system temp
    directory) is where the template-format reseed command backs up documents before rewriting them.
  - `SENTRY_RELEASE` (optional, recommended) tags backend and source-built frontend Sentry events with
    the deployed SHA or release tag. It must change on every deploy; see `CONTRIBUTING.md` § Releasing.
  - `MEDIA_MCP_ARTIFACTS_PATH` (default `./artifacts`) is the relative local artifact path for the
    pinned media MCP server, and `MEDIA_MCP_MAX_BODY_BYTES` (default `52428800`) caps `/media-mcp`
    request bodies.
  - `AI_PROVIDER_BUDGET_ENFORCE` (default on), `AI_BUDGET_RESERVATION_USD` (default `1`) and
    `AI_BUDGET_RESERVATION_TTL_MS` (default `1800000`) control AI budget enforcement and in-flight
    leases; budget windows are UTC.
- **Larger default image uploads.** The default per-image upload limit rose from 10 MB to 50 MB;
  `UPLOAD_IMAGE_MAX_BYTES` still overrides it. A reverse proxy with a smaller body limit returns 413
  on large images. The bundled nginx allows 2 GB.
- **Legacy TIFF files are converted to PNG on first boot without deleting the originals.** TIFF
  uploads stored before the upload MIME map learned `.tif` are `document` rows, and legacy inline
  Designer TIFF assets are `image` rows containing TIFF bytes; the `BackfillService` converts
  single-page files to PNG so browsers and pickers can display them and updates the rows to the new
  PNG paths and record the original TIFF path on the row so file deletion, trash purge and
  organization erasure remove it too. The original TIFF objects stay in storage until then, so
  multi-page scans, layered files and CMYK masters remain recoverable from the uploads volume or
  bucket. Multi-page document-row TIFFs are left untouched as documents rather than flattened to a
  first-page image, and TIFFs larger than the image upload limit (`UPLOAD_IMAGE_MAX_BYTES`,
  default 50 MB), undecodable TIFFs and multi-page document rows are marked as skipped so later
  boots do not re-download them. No manual step or environment variable is required.
- **Permission changes.**
  - `GET /posts/inbox`, `GET /posts/inbox/unread-count`, `GET /posts/:id/social-comments` and
    `GET /posts/:id/social-comments/unread-count` now require `comments:read`. Custom roles without
    it lose comment reads.
  - The media and short-link provider-configuration reads (`GET /settings/media/providers`,
    `GET /settings/media/config`, `GET /settings/shortlinks/providers`,
    `GET /settings/shortlinks/config`) now need `media-config:read` or `shortlink-config:read`
    instead of `manage`. Mutations still need `manage`.
  - Setup import is now open to an organization's actual owners and admins. The upload routes require
    `organization:update` and the service requires a system `owner` or `admin` membership, so a
    platform super admin without one is rejected. Export stays owner-only.
  - `owner`, `admin`, `editor`, `member` and `viewer` are reserved for the seeded system roles.
    Creating a custom role or importing a setup archive with one of those keys is now rejected. The
    upgrade migration renames any existing custom role with such a key to `custom-<key>` (adding a
    numeric suffix on a per-organization collision); role IDs, memberships, names, permission grants
    and assignments are unchanged, and the new key appears in role management and audits. Owner/admin
    checks now require the system role, so a custom role keyed `admin` no longer receives owner/admin
    privileges such as org API-key MCP write scopes.
  - The new pause controls (`POST /posts/pause`, `POST /posts/resume`) require `posts:manage`, which
    the owner, admin and editor system roles hold. Deleting published posts from platforms
    (`DELETE /posts/:group/remote`) requires `posts:delete`.
  - `GET /settings/team` now requires `members:read` instead of `settings:read`. Custom roles holding
    settings read but not member read lose the roster (and the teammate email/account metadata it
    returns); `members:manage` still implies read access.
  - Public API breaking status-code changes. API-key and OAuth credentials now enforce the granting
    member's current RBAC permissions (and OAuth scopes) on every permission-gated public route;
    credentials created by a viewer or custom role without the required permission return `403`
    (v1.6.0 only role-gated cookie sessions and allowed non-cookie credentials through), and role
    changes apply without reissuing credentials. Every `/public/v1` route outside
    `/public/v1/analytics/*` — including its GET/read routes — now requires the plan's API
    entitlement, so existing Starter API keys and OAuth tokens return `402` on those reads as well
    as writes (v1.6.0 gated only `POST /posts`, `GET /social/:integration` and
    `PUT /posts/:id/status`). API-key creation and rotation require the same entitlement; keys
    remain listable and revocable. Analytics keeps its throttled read parity with entitlement waived
    on reads, while every mutating analytics route returns `402` without the entitlement.
  - Media Defaults and Content Packs require `media-config:manage`; stock-import controls require
    `media:create`; campaign Files controls and Designer brand overrides enforce their resource
    permissions, and agent/comms tools enforce per-tool RBAC.
- **Reddit asks for a new `edit` scope.** Postmill uses it to delete published posts from Reddit.
  Reddit channels connected before v2.0.0 were authorized without it, so platform deletion fails for
  them until they are reconnected. Posting is unaffected. See
  [Platform channel apps → Reddit](./platform-channel-apps.md#reddit).
- **Threads asks for a new `threads_delete` permission.** Postmill uses it to delete published posts
  from Threads. Add it to the Threads use case of your Meta app before upgrading. Threads channels
  connected before v2.0.0 were authorized without it, so platform deletion fails for them until they
  are reconnected. Posting is unaffected. See
  [Platform channel apps → Threads](./platform-channel-apps.md#threads).
- **Blank-canvas sweep follows the name flag.** `retention-purge` now soft-deletes content-free
  designs that were never renamed (`isUserNamed = false`) as well as legacy `Untitled Design` rows.
  A renamed blank design is kept.
- **CLI commands no longer seed the database.** Commands in `apps/commands` no longer run the
  backend's boot-time RBAC seed, backfills, featured-provider seed or design-template seed; only the
  backend does. Two new commands audit and rebuild template format variants: `templates:audit-formats`
  and `templates:reseed-formats` (see [Requirements → CLI commands](./requirements.md#cli-commands)).
- **Rebuild the render image when using Podman renders.** The frame renderer now draws vertical text.
  Rebuild `localhost/postmill-render:latest` from `docker/Containerfile.render`; a stale image keeps the
  old behaviour. See [Video rendering](./video-rendering.md).
- **Build from source as the service user.** See [Building from source](#building-from-source) for
  the `EACCES` recovery when a build ran as root.
- **Email readiness and SES webhooks.** Email is treated as off unless an adapter is configured,
  `EMAIL_FROM_ADDRESS` and `EMAIL_FROM_NAME` are set, and `USE_INNGEST=true`; otherwise LOCAL users
  activate automatically without an activation mail. `EMAIL_WEBHOOK_SECRET` must now hold the SNS
  `TopicArn` for SES, and SES webhooks fail closed when it is unset. See
  [Configuration → Email](./configuration.md#email).
- **Slack comment sync needs history scopes.** Slack now requests `channels:history` and
  `groups:history`. Existing Slack channels must reconnect before comment sync and inbox replies
  resume; publishing continues meanwhile. A missing scope marks the channel `commentsRefreshNeeded`
  and surfaces a reconnect prompt.
- **In-app notifications are recipient-scoped.** New notifications are visible only to their actual
  recipients (personal job notices go to the initiating member). Existing notifications keep their
  previous visibility: the repeatable `BackfillService` boot reconciliation materializes
  `NotificationDelivery` rows for legacy notifications (one per current organization member, or just
  the target addressee) and carries over any existing `NotificationRead` read/delete markers.
  Broadcasts override both category and master channel toggles.
- **Storage requirements and quotas.** Storj now requires a Public URL like R2 and MediaLocker.
  Per-organization `LOCAL` storage can no longer be mounted (the platform base remains available via
  `STORAGE_PROVIDER=local`). Hosted-storage quota is enforced before generated artifacts and
  synchronous voiceovers are written, and a BYO storage waiver applies only to files written into
  that connected bucket. See [Storage Setup](./storage.md).
- **Auth origin check.** `/auth/login`, `/auth/register`, `/auth/activate`, and
  `/auth/oauth/:provider/exists` reject requests whose browser `Origin` (or `Referer`) does not
  match the origin of `FRONTEND_URL` or `MAIN_URL` with `403 Authentication requires a same-origin
  request`. An older install that set `FRONTEND_URL=http://example.com` while users browse
  `https://example.com` (or otherwise used a different scheme, host, or port) will stop being able
  to sign in after upgrading. Each rejection now logs the rejected origin next to the expected
  `FRONTEND_URL`/`MAIN_URL` origins, and the backend logs a configuration warning at boot when
  `NODE_ENV=production` and `FRONTEND_URL` does not use `https://`. Before upgrading, set
  `FRONTEND_URL` (and `MAIN_URL` if used) to the exact public origin users open in the browser. See
  [Configuration](./configuration.md).
- **Session invalidation.** Logout revokes all of the user's sessions; while a super-admin is
  impersonating another user, logout revokes only the administrator's current session (all of the
  administrator's sessions if the current one cannot be identified) and never touches the
  impersonated user's sessions. Password reset
  revokes every session, and password change keeps only the identified current session. Purpose-scoped
  reset/activation tokens can no longer act as login sessions, and OAuth refresh tokens without an
  expiry are rejected.
- **Self-service leave and last-owner protection.** Any member can leave an organization through
  `POST /settings/team/leave`; leaving retires that membership's OAuth authorizations, federation
  grants, active organization API keys and queued digest rows for that organization. The last
  enabled Owner cannot leave or delete their own account. Inviting or creating a member at the
  team-seat limit now reports the limit instead of succeeding silently. See
  [Team and roles](../user-guide/team-and-roles.md).
- **Legacy AGENCY audit.** Instances that exposed `/enterprise/create-user` before the
  provisioning-secret fix should run the read-only audit in
  [Security → Lifetime AGENCY audit](./security.md#lifetime-agency-audit).
- **SDK 3.0.0 (independent package).** `@postmill-ai/postmill-sdk` 3.0.0 now rejects non-2xx API
  responses with `PostmillApiError` (except `deletePost`, which returns the raw `Response`) instead
  of resolving with the error body. The browser extension is versioned independently (2.0.1).
- **Template Store cleanup repair.** The `cleanupErrorCode` migration and one-time boot backfill
  repair failed submissions whose error code was previously overwritten by `cleanup_pending`; no
  manual SQL is needed. See [Inngest & Cron → Repairing submissions](./inngest-and-cron.md).
- **`SENTRY_RELEASE` and production checks.** Set `SENTRY_RELEASE` in the backend environment on
  deploy so `tools/release/verify-deploy.mjs` can verify the running revision. Run the render-image
  step (`--build-render-image --skip-sentry`) while the backend is stopped; with `--skip-sentry`
  and an inactive unit it reads the render configuration from the repo `.env` (or pass
  `--env-file .env`). The running-unit and process-freshness checks remain part of the release
  verification. `NOT_SECURED` no longer bypasses the production fail-fast configuration exit, and
  a production browser-extension build requires `NEXT_PUBLIC_BACKEND_URL`.

## v1.6.0

- **Migrations.** v1.6.0 adds four additive migrations. None drops or rewrites existing data or needs
  `ALLOW_DESTRUCTIVE_SCHEMA`. At v1.6.0 the container did not apply them on boot; if you are still on
  that image, run `prisma migrate deploy` as in [Verify migrations](#_5-verify-migrations).
  - `20261112020000_brand_studio_knowledge` adds nullable organization RAG, preferred-format, brand
    Knowledge and template-association columns plus their indexes/foreign keys.
  - `20261119000000_designer_recent_opens` creates `DesignerRecentOpen` for per-user/org design and
    template history.
  - `20261119024500_add_design_batches` creates `DesignBatch` and nullable `Design.batchId`.
  - `20261119162000_add_design_sharing` creates `DesignShare` and `DesignShareComment` for expiring
    client preview links, comments and approval.
- **DesignerDoc compatibility covers v14 through v17.** v14 adds video text/caption outlines, v15 custom
  motion paths, v16 seamless-loop metadata for emphasis presets, and v17 product-scene identity. These
  fields are optional-additive and need no document-column migration, but new designs are stamped v17.
- **Upgrade the frontend and backend together.** During a rolling deploy, do not send Designer writes,
  create-version, server-preview or `.pdesign` export requests to a pre-v17 backend. An older backend
  rejects a document version above its supported maximum as `Invalid DesignerDoc`; a new frontend paired
  with an old backend has the same boundary. Drain old replicas before using the new editing features,
  or route all Designer writes and previews to upgraded replicas.
- **Rollback is forward-only for edited designs.** An older image cannot validate or render documents
  stamped above its supported version. In particular, pre-v17 builds refuse v17 product-scene documents.
  Export required assets before rollback and return to a v17-capable image to edit those designs again;
  there is no document down-migration.
- **Organization archives are not backward-importable.** An archive containing `Design`, `DesignVersion`
  or `DesignTemplate` documents newer than the destination supports is rejected with an explicit upgrade
  error instead of creating unreadable rows. Finish upgrading the destination before importing; use an
  archive whose documents the older destination supports. Standalone `.pdesign` imports retain the same
  newer-document guard. Organization import regenerates design-share tokens.
- **Brand Studio Knowledge keeps legacy rows unassigned.** Existing Knowledge rows retain
  `brandProfileId = NULL`; they are not assigned to an arbitrary brand. **Unassigned Knowledge** holds
  content not assigned to a Brand Kit, including these legacy rows and org-wide auto-indexed content.
  It remains available to intentionally org-wide AI searches and can be reviewed or deleted in Brand
  Studio. Re-add content to a Brand Kit for brand-scoped retrieval.
- **Knowledge enablement is two-level.** Effective access requires the platform RAG flag and the org
  not being disabled (`globalEnabled && Organization.ragEnabled !== false`). Existing NULL org values
  inherit the platform setting. Platform vector-store read/write/test routes are super-admin only;
  org admins need `ai-config:update` to change the org switch. This repo ships no admin UI, so a
  self-hosted operator grants the flag directly in Postgres, then signs in again:
  ```sql
  UPDATE "User" SET "isSuperAdmin" = true WHERE email = 'operator@example.com';
  ```
  Run it with `docker exec postmill-postgres psql -U postmill-user postmill-db-local -c '<sql>'`.
- **Brand permissions affect custom roles.** Fonts, the legacy `/ai/brand-profile` read, and `/rag`
  routes now require `brands:read`; mutations require the corresponding brand write permission. The
  editor system role receives these grants on boot. Review custom roles that previously relied on
  media-only or ungated access. Brand-kit quotas limit creation only; existing brands and fonts still
  work on Starter and at the plan cap.
- **Brand backfills are intentionally narrower.** A Brand Kit backfill indexes only posts with that
  kit's `Post.brandId` and skips media, which has no brand ownership field. External vector stores
  persist native brand metadata for newly indexed content; legacy unassigned vectors remain org-wide.
- **HeyGen uses API v3.** Existing organization credentials and jobs remain in place. New voiceovers are
  synchronous MP3 requests; legacy asynchronous `tts:` jobs cannot be polled through v3 and must be
  resubmitted. Direct Storyboard API callers must use the v3 field mapping documented in the changelog.
- **No new required environment variables or Inngest functions.** The four migrations and the new
  Designer routes are covered by the normal redeploy/migration process; no additional job re-sync entry
  is needed beyond the deployment's normal Inngest synchronization.
- **Rebuild the render image when using Podman renders.** The shared frame renderer now covers v14–v17
  motion paths, emphasis loops, product-scene metadata, mask transforms and export fixes. Rebuild
  `localhost/postmill-render:latest` from `docker/Containerfile.render` during the upgrade; a stale image
  keeps the old behavior. See [Video rendering](./video-rendering.md).

## v1.5.0

- **Migrations.** v1.5.0 adds two additive migrations. Neither needs `ALLOW_DESTRUCTIVE_SCHEMA`. At v1.5.0 the container did not apply them on boot; if you are still on that image, run `prisma migrate deploy` as in [Verify migrations](#_5-verify-migrations).
  - `20261102160000_add_user_preferred_language_and_email_campaigns` adds a nullable `UserProfile.preferredLanguage` and a nullable `EmailLog.campaignId`, with a unique index on `(campaignId, toAddress)` and an index on `(campaignId, status)`. Existing email-log rows keep `campaignId = NULL`, so the unique index cannot conflict with them.
  - `20261108001500_add_org_portability_jobs` adds the `OrgPortabilityJob` table for organization export and setup import.
- **No new required env vars.** The new variables are all optional. See [Configuration](./configuration.md):
  - `STORAGE_PROVIDER` (`local` default, or `s3`) plus `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_BUCKET`, `S3_REGION`, `S3_ENDPOINT` and `S3_PUBLIC_URL` select an operator-managed S3-compatible platform base. With `STORAGE_PROVIDER=s3`, an incomplete or invalid `S3_*` set is a fatal boot error in production.
  - `STORAGE_MIGRATION_DIRECTORY` sets where the `storage:local-to-s3` manifest is kept.
  - `ORG_PORTABILITY_SPOOL_DIR`, `ORG_PORTABILITY_MAX_ARCHIVE_BYTES` and `ORG_PORTABILITY_MAX_ASSET_BYTES` configure the private archive spool and size limits.
  - `EPURE_DSN` (backend, read at runtime) and `NEXT_PUBLIC_EPURE_DSN` (frontend, baked in at build time) mirror error events to Epure. Both also need `NEXT_PUBLIC_SENTRY_DSN`. The published image is built without `NEXT_PUBLIC_EPURE_DSN`, so the frontend mirror needs a self-built image.
  - The `INNGEST_*` descriptions now cover a production self-hosted Inngest engine as well as Inngest Cloud. The variable names are unchanged. See [Inngest & Cron](./inngest-and-cron.md#for-production-self-hosted).
- **Moving platform storage to S3 is optional and operator-initiated.** Nothing moves on upgrade, and `STORAGE_PROVIDER` defaults to `local`. To move, follow [Platform local-to-S3 migration](./storage.md#platform-local-to-s3-migration) using the new `storage:local-to-s3 inventory|copy|verify|copy-back` command. The command never deletes from either side. In S3 mode, a legacy `/uploads/...` request that reaches the frontend gets a 307 redirect to the same key under `S3_PUBLIC_URL`. In the published all-in-one image, nginx serves files still on the uploads volume and passes missing ones to the frontend for that redirect.
- **Re-sync the Inngest app.** Three new functions must register: `org-portability-export` (event `org/portability.export`), `org-portability-import` (event `org/portability.import`) and the hourly cron `org-portability-expiry` (`17 * * * *`). If Inngest does not sync the app automatically, re-sync it after the redeploy. Until then, exports and imports stay pending and expired archives are not purged. See [Inngest & Cron](./inngest-and-cron.md).
- **Organization export and setup import.** Owners can now export an organization as a passphrase-encrypted archive and import one into a new workspace. Archives are spooled under `ORG_PORTABILITY_SPOOL_DIR`; a completed export expires 24 hours after it finishes, and a running job only after 24 hours with no progress. By default that is the container's temp directory, which is lost when the container is recreated. See [Docker → Organization archive spool](./docker.md#organization-archive-spool). Setup import requires `USE_INNGEST=true`. The import upload routes accept JSON bodies up to 50 MB, so a reverse proxy with a smaller body limit returns 413.
- **Graceful shutdown drains HTTP first.** On `SIGTERM` the backend now closes idle and websocket connections and waits up to 5 seconds for in-flight requests before it closes Redis and Prisma. Docker's default stop timeout is 10 seconds, so give the container more headroom, for example `stop_grace_period: 30s` (Compose) or `terminationGracePeriodSeconds: 30` (Kubernetes). See [Scaling → Graceful shutdown](./scaling.md#graceful-shutdown).
- **Comment sync no longer deletes stored comments on a failed fetch.** Only a successful, empty provider response can reconcile deletions. Fetch, authentication, parsing, malformed-response and HTTP-200 error-payload failures leave stored comments untouched. Channels already flagged `refreshNeeded` are skipped. The comments sweep is now throttled by a function rate limit rather than a trailing sleep.
- **Invited registration is atomic.** A valid invite creates the user, profile and invited-organization membership in one transaction, with no personal organization. A present but invalid or expired invite is rejected instead of silently falling back to an uninvited signup. A signed-in user with no active workspace now gets `403 NO_WORKSPACE` from organization-scoped routes.
- **Rebuild the render image when using Podman renders.** `docker/Containerfile.render` is unchanged, but the frame renderer and encoder it compiles in changed (for example, odd export dimensions are normalized). A stale `localhost/postmill-render:latest` keeps the old behaviour. See [Video rendering](./video-rendering.md).
- **New operator commands.** `storage:local-to-s3 <inventory|copy|verify|copy-back>` (above) and `announcement:open-beta-end <preview|test|status|send>` (see [Requirements → CLI commands](./requirements.md#cli-commands)). The published image does not include the commands app, so run them from a source checkout against the production environment.

## v1.4.0

- **Migrations.** v1.4.0 adds two migrations, both non-destructive: `20261021000000_design_version_creator_setnull` relaxes `DesignVersion.createdById` to nullable and re-creates its foreign key with `ON DELETE SET NULL`, so design versions a deleted member saved on teammates' designs survive with `createdById = NULL` (it drops and re-adds a constraint but deletes no rows); `20261028000000_webhooks_events` adds a `Webhooks.events` column with an empty-array default (existing webhooks keep receiving all events). Neither needs `ALLOW_DESTRUCTIVE_SCHEMA`.
- **Webhooks.** Webhook create/update now takes a required `events` subscription list (`post.published`, `post.failed`, `comment.new`, `comment.reply`, `analytics.snapshot_complete`, `analytics.anomaly_detected`), and deliveries are filtered by it — rows from before this release store an empty list and receive everything, so nothing changes until you edit one. The UI's per-webhook **Secret (HMAC key)** field is removed; it was never stored or used (signing uses the deployment-wide `WEBHOOK_SIGNING_SECRET`). `post.failed` is now dispatched from the real publish-failure path.
- **Team API permissions narrowed.** The team mutations (`POST /settings/team`, `POST /settings/team/create-user`, `DELETE /settings/team/:id`, `PUT /settings/team/:id/role`) now require `members:manage` instead of `settings:update`, matching what the UI already gates on. Custom roles holding `settings:update` but not `members:manage` lose team-mutation API access.
- **No new required env vars.** Two optional Sentry tunables are new:
  - `SENTRY_TRACES_SAMPLE_RATE` (backend) — production default `0.2` (was 1.0).
  - `NEXT_PUBLIC_SENTRY_TRACES_SAMPLE_RATE` (frontend) — production default `0.25` (was 1.0). Like `NEXT_PUBLIC_SENTRY_DSN`, it is baked in at build time, so a change needs a frontend rebuild.
  - Both accept `0`–`1`; anything else falls back to the default, and development always samples at 1.0.
- **fal Kling defaults are rewritten on first boot.** The ledger-gated backfill `fal Kling default models` runs once and rewrites organization media defaults for the `fal` provider that still point at `fal-ai/kling-video/v1.6/standard/*`, `fal-ai/kling-video/v1.6/pro/*` or `fal-ai/kling-video/v2/master/*` (text-to-video and image-to-video) to `fal-ai/kling-video/v2.5-turbo/pro/<operation>`. In-flight jobs are not touched. No manual step.
- **Media routes.** `/media/kling` now redirects to the new fal.ai studio at `/media/fal`; the provider card that was labelled **Kling** is now **fal.ai** (same `fal` identifier and key, nothing to re-enter). The new direct **Kling AI** provider at `/media/kling-ai` needs its own klingai.com API key under **Settings → Content → AI Media → Kling AI**. `/media/pika` is unchanged and still uses the fal.ai key. Update any bookmarks or proxy path allowlists that named `/media/kling`.
- **Rebuild the render image when using Podman renders.** `docker/Containerfile.render` itself is unchanged, but it compiles the whole backend into the image and the frame renderer changed: it now honours the clip `mediaType` hint, so extensionless AI-generated videos render as video in exports instead of a static first frame. A stale `localhost/postmill-render:latest` keeps the old behaviour.
- **Reverse-proxy body size.** `.pdesign` imports (`POST /media/designs/import`, `POST /federation/install-template`) accept up to 1 GB and are disk-spooled. A proxy with a smaller body limit returns 413. The bundled nginx configs allow 2 GB.
- **Video seeking uses range requests.** Designer render assets (`GET /media/designs/render-asset/:jobId/:file`) answer HTTP `Range` requests with 206. A proxy that strips `Range` or `Accept-Ranges` headers breaks seeking in the Designer.
- **Repair missing design and `.pdesign` thumbnails after upgrading.** Video posters now self-heal through the File row's local or cloud storage adapter. The `backfill:design-thumbnails [org] [mode]` command repairs missing design, organization-template and existing design-export thumbnails through the same renderer; it does not rerun exports or create duplicate `.pdesign` files. Count first, then scope the apply run to one organization before processing the remaining backlog in batches of 100. `POST /media/designs/maintenance/regen-previews` remains available for targeted organization repairs.
  ```bash
  pnpm --filter postmill-command start backfill:design-thumbnails dry-run
  pnpm --filter postmill-command start backfill:design-thumbnails <org-id> dry-run
  pnpm --filter postmill-command start backfill:design-thumbnails <org-id>
  ```
- **Sentry volume changes.** Uncaught controller 500s are now reported to Sentry (they were not before), so expect issues that were previously invisible. Provider upstream errors return the 502 `ProviderUpstreamError` envelope again, and account-explained kinds (quota, billing, bad key) no longer create Sentry issues.
- **Postmill ID federation.** A first write-capable scope, `templates:install`, and `POST /federation/install-template` exist for trusted template stores. The scope is never granted unless a client asks for it and the user consents; existing clients are unaffected.
- **Setup completion is role-checked.** `POST /settings/setup/complete` requires `settings:update`; owners and admins are unaffected.

## v1.3.0

- **Migrations.** v1.3.0 adds three migrations. None are destructive and none need `ALLOW_DESTRUCTIVE_SCHEMA`.
  - `20261015201234_design_template_folders` adds the `DesignTemplateFolder` table and a nullable `DesignTemplate.folderId`.
  - `20261017225024_design_versions` adds the `DesignVersion` table.
  - `20261020200424_drop_null_model_media_defaults` is a data-only, idempotent delete. It removes media model defaults that were stored without a model; those organizations fall back to an automatic pick.
- **No new required env vars.** Optional tunables are listed in [Configuration](./configuration.md) and [Video rendering](./video-rendering.md): `VIDEO_RENDER_CAPTURE_PAGES`, `VIDEO_RENDER_FRAME_TIMEOUT_MS`, `BLANK_DESIGN_RETENTION_DAYS`, `DESIGN_VERSIONS_KEEP_AUTO`, `DESIGN_VERSIONS_KEEP_NAMED` and `AI_DESIGNER_SCENE_VIDEO_TIMEOUT_MS`.
- **Rebuild the render image when using Podman renders.** The frame-capture code changed, so a stale `localhost/postmill-render:latest` keeps the old behaviour. Video renders can now run up to 180 s. Long renders capture with several Chromium pages, which uses more RAM; set `VIDEO_RENDER_CAPTURE_PAGES=1` for sequential capture. Containers no longer use swap, so size `VIDEO_RENDER_MEMORY` accordingly. The backend downloads remote clips before a render, so it needs temp-dir space and outbound HTTPS. See [Video rendering](./video-rendering.md).
- **Reverse-proxy body size.** Design saves can send JSON bodies up to 50 MB. A proxy with a smaller body limit returns 413 on large designs. The bundled nginx allows 2 GB.
- **Storage.**
  - New cloud storage configurations mount automatically once their connection test passes.
  - Moving a file to a folder on another provider copies its bytes.
  - Cloudflare R2 and MediaLocker configurations need a **Public URL** to pass the connection test. Existing configurations without one keep serving their files but report a health error, so add the Public URL in **Settings → File Storage**.
- **Member role.** The boot-time seeder grants the member role `media:update` and `media:delete`; no manual step is needed.
- **Sora removed.** The Sora studio (`/media/sora`) is gone because OpenAI retired the API.
- **Role checks tightened.** Routes that were only billing-gated now also check the member's role, so each role gets exactly what it is defined to allow:
  - **Viewers** (read-only) can no longer use the Postmill agent, AI media generation, custom font upload/delete, or create autoposts or webhooks.
  - **Members** can no longer create autoposts or webhooks, matching the update and delete routes they never had.
  - Owners, admins and editors are unaffected.
- **MCP `allowedScopes` is now a ceiling.** It limits the scopes a token can use instead of being required of every token, so read-only tokens keep working when write scopes are allowed.
- **Bulk CSV import validates every row.** Rows for channels that need settings a CSV can't carry, such as a Pinterest board or a YouTube title, now fail at import instead of at publish. `media_url` is imported into the media library and attached.
- **`tools/db/postmill-migrate.sh`** now runs `prisma migrate deploy` with the Prisma CLI bundled in the image, against the `postmill` container. It no longer runs `db push --accept-data-loss`.

## v1.2.0

v1.2.0 has no schema migrations and no new required env vars. Pull the new tag and redeploy.

- **AI Designer needs a text-to-image default.** A run is blocked unless a `media/text-to-image`
  model default is set under **Settings → AI → Model Defaults**. For reference images to guide
  generation, also set a `media/image-to-image` default.
- **R2 storage requires an endpoint.** Saving an R2 storage configuration without one now returns
  HTTP 400 instead of storing a broken configuration.

## v1.1.0

v1.1.0 adds four non-destructive migrations: `20260921130000_add_org_ai_budget_columns`,
`20260921160000_payments_provider_domain`, `20260921190000_payments_manual_provider_backfill` and
`20260923094158_postmill_id_federation`. None of them need `ALLOW_DESTRUCTIVE_SCHEMA`. The payment
provider of existing organizations and subscriptions is backfilled automatically. Payment
providers other than Stripe (`PAYPAL_*`, `APPLE_IAP_*`, `GOOGLE_PLAY_*`, `PAYMENTS_PROVIDER`) and
Postmill ID (`FEDERATION_TRUSTED_REDIRECT_URIS`) are opt-in. See the CHANGELOG for details.

## v1.0.0

v1.0.0 ships with zero legacy support. Note these points when upgrading into it:

- **Destructive migration** — `20260830180000_no_legacy_v1` drops the `AIProviderConfig` and
  `ProviderConfiguration` tables, the `AISystemSettings` columns
  `activeProvider`/`activeModel`/`scopeModels`/`rateLimitSettings`, and the `UserProfile`
  columns `sendSuccessEmails`/`sendFailureEmails`/`sendStreakEmails`. It also removes
  `mastra_ai_spans`/`mastra_evals` from the Prisma schema (Mastra still owns those tables at
  runtime). `migrate deploy` applies it unconditionally; `ALLOW_DESTRUCTIVE_SCHEMA=true` is only
  needed to pass the destructive-schema guard (`pnpm run prisma-schema-check` / CI) when you diff
  it yourself. **Take the pre-upgrade `pg_dump` first** — rollback means restoring that backup.
- **Automatic backfills** — no manual data steps are needed. A ledger-gated boot step
  (`backfill:legacy secret re-encryption`) re-encrypts any secrets stored under an older
  encryption format to AES-256-GCM `v2:` — now the only accepted ciphertext — before strict
  reads matter, and the migration backfills `Integration.providerConfigId`. Let the first
  boot of the new image complete before putting the instance under load.
- **Deprecated env-var warnings removed** — the boot configuration checker no longer warns
  about deprecated environment variables (the warning lists were deleted). Fatal guards for
  missing required secrets still apply.

## Manual schema sync

From a source checkout, the helper script runs `prisma migrate deploy` inside the running container
for you, using the Prisma CLI already installed in the image (no download):

```bash
# Container name defaults to `postmill` (docker-compose.yaml); override with POSTMILL_CONTAINER
./tools/db/postmill-migrate.sh
```

The helper and `docker exec` only work on a running container. If the container is crash-looping on
a failed migration, use the one-off `docker compose run` form in
[Verify migrations](#_5-verify-migrations) instead.

> **Back up before applying a release that ships a destructive migration.** See
> [Backup & Retention](./backup-and-retention.md) and
> [Database schema safety](../developer-docs/database.md).

### Schema change rules

Releases follow additive-schema-only rules so `migrate deploy` against a live database usually
works without data loss:

- New tables are always safe
- New columns are nullable or defaulted — safe
- Renames/drops are destructive and uncommon — noted prominently in the CHANGELOG when they occur

### Renames and drops — expand-contract

A destructive migration drops or renames a column/table and loses data. Never rename or drop a
column or table in the same release that stops using it. Instead, spread the change across releases:

1. **Expand** — add the new nullable column alongside the old one and deploy.
2. **Backfill** — copy data from the old column to the new one (add a one-time step to
   `BackfillService`, `libraries/nestjs-libraries/src/database/seeds/backfill.service.ts`).
3. **Switch** — point all reads and writes at the new column and deploy.
4. **Contract** — only once nothing references the old column (prove it with a grep) drop it in a
   later release, after taking the pre-migration `pg_dump`.

### Rollback

Migrations are forward-only. To roll back a destructive change, restore the pre-upgrade `pg_dump`:

```bash
# Stop the app first so nothing writes during the restore
cat pre_upgrade_YYYYMMDD.sql | docker exec -i postmill-postgres \
  psql -U postmill-user -d postmill-db-local
```

Then redeploy the previous image tag.

### Drift check

After deploying, confirm the live database matches the committed schema. `prisma migrate diff`
exits `2` when there is a difference, `0` when there is none:

```bash
pnpm exec prisma migrate diff \
  --from-schema-datamodel libraries/nestjs-libraries/src/database/prisma/schema.prisma \
  --to-url "$DATABASE_URL" \
  --exit-code
```

The `mastra_*` tables are created at runtime by the Mastra chat agent, outside the Prisma schema,
so they always appear as out-of-schema drift — that is **expected noise**, not a real diff.

## Building from source

If you prefer to build the container image locally:

```bash
# Build the image
./docker/docker-build.sh

# Or with the dev compose stack for local development
docker compose -f docker/docker-compose.dev.yaml up -d

# Build all apps from source
pnpm run build
```

Run `pnpm install` and every build as the same user that runs the services. Don't use `sudo`, and
don't build from a container running as root with the checkout mounted into it: either one leaves
root-owned build output behind, and the next build as the service user then fails with `EACCES`
(for example on `apps/frontend/.next`).

To recover, give the build output back to the service user from the repository root, then hand back
any other root-owned files. The scan below skips `node_modules` to stay fast; if `pnpm install` still
fails with `EACCES`, `chown` it too or reinstall it as the service user:

```bash
sudo chown -R <service-user>: apps/frontend/.next
sudo find . -path ./node_modules -prune -o -user root -print
sudo chown -R <service-user>: node_modules   # only when node_modules is root-owned
```

On a live server, don't delete `apps/frontend/.next` to fix this: the running frontend serves from
it until the next build replaces it.

## Rollback

If an upgrade causes issues:

1. Set the image tag back to the previous version.
2. Redeploy.
3. Restore the database from the pre-upgrade backup if the upgrade applied destructive schema
   changes.

## Related

- [Backup & Retention](./backup-and-retention.md) — backup before upgrade
- [Developer Docs: Database](../developer-docs/database.md) — schema management and safety

> Verified against v2.0.0
