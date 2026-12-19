# AI Architecture

Postmill ships a pluggable, multi-provider AI layer. Every AI surface resolves its provider through a single injection point (`AIModelProvider`) — there are no hardcoded provider calls, and **no `OPENAI_API_KEY` env-var fallback**. If an organization has no active provider, AI is off.

> For the end-user view, see [AI Tools](../user-guide/ai-tools.md).

> Verified against v2.0.0

---

## Resolution Precedence

`AIModelProvider._resolveConfig(scope, orgId?)` walks this chain and stops at the first match that has valid credentials:

| Priority | Source | Description |
|---|---|---|
| 1 | Per-org category default | `OrgDefaultModel` row for domain `ai` and the category mapped from the scope (or `high-reasoning` when `reasoning: true`) |
| 2 | Per-org active provider | `AIOrgProviderConfig` with `isActive: true` for the org |
| 3 | Surface default | Hardcoded `SURFACE_DEFAULTS` map |

There is **no env-key fallback**. When resolution fails, `resolveConfigForScope` returns `null`, the caller surfaces "AI not configured," and the frontend routes the user to **Settings → AI**.

Permanent resolution failures — no active provider, an unregistered adapter, or missing required credentials — raise `AiConfigurationError` and are **not retried**; only transient resolution failures (for example a database read blip) go through the short retry/backoff loop.

Category defaults are unconditional — there is no kill switch.

---

## Model Categories

The AI scopes map onto four model categories:

| Category | Scopes | Typical use |
|---|---|---|
| `low-reasoning` | `utility` | Text generation, prompt help, slide content, daily brief |
| `high-reasoning` | `generator`, `agent`, `mcp` | LangGraph generator, Mastra chat agent, CopilotKit runtime |
| `vision` | — | Vision-capable calls |
| `workflow` | — | Reserved for future workflow-specific routing |

A caller can pass `reasoning: true` to request the `high-reasoning` category regardless of scope. Known reasoning models are matched by prefix in `libraries/nestjs-libraries/src/ai/reasoning-models.ts`.

---

## Four AI Surfaces

| Surface | Scope | Default text model | Used by |
|---|---|---|---|
| Utility AI | `utility` | `gpt-4.1` | `OpenaiService` — text generation, structured output, image generation, TTS/STT via `AiMediaService` |
| Agent Generator | `generator` | `gpt-4.1` | `AgentGraphService` — LangGraph-based agent builder at `/agents` |
| Mastra Chat Agent | `agent` | `gpt-5.2` | `LoadToolsService` — function-form `model: () => facade.languageModel('agent')` |
| CopilotKit Runtime | `mcp` | `gpt-4.1` | `CopilotController` — `/copilot/chat` and `/copilot/agent`, policy- and budget-gated |

---

## Provider Registry & Adapters

AI adapters live in provider packages under `libraries/providers/<id>/src/v1/ai.adapter.ts`. They are registered into the `ProviderKernel` at backend boot by `ProvidersBootstrap` (`apps/backend/src/providers.bootstrap.ts`) from the generated manifest in `apps/backend/src/providers.generated.ts`.

31 providers total:

**16 bespoke adapters:** `openai`, `anthropic`, `google`, `bedrock`, `vertex`, `azure`, `groq`, `fireworks`, `togetherai`, `deepseek`, `mistral`, `cohere`, `perplexity`, `xai`, `gateway`, `openrouter`

**15 OpenAI-compatible adapters** via `OpenAICompatibleAdapter` from `@postmill-ai/provider-kernel`: `siliconflow`, `deepinfra`, `minimax`, `qwen`, `meta-llama`, `gmihub`, `bitdeer`, `lightning`, `vultr`, `kimi`, `zai`, `apertus`, `nvidia`, `demonroute`, `openai-compatible`

Each adapter implements the `AiCapability` interface from the kernel:

