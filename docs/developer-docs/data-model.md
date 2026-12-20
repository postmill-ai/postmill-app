# Data Model

109 Prisma models and 9 enums in a single schema at `libraries/nestjs-libraries/src/database/prisma/schema.prisma`. This page lists every model grouped by domain with a one-line purpose and key relationships.

---

## Core Identity, RBAC & Sessions (9)

| Model | Purpose | Key Relationships |
|---|---|---|
| `Organization` | Tenant — every resource belongs to an org. Carries `paymentProvider` (the payments provider its `paymentId` belongs to), nullable org-wide AI budget columns, and nullable `ragEnabled` (NULL inherits the platform Knowledge setting), and nullable `pausedAt` / `pausedById` for the emergency pause of all scheduled posts | FK to `Subscription`, `User` (nullable `pausedById`, `onDelete: SetNull`); has many `Integration`, `UserOrganization`, `Post`, `Campaign` |
| `User` | Identity/auth only — email, password, `providerName`/`providerId`, `isSuperAdmin`, `activated`, `emailVerified` (explicit proof: activation-link click, provider assertion, or emailed re-verification link — never `activated`), last-online telemetry | Unique on `(email, providerName)`; has one `UserProfile`, many `Session`, `UserOrganization` |
| `UserProfile` | 1:1 profile split off from `User` — name, lastName, bio, `avatarUrl` (provider/Gravatar), `pictureId` (uploaded), IANA `timezone`, `preferredLanguage` (persisted UI language, set via `POST /user/preferred-language`), notification prefs | FK → `User` (unique, cascade), `File` (picture) |
| `Session` | Login session backing refresh-token rotation — `tokenHash` (sha256 of the refresh token, rotated on every use), `previousTokenHash` (last rotated-out hash; reusing it revokes the session), userAgent/ip, `expiresAt`, `revokedAt` | FK → `User` (cascade) |
| `UserOrganization` | Many-to-many join between users and orgs. `roleId` → `AppRole` is the role pointer. | FK → `Organization`, `User`, `AppRole` (nullable `roleId`) |
| `AppRole` | RBAC role. Org-scoped when `organizationId` is set; NULL org = seeded system role (`owner`/`admin`/`editor`/`member`/`viewer`, `isSystem: true`) | FK → `Organization` (nullable); has many `AppRolePermission`, `UserOrganization` |
| `Permission` | Fine-grained `(resource, action)` capability — 18 resources × 5 actions = 90 seeded | Unique on `(resource, action)`; has many `AppRolePermission` |
| `AppRolePermission` | Join table linking roles to permissions | Composite PK `(roleId, permissionId)`; cascade on both |
| `AuthProviderConfig` | Platform-wide login provider config (managed by the separate administration app — this repo ships no `/admin` frontend and reads it DB-first) — client ID/secret encrypted, OIDC endpoints, enabled flag. Env vars remain the bootstrap fallback. | Unique on `(provider, version)` |

---

## Org Content Helpers (12)

| Model | Purpose | Key Relationships |
|---|---|---|
| `Tags` | Per-org color-coded tags for posts | FK → `Organization`; has many `TagsPosts` |
| `TagsPosts` | Many-to-many join between posts and tags | FK → `Post`, `Tags` |
| `Sets` | Named, reusable post templates (serialized composer payload) | FK → `Organization` |
| `Signatures` | Per-org post signatures — content, channel scope (`channels[]`), auto-add, usage count, optional logo/sticker | FK → `Organization`, FK → `File` (`pictureId`) |
| `Notifications` | Per-org notification feed entries | FK → `Organization` |
| `NotificationDelivery` | Per-recipient delivery, read and dismissal state for notification feed entries (nullable `readAt` / `deletedAt`) | Unique on `(notificationId, userId)`; FK → `Notifications`, `User` (both cascade) |
| `NotificationRead` | Legacy per-user read/dismissal marker table for notification feed entries | Unique on `(notificationId, userId)`; FK → `Notifications`, `User` (both cascade) |
| `NotificationPreference` | Per-user master channel toggles + category toggles for Notifications V2 | FK → `User` (unique) |
| `NotificationDigestQueue` | Unclaimed digest entries waiting to be flushed (kept readable by v1.7.0 workers) | FK → `User`, `Organization` |
| `NotificationDigestDelivery` | Claimed digest batches staged out of the legacy queue for single-owner delivery and mixed-version safety | FK → `User`, `Organization` |
| `PushToken` | Mobile/push notification tokens per user | FK → `User` |
| `Errors` | Post-publish errors with platform and message | FK → `Organization`, `Post` |
| `Announcement` | System-wide announcements (info/warning/error) | Standalone |

