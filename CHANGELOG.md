# Changelog

All notable changes to Postmill are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Organization settings:** Settings → Organization shows and edits the organization's name, phone, address and primary contact (`GET`/`PUT /settings/organization`; `organization:read` to view, `organization:update` to save). The new optional fields are included in organization exports and restored on import; importing an older archive leaves them unchanged.
- **Home guided tour:** the first visit to Home walks through quick actions, Needs attention, the next 7 days, the week's numbers and Customize. Replay it from Help.

### Fixed

- **First-visit guided tours:** the Posts calendar and Create Post tours now start on the first visit to their page instead of only after a later navigation back to it.
- **Home layout:** the dashboard fills the full width of large screens.
- **Dark-mode navigation:** sidebar icons and labels stay readable on hover.
- **Avatars without a photo:** members whose email has no Gravatar get a coloured circle with their initials instead of a broken image (user menu, member profile, team list, campaign notes). The team list no longer sends member names to ui-avatars.com.
- **Composer footer:** when editing a post, Delete Post no longer overlaps the Repeat control; if the footer does not fit on one row, the publish controls move to a second row.
- **Render queue previews:** finished jobs preview as what they produced; design-export ZIPs get a Download button and images show as images instead of broken 0:00 video players.
- **Top bar:** the theme toggle, create menu, notifications bell and avatar share one height and centre line; the empty streak slot and its stray divider no longer show when there is no streak; the theme toggle is a labelled button keyboard and screen-reader users can reach.
- **Posts page on laptops and phones:** the toolbar wraps instead of pushing the view switch, filter button, Sunday column and post cards off the right edge (1280px laptops and phones); the calendar tour's highlight follows its control once the page settles.
- **Page alignment:** Brand Studio fills the width like Home; Home, Campaigns, Analytics and Inbox line their content up with the page title; Settings and Media sidebar section labels line up with their items; same-row cards on Home are equal height.
- **Repeated page titles:** Inbox, Files, the Settings overview and Settings → Template Store no longer repeat the title already shown in the top bar.
- **Controls:** toolbar buttons on Posts and Analytics share one height; the Posts search placeholder is no longer cut off; analytics charts use the app font; the Files trash button uses the app's icon instead of an emoji; bordered tab pills have space between them; Campaigns' create button says New campaign; Brand Studio with no brands drops the extra "+ New brand" tile under the empty state.
- **Posts calendar:** Day view lists the channels' posting slots in time order on the day shown (west of UTC it showed "-6:00 AM" first and drew post cards over the time labels); times read "3:40 AM", not "03:40 AM"; the unread-replies badge no longer covers a post's ⋮ menu; a deleted or unreachable post opens with a Close button instead of a dead end.
- **Post editor:** the toolbar, "Add post in a thread" and the "Before you post" panel no longer draw on top of each other on shorter screens or longer threads; editing a post says "Edit post"; post text uses the app font.
- **Brand Studio cards:** cards grow with their content instead of squeezing the font name and the "complete the basics" link into the rows above when the grid is narrow.
- **Post text shown as HTML:** campaign "Top post", the Inbox post excerpts, Home's "Next 7 days" and the analytics post lists show plain text instead of "<p>…</p>".
- **Inbox:** each reply shows its channel's platform logo instead of cramped initials.
- **Team:** member names show as written ("Maya Lindqvist", not "Maya lindqvist"); members without a name read from their email ("Jordan Ellis"); the Status column has no stray colon.
- **Campaign page:** the Share report / New post actions sit beside the campaign title on wide screens.
- **Notifications and Profile:** both pages get a title in the top bar and the page gutter; Profile no longer calls itself "Settings". The channel-refresh notice names the channel ("Northwind Coffee needs to be reconnected") and links to Settings → Channels instead of printing the provider id and a raw URL.
- **Post details:** the Details panel no longer shows internal post and group ids (support copies the post id from the ⋮ menu); multi-channel posts keep the channel switcher under "Channels".
- **Profile:** one "Name" field, as at sign-up, instead of "Full Name" plus "Last Name" (existing split names are joined); "Profile picture" now has a Choose image button instead of pointing to a section that didn't exist, and a chosen picture shows in the account menu ahead of the Gravatar. Saving a picture was rejected by validation before (`UserDetailDto.picture` lacked `@Type`).
- **Campaign dates:** campaign post times follow the 12/24-hour setting under Profile → Date metrics, like the calendar, instead of always showing 24-hour.
- **Smaller:** the theme toggle, create menu and Settings logout tidy-ups below; the header Create button is hidden on phones (the bottom bar has Create); Needs attention rows drop a count badge that repeated their title; Brand Studio's empty state no longer says "No brands yet" twice; the 404 page uses the app font; analytics chart labels and campaign bands use the app font; English labels use sentence case ("Log out", "Sign in", "Create account", "Create brand", "Edit post"…).

### Removed

- **Settings menu:** the Campaigns shortcut is gone from Settings (there are no campaign settings; Campaigns stays in the main navigation), and Organization export moved from its own Settings entry to the **Export organization** button on Settings → Organization (Owner only).
- **Settings menu logout:** the red "Logout from Postmill" link at the bottom of the Settings menu is gone; log out from the account menu.
- **Self-service leave organization:** the "Leave organization" action is gone from the organization switcher, along with `POST /settings/team/leave`. A membership ends only when the organization removes the member (`DELETE /settings/team/:id`) or the user deletes their account. Members of a single organization no longer see the organization switcher.

## [2.0.0] - 2026-12-17

v2.0.0 includes the v1.7.0 work recorded below plus the additional changes in this section.

### Added

- **Public API and operator controls:**
  - Public API credentials now inherit the granting member's current RBAC permissions and the `Authorization` header accepts either a raw credential or an HTTP `Bearer` prefix. This release changes status codes on existing public routes: every `/public/v1` route outside `/public/v1/analytics/*` — including all of its GET/read routes (`GET /public/v1/posts`, `/integrations`, `/is-connected`, `/integration-settings/:id`, `/find-slot`, `/find-slot/:id`, `/notifications`, `/generate-video/:id`, `/posts/:id/missing` and `/social/:integration`) — now requires the plan's API entitlement, so a Starter org's existing API key or OAuth token receives `402` on those reads as well as writes (v1.6.0 gated only `POST /posts`, `GET /social/:integration` and `PUT /posts/:id/status`). API-key creation and rotation also require the entitlement; analytics reads keep entitlement-waived parity while its mutations are gated. On every permission-gated public route, a credential created by a viewer or a custom-role member that lacks the handler's permission now receives `403` (v1.6.0 allowed non-cookie credentials through org RBAC); role changes apply without reissuing credentials.
  - `POST /public/v1/generate-video` requires an `output` orientation (`vertical` or `horizontal`) and reports `outputOrientationApplied` in both the create and poll responses.
  - Super-admin operators can mint lifetime codes through `POST /admin/lifetime-codes`. Redemptions are recorded permanently in `RedeemedLifetimeCode`, so deleting the redeeming organization cannot free a code. `UsedCodes` keeps a detached legacy-visible receipt so v1.7.0 replicas cannot re-redeem the code during a rolling upgrade.
  - The production deploy verification tool `tools/release/verify-deploy.mjs` checks the render image, the backend Sentry release (`SENTRY_RELEASE`), and import-chunk validation on the deployed host; see `CONTRIBUTING.md` § Releasing. The read-only `tools/db/audit-legacy-agency-orgs.mjs` audit inspects lifetime AGENCY organizations created before provisioning was locked down.
- **Self-service leave organization:** any member can leave an organization through the organization switcher (`POST /settings/team/leave`), including roles without `members:manage` or `settings:read`. Leaving retires the membership's OAuth authorizations, federation grants, active organization API keys and queued digest rows for that organization. The last enabled Owner cannot leave or delete their own account, and removing a member or leaving an organization retires the same credentials.
- **Analytics accessibility:** chart data tables and chart drill-downs are keyboard accessible, channel filter icons and chart controls expose accessible names and focus, and every fired alert rule keeps its own notification on a shared anomaly.
- **Account activation:** the pending-account notice includes an activation link, and activation requires setting a new password when one is required.

### Changed

- **Ninety-five migrations since v1.6.0:** `20261204172758_template_store_pairing`, `20261204182512_template_store_submissions`, `20261205174352_add_brand_hashtag_sets`, `20261206125000_allow_undated_channelless_drafts`, `20261206210341_add_organization_post_pause`, `20261206224037_add_campaign_brand`, `20261207022357_add_subscription_reminder_schedule`, `20261207022459_add_subscription_cancellation_feedback`, `20261207120001_post_paused_at_concurrent_idx`, `20261207123621_add_file_usage`, `20261207145957_add_design_folders`, `20261207161542_add_calendar_share`, `20261207164530_add_brand_timezone`, `20261207210000_add_imported_posts`, `20261207210001_post_integration_release_concurrent_idx`, `20261208040848_add_subscription_expiry_checked_at`, `20261208120001_add_design_user_named`, `20261208120001_file_org_last_used_concurrent_idx`, `20261208120002_design_folderId_concurrent_idx`, `20261208120002_file_org_usage_count_concurrent_idx`, `20261208125420_add_subscription_stale_stripe_checked_at`, `20261208222653_inbox_phase1`, `20261208223000_inbox_handled_by_concurrent_idx`, `20261210121500_repeat_execution_claims`, `20261210123200_add_comment_digest_high_water`, `20261210124000_resume_dispatch_recovery`, `20261210150000_oauth_refresh_token_reuse`, `20261210195000_video_render_idempotency`, `20261210200000_rename_reserved_custom_role_keys`, `20261211120000_used_codes_unique_code`, `20261212000000_reconcile_system_roles`, `20261212020000_provider_config_single_active`, `20261212091500_instance_identity_singleton`, `20261212100000_template_store_reserved_artifact_bytes`, `20261212120000_analytics_org_cascade`, `20261212130000_brand_default_singleton`, `20261213150000_notification_target_user`, `20261214100000_audit_log_org_deletion_tombstone`, `20261215000000_media_job_credit_metering`, `20261215120000_file_storage_identity_keys`, `20261215120100_file_storage_identity_keys_gin_idx`, `20261215120200_file_path_idx`, `20261215120300_file_thumbnail_idx`, `20261216000000_file_storage_identity_keys_empty_idx`, `20261216000001_media_job_extra_artifact_batch`, `20261217000000_file_save_attempt_key`, `20261217120000_subscription_pending_approval_period`, `20261217121000_file_storage_identity_keys_current_idx`, `20261217130000_notification_deliveries`, `20261217140000_file_purge_claimed_at`, `20261217140100_add_digest_delivery_claim_lease`, `20261217140200_social_comment_platform_comment_id_idx`, `20261218090000_org_portability_export_claim_token`, `20261218100000_file_storage_identity_keys_v4_idx`, `20261218100100_drop_file_storage_identity_keys_legacy_idx`, `20261218100200_drop_file_storage_identity_keys_v3_idx`, `20261218140000_email_log_delivery_identity`, `20261218150000_email_log_delivery_identity_unique_idx`, `20261218170000_subscription_grant_intent`, `20261218180000_media_job_post_completion_state`, `20261218220000_add_payment_event_applied_at`, `20261218230000_add_payment_event_effect`, `20261218233000_add_payment_event_effect_completed_at`, `20261218234000_email_log_provider_message_idx_drop`, `20261218234500_drop_unused_file_storage_identity_keys_empty_idx`, `20261219100000_file_ready_notice_pending_idx`, `20261219120000_user_provider_identity_partial_unique`, `20261219130000_organization_deletion_intent`, `20261220000000_payment_refund_decision`, `20261220000001_add_template_store_cleanup_error_code`, `20261220000002_add_integration_comments_refresh_needed`, `20261220000003_add_publish_claim_marker`, `20261220000004_redeemed_lifetime_code`, `20261220000005_ai_rag_source_version`, `20261220000006_design_template_preview_revision`, `20261220000007_storage_cleanup_tasks`, `20261220000009_add_file_storage_provider`, `20261220000010_file_storage_provider_backfill`, `20261220000011_file_storage_provider_concurrent_idx`, `20261220000012_add_digest_delivery_retry`, `20261220000013_timeline_job_design_scope`, `20261220000014_add_payment_event_lease`, `20261220000015_add_post_additional_releases`, `20261220000016_notification_recipients`, `20261220000017_add_ai_budget_reservations`, `20261220000018_template_store_submission_destination`, `20261220000019_remove_whisper_text_defaults`, `20261220000020_backfill_upvote_ratio_percent`, `20261220000021_add_user_email_verified`, `20261220000022_manual_org_customer_ids`, `20261220000023_subscription_provider_subscription_ref`, `20261220000024_campaign_copy_idempotency`, `20261220000025_add_digest_delivery_claims`, `20261220000026_lifetime_code_legacy_receipt`, `20261220000027_file_save_attempt_key_unique_constraint`.
  - The migrations are schema-additive or scoped data repairs/backfills; some data repairs delete rows (notably `20261218140000_email_log_delivery_identity` deletes duplicate `EmailLog` rows), as documented in the upgrade guide. None drops a table or column, adds a required column without a default, or needs `ALLOW_DESTRUCTIVE_SCHEMA`. Migration `20261220000026_lifetime_code_legacy_receipt` itself deletes no rows. The container applies them automatically before serving traffic, and the old backend (or its mail sending) must be stopped before `migrate deploy` as described in the upgrade guide.
  - Data repairs include collapsing duplicate system roles onto the oldest role, deduplicating `UsedCodes` and making the code unique, normalizing blank provider identities to `NULL` and unlinking duplicate provider identities (keeping the oldest linked), deactivating duplicate active AI/media/short-link configs (keeping the most recently updated), keeping the oldest `InstanceIdentity`, normalizing duplicate brand defaults, clearing stored `whisper-1` text defaults, rescaling legacy `upvote_ratio` values from 0–1 to percentages, deleting orphan analytics rows, rewriting manual organization payment ids to `manual:<orgId>`, backfilling storage-provider provenance, appending a permanent `RedeemedLifetimeCode` ledger, and deduplicating `EmailLog` delivery identities before the concurrent unique index. Review the operator notes in `docs/operations-guide/upgrading.md` § v2.0.0 before upgrading.
  - Fifteen index-only migrations use `CREATE INDEX CONCURRENTLY` on `Post`, `File`, `Design` and `SocialComment` (twelve with `IF NOT EXISTS`, three without), plus four concurrent `DROP INDEX` migrations; schedule the upgrade in a maintenance window and follow the invalid-index recovery steps in the upgrade guide.
  - `20261207210001_post_integration_release_concurrent_idx` adds a unique index on `Post (integrationId, releaseId)` for real platform release ids; run the duplicate pre-check in `docs/operations-guide/upgrading.md` § v2.0.0 first.
  - `20261206125000_allow_undated_channelless_drafts` makes `Post.publishDate` and `Post.integrationId` nullable, and `20261207210000_add_imported_posts` adds the `IMPORT` creation method. Rolling back to v1.6.x requires the dated-draft and imported-post checks in the upgrade guide.
  - `20261220000016_notification_recipients` only adds nullable `NotificationRead.deletedAt` (`readAt` stays `NOT NULL` with its default); per-recipient delivery is staged in `NotificationDelivery` by `20261217130000_notification_deliveries` and materialized for legacy notifications by the repeatable `BackfillService` boot reconciliation. `20261214100000_audit_log_org_deletion_tombstone` makes `AuditLog.organizationId` nullable so organization-deletion tombstones are durable.
  - The post-release name `20261220000007_storage_cleanup_tasks` resolves a timestamp collision before release. The v1.7.0 design migrations (`20261208120001_add_design_user_named` and `20261208120002_design_folderId_concurrent_idx`) keep their original names so databases that already applied them do not replay the schema changes.
