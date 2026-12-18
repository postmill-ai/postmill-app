# Adding an AI/LLM provider

Covers adding a provider to the `ai` domain: the `AiCapability` contract, the two implementation paths (bespoke vs `OpenAICompatibleAdapter`), credential/storage invariants, and registration. Generic provider-kernel mechanics (package layout, manifest, lifecycle, catalog) live in `agents/providers/overview.md`; this doc only covers what is AI-specific.

## The `AiCapability` contract

Defined in `libraries/providers/kernel/src/domains/ai.ts`, re-exported from `@postmill-ai/provider-kernel`. Model types are AI SDK v5 (`@ai-sdk/provider-v5`) aliases:

| Export | Type | Notes |
|---|---|---|
| `LanguageModel` | `LanguageModelV2` | text/chat model |
| `ImageModel` | `ImageModelV2` | |
| `EmbeddingModel` | `EmbeddingModelV2<string>` | |
| `SpeechModel` | `SpeechModelV2` | |
| `AiCapabilities` | `{ text, image, vision, embeddings, speech, tools: boolean }` | all six required |
| `AiModelInfo` | `{ id, label, kind: 'text'\|'image'\|'embedding', dimension?, capabilities, reasoning? }` | one catalog entry |
| `AiCredentialField` | `{ key, label, type: 'string'\|'password'\|'textarea'\|'select', required, options?, placeholder?, pattern? }` | drives the Settings form; `pattern` is an anchored regex source the settings service enforces before persisting (for host/path components) |
| `AiModelOptions` | `{ temperature?, topP?, maxTokens? }` | |
| `AiScope` | `'utility' \| 'generator' \| 'agent' \| 'mcp'` | see Surfaces below |
| `AiProviderType` | `'hub' \| 'direct'` | |

Required members of `AiCapability` (enforced by the kernel conformance gate, `libraries/providers/kernel/src/testing/conformance.ts` → `REQUIRED_METHODS.ai`):

- readonly props: `identifier`, `name`, `type`, `credentialFields`, `capabilities` (optional: `privacy`, `health`)
- `listModels(creds): Promise<AiModelInfo[]>`
- `validateCredentials(creds): Promise<{ ok: boolean; error?: string }>`
- `createLanguageModel(creds, modelId, opts?): LanguageModel`
- `createLangchainModel(creds, modelId, opts?): BaseChatModel` (`@langchain/core`)

Optional members: `createImageModel`, `createEmbeddingModel`, `createSpeechModel` — each `(creds, modelId) => Model | undefined`.

**No kernel wrapper class.** The `ProviderModule.create(ctx)` (`kernel/src/module.ts`, `ProviderRuntimeContext.fetch: SafeFetchPort`) injects the SSRF-safe fetch into a module-level adapter singleton and returns it directly — the exact shape in every AI adapter:

```ts
create: (ctx) => {
  adapter.setSafeFetch(ctx.fetch);
  return adapter as any;
},
validateCredentials: async (ctx) => {
  adapter.setSafeFetch(ctx.fetch);
  return adapter.validateCredentials(ctx.credentials);
},
```

`create()` must be pure (no network I/O at construction) — `runDomainConformance` swaps in a throwing fetch to prove it.

## Fast path: `OpenAICompatibleAdapter`

15 of the 31 AI providers are thin instantiations of the shared base class in `libraries/providers/kernel/src/domains/ai-helpers.ts` — no bespoke class needed: `siliconflow`, `deepinfra`, `minimax`, `qwen`, `meta-llama`, `gmihub`, `bitdeer`, `lightning`, `vultr`, `kimi`, `zai`, `apertus`, `nvidia`, `openai-compatible`, `demonroute`.

Constructor signature (`ai-helpers.ts`):

```ts
new OpenAICompatibleAdapter(
  identifier: string,
  name: string,
  baseURL: string,                    // canonical endpoint; '' for endpoint-bringing providers
  capabilities?: Partial<AiCapabilities>, // text:true, tools:true always default on
  models?: AiModelInfo[],             // static fallback catalog
  type: AiProviderType = 'hub',
  opts?: { requireBaseURL?: boolean; ipFamily?: 4 | 6 },
)
```

Behavior you get for free:

