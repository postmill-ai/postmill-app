# Agent Architecture

Postmill's chat agent is a Mastra/CopilotKit agent that lives at `/agents`. It understands natural-language requests, delegates to domain specialists, calls tools, and asks for human confirmation before outward actions.

> For the end-user view of what the agent can do, see [Agent User Guide](../user-guide/agent.md).
> For the MCP/A2A surfaces that expose the same tools to external clients, see [MCP Server](./mcp.md).

> Verified against v2.0.0

---

## High-level flow

```
┌─────────────────────────────────────────────────────────────────────┐
│                         User (browser)                              │
└──────────────────┬──────────────────────────────────────────────────┘
                   │  natural-language message
                   ▼
┌─────────────────────────────────────────────────────────────────────┐
│  CopilotKit provider  ──►  /copilot/agent  ──►  CopilotRuntime      │
│                         (cookies + CSRF header)                     │
└──────────────────┬──────────────────────────────────────────────────┘
                   │  GraphQL / streaming
                   ▼
┌─────────────────────────────────────────────────────────────────────┐
│  Mastra agent ("postmill")                                          │
│  ┌─────────────┐                                                    │
│  │ Supervisor  │  owns integrationList (channel lister)             │
│  │   (when     │  routes intent to specialists                      │
│  │  AGENT_     │                                                    │
│  │ SUPERVISOR_ │                                                    │
│  │ ENABLED)    │                                                    │
│  └────┬──────┘                                                    │
│         │  delegates                                                │
│         ▼                                                           │
│  ┌─────────┬─────────┬──────────┬─────────┐                         │
│  │ content │  media  │ analytics │   ops   │  specialist agents     │
│  └────┬────┴────┬────┴─────┬────┴────┬────┘                         │
│       │         │          │         │                              │
│       ▼         ▼          ▼         ▼                              │
│  generatePost  media       analytics  posts/                          │
│  Content, run  studios,    tools,    campaigns,                      │
│  Generator,    search      watchlist comments                        │
│  runContentPipeline, brand memory                                    │
└─────────────────────────────────────────────────────────────────────┘
```

* When `AGENT_SUPERVISOR_ENABLED` is not `false`, a supervisor agent routes to domain specialists (`content`, `media`, `analytics`, `ops`).
* When the supervisor is disabled, a single flat agent owns all tools directly.
* The same tool set is exposed through the MCP/A2A server; agent tools are not duplicated for MCP callers.

---

## Specialist responsibilities

| Specialist | Domain | Tool ids |
|---|---|---|
| `content` | Drafts, rewriting, brand voice, RAG/brand-memory searches, content pipeline | `generatePostContent`, `runGenerator`, `runContentPipeline`, `ragSearch`, `brandMemorySearch`, `brandProfile`, `brandMemoryReindex` |
| `media` | Image/video/audio generation, media studios, stock/library search, Designer | `generateImageTool`, `generateVideoTool`, `mediaStudioGenerate`, `mediaJobStatus`, `listMediaProviders`, `listMediaModels`, `filesSearch`, `stockSearch`, `uploadFromUrlTool`, `designerDesign` |
| `analytics` | Analytics overviews, best-time heatmap, recommendations, per-post metrics, watchlist | `analyticsOverview`, `bestTime`, `recommendations`, `analyticsPost`, `watchlist` |
| `ops` | Scheduling posts, campaign management, comments inbox/replies, post operations | `integrationSchema`, `triggerTool`, `schedulePostTool`, `listPosts`, `getPost`, `reschedulePost`, `deletePost`, `approveDraft`, `campaignCreate`, `campaignUpdate`, `campaignDashboard`, `campaignTag`, `commentsInbox`, `commentReply` |

The supervisor only owns `integrationList` (the connected-channel lister — it answers "which/how many channels" itself) directly; everything else is delegated. Channels are org-scoped; there is no per-client grouping tool.

---

## Tool inventory

All tools live under `libraries/nestjs-libraries/src/chat/tools/` and are registered in `tool.list.ts`. Every tool that mutates state is wrapped by the `ToolFirewallService` before being handed to the agent.

