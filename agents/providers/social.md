# Adding a social channel provider

End-to-end recipe for adding a new social posting channel (`social` domain) to the provider framework: adapter package under `libraries/providers/<id>`, kernel registration, capabilities matrix, settings DTO, frontend composer component, and tests. Reference implementations: `libraries/providers/tumblr` (OAuth2) and `libraries/providers/pixelfed` (customFields/instance + token). Shared framework steps (workspace package wiring, metadata, kernel registration) are in `agents/providers/overview.md` — this file covers only the social-specific parts.

## 1. Provider contract

The adapter is a class that `extends SocialAbstract implements SocialProvider`, both imported from `@postmill-ai/provider-kernel`.

- Interface: `libraries/providers/kernel/src/domains/social-provider.ts` (`SocialProvider`, line 192) — composes `IAuthenticator` + `ISocialMediaIntegration` + `ISocialMediaComments`.
- Base class: `libraries/providers/kernel/src/domains/social-base.ts` (`SocialAbstract`, line 96) — provides `this.fetch()`, `runInConcurrent`, `checkScopes`, default `checkValidity`/`handleErrors`/`commentsCapabilities`.

Required members (enforced by the conformance gate, `kernel/src/__tests__/all-providers.conformance.spec.ts:22` — social requires `post`, `generateAuthUrl`, `authenticate`, `maxLength`, `checkValidity`):

| Member | Type | Meaning |
|---|---|---|
| `identifier` | `string` | Stable machine id, e.g. `'tumblr'`. Used as the key in `PROVIDER_CAPABILITIES`, the settings union, the frontend `Providers` array, and the icon filename. |
| `name` | `string` | Display name, e.g. `'Tumblr'`. |
| `editor` | `'none' \| 'normal' \| 'markdown' \| 'html'` | Composer editor flavour. `'normal'` = plain text; pick `'html'` only if the platform renders raw HTML (tumblr uses `'normal'` because NPF rejects raw tags). |
| `scopes` | `string[]` | OAuth scopes requested in `generateAuthUrl`; empty for customFields providers. |
| `isBetweenSteps` | `boolean` | `true` = two-step connect (user picks a page/company after OAuth, e.g. `linkedin-page`). `false` for direct connect. |
| `maxConcurrentJob` | `number` | Publish-pool concurrency for this channel (base default 1; tumblr/pixelfed use 3). |
| `maxLength(additionalSettings?)` | `() => number` | Max message characters. |
| `checkValidity(posts, settings, additionalSettings)` | `Promise<string \| true>` | Server-side media validation; `posts[0]` is the main post's media, subsequent entries are comments' media. Return an error string or `true`. |
| `generateAuthUrl(clientInformation?)` | `Promise<GenerateAuthUrlResponse>` | `{ url, codeVerifier, state }`. |
| `authenticate(params, clientInformation?)` | `Promise<AuthTokenDetails \| string>` | Exchange the code; returning a string surfaces it as an error message. |
| `refreshToken(refreshToken, clientInformation?)` | `Promise<AuthTokenDetails>` | Return a stub with empty strings when the platform has no refresh flow. |
| `post(id, accessToken, postDetails, integration, clientInformation?)` | `Promise<PostResponse[]>` | Publish. |

Optional flags on `SocialProvider`: `toolTip`, `refreshWait`, `refreshCron`, `convertToJPEG`, `stripLinks()`, `oneTimeToken`, `isWeb3`, `isChromeExtension`, `externalUrl()`, `mention()`/`mentionFormat()`, `fetchPageInformation()`, `analytics()`/`postAnalytics()`, `deletePost()`, `changeNickname()`/`changeProfilePicture()`/`missing()`, `listPublishedPosts()`, `reConnect()`, `dto`.

`listPublishedPosts(id, accessToken, since, limit, integration, clientInformation?)` returns `SocialPublishedPost[]` (`id`, `url`, `text`, `publishedAt`, `media`) for the connect-time import. It is conditionally bridged, so unsupported providers stay undefined and are skipped. X, Threads, Mastodon, and Bluesky implement it using their existing credentials; imports are capped at 30 days / 50 posts and persist provider-hosted media/thumbnail URLs without downloading media. Do not add OAuth scopes for this capability.

Optional `setupDescriptor?: ChannelSetupDescriptor` (declared on `SocialAbstract` and `SocialProvider`, kernel `social-provider.ts`; bridged via `social-bridge.ts`): beginner-friendly metadata for the per-tenant "Add channel" config form — `authType` (`'oauth1' | 'oauth2' | 'token' | 'direct'`; every social adapter declares one — completeness and authType/flow consistency are grep-guarded in `kernel/src/__tests__/channel-setup-descriptors.spec.ts`), provider-terminology `credentialFields` (mapped onto the unchanged `clientId`/`clientSecret` DTO; an extra key marked `optional: true` — e.g. Meta FBfB `configId` — is folded into the DTO's `additionalConfig` JSON and persisted on the org config's encrypted `additionalConfig` column, then surfaced on `ClientInformation` by `OrgProviderConfigManager.#buildClientInfo` (currently `botToken`→`token`, `configId`→`configId`; token-only channels identified by `isTokenOnlyChannel` in `channel-env-credentials.ts` resolve their sole token from `clientId` without requiring a `clientSecret`, and id-only OAuth channels identified by `isIdOnlyChannel` resolve their stored `clientId` without requiring a `clientSecret`); empty values are never persisted), `portalUrl`/`portalLabel`, `callbackInstructions` (oauth types only), and 3–5 `setupSteps`. Semantics: oauth1/oauth2 = BYO developer app + callback registration; `token` = user/portal-issued credential(s) on the org config with no callback (telegram, wrapcast); `direct` = no developer app — connect happens in the composer flow (customFields, `externalUrl` dynamic registration, extension cookies, or agent claim) and the form shows guidance only. Add Channel only offers token providers that also have their own composer flow (`isWeb3`, custom fields, external URL or extension cookies); a token-only channel such as LINE is configured in Settings → Channels, and Add Channel links users there instead of starting a broken connect. `IntegrationManager.getSocialProviderCatalog()` exposes it as `setup` plus a computed default `callbackUrl` (`${FRONTEND_URL}/integrations/social/<identifier>`, trailing slash stripped) — descriptors must NOT hardcode the callback URL, and an org-level `redirectUri` override still wins at connect time. Reference implementations: `libraries/providers/x` (OAuth 1.0a), `threads` (oauth2), `telegram` (token), `bluesky`/`mastodon` (direct).

### Analytics time-series contract