```ts
interface AiCapability {
  readonly identifier: string;
  readonly name: string;
  readonly type: 'hub' | 'direct';
  readonly credentialFields: AiCredentialField[];
  readonly capabilities: AiCapabilities;
  readonly privacy?: AiPrivacyInfo;
  readonly health?: AiHealth;

  listModels(creds: Record<string, string>): Promise<AiModelInfo[]>;
  validateCredentials(creds: Record<string, string>): Promise<{ ok: boolean; error?: string }>;

  createLanguageModel(creds, modelId, opts?): LanguageModel;
  createLangchainModel(creds, modelId, opts?): BaseChatModel;
  createImageModel?(creds, modelId): ImageModel | undefined;
  createEmbeddingModel?(creds, modelId): EmbeddingModel | undefined;
  createSpeechModel?(creds, modelId): SpeechModel | undefined;
}
```

Adapters receive decrypted credentials at call time and never store or log them. Outbound validation calls use the kernel-injected `SafeFetchPort` so tenant-supplied base URLs are SSRF-checked.

### Model catalogs (live-first)

`listModels` is **live-first with a static fallback**, not a hardcoded list:

- Adapters whose API exposes a model listing fetch it over the injected `SafeFetchPort` and merge it with their static catalog via the kernel helpers `fetchOpenAIStyleModels` / `mergeLiveModels` (`libraries/providers/kernel/src/domains/ai-helpers.ts`). In the merge, the **live list decides which models exist** (static entries absent upstream were retired), while **static entries keep their curated metadata** (labels, `vision`/`reasoning` flags) on known ids; live-only ids get capability heuristics. This covers `deepseek`, `openai`, `groq`, `xai`, `mistral`, `cohere`, `togetherai`, `fireworks`, `perplexity`, `openrouter`, `anthropic`, `google`, `gateway`, and all fifteen `OpenAICompatibleAdapter` adapters.
- On **any** failure (no safeFetch, non-OK, transport error, SSRF block, empty/unexpected payload) the static catalog is returned as a **tagged fallback** list (a copy, never the shared array) — `listModels` never throws. `mergeLiveModels` tags every result with `live`/`fallback` provenance (`getModelListSource`); an adapter with another fallback path must call `markModelListSource(list, 'fallback')`.
- `azure`, `vertex`, and `bedrock` remain **static-only**: their model inventories are deployment-scoped and cannot be enumerated with the stored API key.
- Model results are cached in Redis (`providers:models-v2:{domain}:{providerId}:{version}:{credHash}[:{scope}]`, via `getOrCacheModelList` in `libraries/nestjs-libraries/src/ai/defaults/defaults-cache.ts`), keyed by a SHA-256 hash of the credential material — a credential change lands on a fresh key naturally. **Live catalogs cache for 24h; a static fallback caches for only 60s and is stored as partial.** Only non-empty results are cached. All consumers go through it: the Settings → AI → Model Defaults and Settings → Content → Media Defaults catalog endpoints plus `DefaultsResolutionService` (auto-pick / stored-model validation). Media listings are per-operation, so media keys carry the operation as `scope`. The rendered per-org catalogs keep their separate 60s cache.
- Stored-default validation never rejects a model merely because it is absent from a **fallback** catalog — a failed live fetch must not silently swap the org's choice. A real live catalog still rejects a genuinely retired model. The `{ models, fallback }` entries use the `models-v2` prefix, so an older release never reads them as a model array.

### Media defaults reach generation

The default an org picks in Settings → Content → Media Defaults is honored end-to-end: `AiMediaService._resolveDefaultForOperation` returns the resolved default's `model` **and** `settings` on the default candidate, and every generation call site (image, video, audio, avatar, TTS/STT, upscale, bg-remove, inpaint) forwards them as `options.model` / `options.input` — the fields adapters already read. For **HeyGen** the "model" is the account avatar look: the adapter's live `listModels` paginates `GET /v3/avatars/looks` and `generateAvatar` maps `options.model` → `avatar_id`, so the Media Defaults dropdown doubles as the avatar picker.

---

## Two-Step Config & Reasoning Split

Per-org provider configuration is a two-step flow:

1. **Auth** — API credentials (encrypted at rest; OAuth where a provider offers it).
2. **Model defaults** — the tenant picks a standard default (`defaultModel`) and an optional reasoning default (`reasoningModel`).

