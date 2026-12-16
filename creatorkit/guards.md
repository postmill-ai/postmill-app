# CreatorKit access inventory

Run `node creatorkit/inventory.mjs` from the repository root. Redirect stdout to a temporary file for comparisons. The index covers tracked working-tree JS and TS files. Line numbers include imports, definitions and comments. The billing sections also include tests. Other sections show candidate paths and local guard signals, including unrelated endpoints for coverage. Signals in the same file may belong to different handlers. Dynamic dispatch and inherited checks need manual tracing.

## Guard map

| Entry or trigger | Current control and remaining exposure |
| --- | --- |
| Browser hooks, layouts and settings | Browser payment flags affect visibility. Treat every API call as independently accessible. The public API uses its own auth path. |
| Nest routes | In app.module.ts, PoliciesGuard checks decorated plan policies and OrgRbacGuard checks member permissions. Check each handler for both decorators. Neither alone establishes paid AI coverage. |
| Subscription lookup and MCP | payments.env.ts enables billing with any configured payment provider. permissions.service.ts and users.controller.ts fall back to AGENCY via SELF_HOST_PLAN when billing is off, STARTER otherwise. start.mcp.ts bypasses tier checking when disabled. Preserve explicit legacy subscriptions when changing these defaults. |
| Non-AI plan limits | Review integration.schedule.post.ts, integration.service.ts, organization.repository.ts, posts.service.ts, storage.service.ts and post.activity.ts. Billing flags also affect scheduling, organization, channel and storage limits. |
| AI utility, brand, moderation and generator calls | ai-user.controller.ts includes brand and AI configuration permissions. Follow calls into openai.service.ts and ai-model.provider.ts for organization key selection, budget checks and guardrails. A configured key is insufficient evidence of payment. |
| Copilot, agent graph, chat tools | Middleware covers POST `/copilot/chat` and `/copilot/agent` via AiGuardMiddleware. Check MCP policy separately. agent.graph.service.ts checks agent budget. Trace checkAuth, parseOrg and requireRead/Write per tool. run.generator.tool.ts can search brand memory before generation. Check coverage before either action. |
| AI Designer | Trace socket authentication separately from HTTP. ai-designer-budget.guard.ts checks agent budget. Verify membership and coverage again for queued work and revisions. |
| Settings and provider tests | Organization testConnection uses settings update permission. Inspect ai-settings and media-provider controllers separately for admin and member scope. Adapter validateCredentials, model listing and connection tests can contact providers before generation. Enforce coverage before dispatch. |
| Retrieval, ingestion and cache | rag.controller.ts uses brand permissions. posts.service.ts enqueues indexing. rag.service.ts resolves utility embeddings and checks backfill budget. Include reindex, semantic-cache lookups, chat searches and background execution in paid checks. |
| Media | media-studio.controller.ts pairs MEDIA policy and media permissions. Separate stock lookup, uploads, rendering and polling from generation, enhancement and retries. Verify paid coverage on job submission and new provider calls. |
| Analytics and schedules | analytics-collection.ts collects metrics. Reading stored statistics is ordinary usage. analytics-insights.service.ts and dashboard-brief.service.ts generate text. Trace scheduled and event consumers to inference before applying paid restrictions. Workers need scoped organization identity independently of route decorators. |

The index labels policy and member checks, budget controls, route decorators, jobs, model calls, vectors, media and validation. Trace caller means the scanner found no local signal. This is a review aid, never an authorization guarantee.
