# Dashboard

The `/dashboard` surface is a thin composition layer over existing domain services. All aggregation lives in `libraries/nestjs-libraries/src/dashboard/`; the backend controller (`apps/backend/src/api/routes/dashboard.controller.ts`) is responsible only for auth, RBAC mapping, and wiring.

> Verified against v2.0.0

## Architecture

```
Frontend widgets (apps/frontend/src/components/dashboard/)
  │
  ├─ SWR hooks (hooks/use*.ts)
  │   └─ useFetch -> /dashboard/* endpoints
  │
  ├─ SectionCard kit (kit/section-card.tsx)
  │   └─ useDashboardPrefs (localStorage show/hide)
  │   └─ usePermissions (RBAC gate)
  │
  └─ dashboard.component.tsx (responsive 12-col grid)

Backend controller (apps/backend/src/api/routes/dashboard.controller.ts)
  │
  ├─ DashboardService (libraries/nestjs-libraries/src/dashboard/dashboard.service.ts)
  │   ├─ getSummary(...)            -> Redis-cached per (org, user)
  │   ├─ getSchedule(...)           -> PostsService
  │   ├─ getCampaignSummaries(...)  -> CampaignsService
  │   ├─ getMediaJobs(...)          -> AiSettingsService
  │   ├─ getAttention(...)          -> 8 probes, RBAC-filtered, Redis-cached
  │   ├─ buildUsage(...)            -> SubscriptionService + domain counters
  │   └─ buildPlanUsage(...)        -> plan limits snapshot
  │
  ├─ DashboardBriefService
  │   └─ generateBrief / getCachedBrief -> AI + Redis
  │
  └─ PermissionsService / RolesService -> effective RBAC + billing
```

No new Prisma models were added; every widget reads existing tables through the appropriate domain service or repository.

## Endpoints

| Method | Route | Permission | Description |
|---|---|---|---|
| `GET` | `/dashboard/summary` | auth | Total posts, scheduled, published next 7 days, connected channels, drafts, upcoming posts, unread comments, provider flags, team size. Cached 60s per `(orgId, userId)`. |
| `GET` | `/dashboard/schedule?days=7&timezone=UTC` | `posts:read` | Day-bucketed scheduled counts + gap detection. `days` clamped to 1–30. |
| `GET` | `/dashboard/campaigns?limit=6` | `posts:read` | Active campaign summaries with post-state counts and goal progress. `limit` clamped to 1–50. |
| `GET` | `/dashboard/media-jobs` | `media:read` | Latest 20 jobs + `{ pending, processing, failed7d }` counts. |
| `GET` | `/dashboard/usage` | `billing:read` | Plan limits/usage when billing is enabled (`billingEnabled()` — at least one payment provider configured); `{ billingEnabled: false }` otherwise. The AI usage widget consumes `GET /ai/usage`, including the new `byProvider` breakdown. |
| `GET` | `/dashboard/attention` | auth | 8 attention probes filtered by effective permissions; cached 60s. |
| `GET` | `/dashboard/brief` | `analytics:read` | Returns cached brief or `{ cached: false }`. |
| `POST` | `/dashboard/brief` | `analytics:read` | Generates and caches the daily brief. Single-flighted. |

Dismiss anomaly uses the unified analytics endpoint: `POST /public/v1/analytics/anomalies/:id/dismiss`.

Summary `upcomingPosts` and the `failed-posts` attention payload carry `providerName` (from `IntegrationManager.getSocialProviderName`) alongside `providerIdentifier`, so widgets label the platform rather than the raw identifier.

The **Your channels** section (`widgets/channels.widget.tsx`, `channels:read`) has no `/dashboard/*` endpoint: it reads `/integrations/list` (`useIntegrationList`) and the `social` provider catalog, adds channels through the shared add-provider flow (`channels:create`), and reconnects OAuth channels through `GET /integrations/social/:identifier?refresh=<id>`. Channels with a credential form (`customFields` / `isCustomFields`) have no OAuth URL, so Reconnect opens `/settings/channels` instead.

## Attention probes

`DashboardService.getAttention` runs eight probes inside `try/catch`; a single probe failure degrades only that item. The controller maps the member's effective permissions to `permittedKinds` via `KIND_PERMISSION_MAP`:

| Kind | Required permission |
|---|---|
| `failed-posts` | `posts:read` |
| `channel-health` | `posts:read` |
| `pending-approvals` | `posts:update` |
| `unread-comments` | `comments:read` |
| `schedule-gaps` | `posts:read` |
| `budget` | `billing:read` |
| `failed-media-jobs` | `media:read` |
| `anomalies` | `analytics:read` |

Results are sorted by severity (`critical` > `warning` > `info`) then count descending.

## Caching

- `dashboard:summary:{orgId}:{userId}` — TTL 60s, single-flight miss handling.
- `dashboard:attention:{orgId}:{userId}:{permissionHash}:{timezone}` — TTL 60s. `permissionHash` is the SHA-256 of the viewer's sorted permitted attention kinds, so a role change never serves items the new role can't read. `timezone` scopes the schedule-gaps "today" (`UTC` when unset).
- `dashboard:brief:{orgId}:{YYYY-MM-DD}:{canonicalTimezone}:{permissionHash}` — TTL seconds until local midnight in the user's timezone; single-flight on generation. `canonicalTimezone` is the IANA zone resolved by `Intl.DateTimeFormat`, so equivalent spellings share an entry. `permissionHash` is the SHA-256 of the viewer's sorted permitted attention kinds plus `posts:read` access.

Cache write failures are swallowed so Redis downtime does not break the dashboard.

## Daily Brief

`DashboardBriefService` builds a prompt from the attention feed, the last 7 days of analytics, the next 7 days of scheduled posts, and plan usage. It is generated only on demand, gated by `BudgetService.checkBudget('utility', orgId)` (which also enforces the organization-wide AI budget) and `AIModelProvider.resolveConfigForScope('utility', orgId)`. If a budget is exhausted the service returns `429`; if the org has no active AI provider it returns `503`. Top posts and the 7-day schedule are included only when the viewer can read posts. The brief is cached per org, per canonical timezone, per calendar day, per permission set: viewers with the same effective permissions and timezone share one brief, a viewer never receives a brief built from data their role can't read, and briefs whose timezone-dependent attention or schedule data differs are never shared.

## Frontend RBAC

A member of an organization whose setup is unfinished sees the `setup_incomplete_member_notice` banner above the grid (see [Setup Gate](./setup-gate.md)).


`SectionCard` receives an optional `permission` prop. While `usePermissions().isResolved` is false the card renders optimistically; once resolved it returns `null` if the permission is absent. The Customize popover applies the same filter so users cannot toggle sections they are not allowed to see.

## Customization

Section visibility is stored in `localStorage['dashboard_prefs']` as `{ hidden: string[], v:1 }`. The version field makes it possible to swap in a server-backed store later without breaking existing clients.

## Related files

- `libraries/nestjs-libraries/src/dashboard/dashboard.service.ts`
- `libraries/nestjs-libraries/src/dashboard/dashboard-brief.service.ts`
- `apps/backend/src/api/routes/dashboard.controller.ts`
- `apps/frontend/src/components/dashboard/dashboard.component.tsx`