Image, video, audio, and avatar generation belong to the **Media provider system**, not the AI-provider config. Embeddings remain an internal capability for RAG only.

Tenants may configure multiple providers (`enabled` per row); one row per org is `isActive`. Category defaults (`OrgDefaultModel`) override the active row's `defaultModel`.

---

## Media Provider System

Media generation is a separate, pluggable per-org system in `libraries/nestjs-libraries/src/media/`:

- **`MediaProviderAdapter`** interface — each adapter declares `identifier`, `name`, a capability matrix (`image`/`video`/`audio`/`avatar`/`tts`/`stt`/`upscale`/`bgRemove`/`inpaint`/`outpaint`), and implements generation per media type.
- **Registered adapters (37)** — `fal`, `kling`, `openai`, `elevenlabs`, `heygen`, `runway`, `black-forest-labs`, `vertex`, `replicate`, `stability-ai`, `tavus`, `did`, `hedra`, `minimax`, `deepgram`, `luma`, `ltx`, `suno`, `qwen`, `wan`, `higgsfield`, `genviral`, `reelfarm`, `google`, `recraft`, `ideogram`, `leonardo`, `togetherai`, `siliconflow`, `groq`, `openrouter`, `fireworks`, `deepinfra`, `gateway`, `bedrock`, `azure`, `xai`. `fal` (fal.ai) backs the `/media/fal` and `/media/pika` studios; `kling` is the direct Kling AI API at `/media/kling-ai`.
- **Upstream errors** — adapters convert a non-OK provider response or SDK error into a kernel `ProviderUpstreamError` (`libraries/providers/kernel/src/upstream-error.ts`; `mediaUpstreamError(this, res, operation)` for the fetch case). It deliberately carries no `statusCode`, so Nest never replays the provider's 401/402/429 as Postmill's own; `ProviderExceptionFilter` maps it to a **502** envelope (`provider`, `providerName`, `domain`, `operation`, `kind`, `upstreamStatus`, `retryable`, `message`, `settingsUrl`). It logs one warning and does not report provider errors to Sentry — operational signal, not application errors — except an unclassified 4xx (`unknown` with a 4xx `upstreamStatus`), reported as a warning per provider and status.
- **Delivery semantics** — images are synchronous; video/audio/avatar are asynchronous, tracked in `AIMediaJob` with webhook-preferred completion and a `pollJob` fallback.
- **`MediaProviderConfig`** — per-org config row with encrypted credentials and a storage binding (`storageProviderId`, `storageRootFolderId`).
- **API** — `/settings/media` routes are gated with `@RequirePermission('media-config', 'manage')`.
- **Auto-config** — OpenAI and MiniMax credentials are live-linked between AI provider config and `MediaProviderConfig`.

`AiMediaService` (`libraries/nestjs-libraries/src/ai/governance/media.service.ts`) is the internal wrapper that routes image/video/TTS/STT/upscale/bg-remove/inpaint/outpaint operations through the media provider system. Media operations are credit-gated (`ai_images`, `ai_videos`). C2PA provenance signing is available for visual operations, and a cost ledger records per-job USD estimates in `AIMediaJob.costUsd`.

---

## Governance Layer

All governance services live in `libraries/nestjs-libraries/src/ai/governance/`.

### GuardrailService

Input and output guardrails via `@reaatech/guardrail-chain` and `GuardrailSettingsConfig` from `AISystemSettings`. Each guardrail has a `sensitivity` level, optional custom patterns, and categories. Actions: `block`, `redact`, `warn`. The top-level `enabled` flag is the master switch: explicitly `false` disables every input and output guardrail (and makes `hasActiveOutputGuardrails()` false); unset or `true` keeps the per-guardrail flags authoritative, so existing settings behave unchanged. The chain's latency budget (`budget.maxLatencyMs`, default 500ms) also bounds each guardrail timeout; since `@reaatech/guardrail-chain` 0.1.1 it charges measured wall-clock guardrail latency rather than relying on the reported duration, and `budget.skipSlowGuardrailsUnderPressure: false` is honoured (previously the builder ignored it and always pre-selected guardrails under pressure). The regex-based checks run in well under the default budget, so all enabled guardrails stay scheduled. Output guardrails run for both `doGenerate` and governed `doStream` responses. When at least one output guardrail is enabled, streamed parts are buffered until the provider finishes so patterns spanning chunks are checked before any text is released (blocked content is never delivered, redactions are substituted first). With no output guardrail enabled they stream through unbuffered.

