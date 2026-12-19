# Provider framework

> Verified against v2.0.0

Postmill integrates with external services across AI, media generation, social channels, short-links, VPN egress, storage, email, auth, content packs, chat comms, and payments. The **unified provider framework** replaces the previous collection of bespoke registries with a single `ProviderKernel` and a consistent package-per-provider model.

## Goals

- One registration, resolution, telemetry, and health model for every provider domain.
- First-class versioning: a provider's adapter for a given API era is a discrete, immutable **version** (`v1`, `v2`, …). Multiple versions can run side-by-side.
- Pin-on-write: every stored config, ledger, and integration row records the exact provider version it was created against.
- Graceful lifecycle: each version has a status (`preview → active → deprecated → retired`) with optional sunset dates surfaced to admins and the catalog API.
- Operational simplicity: a single resolution path — the kernel — for every domain, with no parallel registries to keep in sync.

## Architecture

```
┌─────────────────────────────────────┐
│ @postmill-ai/provider-kernel            │
│ ProviderKernel (domain/provider@ver)│
│ ProviderManifest, ProviderModule    │
│ domain contracts, conformance kit   │
└─────────────────────────────────────┘
          ▲ depends on
┌─────────────────────────────────────┐
│ @postmill-ai/provider-<name>            │
│ src/v1/<domain>.adapter.ts          │
│ src/v1/<domain>.manifest.ts         │
│ ... one module per (domain, version)│
└─────────────────────────────────────┘
```

- **`libraries/providers/kernel/`** — domain-agnostic kernel, registry, resolution rules, typed errors, health telemetry, and a conformance test kit.
- **`libraries/providers/<provider>/`** — one workspace package per provider. Each version is an internal module that exports one or more `ProviderModule` objects.
- **`libraries/nestjs-libraries/src/providers/provider-resolution.service.ts`** — the bridge every domain service uses. It resolves from the kernel, which is the sole resolution path.
- **`apps/backend/src/providers.bootstrap.ts`** — registers every generated provider module into the kernel at boot, gated by feature flags (`DEV_DISABLE_AI`, `DEV_DISABLE_MEDIA`, etc.).
- **`apps/backend/src/providers.generated.ts`** — the hand-maintained import list that collects all provider packages into the `providerModules` array.

## Identity triple

A provider is addressed as:

```text
domain/providerId@version
```

Examples: `ai/openai@v1`, `media/runway@v1`, `shortlink/bitly@v1`, `social/x@v1`.

- `domain` — one of `ai`, `media`, `storage`, `shortlink`, `social`, `vpn`, `contentpack`, `email`, `auth`, `comms`, `payments`.
- `providerId` — the stable, lowercased identifier (`openai`, `runway`, `bitly`, `x`).
- `version` — the adapter era (`v1`, `v2`, …). Current providers are all `v1`.

## Pin-on-write / resolve-on-read

Every provider config and ledger table has a non-null `version` column. When a config row is created or an integration is connected, the current default version is pinned. The row keeps using that version until an admin explicitly upgrades it; a new `v2` never silently changes an existing user's behavior.

Resolution services read the pinned version and ask the kernel for that exact `(domain, providerId, version)` module. When no version is pinned, resolution falls back to the latest **active** version, not hardcoded `v1`.

`ProviderResolutionService.resolveWriteVersion` is the single entry point every settings write path must call before pinning a version. It validates the lifecycle: a deprecated version rejects new writes (but allows in-place updates of already-pinned rows), a retired version is `410`, an unknown version is `400`, and a preview version requires `allowPreview`.

## Adding a new provider

See [Adding a Provider](./adding-a-provider.md) for the social-channel recipe. The short version is:

1. Create `libraries/providers/<id>/` with a `package.json` depending on the kernel and the domain interfaces.
2. Add one `src/v1/<domain>.adapter.ts` module per domain the provider participates in, exporting a `ProviderModule`.
3. Add a `src/v1/metadata.ts` with the static `ProviderMetadata` the defaults resolver and catalog read.
4. Add the package import + spread to `apps/backend/src/providers.generated.ts` (hand-maintained, alphabetical order), the path mapping in `tsconfig.base.json`, and the dependency in `apps/backend/package.json`.
5. Add a conformance test under `libraries/providers/<id>/src/v1/__tests__/`.
6. If the adapter was built without a live credential, add `'<domain>/<id>'` to `BETA_PROVIDER_KEYS` in `libraries/providers/kernel/src/verification.ts` so the settings UI shows a "Beta" badge until it is smoke-tested.
7. Update [Provider Versions](./provider-versions.md) and bump the "Verified against vX.Y.Z" (the current `version.txt`) note.

## Provider metadata (`src/v1/metadata.ts`)

Every provider package must ship `src/v1/metadata.ts` that exports a `ProviderMetadata` object. This is the static declaration the defaults resolver, catalog endpoints, and settings UI read instead of inferring behavior from adapter capabilities.

| Field | Type | Purpose |
|---|---|---|
| `id` | `string` | Stable provider id; must match `manifest.providerId`. |
| `displayName` | `string` | Human-readable brand name. |
| `uiName` | `string` (optional) | Suffix used when a provider has multiple surfaces; labels become `<provider>[-<ui-name>]: <model>`. |
| `kind` | `'direct' \| 'hub' \| 'action'` | `direct` = single-brand provider with its own models; `hub` = aggregator exposing many third-party models; `action` = action-only, no model list. |
| `domains` | `Array<'ai' \| 'media' \| 'payments'>` | Which default surfaces this module may serve; `[]` for modules that serve none (social, storage, …). |
| `modelCategories` | `string[]` (optional) | AI model categories this provider supports (e.g. `low-reasoning`, `high-reasoning`, `vision`, `workflow`). |
| `mediaCategories` | `string[]` (optional) | Media categories this provider supports (e.g. `text-to-image`, `text-to-video`). |
| `hasModelList` | `boolean` | Whether the adapter implements `listModels` for its domain(s). |
| `modelHints` | `Record<string, string[]>` (optional) | Per-category preferred model-id substrings used to rank `listModels` output when auto-selecting a default. |
| `mediaModels` | `Partial<Record<string, MediaModelDef[]>>` (optional) | Static model catalog per media category, used by Settings → Content → Media Defaults and the studio-kit. |
| `docsUrl` | `string` (optional) | Link to provider docs. |
| `website` | `string` (optional) | Official provider homepage. |
| `description` | `Partial<Record<LanguageCode, string>>` (optional) | Localized provider pitch (`en` required). |

The declared `modelCategories` and `mediaCategories` must be subsets of the known `AI_MODEL_CATEGORIES` and `AI_MEDIA_CATEGORIES` unions respectively; the kernel conformance test asserts this.

Usage:

- `DefaultsResolutionService` builds candidate sets from metadata (`modelCategories`/`mediaCategories`) and ranks auto-picks using `modelHints[category]`.
- Catalog endpoints use `displayName`/`uiName` to format labels such as `<provider>[-<ui-name>]: <model>`.
- `action` providers (e.g. Deepgram, D-ID, Hedra, Tavus) are selectable with `model: null` in media defaults. (HeyGen used to be one; its account avatars are now exposed as a live model list — the avatar id is the `model`.)

## Shipping a v2 adapter

1. Create `libraries/providers/<id>/src/v2/<domain>.adapter.ts` with the new adapter.
2. Set its manifest `status` to `preview` initially, then `active` when ready.
3. Mark the old `v1` module `deprecated` and later `retired` with a sunset date.
4. The kernel rejects writes against retired versions and warns on deprecated writes.
5. Existing pinned rows continue to use `v1` until an admin upgrades them.

## Resolution path

The kernel is the **sole** resolution path for every domain — there is no fallback registry.

