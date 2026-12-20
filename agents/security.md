# Security invariants (do not break)

LLM-facing ruleset for the Postmill monorepo. Each rule: statement, why (one clause),
enforcement point (exact file/symbol). Cross-refs: `agents/backend.md`,
`agents/database.md`, `agents/providers/overview.md`, `agents/jobs.md`.

## AI keys — no env fallback

- **Never read `OPENAI_API_KEY` or any env AI key as a tenant fallback.** Why: a
  deployment's env key must never be silently billed/used as a tenant's AI. Enforcement:
  `AIModelProvider._resolveConfig` throws `AiConfigurationError(AI_NOT_CONFIGURED_MESSAGE)`
  when `OrgAiSettingsService.getActiveProvider(orgId)` returns null; the same typed error
  covers an unregistered adapter and missing required credentials, so
  `_resolveWithRetry` rethrows it immediately (no 2 s + 4 s backoff) instead of retrying a
  permanent configuration failure —
  `libraries/nestjs-libraries/src/ai/ai-model.provider.ts:280-282` (comment: the
  pre-v3.6.0 env-`OPENAI_API_KEY` fallback was removed in v3.6.3).
- No active AI provider for an org ⇒ AI is **OFF** for that org on all four surfaces:
  `AiScope = 'utility' | 'generator' | 'agent' | 'mcp'`
  (`libraries/providers/kernel/src/domains/ai.ts:58`; per-surface model defaults in
  `SURFACE_DEFAULTS`, `ai-model.provider.ts:48-53`). **Active means `isActive` AND `enabled`** —
  switching a provider Off retains `isActive` for re-enable but must immediately remove it from
  primary, category-default, and fallback execution (`OrgAiSettingsRepository.getActive`,
  `AIModelProvider._fallbackProviderConfig`).
- AI keys live in `AIOrgProviderConfig`, encrypted at rest (see Encryption below);
  decrypted per-request via `OrgAiSettingsService` → `EncryptionService`.

## ProviderKernel is the sole resolution path

- All provider domains resolve through `ProviderResolutionService`
  (`libraries/nestjs-libraries/src/providers/provider-resolution.service.ts`) backed by
  `ProviderKernel` (`@postmill-ai/provider-kernel`). Why: version pinning
  (`domain/providerId@version`) and lifecycle (`preview → active → deprecated →
  retired`; retired → `GoneException`) only work if nothing bypasses the kernel.
- The legacy in-memory registries and the `PROVIDER_KERNEL=legacy` kill switch were
  **removed** — do not reference them as live. (`PROVIDER_KERNEL` survives only as a
  Nest DI token, `libraries/nestjs-libraries/src/providers/provider-kernel.token.ts`.)

## Outbound HTTP — safeFetch only

- **All user-influenced outbound HTTP goes through `safeFetch`**
  (`libraries/nestjs-libraries/src/dtos/webhooks/safe.fetch.ts:99`). No bare
  `fetch(userUrl)` — DTO validation alone doesn't survive DNS rebinding or 30x
  redirects.
- Pipeline (enforced inside `safeFetch`): per-hop `isSafePublicHttpsUrl`
  (`./webhook.url.validator.ts`) → undici `fetch` with `redirect: 'manual'` +
  `dispatcher: ssrfSafeDispatcher` (`./ssrf.safe.dispatcher.ts`, DNS-pinned) → manual
  redirect loop (`MAX_REDIRECTS = 5`) re-validating every hop. Optional per-request
  `ipFamily: 4 | 6` selects a cached dispatcher with the same DNS filtering/pinning.
  Credential-class headers (`authorization`, `cookie`, `x-api-key`, …
  `CREDENTIAL_HEADER_NAMES`, :41-49) are stripped once a redirect leaves the original origin.
- Must use **npm undici's** `fetch`, not the global one — the v8 `Agent` dispatcher is
  incompatible with Node's built-in undici (comment :93-98).
- **Channel-aware provider transports** (`SocialAbstract.fetch` in
  `@postmill-ai/provider-kernel`) apply the SSRF-safe dispatcher plus per-channel
  VPN egress. When a VPN dispatcher is active the transport **always** follows
  redirects manually and re-validates every hop with `isSafePublicHttpsUrl`
  (even without `validateRedirects`): the proxy resolves the destination, so the
  connect-time DNS pin does not apply. `buildVpnDispatcher` additionally resolves
  and pins both the proxy host and the request destination through the same
  `isBlockedIp` gate before the proxy's CONNECT/SOCKS destination step, so a
  private, loopback, link-local, or disallowed resolved destination fails closed.
  A user-influenced URL routed through that transport (e.g. Bluesky post
  image/video downloads) must still first pass `isSafePublicHttpsUrl` (exported by
  the kernel) and set `validateRedirects`; `safeFetch` remains the requirement for
  other user URLs.
- IPv6 literals are normalized before classification: IPv4-mapped (`::ffff:0:0/96`,
  including the hexadecimal spelling WHATWG URL normalization produces),
  IPv4-compatible (`::/96`), IPv4-translated (`::ffff:0:0:0/96`), 6to4
  (`2002::/16`, IPv4 in bits 16-47), and the NAT64 well-known prefix
  (`64:ff9b::/96`) addresses apply the embedded IPv4
  private/loopback/link-local/reserved policy; link-local (`fe80::/10`) and
  deprecated site-local (`fec0::/10`) checks match parsed 16-bit groups, not
  string prefixes. Both apply at `isSafePublicHttpsUrl` and the dispatcher's
  literal and DNS checks.
- Timeouts: default 30 s (`OUTBOUND_HTTP_TIMEOUT_MS`), webhooks 10 s
  (`WEBHOOK_TIMEOUT_MS`), per-call `timeoutMs` capped at 300 s. `timeoutMs: 0` together with
  a caller `signal` disables the built-in timer; it is only for a streaming caller that
  enforces its own stall timer on that signal (`MediaStreamService`). Without a signal the
  default still applies.
- Response-byte ceilings: `safeFetch` validates the URL and bounds the request with a
  timeout, but does **not** cap the response body. Backend code with an application-level
  size limit must read the body through `readResponseCapped`
  (`libraries/nestjs-libraries/src/utils/capped-stream.ts`) and stop at the ceiling;
  provider packages, which cannot import it, use the kernel's `readCappedArrayBuffer`
  (`libraries/providers/kernel/src/domains/media-guards.ts`).
  Checking `content-length` and then calling `response.arrayBuffer()` does not bound
  allocation — the header is advisory (absent on chunked responses, spoofable).
- `SSRF_ALLOWED_PRIVATE_CIDRS` (comma-separated CIDRs) is the opt-in for self-hosted
  internal targets; unset = all private ranges blocked (`.env.example:27`). Template-store
  calls additionally pass `allowLoopbackHttp` only when the operator-configured
  `TEMPLATE_STORE_URL` is itself loopback HTTP; this supports the documented two-repo local
  acceptance flow without permitting loopback redirects from a public store or relaxing any
  other `safeFetch` caller. The CIDR allowlist and DNS-pinned dispatcher still apply.
- **Bound remote bodies by streaming, not by `Content-Length` alone.** Storage
  `uploadSimple` remote reads go through `readRemoteUploadBody` (20 MB running cap) so a
  malicious picture host with a missing/false header cannot exhaust the backend heap.
- **S3-compatible storage endpoints bypass `safeFetch` (the AWS SDK owns the socket), so they
  get the same policy on two layers.** Save-time: `StorageService.#assertSafeStorageUrls` runs
  `isSafePublicHttpsUrl` on tenant `endpoint`/`publicUrl` before persisting, so a rejected URL
  causes no outbound request. Connect-time: `makeS3StorageModule` and the R2 adapter pass the
  injected `ssrfSafeLookup` (the same lookup `ssrfSafeDispatcher` uses) to the SDK's
  `NodeHttpHandler` agents, pinning DNS and rejecting blocked literal IPs before any SDK request.
  The platform S3 base (`tenantId` extras) is operator-configured and does not use the tenant gate,
  but its SDK transport still enforces finite connection (10 s), overall request (30 min) and
  socket-inactivity (60 s) timeouts so a stalled operator endpoint cannot hang forever.

## Media paths — owned rows or safeFetch, never raw user paths

- **Never read a filesystem path straight from a request.** `MediaDto.path` accepts an
  absolute `http(s)` URL or an uploaded file reference. `PostsService.createPost` resolves
  every item through `FileService.getFileById(orgId, id)` (or `getFileByPath(orgId, path)`)
  and persists the stored `File.path`; an id or path that does not belong to the caller's
  organization is rejected with **400**. A relative `../` path has no `File` row and can
  never reach a filesystem sink. Campaign copy is the one explicit exception: it passes
  `onUnresolvedMedia` so a draft whose file was permanently deleted is still copied without
  that item, and the copy response reports the affected drafts.
- **`PostsService.updateMedia` reads stored posts and does not check ownership again.**
  It runs from `getPost`, `getPostsByGroup`, the publish activity, the public API and the
  agent's `posts.get` tool. A File row deleted after scheduling must still let the user
  open the post (writes were already gated by `createPost`).
- **Local reads are confined to `UPLOAD_DIRECTORY`.** `readOrFetch`
  (`libraries/helpers/src/utils/read.or.fetch.ts`) routes absolute `http(s)` URLs through
  `safeFetch` and resolves every local path with
  `resolveUploadPath` (`libraries/helpers/src/utils/media.path.ts`): NUL/`..` shape
  checks, `path.resolve` + `path.relative` containment, then a canonical `realpath`
  check so a symlink inside the upload root cannot escape it. Keep the return value as the
  sink argument — never `readFileSync(userSuppliedPath)`.
- **`ValidUrlPath` is an origin check, not a substring check.** When
  `RESTRICT_UPLOAD_DOMAINS` is set, `MediaDto` parses the URL and compares `host`
  (exact hostname, optional explicit port) against the comma-separated allowlist; traversal
  segments and non-`http(s)` schemes are rejected even when the variable is unset. Do not
  reintroduce `path.indexOf(domain) > -1`.

