# Adding an auth (login) provider

How to add a new platform login provider (OAuth/OIDC sign-in) to Postmill: a kernel `auth`-domain module in `libraries/providers/<id>`, a new `Provider` Prisma enum value, and wiring in `AuthProviderManager`. Reference implementation: `libraries/providers/github/src/v1/auth.adapter.ts`.

## IMPORTANT: auth providers are platform-level, not org-level

Unlike every other provider domain (AI, media, social, …), auth providers are **not** configured per org. They control how users sign into the whole deployment.

- Platform login providers are managed by a **separate administration app** (a distinct repo). This repo only **reads** `AuthProviderConfig` rows (DB-first) and falls back to deployment env vars. There is no `/admin` frontend or login-provider write API here.
- `LOCAL` (email/password) auth is always available. Self-service registration is gated by `DISABLE_REGISTRATION` (`AuthService.canRegister` in `apps/backend/src/services/auth/auth.service.ts`) — when `DISABLE_REGISTRATION=true`, registration is blocked **except** via `Provider.GENERIC` (OIDC SSO), which always bypasses the gate, and via a valid, unused invite cookie, which lets the invitee register with `LOCAL` or any enabled provider into the inviting org only. Both the service gate and the `/auth` page read the invite cookie; without one the refusal stands.
- OIDC SSO for self-hosted deployments is already covered by the `GENERIC` provider (`libraries/providers/generic/src/v1/auth.adapter.ts`) via the `POSTMILL_OAUTH_*` env vars — do not add a new provider just to point at a different OIDC IdP.
- Consequence: adding a new auth provider is **rare**. Confirm the work is not better done as a `GENERIC` OIDC configuration before writing code.

## Contract: `AuthCapability`

Defined in `libraries/providers/kernel/src/domains/auth.ts`:

```ts
export interface AuthUserInfo {
  email?: string; // see "Missing-email providers" below
  emailVerified?: boolean; // true only when the provider itself asserts it verified this address
  id: string;
  picture?: string | null;
  name?: string | null;
}

export interface AuthCapability {
  generateLink(query?: unknown): Promise<string> | string;
  getToken(code: string, redirectUri?: string, state?: string): Promise<string>;
  getUser(providerToken: string): Promise<AuthUserInfo | false> | false;
  consumeToken?(providerToken: string): Promise<void>; // one-time credentials only
  postRegistration?(loginTicket: string, orgId: string): Promise<void>;
}
```

- `generateLink` — build the provider's authorization URL (redirect target is `${process.env.FRONTEND_URL}/settings` in the GitHub adapter). GitHub and generic OIDC share that callback path, so both tag `state` with the provider that minted the link via `buildOAuthState` (`libraries/helpers/src/auth/oauth.state.ts`); the signed-out frontend proxy reads the tag to choose the adapter for the exchange.
- `getToken` — exchange the OAuth `code` for an access token. The callback `state` is forwarded as the optional third argument (X reads its PKCE nonce from it; GitHub/Generic redeem a one-time nonce stored in Redis and reject a missing, untagged or reused state). Return `''` when the credential cannot be verified (wallet signature failure, unapproved or unknown/non-UUID Farcaster signer, malformed/non-object callback payload); parse attacker-controlled payloads defensively so a `SyntaxError`/`TypeError` never escapes as a 500, and map a provider 4xx for an unknown provider-side credential to `''` rather than a 500, while still propagating the provider's API-key, plan and rate-limit replies (401/402/403/429) and 5xx/network failures. `AuthService.checkExists` turns that into a recoverable `400` before any account lookup. In addition, `GET /auth/oauth/:provider` sets the same state in an HttpOnly `SameSite=Lax` cookie and `AuthService.checkExists` refuses a callback whose body state does not match it (login CSRF is bound to the browser that started the login).
  - **Native/mobile exchange (KAN-2376).** Native clients cannot present the browser's HttpOnly cookie. New clients fetch the authorize link with `?code_challenge=<S256>&code_challenge_method=S256`; the challenge is stored in Redis under the server-minted state, and `POST /auth/native/v1/oauth/:provider/exists` accepts `{ code, redirect_uri, state, code_verifier }` after verifying `BASE64URL(SHA256(code_verifier))` against that challenge. A state started with PKCE always requires its matching verifier on every endpoint, even when the matching state cookie is also present (the cookie is the public state, not a substitute for the verifier), so it can never complete or downgrade without its verifier. Existing clients still posting to the unversioned `POST /auth/oauth/:provider/exists` keep working during migration when the request is cookieless and carries no browser fetch metadata (`Origin`/`Referer`/`Sec-Fetch-Site`): that path relies on the provider adapter's one-time Redis state claim in `getToken`. Browser-shaped requests (any fetch metadata or a state cookie) on either endpoint still require the matching cookie.
