# Template store integration

How the **Postmill template store** (templates.postmill.ai) pushes a template directly
into a user's Postmill org, on top of [Postmill ID](./postmill-id.md) sign-in. This is
the first **write** capability in federation — identity scopes (`profile email org`)
read claims; the `templates:install` capability scope authorizes the install endpoint.

## Flow

```text
1. Sign the user in with Postmill ID (authorization code + PKCE S256), requesting
   scope:  profile email org templates:install
   The consent screen lists "Install templates into your Postmill designs" — the user
   sees the capability by name before approving.
2. Exchange the code at POST /federation/token as usual. The response's `scope`
   echoes what was granted; check it contains templates:install.
3. To install a template, POST /federation/install-template with the posf_ token:
     Authorization: Bearer posf_…
     multipart/form-data, field name: file — the .pdesign bundle (or a raw
     DesignerDoc .json). 1 GB cap; the file is sniffed (zip magic) server-side.
4. The instance runs the full import pipeline (bundled assets are re-uploaded into
   the user's org, doc references rewritten, fonts restored) and returns:
     { "designId": "…", "openUrl": "https://<instance-frontend>/media/designer?designId=…" }
5. Redirect the user to openUrl — the imported design opens in the Designer.
```

Build the install URL as `<issuer>/federation/install-template`, using the `issuer` from the
discovery document. This example shows a same-host instance whose issuer is
`https://instance.example.com/api`:

```bash
curl -X POST https://instance.example.com/api/federation/install-template \
  -H 'Authorization: Bearer posf_…' \
  -F 'file=@/path/to/template.pdesign'
```

```json
{
  "designId": "cm…",
  "openUrl": "https://app.example.com/media/designer?designId=cm…"
}
```

## Outbound store pairing (Settings → Template Store)

The flow above is inbound installation: the store calls this install. Selling uses the opposite direction—the install is the OAuth client and the store is the authorization server. Settings → Template Store dynamically registers the install, then sends the operator to store consent with PKCE S256, the current organization’s required `org_id` and `org_name`, and only `profile:read templates:publish`. The client registration includes all seven store scopes so a future in-app buying flow does not force a new registration and re-pairing; consent still grants only the scopes shown on that screen.

The app resolves both well-known documents at runtime and learns the paired API base from the protected resource’s `resource` value. Instance registration secrets and per-organization access/refresh tokens are encrypted at rest and never returned to the browser. Redis holds a ten-minute, one-time state bound to the initiating user and organization. Refresh tokens rotate under a per-grant lock; an invalid grant, replay, revocation, or unread refresh outcome requires explicit reconnection rather than an unsafe automatic retry.

`TEMPLATE_STORE_URL` and `FEDERATION_TRUSTED_REDIRECT_URIS` must agree on the exact store Postmill ID callback. The store must also reach this install’s `/.well-known/postmill-identity` endpoint. `/settings/templates/callback` has an explicit frontend proxy rule: signed-out returns go through local login with a `returnUrl`, never through the GitHub/Generic OAuth callback exchange.

### Selling a design

Once paired, the Designer's Sell Design dialog submits through `POST /template-store/submissions/image` or `/submissions/video` (`media:create`) and polls `GET /template-store/submissions/:id`; each submission is a `TemplateStoreSubmission` row processed by the `template-store-submission` Inngest function. Each row records the pairing's `storeOrigin` and `storeAccountId` at creation. Upload, retry and status enrichment run only while the current pairing still matches that binding; a same-account reconnection may replay the stable idempotency key, but an origin or account change parks retained work as `destination_mismatch` (or returns `destinationMismatch: true` for an accepted listing) and asks the user to reconnect the original account. Submissions created before destination binding existed have no reliable original destination and stay unbound; they are refused as `destination_mismatch` for upload and enrichment until reconciled through a new submission. Cancelling a legacy unbound `uploading`/`uncertain` row preserves `destinationUnboundDuplicateRisk`, so a later new submission still requires duplicate-risk confirmation after cancellation or reopening. `GET /template-store/designs/:designId/preflight` reports job readiness, and creation is refused with 503 when Inngest is disabled or unhealthy. `/health` treats `template-store-submission` as a required function (`REQUIRED_INNGEST_FUNCTION_IDS`), so a build without the handler reports Inngest unhealthy and lists it in `missingRequiredFunctions`. A submission that makes no progress for `TEMPLATE_STORE_QUEUED_TIMEOUT_MS` (default 30 minutes) is marked `failed` with `handler_unavailable`: an unconsumed `queued` intent, or a video intent still `rendering` after all its renders finished. A video intent with a render still running stays active. `POST /template-store/submissions/:id/retry` (**Resume submission**) re-queues it with the same id and idempotency key. Resuming a video submission also replaces deleted or missing renders. Allowance is rechecked only for outputs not charged by a completed earlier job, so it can stop at `awaiting_credits`; replacing a completed render does not charge a second video-export credit.

## Errors

| Status | Body | Meaning |
|---|---|---|
| 401 | `{ "error": "invalid_token" }` | Missing/malformed/expired/revoked `posf_` token (tokens live 1 h), or the granting user is deactivated or no longer an enabled member of the granting organization |
| 403 | `{ "error": "insufficient_scope", … }` | The grant was not consented with `templates:install` — restart the flow with the scope |
| 403 | `{ "error": "access_denied", … }` | The granting member's current role lacks `media:create`/`media:manage` (also returned at consent, so the install cannot start) |
| 400 | `{ "message": … }` | Unreadable/foreign/too-new `.pdesign` file, or a schema-invalid document |

The endpoint is throttled to 20 installs/minute per caller.

## Self-hosters and manual import

The store can also serve a plain `.pdesign` **download**: users import it themselves
in the Designer (File → Import Design File…, or the start dialog's Import .pdesign
card). That path needs no federation at all and works for instances unreachable from
the store backend. Format v2 bundles are self-contained (media + fonts included), so
a downloaded file imports cleanly into any org.

> Verified against v2.0.0
