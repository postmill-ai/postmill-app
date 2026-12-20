# Architecture

This document describes the architecture of Postmill for developers contributing to the codebase or building on its APIs.

## Monorepo layout

Postmill is a PNPM monorepo. Shared tooling lives in the root `package.json`; feature-specific code lives in workspace packages under `apps/` and `libraries/`.

```
postmill-app/
├── apps/
│   ├── backend/        # NestJS REST API + Inngest job handler
│   ├── frontend/       # Next.js App Router (port 4200)
│   ├── extension/      # Browser extension
│   ├── commands/       # CLI commands
│   └── sdk/            # Published Node.js SDK
├── libraries/
│   ├── nestjs-libraries/       # Prisma, repositories, business logic
│   ├── helpers/                # Shared utilities, useFetch hook
│   ├── react-shared-libraries/ # Shared React components
│   └── providers/              # Provider kernel + per-provider packages
└── docs/                       # VitePress documentation site
```

### Apps

| App | Stack | Purpose |
|-----|-------|---------|
| `backend` | NestJS REST API | Thin controllers + module wiring. Real logic lives in `nestjs-libraries`. Serves the Inngest handler at `/api/inngest`. |
| `frontend` | Next.js App Router, React, Tailwind 4 | User-facing web app on port `4200`. |
| `extension` | Browser extension | Chrome extension for cross-platform posting. |
| `commands` | CLI | Command-line operations. |
| `sdk` | Node.js (published) | `@postmill-ai/postmill-sdk` for third-party integrations. |

### Libraries

| Library | Purpose |
|---------|---------|
| `nestjs-libraries` | Prisma schema, repositories, services, integrations, AI layer, analytics, encryption, upload adapters. |
| `helpers` | Shared utilities including `useFetch` (SWR wrapper), auth helpers, decorators (`@Plug`, `@PostPlug`). |
| `react-shared-libraries` | Shared React components used across frontend surfaces. |
| `providers` | Provider kernel (`libraries/providers/kernel`) plus one workspace package per provider. |

## Backend layering

The backend enforces strict layering. **No shortcuts.** Only repositories touch Prisma.

```
Controller → Service → Repository
Controller → Manager → Service → Repository  (when a manager is involved)
```

- **Controllers** (`apps/backend/src/api/routes/`) handle HTTP, auth guards, validation, and delegate to services. Controllers are **thin** — no business logic.
- **Services** (`libraries/nestjs-libraries/src/database/prisma/<domain>/`) contain business logic. A service must go through another domain's **service**, not its repository.
- **Repositories** are the only layer that calls Prisma directly.
- **Managers** (`libraries/nestjs-libraries/src/integrations/`, `libraries/nestjs-libraries/src/ai/`) coordinate cross-cutting concerns.

Public API (v1) routes live in `apps/backend/src/public-api/routes/v1/` and are API-key authenticated.

See [Backend Conventions](./backend-conventions.md) for the full layering rules and sanctioned exceptions.

## Provider kernel

All provider domains resolve through a single **`ProviderKernel`** (`libraries/providers/kernel`). A provider is addressed as an identity triple: `domain/providerId@version` (for example, `ai/openai@v1` or `social/linkedin@v1`).

### Domains

The kernel supports eleven provider domains:

| Domain | Examples | Stored config |
|--------|----------|---------------|
| `ai` | OpenAI, Anthropic, Google, Qwen | `AIOrgProviderConfig` |
| `media` | HeyGen, Runway, Replicate, OpenAI | `MediaProviderConfig` |
| `storage` | S3, R2, B2, IDrive E2, LOCAL | `StorageProviderConfig` |
| `shortlink` | Bitly, Dub, Short.io | `OrgShortLinkConfig` |
| `social` | X, LinkedIn, Instagram, Discord | `Integration` (connected channel) |
| `vpn` | NordVPN, custom SOCKS5/HTTP proxy | `OrgVpnConfig` |
| `contentpack` | Magnific, Vecteezy, Adobe Stock | `ContentPackConfig` |
| `email` | Resend, SendGrid, Mailgun | `EmailLog` + env bootstrap |
| `auth` | LOCAL, Google, GitHub, OIDC | `AuthProviderConfig` |
| `comms` | Slack, Discord, Telegram, Matrix | `CommsProviderConfig` |
| `payments` | Stripe, PayPal, App Store, Google Play | env-configured; `Organization.paymentProvider` / `Subscription.provider` |