`ProviderResolutionService` exposes typed helpers for each domain (`resolveAI`, `resolveMedia`, `resolveShortLink`, `resolveVpn`, `resolveEmail`, `resolveStorage`, `resolveSocial`, `resolveContentPack`, `resolveComms`, `resolvePayments`). Each call returns a telemetry-wrapped capability instance cached by `(domain/providerId@version, orgId, credentials/extras fingerprint)`. Config-mutation services must call `invalidate()` or `invalidateOrg()` after credential changes so the next resolve rebuilds the capability with fresh credentials.

## Upstream provider errors

A failure inside the org's own provider account (OpenAI said 429, Google rejected the key, Runway is down) is not a Postmill failure, and the kernel keeps the two apart. Adapters convert a non-OK upstream response or SDK error into `ProviderUpstreamError` (`libraries/providers/kernel/src/upstream-error.ts`; helpers `upstreamErrorFromResponse`, `upstreamErrorFromUnknown`, and the media one-liners `mediaUpstreamError` / `mediaUpstreamFailure`). The class deliberately has **no** `statusCode` property — Nest's default handler would otherwise replay the provider's 401/402/429 as Postmill's own and log the user out or open billing. `classifyUpstream` maps status + body to a `kind` (`auth`, `quota`, `rate_limit`, `invalid_request`, `timeout`, `unavailable`, `unknown`); `retryable` defaults to `true` for `rate_limit`/`timeout`/`unavailable`.