- `getUser` — fetch the user's identity; must return at least `id`. May return `false`. **Fail closed:** when the adapter cannot verify the caller — including a provider 4xx for an unknown/non-UUID credential — return `false` (propagate 401/402/403/429 and 5xx/network failures); never a truthy object with an empty/whitespace `id`. `AuthService` rejects an empty, `'undefined'` or `'null'` `id` centrally as a backstop, but a shared empty-identity account is exactly the KAN-1332 login bypass. Set `emailVerified: true` only from the provider's own verification flag for the address it returned (Google `verified_email`, GitHub `emails[].verified`, OIDC/Apple/LinkedIn `email_verified`, X `confirmed_email`). Leave it false for synthetic `*.login.postmill.local`/wallet/Farcaster ids and for providers with no flag (Facebook). `AuthService` ignores it when the address was typed by the user.
- `consumeToken` — optional, for adapters whose provider token is a **one-time credential** rather than a reusable OAuth access token (Wallet). `AuthService.checkExists` calls it after verifying the credential and before it returns anything: before the session JWT for an existing account, and before the login ticket for a new one. `loginOrRegisterProvider` never calls it, because it only redeems the ticket. The adapter must throw when the credential is missing, expired, or already consumed. Wallet stores the challenge in Redis (`wallet:<publicKey>`, 60 s) and consumes it atomically with `GETDEL`, so a signed payload can pass `checkExists` at most once.
- `postRegistration` — optional hook called after a new user/org is created (`AuthService` swallows its errors; a failure never fails registration — `postRegistration` is called in `apps/backend/src/services/auth/auth.service.ts`). It receives the Postmill login ticket, not a provider credential.
- **Deactivated accounts fail closed.** Both `AuthService.checkExists` and `AuthService.loginOrRegisterProvider` reject a matched provider identity whose `User.activated` is false before signing a JWT or opening a session, so a valid provider token cannot sign a disabled account back in (the same rule LOCAL login already applies).

**Token verification belongs to `getUser`.** The public `/auth/register` endpoint passes the browser-supplied `providerToken` straight into `getUser`, so an adapter that receives a signed token must validate it cryptographically before trusting any claim. Apple's `id_token` is verified against Apple's JWKS with the expected issuer, audience (`clientId`), RS256 algorithm, and expiry; forged/expired/wrong-audience/wrong-issuer tokens return `false` and never reach an identity lookup. Never use `jwt.decode` alone for a token that can originate from the client.

### Admission: configured providers only

Every auth module is registered in the kernel regardless of its credentials, so kernel resolution alone is **not** authorization to authenticate. `AuthService.loginOrRegisterProvider` and `AuthService.checkExists` call `AuthProviderManager.isConfigured(provider)` first and refuse an unknown/unconfigured provider with a `400` before resolving the adapter or touching the user table. `isConfigured` is true for `LOCAL`, for a provider whose env credential gate is satisfied, or for a provider with an enabled `AuthProviderConfig` row — the same set `getProviders()` advertises, because both read `_envProviders()`. A new provider's env gate therefore must be added there; otherwise the login page never offers it **and** its `/auth/register` and `/auth/oauth/:provider/exists` paths are refused.

### Malformed callback payloads

