# Campaigns (developer view)

Campaign Hub: an org-scoped grouping entity that tags posts, files, channels, configs and
designs; carries UTM auto-append, goals, a client-facing share report, draft approvals, and a
Jira-style internal discussion thread. Sibling docs: `agents/backend.md`,
`agents/database.md`, `agents/frontend.md`, `agents/jobs.md`, `agents/security.md`.

## Prisma models

`libraries/nestjs-libraries/src/database/prisma/schema.prisma` (lines ~1712–1820).

| Model | Purpose | Key fields |
|---|---|---|
| `Campaign` | The grouping entity. Soft-deleted. | `organizationId`, `name`, `color?`, `description?`, `startDate?`, `endDate?`, `archived`, `createdById?`, `brandId?` (nullable Brand Kit relation, SetNull on brand deletion), `client?`, `project?`, `tags Json?` (string[]), `goals Json?` (`[{metric, target}]`), `shareToken? @unique` (CSPRNG), `shareEnabled`, `utmEnabled`, `copyIdempotencyKey?` (copy-retry fingerprint, `@@unique` with org), `copyCompletedAt?` (set only when a copy is fully committed; failed claims are released, stale claims reclaimed), `deletedAt?` |
| `CalendarShare` | One revocable client calendar link per campaign, brand, or whole org. Separate from the analytics report. | `organizationId`, `scope`, server-derived `scopeKey`, `campaignId?`, `brandId?`, `token @unique` (CSPRNG), `enabled`, `approvalsEnabled`, `expiresAt`; `@@unique([organizationId, scopeKey])` |
| `CampaignItem` | Polymorphic tag of a campaign onto any of the 9 non-post entity types. **No FK to source tables** — orphans are skipped on read and reaped by cron. | `campaignId`, `organizationId`, `entityType CampaignEntityType`, `entityId`, `createdById?`; `@@unique([campaignId, entityType, entityId])` |
| `CampaignNote` | Internal discussion ("Discussion" tab), sanitized rich HTML, **one level** of threading (`parentId` must be top-level). Distinct from synced social `SocialComment`. Soft-deleted. | `campaignId`, `organizationId`, `createdById`, `parentId?`, `content`, `mentions Json?` (userIds), `pinned`, `resolvedAt?`, `resolvedById?`, `editedAt?`, `deletedAt?` |
| `CampaignNoteReaction` | Emoji reactions on notes. | `noteId`, `userId`, `emoji`; `@@unique([noteId, userId, emoji])` |
| `CampaignEntityType` (enum) | `POST`, `INTEGRATION`, `ORG_VPN_CONFIG`, `AI_ORG_PROVIDER_CONFIG`, `AI_BRAND_PROFILE`, `STORAGE_PROVIDER_CONFIG`, `FILE`, `SETS`, `SIGNATURES` (9 values) | — |

Linking exceptions: **posts** use `Post.campaignId` (direct column, not `CampaignItem`);
**designs** use `Design.campaignId`. `POST` in the enum exists for uniformity but the read
paths resolve posts via the column.

Reaction toggles are serialized per note: `CampaignNoteRepository.toggleReaction` takes a
`SELECT … FOR UPDATE` lock on the `CampaignNote` row inside its transaction before reading,
deleting, or creating the `(noteId, userId, emoji)` reaction. READ COMMITTED alone lets two
concurrent toggles read the same pre-write state, so one create would hit the unique
constraint (`P2002`) or one delete would target a row the other already removed (`P2025`).
The lock queues identical toggles and each reads the previous request's committed state, so
both requests succeed and the final state matches a serial order.

## Backend code

All under `libraries/nestjs-libraries/src/database/prisma/campaigns/`:

| File | Symbol | Role |
|---|---|---|
| `campaigns.service.ts` | `CampaignsService` | CRUD (`create`/`update`/`remove` → soft-delete), `listPaged` (offset paging), `getDashboard`, `getEngagement`, `getCampaignFiles`, `getSummaries` (dashboard widget), `copy`, `mintShareToken`/`disableShare`/`findByShareToken` |
| `campaigns.repository.ts` | `CampaignsRepository` | Sole Prisma access for `Campaign`; all reads filter `organizationId` + `deletedAt: null` |
| `campaign-item.service.ts` | `CampaignTagService` | `tagItem`/`untagItem`/`listItems`/`listCampaignsForItem`, `purgeExpiredItems(days)`. Validates the target entity exists **and belongs to the org** before tagging (foreign ids rejected, not stored as orphans). Untagging reports `404 Item not found` and writes no audit entry when no tag was removed — posts must exist, be non-deleted, and be on that campaign; the other types require a matching `CampaignItem` row |
| `campaign-item.resolver.ts` | `CampaignItemResolverRepository` | Resolves `(entityType, entityId)` → real row per type; returns null for orphans and soft-deleted sources (skipped on read) |
| `campaign-note.service.ts` (+ `.repository.ts`, `.sanitize.ts`) | `CampaignNoteService` | Discussion CRUD, pin/resolve/react, author-or-superadmin edit/delete; HTML sanitized in `campaign-note.sanitize.ts` |
| `campaign-report.service.ts` (+ `campaign-report.html.ts`) | `CampaignReportService` | `dispatchReport(id, orgId, format: json\|csv\|pdf)`, `resolveShareToken`, `computeAnalytics`, `toPublicJson`. **Strips `shareToken`/`shareEnabled`** and other internal fields from public payloads |
| `campaign-goal-progress.ts` | — | Goal progress computation for the dashboard (`goals` JSON vs. actuals); follower goals use net growth from channel `AnalyticsSnapshot` levels over the campaign window |
| `campaign-entity.types.ts` | — | Shared entity-type/slug types |

DTOs: `libraries/nestjs-libraries/src/dtos/campaigns/` (`create-campaign.dto.ts`,
`update-campaign.dto.ts`, `campaign-goals.dto.ts`, `campaign-item.dto.ts`,
`copy-campaign.dto.ts`, `promote-drafts.dto.ts`, `create/update-campaign-note.dto.ts`,
`note-pin.dto.ts`, `note-resolve.dto.ts`, `note-reaction.dto.ts`). The global validation
pipe rejects undeclared fields — extend the DTO, not the controller body type.

## API surface

`apps/backend/src/api/routes/campaigns.controller.ts` — `@Controller('/campaigns')`.
Every route carries `@CheckPolicies([action, Sections.X])` (billing gate → 402);
mutations additionally carry `@RequirePermission('posts', action)` (RBAC gate → 403).
Campaigns reuse the **`posts` RBAC resource** — there is no separate `campaigns` resource
in the permission catalog.