- **Permissions:**
  - Inbox and social-comment reads require `comments:read`. Media and short-link provider listings/configuration reads require `media-config:read` or `shortlink-config:read`; mutations still require `manage`.
  - Setup import is open to the destination organization's actual owners and admins; export stays owner-only. `GET /settings/team` requires `members:read`.
  - `owner`, `admin`, `editor`, `member` and `viewer` are reserved for seeded system roles; the migration renames colliding custom role keys to `custom-<key>` and owner/admin checks require the system role.
  - Pause controls require `posts:manage`; deleting published posts from platforms requires `posts:delete`. Media Defaults and Content Packs require `media-config:manage`; stock-import controls require `media:create`; campaign Files controls and Designer brand overrides enforce their resource permissions; agent and comms tools enforce per-tool RBAC.
  - Public API credentials enforce the granting member's current RBAC and OAuth scopes on every permission-gated route, so API-key/OAuth callers lacking the granting member's permission now receive `403` instead of bypassing role checks (v1.6.0 only role-gated cookie sessions); role changes apply without reissuing credentials.
- **Email readiness and SES webhooks:** email is treated as off unless an adapter is configured, `EMAIL_FROM_ADDRESS` and `EMAIL_FROM_NAME` are set, and `USE_INNGEST=true`; otherwise LOCAL users activate automatically and pending accounts activate on their next successful login. `EMAIL_WEBHOOK_SECRET` must hold the SNS `TopicArn` for SES, and SES webhooks fail closed when unset.
- **Recipient-scoped notifications:** new in-app notifications are visible only to their actual recipients (personal job notices go to the initiating member), and Broadcasts override both category and master channel toggles. Existing notifications keep their previous visibility through the repeatable `BackfillService` boot reconciliation that materializes `NotificationDelivery` rows for legacy notifications.
- **Storage, provenance and quotas:** Files record their owning storage provider (`File.storageProviderId`) and canonical identity keys so refused-save cleanup and cross-provider moves use bounded indexed lookups. Hosted-storage quota is enforced before generated artifacts, synchronous voiceovers and setup imports are written; a BYO waiver applies only to files written into that connected bucket. Storj requires a Public URL like R2 and MediaLocker, per-organization `LOCAL` mounts can no longer be mounted, and failed organization/account-erasure object deletions are retried by `retention-purge` through `StorageCleanupTask`.
- **AI budgets:** budget windows are UTC for enforcement and Usage. In-flight calls lease conservative USD headroom through `AIBudgetReservation` so concurrent calls on any instance cannot allocate the same remaining headroom; descriptor studios, Replicate Studio and HeyGen Studio are budget-gated and charged, and failed or timed-out async media jobs reverse spend.
- **Sessions and sign-in:** logout revokes all of the user's sessions (during super-admin impersonation, only the administrator's current session is revoked, or all of the administrator's sessions if the current one cannot be identified); password reset revokes every session and password change keeps only the identified current session. Password-reset and activation tokens are purpose-scoped and single-use where required, cannot act as login sessions, and OAuth refresh tokens without an expiry are rejected. Provider login rejects deactivated accounts, and Farcaster login requires both `NEYNAR_CLIENT_ID` and `NEYNAR_SECRET_KEY`.
- **Reddit and Threads platform deletion scopes:** Reddit asks for the `edit` scope and Threads asks for `threads_delete`; channels connected before v2.0.0 must reconnect before platform deletion works. Posting is unaffected. Slack now requests `channels:history` and `groups:history`; existing Slack channels must reconnect before comment sync and inbox replies resume, and a missing scope marks the channel `commentsRefreshNeeded` while publishing continues.
- **Environment variables:** no new required variables. New or newly supported optional variables are `BILLING_CONTACT_EMAIL`, `TEMPLATE_STORE_URL`, `TEMPLATE_STORE_MAX_PART_BYTES`, `TEMPLATE_STORE_MAX_SUBMISSION_BYTES`, `TEMPLATE_STORE_UPLOAD_TIMEOUT_MS`, `TEMPLATE_STORE_QUEUED_TIMEOUT_MS`, `ALLOW_LOOPBACK_PUBLIC_URL`, `TEMPLATE_RESEED_BACKUP_DIRECTORY`, `FILE_USAGE_EVENT_RETENTION_DAYS`, `AI_PROVIDER_BUDGET_ENFORCE`, `AI_BUDGET_RESERVATION_USD`, `AI_BUDGET_RESERVATION_TTL_MS`, `SENTRY_RELEASE`, `MEDIA_MCP_ARTIFACTS_PATH` and `MEDIA_MCP_MAX_BODY_BYTES`. The default `UPLOAD_IMAGE_MAX_BYTES` rises from 10 MB to 50 MB.
- **Background jobs:** the daily cron `payments-renewal-reminders` and event functions `template-store-submission` and `post-import-published` must be registered after redeploy (re-sync the Inngest app). `/health` lists missing required functions. Standalone CLI commands no longer run backend boot seeds/backfills, and the template maintenance commands `templates:audit-formats` and `templates:reseed-formats` are available.
- **SDK 3.0.0 (independent package):** `@postmill-ai/postmill-sdk` rejects non-2xx API responses with `PostmillApiError` (except `deletePost`, which returns the raw `Response`) instead of resolving with the error body. The browser extension is versioned independently (2.0.1).
- **Public API additions:** `Authorization` accepts raw or `Bearer` credentials; `POST /public/v1/generate-video` requires `output` and reports `outputOrientationApplied`; API keys can be rotated and revoked with guarded errors; public v1 analytics declares both `api-key` and `bearer` security schemes in the generated OpenAPI document.
- **Documentation metadata:** all documentation page footers were restamped for v2.0.0, and the upgrade guide lists every migration and operator step since v1.6.0.

### Removed

- **Runway Gen-3 Alpha Turbo:** Runway retired `gen3a_turbo` for image-to-video on July 30, 2026, and requests using that model identifier fail. The Runway studio now offers Gen-4 Turbo only. A saved Gen-3 Alpha Turbo default is re-resolved automatically: it becomes Gen-4 Turbo when Runway remains the organization's auto-selected image-to-video provider, and otherwise the auto-selected provider's default applies.
- **Orphaned public post preview route:** the unused public post preview endpoint was removed.

### Fixed

- **Upgrades apply migrations before serving traffic.** `docker/entrypoint.sh` now runs the committed Prisma migrations (through `tools/db/migrate-deploy-safe.mjs`) before starting nginx, the backend or the frontend, so a new image cannot answer requests against the previous schema. If a migration fails, the container exits instead of serving. An unattended boot never auto-baselines an unknown database with no migration history (`--no-baseline`); it exits for operator review instead.
- **Runway studio duration:** Image → Video renders now send `duration` to Runway as the integer its 2024-11-06 schema requires. The Duration select's string (`'5'`/`'10'`) is normalized instead of overriding the numeric default through the input pass-through, and a fractional `durationSeconds` is rounded.
- **Uploads, media saves and storage:** in-flight upload batches and locks stay owned when another file or batch fails, refused save-media/Transloadit exports are discarded and settled instead of confirmed, quota 402 refusals are preserved across path probes, Transloadit results file in the upload folder (including duplicate names), partial saves and late/unmounted uploads produce durable targeted notices, missing media destinations and thread-finisher uploads are refused with notices, uploads survive unmount/folder changes, and generated artifacts/voiceovers are preflighted against storage headroom before billing.
- **Publishing, calendar and campaigns:** stale `PUBLISHING` rows are never blindly re-queued (preventing double publication), aged-out posts are flagged retryable `ERROR`, pause/resume repeats and reschedules are scoped correctly, recurring posts claim each occurrence once, filtered calendar deletion uses the full group scope, campaign copies are idempotent, campaign analytics dates parse in UTC, and campaign Files controls honor RBAC.
- **Inbox, comments and notifications:** the inbox uses top-level root-comment APIs where available, provider error envelopes are surfaced instead of being treated as empty data, nested replies sync across Misskey/LinkedIn/Threads/Instagram/Discourse/Reddit, soft-deleted or retention-pruned comments stay excluded, comment.new webhooks stop re-firing on every sync, comment webhooks fire once, and notifications are addressed to the initiating/actual recipient.
- **Analytics and short links:** UTC day boundaries are used for analytics cutoffs, detail windows, post-detail live fallback, short-link snapshots and retention; fractional retention windows are honored; percent metrics roll up correctly; Reddit `upvote_ratio` is normalized; keyset pagination and bounded sweeps stop skipping rows; channel attribution is backfilled.
- **Designer, Files and AI media:** inline TIFF assets convert to PNG at store time, thumbnails and generated posters are removed with retention/permanent deletion, stale renders and sweep races cannot resurrect or overwrite terminal jobs, Bulk Create rolls back partial batches and notifies the initiator, extra-artifact fan-out resumes after crashes, paid image download failures are recorded, and upload/export/render notices persist across dialog close.
- **Billing and subscriptions:** lifetime-code receipts survive organization deletion as a detached `UsedCodes` row so v1.7.0 replicas cannot re-redeem a tombstoned code during a rolling upgrade; add-on purchases are serialized with Stripe idempotency, base and add-on teardown is coordinated, pending-tier commits remain recoverable, cancellation is preserved across plan changes, upgrades cancel pending downgrades, Stripe price currency is matched when reusing prices, dunning grace is verified against live status, and owner seats count only enabled members.
- **Security and privacy hardening:** cross-site login/registration form posts and activation/OAuth code exchange are rejected, OAuth state is bound to the browser, authorization-code exchange is single-use under concurrency, deactivated members are rejected on login/refresh/collaboration and public credentials, API-key rotation rejects revoked keys and serializes concurrent rotations, provider identities are unique for real provider subjects without blocking blank LOCAL accounts, tenant S3 endpoints honor SSRF policy, signed source URLs are redacted from errors and job payloads, Sentry scrubs credentials/cookies/transaction data, user-controlled notification content is escaped, admin RAG secrets are encrypted, and organization removal/leave revokes credentials with a last-owner invariant.
- **Background jobs and recovery:** digest queue rows stay until delivery succeeds, claimed digest batches are staged out of the legacy queue so v1.7.0 workers cannot resend or delete them during a rolling upgrade, organization exports recover stale claims, media jobs recover landing and extra-artifact states, credit metering reconciles committed renders, comment/publish sweeps are bounded and idempotent, and template-store cleanup errors are repaired by a one-off boot backfill.
- **Localization and accessibility:** remaining Designer, uploader, campaign and settings labels are translated in every locale, RTL layouts use logical properties, focus returns and keyboard navigation work across menus, tabs, media viewer, charts and modals, and notification/campaign values render instead of raw placeholders.

### Security

- Public API API-key and OAuth credentials enforce the granting user's current RBAC and plan entitlement; disabled members' credentials are rejected.
- Provisioning routes (`POST /enterprise/create-user`, `/enterprise/url`, `/enterprise/delete-channel`, and `POST /public/modify-subscription`) require the dedicated `ENTERPRISE_PROVISIONING_SECRET` and a purpose-scoped token, and fail closed when unconfigured. Lifetime codes remain permanently redeemed.
- Session invalidation and token purpose scoping are enforced as described under Changed; self-service leave and member removal retire OAuth authorizations, federation grants and organization API keys.
- `NOT_SECURED` is strictly development-only and never bypasses the production fail-fast configuration exit; a short `JWT_SECRET` warns in production.
- The extension origin is added to CORS only from `EXTENSION_ID`; channel credentials no longer travel in OAuth callback URLs, and deactivated provider accounts are rejected at login and callback.

