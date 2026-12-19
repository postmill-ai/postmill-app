---
name: add-auth-provider
description: Add a platform login/auth provider (OAuth login provider, OIDC/SSO provider, social login) to the Postmill monorepo — a kernel `auth`-domain module plus a `Provider` Prisma enum migration. Use when asked to add a login provider, OAuth sign-in, SSO, or social login.
---

# Add an auth (login) provider

Wire a new sign-in method (OAuth/OIDC) into the platform: kernel auth module + `Provider` enum migration + manager env gate.

## Read first
- `agents/providers/overview.md` — universal provider-package scaffold/registration recipe; kernel rules.
- `agents/providers/auth.md` — auth-domain deltas, `AuthCapability` contract, config resolution.
- `agents/database.md` § Enum additions for new providers — the `ALTER TYPE ... ADD VALUE` migration pattern.

## Framing (read before writing any code)

- Auth providers are **platform-level**, not org-level: they control sign-in for the whole deployment. They are managed by a **separate administration app**; this repo only **reads** `AuthProviderConfig` rows (DB-first via `ctx.extras.authProviderRepo`, env-bootstrap fallback, decrypt via `ctx.encryption`). There is no write API or admin UI here.
- `LOCAL` (email/password) is always available; registration is gated by `DISABLE_REGISTRATION` (`AuthService.canRegister` in `apps/backend/src/services/auth/auth.service.ts`). `Provider.GENERIC` (OIDC SSO) and a valid unused invite cookie **bypass** that gate (the invite admits the user to the inviting org only).
- OIDC SSO is already covered by the `GENERIC` provider (`libraries/providers/generic/src/v1/auth.adapter.ts`) via `POSTMILL_OAUTH_*` env vars. **Do not add a provider just to point at a different OIDC IdP** — confirm the need is real first.

## Procedure

1. **Enum first.** Add the new uppercase value to `enum Provider` in `libraries/nestjs-libraries/src/database/prisma/schema.prisma` (read the enum for its current values — do not copy a list from docs) via a committed migration — one line `ALTER TYPE "Provider" ADD VALUE '<NEW>';` per new value. Precedent migrations: `migrations/20260830130000_add_facebook_x_linkedin_auth_providers/migration.sql` and `migrations/20260915120000_add_apple_auth_provider/migration.sql` (detail: `agents/database.md` § Enum additions). Run `pnpm run prisma-generate`.
2. **Scaffold** `libraries/providers/<id>/` per the universal recipe (`agents/providers/overview.md` § Package layout): `package.json` (`@postmill-ai/provider-<id>`, dep on `@postmill-ai/provider-kernel`), `src/index.ts` default-exporting the module array, `src/v1/{index.ts, metadata.ts, auth.adapter.ts}`.
3. **Implement `AuthCapability`** (`libraries/providers/kernel/src/domains/auth.ts`) — reference `libraries/providers/github/src/v1/auth.adapter.ts`:
   - `generateLink(query?)` → authorization URL; `getToken(code, redirectUri?)` → access token; `getUser(providerToken)` → `AuthUserInfo` (`email`, `id` required; may return `false`); optional `postRegistration(loginTicket, orgId)` (errors swallowed by `AuthService`, never fails registration). `postRegistration` receives the Postmill login ticket, **not** a provider credential; put any provider data it needs on the ticket in `checkExists`.
   - Manifest: `domain: 'auth'`, lowercase `providerId`, `version: 'v1'`, `status: 'active'`, `authType: 'oauth2'`, `credentialFields: []` (credentials come from `AuthProviderConfig`/env, not org kernel credentials).
