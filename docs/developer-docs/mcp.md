# MCP Server

Postmill exposes an MCP (Model Context Protocol) server with multiple entrypoints for AI agent integration. The server is bootstrapped in `libraries/nestjs-libraries/src/chat/start.mcp.ts` and provides access to the Mastra chat agent's tools and sub-agents.

MCP startup is gated by feature flags: `DEV_DISABLE_MCP` skips mounting the surface entirely. `DEV_DISABLE_AGENT` keeps every MCP endpoint mounted and only skips advertising the Mastra agents on the MCP server.

Runtime governance is separate from the boot-time mount: `mcpsettings.enabled` and `mcpsettings.allowedScopes` are read from `AiSettingsManager` on every request, so a governance save takes effect without restarting the backend (the manager refreshes locally and invalidates other replicas). Disabling MCP makes every mounted entrypoint return `403 mcp_disabled`; removing a scope from `allowedScopes` strips it from the next authentication.

## Entrypoints

### Primary MCP entrypoints

| Entrypoint | Auth method | Transport | Notes |
|-----------|-------------|-----------|-------|
| `/mcp-oauth` | OAuth2 (`authorization_code` + PKCE) | Streamable HTTP | Full OAuth flow via `@reaatech/a2a-reference-auth` |
| `/mcp` | Bearer token | Streamable HTTP | `Authorization: Bearer <token>` |
| `/mcp/:id` | API key in path | Streamable HTTP | `GET /mcp/<apiKey>` |
| `/sse/:id` + `/message/:id` | API key in path | SSE | Server-Sent Events transport |
| `/media-mcp` | Bearer token | Streamable HTTP | Media operations; mounted when `mediaEnabled` is on at boot. Reverse-proxied to the pinned media server on a loopback port — see [Media MCP server](#media-mcp-server) |

### Supporting infrastructure endpoints

| Entrypoint | Auth method | Notes |
|-----------|-------------|-------|
| `/.well-known/openai-apps-challenge` | None | Serves `OPENAI_APP_CHALLENGE` env var as plain text |
| `/.well-known/oauth-protected-resource` | Optional Bearer | OAuth resource metadata; enforces `mcp:read` when a token is present |
| `/.well-known/oauth-authorization-server` | None | OAuth server metadata (public) |

`/a2a` is intentionally **not mounted**. The previous implementation depended on an A2A bridge API the installed package (0.2.0) still does not provide (`A2aAsMcpServer` has no `handleRequest`) and returned 500 for every request. A correct A2A layer is tracked as a future feature.

## Authentication

Token resolution uses a two-layer strategy:

1. **Token type detection**: tokens starting with `pos_` resolve via `OAuthService.getOrgByOAuthToken`. All other tokens resolve as per-user API keys (`ApiKeysService.findActiveByHash`).
2. **Scope enforcement**: via `@reaatech/a2a-reference-auth` `AuthStrategy`. The resolved identity must hold `mcp:read`; its scopes are capped by `mcpsettings.allowedScopes` (below).

The `Authorization` scheme is parsed case-insensitively per RFC 7235, so `bearer`, `Bearer`, and `BEARER` are equivalent. The raw token value (no scheme) is still accepted for backwards compatibility.

### Scopes

| Scope | API-key default | OAuth default | Description |
|-------|-----------------|---------------|-------------|
| `mcp:read` | Yes | Yes | Read-access to all MCP tools |
| `mcp:posts:write` | Owner/Admin only | Owner/Admin only | Create posts via MCP |
| `mcp:admin` | No | No | Administrative operations (currently no tool enforces this) |

For both API keys and OAuth tokens, `mcp:posts:write` is granted only when the granting user's **current** role in the org is a system `owner` or `admin` (or a role-less platform super-admin). OAuth token scopes come from the authorization's `scope` field, intersected with the known scopes, floored at `mcp:read`, and then intersected with that role ceiling on every request — a viewer/member token is read-only even if its stored consent includes `mcp:posts:write`. `POST /oauth/authorize` also clamps the persisted consent scope to the approving user's role, so elevated scopes are never stored.

Admin-configured `mcpsettings.allowedScopes` is an allow-list **ceiling**, not a requirement: every request must hold only `mcp:read`, and any scope a token carries outside `allowedScopes` is stripped before per-tool scope checks (so a write tool still needs `mcp:posts:write`, and only when `allowedScopes` permits it). `mcp:read` is always within the ceiling; when `allowedScopes` is unset there is no ceiling.

## Subscription gating

Every MCP request reads the org's subscription through `SubscriptionService`. If billing is enabled (`billingEnabled()` — at least one payment provider is configured), a subscription that is not live (soft-deleted, dunning grace lapsed, or more than 24 hours past its scheduled cancellation) counts as `STARTER`. If the resulting plan does not include MCP (`plan.mcp: false`), the request returns `402 PaymentRequired`. Self-hosted instances without a payment provider configured allow MCP for all orgs. The same assistant entitlement (`checkAssistantAccess`) gates the chat-app agent and weekly agent digest.

## Rate limiting

Redis-backed with an in-memory fallback:

- **Window**: 60 seconds
- **Max requests**: 200 per window per key
- **Key pattern**: `ratelimit:mcp:{entrypoint}:{identifier}`

Keys are per-entrypoint (e.g. `mcp-oauth:{ip}`, `mcp:{ip}`, `mcp-id:{sha256(apiKey)}`, `sse:{sha256(apiKey)}`, `media-mcp:{orgId}`). When Redis is unavailable, the rate limiter falls back to an in-memory `Map` with the same window.

`/media-mcp` uses its own rate limiter: 30 requests per 60-second window.

## Idempotency

Authenticated requests can include an `x-idempotency-key` header. Keys are scoped to the entrypoint, organization and caller, and are checked only after authentication. A repeat of a key within 24h of a successful request returns `409 idempotency_conflict` without running again, and so does a repeat while the first request is still running. A failed request (4xx/5xx) frees the key, so a retry with the same key runs again. If the server stops while handling a request, the key is usable again after 15 minutes. When Redis is unavailable, an in-memory 24h `Map` gives the same `409`.

## CORS

- **Development** (`NODE_ENV=development`): `Access-Control-Allow-Origin: *`
- **Production**: origin must match `FRONTEND_URL` exactly.

## Relationship to AI facade

The MCP server is linked to the AI provider system via the `mcp` scope (`AIScope`). The `AIModelProvider` resolves model configurations per-scope, per-org. MCP tool execution that involves AI generation uses the active AI provider configured for the org.

## Media MCP server

When `mediaEnabled` is `true` in MCP settings at boot, Postmill mounts a second MCP surface at `/media-mcp`. The mount is boot-time, but each request re-reads `mediaEnabled`: disabling media after boot makes an already-mounted `/media-mcp` return `403 media_mcp_disabled` immediately. Enabling media when it was off at boot still requires a restart because the route was not mounted. The surface uses `@reaatech/media-pipeline-mcp-server` and `@reaatech/media-pipeline-mcp-security` for:

- RBAC middleware (`pipeline:run`, `pipeline:define`, `artifact:read`, `cost:read`)
- Rate limiting (60s window, 30 requests max)
- Audit logging (buffered: 100 events / 10s) of authentication, authorization and rate-limit events to `<cwd>/logs/audit/audit-<date>.jsonl` (the pinned package's fixed destination; it has no configurable path). Postmill never deletes these files, and they contain client IP addresses — rotate or remove them yourself.
- Multi-tenant resolution and budget caps

Postmill remains the authenticator: `pos_` OAuth tokens and API keys are opaque, so they are resolved by Postmill first and the resolved principal is adapted into the pinned security package's `AuthContext` (see `libraries/nestjs-libraries/src/chat/media-mcp-security.ts`). The pinned middleware never parses the Postmill token as a JWT, so `JWT_SECRET` is not required for `/media-mcp`. `/media-mcp` applies the same MCP scope ceiling as `/mcp` and requires both `mcp:read` and `mcp:posts:write` because pipelines spend money. Organization `owner`/`admin` roles receive the four media permissions above; any other role is read-only (`artifact:read`, `cost:read`) and is rejected by the route-level `pipeline:run` check.

### Transport

The pinned `@reaatech/media-pipeline-mcp-server` (0.4.x) has no `startHTTP(req, res)` entrypoint; its supported API is `start()`/`stop()` over a `ServerConfig` built with `validateConfig()`. Postmill therefore starts it on an ephemeral `127.0.0.1` port at boot and reverse-proxies `/media-mcp` to it after its own authentication, scope, RBAC, rate-limit, audit and entitlement gates have run. The proxy forwards the MCP session headers and the request body unchanged, so Streamable HTTP and SSE transports both work. The 0.4 security release validates the upstream `Host` header (the proxy sends `127.0.0.1:<port>`, which matches the default loopback allowlist) and validates any browser `Origin` against its loopback-only default allowlist; the proxy strips `Origin` before forwarding because Postmill has already applied CORS and auth at the `/media-mcp` mount. The pinned server runs with its own auth and rate limiter disabled — Postmill is the single gate, and the loopback bind satisfies the 0.4 security assertion — and its per-tenant resolver reads the authenticated organization id from a proxy-only header (`x-postmill-media-tenant`), never from a client-supplied value. That header is deliberately not `x-tenant-id`, because the pinned server copies a client-supplied `params.arguments._meta.tenantId` into `x-tenant-id` before resolving the tenant. Request bodies are capped at 50 MB by default (`MEDIA_MCP_MAX_BODY_BYTES`) and oversized requests get `413` before they reach the pinned server's in-memory parser.

Local artifacts are written under `MEDIA_MCP_ARTIFACTS_PATH` (default `./artifacts`, must be relative). The loopback listener is not exposed outside the backend process.

## OAuth server metadata

`/.well-known/oauth-authorization-server` returns:

```json
{
  "issuer": "<BACKEND_URL>",
  "authorization_endpoint": "<FRONTEND_URL>/oauth/authorize",
  "token_endpoint": "<BACKEND_URL>/oauth/token",
  "response_types_supported": ["code"],
  "grant_types_supported": ["authorization_code", "refresh_token"],
  "code_challenge_methods_supported": ["S256"],
  "scopes_supported": ["mcp:read", "mcp:posts:write"]
}
```

`mcp:admin` is not advertised because no tool currently enforces it; existing granted rows still keep it for backward compatibility.

## Errors

Common MCP error responses:

- `401 unauthorized` — missing or invalid token.
- `403 insufficient_scope` — token lacks the required scope.
- `402 PaymentRequired` — MCP not included in the org's subscription plan, or the subscription is no longer live.
- `429 too_many_requests` — rate limit exceeded.
- `409 idempotency_conflict` — duplicate idempotency key.
- `403 mcp_disabled` — MCP or agent surface is disabled by feature flag.

> Verified against v2.0.0