### Version lifecycle

Each provider version has one of four statuses:

| Status | Meaning |
|--------|---------|
| `preview` | Early access; must be explicitly opted into. |
| `active` | Default resolution target. |
| `deprecated` | Rejects new config rows; in-place updates of already-pinned rows are allowed. |
| `retired` | Returns `410 Gone`; no reads or writes. |

### Resolution

`ProviderResolutionService` (`libraries/nestjs-libraries/src/providers/provider-resolution.service.ts`) is the sole resolution path. It wraps every resolved capability in a telemetry proxy, caches instances by `(domain/providerId@version, orgId, credential-fingerprint)`, and records per-version health counters in the kernel. Config-mutation services must call `invalidate()` after credential changes so the next resolve rebuilds the adapter with fresh credentials.

### Catalog and health APIs

- `GET /providers/catalog?domain=` — authenticated catalog of registered providers. Unknown `?domain=` returns `400`.
- `GET /admin/providers/health?domain=` — super-admin per-version health counters.

See [Provider Framework](./provider-framework.md) and [Provider Versions](./provider-versions.md) for more detail.

## Frontend conventions

- **Next.js App Router**: Pages in `apps/frontend/src/app/(app)/(site)/`.
- **Data fetching**: Every API call uses **SWR** through the `useFetch` hook from `libraries/helpers/src/utils/custom.fetch.tsx`. Each SWR call must be its **own hook** per `react-hooks/rules-of-hooks`.
- **Styling**: Tailwind 4 with CSS variables defined in `apps/frontend/src/app/colors.scss`. All `--color-custom*` variables are deprecated. Always check existing components before building new ones.
- **Components**: UI primitives in `apps/frontend/src/components/ui/`; feature components in `apps/frontend/src/components/`. Use the shared bespoke primitives first, then Mantine for the few primitives where bespoke would be wasteful.
- **Error boundaries**: App Router segment boundaries ship `error.tsx` + `not-found.tsx`; the `/media/*` canvas studios are wrapped in `StudioErrorBoundary`.

See [Frontend Conventions](./frontend-conventions.md) for the full policy.

## How a post gets published

1. User creates a post in the composer. A **preflight** validation (`POST /posts/preflight`) checks content, media, and provider capabilities.
2. Post is saved to the database with a scheduled date and `state = QUEUE`.
3. At the scheduled time, the Inngest `post-publish-${taskQueue}` function (one per task queue) picks up the post, sleeps until the publish date, and calls `PostActivity`.
4. `PostActivity` resolves the provider through `IntegrationManager` and calls `provider.post()`.
5. After a successful publish:
   - **Internal plugs** (`@PostPlug`) execute (one-shot post-publish actions, e.g. "have another account repost this").
   - If `settings.firstComment` is set and the provider supports it (gated via `providerCapabilities.firstComment`), the workflow posts a first comment. This is **idempotent per occurrence** — it records `firstCommentPostedAt` plus the occurrence in `firstCommentOccurrenceDate`, so retries of the same occurrence cannot double-post while each recurrence still gets its own comment. Failure is **non-fatal** (the post stays published).
6. Webhooks fire for `post.published` events.

## How analytics works

1. An Inngest `analytics-collection` function fans out one `analytics/sync-org` event per org on a daily cron schedule.
2. Each sweep calls `AnalyticsActivity` which queries channel analytics (7-day lookback for channel metrics, 30-day lookback for per-post metrics).
3. Results are saved as daily `AnalyticsSnapshot` and `PostAnalyticsSnapshot` rows.
4. After ~18 months, `pruneAndRollupSnapshots()` rolls daily rows into complete ISO weeks: count flow metrics summed, percent flow metrics (`avg_view_percentage`, `pin_click_rate`) averaged over the week's daily rows, and stock metrics keep the week's latest value. The week containing the cutoff stays daily until it is complete.
5. Per-post snapshots are pruned after 90 days. Both windows are configurable via `ANALYTICS_DAILY_RETENTION_DAYS` and `ANALYTICS_POST_RETENTION_DAYS`.
6. The unified `/public/v1/analytics/*` endpoints serve the persisted snapshot data to the dashboard (session cookie) and API-key/OAuth clients alike.