| Route | Gates | Notes |
|---|---|---|
| `GET /` | Read, `POSTS_PER_MONTH` | Offset paging: `?limit&cursor`, hard cap `CAMPAIGNS_MAX_LIMIT = 100` |
| `GET /for/:entityType/:entityId` | Read, `POSTS_PER_MONTH` | Reverse lookup for per-entity campaign selector; declared **before** `/:id` |
| `GET /:id` · `PUT /:id` · `DELETE /:id` | Read/Update/Delete, `POSTS_PER_MONTH` | `PUT` requires `posts:update`; `DELETE` requires `posts:delete` |
| `POST /` | `posts:create` + Create, **`CAMPAIGNS`** | Campaign creation uses the plan flag (`STARTER` has `campaigns: false`) |
| `GET /:id/engagement` · `/:id/dashboard` · `/:id/files` | Read, `POSTS_PER_MONTH` | Dashboard aggregation in `CampaignsService.getDashboard` |
| `GET /:id/analytics` | Read, `POSTS_PER_MONTH` | Composes `CampaignsService.get` (ownership) + `AnalyticsService.getOverview({campaignIds:[id]})`; default window = last 90 days; `validateDateRange`/`validateToGteFrom`/`validateWindowCap` from `analytics/date-range.validation.ts` |
| `GET /:id/report?format=json\|csv\|pdf` | Read, `POSTS_PER_MONTH` | `CampaignReportService.dispatchReport` |
| `POST /:id/copy` | `posts:create` + Create, `CAMPAIGNS` | Copies meta + `utmEnabled`/`client`/`project`/`tags`/`goals`, not share token. Copying creates a campaign, so it uses the plan flag like `POST /`. Optional `x-idempotency-key` (hashed with the source id, stored on `Campaign.copyIdempotencyKey` under `@@unique([organizationId, copyIdempotencyKey])`) makes a retry replay the committed copy instead of creating a duplicate; `Campaign.copyCompletedAt` is set only after tags, drafts and audit commit, so a same-key retry before completion returns `409 CAMPAIGN_COPY_IN_PROGRESS` instead of a partial campaign. Both the initial and replay responses return the same public campaign projection, never the internal `copyIdempotencyKey`/`copyCompletedAt` bookkeeping. Deleting the copy releases the key. If an idempotent copy fails mid-way, the partial campaign and its copied drafts/tags are soft-deleted/removed and the key is released so the same-key retry starts cleanly. A claim left by a crashed process returns `409` only while live; once older than `COPY_CLAIM_STALE_MS` (30 minutes), a same-key retry conditionally reclaims it and runs a fresh copy. Completion and writes are fenced to the live claim (campaign id + key + `deletedAt: null`), so the original in-flight request aborts with `409` and sweeps any raced drafts/tags after a reclaim instead of writing to a released campaign. The `campaign.copy` audit details persist `draftsCopiedWithoutMedia`/`draftsFailedToCopy` and their draft id arrays; a completed-copy replay reconstructs them from that record and returns the same response shape as the original request |
| `GET /:id/drafts` · `POST /:id/drafts` | Read / `posts:create` + Create, `POSTS_PER_MONTH` | Drafts are `Post` rows with `type: 'draft'` + `campaignId`; create goes through `PostsService.validateAndCreatePost(..., 'WEB')`. Optional `x-idempotency-key` uses the shared Redis replay guard (`idem:campaign-drafts:<org>:<key>`; 24h replay of the completed result, 15m in-flight claim, 409 for pending or different-body reuse) |
| `POST /:id/drafts/:postId/approve` · `/reject` | `posts:update` + Update, `POSTS_PER_MONTH` | Approval workflow on `PostsService`; controller asserts `post.campaignId === id` (403 otherwise) |
| `POST /:id/promote` | `posts:update` + **Create, `POSTS_PER_MONTH`** | Only campaign action that consumes post allowance — it moves approved drafts into the scheduled queue |
| `POST /:id/share` · `DELETE /:id/share` | `posts:update` + Update, `POSTS_PER_MONTH` | Enable (idempotent; mints only when there is no live link, rotates on re-enable)/revoke the campaign analytics-report `shareToken` |
| `GET`/`PUT`/`DELETE /calendar-share` | `posts:update` + Update, `CAMPAIGNS` | Client calendar management; `?scope=CAMPAIGN|BRAND|ALL` with the matching target id; see `calendar-share.controller.ts` |
| `GET /:id/items` · `POST /:id/items` · `DELETE /:id/items/:entityType/:entityId` | Read / `posts:update` + Update, `POSTS_PER_MONTH` | Tagging |
| `GET /:id/notes` · `POST` · `PUT /:id/notes/:noteId` · `DELETE` · `/pin` · `/resolve` · `/reactions` | Read / `posts:update` + Update, `POSTS_PER_MONTH` | Discussion; edit/delete pass `user.isSuperAdmin` for the author-or-admin check |

Public client calendar (unauthenticated): `public.calendar-share.controller.ts` serves
`GET /public/calendar-share/:token` plus token/opaque-reference approve and request-changes mutations.
It uses `CalendarShareService` under `database/prisma/posts/`, an explicit public serializer, bounded
ranges, tighter throttles, and `private, no-store`; see `agents/security.md` § Public calendar-share
capabilities. The public window is paged through server-side by post id, so a share larger than one
page returns every post in the range instead of silently truncating at 1,000. Client review metadata
is stored in nullable `Post.clientApproved*` and `Post.clientChangesRequested*` / `clientChangeNote`
columns and appears in post detail. Client approval never schedules or promotes a draft.

Public share report (unauthenticated):
`apps/backend/src/public-api/routes/public.campaign.controller.ts` —
`GET /public/campaign-report/:token`, `@Throttle(30 req/60 s)`, 404 on unknown/disabled
token **before** any analytics work. Frontend consumes it at
`apps/frontend/src/app/share/campaign/[token]/page.tsx`.

## UTM handling

Two unrelated "utm" codepaths — do not conflate:

- **Campaign UTM (this subsystem):** when `Campaign.utmEnabled`, publish-time code appends
  `utm_campaign=<slugified name>&utm_source=<providerIdentifier>&utm_medium=social` to
  links in the post content, skipping URLs that already contain `utm_campaign`. Two
  implementations that must stay in lockstep:
  `libraries/nestjs-libraries/src/inngest/activities/post.activity.ts`
  (`_maybeAppendUtm`, ~line 397) and
  `libraries/nestjs-libraries/src/database/prisma/posts/posts.service.ts` (~line 1088).
  `post.activity.ts` reads `CampaignsRepository` directly — a
  `// layering: sanctioned leaf-read` (routing through `CampaignsService` would create a
  DI cycle since it depends on `PostsService`).
- **Signup-attribution UTM (unrelated):** `libraries/helpers/src/utils/utm.saver.tsx`
  persists landing `utm_source`/`ref` to localStorage for trial tracking. Not campaigns.

## Jobs, analytics, agent touchpoints

- **Purge cron:** `apps/backend/src/inngest/functions/campaign-tag-purge.ts`
  (`campaign-tag-purge`, `TZ=UTC 0 3 * * *`) → `CampaignActivity.purgeExpiredItems` →
  `CampaignTagService.purgeExpiredItems`. Window: `CAMPAIGN_PURGE_DAYS` env (default 30).
  Reaps `CampaignItem` rows whose source entity was deleted/expired.
- **Analytics:** `apps/backend/src/public-api/routes/v1/public.analytics.v1.controller.ts` accepts a
  `?campaigns=` comma-separated uuid list (`parseCampaigns` — invalid uuids → 400) and
  passes `campaignIds` into `AnalyticsService` scopes. Under campaign scope every read — overview
  (KPIs, series, metric groups), metric detail, day detail and the posts list — resolves an
  optional `?integrations=` filter to the org's active channels first: omitted means every
  campaign channel, but supplied-yet-unresolved means **match nothing** (empty response) — it must
  never widen to the whole campaign (`campaignChannelFilter`). The overview passes the resolved
  ids to its campaign snapshot, baseline and published-post reads, so a disabled/deleted channel
  cannot contribute KPIs that its `byChannel` and platform breakdown omit.
- **Campaign analytics window:** `resolveCampaignAnalyticsRange` in
  `apps/frontend/src/components/campaigns/hooks/campaign.hooks.ts` clamps the start to
  `CAMPAIGN_ANALYTICS_MAX_RANGE_DAYS` (400, mirroring the backend `MAX_RANGE_DAYS`) so an old
  campaign never sends the route a window it will reject with 400. Campaign `startDate`/`endDate`
  are stored as UTC midnight, so the resolver parses and compares them with `dayjs.utc`; parsing
  them in local time shifts the window a day back west of UTC. `CampaignAnalyticsSection` labels
  the exact bounded range and notes when it is capped.
- **Dashboard widget:** `apps/frontend/src/components/dashboard/widgets/campaigns.widget.tsx`
  + `hooks/useDashboardCampaigns.ts` ← `CampaignsService.getSummaries(orgId, 6)`.
- **Agent tools:** `libraries/nestjs-libraries/src/chat/tools/campaign.create.tool.ts`,
  `campaign.update.tool.ts`, `campaign.tag.tool.ts`, `campaign.dashboard.tool.ts` — the
  chat agent's campaign surface; they call the same services, not Prisma directly.

## Frontend surface

- Pages: `apps/frontend/src/app/(app)/(site)/campaigns/page.tsx` (index),
  `.../campaigns/[id]/` (hub), `apps/frontend/src/app/share/campaign/[token]/page.tsx`
  (public report).
- Components: `apps/frontend/src/components/campaigns/` —
  `campaigns.page.tsx`, `index/` (card, filter bar, create/edit + copy modals,
  tags-input), `dashboard/` (`campaign-dashboard.page.tsx` with six URL-backed tabs: Overview,
  Posts, Files, Team notes, Activity and Settings; Posts embeds draft review/planning and
  Settings groups channels, templates and tagged items; shared overview/KPI/navigation/composer helpers),
  `report/campaign-report-view.tsx`, `selector/campaign-selector.tsx`,
  `hooks/campaign.hooks.ts` (one SWR hook per endpoint, via `useFetch`),
  `campaign-types.ts`, `metric-labels.ts`.
- Copy modal (`index/copy-campaign.modal.tsx`): one idempotency key per copy operation. An
  unconfirmed copy freezes the submitted options and offers only an identical same-key retry;
  changing options requires explicitly starting a new copy, which rotates the key.