## Secrets at rest — EncryptionService

- **Never store secrets plaintext.** Encrypt via `EncryptionService`
  (`libraries/nestjs-libraries/src/encryption/encryption.service.ts`) — a thin wrapper
  over `AuthService.fixedEncryption`/`fixedDecryption` in
  `libraries/helpers/src/auth/auth.service.ts`.
- Algorithm: AES-256-GCM, random 12-byte IV, stored value prefixed `v2:`
  (`V2_PREFIX`, `auth.service.ts:5-8`). `fixedDecryption` is **GCM-only** (v1.0.0):
  it throws on any non-`v2:` value — the legacy AES-256-CBC read path and the
  deterministic CBC writer (`encryptDeterministic`) were removed. Pre-v1 stored
  values are rewritten to `v2:` at boot by the ledger-gated **"legacy secret
  re-encryption"** backfill step (`backfill.service.ts`, CBC reader:
  `database/seeds/legacy-cbc.crypto.ts`). A second reconciliation,
  **"skool legacy cookie rows"**, runs after that step and repairs the pre-v1.7
  Skool extension rows that were stored as a signed JWT (re-encrypted when the
  signature verifies, otherwise flagged `refreshNeeded` with the value kept), and
  organization export recovers the same value instead of failing.
- Key: `ENCRYPTION_KEY` (base64/hex/raw, normalized to 32 bytes) if set, else derived
  as `sha256(JWT_SECRET)` (`getEncryptionKey`, `auth.service.ts:10-33`).
- **Single-key model:** one deployment-wide key encrypts every secret — there is NO
  per-org crypto key. "Org-scoped" means DB-column-scoped; cross-org isolation is
  enforced by query scoping (repositories filtering by `organizationId`), not by
  crypto. Per-org reads go through `EncryptionService`, global reads through
  `AuthService.fixedEncryption` — same key behind two routes; never cross them for one
  row.

## Redis — no blocking commands on the shared client

- **Never run `BRPOP`/`BLPOP`/`BRPOPLPUSH` on the shared `ioRedis` client.** Why: a
  blocked shared client stalls every pipelined command, including the per-request
  throttler check (`ThrottlerStorageRedisService(ioRedis)`,
  `apps/backend/src/app.module.ts:72`). Enforcement pattern: `ioRedis.duplicate()` for
  the blocking worker — exemplar `rag.service.ts:708`
  (`private readonly _workerRedis = ioRedis.duplicate()`).

## Inngest — idempotency ids must be event-unique

- A constant event `id` black-holes reschedules (Inngest dedupes on it). Why: refresh
  chains and recurring sends must each land as a new event. Enforcement examples:
  `apps/backend/src/inngest/functions/refresh-token.ts:81-83`
  (`` `refresh_${integrationId}_${randomUUID()}` ``, F3 comment);
  `autopost-process.ts:21` deliberately sends **no** id so hourly hops are not deduped;
  `post-publish.ts:512` keys repeats by post/index/createdAt. See `agents/jobs.md`.

## Authentication — no account enumeration

- `POST /auth/resend-activation` responds `{ success: true }` for every address —
  unknown, pending, or already activated — and only a pending account sends mail.
  The enqueue is fire-and-forget, so response timing does not depend on it either.
- `POST /auth/login` runs the bcrypt compare against
  `AuthService.DUMMY_PASSWORD_HASH` (a fixed cost-12 hash,
  `apps/backend/src/services/auth/auth.service.ts`) when the email is unknown, so
  the bcrypt work is not skipped and response timing does not reveal registration.
  Both routes return the same body/status for every case, with one exception: login
  may answer `User is not activated` for a pending account, but only after the
  password matches, so a caller without the password learns nothing. Specs:
  `auth.controller.spec.ts`, `auth.service.spec.ts`.
- `POST /auth/register`, including invite acceptance, returns the same status/body
  for new and existing LOCAL emails when email delivery is configured: both return
  `{ activate: true }` and the `activate` header. Existing accounts receive an
  account-exists email notice instead of an error, never receive auth cookies or a
  new session, and burn equivalent cost-12 password work. When the existing account
  is still pending activation, the notice carries a fresh purpose-scoped activation
  link (`purpose: 'activation'`, 7-day `exp`) bound to the account's newest active
  session when one exists; otherwise the link carries no `sid` and `activate`
  creates the session. An activated account's notice has no
  activation link. The notice also links sign-in
  (or the `/?org=<jwt>` invite URL when an invite cookie is present) and
  password reset. An invite is read-only pre-checked with
  `OrganizationService.assertInviteUsable`, which returns the same consumed,
  missing-org, seat and role errors `createInvitedUser` would, so a used or
  invalid invite does not reveal whether the address has an account. Registration
  mail enqueue is not awaited on either path, so delivery latency is not an
  enumeration signal.
  **Self-host exception:** with no email provider a new account is signed in at
  once, so an existing LOCAL email keeps the explicit `400 Registration failed`.
  Apart from this exception and login's `User is not activated` answer after a
  matching password, these routes return the same body/status for every case.
  Specs: `auth.controller.spec.ts`, `auth.service.spec.ts`,
  `organization.repository.spec.ts`.
- `POST /auth/forgot` responds `{ forgot: true }` for unknown, provider-backed and
  LOCAL addresses. Only a LOCAL account enqueues reset mail, and the request does
  not await the enqueue; failures are logged without changing the response.
  Specs: `auth.controller.spec.ts`, `auth.service.spec.ts`.

- **Activation chooses the password.** `POST /auth/activate` must carry a new
  password (`ActivateUserDto`), and `activateUserWithPassword` writes its hash and
  `activated: true` in one update. The password stored when a LOCAL account was
  registered is never trusted or preserved: a pending account can be created by
  someone who does not own the mailbox (KAN-864), so the password they chose must
  stop working as soon as the mailbox owner completes the emailed link. The
  activation page is a set-password form; it does not activate on page load.
  Specs: `auth.service.spec.ts`, `users.repository.activation.spec.ts`,
  `after.activate.spec.tsx`.

## JWT

- Verification pins `algorithms: ['HS256']` — no `alg: none` / algorithm confusion.
  Enforcement: `AuthService.verifyJWT` in `libraries/helpers/src/auth/auth.service.ts`.
- New tokens carry `exp` with sliding renewal: `AuthService.signJWT` in
  `libraries/helpers/src/auth/auth.service.ts` sets `expiresIn: '30d'`. Browser session
  JWTs also carry `sid`; `AuthContextResolver` and `getValidSession` reject a missing,
  revoked, expired, or wrong-user `Session` on every HTTP and collaboration resolution.
  Sliding renewal preserves `sid` and extends the session for 30 days when either the
  JWT or session enters the seven-day renewal window; refresh-token rotation also extends
  it. Guarded extension never revives a revoked or expired session. Legacy unbound session
  tokens remain valid only until their existing `exp` and are not sliding-renewed.
  Session-auth verify sites **require** `exp` (`auth-context.resolver.ts`,
  including the `/collaboration` socket via `CollaborationGateway`) — legacy exp-less
  session tokens are rejected. Non-session flows (invite/reset/activation/webhook/extension)
  verify only tokens they minted via `signJWT`, which always embeds `exp`.
- **Password-reset and activation tokens are purpose-scoped** (`signPurposeJWT`). Reset links
  carry `purpose: 'password_reset'` with a real 20-minute `exp` and an HMAC of the current password
  hash; `forgotReturn` requires the purpose and a matching fingerprint, so a link is single-use and
  dies on any password change. Activation links carry `purpose: 'activation'` with a 7-day `exp`.
- Activation links are signed with `purpose: 'activation'` and a 7-day `exp`, and
  carry the newest active session id (`sid`) when there is one. `activate` accepts
  that purpose or a legacy
  purpose-free pending-activation link, requires a new password in the same request,
  and returns the invalid-link result for reset, session and malformed tokens before
  any user lookup or session signing.
- **Session verification rejects non-session shapes**, not just the `purpose` claim
  (`AuthService.isSessionPayload`): the pre-purpose reset link shape (`{ id, expires }`) and the
  pending-activation shape (`activated: false`) are rejected by `AuthContextResolver` and therefore
  the HTTP/public-API middleware and collaboration socket auth.
- `activate` accepts the activation purpose or a legacy purpose-free pending-activation link
  (`activated: false`); reset, session and malformed tokens return the invalid-link result before any
  user lookup. `UsersRepository.getUserByEmail` returns `null` for an empty email without querying
  Prisma.
- Invite-cookie verification requires non-empty string `orgId` and invite `id` claims plus a valid,
  strictly future `timeLimit`. Purpose-free invites remain supported until invite tokens gain a
  purpose claim; any `purpose` other than `invite` is rejected.
- **Enterprise provisioning is a separate credential domain.** The `/enterprise/create-user`,
  `/enterprise/url`, `/enterprise/delete-channel`, and `/public/modify-subscription` routes verify
  HS256 with `ENTERPRISE_PROVISIONING_SECRET`, never `JWT_SECRET`; they require
  `purpose: 'enterprise-provision'`, `iat`/`exp`, and a positive lifetime of at most five minutes.
  The secret must be at least 32 characters and different from `JWT_SECRET`; unset or invalid
  configuration disables provisioning. Session, reset, activation, invite, wrong-purpose, expired,
  and session-secret-signed tokens cannot reach `createMaxUser`, the organization lookup, channel
  deletion, or `modifySubscriptionByOrg`. The `create-user` route also requires a
  non-empty `id`, a valid `email`, and a 1–64 character `saasName` restricted to letters, digits,
  `_`, and `-` (alphanumeric at both ends); missing or literal `undefined` values are rejected.
  The modify-subscription payload requires a non-empty `orgId` and a known `billing` tier.
  Enforcement: `AuthService.verifyEnterpriseProvisioningJWT`, `EnterpriseController.createUser`, and
  `SubscriptionService.modifyFromJwtToken`.
- Password reset revokes every session belonging to the user. Password change revokes
  every session except the current one (the JWT `sid`, or, for a token issued before
  sessions were bound, the live session behind the refresh cookie); when neither
  identifies a session, all sessions are revoked. Revocation happens only after the
  password update succeeds.