| Tool id | Class | Kind | Requires write scope | Human-in-the-loop in UI |
|---|---|---|---|---|
| `integrationList` | `IntegrationListTool` | read | no | no |
| `integrationSchema` | `IntegrationValidationTool` | read | no | no |
| `triggerTool` | `IntegrationTriggerTool` | read | no | no |
| `schedulePostTool` | `IntegrationSchedulePostTool` | write | yes | server-held draft + approval card |
| `generatePostContent` | `GenerateContentTool` | read/AI | no | no |
| `runGenerator` | `RunGeneratorTool` | read/AI | no | server-held draft + approval card |
| `runContentPipeline` | `RunContentPipelineTool` | read/AI | no | no |
| `generateImageTool` | `GenerateImageTool` | write/AI | yes | server-held draft + approval card |
| `generateVideoTool` | `GenerateVideoTool` | write/AI | yes | server-held draft + approval card |
| `uploadFromUrlTool` | `UploadFromUrlTool` | write | yes | server-held draft + approval card |
| `designerDesign` | `DesignerDesignTool` | write | yes | server-held draft + approval card |
| `analyticsOverview` | `AnalyticsOverviewTool` | read | no | no |
| `bestTime` | `AnalyticsBestTimeTool` | read | no | no |
| `recommendations` | `AnalyticsRecommendationsTool` | read | no | no |
| `analyticsPost` | `AnalyticsPostTool` | read | no | no |
| `watchlist` | `AnalyticsWatchlistTool` | read | no | no |
| `listMediaProviders` | `ListMediaProvidersTool` | read | no | no |
| `listMediaModels` | `ListMediaModelsTool` | read | no | no |
| `mediaStudioGenerate` | `MediaStudioGenerateTool` | write/AI | yes | typed draft card |
| `mediaJobStatus` | `MediaJobStatusTool` | read | no | no |
| `campaignCreate` | `CampaignCreateTool` | write | yes | server-held draft + approval card |
| `campaignUpdate` | `CampaignUpdateTool` | write | yes | server-held draft + approval card |
| `campaignDashboard` | `CampaignDashboardTool` | read | no | no |
| `campaignTag` | `CampaignTagTool` | write | yes | server-held draft + approval card |
| `commentsInbox` | `CommentsInboxTool` | read | no | no |
| `commentReply` | `CommentReplyTool` | write | yes | typed draft card |
| `listPosts` | `PostsListTool` | read | no | no |
| `getPost` | `PostsGetTool` | read | no | no |
| `reschedulePost` | `PostsRescheduleTool` | write | yes | server-held draft + approval card |
| `deletePost` | `PostsDeleteTool` | write | yes | server-held draft + approval card |
| `approveDraft` | `PostsApproveTool` | write | yes | server-held draft + approval card |
| `filesSearch` | `FilesSearchTool` | read | no | no |
| `stockSearch` | `StockSearchTool` | read | no | no |
| `ragSearch` | `RagSearchTool` | read | no | no |
| `brandMemorySearch` | `BrandMemorySearchTool` | read | no | no |
| `brandProfile` | `BrandProfileTool` | read | no | no |
| `brandMemoryReindex` | `BrandMemoryReindexTool` | write | yes | server-held draft + approval card |

---

## Content pipeline

`runContentPipeline` is not a single LLM call; it delegates to an in-process **agent mesh** (`libraries/nestjs-libraries/src/chat/content-pipeline/`). The pipeline registry (`pipeline-registry.data.ts`) defines four bundled agents — strategist, copywriter, brandCritic, finalizer — validated against `AgentRegistrySchema` at boot. The conductor runs them sequentially, applying brand voice, platform constraints, and a brand-critique pass before returning polished copy. The pipeline has a wall-clock deadline bounded by `CONTENT_PIPELINE_TOTAL_TIMEOUT_MS` (default 5 minutes); the deadline is checked between stages, not inside a stage.

---

## Human-in-the-loop

### Browser agent (`/agents`): server-held approval

When the request originates from the UI (`ui = 'true'`, `access.mode = 'user'`), **every non-read-only tool** is **structurally gated in code**, not by prompt wording. `CommsConfirmationGate` wraps each non-read-only tool outside the firewall and parks the exact call in Redis (`ui:pending:<confirmationId>`, 15 min) on its first invocation. The tool returns a non-executing `{ needsConfirmation: true, confirmationId, summary, draft }` with the **full** (untruncated) summary; the model must not retry or claim success. The gate is fail-closed: a newly added write tool is parked without being added to a list.

The only exemptions are the two tools that own a typed frontend draft and REST dispatch, `commentReply` and `mediaStudioGenerate` (see below). Their cards are the human click.