## Background jobs (Inngest)

All scheduled and async work runs on Inngest. The backend serves the handler at `/api/inngest`. Functions are created in `apps/backend/src/inngest/functions/`; heavier domain logic lives in `libraries/nestjs-libraries/src/inngest/activities/`.

| Function | Trigger | Purpose |
|----------|---------|---------|
| `post-publish-${taskQueue}` | Event `post/publish` | Sleep until publish date, post, post thread items, first comment, webhooks, plugs. One function per task queue. While the organization is paused (`Organization.pausedAt`, `POST /posts/pause`) it stops before claiming the post; pending comments and plugs wait for the `post/resume` event. |
| `post-import-published` | Event `post/import-published` | After a social channel connects or reconnects, import up to 50 of its published posts from the last 30 days through the adapter's optional `listPublishedPosts` (rows marked `creationMethod = IMPORT`). |
| `autopost-process` | Event `autopost/process` | RSS/feed autoposting; re-enqueues itself hourly. |
| `refresh-token` | Event `integration/refresh-token` | Refresh channel OAuth tokens. Each cycle reschedules with a unique idempotency id; `integration/refresh-token/cancel` (channel delete / reconnect) stops the chain, which also terminates on a missing expiry, a `refreshNeeded` flag, or 5 failed cycles. |
| `send-email` | Event `email/send` | Send transactional email (no function-level rate limit; flood control is the 24h notification dedup at the source). |
| `digest-email-daily` / `digest-email-weekly` | Cron | Fan out one `digest/send-one` event per target (`digest-send-one` sends a single digest). |
| `agent-digest` | Cron (Mondays, opt-in via `AGENT_DIGEST_ENABLED`) | Fan out one `agent/digest-org` event per org (`agent-digest-org` runs the headless digest). |
| `analytics-backfill` | Event `analytics/backfill` | Backfill analytics for a channel or post. |
| `analytics-collection` | Cron (daily) | Fan out one `analytics/sync-org` event per org; `analytics-sync-org` invokes `analytics-sync-integration` once per channel and joins on all of them before its channel-dependent reads. |
| `comments-collection` | Cron | Fan out `comments/sync-org`; `comments-sync-org` syncs comments, dispatches webhooks, prunes, notifies. |
| `media-jobs-poll` | Cron | Poll pending external media jobs; re-enqueue stuck local renders (`media-jobs-poll-job` polls one job). |
| `media-render` | Event `media/render` | Local video render (Designer timeline + clip merge). |
| `media-design-export` | Event `media/design-export` | Build a `.pdesign` bundle export in the background (shares the render concurrency cap). |
| `media-video-thumbnail` | Event `media/video-thumbnail.generate` | Generate a poster thumbnail for a video file. |
| `org-portability-export` | Event `org/portability.export` | Stream an owner-requested organization export archive into a private spool. |
| `org-portability-import` | Event `org/portability.import` | Validate and then import an uploaded organization archive (Setup → Import); concurrency 1 per org. |
| `org-portability-expiry` | Cron (hourly) | Expire export/import jobs (completed exports 24 h after completion; active jobs only after a 24 h idle TTL) and delete their spool archives and temporary archive keys. |
| `missing-post-finder` | Cron (hourly) | Recover posts that should have published. |
| `streak-tracker` | Event `streak/start` | Streak notifications. |
| `campaign-tag-purge` | Cron | Purge tagged campaign items for ended campaigns. |
| `retention-purge` | Cron | Prune errors, notifications, uploads, traces, soft-deleted rows and other retention-bound data. |
| `payments-expire-canceled` | Cron | Daily teardown of cancelled subscriptions past their scheduled end (non-Stripe providers). |
| `payments-renewal-reminders` | Cron (daily, 03:45 UTC) | Sync missing trial/renewal dates, then send trial-ending (3 days ahead) and annual-renewal (7 days ahead) reminders for non-Stripe providers. |
| `template-store-submission` | Event `template-store/submit` | Package and upload a design submitted for sale on the template store. Required by `/health`. |
| `comms-inbound` / `comms-matrix-sync` | Event / Cron | Inbound chat-app messages; Matrix `/sync` polling. |

