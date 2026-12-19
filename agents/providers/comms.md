# Comms providers: bi-directional chat apps

The `comms` domain gives chat apps (Slack, Telegram, Discord, Matrix, LINE) dual functionality
next to their `social` posting role: (1) **agent chat** — a linked org user DMs the bot and the
`postmill` Mastra agent replies in the same conversation — and (2) **notification delivery** —
`NotificationService.notify()`'s 4th bucket DMs selected categories to linked users. Read
[`overview.md`](./overview.md) first for the kernel contracts.

## Data model (two tables)

- **`CommsProviderConfig`** — one row per org per provider. Org-level bot/app credentials
  (encrypted JSON via `EncryptionService`), a unique `webhookToken` (CSPRNG, the routing segment
  of the inbound webhook URL, minted once and never rotated in place — delete + recreate
  rotates), non-secret `extraConfig` (Slack `teamId`, `webhookRegistered` flag, last
  `webhookError`), and `syncCursor` for poll-inbound providers (Matrix).
- **`CommsUserLink`** — one row per (config, org user). Created `pending` with a one-time
  `connectCode` (8 chars, 15-min TTL, unambiguous alphabet); the user DMs the bot the code and
  the claim (atomic guarded `updateMany`) flips it to `linked`, storing `externalUserId` /
  `externalChannelId` (DM channel / Matrix room, reused on sends). Carries `agentChatEnabled`
  and `categories` (JSON `Record<NotificationCategory, boolean>` — the **sole** gate for comms
  notification delivery; `NotificationPreference` deliberately plays no part).

Services live in the `@Global()` **`CommsModule`**
(`libraries/nestjs-libraries/src/comms/`): config/link repositories + services,
`CommsDeliveryService` (notify() bucket), `CommsInboundService` (webhook/poll processing),
`CommsAgentActivity` (headless agent turn).

## Capability contract

`libraries/providers/kernel/src/domains/comms.ts`. Only **`sendDirectMessage`** is
conformance-required; everything else is optional and declared via `CommsAdapterCapabilities`:

| Provider | Outbound | Inbound | Quirks |
|---|---|---|---|
| slack | `conversations.open` + `chat.postMessage` | Events API webhook (HMAC `v0:{ts}:{body}` vs `x-slack-signature`, 5-min skew guard); `url_verification` → `ackResponse`; channel `app_mention` → `isDirectMessage: false` + `replyToMessageId` | Needs scopes `chat:write`, `im:write`, `im:history`, `app_mentions:read` + events `message.im`/`app_mention`; outbound mrkdwn is escaped (`&`, `<`, `>`) so `<!channel>`/`<@U…>` cannot be injected |
| telegram | Bot API `sendMessage` via `ctx.fetch` (**never** `node-telegram-bot-api` — it bypasses safeFetch) | Webhook; `X-Telegram-Bot-Api-Secret-Token` equality; `registerWebhook` = `setWebhook` with an internally-generated `webhookSecret` stored inside the encrypted credentials | Uses a **dedicated chat bot** (`TELEGRAM_COMMS_TOKEN`) — never the posting bot, whose channel connect/comment sync needs `getUpdates`. Inbound accepts only `chat.type === 'private'`; group/supergroup/channel updates are ignored, so no group chat can claim a connect code or become a link. `sendDirectMessage` refuses non-positive ids, so links claimed in a group before this guard deliver nothing until the user re-links from a DM |
| discord | DM channel (`/users/@me/channels`) + channel message; outbound text escapes markdown link syntax (`[label](url)` → literal) so user/post content cannot mask a link destination, and escaped text over 2,000 characters is split into multiple messages | Interactions endpoint (ed25519); PING → `ackResponse {"type":1}`; the `/postmill` slash command → message **with a type-4 ephemeral `ackResponse`** (interactions demand a response body in 3s; the real reply arrives as a DM); `provision()` upserts the command via POST (never PUT — PUT replaces the app's whole command set) | |
| matrix | direct room (created `is_direct` on first send, then reused via `externalChannelId`) | **No webhook** — `pollInbound(cursor)` = `/sync` long-poll driven by the `comms-matrix-sync` Inngest cron; **null cursor = priming sync** (store `next_batch`, drop events — never replay history) | Drop own-user events (`/whoami`) |
| line | `POST /v2/bot/message/push` (1:1 — **not** the social adapter's broadcast) | Webhook; `X-Line-Signature` base64 HMAC of the raw body | User must friend the bot first |

All signature/secret checks use `timingSafeStringEqual` /
`hmacSha256Hex`/`hmacSha256Base64` from `kernel/src/domains/comms-verify.ts`. All HTTP through
`ctx.fetch` (safeFetch port). `parseInbound` must drop the bot's own messages (Slack `bot_id`,
Telegram `from.is_bot`, Matrix own sender) or notify→reply loops occur.

Inbound identity carries two distinct ideas: `externalChannelId` is where the message happened,
while `isDirectMessage` says whether that channel may become the user's stored notification
channel. **Only a direct message may update `CommsUserLink.externalChannelId`** (claim and inbound
both). A shared-channel @mention replies in that channel — threaded via `replyToMessageId` when the
provider supports it — but must leave the user's DM channel alone, or later personal notifications
would be posted into the shared room. Adapters that only receive 1:1 messages set
`isDirectMessage: true`; Slack sets it from `channel_type === 'im'` (`app_mention` is always false)
and escapes mrkdwn control characters before `chat.postMessage`. On a plain Slack send (no
`replyToMessageId`), a stored non-DM channel id is treated as legacy corruption: the adapter opens
the user's DM again, and delivery persists the returned DM id — healing rows re-pointed before this
invariant existed.

> **One webhook per app/bot**: Telegram `setWebhook` and the Slack/Discord/LINE endpoint URLs
> are global per app. Per-org own-app (Advanced) configs therefore still mean one Postmill org
> per bot/app. **Platform apps** (shared, env-configured) solve this with the platform route
> below — one app/bot serves all orgs, inbound routed per org. Telegram additionally needs a
> dedicated comms bot (`TELEGRAM_COMMS_TOKEN`) because its posting bot must stay on `getUpdates`.

> **Telegram comms never shares a posting-channel bot.** The platform comms app uses a dedicated
> `TELEGRAM_COMMS_TOKEN` bot, and `setWebhook` and `getUpdates` are mutually exclusive per bot.
> `CommsConfigService` rejects a chat token that matches a Telegram channel bot token used by
> **any** org (400 `telegram_bot_in_use_by_channel`), and `OrgProviderConfigService` rejects a
> channel bot token that any org's comms config uses (400 `telegram_bot_in_use_by_comms`). Both
> saves are refused with a translated message in their settings dialog. Two posting channels may
> share a bot; only channel-vs-comms reuse is refused. Legacy rows that already share one are
> flagged (`webhookRegistered: false` + reconnect error) and healed: the service calls
> `unregisterWebhook()` on the comms adapter (`deleteWebhook`) and the social adapter
> detaches a stale webhook on the polled bot before retrying `getUpdates` — but only when that
> webhook is **this org's** own comms route (`/webhooks/comms/telegram/<this org's webhookToken>`).
> A webhook registered by another org — or by another deployment sharing the same bot — is left
> alone and the channel connect dialog shows the `telegram_webhook_conflict` error instead of
> polling silently, so one org's poll can never break another's chat. A BYO bot's app webhook is
> likewise left alone.

## Platform apps (env-configured, shared across orgs)

Mirrors the channels platform-app idea but comms-scoped
(`libraries/nestjs-libraries/src/comms/comms-platform-env.ts`). Unlike the channels
per-request env path, comms env credentials are copied into the org's encrypted
`CommsProviderConfig` row only on an explicit one-click connect (org-scoped
resolution never falls back to env; only the shared platform webhook verifies
signatures with the env credentials): slack = OAuth
(`SLACK_ID`/`SLACK_SECRET`/`SLACK_SIGNING_SECRET`), discord/telegram/line = one-click env
credentials (`DISCORD_CLIENT_ID`/`DISCORD_BOT_TOKEN`/`DISCORD_PUBLIC_KEY`, `TELEGRAM_COMMS_TOKEN`,
`LINE_CHANNEL_ACCESS_TOKEN`/`LINE_CHANNEL_SECRET`). All vars present ⇒ `platformConfigured` ⇒
the settings modal shows "Connect with Slack" / "Use the Postmill app" by default with manual
credentials collapsed under Advanced; absent ⇒ flat manual mode. Matrix has no platform app.

- **Connect**: `GET /settings/comms/oauth/slack/url` + public
  `GET /settings/comms/oauth/slack/callback` (`comms-oauth.controller.ts`; state bound in
  Redis `comms-oauth:{state}`, 1h, single-use; success = postMessage `postmill:comms-connected`
  close page, else redirect `/settings/comms?connected=slack|?error=…`). Slack callback stores
  the bot token + env signing secret + `extraConfig.teamId`.
  `POST /settings/comms/platform-connect/:identifier` (discord/telegram/line) upserts env
  credentials, then provisions: telegram re-registers its webhook against the **platform** URL
  (derived secret = HMAC-SHA256 of the bot token, so registration and verification agree),
  discord runs `provision()` + captures `extraConfig.guildIds`. Provider errors surface
  verbatim as 400s.
- **Platform webhook**: `POST /webhooks/comms/platform/:identifier` (declared before
  `/:identifier/:token`; `CommsPlatformWebhookService`). Signature verified with the **env**
  credentials, then org resolution: slack `team_id` / discord `guild_id` → config
  `extraConfig`; telegram/line external user id → `CommsLink` lookup; unclaimed connect codes
  resolve via `findPendingByCode`. Unresolvable ⇒ ack-ignore `{ok:true}` (no retry storms);
  unknown identifier / platform not configured ⇒ uniform 404; bad signature ⇒ 401. Slack
  `url_verification` and Discord PING acks work here too.
- **Webhook pre-mint**: `POST /settings/comms/config/:identifier/webhook` creates a disabled
  placeholder row (minted `webhookToken`) and returns the URL, so the setup modal can show a
  real, copyable per-org URL before the first save. Idempotent.

## Request flow

- **Webhook**: `POST /webhooks/comms/:identifier/:token`
  (`apps/backend/src/api/routes/comms-webhooks.controller.ts`, unauthenticated, 300/min per-IP
  throttle). Config lookup by token+identifier → **uniform 404** on any mismatch → verify →
  401 → `parseInbound` → enqueue `comms/inbound.message` events (event-id dedupe
  `comms-inbound:{configId}:{messageId}`) → return the first `ackResponse` or `{ok:true}`
  **immediately** (no AI work in-request).
- **Inngest** (`apps/backend/src/inngest/functions/comms-inbound.ts`, `comms-matrix-sync.ts`):
  `comms-inbound` (concurrency 1 per config) runs `CommsInboundService.process` — connect-code
  claim (+ in-app "account linked" notification to the user), silent-ignore for unknown
  senders, or an agent turn. A linked sender whose user is no longer an active member of the
  org (membership removed or disabled, or the account not activated;
  `CommsLinkRepository.isOrgMember`) gets a fixed "access no longer active" DM instead: no
  agent turn runs and a parked action is not executed. The link row is a chat identity, not an
  authorization grant, so this is re-checked on every message. `comms-matrix-sync` is a minutely
  cron fanning out `comms/matrix.sync-one` per enabled matrix config (concurrency 1 per config
  protects the cursor).
- **Agent turn** (`CommsAgentActivity`, mirrors `agent-digest.activity.ts`): membership, budget
  and AI-config pre-checks (each degrades to a short DM), then
  `mastra.getAgent('postmill').generate` with
  `memory: {resource: orgId, thread: 'comms:{linkId}:{channelKey}'}` (deterministic → multi-turn,
  visible under `/agents/[id]`), RequestContext `user = the real linked user`, and
  `access.mode = 'comms'` plus the **effective permissions resolved from that user's current
  org role every turn** (a demoted/removed member immediately loses tools; no snapshot is
  stored on the link). Each tool enforces its REST-equivalent resource/action through
  `requireToolPermission` / `tool-permissions.ts`; the confirmation gate re-checks before
  parking and the tool re-checks on the confirmed run, so YES cannot override a denial.
  Bounded by `COMMS_AGENT_TIMEOUT_MS` / `COMMS_AGENT_MAX_STEPS`. Errors collapse into an
  apology DM — internals never reach the chat app. The YES-gate outcome is the exception: a
  confirmed action has already run, so if the chat app rejects the outcome message a persistent
  in-app `agent` notification records success/failure and the thread memory notes the miss
  (never a silent success, or the user retries a post or paid job that already executed). That
  receipt is transactional: it calls `notify` with `override: true`, `inAppTargetUserId` set to
  the linked user, and only the in-app bucket, so the default-off `agent` category cannot
  silence it and the row is not visible to other members; it records the notice as delivered in
  thread memory only when `notify` reports the row was actually stored.
- **Notifications**: `notify()` (notification.service.ts) collects the active-member comms
  bucket and calls `CommsDeliveryService.sendToUsers` — gated per link row's `categories`
  (`override` bypasses, so broadcasts reach every linked user); failures are logged redacted
  and swallowed. Org-wide eligibility for the weekly agent digest also counts a linked
  row's `categories.agent` opt-in (`CommsLinkRepository.hasCategoryOptInForOrg`), but only
  for `linked` rows with an enabled config, a claimed external identity, and an activated
  user with a non-disabled membership.

## Settings surface

`GET/PUT/POST/DELETE /settings/comms/...`
(`apps/backend/src/api/routes/comms-settings.controller.ts`, `settings:read`/`settings:update`).
`GET /config` returns providers (credentials masked to booleans) + link rows + the org member
list (deliberately NOT `/settings/team`, which carries a `TEAM_MEMBERS` billing policy).
Connect codes are returned **only** from link create / regenerate. Frontend:
`apps/frontend/src/components/settings/comms/{comms.tab,member-picker,category-checklist}.tsx`.

## Adding a comms provider

1. `libraries/providers/<id>/src/v1/comms.adapter.ts` — implement `CommsCapability`, export a
   `ProviderModule` with `manifest.domain: 'comms'` and the package's existing `metadata`
   (`kernel.metadata.spec` requires it); re-export in `src/v1/index.ts`, append to the array in
   `src/index.ts`. No `providers.generated.ts`/tsconfig edits for an existing package.
2. Declare `capabilities` honestly (`webhookInbound`/`pollInbound`/`threads`/
   `webhookRegistration`); implement only the optional methods that apply. Add
   `testConnection()` (credential check + non-secret `extra` facts to persist).
3. Spec: signature vectors (valid/invalid/skewed), `parseInbound` fixtures incl. challenge and
   bot-echo cases, outbound request shapes with a stubbed fetch.
4. Update `PROVIDERS_INVENTORY.md`, this doc's quirk table, and the conformance spec only if a
   new required method is introduced (unlikely).
