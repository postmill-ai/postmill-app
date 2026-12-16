# Integrations

Postmill's **Integrations** pillar covers every social channel, messaging destination, and content network the app can post to. This page describes the integration model, how credentials are resolved, the capability matrix that drives the composer UI, the OAuth/token/cookie auth paths, and how per-channel VPN egress works.

## Integration model

A social integration is a connection between an organization and an external platform. The runtime pieces are:

- **`Integration` row** — a connected channel (`providerIdentifier`, `internalId`, encrypted token/refresh token, posting times, groups, etc.).
- **Provider adapter** — a versioned package under `libraries/providers/<provider>/` that implements the social domain contract (`@postmill-ai/provider-kernel`).
- **`IntegrationManager`** — the central service (`libraries/nestjs-libraries/src/integrations/integration.manager.ts`) that enumerates providers, resolves credentials, builds the channel list, generates OAuth URLs, and dispatches provider tools.

Resolution always goes through the [provider framework](./provider-framework.md): the manager asks `ProviderResolutionService` for the exact `(social, providerId, version)` module, and the adapter's pinned version is respected for already-connected channels even when the provider is later disabled for new connections.

## Credential resolution: two paths

Channel credentials resolve along two paths, in strict precedence:

1. **Per-org `OrgProviderConfiguration`** (Settings → Channels) — the organization's own OAuth app or API tokens, encrypted at rest with `EncryptionService` (AES-GCM). This is the **override**: when an org has its own app for a provider it always wins.
2. **Platform OAuth app from deployment env** — when the operator sets a provider's app keys in the environment, every org gets one-click **Connect** with no key entry. Env keys are resolved live, per-request, and never persisted to a tenant row.

The funnel is `IntegrationManager.getClientInformation(integration, orgId, configId?)`:

- Explicit `configId` → named org config by id. Connect flows always bind a named config.
- No `configId` → platform env app (`getEnvClientInfo`) — the only fallback; API-key connect flows without a named config resolve env credentials only.

If neither path yields credentials, `requireClientInformation` throws `ProviderNotConfiguredError` and the channel cannot be connected.

### Env platform apps

`libraries/nestjs-libraries/src/integrations/channel-env-credentials.ts` maps provider identifiers to environment variable pairs. Examples:

| Provider | Client ID env | Client secret env |
|---|---|---|
| `x` | `X_API_KEY` | `X_API_SECRET` |
| `linkedin` | `LINKEDIN_CLIENT_ID` | `LINKEDIN_CLIENT_SECRET` |
| `facebook`, `instagram` | `FACEBOOK_APP_ID` | `FACEBOOK_APP_SECRET` |
| `discord` | `DISCORD_CLIENT_ID` | `DISCORD_CLIENT_SECRET` |
| `telegram` | `TELEGRAM_TOKEN` | — (token-only) |

Token-only providers (e.g. Telegram bots) carry a single token instead of an id/secret pair. Id-only providers (e.g. `vk`, `whop`) require only the primary env var. See `CHANNEL_ENV_MAPPINGS` for the full list. This mapping is channels-only: comms has its own dedicated `TELEGRAM_COMMS_TOKEN` so its webhook never shares the posting bot that channel connect and comment sync poll.

The add-channel list and `isEnabled`/`getSocialIntegration` gates union `getEnvEnabledIdentifiers()` so env-backed providers always stay connectable.

## Capability matrix

`ProviderCapability` is the single source of truth for what each provider supports:

```ts
interface ProviderCapability {
  analytics: boolean;
  comments: boolean;
  firstComment: boolean;
  poll: boolean;
  video: boolean;
  carousel: boolean;
  altText: boolean;
  maxMedia: number;
  linkPreview: boolean;
  refreshToken: boolean;
  watchlist: boolean;
  deletePost?: boolean;
  richText?: boolean;
}
```