- IDs/secrets use CSPRNG (`crypto.randomBytes`, `crypto.randomUUID`) — never
  `Math.random` for tokens.
- OAuth login exchanges the provider code server-side and hands the browser a
  short-lived, provider-bound, **single-use signed ticket**
  (`issueProviderLoginTicket`), not a raw provider access token. Its `jti` is
  burned from Redis on redemption, so a replay is rejected. `/auth/register` and
  `/auth/login` verify that ticket and never call a provider adapter with a
  client-supplied token, so a token minted for another OAuth app on the same
  provider cannot be replayed as a login
  (`apps/backend/src/services/auth/auth.service.ts`).

- Refresh fails closed for deactivated accounts. `AuthService.refreshAccessToken`
  resolves the session owner *before* rotating and rejects `activated === false`, so a
  deactivated account gets no login success, no JWT and no fresh refresh token. The
  pre-activation session is deliberately left intact so email activation can still use it.
  The collaboration socket handshake resolves through the same `AuthContextResolver` as
  HTTP, which rejects a deactivated user (and disabled org memberships) before joining a room.

## Collaboration rooms, permissions, and resource limits

- `/collaboration` accepts only rooms named `design_<id>`, resolved to an active, non-deleted design
  in the authenticated organization before joining. Other room names and unknown, foreign, or
  unreadable designs are refused with close code `4003`; members need `media:read` or
  `media:manage` to join.
- Only members with `media:update` or `media:manage` may apply and broadcast Yjs updates.
  Read-only members still receive the initial document and peers' updates, but their outbound
  updates are discarded. Platform super-admins retain the same RBAC bypass as HTTP requests.
- Access is re-checked every 60 seconds: the collaboration handshake's authentication inputs are
  re-resolved through `AuthContextResolver`, so a revoked/expired session, deactivated account, or
  disabled membership closes the socket with `4002`. A member who loses `media:update` stops
  writing, and a member who loses read access, or whose design is deleted, is closed with `4003`.
- WebSocket messages and the complete merged Yjs document are both capped at 8 MiB. The frame cap
  equals the document cap because a joining client pushes its full state; `ws` `maxPayload` closes
  oversized frames with `1009`. A document above the ceiling is checked without mutating the live
  document, is not broadcast, and closes only its sender with `1009`. The Designer treats these
  closes as final instead of reconnecting, so a design too large to sync stays save-only.
- An organization may retain at most 50 rooms and a room may have at most 20 connections. When a
  new room would exceed the organization cap, an empty room awaiting cleanup is evicted first;
  only when no empty room exists is the join refused with `4004`. Excess connections close with
  `4005`. Enforcement: `CollaborationGateway._authorizeRoom`, `_handleConnection`,
  `_evictEmptyRoom`, and `WebSocketServer` options in
  `apps/backend/src/services/collaboration/collaboration.gateway.ts`.
- Frames received while socket authentication and room authorization are pending are buffered in
  arrival order and replayed only after access succeeds; refused sockets discard them without
  joining a room. The pre-auth buffer is capped at 8 MiB per connection, matching the document and
  frame limits (crossing it closes with `1009`), and is discarded when the client disconnects
  before authentication resolves.
  Enforcement: `CollaborationGateway.initialize`, `CollaborationGateway._authorizeRoom`, and the
  authorized message handler in `apps/backend/src/services/collaboration/collaboration.gateway.ts`.

## Registration bootstrap

- With `DISABLE_REGISTRATION=true`, non-`GENERIC` sign-ups are allowed only while the deployment
  has no organization (the first-user bootstrap); `GENERIC` OIDC stays exempt. `AuthService.canRegister`
  is the early refusal, but the authoritative check lives in
  `OrganizationRepository.createOrgAndUser({ enforceBootstrapLimit: true })`: the organization count
  and the first insert run in one transaction under a Postgres transaction-scoped advisory lock, so
  concurrent bootstrap attempts cannot create more than one tenant.

## Collaboration design permissions

- `/collaboration` rooms named `design_<id>` resolve an active, non-deleted design in the
  authenticated organization before joining. Unknown, foreign, and unreadable designs are refused
  with close code `4003`; members need `media:read` or `media:manage` to join.
- Only members with `media:update` or `media:manage` may apply and broadcast Yjs updates.
  Read-only members still receive the initial document and peers' updates, but their outbound
  updates are discarded. Platform super-admins retain the same RBAC bypass as HTTP requests.
- Access is re-checked every 60 seconds: the handshake authentication inputs are re-resolved,
  closing with `4002` when the session/account is no longer valid. A member who loses
  `media:update` stops writing, and a member who loses read access, or whose design is deleted, is
  closed with `4003`.
  Enforcement: `CollaborationGateway._handleConnection`, `CollaborationGateway._authorizeRoom`,
  and its message handler in `apps/backend/src/services/collaboration/collaboration.gateway.ts`.
- A failed identity, membership, or design lookup during the initial handshake closes with `1011`
  (temporary error), not `4002`/`4003`, so the Designer retries with exponential backoff (2 s → 30 s).
  `1009` and `4001`–`4005` are permanent refusals: the Designer stops reconnecting. An oversized
  design (`1009`) shows “Too large for live collaboration”; the other codes show “Collaboration
  unavailable”. Both persist until the user turns collaboration back on.
  Enforcement: `CollaborationGateway.initialize` and
  `apps/frontend/src/components/media-tools/designer/collaboration.ts`.

## API keys — the membership is the grant

- An API key authenticates only while its granting user has an **enabled**
  `UserOrganization` row in the key's own organization. `ApiKeysRepository.findActiveByHash`
  returns `null` otherwise (removed membership = no row, seat-disabled = `disabled: true`),
  and `resolveApiKeyRole` maps the membership's real role — never synthesize a
  `member`/`owner` fallback in the middleware or MCP resolver. A membership in a
  different org never keeps a key alive.
- Removing a teammate (`OrganizationRepository.deleteTeamMember`) revokes their active
  API keys for that org in the same transaction as the membership delete, so a later
  re-invite cannot revive the old credential.

## Federation (Postmill ID)

- `id_token`s for first-party SSO are **RS256** with the auto-generated instance key
  (`InstanceIdentity` table, private PEM encrypted via `EncryptionService`) — never
  the HS256 `JWT_SECRET` session key. The table is a **singleton per deployment**:
  every insert carries the fixed `singletonKey` (`instance`), so replicas racing
  their first use collide on the unique index and converge on one persisted identity
  instead of persisting divergent keys; every replica then advertises that kid over
  JWKS. Separate deployments never share a key.
  Enforcement: `libraries/nestjs-libraries/src/database/prisma/federation/federation.service.ts`.
- There is **no client registration**: the audience is fixed
  (`postmill-template-store`) and codes are only sent to redirect URIs on the
  `FEDERATION_TRUSTED_REDIRECT_URIS` allow-list (exact match). PKCE S256 is
  mandatory; codes/`posf_` tokens are sha256-hashed at rest, codes single-use.
- Claims are **scope-gated** (`profile`/`email`/`org` only — never `mcp:*`); the org
  claim is always the consent-context org from the `FederationGrant` row, never
  client-supplied.
- `templates:install` is the first **capability** (write) scope: it grants no claims
  and authorizes `POST /federation/install-template` (install a `.pdesign` into the
  granting org). It is never in the omitted-`scope` default (identity scopes only),
  is persisted on the grant at consent time, and is re-checked from the stored grant
  on every call — a revoked grant or expired token fails closed
  (`FederationRepository.findByAccessToken`). Federation access-token lookup **and
  authorization-code exchange** require an activated granting user with an enabled membership in the
  grant's own organization, so disabled/removed memberships and user deactivation invalidate existing
  `posf_` tokens immediately, and a code issued before the change cannot be exchanged
  (`FederationService.exchangeCode` returns `invalid_grant` and signs nothing). An enabled membership
  in another org does not count. Consent and install also resolve the granting member's **current**
  `media:create`/`media:manage` through `RolesService` (the `OrgRbacGuard` path), so a read-only member
  cannot grant it and a later role downgrade or removed/disabled membership closes existing tokens
  (`403 access_denied`). Admin removal (`OrganizationRepository.deleteTeamMember`) and self-service
  leave (`OrganizationRepository.leaveOrganization`) also delete that membership's OAuth
  authorizations and federation grants and revoke its active org API keys in the same transaction as
  the membership, so a re-invite cannot resurrect old credentials.
- `email_verified` is an **explicit stored proof** (`User.emailVerified`), never
  `User.activated`: OAuth users are created activated, LOCAL users auto-activate when email
  delivery is off, and an email-less provider lets the user type any address. True only after
  an activation-link click, a provider-asserted verified address, or the authenticated
  re-verification flow (Account settings → Security → `POST /user/email-verification`, then
  the purpose-scoped emailed link consumed by `POST /auth/verify-email`); placeholder
  (`*.login.postmill.local`, wallet/Farcaster) addresses are never verified. Pre-upgrade
  accounts are not backfilled from `activated` for this reason.
- **Discovery uses the entered public app host.** `apps/frontend/src/proxy.ts` rewrites the exact
  `/.well-known/postmill-identity` path to `BACKEND_INTERNAL_URL` before auth redirects; both
  bundled nginx configurations route it directly to NestJS as a fast path. Advertised endpoints
  come from environment configuration, never a hostname derived from the request. Same-host
  instances need no API subdomain; separate API hosts remain supported and advertise their
  configured issuer. `FEDERATION_ISSUER` remains the explicit override, followed by
  `NEXT_PUBLIC_OVERRIDE_BACKEND_URL`, `BACKEND_URL`, then `NEXT_PUBLIC_BACKEND_URL`.

## Authorization codes — single-use under concurrency

- OAuth (`POST /oauth/token`) and federation (`POST /federation/token`) authorization
  codes are consumed by a conditional `updateMany` that requires the presented code
  hash to still be on the row. Concurrent exchanges race on that single UPDATE: exactly
  one wins, the losers get `invalid_grant`, and a loser can never overwrite the winner's
  persisted access/refresh token or `posf_` token. Enforcement:
  `OAuthRepository.exchangeCodeForToken`, `FederationRepository.markCodeExchanged`.