---

## Media (19)

| Model | Purpose | Key Relationships |
|---|---|---|
| `File` | Uploaded media files (image/video/audio), with path, type, thumbnail, tags, `metadata Json?` (dimensions, duration, model, provenance), and `lastUsedAt` / `usageCount` for the File Library "Recently used" / "Most used" sorts | FK → `Organization`, `FileFolder`; has many `FileUsageEvent` |
| `FileUsageEvent` | Idempotent usage record (`action` = `insert`/`replace`/`open_in_designer`, client `actionId`) that bumps `File.usageCount` / `lastUsedAt` | FK → `Organization`, `File` (both cascade); unique on `(organizationId, actionId)` |
| `ContentPackConfig` | Per-org premium content-pack (stock) provider config — encrypted credentials + provider `extraConfig`; the active pack is pointed to by `Organization.activeContentPackIdentifier` | FK → `Organization` |
| `FileFolder` | Folder tree for organizing files (and designs), supports cloud-store mounting | FK → `Organization`, parent `FileFolder`, `StorageProviderConfig`; has many `File`, `Design` |
| `StorageProviderConfig` | Per-org cloud storage config (S3, R2, B2, IDrive E2, LOCAL, and many S3-compatible backends). `accountFingerprint` enforces unique account per org. | FK → `Organization`; has many `FileFolder`, `MediaProviderConfig` |
| `StorageCleanupTask` | Durable cleanup record for a storage object whose removal failed during organization/account erasure; survives organization deletion with an encrypted provider-credential snapshot | Unique on `dedupeKey`; no `Organization` FK; indexed on `organizationId`, `nextAttemptAt` |
| `MediaProviderConfig` | Per-org AI media-generation provider config — encrypted credentials, storage binding (`storageProviderId`, null = LOCAL; `storageRootFolderId`) | FK → `Organization`, `StorageProviderConfig` (nullable); unique on `(organizationId, identifier, version)` |
| `MultipartUpload` | Tracks ownership and state of multipart S3 uploads | FK → `Organization` |
| `Design` | Editable Designer (Konva) document — doc JSON, dimensions, preview, optional Bulk Create batch membership, optional `folderId`, and `isUserNamed` (false until the user names the design) | FK → `Organization`, `User`, `Campaign`, `DesignBatch` and `FileFolder` (both nullable, `onDelete: SetNull`); preview `File`; one optional `DesignShare` |
| `DesignBatch` | Persistent Bulk Create group with source design/template context and unique source job id | FK → `Organization` (cascade), `User` (`createdById`, restrict); has many `Design` |
| `DesignVersion` | Named or automatic snapshot of a `Design`'s doc (the Designer's version history); `auto` marks the safety snapshot taken before a restore or before the `designerDesign` agent tool overwrites an existing design | FK → `Design` (cascade), `Organization` (cascade), `User` (nullable `createdById`, `onDelete: SetNull` since `20261021000000_design_version_creator_setnull` — a deleted member's snapshots survive anonymized) |
| `DesignShare` | One revocable, expiring client-preview capability per design, with optional comments and first-approval-wins metadata | Unique `designId` and `token`; FK → `Design`, `Organization` (both cascade); has many `DesignShareComment` |
| `DesignShareComment` | Client feedback attached to a design share | FK → `DesignShare`, `Organization` (both cascade) |
| `DesignTemplate` | System-seeded or org-saved templates for the Designer Templates panel, optionally associated with a Brand Kit | FK → `Organization` (nullable), `DesignTemplateFolder` (nullable `folderId` = unfiled), `AIBrandProfile` (nullable, `onDelete: SetNull`); thumbnail `File` |
| `DesignTemplateFolder` | Org-defined folder tree for grouping design templates (system templates are never foldered) | FK → `Organization` (cascade), parent `DesignTemplateFolder`; has many `DesignTemplate` |
| `DesignerRecentOpen` | Per-user/org gallery history pointing at either a design or a template | FK → `Organization`, `User`, `Design` (nullable), `DesignTemplate` (nullable), all cascade; compound unique per target type |
| `AiDesignerSession` | Persistent chat thread for the AI Designer (`/media/ai-designer`) | FK → `Organization`, `User`; has many `AiDesignerMessage` |
| `AiDesignerMessage` | Persisted chat/form/plan/media/progress payloads for an AI Designer session | FK → `AiDesignerSession` |
| `PopularPosts` | Curated popular post templates (category + topic + content + hook) | Standalone |

---

## Channel Integrations (4)

| Model | Purpose | Key Relationships |
|---|---|---|
| `Integration` | Connected social/chat channel with encrypted OAuth tokens | FK → `Organization`; has many `Post`, `Plugs`, `AnalyticsSnapshot` |
| `Plugs` | Installed plug functions (analytics, comments, etc.) per integration | FK → `Organization`, `Integration` |
| `Webhooks` | Per-org webhook URLs (outbound notifications) | FK → `Organization`; implicit many-to-many with `Integration` |
| `AutoPost` | RSS/feed-based auto-posting configuration | FK → `Organization` |

---

## Provider Configuration (3)

| Model | Purpose | Key Relationships |
|---|---|---|
| `OrgProviderConfiguration` | Per-org channel provider OAuth credentials (encrypted). **Many named sets per provider** — unique on `(organizationId, identifier, name, version)`; resolved by row `id`. | FK → `Organization`; back-ref → `Integration[]` |
| `OrgVpnConfig` | Per-org VPN/proxy provider config (Settings → VPN) — encrypted credentials, enabled `regions` JSON; SOCKS5/HTTP-CONNECT proxies power per-channel VPN egress | FK → `Organization` |
| `FeaturedProvider` | Platform-wide curated featured-provider list surfaced at the top of each domain's provider configuration UI | Unique on `(domain, providerId)` |

A connected `Integration` carries a nullable `providerConfigId` FK (`onDelete: SetNull`) binding it to the named credential set it was connected through, so OAuth handshake, token refresh, and API calls use that set's own auth. Connect flows always bind a named config; API-key connect flows without one resolve the platform env OAuth-app credentials only.

---

## Posts & Content (4)

| Model | Purpose | Key Relationships |
|---|---|---|
| `Post` | Scheduled/social post — content, state (`QUEUE`/`PUBLISHED`/`ERROR`/`DRAFT`/`PUBLISHING`), publish date, media, settings, campaign, optional `brandId` (per-post brand voice). `publishDate` and `integrationId` are nullable so a draft can be undated and channel-less. Nullable `pausedAt` holds a post whose time passed during an emergency pause until it is rescheduled; `creationMethod = IMPORT` marks a published post imported from the channel on connect (unique on `(integrationId, releaseId)` for real release ids) | FK → `Organization`, `Integration` (nullable, `onDelete: Restrict`), `Campaign`, `AIBrandProfile` (nullable `brandId`); self-referential `parentPost` for threads |
| `Comments` | Internal team comments on posts | FK → `Organization`, `Post`, `User` |
| `Mentions` | Cross-platform mention tracking | Composite PK `(name, username, platform, image)` |
| `CalendarShare` | One revocable, expiring client calendar link per scope (`CalendarShareScope` `CAMPAIGN`/`BRAND`/`ALL`); `approvalsEnabled` lets the client approve or request changes on pending campaign drafts. `scopeKey` is service-derived and never returned publicly | FK → `Organization`, `Campaign` (nullable), `AIBrandProfile` (nullable `brandId`), all cascade; unique `token` and `(organizationId, scopeKey)` |

---

## Analytics (7)

| Model | Purpose | Key Relationships |
|---|---|---|
| `AnalyticsSnapshot` | Daily per-integration metric snapshot (views, likes, followers, etc.) | FK → `Integration` |
| `PostAnalyticsSnapshot` | Daily per-post metric snapshot | FK → `Post`, `Integration` |
| `WatchedAccount` | Competitor/watchlist account being tracked | FK → `Organization`; has many `WatchedAccountMetric` |
| `WatchedAccountMetric` | Individual metric reading for a watched account | FK → `WatchedAccount` |
| `AnalyticsAnomaly` | Persisted metric anomaly (spike/drop) for idempotent Inngest retries and dashboard alerts | FK → `Integration` |
| `AnalyticsAlertRule` | User-defined alert rule evaluated by the daily sweep | FK → `Organization`, `Integration` (nullable) |
| `AnalyticsShare` | Org-level public share dashboard config + token | FK → `Organization` (unique) |

---

## Social Comments (3)

| Model | Purpose | Key Relationships |
|---|---|---|
| `SocialComment` | Synced platform comment — author, content, sentiment, status, assignment, and the `handledById` / `handledAt` "Done" audit (cleared when reopened) | FK → `Post`, `Integration`, `Organization`, `User` (assignee and handled-by, both `onDelete: SetNull`) |
| `PostCommentRead` | Per-user per-post last-read cursor for social comments | FK → `User`, `Post` |
| `InboxSavedReply` | Reusable inbox canned reply (`name`, `content`, `usageCount`, soft `deletedAt`); org-wide, or brand-specific via nullable `brandId` | FK → `Organization` (cascade), `AIBrandProfile` and `User` (`createdById`), both nullable `onDelete: SetNull` |

---

## AI (13)

| Model | Purpose | Key Relationships |
|---|---|---|
| `AIOrgProviderConfig` | Per-org AI provider + encrypted credentials + `defaultModel` and `reasoningModel` | FK → `Organization` |
| `AISpendLog` | Cost ledger — input/output tokens, cost, provider, model, scope | FK → `Organization` (nullable), `User` (nullable) |
| `AIBudgetReservation` | In-flight AI budget admission lease reserving a conservative slice of an org's remaining cap during a provider call; abandoned leases expire after `AI_BUDGET_RESERVATION_TTL_MS` | FK → `Organization` (cascade); indexed on `(organizationId, provider, expiresAt)`, `expiresAt` |
| `AIBrandProfile` | Brand voice instructions + language + brand kit (`palette`, `fontFamilies`, `logoFileIds`, `preferredFormats`, `enforcement`, `assets[]`, where `kind: 'sticker'` marks a reusable sticker) and nullable `timezone` (the brand's client time zone for the calendar). Palette/logo JSON entries may carry optional color/logo roles without changing legacy ordered arrays. Many per org (`name`, `isDefault`, `slug`); one default per org, selectable per-post via `Post.brandId`. | FK → `Organization`; has many `Post`, brand-scoped `AIContentIndex`, associated `DesignTemplate`, `BrandHashtagSet`, `InboxSavedReply`, `CalendarShare`, `Campaign` |
| `BrandHashtagSet` | Named, saved hashtag set (`hashtags String[]`) on a brand, offered by the composer hashtag tools | FK → `Organization`, `AIBrandProfile` (both cascade); unique on `(brandProfileId, name)` |
| `AIPromptTemplate` | Editable prompt templates (org-scoped or global, with key) | FK → `Organization` (nullable) |
| `AISettingsAudit` | Append-only audit of AI-settings changes | FK → `User` (nullable) |
| `AIMediaJob` | Media pipeline job — operation, status, artifact URL, provenance, cost. Tracks async media generation (video/audio/avatar/stt) in the media-provider system. | FK → `Organization`, `User` (nullable) |
| `AIPromptLibraryItem` | User-created reusable prompt library entries | FK → `Organization` |
| `AIContentIndex` | RAG index — chunk metadata + BM25 text; embeddings in side table. Nullable `brandProfileId` scopes an item to a Brand Kit; NULL means unassigned/org-wide | FK → `Organization`; nullable FK → `AIBrandProfile` (cascade); indexed on `(organizationId, brandProfileId)` |
| `AIRagSourceVersion` | Monotonic submission version per Knowledge source; index requests bump it so an older indexing job cannot overwrite newer content | FK → `Organization` (cascade); unique on `(organizationId, sourceType, sourceId)`; indexed on `organizationId` |
| `AISystemSettings` | Live instance-wide AI governance store — fallback providers, guardrails, budget, observability, MCP, RAG, cache, routing, and secret settings | Standalone |
| `OrgDefaultModel` | Per-org per-domain/category default model/media settings (`domain`, `category`, `providerId`, `version`, `model`, `settings`) | Unique on `(organizationId, domain, category)` |

---

## Short-links (3)

| Model | Purpose | Key Relationships |
|---|---|---|
| `OrgShortLinkConfig` | Per-org short-link provider config — provider type, API credentials (encrypted), custom domain, active flag. Multi-account: `name` + `accountFingerprint` with unique on `(organizationId, identifier, version, accountFingerprint)`. | FK → `Organization` |
| `ShortLink` | Ledger of generated short links — original URL, short URL, provider, post reference | FK → `Organization`, `Post` (nullable) |
| `ShortLinkSnapshot` | Daily click-count snapshot per short link, collected by the analytics sweep | FK → `ShortLink` |

---

## Campaigns (4)

| Model | Purpose | Key Relationships |
|---|---|---|
| `Campaign` | Grouping folder for posts — name, color, date range, archive state, goals, public-share token/settings, UTM toggle, optional client brand (`brandId`) | FK → `Organization`, `AIBrandProfile` (nullable `brandId`, `onDelete: SetNull`); has many `Post`, `CampaignNote`, `CampaignItem`, `Design` |
| `CampaignItem` | Polymorphic tagged item (`entityType` + `entityId`) linking a campaign to one of 9 non-post entity types | FK → `Campaign` |
| `CampaignNote` | Internal **Discussion** thread note — sanitized rich HTML `content`, `parentId` (one-level threading), `mentions` (JSON userId[]), `pinned`, `resolvedAt`, `editedAt`, soft `deletedAt` | FK → `Campaign`; self-FK `parent`/`replies`; has many `CampaignNoteReaction` |
| `CampaignNoteReaction` | Emoji reaction on a note, toggled | FK → `CampaignNote`; unique `(noteId, userId, emoji)` |

`Post` carries `approvalStatus` / `approvedById` / `approvedAt` for the campaign draft-approval flow, plus `clientApprovedBy` / `clientApprovedAt` / `clientChangesRequestedBy` / `clientChangesRequestedAt` / `clientChangeNote` for decisions made through a client `CalendarShare` link. `Campaign.utmEnabled` drives automatic UTM append on publish.

---

## OAuth & Postmill ID (4)

| Model | Purpose | Key Relationships |
|---|---|---|
| `OAuthApp` | OAuth 2.0 application registration (client credentials, redirect URL) | FK → `Organization`, `File` (picture) |
| `OAuthAuthorization` | OAuth authorization grant — PKCE, scopes, encrypted tokens, expiry, revocation | FK → `OAuthApp`, `User`, `Organization` |
| `InstanceIdentity` | The instance's Postmill ID RS256 signing key — `kid`, public JWK, encrypted private key; generated on first use | Unique on `kid`; deployment-wide singleton via the fixed `singletonKey` (nullable for rows that predate it) |
| `FederationGrant` | Postmill ID ("Sign in with Postmill") grant — hashed one-time code + PKCE S256 challenge, nonce, scopes, exact redirect URI, hashed `posf_` access token, expiry, revocation | FK → `User`, `Organization` (cascade); unique on `(userId, organizationId)` |

---

## Template Store (3)

| Model | Purpose | Key Relationships |
|---|---|---|
| `TemplateStoreRegistration` | This instance's dynamic OAuth client registration at a template store — store endpoints, `clientId`, encrypted client secret and registration token | Standalone; unique on `storeOrigin` and `clientId` |
| `TemplateStorePairing` | Per-org pairing with a store account — encrypted access/refresh tokens, granted scopes, `rotationVersion`, `needsRepair` / `repairReason` when reconnection is required | FK → `Organization` (unique, cascade) |
| `TemplateStoreSubmission` | A design submitted for sale on the store — source doc snapshot, listing metadata, seller-agreement version, `status` (default `queued`), archive path/hash, retry `attempts` / `nextAttemptAt`, error code/message | FK → `Organization` (cascade), `Design` (nullable, `onDelete: SetNull`); unique on `(organizationId, idempotencyKey)` |

---

## Billing (6)

| Model | Purpose | Key Relationships |
|---|---|---|
| `Subscription` | Billing subscription — tier, period, channel count, lifetime flag, add-on storage/video exports, `provider` (the payments provider that bills it; `manual` for lifetime/admin-granted rows). Nullable `trialEndsAt` / `currentPeriodEnd` drive trial and annual renewal reminders; `scheduleCheckedAt` (schedule backfill) and `expiryCheckedAt` (canceled-subscription expiry) let those daily sweeps rotate past rows they already checked; `staleStripeCheckedAt` rotates the logged sample of Stripe rows whose cancellation webhook never arrived | FK → `Organization` (unique) |
| `SubscriptionCancellationFeedback` | Optional cancellation reason + free-text feedback with the cancelled `plan` tier (`reason` defaults to `other`) | FK → `Organization`, `User` (both cascade) |
| `PaymentEvent` (table `StripeEvent`) | Deduplication ledger for payment-provider webhooks | Unique on `id` (the vendor event id); `provider` column |
| `Credits` | AI credit balance per org (type: `ai_images`/`ai_videos`) | FK → `Organization` |
| `UsedCodes` | Legacy-visible lifetime-code receipt; detached (`orgId` null) when its org is deleted, and inserts are mirrored into `RedeemedLifetimeCode` by a trigger | FK → `Organization` (cascade; nullable, detached on delete) |
| `RedeemedLifetimeCode` | Permanent tombstone of every lifetime code ever redeemed; has no organization link, so it survives org deletion | Unique on `code` |

---

## Comms (2)

| Model | Purpose | Key Relationships |
|---|---|---|
| `CommsProviderConfig` | Per-org chat-app (comms) provider config — encrypted credentials, CSPRNG `webhookToken`, Matrix `syncCursor` | FK → `Organization`; unique on `(organizationId, identifier, version)` |
| `CommsUserLink` | Links a member to their chat identity via a one-time connect code — agent-chat toggle + per-category notification delivery | FK → `Organization`, `CommsProviderConfig`, `User`; unique on `(configId, userId)` |

---

## API Keys (1)

| Model | Purpose | Key Relationships |
|---|---|---|
| `ApiKey` | Per-user per-org hashed API keys (`pm_live_*`, sha256-stored, show-once) | FK → `User`, `Organization` |

---

## Mastra Telemetry (6)

All 6 models are managed by the Mastra framework. They are **not** accessed through Prisma repositories — Mastra manages its own tables.

| Model | Purpose |
|---|---|
| `mastra_messages` | Agent messages |
| `mastra_resources` | Agent resources/working memory |
| `mastra_scorers` | Scoring/evaluation runs |
| `mastra_threads` | Conversation threads |
| `mastra_traces` | Trace data for observability |
| `mastra_workflow_snapshot` | Workflow state snapshots |

---

## Miscellaneous (5)

| Model | Purpose | Key Relationships |
|---|---|---|
| `AuditLog` | DB-backed audit log for credential, storage, and organization-lifecycle mutations. Organization deletion writes an `organization.delete` tombstone inside the deletion transaction after the org row is gone; the nullable `organizationId` is null on that row and the erased org id is retained in `entityId`/`details` | Nullable FK → `Organization` (cascade) |
| `EmailLog` | Email send-log metadata (no body). Lifecycle: queued → sent → delivered/bounced/complained/opened/clicked. Nullable `campaignId` tags one-time owner email campaigns (the `announcement:open-beta-end` command) so each recipient is sent at most once | Unique on `(campaignId, toAddress)` and `(provider, providerMessageId, toAddress)`; indexed on `sentAt`, `status`, `(campaignId, status)` |
| `MigrationLedger` | Internal migration bookkeeping | Unique on `key` |
| `InngestFunctionRun` | Latest run timing/status per Inngest cron function for `/health` | Unique on `functionId` |
| `OrgPortabilityJob` | Owner/admin organization export/import job (`kind` = `export`/`import`, export owner-only) — status (`uploading`/`validating`/`ready`/`pending`/`processing`/`completed`/`failed`/`expired`), JSON `progress`, private `spoolPath`, `archiveSha256`, deployment-encrypted temporary `archiveKeyCiphertext`, `expiresAt`. Processed by the `org-portability-export` / `org-portability-import` Inngest functions; `org-portability-expiry` purges expired archives and sweeps unreferenced spool files. Organization and owner deletion also remove their spooled archives | FK → `Organization`, `User` (`ownerId`), both cascade; unique on `(organizationId, archiveSha256)`; indexed on `(status, expiresAt)` |

---

## Enums

| Enum | Values |
|---|---|
| `State` | `QUEUE`, `PUBLISHED`, `ERROR`, `DRAFT`, `PUBLISHING` |
| `CampaignEntityType` | `POST`, `INTEGRATION`, `ORG_VPN_CONFIG`, `AI_ORG_PROVIDER_CONFIG`, `AI_BRAND_PROFILE`, `STORAGE_PROVIDER_CONFIG`, `FILE`, `SETS`, `SIGNATURES` |
| `SubscriptionTier` | `STARTER`, `PRO`, `TEAM`, `AGENCY` |
| `Provider` | `LOCAL`, `GITHUB`, `GOOGLE`, `FARCASTER`, `WALLET`, `GENERIC`, `FACEBOOK`, `X`, `LINKEDIN`, `APPLE` |
| `ShortLinkPreference` | `ASK`, `YES`, `NO` |
| `CreationMethod` | `UNKNOWN`, `WEB`, `MCP`, `API`, `AUTOPOST`, `CLI`, `IMPORT` |
| `StorageProviderType` | `LOCAL`, `S3`, `CLOUDFLARE_R2`, `BACKBLAZE_B2`, `IDRIVE_E2`, `WASABI`, `DIGITALOCEAN_SPACES`, `HETZNER`, `STORJ`, `SCALEWAY`, `VULTR`, `LINODE`, `S3_COMPATIBLE`, `MEDIALOCKER` |
| `AnnouncementColor` | `INFO`, `WARNING`, `ERROR` |
| `CalendarShareScope` | `CAMPAIGN`, `BRAND`, `ALL` |

`MEDIALOCKER` was added to `StorageProviderType` additively by migration
`20260714150606_add_medialocker_storage_type` (`ALTER TYPE ... ADD VALUE` — backward-compatible, no
data rewrite).

`UserProfile.preferredLanguage` and `EmailLog.campaignId` were added as nullable columns by
`20261102160000_add_user_preferred_language_and_email_campaigns`; `OrgPortabilityJob` was created by
`20261108001500_add_org_portability_jobs`. Both are additive.

The four v1.6.0 migrations are also additive: `20261112020000_brand_studio_knowledge` adds brand/RAG
columns and associations; `20261119000000_designer_recent_opens` creates `DesignerRecentOpen`;
`20261119024500_add_design_batches` creates `DesignBatch` and nullable `Design.batchId`; and
`20261119162000_add_design_sharing` creates `DesignShare` plus `DesignShareComment`.

The v1.7.0 and v2.0.0 migrations (ninety-five since v1.6.0) are backward-compatible; see
`docs/operations-guide/upgrading.md` § v2.0.0 for the row-deleting data repairs and concurrent-index
recovery steps. New tables
include `TemplateStoreRegistration` and `TemplateStorePairing`
(`20261204172758_template_store_pairing`), `TemplateStoreSubmission`
(`20261204182512_template_store_submissions`), `BrandHashtagSet`
(`20261205174352_add_brand_hashtag_sets`), `SubscriptionCancellationFeedback`
(`20261207022459_add_subscription_cancellation_feedback`), `FileUsageEvent`
(`20261207123621_add_file_usage`), `CalendarShare` plus the `CalendarShareScope` enum
(`20261207161542_add_calendar_share`), `InboxSavedReply` (`20261208222653_inbox_phase1`),
`RedeemedLifetimeCode` (`20261220000004_redeemed_lifetime_code`), the legacy-visible `UsedCodes`
receipt change (`20261220000026_lifetime_code_legacy_receipt`), `AIRagSourceVersion`
(`20261220000005_ai_rag_source_version`), `StorageCleanupTask`
(`20261220000007_storage_cleanup_tasks`), `AIBudgetReservation`
(`20261220000017_add_ai_budget_reservations`), `NotificationDelivery`
(`20261217130000_notification_deliveries`), `SubscriptionGrantIntent`
(`20261218170000_subscription_grant_intent`), `PaymentEventEffect`
(`20261218230000_add_payment_event_effect`) and `OrganizationDeletionIntent`
(`20261219130000_organization_deletion_intent`). The others add nullable or defaulted columns
(`Subscription` schedule/expiry stamps, `File` usage, storage provenance
(`storageProviderId`, `storageIdentityKeys`), save-media reconciliation (`saveAttemptKey`) and purge
claim (`purgeClaimedAt`), `Design.folderId` / `isUserNamed`, `Post`
client-approval/publish/repeat/resume fields and `additionalReleases`, `SocialComment.handledById` /
`handledAt`, `Organization.pausedAt` / `pausedById` and digest/resume stamps, `Post.pausedAt`,
`Campaign.brandId` and copy-idempotency fields, `AIBrandProfile.timezone`,
`Integration.commentsRefreshNeeded`, `OAuthAuthorization.previousRefreshToken`,
`NotificationDigestQueue` delivery/claim-lease fields, the staged `NotificationDigestDelivery` claim table,
`TemplateStoreSubmission` cleanup/destination/reserved fields, `Notifications.targetUserId`,
`Subscription.providerSubscriptionRef`,
`Subscription.staleStripeCheckedAt`, `Subscription.pendingPeriod` / `pendingApprovalTier` /
`pendingApprovalPeriod`, `DesignTemplate.previewRevision`, `StripeEvent.leaseUntil`,
`StripeEvent.appliedAt`, `PaymentEventEffect.completedAt`, `OrgPortabilityJob.claimToken`,
`InstanceIdentity.singletonKey`, `User.emailVerified`, `Notifications.recipientScoped`,
`Credits.jobId` / `AIMediaJob.creditDueAt`, `AIMediaJob.postCompletionState` and `AIMediaJob`
timeline/extra-artifact fields). The `EmailLog` delivery-identity data migration
`20261218140000_email_log_delivery_identity` deduplicates rows before
`20261218150000_email_log_delivery_identity_unique_idx` attaches the unique
`(provider, providerMessageId, toAddress)` table constraint, and
`20261218234000_email_log_provider_message_idx_drop` drops the superseded lookup index;
`20261220000027_file_save_attempt_key_unique_constraint` attaches the unique
`File (organizationId, saveAttemptKey)` table constraint (both block writes to their table while
the index builds),
`20261219100000_file_ready_notice_pending_idx` adds the concurrent partial ready-notice sweep index
on `File`, and `20261218234500_drop_unused_file_storage_identity_keys_empty_idx` retires the
superseded empty-array storage-identity index.
`20261219120000_user_provider_identity_partial_unique` normalizes blank `User.providerId` values to
`NULL`, unlinks duplicate provider identities, and replaces the full unique
`(providerName, providerId)` index with a partial one that ignores blank subjects.
`20261207210000_add_imported_posts` adds the
`IMPORT` value to `CreationMethod`, and `20261206125000_allow_undated_channelless_drafts` drops
`NOT NULL` from `Post.publishDate` and `Post.integrationId`;
`20261220000016_notification_recipients` only adds nullable `NotificationRead.deletedAt` (`readAt`
stays `NOT NULL` with its default), with per-recipient delivery staged in `NotificationDelivery` and
materialized for legacy notifications by `BackfillService` on boot;
`20261214100000_audit_log_org_deletion_tombstone` makes `AuditLog.organizationId` nullable;
`20261217140200_social_comment_platform_comment_id_idx` adds a concurrent index on
`SocialComment.platformCommentId`. Partial
unique indexes enforce one active provider config per org, one canonical system role key, and one
user per non-blank provider identity (after `20261219120000_user_provider_identity_partial_unique`);
`UsedCodes.code` becomes unique after deduplication.
See `docs/operations-guide/upgrading.md` § v2.0.0 for the data repairs and indexes on the large
`File`, `Design`, `Post`, `SocialComment` and `EmailLog` tables that are built `CONCURRENTLY` in
single-statement migrations.

> Verified against v2.0.0
