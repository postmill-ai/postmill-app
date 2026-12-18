# Security

This page documents the security controls built into Postmill. It covers defense-in-depth layers
from HTTP headers through encryption at rest, and is intended for operators who need to understand
or audit the security posture of their deployment.

## HTTP security headers (Helmet)

Applied in production via `helmet()` middleware. **Bypassed in development** — when `NODE_ENV` is
`development` (or unset), or when `NOT_SECURED=true` is set together with `NODE_ENV=development`. A stray
`NOT_SECURED` in production does not strip these headers.

```typescript
// apps/backend/src/main.ts:145-173
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", "'unsafe-eval'"],
      styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
      imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
      fontSrc: ["'self'", 'https://fonts.gstatic.com'],
      connectSrc: ["'self'", 'https://api.github.com'],
      frameSrc: ["'self'"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
    },
  },
  crossOriginEmbedderPolicy: false,
  crossOriginResourcePolicy: { policy: 'cross-origin' },
  frameguard: { action: 'deny' },
  hsts: {
    maxAge: 31536000,        // 1 year
    includeSubDomains: true,
    preload: true,
  },
  noSniff: true,
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  xssFilter: true,
}));
```

| Header / Policy            | Value                                 | Purpose |
|----------------------------|---------------------------------------|---------|
| HSTS                       | 1 year, includeSubDomains, preload    | Force HTTPS |
| Content-Security-Policy    | See directives above                  | Restrict script/style/media sources |
| X-Frame-Options            | `DENY` (via frameguard)               | Prevent clickjacking |
| X-Content-Type-Options     | `nosniff`                             | Prevent MIME sniffing |
| Referrer-Policy            | `strict-origin-when-cross-origin`     | Limit referrer leakage |
| Cross-Origin-Embedder-Policy | `false`                             | Disabled for CopilotKit/Swagger CDN assets |

### Frontend Content-Security-Policy

The Next.js frontend sends its own CSP from `apps/frontend/next.config.ts`. Its `connect-src` allows
`'self'`, the backend origin (from `NEXT_PUBLIC_BACKEND_URL`), the Sentry ingest origin (from
`NEXT_PUBLIC_SENTRY_DSN`), the Epure origin (from `NEXT_PUBLIC_EPURE_DSN`), and the fixed
Plausible, Stripe and Google Tag Manager endpoints. The Sentry and Epure origins are derived from
their DSNs at **build time**. Each is empty when its DSN is unset or unparsable, so the browser can
reach an error-reporting origin only if it was configured when the frontend was built. Changing
`NEXT_PUBLIC_EPURE_DSN` needs a frontend rebuild before the browser may post to the new origin.

## CSRF protection

Applied to all mutating requests (`POST`, `PUT`, `PATCH`, `DELETE`) on authenticated routes.

### Mechanism

1. On authentication, the server issues a `csrf_token` cookie (64 hex characters from CSPRNG
   random, 30-day expiry).
2. Unless `NOT_SECURED=true` is set with `NODE_ENV=development`, the cookie is `secure` + `sameSite: none`, `httpOnly: false`
   (must be JavaScript-readable to be forwarded as a header).