The full inventory with schedules is in [Inngest & Cron](../operations-guide/inngest-and-cron.md). Events are only sent when `USE_INNGEST=true`. Locally, run the Inngest dev server with `INNGEST_DEV=1`; in production, set `INNGEST_EVENT_KEY` and `INNGEST_SIGNING_KEY`.

## Cross-cutting concerns

| Concern | Implementation |
|---------|---------------|
| **SSRF protection** | All outbound HTTP on user-influenced URLs goes through `safeFetch` (validates HTTPS, validates redirects per-hop) in `libraries/nestjs-libraries/src/dtos/webhooks/safe.fetch.ts`. |
| **At-rest encryption** | `EncryptionService` (AES-256-GCM, `v2:` prefix) encrypts OAuth tokens, API keys, credentials, and Nostr keys. Falls back to deriving a key from `JWT_SECRET` if `ENCRYPTION_KEY` is unset. |
| **CSRF** | CSRF middleware on cookie-authenticated mutating routes. `NOT_SECURED` relaxes development cookie flags but does not disable HTTP CSRF; header/API-key clients are unaffected. |
| **Helmet** | HSTS (1 year, includeSubDomains, preload), `noSniff`, `referrerPolicy`, `frameguard: deny`, conservative CSP. Gated by `NOT_SECURED`. |
| **Throttling** | `ThrottlerBehindProxyGuard` applies default per-route limits. Global default: `API_LIMIT` env var (600/hour). |
| **Sentry** | `beforeSend`/`beforeBreadcrumb` scrubs auth headers, tokens, PII. OpenAI capture disabled (`recordInputs: false`). Optional Epure mirroring (`EPURE_DSN` / `NEXT_PUBLIC_EPURE_DSN`) rides the Sentry multiplexed transport and receives only scrubbed error events. `SentryReportFilter` (the first `APP_FILTER`, i.e. the last-match catch-all) captures uncaught controller 500s; typed filters win first, so a `ProviderUpstreamError` becomes a structured **502** (`provider`, `kind`, `upstreamStatus`, `retryable`, `settingsUrl`) and is not reported to Sentry except an unclassified 4xx (`unknown` with a 4xx `upstreamStatus`), reported as a warning per provider and status. |
| **JWT** | Algorithm pinned to `HS256`. New tokens carry `exp` with sliding renewal. |
| **Validation** | Global `ValidationPipe` rejects unknown fields (`whitelist` + `forbidNonWhitelisted`). |

## Email adapter system

The email layer is a pluggable adapter system:

- **Adapters**: Resend, SendGrid, Mailgun, Postmark, Amazon SES, SMTP (nodemailer). Each implements `EmailAdapter` with `send()`, `isConfigured()`, and optional `verifyWebhook()` / `parseWebhook()`.
- **Selection**: `EMAIL_PROVIDER` picks the adapter. Unset/unknown → `EmptyAdapter`. `hasProvider()` (email is deliverable) is true only when the adapter is configured, `EMAIL_FROM_ADDRESS`/`EMAIL_FROM_NAME` are set, and `USE_INNGEST=true`. When it is false, LOCAL signups are created activated and a pending LOCAL account is activated on its next successful password login.
- **Lazy construction**: SDK clients are built inside methods, not at module load.
- **Delivery lifecycle**: `EmailLog` records `queued` → `sent` → `delivered`/`bounced`/`complained`/`opened`/`clicked`. Status never downgrades; terminal negatives cannot be overwritten.
- **Webhook ingestion**: `POST /webhooks/email` is signature-verified and CSRF-exempt. SES also handles SNS `SubscriptionConfirmation` via `safeFetch`.
- **Retention**: `pruneEmailLogs()` in the analytics sweep deletes rows older than `EMAIL_LOG_RETENTION_DAYS` (default 90).

## Identity, profile, and sessions