- Inference via `createOpenAI` (`@ai-sdk/openai`) and `ChatOpenAI` (`@langchain/openai`); clients are cached in `BoundedProviderCache` (bounded LRU, default cap 256) keyed by `apiKey||baseURL`.
- `credentialFields` = `apiKey` (password, required) + `baseURL` (string, required only when `requireBaseURL`).
- `listModels` is live-first: `fetchOpenAIStyleModels(safeFetch, baseURL, apiKey, ipFamily?)` GETs `{baseURL}/models` (Bearer auth, never throws, returns `null` on any failure) and `mergeLiveModels(live, staticModels, capabilities)` merges — live decides which ids exist, static wins on curated metadata for known ids, live-only ids are classified by `heuristicModelInfo` (id-substring heuristics for embedding/image/speech kinds).
- `mergeLiveModels` tags the returned array with its provenance (`getModelListSource`): a successful merge is `live`, while a null/empty live fetch returns a tagged copy of the static catalog as `fallback` (never mutate the shared static array). The defaults cache reads that marker — **live catalogs cache for 24h; fallback catalogs cache for only 60s and are stored as partial** — and stored-default validation never rejects a model merely because it is absent from a fallback catalog (a failed live fetch must not silently swap an org's stored default). Any adapter that falls back to a static list without going through `mergeLiveModels` must mark it with `markModelListSource(list, 'fallback')`, or it will be cached and validated as if it were live.
- `validateCredentials` runs over the injected `safeFetch` only: missing `_safeFetch` ⇒ `{ ok: false, error: 'cannot validate' }`; SSRF `Blocked URL` errors are re-thrown (caller maps to 400); transport errors become `{ ok: false, error: 'Could not reach the Base URL (...)' }`; 401/403 ⇒ `Invalid API key`.
- Tenant-supplied `baseURL` (≠ canonical default) routes all inference through the SSRF-safe fetch with a 300s ceiling; without an injected safeFetch it throws rather than falling back to the global fetch. `requireBaseURL: true` also refuses to default to `api.openai.com`. Setting `ipFamily` also routes canonical inference through safeFetch and applies that family to model listing, validation, and LangChain calls.

Minimal package shape (from `libraries/providers/openai-compatible/src`):

```
libraries/providers/<id>/
├── package.json          # @postmill-ai/provider-<id>, dep: @postmill-ai/provider-kernel: workspace:*
├── src/
│   ├── index.ts          # import { <id>AiModule } from './v1'; export default [<id>AiModule];
│   └── v1/
│       ├── index.ts      # export { <id>AiModule } from './ai.adapter';
│       ├── ai.adapter.ts # new OpenAICompatibleAdapter(...) + ProviderModule
│       └── metadata.ts   # ProviderMetadata
```

```ts
// src/v1/ai.adapter.ts
import { OpenAICompatibleAdapter, type ProviderModule } from '@postmill-ai/provider-kernel';
import { metadata as providerMetadata } from './metadata';

const adapter = new OpenAICompatibleAdapter(
  'yourprovider', 'Your Provider', 'https://api.yourprovider.com/v1',
  { vision: true }, undefined, 'hub',
);

export const yourproviderAiModule: ProviderModule<any, any> = {
  metadata: providerMetadata,
  manifest: {
    domain: 'ai', providerId: adapter.identifier, version: 'v1',
    displayName: adapter.name, status: 'active',
    credentialFields: (adapter as any).credentialFields || [],
    capabilities: (adapter as any).capabilities,
  },
  create: (ctx) => { adapter.setSafeFetch(ctx.fetch); return adapter as any; },
  validateCredentials: async (ctx) => {
    adapter.setSafeFetch(ctx.fetch);
    return adapter.validateCredentials(ctx.credentials);
  },
};
```

Use the fast path whenever the provider speaks the OpenAI Chat Completions API. Use bespoke only when it has its own `@ai-sdk/*` package or a non-compatible API.

## Bespoke path

Model on `libraries/providers/openai/src/v1/ai.adapter.ts` (`OpenAIAdapter`). Same `ProviderModule` shell as above, but the class implements `AiCapability` itself:

- Declare `CAPABILITIES`, `CREDENTIAL_FIELDS`, and a static `MODELS` catalog (`AiModelInfo[]` with per-model capability overrides and `reasoning`/`dimension` flags). OpenAI's catalog shows the per-model override idiom (`{ ...OPENAI_CAPABILITIES, image: false, embeddings: false, speech: false }`).
- Keep the `_safeFetch?: SafeFetchPort` + `setSafeFetch()` pattern; `listModels` should still be live-first via `fetchOpenAIStyleModels` + `mergeLiveModels` where the API is OpenAI-style.
- Build models from the provider's own SDK (`createXai`, `createAnthropic`, …). `OpenAIAdapter` routes native GPT-6 IDs (including GPT-6.1) to `provider.responses(modelId)` and LangChain `useResponsesApi`; earlier models retain their existing routes. Both installed SDK implementations translate LanguageModelV2 text/tool/reasoning parts into their wire formats. Canonical OpenAI endpoints keep the SDK default fetch. Custom base URLs require the injected safe fetch in every inference factory and use a 300-second timeout; they fail closed without it. See `agents/providers/openai-gpt6-compatibility.md` for the routing contract and fixture limits.
- Implement `createLangchainModel` with the matching `@langchain/*` chat class; pass `opts.temperature/topP/maxTokens` through.

## Surfaces (scopes)

`AiScope = 'utility' | 'generator' | 'agent' | 'mcp'` (`kernel/src/domains/ai.ts`). The `SURFACE_DEFAULTS` `textModel` values in `libraries/nestjs-libraries/src/ai/ai-model.provider.ts` are **OpenAI model IDs**, so they only apply to `openai`; the `imageModel` value is still every provider's image fallback (`_resolveImageModelId`):

| Scope | `textModel` | `imageModel` | extra |
|---|---|---|---|
| `utility` | `gpt-4.1` | `chatgpt-image-latest` | |
| `generator` | `gpt-4.1` | `chatgpt-image-latest` | `temperature: 0.7` |
| `agent` | `gpt-5.2` | — | |
| `mcp` | `gpt-4.1` | — | |

Adding a scope means updating `SURFACE_DEFAULTS` and every exhaustive `AiScope` switch (comment at `ai.ts` line 56). Resolution itself (`AIModelProvider._resolveConfig`) is org-first: the `OrgDefaultModel` category default, then the active `AIOrgProviderConfig` row. A stored model on either is used as is. With none, `openai` gets the `SURFACE_DEFAULTS` text model, and any other provider auto-picks from its own `listModels` catalog (ranked by `metadata.modelHints[category]`); on the active row, no compatible model is a clear missing-model error. The global `fallbackProvider` uses the same rule, but skips the fallback and rethrows the primary's error when no model resolves.

Image generation can be served by the configured `fallbackImageProvider` when the active provider cannot create an image model. `imageModel()` therefore returns an `ImageModelHandle`: callers that persist attribution (media job row, cost ledger, C2PA provenance) must use `generateWithMetadata()` and take its `providerId`/`modelId` from the serving provider. Never re-resolve the org's active config after generation — that names the provider that did not serve the artifact.

## Credentials & security invariants

- **Per-org storage only:** `AIOrgProviderConfig` (schema `libraries/nestjs-libraries/src/database/prisma/schema.prisma`, `@@unique([organizationId, identifier, version])`, `isActive` singleton per org). `credentials` is encrypted at rest via `EncryptionService` (AES-GCM, `v2:` prefix); the adapter receives decrypted creds through the runtime context and must never persist or log them.
- **No global AI config table.** The legacy global `AIProviderConfig` table was dropped in v1.0.0 — per-org `AIOrgProviderConfig` is the only store. `OrgDefaultModel` stores per-org per-category default models (non-secret).
- **No env-key fallback.** The env `OPENAI_API_KEY` fallback was removed (`ai-model.provider.ts` line ~242). No active provider for an org ⇒ AI is off for that org on all four surfaces. Never reintroduce one; AI providers are BYOK.
- **Disable is immediate.** `AIOrgProviderConfig.isActive` is retained when the org toggles a provider Off (so re-enabling restores the primary), so runtime resolution must require `enabled: true` as well: `OrgAiSettingsRepository.getActive` filters both, `getActiveProvider` rejects a disabled row, and fallback/provider-default lookups skip a disabled row instead of using its retained credentials. The stored Primary flag is still authoritative for `setActive`'s budget carry-over (`getStoredPrimary`), so switching a provider Off before making another Primary does not drop the org's provider spend cap.
- All credential validation and tenant-URL traffic goes through the injected `SafeFetchPort`; never call the global `fetch` against a tenant-supplied URL (see `agents/security.md`).
- **Upstream failures reach callers as `ProviderUpstreamError`** (`libraries/providers/kernel/src/upstream-error.ts`). `AIModelProvider` converts the SDK's `APICallError` (detected by its `Symbol.for('vercel.ai.error.AI_APICallError')` marker — several `@ai-sdk/provider` copies are nested, `instanceof` misses them) at every egress: `_withFallback` (immediate generation), `_withDeferredFallback` (the budget-wrapped `languageModel()`/`langchainModel()` proxies and Runnables returned by `bindTools`/`withStructuredOutput`/`withConfig`), and both `*WithModel` methods. Deferred model construction is **not** a provider success; the actual `doGenerate`/`doStream`/`invoke`/`stream` call records success/failure and uses the same configured fallback as immediate generation. A streaming call resolves before it produces output, so it records success only when the stream completes cleanly (the `finish` part or `consumeStream` resolution); a mid-stream outage — a thrown read error, a provider-reported `error` stream part, or a `finish` part whose `finishReason` is `error` (string form or AI SDK v3 `{ unified: 'error' }`) — records a provider health error and, for outage kinds, a breaker failure, and never a success. A mid-stream fallback is not attempted after output has been emitted, and consumer cancellation releases the lease without counting as a failure. `ProviderExceptionFilter` answers **502** `{error:'ProviderUpstreamError', provider, providerName, kind, upstreamStatus, message, settingsUrl}`; route catch-alls call `rethrowProviderError(err)` (`ai/governance/rethrow-provider-error.ts`) before collapsing anything into "temporarily unavailable". User-facing AI routes call `rethrowAiRouteError(err, fallbackMessage)` (`ai/governance/rethrow-ai-route-error.ts`), which maps `HttpException` to itself, `ProviderUpstreamError` to 502, `AiConfigurationError` to 422, `BudgetExceeded` to 429 `{ error: 'BudgetExceeded' }`, `GuardrailViolation` to 403 and `CapabilityNotAvailable`/`DefaultNotConfiguredError` to 409; anything else becomes a logged 500 with `cause`. Never let a raw `APICallError` escape: it carries `statusCode` + `message`, which Nest's default handler replays as our HTTP status (a provider 401 → the frontend's logout redirect). Provider upstream errors are not sent to Sentry, except an unclassified 4xx (`unknown` with a 4xx `upstreamStatus`), reported as a warning per provider and status; the filter logs one warning and provider health tracks outages.
- **Circuit state is per organization × provider** (`circuitBreakerKey(orgId, providerId)`), and only `unavailable`/`timeout` outages count. Auth, quota, rate-limit, invalid-request, and local errors never open it, so one org's revoked BYOK key or quota exhaustion cannot pause a provider for another org. The immediate and deferred paths record under the same key.
- **Caller cancellation is not a provider failure.** A chat Stop / request cancellation rejects `doGenerate`/`doStream`/`invoke`/`stream` with an `AbortError` (or safeFetch's plain `"aborted by the caller"` error). `isCallerCancellation` recognizes it; neither path records provider health or a breaker failure, and the fallback provider is not called, because the caller has already discarded the result. Only an SDK/transport `TimeoutError` remains `kind: timeout`.
- **Deferred calls settle their budget lease.** When budget admission is enabled, each `doGenerate`/`doStream`/`invoke`/`stream` attempt's `checkBudget` reservation reaches `_recordUsage` as `reservationId`; a failed, cancelled, or usage-less attempt releases it so the fallback's attempt does not double-count headroom.
- **Structured-output parse failures still bill.** `_wrapLangchainModelWithBudget` passes Zod schemas to `withStructuredOutput` as Standard Schema adapters, so OpenAI's `json_schema` auto-parser cannot throw away the response (and its usage) before LangChain sees it. The OpenAI `jsonSchema` path keeps `strict: true` (function-calling/tool requests do not get it), and the per-attempt args let a cross-provider fallback use its own shape. A LangChain callback handler records usage from `handleLLMEnd`/`handleLLMError` (awaited); it is merged with `mergeConfigs`/`ensureConfig` so a traced or streaming caller keeps its callback tree. The wrapper restores the `OutputParserException` contract after the model call. A schema failure writes exactly one spend row; the bad reply is not retried as a provider outage.
- **An org-configuration refusal is a 409, never a 5xx.** `CapabilityNotAvailable` (org lacks the media capability) and `DefaultNotConfiguredError` (org has no default for the category, e.g. vision for alt-text) mean "not configured yet", not "Postmill broke". Both the classic `/media` routes and `POST /ai/media` let those errors reach `MediaCapabilityFilter` (`apps/backend/src/api/routes/media-capability.filter.ts`), which answers **409** `{error, category}`; wrapping them in an `HttpException` ≥ 500 makes `SentryReportFilter` capture them as application errors.
- **Image and embedding calls are accounted when they run, not when the model is constructed.** `imageModel()` / `embeddingModel()` resolve a model (including the construction-time capability fallback for a text-only active image provider, and for an active provider that cannot embed or whose catalogue has no embedding model fitting the vector store) and record nothing. Embedding target resolution applies `_pickEmbeddingModel` and vector-dimension validation to whichever provider is selected, using that provider's own org credentials/catalogue; `resolveEmbeddingModel()` reports the same effective target. The returned `generate()` / `generateWithMetadata()` / `doEmbed()` records provider health + circuit-breaker success on success; a failure records the provider health error and, for an outage, breaker failure, and retries the configured fallback (`fallbackImageProvider` for images, `fallbackProvider` for embeddings) with that provider's own org credentials. Budget/guardrail denials, missing capabilities, a caller-aborted request (`signal` passed to `generate()` / `doEmbed()`), and deterministic `invalid_request` rejections (unknown/invalid model id) never count as provider failures — the abort rethrows without attempting the fallback.

## baseURL-bringing providers

Two gates, both required:

1. **Frontend allowlist:** `BASE_URL_PROVIDERS` in `apps/frontend/src/components/settings/shared/kit/descriptors/ai.descriptor.ts` (currently only `'openai-compatible'`). The Settings → AI form filters the `baseURL` credential field out for any provider not in the set (`credentialFieldsFromMeta` / `filterCredentialFields`). Add your id there if the provider has no canonical endpoint.
2. **Backend SSRF check:** `OrgAiSettingsService._assertBaseURLSafe` (`libraries/nestjs-libraries/src/database/prisma/ai-settings/org-ai-settings.service.ts`) runs on save and on `testConnection`, rejecting private/loopback/non-HTTPS base URLs with 400.

Pair with `{ requireBaseURL: true }` on `OpenAICompatibleAdapter` so the adapter never silently defaults to `api.openai.com` with the org's key.

## Frontend icon (optional)

Add an entry to `ICONS` (and `LABEL_MAP`/brand-color map) in `apps/frontend/src/components/shared/provider-icon.tsx`, keyed by provider identifier. Omitting it is safe: the component falls back to a two-letter tile derived from the name (`provider-icon.tsx` line ~219).

## Universal steps (compressed)

Detail in `agents/providers/overview.md`; the AI-specific deltas:

1. Create the workspace package `libraries/providers/<id>/` (shape above); `pnpm-workspace.yaml` glob already covers it.
2. Author `src/v1/metadata.ts` (`ProviderMetadata`, `kernel/src/domains/metadata.ts`): `id`, `displayName`, `kind` (`'direct'` single-brand / `'hub'` aggregator / `'action'` no model list), `domains: ['ai']`, `modelCategories` (subset of the known AI model categories, e.g. `'low-reasoning'`, `'high-reasoning'`, `'workflow'`, `'vision'`), `hasModelList: true`, `modelHints` per category, `website`, `description.en`. `kernel.metadata.spec.ts` validates every registered module's metadata.
3. Registration edits: `"@postmill-ai/provider-<id>": "workspace:*"` in `apps/backend/package.json` (+ `pnpm install`); two path aliases in `tsconfig.base.json`; import + `...<id>Modules` spread in `apps/backend/src/providers.generated.ts` (`providerModules` — the kernel's `all-providers.conformance.spec.ts` and `kernel.metadata.spec.ts` import this array directly, so an unregistered module skips the global gates). The kernel `vitest.config.ts` builds provider aliases by directory scan — no edit needed there.
4. Add a package conformance spec (`libraries/providers/<id>/src/v1/__tests__/conformance.spec.ts`, model on openai's) calling `runDomainConformance('ai', module, { requiredMethods: [...], capabilityKeys: ['text','image','vision','embeddings','speech','tools'] })`.
5. If the provider was built without a live key, add `'ai/<id>'` to `BETA_PROVIDER_KEYS` in `libraries/providers/kernel/src/verification.ts` (drives the settings "Beta" badge via `isProviderVerified`); remove it once smoke-tested against a live key.
6. Add the row to `libraries/providers/PROVIDERS_INVENTORY.md` (one row per module; bump the module/package counts and `ai=` domain count).

## Testing

- Package spec (`src/v1/__tests__/*.spec.ts`): `validateCredentials` ok/invalid/missing-key, `listModels` shape (static fallback and live-merge paths — mock the injected `SafeFetchPort`, never real HTTP), `createLanguageModel`/`createLangchainModel` return objects, optional model factories return the right type or `undefined`.
- `validateCredentials` must never run inference. Use a free authenticated metadata/listing call over the injected `safeFetch` (`/models`, OpenRouter `/key` on the canonical endpoint only, Azure `/openai/models`) and treat any 2xx as success, so a valid key restricted from a specific hardcoded model still validates. Custom OpenAI-compatible baseURLs on an OpenRouter-style adapter must validate through `/models`, not OpenRouter's proprietary `/key`, which generic endpoints lack. A `doGenerate` "ping" burns provider quota outside Postmill's ledger on every Test/Save.
- Kernel-side coverage is automatic once registered: `all-providers.conformance.spec.ts` (manifest validity, domain match, pure `create()`, required methods present), `kernel.metadata.spec.ts` (metadata shape), plus `openai-compatible.adapter.spec.ts` for the shared fast-path class itself.
- Run: `vitest run --root libraries/providers/<id>` (each package also has `"test": "vitest run"`, so `pnpm --filter @postmill-ai/provider-<id> test` works); kernel gates via `vitest run --root libraries/providers/kernel`.

## Checklist

1. [ ] Decide path: OpenAI-compatible API ⇒ `OpenAICompatibleAdapter`; own `@ai-sdk/*` package or non-compatible API ⇒ bespoke `AiCapability` class.
2. [ ] Create `libraries/providers/<id>/` with `package.json`, `src/index.ts`, `src/v1/{index.ts,ai.adapter.ts,metadata.ts}`.
3. [ ] Implement the adapter + `ProviderModule` with the `create(ctx) → adapter.setSafeFetch(ctx.fetch); return adapter` shell; `create()` performs no network I/O.
4. [ ] Author `metadata.ts` with correct `kind`, `domains: ['ai']`, `modelCategories`, `modelHints`, `hasModelList`.
5. [ ] Register: `apps/backend/package.json` dep → `pnpm install`; two `tsconfig.base.json` aliases; import + spread in `apps/backend/src/providers.generated.ts`.
6. [ ] If endpoint-bringing: `{ requireBaseURL: true }` + add id to `BASE_URL_PROVIDERS` in `ai.descriptor.ts`; confirm `_assertBaseURLSafe` coverage.
7. [ ] Optional: icon entry in `apps/frontend/src/components/shared/provider-icon.tsx`.
8. [ ] If built without a live key: add `'ai/<id>'` to `BETA_PROVIDER_KEYS` in `kernel/src/verification.ts`.
9. [ ] Add package spec + conformance spec; update `PROVIDERS_INVENTORY.md`.
10. [ ] Run `vitest run --root libraries/providers/<id>` and `vitest run --root libraries/providers/kernel` — both green.
11. [ ] Never add an env-var key fallback; no active `AIOrgProviderConfig` must mean AI off for the org.