## Template store OAuth client

- `TemplateStoreService` is the only pairing/token path. Registration covers all seven store scopes, while selling consent requests only `profile:read templates:publish`; registration eligibility never implies grant consent.
- Instance registration secrets use `AuthService.fixedEncryption`; organization access/refresh tokens use `EncryptionService`. Neither route may return credentials to the browser. Redis OAuth state is CSPRNG-generated, PKCE-S256-bound, org/user-bound, one-time and ten-minute-lived.
- Refresh uses a per-grant lock and conditional persisted rotation. Never retry an unread refresh outcome; mark the pairing for explicit repair. Store API 401/403 responses likewise surface repair rather than leaking tokens or retrying indefinitely.
- `TEMPLATE_STORE_URL` and the effective federation trusted redirect list must agree on the exact store Postmill ID callback. `/settings/templates/callback` must retain its explicit pre-login proxy rule so a store code is never sent to the GitHub/Generic login exchange.

## Organization OAuth grants — revocation is permanent

- Revoking an approved OAuth app destroys the grant's access and refresh credentials
  (`accessToken`, `tokenExpiresAt`, `refreshToken`, `previousRefreshToken`, `refreshTokenExpiresAt`
  are nulled alongside `revokedAt`), and re-authorizing the app starts from a credential-free
  grant. A refresh token
  issued before a revoke can therefore never become valid again — resetting `revokedAt` alone is
  not sufficient. Enforcement: `OAuthRepository.revokeAuthorization`,
  `OAuthRepository.revokeAllForApp`, `OAuthRepository.createAuthorization`.

## Public design-share capabilities

- Client preview URLs carry a `randomBytes(32)` token in `/share/design/<token>` and
  `/public/design-share/:token`; management reads/writes require `media:update`, so viewers cannot lift
  or change the link. Team Can view remains session-authenticated and requires `media:read`.
- Public reads return only design/output/page display metadata, bounded comments, and approval. Never
  return the editable DesignerDoc, organization metadata, or asset URLs; preview PNGs render server-side
  with `private, no-store`. Resolve enabled + unexpired + non-soft-deleted design on every metadata,
  image, comment, and approval call, using a uniform 404 for invalid tokens.
- Comment/approval names cap at 80 characters and comment bodies at 2,000. Disabling comments rejects new
  submissions but preserves existing feedback. Approval is an atomic first-write-wins update. Public
  routes have tighter per-IP throttles and no session middleware; anonymous and authenticated image
  rendering share the same 600/hour budget. Preview components cache each output/page Blob for their
  lifetime, so back-navigation does not trigger another render and HTTP remains `private, no-store`.
  Team Can
  view is a read-only route, not an ACL for teammates who already have edit permission. Re-enabling a
  disabled link rotates its token once (conditional write; concurrent re-enables reuse the persisted
  token) and clears approval; a settings save writes `enabled` only to disable, and turning a link on
  goes only through `rotateTokenIfDisabled`, so a concurrent disable stays revoked. Every document
  update atomically clears approval
  for the new revision while retaining comments. Organization import regenerates and disables
  DesignShare tokens while retaining feedback.

## Public calendar-share capabilities

- Client calendar URLs carry a `randomBytes(32)` token in `/share/calendar/<token>` and
  `/public/calendar-share/:token`. One manageable link exists per campaign, brand, or whole
  organization. Management reads/writes require `posts:update` plus the `CAMPAIGNS` plan entitlement;
  public routes have no session middleware.
- Public reads return only an explicit display DTO: scope title, expiry, approval availability, and
  sanitized post content/media, platform display data, date, state, review state, and opaque
  share-scoped post references. Never return raw database IDs, organization metadata, credentials,
  settings, analytics, or integration tokens. Strip URL query strings from stored media/avatar paths.
- Resolve enabled + unexpired + non-deleted scope targets on every read and review mutation, using a
  uniform 404 for unknown, disabled, rotated, or expired links. Public reads are limited to 60/minute/IP
  and review mutations to 10/minute/IP; all return `private, no-store`.
- Settings saves write `enabled` only to disable; turning a link on goes only through
  `rotateTokenIfDisabled`, which rotates the token. A save must never write `true` or revive a
  link concurrently disabled by another request.
- Reviewer names cap at 80 characters and change notes at 2,000. Approvals are opt-in per link. Only an
  in-scope campaign `DRAFT` currently `pending` may transition, using an atomic first-write-wins update.
  Client approval stores the typed name/time but never schedules or promotes the post. Request changes
  uses `rejected` and stores the requester/time plus optional note. Internal review transitions clear
  stale client-review fields.
- Re-enabling a disabled link rotates its token; settings updates retain it. Rotation does not erase
  approvals already recorded on posts. Pro+ gates management; existing valid links remain usable until
  expiry or explicit disable.

## CSRF

- Required on cookie-authenticated mutating routes. Enforcement: every controller in
  the `authenticatedController` array (`apps/backend/src/api/api.module.ts:102`) gets
  `AuthMiddleware` + `CsrfMiddleware` via `consumer.apply(...).forRoutes(...)`
  (`api.module.ts:213-214`) — a new authenticated controller MUST be added to that
  array.
- `CsrfMiddleware` (`apps/backend/src/services/auth/csrf.middleware.ts`): unsafe
  methods only (POST/PUT/PATCH/DELETE, :14); only when auth came from the `auth`
  cookie (:20-30) — header/API-key/OAuth clients are exempt (on the public API,
  `PublicAuthMiddleware` selects `Authorization` and stamps `authSource`
  `api-key`/`oauth` before this middleware runs, so an ambient dashboard cookie
  does not impose CSRF on that request); double-submit compare of `csrf_token`
  cookie vs `x-csrf-token` header with `crypto.timingSafeEqual`; mismatch → 403.
  Cookie-selected sessions still require the token even if an unused
  `Authorization` header is present.
- `/auth/login`, `/auth/register`, `/auth/activate`, and
  `/auth/oauth/:provider/exists` are origin-checked before credentials, invites,
  activation codes, OAuth exchanges, or cookies are processed: they call
  `assertTrustedAuthOrigin` (`apps/backend/src/services/auth/auth.origin.ts`). An
  `Origin` (or `Referer`) must match `FRONTEND_URL`/`MAIN_URL`, a `Sec-Fetch-Site`
  value must be `same-origin`/`none` when no URL source is present, and form content
  types with no browser source metadata fail closed. JSON without fetch metadata stays
  valid for non-browser clients; the frontend native-auth proxy forwards the browser's
  original `Origin`, so its JSON submission passes the same check. The native-auth proxy
  itself requires same-origin browser evidence (`Sec-Fetch-Site: same-origin`, or a validated
  same-origin `Origin`/`Referer` fallback) and rejects header-less form submissions before
  calling the auth API or relaying `Set-Cookie`.
- `/collaboration` WebSocket handshakes must include an `Origin` exactly matching
  `FRONTEND_URL` or `MAIN_URL`; missing and foreign origins are closed with `4003`
  before authentication (`CollaborationGateway.initialize`).
- Invite-bearing public authentication is origin-checked: `/auth/login`, `/auth/register`,
  and `/auth/oauth/:provider/exists` reject a request carrying the `org` cookie with 403
  unless `Origin` (or `Referer` when `Origin` is absent) matches `FRONTEND_URL` or
  `MAIN_URL`. Missing/untrusted source headers fail closed before credentials, OAuth codes,
  or invites are processed. `apps/frontend/src/proxy.ts` sets the invite cookie
  `SameSite=Lax`, including in development.
- `/auth/refresh` deliberately sits outside `authenticatedController`: it must run when the
  `auth` cookie is expired or missing, and `CsrfMiddleware` keys off `auth`, so neither guard
  covers the `refresh_token` cookie flow. `AuthRefreshMiddleware`
  (`apps/backend/src/services/auth/auth-refresh.middleware.ts`) is applied to
  `POST /auth/refresh` in `api.module.ts` and requires either a valid double-submit CSRF
  token or a same-site browser request — a trusted `Origin` from `FRONTEND_URL`/`MAIN_URL`,
  or (when Origin is absent) `Sec-Fetch-Site` `same-origin`/`same-site`/`none`; otherwise
  403. A cross-site browser request is refused whatever the token source, because a body
  token from the attacker's own session would otherwise sign the victim into that session.
  Only a client that sends neither `Origin` nor `Sec-Fetch-Site` may refresh with a body
  token without the check. This closes the cross-site rotation/denial vector without putting
  `/auth/login`, `/auth/register` or the OAuth callbacks behind the session middleware.

## Global ValidationPipe

- `whitelist: true` + `forbidNonWhitelisted: true` (+ `transform`)
  (`apps/backend/src/main.ts:112-118`). Why: undeclared body fields are rejected, so
  mass-assignment of unexpected columns fails closed. Consequence: declare every new
  optional field on its DTO (with a validator) or requests carrying it 400.

## Throttling

- Effective by default: `ThrottlerModule.forRoot` ttl 3 600 000 ms, limit
  `API_LIMIT || 600` per hour, Redis-backed (`apps/backend/src/app.module.ts:58-73`);
  applied globally as `APP_GUARD → ThrottlerBehindProxyGuard` (`app.module.ts:81-84`).
- **Bucket scope — read this before assuming a global budget.** The key is
  `${controllerName}-${handlerName}-${throttlerName}` (base `ThrottlerGuard.generateKey`,
  not overridden) combined with the tracker from
  `ThrottlerBehindProxyGuard.getTracker`, which returns `req.org?.id || clientIp` (plus a
  coarse `posts`/`other` suffix). So the limit is **per (handler, org)** for authenticated
  routes and **per (handler, client IP)** only for unauthenticated ones; `clientIp` comes
  from `X-Forwarded-For` via `TRUST_PROXY_HOPS` (never blanket-trusted).
