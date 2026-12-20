# Subscriptions & billing (developer view)

Per-org subscriptions billed through a **payment provider** (Stripe, PayPal, the app stores —
the `payments` kernel domain, see `agents/providers/payments.md`) with a two-gate model: the
**billing gate** (402, "has this org paid?") is orthogonal to the **RBAC gate** (403, "is this
member allowed?" — see `agents/backend.md` / `agents/security.md`). Sibling docs:
`agents/backend.md`, `agents/database.md`, `agents/frontend.md`, `agents/jobs.md`.

## The billing master switch

Billing is **on iff at least one payment provider is configured** — `billingEnabled()` from
`libraries/helpers/src/billing/payments.env.ts` (pure, reads `process.env` on every call, no
cached config; for Stripe that is still just `STRIPE_PUBLISHABLE_KEY`). Never test a vendor key
directly — a grep-guard spec fails the build on a raw `process.env.STRIPE_*` read outside the
Stripe adapter.

- Backend: `PermissionsService.check` short-circuits — when billing is off every requested
  ability is granted, and `getPackageOptions` uses tier `SELF_HOST_PLAN = 'AGENCY'`
  (`pricing.ts`). The same `billingEnabled()` check gates credits/quota writes in
  `posts.service.ts`, `storage.service.ts`, `integration.service.ts`,
  `subscriptions/assistant-access.ts` (MCP, chat-app agent, agent digest),
  video-export metering, the public-API "no subscription" 401, etc. The agent schedule tool
  checks the whole non-draft batch through `PostsService.enforcePostsBudget` before creating
  anything, and each `createPost` re-checks, rather than maintaining a separate billing
  calculation. Self-hosted instances simply never set a provider key.
- Frontend: the server layouts (`apps/frontend/src/app/(app)/layout.tsx`,
  `(provider)/layout.tsx`, `(extension)/layout.tsx`, `share/layout.tsx`) call
  `paymentsVariables()` (`apps/frontend/src/app/payments.vars.ts`) and inject
  `billingEnabled` plus `payments = { provider, checkoutMode, publicKey, displayName }` (the
  default web provider's public bits) into `VariableContext`
  (`libraries/react-shared-libraries/src/helpers/variable.context.tsx`), consumed as
  `useVariables().billingEnabled` / `.payments`. The optional public
  `BILLING_CONTACT_EMAIL` follows the same path as `billingContactEmail`; the shared
  `BillingContact` component shows its translated `mailto:` line below the plan areas on both
  billing pages only when an address is configured. The settings nav gates the subscription
  section on `billingEnabled && isGeneral` (`components/settings/settings-nav.config.tsx`).
- Which provider serves web checkout: `PAYMENTS_PROVIDER` (see `agents/providers/payments.md`).

## Enabling billing on an existing deployment (rollout)

Production ran with billing off through v1.6, so every pre-existing organization has no
`Subscription` row. Once a payment provider is configured, `billingEnabled()` flips on and a
missing or non-live row falls back to STARTER (3 channels, no API/MCP access, 1 seat): public API
credentials return 401, invites are refused, and scheduled posts fail with `This workspace has no
active plan`. Before setting the first payment-provider key (KAN-2334 step 6), grant the plan
Rick decides on to the existing organizations:

```bash
# Dry run — review the organizations, skips, over-limit orgs and count, no writes:
DATABASE_URL=postgresql://... node tools/db/backfill-existing-org-subscriptions.mjs --tier <TIER> --created-before <ISO-8601 timestamp>
# Apply the exact same tier and cutoff:
DATABASE_URL=postgresql://... node tools/db/backfill-existing-org-subscriptions.mjs --tier <TIER> --created-before <ISO-8601 timestamp> --apply
```

`--tier` (`STARTER`, `PRO`, `TEAM`, `AGENCY`) and `--created-before` (an ISO-8601 date/time) are
both required; there is deliberately no default because the plan for existing organizations is a
product decision, not something the tool guesses, and the cutoff must be chosen at or before billing
is enabled. The backfill mirrors `SubscriptionService.addSubscription`: it inserts a
`manual`-provider MONTHLY subscription with the tier's channel cap and binds the org to
`manual:<orgId>` (clearing `isTrailing`/`allowTrial`) in one transaction per organization. It selects
only organizations with no `Subscription` row at all, `paymentId: null` (never touched billing), and
created strictly before the cutoff. Organizations with a `paymentId` (cancelled customers, open
checkouts, prior billing identities — KAN-2798) and organizations created at or after the cutoff are
skipped and listed in the report, never granted a free plan or rebound; the report lists them in
both dry-run and apply modes. An insert that loses a race to a concurrent subscription is reported
skipped without touching the org binding, and an organization whose `paymentId` is bound after the
selection snapshot fails a conditional (`paymentId: null`) update inside the transaction, rolling
back the subscription insert and keeping the vendor customer binding. The dry run also lists organizations whose enabled
channels or enabled members exceed the granted tier limits (their first billing event will prune
them). `--json` prints the machine-readable report. Do not set a payment-provider key until the
dry-run planned count is zero (only skipped organizations may remain). Run the tool once with a
cutoff before billing is enabled; a re-run with the same cutoff skips organizations already granted
(they now have a `Subscription` row) and changes nothing, but it is not a way to grant plans after
billing is on.

The publish worker enforces the same liveness rule as every other billing gate (`isSubscriptionLive`,
not merely “a row exists”): a soft-deleted row, a lapsed dunning grace window, or a row more than 24 h
past `cancelAt` stops publishing. A scheduled post that fails this gate is marked ERROR with the
workspace-no-active-plan message (`NO_ACTIVE_PLAN_MESSAGE` in `post.activity.ts`), and the message
is stored on the failed post (`Post.error`) so the calendar/post detail shows why it failed.

## The 402 gate

| Piece | Path | Notes |
|---|---|---|
| `@CheckPolicies(...handlers)` | `apps/backend/src/services/auth/permissions/permissions.ability.ts` | Metadata decorator; a handler is `[AuthorizationActions, Sections]`. Binds every caller |
| `@CheckIntegratorPolicies(...handlers)` | same file | Same handler shape, but enforced only for public-API credentials (API key / `pos_` OAuth token) — never for the dashboard session cookie. Use on dual-consumed public routes (e.g. `/public/v1/analytics/*` mutations) where the dashboard must stay ungated |
| `PoliciesGuard` | `apps/backend/src/services/auth/permissions/permissions.guard.ts` | Skips paths containing `/auth`, `/integrations/social-connect`, `/integrations/provider`, `/api/inngest`; no-op when the handler has no effective policies; waives **read-only** policies for public-API API-key/OAuth callers (read parity) but still enforces every non-read policy; merges in `@CheckIntegratorPolicies` for header credentials only; throws `SubscriptionException` on the first failing policy |
| `SubscriptionException` | `apps/backend/src/services/auth/permissions/permission.exception.class.ts` | `HttpException` with `HttpStatus.PAYMENT_REQUIRED` (**402**), body `{section, action}` |
| `Sections` enum (14) | same file | `CHANNEL`, `POSTS_PER_MONTH`, `TEAM_MEMBERS`, `BRANDS`, `CAMPAIGNS`, `API`, `MCP`, `COMPETITORS`, `ADMIN`, `WEBHOOKS`, `MEDIA`, `VIDEO_EXPORTS`, `STORAGE`, `BYO_STORAGE` |
| `AuthorizationActions` enum | same file | `Create` / `Read` / `Update` / `Delete` |
| `PermissionsService` | `apps/backend/src/services/auth/permissions/permissions.service.ts` | Builds the CASL ability per request: `getPackageOptions` (delegates tier + liveness downgrade (`isSubscriptionLive`) to `resolvePlanOptions`) → `getEffectiveLimits` (merges add-on extras + `limitOverrides` via `mergeEffectiveLimits`, detects `byoStorageActive`) → per-section limit checks |

Effective limits merge in exactly one place: **`mergeEffectiveLimits(base, subscription)`**
(`libraries/nestjs-libraries/src/database/prisma/subscriptions/effective.limits.ts`) — base plan +
each `ADDONS[type]` extra column + manual overrides (overrides win last, replacing base+add-ons).
Channels are special: the persisted `totalChannels` column is the base, not `options.channel`.
All five readers go through it: `PermissionsService` enforcement, the storage upload quota
(`storage.service.ts` `assertWithinQuota`, after resolving the subscription through
`isSubscriptionLive`), the channel-enable gate
(`integrations.controller.ts` `POST /integrations/enable`), the dashboard usage read
(`dashboard.service.ts`), and bulk-create batch quota enforcement (`posts.service.ts`
`enforcePostsBudget`, via `effectivePlanLimits`). Never re-implement the merge or the
STARTER/self-host baseline fallback at a call site — a batch must be judged against the same
grace-aware effective cap the guard admitted it with. The channel-enable gate also runs the
subscription through `isSubscriptionLive`, so a lapsed grace/cancellation row falls back to
the STARTER base instead of retaining its old paid cap.

The per-org hosted-storage cap is `#hostedStorageCap` in `storage.service.ts`. A quota check and
the media-row insert that follows it must run as one critical section: `withHostedStorageQuota`
re-reads usage inside a Postgres advisory lock (`FileRepository.withOrgQuotaLock`) and the write
inserts through the lock's transaction client. Never add a bare
`assertWithinQuota`-then-insert pair — concurrent uploads will overshoot the cap.
Organization import also checks the archive's File + font bytes through
`withHostedStorageQuota` before staging; the commit request returns 402 and the
background run rechecks before writing when over the effective cap. Because
assets are staged outside a DB transaction, the import's row-insert transaction
takes the same per-org advisory lock first
(`lockHostedStorageQuotaInTransaction`) and re-runs the quota check
(`assertHostedStorageQuotaInTransaction`) immediately before inserting File
rows, then cleans staged assets on refusal.

Callers that must decide **before** spending money (the AI Designer asset agent) use
`StorageService.hasHostedStorageHeadroom(orgId, incomingBytes)` — a non-throwing probe of the same
`used + incomingBytes > cap` boundary. Callers pass their smallest plausible artifact, never zero:
a one-byte probe admits every org below the cap, including a near-cap org whose generated artifact
cannot be stored, so the provider is billed for an import that is then refused. It fails open on
unexpected meter errors; save-time `assertWithinQuota` remains the authoritative enforcement.

Per-section enforcement inside `check()`:

- `CHANNEL` — count non-`refreshNeeded` integrations; a refresh (`?refresh=<id>` of an
  existing org channel) bypasses the limit.
- `POSTS_PER_MONTH` — only `Create` is cap-gated, because only creating scheduled/published
  posts consumes the allowance. `Read`, `Update`, and `Delete` stay available at and above the
  cap so an org can inspect, manage, and clean up existing content (e.g. campaign management).
  The count is `PostsService.countPostsFromDay` from the billing-month anniversary
  (`subscription.createdAt` else org `createdAt`). Campaign management keeps `POSTS_PER_MONTH`
  with its real action, so the cap never blocks it; campaign creation and copy use `CAMPAIGNS`.
  Bulk create re-checks the whole batch (rows × channels) against the same effective cap in
  `enforcePostsBudget`, so one request cannot blow past the monthly allowance.
- `TEAM_MEMBERS` — seat capacity gates only `Create` (adding a member). `Read`, `Update`, and
  `Delete` stay available at and above the cap so an admin can still load the team/role catalog and
  remove seats; only **enabled** seats count (disabled pruned members don't).
  Invite redemption re-checks the same effective allowance at acceptance
  (`OrganizationRepository._seatAvailable` → `effectiveTeamSeatLimit`) inside a
  per-org serialised transaction, so a seat filled after the invite was minted still
  blocks the join. An existing user's join is skipped (login proceeds with
  `inviteError: workspace_plan_requires_upgrade`; `POST /user/join-org` returns
  `{ id: null }`), while a new invited registration gets a 400 and creates nothing.
- `WEBHOOKS`, `BRANDS`, `COMPETITORS` — row counts vs. plan numbers.
- `CAMPAIGNS`, `API`, `MCP`, `BYO_STORAGE` — boolean plan flags. `CAMPAIGNS` also gates Pro+ management of client calendar-share links; existing valid public links expire or are disabled explicitly.
- `MEDIA` — never paywalled (always granted; guard still enforces auth/org).
- `STORAGE` — plan capability only (`storage_gb > 0` or `byo_storage`). The hosted
  **byte** cap is destination-aware and enforced at write time in
  `StorageService.assertWithinQuota(org, bytes, configId)` / `assertWithinProviderQuota`:
  a mounted BYO provider waives it only for writes resolved to that provider, never for
  platform/root writes. Pre-paid routes whose artifact persists after the provider call
  (`/media/generate-image-with-prompt`, Replicate Studio `run/sync` image/STT and `run/async`)
  run `StorageService.assertHostedStorageHeadroom(org, configId)` before the paid call,
  resolving the destination from the folder (sync) or media-provider binding (async).
  The guard runs before multipart bodies are parsed, so it cannot make this call itself.
- `VIDEO_EXPORTS` — `Credits` rows of type `video_export` since billing-month start **plus
  in-flight `AIMediaJob` renders** (TOCTOU fix: the credit is recorded only after the
  async render completes, so in-flight jobs count toward the cap). A request whose org-scoped
  idempotency key already belongs to a matching Designer render replays that job at the cap;
  a new or unrelated key remains blocked. A chargeable local
  render gets `AIMediaJob.creditDueAt` before rendering and clears it after the credit
  insert commits; `Credits.jobId` is unique per `type`. A retry of a completed render
  that still carries the flag records the missing credit without re-rendering, and the
  minutely media sweep (`processPendingMediaJobs`) reconciles those jobs. Both paths
  resolve a duplicate insert to the existing row, so a render is metered exactly once.
  Legacy jobs completed by an earlier build never carry the flag, so they are not
  charged retroactively.

**Admission is atomic, not just gated.** `@CheckPolicies` is a cheap pre-check that runs
before the controller. The authoritative re-check + write must share one transaction under
a per-org Postgres advisory lock (`acquireQuotaLock` in
`subscriptions/quota.lock.ts`), because two requests can both pass the guard for the last
slot:

- Direct `POST /settings/team/create-user` takes the organization membership lock
  (`organization.repository.ts` `createTeamUser` → `lockOrganizationForMembership`) and
  reuses `_seatAvailable` to recount enabled seats before inserting the user + membership,
  so a direct create and an invite acceptance cannot both take the last seat (KAN-1035).
- `POST /integrations/enable` takes the **channels** lock and recounts enabled, non-deleted
  channels before flipping `disabled` (`integration.repository.ts` `enableChannel`).
- Connecting a channel — the OAuth callback upsert (`createOrUpdateIntegration`) and the
  page-selection save (`updateIntegration`, which can revive a deleted row) — keeps admission
  atomic under the same **channels** lock. Fresh inserts, soft-deleted revivals and reconnects of
  `refreshNeeded` rows acquire the lock, count live, non-`refreshNeeded` rows before and after the
  write, and roll back with 402 if the write increases the count past the effective cap.
  Reconnecting a `refreshNeeded` row is not admission-checked (KAN-1396); only a fresh insert or a
  soft-deleted revival is. A token rotation / re-auth of an already-live, already-counted row skips
  the lock via a conditional update restricted to that still-live, non-`refreshNeeded` row; it
  never clears `deletedAt` or changes `internalId` / `refreshNeeded`. Background token rotation and
  extension cookie re-auth pass the target row id and treat a conditional-update miss (concurrent
  delete or rename, soft-deleted or `refreshNeeded` row) as a no-op — they never insert or revive a
  row. Fresh connects and explicit OAuth reconnects fall back to the locked admission path on a
  miss and re-read the row under the lock before upserting (KAN-2758). The effective cap follows
  `isSubscriptionLive`, so a `cancelAt` past its slack also falls back to STARTER.
- Charged video renders take the **video_exports** lock (`ai-settings.repository.ts`
  `createMediaJobWithinVideoExportLimit`) and recount recorded credits + in-flight jobs
  before inserting the pending `AIMediaJob`. That pending row is the reservation. An
  org-scoped idempotency-key replay returns the existing job inside that same locked
  admission before the cap check (and catches a `P2002` race as the non-video path does),
  so a retried committed export is never refused with 402/500. The credit-window anchor
  uses the same `isSubscriptionLive` liveness rule as the guard, so a soft-deleted,
  grace-lapsed, or cancelAt-lapsed subscription falls back to the org's `createdAt`.

Every admission path throws the shared `QuotaExceededException` (HTTP 402, body `{section, action}`)
when the re-check loses, so the client contract matches the guard. Billing-disabled
self-host deployments skip the lock and the cap.

**Dunning/grace:** a past-due base subscription gets `Subscription.gracePeriodEnd` instead of an
immediate teardown; `getPackageOptions` (through `resolvePlanOptions`) treats a lapsed grace
window, or a row more than a day past `cancelAt`, as no subscription (downgrade to `STARTER`)
via `isSubscriptionLive`. Failed add-on invoices notify the billing contact without changing the
organization's grace state or tier. Any non-null grace marker means the episode is already in
dunning, even after its timestamp lapses — a later failed-payment retry does not extend the window
or re-notify; only a null marker (after recovery) opens a new window. Recovery clears the marker in
`PaymentsService.applyEvent`: an
`active` update clears it only after `fetchSubscriptionState` confirms the live vendor subscription
is still `active`/`trialing` — an older `active` update redelivered after a newer failure must not
restore access — while a re-bind (a lapsed org's fresh purchase on a new ref) clears it outright. A
manual or lifetime grant (`provider: 'manual'`) clears it in
`SubscriptionRepository.createOrUpdateSubscription`; vendor upserts never touch it. A
`subscription.past_due` that engages dunning also clears the org's separate trial marker
(`Organization.isTrailing`): a trial whose first charge failed is over, so
`GET /billing/is-trial-finished` reports `{ finished: true }` for the whole grace window instead
of leaving the finish-trial dialog polling. Any surviving grace marker also carries
`paymentFailed: true` — including after its timestamp lapses, because only a verified recovery
or manual grant clears the failure state — so the dialog reports the failed charge instead of
turning an unpaid trial into a charge. The
Public API v1 credentials (`PublicAuthMiddleware`: OAuth tokens and API keys) use the same liveness
rule, so an unrevoked key/token cannot outlive the paid entitlement there and returns `401`. The
live-status guard reads `fetchSubscriptionState`: `null` means the vendor definitively has no
such subscription (skip), while a lookup/verification outage must reject so `handleWebhook`
answers 500, records no `PaymentEvent`, and the vendor's redelivery re-runs the transition.
Adapters must never translate an outage into `null`.

The **AI-assistant entitlement** is the plan's `mcp` flag (`pricing[tier].mcp`), shared by every
assistant surface: web chat (`/copilot/*`, enforced with `@CheckPolicies([AuthorizationActions.Create,
Sections.MCP])`), MCP (`/mcp`, `/mcp/:id`, `/sse/:id`, `/media-mcp`, which resolve credentials
themselves and return `402`), the **chat-app agent** (Slack, Telegram, Discord, LINE, Matrix — the
comms agent refuses a turn and a confirmed action with the fixed "not included in this plan" reply
before any budget/AI work), and the weekly **agent digest** (which skips the run). MCP, the chat-app
agent, and the agent digest all call the shared `checkAssistantAccess` helper in
`libraries/nestjs-libraries/src/database/prisma/subscriptions/assistant-access.ts`: when billing is
on, a missing or non-live subscription counts as `STARTER` (no assistant); when `billingEnabled()` is
off (self-host) every org is allowed. Comms **notification delivery** is not part of the assistant
entitlement and stays ungated.

**Deferred changes:** `Subscription.pendingTier` (and `pendingPeriod` when the billing cycle
changes too) is an **approved** change applied at the renewal `payment.succeeded`; a deferred
downgrade sets the tier, while a PayPal revised plan is promoted here only from its verified
approval snapshot (`subscription.updated`). `Subscription.pendingApprovalTier` /
`pendingApprovalPeriod` hold a PayPal revise request that is still waiting for the customer's
approval: an abandoned approval stays out of `pendingTier` and is never applied at renewal.
Manual/lifetime grants and re-binds clear every pending/approval marker in
`SubscriptionRepository.createOrUpdateSubscription` / `applyEvent`, so a grant on an org whose old
vendor row still had a scheduled change drops the stale banner and applies nothing at renewal.
Vendor upserts never touch the markers — `PaymentsService.applyEvent` sets them after the upsert.
The storage quota applies the shared `isSubscriptionLive` rule (lapsed grace, soft-delete, or more
than 24h past `cancelAt`) before merging add-ons and overrides, so the generation pre-flight
refuses at the same tier boundary as the STORAGE billing policy.

The hosted storage quota (`storage.service.ts` `assertWithinQuota`) applies the same
`isSubscriptionLive` check before resolving the plan and BYO entitlement, so a lapsed dunning
grace window, or a row more than 24h past `cancelAt`, falls back to the STARTER base — add-ons,
`limitOverrides`, and the BYO waiver do not survive the lapse.

## Super-admin scope

`User.isSuperAdmin` bypasses **RBAC only** (`org-rbac.guard.ts` line ~75). It does **not**
bypass `PoliciesGuard` — a super-admin in an unpaid org still gets 402. Do not add a
super-admin branch to the billing path.

## Prisma models

`libraries/nestjs-libraries/src/database/prisma/schema.prisma`:

| Model | Key fields |
|---|---|
| `Subscription` | `organizationId @unique`, `subscriptionTier SubscriptionTier`, `identifier?` (the app-generated purchase id echoed back by the vendor), `provider` (default `"stripe"`; `"manual"` for lifetime/admin grants), `cancelAt?`, `trialEndsAt?`, `currentPeriodEnd?` (provider-normalized reminder schedule), `scheduleCheckedAt?` (last backfill sweep touch; rows checked within 24h are skipped so stuck rows can't starve the capped query), `expiryCheckedAt?` (last expiry-sweep touch; the capped sweep orders never-checked rows first, then oldest-checked, so persistently stuck rows can't starve newer expired rows), `staleStripeCheckedAt?` (last stale-Stripe sample touch so the capped observability sample rotates), `period` (default `"MONTHLY"`), `totalChannels`, `isLifetime`, `gracePeriodEnd?`, `extraStorageGb`, `extraVideoExports`, `extraChannels`, `extraTeamMembers`, `extraPosts`, `extraBrandKits`, `extraWebhooks`, `extraCompetitors` (all `Int @default(0)` add-on tallies), `limitOverrides?` (JSON sparse map, super-admin only), `pendingTier?` + `pendingPeriod?` (approved deferred change), `pendingApprovalTier?` + `pendingApprovalPeriod?` (PayPal revise awaiting approval), `deletedAt?` |
| `Organization` (billing columns) | `paymentId?` — the vendor customer/account ref (Stripe customer id, PayPal subscription id, Apple originalTransactionId, Google purchaseToken; operator grants use the org-unique `manual:<orgId>`); `paymentProvider?` — which provider issued it |
| `SubscriptionTier` (enum) | `STARTER`, `PRO`, `TEAM`, `AGENCY` |
| `PaymentEvent` (table `StripeEvent`) | `id` = the vendor event id or a deterministic synthetic expiry/reminder id, `type`, `provider`, `processedAt`, `leaseUntil?` (webhook processing lease: a future timestamp means in flight, `null` means done), `appliedAt?` (durable marker written after the event's apply commits). Webhooks claim their id with a lease **before** side effects: a completed event is acknowledged; a duplicate that finds an unexpired lease answers a retryable 409 and runs nothing; an expired lease is taken over atomically; success writes `appliedAt` then clears the lease; a failed apply releases the claim so redelivery retries; a completion failure after `appliedAt` keeps the claim/marker and redelivery only retries completion instead of replaying side effects. Upcoming reminders claim with a null (done) lease |
| `PaymentEventEffect` | `(paymentEventId, effectKey)` PK, `result?`, `completedAt?`, `createdAt` — durable per-event side-effect ledger. Each repeatable apply effect (purchase tracking, cancellation/dunning notifications, vendor card check/pending-tier/add-on transitions) claims a durable pending intent **before** running and marks it completed with `completedAt` + result after; a commit marker (`applied`) is recorded after the event's apply. A redelivery after a crash or a post-effect marker-write failure sees the pending intent and skips the effect instead of repeating it (at-most-once); an effect that itself throws discards its pending intent so redelivery retries it. A pending card-check intent is an **indeterminate** outcome, never the definitive `false` rejection: redelivery does not repeat the `$1` authorization and instead cancels the vendor subscription via `cancelNow` before denying the trial, keeping the event retryable if that cancellation fails. Rows are cleared when the event completes; no FK so markers survive a failed apply's released claim |
| `PaymentRefundDecision` | `(provider, chargeId)` unique, `organizationId?`, `cancelSubscription`, `pending`, `attemptId?`, `cancelled`, `cancellationError?`, `subscriptionId?`, `providerSubscriptionRef?`, `subscriptionIdentifier?`, `createdAt`, `updatedAt` — durable record of the operator refund path's per-charge cancellation choice. After verifying the provider has a refund capability, `refundCharges` inserts an attempt-scoped pending row before calling the vendor refund (aborting before any money moves if that write fails) and deletes only rows inserted by that attempt for charges not actually refunded: a finalized decision or a pending row left by an earlier attempt (including a completed refund whose finalization write failed) is never overwritten or deleted by a failed or partial retry. `cancelSubscription: false` suppresses the webhook's automatic revocation even for an in-flight refund webhook, while a completed default-path cancellation lets the webhook alert accurately instead of reporting the subscription as left active. The recorded `subscriptionId`/`providerSubscriptionRef`/`subscriptionIdentifier` identify the cancelled local row (legacy rows with a null vendor ref must keep a null ref and unchanged purchase identifier) so a delayed webhook cannot tear down a later resubscription |
| `SubscriptionCancellationFeedback` | `organizationId`, `userId`, `plan`, stable `reason` code, optional `feedback`, `createdAt` — optional feedback submitted during cancellation or through the email deep link |
| `SubscriptionGrantIntent` | `organizationId @unique`, `userId`, `tier`, `status`, `previousPaymentId?`, `previousPaymentProvider?`, `previousTier?`, `previousProvider?`, `vendorProvider?`, `vendorCustomerRef?`, `vendorCanceledAt?`, `lastError?` — durable recovery intent for an operator plan grant, written before vendor cancellation and cleared after the local manual write succeeds |
| `Credits` | `organizationId`, `credits Int`, `type`, `jobId?` — the only live credit dimension is **`video_export`**; `jobId` is the optional per-job idempotency key (unique with `type`, NULL for legacy/non-job rows); a regression guard (`no-ai-credits.invariant.spec.ts`) fails the build if removed AI-credit types (`ai_images`, …) resurface in app source |

## Services

| File | Symbol | Role |
|---|---|---|
| `libraries/nestjs-libraries/src/database/prisma/subscriptions/pricing.ts` | `pricing`, `PlanInterface`, `SELF_HOST_PLAN`, `ADDONS`, `AddonType`, `addonPackSize`, `addonPriceCents` | The plan table (channels, posts/month, seats, brand kits, campaigns/api/mcp flags, webhooks, competitors, analytics retention, video exports, storage GB, byo_storage). **8 add-on types** (`storage`, `video_exports`, `channels`, `team_seats`, `posts`, `brand_kits`, `webhooks`, `competitors`), data-driven: each `ADDONS[type]` entry carries `column` (the `Subscription` `extra*` column), `limitKey` (the `PlanInterface` key it raises), `packSizeEnv`+`defaultPackSize`, `priceCentsEnv`+`defaultPriceCents` — sync and merge are generic loops over `ADDONS`, no per-type branches. `addonPackSize()`/`addonPriceCents()` are server-side only (dynamic `process.env` reads return defaults in the browser; the frontend uses statically-referenced `NEXT_PUBLIC_ADDON_*` mirrors) |
| `…/subscriptions/subscription.service.ts` | `SubscriptionService`, `BillingTier` | `createOrUpdateSubscription`, `modifySubscription(ByOrg)`, `setPendingTier`/`clearPendingTier`, `updateAddonQuantities`, `_pruneToPlanLimits` (downgrade teardown), `getCreditsFrom`, `recordCredit(orgOrId, 'video_export', jobId?)` |
| `…/subscriptions/payment-event.repository.ts` | `PaymentEventRepository` | Idempotency claims: `claim` (reminders, terminal) and `claimForProcessing` (webhook lease → `claimed`/`applied`/`in_progress`/`done`, with expired-lease takeover and applied-marker completion retry), `markApplied`, effect-ledger reads/writes (`hasEffect`, `getEffectResult`, `beginEffect`, `discardEffect`, `recordEffect`), `completeProcessing` (clears effect markers), conditional `release`; plus grace reads (scoped by `paymentId` + `paymentProvider`) and the durable operator-refund decision reads/writes (`getRefundDecision`, `beginRefundDecision`, `recordRefundDecision`, `markRefundDecisionCancelled`, `deletePendingRefundDecisions`); injected into `PaymentsService` as a `// layering: sanctioned leaf-read` |
| `…/subscriptions/subscription-grant-intent.repository.ts` | `SubscriptionGrantIntentRepository` | Org-scoped durable grant intent: `get`, `begin` (upsert snapshot before vendor cancellation), `markVendorCanceled`, `recordFailure`, `clear`; injected into `PaymentsService` as a `// layering: sanctioned leaf-read` |
| `libraries/nestjs-libraries/src/services/codes.service.ts` | `CodesService` | Lifetime-code minting: `mintLifetimeCodes(count)` creates a random seed, encrypts each `<seed>:<index>` with `AuthService.fixedEncryption`, and returns the `v2:` codes; `generateCodes(encryptedSeed, count)` is the lower-level batch helper. Never returns or logs the seed. |
| `libraries/nestjs-libraries/src/payments/payments.service.ts` | `PaymentsService` | The provider-agnostic orchestrator: resolves the org's provider (`resolveOrgProvider`), drives the adapter (`PaymentsCapability`), and owns every DB transition — `applyEvent` (single sink for normalized vendor events: activation/update with the trial card check, dunning grace with the **live**-status guard, cancel teardown of the base **and its add-ons**, `payment.succeeded` → purchase tracking + approved pending tier/period apply, `payment.refunded`/`payment.disputed` → live-base-scoped full-refund/dispute revocation + operator alert honoring the operator refund decision, add-on sync), `handleWebhook` (verify → lease claim → apply → durable applied marker → complete; 409 while another delivery holds the lease, expired-lease takeover, release on apply failure, completion-only retry after applied), `startCheckout` (first purchase → vendor checkout; existing subscription → rank-aware plan change: immediate upgrade, deferred downgrade), `changePlan`, explicit `cancelAtPeriodEnd`/`resumeSubscription`, `prorate`, charges/refunds (default immediate cancel after a successful refund; prewrites and finalizes the per-charge cancellation choice and cancelled subscription identity in `PaymentRefundDecision`), `lifetimeDeal`, `grantSubscription` (operator plan grant: persists a `SubscriptionGrantIntent`, cancels a live vendor subscription, writes the local manual grant atomically, clears the intent, then records a `billing.subscription.granted` audit row; retries reconcile an interrupted intent), `verifyNativePurchase`, `expireCanceledSubscriptions` |
| `libraries/nestjs-libraries/src/payments/billing-cancellation.service.ts` | `BillingCancellationService` | Cancel-first orchestration for the HTTP surface: persists optional feedback and sends the operator notice best-effort after cancellation; resume has no cancellation side effects. Also handles feedback-only email-link submissions |
| `libraries/nestjs-libraries/src/payments/payments-config.service.ts` | `PaymentsConfigService` | Env-table wrapper + kernel resolution; boot log of the configured providers and the resolved `PAYMENTS_PROVIDER` |
| `libraries/providers/stripe/src/v1/payments.adapter.ts` | `StripePaymentsAdapter` (`payments/stripe@v1`) | Every Stripe API call: webhook verification + event translation, catalog get-or-create, embedded/hosted checkout, plan change, cancel, discounts, portal, add-ons, charges, refunds, the `$1` card check |

## HTTP surface

- **Webhooks:** `apps/backend/src/api/routes/payments.webhooks.controller.ts` —
  `POST /payments/webhooks/:provider`, raw body, public (the vendor signature is the auth).
  The adapter verifies + translates; `PaymentsService.handleWebhook` atomically claims the
  `PaymentEvent` id **with a processing lease** before applying any side effect. A completed
  event is acknowledged; a duplicate that finds an unexpired lease answers a retryable 409
  and runs nothing; an expired lease is taken over; each repeatable side effect claims a pending
  intent in `PaymentEventEffect` before running and records its completion after, and an
  event-level marker is written once the normalized event applies; then `appliedAt` is recorded
  before the lease is cleared, so a completion failure never releases the claim and a
  redelivery retries only completion. A failed apply releases the claim (a thrown error stays
  retryable); completed/pending effect intents stay recorded so the retry does not repeat
  tracking, notifications or vendor transitions. A post-effect marker-write failure keeps the
  claim and pending intent (never releasing for a full re-apply); an effect that throws before
  commit discards its pending intent so the retry can run it again. A pending card-check intent
  is never treated as a definitive rejection — redelivery cancels the vendor subscription
  (`cancelNow`) before denying the trial and stays retryable if that teardown fails.
  `POST /stripe` (`stripe.controller.ts`) is a **deprecated alias** kept for
  dashboards configured before the payments domain; remove once every deployment has
  re-pointed its Stripe webhook.
  **Required Stripe webhook events** (keep in sync with `StripePaymentsAdapter.receiveWebhook`
  and `docs/operations-guide/subscriptions.md`): `customer.subscription.created`,
  `customer.subscription.updated`, `customer.subscription.deleted`,
  `customer.subscription.trial_will_end`, `invoice.upcoming`,
  `invoice.payment_succeeded`, `invoice.payment_failed`, `charge.refunded`, and
  `charge.dispute.created`.
- **Refunds, chargebacks, and operator alerts:** `StripePaymentsAdapter` translates
  `charge.refunded` → `payment.refunded` (`fullRefund` distinguishes full from partial) and
  `charge.dispute.created` → `payment.disputed`; both resolve ownership through the charge's
  invoice subscription or payment intent and return `skipRecord` for another app's charge on a
  shared Stripe customer. They also carry the charge's paid subscription id and an add-on flag
  (resolved through the same charge → invoice/payment-intent → subscription path; an unresolved
  subscription is omitted). In `PaymentsService.applyEvent`, a **full refund** or an **opened
  dispute** immediately cancels the provider subscription (`cancelNow`) and tears down the local
  row before alerting **only when** the charge's paid subscription is the live base subscription
  (`providerSubscriptionRef` matches `Subscription.providerSubscriptionRef` and `isAddon` is not
  true); a partial refund, an add-on charge, a cancelled duplicate or replaced subscription's
  charge, or a charge whose subscription cannot be resolved only alerts an operator and leaves the
  live plan untouched. A `payment.refunded` event first checks the
  durable `PaymentRefundDecision` recorded by the operator HTTP refund path for that
  `(provider, chargeId)`: `cancelSubscription: false` suppresses automatic revocation (the alert
  and audit still record the operator's keep-active choice), and a completed default-path
  cancellation is recognized so the alert reports it as already cancelled rather than left
  active; a delayed webhook only finishes local teardown when the live row matches the recorded
  cancelled subscription identity (including the purchase identifier for legacy rows whose vendor
  ref was null), leaving a later resubscription untouched. Every refund/dispute
  event logs a warning, writes a `billing.charge.refunded` /
  `billing.charge.disputed` audit row when the org resolves, and emails
  `ADMIN_NOTIFICATIONS_EMAIL` when set. Cancelling a duplicate subscription from a second
  completed checkout goes through the same operator alert (`billing.subscription.duplicate_cancelled`
  audit row with the duplicate and stored subscription refs) because the duplicate's first charge
  was already taken and needs operator review/refund. If vendor cancellation throws, the alert is sent and the
  error is rethrown so the webhook stays retryable. The operator refund HTTP path follows the
  same immediate-revocation policy by default and records that decision before returning (see
  the operator-only billing actions above).
- **Billing API:** `apps/backend/src/api/routes/billing.controller.ts` —
  `@Controller('/billing')`: `GET /config` (deployment + org payment config for the UI, incl. `org.lockedTo`),
  `GET /` (current billing), `GET /check/:id?ref=`, `GET /check-discount`,
  `POST /apply-discount`, `POST /finish-trial`, `GET /is-trial-finished`, `POST /embedded`,
  `POST /subscribe`, `GET /portal`, `POST /cancel`, `POST /resume`, `POST /cancellation-feedback`, `POST /prorate`, `POST /lifetime`,
  `POST /native/verify` (store purchase handover), plan-change/addon endpoints. Operations the
  org's provider cannot do answer **400 `{ code: 'PAYMENTS_UNSUPPORTED', provider, operation }`**
  (`PaymentsUnsupportedOperationFilter`). `POST /finish-trial` returns `{ finish: true }` only
  after the provider update succeeds, or at once, without a provider call, when the org is no
  longer trialing; missing configuration/customer, unsupported providers and provider failures
  propagate as 4xx/5xx instead of being acknowledged. Every mutation requires `billing:manage`;
  billing-state reads require `billing:read`, while charge history and the payment portal
  (`GET /portal`) remain `billing:manage` — the portal session can cancel the plan, change the
  card, and list invoices. See `billing.controller.plan-change.spec.ts` for the deferred-downgrade
  (`pendingTier`) contract and `billing.controller.rbac.spec.ts` for route-permission coverage.
- **Operator-only billing actions:** `POST /billing/add-subscription` (manual plan grant) and
  `POST /billing/refund-charges` are **not tenant self-service**. Both carry `SuperAdminGuard`
  plus an explicit `isSuperAdmin` check in the handler, on top of `billing:manage` RBAC.
  `billing:manage` only proves the caller owns the org; plan grants and refunds require
  `User.isSuperAdmin` (the separate admin app authenticates with the super-admin JWT in the
  custom `auth` header). Never re-open these by removing the guard or relying on RBAC alone.
  Regression: `billing.controller.operator-only.spec.ts`.
  `POST /billing/refund-charges` takes `{ chargeIds, cancelSubscription? }`; `cancelSubscription`
  defaults to `true` so a successful refund immediately calls the adapter's `cancelNow` and tears
  down the local subscription (a vendor cancellation failure reports a 400 with the partial
  outcome, since the refund itself already succeeded). Pass `cancelSubscription: false` only for a
  goodwill/partial refund that should leave the subscription active. Response:
  `{ refunded, failed, cancelled }`.
- **Usage read:** `GET /dashboard/usage` (`dashboard.controller.ts`), consumed by
  `apps/frontend/src/components/settings/subscription/use-subscription.ts`
  (`USAGE_KEY = '/dashboard/usage'`; subscription from `GET /billing/`).
- **Manual limit overrides (super-admin, backend-only):** `PATCH
  /admin/orgs/:orgId/limit-overrides`, body `{ overrides: { <limitKey>: number|null } }` — a
  number sets, `null` clears, absent leaves. Keys are the 8 `OVERRIDABLE_LIMIT_KEYS` in
  `effective.limits.ts`; `analytics_retention_days` and booleans are deliberately rejected.
  Consumed by the separate admin app with the super-admin JWT in the custom `auth` header
  (CSRF skipped for header auth; no API-key path). Must stay registered in the
  `authenticatedController` array in `api.module.ts`. No frontend in this repo.
- **Lifetime-code minting (super-admin, backend-only):** `POST /admin/lifetime-codes`, body
  `{ count?: number }` (1–10000, default 1) returns `{ codes, count }`. `AdminLifetimeCodesController`
  carries class-level `SuperAdminGuard` plus an explicit `isSuperAdmin` check, so tenants cannot
  mint. The minted `v2:` code is redeemed by the org at `POST /billing/lifetime`
  (`billing:manage`); only minting is operator-only. Must stay in `authenticatedController`.

## First-purchase paywall (workspace gate)

With billing on, a user can register, join, and log in, but a workspace with no
live plan is gated behind `FirstBillingComponent` (the plan picker) until it has
one. No app route or setup is usable before that. The rule lives in:

- `GET /user/self` returns **`hasLivePlan`**: `true` whenever billing is off,
  and otherwise whether the org has a live `Subscription` row
  (`isSubscriptionLive` — active, in dunning grace, or within the `cancelAt`
  slack). Do not key the paywall on `tier`: the server still returns `STARTER`
  as the tier fallback for an org without a plan so the existing quota gates and
  the publish-time plan check keep working. Those server-side fallbacks are
  intentionally unchanged.
- `LayoutComponent` (and `SetupShell`, so onboarding cannot bypass it) renders
  the gate when `billingEnabled && isGeneral && !user.hasLivePlan`. It runs
  before the incomplete-setup redirect so a newly registered owner lands on the
  plan picker, not `/setup`.
- The gate must not block logout, the organization switcher, accepting an invite
  into another organization (the proxy's `?org=` join runs before the shell),
  leaving the organization, account deletion, email verification, or the
  billing/checkout routes themselves. `/billing`, `/settings/subscription`, and
  the self-scoped `/user/me` account area are exempt from the shell gate; logout,
  the org switcher, and leave-organization are controls inside the gate.
- Only a member with `billing:manage` gets the plan picker/checkout. A member
  without it sees the ask-an-owner notice instead. The gate reads and clears the
  `signup_plan` localStorage handoff written by `/auth?plan=…` so the signup
  plan is preselected.

## Frontend surfaces

- Pages: `apps/frontend/src/app/(app)/(site)/billing/` (checkout flow),
  `apps/frontend/src/app/(app)/(site)/settings/subscription/` (manage panel).
- Components: `apps/frontend/src/components/billing/` (`billing.component.tsx`,
  `main.billing.component.tsx`, `first.billing.component.tsx`, `embedded.billing.tsx`,
  `finish.trial.tsx`, `lifetime.deal.tsx`, `faq.component.tsx`),
  `apps/frontend/src/components/settings/subscription/` (`subscription.panel.tsx`,
  `use-subscription.ts`).
- Gating UI: `useVariables().billingEnabled`; `top.menu.tsx` hides `requireBilling` items
  when billing is off. Management controls use `usePermissions()` and hide after permissions resolve
  without `billing:manage`, while billing-state reads remain visible to `billing:read` roles. The 402
  body `{section, action}` is what upgrade prompts key on.

## Key rules

- **The in-app UI uses the session-authenticated API, never `/public/v1` outside
  `/public/v1/analytics/*`.** Public routes are gated on the API entitlement and exist for
  API-key/OAuth integrations, so a Starter org would get 402 from its own UI. Post status
  changes use `PUT /posts/:id/status` (`PostsController`), not `PUT /public/v1/posts/:id/status`.
  The dashboard's analytics reads and writes (alert rules, share, anomaly dismiss, refresh)
  stay on `/public/v1/analytics/*`, which carries no API policy.
- **Lifetime codes are single-use in the database, not just the read path.** `UsedCodes.code`
  is unique (migration `20261211120000_used_codes_unique_code`). `PaymentsService.lifetimeDeal`
  reserves the code, upserts the subscription, and updates the org in **one transaction**; a
  concurrent redemption loses the insert with P2002, its transaction rolls back, and it returns
  `{ success: false }`. Keep the reservation insert inside that transaction — a pre-check alone
  is a TOCTOU race.
- **A redeemed lifetime code is a permanent tombstone.** `RedeemedLifetimeCode` has no
  organization link (migration `20261220000004_redeemed_lifetime_code`), so it outlives the
  redeeming org; `SubscriptionRepository.getCode` reads it after `UsedCodes`. Every redemption
  writes its tombstone in the same transaction as the grant. Do not delete these rows or make
  them org-scoped — a missing tombstone is what lets a deleted org's code be redeemed again.
- **`UsedCodes` is the legacy-visible receipt.** v1.7.0 replicas check only `UsedCodes`, so
  migration `20261220000026_lifetime_code_legacy_receipt` makes `UsedCodes.orgId` nullable,
  backfills `RedeemedLifetimeCode` from existing receipts, and installs triggers that turn a direct
  or cascaded delete of an attached receipt into a detach (`orgId` -> NULL) and mirror every
  `UsedCodes` insert into `RedeemedLifetimeCode` (`ON CONFLICT DO NOTHING`). Organization/account
  teardown detaches `UsedCodes` rather than deleting it so old replicas still see the code used.
  Only clean up detached rows after all v1.7.0 replicas are drained, and keep the permanent
  tombstones (backfill from `UsedCodes` with `ON CONFLICT DO NOTHING` before deleting
  `orgId IS NULL` rows; the cleanup SQL is in `docs/operations-guide/upgrading.md`).
- **To gate a new route:** add `@CheckPolicies([AuthorizationActions.X, Sections.Y])`. If
  the limit is a new dimension, extend `PlanInterface` + all four tiers in `pricing.ts`
  and add the counting branch in `PermissionsService.check`. Mutations usually also need
  `@RequirePermission` (RBAC) — the gates are complementary, not alternatives.
- **Public API (`/public/v1/*`):** every route carries a **non-read** API policy
  (`@CheckPolicies([AuthorizationActions.Create, Sections.API])`) so API-key/OAuth callers
  cannot bypass the plan entitlement through the read-only analytics parity. API key
  creation/rotation (`/user/api-keys`) uses the same policy; listing and revoking keys stay
  available. The analytics surface is the documented exception for **reads** because the
  dashboard consumes it on Starter orgs: its **mutations** carry
  `@CheckIntegratorPolicies([AuthorizationActions.Create, Sections.API])`, which binds
  API-key/OAuth callers only, so a Starter integrator gets 402 while the dashboard stays
  ungated.
- **To gate non-HTTP work** (agent tools, MCP, Inngest activities): check
  `billingEnabled()` first (billing-off = allow/self-host behavior), then enforce via
  `SubscriptionService.getCreditsFrom`/`recordCredit`, the shared `checkAssistantAccess` helper for
  assistant surfaces, or the relevant count — mirror the existing early-return pattern.
- Never bypass the 402 path for super-admins, tests of "paid" behavior, or internal
  callers; the sanctioned bypass is configuring no payment provider (self-host).
- Webhook changes live in the provider adapter's `receiveWebhook` (vendor payload →
  `NormalizedPaymentEvent`) and `PaymentsService.applyEvent` (DB transition); keep the
  `PaymentEvent` idempotency contract (atomically claim with a lease before side effects;
  a duplicate of an in-flight claim gets a retryable 409, an expired lease is taken over,
  a failed apply releases the claim so redelivery retries, and once apply commits the
  durable `appliedAt` marker makes a completion failure redeliver to completion only —
  never replay the apply; per-effect pending-intent/completed markers in `PaymentEventEffect`
  keep tracking, notifications and vendor transitions at-most-once across crashes or
  marker-write failures, while a thrown effect failure discards its pending intent so
  redelivery retries it). The Stripe
  adapter keeps the `metadata.service === 'postmill'` filter and its metadata keys — they are a
  wire contract with live subscriptions. Invoice objects carry no metadata, so the adapter
  resolves ownership from the retrieved subscription and ignores (`skipRecord`) any invoice whose
  subscription is not `postmill`-tagged — another app can share the Stripe customer. Billing
  history (`listCharges`), the discount check, and refunds apply the same ownership rule to
  charges, resolving a charge's invoice subscription or payment intent so another app's charges
  on a shared customer are never listed, counted, or refunded.
- **Undoing a pending downgrade is vendor-first:** `POST /billing/change-plan` with the
  current tier triggers `direction: 'undo'` when `pendingTier` is set. The adapter restores the
  current tier's price with no proration and deletes its pending marker; only then does the
  orchestrator clear `Subscription.pendingTier`. A PayPal approval redirect is not approval yet:
  it records the undo as `pendingApprovalTier`/`pendingApprovalPeriod` and keeps `pendingTier`
  until the verified approval snapshot restores the paid plan (clearing both markers); a portal
  or pending response keeps it. Undo never changes a scheduled cancellation.
- Plan-limit semantics live in exactly two places: `pricing.ts` (numbers) and
  `permissions.service.ts` (enforcement). Frontend plan copy derives from these — do not
  hardcode limits in components.
- **Pending-change commits are vendor-first and retryable:** on `payment.succeeded`,
  `PaymentsService` calls `commitPendingTier` (when a tier is pending) before applying and
  clearing the local `pendingTier`/`pendingPeriod`; `modifySubscriptionByOrg` persists the
  approved tier, channel cap and billing period together. A vendor failure therefore leaves the
  marker in place so webhook redelivery finishes the transition; the Stripe adapter unsets
  `metadata.pendingTier` on commit so a later snapshot cannot resurrect the committed downgrade.
  A PayPal approval snapshot keeps the paid tier and period until this renewal payment, and an
  unapproved/abandoned `pendingApprovalTier` is ignored by `payment.succeeded`.
- Metered actions must record credits **after** confirmed completion (see the
  `video_export` charge in `MediaJobsActivity.processRenderJob` — a plain insert, never
  wrapped in an interactive transaction that a long render would outlive).
- **Every classic media route answers a budget refusal with 429.** `MediaController`
  (`/media/*`) attaches `MediaBudgetFilter` alongside `MediaCapabilityFilter`:
  `AiMediaService` admits through `BudgetService.checkBudget('media', org, provider)` before
  its per-adapter try/catch, so the typed `BudgetExceeded` leaves the service method. The
  filter keeps that refusal a 429 `BudgetExceeded` envelope instead of letting the global
  `SentryReportFilter` treat it as an unexpected error (500 + Sentry issue). Any new media
  tool route on that controller inherits the mapping; do not wrap the admission call in the
  per-adapter `try` — it must fail the whole request, not fall through to the next provider.
- **Synchronous media results survive a job-history write failure.** Once a synchronous
  adapter returns and `_persistJob` has charged, a failed `AIMediaJob` row write is logged
  and the result is returned. It must not fall through to the next provider — that would
  discard the result and charge the org again for the same request.
- **Media async jobs are charged only after the provider accepts the submission.**
  `AiMediaService._startAsyncJob` creates the pending job, submits to the provider,
  attaches the provider job reference, and only then charges the cost ledger/budget and
  writes `AIMediaJob.costUsd`. The cost-row mirror is best-effort: a failure is logged with
  a sanitized warning and the accepted tracked job is still returned, so it stays pollable
  and never needs a second paid submission. A rejected candidate is failed without
  charging, so each fallback attempt cannot debit the org for work the provider did not
  accept — and an all-failed run has zero net spend.
- **Reverse async media spend when the accepted job fails or times out.**
  `MediaJobLifecycleService.failJob` posts a compensating negative `AISpendLog` row
  (`BudgetService.creditSpend`) for an accepted job that never produced an artifact.
  Reversal is keyed to the job's charge row (`media-charge-<jobId>`): if no such row
  exists — the job was never charged, or the ledger write failed — nothing is credited.
  The refund row's deterministic id (`media-refund-<jobId>`) makes a webhook replay or
  sweep re-run a no-op, so a job is reversed at most once. The refund is dated to the
  charge (`createdAt` copied from `media-charge-<jobId>`), so it nets out inside the
  same daily and monthly cap windows instead of freeing headroom on a later day. A
  storage failure *after* the provider completed keeps the charge — the provider did
  the work.
- **Video edit jobs follow the same submit-then-charge order.**
  `AiMediaService.upscaleVideo` / `removeVideoBackground` create the pending `AIMediaJob`
  before calling the provider, attach the provider reference immediately after acceptance,
  and then charge and best-effort write `AIMediaJob.costUsd`. A failure creating the job
  or attaching the provider reference is terminal for that request — it never falls
  through and submits (and charges) a second provider.
- **Every descriptor studio is budget-gated and charged like the other media paths.**
  `ReplicateRunnerService` admits every sync/async run through
  `BudgetService.checkBudget('media', org, 'replicate')` before touching the provider, so an
  exhausted org or Replicate cap refuses the run (429 `org_budget_exceeded` /
  `provider_budget_exceeded`). It records the estimated spend only once the provider accepts
  (async) or returns a result (sync), writing the charge under `media-charge-<jobId>` for
  jobs that can later fail and be reversed. Models outside the price table fall back to the
  media facade's conservative per-operation estimate, so an unpriced community model still
  reserves and records spend. Async runs attach the provider prediction reference before the
  charge/cost writes, and `AIMediaJob.costUsd` is written best-effort only after that spend
  row exists — a failed cost-row mirror is logged with a sanitized warning without rejecting
  the accepted run, so a rejected submission stays uncharged and the reversal path leaves the
  ledger untouched. When persisting the provider reference fails after Replicate accepted the
  prediction (async attach or the sync pending-job create), the runner retries idempotently;
  if it still cannot persist, it records the accepted charge, terminates an existing local job
  with `reverseSpend: false` (or throws with the prediction id for reconciliation when no row
  can exist), and keeps the admission lease only when the charge itself could not be written. The generic descriptor-driven studio route
  (`POST /media/studio/:provider/generate` → `MediaStudioService.generate`) applies the same
  admission/charge/reversal contract to **every** provider studio (Replicate, Runway, Luma,
  MiniMax, Kling, …): Replicate uses its exact price table, the rest use the media facade's
  per-operation estimate. A storage failure after provider completion keeps the charge, and a
  refusal on this route answers the same 429 envelope as the dedicated Replicate routes.
- **Bespoke Deepgram transcription is budget-gated too.** `DeepgramService.transcribe`
  admits through `BudgetService.checkBudget('media', org, 'deepgram')` with the media
  facade's `stt` estimate before reading the source or calling the provider, and records
  the spend only after Deepgram returns a transcript. The later saved `stt` job carries
  the same estimate in `AIMediaJob.costUsd` (job metadata only — the charge already
  happened at transcription time, so saving writes no second spend row). A refusal
  answers the same 429 `BudgetExceeded` envelope as the other media routes; a failed
  provider call is not charged.
- **Bespoke HeyGen Studio runs are budget-gated too.** `HeyGenService` admits avatar/video,
  talking photo, voiceover and each translation language through
  `BudgetService.checkBudget('media', org, 'heygen')` with the media facade's per-operation
  estimate before creating the job or calling HeyGen — including before the talking-photo
  asset upload. It charges only after HeyGen accepts the submission, under
  `media-charge-<jobId>`, and writes `AIMediaJob.costUsd`; a rejected submission stays
  uncharged and the lifecycle reverses a charged job that later fails. A refusal answers the
  same 429 `BudgetExceeded` envelope as the other media routes. A translation batch admits
  each language separately: if the cap is reached mid-batch the accepted jobs stay and the
  response's `refusedLanguages` lists every skipped language so the Studio can report the
  actual started count.
- **Downgrade pruning targets effective limits** — `_pruneToPlanLimits`
  (`subscription.service.ts`) prunes channels/seats to plan + surviving add-on packs +
  overrides, not to the bare plan: add-ons survive a downgrade. Seat pruning never disables
  owners and re-checks `roleId`/`disabled` in the disable write, so a membership promoted to
  owner after the candidate read stays enabled.
- **Operator plan grants cancel the vendor first** — `POST /billing/add-subscription` goes
  through `PaymentsService.grantSubscription`, not a bare DB rewrite. When the org is bound to
  a vendor with a live (or still-dunning) subscription, the orchestrator reads the vendor state
  and calls the adapter's `cancelNow` before rebinding the org to `manual`; if the provider
  cannot cancel (or the call fails), the grant is refused with a clear 400. For an App Store or
  Google Play subscription the customer cancels it in their store settings, and the grant
  succeeds once it has expired — auto-renew off still counts as live until then. When the vendor
  confirms the subscription is already canceled or absent (for example a missed
  `customer.subscription.deleted` webhook left a live-looking local row), the orchestrator logs a
  warning and lets the grant proceed; the grant's row upsert overwrites the stale row in place,
  with no Starter teardown. Genuine vendor auth/network failures still refuse it. An unbound org
  makes no vendor call. This is what stops a post-grant Stripe/PayPal subscription from
  continuing to charge a customer whose ref Postmill no longer tracks. Every successful grant
  also writes one non-fatal `billing.subscription.granted` audit row with the operator id, the new
  tier, the previous tier/vendor, and the vendor subscription that was cancelled (if any); a
  refused grant writes none. The audit row is the durable record of who granted a plan now that
  `Organization.paymentId` only holds the org-scoped `manual:<orgId>` ref. A grant to an org with a
  lifetime plan is refused with a 400 before any vendor read or write — a lifetime row cannot be
  modified, so the grant would rebind the org without changing its plan.
- **Organization/account erasure cancels a vendor-billed subscription first.**
  `PaymentsService.prepareOrganizationDeletion` preflights every organization an erasure will
  remove (provider, customer ref, and — when the adapter supports it — the live vendor state,
  with the same row-based dunning fallback as the plan grant; a canceled/absent vendor state
  needs no vendor write, a lookup failure refuses). Only after every target preflights does
  `cancelPreparedOrganizationDeletion` call the adapter's `cancelNow` (base plan and add-ons),
  outside the Prisma teardown transaction and before any rows are removed. Manual and lifetime
  rows have no vendor subscription and still delete. Account deletion first writes durable
  `OrganizationDeletionIntent` claims under the membership/owner locks, and membership admission
  refuses organizations with a pending claim, so a concurrent join cannot preserve an
  organization whose vendor subscription was already cancelled. An unconfirmed claim expires
  after 15 minutes so a crash between claiming and cancelling cannot block joins forever; a claim
  with a recorded vendor cancellation stays until the erasure completes, except that it is
  released automatically when the organization has a live subscription with a binding different
  from the cancelled row snapshot recorded on the intent (a resubscription or plan grant) — the
  just-cancelled local row left for teardown does not release it — and can be released by an
  operator via `DELETE /admin/orgs/:orgId/deletion-claim`.
  The cancellation outcome stays on the intent until the local teardown commits (the organization
  delete cascades it); if the
  local transaction fails after a vendor cancellation, the error tells the caller to retry and
  the intent records the failure so the retry finishes the erasure rather than leaving a
  surviving organization with a cancelled subscription.
- **A failed local grant after vendor cancellation is recoverable.** `grantSubscription` persists
  a `SubscriptionGrantIntent` with the previous binding/plan snapshot before calling `cancelNow`,
  marks the vendor cancellation outcome on it, and clears it only after `addSubscription` succeeds.
  The manual org binding is written inside the subscription upsert transaction, so a failed write
  leaves the old binding and row intact; the persisted intent records the failure and a retry
  reconciles it by re-checking vendor state, cancelling any new live subscription under the same
  customer ref, and finishing the grant. Rewriting an intent for a new snapshot clears the prior
  cancellation marker so a stale row cannot cause a live subscription to be skipped.
- **Billing mutation errors are translated client-side.** Never toast `body.message` — it is
  English-only Nest text. `billingErrorMessage` (`components/billing/billing-error.ts`) logs the
  server message and returns translated copy, selecting a specific message from a stable server
  `code` (e.g. `PAYMENTS_UNSUPPORTED`) when one is known.
- **Manual grants address the org by id, never by a shared customer ref.** An operator can
  grant several orgs, so `addSubscription` binds `manual:<orgId>` and
  `createOrUpdateSubscription` hands the known `org` id to `modifySubscription`; pruning
  then targets that id. The `20261220000022_manual_org_customer_ids` migration rewrites
  pre-existing manual `paymentId` values (which held the granting user's id) to the same
  org-unique form.
- **Add-ons require an existing non-manual subscription** — organizations with no `Subscription` row and lifetime/manual grants have no base vendor subscription for add-on items to ride on. The frontend hides the section and the backend rejects the purchase, so an add-on can never be created without a local row to hold its `extra*` capacity. `POST /billing/addons` accepts `packs` from 1 through `MAX_ADDON_PACKS` (1000); above that is a 400.
- **Add-on decreases prune immediately and use provider-appropriate proration.** Every `syncAddonQuantities` pass calls `SubscriptionService.pruneToPlanLimits` after writing the `extra*` values (it is idempotent and re-reads stored extras, so a retry after a partial failure converges) so excess channels and members are disabled to the new effective limits right away instead of waiting for a base-plan event. A `past_due` add-on (reported by the provider's optional `listPastDueAddonTypes`) is in dunning: its column is left untouched in the update payload and the preserved column remains in the stored extras, so a failed renewal or a declined up-front increase keeps the previously paid packs and pruning disables nothing for that add-on. When that add-on is finally cancelled — or when an active add-on's quantity is explicitly lowered — the sync writes the lower quantity and pruning disables excess capacity. Pruning applies the same liveness rule as every entitlement gate: a lapsed subscription row prunes to STARTER with no add-ons or overrides. Stripe `upsertAddon` invoices an increase up front (`proration_behavior: 'always_invoice'`) and applies a decrease with no proration (`proration_behavior: 'none'`): the lower quantity takes effect immediately without issuing a credit for the unused time, so packs cannot be raised, consumed and lowered for a subsequent invoice credit.
- **Cancelling an add-on never creates a vendor customer.** `cancelAddon` uses only the
  org's existing customer ref; an org with none (never subscribed, manual/lifetime grant)
  is a no-op `{ ok: true }` and the provider is not called.
- **Manual/lifetime rows are not in-place upgrade targets.** `startCheckout` treats only a
  `provider = 'manual'` admin-granted row as a first purchase and starts a fresh vendor checkout;
  lifetime rows (`isLifetime`) are refused with a **400** before binding the provider, creating a
  customer, or making any vendor call. Only a row billed by the resolved provider takes the
  in-place `changePlan` path, and that path requires an existing customer ref (it never mints one).
  Vendor cancellation (`deleteSubscriptionByCustomerId`) filters on `isLifetime: false`, so a
  lifetime row is left in place.
- **Every existing-subscription plan selection is rank-aware** — both
  `POST /billing/subscribe` (the `/billing` page) and `POST /billing/change-plan`
  (Settings) defer lower tiers through `pendingTier` to the renewal payment; only
  upgrades (and same-tier monthly↔yearly switches) take the immediate, prorated path on
  providers that can apply them. PayPal revisions (upgrade, downgrade and period changes) are
  approval-gated: the adapter redirects to PayPal and the orchestrator stores only
  `pendingApprovalTier`/`pendingApprovalPeriod`; the verified approval snapshot promotes that
  target to `pendingTier`/`pendingPeriod` while keeping the paid tier and period until the next
  `payment.succeeded`. `POST /billing/prorate` quotes nothing for a downgrade. A deferred
  downgrade keeps the current billing period, so `/billing/subscribe` refuses a simultaneous
  period change with a 400 until the downgrade lands. On `/billing/subscribe` a past-due
  subscription keeps the upgrade path, so the vendor answers with its payment-update
  portal instead of failing the downgrade.
- **A scheduled cancellation freezes add-ons.** While `Subscription.cancelAt` is set the UI hides
  the add-on section and `POST /billing/addons` refuses with **409** — changing an add-on resumes
  the vendor item (Stripe `upsertAddon` sends `cancel_at_period_end: false`) and would bill past the
  date the customer asked to stop. Resuming the subscription restores add-on changes. Stripe
  `upsertAddon` also refuses when the vendor base is cancelling (`cancel_at_period_end`/`cancel_at`),
  because `cancelAt` can lag a portal cancel.
- **Lifetime codes are operator-minted, tenant-redeemed:** only a super-admin can call
  `POST /admin/lifetime-codes`; org members with `billing:manage` redeem at
  `POST /billing/lifetime`. Never move minting under an org-scoped route.
- **Plan changes never resume a cancelled subscription.** Both Stripe plan-change branches
  (immediate upgrade and deferred downgrade) omit `cancel_at_period_end`, so a scheduled
  cancellation survives the price/metadata update. Resuming is the explicit `/billing/resume`
  action only; while `cancelAt` is set the subscription panel hides the plan selector and
  `/billing` hides every plan-change purchase button (and its proration estimate), so the
  customer resumes first.
- **Add-on mutations are serialized per organization + type** (`PaymentsService._withAddonLock`:
  in-process FIFO + Redis, bounded wait → 409). Never call `upsertAddon`/`cancelAddon` outside
  that lock: two concurrent first purchases would each create a recurring vendor subscription.
  Stripe creates also carry an idempotency key. Duplicate add-on subscriptions left by the old
  race are never cancelled automatically — an operator reconciles them and any refund. A first
  Stripe add-on create inherits the base subscription's `default_payment_method` (Checkout can
  leave the card on the base subscription rather than the customer default), and an add-on
  subscription that does not land `active` raises an error instead of returning `{ ok: true }`
  and granting nothing.
- **Scheduled cancellations** (`Subscription.cancelAt`) are informational for providers with
  `periodEndCancel: true` (Stripe keeps the vendor subscription alive and sends the terminal
  webhook). For providers without it the row stays and the Inngest cron
  `payments-expire-canceled` tears it down after `cancelAt` (Stripe/manual rows are excluded from that query).
  A PayPal mid-period `subscription.canceled` event (marked `preservePaidTime`) for the same
  provider ref does not tear down a row that already has a future `cancelAt`: it is recorded and
  left for that cron. Refund/void/revoke/delete cancellations from every provider still tear down
  immediately.
  The sweep stamps `Subscription.expiryCheckedAt` on every row it visits and orders never-checked
  rows first, then oldest-checked, so a row that cannot be torn down rotates through the capped
  batch instead of blocking newer expired rows.
  A null-to-set `cancelAt` transition sends one localized transactional email to each active owner;
  duplicate snapshots and resume do not renotify. Delivery is non-fatal and billing-off sends nothing.
- **Cancel, resume, downgrade and proration preview never create a vendor customer.** They use the
  org's existing customer ref. Without one, cancel, resume and downgrade return 400 (`No payment
  customer found for this organization`) and proration preview returns `{ price: 0 }`. None of them
  calls the provider's `ensureCustomer`.
- **Price-env changes grandfather:** a new `ADDON_*_PRICE_CENTS` value creates a new Stripe
  Price for new purchases only; existing add-on subscriptions keep the old price (migrating
  them is a manual Stripe operation). The same env value must feed both the Stripe price
  lookup and price creation, or every call find-mismatches and recreates.
- **`NEXT_PUBLIC_ADDON_*` mirrors are build-time** — changing a backend `ADDON_*` without
  rebuilding the frontend with matching mirrors leaves the UI showing stale pack
  sizes/prices. Never call `addonPackSize()`/`addonPriceCents()` client-side.
