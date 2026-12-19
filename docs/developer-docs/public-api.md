# Public API

The Public API provides programmatic access for third-party integrations and automation. It is split into two groups:

- **Public API v1** — `/public/v1/*`, authenticated with an API key or OAuth token.
- **Compatibility public routes** — `/public/*` outside `/public/v1`, kept for n8n/Zapier/Make compatibility where noted.

All v1 routes are org-scoped. Mutating routes support idempotency keys, and reads are rate-limited per org.

## OpenAPI specification

The full machine-readable spec is committed at [`openapi.yml`](https://github.com/postmill-ai/postmill-app/blob/main/openapi.yml)
in the repository root, and a running instance serves the same document as browsable Swagger UI at
`/docs`.

It is **generated from the controllers** — request and response schemas are inferred from the
TypeScript types — so it tracks the code rather than drifting from it. CI fails the build if the
committed file stops matching (`.github/workflows/boot-guard.yml`).

If you are contributing, do not hand-edit `openapi.yml`. Change the controllers or DTOs, then:

```bash
pnpm run build:backend
pnpm run openapi:generate
```

Generating constructs the Nest application, so it needs `DATABASE_URL`, `REDIS_URL`, and
`JWT_SECRET` in the environment. To improve a route's documentation, add `@ApiOperation` /
`@Api*Response` decorators or JSDoc to the controller and regenerate.

## Authentication

Send the credential in the `Authorization` header. The generated OpenAPI contract declares both an
HTTP bearer scheme and an API-key scheme on the `Authorization` header, and the middleware accepts
either presentation:

```http
# OAuth access token — HTTP bearer scheme
Authorization: Bearer pos_xxxxxxxx...

# API key — raw header value for the api-key scheme
Authorization: pm_live_xxxxxxxx...
```

The raw header form (no `Bearer` prefix) remains accepted for OAuth access tokens, and the `Bearer`
form is accepted for API keys, so clients that already send either raw value keep working.

Two credential types are accepted:

| Type | Prefix | Where to create |
|------|--------|-----------------|
| API key | `pm_live_` | Settings → Developers |
| OAuth access token | `pos_` | OAuth app authorization flow |

API keys are per-user, per-org. The resolved org and user's role are attached to the request, and every permission-gated route enforces the granting user's current effective RBAC permissions — for API-key and OAuth calls as well as session cookies. A credential created by a viewer or a custom-role member that lacks a handler's permission receives **`403`** on that route (v1.6.0 only role-gated cookie sessions and allowed non-cookie credentials through); role changes take effect immediately without reissuing the credential. OAuth tokens are also constrained to the scopes the user approved (`mcp:read`, `mcp:posts:write`).

Billing entitlements are enforced on public v1 — every route outside `/public/v1/analytics/*` requires the plan's API entitlement, **including its GET/read routes** (`GET /public/v1/posts`, `/integrations`, `/is-connected`, `/integration-settings/:id`, `/find-slot`, `/find-slot/:id`, `/notifications`, `/generate-video/:id`, `/posts/:id/missing` and `/social/:integration`), as well as uploads, media generation, notifications and integration writes; creating or rotating an API key requires the same entitlement. On the analytics surface every **mutating** route requires the entitlement, while reads keep the documented header-credential read parity.

When billing is enabled (`billingEnabled()` — at least one payment provider configured), the org must have a **live** subscription: the row exists, is not soft-deleted, its dunning grace window (if any) has not lapsed, and it is not more than 24 hours past `cancelAt`. Otherwise the request returns `401`. A subscription without the API entitlement (for example **Starter**) returns **`402`** from the gated routes, including those GET reads, API-key creation, rotation, and the mutating analytics routes (v1.6.0 gated only `POST /public/v1/posts`, `GET /public/v1/social/:integration` and `PUT /public/v1/posts/:id/status`). Keys created while an org had the entitlement keep their record after a downgrade but get `402` on every route outside `/public/v1/analytics/*` — reads included — and on analytics mutations; revoking and listing them remains available.

## Rate limiting

Public v1 routes are rate-limited by `API_LIMIT` (default **600 requests/hour** per org). Sensitive endpoints carry tighter `@Throttle` overrides, for example:

- `POST /oauth/token` — 20/min
- `GET /public/v1/analytics/overview` — 60/min
- `POST /public/t` — 60/min

## Pagination

`GET /public/v1/posts` returns at most **100** posts per call (also the default page size). The response is always the paged shape `{ posts, cursor, nextCursor }`; pass the opaque `nextCursor` from the previous response to fetch the next page. `nextCursor` is the opaque keyset cursor and is `null` on the last page. `cursor` is the legacy numeric offset for the next page, is `null` on the last page, and is also `null` on any page fetched with `nextCursor` (do not mix the two pagination styles). Legacy callers can keep sending the numeric `cursor` and advancing it by the page size. Channel-less drafts (posts with no integration) are omitted.

A post with a release URL also carries `releaseURLs`, the URL of every destination it published to (several entries for a post to several subreddits, one entry for a single destination), and its `releaseURL` is the first of them. Use that array instead of splitting `releaseURL` on commas. A post without a release URL has no `releaseURLs` field, and its `releaseURL` is returned as stored.

| Param | Description |
|-------|-------------|
| `?limit=` | 1–100; defaults to 100, hard-capped at 100. |
| `?nextCursor=` | Opaque keyset cursor returned as `nextCursor` by the previous page. |
| `?cursor=` | Legacy numeric offset returned as `cursor` by the previous page. Offsets up to 10,000 are accepted; larger offsets return `400`. |

## Idempotency

Mutating v1 endpoints accept an optional **`Idempotency-Key`** header. Repeating the same key within **24 hours** replays the first successful response instead of re-running the mutation; a failed response (4xx/5xx) is not stored, so a retry with the same key runs again. Keys are scoped per-org, so the same string from a different org is independent. Supported on:

- `POST /public/v1/posts`
- `POST /public/v1/upload`
- `POST /public/v1/upload-from-url`
- `DELETE /public/v1/posts/:id`
- `DELETE /public/v1/posts/group/:group`
- `DELETE /public/v1/integrations/:id`

Only successful (2xx/3xx) responses are replayed. A failed request (4xx/5xx) leaves the key free, so a retry with the same key runs again. A retry that arrives while the first request is still running waits for the first request and replays its completed response; if the first request is still running after 30 seconds, the retry returns `409`. If the client disconnects, the claim is kept and the response is still cached for a later retry. If the server stops while handling a request, the key is usable again after 15 minutes. Reusing a key with a different request body returns `409`. If Redis is unavailable the header is ignored and the request proceeds normally. On `POST /public/v1/posts`, keys longer than 200 characters return `400`; on the other supported routes, keys longer than 256 characters return `400`.

## Posts

Base: `/public/v1`

| Method | Path | Purpose |
|--------|------|---------|
| POST | `/public/v1/posts` | Create a post |
| GET | `/public/v1/posts` | List posts |
| DELETE | `/public/v1/posts/:id` | Delete a post by post ID (resolves group) |
| DELETE | `/public/v1/posts/group/:group` | Delete a post by group ID |
| PUT | `/public/v1/posts/:id/status` | Change post status |
| PUT | `/public/v1/posts/:id/release-id` | Update external release ID |
| GET | `/public/v1/posts/:id/missing` | Get missing content to fill for a post |
| GET | `/public/v1/find-slot/:id` | Find next free posting time slot |

Creating or scheduling a post validates that every referenced channel is connected and does not need reauthentication. Drafts are allowed on disabled channels so they can be reconnected before promotion.

`POST /public/v1/posts` and `PUT /public/v1/posts/:id/status` are gated on `api:create` and `posts_per_month:create` billing policies, and `GET /public/v1/social/:integration` on `api:create` and `channel:create` (a `?refresh=` of an existing channel is not counted), for every credential type, including API keys and OAuth tokens. A denied policy returns `402`. Every other route on this controller (`GET /posts`, uploads, media generation, notifications, and integration reads/writes) is gated on `api:create`.

## Media

Base: `/public/v1`

| Method | Path | Purpose |
|--------|------|---------|
| POST | `/public/v1/upload` | Upload a media file (`multipart/form-data`, field `file`) |
| POST | `/public/v1/upload-from-url` | Import media from a URL |
| POST | `/public/v1/generate-video` | Generate AI video |
| GET | `/public/v1/generate-video/:id` | Poll an async video generation job |
| POST | `/public/v1/video/function` | Call a provider tool, currently only `loadVoices` |

`POST /public/v1/generate-video` accepts `type` (`text-to-video`, `image-to-video`, `video-to-video`), the required `output` orientation (`vertical` or `horizontal`), and provider params in `customParams`. Any other `type` value is rejected with `400` before a provider is invoked. Both the POST and the polling GET return the same shape: `{ id, status, artifactUrl, provider, error, outputOrientationApplied }`.

- If the artifact is returned synchronously, `id` is `null`, `status` is `completed`, and `artifactUrl` is the URL.
- If a job is queued, `id` is the job id and `status` is `pending`; poll `GET /public/v1/generate-video/:id` with it. The poll normalizes any non-terminal provider status to `pending`.
- Terminal statuses are `completed` (with `artifactUrl`) and `failed` (with `error` set to the failure reason).
- `image-to-video` requires `customParams.imageUrl`, and `video-to-video` requires `customParams.videoUrl`. A request missing its matching source URL is rejected with `400` before a provider is invoked.
- `outputOrientationApplied` is `boolean | null` and reports whether the selected provider and model honoured `output`. It is `true` only when the request was mapped to an aspect/size parameter, `false` when the output frame cannot be changed, and `null` only for legacy jobs created before orientation tracking was recorded. `null` is distinct from `false`, which means the provider/model could not apply the requested frame:
  - **Fixed-frame providers** — **D-ID** (the talking-avatar source image fixes the output geometry), **Tavus** (the replica/source frame), **Higgsfield** (DoP and Speak follow the source image), **Stability AI image-to-video** (the output follows the source frame), **Reel.Farm** (slideshow geometry is a local conversion setting, not a generation input), and **MiniMax** (the video API exposes no aspect/size parameter).
  - **Models or operations without an aspect parameter** — image-to-video on Kling, fal, Wan and Qwen (the source frame fixes the output), and Replicate, ElevenLabs or fal models whose schema does not declare `aspect_ratio`. A Replicate model can also declare `aspect_ratio` for text-to-video while its image-to-video entry omits it or documents that the field is ignored once a source image is supplied (for example `kwaivgi/kling-v2.5-turbo-pro` and `bytedance/seedance-1-pro`); those requests report `false` and send no `aspect_ratio`.

## Integrations

Base: `/public/v1`

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/public/v1/integrations` | List connected integrations |
| DELETE | `/public/v1/integrations/:id` | Delete a channel integration |
| GET | `/public/v1/integration-settings/:id` | Get integration rules, max length, settings schema, tools |
| GET | `/public/v1/social/:integration` | Start a channel connection: the OAuth URL, or the connect state for direct providers |
| POST | `/public/v1/integration-trigger/:id` | Trigger a dynamic provider tool |
| GET | `/public/v1/is-connected` | Check whether the org has at least one active integration (not deleted, not disabled, finished connecting, and not needing reauthentication) |

`GET /public/v1/social/:integration` requires an explicit provider version:

- Pass `providerId@version` as the path param (e.g. `x@v1`).
- Or pass `?version=v1` with a bare provider id.
- A bare id without a version is rejected.
- An unknown or retired version returns `404` or `410`.

Direct-credential providers (for example Bluesky) have no developer app, so this endpoint doesn't need org or environment app credentials for them. For these providers `url` is not a link: it is the connect `state`, which the dashboard's credential form submits with the account credentials. A provider that needs app credentials and has none returns `409` with `reason: "not_configured"`.

## Analytics

Base: `/public/v1/analytics`

The **full** analytics surface is public — the same routes serve API-key/OAuth clients (throttled 60/min per route; their granting user's RBAC permissions apply, reads retain throttled entitlement-waived parity, and every mutating route requires the API plan entitlement, so a Starter credential gets `402` on mutations) and the dashboard (session cookie, RBAC + route billing policies enforced, not API-entitlement-gated on this surface, `x-csrf-token` required on mutations). Every analytics operation declares both the `api-key` and `bearer` security schemes in the generated OpenAPI document, so generated clients send credentials instead of defaulting to unauthenticated requests. See [Analytics API](./analytics-api.md) for parameters and response details.

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/public/v1/analytics/overview` | Org overview with optional date range |
| GET | `/public/v1/analytics/channel/:integrationId` | Single channel analytics |
| GET | `/public/v1/analytics/channel/:integrationId/metric/:metric` | Specific metric for a channel |
| GET | `/public/v1/analytics/campaign/:id` | Campaign-scoped analytics |
| GET | `/public/v1/analytics/posts` | Paginated post list with metrics |
| GET | `/public/v1/analytics/post/:postId` | Single post detail |
| GET | `/public/v1/analytics/metric/:metric` | Metric detail across date range |
| GET | `/public/v1/analytics/day` | Day-level detail |
| GET | `/public/v1/analytics/best-time` | Best-time-to-post heatmap |
| GET | `/public/v1/analytics/recommendations` | AI-powered recommendations |
| GET | `/public/v1/analytics/health` | Data-health panel |
| POST | `/public/v1/analytics/refresh/:integrationId` | On-demand live channel refresh (6/hour) |
| GET | `/public/v1/analytics/content-insights` | Content-attribute intelligence |
| POST | `/public/v1/analytics/narrate` | LLM-narrated summary |
| GET | `/public/v1/analytics/export` | CSV/JSON export |
| GET | `/public/v1/analytics/anomalies` | Detected anomalies for the org |
| POST | `/public/v1/analytics/anomalies/:id/dismiss` | Dismiss an anomaly |
| GET/POST/PUT/DELETE | `/public/v1/analytics/alert-rules*` | User-defined alert rules CRUD |
| GET/POST/DELETE | `/public/v1/analytics/share` | Org public share-link management |
| GET/POST/PUT/DELETE | `/public/v1/analytics/watchlist*` | Watched accounts CRUD + `/:id/series` |
| GET | `/public/v1/analytics/shortlinks` | Short-link aggregate stats |
| GET | `/public/v1/analytics/shortlinks/timeseries` | Short-link click time series |

`GET /public/v1/analytics/overview` validates `from`/`to`, requires `to >= from`, and caps the window at 400 days.

## Notifications

Base: `/public/v1`

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/public/v1/notifications` | Get paginated org notifications |

## Compatibility public routes

Base: `/public`

| Method | Path | Auth | Purpose |
|--------|------|------|---------|
| POST | `/public/t` | None | Track analytics/behaviour event |
| POST | `/public/modify-subscription` | Provisioning JWT | Modify subscription billing (dedicated `ENTERPRISE_PROVISIONING_SECRET`, `purpose: 'enterprise-provision'`) |
| GET | `/public/stream` | None | Proxy-stream an external MP4 (SSRF-safe) |
| GET | `/public/integrations/list` | None | Anonymous integrations catalogue (see below) |

### Token-scoped design previews

Designer client sharing uses a separate capability-token surface, not an API key or OAuth scope:
`GET /public/design-share/:token` returns only preview metadata;
`GET /public/design-share/:token/preview/:outputIndex/:pageNumber` returns a no-store rendered PNG;
`POST /public/design-share/:token/comments` and `/approve` accept bounded feedback and first approval
when the active, unexpired share permits them. These routes never return the editable DesignerDoc.
See [Designer](./designer.md) and [Security](../operations-guide/security.md#design-sharing).

### Token-scoped client calendars

Client calendar sharing (`CalendarShare`, managed by members with `posts:update` through
`GET`/`PUT`/`DELETE /calendar-share`) uses the same capability-token pattern:
`GET /public/calendar-share/:token?startDate=&endDate=` returns the shared campaign, brand or
whole-organization posts for a range of at most 92 days (60/min). Each post carries an opaque
per-token `reference` instead of its id. When the share has `approvalsEnabled`,
`POST /public/calendar-share/:token/posts/:reference/approve` (`{ name }`) and
`/request-changes` (`{ name, note? }`) record a client decision on a pending campaign draft
(10/min each). Responses are `Cache-Control: private, no-store`.

### Integrations catalogue

`GET /public/integrations/list[?domain=<social|comms|ai|media|storage|shortlink|vpn>]` is the
source of truth for "what does Postmill integrate with": every registered provider in the seven
product-facing domains, with counts, capability flags, descriptions, website and an absolute icon
URL. The marketing site reads it instead of hardcoding provider tables. No session, API key or
CSRF token is involved; the response is `Cache-Control: public, max-age=300,
stale-while-revalidate=3600` with a weak ETag and `Access-Control-Allow-Origin: *`, so it can be
fetched from any origin (without credentials). Throttled at 120 requests/minute per IP.

```json
{
  "generatedAt": "2026-09-15T16:28:31.012Z",
  "total": 166,
  "domains": [
    {
      "id": "social",
      "label": "Channels",
      "count": 45,
      "capabilityKeys": ["analytics", "comments", "firstComment", "video", "..."],
      "providers": [
        {
          "id": "x",
          "domain": "social",
          "name": "X",
          "description": { "en": "X (formerly Twitter) — real-time public posting and conversation." },
          "website": "https://x.com",
          "icon": "https://app.postmill.ai/icons/platforms/x.png",
          "capabilities": ["analytics", "comments", "firstComment", "poll", "video", "linkPreview", "refreshToken", "watchlist"],
          "maxMedia": 4,
          "beta": false,
          "featured": false,
          "editor": "normal",
          "authType": "oauth1",
          "selfHosted": false,
          "web3": false,
          "chromeExtension": false,
          "comments": { "read": true, "reply": true, "like": true },
          "mentions": true,
          "autoPlugs": true
        }
      ]
    }
  ]
}
```

- `capabilities` lists the keys that are `true` in the provider's manifest capability object; each
  domain's `capabilityKeys` is the union in first-seen order (a ready-made matrix legend).
- `id` is the kernel `providerId` (storage ids are lower-snake, e.g. `backblaze_b2`).
- `kind` (`direct` | `hub` | `action`) is set for AI/media providers, `storageKind`
  (`built-in` | `proprietary` | `s3-compatible`) for storage, `mediaCategories` for media; the
  `editor` … `autoPlugs` block is channels-only.
- `beta` mirrors the in-app Beta badge (built without live-key verification); `featured` /
  `featuredSortOrder` are the super-admin curated flags.
- Icons: channels and comms apps point at the frontend's `/icons/platforms/<id>.png` set (YouTube
  is `.svg`); every other domain points at `/icons/providers/<id>.svg`, exported from the app's
  `ProviderIcon` glyph map by `node tools/icons/export-provider-icons.mjs` (a backend spec fails
  CI when a registered provider has no file).
- Deliberately **not** included: provider versions, status, credential fields, setup notes and
  sunset dates — anything that fingerprints the deployment's exact release. That detail stays on
  the authenticated `GET /providers/catalog`. The `auth`, `email`, `contentpack` and `payments` domains
  are deployment plumbing and are not listed.

## Internal integrations API

These routes sit under `/integrations` and are authenticated via cookie session. Mutating routes require CSRF protection and the appropriate RBAC permission.

### Integration management

| Method | Path | Permission | Purpose |
|--------|------|------------|---------|
| POST | `/integrations/provider/:id/connect` | `channels:create` | Save a provider page after two-step auth |
| GET | `/integrations/:identifier/internal-plugs` | — | Get internal plug definitions for a provider |
| GET | `/integrations/list` | — | Full integration list with capabilities |
| POST | `/integrations/:id/settings` | `channels:update` | Update provider additional settings |
| POST | `/integrations/:id/nickname` | `channels:update` | Set nickname and/or avatar |
| GET | `/integrations/social/:integration` | `channels:create` | Generate OAuth authorization URL |
| POST | `/integrations/social/:integration/credentials` | `channels:create` | Stage custom-field or browser-extension connect credentials under the OAuth `state` (request body), so they never travel in the callback URL |
| POST | `/integrations/:id/time` | `channels:update` | Configure posting time slots |
| POST | `/integrations/mentions` | `channels:update` | Search @mentions across providers |
| POST | `/integrations/function` | `channels:update` | Call a dynamic provider function |
| POST | `/integrations/disable` | `channels:update` | Disable a channel |
| POST | `/integrations/enable` | `channels:update` | Enable a channel |
| DELETE | `/integrations/` | `channels:delete` | Delete a channel |

`GET /integrations/social/:integration` accepts `?campaign=<uuid>` to auto-tag a newly connected channel onto that campaign.

### Plugs

| Method | Path | Permission | Purpose |
|--------|------|------------|---------|
| GET | `/integrations/plug/list` | — | List all available plug definitions |
| GET | `/integrations/:id/plugs` | — | Get plugs configured for an integration |
| POST | `/integrations/:id/plugs` | `channels:create` | Create or update plug configuration |
| PUT | `/integrations/plugs/:id/activate` | `channels:update` | Toggle plug active/inactive |

### Provider-specific

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/integrations/telegram/updates` | Poll Telegram bot for connect message |
| POST | `/integrations/moltbook/register` | Register a Moltbook agent |
| POST | `/integrations/moltbook/status` | Check Moltbook agent claim status (`apiKey` in the JSON body; needs `channels:create`) |

## No-auth integration endpoints

Base: `/integrations`

Used during OAuth callbacks and public provider-page connection.

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/integrations/` | All integration definitions (provider registry) |
| POST | `/integrations/social-connect/:integration` | OAuth callback handler |
| POST | `/integrations/public/provider/:id/connect` | Save provider page (public, state-gated) |
| POST | `/integrations/extension-refresh` | Refresh Chrome extension cookies |

## Errors

Common status codes:

- `400` — Validation error, missing fields, or malformed dates.
- `401` — Missing or invalid API key/OAuth token, or no live subscription.
- `402` — Plan lacks the API entitlement (including public v1 GET/read routes outside `/public/v1/analytics/*`, so existing Starter API keys/OAuth tokens are refused there too).
- `403` — Insufficient OAuth scope or granting member's RBAC permission (applies to API-key and OAuth calls on permission-gated routes).
- `404` — Unknown resource.
- `409` — Idempotency conflict.
- `410` — Requested provider version has been retired.
- `429` — Rate limit exceeded.

> Verified against v2.0.0
