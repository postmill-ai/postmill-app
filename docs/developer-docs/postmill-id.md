# Postmill ID (first-party SSO)

**Postmill ID** lets first-party Postmill apps — starting with the **template store** —
offer "Sign in with Postmill" against **any** Postmill instance: Postmill Cloud or any
self-hosted deployment. The app receives verified identity claims: user id, name,
email, avatar, and the org the user was working in when they consented.

It is deliberately separate from [OAuth Apps](./oauth-apps.md) (which issue
org-scoped `pos_` API tokens to registered third-party clients). Postmill ID has **no
client registration and no client secrets**: the first-party client is pinned in the
product, and the code exchange is protected by PKCE alone.

A relying party uses the instance's public app origin exactly as entered. Discovery is
`https://app.example.com/.well-known/postmill-identity`; the standard deployment advertises
consent at `/oauth/authorize` and API endpoints at `/api/federation/*` on that same origin.
No separate API hostname or additional DNS configuration is required. A deployment with a
separate API host remains supported and advertises its configured issuer and endpoints.

## How it works

1. Every instance auto-generates an RS256 keypair on first use. The private key is
   stored encrypted at rest (`EncryptionService`, AES-256-GCM) in the
   `InstanceIdentity` table; the public key is published at the JWKS endpoint. No
   operator configuration is required — this is what makes self-hosted instances
   work out of the box. The row is a deployment-wide singleton: all replicas that
   serve a first request at the same moment converge on one persisted key, so any
   replica's JWKS verifies any replica's `id_token`.
2. The store asks the user for their instance URL, fetches the instance's discovery
   document, and starts an authorization-code + PKCE (S256) flow in the browser.
3. The user logs in (if needed) and approves a consent screen on **their own
   instance**. The grant (`FederationGrant`) is bound to the user **and the org
   active at consent time** — id, name, and the user's role in it are what the store
   receives.
4. The store exchanges the code at the instance's token endpoint (public client —
   PKCE verifier instead of a secret) and receives an RS256-signed `id_token` plus a
   short-lived `posf_` access token for the userinfo endpoint.
5. The store verifies the `id_token` against the instance's JWKS: signature, `iss`,
   fixed audience `postmill-template-store`, `exp`, and the `nonce` it sent.

::: warning Reachability requirement
The store backend must be able to reach the instance over HTTPS (token exchange +
JWKS fetch). Self-hosted instances on private networks cannot use a cloud-hosted
store — this is inherent to any SSO-with-self-hosted design.
:::

## Endpoints

| Endpoint | Auth | Purpose |
|---|---|---|
| `GET /.well-known/postmill-identity` | none | Discovery document (endpoints, scopes, JWKS URI, fixed audience) |
| `GET /federation/jwks` | none | Public keys for `id_token` verification |
| `GET /federation/authorize` | none | Validates the request; drives the consent screen |
| `POST /federation/authorize` | session + CSRF | User approve/deny (from the consent screen). Returns **201** |
| `POST /federation/token` | PKCE | Code → `id_token` + `posf_` access token (20 req/min throttle). Returns **201** |
| `GET`/`POST /federation/userinfo` | `Bearer posf_…` | Scope-gated claims (1 h token lifetime) |
| `POST /federation/install-template` | `Bearer posf_…` + `templates:install` scope | Install a `.pdesign` template into the granting org as a new design (20 req/min throttle). Returns **201** `{ designId, openUrl }` |

The consent screen lives on the instance's frontend at
`/oauth/authorize?client=federation&redirect_uri=…&code_challenge=…&code_challenge_method=S256&scope=…&state=…&nonce=…`.

### Two things that will bite a client implementer

**Every call but the browser redirect must be server-side.** CORS allows only this
instance's own `FRONTEND_URL`, so a relying party's browser cannot reach
`/federation/token`, `/federation/userinfo`, `/federation/jwks` or the discovery
document. Fetch them from the relying party's backend.

**Send no field the endpoint does not declare.** The global validation pipe runs
`whitelist` + `forbidNonWhitelisted`, so an extra body key on `/federation/token`
— `client_id` and `client_secret` are the tempting ones, and neither exists in
federation — is answered with a bare `400 {"statusCode":400,"message":[…],"error":"Bad Request"}`
rather than an OAuth-shaped `invalid_request`. The token body is exactly
`grant_type`, `code`, `redirect_uri` and `code_verifier`.

## Scopes and claims

Only these scopes exist in federation; anything else is rejected (`invalid_scope`).