The frontend renders a confirmation card from the result (top-level or nested under a delegated specialist). Approving calls `POST /copilot/confirmations/:id`; the endpoint is authenticated + CSRF-protected + RBAC-gated, resolves the approving member's current effective permissions, claims the one-shot, org/user-scoped record **before** execution, and re-runs the parked tool through the full wrapper chain with `ui = 'false'`. Claiming atomically writes a confirmation-scoped outcome (`ui:confirmation:<confirmationId>`, `executing` → `completed`/`failed`, 24 h for terminal outcomes) before removing the parked record, binding the optional `X-Idempotency-Key`. A retry (ambiguous network failure, double click) replays the persisted result or failed outcome instead of hitting 404; persisted failures carry machine code `confirmation_outcome_failed`. A concurrent click gets 409 with machine code `confirmation_executing` while the first is executing, and a different idempotency key gets a definitive 409 with machine code `confirmation_idempotency_conflict`. The card keeps code-less ambiguous/5xx failures and the in-flight `confirmation_executing` 409 retryable with the same confirmation id + idempotency key, while a definitive 4xx response, `confirmation_idempotency_conflict`, or a persisted failure (`confirmation_outcome_failed`, regardless of HTTP status) makes the card terminal and asks for a fresh draft. Rejecting does nothing server-side; the record expires. There is no model-settable bypass and no way for the acting LLM to mint a confirmation id. After success the card shows the approved call's result (generated file, design, campaign, or scheduled post links), not just a toast.

`commentReply` and `mediaStudioGenerate` keep their typed frontend cards and REST dispatch: they already return a draft in UI mode and their cards approve through `POST /posts/:id/social-comments…` and `POST /media/studio/:provider/generate` respectively.

* `manualPosting` is a frontend-only action that opens the composer modal pre-filled with the draft.

MCP/headless callers do not get a UI card; they rely on tool annotations (`readOnlyHint`, `destructiveHint`, etc.) and the `mcp:posts:write` scope.

### Chat apps (comms): the YES gate

Turns that arrive from Slack/Telegram/Discord/Matrix/LINE (`access.mode = 'comms'`, `ui = 'false'`) have no cards either, so the confirmation is enforced in code, not by the model:

* `CommsConfirmationGate` (`chat/tools/comms-confirmation.gate.ts`) wraps every tool that is not `readOnlyHint: true`, **outside** the tool firewall. In comms mode the first call does not execute: the exact call (`toolId` + args) is parked in Redis under `comms:pending:<threadId>` (15 min, one per thread) and the model receives `{ needsConfirmation: true, summary, instructions }`. The summary uses the same **full** (untruncated) rule as the browser card from `comms-action-summary.ts`, so a long post's tail, comments, attachments, link destinations and settings are all visible before YES; `CommsInboundService` splits it across messages when a provider limit requires it and appends "Reply YES to confirm or NO to cancel." if the model forgets. A summary above the hard delivery ceiling is refused (nothing parked) with a pointer to approve in the web app instead. If a split delivery fails part-way the parked action is dropped, the drop is written to the thread memory, and one short notice is attempted to tell the user to retry or use the web app (if even that notice cannot be sent, the memory records that the user was not notified so the next model turn can tell them). The same gate also parks every browser-agent non-read-only tool except the two typed-draft tools under `ui:pending:<confirmationId>`; see the browser section above.
* The user's next message is inspected **before** any LLM turn: a literal yes/ok/confirm/approve/… consumes the parked record first (an Inngest retry can never run it twice) and re-invokes the same wrapped tool with `access.confirmed = <id>`, so the confirmed run still passes the firewall and schema validation. no/cancel/stop drops it. Anything else is a normal turn; the prompt is told a confirmation is still pending. If the chat app rejects the outcome message for a confirmed action (429, outage), the result is not left silent: a persistent in-app `agent` notification tells the linked user whether the action completed, and the thread memory records what was delivered so the next turn does not assume the chat reply landed — the user must never retry a post or paid media job that already ran. The receipt is transactional (`notify` with `override: true`, in-app only, addressed to the linked user via `inAppTargetUserId`) so the default-off `agent` category cannot suppress it and other members cannot see it; thread memory only claims an in-app notice when `notify` reports the row was stored.
* The prompt's "Conversation surface" block (`LoadToolsService._conversationSurface`) is emitted only for comms turns; web UI and MCP prompts are unchanged.