3. The frontend reads the `csrf_token` cookie and forwards it as the `x-csrf-token` header on
   every mutating request (via `useFetch`'s `custom.fetch.func.ts` and `csrf.header.ts`).
4. The CSRF middleware validates that the cookie and header values match.

### Exemptions

CSRF enforcement is **skipped** when:

- The method is `GET`, `HEAD`, or `OPTIONS`
- Authentication came from an `auth` header or API key (not a cookie) — typical for n8n/Zapier/API clients
- There is no `auth` cookie on the request

Body fields are not an auth source, so they never exempt a request. `NOT_SECURED` does not disable
HTTP CSRF enforcement; it only relaxes the cookie flags below (in development).

```typescript
// apps/backend/src/services/auth/csrf.middleware.ts:37-48
// Exempt: header/API-key auth, or no cookie auth
if (!authFromCookie || authFromHeader) {
  next();
  return;
}
```

### Cookie attributes

| Attribute    | Default | Dev (`NOT_SECURED=true` and `NODE_ENV=development`) |
|--------------|---------------------------|------------------------|
| `secure`     | `true`                    | not set |
| `sameSite`   | `none`                    | default (lax) |
| `httpOnly`   | `false`                    | `false` |
| `expires`    | 30 days                   | 30 days |

## SSRF protection (safeFetch)

All outbound HTTP to user-influenced URLs goes through `safeFetch`
(`libraries/nestjs-libraries/src/dtos/webhooks/safe.fetch.ts`). This covers webhook dispatch,
provider fetches, watchlist probes, and any code path that constructs a URL from user input.

### Defense layers

1. **`isSafePublicHttpsUrl(url)`** — pre-validates the URL before every hop:
   - Rejects non-HTTPS URLs
   - Resolves the hostname via DNS and rejects private/internal/reserved IPs:
     - Loopback: `127.0.0.0/8`, `::1`
     - Link-local: `169.254.0.0/16`, `fe80::/10`
     - Private: `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `fc00::/7`
     - Other reserved ranges
   - `SSRF_ALLOWED_PRIVATE_CIDRS` can opt-in specific CIDRs for self-hosted provider instances
2. **`ssrfSafeDispatcher`** — an undici `Agent` that blocks connections to private IPs at the
   network layer (second line of defense against DNS rebinding).
3. **Per-hop redirect re-validation** — `safeFetch` follows redirects manually (up to 5 hops),
   re-validating each redirect target through `isSafePublicHttpsUrl` before following.

```typescript
// libraries/nestjs-libraries/src/dtos/webhooks/safe.fetch.ts
export async function safeFetch(url: string, init?: RequestInit): Promise<Response> {
  let currentUrl = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!(await isSafePublicHttpsUrl(currentUrl))) {
      throw new Error('Blocked URL');
    }
    response = await fetch(currentUrl, {
      ...init,
      redirect: 'manual',
      dispatcher: ssrfSafeDispatcher,
    });
    if (response.status >= 300 && response.status < 400) {
      currentUrl = new URL(response.headers.get('location'), currentUrl).toString();
      continue;
    }
    return response;
  }
  throw new Error('Too many redirects');
}
```

**Never use bare `fetch()` on user-supplied URLs.** DTO validation alone does not survive DNS
rebinding or 30x redirects.

### Self-hosted media over `http://` (Pinterest video, LOCAL storage)

Because `safeFetch` enforces **HTTPS + public IP**, a self-hosted instance that serves its own media
over plain `http://` or from a private/internal address will now get a `Blocked URL` error where the
fetch previously worked. The concrete case is **Pinterest video posting**: the provider fetches the
media URL server-side through `safeFetch`, so a LOCAL-storage instance exposing media at
`http://<private-host>/uploads/...` fails the pre-flight validation.

To keep self-hosted media working with providers that re-fetch it:

- **Serve media over HTTPS** with a publicly resolvable hostname (the recommended fix), **or**
- Add the private range to `SSRF_ALLOWED_PRIVATE_CIDRS` (opt-in) so the internal media host is
  reachable. This narrows the SSRF posture — scope it to the exact CIDR your media host uses.

Managed/cloud storage (S3/R2/B2/etc.) is unaffected — those already serve HTTPS public URLs.

## Encryption at rest

Secrets stored in the database are encrypted with AES-256-GCM.

### Algorithm

- **Only**: AES-256-GCM with the `v2:` prefix. It is the sole accepted ciphertext format —
  older formats are not decrypted at read time.

```typescript
// libraries/helpers/src/auth/auth.service.ts:5-8
const GCM_ALGORITHM = 'aes-256-gcm';
const GCM_IV_LENGTH = 12;
const GCM_TAG_LENGTH = 16;
const V2_PREFIX = 'v2:';
```

### One-time re-encryption at boot

Because `v2:` is the only accepted format, any secrets stored under an older encryption
scheme must be rewritten once. A ledger-gated `BackfillService` step,
`backfill:legacy secret re-encryption`, runs **automatically at boot** before strict
reads matter, re-encrypting any old-format values to AES-256-GCM `v2:` in place. The
migration ledger guarantees it runs exactly once — self-hosters do not need to run
anything manually, but the first boot of an upgraded instance must complete before the
old format is gone for good.

### Key derivation

1. If `ENCRYPTION_KEY` is set:
   - Accepts 44-character base64 (decodes to 32 bytes) or 64-character hex (decodes to 32 bytes)
   - Pads or hashes shorter values with SHA-256