`ProviderExceptionFilter` (`apps/backend/src/api/filters/provider-exception.filter.ts`) answers **502 Bad Gateway** with `{ statusCode, error: 'ProviderUpstreamError', provider, providerName, domain, operation, kind, upstreamStatus, retryable, message, settingsUrl }`, logs one warning, and does not report provider outages to Sentry — operational signal (provider health + the warning log), not application errors — except an unclassified 4xx (`unknown` with a 4xx `upstreamStatus`), reported as a warning per provider and status. The same filter maps the lifecycle errors: retired version → `410` (with `latestActive`), deprecated-for-write / credential error → `400`, unknown provider → `404`, content-pack daily cap → `402`. It also maps a social `RefreshTokenError` (the connected channel's token was revoked or expired) to **400** with a reconnect message — deliberately not `401`, which the frontend treats as the Postmill session logout — and keeps it out of Sentry. It also maps a social `BadBodyError` (the connected platform rejected the request body — bad content, or a like/reply permission error) to **422** with only the provider's sanitized message, and deliberately does not capture it to Sentry or echo the raw upstream/request body. Anything that escapes every typed filter is captured by the Sentry catch-all (`SentryReportFilter`) as a real 500.

## Catalog & health endpoints

- `GET /providers/catalog?domain=` returns the provider catalog for a domain. **It is authenticated** — the route sits in the authenticated group (`AuthMiddleware`/`CsrfMiddleware` apply); it is **not** an anonymous/public endpoint. An unknown or unsupported `?domain=` returns **400 Bad Request** (`resolveDomainFilter` rejects it) rather than an unfiltered or empty result.
- `GET /admin/providers/health?domain=` (super-admin) returns per-version health counters.
- `GET /public/integrations/list?domain=` is the **anonymous** counterpart for the seven product-facing domains (`social`, `comms`, `ai`, `media`, `storage`, `shortlink`, `vpn`): names, descriptions, capability flags, icons and the beta/featured flags — but no version, status, credential fields or sunset data. See [Public API → Integrations catalogue](./public-api.md#integrations-catalogue).

Catalog entries include `domain`, `providerId`, `version`, `displayName`, `status`, `verified` (whether the provider was built with a live key), `authType`, `defaultDomain`, `setupNotes`, `credentialFields`, `capabilities`, `deprecatedAt`, `sunsetAt`, `description`, `website`, `docsUrl`, `keysUrl`, `freeTier`, `costNote` (human-written billing guidance, never a structured price), `setupSteps`, `mediaCategories`, `kind` (metadata kind, or `null`), and super-admin-curated `featured`/`featuredSortOrder` flags.

Health entries include `domain`, `providerId`, `version`, `status`, and a `health` object with `successCount`, `errorCount`, `consecutiveErrors`, `lastSuccessAt`, and `lastErrorAt`.

## Featured providers

Super-admins curate a per-domain **featured** set, stored in the `FeaturedProvider` table (unique on `(domain, providerId)`, version-agnostic). Featured entries render first — ordered by `featuredSortOrder` — with a gold "Featured" badge on the provider settings surfaces (Settings → AI, AI-Media, Content Packs, Short-links, VPN, Storage), and the flags ride along on `GET /providers/catalog?domain=` entries.

### Canonical seeded set

`FeaturedProviderSeeder` (`libraries/nestjs-libraries/src/database/seeds/featured-provider.seeder.ts`) exports the canonical `FEATURED_PROVIDERS` set — 12 rows:

| Seed key (`domain/providerId`) | sortOrder | Renders as |
|---|---|---|
| `ai/openai` | 1 | OpenAI |
| `ai/openrouter` | 2 | OpenRouter |
| `ai/gateway` | 3 | Vercel AI |
| `media/replicate` | 1 | Replicate |
| `media/heygen` | 2 | HeyGen |
| `media/fal` | 3 | fal.ai |
| `contentpack/magnific` | 1 | Magnific |
| `storage/medialocker` | 1 | MediaLocker |
| `shortlink/lnkify` | 1 | Lnkify |
| `vpn/hideme` | 1 | hide.me |
| `vpn/custom` | 2 | Custom VPN / Proxy |
| `vpn/nordvpn` | 3 | NordVPN |

The seeder runs from the `RBAC_SEED_ON_INIT` on-init factory in `database.module.ts` (`RbacSeeder` first, then `BackfillService`, `FeaturedProviderSeeder` and `DesignTemplateSeeder` concurrently; a failing step is logged and does not stop the others) and runs on **every backend boot, in every environment**, upserting each row idempotently. Standalone `apps/commands` invocations are the exception: their bootstrap sets `POSTMILL_DISABLE_DATABASE_SEED_ON_INIT=1`, which skips the whole on-init chain. The featured set is therefore **re-asserted on every boot**: removals or reorders made through the admin API are transient and self-heal on the next deploy/restart.

The seeder writes through `FeaturedProviderRepository`, deliberately bypassing `FeaturedProviderService` validation — the service rejects rows for providers that are not registered, and the seeder races provider registration at boot. Rows are written unconditionally; the catalog only tags *registered* manifests, so a featured row for an unregistered provider is inert.

### Admin API (super-admin)

- `GET /admin/providers/featured` — list current featured rows (optional `?domain=` filter).
- `POST /admin/providers/featured` — add/upsert a featured entry.
- `DELETE /admin/providers/featured` — remove an entry; takes a JSON body `{ "domain": "...", "providerId": "..." }` (`FeaturedProviderRemoveDto`), not query params.
- `PUT /admin/providers/featured/reorder` — bulk-set `featuredSortOrder` within a domain.

## Lifecycle statuses

| Status | Meaning |
|---|---|
| `preview` | Available for opt-in; writes require `allowPreview`. |
| `active` | Default for new configs. |
| `deprecated` | Existing pinned rows keep working; new writes are rejected unless the write is an in-place update of an already-pinned row. |
| `retired` | Existing rows fail to resolve; returns `410 Gone`. |

## Testing

- `pnpm run test` — full suite, including kernel conformance tests.
- `vitest run --root libraries/providers/kernel` — kernel-only tests.
- Each provider package should include a conformance test that asserts its exported modules cover the expected `(domain, version)` set.

See [Provider Versions](./provider-versions.md) for the live catalog and [Adding a Provider](./adding-a-provider.md) for the implementation recipe. The end-user capability matrix is documented in [Supported Channels](../user-guide/supported-channels.md).
