# Adding an email provider

This doc covers adding a new transactional-email adapter to the `email` domain of the ProviderKernel. Email is the env-configured domain: one deployment-wide provider selected by `EMAIL_PROVIDER`, no per-org configuration, no frontend work.

Reference implementation: `libraries/providers/resend` (adapter at `src/v1/email.adapter.ts`). Existing email providers: `resend`, `sendgrid`, `mailgun`, `postmark`, `ses`, `smtp`, plus the always-on `empty` fallback — all under `libraries/providers/<id>`.

## Contract: `EmailCapability`

Defined in `libraries/providers/kernel/src/domains/email.ts`, re-exported from `@postmill-ai/provider-kernel` and (aliased as `EmailAdapter`) from `@postmill-ai/nestjs-libraries/emails/email-adapter.interface`:

```ts
export interface EmailCapability {
  name: string;
  capabilities: EmailAdapterCapabilities; // { webhooks, openTracking, clickTracking } — all boolean
  requiredEnvKeys: string[];              // env vars this adapter needs (see table below)
  isConfigured(): boolean;                // false ⇒ registry falls back to 'empty'
  send(params: EmailSendParams): Promise<EmailSendResult>;
  verifyWebhook?(rawBody: Buffer, headers: Record<string, string | undefined>): boolean | Promise<boolean>;
  parseWebhook?(rawBody: Buffer, headers: Record<string, string | undefined>): EmailWebhookEvent[];
}
```

- `EmailSendParams`: `{ to, subject, html, fromName, fromAddress, replyTo? }`. `EmailSendResult`: `{ providerMessageId? }` — return the provider's message id; it is stored in `EmailLog` and is the join key for webhook status updates.
- `EmailStatus`: `'queued' | 'sent' | 'failed' | 'delivered' | 'bounced' | 'complained' | 'opened' | 'clicked'`.
- `EmailWebhookEvent`: `{ providerMessageId?, recipient?, status, occurredAt }`.
- `EmailAdapterCapabilities` flags: `webhooks` (adapter implements verify/parse and the webhook endpoint should process events), `openTracking`, `clickTracking` (informational; set false when unsupported, as `empty` does).

`requiredEnvKeys` convention (shared `EMAIL_*` namespace, per-adapter extras):

| Provider | `requiredEnvKeys` |
|---|---|
| resend, sendgrid, postmark | `EMAIL_API_KEY`, `EMAIL_FROM_ADDRESS`, `EMAIL_FROM_NAME` |
| mailgun | above + `EMAIL_MAILGUN_DOMAIN` |
| ses | `EMAIL_REGION`, `EMAIL_FROM_ADDRESS`, `EMAIL_FROM_NAME` |
| smtp | `EMAIL_SMTP_HOST`, `EMAIL_SMTP_PORT`, `EMAIL_FROM_ADDRESS`, `EMAIL_FROM_NAME` |

## Key difference: env-configured, not per-org

Unlike ai/social/storage providers, email has **no per-org credential rows, no `credentialFields`, no Settings UI**. Selection is deployment-wide:

- `EmailAdapterRegistry.getActiveAdapter()` (`libraries/nestjs-libraries/src/emails/email-adapter.registry.ts`) reads `process.env.EMAIL_PROVIDER`, parses it with `parseQualified()` (`libraries/providers/kernel/src/identity.ts:52` — accepts `resend@v1`; a bare `resend` resolves to the latest active version), and resolves through `ProviderResolutionService.resolveEmail()` (`libraries/nestjs-libraries/src/providers/provider-resolution.service.ts:345`) so every call rides the kernel telemetry proxy.
- Fallback chain: unset `EMAIL_PROVIDER`, unknown id, resolution throw, or `isConfigured() === false` ⇒ the `empty` adapter (`libraries/providers/empty/src/v1/email.adapter.ts`: `send()` is a no-op returning `{}`, all capabilities false).
- Registration: `ProvidersBootstrap` (`apps/backend/src/providers.bootstrap.ts:26-30`) registers `email/empty` **regardless of `DEV_DISABLE_EMAIL`** (it is the always-on fallback); every other email provider honours the flag (`FeatureFlagsService` maps `email` → `DEV_DISABLE_EMAIL`, `libraries/nestjs-libraries/src/feature-flags/feature-flags.service.ts:28`).
- Env documentation lives in `.env.example` ("Email provider" block, ~line 41). Update the provider list comment there when adding one.