The `User` table keeps identity/auth columns only: `email`, `password`, `providerName`, `providerId`, `isSuperAdmin`, `activated`, `emailVerified`, `lastOnline`, `ip`, `agent`, `lastReadNotifications`. `emailVerified` records explicit proof of the address (activation-link click, provider assertion, or the emailed re-verification link from account settings) and is never derived from `activated` — OAuth sign-ups without a provider assertion, LOCAL accounts auto-activated while email delivery is off, user-typed addresses after a provider withheld one, and placeholder addresses stay `false`. The `@@unique([email, providerName])` key is preserved — the same email may exist once per login provider.

- **`UserProfile`** (1:1, cascade) carries profile fields: `name`, `lastName`, `bio`, `avatarUrl` (external avatar with Gravatar fallback), `pictureId` (user-uploaded image), IANA `timezone`, `preferredLanguage` (the persisted UI language), and notification preferences.
- **`Session`** backs refresh-token rotation: login creates a session storing `tokenHash = sha256(refreshToken)`; `POST /auth/refresh` rotates the hash; **reuse of a rotated hash revokes the session**; logout revokes all sessions. Browser access JWTs (HS256) carry the session id (`sid`) and stop working once that session is revoked or expires; sliding renewal extends the session. Password reset revokes all sessions; password change preserves only the identified current session.

See [Data Model](./data-model.md) for the full schema breakdown.

## RBAC

Full role-based access control:

- **`AppRole`** — org-scoped roles; `organizationId = NULL` rows are seeded system roles (`owner`, `admin`, `editor`, `member`, `viewer`, `isSystem: true`). Orgs can create custom roles via `/settings/roles` or the Settings → Workspace → Roles tab.
- **`Permission`** — seeded `(resource, action)` catalog: 18 resources × 5 actions = 90 permissions. The seeder is idempotent.
- **`AppRolePermission`** — the join table. `manage` on a resource implies all actions.
- **`OrgRbacGuard` + `@RequirePermission(resource, action)`** gate routes at the controller level. Failure throws `ForbiddenException` → HTTP 403.

### Two orthogonal access gates

| Gate | Decorator | Question | Failure |
|------|-----------|----------|---------|
| Billing | `@CheckPolicies` + `PoliciesGuard` | Has this org **paid** for this feature? | HTTP **402** |
| RBAC | `@RequirePermission` + `OrgRbacGuard` | Is this member **allowed** to do this? | HTTP **403** |

A route may carry both; they are independent. `User.isSuperAdmin` (the platform operator flag) bypasses RBAC but not billing.

## Platform administration and login providers

`AuthProviderConfig` stores platform-wide login provider configs (one row per `Provider`, client ID/secret encrypted at rest). They are managed by the **separate administration app** (a distinct repository) — this repo ships no `/admin` frontend and no login-provider write API; it only *reads* `AuthProviderConfig`. Login providers resolve credentials **DB-first**; the `getLoginEnv()` env vars are the bootstrap fallback when no enabled DB row exists. `LOCAL` email/password auth is always available regardless of DB config (subject to `DISABLE_REGISTRATION`). OIDC SSO ships via the `Provider.GENERIC` row.

## Shared provider-surface foundation

The AI, Media, Storage, and Shortlinks settings surfaces share one foundation:

- **`ProviderIcon`** (`apps/frontend/src/components/shared/provider-icon.tsx`) — brand SVG icons for every provider across all four surfaces.
- **`accountFingerprint`** (`libraries/nestjs-libraries/src/utils/account-fingerprint.ts`) — stable SHA-256 fingerprint for unique-account constraints on `StorageProviderConfig`, `OrgShortLinkConfig`, and `MediaProviderConfig`.
- **`ProviderListShell`** (`apps/frontend/src/components/settings/shared/provider-list-shell.tsx`) — reusable provider-list layout.
- **`ProviderConfigDto`** (`libraries/nestjs-libraries/src/types/provider-config.types.ts`) — shared config response shape.

## Schedule pages

The post composer lives on dedicated routes: `/posts/post` (create — accepts `date`/`channel`/`content` query params) and `/posts/post/:id` (edit). Both render the shared `PostComposer` component; the time picker displays in the user's IANA timezone and saves UTC.

> Verified against v2.0.0
