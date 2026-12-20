# API Keys

Postmill uses per-user, per-organization API keys for programmatic access. All integrations and MCP clients authenticate with these keys.

## Key format

Keys follow the format:

```
pm_live_<43 base62 characters>
```

Example: `pm_live_ABC123...`

## Security model

- Keys are SHA-256-hashed at rest (never stored in plaintext).
- The plaintext is shown exactly once at creation and rotation.
- Each key is owned by a specific user within a specific organization.
- Authentication inherits the user's actual role in that organization.
- Keys can have an optional expiry date (`expiresAt`).
- Keys can be revoked (soft-delete via `revokedAt`).
- Creating or rotating a key requires the plan's API entitlement. On a billing-enabled deployment, an org on a plan without API access (for example **Starter**) receives `402`; listing and revoking existing keys still works.

## Usage

Include the key in the `Authorization` header, either as a raw string or with a `Bearer` prefix:

```http
Authorization: pm_live_abc123...
Authorization: Bearer pm_live_abc123...
```

This applies to:

- Public API v1 (`/public/v1/*`)
- MCP (`/mcp`, `/mcp/:id`, `/sse/:id`, `/media-mcp`)

On Public API v1, `PublicAuthMiddleware` resolves the key to the owning user and organization, and every route that declares an RBAC permission checks the owning user's current effective role. Routes outside `/public/v1/analytics/*` require the plan's API entitlement (`402` otherwise). When billing is enabled (at least one payment provider configured), the org must have a live subscription — not soft-deleted, dunning grace not lapsed, and not more than 24 hours past a scheduled cancellation; otherwise the request returns `401`. The MCP routes resolve the key themselves and apply the same liveness rule before checking that the plan includes MCP (`checkAssistantAccess` in `subscriptions/assistant-access.ts`); a subscription that is not live counts as `STARTER`, and they return `402`.

## Management endpoints

All endpoints under `/user/api-keys` are cookie-authenticated and org-scoped. Users can manage only their own keys within the current org.

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/user/api-keys` | List my API keys for this org |
| POST | `/user/api-keys` | Create a new API key (requires the API entitlement) |
| POST | `/user/api-keys/:id/rotate` | Rotate an API key (requires the API entitlement) |
| DELETE | `/user/api-keys/:id` | Revoke an API key |

### Create a key

```http
POST /user/api-keys
Content-Type: application/json

{
  "name": "n8n production",
  "expiresAt": "2027-01-01T00:00:00Z"
}
```

Response:

```json
{
  "plaintext": "pm_live_xxxxxxxx...",
  "prefix": "pm_live_xxxx",
  "name": "n8n production"
}
```

`expiresAt` is optional and must be a valid ISO 8601 string. When provided, it must be in the
future; an `expiresAt` at or before the current time returns `400 Bad Request` and creates no key.

### Rotate a key

```http
POST /user/api-keys/:id/rotate
Content-Type: application/json

{
  "name": "n8n production",
  "expiresAt": "2027-01-01T00:00:00Z"
}
```

Rotation revokes the old key and returns a new plaintext key with the same ownership. Only an active key can be rotated: a key that is already revoked (or a second concurrent rotation of the same key) returns `404` and no replacement is created.

An omitted `expiresAt` preserves the expiry of the key being rotated. A key that expires
stays expiring; a key without an expiry stays non-expiring. To change the boundary, send an
explicit ISO 8601 `expiresAt`. Rotation never silently turns an expiring key into a
non-expiring one.

The replacement expiry must be in the future. Rotating an expired key without a new
`expiresAt`, or sending a past `expiresAt`, returns `400 Bad Request` and leaves the old key
unchanged.

### Revoke a key

```http
DELETE /user/api-keys/:id
```

Revoking an owned key is idempotent: revoking an already-revoked key succeeds without changing
it, so a lost-response retry or a concurrent revoke still reaches the desired state. A key that
does not exist or does not belong to the caller returns `404` and nothing is changed.

Response:

```json
{
  "success": true
}
```

## Listing response

`GET /user/api-keys` returns the key metadata without the hash:

```json
[
  {
    "id": "...",
    "name": "n8n production",
    "prefix": "pm_live_xxxx",
    "expiresAt": "2027-01-01T00:00:00Z",
    "revokedAt": null,
    "lastUsedAt": "2026-06-09T12:00:00Z",
    "createdAt": "2026-06-01T00:00:00Z"
  }
]
```

## MCP scopes

When an API key is used with the MCP server, the resolved scopes depend on the user's org role:

- `owner`, `admin`, or a **super-admin with no membership in the target org** (resolved to `owner`, `orgApiKeyMcpScopes` in `chat/mcp-scopes.ts`): `mcp:read`, `mcp:posts:write`
- `editor`, `member`, `viewer`: `mcp:read`

OAuth `pos_` tokens use the same current-role ceiling on every request (and at consent time), so both credential types behave identically.

Admin-configured `mcpsettings.allowedScopes` is an allow-list **ceiling**, not a requirement: every request must hold only `mcp:read`, and any scope a token carries outside `allowedScopes` is stripped before per-tool scope checks (so a write tool still needs `mcp:posts:write`, and only when `allowedScopes` permits it). `mcp:read` is always within the ceiling; when `allowedScopes` is unset there is no ceiling.

> Verified against v2.0.0