- Sensitive routes carry tighter per-minute `@Throttle()` overrides (login 10/min,
  register 5/min, AI 10-30/min, billing native verify 10/min — comment :62-68). Endpoints the
  frontend **polls** at a few seconds (job status, notifications) must raise the hourly cap
  instead — a 5s poll is 720/h and blows the 600/h default on its own. Organization export
  status (`GET /org-portability/jobs`) polls every 2s while a job is active (1,800/h) and
  carries a 3,600/h per-(handler, org) override; its hook also pauses polling on failure and
  surfaces a retry instead of revalidating a throttled bucket.
- CopilotKit `/copilot/chat` is policy-, guardrail- and budget-gated:
  `@CheckPolicies([AuthorizationActions.Create, Sections.MCP])`, `AiGuardMiddleware`
  (reads user messages out of the `{ method, params, body }` single-route envelope), and the
  model itself — the route builds `new CopilotRuntime({ agents: { default: new BuiltInAgent({
  model }) } })` on `AIModelProvider.governedLanguageModel('agent', orgId)`, which carries the
  budget check + usage recording and prompt/output guardrails + telemetry for both
  `doGenerate` and `doStream` (`apps/backend/src/api/routes/copilot.controller.ts` `_chatModel`).
  Guardrails honour the `GuardrailService` master switch: `guardrailSettings.enabled === false`
  disables all input and output guardrails (unset/`true` keeps per-guardrail flags authoritative).
  The guardrail chain's latency budget (`budget.maxLatencyMs`, default 500ms) also sets each
  guardrail's timeout; `@reaatech/guardrail-chain` 0.1.1 charges measured wall-clock latency
  and honours `skipSlowGuardrailsUnderPressure: false` (previously ignored by the builder).
  **No CopilotKit service
  adapter**: since `@copilotkit/runtime` 1.69 the single-route transport never calls
  `serviceAdapter.process()`, so any gate wrapped around it is dead code (Sentry
  POSTMILL-APP-D) — never reintroduce one.
