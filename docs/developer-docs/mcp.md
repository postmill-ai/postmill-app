# MCP Server

Postmill exposes an MCP (Model Context Protocol) server with multiple entrypoints for AI agent integration. The server is bootstrapped in `libraries/nestjs-libraries/src/chat/start.mcp.ts` and provides access to the Mastra chat agent's tools and sub-agents.

MCP startup is gated by feature flags: `DEV_DISABLE_MCP` skips mounting the surface entirely. `DEV_DISABLE_AGENT` keeps every MCP endpoint mounted and only skips advertising the Mastra agents on the MCP server.

## Entrypoints

### Primary MCP entrypoints

| Entrypoint | Auth method | Transport | Notes |
|-----------|-------------|-----------|-------|
| `/mcp-oauth` | OAuth2 (`authorization_code` + PKCE) | Streamable HTTP | Full OAuth flow via `@reaatech/a2a-reference-auth` |
| `/mcp` | Bearer token | Streamable HTTP | `Authorization: Bearer <token>` |
| `/mcp/:id` | API key in path | Streamable HTTP | `GET /mcp/<apiKey>` |
| `/sse/:id` + `/message/:id` | API key in path | SSE | Server-Sent Events transport |
| `/media-mcp` | Bearer token | Streamable HTTP | Media operations; gated by `mediaEnabled` in MCP settings. **Not currently mounted** with the pinned packages — see [Current status](#media-mcp-server) |

### Supporting infrastructure endpoints

| Entrypoint | Auth method | Notes |
|-----------|-------------|-------|
| `/.well-known/openai-apps-challenge` | None | Serves `OPENAI_APP_CHALLENGE` env var as plain text |
| `/.well-known/oauth-protected-resource` | Optional Bearer | OAuth resource metadata; enforces `mcp:read` when a token is present |
| `/.well-known/oauth-authorization-server` | None | OAuth server metadata (public) |

`/a2a` is intentionally **not mounted**. The previous implementation depended on an incompatible version of the A2A bridge package and returned 500 for every request. A correct A2A layer is tracked as a future feature.

## Authentication

Token resolution uses a two-layer strategy:

1. **Token type detection**: tokens starting with `pos_` resolve via `OAuthService.getOrgByOAuthToken`. All other tokens resolve as per-user API keys (`ApiKeysService.findActiveByHash`).
2. **Scope enforcement**: via `@reaatech/a2a-reference-auth` `AuthStrategy`. The resolved identity must hold `mcp:read`; its scopes are capped by `mcpsettings.allowedScopes` (below).

### Scopes

| Scope | API-key default | OAuth default | Description |
|-------|-----------------|---------------|-------------|
| `mcp:read` | Yes | Yes | Read-access to all MCP tools |
| `mcp:posts:write` | Owner/Admin only | No | Create posts via MCP |
| `mcp:admin` | No | No | Administrative operations (currently no tool enforces this) |

For API keys, `mcp:posts:write` is granted only when the user's role in the org is `owner` or `admin`. For OAuth tokens, the granted scopes come from the authorization's `scope` field, intersected with the known scopes, and floored at `mcp:read`.

Admin-configured `mcpsettings.allowedScopes` is an allow-list **ceiling**, not a requirement: every request must hold only `mcp:read`, and any scope a token carries outside `allowedScopes` is stripped before per-tool scope checks (so a write tool still needs `mcp:posts:write`, and only when `allowedScopes` permits it). `mcp:read` is always within the ceiling; when `allowedScopes` is unset there is no ceiling.

## Subscription gating

Every MCP request checks `SubscriptionService` for the org's tier. If billing is enabled (`billingEnabled()` — at least one payment provider is configured) and the org's plan does not include MCP (`plan.mcp: false`), the request returns `402 PaymentRequired`. Self-hosted instances without a payment provider configured allow MCP for all orgs.

## Rate limiting

Redis-backed with an in-memory fallback:

- **Window**: 60 seconds
- **Max requests**: 200 per window per key
- **Key pattern**: `ratelimit:mcp:{entrypoint}:{identifier}`

Keys are per-entrypoint (e.g. `mcp-oauth:{ip}`, `mcp:{ip}`, `mcp-id:{apiKey}`, `sse:{id}`, `media-mcp:{orgId}`). When Redis is unavailable, the rate limiter falls back to an in-memory `Map` with the same window.

`/media-mcp` uses its own rate limiter: 30 requests per 60-second window.

## Idempotency

Requests can include an `x-idempotency-key` header. Duplicate keys within 24h return `409 idempotency_conflict`.

- **Redis-backed**: via `IdempotencyFactory` from the AI governance module when available.
- **In-memory fallback**: 24h TTL `Map` when the factory is unavailable.

## CORS

- **Development** (`NODE_ENV=development`): `Access-Control-Allow-Origin: *`
- **Production**: origin must match `FRONTEND_URL` exactly.

## Relationship to AI facade

The MCP server is linked to the AI provider system via the `mcp` scope (`AIScope`). The `AIModelProvider` resolves model configurations per-scope, per-org. MCP tool execution that involves AI generation uses the active AI provider configured for the org.

## Media MCP server

When `mediaEnabled` is `true` in MCP settings, Postmill configures a second MCP server at `/media-mcp` (currently not mounted — see Current status below). This is intended to use `@reaatech/media-pipeline-mcp-server` and `@reaatech/media-pipeline-mcp-security` for:

- RBAC middleware (`pipeline:run`, `pipeline:define`, `artifact:read`, `cost:read`)
- Rate limiting (60s window, 30 requests max)
- Audit logging (buffered: 100 events / 10s) of authentication, authorization and rate-limit events to `<cwd>/logs/audit/audit-<date>.jsonl` (the pinned package's fixed destination; it has no configurable path). Postmill never deletes these files, and they contain client IP addresses — rotate or remove them yourself.
- Multi-tenant resolution and budget caps

Postmill remains the authenticator: `pos_` OAuth tokens and API keys are opaque, so they are resolved by Postmill first and the resolved principal is adapted into the pinned security package's `AuthContext` (see `libraries/nestjs-libraries/src/chat/media-mcp-security.ts`). The pinned middleware never parses the Postmill token as a JWT, so `JWT_SECRET` is not required for `/media-mcp`. `/media-mcp` applies the same MCP scope ceiling as `/mcp` and requires both `mcp:read` and `mcp:posts:write` because pipelines spend money. Organization `owner`/`admin` roles receive the four media permissions above; any other role is read-only (`artifact:read`, `cost:read`) and is rejected by the route-level `pipeline:run` check.

::: warning Current status
`/media-mcp` is **not currently mounted** with the pinned packages. The pinned `@reaatech/media-pipeline-mcp-server` (0.3.x, latest) exposes `start()`/`stop()` but no `startHTTP()`, so the backend refuses to register the route rather than shipping a handler that would throw and return a generic 500 on every request. Which log line you see depends on whether the keyvault optional peers are installed: without them the package import fails first and the backend logs `Media MCP server init failed …`; with them it logs `Pinned media MCP server has no startHTTP() — /media-mcp not mounted`. Mounting the surface needs an API the package supports — tracked in KAN-1437. The security adaptation above is in place for when the mount lands.
:::

## OAuth server metadata

`/.well-known/oauth-authorization-server` returns:

```json
{
  "issuer": "<BACKEND_URL>",
  "authorization_endpoint": "<FRONTEND_URL>/oauth/authorize",
  "token_endpoint": "<BACKEND_URL>/oauth/token",
  "response_types_supported": ["code"],
  "grant_types_supported": ["authorization_code"],
  "code_challenge_methods_supported": ["S256"],
  "scopes_supported": ["mcp:read", "mcp:posts:write"]
}
```

`mcp:admin` is not advertised because no tool currently enforces it; existing granted rows still keep it for backward compatibility.

## Errors

Common MCP error responses:

- `401 unauthorized` — missing or invalid token.
- `403 insufficient_scope` — token lacks the required scope.
- `402 PaymentRequired` — MCP not included in the org's subscription plan.
- `429 too_many_requests` — rate limit exceeded.
- `409 idempotency_conflict` — duplicate idempotency key.
- `403 mcp_disabled` — MCP or agent surface is disabled by feature flag.

> Verified against v1.7.0