- Client calendar sharing: `components/launches/calendar/calendar-share-dialog.tsx` and
  `calendar-share-button.tsx` for management; `public-calendar.tsx` plus `app/share/calendar/[token]/page.tsx`
  for the separate read-only public surface. `calendar-sharing.ts` owns the typed SWR resources. Never
  mount the authenticated calendar provider or its edit/drag/delete actions on the public route.
- Calendar/composer integration: `components/launches/campaign-filter-select.tsx`,
  `calendar.context.tsx`; dashboard widget under `components/dashboard/widgets/`.

## Key rules

- Goal progress supports views/impressions, reach, likes, comments, shares, saves, link clicks,
  new followers, engagement rate, video views, and published posts. Post metrics reuse the
  campaign-scoped `AnalyticsService` window/baselines; clicks and published-post counts use the
  same campaign dates; follower growth uses channel snapshots. Missing provider data reads as
  zero, never as a fabricated value. `AnalyticsOverviewService.getOverview` clamps every window
  to `MAX_RANGE_DAYS` (400, the same cap query date routes enforce with a 400) so an old campaign
  start date cannot drive unbounded per-day aggregation; the report's `analytics.window` is that
  clamped window. `resolveCampaignGoalWindow` keeps the full campaign span: click,
  published-post and follower goals are single aggregates, not per-day work. Follower goals
  resolve **every** tagged channel; the Channels panel caps its own display at 10 with a
  "+N more" control, so the cap never changes goal progress.
- Campaign logic belongs in `libraries/nestjs-libraries/src/database/prisma/campaigns/`;
  the controller composes services (`PostsService`, `AnalyticsService`,
  `CampaignReportService`) and stays thin. Repositories are the only Prisma touchpoints.
- New campaign routes need **both** gates: `@CheckPolicies` and
  `@RequirePermission('posts', ...)` for mutations. Routes that create a campaign (`POST /`,
  `POST /:id/copy`) use `Sections.CAMPAIGNS`. Every other route uses `POSTS_PER_MONTH` with its
  real action; the post cap blocks only `Create`, which is reserved for routes that create posts
  (`POST /:id/drafts`, `POST /:id/promote`). Never gate a campaign read on `CAMPAIGNS`: the
  calendar, inbox and analytics load `GET /campaigns` for every org, and a 402 opens the payment
  dialog.
- Every query path must filter `organizationId` (and `deletedAt: null` where applicable);
  the public share controller must never expose `shareToken`/`shareEnabled` or org
  internals — extend `CampaignReportService.toPublicJson`, not a new serializer.
- Share enable/re-enable is a **conditional write**, never an unconditional token rotation:
  campaigns go through `CampaignsRepository.enableShare` (only while disabled or tokenless)
  and calendar shares through `createShareIfAbsent` + `rotateTokenIfDisabled`. Concurrent
  successful replies must all return the one persisted token, or a client can copy a link
  that already 404s. A settings save writes `enabled` only to disable. The `updateShare`
  branch runs only while the row read was enabled (re-enabling goes through
  `rotateTokenIfDisabled`), so it must never write `true`: a save that interleaves with a
  disable could otherwise resurrect the revoked link on its old token.
- `CampaignItem` has no FKs: never join it; resolve through
  `CampaignItemResolverRepository`, skip orphans, let the purge cron reap them.
- Changing the UTM format requires editing both `post.activity.ts` and
  `posts.service.ts` implementations plus their specs.
- Campaign draft approval is campaign-scoped: detaching clears the approval and reviewer fields;
  attaching a `DRAFT` to a campaign, or moving it to a different campaign, resets it to `pending`
  with cleared reviewer fields across metadata updates, direct post assignment, and campaign
  tagging. Same-campaign saves and attaching a detached non-draft post keep their current state;
  moving a non-draft post between distinct campaigns clears approval and reviewer fields to null
  so it never renders as pending approval.
- `ShortLinkSnapshot.clicks` is a link's **lifetime level**, not a daily delta. Campaign click
  totals take the latest level per link (`DISTINCT ON`); windowed goals use the gain from the
  pre-window baseline. Never `_sum` snapshots — that inflates totals by collection frequency.
- Schema changes to campaign models follow the migration workflow in
  `agents/database.md`; new DTO fields must be declared or the global pipe 400s.
