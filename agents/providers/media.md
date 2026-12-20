# Adding a media-generation provider + studio

Wire a new media provider (image / video / audio / avatar / TTS / STT / upscale / bg-remove / inpaint / outpaint) into the unified provider framework and, when wanted, ship a user-facing studio under `/media/<id>`. The generic `MediaStudioController` / `MediaStudioService` plus the descriptor-driven studio-kit cover the standard case end-to-end — most providers need no backend controller work.

See `agents/providers/overview.md` for kernel concepts (manifest, `ProviderModule`, resolution via `ProviderResolutionService`, version lifecycle).

## 1. Contract: `MediaCapability`

Defined in `libraries/providers/kernel/src/domains/media.ts`. `MediaProviderAdapter` is a legacy type alias for `MediaCapability` (both in `media.ts`) — same shape.

Required members:

| Member | Shape | Notes |
|---|---|---|
| `identifier` | `string` | Routing id, matches `metadata.id` and the studio descriptor's `provider` |
| `name` | `string` | Display name |
| `capabilities` | `MediaProviderCapabilities` | Boolean flags: `image`, `video`, `audio`, `avatar`, `tts`, `stt`, `upscale`, `bgRemove`, `inpaint`, `outpaint` (+ optional `videoBg`, `videoUpscale`, `videoToVideo`) |
| `credentialFields?` | `MediaCredentialField[]` | Multi-field creds (`{key,label,type:'string'\|'password'\|'textarea',required,placeholder?,help?}`); omit for single-API-key providers |
| `generateImage(prompt, options?)` | `Promise<MediaGenerationResult>` | **Synchronous** contract — near-real-time or fail. Async providers do bounded internal polling (see `QwenMediaAdapter.generateImage`) |
| `generateVideo / generateAudio / generateAvatar(prompt, options?)` | `Promise<MediaJobSubmission>` | Async: return `{ jobId }`; throw "does not support" for unsupported ops |
| `pollJob?(jobId, options?)` | `Promise<MediaPollResult>` | `{status:'pending'\|'completed'\|'failed', artifactUrl?, text?, segments?, slideshow?, extraArtifactUrls?, error?}`; `MediaPollOptions` carries the job `operation` so text-producing ops (e.g. Replicate STT) return inline transcript `text`/`segments` (stored as a `documents/` File) instead of an artifact URL |
| `listModels?(operation, options?)` | `Promise<MediaModelOption[]>` | Feeds the studio's dynamic model dropdown (`operation: 'image'\|'video'\|'audio'`) |
| `testConnection?(options?)` | `Promise<{ok,message}>` | Must be cheap/free — never bill a render for an auth check |

Optional extended ops: `textToSpeech`, `speechToText`, `speechToTextWords`, `upscaleImage`, `removeBackground`, `inpaintImage`, `outpaintImage`, `listVoices`, `upscaleVideo`, `removeVideoBackground`.