## Send pipeline (already wired — do not rebuild)

`EmailService` (`libraries/nestjs-libraries/src/services/email.service.ts`) owns the flow; your adapter only implements `send()`:

1. `sendEmail()` enqueues Inngest event `email/send` with a deterministic id (`email_<sha256(to:subject:html)>_<minute-bucket>`); skipped when Inngest is disabled.
2. `createSendEmail` (`apps/backend/src/inngest/functions/send-email.ts`) consumes it with no function-level rate limit, calling `EmailActivity.sendEmail()` → `EmailService.sendEmailSync()`.
3. `sendEmailSync()` wraps the HTML in the standard template (sender block + preferences link), creates an `EmailLog` row via `EmailLogService.createLog()`, then calls `adapter.send()` with up to 3 attempts (700 ms backoff), marking the log `sent` (with the returned `providerMessageId`, or `NULL` when the adapter returns none) or `failed`.
4. `hasProvider()` (the "email is deliverable" predicate used for activation and notification gating) returns true only when the active adapter is not `empty`, `isConfigured()` is true, `EMAIL_FROM_ADDRESS`/`EMAIL_FROM_NAME` are set, and Inngest is enabled (`USE_INNGEST=true|1`). Otherwise `sendEmail()` returns `{ status: 'skipped', reason }` instead of enqueueing a no-op event.

`EmailSendParams` also supports optional `text` (plain-text alternative) and `idempotencyKey`. Resend forwards the key as the second `emails.send` options argument (`{ idempotencyKey }`); other adapters may ignore these optional fields. Campaign sends use the stable `EmailLog` id as the key.

**Notification chokepoint:** feature code never calls `EmailService` directly — user-facing mail goes through `NotificationService` (`libraries/nestjs-libraries/src/database/prisma/notifications/notification.service.ts:288`, `sendEmail()` → `_emailService.sendEmail(...)`). See `agents/notifications.md`.

## Webhooks

One generic endpoint already exists: `POST /webhooks/email` in `EmailWebhooksController` (`apps/backend/src/api/routes/email-webhooks.controller.ts`), throttle-exempt (`@SkipThrottle()`): signature verification is the access gate, and a per-IP cap would 429 providers that post one event per request from shared egress IPs. It no-ops (`{ ok: true }`) unless the active adapter has `capabilities.webhooks` plus both methods; otherwise `verifyWebhook` failure ⇒ 401, then each parsed event goes to `EmailLogService.applyWebhookEvent()`. **No new controller or route is needed for a new provider.**

Resend's svix pattern (`libraries/providers/resend/src/v1/email.adapter.ts:53-85`):

- `verifyWebhook`: construct `new Webhook(process.env.EMAIL_WEBHOOK_SECRET || '')` (from the `svix` package) and call `wh.verify(rawBody.toString(), { 'svix-id', 'svix-timestamp', 'svix-signature' } from headers)`; any throw ⇒ `false`.
- `parseWebhook`: `JSON.parse` the raw body, map provider event types to `EmailStatus` (`email.delivered` → `delivered`, `email.bounced` → `bounced`, …), return `[]` for unmapped types, and emit `{ providerMessageId: event.data.email_id, recipient: event.data.to?.[0], status, occurredAt: new Date() }`.

Mailgun's body-signature pattern (`libraries/providers/mailgun/src/v1/email.adapter.ts:112-169`):

- The signature is **not** in headers. Mailgun posts a JSON body with a top-level `signature` object `{ timestamp, token, signature }` alongside `event-data`.
- `verifyWebhook`: fail closed when `EMAIL_WEBHOOK_SECRET` is unset. Reject a `signature.timestamp` outside a **12-hour** freshness window (Mailgun retries for ~8 hours and may reuse the original signature), then compute `hex(HMAC-SHA256(EMAIL_WEBHOOK_SECRET, timestamp + token))` and compare timing-safely. `EMAIL_WEBHOOK_SECRET` is the account's **HTTP webhook signing key** from the Mailgun Control Panel — it is explicitly not `EMAIL_API_KEY`.
- Replay protection: the HMAC does not cover `event-data`, so after the signature matches `verifyWebhook` claims the token with Redis `SET key 1 EX 86400 NX`. A second post with the same token is rejected even when its `event-data` differs. The claim is shared across backend replicas; there is no in-process fallback.
- `releaseWebhook`: deletes the token claim when `applyWebhookEvent` throws, so Mailgun's retry of a failed delivery is not rejected. `applyWebhookEvent` is idempotent, so re-applying events that succeeded before the failure is safe.
- `parseWebhook`: `JSON.parse` the body and map `event-data.event` (`delivered`, `complained`, `opened`, `clicked`; `failed` + `severity: 'permanent'` → `bounced`) to `EmailStatus`.