Channel `analytics()` returns `{ label, data: [{ total, date }] }[]`. Every `date` must be the day that value belongs to: channel flow metrics are summed per day (`aggregateSnapshots`, `buildFilledDayMap`) and weekly compaction sums the daily rows. Never emit a multi-day range total or a lifetime counter on `today`/`until` — split lifetime counters by the post/video creation day, or query total-value-only APIs one day at a time (Instagram/Threads). Channel snapshots are the converse of post `postAnalytics()` values, which are cumulative lifetime levels and are differenced at read time. Adapters that must issue one upstream request per day set `analyticsMaxWindowDays` (e.g. Instagram = 30), accept the optional `AnalyticsWindowOptions` `offsetDays` to fetch an older slice, and return already-collected partial results on non-auth failures (auth failures still throw `RefreshTokenError`); backfills then loop bounded durable Inngest steps and persist each window. When an adapter stops at a pagination cap while another page still exists (X timeline depth, TikTok video-list pages), it must return `incompleteAnalytics(reason)` (an `AnalyticsDataList` with `complete: false`) instead of a full or zero-filled window. Snapshot collection and backfill skip persisting incomplete results, backfill returns no `nextOffsetDays` for that window, and `IntegrationService.checkAnalytics` rejects them while leaving the success cache untouched.

### Auth models