The matrix lives in `libraries/providers/kernel/src/domains/social-capabilities.ts`. `IntegrationManager.getSocialProviderCatalog()` serves it per provider at `GET /channels/config/providers`, and each row of `GET /channels/config` carries the matching `capabilities`; the composer editor and analytics tabs import `PROVIDER_CAPABILITIES` directly from the kernel and post-publish gates (e.g. the first comment) read the same matrix, so unsupported controls and settings (polls, video, carousel, alt text, first comment, etc.) are hidden or disabled consistently. A user-facing summary is in [Supported channels](../user-guide/supported-channels.md).

Key call-outs:

- `maxMedia: 0` means the provider does not accept uploaded media (e.g. Kick, Nostr).
- `richText: false` suppresses the rich-text toolbar for providers whose markup flavour lacks links/bullets/headings (e.g. Telegram).
- `analytics: true` means the provider feeds the analytics surface; for some providers this is post-level only.
- `deletePost: true` means the adapter implements `deletePost`, so a published post can be removed from the platform (`GET /posts/group/:group/deletion-capabilities` previews support per channel; `DELETE /posts/:group/remote` deletes every release, then the local group). A conformance spec keeps the flag and the method in sync.
- Adapters may also implement the optional `listPublishedPosts` method (X, Threads, Bluesky, and the Mastodon family: Mastodon, GoToSocial, Akkoma, Friendica). On connect or reconnect, the `post-import-published` Inngest function imports up to 50 posts from the last 30 days as `PUBLISHED` posts with `creationMethod = IMPORT`, deduplicated by channel and release id.

## OAuth vs token/cookie auth

### OAuth flow

Most social providers use OAuth 2.0 or OAuth 1.0a:

1. `GET /integrations/social/:integration` calls `IntegrationManager.generateAuthUrl`, which binds state in Redis (`login:`, `organization:`, optional `config:`, `campaign:`, `redirect:`) and returns the provider's authorization URL.
2. The user approves the provider's consent screen.
3. The provider redirects to the backend OAuth callback, which posts to `POST /integrations/social-connect/:integration` (`NoAuthIntegrationsController.connectSocialMedia`).
4. The backend validates state, exchanges the code for tokens via the adapter's `authenticate`, and creates or updates the `Integration` row.

A failed exchange answers **409** through `NotEnoughScopesFilter` with `{ msg }`. Expected authorization rejections (the adapter returned an error string, threw `NotEnoughScopes`, or Instagram returned a recognisable OAuth error) also carry `code: 'CHANNEL_AUTHORIZATION_REJECTED'`, so the UI can show the provider's reason. Unexpected failures are logged with the provider, organization and config id, then surface only as `Authentication failed` with no `code`.

`redirectUrl` values are allowlisted via `INTEGRATION_RETURN_URL_ALLOWLIST` before persist/return.

### Token/cookie auth

Some providers do not use OAuth:

- **API-token providers** (e.g. Telegram bots, Nostr) connect by pasting a token. The token is encrypted at rest and used directly.
- **Browser-extension providers** (e.g. Instagram standalone) authenticate by extracting cookies via the Postmill browser extension. `POST /integrations/extension-refresh` accepts a signed JWT, verifies the integration id, and refreshes the stored cookie token. The production extension build derives its backend `host_permissions` from `NEXT_PUBLIC_BACKEND_URL` (the build fails without it), and the backend allows the configured `EXTENSION_ID`'s `chrome-extension://` origin so the JSON preflight succeeds.
- **Custom-instance providers** (e.g. Mastodon, Lemmy, PeerTube) may ask for an instance URL plus an access token.

All stored credentials — OAuth tokens, refresh tokens, API tokens, cookies, and custom instance details — are encrypted with `EncryptionService` (AES-GCM, `v2:` prefix) before being written to the database.

## Per-channel VPN egress

An `OrgProviderConfiguration` can opt into routing **all outbound posting requests for that channel** through a VPN region's proxy. This is configured in Settings → Channels per credential config.

### How it works