A callback `code`/`providerToken` is attacker-controlled. Adapters that wrap state in it (Wallet's `{publicKey, challenge, signature}` base64 JSON) must parse it defensively: non-base64/non-JSON input, JSON `null`/primitives, missing or blank fields, and undecodable keys or signatures all fail closed as `''` from `getToken`, never as an escaping `SyntaxError`/`TypeError`. The same payloads make `getUser` return `false` (never a truthy object with an empty `id`), so the register/login path cannot create or sign into the shared empty-identity account; `loginOrRegisterProvider` maps that `false` to a recoverable `400`. `AuthService.checkExists` turns an empty token or a `false` user into the same recoverable `400` before it touches the account table, so `POST /auth/oauth/:provider/exists` answers `400` rather than `500` (and reports nothing to Sentry) for a bot probe, a truncated/expired callback, or a challenge that expires between `getToken` and `getUser`.

### Missing-email providers (`emailRequired`)

Most adapters must return an email (X/Facebook mint a synthetic `*.login.postmill.local`
address when the platform withholds it). When a provider deliberately does neither — e.g.
**Apple**, whose email claim ships only on first consent and is hidden behind the private
relay — `getUser` may leave `email` undefined. The framework then re-prompts the user for an
address instead:

1. `AuthService.checkExists` includes `emailRequired: true` in the `{token}` response when the provider user has no email.
2. The register page keeps that flag and shows the email input alongside Company in the provider registration form (`apps/frontend/src/components/auth/register.tsx`).
3. `AuthService.loginOrRegisterProvider` uses `providerUser.email || dto.email` and 400s when neither exists; `CreateOrgUserDto.email` stays required for local signups and optional-but-validated when a `providerToken` is present.

Do **not** use this to weaken an adapter that can always fetch an email — it exists for platforms that structurally withhold it.

Call flow: `AuthController` (`apps/backend/src/api/routes/auth.controller.ts`) → `AuthService.oauthLink` / `AuthService.checkExists` (`apps/backend/src/services/auth/auth.service.ts`) → `AuthProviderManager.getProvider(provider)` → kernel `create(ctx)`. Endpoints: `GET /auth/oauth/:provider` (link, plus optional native PKCE `code_challenge`/`code_challenge_method`), `POST /auth/oauth/:provider/exists` (browser code exchange + legacy native migration), `POST /auth/native/v1/oauth/:provider/exists` (PKCE-bound native code exchange), `GET /auth/providers` (public provider list).

### Raw provider tokens never cross the trust boundary

`POST /auth/oauth/:provider/exists` exchanges the authorization code server-side and then returns a **short-lived, single-use signed ticket** (`issueProviderLoginTicket`, bound to the provider, identity, and a 10-minute expiry) — never the provider's access token. The ticket carries a `jti` whose Redis key is burned with `GETDEL` when `/auth/register` or `/auth/login` redeems it, so a replay is rejected with a recoverable 400. `AuthService.loginOrRegisterProvider` verifies it with `JWT_SECRET` and **does not call `getUser`** with a client-supplied value. This is the audience enforcement for every provider: an access token issued to a different OAuth app is not a Postmill ticket, so it is rejected before any identity lookup. Do not reintroduce a fallback that forwards the raw token to an adapter — Google/Facebook/Apple can verify audience, but GitHub/LinkedIn/X cannot reliably prove which client an access token belongs to. If a future `postRegistration` needs provider data, add it to the ticket or perform the provider call during `checkExists`, not from the browser-supplied value.

## Config resolution: DB-first, env fallback

Adapters resolve credentials themselves inside `resolveConfig(ctx)` (see `libraries/providers/github/src/v1/auth.adapter.ts:30`):

1. **DB first** — `AuthProviderManager.getProvider` (in `apps/backend/src/services/auth/providers/auth-provider.manager.ts`) forwards the `AuthProviderRepository` and `ioRedis` through the runtime context: `ctx.extras = { authProviderRepo, redis }`. The adapter calls `repo.findByProvider('<PROVIDER>')`; if the row is `enabled` and has `clientId`/`clientSecret`, it wins.
2. **Decrypt with `ctx.encryption`** — `clientId` and `clientSecret` are stored encrypted (AES-GCM via `EncryptionService`); always `await ctx.encryption.decrypt(...)`. Never read them as plaintext.
3. **Env fallback** — e.g. `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET`; throw `'<Provider> auth provider is not configured'` when neither source yields a full credential set.
4. **Outbound HTTP via `ctx.fetch`** — never bare `fetch` (see `agents/security.md`).

The adapter must define a local `AuthProviderRepoLike` structural interface (as in the GitHub adapter) so the package never imports `apps/backend`. `ctx.extras` is typed `Record<string, unknown>` (`ProviderRuntimeContext` in `libraries/providers/kernel/src/module.ts`) — cast it locally.

`AuthProviderManager.getProviders()` (in `apps/backend/src/services/auth/providers/auth-provider.manager.ts`) also **advertises** providers on the login page: it lists every provider whose full env credential set passes a hardcoded env-presence check, then overlays enabled `AuthProviderConfig` rows (DB wins per provider key; env-only providers stay listed). A new provider needs a new env-gate block there, or the login page will never offer it. Note: the `WALLET` gate keys on billing config (`billingEnabled()`), not a wallet credential — a known misalignment flagged in a code comment; do not copy that pattern.

Farcaster login is the one provider whose two env halves are read by different apps: `NEYNAR_CLIENT_ID` by the frontend Neynar widget and `NEYNAR_SECRET_KEY` by the backend signer lookup. Its gate requires both; the client id alone is the channel-posting credential and cannot verify a login.

## Dual-use platform channel apps: FACEBOOK / X / LINKEDIN

Facebook and LinkedIn login reuse the **platform channel app** — the operator's `FACEBOOK_APP_ID`/`FACEBOOK_APP_SECRET` and `LINKEDIN_CLIENT_ID`/`LINKEDIN_CLIENT_SECRET` from the `.env.example` "Channel OAuth apps" block (`CHANNEL_ENV_MAPPINGS` in `libraries/nestjs-libraries/src/integrations/channel-env-credentials.ts`). There is no separate login credential set; each adapter reads the same channel env vars. Facebook has one extra knob: Business-type Meta apps (Facebook Login for Business) reject a bare `scope=public_profile,email`, so the Facebook auth adapter emits `config_id=` from `FACEBOOK_SSO_CONFIG_ID` (login-only Configuration) or, failing that, the channel `FACEBOOK_CONFIG_ID` — env app only; DB-configured creds keep the scope URL (a Configuration belongs to one app).

**X is the exception.** X login runs OAuth 2.0 + PKCE, which X authenticates with the app's separate "OAuth 2.0 Client ID and Client Secret" — the OAuth 1.0a consumer key pair (`X_API_KEY`/`X_API_SECRET`) the social adapter posts with is *not* a valid OAuth 2.0 client. The X auth adapter therefore reads `X_CLIENT_ID`/`X_CLIENT_SECRET` and must never touch the channel keys. It requests `tweet.read users.read users.email` (`X_SSO_SCOPES`) — `/2/users/me` refuses a token with `users.read` alone, and `users.email` yields `confirmed_email` (used when present, synthetic `x_<id>@x.login.postmill.local` otherwise); both the token exchange and the profile lookup check `response.ok` and throw X's error text. It also binds each attempt's PKCE verifier to a nonce carried in `state=login.<nonce>` (Redis `login:x:sso:pkce:<nonce>`, consumed atomically with `GETDEL`), which is why `AuthCapability.getToken` takes an optional third `state` argument (threaded from `POST /auth/oauth/:provider/exists` body → `AuthService.checkExists`). The frontend proxy recognises both `state=login` and the shared `postmill:` tag as login callbacks.

Each is gated by an opt-in flag: `FACEBOOK_SSO_ENABLED`, `X_SSO_ENABLED`, `LINKEDIN_SSO_ENABLED`. The env gate in `AuthProviderManager.getProviders()` requires **both** the flag `=== 'true'` **and** the full credential set for that login, so the login page never advertises a provider whose app is unconfigured.

## Prisma enum quirk (required)

The `provider` column is the Prisma `Provider` enum (`enum Provider` in `libraries/nestjs-libraries/src/database/prisma/schema.prisma` — read the enum for its current values). A new login provider **must** add a new uppercase value to this enum via a **committed migration** (`ALTER TYPE "Provider" ADD VALUE '<VALUE>';`), following the migration workflow in `agents/database.md`. Precedent migrations: `migrations/20260830130000_add_facebook_x_linkedin_auth_providers/migration.sql` (FACEBOOK/X/LINKEDIN) and `migrations/20260915120000_add_apple_auth_provider/migration.sql` (APPLE). The kernel `providerId` is the lowercase form; `AuthProviderManager.getProvider` normalizes callers' uppercase enum values with `provider.toLowerCase()` before kernel lookup. `AuthProviderRepository.findByProvider` takes the Prisma `Provider` enum (`libraries/nestjs-libraries/src/database/prisma/auth-providers/auth-provider.repository.ts`).

## Database: `AuthProviderConfig`

`model AuthProviderConfig` in `libraries/nestjs-libraries/src/database/prisma/schema.prisma`. One row per `(provider, version)` (`@@unique([provider, version])`, `version` defaults to `"v1"`):

| Column | Type | Notes |
|---|---|---|
| `provider` | `Provider` enum | uppercase |
| `enabled` | `Boolean` | default `false` |
| `clientId`, `clientSecret` | `String?` | encrypted at rest |
| `authUrl`, `tokenUrl`, `userInfoUrl` | `String?` | OIDC endpoints (GENERIC) |
| `scopes` | `String?` | default `"openid profile email"` |
| `displayName` | `String?` | login-page label |

Repository: `AuthProviderRepository` (`libraries/nestjs-libraries/src/database/prisma/auth-providers/auth-provider.repository.ts`) with `list()`, `findByProvider(provider, version)`, `upsert(...)`, `delete(...)`. Rows are written by the external administration app, not by this repo.

## Frontend registration (required)

The login page consumes `GET /auth/providers` and renders only providers it has a button for — adding an auth provider **does** require `apps/frontend` work (unlike the earlier revision of this doc claimed). Two touchpoints. The first is always required: without it the provider never appears, even when the backend advertises it. The second applies only when the provider's OAuth callback lands outside `/auth`:

- `providerComponents` (in `apps/frontend/src/components/auth/login.tsx`) maps each advertised `provider` enum value to its button component (`GithubProvider`, `GoogleProvider`, …). Add an entry for the new provider — advertised providers without an entry are filtered out of the "Continue With" row (see `visibleProviders` in `login.tsx`).
- Only if the provider's OAuth callback lands outside `/auth` (for example `/integrations/social/<name>`): add its callback path to the `callbackProvider` map in `apps/frontend/src/proxy.ts`. Callbacks under `/auth/callback/<provider>` set the `provider` param in their route handler and need no entry. The shared `/settings` callback resolves the provider from the `postmill:<provider>:<nonce>` state tag that GitHub and generic OIDC mint; GitHub and generic OIDC also store the nonce in Redis (`login:<provider>:sso:state:<nonce>`, 600-second TTL) and claim it once with `GETDEL`, so a missing, untagged, forged, expired or reused state is refused at the adapter and the user restarts the sign-in. `POSTMILL_GENERIC_OAUTH` only chooses the route for an untagged callback. The authorize endpoint also sets an HttpOnly `SameSite=Lax` `postmill_oauth_state` cookie and the callback must match it, binding the round trip to the browser that started it. Native/mobile exchanges use the versioned PKCE-native endpoint (or the temporary cookieless non-browser migration bridge) instead of that cookie; see `getToken` above.

## Universal steps (compressed)

The full universal provider-package procedure (workspace package scaffold, `metadata.ts`, manifest fields, registration, conformance) is in `agents/providers/overview.md`. Auth-specific deltas:

- Domain is `auth`; manifest carries `authType: 'oauth2'` and typically `credentialFields: []` (credentials come from `AuthProviderConfig`/env, not org-scoped kernel credentials) — copy the manifest shape from `githubAuthModule` (`libraries/providers/github/src/v1/auth.adapter.ts:116`).
- Export a default array of modules from `libraries/providers/<id>/src/index.ts` (`export default [xAuthModule]`).
- Register by hand in `apps/backend/src/providers.generated.ts` (alphabetical import + spread). Despite the name the file is **hand-maintained**; `ProvidersBootstrap` (`apps/backend/src/providers.bootstrap.ts`) registers every module into the kernel at boot — the `auth` domain is never feature-flag-gated (`domainFlag` returns `true` for `auth`, in `ProvidersBootstrap`).

## Tests

- **Kernel conformance (automatic):** `libraries/providers/kernel/src/__tests__/all-providers.conformance.spec.ts` iterates every module in `providers.generated.ts` and asserts the created capability exposes the required auth methods `['generateLink', 'getToken', 'getUser']` — a new module is covered as soon as it is registered. Run: `vitest run --root libraries/providers/kernel`.
- **Manager spec:** extend `apps/backend/src/services/auth/providers/auth-provider.manager.spec.ts` for the new provider's `_versionInfo`/advertising behavior; `apps/backend/src/api/routes/auth.controller.spec.ts` covers the controller surface. Run: `vitest run --root apps/backend`.
- **Adapter unit test:** add `libraries/providers/<id>/src/v1/auth.adapter.spec.ts` mocking `ctx.fetch`, `ctx.encryption`, and a fake `authProviderRepo` in `ctx.extras`; assert DB-first → env-fallback precedence and the not-configured error. Package test script: `vitest run` (`"test": "vitest run"` in the package manifest). See `agents/testing.md`.

## Checklist

1. [ ] Confirm the need is real (not coverable by `GENERIC` OIDC) — auth providers are platform-level and managed by the external administration app.
2. [ ] Add the new uppercase value to the `Provider` enum in `libraries/nestjs-libraries/src/database/prisma/schema.prisma` and author the committed migration (`agents/database.md`); run `pnpm run prisma-generate`.
3. [ ] Scaffold `libraries/providers/<id>` (`@postmill-ai/provider-<id>`, deps on `@postmill-ai/provider-kernel` + `@postmill-ai/nestjs-libraries`) per `agents/providers/overview.md`.
4. [ ] Implement `src/v1/auth.adapter.ts`: a class implementing `AuthCapability` + an exported `ProviderModule` with manifest `domain: 'auth'`, lowercase `providerId`, `version: 'v1'`, `authType: 'oauth2'`.
5. [ ] Implement `resolveConfig`: DB-first via `ctx.extras.authProviderRepo.findByProvider('<PROVIDER>')`, decrypt with `ctx.encryption.decrypt`, env fallback, throw when unconfigured; all HTTP via `ctx.fetch`.
6. [ ] Export the module array from `src/index.ts` and register it (alphabetically) in `apps/backend/src/providers.generated.ts`, add the two path aliases (`"@postmill-ai/provider-<id>"` + `"@postmill-ai/provider-<id>/*"`) to `tsconfig.base.json`, and add the `workspace:*` dep to `apps/backend/package.json` (+ `pnpm install`). The aliases are what pull the sources into the tsc program so `dist/libraries/providers/<id>/src/*.js` exists for the `register-provider-paths` runtime shim — skip them and the built backend crashes on the raw-TS copy in node_modules (boot-guard's OpenAPI drift gate catches this).
7. [ ] Add the env-presence gate for the new provider in `AuthProviderManager.getProviders()` (`apps/backend/src/services/auth/providers/auth-provider.manager.ts`) so the login page can advertise it. For a dual-use channel-app provider (FACEBOOK/X/LINKEDIN pattern) the gate is the `<P>_SSO_ENABLED` flag AND the channel app env vars — not a separate login credential set.
8. [ ] Frontend: add the provider's button component to `providerComponents` (`apps/frontend/src/components/auth/login.tsx`); if its OAuth callback lands outside `/auth`, add the callback pathname to the `callbackProvider` map in `apps/frontend/src/proxy.ts` (see `agents/skills/add-auth-provider/SKILL.md` step 7). For a callback path shared by multiple providers, tag `state` with `buildOAuthState` and route from that tag.
9. [ ] Add/extend tests (`auth.adapter.spec.ts`, `auth-provider.manager.spec.ts`) and run `vitest run --root libraries/providers/kernel` + `vitest run --root apps/backend` — the conformance spec must pass with the new module registered.