- **OAuth2** (tumblr): implement `generateAuthUrl` (build the authorize URL from `clientInformation?.client_id`, `this.scopes`, and a redirect URI `${process.env.FRONTEND_URL}/integrations/social/<identifier>`), `authenticate` (exchange code → tokens, fetch profile, return `AuthTokenDetails`), `refreshToken`.
- **customFields / API-key / instance** (pixelfed): implement `customFields()` returning `{ key, label, defaultValue?, validation, type: 'text'|'password' }[]`. The connect UI POSTs the field values to `POST /integrations/social/<identifier>/credentials`; the server validates them against the descriptor and stores the UTF-8 base64 payload server-side under the one-time OAuth state. The callback then carries only the opaque state as `code` (never the credentials), and `authenticate` still receives the familiar base64 payload to decode. Browser-extension cookie connects use the same staging endpoint. Per-integration field values are stored encrypted on `Integration.customInstanceDetails` — pixelfed reads them via `AuthService.fixedDecryption(integration.customInstanceDetails!)` (from `@postmill-ai/helpers/auth/auth.service`).
- **Dynamic per-instance client registration** (`externalUrl`, mastodon): for federated/variable-host channels where OAuth apps are per-instance. Implement `externalUrl(url)` returning `{ client_id, client_secret }` — register the app on the user-supplied instance (e.g. Mastodon's `POST {instance}/api/v1/apps`). Rules:
  - Normalize/validate the URL with `normalizeExternalInstanceUrl` (kernel `domains/social-external-url.ts`): https only, bare host, no path/query/credentials. `IntegrationManager.generateAuthUrl` normalizes before calling the hook and merges the result (`{ ...clientInformation, client_id, client_secret, instanceUrl }`, dynamic wins) into `generateAuthUrl`, stashing the same blob in Redis `external:<state>`.
  - The outbound registration call is user-influenced HTTP — route it through the kernel `safeFetch` port (never bare `fetch`).
  - The callback (`no.auth.integrations.controller.ts`) merges the stashed blob over static client info for `authenticate` and persists it encrypted on `Integration.customInstanceDetails`; adapters must resolve the per-integration instance from that blob (decrypt-on-read, like pixelfed) in `post`/`comment`/comment-read methods. Reference: `kernel/src/domains/social-families/mastodon-base.ts` (`externalUrl`, `resolveInstanceUrl`).
- **Two-step** (`isBetweenSteps = true`): after OAuth the user selects a target — Facebook/Instagram family exposes `pages(token)` (`kernel/src/domains/social-families/instagram-base.ts:490`), LinkedIn Page exposes `companies(accessToken)` (`libraries/providers/linkedin-page/src/v1/social.adapter.ts:141`), then `reConnect(id, requiredId, accessToken)` binds the chosen target and `fetchPageInformation()` resolves its details.

**Never share an OAuth SDK client across calls.** SDK clients such as `google-auth-library`'s `OAuth2Client` store the active credentials on the client instance, and their request helpers read them back at request time; a module-level or cached client lets a concurrent channel `setCredentials` overwrite another channel's token mid-request (see KAN-1082, where `videos.insert` could upload through the wrong channel). Build one client per operation, bind it to that operation's access token and `clientInformation`, and never store it in module scope or on the adapter.

**OAuth `state` rule:** always `const state = makeOauthState();` (from `@postmill-ai/provider-kernel`, `kernel/src/domains/social-make-id.ts`). The state doubles as the CSRF token / Redis capability key and must be ≥128-bit. `kernel/src/__tests__/oauth-state.guard.spec.ts` grep-guards every `social.adapter.ts` and family base: any `const state|nonce = …` must be `makeOauthState()` or `makeId(>=32)`; inline `makeId(n)` state with `n < 32` also fails.

**Expected authorization failures are not application exceptions.** Provider-explained rejection, missing scopes, invalid client credentials, and recognized user cancellation must return a useful user-facing reason and sanitized operator log context (provider, organization ID, and provider-configuration ID where available), without a Sentry exception. Both Meta provider ids (`instagram-standalone` and Facebook-login `instagram`) map structured Graph error bodies through `instagramOAuthErrorDetail`; publishing-time `handleErrors` classification is unchanged. `NotEnoughScopesFilter` marks these handled responses with HTTP 409 and `code: CHANNEL_AUTHORIZATION_REJECTED`; `ContinueIntegration` uses that explicit code rather than suppressing all 4xx responses. Opaque `Authentication failed` results, unexpected HTTP responses, non-cancellation OAuth error callbacks, unexplained callbacks, network failures, and application exceptions still go to Sentry. Never log or return authorization codes, state, tokens, secrets, or request bodies.

## 2. PostDetails / PostResponse shapes

Defined in `kernel/src/domains/social-provider.ts`:

```ts
export type PostDetails<T = any> = {
  id: string;                    // DB internal id — echo it back in PostResponse.id
  message: string;
  settings: T;                   // the provider's settings DTO (section 5)
  media?: MediaContent[];        // { type: 'image'|'video', path, url?, alt?, thumbnail?, thumbnailTimestamp? }
                                 // url is the public media URL for platforms that fetch it; path may be a local file
  poll?: PollDetails;            // { options: string[], duration: number /* hours */ }
  firstComment?: string;
  publishedAt?: string;          // stable ISO publish time for this occurrence; derive signed/hashed ids from it
};

export type PostResponse = {
  id: string;         // == PostDetails.id
  postId: string;     // platform-side post id (the primary/final object)
  releaseURL: string; // public URL of the published post
  status: string;     // e.g. 'completed', or 'outcome_unknown'
  error?: string;     // provider rejection reason when status is error/failed, or outcome_unknown detail
  settings?: Record<string, any>; // provider-resolved settings persisted with the post
  // Every other platform object created by this publish, when one local post
  // fans out to more than one remote object (e.g. a multi-media story).
  additionalReleases?: Array<{ postId: string; releaseURL?: string | null }>;
};
```

`status: 'outcome_unknown'` (`SOCIAL_POST_STATUS_OUTCOME_UNKNOWN` in the kernel) means the provider accepted a write that may already be live but could not confirm its platform id. The publish pipeline must not reject it as `error`/`failed`: it marks the post `ERROR` for review with a verification message and calls `notifyPostPublishOutcomeUnknown` (no `post.failed` webhook, no duplicate-inviting retry). If some fan-out targets did resolve, their ids/links stay in `postId`/`releaseURL`, are preserved for reconciliation, and the outcome-unknown review notice names each resolved destination with its release URL.

A provider that publishes one logical post to several destinations (Reddit subreddits, Lemmy communities, Farcaster channels) may join both `postId` and `releaseURL` with commas, as Reddit/Lemmy/Warpcast do. Consumers must split `releaseURL` with `splitReleaseUrls()` from `@postmill-ai/helpers/utils/release.urls` rather than opening the whole string as one link; `splitReleaseIds()` in the kernel covers the matching `releaseId`/`postId` case.

`postDetails` is an array: index 0 is the main post; extra entries appear only for threaded/commented posts. Media paths may be relative (`uploads/x.png`) or absolute URLs — download them with `safeFetch(m.path)` (never bare `fetch`). When a provider publishes multiple remote objects for one local post, return each extra object in `additionalReleases`; Postmill persists the list and deletes every entry before soft-deleting the local group.

**Classify media by filename, not by the whole URL string.** Use `hasExtension(m.path, 'mp4')` from `@postmill-ai/helpers/utils/has.extension`; it ignores the query string, so a cached CDN URL like `https://host/clip.mp4?x=1` is a video. Never `endsWith('.mp4')`/`indexOf('mp4')` on the path, and strip the query string before MIME lookups (`stripUrlQuery(m.path)`), otherwise `mime-types` returns `false` for the same URL. Post-media validation (`ValidUrlExtension`) cuts the path at the first `?` the same way, and neither cuts at `#` (validation rejects `clip.mp4#t=2`), so a post that passes validation is classified the same at publish time.

`publishedAt` is the stable publish time for the current occurrence (for a repeat post, the occurrence's time, not the original row's `publishDate`). A provider whose platform id is derived from the payload (Nostr signs `created_at` into the event id) must build it from `publishedAt` rather than the wall clock: an Inngest retry then re-sends the identical event, so relays/APIs that already accepted the first attempt dedupe it instead of creating a duplicate.

## 3. Package layout and module export

One workspace package per provider, `@postmill-ai/provider-<id>`, `main: "src/index.ts"`, dependency only on `@postmill-ai/provider-kernel` (see `libraries/providers/tumblr/package.json`):

```
libraries/providers/<id>/
  package.json
  src/index.ts                 # export * from './v1'; default-exports [<id>SocialModule]
  src/v1/index.ts              # export { <id>SocialModule, <Id>Provider } from './social.adapter'
  src/v1/metadata.ts           # ProviderMetadata
  src/v1/social.adapter.ts     # adapter class + module export
```

The kernel module export wraps the singleton adapter in `SocialProviderKernelAdapter` (`kernel/src/domains/social-bridge.ts`), which maps `ProviderRuntimeContext` credentials onto the legacy `ClientInformation` shape and conditionally exposes optional capabilities:

```ts
// tail of src/v1/social.adapter.ts (exact tumblr pattern)
import {
  ProviderModule, SocialProviderKernelAdapter, PROVIDER_CAPABILITIES,
} from '@postmill-ai/provider-kernel';

const __adapter = new TumblrProvider();

export const tumblrSocialModule: ProviderModule<any, any> = {
  metadata: providerMetadata,
  manifest: {
    domain: 'social',
    providerId: __adapter.identifier,
    version: 'v1',
    displayName: __adapter.name,
    status: 'active',
    credentialFields: [],
    capabilities: (PROVIDER_CAPABILITIES as any)[__adapter.identifier] || {},
  },
  create: (ctx) => new SocialProviderKernelAdapter(__adapter, ctx),
};
```

Register the package in `apps/backend/src/providers.generated.ts` (committed, alphabetically sorted; no generator script — add the `import <id>Modules from '@postmill-ai/provider-<id>'` line and the `...<id>Modules,` spread by hand). Boot wiring is `apps/backend/src/providers.bootstrap.ts` (`ProvidersBootstrap`).

**API-family bases** (`kernel/src/domains/social-families/`): if the platform speaks the Mastodon, Instagram/Facebook-Graph, or LinkedIn API, extend `MastodonProvider` (`mastodon-base.ts:19`), `InstagramProvider` (`instagram-base.ts:33`), or `LinkedinProvider` (`linkedin-base.ts:32`) instead of `SocialAbstract` and override only the deltas (see `libraries/providers/mastodon/src/v1/social.adapter.ts`, which just re-exports the base, and `linkedin-page` which subclasses `LinkedinProvider`).

## 4. Capabilities matrix

Add an entry keyed by `identifier` to `PROVIDER_CAPABILITIES` in `kernel/src/domains/social-capabilities.ts` (`ProviderCapability`, line 1). This feeds the module manifest `capabilities` and the composer UI. If the adapter implements `SocialMediaIntegration.comment` for scheduled thread comments, also add its identifier to `SCHEDULED_COMMENT_PROVIDERS` in that file; the `comments` flag covers the separate comment-reading/reply surface and must not be used for scheduled-comment support.

`comment()` receives `lastCommentId`, the previous thread item's returned `postId` (undefined for the first follow-up and for First Comment, which go to the root post). LinkedIn and LinkedIn Page ignore it (`comment()` in `linkedin-base.ts`), so every follow-up comments on the root post. Discord uses it only to decide whether to open a thread on the root message. Every other adapter in `SCHEDULED_COMMENT_PROVIDERS` replies to it: X, Threads, Facebook, Instagram, Instagram Standalone, Bluesky, Mastodon, GoToSocial, Akkoma, Friendica, Misskey, Sharkey, Nostr, Pixelfed, Reddit, Lemmy, Discourse, VK, PeerTube, Slack, Telegram, Kick, Twitch, Warpcast, Whop, Skool and Moltbook. Instagram nests one level, so a reply to a reply lands under the top-level comment. PeerTube replies with `POST /videos/{id}/comments/{commentId}`. Discourse stores the post id, so it looks up the previous post's `post_number` (`GET /posts/{id}.json`) to send `reply_to_post_number`. Reddit and Lemmy pair their comma-joined comment ids with their comma-joined post ids by index and fall back to the root posts when the counts differ. If a multi-target `comment()` fan-out writes to an earlier target and a later target fails, throw `SocialPostPartialError` carrying the successful `PostResponse`s; the publish pipeline persists those ids/links and unfinished targets on the failed row and a retry resumes only the unfinished targets instead of commenting on the completed ones again.

| Field | Type | Meaning |
|---|---|---|
| `analytics` | `boolean` | Provider feeds the analytics surface (channel `analytics()` and/or post-level `postAnalytics()` — the flag cannot distinguish; see the `reddit` entry's comment). |
| `comments` | `boolean` | Channel supports the comments surface (implies `ISocialMediaComments` implementation). |
| `threadChildrenAreComments?` | `boolean` | Set when a scheduled child's stored id can't be polled as a post by comment sync or `postAnalytics`; its IDs are then excluded from both polling jobs. Leave unset for children that stay pollable (for example X and Threads, and Facebook — `GET /{comment-id}/comments` returns replies to the scheduled comment). |
| `threadChildrenAreAnalyticsComments?` | `boolean` | Analytics-only exclusion: scheduled children are comment objects for `postAnalytics`, but comment sync must keep polling them because the stored comment id exposes replies. Set for `facebook` — `GET /{comment-id}/comments` returns replies to the scheduled comment. |
| `firstComment` | `boolean` | Composer offers "first comment" (`PostDetails.firstComment`). |
| `poll` | `boolean` | Supports `PostDetails.poll`. |
| `video` | `boolean` | Accepts `MediaContent.type === 'video'`. |
| `carousel` | `boolean` | Multi-image carousel posts. |
| `altText` | `boolean` | Forwards `MediaContent.alt` to the platform. |
| `maxMedia` | `number` | Max media items per post (`0` = text-only). |
| `linkPreview` | `boolean` | Platform renders link previews from URLs in the message. |
| `refreshToken` | `boolean` | Tokens expire and `refreshToken()` must work; `false` for static API keys (pixelfed) or non-expiring OAuth (mastodon). |
| `watchlist` | `boolean` | Eligible for the watchlist/ingestion surface. |
| `deletePost?` | `boolean` | Optional; absent = unavailable. Set `true` only with a working `deletePost()` adapter for root posts and replies. Drives the platform-deletion API and UI. |
| `richText?` | `boolean` | Optional; absent = supported. Set `false` only when the editor lacks link/bullet/heading constructs (telegram). |

## 4.5 Optional: published-post deletion

Implement `deletePost(id, accessToken, details, integration, clientInformation?)` only when the platform API can delete published content. `details` contains the local `id`, `releaseId`, optional `parentReleaseId`, parsed `settings`, and `releaseURL`; use the parent and settings for reply-specific endpoints. Handle compound release IDs and return `{ status: 'deleted' }` or `{ status: 'already_deleted' }` after an authoritative not-found response. Other failures must throw without exposing tokens or raw provider payloads. `runSocialDelete()` maps normal 404 responses and `splitReleaseIds()` handles comma-separated releases. Set `deletePost: true` in the same provider's capability entry; conformance rejects a flag/method mismatch.

Postmill's `PostDeletionService` resolves the integration's pinned provider version and calls every stored release before soft-deleting the local group. A multi-object publish must return `additionalReleases` so each platform object keeps its ID and link; deletion calls `deletePost()` once per stored release (primary `releaseId` plus `additionalReleases`). If a provider already fanned out to multiple objects before it retained their ids, deletion cannot recover the lost ids: delete the one stored release and return a `manual_cleanup_required` failure so the outcome is `partial` and the local group stays. Telegram albums predating compound release ids use the same path with `manual_cleanup_required_telegram`; never guess consecutive message ids because a busy chat can interleave other messages. Partial failures remain local for retry, so adapter idempotency is required. Do not claim deletion for redaction, deletion requests, unsend-resistant campaigns, or unavailable APIs.

## 5. Settings DTO

`PostDetails.settings` is validated by a class-validator DTO. Canonical location: `libraries/providers/kernel/src/domains/social-dtos/<id>.dto.ts`, re-exported through the shim `libraries/nestjs-libraries/src/dtos/posts/providers-settings/<id>.dto.ts`:

```ts
// libraries/nestjs-libraries/src/dtos/posts/providers-settings/<id>.dto.ts
export { <Id>Dto } from '@postmill-ai/provider-kernel/domains/social-dtos';
```

Register in `libraries/nestjs-libraries/src/dtos/posts/providers-settings/all.providers.settings.ts` — both places, lockstep:

- the `AllProvidersSettings` union: `| ProviderExtension<'<id>', <Id>Dto>` (line 29), and
- the `allProviders()` array: `{ value: <Id>Dto, name: '<id>' }` (line 69).

Providers with no settings use the literal `None` type in the union and `{ value: setEmpty, name: '<id>' }` in the array (tumblr/pixelfed pattern). Providers with a real DTO also set `dto = <Id>Dto` on the adapter class (e.g. `libraries/providers/reddit/src/v1/social.adapter.ts:42`).

How settings are validated and cleaned at create time (`POST /posts`):

- `Post.settings` (`create.post.dto.ts`) is checked by `ProviderSettingsConstraint`
  (`dtos/posts/provider.settings.constraint.ts`): a present `__type` must be a known
  provider identifier; a missing one is injected server-side. Unknown settings keys are
  NOT rejected by the pipe.
- `PostsService.mapTypeToPost` pins `settings.__type` to the integration's real
  `providerIdentifier` and runs `sanitizeProviderSettings`
  (`dtos/posts/providers-settings/sanitize.settings.ts`), which keeps only the keys the
  provider's DTO declares (derived from class-validator metadata), the cross-cutting keys
  `color` and `firstComment` (platform features stored in settings), and dynamic
  internal-plug keys (`plug-` prefix). Everything else is stripped before persistence —
  the composer's shared fields (first comment, thread finisher) leak foreign keys into
  every provider's form, so both the client (`high.order.provider.tsx` `getValues()`) and
  the server sanitize.
- Value validation still happens per provider in `PostsService.validatePosts` via the
  adapter's `dto`.

## 6. Optional: env OAuth mapping (click-connect)

To let the deployment operator ship a platform OAuth app via env vars, add a row to `CHANNEL_ENV_MAPPINGS` in `libraries/nestjs-libraries/src/integrations/channel-env-credentials.ts:24`:

```ts
{ identifier: '<id>', clientIdEnv: '<ID>_CLIENT_ID', clientSecretEnv: '<ID>_CLIENT_SECRET' },
```

`isTokenOnly: true` for token-only providers (telegram/line pattern — their BYO org configs store the token in `clientId` with no `clientSecret`, which `OrgProviderConfigManager` accepts via `isTokenOnlyChannel`); `clientSecretEnv` may be omitted for id-only PKCE providers (vk/whop pattern — their BYO org configs store only `clientId`, which `OrgProviderConfigManager` accepts via `isIdOnlyChannel`); `configIdEnv` carries a Meta FBfB Configuration ID (facebook/instagram pattern — the OAuth dialog then uses `config_id` instead of `scope`). Resolution order per connect call is the bound org credential set (explicit `providerConfigId`) → platform env app (`IntegrationManager.getClientInformation`, `libraries/nestjs-libraries/src/integrations/integration.manager.ts:361`) — two scopes only; the legacy global `ProviderConfiguration` DB table, its super-admin `/admin/channel-configs` endpoints, and the by-identifier "primary org config" fallback for unbound integrations were removed in v1.0.0. This mapping is channels-only — never add env fallbacks for AI/shortlink providers.

## 7. Optional: comments surface

Implement `ISocialMediaComments` (`social-provider.ts:147`) on the same adapter class:

- `commentsCapabilities` getter — override the `SocialAbstract` default `{ read: false, reply: false, like: false }` to declare what you implement.
- `readWindowDays` (optional, inside `commentsCapabilities`) — set it when the read API only exposes a bounded slice of history, counted back from now (X's Recent Search covers seven days, so the X adapter declares `readWindowDays: 7`). The sync service then never reconciles (soft-deletes) stored comments for a conversation published outside that window, because the response cannot be a complete snapshot. Omit it for APIs that expose the full conversation.
- `fetchComments(id, accessToken, postId, cursor, integration, clientInformation?, postSettings?)` → `{ comments: SocialCommentDTO[], nextCursor?, complete? }`.
- `createComment(id, accessToken, postId, message, integration, clientInformation?)` → `SocialCommentDTO | SocialCommentDTO[]` — top-level comment on the post itself. Return one DTO per created target when a compound release id fans out (e.g. Reddit multi-subreddit posts). If a later target fails after at least one comment is already live, throw `SocialCommentPartialError` with the created DTOs instead of discarding them — the service persists, dispatches, and records every created target and then surfaces the partial failure. Implement it whenever the platform's root-comment endpoint differs from its reply endpoint; never pass the post id as `parentCommentId`.
- `replyToComment(id, accessToken, postId, parentCommentId, message, integration, clientInformation?, postSettings?, replyContext?)` → `SocialCommentDTO`. Send the reply to the chat that owns the comment. Telegram channels with a linked discussion group keep their comments in the group chat, so the service passes the stored parent comment's raw payload as `replyContext.parentCommentRaw`; read its `chat.id` and send there with the stored comment id, never to the channel. Sending to the channel id fails with "message to reply not found" or replies to an unrelated channel message. Return the platform's sent message as `raw`: when comments live in another chat, a bot never receives its own messages through the queue, so that payload is the only record of the chat a reply to this reply belongs in.

`postSettings` is the parsed settings stored on the post. Providers that need a platform conversation/container id can return updated `settings` from `post()`; the publish pipeline persists them alongside the release id.
- `likeComment(id, accessToken, postId, commentId, like, integration, clientInformation?)` → `{ liked, likeCount? }`.
  Report `liked: false` only after the platform confirms the like is removed, or reports that the account has no like. Never infer it from a truncated search.

`parentPlatformCommentId` identifies the platform comment a reply answers. **Leave it unset for a direct reply to the post** — the post has no comment row, so setting the post id there hides the reply from the thread view. Set it only when the parent is another comment returned by `fetchComments` (a reply to a reply). The thread view also tolerates legacy rows whose parent equals the post's release id and renders them at top level.

The bridge exposes these on the kernel capability only when present (presence-probing consumers check `!!provider.fetchComments` / `!!provider.fetchCommentUpdates`). Also set `comments: true` in `PROVIDER_CAPABILITIES` — the matrix flag advertises the comments inbox and is only valid when `commentsCapabilities.read` is `true`; a provider that posts replies but cannot read comments keeps `comments: false`.

Store the platform's id for the comment itself, never the parent post's id. LinkedIn rows created before v1.7.0 stored the parent `urn:li:share|ugcPost|activity` URN in the comment-id column; `isLegacyLinkedinCommentId()` in `social-legacy-comments.ts` identifies them so remote deletion skips the row when the channel's root is deleted in the same run and reports it as unsupported only when no live root remains. Before liking a legacy own reply, the comments service looks up the post's remote comments and requires one match by author and exact text; it likes that comment id, or refuses with `legacy_linkedin_comment_id` when no unique match exists, and never targets the parent post.

**Instagram comment likes are disabled.** Instagram's Comment object has no `likes` edge (Facebook Page comments do), so `commentsCapabilities.like` is `false` and no `likeComment` method is exposed. Re-enable only if Meta documents a supported comment-like endpoint.

**Dev.to likes and replies are disabled.** Forem's `POST /api/reactions` and `/api/reactions/toggle` are admin-only (`ReactionPolicy#api?`), and its comment payloads expose only the alphanumeric `id_code`, not the numeric comment id those endpoints require. There is also no public API route for creating comments (`POST /api/comments` returns 404; the internal `/comments` route needs a browser session), so `DevToProvider.commentsCapabilities` keeps both `like` and `reply` at `false` and the UI does not offer actions that can never succeed. Re-enable either only when Forem exposes a supported write endpoint.

`commentsCapabilities.like` is authoritative. A provider that cannot like comments on the platform must declare `like: false` and must not implement a `likeComment` stub that returns the requested value — the service rejects the request before calling the adapter, and both comment surfaces hide the action. A stub would only persist a fabricated `likedByMe` state that no platform call supports.

`SocialCommentDTO.content` is plain text: the inbox and post-detail thread render it as a text child and feed it to comment drafting/classification. Providers that return comment HTML (WordPress `content.rendered`, Dev.to `body_html`, Hashnode `content.html`, Mastodon status HTML) must run it through `htmlToText` from `@postmill-ai/helpers/utils/html.to.text` before returning the DTO, keeping the provider's textual content and line breaks.

`fetchComments` must return an empty list only for a successful, authoritative response with no comments. Authentication, network, parsing, malformed-response, and HTTP-200 error-payload failures must throw. Returning an empty list on failure makes the sync service treat the failure as proof that every stored comment was deleted; it will not soft-delete anything when the method throws. A successful response is also not authoritative for a conversation older than a declared `readWindowDays`. Providers with `commentsCapabilities.read === false` are skipped entirely. A full sync must return nested replies too, with `parentPlatformCommentId` set to the parent's `platformCommentId`: reconciliation soft-deletes stored comments that a full sync doesn't return. Comment sync never changes publishing credential state: publishing and the token-refresh lifecycle own `refreshNeeded`, and already-flagged channels are excluded from comment collection.

Every `SocialCommentDTO.author.id` must be the platform's stable author identity, not a comment/post id or a display name — sync compares it with `Integration.internalId` to mark the connected account's own comments as `isOwn`. LinkedIn actor URNs (`urn:li:person:<id>` / `urn:li:organization:<id>`), Reddit's `t2_` fullname prefix and TikTok's dashes are normalized before the comparison. Only Threads falls back to matching the profile handle, because its replies expose no author id; WordPress author ids are `<domain>_<user id>`, so guest comments never count as own. When the provider's own author id genuinely differs from `internalId` (Discord stores the guild id there while its messages carry the bot user id), the adapter must set `SocialCommentDTO.isOwn` after proving the author is the connected account (`author.bot` and the `/users/@me` id). Bluesky likewise sets it when a reply's author DID matches the authenticated session. Sync treats the flag as authoritative and stores `true` without ever clearing it. Own comments never fire the `comment.new` webhook; third-party comments leave the field unset. `isOwn` is one-way: an upsert marks a row own but never clears it.

Pagination follows `nextCursor`: sync keeps fetching while a cursor is returned, so an empty page is authoritative only when it returns no cursor. An empty page with a cursor continues the listing rather than reconciling deletions.

Reconciliation soft-deletes only **top-level** comments whose ids are absent from a successful sweep. A row counts as top-level when its `parentPlatformCommentId` is empty or equals the post's platform release id — the anchor Slack, Telegram, the Mastodon-API/Misskey-API families, and Bluesky use for direct comments. Stored replies whose parent is another comment id are never reconciled away, because most comment listings — Hashnode's `post.comments` included — return top-level comments only, so an absent reply is not evidence of an on-platform deletion.

Each `SocialCommentDTO.createdAt` is the platform's own time for that comment, or `''` when the platform returned none. Comment sync writes a non-empty value over the stored `platformCreatedAt` on every run, so never fall back to the current time: it would re-date the comment and move it to the top of the inbox on each sync.

`postId` is the stored `releaseId` and may be comma-joined when one Postmill post maps to several platform posts (multi-subreddit, multi-community). Split it, read each post, and paginate each independently — never treat the joined string as one platform id.

A provider that cannot return the complete supported thread in one call must keep paging with `nextCursor` and/or set `complete: false` when a depth, page, or request budget is hit. `complete: false` means the returned set is partial: the sync service still upserts the comments it received but skips deletion reconciliation, so omitted replies are never soft-deleted as if they had been removed on the platform. Providers that omit/return `complete: true` are treated as authoritative.

The narrow exception to the publishing-credential rule is a provider `NotEnoughScopes` authorization failure, which sets `commentsRefreshNeeded`: comment sync and inbox replies pause and the channel shows a reconnect prompt, while scheduled publishing keeps working until the user reconnects.

**Queue-backed sources** (Telegram Bot API `getUpdates`) are not per-post lists; an empty page means "no new updates", not "every stored comment was deleted". Implement `fetchCommentUpdates(id, accessToken, integration, cursor, clientInformation?)` instead of relying on per-post pagination, and set `commentsCapabilities.reconcileDeletions: false`:

- Return `{ updates: { chatPlatformId, postPlatformId, comment }[], nextCursor? }` — `chatPlatformId` is the chat the update came from and `postPlatformId` is the post message id (the post's `releaseId`), so one drain can dispatch replies to multiple posts. Message ids are only unique within a chat, so both are required; the service resolves a target only among the provider's integrations whose `token` is that chat. `Integration.token` is encrypted at rest, so the repository decrypts it and compares in memory rather than in SQL (Telegram stores `String(chat.id)` at `authenticate()`).
- The service reads the bot-wide cursor from Redis (`comments:update-cursor:<provider>:<bot hash>`), calls `fetchCommentUpdates`, persists every returned comment, and only then stores `nextCursor`. The cursor must never be returned/stored before the comments are committed: `getUpdates` deletes everything below the offset permanently.
- **Polling and persistence for one bot are serialized across replicas** by a Redis lease keyed by the same hashed bot credential (`runQueuedCommentExclusive`, also used by the connect poll). A replica that cannot acquire the lease skips that tick instead of reading the same unacknowledged update; the queue is replayable on the next tick. The lease is not a substitute for the write-path gate: **`comment.new` is gated on the atomic insert outcome** (`upsertCommentWithCreated` — the unique comment constraint decides which replica created the row), so a duplicate delivery or expired lease still fires one external webhook.
- The cursor is hashed from the bot credential, so channels sharing a bot share one offset. The connect poll must use the same resolved bot identity as comment sync (the platform env app's credential, or the warmed per-org BYO `clientId`) for its cursor, persist and lease keys. A missing cursor simply replays Telegram's pending updates; upserts are idempotent.
- A shared bot (the platform `TELEGRAM_TOKEN` app, or two orgs pasting one BYO token) also shares that cursor across organizations. Target resolution therefore crosses organizations and each comment is written with its own post's `organizationId` (webhook and comment count use it too); otherwise one org's sync would acknowledge and drop another org's replies. Candidate integrations are selected by their resolved bot token: every integration bound to a config row whose decrypted `clientId` equals the drained token, plus every unbound integration (`providerConfigId: null`) and every integration bound to a keyless config row (`clientId` empty/null, which resolves the env app) when the drained token equals the platform env `TELEGRAM_TOKEN`. Scoping only by the draining config's `providerConfigId` misses another config row or env-unbound channel sharing the same bot.
- Do not advance the cursor from a per-post sync. `fetchComments` (kept for presence-probing consumers) must not acknowledge the queue, and must match both the chat and the post message id.
- A bot-wide queue has **one reader per bot**. Every consumer of `getUpdates` must read through it, because an offset passed by one consumer acknowledges updates the other has not saved. Telegram has two such consumers: comment sync and the connect dialog's `getBotId` poll. The reader stages connect commands and replies separately, and only produces an acknowledgement cursor once every reply has been persisted by the sink and the connect command has been matched or expired.
- The connect poll pages past a backlog so a `/connect` behind a full page of channel chatter is still reached. It may only acknowledge a page it cannot lose: one that staged nothing, or whose replies it persisted through the comment-sync write path (`persistQueuedCommentReplies`) with the same cursor key before moving on. Once a `/connect` is matched and handled, the connect poll persists the settled cursor through the same sink so another replica cannot replay that command. That write is a reply's **only** consumer — it dispatches the reply's `comment.new` webhook, because the stored cursor makes every later drain skip it. It resumes from the stored cursor rather than echoing one to the browser; see `libraries/providers/telegram/src/v1/update-reader.ts`.
- Telegram channels with a linked discussion group deliver comments from the **group** chat, replying to the group's automatic copy of the channel post (a different chat id and a different message id). Resolve the target only when the replied-to message is Telegram's automatic copy (`is_automatic_forward === true`), reading `forward_origin.chat.id` / `forward_origin.message_id` (Bot API 7.0+) and falling back to `forward_from_chat` / `forward_from_message_id`. Emit the original **channel** chat id + channel message id, so the update matches the post's `releaseId`. A manual forward carries the same origin fields but is not the linked-group copy — keep its own chat and message id, otherwise anyone can redirect replies into another org's post. Matching the raw group chat fails (no integration token is the group's id), and matching the raw copy id can land on an unrelated post that shares that number.
- A reply to another comment (a nested reply) carries that comment's message id in `reply_to_message`, so it is not a post target. The service resolves it against stored comments by `(chat, platformCommentId)` — never by the message id alone, which repeats in every chat — and stores it with `parentPlatformCommentId` set to that comment on the same post/organization. Comments persisted earlier in the same drain count as parents, keyed by the chat in the comment's own raw payload (`raw.chat.id`) rather than the chat its update was dispatched under — a discussion-group comment is dispatched as the channel post it replies to, but replies to it carry the group chat and would otherwise miss the map. Telegram delivers the queue oldest first. An update that matches neither a post nor a stored comment in its chat is deliberately dropped (it carries no Postmill data); everything stored is committed before `nextCursor` acknowledges the batch.

## 8. Outbound HTTP and error semantics

- **All** platform HTTP goes through `this.fetch(url, options, identifier?)` (inherited from `SocialAbstract`, `social-base.ts`). It enforces the SSRF dispatcher, per-channel VPN egress (including manual, per-hop redirect validation when a VPN dispatcher is active), a 30s default timeout (`OUTBOUND_HTTP_TIMEOUT_MS`), and up to three retries with a 5s backoff on 429/5xx and platform throttling. **Never bare `fetch()`.** A transport timeout (including a caller-supplied `timeoutMs`) is rethrown as an `Error` named `TimeoutError`; remote deletion classifies it as `provider_unavailable` so the user is told to retry later.
- **Meta Graph throttling is detected by body, not status.** Graph reports it as an HTTP 400 with a numeric `error.code`; `this.fetch()` treats codes `4`, `17`, `32`, `613`, `80001` (Pages BUC) and `80002` (Instagram BUC), subcodes `1996`/`2446079`, and any case-insensitive `rate limit`/`rate_limit` text as throttling, retrying exactly like a 429.
- **Persistent throttling is retriable for Inngest.** After the in-transport retries, `this.fetch()` throws `SocialRateLimitError` (a retriable `Error` carrying `status`) instead of `BadBodyError`, so the job is retried with Inngest's backoff rather than failed permanently. Remote deletion maps it to its `rate_limited` code. Synchronous HTTP reply paths map the same error to a sanitized **422** in `ProviderExceptionFilter` (never 429, which the frontend treats as Postmill's own throttler, and never a 500/Sentry event).
- **Nothing after the first successful write in a `post()`/`comment()` call may throw a retriable error.** Once the platform has accepted a post/comment, a retry would publish it again. These count as retriable:
  - a plain `Error` (a timeout or network failure);
  - `SocialRateLimitError` (a persistent 429 or Graph throttle);
  - `RefreshTokenError` — the publish pipeline refreshes the token and re-runs `post()`.

  Handle everything that follows the write in one of two ways:
  - **Permalink/metadata reads are best-effort.** Catch the error, log a generic warning (never the raw transport error, whose message can carry the request URL and its token), and return the id you already have with a fallback URL (usually `''`). A timed-out read must not mark a live post as failed.
  - **Everything that cannot be skipped runs through `this.fetchAfterWrite(...)`.** That is a media upload or publish-status poll for an already-created post, and every write after the first inside one `post()`/`comment()` call (multi-story posts, multi-subreddit posts and comments, multi-community Lemmy posts and comments, multi-channel Warpcast casts, Telegram media groups, chunked broadcasts, Listmonk's campaign start after creation). It also covers calls that bypass `this.fetch` (`safeFetch`, SDK clients). The first iteration stays bare, so a throttle before anything is live remains retriable. The helper converts any failure into the non-retriable `BadBodyError`, so Inngest cannot re-run the step and publish a duplicate.
- **A 2xx does not always mean success.** Some platforms return HTTP 200 with an error payload (Reddit `json.errors`, Discourse holding a post for moderator approval without a `topic_id`). Map it to an explicit outcome instead of letting a `TypeError` escape: a rate-limit rejection stays `SocialRateLimitError` while nothing is live, and every other rejection is `BadBodyError` with the platform's message.
- The per-channel dispatcher travels in `AsyncLocalStorage`, so **every entry point that calls a provider outside publish** — live account/per-post analytics, inbox replies/likes, comment sync, dynamic tool calls (`callTool`, incl. mention autocomplete), scheduled analytics/backfill and token refresh — must run inside `ChannelEgressService.run()` or `runWithVpnDispatcher()` with the channel's resolved dispatcher; otherwise that call egresses from the server IP. `RefreshIntegrationService` establishes the context centrally for every token refresh.
- Build query strings that carry user-influenced values (`image_url`/`video_url`, message text, JSON settings such as collaborators) with `URLSearchParams` or `encodeURIComponent`; never interpolate them raw. Signed media URLs contain `?`/`&`, so an unencoded `image_url` becomes several parameters, and a `#` turns everything after it — including `access_token` — into a fragment that never reaches the platform.
- An SDK that owns its own transport (`twitter-api-v2` in the X adapter, Gaxios in Google) must be shimmed onto `this.fetch()` whenever `this.getVpnDispatcher()` returns a dispatcher — otherwise every SDK call bypasses the channel VPN. See `XProvider.twitterApi()` (`libraries/providers/x/src/v1/social.adapter.ts`) for the pre-request-plugin pattern.
- **Reddit's post-submit websocket wait is best-effort for silence, fatal for `{"type":"failed"}`.** After `/api/submit` accepts a post, Reddit finishes the write over a websocket. Start the fallback timer when the socket is created (not on the first message), attach `error`/`close` listeners, and resolve silence/error/close with a warning — never leave the promise pending or let an unhandled `error` throw. On that fallback, recover the live post id with a best-effort read of the authenticated account's newest `/user/{name}/submitted` item matching the title and subreddit; if the lookup still finds nothing, return `status: 'outcome_unknown'` with no id so the pipeline takes the neutral verification path instead of marking a live post failed. A `{"type":"failed"}` frame is different: it is Reddit rejecting the media during processing (PRAW raises `MediaPostFailed` for the same shape), so reject with the non-retriable `BadBodyError` carrying Reddit's reason; otherwise the post would be reported as published with an empty URL.
- Downloading user/stored media URLs uses `safeFetch` from `@postmill-ai/provider-kernel` (port-bound to the real SSRF-safe implementation): `await safeFetch(m.path).then((r) => r.blob())`. `m.url` is the public URL that `PostsService.updateMedia()` adds. It equals `m.path` for stored uploads and remote media, which are already absolute URLs. Only a relative stored path makes them differ: `m.path` is then the file under `UPLOAD_DIRECTORY`. Lemmy sends `m.url ?? m.path` as `custom_thumbnail` only when it is an absolute http(s) URL; a relative storage path is omitted.
- Override `handleErrors(body: string, status: number)` to map platform error payloads; return `undefined` to fall through to defaults:
  - `{ type: 'refresh-token', value }` → throws `RefreshTokenError` → the publish pipeline refreshes the token and re-runs the post (401 with no handler also becomes `RefreshTokenError`). The error is non-retriable, so Inngest never wastes retries on the dead token; if the refresh fails, the channel is flagged for reconnect and the post fails instead of retrying.
  - `{ type: 'bad-body', value }` → throws `BadBodyError` → post marked failed with `value` as the user-facing message; no retry (devto example: `libraries/providers/devto/src/v1/social.adapter.ts:37`). When the same rejection surfaces over HTTP (comments reply/like), `ProviderExceptionFilter` answers **422** with that sanitized `value` and keeps it out of Sentry — never echo `BadBodyError.json`/`body`.
  - `{ type: 'retry', value }` → 5s sleep then retry (up to three retries); if it still fails, the response is raised as `BadBodyError` unless it was detected as throttling (then `SocialRateLimitError`).
- Throw `RefreshTokenError`/`BadBodyError` via the deprecated kernel aliases `RefreshToken`/`BadBody` (Proxy constructors in `social-base.ts`) only in legacy-style code; new code should let `handleErrors` + `this.fetch()` raise them.
- **A 2xx response can still be a rejection.** When a provider reports an in-body failure (Kick/Twitch chat `is_sent: false`, a drop reason, or a missing platform id), throw `BadBody` with the provider reason. Never return a synthetic/fallback `postId` or `status: 'error'` as a success: the publish pipeline rejects `error`/`failed` statuses, marks the post `ERROR`, and only accepted sends may update the post or notify `post_published`. The one exception is an accepted write whose platform id cannot be confirmed after a best-effort read: return `status: 'outcome_unknown'` so the pipeline reviews it without sending `post.failed`.
- **Comment replies distinguish definite rejections from ambiguous writes.** In `replyToComment` (and root `createComment`), propagate definite pre-write outcomes as typed errors: `RefreshTokenError` for auth, `SocialRateLimitError` for throttling, and a 4xx `BadBodyError` for a permanent provider rejection (including in-band HTTP-200 error payloads such as Slack `ok: false`, Reddit `json.errors`, Hashnode GraphQL errors with null mutation data, or Telegram SDK 4xx). Throw `SocialCommentAmbiguousError` only when the request may have reached the provider but the outcome is unknown (lost response, malformed or missing id, or 5xx). Never swallow an error into an empty-id DTO: `SocialCommentsService` releases its reply idempotency claim only for definite pre-write failures and retains it for ambiguous writes.
- `runInConcurrent(fn)` wraps a call with the same `handleErrors` mapping for code paths that bypass `this.fetch()`.

## 9. Frontend (required)

1. Composer component at `apps/frontend/src/components/composer/providers/<id>/<id>.provider.tsx`, built with `withProvider` from `@postmill-ai/frontend/components/composer/providers/high.order.provider` (params at `high.order.provider.tsx:41`):

```tsx
'use client';
import { withProvider, PostComment } from
  '@postmill-ai/frontend/components/composer/providers/high.order.provider';

export default withProvider({
  comments: false,                 // or true / 'no-media'
  postComment: PostComment.POST,   // POST | COMMENT | ALL (post-comment.enum.ts)
  minimumCharacters: [],
  SettingsComponent: null,         // FC<{ values?: any }> when the provider has a settings DTO
  CustomPreviewComponent: undefined,
  dto: undefined,                  // the settings DTO class, when applicable
  maximumCharacters: 4096,         // or (settings) => number
});
```

2. Register in the `Providers` array in `apps/frontend/src/components/composer/providers/show.all.providers.tsx:46` — add the import and `{ identifier: '<id>', component: <Id>Provider }`. This is the current path; the older `components/new-launch/` location no longer exists.
3. Icon: square PNG at `apps/frontend/public/icons/platforms/<identifier>.png`; referenced throughout the UI as `/icons/platforms/${identifier}.png` (e.g. `apps/frontend/src/components/launches/information.component.tsx:228`, `channels.tab.tsx:131`). The filename must equal `identifier` exactly.

See `agents/frontend.md` and `agents/ui-standards.md` for composer/editor conventions.

## 10. Database

No schema change is needed to add a channel — both models are generic (`libraries/nestjs-libraries/src/database/prisma/schema.prisma`):

- `Integration` (line 265) — one row per connected account: `providerIdentifier`, `token`, `refreshToken`, `tokenExpiration`, `additionalSettings`, `customInstanceDetails` (encrypted customFields blob), `providerConfigId`, `providerVersion`.
- `OrgProviderConfiguration` (line 864) — per-org named OAuth-app credential sets (`clientId`/`clientSecret` AES-GCM-encrypted, `version`, and `vpnSelection` JSON `{ enabled, identifier, regionId, vpnVersion }` for optional per-channel VPN egress). Managed via Settings → Channels; credentials funnel through `IntegrationManager.getClientInformation`.

## 11. Universal steps (compressed)

Per `agents/providers/overview.md`, the full add-a-provider sequence is: create the workspace package + `metadata.ts` → implement the versioned module (`src/v1`) → default-export the module array from `src/index.ts` → register in `apps/backend/src/providers.generated.ts` → add domain-specific surfaces (this file) → tests → docs. Boot-time registration happens in `ProvidersBootstrap` via the kernel; no NestJS module edit is needed for the provider itself.

## 12. Tests

- Package tests run with Vitest: `vitest run --root libraries/providers/<id>` (the package `test` script is `vitest run`). Mock `this.fetch`/`safeFetch`; never hit the network — see `libraries/providers/facebook/src/v1/social.adapter.spec.ts`.
- Kernel conformance (`libraries/providers/kernel/src/__tests__/all-providers.conformance.spec.ts`) automatically picks up the new module from `providerModules` and asserts: valid manifest, pure `create()` (no network at construction), and that the created capability exposes `post`, `generateAuthUrl`, `authenticate`, `maxLength`, `checkValidity`. Run it with `vitest run --root libraries/providers/kernel` after registering.
- The OAuth-state grep-guard (`oauth-state.guard.spec.ts`) scans every `social.adapter.ts` — using anything but `makeOauthState()` / `makeId(>=32)` for `state`/`nonce` fails the kernel suite.

## Checklist

1. [ ] Create `libraries/providers/<id>` workspace package (`@postmill-ai/provider-<id>`, depends only on `@postmill-ai/provider-kernel`) with `src/index.ts`, `src/v1/{index.ts,metadata.ts,social.adapter.ts}`.
2. [ ] Implement the adapter: `extends SocialAbstract implements SocialProvider` (or a family base for Mastodon/Instagram/LinkedIn APIs) with all required members; `makeOauthState()` for OAuth state; `this.fetch()`/`safeFetch` only for HTTP; `handleErrors` override for platform error mapping.
3. [ ] Export `<id>SocialModule` via `ProviderModule` + `SocialProviderKernelAdapter`, and default-export `[<id>SocialModule]` from `src/index.ts`.
4. [ ] Add the `PROVIDER_CAPABILITIES['<id>']` entry in `kernel/src/domains/social-capabilities.ts`; if `comment` is implemented, also add the identifier to `SCHEDULED_COMMENT_PROVIDERS`. Set `threadChildrenAreComments` when a scheduled child's stored id can't be polled as a post by comment sync or post analytics; use `threadChildrenAreAnalyticsComments` when only post analytics must skip it (comment sync still needs the id for replies).
5. [ ] If the provider has per-post settings: add the DTO in `kernel/src/domains/social-dtos/<id>.dto.ts`, the re-export shim in `nestjs-libraries/src/dtos/posts/providers-settings/<id>.dto.ts`, set `dto` on the adapter, and register in **both** the `AllProvidersSettings` union and `allProviders()` array; otherwise use `None` + `setEmpty` entries.
6. [ ] Optionally add the `CHANNEL_ENV_MAPPINGS` row in `channel-env-credentials.ts` for env-based click-connect.
7. [ ] Optionally implement `ISocialMediaComments` + `commentsCapabilities` for the comments surface.
8. [ ] Register the package in `apps/backend/src/providers.generated.ts` (import + spread, alphabetical).
9. [ ] Frontend: create `apps/frontend/src/components/composer/providers/<id>/<id>.provider.tsx` with `withProvider`, register in `show.all.providers.tsx` `Providers` array, and add `apps/frontend/public/icons/platforms/<identifier>.png`.
10. [ ] Add adapter unit tests; run `vitest run --root libraries/providers/<id>` and `vitest run --root libraries/providers/kernel` (conformance + oauth-state guards).
11. [ ] Update the maintained docs site per repo policy (channels count, new env vars if any).