`EmailLogService.applyWebhookEvent()` (`libraries/nestjs-libraries/src/database/prisma/emails/email-log.service.ts:70`) matches on the delivery identity `(provider, providerMessageId, toAddress)` (missing recipients fall back to `unknown`) and applies status precedence (`STATUS_PRECEDENCE`): out-of-order/lower-rank events are dropped, `bounced`/`complained` are terminal, `delivered` sets `deliveredAt`. Recipient is part of the key because providers such as Mailgun reuse a message id across recipients. The write is an atomic guarded `updateMany` (`status: { notIn: blockedStatuses }`) rather than an unconditional update, so concurrent webhook requests that both read the same stale row cannot downgrade it or overwrite an already-committed bounce/complaint; a guarded write that matches 0 rows is a no-op. Unknown message ids create a placeholder row; a `P2002` on the unique delivery identity rereads the concurrent winner and applies the event to it, so two first webhooks cannot create duplicate rows. If a webhook creates that placeholder before `markSent()` records the provider id on its queued send row, `markSent()` catches the `P2002` and reconciles both rows in one transaction: it locks them, merges the send row's campaign/organization/sender metadata onto the survivor, removes the duplicate send row, and preserves terminal-negative or higher-precedence webhook status. Missing provider message ids are stored as `NULL` rather than a synthetic sentinel, so repeated sends to the same recipient never collide on the unique identity. So your `parseWebhook` only needs accurate mapping — ordering is handled. SES is the exception on secret semantics: its `EMAIL_WEBHOOK_SECRET` is the SNS TopicArn and webhooks fail closed when unset (see `.env.example`).

## Database