2. If `ENCRYPTION_KEY` is not set:
   - Falls back to `SHA-256(JWT_SECRET)`

```typescript
function getEncryptionKey(): Buffer {
  if (process.env.ENCRYPTION_KEY) {
    const raw = process.env.ENCRYPTION_KEY;
    if (raw.length === 44 && /^[A-Za-z0-9+/=]+$/.test(raw)) {
      const buf = Buffer.from(raw, 'base64');
      if (buf.length === 32) return buf;
    }
    if (raw.length === 64 && /^[0-9a-fA-F]+$/.test(raw)) {
      const buf = Buffer.from(raw, 'hex');
      if (buf.length === 32) return buf;
    }
    return crypto.createHash('sha256').update(raw).digest();
  }
  return crypto.createHash('sha256').update(process.env.JWT_SECRET || '').digest();
}
```

### What is encrypted

- `Integration.token` and `Integration.refreshToken` — OAuth access/refresh tokens
- `OrgProviderConfiguration` credentials — `clientId`, `clientSecret`, per-provider config
- `AIOrgProviderConfig` credentials — AI provider API keys
- `StorageProviderConfig` credentials — storage access keys
- `OrgShortLinkConfig` credentials — short-link provider API keys
- `MediaProviderConfig` credentials — media-generation provider API keys
- `AuthProviderConfig` — login provider `clientId`/`clientSecret`
- `InstanceIdentity.privateKeyEnc` — the instance's Postmill ID (federation) RS256 signing key
- Nostr private keys
- Browser extension cookies (Skool)
- Third-party API keys

Login refresh tokens are **hashed** (`sha256`), not encrypted — see Sessions below.

### Key rotation

The deployment uses a **single** at-rest key (`ENCRYPTION_KEY`, or `SHA-256(JWT_SECRET)`
when unset). Because there is one key, rotating it requires re-encrypting every stored
secret in a controlled migration:

1. Add a one-time, ledger-gated `BackfillService` step (see the migration runbook in the
   [Upgrading guide](./upgrading.md#manual-schema-sync)) that reads each encrypted
   column with the **old** key, then re-encrypts and writes it back with the **new** key.
2. Deploy with **both** keys available to that step, run it once (the migration ledger
   ensures it runs exactly once), then drop the old key.
3. Until multi-key support exists, do **not** rotate `ENCRYPTION_KEY` (or `JWT_SECRET`
   when it is the fallback) without this re-encryption step — every existing ciphertext
   would otherwise fail to decrypt. The `v2:` envelope can carry a key-id prefix in a
   future release to support overlapping keys; that is not implemented today.

> Startup safeguard: if `ENCRYPTION_KEY` is unset, the `ConfigurationChecker` logs a
> warning at boot (secrets are then keyed from `JWT_SECRET`). Set a dedicated 32-byte
> key in production.

## JWT security

| Property   | Value                                              |
|------------|----------------------------------------------------|
| Algorithm  | `HS256` (pinned — no `alg: none` or algorithm confusion) |
| Expiry     | 30 days for sessions (`signJWT` default `'30d'`); activation links 7 days (`signPurposeJWT`) |
| Renewal    | Sliding — new `exp` on each authenticated request  |
| `exp` claim| **Required** — session-auth verification rejects tokens without `exp` |
| IDs/secrets| CSPRNG-generated (`crypto.randomBytes`)            |

```typescript
// libraries/helpers/src/auth/auth.service.ts:70-78
static signJWT(
  value: object,
  expiresIn: SignOptions['expiresIn'] = '30d'
) {
  return sign(value, process.env.JWT_SECRET!, { expiresIn });
}
static verifyJWT(token: string) {
  return verify(token, process.env.JWT_SECRET!, { algorithms: ['HS256'] });
}
```

### Sessions & refresh tokens

Login also issues a **refresh token** backed by a `Session` row. The token itself is never
stored — only its SHA-256 hash (`Session.tokenHash`). `POST /auth/refresh` rotates the hash on
every use; **reuse of an already-rotated token revokes the session** (theft detection). Logout
revokes all of the user's sessions. While a super-admin is impersonating another user, logout revokes
only the administrator's current session (all of the administrator's sessions if the current one
cannot be identified) and never touches the impersonated user's sessions. Users see an active-device list (user agent, IP, last used)
with per-session revoke under Profile → Security (`GET /user/sessions`,
`POST /user/sessions/:id/revoke`, `POST /user/sessions/revoke-all`). Browser access JWTs carry the session id (`sid`), so revoking a session also ends that device's access token. Password reset
revokes all of the user's sessions. Password change revokes every session except the current one
(the JWT `sid`, or, for a token issued before sessions were bound, the live session behind the
refresh cookie); when neither identifies a session, all sessions are revoked.

## Lifetime AGENCY audit

`POST /enterprise/create-user` is an optional external provisioning hook. Before v2.0.0 it
accepted any HS256 token signed with `JWT_SECRET`, so a caller's own session, reset,
activation or invite token could create a lifetime AGENCY organization. v2.0.0 requires a
dedicated `ENTERPRISE_PROVISIONING_SECRET` and a purpose-scoped token (see
[Configuration](./configuration.md)), and disables provisioning when the secret is unset.

Deploy the fix first. Then audit existing lifetime AGENCY organizations on any instance that
exposed the backend publicly, including self-hosted deployments. The audit is strictly
read-only:

```bash
DATABASE_URL=postgresql://... \
  node tools/db/audit-legacy-agency-orgs.mjs \
  --output ./legacy-agency-audit-$(date +%F).json
```

Or run the SQL directly:

```bash
(umask 077; psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
  -f tools/db/audit-legacy-agency-orgs.sql > legacy-agency-audit.txt)
```

Both commands above need a source checkout with `node_modules` installed. A Docker Compose
install has neither on the host, but the image ships the runner and the Compose service already
sets `DATABASE_URL`, so run it in the app container instead (substitute your app container name,
`postmill` for the Compose quick-start, if it differs):

```bash
(umask 077; docker exec -w /app postmill node tools/db/audit-legacy-agency-orgs.mjs \
  > legacy-agency-audit-$(date +%F).json)
```

The JSON goes to stdout and the summary to stderr in the Docker form; direct `psql` writes
its text reports to stdout. Both redirected forms use `umask 077` to keep the evidence file
private to the host user.

The SQL opens `BEGIN TRANSACTION READ ONLY`, sets a statement timeout, and ends with
`ROLLBACK`; the runner additionally refuses to trust results unless
`transaction_read_only` is `on`.

Review the reports:

| Report | Meaning |
|---|---|
| `legacy_lifetime_agency_candidates` | Every active lifetime AGENCY subscription with its organization, users, provisioning id (`###<id>` suffix), risk flags and risk level. |
| `email_pattern_distribution` | Distinct `+alias`/fallback email patterns and counts. Use it to spot unexpected `saasName` values. |
| `soft_deleted_lifetime_agency` | Lifetime AGENCY subscriptions with `deletedAt` set; outside the active entitlement surface but preserved as evidence. |

Risk levels:

- **critical** — a user email contains `+undefined@` or matches the
  `undefined+<random>@postmill.ai` fallback. These are direct artifacts of the legacy
  endpoint being called without a real `saasName`.
- **high** — the organization name ends in `###<provisioning id>` and/or the subscription
  has the legacy 1,000,000-channel yearly lifetime shape. Compare these with the
  provisioning records you expect; they include legitimate enterprise tenants.
- **review** — other lifetime AGENCY rows.

For every critical/high row, record the organization and user IDs, creation timestamps,
email pattern, and whether the tenant matches an expected enterprise provision. Do not
modify data during the audit. If an organization is unauthorized, preserve the evidence and
prepare a separate remediation plan: revoke sessions, rotate secrets if compromise is
suspected, and disable/delete the organization only after review. The audit output contains
user emails and IDs; store it as restricted evidence, not in tickets or chat.

## Sentry scrubbing

Error and breadcrumb data sent to Sentry is scrubbed of secrets and PII before transmission.
When an Epure DSN is configured, error events are mirrored to Epure by the transport after
scrubbing, so Epure receives the same scrubbed events (no replays, traces, profiles or logs).

### Scrubbed fields

| Category       | Fields / patterns scrubbed                             |
|----------------|-------------------------------------------------------|
| Auth headers   | `Authorization`, `auth`, `cookie`, `showorg`, `impersonate` |
| API tokens     | `apiKey`, `api_key`, `token`, `accessToken`, `refreshToken`, `secret` |
| Platform tokens| `pos_*`, `pca_*`, `pcs_*`, `pm_*`, `posf_*` patterns   |
| Postmill ID    | `id_token`, `code_verifier`                            |
| Passwords      | Any field named `password`                             |
| Prompt bodies  | Full AI prompt/response text                           |
| Request data   | Request body and query string                          |
| Replay frames  | Page text/inputs masked; `code`, `state` and token query values in navigation spans and breadcrumb URLs; page loads whose URL carries a credential are not recorded (credential query parameters, and `/auth/activate/<jwt>` / `/auth/forgot/<token>`) |

### PII capture

- OpenAI integration: `recordInputs: false`, `recordOutputs: false`
- Frontend: `sendDefaultPii: false`
- Sentry Replay: `maskAllText: true`, `maskAllInputs: true`, replay URL frames scrubbed; Replay is skipped on page loads whose URL carries a credential — credential query parameters (OAuth callbacks on `/integrations/social/*`, `/auth`, `/settings` and `/settings/templates/callback`) and the activation/reset links (`/auth/activate/<jwt>`, `/auth/forgot/<token>`)
- `consoleLoggingIntegration` gated behind `allowLogs` flag; only `warn`/`error` when enabled

## Throttling

Applied via `ThrottlerBehindProxyGuard`, which respects `X-Forwarded-For` headers.

- **Global default**: all routes are throttled by the default limit — `API_LIMIT` env var,
  default **600 requests/hour**
- **Bucket scope**: one bucket per (controller, handler, caller) — the limit is *not* a single
  global budget across the API. For authenticated requests the caller is the **organization**;
  for unauthenticated ones it falls back to the client IP (resolved from `X-Forwarded-For` via
  `TRUST_PROXY_HOPS`)
- **Per-route**: `@Throttle()` decorators set specific limits (e.g. 30 req/min on AI user endpoints;
  poll-heavy job-status endpoints raise the hourly cap)
- **Store**: Redis-backed via `@nest-lab/throttler-storage-redis` (shared across replicas)

The throttler guard applies its default limit to all routes — per-route `@Throttle` caps
actually take effect (unlike earlier versions where most routes bypassed the throttler).

## Organization export & import

Organization portability (export an organization, or import an archive into a new workspace)
carries every tenant secret in the archive, so it is locked down:

- **Owner-only export, owner-or-admin import.** The export routes require the `organization:manage`
  permission, and the service also checks that the caller is an active member holding the system
  `owner` role. The setup-import routes require `organization:update`, and the service checks for an
  active member holding the system `owner` or `admin` role. Custom roles cannot export or import, a
  platform super admin without such a membership is rejected, and each owner sees only the jobs they
  created. An admin-run import never grants an imported member a role the admin could not assign
  through the normal invite flow; such roles are skipped and listed on the completed job. An
  admin-run import also fails, with nothing written, if any archive custom role grants a permission
  the admin does not hold (platform super admins excepted).
- **Encrypted archive.** Each export gets a random archive key. Secret fields (channel tokens,
  provider credentials, storage, AI, media, short-link, VPN, comms and content-pack credentials)
  are decrypted from the database and sealed inside the archive with AES-256-GCM, and the manifest
  is HMAC-authenticated. The archive key is wrapped with a key derived by scrypt from the owner's
  passphrase (12–256 characters), which is never stored. The server keeps its copy of the archive
  key encrypted with `EncryptionService` and clears it when the job expires. Share tokens, comms
  webhook tokens and connect codes are not exported; import regenerates them.
- **One-time download.** A download link is a 32-byte random token held in Redis for 5 minutes and
  consumed on first use. Requests and download issuance are recorded in the audit log.
- **24-hour expiry.** A completed export expires 24 hours after it finishes; other finished or
  waiting jobs at their `expiresAt`. A running job is never expired while active, only after 24
  hours with no progress, and completion only succeeds while the job is still running. The hourly
  `org-portability-expiry` function marks jobs expired and deletes the spooled file.
- **Private spool.** Archives are written under `ORG_PORTABILITY_SPOOL_DIR` with directories
  created `0700` and files `0600`. Keep the spool outside `UPLOAD_DIRECTORY`, public buckets and the
  repository (see [Docker → Organization archive spool](./docker.md#organization-archive-spool)).
- **Safe import defaults.** Imported secrets are re-encrypted with this deployment's key, imported
  channels start disabled, autoposts and plugs start inactive, unpublished posts become drafts, and
  campaign sharing is turned off.

## Additional security invariants

### RBAC

Member actions inside an organisation are gated by role-based access control: five seeded system
roles (`owner`/`admin`/`editor`/`member`/`viewer`) plus per-org custom roles, enforced by
`@RequirePermission` → HTTP **403**. This is orthogonal to the billing/tier gate
(`@CheckPolicies` → HTTP **402**). The platform super-admin flag (`isSuperAdmin`) bypasses RBAC
only — it is a separate axis from the org owner role. See
[Backend Conventions](../developer-docs/backend-conventions.md#two-orthogonal-access-gates).

### OAuth 2.0 / PKCE

OAuth flows enforce redirect-URI matching, scope validation, and token hashing. PKCE is
**required** on every authorization, with `S256` as the only accepted code-challenge
method. See [OAuth / SSO](./oauth-sso.md).

> **Operator action (AI-agent remediation).** Expired `pos_` OAuth access tokens now return `401` —
> any external MCP client presenting a past-dated token must re-authenticate through the normal
> OAuth flow (refresh / re-issue) to get a fresh token.

### Open-redirect allowlisting

Return URLs in integration/OAuth flows are validated against `INTEGRATION_RETURN_URL_ALLOWLIST`
(a comma-separated list of allowed partner origins) before persisting or redirecting.

### Multipart upload ownership

Media multipart/presigned operations are **org-bound** via an upload ownership ledger. Files are
never signed, listed, or completed by client-supplied `key`/`uploadId` alone — the server
verifies ownership.

### Design sharing

Team preview routes are organization- and RBAC-scoped. Client preview links use a 32-byte CSPRNG
token, are disabled by default until enabled, expire at their configured date (default seven days,
maximum one year), and can be revoked. Re-enabling a disabled link rotates the token and resets its
approval. Public routes return only preview metadata, no-store server-rendered PNGs, optional bounded
comments and first-approval-wins approval — never the editable DesignerDoc. Every public operation
rechecks token validity, enablement, expiry and design soft-delete state; comment/approval routes have
additional throttles. Organization import does not carry these capabilities over: imported sharing is
disabled and share tokens are regenerated.

### Calendar sharing

Client calendar links (one per campaign, brand or whole organization) are managed through
`/calendar-share`, which requires `posts:update` and a plan with campaigns. Each link uses a 32-byte
CSPRNG token, expires at its configured date (default seven days, maximum one year) and can be
disabled; re-enabling a disabled link rotates the token. The logged-out
`/public/calendar-share/:token` routes return `private, no-store` responses with sanitized
previews and per-link opaque post references instead of database ids, and answer 404 for unknown,
disabled or expired links. They are throttled (60 reads and 10 reviews per minute). Approve and
request-changes work only when the link has approvals turned on, apply only to pending campaign
drafts in scope, are recorded in the audit log, and never schedule or publish a post.

### Validation pipe

Global `ValidationPipe` with `whitelist: true` and `forbidNonWhitelisted: true` rejects unknown
fields on all DTOs. Declare new optional fields explicitly on their DTO.

### Frontend

- CSP headers (see Helmet section above)
- `HttpOnly` auth cookies
- Production builds ship without browser source maps, unless `NEXT_PUBLIC_EPURE_DSN` is set at build time. Then client source maps stay in the build and are served publicly under `/_next/static` for Epure symbolication. See [Configuration → Monitoring](./configuration.md#monitoring).
- `dangerouslySetInnerHTML` content is sanitized with DOMPurify

## Related

- [Backend Conventions](../developer-docs/backend-conventions.md) — security invariants in the
  application layer
- [Configuration](./configuration.md) — `ENCRYPTION_KEY`, `SSRF_ALLOWED_PRIVATE_CIDRS`,
  `INTEGRATION_RETURN_URL_ALLOWLIST`, `NOT_SECURED`

> Verified against v2.0.0