4. **Implement `resolveConfig(ctx)`** in the adapter: DB-first — `ctx.extras.authProviderRepo.findByProvider('<PROVIDER>')`; if the row is `enabled` with `clientId`/`clientSecret`, decrypt with `ctx.encryption.decrypt`. Env fallback (e.g. `GITHUB_CLIENT_ID`/`GITHUB_CLIENT_SECRET`); throw `'<Provider> auth provider is not configured'` when neither yields a full set. All HTTP via `ctx.fetch`, never bare `fetch`. Define a local `AuthProviderRepoLike` structural interface — the package must never import `apps/backend`.
5. **Register (3 edits):** import + alphabetical spread in the hand-maintained `apps/backend/src/providers.generated.ts`; two path aliases in `tsconfig.base.json`; `workspace:*` dep in `apps/backend/package.json`; then `pnpm install`. Boot registration is automatic (`ProvidersBootstrap`; the `auth` domain is never feature-flag-gated).
6. **Env gate:** add an env-presence block for the new provider in `AuthProviderManager.getProviders()` (in `apps/backend/src/services/auth/providers/auth-provider.manager.ts`) or the login page will never advertise it.
7. **Frontend registration (required).** The backend endpoints already exist — `GET /auth/providers`, `GET /auth/oauth/:provider`, `POST /auth/oauth/:provider/exists` (`AuthController.getProviders`/`oauthLink`/`oauthExists` in `apps/backend/src/api/routes/auth.controller.ts`); flow: controller → `AuthService.oauthLink`/`checkExists` → `AuthProviderManager.getProvider` (normalizes the uppercase enum to lowercase kernel id) → kernel `create(ctx)`. But the login page renders only providers it has a button for, so make up to two frontend changes. The first is always required: without it the provider never appears, even when the backend advertises it. The second applies only when the provider's OAuth callback lands outside `/auth`:
   - Add an entry for the new provider to the `providerComponents` map in `apps/frontend/src/components/auth/login.tsx`, mapping its uppercase `Provider` enum value to a button component. Without that entry, `visibleProviders` filters the provider out of the "Continue With" row.
   - If the provider's `redirect_uri` lands on a frontend path outside `/auth` (as `/settings` and `/integrations/social/<id>` do), add that pathname to the `callbackProvider` map in `apps/frontend/src/proxy.ts`, mapping it to the uppercase `Provider` enum value, so an unauthenticated callback redirects to `/auth?...&provider=<VALUE>`. (The `/settings` callback resolves to `GENERIC` or `GITHUB` separately.) A callback under `/auth` never reaches that map: it must set `provider=<VALUE>` itself, as the Apple route handler `apps/frontend/src/app/(app)/auth/callback/apple/route.ts` does.

   See `agents/providers/auth.md` § Frontend registration.
8. **Tests:** add `src/v1/auth.adapter.spec.ts` (mock `ctx.fetch`, `ctx.encryption`, fake `authProviderRepo` in `ctx.extras`; assert DB-first → env-fallback precedence and the not-configured error); extend `apps/backend/src/services/auth/providers/auth-provider.manager.spec.ts` for the advertising behavior. Kernel conformance covers the new module automatically once registered.

## Verify

```bash
pnpm run prisma-migrate-dev            # apply the Provider enum migration locally
vitest run --root libraries/providers/<id>
vitest run --root libraries/providers  # conformance spec (generateLink/getToken/getUser)
vitest run --root apps/backend         # manager + auth controller specs
```

## Pitfalls

- **Treating this as org-level config.** Auth providers have no per-org settings UI and no write API in this repo — credentials live in `AuthProviderConfig` (written by the external admin app) or deployment env vars.
- **Copying the WALLET env-gate pattern.** The `WALLET` gate in `getProviders()` keys on billing config (`billingEnabled()`), not a wallet credential — a known misalignment flagged in a code comment. Gate on your provider's real env credentials.
- **Skipping the Prisma enum migration.** The `provider` column is the `Provider` enum; a kernel module alone is not enough — without the enum value, `AuthProviderRepository.findByProvider` and the DB rows cannot reference it.
- **Skipping frontend registration.** The login page renders only providers present in `providerComponents` (`login.tsx`), and a callback that lands outside `/auth` carries the provider only when its path is in `callbackProvider` (`proxy.ts`). A backend-only provider never shows a login button — see step 7.
- **Adding a provider for OIDC SSO.** `Provider.GENERIC` + `POSTMILL_OAUTH_*` already covers arbitrary OIDC IdPs and bypasses `DISABLE_REGISTRATION`.
- **Resurrecting legacy paths.** Comments referencing the `PROVIDER_KERNEL=legacy` decorator path (e.g. in the GitHub adapter) describe removed code — resolution is only through the kernel via `AuthProviderManager.getProvider`.
- **Bare `fetch` or plaintext secrets.** Outbound HTTP must go through `ctx.fetch`; DB-stored `clientId`/`clientSecret` are AES-GCM encrypted — always `await ctx.encryption.decrypt(...)`.