- The budget check is two-layered: the org-wide
  ceiling (`Organization.aiBudget*`, reason `org_budget_exceeded`, applies even when the call
  resolves no single provider) and the per-provider cap (`provider_budget_exceeded`, keyed to the
  provider actually selected — including a non-active category default or fallback, not just the
  org's primary row); both map to **429** with `{ error: 'BudgetExceeded', message: <reason> }` so
  the frontend's `ai-error-display` recognises it. Monthly and daily windows are **UTC**: the day starts at 00:00
  UTC and the month at 00:00 UTC on day 1. Enforcement, in-flight leases, alerts, and the Usage tab
  must all use the same UTC windows so a non-UTC server host cannot grant a second day of headroom.
  Threshold-alert dedupe is persisted in Redis (`ai:budget:alert:*`, `SET NX EX` to the end of the
  UTC window) rather than process memory, so a restart or a second backend instance cannot resend an
  alert for a window that already alerted; without Redis (single-instance dev) an in-process set is
  the fallback.
  Admission is an **atomic in-flight lease**, not a read-only
  comparison: `checkBudget` takes a transaction-scoped PostgreSQL advisory lock per organization,
  counts `AIBudgetReservation` rows alongside live `AISpendLog` spend, and inserts a conservative
  lease before the provider call, clamped to the remaining headroom across every applicable cap;
  `recordSpend` writes the real spend and drops that lease in the same locked transaction. This
  makes concurrent callers on any instance share headroom instead of each spending the same
  remaining budget. A caller is rejected only once spend plus in-flight leases reaches the cap
  (minus the reservation buffer), not merely because its estimate exceeds a small remaining
  headroom. Callers that know the cost pass `reservationUsd`: media paths lease
  `OPERATION_COST_USD[operation]` (the flat per-operation estimate), AI text wrappers lease a
  token-based estimate from the prompt and requested/max output tokens, and the AI image wrapper
  leases `OPERATION_COST_USD.image`; `AI_BUDGET_RESERVATION_USD` is only the fallback when a
  caller supplies no estimate. Pre-flight/whole-run gates pass `{ checkOnly: true }` and must never
  be used immediately before a provider call. Abandoned leases expire after
  `AI_BUDGET_RESERVATION_TTL_MS`. Every lease site must release in a `finally` (streams also on
  error/cancel), because a leaked lease holds cap headroom until it expires.

## Disk-spooled uploads

Large uploads (`/media/designs/import`, `/federation/install-template`, `/files/upload-server`)
spool to `os.tmpdir()/postmill-uploads` through `FileInterceptor` + `diskStorage`. The route
handler unlinks the file in its `finally`, and `TempUploadCleanupInterceptor`
(`libraries/nestjs-libraries/src/upload/temp-upload-cleanup.interceptor.ts`) unlinks it when a
param pipe or the body `ValidationPipe` rejects the request before the handler runs — without
both, a rejected 1 GB upload is never reclaimed. Deletion is confined to the OS temp dir; any
new disk-spooled route must apply the interceptor alongside `FileInterceptor`.

## NOT_SECURED — dev-only toggle

- `NOT_SECURED` is parsed as a boolean: `true` or `1` enables it; `false`, `0`, or any
  other value leaves it off (the raw string is never tested for truthiness).
- `NOT_SECURED` relaxes hardening **only when
  `NODE_ENV === 'development'`**: `notSecuredDev` skips helmet (CSP/HSTS/frameguard/noSniff)
  (`main.ts`) and drops `Secure`/`sameSite` on auth/CSRF cookies
  (`csrf.middleware.ts`). The frontend applies the same gate: it omits
  `credentials: 'include'` only for the development relaxation (`(app)/layout.tsx`)
  and drops `Secure`/`HttpOnly` only there on the logout/invite/showorg proxy cookies
  (`proxy.ts`). Fatal configuration issues stop a production boot even when
  `NOT_SECURED` is set. Why the re-guard: a stray prod `NOT_SECURED` must not strip
  hardening or let a misconfigured deployment listen. Shared predicates:
  `libraries/helpers/src/utils/not.secured.ts` (`isNotSecuredDev`,
  `shouldFailFastOnFatalConfiguration`).
- Accuracy note: `CsrfMiddleware`'s token check itself has no `NOT_SECURED` branch, and
  `copilot.controller.ts` contains no `NOT_SECURED` reference — the toggle relaxes
  cookie/helmet transport flags (and selected dev shortcuts elsewhere); it is not a
  general middleware bypass. Dev/local only, regardless.
- The AI Designer Socket.IO handshake (`apps/backend/src/api/gateways/ai-designer.gateway.ts`
  `_authenticate`) skips its CSRF check under the same `isNotSecuredDev` gate — never on
  `NOT_SECURED` alone (pinned by `ai-designer.gateway.spec.ts`).
  Any new `NOT_SECURED` branch must call `isNotSecuredDev` instead of testing the raw env string.
- AI Designer `start`, `message` and `revise` attachment IDs are bounded DTO fields, but DTO validation is not
  authorization. The conductor's read-only preparation resolves every submitted live File through the current
  org, enforces count/type bounds and extracts documents before `start` creates/announces a session or writes
  config. Message/revise turns acquire the session turn before committing that preparation; busy or invalid
  requests release the claimed nonce with a typed, nonce'd error and never persist rejected attachments.
  Cross-org and soft-deleted IDs must never be merged or sent to an agent. Validated contexts are cached in the
  server-owned brief rather than re-extracted on every turn; Brand Knowledge is retrieved at planning with
  the actual intent, not during every intake turn. Recovery emits fixed category-specific text. Logs include
  the category and error name; typed provider failures add provider id/upstream status but omit response
  detail. Other error messages may appear in logs only after kernel `redactError` truncation and signed-URL
  masking. Raw errors never reach chat; credentials, attachment contents and stacks must not be logged or
  sent to Sentry.

## MCP scopes — `allowedScopes` and the user's role are ceilings

- Every MCP request must hold `mcp:read` (`DEFAULT_MCP_SCOPES`); that is the only required
  scope. `mcpsettings.allowedScopes` is an allow-list **ceiling**: `createMcpScopeStrategy`
  (`libraries/nestjs-libraries/src/chat/start.mcp.ts`) strips any token scope outside it
  before the scopes reach `access.scopes`, which the per-tool gate
  (`requireToolPermission` in `chat/tools/tool.helpers.ts`) checks. `mcp:read` is always
  inside the ceiling; unset `allowedScopes` = no ceiling. Never turn `allowedScopes` back
  into a required set — that locks read-only `pos_` tokens and non-admin API keys out of
  MCP entirely. The MCP entrypoints and the strategy read `mcpsettings` from
  `AiSettingsManager` per request (never capture it at boot), so disabling MCP or
  revoking a scope applies without a restart.
- The granting user's **current organization role** is a second ceiling shared by both
  credential types (`orgApiKeyMcpScopes` / `clampMcpScopesToRole` in
  `libraries/nestjs-libraries/src/chat/mcp-scopes.ts`): only a system `owner`/`admin` role
  (or a role-less platform super-admin) may hold `mcp:posts:write`; `viewer`, `member`,
  `editor`, and custom roles are capped at `mcp:read`. `resolveAuthContext` intersects
  OAuth `pos_` token scopes with that ceiling on every request, so a consent scope alone
  never grants write tools and a demotion takes effect immediately. `POST /oauth/authorize`
  (`apps/backend/src/api/routes/oauth.controller.ts`) resolves the approver's effective
  role through `RolesService` and clamps the persisted scope with
  `clampConsentScopeToRole` at consent time; a missing enabled membership fails closed.
- Cookie-authenticated web-agent (`access.mode = 'user'`) and comms (`'comms'`) turns are
  **not** authorized by mode. `CopilotController` / `CommsAgentActivity` resolve the member's
  effective role permissions once per turn; every registered tool enforces the exact
  resource/action its REST counterpart requires via `TOOL_PERMISSIONS`
  (`chat/tools/tool-permissions.ts`). A missing policy or unresolved permission set fails
  closed. `posts:create` on `/copilot/agent` only admits the route — it is not a blanket
  grant for delete/update/read tools.

## Sentry / logs — no secrets or PII

- Optional Epure mirroring uses the Sentry multiplexed transport, never a second SDK init. The primary
  Sentry DSN receives every envelope; only error `event` envelopes (exceptions and `captureMessage`) also go to Epure, after the same
  `beforeSend`/breadcrumb scrubbing. Replay, traces, profiles and logs stay Sentry-only. Epure failures
  or a 3-second secondary timeout cannot fail the primary Sentry result. `EPURE_DSN` and
  `NEXT_PUBLIC_EPURE_DSN` are public ingest keys, never PATs; unset/invalid means Sentry-only. Roll back
  by unsetting both and redeploying. The Epure origin is separately allowlisted in frontend CSP.
- Capture is disabled at source where possible; the scrubber is the backstop:
  `initializeSentry` (`libraries/nestjs-libraries/src/sentry/initialize.sentry.ts`) wires
  the shared helpers in `libraries/helpers/src/sentry/scrubber.ts` (re-exported by
  `libraries/nestjs-libraries/src/sentry/sentry-scrubber.ts`) into `beforeSend` /
  `beforeSendTransaction`, `beforeSendLog` and `beforeBreadcrumb`, and sets
  `openAIIntegration({ recordInputs: false, recordOutputs: false })`. The Next.js
  server, edge and client init (`libraries/react-shared-libraries/src/sentry/initialize.sentry.next.basic.ts`)
  applies the same helper. Enforcement points in the shared helper: the
  `SENSITIVE_FIELDS` set redacts header, cookie, body, extra and breadcrumb-data keys,
  matched case-insensitively (`isSensitiveField`) because Sentry stores Node's lowercased
  header names, and covers `authorization`, `x-csrf-token`, `x-api-key`,
  `proxy-authorization`, `set-cookie` and `client_secret`; credential-name variants
  also match by suffix (`password`, `token`, `secret`, `apikey`) so `repeatPassword`,
  `newPassword`, `providerToken` and `clientSecret` are covered while `tokenUrl`,
  `publicKey` and `tokenCount` stay visible; the `secretSettings` and provider-config
  `credentials` containers are redacted whole; `VALUE_PREFIXES` separately redacts
  credential-prefixed values; the `referer` header URL is scrubbed too, and `scrubUrl`
  also redacts the token path segment of `/auth/activate/<jwt>` and `/auth/forgot/<token>`
  in every URL it scrubs, including that `referer`; `SENSITIVE_QUERY_PARAMS` (`code`,
  `state`, `signature` plus the credential names) redacts secrets in `query_string`
  (string, object and tuple forms);
  `CREDENTIAL_PATH_PATTERNS` redacts credentials carried in the path itself (MCP
  `/mcp/:id`, `/sse/:id`, `/message/:id`, media-job webhook, org-export download, comms
  webhook, public share/report links and Meta data-deletion codes) from `request.url`,
  `event.transaction`, transaction `contexts.trace.data` (`url`, `url.full`, `url.path`,
  `http.url`, `http.target`, `http.route`), span descriptions and span data, breadcrumb
  URLs and messages, plus any Postmill token prefix in a path; structured URL fields
  (`request.url`, the `referer` header, breadcrumb URLs, Replay navigation/breadcrumb
  URLs, span/trace URL fields and `http.url` log attributes) keep the path and safe query
  parameters while credential query values (including `X-Amz-*`/`X-Goog-*` and
  signed-asset `sig`, `key`, `se`, `sp`, `sr`, `skoid` params), userinfo and credential
  path segments are redacted; every embedded URL in
  free-form text (exception values, `event.message`, `logentry`, `extra` strings and
  breadcrumb messages) is reduced to scheme + host, and Sentry's split outgoing-fetch
  `http.query`/`http.fragment`/`url.query`/`url.fragment` fields are dropped, so signed
  query credentials, userinfo, path and fragment tokens never reach Sentry (KAN-1200,
  KAN-2210);
  handshake request bodies are narrower: `code`/`state` are scrubbed only when the
  event route is an OAuth handshake or the account activation submission
  (`/integrations/social*`, `/integrations/(public/)provider/*/connect`,
  `/auth/oauth*`, `/oauth/*`, the comms/shortlink OAuth callbacks and
  `/auth/activate`), so a generic `code` on any other route is kept;
  `scrubLog` applies the same text and attribute scrubbing to Sentry Logs, which bypass
  `beforeSend`; `user.email`/`user.username` are always `[REDACTED]`; Inngest request
  bodies are dropped.
- Sentry Replay is masked at capture: the client `replayIntegration`
  (`libraries/react-shared-libraries/src/sentry/initialize.sentry.client.ts`) sets
  `maskAllText: true` and `maskAllInputs: true`, and `beforeAddRecordingEvent` runs
  `scrubReplayEvent` from the shared helper to redact credential query values and signed
  asset params: structured Replay URL fields (navigation/resource span `description`/`name`
  and breadcrumb `data.url`/`from`/`to`/`previous`/`route`) keep path and safe query
  context, while free-form messages and console arguments reduce embedded URLs to origin
  (relative paths still have credential query values redacted) and mask inline tokens.
  Replay frames never pass
  through `beforeSend`, so they need this separate hook. Replay is not started at all on a
  page load whose URL carries a credential (`shouldRecordSentryReplay`): any page load
  whose query carries a credential parameter (OAuth callbacks on `/integrations/social/*`,
  `/auth`, `/settings` and `/settings/templates/callback`), plus the path-borne activation
  and password-reset links (`/auth/activate/<jwt>`, `/auth/forgot/<token>`). The raw page
  URL is carried by the rrweb meta event and `replay_event.urls` / `request.url`, which do
  not pass through the recording hook.
- Render download failures keep the HTTP status and asset host/index but never the
  source URL's userinfo, path, query or fragment in logs, Sentry events, or the stored
  `MediaJob.error` (`media/design-render/render-assets.ts`,
  `ffmpeg-video-encoder.service.ts`, `video-render.service.ts`; shared helper:
  `libraries/helpers/src/utils/url-redaction.ts`).
- Persisted media job metadata that records a source URL (e.g. caption job
  `AIMediaJob.inputJson`) stores only its redacted origin via
  `redactUrlForTelemetry`, never userinfo, path, query credentials, or fragment.
- Use Nest `Logger`, scrub values before logging; never log decrypted credentials,
  tokens, or request bodies. (Email service logs a sha256-truncated recipient id, not
  the address — `email.service.ts:174-176`.)
- `TelemetryService.logGenAi` (`ai/governance/telemetry.service.ts`) logs structured
  provider-call fields through `createLogger` from
  `@reaatech/a2a-reference-observability`. As of 0.2.1 that logger recursively redacts
  structured fields whose normalized key is a credential name (`password`,
  `authorization`, `token`, `accessToken`, `refreshToken`, `idToken`, `apiKey`,
  `apiKeys`, `apiKeyIdentitiesJson`, `credential`, `credentials`, `clientSecret`,
  `secret`). Redaction applies to structured fields only, not message strings, so keep
  credentials out of messages/URLs and do not rely on `logGenAi` to scrub free text.
  The provider-call fields we log (`domain`, `providerId`, `version`, `ok`,
  `latencyMs`, `costUsd`, `error`) are unaffected.
- Short-link failure diagnostics reduce destination URLs — and any URLs echoed in provider
  error bodies — to scheme + host before logging (`short-linking/url-log-sanitizer.ts`).
  Never log the original path, query, fragment or userinfo; they can carry reset tokens,
  signed asset parameters, or invitation secrets (KAN-1187).

## System role keys and custom roles

- The keys `owner`, `admin`, `editor`, `member`, and `viewer` belong only to seeded system roles.
  Custom-role create requests and setup imports reject them with a bad-request error before any role
  rows are written; role updates cannot change a key. Role-key privilege checks must also require
  `isSystem`; a matching key on a custom role never grants owner/admin behavior. `GET
  /settings/roles/me` returns `isSystem` alongside the role key so frontend owner/admin gates fail
  closed for custom roles.
- Migration `20261210200000_rename_reserved_custom_role_keys` automatically renames existing custom
  roles with those keys to `custom-<key>` (adding a numeric suffix if needed). Self-hosters do not
  need to rename memberships or permissions manually: role IDs, assignments, names, and permission
  grants are unchanged. The new key appears in role-management and audit displays after upgrade.

## Two orthogonal access gates

- **Billing gate** — `@CheckPolicies(...)`
  (`apps/backend/src/services/auth/permissions/permissions.ability.ts`) +
  `PoliciesGuard` (global `APP_GUARD`, `app.module.ts:85-88`) → throws
  `SubscriptionException`, rendered as HTTP **402** by `SubscriptionExceptionFilter`
  (`main.ts:162`). Question: "has this org paid?"
- **RBAC gate** — `@RequirePermission(resource, action)`
  (`apps/backend/src/services/auth/rbac/require-permission.decorator.ts`) +
  `OrgRbacGuard` (global `APP_GUARD`, `app.module.ts:89-92`) → `ForbiddenException`
  HTTP **403** (`org-rbac.guard.ts:98`). Question: "is this member allowed?"
- `User.isSuperAdmin` bypasses RBAC (`org-rbac.guard.ts:75`) — **not** billing. A route
  may carry both decorators.
- **Operator-only actions need `SuperAdminGuard`, not just RBAC.** Plan grants
  (`POST /billing/add-subscription`) and refunds (`POST /billing/refund-charges`) move money or
  open paid capacity; `billing:manage` only proves the caller owns the org. Both routes carry
  `SuperAdminGuard` + an explicit `isSuperAdmin` handler check, so a tenant owner gets **403**.
  Apply the same gate to any new plan-granting or refund route; signed lifetime-code redemption
  (`POST /billing/lifetime`) is the exception — the operator-issued code is the authorization.
- Owner-sensitive role changes are stricter than the RBAC gate: changing another Owner's
  role through `PUT /settings/roles/team/:userId/role` or the legacy
  `PUT /settings/team/:id/role` requires the actor's membership to hold the system `owner`
  role (compared by role id, not key). A platform super-admin keeps the RBAC bypass. The
  last-enabled-owner guard still applies unconditionally.
- **Last-enabled-Owner invariant:** member removal and role changes reject demoting/removing
  the sole enabled Owner. Self-service `DELETE /user/me` applies the same rule to shared
  organizations: it returns **409** and changes nothing when the caller is the only enabled
  Owner, so ownership must be transferred first. Sole-member organizations are still erased
  with the account.

- `@CheckIntegratorPolicies(...)` is the credential-scoped variant of the billing gate:
  same `402` outcome, but enforced **only** for public-API credentials (API key / `pos_`
  OAuth token) and never for the dashboard session cookie. Use it on dual-consumed public
  routes where the in-app UI must stay ungated — e.g. `/public/v1/analytics/*` mutations
  (KAN-1609). `PoliciesGuard` merges these policies only when `PublicAuthMiddleware`
  stamped a header auth source.
- `@CheckPolicies` alone is **not** RBAC: a viewer on a paid plan passes it. `OrgRbacGuard`
  is allow-by-default, so every org-resource mutation needs `@RequirePermission` (or a
  justified `INTENTIONALLY_UNGATED` entry) — enforced by
  `apps/backend/src/api/routes/__tests__/rbac-coverage.spec.ts`, which counts only
  `REQUIRE_PERMISSION` metadata. `POST /copilot/agent` requires `posts:create` to admit the route;
  each Mastra tool then enforces its own resource/action (`TOOL_PERMISSIONS`, above).
- Channel OAuth-start GETs are state-changing and use `ChannelOAuthGuard`: new connections
  require `channels:create`, reconnects require `channels:update`, and the reconnect row ID or
  provider `internalId` must resolve in the current org before Redis state is minted. This guard
  applies to both dashboard and public-credential callers.
- API-key lookup, OAuth access-token authentication, OAuth refresh-token redemption, **and OAuth
  authorization-code exchange** require an activated granting user with an enabled membership in the
  credential's own organization. Disabled/removed memberships and activation changes therefore take
  effect without credential reissue, and a code issued before the change cannot be exchanged
  (`OAuthService.exchangeCodeForToken` returns `invalid_grant`); an enabled membership in another org
  does not count.
- Public API keys and OAuth access tokens use the granting user's current effective
  organization permissions on every route with `@RequirePermission`; they do not bypass
  RBAC. Role demotion applies without credential reissue. Their entitlement policies
  and OAuth consented-scope checks are orthogonal to RBAC.
- **Teammate email is behind team-read access.** Campaign creator and inbox `handledBy` payloads
  include email only when `RolesService.canReadTeam` confirms `members:read`/`members:manage`
  (or the platform super-admin bypass), matching `GET /settings/team`. Campaign notes and changelog
  payloads never include it.
  Public display names never fall back to email: they use `name: null`; campaign surfaces render
  `team_member_fallback` and the inbox handled-by label renders `comment_inbox.a_teammate`.

## Last enabled Owner invariant

- Every path that can remove an Owner — primary role assignment, the legacy role route,
  member removal, and account self-deletion — takes a transaction-scoped PostgreSQL advisory
  lock keyed by organization, then re-reads the enabled-Owner count and mutates in the same
  transaction. Why: a standalone count followed by a separate update/delete lets two
  concurrent requests each observe two Owners and remove both, stranding the organization.
  Enforcement: `database/prisma/owner-membership.guard.ts` used by
  `RolesRepository.assignRoleToMember`, `OrganizationRepository.changeTeamMemberRole`,
  `OrganizationRepository.deleteTeamMember`, and `DeletionService.deleteUser`.

## Self-service organization leave

- `POST /settings/team/leave` (`LeaveOrganizationController`) is **self-scoped**, not
  RBAC-gated: every authenticated member may remove their own membership, including roles
  without `members:manage` or `settings:read`. It is therefore not in the org-resource RBAC
  coverage set; gating it on any org permission would trap members whose role lacks it.
- The last **enabled Owner** cannot leave: `OrganizationService.leaveOrganization` rejects with
  403, and `OrganizationRepository.leaveOrganization` repeats the check under a transaction-scoped
  per-organization advisory lock before deleting anything. `User.isSuperAdmin` does not bypass
  this invariant.
- The leave transaction also deletes that user's `NotificationDigestQueue` and staged
  `NotificationDigestDelivery` rows for the organization (other organizations' rows stay),
  so a re-invite cannot deliver notifications queued before the leave. It retires the membership's OAuth authorizations, federation grants, and
  active API keys for that organization (matching `deleteTeamMember`); credentials for the user's
  other organizations stay untouched, and a re-invite cannot resurrect the old rows. The controller
  then moves the `showorg` cookie to the caller's next active organization, or clears it so the app
  lands on **No active workspace**.

## Team membership mutations

- `DELETE /settings/team/:id` requires `members:manage`, but that permission cannot target the
  caller: `OrganizationService.deleteTeamMember` rejects `actorId === userId` with 403 before any
  membership read, so clearing a bulk selection can never delete the caller or strand the
  organization without an owner. A member leaves an organization through the self-service leave
  flow above, when another member with `members:manage` removes them, or by deleting their account
  (`DELETE /user/me`).
- The Team table offers row selection only for rows `canManageMember` allows (not yourself; owners
  only when the actor is an owner), and Select all skips the rest. Bulk removal filters the
  selection through the same predicate again before issuing any DELETE.

## Brand Kits and Knowledge isolation

- Brand reads require `brands:read`; brand, font, template, and Knowledge mutations require the
  corresponding brand write action (`create`/`update`/`delete`), which the editor system role has.
  Members/viewers are read-only. The legacy `/ai/brand-profile` route uses the same permissions;
  it is not an `ai-config` bypass. Explicit brand ids are always resolved by `BrandsService` in the
  current org. Missing/disabled brands fail new writes/sessions, while existing Knowledge list/delete
  and in-flight visual runs degrade safely. Brand-kit quotas limit only creation, never existing reads.
- Org Knowledge enablement is not deployment enablement. Effective access is
  `globalEnabled && Organization.ragEnabled !== false`; an org cannot override an operator off-switch.
  Only `ai-config:update` may change the current org's setting. Platform vector settings and their
  read/write/test endpoints require `SuperAdminGuard` plus the explicit super-admin check.
  Brand-owned chunks carry `brandProfileId`; every brand-scoped index/search/list/delete path filters
  by org + brand, including native external-vector metadata filters. Legacy NULL rows require the
  explicit unassigned scope; omitted scope intentionally means org-wide and public IDs are stripped
  of internal prefixes. Disabled Knowledge is a typed client error and optional for visual generation,
  not an internal server error.

## Credential resolution — org config wins, env fallback is channels-only

- Resolution funnels through `IntegrationManager.getClientInformation(integration,
  orgId, configId?, requireEnabledConfig = false)` (`libraries/nestjs-libraries/src/integrations/integration.manager.ts`):
  1. per-org `OrgProviderConfiguration` (encrypted at rest) always wins;
  2. platform OAuth app from deployment env via `getEnvClientInfo`
     (`libraries/nestjs-libraries/src/integrations/channel-env-credentials.ts`) powers
     click-connect when the org brought no keys.
- New connections opt into `requireEnabledConfig`: an explicitly selected config must
  exist in the org, match the provider, and be enabled before any env fallback.
  Reconnect and maintenance callers retain the default disabled-config exception.
- The channels env path is **live, per-request, presence-based, never persisted** to a
  tenant row — and **channels only**. AI, short-link, and other provider domains get NO
  env fallback (their creds come from encrypted org config rows via the kernel).
- Direct-channel (`customFields`) and browser-extension credentials are submitted in a
  POST body to `/integrations/social/<identifier>/credentials`, validated against the
  provider descriptor, and staged encrypted in Redis under the one-time OAuth state
  (`custom:<state>:<identifier>`, 1h TTL). The callback URL/body carries only that
  opaque state — never passwords, API keys, or cookies — and the staged payload is
  consumed once by `social-connect`. Do not reintroduce base64 credentials in URLs.
- **Comms platform apps are the explicit, opt-in exception to "channels-only" — not an
  implicit env fallback.** When the operator configures a comms provider's platform app
  (`COMMS_PLATFORM_ENV_MAPPINGS`, `libraries/nestjs-libraries/src/comms/comms-platform-env.ts`),
  a user clicking Connect copies those credentials into the org's encrypted
  `CommsProviderConfig.credentials` and enables the row
  (`CommsConfigService.platformConnect` and
  `CommsConfigService.handleSlackOAuthCallback` in
  `libraries/nestjs-libraries/src/comms/comms-config.service.ts`). Resolution then
  reads that persisted per-org row. Without the user action nothing is copied.
  Org-scoped comms resolution (outbound delivery, the per-org token webhook) reads
  only the persisted row and never falls back to env. The shared platform webhook
  (`CommsPlatformWebhookService.handle`) uses the env credentials per request only to
  verify inbound signatures, under `orgId: 'platform'`. AI, short-link, and other
  domains still get no env fallback.
- CI guard: `tools/security/check-provider-credentials.mjs` scans the
  `libraries/nestjs-libraries/src/integrations/social` shims, the shared social
  base classes in `libraries/providers/kernel/src/domains/social-families`, and
  every social provider package's full `src/**/*.ts` surface (helper files
  included; `auth.adapter.ts`/`comms.adapter.ts` are other domains and exempt)
  for credential env reads, and enforces the short-link
  no-`process.env`/no-bare-`fetch()` rules.
  Tests: `node --test tools/security/check-provider-credentials.test.mjs`.

## Inbound comms webhooks — signed, token-routed, uniform 404

- `POST /webhooks/comms/:identifier/:token`
  (`apps/backend/src/api/routes/comms-webhooks.controller.ts`) is deliberately
  unauthenticated (registered in `controllers:` but NOT `authenticatedController`).
  Routing is the per-config CSPRNG `webhookToken` URL segment; any token/identifier/
  disabled mismatch returns a **uniform 404** (no oracle distinguishing "unknown token"
  from "disabled config").
- Every provider's own signature scheme is verified against the raw body BEFORE
  parsing: Slack HMAC (`v0:{ts}:{body}`, 5-min skew guard), Telegram secret-token
  header, Discord ed25519, LINE base64 HMAC — all via constant-time compares
  (`timingSafeStringEqual`, `kernel/src/domains/comms-verify.ts`). Bad signature → 401.
- The handler only verifies + enqueues Inngest events and responds immediately
  (Slack/Discord 3-second ack) — never run AI or DB-heavy work in-request. Connect
  codes are single-use, 15-min-TTL, claimed via an atomic guarded `updateMany`; the
  claim notifies the linked Postmill user in-app so a mis-delivered code is noticed.
- Comms credentials live encrypted on `CommsProviderConfig.credentials`; settings GETs
  mask them to per-field booleans; connect codes are returned only from link
  create/regenerate responses. Never log tokens, secrets, codes, or raw webhook bodies.

## Client-supplied storage paths — tenant ownership, never prefix-only

- A path accepted from the client (`/files/save-media`, `/files/bulk/save`) must resolve to an
  object the caller's organization owns. The platform upload root and platform bucket are shared by
  every tenant, so "starts with the public URL" is **not** ownership.
- Platform storage is tenant-partitioned: `StorageService.getOrgStoragePublicPrefixes` returns
  `<publicUrl>/<orgId>/` for the platform base. Org-owned provider configs keep their configured
  public URL (already org-scoped). Never re-broaden a platform prefix to the shared root.
- Local and platform-S3 adapters enforce the same boundary at read/remove time. `LocalStorage`
  resolves every key inside `UPLOAD_DIRECTORY/<tenantId>` and rejects a public URL whose leading
  key segment is another tenant; `PlatformS3StorageBase.objectKey` rejects keys outside
  `<tenantId>/`. Adapter confinement is the backstop when a caller passes a permissive prefix list.
- Delete paths come from the caller's `File` row (`getFileById(org, id)`), so adoption is the only
  way to acquire a foreign path. Fixing import acceptance fixes the later unlink too.
- Client-supplied storage paths are canonicalized to the adapter-resolved spelling (trim
  whitespace/C0 controls as platform-S3 does, strip query/fragment, decode percent escapes, parse
  http(s) URLs with WHATWG URL semantics for backslash and dot segments, collapse repeated segments)
  before reading and before `File.path` is persisted, so an alias cannot create a row whose stored
  spelling diverges from the object's storage identity. Only URL delimiters (percent, query,
  fragment, whitespace/control/non-ASCII) are re-encoded; literal path characters such as `+` and
  `@` stay literal because org-mounted S3-family adapters read the URL pathname verbatim as the
  object key. Legacy rows saved under a non-canonical alias are still recognized at cleanup time.