`EmailLog` only (`libraries/nestjs-libraries/src/database/prisma/schema.prisma`): `provider`, `toAddress`, `fromAddress`, `subject`, `replyTo?`, `providerMessageId?`, `status` (default `queued`), `error?`, `organizationId?`, `campaignId?`, `sentAt`, `deliveredAt?`; indexed on `sentAt`, `status`, and `(campaignId, status)`, with unique `(campaignId, toAddress)` for operator-campaign dedupe (multiple null campaign ids remain valid) and unique `(provider, providerMessageId, toAddress)` for webhook delivery dedupe (multiple null provider message ids remain valid). The delivery-identity data migration `20261218140000_email_log_delivery_identity` normalizes legacy synthetic message-id sentinels (`'no-id'` and Mailgun's `'Queued. Thank you.'`) to `NULL` and merges duplicate-row metadata onto the survivor; `20261218150000_email_log_delivery_identity_unique_idx` then builds the unique index with a single-statement `CREATE UNIQUE INDEX CONCURRENTLY`, and `20261218160000_email_log_provider_message_idx_drop` drops the old non-unique `(provider, providerMessageId)` index concurrently (avoiding a long write lock on a large `EmailLog` table). Access goes through `EmailLogService` / `EmailLogRepository` (`libraries/nestjs-libraries/src/database/prisma/emails/`). A new provider needs **no schema change** — `provider` is a free-form string.

## Package layout (copy `libraries/providers/resend`)

```
libraries/providers/<id>/
  package.json          # name @postmill-ai/provider-<id>, main/types src/index.ts,
                        # deps: @postmill-ai/provider-kernel workspace:* + vendor SDK; script: test → vitest run
  src/index.ts          # default-exports ProviderModule[] (all versions)
  src/v1/index.ts       # re-export the module
  src/v1/metadata.ts    # ProviderMetadata (id, displayName, kind "action", hasModelList false)
  src/v1/email.adapter.ts
  src/v1/__tests__/
```

`email.adapter.ts` ends with the module export (from resend):

```ts
export const resendEmailModule: ProviderModule<any, any> = {
  metadata: providerMetadata,
  manifest: {
    domain: 'email',
    providerId: _meta.name,   // 'resend'
    version: 'v1',
    displayName: _meta.name,
    status: 'active',
    credentialFields: [],     // always empty — env-configured domain
    capabilities: _meta.capabilities,
  },
  create: () => new ResendAdapter(),
};
```

The kernel registers by `manifest.domain`/`providerId`/`version`. Note: email providers declare `"domains": []` in `metadata.ts` (they serve no AI/media default surface; a kernel spec enforces it) — the catalog `metadata` is not what routes email resolution.

## Universal steps vs. overview.md

From the universal provider-add flow in `agents/providers/overview.md`, these **apply**: create the workspace package, implement the capability interface, export a `ProviderModule` with `status: 'active'`, add `@postmill-ai/provider-<id>` to `apps/backend/package.json`, add the import + spread to `providerModules` in `apps/backend/src/providers.generated.ts` (committed file, alphabetical, no generator script), write adapter + conformance tests, run `pnpm install`.

These **do not apply** to email: per-org `credentialFields` / `OrgProviderConfiguration` rows, encryption of stored credentials, catalog/Settings UI, frontend work of any kind, new REST controllers or DTOs (the webhook route is shared), Prisma schema changes.

Operational step unique to email: document the adapter in the `.env.example` email block (`EMAIL_PROVIDER` list, any provider-specific `EMAIL_*` keys) and set `EMAIL_PROVIDER=<id>` (+ `EMAIL_WEBHOOK_SECRET` if webhooks) in deployment env.

## Tests

- Adapter spec: `libraries/providers/resend/src/v1/__tests__/resend.adapter.spec.ts` — mock the vendor SDK (`vi.mock('resend')`, `vi.mock('svix')`), set/clear `EMAIL_*` env in `beforeEach`/`afterEach`, cover name/capabilities, `isConfigured`, `send` param mapping and error propagation, webhook verify/parse.
- Conformance spec: `libraries/providers/resend/src/v1/__tests__/conformance.spec.ts` — `runDomainConformance('email', module, { requiredMethods: ['send', 'isConfigured', 'verifyWebhook', 'parseWebhook'], capabilityKeys: ['webhooks', 'openTracking', 'clickTracking'] })` from `@postmill-ai/provider-kernel` (helper at `libraries/providers/kernel/src/testing/conformance.ts`).
- Registry behavior spec (selection/fallback): `libraries/nestjs-libraries/src/emails/email-adapter.registry.spec.ts`.
- Webhook endpoint spec: `apps/backend/src/api/routes/email-webhooks.controller.spec.ts`.
- Run: `vitest run --root libraries/providers/<id>` (and `vitest run --root libraries/nestjs-libraries` if you touch the registry). See `agents/testing.md`.

## Checklist

1. [ ] Create `libraries/providers/<id>/` package mirroring `resend` (package.json `@postmill-ai/provider-<id>`, `src/index.ts` default module array, `src/v1/{index.ts,metadata.ts,email.adapter.ts}`).
2. [ ] Implement `EmailCapability`: `name`, `capabilities` flags, `requiredEnvKeys` (reuse the shared `EMAIL_*` keys; add provider-specific ones only when unavoidable), `isConfigured()`, `send()` returning `providerMessageId`.
3. [ ] If the provider supports status webhooks, implement `verifyWebhook`/`parseWebhook` (svix or equivalent) and set `capabilities.webhooks: true`; do not add a controller — `POST /webhooks/email` is shared.
4. [ ] Export `ProviderModule` with `manifest.domain: 'email'`, `version: 'v1'`, `credentialFields: []`, `status: 'active'`.
5. [ ] Add `"@postmill-ai/provider-<id>": "workspace:*"` to `apps/backend/package.json` and the import + array spread in `apps/backend/src/providers.generated.ts`; run `pnpm install`.
6. [ ] Update the `.env.example` email block (provider list in the `EMAIL_PROVIDER` comment, any new `EMAIL_*` keys).
7. [ ] Write `src/v1/__tests__/<id>.adapter.spec.ts` and `conformance.spec.ts` (copy resend's patterns); run `vitest run --root libraries/providers/<id>`.
8. [ ] Verify end-to-end selection: `EMAIL_PROVIDER=<id>` + required env set + `USE_INNGEST=true` ⇒ `EmailService.hasProvider()` true and sends log to `EmailLog`; unset/unknown/missing sender/Inngest ⇒ `empty` fallback or `hasProvider() === false`, no crash.
9. [ ] Do not touch frontend, per-org credential storage, `NotificationService`, or the Prisma schema — none apply to this domain.