---

## Context injection

The frontend can push a compact "current view" payload via `setAgentUiContext()` (`apps/frontend/src/components/agent/agent-context-bridge.tsx`). The bridge forwards it to CopilotKit as a readable; the backend reads `requestContext.get('ag-ui')?.context` and appends a short "Current view" preamble to the agent instructions.

**Last-view (not live-co-mount) semantics.** The producers (`/launches`, `/campaigns/[id]`, the post-detail modal) do **not** co-exist on the page with the agent chat route, so the store would be empty by the time the chat reads it if unmount deleted the contributed keys. Instead, a producer **unmounting marks the snapshot stale** (`leftViewAt` timestamp) rather than clearing it, and a producer **mounting clears `leftViewAt`** (a fresh view wins). The preamble then reads "currently viewing…" when fresh and "most recently viewed… (may be stale)" when `leftViewAt` is set. Stale ids are context, never implicit targets — the instructions tell the model to confirm the intended target before acting.

Payload is intentionally tiny: ids + labels only, never full post bodies.

Supported fields:

| Field | Meaning |
|---|---|
| `view` | Surface name, e.g. `"launches"` |
| `calendarWeek` | ISO week or selected range |
| `visiblePostIds` | Post ids visible in the current calendar/list |
| `selectedCampaignId` | Selected campaign id |
| `currentPostId` | Post id when a post detail modal is open |

---

## Model resolution

The agent resolves its model per-call through `AIModelProvider.languageModel(...)`. There is no env-key fallback; if the org has no active AI provider, the agent surface is off and the frontend routes the user to **Settings → AI**.

* Flat agent: `model: () => facade.languageModel('agent', orgId)`
* Supervisor: `model: () => facade.languageModel('utility', orgId)`
* Specialists: `content`/`analytics` use `'agent'`; `media`/`ops` use `'utility'`

---

## MCP / A2A preservation

The same `LoadToolsService.loadTools()` output is used by:

1. The `/agents` chat surface (via CopilotKit + Mastra).
2. The MCP server (`/mcp`, `/mcp/:id`, `/mcp-oauth`, `/media-mcp`).

`start.mcp.ts` builds the MCP tool union **directly from `LoadToolsService.loadTools()`** (the authoritative flat inventory), not by reflecting a private Mastra internal — so a Mastra rename can no longer silently collapse the exposed surface. A deterministic parity test (`__evals__/routing.eval.ts`) asserts that `SUPERVISOR_TOOL_NAMES ∪` the four specialist `*_TOOL_NAMES` equals `loadTools()` **exactly**; `pickTools` throws on an unresolvable name. Adding a tool to `tool.list.ts` and assigning it to a specialist surfaces it everywhere automatically; forgetting to assign it fails the parity test.

> **A2A (`/a2a`) is deferred / not mounted.** The prior bridge was written against an `@reaatech/a2a-reference-mcp-bridge` API that does not exist in the installed version (0.2.0 still has no `handleRequest` on `A2aAsMcpServer`), so every request 500-ed. It is tracked as a future feature rather than shipped broken — a correct build needs an in-process MCP transport pair + an A2A JSON-RPC HTTP layer over `McpToolAdapter.executeTask`, verified against a live consumer.

The `ToolFirewallService` wraps every execution, so budget, guardrail, and permission checks apply regardless of caller. `startMcp` returns early when `DEV_DISABLE_MCP` is set; with `DEV_DISABLE_AGENT` the MCP endpoints stay mounted and only the Mastra agent map is skipped (see [MCP Server](./mcp.md)).

---

## Access model & governance

Every entrypoint stamps an **access mode** into the tool request context, and each tool enforces it in `execute` through `requireToolPermission` (defense-in-depth beyond the HTTP check):

| Mode | Set by | Read allowed | Write allowed |
|---|---|---|---|
| `user` | CopilotKit (`/copilot/*`) | with the tool's RBAC permission | with the tool's RBAC permission, and every non-read-only tool except `commentReply`/`mediaStudioGenerate` is parked for an approval card (`POST /copilot/confirmations/:id`) |
| `mcp` | `/mcp*`, `/sse` | with `mcp:read` | with `mcp:posts:write` |
| `headless` | weekly digest | yes | **never** (hard invariant) |
| `comms` | chat-app turn for a connect-code-verified org member (`CommsAgentActivity`) | with the tool's RBAC permission | with the tool's RBAC permission, and every non-read-only tool is parked by `CommsConfirmationGate` until the user replies YES in chat |