## [1.7.0] - 2026-12-09

### Added

- **Client calendar sharing (#656):** share a read-only, logged-out calendar with a client, scoped to one campaign, one brand, or the whole organization. Links expire (at most one year ahead), can be disabled, and get a new token when re-enabled; previews are sanitized and use opaque share-scoped references instead of database IDs. With approvals turned on, clients can approve or request changes (with a typed name and optional note) on in-scope pending campaign drafts. The review appears in post details; approval never schedules or promotes a post. Managing links requires `posts:update` on a plan that includes Campaigns.
- **Pause all scheduled posts (#586):** owners, admins, and editors (`posts:manage`) can pause all publishing for the organization from the calendar after a confirmation. While paused, nothing is published, including first comments, delayed comments, plugs, and repeats. The calendar shows a banner and mutes scheduled cards, and owners and admins are notified on pause and resume, which are also audited. Resuming restarts only future posts and the next future repeat. Posts whose time passed during the pause are held and listed for rescheduling.
- **Import published posts (#672):** connecting or reconnecting an X, Threads, Bluesky, or Mastodon-family channel imports up to 50 of the account's own posts from the last 30 days onto the calendar, marked **Imported**. Imported posts are never republished and don't trigger webhooks or notifications or count toward the monthly post limit. Their media previews use the platform's hosted files, and nothing is copied into storage. Their content, schedule, and color are read-only and they can't be deleted, but you can add them to campaigns, tag them, add internal notes, or duplicate them as a new post.
- **Delete published posts from platforms (#676):** **Delete from platforms too** removes a published post from the platform as well as from Postmill on 25 channels: X, Facebook, Threads, Reddit, YouTube, Pinterest, Google My Business, LinkedIn, LinkedIn Page, Mastodon, GoToSocial, Akkoma, Friendica, Misskey, Sharkey, Bluesky, Lemmy, VK, Discord, Slack, Telegram, Tumblr, WordPress, Pixelfed, and PeerTube. The confirmation shows each channel. If any platform deletion fails, the post stays in Postmill with per-channel results so you can retry. Removing a post from Postmill only is still available, and analytics and comments are kept as history. Requires `posts:delete`.
- **Inbox (#772):** replies are grouped under their post, newest activity first. Threads can be marked **Needs reply / Done**, which records who handled them and when. The inbox adds a multi-select brand filter and organization- or brand-scoped **saved replies**. **Draft with AI** uses the post's brand voice, labels the result as an editable AI draft, and is hidden for organizations with no active AI provider.
- **Composer:**
  - An **Aa Text style** picker with nine composable styles. Normal channels receive Unicode styling, and channels that support Markdown/HTML receive native formatting. URLs, emails, hashtags, and mentions are left intact.
  - A **Hashtags** popover with manual entry and governed AI suggestions. Trailing hashtags can move into per-channel first comments, and brands can keep saved hashtag sets. Hashtags, mentions, and URLs are highlighted in the editor and previews.
  - A **Post now / Schedule** switch, direct Save draft, an analytics-backed **Best time** picker that needs no AI provider, and a DST-aware named time zone beside the date.
  - An inline, collapsible **Before you post** checklist replaces the click-time preflight modal. Findings are grouped by platform and come with fix actions. Selected channels' settings forms are validated before their tab is opened, and inherited channel text stays read-only until you choose Customize.
  - Platform-first channel tiles with account-avatar badges, **+** and **Edit channels** entry points, and a confirmation before removing a channel from a post.
  - Numbered carousel thumbnails with drag reordering, and an accessible media viewer with alt text, replacement, a crop/Designer handoff, and undoable removal. Videos get play/pause, mute, and progress controls, and media opens in an in-app preview instead of a raw file tab.
  - Attaching a Designer export picks the matching Feed/Story format for each channel, with a design chip and per-channel **Change format** controls.
  - The composer Assistant knows about attached media (names, types, dimensions, alt text, source design) and no longer shows CopilotKit branding.
  - Media-picker uploads show per-file progress, Cancel, Retry, and friendly size/type errors.
  - Comment delays offer presets, custom minutes/hours up to 24 hours, and cumulative estimated posting times, and the composer explains which platforms can't schedule comments.
- **Calendar:**
  - Drafts get a dashed outline and a persistent Draft label. An untouched draft asks for a date instead of silently saving its creation time.
  - Drafts can be saved without a channel or date. Undated drafts sit in a tray and can be dragged onto the calendar.
  - The desktop header adds previous/next, Today, and Day/Week/Month controls plus channel, campaign, and status dropdowns. Day and Week views show a live "now" line in the user's time zone.
  - Published posts are labeled, faded, and no longer draggable, and they offer **View on {platform}** links and stored results. Failed posts offer Retry and Reconnect, and missed drafts get their own wording. For published posts, details lock time, channel, and media while still allowing campaign, tag, and internal-note edits.
  - Posts from the same group at the same time share one card with a channel count and the most urgent status. Dragging the card moves the whole group, and a legend explains the draft and campaign markers (#590).
  - A time-zone selector shows the calendar in a brand's saved time zone or another client zone, with "your time" shown beside each time, including across date boundaries and DST changes. Every view, the cards, post details, composer date editing, Best time, default slots, and drag-and-drop follow the selected zone; publishing still happens at the same instant. Saving a brand's zone requires `brands:update` (#659).
  - Post details for drafts show a schedule and approval panel instead of analytics and replies, with a platform-first header, date editing, on-demand Best time suggestions, one Schedule action, and campaign approve/reject controls for roles that can use them (#591).
- **Setup and onboarding:** setup now has four steps (Accounts, Brand, **Turn on AI**, Extras); saved progress carries over. The AI step recommends Google Gemini, with a key guide and cost notes, and keeps other providers one click away. A contextual **Setup guide** panel explains each step. Non-admin members see a notice while setup is unfinished. Organizations that have completed setup are redirected to the dashboard. First-visit guided tours cover Create Post, the Posts calendar, and the Designer start screen, and can be replayed from Help. Empty pages (Posts, Inbox, Campaigns, Files, the media render queue, Analytics, Brand Studio, and Home cards) explain how to start, offering actions that depend on your channels, providers, and permissions, and filtered-empty results offer Clear filters (#608, #810).
- **Billing:**
  - Owners get a transactional email three days before a trial converts and seven days before an annual renewal, for Stripe, PayPal, Apple, and Google. It is backed by provider webhooks and a daily `payments-renewal-reminders` job, and each charge is reminded once.
  - Cancellation is confirmed by email and offers optional quick-reason feedback.
  - Operators can show a billing contact link below the plan cards.
- **File Library and design organization:** All / Photos / Videos / Documents / Audio tabs and **Recently used** / **Most used** sorting, based on successful picker and Designer inserts. Designs can be filed in folders. Design titles are editable in the Designer and show a relative save status. New designs are named after their format and date, and video exports take the design's name.
- **Designer:**
  - **Vertical Type** now renders vertical text on the canvas, in exports, and in video.
  - Linked static edits get a persistent **This format only / All formats** scope. **Needs a check** now covers canvas overflow, missing linked elements, and safe-zone overlap (for example, text under the LinkedIn profile photo). **Add missing elements** restores absent elements in one Undo step.
  - Sharp multi-format template previews, and a compact Apply / Preview / More action bar on template cards.
  - **Back to designs** in the top bar, File menu, and command palette.
  - In windows 1025 px wide or narrower, an open design switches to an immersive full-window editor with overlay sheets.
  - The text Inspector is reorganized: larger alignment controls, a **More spacing** section, a unified Effects grid with Clear effects, and heading/body preset previews.
  - **Turn into sticker** after background removal adds an outline (thickness and color), an optional shadow, and a cutout, circle, or rounded shape, applied as editable layers in one Undo step without changing the original file. Stickers are saved to the Brand Kit for reuse in other designs, and you can caption or remove them in Brand Studio (#670).
- **Analytics:**
  - Overview shows current and previous ranges, comparison labels, metric definitions, a metric-driven trend chart, and labeled platform bars.
  - Insights sections are real, URL-backed tabs.
  - Alert rules are written as plain-language sentences, and alert notifications state the rule and the observed value.
  - Posts lists only published posts and includes earlier posts that have in-range snapshots, marked **Published earlier**. The list follows the selected time zone's day boundaries, and when Overview has activity but Posts has none, the empty state explains that Overview also counts posts made outside Postmill. The public Posts API accepts `tz` and flags earlier posts with `publishedEarlier`.
- **Campaigns:** the campaign dashboard is reorganized into six tabs (Overview, Posts, Files, Team notes, Activity, Settings). It adds goal-first KPI cards with exact values, a single New post action, and **Share report** in the header. **New campaign** is a two-column form with plain wording and an optional brand, which pre-fills the client; campaign pages show and filter by brand. Campaigns offer eleven explained goal types (views, reach, likes, comments, shares, saves, link clicks, new followers, engagement rate, video views, and posts published), measured from post analytics, short-link clicks, follower growth, and published posts (#599).
- **Home and navigation:** a customizable **Your channels** card shows connection states with Manage, Add channel, and Reconnect. In narrow windows, the bottom bar adds a central Create button and an Inbox tab with an unread count.
- **Brand Studio:** brands are shown as visual cards with logo, color, and font fallbacks, setup cues, and asset counts. Card logos can be edited in place, and a **New brand** dialog creates brands.
- **Template maintenance commands:** `templates:audit-formats <report> [org]` writes a sanitized format-consistency report. `templates:reseed-formats <name> <org> [dry-run]` rebuilds template variants from their primary format, writes a recoverable mode-`0600` backup of each document, and reports per-format changes.

### Changed

- **Twenty-three migrations:** `20261204172758_template_store_pairing`, `20261204182512_template_store_submissions`, `20261205174352_add_brand_hashtag_sets`, `20261206125000_allow_undated_channelless_drafts`, `20261206210341_add_organization_post_pause`, `20261206224037_add_campaign_brand`, `20261207022357_add_subscription_reminder_schedule`, `20261207022459_add_subscription_cancellation_feedback`, `20261207120001_post_paused_at_concurrent_idx`, `20261207123621_add_file_usage`, `20261207145957_add_design_folders`, `20261207161542_add_calendar_share`, `20261207164530_add_brand_timezone`, `20261207210000_add_imported_posts`, `20261207210001_post_integration_release_concurrent_idx`, `20261208040848_add_subscription_expiry_checked_at`, `20261208120001_file_org_last_used_concurrent_idx`, `20261208120002_file_org_usage_count_concurrent_idx`, `20261208120001_add_design_user_named`, `20261208120002_design_folderId_concurrent_idx`, `20261208125420_add_subscription_stale_stripe_checked_at`, `20261208222653_inbox_phase1`, and `20261208223000_inbox_handled_by_concurrent_idx`.
  - Most add nullable or defaulted columns, indexes, foreign keys, enums or enum values (`CreationMethod` gains `IMPORT`), and new tables, without dropping or rewriting existing data. Existing designs are marked as user-named.
  - The six `*_concurrent_idx` migrations are single-statement `CREATE INDEX CONCURRENTLY` migrations, so those indexes on `Post`, `File`, `Design`, and `SocialComment` build without blocking writes. Run them in a low-traffic window.
  - `20261207210001_post_integration_release_concurrent_idx` adds a unique index on `Post (integrationId, releaseId)` for real platform release ids. It fails if existing posts already share a channel and release id, so run the duplicate pre-check in the v2.0.0 section of `docs/operations-guide/upgrading.md` first.
  - `20261206125000_allow_undated_channelless_drafts` makes `Post.publishDate` and `Post.integrationId` nullable. v1.6.0 requires both columns, so before rolling back, give live undated or channel-less drafts a date and channel, and hard-delete soft-deleted ones as described in the v2.0.0 section of `docs/operations-guide/upgrading.md`. Deleting a post in the app only soft-deletes it, which doesn't help.
  - Run `prisma migrate deploy` during upgrade; the container does not migrate automatically.
- **DesignerDoc is now v18:** an optional-additive horizontal/vertical text orientation for static text and video text clips. Older backends reject documents stamped above their supported version, so upgrade the frontend and backend together.
- **Environment variables:**
  - New and optional: `BILLING_CONTACT_EMAIL` (unset by default, which hides the billing contact line), `TEMPLATE_STORE_QUEUED_TIMEOUT_MS` (default `1800000`, 30 minutes), `FILE_USAGE_EVENT_RETENTION_DAYS` (default `30`), `TEMPLATE_RESEED_BACKUP_DIRECTORY` (default `<system temp dir>/postmill-template-reseed`), the template store's `TEMPLATE_STORE_URL` (default `https://templates.postmill.ai`), `TEMPLATE_STORE_MAX_PART_BYTES` (default `209715200`), `TEMPLATE_STORE_MAX_SUBMISSION_BYTES` (default `629145600`) and `TEMPLATE_STORE_UPLOAD_TIMEOUT_MS` (default `1800000`), and `ALLOW_LOOPBACK_PUBLIC_URL` (default `false`, for loopback testing of an HTTP store URL only). CLI commands also set `POSTMILL_DISABLE_DATABASE_SEED_ON_INIT=1` internally; leave it unset on the backend.
  - The default `UPLOAD_IMAGE_MAX_BYTES` rises from 10 MB to 50 MB; explicit overrides and other caps are unchanged.
- **Rescheduling published posts (#495, #775, #777):** `PUT /posts/:id/date` with `action=schedule` now returns 400 for `PUBLISHED` and `PUBLISHING` posts, so a live post can no longer be reset to the queue and published again. The same guard covers the agent's reschedule tool. Dropping a published post on the calendar offers **Just update the post details** or **Duplicate as new post**.
- **Permissions:**
  - Inbox and social-comment reads now require `comments:read` (see Security).
  - Media and short-link provider listings and config reads need only `media-config:read` / `shortlink-config:read`; changes still need `manage`.
  - Organization import is open to the destination organization's owners and admins (#749). Export stays owner-only.
  - Campaigns, Watchlist, Brand Studio, Files, Inbox, Home, and the Posts calendar hide create, edit, upload, sync, and drag controls that the member's role can't use, and keep read-only content and navigation (#601).
- **API additions:** these are all optional or additive, and `openapi.yml` has been regenerated.
  - `GET /posts/:id/comments` returns internal comments.
  - `cursorId` is available for tie-safe inbox pagination (#602).
  - `commentContent` on `/ai/comment-reply` gives AI replies separate post and comment context (#603).
  - Time-zone parameters are available on find-slot and recommendations.
  - Optional media width/height metadata.
  - A template-format preview endpoint.
  - CRUD routes for brand hashtag sets, inbox saved replies, and calendar shares, plus a file-usage endpoint.
  - `GET`/`POST /posts/pause` and `POST /posts/resume` (#586), `PUT /posts/group/:group/date` (#590), and `GET /posts/group/:group/deletion-capabilities` with `DELETE /posts/:group/remote` (#676).
  - An optional `brandId` on campaigns (#599) and an optional IANA `timezone` on brands (#659).
  - `Retry-After` is exposed through CORS (#531).
- **Best time to post** uses the viewer's time zone consistently across Insights, Recommendations, Home, and the composer. It counts only published posts up to now and shows the sample size.
- **Background jobs and health:** the new daily `payments-renewal-reminders` cron runs at 03:45 UTC. A new event function, `post-import-published` (`post/import-published`), runs the import on channel connect (#672). `/health` now lists required Inngest functions that are missing. Sell Design refuses submissions when the `template-store-submission` handler is not registered, and a submission still queued after `TEMPLATE_STORE_QUEUED_TIMEOUT_MS` fails with an actionable error (#779). Standalone CLI commands no longer run the backend's boot-time RBAC, backfill, featured-provider, and template seeding (#547).
- **Navigation and appearance:**
  - **Replies** is renamed **Inbox**; the `/replies` route and existing links are unchanged.
  - The **+** menu is reordered: New post, New design, New campaign, then Bulk import posts and Connect a channel.
  - The Campaigns entry in Settings is marked as leaving Settings, and the Settings rail shows overflow cues with Logout pinned.
  - Headings use Plus Jakarta Sans instead of synthetic-bold Wendy One, and dark-mode titles and labels are more readable.
  - Mantine styles load in a CSS layer, so Tailwind utilities win.
  - The report-a-problem dialog drops Sentry branding, follows the app theme, and is hidden when no Sentry DSN is configured.
- **Knowledge:** unsupported advanced controls (chunk strategy, fusion weights, RRF K, BM25, auto-index) are removed. Disabled states share one contextual banner, and labels use plain language.
- **Designer:**
  - **Perspective Crop** is shown as not yet available instead of activating an unimplemented tool.
  - The menus are reorganized. File groups document and import/export commands, Snap to Guides moves to View, and Layer ▸ Arrange holds alignment, distribution, and order. The canvas right-click menu adds layer selection, the floating selection toolbar adds Crop, and shortcut labels show ⌘ or Ctrl to match your platform (#619).
  - The tool rail shows eight groups with action hints, desktop flyouts, and matching mobile choosers, and all existing shortcuts, Shift cycling, and last-used tools still work. Gradient lets you set colors and stops before drawing, highlights and previews the target, and applies with explicit Cancel/Apply as one Undo step (#645).
  - The Layers panel has a pinned toolbar with blend, opacity, and eight labeled layer commands, plus per-row delete, clearer direct and inherited lock states, readable layer names, and real image thumbnails (#633).
  - History and Versions entries have readable labels and **Current**/**Saved** badges, and the Versions panel has its own **Save version** button (#634).
  - Zoom, percentage, and Fit stay at the bottom of the visible canvas, and Fit uses the space beside the docked panel. A labeled **Properties** control reopens the panel, Fullscreen and Export are easier to find, and header menus wrap at narrower widths (#778).
- **Brand Studio:** preferred formats are grouped by platform with Image and Video tabs; Add Formats and Start a design use the same grouping, and custom or older format IDs are kept (#644). Voice and Tone channel overrides are picked from a searchable list of accounts and platforms, and overrides for disabled or removed channels are labeled and kept (#646).
- **Channel health:** Analytics channel health uses plain statuses, platform-first names, relative update times with exact times in a tooltip, and "Data for N of the last 7 days". **Reconnect** appears only for channels that need it; other channels that support analytics offer **Refresh now**, which requires `analytics:update` (#655).
- **Create Post on laptop screens:** at short desktop heights, the composer tightens its spacing, keeps the footer on one row, and moves Tags, Color, and Repeat into a **More** menu, giving the editor more room at 1366×768 and 1280×720 (#781).
- **Documentation re-verification:** all 117 documentation pages were re-checked against v1.7.0 and restamped.

### Fixed

- **Calendar and time zones:**
  - Month grids, zone-less wall times, week and range hour rows, custom ranges, and "past" row gating now follow the selected calendar time zone across DST transitions, including the repeated and skipped hours.
  - The backend parses zone-less post dates as UTC wall time (#718).
  - Midnight shows as 12 instead of 0.
  - Campaign colors persist and display on calendar cards.
  - A failed re-queue while rescheduling is now logged instead of being silently swallowed.
- **Posts and publishing:**
  - Hard line breaks survive normal-editor output.
  - Past drafts stay visible in the Library.
  - Repeating posts keep their creation timestamp and give each occurrence a distinct event id.
  - Internal post comments load again.
  - The post-detail comment composer's Summarize works again.
  - Poll options work on origins without `crypto.randomUUID`.
- **Composer and previews:**
  - Long captions and long channel names wrap.
  - Facebook and LinkedIn previews keep media aspect ratios.
  - The global preview uses the selected brand's identity.
  - Social previews show real scheduled/published times instead of invented times and engagement counts.
  - AI Content Tools insert, append, and replace post text with one Undo.
  - Selected options are readable.
  - Remove badges and the drag handle no longer show a white backing.
  - Follow-up deletion prompts are clearer.
  - Auto-plug setup works without AI.
  - Threads, X, Bluesky, and LinkedIn Page automation labels are corrected.
  - The single-channel character counter's details open by click, touch, or keyboard, not only on hover (#754).
- **Inbox and comments:**
  - Soft-deleted posts are excluded from comment sync, the inbox, and unread counts.
  - Cursor pagination no longer skips or repeats comments with tied timestamps.
  - AI comment classification resolves the correct model category again.
  - Home's Inbox widget shows the true unread total.
- **Analytics and usage:**
  - Overview totals are stable across caches and provider failures, which are now surfaced instead of shown as zero.
  - The metric drill-down renders top posts and movers.
  - Campaign follower goals use snapshot-based net growth.
  - Usage spend breakdowns match the month-to-date headline, labeled as UTC periods.
  - The Usage widget's loading state and billing-permission empty states are fixed.
  - Narrow-window dashboard and chart glitches are fixed.
  - Count axes use whole numbers.
- **Campaigns:** cross-group draft selections are deduplicated, and the create modal no longer opens twice.
- **Designer:**
  - Focal points work on existing images.
  - Linked format reflow keeps backdrops and icon proportions.
  - Text-effect bounding boxes are correct.
  - Static group deletion respects locks and leaves no dangling members.
  - Gradient edits are one Undo each, and canvas caches refresh when fills change.
  - Curved rich text exports with gradients.
  - Partial-selection font-weight changes and selections across line breaks or uncommitted typing style the right characters.
  - Export counts include every page.
  - Brand Kit logos and videos load beyond the first 20 files.
  - The selection toolbar and crop handles stay clear of the docked panel.
  - The panel tabs and the mobile overflow menu are usable.
  - The built-in Announcement Story CTA and LinkedIn Banner content stay out of safe zones.
  - Convert Text to Outlines, Detach from Symbol, and Edit Symbol Definition each create one Undo step, and their replacement layers keep the original's place in the layer order (#699, #812).
  - Tool shortcuts no longer switch to AI-only tools, such as Object Selection, when the organization has no active AI provider (#702).
  - The mobile Layers panel stays inside the viewport (#631).
- **Channels and providers:**
  - Runway Image → Video renders send the studio's 5/10-second duration as the integer its API requires instead of a JSON string.
  - Pinterest shows business/account names instead of generated IDs; existing channels repair on their next token refresh.
  - Dribbble team lookups settle on failure.
  - Social image dimension checks are cached.
  - Channel names are shown platform-first everywhere.
- **Billing:**
  - Google Play reports trial state and trial end dates, and treats unknown subscription states as incomplete instead of canceled.
  - The `payments-expire-canceled` sweep rotates past rows it cannot tear down (#698).
  - Its warning about Stripe subscriptions missing a teardown webhook now rotates its 10-row sample, so newer stale rows are reported instead of the same oldest rows every day. The reported total is unchanged (#736).
  - 402 response bodies are preserved after the payment prompt.
  - The lifetime Billing menu link works in every language.
- **Brands and Knowledge:**
  - Failed brand and channel loads show errors instead of empty lists.
  - The Knowledge learned-item count matches the table.
  - Stored RAG vector-store secrets can be cleared with an empty string (#713).
- **File Library:** sorting is stable across pages for rows with equal sort values.
- **Setup:** skipped steps stay marked as skipped, and the mobile setup footer no longer overlaps.
- **Accessibility and resilience:**
  - KebabMenu supports arrow, Home, and End keys, and focus is restored.
  - Escape closes modals from form fields.
  - Back controls no longer announce arrow characters.
  - The frontend tolerates blocked or unavailable web storage.
  - Lazy-chunk load failures delivered as window error events trigger the one-time reload.
- **Localization:**
  - Strings that were missing from every catalog are now translated in all 16 languages, including post detail, Layers, Versions, preflight, Brand Kit, Home dates, and empty states.
  - About 1,700 more strings that always showed in English now have catalog entries and translations in all 16 languages, among them Designer tool-rail and tool-option labels, the crop **Free** ratio, **Apply result**, and provider-settings messages (#701, #776, #785, #808, #815).
  - Campaign activity, webhook test, and pagination messages show their values instead of raw `{placeholder}` text (#776).
  - Russian, Arabic, and Polish plural forms are complete.
  - The channel picker's selected-channel counts, on the trigger and in the footer, use correct plural forms in every language (#795, #824).
  - User-supplied names no longer render as HTML entities.
  - English catalog spelling is consistently American.
- **Backend development:** a backend dev process that starts under init in a container is no longer killed as orphaned.

### Security

- Next.js is upgraded to 16.5.1 (#673). This closes seven advisories: cache handling (GHSA-mfr8-8qww-v76h, GHSA-vc7v-qv4w-wrv8, GHSA-rhh4-g77r-r9qj, GHSA-vvgp-ww4w-46vf), Edge-runtime HttpOnly cookie exposure (GHSA-f3mh-rxg3-f5g2), an SVG rejection bypass (GHSA-7qx7-33qx-rqx2), and cross-client response injection when self-hosting (GHSA-pc58-hwjq-p385).
- Inbox and social-comment queries enforce `comments:read` (#597). Previously, custom roles denied that permission could still read organization comment data.
- Login, registration, password reset, new-member password, and export-passphrase forms use native POST fallbacks, so a submit before hydration can no longer put credentials in the URL (#521).
- Bluesky and the Google SDKs (YouTube, Google My Business) now route all HTTP through the channel-aware safe transport, so per-channel VPN egress and connect-time SSRF protection apply to them too (#678, #679).

## [1.6.0] - 2026-12-02

### Added

- **Brand Studio:** the new `/brands` workspace unifies Brand Kits, voice and tone, visual assets, preferred formats, associated templates, and Knowledge. Editors manage brands while members/viewers remain read-only; legacy Settings → AI → Brands links redirect here. Designer and AI Designer use the selected kit's palette, fonts, logos, references, formats, templates, and voice, with a persistent General Mode for unrestricted editing. Organization Knowledge supports brand-scoped and explicitly unassigned content, with a platform-level enablement gate.
- **Designer formats and pages:**
  - Grouped channel presets, scaled safe zones, linked/format-only editing, independent copies, linked/independent duplication, format rename/resize, and non-destructive remove with Undo.
  - Freeze individual outputs against canvas, Inspector, timeline, resize, and incoming linked edits while retaining read/export/copy actions.
  - Carousel and Pages views provide insertion, reorder, duplicate, rename, delete, and per-page export; Add Formats offers a mode-aware Select All for eligible formats.
- **Designer workspace:** task-focused Inspector tabs, an Elements asset workspace, compact/resizable and collapsible video timeline, clip arrangement controls, video shape strokes, solid video-canvas background colors, mobile sheet improvements, and guided drag-to-replace image sources.
- **Designer motion:** editable custom motion paths with easing and optional rotation, independent entrance/emphasis/exit presets, seamless Repeat for newly applied Pulse/Shake/Swing, and Copy/Paste Animation across compatible clips without copying content or assets.
- **Designer galleries and batches:** compact S/M/L design/template grids, bounded search, category/folder filters, Newest/Name/Recently opened sorting, and per-user recent-open history. Bulk Create batches persist their source context and membership, appear as navigable groups, and offer reload-safe **Back to batch** navigation.
- **Design sharing:** team links offer edit or authenticated read-only preview. Expiring client links require no account, can be disabled or rotated, support optional comments and first-approval-wins approval, and expose only server-rendered previews rather than the editable document.
- **Edit as Video:** convert a static design into a separate video design without modifying the source. Every output/page becomes a timed sequential scene; supported layers stay editable and unsupported constructs are preserved as internal raster fallbacks with a conversion summary.
- **AI product scenes:** create three reviewed background variations from one product extraction in Minimalist, Luxury, Promotional, or Lifestyle style. Select up to four compatible linked static formats per run (12 backgrounds), review partial successes by format, and Apply all chosen scenes as one Undo step while keeping the product editable. Regeneration replaces the associated generated background.
- **Design downloads:** `.pdesign` image-design and image-template archives now include full-size 1× JPEGs for every output and carousel page under `previews/`.

### Changed

- **Four additive migrations:** `20261112020000_brand_studio_knowledge`, `20261119000000_designer_recent_opens`, `20261119024500_add_design_batches`, and `20261119162000_add_design_sharing`. They add nullable/defaulted columns, indexes, foreign keys, and new tables without dropping or rewriting existing data. Run `prisma migrate deploy` during upgrade; the container does not migrate automatically.
- **DesignerDoc is now v17:** v14 adds video text/caption outlines, v15 custom motion paths, v16 emphasis-loop metadata, and v17 product-scene identity. All are optional-additive JSON changes, but older backends reject documents stamped above their supported version. Upgrade frontend/backend together and observe the archive/import and rollback constraints in the upgrade guide.
- **HeyGen API v3 migration (#481, #482):** the free connection test now uses `GET /v3/users/me` instead of the retired v2 voice catalog. Avatar/voice catalogs, avatar and multi-scene video creation, talking-photo asset upload, translation, polling, and synchronous MP3 speech now use current v3 endpoints and request/response schemas. No credential migration is required. For direct Storyboard API callers, `speed` maps to `voice_settings.speed` with HeyGen's 0.5–1.5 range; retired `talkingPhotoId`, `avatarStyle`, and `scale` fields are no longer accepted. Talking Photo accepts PNG and JPEG portraits and rejects other formats before upload. Legacy asynchronous `tts:` jobs cannot be polled through v3 and must be resubmitted.
- **OpenAI GPT-6 compatibility (#435):** native `gpt-6` and `gpt-6.x` models route through the Responses API for AI SDK and LangChain reasoning/tool calls. GPT-6 defaults to stateless storage with inline continuation data; earlier models keep their existing routing. Custom endpoints retain SSRF-safe transport, and no model default or credential fallback changes.
- **Brand permissions:** editor system roles receive brand read/write grants on boot; members and viewers retain read-only access. Fonts, legacy brand-profile reads, and Knowledge routes enforce the corresponding brand permissions. Existing unassigned Knowledge rows remain org-wide rather than being assigned arbitrarily.
- **Designer exports and responsiveness:** static exports are resumable and preserve completed outputs across partial failures; repeated uploads reuse cached data. Canvas gestures, autosave, previews, galleries, and linked edits avoid stale writes and unnecessary rendering. Video media/text behavior, gradients, shapes, cropping, and backgrounds are aligned between canvas, preview, and export.
- **AI Designer recovery:** attachments survive rejected, disconnected, or timed-out messages and can be restored for retry. Provider quota/billing, credential, rate-limit, timeout, and outage failures produce actionable sanitized recovery guidance without exposing upstream response data.

### Fixed

- **Designer formats and linked content:** new elements remain local to unlinked/independent formats; grouped content and visual roles survive format operations; accidental format removal/unlinking is prevented; cross-format paste lands at the intended pointer; and repeated formats, safe zones, slide duplication, and format-local insertion behave consistently.
- **Designer text:** rich-text run sizes and styles survive reflow, conditional edits, linked scaling, and multi-edit sessions; canvas-aware defaults and bounded auto-fit preserve authored sizing; text contrast/backdrop controls remain readable; and history no longer offers stale Undo actions.
- **Designer images and video:** focal editing, crop/filter adjustments, video shape gradients, canvas backgrounds, masked-photo fill, rotated/flipped Restore/Erase masks, and scene-preserving AI expansion use consistent geometry. Broken source/mask images no longer reach canvas draw calls.
- **Designer exports and previews:** static export retry/resume, download links, preview caching, export-loop prevention, render lifecycle cleanup, and server preview paths are hardened. Bulk Create applies assignments to both preview and batch, preserves batch output, and keeps internal paint/mask/generated working assets out of the File Library.
- **Provider and production errors:** missing or foreign storage configurations and other absent resources return scoped 404s instead of 500s; expected request failures use typed 400/403/404/409 responses; public streams, organization downloads, and render/export paths contain disconnects and timeouts; and primary/fallback media failures retain provider attribution.
- **Provider polling:** HeyGen tolerates newly observed job statuses, and Replicate retries transient synchronous poll failures instead of failing a valid generation immediately.
- **Signup and pagination failures** show recoverable errors rather than crashing or losing the current workflow.
- **Public media streaming (#488):** `/public/stream` now bounds time to the first upstream response and each idle gap, rather than total transfer time. Active downloads longer than 30 seconds can complete, stalled transfers still abort, and every other safeFetch caller keeps its existing timeout behavior.
- **Watchlist reliability (#485, #486):**
  - The DTO accepts exactly the providers flagged `watchlist: true`, with a regression test locking it to the capability matrix. Adding X through the UI no longer returns 400, and the picker offers one option per supported public-profile platform.
  - Probes parse observed raw/escaped X follower fields and exact/abbreviated counts on X, Instagram, YouTube, and TikTok without reading Instagram's Following count or introducing floating-point artifacts. Missing/non-numeric content no longer records a false zero.
  - Handles are normalized and validated before persistence. Re-adding a removed account restores the existing row; adding an already-active account leaves its display name, enabled state, and error state unchanged.
- **Documentation re-verification:** all 117 documentation pages were checked and restamped. Corrections cover the new schema/routes and Designer/Brand Studio behavior, current RBAC and feature flags, public-link security, job names, watchlist capabilities, navigation, and upgrade/rollback instructions.

### Security

- Dependency patches for cross-spawn (Windows batch-file command injection), engine.io (unhandled upgrade-request DoS), websocket-driver, and ws (WebSocket denial-of-service advisories).

## [1.5.0] - 2026-11-11

### Added

- **Organization export and import:**
  - Owners can export a whole organization from **Settings → Data** as an encrypted `postmill.org-export` archive. The archive holds the domain data plus de-duplicated media and custom brand fonts, streamed from each file's own storage. Provider credentials go into an AES-256-GCM secret bundle behind a passphrase. Archives sit in a private spool with mode `0600`, download through one-time 5-minute tokens, and expire after 24 hours. Billing entitlements, passwords, sessions, API keys and OAuth grants are never exported. The existing GDPR export is unchanged.
  - The first-run setup has an optional **Import** step. It validates every hash and the full asset inventory, then remaps data, members, custom roles, files, webhooks and secrets in one transaction. Imported channels, providers, sharing and automation stay disabled until you turn them on.
  - New optional env vars: `ORG_PORTABILITY_SPOOL_DIR`, `ORG_PORTABILITY_MAX_ARCHIVE_BYTES`, `ORG_PORTABILITY_MAX_ASSET_BYTES`.
  - New Inngest functions: `org-portability-export`, `org-portability-import`, and the hourly `org-portability-expiry` cron.
- **Platform S3 base storage:**
  - `STORAGE_PROVIDER=local|s3` (with `S3_*`) selects object storage for root and unmounted organization files and for generated media. Objects are partitioned by tenant and date, and the hosted quota is enforced per organization. Per-org BYO storage mounts still take precedence for their folders.
  - Existing `/uploads/...` URLs keep working through temporary redirects.
  - A resumable `storage:local-to-s3` operator command (`inventory`, `copy`, `verify` with SHA-256, `copy-back`) handles the move. Production refuses to boot on incomplete S3 configuration.
- **Designer:**
  - **Magic Grab / Select Subject:** splits an image into independently movable subject and reconstructed-background layers, on static images and still-image video clips. It needs both a background-removal and an inpainting provider; on Replicate the background is rebuilt with `bria/eraser`.
  - **Background removal review:** a before/after dialog with Preserve frame, Fit to canvas or manual geometry, and nothing changes until **Apply**. Non-destructive **Restore/Erase** refinement keeps the original pixels. Replicate background removal now defaults to Bria.
  - **Image expansion:** directional and whole-page expansion with before/after review. The original pixels are restored over the result, so only new regions are generated.
  - **Bulk Create** (File → Bulk Create):
    - Map CSV/TSV columns to text, image and color variables across outputs, pages, rich text and symbols.
    - Accepts spreadsheet `IMAGE()` formulas, including the Excel `_xlfn` and semicolon forms, and Google Drive share links.
    - Validates every row and remote image before any side effect, and rolls back the whole batch on failure.
    - Each row produces an editable design and a `.pdesign`, plus per-output PNGs and a ZIP with `results.json`. The batch folder also gets `source/template.pdesign` and `source/data.csv` so the batch can be re-run. The dialog has a format guide and a CSV template download.
  - **QR codes:** Insert → QR Code on static canvases and as video clips, with editable content, colors, error correction and quiet zone.
  - **Pathfinder:**
    - Operations work across two or more shapes.
    - Contained results become editable compound paths that keep their holes, using even-odd fill.
    - Unite handles rotation, flips and edge-touching shapes.
  - **Text effects and animation:**
    - Arc, Wave, Circle, Gradient, Outline, Shadow and 3D Extrusion presets.
    - Entrance, emphasis and exit animation presets for every visual clip type.
    - Per-word text colors inside rich text.
  - **Video editing:**
    - Split, Duplicate, Delete and Start/End/Duration controls.
    - Multi-select and marquee selection, with group/ungroup.
    - Shape gradients and corner radius, four-way text alignment, and italic styles.
    - Custom video posters.
    - Character references (up to three images, reused across scenes on MiniMax S2V-01 and Veo 3.1).
    - A Clip Inspector **Playback** group with Reverse and an Original audio mute.
  - **Brand Kit on video designs:** apply palette and fonts to video text, caption and shape clips, and insert logos as image clips.
  - **AI Content Assistant:** three headline, copy, caption or CTA alternatives from a short brief. **Smart suggestions** for font, color, spacing and align/distribute layout, cached per layer for the session.
  - **Export preflight:** non-blocking checks for low contrast, text in unsafe zones, missing media and text overflow, with links to the affected layer or clip.
  - **Version compare:** see the current design and a saved version side by side before restoring.
  - **Mobile workspace:** canvas-first layout with quick actions, bottom sheets for Tools, Inspector and Brand, a collapsible timeline, and touch editing with pinch zoom.
  - **View → Touchpad mode** (two-finger pan, pinch to zoom), saved per organization.
  - Blend modes in the Inspector, a Share dialog with the exact design link, and a batch font upload.
- **AI Designer:**
  - **Attach files** to the start prompt and to revisions: up to 10 images, PDF, TXT, Markdown, CSV/TSV or JSON files, 20 MB each. Text is extracted within bounds (first 10 PDF pages).
  - **Use as logo** on reference images. Selected brand-profile logos fill logo slots, and brand palettes and explicit hex colors are applied exactly.
- **Files:**
  - Custom video thumbnails in file details.
  - PDF uploads, with their own 50 MiB limit (`UPLOAD_DOCUMENT_MAX_BYTES`).
  - Reliable folder creation and navigation.
  - Faster, lazy-loaded previews.
- **AI providers:** **Demon Route** joins as a 14th hub/gateway, making 31 AI providers (17 direct + 14 hubs). Its models are discovered live, and credentials are org-scoped with no env fallback.
- **User language:** the UI language is saved on the user profile (`UserProfile.preferredLanguage`). It is captured at registration and restored on sign-in across devices.
- **Owner announcement command:** `announcement:open-beta-end` (`preview`, `test`, `status`, `send`) sends a one-time operator email campaign. Campaign log claims and provider idempotency keys prevent duplicate delivery.
- **Observability:** an optional Epure error-event mirror (`EPURE_DSN`, `NEXT_PUBLIC_EPURE_DSN`). Sentry stays primary and receives every envelope; only exceptions are mirrored, and source maps are uploaded for the release.
- **Self-hosted Inngest in production:** the health check probes `INNGEST_BASE_URL` instead of Inngest Cloud when a self-hosted engine is configured.

### Changed

- **Two additive migrations:**
  - `20261102160000_add_user_preferred_language_and_email_campaigns` adds a nullable `UserProfile.preferredLanguage` and a nullable `EmailLog.campaignId`, with a unique index on `(campaignId, toAddress)`.
  - `20261108001500_add_org_portability_jobs` adds the new `OrgPortabilityJob` table.
  - Neither is destructive.
- **AI Designer fidelity:**
  - Generic fallback plans are rejected before any paid generation.
  - A `subject_fidelity` vision check covers explicit objects, screenshots and mockups.
  - Reference-guided and strict-subject slots never fall back to stock or an unconditioned image.
  - Text-only revisions no longer replace photos.
  - Off-brief results are held back with an actionable error.
- **Designer exports:**
  - PNG, transparent PNG and WebP keep their format when an export exceeds the size limit; scale or quality is lowered, with a warning, instead of silently switching to JPEG.
  - Multi-output raster exports render on the server, one output at a time with progress, so the browser no longer stalls.
- **Comment sync:** the sweep is a function-wide Inngest rate limit (one fan-out per `COMMENTS_SWEEP_INTERVAL_MINUTES`). Previously every organization synced every minute. A failed provider fetch now marks only that channel `refreshNeeded` and never deletes stored comments.
- **Invited registration** (local and OAuth): the user and the invited membership are created in one transaction, with no personal workspace created first. An invalid or expired invite is rejected instead of silently becoming an uninvited signup.
- **Media provider errors** name the provider and give a safe, translated message instead of raw JSON or "Internal server error". On quota or billing failures, active organization owners are notified, at most once a day per provider.
- **Graceful shutdown:** HTTP stops and drains in-flight requests before Redis and Prisma close, with a bounded drain, and open WebSockets are closed.
- `GET /settings/media/config` reads AI credentials in one query instead of one per provider.

### Fixed

- **Designer:**
  - Odd export dimensions no longer fail H.264 encoding.
  - Crop, cover and focal geometry match across preview, server export and video.
  - Previews:
    - Previews of saved designs and `.pdesign` files are reliable.
    - The thumbnail backfill reuses source previews.
    - SVG icons render in server previews.
    - Font stylesheets are loaded before text is measured.
  - `.pdesign` import:
    - Imports now open as the addressed design.
    - Nested groups, effects and masks survive the import.
  - Editing:
    - Oversized pasted font stacks no longer break autosave.
    - Typed X/Y/width/height values commit as one undo step.
    - The text inspector works on later pages.
    - Masked layers keep their drop shadows.
    - Still-image clips no longer stay black after reopening.
  - Inline images on `/media/remove-background`, `/inpaint`, `/outpaint`, `/magic-grab` and `/upscale` no longer return 413.
  - Small outpaint sources are upscaled to the provider minimum, and Flux outpaint mask validation passes.
  - Stock vectors and outline icons recolor correctly.
  - Repeated output formats are allowed.
- **Composer:** removing a selected channel, or opening a deleted post group, now shows "Post not found" instead of crashing; post groups that are unknown or not yours return 404.
- **Auth:** registration errors are returned as JSON (closes a reflected-XSS code-scanning alert), and join-org no longer fails on response serialization.
- **OAuth:** expected Instagram/Meta authorization rejections show the provider's message and are no longer reported to Sentry as crashes.
- **Media:** large video thumbnail sources (up to about 2 GB) are streamed instead of skipped. ElevenLabs restricted API keys pass the connection test. Focal detection no longer sends data/blob URLs to the provider.
- **Frontend:** Plus Jakarta Sans is self-hosted, so builds no longer depend on Google Fonts.
- **Pre-release fixes** found during the docs re-verification:
  - **Uploads:** in the published image, nginx now passes `/uploads/...` requests for files missing from the uploads volume to the frontend. In S3 mode this means legacy URLs keep redirecting after local files are removed (#420).
  - **OIDC:** `POSTMILL_OAUTH_SCOPE` is honored by the environment bootstrap; it was documented but ignored (#421).
  - **Stock media:** premium Content Pack icons and SVG vectors are saved from their licensed download instead of a rasterized low-res preview (#422).
  - **Organization export/import** (#423):
    - The hourly expiry sweep no longer deletes an archive while its export or import is still running.
    - The download window now runs for 24 hours from when the export finishes.
    - The spool directory is tightened to `0700` on every use.
    - Plain-text, Markdown, CSV, TSV and JSON uploads are checked against the document limit instead of the audio limit.

### Security

- Dependency patches for follow-redirects, node-forge and systeminformation.

## [1.4.0] - 2026-10-28

### Added

- **fal.ai and Kling AI studios:**
  - **fal.ai studio** at `/media/fal`: FLUX images, Stable Audio, fal-hosted Kling video and Pika video from one fal.ai key. The Settings → Media card that was labelled **Kling** is now **fal.ai** (same provider, same key); `/media/kling` redirects to `/media/fal`, and `/media/pika` keeps using the fal.ai connection.
  - **Kling AI studio** at `/media/kling-ai`: a direct integration with the official Kling AI API using a klingai.com API key, with Kling 3.0 Turbo, 3.0, 2.6 and 2.5 Turbo text-to-video and image-to-video, and Kling V3 / V2.1 images. Its connection test is free.
  - There are now 46 media tools: Designer, AI Designer, 38 provider studios and 6 stock browsers (was 45 and 37).
- **ElevenLabs image and video:** new **Text → Image** (Gemini, GPT Image) and **Text → Video** (Veo 3.1) tabs through the ElevenLabs Image & Video API. Veo 3.1 accepts a start frame, an end frame and up to three reference images. These flows require an ElevenLabs Pro plan; lower tiers see a clear quota error.
- **Designer:**
  - **`.pdesign` design files:** export any saved design or template as a self-contained `.pdesign` file (media and custom fonts bundled) and import one as a new design, including into another organization. Exports run as a background job (`POST /media/designs/:id/export`, `POST /media/design-templates/:id/export`, `GET /media/designs/export/:jobId`); imports go through `POST /media/designs/import` (up to 1 GB). The Files library shows `.pdesign` thumbnails, image/video labels and duration badges, and can import a library `.pdesign` as a new design.
  - **Voiceover on AI Video:** optional narration for AI Video and faceless product videos, with separate visual and voiceover (TTS) providers. The visual and the voiceover land as aligned timeline tracks, and only after the visual succeeds.
  - **Video background removal choice:** **White background**, **Green screen** or **Auto** (organization default) in the clip inspector and the timeline context menu. `lucataco/rembg-video` (products, objects) is now the default; `arielreplicate/robust_video_matting` (people only) remains for green screen.
  - **Copy Link** on completed generation results (studio render queues, `/media/queue`, the Replicate result panel).
- **Template store federation:** new `templates:install` scope and `POST /federation/install-template`, so a trusted template store can push a `.pdesign` into a user's organization. The scope is never granted by default and is re-checked from the stored grant on every call.
- **Provider settings:** AI providers that support a custom endpoint (OpenAI, OpenRouter, Vercel AI Gateway and the OpenAI-compatible family, MiniMax and Qwen Cloud included) show an optional **Base URL** field, non-secret credentials are prefilled when editing, and config modals show the provider's description plus a **Configured** / last-updated status.
- **Replicate:** `lucataco/rembg-video` for video background removal, `kling-v2.5-turbo-pro` for image-to-video, Veo image-to-video with reference images, and per-model capability notes (no audio track, people-only, loose prompt adherence) in the model picker. The Files root is a valid save destination.
- **Reel.Farm:** slideshow results are encoded locally into a silent MP4, with aspect ratio, image fit and seconds-per-slide controls.

### Changed

- **fal.ai:** the retired Kling v1.6 (standard, pro) and v2 Master models are replaced by **Kling v2.5 Turbo Pro** and **Kling v2.6 Pro** for text-to-video and image-to-video. Organization defaults that pointed at a retired model are rewritten to v2.5 Turbo Pro by a one-time boot backfill; in-flight jobs are untouched. Kling 2.6 native audio is optional and off by default. The retired **Pikaffects** control is removed, and Pika 2.2 durations are sent as numbers.
- **Replicate:** `google/veo-3` is replaced by `google/veo-3.1` (retired upstream). `kwaivgi/kling-v2.1` and `kling-v2.1-master` are removed (discontinued upstream); a direct submission is rejected with an actionable alternative. Durations and aspect/reference constraints are model-aware instead of prompt padding, prompts are capped per model (veo-3.1 1024, seedance-1-pro 2000, kling 2500 characters) with a warning, and create-time provider errors reach you verbatim (was a masked 500). `minimax/video-01` image-to-video pins the single upload to `first_frame_image`. Resumed in-flight studio jobs are labelled with their actual model and creation time.
- **HeyGen** is resolved only for avatar (talking-head) generation — its catalog declares text-to-speech and video-avatar only — so ordinary product-video generation no longer routes to a talking-head flow. The connection test probes `/v2/voices` (was the full avatar catalog, which timed out); text-to-speech uses `POST /v3/voices/speech` and completes synchronously; voice pickers render 50 voices at a time with **Show more** and search over the full list.
- **ElevenLabs** text-to-speech defaults to `eleven_multilingual_v2` (was `eleven_monolingual_v1`, retired upstream); the voice catalog is refreshed to current models. The connection test uses the free `GET /v1/user`.
- **MiniMax:** the AI adapter defaults to the international host `api.minimax.io` (was `api.minimax.chat`); China-platform keys use the Base URL field. Video requests no longer send a `callback_url`, use IPv4, and MiniMax `base_resp` errors inside HTTP 200 responses become typed upstream errors (balance and quota included). Image-to-video sends the source as `first_frame_image`; S2V-01 requires a subject reference.
- **Connection tests are free for 14 more media providers** (OpenAI, Replicate, Stability, Runway, Leonardo, Recraft, fal.ai, Black Forest Labs, Ideogram, Together AI, SiliconFlow, Vercel AI Gateway, Azure OpenAI and MiniMax). Previously **Test** billed a real image render when the adapter had no probe. Bedrock checks credential presence only. Testing an unconfigured provider returns **404** (was 500).
- **Voice dropdowns** render at most 50 options and search the full list (HeyGen returns almost 3,000 voices).
- **Compact studios** reset when you switch provider in the Designer's generate dialogs, and `POST /media/studio/:provider/generate` returns **400** when the model is not in that provider's catalog. Studio option labels that come from a matched rule (for example Kling 2.6's "1080p (required for native audio)") are shown as written.
- **Reel.Farm:** the studio and docs state that the public API creates slideshows only; UGC/avatar and greenscreen videos are made in the Reel.Farm app. Failed connection probes are rejected, and terminal failures end the job instead of polling until timeout.
- **Designer:** generated media opened in a new Designer tab is handed over through a 5-minute same-origin store instead of the new tab's query string. Video playback uses one shared media element for timeline and canvas, generated videos are probed and remuxed for reliable seeking, and Designer render assets are served with byte-range support (`GET /media/designs/render-asset/:jobId/:file`).
- **Stored media is classified by content**, not by the job's operation, so a slideshow that completes with a JPG shows as an image everywhere (job list, `/media/jobs/:id`, Designer landing). Thumbnail maintenance reclassifies legacy rows once. AI artifacts are stored with real file extensions (`.mp4`, `.mov`, `.m4v`).
- **Sentry:** production trace sampling is **0.2** on the backend and **0.25** on the frontend (was 1.0 on both); development stays at 1.0. New optional env vars `SENTRY_TRACES_SAMPLE_RATE` and `NEXT_PUBLIC_SENTRY_TRACES_SAMPLE_RATE` override the trace rate. Uncaught controller errors are now reported to Sentry; provider upstream errors return the structured **502** envelope (provider, kind, settings link) and account-explained ones such as quota, billing and bad keys stay out of Sentry.
- The migration `20261021000000_design_version_creator_setnull` makes `DesignVersion.createdById` nullable with `ON DELETE SET NULL`, so versions a deleted member saved on teammates' designs survive (anonymized) instead of being deleted. It swaps a constraint and deletes no data.
- `.pdesign` export jobs never consume credits. Video file thumbnails are generated in the background on upload and job completion.

### Fixed

- **Designer canvas:** AI-generated videos stored at extensionless `/uploads/…/<hash>` URLs now play on the canvas instead of rendering as a static first frame — clips carry an explicit `mediaType` hint (set by every timeline landing path that knows the type) which the canvas overlay, pixel-ops bake gate and server frame renderer prefer over the URL extension sniff.
- **Replicate Studio:** unset optional form fields ('' / null / undefined) are no longer sent to the provider (fixes a spurious `end_image requires mode 'pro'` on image-to-video), and a set `end_image` forces `mode: 'pro'` when the schema has a `mode` field. `$ref`-inlined schema components now carry their `default`/`description` through, so schema defaults actually seed the form. The Designer-hosted studio seeds `aspect_ratio` from the canvas dimensions (never overriding an explicit Advanced-settings pick). Failed jobs surface the real job error instead of a bare "Generation failed". STT `language` enums render native language names instead of raw BCP-47 codes, and audio file fields (voice clone) offer an in-dialog "● Record" button that uploads the take and fills the field.
- **Designer AI Video dialog:** notes that text rendered inside a generated video is baked in and can't be edited as text afterwards.
- **Designer previews and playback:**
  - Video designs no longer get black thumbnails: server previews use a real poster frame for video clips (including clips saved before they carried a file id), an image clip on a video track uses the image as its poster, and audio-only designs get an explicit audio card.
  - Autosave no longer uploads client snapshots or overwrites a good poster during a throttled or failed render; incomplete renders with unresolved assets are rejected instead of saved black. `POST /media/designs/maintenance/regen-previews` accepts `designIds`, `templateIds` and `forceSourceThumbnails` for a targeted, organization-scoped repair.
  - Playback starts inside the Play click (browsers that require a user gesture no longer leave the video paused while the timeline runs), play rejections are retried instead of swallowed, and a paused video no longer repaints at 60 fps.
  - In-flight generation jobs are re-attached after a reload, timed-out generations link to `/media/queue?job=<id>`, and generated videos keep their duration and dimensions and fit the canvas without distortion.
  - Picking a HeyGen voice or avatar no longer closes the whole Generate Avatar Video dialog, and the voice list no longer requests hundreds of audio previews on open.
- **Media providers:**
  - **fal.ai:** queued video and audio jobs failed with HTTP 405 on the first poll; polling now uses the base fal returns. An exhausted balance is reported as a quota/billing error (was "invalid API key").
  - **Reel.Farm:** slideshow jobs never completed because exports carry slide images rather than a `video_url`; job previews render by the stored file type, so slides no longer show "The video failed to load"; terminal failures keep their details.
  - **HeyGen:** a valid key failed the connection test and emptied the avatar picker because the avatar catalog took longer than 30 s; HeyGen catalog calls get a 120 s budget.
  - **ElevenLabs** and other providers whose error `detail` is an object now show the sentence, not a JSON blob.
  - **Replicate:** riffusion music used the wrong prompt field and failed on long prompts; `robust_video_matting` sent the wrong input field and had no output type; `wan-2.7-videoedit` has a price and a 720p default; organization media-default tunables are filtered against the model schema instead of causing 422s; the chosen video-background model is actually applied; saving an image-to-video-only model as the text-to-video default is rejected with a 400; video background removal and upscale errors show the real provider reason.
  - **Replicate Studio** no longer blocks **Generate** when the Files root is the destination.
  - Media jobs that fail while polling store a structured error with a link to the provider's settings.
- **Settings:** a valid Qwen Cloud or MiniMax key was rejected because the endpoint could not be entered; a 401/403 during **Test** now includes the vendor's own message.
- **Setup gate:** a backend restart during a session no longer strands members on **Finish Setup**: `/user/self` and `/settings/roles/me` retry longer and revalidate on reconnect, and the wizard ejects non-privileged members when the permissions fetch fails.
- **Account deletion:** deleting a member no longer deletes the design versions they saved on teammates' designs.
- **Error reporting:** provider errors were answered with a generic 500 and reported to Sentry because the Sentry catch-all filter matched before the typed exception filters. The typed filters win again, and uncaught 500s are now captured.
- **Files:** video detection is type-based (`.webm`/`.mov` show a poster and play overlay, not a broken image); `.pdesign` exports carry the design's thumbnail; the bundled `ffmpeg-static` binary is installed deterministically again, so video thumbnails and audio probes work on fresh installs.
- **Pre-release fixes** (found during the v1.4.0 docs re-verification):
  - **Webhooks work again** (#305): the management UI sent an `events` array and a `secret` field that the API DTOs never declared, so every webhook create/update was rejected by the global validation pipe. Webhooks now carry a real per-webhook event subscription (`events`, validated against the supported catalog, empty stored array = all events for pre-existing rows), dispatch filters by it, `post.failed` is dispatched from the real failure path, `analytics.anomaly_detected` is in the catalog and the UI, and the never-functional per-webhook **Secret (HMAC key)** field was removed (signing uses the deployment-wide `WEBHOOK_SIGNING_SECRET`). Adds the `Webhooks.events` column (additive migration `20261028000000_webhooks_events`).
  - **Multi-image studios keep every image** (#304): synchronous image generations that return several images (Higgsfield, Leonardo, Ideogram, Recraft, OpenAI-compatible hubs, Wan, …) billed the whole batch but stored only the first image. Every image now lands as its own file/queue card (first = primary, rest = extras, capped at 8 extras), matching the async path; the Wan adapter no longer drops extras at adapter level.
  - **Team management RBAC** (#301): the team API mutations (`POST /settings/team`, `/team/create-user`, `DELETE /settings/team/:id`, `PUT /settings/team/:id/role`) now require `members:manage` instead of `settings:update`, matching the UI gating and the roles controller. Roles holding `settings:update` but not `members:manage` can no longer mutate the team via the API.
  - **`DEV_DISABLE_AGENT` no longer kills MCP** (#302): the flag now skips only the Mastra agent map on the MCP server; all MCP endpoints and the tool union stay mounted. `DEV_DISABLE_MCP` still takes the whole surface down.
  - **Provider fixes** (#303): Azure and Bedrock no longer flag chat LLMs as image-capable (they surfaced in media image dropdowns and failed at generation; real image models — DALL·E 3 / gpt-image-1, Nova Canvas / Titan Image — are now listed instead); the AI Designer blocked-run message routes the text-to-image default to Settings → Content → Media Defaults; Genviral's connection test reports 404/5xx as failure instead of success.
  - **Studio accuracy** (#306): LTX, Luma and MiniMax nav/landing badges no longer claim **Image** (their studios are video-only); the OpenAI media adapter's dead Sora video code is gone (the studio was removed earlier); the DALL·E 3 tab is removed (it 404s for new API keys — existing DALL·E configurations keep working); Black Forest Labs landing copy names the shipped FLUX 1.x models instead of "FLUX.2"; stock icons saved to Files keep their `source`/`attribution` (CC-BY sets need it); the stock preview modal no longer fires Unsplash/Pexels "related" lookups for content-pack items.

### Security

- **Dependency advisories:** `next` 16.4.2 (RCE in `use cache`), `@sentry/nextjs` ^10.75.2 (tunnel-route middleware bypass), `dompurify` ^3.4.17 (override), `multer` ^2.5.0, `undici` ^7.30.1, `happy-dom` ^21.0.4, and `@modelcontextprotocol/node` 2.1.1 (override under `@mastra/mcp`, enables request-body and JSON-RPC batch limits). The newly published `graphql-scalars` PhoneNumber ReDoS advisory (GHSA-x8rm-f576-gq67, via `@copilotkit/runtime`) was assessed as unreachable — only the JSON scalars are used, the PhoneNumber scalar is never registered — and allowlisted with that evidence (#307).
- `POST /settings/setup/complete` now requires `settings:update` in addition to a session, so a member cannot mark setup done for the whole organization.
- Generated media handed to a new Designer tab no longer places artifact URLs in the query string.

## [1.3.0] - 2026-10-21

### Added

- **Designer video mode** (timeline editor):
  - **Timeline:** filmstrip thumbnails, snapping, markers, cursor-anchored zoom, resizable height, track lock and hide, and caption and sticker tracks.
  - **Multi-track editing:** clips that would overlap are moved or rejected, and you can drag a clip below the last track to create a new one.
  - **Editing power tools:** multi-select, ripple delete, a clip clipboard and multi-move.
  - **Transitions:** fade (through black), dissolve, wipe, zoom and blur.
  - **Animation:** a keyframe editor with property dots, copy/paste and a timeline lane; speed ramping; keyframable clip volume with pitch preservation.
  - **Looks and blending:** a looks preset gallery and native blend modes.
  - **Animation presets:** a real typewriter text reveal, and presets for shape, image and sticker clips.
  - **Captions:** caption editing, transcribe-all, and SRT/VTT import and export.
  - **Text and fonts:** a text section and custom fonts in the clip inspector.
  - **Export:** 720p/1080p/4K and TikTok/Reels/Shorts/YouTube presets, plus loudness normalization (on by default).
  - Renders of up to **180 seconds** (was 60), with parallel frame capture and real progress reporting.
  - Video templates (mode badge, Video category, animated previews), video output variants that reflow the composition to the new format, and CTA lockups that land on the timeline.
- **Designer image mode:**
  - **Pages and history:** multi-page designs, and version history with named snapshots and an automatic snapshot before every restore.
  - **Templates:** the gallery is organized by category, with custom template folders and paging.
  - **Saving:** untitled designs autosave on first edit.
  - **Fonts and color:** custom font upload (multi-weight, also used by server renders), and a full color picker with alpha.
  - **Effects and text:** noise effect, grain and paper background textures, underline and strikethrough.
  - **AI image expansion (outpainting):** **Expand Image (AI)…** through Replicate `flux-fill-pro`, served by the new `POST /media/outpaint`.
- **Provider picker in the Designer's generate dialogs** (image, video, music, voiceover, avatar) with embeddable compact studios. This adds `GET /media/generation-providers?operation=` and an optional `provider` on `POST /media/text-to-speech`.
- **AI Designer video sessions:**
  - The start screen asks for Image or Video before the format lists.
  - Video sessions produce video-ready designs and, when the organization has a video provider, a real generated scene video per variant.
  - AI revise works on video designs, including regenerating media.
  - Voiceover can be recorded in the browser.
- **Setup wizard:** a beginner-friendly LLM step that explains API keys, links to each provider's key page, flags providers with a free tier, and shows the provider's actual validation error.
- **Storage:** cloud storage configurations are mounted automatically when created, and moving a file to a different storage provider copies its bytes across.
- Design previews are rendered server-side, and blank untitled designs older than 24 hours are pruned. `POST /media/designs/maintenance/regen-previews` repairs missing previews.

### Changed

- RBAC: the **member** system role now includes `media:update` and `media:delete`, so members can autosave and maintain the designs and files they create. The boot-time role seeder applies this to existing deployments; no migration is needed.
- **The Sora studio was removed** because OpenAI retired the Sora video API. There are now 45 media tools: Designer, AI Designer, 37 provider studios and 6 stock browsers.
- Replicate lists only models that can actually run. Kling text-to-video now uses `kling-v2.5-turbo-pro`, and video-to-video now uses `wan-2.7-videoedit`.
- Storage: the connection test for Cloudflare R2 and MediaLocker now requires a **Public URL**, so stored files get absolute, downloadable URLs. Existing configurations without one keep serving their files but report a health error until a Public URL is added.
- Video renders: the per-render time budget now scales with frame count and resolution instead of a flat timeout. Timed-out render containers are killed, and render containers no longer use swap. Podman deployments must rebuild the render image.
- `DELETE /files/folders/:id` returns a readable **400** for a non-empty folder (it was 500). `?force=true` deletes it anyway, unfiling its files and re-parenting its child folders.
- Design and design-template routes accept JSON bodies up to 50 MB; the old 100 KB limit rejected large designs. `GET /media/design-templates` accepts optional `page` and `limit`.
- The migration `20261020200424_drop_null_model_media_defaults` deletes media model defaults that were stored without a model and could never resolve. Those organizations fall back to an automatic pick. It is a data-only change and is idempotent.
- Two additive migrations add the `DesignTemplateFolder` and `DesignVersion` tables and a nullable `DesignTemplate.folderId`.
- Bulk CSV import validates every row with the same per-channel checks as the composer, and imports `media_url` into the media library and attaches it. A row whose URL is not public https, can't be downloaded, or isn't an image or video fails with a clear error. Rows for channels that need settings a CSV can't carry (Pinterest board, YouTube title) now fail at import instead of at publish.
- `POST /posts/inbox/bulk-read` only marks comments that still need a reply as handled; ignored and handled comments keep their status. The unread count is org-wide.
- MCP: `allowedScopes` is now a ceiling on the scopes a token can use, instead of a list every token must hold. Only `mcp:read` is required.
- `tools/db/postmill-migrate.sh` runs `prisma migrate deploy` with the image's bundled Prisma CLI against the `postmill` container. It used to run `db push --accept-data-loss` through pnpm, which the runtime image doesn't have. `pnpm run prisma-schema-check -- --file <sql>` now checks that file.
- `.env.example` documents the optional render, retention and AI Designer tunables and the separate LinkedIn Page app credentials. It now shows `VIDEO_RENDER_NETWORK="bridge"` (the code default) and drops the unused `JAMENDO_CLIENT_SECRET`.

### Fixed

- **Video rendering:**
  - Fixed a render outage caused by a payload race, plus problems with audio-mix and mux filtergraphs, cross-origin clip loading and render workdir permissions.
  - Remote clips are downloaded before rendering, and pre-downloaded clips are remuxed for faststart.
  - Clips with no audio stream are skipped in the mix.
  - Hidden-page media pipelines and wedged video elements now fail fast.
  - Timeouts scale with the pixel area.
  - Slideshow frames fit the canvas, and `webp-animated` output files get a real `.webp` extension.
- **Designer, video mode:**
  - Fixed preview repaint, trim, undo and the inspector, which silently rejected edits when a clip's timing was out of range.
  - Dead clips are flagged instead of playing black.
  - Media drops no longer shrink the timeline.
  - Generated images and audio now land on the timeline.
  - Pen and paint tools work.
  - Top-menu items that do nothing in video mode are now disabled.
- **Designer, image mode:**
  - Fixed effect and adjustment caches, shape transform bake, ellipse hit regions, canvas geometry clamps and design names lost on autosave.
  - Fixed an autosave re-entrancy stack overflow; autosave failures now show their reason, and schema traps no longer block saves.
  - Popovers no longer overflow the viewport.
  - Navigation is more responsive.
- **Media providers:**
  - Fixed remove-background, image-edit inputs (data URIs, relative uploads, providers that require public URLs), Replicate (community models, object outputs, a double-decrypted API key, the video catalog and source fields), OpenRouter timeouts and error attribution, and the music, voiceover and slideshow TTS paths.
  - Generation errors show their real reason.
- **Files:** move failures show the real reason; template folders can be deleted and moved on touch devices.
- Free stock search degrades gracefully on network failures instead of returning 500. Sentry triage removed noise from slide requires, upload 400s and aborted requests.
- **Video renders on multi-replica deployments:** pre-downloaded clips are served to the renderer from local disk through request interception, so a load balancer can no longer route an asset fetch to a replica without the files.
- **Account deletion:** `DELETE /users/me` no longer fails with 500 for users who saved a version of a teammate's design or granted a Postmill ID sign-in.
- **AI Designer Expand Image (AI)** resolves Replicate again. A catalog regeneration had dropped its `image-outpaint` category, and the generator now keeps it.
- **Dashboard:** the AI budget attention item uses the organization's own budget cap and alert threshold, falling back to the global cap only when the org has none.
- **Media:**
  - Deepgram transcription defaults to `nova-2`.
  - Stock Videos no longer shows a color filter that Pexels can't apply.
  - Related videos search by the clip's title instead of showing popular clips.
  - The Files panel's **Download** button downloads, and **Open file** opens a new tab.
- **Copy:** the AI provider settings description says **Make Primary**, and the unused Sora translation strings are removed.

### Security

- **Role checks on billing-only routes:**
  - Webhook create and test-ping now require `webhooks:create`.
  - Other mutating routes now require the matching role permission: autopost create, AI media generation, custom fonts and the Postmill agent. Previously they had only the billing gate, so a read-only viewer could use them.
  - An RBAC coverage test now fails any mutating route without a role check.
- **AI Designer WebSocket:** the handshake CSRF check is skipped only when `NOT_SECURED` is set *and* `NODE_ENV=development`. Before, `NOT_SECURED` alone disabled it in any environment.

## [1.2.0] - 2026-10-14

### Added

- **AI Designer reference images now condition generation (img2img).** Reference images attached to a session are passed to the organization's `media/image-to-image` default for the background and hero image slots instead of being reduced to prose cues. The fallback order is image-to-image → text-to-image → stock, and every fallback is disclosed in the delivery note. The OpenRouter (gemini-image family) and Replicate (flux-kontext / flux-dev) media adapters accept a source image; a model that cannot take a reference now refuses rather than silently dropping it. Variant compose, quality-pass and format-expansion stages run three variants concurrently, and a failed generation is retried only when the failure is transient.
- AI Designer: "change the background" revisions now replace the background image (the request was previously dropped silently), and a revision that changes nothing is reported as unsupported instead of re-delivering the same design.

### Changed

- **Postmill is now owned and maintained by Postmill AI Inc.**, which succeeds REAA Technologies, Inc. The contributor license agreements (`ICLA.md`, `CCLA.md`), the documentation footer, the SDK package author and the security-policy scope name the new owner. The `@reaatech/*` packages Postmill builds on are unchanged and are credited in the README Acknowledgements.
- AI Designer: a run now requires a `media/text-to-image` model default. With no default configured, the run is blocked and the message routes each missing default to the screen where it is set (AI categories to **Settings → AI → Model Defaults**, text-to-image to **Settings → Content → Media Defaults**). A default that is configured but can't be resolved, such as a disabled provider, only adds a warning; the run continues with disclosed stock fallbacks. Stock stand-ins are disclosed whenever stock was not the deliberate choice.
- Design and template preview thumbnails and AI Designer intermediate files no longer appear in the **Files** library. `POST /files/upload-simple` accepts an optional `internal: 'design-preview'` marker.
- The root `package.json` version, and with it the OpenAPI `info.version`, now tracks the release version.

### Fixed

- AI: the LangChain generator workflow (the agent's "generate post" tool and autopost utility calls) failed with "Missing credentials" for every provider, because the deprecated `openAIApiKey` field is ignored by `@langchain/openai` 1.4.x. All construction sites now pass `apiKey`.
- Designer:
  - A crash when transforming nodes after a commit (stale Transformer nodes).
  - Text editing: doubled text, font reverting, size entry, gradient fill and justify alignment.
  - The label text of CTA symbols is now editable.
  - Layer effects (outer glow, drop shadow) now render.
  - Image aspect ratio is preserved on insert.
  - The resize popover no longer overflows the screen.
  - Exports download as expected.
  - Video clips added to the timeline get their real dimensions.
- Media: the Designer no longer uploads an orphan preview file every few seconds while editing.
- Team: invited users whose invite cookie had expired (15 minutes) while the 1-hour invite token was still valid were placed in a new personal workspace. The cookie now lasts as long as the token. Refused invite joins are logged, and creating a duplicate user returns 409.
- Storage: saving an R2 configuration without an endpoint returned a 500 and left a broken configuration row. It now returns 400 and rolls back, and the R2 endpoint is required.
- Instagram: common OAuth token-exchange failures now show a specific error instead of "Unknown Error".
- Sentry: requests the client aborted are no longer reported as errors.

### Security

- Closed 14 high/critical dependency advisories (#109).

## [1.1.0] - 2026-09-30

### Added

- **Payment providers.** Billing is now a ProviderKernel domain (`payments`): Stripe is one provider (`payments/stripe@v1`, package `libraries/providers/stripe`) behind a provider-neutral orchestrator (`PaymentsService`), and any provider can be added by implementing the `PaymentsCapability` contract — see `docs/developer-docs/payment-providers.md`. Shipped alongside Stripe: **PayPal** (hosted checkout through the Subscriptions API, `PAYPAL_*`), the **Apple App Store** (`APPLE_IAP_*`) and **Google Play** (`GOOGLE_PLAY_*`) for the upcoming mobile app — the server verifies store purchases (`POST /billing/native/verify`) and consumes App Store Server Notifications / Play Real-time Developer Notifications. The billing pages branch on the deployment's checkout mode (embedded Stripe form, hosted redirect, or app-store copy) and hide affordances a provider lacks (portal, proration, coupons, add-ons, resume). Providers are enabled purely by their `.env` keys; `PAYMENTS_PROVIDER` picks the web-checkout default when several are enabled. New routes: `POST /payments/webhooks/:provider`, `GET /billing/config`, `POST /billing/native/verify` (for app-store purchases), `GET /billing/check/:id?ref=`. Schema: `Organization.paymentProvider`, `Subscription.provider`, `provider` on the webhook ledger (migration `20260921160000_payments_provider_domain`; existing Stripe organizations are backfilled). A daily `payments-expire-canceled` job tears down subscriptions whose scheduled end passed for providers that cannot keep a cancelled subscription alive until period end (Stripe rows are excluded — its own webhook tears them down).

- Organization-wide AI budget: a hard ceiling on total AI spend across all providers (monthly/daily caps + alert threshold), set from the new card at the top of **Settings → AI → LLM Providers** or `PUT /settings/ai/budget`. Enforced independently of per-provider caps — every AI call, including the AI Designer, content pipeline, agent digests and the daily brief, is refused with HTTP 429 (`org_budget_exceeded`) once reached. The usage dashboard now shows the organization's remaining budget. Stored on new nullable `Organization.aiBudget*` columns (migration `20260921130000_add_org_ai_budget_columns`); any cap previously written through the API into the legacy `perOrgCaps` settings slice is migrated on first boot. Previously that endpoint accepted a cap, sent an 80% alert, and never enforced it.

- **Postmill ID ("Sign in with Postmill").** First-party SSO federation: first-party apps (starting with the template store) can authenticate users of any Postmill instance — cloud or self-hosted — and receive verified identity claims (user id, name, email, avatar, and the consenting organization's id, name and role). No client registration or secrets: the client is pinned by a fixed audience and the `FEDERATION_TRUSTED_REDIRECT_URIS` allow-list (default `https://templates.postmill.ai/auth/callback/postmill`, exact match), and the code exchange is public-client PKCE (S256 mandatory). Each instance generates its own RS256 signing key on first use, encrypted at rest — self-hosters configure nothing. New endpoints: `/.well-known/postmill-identity`, `/federation/jwks`, `/federation/authorize`, `/federation/token`, `/federation/userinfo` (GET and POST), and grant list/revoke under `/user/approved-apps/federation`; the approved-apps page gains a "Postmill ID sign-ins" section. Claims are scope-gated (`profile`/`email`/`org` only). Schema: new `InstanceIdentity` and `FederationGrant` tables (migration `20260923094158_postmill_id_federation`). Relying-party contract: `docs/developer-docs/postmill-id.md`. The existing OAuth-app / MCP OAuth flow is unchanged.

- UI languages: **Dutch**, **Indonesian** and **Polish** (16 languages in total), with full catalogs and dayjs calendar locales.

### Changed

- Provider catalog metadata: modules that serve no AI/media/payments default surface (social, storage, shortlink, VPN, email, auth, comms, content packs) now declare `domains: []` instead of the historical `['media']` placeholder, and a kernel spec enforces the rule per module (the Google auth and Vultr storage modules got their own metadata files instead of inheriting the sibling AI module's `['ai']`). `PROVIDERS_INVENTORY.md` gains the auth rows it was missing (apple, facebook, linkedin, x) and the suno media row. No behaviour change — the field is not served over HTTP.
- Payment providers: an organization stays locked to the provider it first subscribed through, even after lapsing (documented; refused cross-provider activations log the operator escape hatch; `GET /billing/config` exposes `org.lockedTo`). Native-only deployments now show never-subscribed workspaces the "purchase in the mobile app" copy instead of web purchase buttons. The nightly expiry job warns about Stripe subscriptions past their scheduled end with no teardown webhook. Payments provider modules declare `domains: ['payments']` in the catalog.
- The billing master switch is "at least one payment provider is configured" (`billingEnabled()`) instead of `STRIPE_PUBLISHABLE_KEY` presence. For a Stripe-only deployment nothing changes: the same three `STRIPE_*` variables enable it. Deliberate normalisation: the public-API "no subscription" check and publish-time subscription checks previously keyed on `STRIPE_SECRET_KEY`; they now follow the same switch, so a deployment that set only the secret key loses those checks and one that set only the publishable key gains them — set both, as documented.
- A Stripe webhook with a bad signature now answers **401** (was 500) on both `POST /stripe` and `POST /payments/webhooks/stripe`; Stripe retries any non-2xx, so delivery behaviour is unchanged — adjust alerting keyed on 5xx.
- Purchase conversion tracking no longer substitutes the plan list price when the provider does not report the charged amount; those payments are simply not tracked.
- Stripe's proration preview no longer requires the price nickname to match (the four other lookups never did); prices are still matched by product name, interval and amount.

### Deprecated

- `POST /stripe` — the Stripe webhook now lives at `POST /payments/webhooks/stripe`. The old route forwards to the same handler and will be removed in a later release; re-point the Stripe dashboard webhook.

### Fixed

- Payment providers: a lapsed app-store subscriber whose expiry webhook was missed (a zombie row with lapsed dunning grace or a scheduled end in the past) can resubscribe again, and the re-bind resets the stale grace marker and deferred downgrade so the new purchase is honoured. Apple: transient verification failures now answer 500 (Apple retries) instead of 401, notifications for another app or the other store environment are acknowledged without action, free introductory offers are reported as trials, and a notification without a UUID gets a deterministic id. Google: a native purchase is verified with one Play read, a push whose token Play now rejects is acknowledged instead of retried for a week, and a push without a message id gets a deterministic id.
- `POST /billing/apply-discount` applied the coupon without waiting for the eligibility check (the check was never awaited); it now honours it.
- Budget-exceeded responses from `/copilot/chat` and the post generator now carry `{ error: 'BudgetExceeded', message }` so the UI shows a friendly message instead of the raw reason string; the message no longer claims the cap is monthly and resets on the 1st.

- Provider errors are attributed to the provider. Every AI/media upstream failure (bad key, quota or billing limit, rate limit, invalid request, outage) is now a typed `ProviderUpstreamError` → HTTP **502** with `{ provider, providerName, kind, upstreamStatus, message, settingsUrl }`, and the UI names the provider ("Google AI Studio reports the account's quota or billing limit was reached…") instead of showing `{"statusCode":500,"message":"Internal server error"}`. Previously a raw AI-SDK error also made Nest replay the provider's HTTP status as Postmill's own — a provider 401 logged the user out, a provider 429 showed Postmill's rate-limit toast. All 36 media adapters, the LLM facade (`generateText`/`generateObject`/`*WithModel`/`languageModel`), the AI routes' catch-alls, the studio render queue and the dashboard/analytics/generator toasts are covered. Sentry only sees provider outages (warning level), not users' key/plan problems.
- AI: system prompts were sent as a parts array instead of a string (LanguageModelV2 shape), which Gemini rejects with `Unknown name "text" at 'system_instruction.parts[0]'` — dashboard brief, structured output and every `system`-prompted call on Google models failed. `generateTextWithModel` / `generateObjectWithModel` also silently dropped their `system` argument, and alt-text vision used the SDK v1 `{type:'image'}` part.
- Copilot `/copilot/chat` crashed with an unhandled `CopilotApiDiscoveryError` for every LangChain-backed provider (Cohere, Together AI, Azure, Fireworks, DeepSeek, xAI, Bedrock, Perplexity, Vertex, Mistral) since `@copilotkit/runtime` 1.69. The chat now runs an explicit agent on the organization's governed model, so the AI budget gate, prompt guardrails and spend telemetry actually apply again (they had been bypassed), and Google organizations use their own credentials instead of an env key. `/copilot/agent` no longer 500s for Azure, Bedrock and Vertex.
- Dates: 57 translated date-format strings (de, fr, it, ru, tr, es, pt, vi) had translated format tokens or unescaped literal words that dayjs could not parse; they now use valid tokens in each language's natural order.
- Signing in from a signed-out browser via an OAuth or Postmill ID consent link now returns to the consent screen after login instead of dropping the user on the dashboard.

### Security

- `POST /billing/native/verify` (mobile store-purchase verification) now carries a 10/min per-IP `@Throttle` instead of relying on the global hourly limit alone — each call costs an outbound App Store / Play verification round-trip.
- Dependency updates close newly published high/critical advisories in undici, brace-expansion, engine.io, `@xhmikosr/decompress`, nodemailer (now v10) and `@nestjs/microservices` (Nest core packages moved together to 11.2.7).
- The Sentry scrubber redacts Postmill ID secrets (`id_token`, `code_verifier`, `posf_` tokens), and tests pin that a `posf_` federation token can never be used as an organization API key.

## [1.0.0] - 2026-09-16

### Added

- Initial public release.