Key option/result types: `MediaGenerateOptions extends MediaCredentialOptions` (adds `model`, `size`, `n`, `durationSeconds`, `input: Record<string, MediaInputValue>` — the flat descriptor params), `MediaGenerationResult` (`{multi, image?, images?, metadata?}`), `MediaPollOptions` (`MediaCredentialOptions` + optional `operation`), `MediaPollResult.text`/`segments` (completed STT polls store the transcript as a document and the job's polling result returns the text inline), `MediaPollResult.extraArtifactUrls` (multi-clip jobs like Suno land each extra as a sibling job; siblings complete with `notify:false` and one aggregate `media` notice names the extras that landed, see `agents/notifications.md`).

**Extra-artifact batches.** `MediaJobLifecycleService.landExtraArtifacts` is the single fan-out entry point for both the async poll/webhook path (`extraArtifactUrls`) and the synchronous studio path (a multi-image `generateImage` result). It creates one sibling job per extra (capped at eight — `MAX_EXTRA_ARTIFACTS`), completes each with `notify: false`, and then sends **one** aggregate in-app `media` notice per batch — `AI <operation> batch ready`, linked to `/files` with metadata `{ extraCount, batchPrimaryJobId, mediaJobId, operation }` — counting only the siblings whose `completeJob` returned true. No extras stored means no batch notice, so a fully failed fan-out never claims a save. The primary job's own `AI <operation> ready` notice is unchanged. The extra-artifact plan is persisted on the primary job in the same write that completes it, and the media-jobs sweep resumes any fan-out whose process died mid-loop — so a crash cannot strand paid extras behind the primary's completed claim.

**Image-to-image (`sourceUrl`) contract.** A caller passes `MediaGenerateOptions.sourceUrl` (https or image data URI) to condition `generateImage` on a source image — the defaults layer routes such calls to the org's `media/image-to-image` default (`AiMediaService.generateImageResult`). An adapter that receives a `sourceUrl` MUST either route it into the model's native init-image field or **throw** — never silently drop it and return an unconditioned image (the caller treats the result as reference-matched; throwing lets it fall back to text-to-image honestly). Guards: only pass the field for models the package's `metadata.mediaModels['image-to-image']` declares. Precedents: Replicate maps the flux-kontext family → `input_image`, flux-dev → `image`; OpenRouter has no image input on its `/images` endpoint, so the gemini-image family goes through `/chat/completions` (`messages` with `image_url` content parts + `modalities: ['image','text']`) and every other model throws.

**Synchronous image persistence + cancellation.** `AiMediaService.generateImageResult` charges the cost ledger and writes the `AIMediaJob` through `_persistJob` before returning the URL; async jobs use `MediaJobLifecycleService` instead. Media adapters take no `AbortSignal` (`MediaGenerateOptions` has none), so a cancelled AI Designer session or its 90s per-asset timeout can finish *after* the caller stopped listening. When the caller's signal is already aborted at persistence time, `_persistJob` records a requester-targeted in-app `media` notice (link `/media/queue?job=<id>`, `metadata.reason: 'abandoned'`) so the paid artifact is not an undisclosed queue row. The notice metadata deliberately omits the artifact URL — notification rows are organization-shared and image adapters may return inline `data:…;base64,` artifacts, so the job link is the disclosure path. The Designer asset service gives each attempt a linked signal and aborts it via `onTimeout` — keep both halves when changing the synchronous image path; the AI-facade fallback (`model.generate`) can then stop its own HTTP call.

**Image/video-to-video (`sourceUrl`) contract.** The defaults layer (`AiDefaultsService.imageToVideo` / `videoToVideo`, the public API, the chat video tool, and AI Designer) passes the current request's source image/clip as the top-level `MediaGenerateOptions.sourceUrl`; the org's saved defaults ride separately as `input` and never contain media fields (the defaults validator strips them). The studio path is the reverse: the media picker writes the source into a native `input` field and sets no `sourceUrl`. An adapter that advertises `video` and receives a `sourceUrl` MUST route it into its model's native source field or **throw before submitting** — never silently run text-to-video or drop the source. Use `resolveSourceUrl(options, nativeFields)` from the kernel: it prefers `sourceUrl` and falls back to the native `input` field for the studio path. Native fields: fal `image_url` (normalized per model), Qwen/Wan `img_url`, Kling `first_frame`/`image`, Luma `start_image_url`, LTX `image_uri`, Together `frame_image`, ElevenLabs `start_frame`, Gateway `image`, SiliconFlow `image`, Higgsfield/Genviral/DeepInfra `image_url`, Reel.Farm `image_1`. Replicate resolves its own per-model source field via `_videoSourceInputField`.

**Public video orientation (`output: 'vertical' | 'horizontal'`).** The public API requires `output`; `AiMediaService` maps it once to `aspect`/`aspectRatio` (`9:16`/`16:9`) and every video adapter whose upstream API has an aspect/size parameter maps that onto its native field, with the request winning over a stored org default:

| Adapter | Native parameter |
|---|---|
| DeepInfra | `aspect_ratio` |
| ElevenLabs Flows (Veo) | `aspect_ratio` |
| fal (text-to-video models that declare it) | `aspect_ratio` |
| Gateway | AI-SDK `aspectRatio` |
| Genviral | `params.aspect_ratio` |
| Google AI / Vertex | `parameters.aspectRatio` |
| Hedra | `aspect_ratio` |
| Kling text-to-video | `settings.aspect_ratio` |
| LTX | `resolution` (keeps a stored `WxH` that already matches the requested orientation, otherwise swaps width/height; fixed `1920x1080` / `1080x1920` when none is stored or the stored frame is square) |
| Luma | `aspect_ratio` |
| Qwen text-to-video | `parameters.size` (keeps a stored `W*H` that already matches the requested orientation, otherwise swaps width/height; fixed `1280*720` / `720*1280` when none is stored or the stored frame is square) |
| Wan text-to-video | `parameters.size` (keeps a stored `W*H` that already matches the requested orientation, otherwise swaps width/height; fixed `1280*720` / `720*1280` when none is stored or the stored frame is square) |
| Replicate (operation's declared schema has an honoured `aspect_ratio`) | `input.aspect_ratio` |
| Runway image-to-video | `ratio` (`1280:720` / `720:1280`; `gen3a_turbo` `1280:768` / `768:1280`) |
| SiliconFlow | `image_size` (`1280x720` / `720x1280`) |
| Together AI | `width`/`height` (keeps stored dimensions that already match the requested orientation, otherwise swaps width/height; fixed `1280x720` / `720x1280` when none is stored or the stored frame is square) |

Some adapters cannot change the frame because it is fixed by the source/avatar or the API has no aspect control. Set `capabilities.videoOrientation = false` on those adapters; `AiMediaService` then sends no aspect settings and the public response reports `outputOrientationApplied: false` instead of silently implying the request changed the output. Current fixed providers: **D-ID**, **Tavus**, **Higgsfield**, **Stability AI image-to-video** (follow their source frame), **Reel.Farm** (slideshow geometry is a local conversion setting), and **MiniMax** (no aspect/size parameter). Never add a public 400 for these — existing callers already send `output`.

`outputOrientationApplied` is also `false` when the selected model or operation has no aspect parameter even though the provider supports orientation elsewhere. Implement the optional `videoOrientationApplies(options)` hook on the adapter with the same guard the body builder uses (model, input, `sourceUrl`); `AiMediaService` then sends no orientation settings for that request. Current cases: image-to-video on **Kling**, **fal**, **Wan** and **Qwen** (the source frame fixes the output), plus **Replicate**, **ElevenLabs** and **fal** models that do not declare `aspect_ratio`. Replicate additionally scopes the declaration to the operation that runs: `kwaivgi/kling-v2.5-turbo-pro` declares `aspect_ratio` only for text-to-video, and `bytedance/seedance-1-pro` documents that its image-to-video `aspect_ratio` is ignored once an image is used, so both report `false` and send no `aspect_ratio` for image-to-video.

**Source-driven video fallback contract.** When a video request carries a `sourceUrl` (image-to-video) or an explicit `video-to-video` category, `AiMediaService._resolveForOperation` never appends a generic video-capable provider. It keeps only fallbacks whose `metadata.mediaCategories` list the requested category — `image-to-video`/`video-to-video` for an image source, or `video-to-video` for an explicit category — and runs the model `DefaultsResolutionService.resolveCategoryModel` picks for that category. Text-to-video-only providers (Google AI Studio, Vertex Veo) ignore `sourceUrl`, so they are not eligible; if no eligible fallback exists the default's failure surfaces instead of silently generating an unconditioned video (and billing a second submit, KAN-1440). This mirrors image-to-image, which never degrades to text-to-image.

Poll semantics (enforced across adapters, see `libraries/providers/kernel/src/domains/media-guards.ts`):
- 429/5xx on a status poll is **transient** → **throw** (`isTransientStatus`); the lifecycle retries. A returned `{status:'failed'}` is terminal.
- **Upstream failures are typed, never `throw new Error(body)`** (`libraries/providers/kernel/src/upstream-error.ts`). A non-OK submit response: `if (!res.ok) throw await mediaUpstreamError(this, res, 'image')`. A terminal poll failure: `return { status: 'failed', error: mediaUpstreamFailure(this, res.status, body) }` (also for provider-reported failures inside a 200: `mediaUpstreamFailure(this, undefined, data.error)`); a sync poll loop rethrows with `mediaUpstreamFromPoll(this, poll.error)`. SDK-backed adapters wrap the SDK call: `throw mediaUpstreamFromUnknown(this, err, 'video')`. The helper classifies by status (`auth`/`quota`/`rate_limit`/`invalid_request`/`timeout`/`unavailable`), extracts the provider's message from the usual JSON shapes, redacts + bounds it, and names the provider (`this.name`) — so the studio, the render queue and the HTTP 502 envelope all say "Google AI Studio rejected the API key…", not "Internal server error". `mediaUpstreamFromPoll` preserves the canonical kind from attributed text. JSON without a recognized human message yields no detail, never the raw document. Why the rule exists: a plain `Error` became a Postmill 500 in the UI and a Sentry issue; an SDK `APICallError` (`{statusCode, message}`) was replayed by Nest as OUR status — a provider 401 logged the user out.
- **Terminal failures use one safe lifecycle path.** `MediaJobLifecycleService.failJob` logs only provider, job id, operation, kind, and the bounded/redacted canonical message — never credentials, prompts, request bodies, or arbitrary provider JSON. Quota failures also best-effort alert active organization owners through `NotificationService.notifyMediaProviderQuota`, with a `/settings/content/ai-media` link and Redis `SET NX EX` throttling per org + provider for 24 hours. This owner alert still runs when the ordinary job notification has `notify: false`; delivery preferences still apply, and alert/Redis failures never change the job outcome.
- **Dropped extra artifacts are reported, not just logged.** A generation's extra artifacts (`extraArtifactUrls`, or a multi-image sync result's `images`) fan out into sibling jobs capped at `MAX_EXTRA_ARTIFACTS`; siblings complete with `notify: false`. When one ends terminally `failed` (storage refusal, File write, row creation), or the batch exceeds the cap (each over-cap artifact is reported as dropped with a capped-batch reason even if every attempted sibling stored), `landExtraArtifacts` sends ONE aggregated in-app `media` notification naming how many of the whole billed batch landed, the first storage reason plus a capped-batch sentence when over-cap artifacts are also lost, and `/media/queue?job=<primary>`, with `attemptedArtifacts`/`savedArtifacts`/`droppedArtifacts` metadata — the batch was billed whether or not the extras stored, and `attemptedArtifacts` is the primary plus the full provider-returned set, not the capped slice. `savedArtifacts` is counted from successful completions only; a failed completion whose row cannot be re-read is reported as dropped with a generic reason. A sibling still `pending`/`processing` (retryable) is not reported, and a dropped sibling never fails the primary completion.
- **Frontend job errors go through `presentJobError`** (`apps/frontend/src/components/ai/provider-error.ts`) in render queues, compact/full studios, and Designer pollers. Valid lifecycle envelopes retain their sanitized message/kind/settings link; ordinary non-JSON strings remain supported; malformed or unrecognized JSON becomes the translated generic failure. `StudioShell` primes its initial job statuses and toasts only an observed pending/processing → failed transition, once per job, so historical failures and repeated polls stay quiet.
- Model ids interpolated into request paths must pass `validateModelId(model)` (allowlist regex, blocks `..`/query/fragment injection).
- Reading provider response bodies into memory: `readCappedArrayBuffer(res, maxBytes)`.

Missing-key on poll → return terminal `{status:'failed', error}` (a config error must not retry to the 24h timeout).

**ElevenLabs Veo reference inputs.** Both `veo-3.1-fast-generate-001` and `veo-3.1-generate-001` support `start_frame`, `end_frame`, and up to three `images: [{image, role}]` entries (`subject` or `style`). Postmill's generic studio boundary resolves org-owned Files, then the ElevenLabs adapter fetches them through `SafeFetchPort` and sends `{type:'inline_base64', content_base64, mime_type}` — never a raw public URL. Inline images allow JPEG/PNG/WebP/HEIC/HEIF and are capped at 25 MB after decoding. An end frame requires a start frame; subject/style references are mutually exclusive with either frame and require `duration_secs: 8`. The full-page/compact forms and adapter enforce these rules before the Flows create call. Successful video polls are coalesced/throttled to one request per job per 10 seconds, while transient throws are not cached and retry normally. `testConnection` uses the free authenticated `GET /v1/user` probe, not a billable image generation.

**Subject/style references are not source/start-frame conditioning.** Subject/style references guide identity or appearance; a source image or start/end frame conditions the source or temporal endpoints instead. Never present first-frame-only support as character-reference support or imply that references guarantee consistency.

**Designer compact-studio mapping contract.** `CompactStudio` receives Designer's ordered `characterReferences` (maximum three) and maps only genuine reference inputs: MiniMax `subject-reference` uses the first image as `subject_image`; ElevenLabs Veo 3.1 Fast/Quality maps them in order to `reference_image_1..3` with subject roles, removes start/end frames, and retains the 8-second requirement. `CompactReplicate` maps `google/veo-3.1` to ordered `reference_images`; its adapter requires 16:9 and 8 seconds. Unsupported providers/models and the non-compact **Default** fallback visibly report that saved references are unused rather than substituting a first frame.

**AI Designer Brand Kits, reference roles, and revision preservation.** The selected `AIBrandProfile` is the single brand source of truth, normalized and org-validated through `BrandsService`. Preferred formats apply only when the user has not changed formats. Exact brand palettes and explicit prompt hexes are deterministic plan constraints without positional surface/text/accent reassignment. Optional indexed `colorRoles` additionally guide Art Director planning: primary for main emphasis, accent for secondary highlights, background for surfaces, and text for typography; multiple entries may share a role as ordered candidates, unroled colors remain available, and pinned styles keep their palettes. Logo labels are persisted for Brand Studio but do not change the original-logo fallback. The first original brand logo fills declared logo slots with `fitMode: 'contain'` and is never regenerated. Brand reference images merge with user references, while user references take precedence. Brand voice and bounded brand-scoped Knowledge enrich the brief as untrusted context at prompt planning, chat plan presentation, plan revision, and design revision, using the actual brief intent whether or not documents are attached; disabled/unavailable Knowledge never blocks visual Brand Mode. Knowledge is not cached as an attached document or searched on each intake turn. Generated documents persist `brandProfileId` (explicit null for None), including revisions, save/reopen, and export. Optional session config `logoFileId` designates one reference as the original logo and inserts a missing slot when necessary. A pinned style keeps its palette and surfaces the override warning. Ordinary revisions preserve all media references; only explicit imagery/media requests may replace them, while a requested image-background-to-color/gradient change is allowed. The guard is checked again after quality and contrast repairs.

**AI Designer document attachments and sanitized recovery.** The start and resting chat composers (intake, awaiting plan, delivered) accept up to 10 image/PDF/TXT/Markdown/CSV/TSV/JSON files (20 MB each). Images ride the existing `referenceFileIds` pipeline; document IDs use optional-additive `attachmentFileIds`. The message DTO/socket/gateway carries both lists during intake, while awaiting-plan and delivered composers use `revise`; delivered free text forwards them into that same revision path. The conductor's read-only preparation org-validates live submitted IDs, enforces count/type bounds, and extracts documents before start creates/announces a session or writes config. Message/revise acquire the turn before committing the merged config; busy and invalid requests emit typed nonce'd errors without persisting rejected attachments. `AiDesignerAttachmentsService` verifies actual content, extracts at most 12,000 characters per file and 40,000 per session (first 10 PDF pages, PDFs ≤5 MB, text files ≤2 MB), and stores the excerpts plus every processed file id in the server-owned brief, including ids truncated out of the excerpt budget. Server-owned brief fields, including `documentContextFileIds`, are never client-settable. Intake reuses a 12,000-character view of cached attachment contexts without re-parsing or Knowledge searches; planning adds fresh intent-scoped Brand Knowledge, and legacy intake sessions extract missing cached documents at plan presentation. Upload validation accepts UTF-8 text documents even when the signature sniffer has no match; binary input is still rejected. Invalid, cross-org, or soft-deleted input fails before paid planning and releases the nonce with its fixed safe reason. Start allows 60 seconds for attachment validation (10 seconds otherwise). Chips clear only after the accepted echo and are restored on rejection, disconnect, busy, or send timeout; a busy rejection leaves the active run's progress and Cancel visible. Recovery maps typed provider quota/billing, auth, rate-limit, circuit-breaker, timeout, and outage errors to fixed actionable messages. Logs retain the category and error name, add provider id/upstream status for typed provider failures, and sanitize other messages through kernel `redactError`; typed upstream detail, document contents, and stacks never enter chat, recovery logs, or Sentry.

**AI Designer planning and subject fidelity.** Generic `fallback: true` plans are rejected before paid composition rather than executed with generic stock imagery. Reference-conditioned background/hero needs set `allowStockFallback: false`; subject-fidelity regeneration does the same, so an unrelated stock scene cannot replace a requested product, screenshot or mockup. A declared reference that cannot be resolved fails instead of silently triggering unconditioned generation. Orgs without an image-to-image default may still use steered text-to-image; other strict-subject failures never substitute stock or a gradient. The vision critic checks `subject_fidelity` against the original brief, including required objects and supplied screen content. Exhausted repairs hold variants back only while another variant remains; the last remaining variant delivers with an explicit quality warning instead of returning no design.

## 2. Base adapters (`kernel/src/domains/media-helpers.ts`)

| Base | Use when | Provides |
|---|---|---|
| `BearerTokenMediaAdapter` | Plain `Authorization: Bearer <key>` single-key API (DeepInfra, LTX, Leonardo, Recraft, Fireworks, …) | `_key()`, `_headers()`, `_clean()`; the four `generate*` stay abstract |
| `OpenAiCompatibleMediaAdapter` | Hub with an OpenAI-compatible surface (`POST {base}/images/generations`, `/audio/speech`, `/models`) | Full `generateImage`/`generateAudio`/`listModels`/`testConnection`; subclass sets `baseUrl`, defaults; override `generateVideo`+`pollJob` for bespoke async video |
| `AiSdkMediaAdapter` | Hub whose auth is non-trivial (AWS SigV4 Bedrock, Azure deployment URLs, Vercel gateway) | Delegates image generation to the matching **AI** adapter (same `identifier`) via `setAiRegistry`; image only |

Also exported: `pollMediaJob<T>({fetch, url, headers, attempts, intervalMs, parse})` — the shared submit-and-poll loop. Constructor always receives `SafeFetchPort` (all outbound HTTP goes through `safeFetch`; see `agents/security.md`).

Reference implementation: `libraries/providers/qwen/src/v1/media.adapter.ts` (`QwenMediaAdapter`) — async task API, bounded internal polling for image, submit+poll for video.

## 3. Package shape & registration

Workspace package `libraries/providers/<id>` (name `@postmill-ai/provider-<id>`, dep `@postmill-ai/provider-kernel: workspace:*`, script `"test": "vitest run"`):

```
src/v1/metadata.ts        # ProviderMetadata (id, kind, domains, mediaCategories, mediaModels — generated, §5)
src/v1/media.adapter.ts   # adapter class + exported ProviderModule
src/v1/index.ts           # re-export the media module (and ai module if dual-domain)
src/index.ts              # default-export ProviderModule[] array
```

Module export shape (from `qwenMediaModule`):

```ts
export const myMediaModule: ProviderModule<any, any> = {
  metadata: providerMetadata,
  manifest: {
    domain: 'media', providerId: _meta.identifier, version: 'v1',
    displayName: _meta.name, status: 'active',
    credentialFields: (_meta as any).credentialFields || [],
    capabilities: (_meta as any).capabilities,
  },
  create: (rt) => new MyMediaAdapter(rt.fetch),
};
```

Registration (all three, alphabetical order):
- `apps/backend/src/providers.generated.ts` — import + spread (hand-maintained despite the name).
- `tsconfig.base.json` — `paths` entry for `@postmill-ai/provider-<id>`.
- `apps/backend/package.json` — `workspace:*` dependency.

Boot path: `ProvidersBootstrap` (`apps/backend/src/providers.bootstrap.ts`) registers the modules into the `ProviderKernel`.

## 4. Credential modes

| Mode | Mechanism |
|---|---|
| Own key (default) | Per-org row in `MediaProviderConfig`; user enters one API key at Settings → Media. Omit `credentialFields` — the settings surface falls back to a single `API Key` password field (`DEFAULT_CREDENTIAL_FIELDS` in `apps/frontend/src/components/settings/shared/kit/descriptors/media.descriptor.ts`) |
| Multi-field | Set `credentialFields` on the adapter (`MediaCredentialField[]`, e.g. Vertex project + location + service-account JSON); the modal renders them dynamically. Adapters read values from `options.credentials[key]` |
| Universal AI-key fallback | Provider shares one key with its LLM provider (Qwen on DashScope, hub providers). Add the identifier to the hardcoded `UNIVERSAL_AI_CREDENTIAL` set in `libraries/nestjs-libraries/src/database/prisma/media-providers/org-media-provider-settings.service.ts` — with no media row the org's AI key counts as configured/enabled. An explicit row's `enabled:false` always wins |

Key resolution inside adapters: `resolveApiKey(options)` (`media.ts`) tolerates `apiKey` / `credentials.apiKey` / `credentials.key` / `credentials.token`.

Note: the kernel `ProviderManifest` type has an optional `universalCredentialFrom?: string` field (`kernel/src/manifest.ts`), set only by OpenAI, on both its AI manifest (`libraries/providers/openai/src/v1/manifest.ts`) and its media manifest (`media.manifest.ts`). `openaiMediaModule` registers the shared media manifest in `media.adapter.ts`, so its docs link and credential fields reach the provider catalog; the catalog does not project `universalCredentialFrom`. Nothing in nestjs-libraries consumes `universalCredentialFrom` — the runtime fallback is the `UNIVERSAL_AI_CREDENTIAL` set above (OpenAI additionally write-mirrors credentials via `ProviderCredentialLinkService`). For a new shared-key provider, the set is the mechanism that works today.

## 5. Studio frontend (required to expose a studio)

All under `apps/frontend/src/components/media-tools/<id>/`:

| File | Content |
|---|---|
| `descriptor.ts` | `export const <id>Descriptor: StudioDescriptor` — `provider` (must equal adapter `identifier`), `title`, `tabs[]`, optional `landing` (`website`, `tagline`, `description`, `badges`, `highlights`, optional `icon` override). Types: `studio-kit/types.ts` |
| `<id>-studio.tsx` | `'use client'`; `return <StudioShell descriptor={...} />` (`studio-kit/studio-shell.tsx`) |
| `apps/frontend/src/app/(app)/(site)/media/<id>/page.tsx` | `dynamic(..., { ssr: false })` wrapper rendering the studio component |
| nav entry | `apps/frontend/src/app/(app)/(site)/media/layout.tsx` — `{ href: '/media/<id>', label, section: 'Providers', icon: <svg …/> }` |

Tab shape (`StudioTab`): `{ key, label, operation: 'image'|'video'|'audio', model?, fields: StudioField[], custom? }`. Field types: `prompt`, `media` (opens the one standardized picker via `useMediaPicker()` → `FileFieldValue`; see `agents/ui-standards.md`), `select` (a `select` named `model` + `source: 'models'` gives dynamic discovery via `listModels`), `number`, `toggle`, `text`. A select may declare data-only `optionRules` (`{ when: { field: value }, options }[]`) for model/setting-dependent choices; `StudioForm` corrects a value that becomes invalid so the visible and submitted options stay aligned. Any field may declare `visibleWhen: { field: value }` to render and submit only when the current values match; the generator applies model conditions to each generated model's fields. Field `name`s are the provider's **native** API params — the adapter routes them (Qwen splits `input` vs `parameters`). Category keys follow the taxonomy in `tools/codegen/generate-studio-descriptor-registry.mjs` (`text-to-image`, `text-to-video`, `image-to-video`, `text-to-speech`, `text-to-music`, …); `subject-reference` is categorized as image-to-video so its fixed model passes backend catalog validation.

Backend for the generic path: **none**. `MediaStudioController` (`apps/backend/src/api/routes/media-studio.controller.ts`, `/media/studio/:provider/{status,jobs,models,generate}`) + `MediaStudioService` (`libraries/nestjs-libraries/src/media/studio/media-studio.service.ts`) are provider-agnostic; async completion comes from webhooks first with the Inngest `media-jobs-poll` cron as backstop. Settings UI (`/settings/media/providers` + `/settings/media/config`, `MediaProviderController`) is catalog-driven from kernel manifests — no new settings code. Completion-side transforms include a ~400 ms `afade=t=out` for `operation: 'audio'` artifacts before storage (`media/audio-outro-fade.ts`, called from `MediaJobLifecycleService.storeArtifact`) — generated music stops dead at the last sample and the hard cut crackles; a failed fade stores the original bytes (never loses the artifact). Artifact landing (`MediaJobLifecycleService._writeToTenantStorage`) gates the hosted storage quota **before** the paid write and removes the just-written object if the save is still refused afterwards, so a near-cap org never keeps an unreferenced object in its bucket. If the terminal `completed` write does not land after an artifact or slideshow MP4 was stored, `MediaJobLifecycleService` deletes that attempt's File row and storage object through `FileService.deleteFile` before failing or deferring the job, so a retry cannot leave an orphan or a duplicate copy. Because that write can commit and still throw, the catch re-reads the job first: if the row already points at the stored artifact the completion landed and the artifact is kept. If the confirmation read itself fails, the service retries it and then conditionally finalizes the row from the stored artifact so the completed paid artifact still receives its persistent in-app ready notice (and thumbnail setup) instead of being left silently completed or reported lost; if that conditional finalize also fails, it retries a post-failure row read and either delivers the ready notice for the committed row or parks the row in `landing` / preserves the stored File's durable `readyNoticePending` marker for the sweep, including pending/processing direct jobs whose parking write failed. Direct callers suppress their failure path via `UnknownCompletionError` only when the row is durably recoverable; `failJob` also re-reads the row fresh and conditionally transitions from its current status so it never overwrites a `completed` row or a row that completed between the read and the write. For multi-artifact batches the extra-artifact plan is persisted on the landing row before the terminal completion attempt and is also stamped into the primary stored File's metadata before the terminal completion update; stale-landing and ready-notice recovery persist that recovered plan in the same compare-and-set that finalizes the primary (a failed write leaves the row in `landing` for retry), and batch resume selects only `completed` primaries so one aggregate notice is sent after the primary finalizes. The sweep also reconciles stored Files with an outstanding ready-notice marker through a partial-index query on `File` (`File_readyNoticePending_createdAt_idx`) so a completed row whose notice failed during a database outage is recovered after recovery; orphaned markers (missing job id, missing job row, or a job owned by another org) are cleared with the File's organization so they cannot starve real markers. The marker records its storage timestamp, and a non-completed marker row is only auto-finalized once the marker/row is past `LANDING_STALE_MS` so the sweep never races a live completion; completed rows reconcile immediately. Notice delivery (and video thumbnail enqueue) is serialized across app instances by atomically claiming the marker (`claimed:<ts>:<token>`) before side effects and finalizing/releasing it afterwards. `notify:false` artifacts (internal previews and extra-artifact siblings) omit the marker entirely so a restart sweep cannot emit an individual notice outside the aggregate batch path. The terminal completion write also atomically records a durable `postCompletionState` plan on `AIMediaJob` (artifact media id/path/type, whether a ready notice is owed, and whether video thumbnail setup is done); the polling sweep replays any outstanding plan after failed reads or a worker restart, electing one notifier with a compare-and-swap, persisting partial progress so a transient thumbnail failure does not resend the ready notice, and clearing the state only after every owed side effect is delivered or intentionally skipped (at-least-once). The sweep only processes `completed` rows, and failure transitions/discard paths clear `postCompletionState` so a failed job whose artifact was discarded never receives a success notice or thumbnail. Extra-artifact plans are also retained in process for unresolved recovery when the row read fails, so stale-landing recovery preserves the plan and lands the paid siblings instead of completing only the primary; the stale ready-notice sweep finalizes non-completed rows through the same durable post-completion patch so video thumbnail retries and paid extra batches are never dropped. A failure reading the new File row *after* the completed write is logged and must not flip the job back to `failed` or discard the artifact. Buffer-backed render completion (`completeJobWithBuffer`) runs the same re-read and recovery before discarding its File rows: if the row already points at this attempt's artifact (including when the first confirmation read fails and the fallback read sees the completed row), the artifact is kept and the ready notice is delivered instead of returning `lost` silently.

Reel.Farm slideshow polls return typed `slideshow: { slides: string[] }` instead of a JPEG `artifactUrl`. Before generic artifact storage, `MediaJobLifecycleService` claims the original job and runs `media/reelfarm-slideshow-completion.ts`: ordered slides download through `safeFetch` with count, byte, and time caps, then `media/slide/image-sequence-encoder.ts` normalizes the canvas and encodes one H.264/yuv420p MP4 with faststart and silent AAC. The original job lands that single MP4; slides never become sibling jobs. The studio's `aspect_ratio`, `keep_original_aspect_ratio`, and `duration` inputs are local conversion settings, not unsupported fields on Reel.Farm's prompt-generation request. Direct `video_url` results keep the normal artifact path.

Generated video ingestion uses `media/video-artifact.ts`: best-effort ffprobe writes canonical `metadata.dimensions` + `durationMs`, and MP4/M4V/MOV are stream-copied with `+faststart` (never transcoded; original bytes win on any failure). Studio/Replicate job responses expose only sanitized `dimensions`/`durationMs`/`mime`, which the Designer uses before browser probing. The frontend `/uploads` route supports single byte ranges for reliable timeline seeking; preserve its 206/416 behavior when changing media serving.

**Artifact landing is quota-admitted before the write.** `MediaJobLifecycleService._writeToTenantStorage` is the single landing path for generated and derived artifacts. It runs the hosted-storage meter (`StorageService.assertWithinQuota`) against the actual byte length *before* `adapter.writeBuffer`, then best-effort removes the stored object if owned-folder resolution or `FileService.saveGeneratedMedia` still fails (the quota can be consumed between the gate and the insert). A refusal therefore never leaves paid artifact bytes in the tenant bucket without a `File` row — the object would be invisible to `File`-based usage accounting. `FileService.saveGeneratedMedia` keeps its insert-time check as the authoritative gate for all its other callers; any caller that writes bytes first must gate and clean up the same way (the upload controllers' `removeFile` on save failure is the template).

**Synchronous media saves are quota-admitted with the real byte count.** `AiMediaService.saveUrlToFile` (composer prompt images, Magic Grab backgrounds, design imports) and `textToSpeechAndSave` read the artifact bytes first, run `StorageService.assertWithinQuota(orgId, bytes.length)` before `adapter.writeBuffer`, and pass `bytes.length` as the `fileSize` to `FileService.saveFile`. The explicit size matters on cloud adapters: they return an `https://` URL that `FileRepository.saveFile` cannot `stat()`, so a size-less row is never counted toward hosted usage. `FileService.saveFile` keeps its insert-time `assertWithinQuota` as the authoritative gate for every other caller.

**Magic Grab persistence.** `POST /media/magic-grab` accepts the original image, provider cutout,
and source-space subject mask. `AiMediaService.magicGrab` uses only the existing masked-inpaint
operation—never unmasked image-to-image generation—and composites the result only inside a mildly
dilated white-subject-on-black mask so unrelated pixels remain unchanged and the provider covers the
subject's outer edge. Replicate reconstruction pins the dedicated `bria/eraser` object-removal model
with `mask_type=automatic`, rather than asking a generative scene model to infer an empty background;
other providers retain their resolved model and generic inpainting defaults are unchanged. The Bria
path sends only its declared image/mask inputs and strips prompts and unrelated saved tunables. The
reconstruction mask and reconstructed background are `internal: 'design-asset'` Files, hidden from
ordinary library queries. It deletes both temporary mask Files server-side in `finally` (so
create-only members do not need `media:delete`). The provider cutout URL remains a preview/mask input,
not another library File. `POST /media/magic-grab/cleanup` accepts a `fileId` and uses the same
`media:create` gate to delete only org-owned internal design assets named `magic-grab-background-*`.
The shared review modal invokes it on every unapplied close; successful Apply retains the referenced
background, and rejected static/video inserts return false and clean up rather than reporting success.
Both review and final subject render original source pixels through the provider alpha, never an RGB
silhouette. Directional expansion sends and restores the same cropped/cover frame and uses canonical
mode geometry rather than independent provider-width/height scales. Whole-page expansion uses
`POST /media/outpaint/page`, which pins Replicate `flux-fill-pro` for the browser-composed mask
rather than falling back to the generic inpainting model. Both expansion paths share a
background-only prompt that forbids unrequested text, logos, and new foreground content; optional
user guidance is appended without replacing that instruction. Whole-page expansion preserves all
original layers and the page background, exposing generated pixels only outside the original
page rect. Referenced final expansion Files carry `internal: 'design-asset'` (including the large
`/files/upload-server` path), so they stay out of the library. `POST /media/outpaint/cleanup` uses
the `media:create` gate and deletes only org-owned Files with that stamp after cancel/stale review;
successful Apply and Undo/redo never clean up the referenced asset.

**Designer genAI modal picker endpoints** (`media.controller.ts`, read-level, no admin gate): `GET /media/generation-providers?operation=image|video|audio|avatar|tts` (400 otherwise) → `{ providers: [{ identifier, name }], default: { providerId, model } | null }` — `providers` is exactly the candidate list generation would consider (`AiMediaService.listGenerationProviders` reuses `_resolveForOperation`); generation for a non-default pick goes through the studio endpoints above. `POST /media/text-to-speech` also accepts an optional `provider` pin: unknown / not-enabled / unconfigured / non-`tts` provider → 400, and a pinned call makes exactly one attempt (no fallback to other candidates).

### CI gate (do not skip)

`tools/codegen/generate-studio-descriptor-registry.mjs` reads every `media-tools/*/descriptor.ts` and merges generated `mediaModels`, `website`, `description.en`, and reconciled `mediaCategories`/`kind` into the provider package's `src/v1/metadata.ts`. It also writes `libraries/nestjs-libraries/src/ai/defaults/studio-descriptor-fields.generated.ts`, the field schema used to validate saved media defaults. `.github/workflows/test.yml` runs it with `--check` ("Studio descriptor metadata drift gate") and **fails the build on either artifact drifting**. After adding/changing a descriptor, run write mode and commit both results:

```bash
node tools/codegen/generate-studio-descriptor-registry.mjs          # write mode
node tools/codegen/generate-studio-descriptor-registry.mjs --check  # verify no drift
```

Descriptor caveats: descriptors may share pure-data runtime imports from a `tabs.ts` module; other runtime imports (custom panels) are skipped by the generator. When branded descriptors share a provider with a canonical descriptor whose directory matches the provider id, only the canonical descriptor contributes to the generated default-settings field registry, and duplicate models across descriptors are emitted once. Orchestration categories (`image-focal-point`, `image-slide`, `video-caption`) declared in `metadata.ts` are preserved, and so is a hand-authored `mediaModels` catalog under an orchestration category (descriptors never generate one — e.g. OpenAI's Whisper ids under `video-caption`); live-`listModels` hubs and action-only providers are special-cased in the script's constant sets.

`MediaModelDef.notes` (optional, hand-authored) carries curated capability caveats for a model (e.g. Replicate's `minimax/video-01` → "No audio track"). `ReplicateCatalogService` attaches them to picker summaries at response time (never into the 24h model caches), and the Replicate model picker renders them under the select.

## 6. Bespoke-studio exceptions

Escape hatch only when the generic form can't express the UX:

| Studio | Why bespoke |
|---|---|
| Deepgram | STT returns text, not a media artifact — descriptor tab uses `custom: DeepgramPanel` calling the dedicated `apps/backend/src/api/routes/deepgram.controller.ts` + `libraries/nestjs-libraries/src/media/deepgram/deepgram.service.ts` |
| HeyGen | Structured avatar tools (avatar/voice pickers, storyboard, translate) — no descriptor; `media-tools/heygen/*` + backend `libraries/nestjs-libraries/src/media/heygen/` |
| Replicate | Schema-driven dynamic model catalog + editors (inpaint mask, merge) — `media-tools/replicate/*` + backend `libraries/nestjs-libraries/src/media/replicate-studio/`; no descriptor (snapshot-backed `mediaModels` committed in `metadata.ts`) |
| Designer | Not a provider at all — the Konva canvas studio (`media-tools/designer/`) |

Rule: prefer the descriptor path; go bespoke only for non-artifact outputs, structured multi-step UX, or schema-dynamic catalogs.

**HeyGen visual-generation avatar-only invariant.** Generic visual routing exposes HeyGen only through `video-avatar`: its metadata omits `text-to-video` and `image-to-video`, and its capabilities are `video: false` with `avatar: true`. `generateVideo` rejects before any network I/O; `generateAvatar` owns the avatar submission path. `hasCompactStudio('heygen', operation)` is true only for `avatar`, although the avatar dialog intentionally renders `CompactHeyGen` through `CompactStudio` with `operation="video"`. Do not gate that direct component path. HeyGen also supports `text-to-speech` through the shared adapter (`tts: true`, `textToSpeech`, `listVoices`) so the Designer can create faceless product videos with separate visual and narration tracks. The provider package's `v3.ts` owns the shared paginated avatar-look/voice contracts and output mapping used by both the adapter and bespoke Studio. `tts.ts` owns the shared speech/artifact contract used by generic TTS and the dedicated Voiceover tab: `POST /v3/models/audio/tts` returns a completed MP3 URL synchronously. Video creation uses `POST /v3/videos` (avatar, image, or studio), video/translation status uses the corresponding v3 detail endpoint, and talking photos upload through `POST /v3/assets`. The free connection probe is `GET /v3/users/me`. Legacy asynchronous `tts:` rows fail with a resubmission message rather than calling retired v1 audio status. Dedicated HeyGen `/video` and `/talking-photo` service/controller flows remain avatar-only.

**Tavus avatar-only invariant.** Tavus generates replica videos from a trained replica and a script; it does not animate an arbitrary source image. Its metadata omits `image-to-video` (keeping `text-to-video` and `video-avatar`), and `generateVideo` rejects a `sourceUrl` before the paid submit. `generateAvatar` keeps the replica path and ignores a supplied image. D-ID and Hedra remain the image-conditioned avatar providers (they read `sourceUrl`).

## 7. Database

`libraries/nestjs-libraries/src/database/prisma/schema.prisma`:
- `MediaProviderConfig` — per-org config: `identifier`, `version` (default `"v1"`), `enabled`, `isActive` (one Primary per org), encrypted `credentials`, `storageProviderId`/`storageRootFolderId` (artifact landing target), `@@unique([organizationId, identifier, version])`. `storageProviderId = null` means LOCAL; the `__virtual_local__` id is a selection sentinel only — `setStorage` translates it to `null` and job completion lands through the platform base adapter. Never persist the sentinel into the foreign-key column.
- `AIMediaJob` — generation job ledger: `provider`, `operation`, `status`, `artifactUrl`, `model`, `version` pin, `costUsd`, `inputJson`, `error` (redacted — §1).

No schema change is needed to add a provider. Access goes through `OrgMediaProviderSettingsRepository` / `OrgMediaProviderSettingsService`; never call Prisma from a controller (see `agents/backend.md`, `agents/database.md`).

## 8. Optional: provider icon

Add an entry to the `ICONS` map in `apps/frontend/src/components/shared/provider-icon.tsx` (`{ viewBox, color, node }` or `{ src }`) keyed by the provider identifier — used by settings surfaces and studio landings.

## 9. Free stock providers — outside versioning

Unsplash, Pexels, Pixabay, GIPHY, Jamendo, Iconify are intentionally **not** versioned provider packages: no stored config row, served by `libraries/nestjs-libraries/src/media/stock/stock-media.service.ts` and the `stock-*.tsx` browsers in `media-tools/`. Do not build them as kernel providers. For premium content packs see `agents/providers/contentpack.md`.

## 10. Universal steps

Package scaffolding, manifest validation rules (`validateManifest` — no `/`/`@`/whitespace in ids, prerelease ⇒ `preview` status), version lifecycle, and kernel registration semantics are shared across all domains — follow `agents/providers/overview.md`.

## 11. Tests

Per-package Vitest. Recorded-fixture integration spec pattern: `libraries/providers/qwen/src/v1/media.int-spec.ts` uses `makeCtx`/`res` from `@postmill-ai/provider-kernel/testing/media-int-helpers` — assert endpoint URL, headers, request body shape, poll parsing (pending/completed/failed), transient-throw vs terminal-failed, and unsupported-op rejection. Run:

```bash
vitest run --root libraries/providers/<id>
```

## Checklist

1. [ ] Create `libraries/providers/<id>/` package (`package.json`, `src/index.ts`, `src/v1/index.ts`, `src/v1/metadata.ts`, `src/v1/media.adapter.ts`) exporting a `ProviderModule` with `domain: 'media'`, `version: 'v1'`, `status: 'active'`.
2. [ ] Implement the adapter against `MediaCapability` — pick `BearerTokenMediaAdapter`, `OpenAiCompatibleMediaAdapter`, or `AiSdkMediaAdapter`; keep `generateImage` synchronous (bounded internal poll if the API is task-based); implement `pollJob` with transient-throw/terminal-return semantics; run errors through `redactError` and model ids through `validateModelId`; make `testConnection` free.
3. [ ] Register the package in `apps/backend/src/providers.generated.ts` (alphabetical), `tsconfig.base.json` paths, and `apps/backend/package.json`.
4. [ ] Choose the credential mode: nothing for single-key, `credentialFields` for multi-field, or add the identifier to `UNIVERSAL_AI_CREDENTIAL` in `org-media-provider-settings.service.ts` for a shared AI key.
5. [ ] Add the studio: `apps/frontend/src/components/media-tools/<id>/descriptor.ts` + `<id>-studio.tsx`, the page at `apps/frontend/src/app/(app)/(site)/media/<id>/page.tsx`, and a `Providers`-section nav entry in `apps/frontend/src/app/(app)/(site)/media/layout.tsx`.
6. [ ] Run `node tools/codegen/generate-studio-descriptor-registry.mjs` (write mode), commit the regenerated `src/v1/metadata.ts`, and confirm `--check` passes.
7. [ ] (Optional) Add an `ICONS` entry in `apps/frontend/src/components/shared/provider-icon.tsx`.
8. [ ] Write a `media.int-spec.ts` recorded-fixture spec and run `vitest run --root libraries/providers/<id>`.
9. [ ] Verify in the app: provider appears under Settings → Media, `testConnection` passes, a generation lands an `AIMediaJob` and completes (webhook or `media-jobs-poll` backstop).