- `requireToolPermission(context, toolName, input)` (in `tool.helpers.ts`) gates every registered tool against its `TOOL_PERMISSIONS` entry (`tools/tool-permissions.ts`). In `user` and `comms` mode it requires the entry's resource/action (or `resource:manage`) from the acting member's effective role permissions, which `CopilotController` and `CommsAgentActivity` resolve once per turn; platform super-admins bypass it on `/copilot/agent` only. In `mcp` and `headless` mode it applies the entry's `access` class (`read`/`write`) to the table above. A tool with no entry, or a turn with no resolved permission set, is denied. A test (`tools/__tests__/guard-coverage.spec.ts`) asserts that every tool in `tool.list.ts` has an entry and calls the guard with its own name **before the first `await this._`** (so a commented-out or post-spend guard fails).
- **Text generation stays on the `read` access class; only artifact-spend is `write`.** The artifact tools that create durable media (`generateImageTool`, `generateVideoTool`, `designerDesign`, `mediaStudioGenerate`) require write scope because an `mcp:read` token must not spend money on a stored artifact. The text-spend tools (`generatePostContent`, `runGenerator`, and `runContentPipeline`'s text path) deliberately stay on `read`: ephemeral text is the core utility of a read-scoped chat session, it is already bounded by the org `agent` budget cap, and "write" scope means *outward / durable side effects*, which transient text is not.
- **Org context is fail-closed**: `parseOrg` throws when the resolved org has no `.id`, and `checkAuth` unwraps the MCP auth wrapper (`{ org, userId, role }`) to the bare org — otherwise `where: { organizationId: undefined }` would run cross-tenant queries.
- **Budget scope is unified onto `agent`**: MCP/A2A entrypoints, CopilotKit, and the LangGraph `/posts/generator` run all gate on `checkBudget('agent', orgId)` and record spend under `scope: 'agent'`. The generator run is budget-gated up-front (before the first `res.write`, so a capped org gets a clean 4xx, not a truncated stream) and records spend against its **real resolved provider/model**.
- **OAuth `pos_` tokens**: expired-but-unrevoked tokens are rejected (`findByAccessToken` checks `tokenExpiresAt`), and the persisted `scope` string is mapped to MCP scopes (`mcp:read` floor) then intersected with the granting user's current role ceiling — only system `owner`/`admin` (or a role-less super-admin) can hold `mcp:posts:write`. `POST /oauth/authorize` applies the same ceiling before persisting consent.

---

## Feature flags

| Env var | Default | Effect |
|---|---|---|
| `AGENT_SUPERVISOR_ENABLED` | `true` | Enables the supervisor + specialists model. Set to `false` for a flat single agent. Read once at agent-build time — a change requires a process restart. |
| `AGENT_DIGEST_ENABLED` | unset (off) | Weekly headless AI digest per org (requires `USE_INNGEST=true` + a member opting into the `agent` notification category). Skips cleanly for orgs with no active AI provider. |
| `CONTENT_PIPELINE_TOTAL_TIMEOUT_MS` | `300000` | Overall wall-clock deadline for a `runContentPipeline` run (checked between stages; each stage's in-flight dispatch is also aborted at its own stage timeout or the remaining deadline). |
| `BACKEND_URL` | falls back to `NEXT_PUBLIC_BACKEND_URL` | Server-side backend URL for the MCP surface; `start.mcp.ts` fails fast at boot if neither is set. |
| `MEDIA_MCP_ARTIFACTS_PATH` | `./artifacts` | Relative path the pinned media MCP server uses for local artifact storage. |
| `DEV_DISABLE_AGENT` | unset | When set, `/copilot/agent` and `/copilot/chat` return 422/empty and MCP skips the agent surface. |

> **Content-pipeline timeouts abort the in-flight stage.** Each stage computes `min(CONTENT_PIPELINE_AGENT_TIMEOUT_MS, remaining total deadline)` and passes a per-stage `AbortController` signal to `dispatchToAgent` (agent-mesh 2.0's third argument), which forwards it to the in-process handler and its LLM call; a timed-out stage therefore stops working/spending instead of running detached to completion. The overall deadline is still re-checked **between** stages so a run past the deadline rejects before starting the next one.