### BudgetService

Token/cost tracking with three cap levels:

- **Global** — instance-wide monthly/daily spend caps in `AISystemSettings.budgetSettings` (super-admin; alert-only)
- **Per-org** — the org-wide ceiling across all providers, stored on `Organization.aiBudgetMonthlyCap` / `aiBudgetDailyCap` / `aiBudgetAlertThresholdPct` (`GET/PUT /settings/ai/budget`; the legacy `budgetSettings.perOrgCaps` slice was migrated by `BackfillService.migrateOrgBudgetCaps`)
- **Per-provider** — per-tenant, per-active-provider caps stored on `AIOrgProviderConfig`

Monthly and daily windows are **UTC** — the day starts at 00:00 UTC and the month at 00:00 UTC on day 1 — matching the Usage tab (`getUsageSummary`, which uses `dayjs.utc()`). Do not build them from the server-local `Date` constructor; on a non-UTC host that resets enforcement early and ignores spend from earlier in the same UTC day.

Threshold-alert dedupe is persisted in Redis (`ai:budget:alert:*`) with `SET NX EX` and a TTL that ends with the UTC window, so restarts and multiple backend instances send at most one alert per (scope, window). Without Redis (single-instance dev) the service falls back to an in-process set.

Enforcement is controlled by `AI_PROVIDER_BUDGET_ENFORCE` (default `true`) and covers both the org ceiling and the provider caps. `checkBudget(scope, orgId, providerId?)` checks the org ceiling first (`org_budget_exceeded`, even when no provider is resolved), then the provider cap (`provider_budget_exceeded`); either → HTTP 429. Both gates read spend live from `AISpendLog` (never from the in-memory accumulator, which is alert-only and 60s stale). Caps are cached 60s per instance; `invalidateOrgCaps` / `invalidateProviderCaps` are called on save so the saving instance enforces immediately.

Admission is atomic across concurrent callers **and instances**: under a transaction-scoped PostgreSQL advisory lock keyed by organization (namespaced `:ai_budget`), `checkBudget` counts live spend plus unexpired in-flight leases (`AIBudgetReservation`) and inserts a conservative lease (30-minute `AI_BUDGET_RESERVATION_TTL_MS`) before the provider call. Callers pass a `reservationUsd` estimate when known: media paths use `OPERATION_COST_USD[operation]`, AI text wrappers use a token-based estimate from the prompt plus requested/max output tokens, and the AI image wrapper uses `OPERATION_COST_USD.image`; the `AI_BUDGET_RESERVATION_USD` default (1 USD) is only the fallback when no estimate is supplied. The lease is clamped to the smallest remaining headroom across the org and provider caps, so a small cap or a nearly exhausted cap still admits a call by leasing only what is left; a caller is rejected only when spend plus active leases reaches the cap. `recordSpend` writes the real ledger row and releases that lease in the same locked transaction; every model wrapper releases the lease in a `finally`, and streams release it on error or cancellation as well as on finish. Whole-run/pre-flight gates call `checkBudget(..., { checkOnly: true })` so they do not hold headroom. Writes to `AISpendLog` for every AI call; streamed usage is recorded once on the stream's `finish` part (or `consumeStream()`, whichever the consumer uses). Fires threshold alerts at `alertThresholdPct` (default 80%) and includes the provider in provider-scoped alerts.

### ProviderHealthService

In-memory health tracking for every provider. Records success/error counters, consecutive errors, and timestamps.

### CircuitBreakerService