- Refusal cleanup checks that the canonical spelling resolves inside the caller's platform tenant
  namespace, resolves the owning adapter, and compares the adapter-resolved object identity (for
  example a flat org-mounted S3/R2/MediaLocker key extracted from the last path segment, a platform
  S3 tenant key, or a local disk path) as well as canonical spelling variants. It keeps the object
  when any organization's `File` row (live or trashed) references it via `path`, `thumbnail`,
  `metadata.generatedPosterUrl`, or `metadata.originalTiffPath` under any equivalent owned public base — including a same-basename
  flat-key alias under another directory of the same concrete bucket. Flat-key identities are
  restricted to adapters that actually use flat keys and scoped to the concrete provider/bucket
  (not the bare origin); unscoped basename or every-suffix identities must never be treated as
  ownership, and each secondary object (thumbnail/poster/retained original TIFF) is scoped to its own owning provider, so
  equal basenames in different directories, buckets, providers, or organizations do not block
  deletion or strand the deleted object's bytes. Organization-erasure tasks resolve the same
  bucket-scoped scope from their snapshot bucket/endpoint metadata. A failed or incomplete config-metadata
  lookup during cleanup fails closed (keeping the row/object/task for retry) and during identity
  persistence writes only the global unresolved guard without the v5 marker, never weaker provider-only
  v5 scopes. Stale/unresolved guard rows are scoped to the candidate's organization or same-bucket
  provider configs so an unrelated tenant's unresolved row cannot disable deletion; confirmed
  references stay global. Removal always passes the canonical spelling so a raw C0,
  whitespace, or backslash-dot alias that `importFromPath` accepted still unlinks the object.