| Scope | Grants |
|---|---|
| `profile` | `name`, `picture` claims (avatar URL) |
| `email` | `email`, `email_verified` claims — `email_verified` is **true only when the address was explicitly proven**: a LOCAL account activated by clicking its emailed link, a provider-supplied address the provider asserts as verified (Google/GitHub/LinkedIn/OIDC/Apple/X), or an account that completes the emailed re-verification link requested from Account settings → Security (available to accounts that predate the flag). It is never derived from `activated` — OAuth sign-ups without a provider assertion and LOCAL accounts auto-activated while email delivery is off stay `false`, as do addresses the user typed after a provider withheld one. Placeholder addresses (`*.login.postmill.local`, wallet/Farcaster ids) are never verified. |
| `org` | `org: { id, name, role }` claim — the consent-context org and the user's role key in it (`owner`/`admin`/`editor`/`member`/`viewer`) |
| `templates:install` | **Capability, no claims** — authorizes `POST /federation/install-template` |

`sub` (the Postmill user id) is always present. The same scope gating applies to both
the `id_token` claims and `/federation/userinfo`.

`templates:install` is the first write-capable scope. It is **never granted by
default**: a client that omits `scope` receives the identity scopes only — the
capability must be requested explicitly and appears on the consent screen as
"Install templates into your Postmill designs". The granted scope string is
persisted on the `FederationGrant` and re-checked on every install call, so
revoking the grant (or its 1 h token expiring) closes the capability.

Consent is also subordinate to the granting member's **current** org role:
both consent and every install resolve `media:create`/`media:manage` through
the same RBAC path as the dashboard. A read-only member cannot grant the
capability, and a role downgrade, disabled membership, or removal from the
organization closes existing tokens immediately (403 `access_denied`). See
[Template store integration](./template-store-integration.md) for the install flow.

## Login flow (store side)

```text
1. User enters their instance URL (Postmill Cloud is pre-filled).
2. GET <instance>/.well-known/postmill-identity
3. Generate PKCE verifier + state + nonce; redirect the browser to
   authorization_endpoint with redirect_uri, scope="profile email org",
   code_challenge, code_challenge_method=S256, state, nonce.
4. On the callback, POST token_endpoint:
     grant_type=authorization_code, code, redirect_uri, code_verifier
5. Verify id_token (RS256 against jwks_uri, iss, aud="postmill-template-store",
   exp, nonce) and create the local session.
6. Optionally refresh profile data later via GET userinfo_endpoint with the
   access token.
```

Example token exchange (always use the discovery document's `token_endpoint`; this example
shows a same-host instance):

```bash
curl -X POST https://instance.example.com/api/federation/token \
  -H 'Content-Type: application/json' \
  -d '{
    "grant_type": "authorization_code",
    "code": "…",
    "redirect_uri": "https://templates.postmill.ai/auth/callback/postmill",
    "code_verifier": "…"
  }'
```

```json
{
  "id_token": "eyJhbGciOiJSUzI1NiIs…",
  "access_token": "posf_…",
  "token_type": "bearer",
  "expires_in": 3600,
  "scope": "profile email org"
}
```

## Revocation

Users see active sign-ins under **Settings → Approved apps → Postmill ID sign-ins**
and can revoke them there (`GET /user/approved-apps/federation`,
`DELETE /user/approved-apps/federation/:id`). Revoking
immediately invalidates the access token; outstanding `id_token`s expire within an
hour.

## Instance configuration

| Variable | Default | Purpose |
|---|---|---|
| `FEDERATION_TRUSTED_REDIRECT_URIS` | `https://templates.postmill.ai/auth/callback/postmill` | Comma-separated allow-list of redirect URIs codes may be sent to. Exact match. **Setting it REPLACES the default rather than extending it**, so listing a staging or dev URL means re-listing production too. |
| `FEDERATION_ISSUER` | `BACKEND_URL` / `NEXT_PUBLIC_BACKEND_URL` | Explicit `iss` override (e.g. behind a path-rewriting proxy). |

To rotate the signing key, delete every `InstanceIdentity` row
(`DELETE FROM "InstanceIdentity";`) **and restart every backend replica** — each
replica memoises the keypair in-process, so deleting the rows alone has no effect
until then. A deployment that once diverged can hold more than one row; deleting
only one makes the replicas adopt the oldest remaining key instead of generating a
new one. The JWKS publishes a single key with no overlap window, so rotation
invalidates outstanding `id_token`s immediately (they expire within an hour
anyway).

> Verified against v2.0.0