- `OrgVpnConfig` (Settings → VPN) stores encrypted VPN credentials and enabled regions.
- VPN providers expose either a static `proxyRegions` catalog or a dynamic `resolveRegions(config)` (used by the generic `custom` proxy adapter).
- The channel config stores the non-secret `vpnSelection` JSON: `{ enabled, identifier, regionId, vpnVersion }`.
- At publish time, `PostActivity.postSocial` resolves the selection and calls `VpnDispatcherService.get`, which returns a pooled undici dispatcher.
- The provider's `post()` runs inside `runWithVpnDispatcher` (AsyncLocalStorage). `SocialAbstract.fetch()` reads `getVpnDispatcher()` and uses it in place of the default `ssrfSafeDispatcher`.
- Vendor SDKs are wired into the same transport: Bluesky creates every `@atproto/api` agent with a custom `fetch` hook that delegates to `SocialAbstract.fetch()`, and the YouTube and Google My Business adapters give their Google OAuth2/Gaxios clients a fetch implementation built on `SocialAbstract.fetchRaw()` (same dispatcher, but non-2xx responses go back to the SDK).

### Security posture

- The proxy host is validated as a public address.
- The proxy-connect leg keeps the private-IP DNS pin.
- The destination URL is re-checked with `isSafePublicHttpsUrl` before dispatch.
- Dispatchers are keyed by `(org, provider, region, creds-fingerprint)` and invalidated on any VPN config change.

Only **SOCKS5 / HTTP-CONNECT** providers route per-request. WireGuard/OpenVPN tunnels are out of scope. Calls that bypass the `SocialAbstract` transport with raw `fetch`, `axios` or `safeFetch` are not proxied.

## Controllers and routes

The main integration routes live in two controllers:

- **`IntegrationsController`** (`apps/backend/src/api/routes/integrations.controller.ts`) — authenticated org-scoped routes for listing, connecting, disabling, deleting, updating settings, posting times, and invoking provider tools.
- **`NoAuthIntegrationsController`** (`apps/backend/src/api/routes/no.auth.integrations.controller.ts`) — the public OAuth callback receiver and extension-refresh endpoint.
- **`PublicCatalogController`** (`apps/backend/src/api/routes/public-catalog.controller.ts`) — the anonymous `GET /public/integrations/list` catalogue of every registered provider (counts, capabilities, icons) that the marketing site reads; see [Public API](./public-api.md#integrations-catalogue).

Key routes:

| Method | Route | Purpose |
|---|---|---|
| `GET` | `/integrations/list` | Connected channels for the org |
| `GET` | `/public/integrations/list` | Anonymous catalogue of all providers (not org-scoped) |
| `GET` | `/integrations/social/:integration` | Begin OAuth connect |
| `POST` | `/integrations/social-connect/:integration` | OAuth callback / finish connect |
| `POST` | `/integrations/provider/:id/connect` | Save selected page/profile for two-step providers |
| `POST` | `/integrations/function` | Call a `@Tool`-decorated provider method |
| `POST` | `/integrations/:id/time` | Set posting schedule for a channel |
| `POST` | `/integrations/enable` / `/disable` / `DELETE /` | Toggle or remove a channel |

Channel rows from `GET /integrations/list` and catalog entries from `GET /integrations/` carry `providerName`, the platform display name from `IntegrationManager.getSocialProviderName` (the first non-blank line of the provider's `name`, so qualifier lines like Instagram's `(Standalone)` are dropped, falling back to `Unavailable platform`); the channel-facing UI uses it as the platform label. `identifier` stays the key for filtering and OAuth flows.

Tool dispatch is whitelisted: only methods decorated with `@Tool` plus the special `mention` helper can be invoked through `/integrations/function`.

## Caching

`IntegrationManager.getIntegrationListResponse` caches the rendered channel list in Redis (`integrations:list:{orgId}`) for 60 seconds. Mutations (connect, disable, delete, settings changes, nickname) invalidate the cache.

## Related docs

- [Provider framework](./provider-framework.md)
- [Adding a provider](./adding-a-provider.md)
- [Supported channels](../user-guide/supported-channels.md)
- [Webhooks](./webhooks.md)
- [Public API](./public-api.md)
- [Operations: configuration](../operations-guide/configuration.md)

> Verified against v1.7.0