## Organization portability — owner/admin import, owner-only export, encrypted, private

- `/org-portability/*` management routes are in `authenticatedController` (session + CSRF). Export
  requires the actual `owner` role; setup import requires `organization:update` at the guard and
  then the actual `owner` or `admin` organization role in `OrgImportService`. Platform super-admins
  get no special portability access: without an owner/admin membership in the destination
  organization, import rejects them and export stays actual-owner-only. The separate
  `/org-portability/download/:token` controller is public only for a CSPRNG, five-minute,
  one-time token issued by that owner.
- New exports use `postmill.org-export.v1.1`; import accepts v1 and v1.1. They store NDJSON domain
  payloads and content-addressed file and custom-brand-font assets. Provider credentials are removed
  from domain payloads and encrypted with a CSPRNG archive key using AES-256-GCM. The passphrase
  wraps only that key with scrypt (N=32768, r=8, p=1); no passphrase or plaintext secret is stored
  in jobs, logs, Sentry, or archive metadata. HMAC-SHA256 protects the manifest and asset inventory.
- In-flight archive keys exist only as `EncryptionService` ciphertext and are cleared on
  completion, failure, or expiry. Archives are mode-0600 files in `ORG_PORTABILITY_SPOOL_DIR`
  (default `${TMPDIR}/postmill-org-archives`, re-chmod-ed to 0700 on every use via `ensureOrgSpoolDir`), never public `/uploads` or public buckets; hourly
  cleanup removes expired archives and any unreferenced spool file older than 24 hours, and
  organization or owner deletion removes their archives after the transaction commits. The manifest authenticates each domain's exact NDJSON SHA-256
  as well as the asset inventory. Missing source objects are explicitly marked in the manifest.
- Billing entitlements, passwords, sessions, API keys, OAuth grants, and runtime state (including
  Template Store submissions) are excluded.
  Signed URL query strings are stripped. Archive/asset limits are configurable positive byte
  counts. The streaming writer has no ZIP64 support, so the archive ceiling is 4 GiB minus 1 MiB
  (4,293,918,720 bytes) and 65,000 entries, including when a larger override is supplied.
- Setup import is owner/admin-only, CSRF-protected, and restricted to an empty organization
  whose setup is incomplete. Uploads use sequential chunks into the same private spool. HTTP reads
  only the central-directory manifest; full domain/asset authentication runs in Inngest. The
  passphrase is used only to unwrap the key, which is stored as deployment-encrypted ciphertext and cleared on
  completion, failure and expiry. A transient validation failure also clears the key but preserves
  the spool for a fresh validation event without another upload; invalid archives are deleted. The
  worker verifies the archive SHA-256 before staging. All database changes and job completion share
  one transaction; staged paths are recorded for retry cleanup. Imported integrations/providers/
  automation are disabled, missing File rows are skipped with their references nulled, missing font
  entries are removed, thumbnails regenerate, and source bucket paths are never retained. Existing
  destination users are never auto-joined: active members receive the standard team invite flow
  issued as the importing owner/admin, disabled memberships are skipped, and historical authorship
  falls back to the destination organization owner (not the importing admin). Every imported custom
  role is checked against the importer's own permission ceiling before any role rows are written; a
  role above that ceiling fails the import job (status `failed`, nothing written, the archive must be
  uploaded again) with an error naming the role. Reserved system role keys are rejected the same way.
  Owners retain their full grant ceiling, and super admins retain the shared check's bypass, but super
  admins still need an owner/admin membership to import.
  An archive role above the importer's own assignment ceiling is not invited; it is listed as a
  skipped invitation in the job result and audit metadata so the owner can send it.

## Checklist

- [ ] No env AI-key read added anywhere; AI-off path still throws `AI_NOT_CONFIGURED_MESSAGE`.
- [ ] Provider resolution goes through `ProviderResolutionService` — no legacy registry references.
- [ ] New outbound HTTP to user-influenced URLs uses `safeFetch` (undici), not global `fetch`.
- [ ] New media/file reads resolve to an org-owned `File` row and stay inside `UPLOAD_DIRECTORY` (no raw `readFileSync` on request paths).
- [ ] New secrets encrypted via `EncryptionService` (`v2:` GCM); no plaintext secret columns.
- [ ] No `BRPOP`/`BLPOP`/`BRPOPLPUSH` on shared `ioRedis` — used `ioRedis.duplicate()`.
- [ ] New Inngest events have event-unique idempotency ids (or deliberately none).
- [ ] JWT verification still pins `['HS256']`; new tokens are CSPRNG-generated.
- [ ] New authenticated controllers are in `authenticatedController` (CSRF-covered).
- [ ] Cookie-authenticated routes outside `authenticatedController` have their own CSRF/same-site check (e.g. `POST /auth/refresh` → `AuthRefreshMiddleware`).
- [ ] New owner-destructive membership writes use the transaction-scoped owner lock and guard.
- [ ] New DTO fields declared with validators (global pipe rejects unknown fields).
- [ ] New routes considered against `API_LIMIT` 600/h global throttle; sensitive ones got tighter `@Throttle`.
- [ ] No `NOT_SECURED` behavior assumed beyond dev; prod hardening untouched.
- [ ] No secrets/PII in Sentry breadcrumbs, logs, or stored errors.
- [ ] New gated routes chose the right gate(s): `@CheckPolicies` (402) and/or `@RequirePermission` (403); `isSuperAdmin` not treated as a billing bypass.
- [ ] Plan-granting and refund routes are operator-only (`SuperAdminGuard` + explicit super-admin check), not merely `billing:manage` — signed lifetime-code redemption excepted.
- [ ] Channel credential changes keep org-config-wins order and channels-only env fallback;
      comms platform connect stays explicit and persists an encrypted per-org row (never a
      per-request env fallback).