Per-organization, per-provider state machine (keyed by `org + provider`; AI credentials are BYOK, so one org's failure must never pause the provider for others):

```
CLOSED ──(5 consecutive outage failures)──▶ OPEN
OPEN ──(30s cooldown)──▶ HALF_OPEN
HALF_OPEN ──(success)──▶ CLOSED
HALF_OPEN ──(failure)──▶ OPEN
```

Only provider-outage failures count: `unavailable` (5xx / network) and `timeout`. Account/auth, quota, rate-limit, bad-request, and local errors (e.g. invalid JSON from structured output) never open the breaker. While a breaker is OPEN, `AIModelProvider._withFallback` skips that org's primary provider and routes to the configured `fallbackProvider`.

### SemanticCacheService (OPT-IN)

Two-tier caching: exact hash + embedding similarity. Per-org scoped. Off by default.

### ModelRouterService (OPT-IN)

Budget-aware model routing, cheapest-first. Off by default.

### ToolFirewallService

Agent/MCP tool allow/deny lists. Enforces a 256 KB max input size for tool calls.

### RagService

RAG content chunking, embedding computation via `AIModelProvider.embeddingModel()`, HNSW ANN indexing, built-in or remote pgvector plus Qdrant/Pinecone stores, reciprocal-rank fusion, Redis index queue, and organization/brand-scoped search and backfill. Nullable `AIContentIndex.brandProfileId` keeps unassigned legacy content org-wide rather than assigning it arbitrarily. Raw SQL is confined to `AiRagRepository`.

### AI rate limiting

Per-org AI gating happens at the budget layer: `BudgetService.checkBudget(scope, orgId, providerId)` is called at each AI call site (`AIModelProvider` wrappers, media dispatch, RAG backfill, agent/copilot) and blocks every call once the org ceiling is reached, or only the exhausted provider when a per-provider cap is hit. No NestJS throttler guard is currently wired.

### IdempotencyFactory

Redis-backed deduplication middleware with a 24-hour replay TTL, a 15-minute in-flight claim lock (30-second concurrent-retry wait), payload-bound `409` conflicts, and successful-response-only caching.

### TelemetryService

OpenTelemetry via OTLP. Structured GenAI spans with attributes (`gen_ai.system`, `gen_ai.request.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`).

---

## No-Provider Behaviour

`resolveConfigForScope` returns `null` when no active AI provider exists for the org. AI is off across all surfaces; the frontend does not mount CopilotKit and routes the user to **Settings → AI**. A deployment's env key must never be silently used as a tenant's AI provider.

---

## Admin API

`/admin/ai-settings` — super-admin-gated endpoints for:

- Governance settings (guardrails, budget, observability, secret settings)
- RAG settings and index backfill
- Per-org provider management (`/org-providers/:orgId`)
- Audit log
- Provider health dashboard (`GET /admin/ai-settings/health` returns `{ providerHealth }`)

---

## Data Model

| Model | Purpose |
|---|---|
| `AIOrgProviderConfig` | Per-org provider credentials (encrypted), active flag, `defaultModel`, `reasoningModel`, and per-provider budget caps (`budgetMonthlyCap`, `budgetDailyCap`, `budgetAlertThresholdPct`) |
| `AISpendLog` | Cost ledger — input/output tokens, cost, provider, model, scope |
| `AIBrandProfile` | Brand voice instructions + language; many per org (`name`/`isDefault`/`slug`), selectable per-post via `Post.brandId` |
| `AIPromptTemplate` | Editable prompt templates (org-scoped or global) |
| `AISettingsAudit` | Append-only audit log of AI-settings changes |
| `AIMediaJob` | Media pipeline job/artifact tracking + provenance |
| `AIPromptLibraryItem` | User-created reusable prompts |
| `AIContentIndex` | RAG index — chunk metadata + BM25 text (embeddings in side table) |
| `AISystemSettings` | Live instance-wide governance store — fallback providers, guardrails, budget, observability, MCP/RAG/cache/routing/secret settings |
| `OrgDefaultModel` | Per-org default for AI category or media category (`domain`, `category`, `providerId`, `version`, `model`, `settings`) |

Two related models live outside the AI group: `MediaProviderConfig` (per-org media provider + storage binding) and `Post.brandId` (per-post brand selection). See [Data Model](./data-model.md).
