# Subscriptions & payment providers

Postmill's billing layer runs on pluggable **payment providers**. Organizations subscribe to one
of four plans, each with hard limits on channels, posts, team seats, video exports, and storage.
The backend enforces these limits at the API level; when a limit is hit the caller receives a
`402 Payment Required` response with an upsell link to `/billing`.

A provider is enabled by setting its keys in the environment — there is nothing to configure in
the UI. Billing is **on** as soon as at least one provider is enabled. For self-hosted instances
that set **no** provider keys, billing is bypassed and every organization is treated as the
**Agency** plan.

Want to plug in a provider that isn't shipped (a regional PSP, say)? See the developer guide:
[Writing a payment provider](../developer-docs/payment-providers.md).

## Billing contact

Set `BILLING_CONTACT_EMAIL` to the public address that should answer billing questions,
for example `billing@example.com`. Both `/billing` and Settings → Subscription then show a
`Questions about your bill?` email link below the plan area. This is independent of the payment
provider and works for self-hosted deployments; use an address controlled by your organization.
Leave the variable unset to hide the line. Restart or redeploy Postmill after changing it.

## Choosing the default provider

`PAYMENTS_PROVIDER=<id>` names the provider that serves checkout on the web app. You only need
it when more than one web provider is enabled:

- unset + exactly one web provider enabled → that provider;
- unset + several enabled → the backend logs an error at boot and defaults to Stripe (if
  enabled) or the first enabled provider;
- an id whose keys are not set, or an app-store provider, is rejected (logged) and the rules
  above apply.

An organization is **locked to the provider it first subscribed through**, even after its
subscription lapses — a workspace that once paid with Stripe cannot later buy through the App Store,
and vice-versa. To let a workspace switch, an operator clears `Organization.paymentProvider` and
`Organization.paymentId` for it (and removes any subscription row from the old provider); the next
purchase then binds to the new provider. Refused cross-provider activations are logged at `warn`
with that instruction.

On a deployment with only app-store providers configured, workspaces that have never subscribed
see "plans are purchased in the mobile app" on `/billing` rather than web purchase buttons.

The nightly `payments-expire-canceled` job also warns when Stripe subscriptions passed their
scheduled end more than a day ago without Stripe's `customer.subscription.deleted` webhook —
that means the webhook endpoint is misconfigured or deliveries failed; fix the endpoint and
redeliver from the Stripe dashboard. The warning gives the total count and a sample of up to 10
subscription ids. Each sampled row is stamped in `Subscription.staleStripeCheckedAt`, and the next
run samples never-checked rows first, then the longest-unchecked ones, so a large backlog rotates
through the sample instead of repeating the same rows every day.

## Renewal reminders

When billing is on, organization owners get a transactional email three days before a trial ends
and seven days before an annual renewal, with the amount, the date, the plan and a link to
`/billing`. Monthly renewals, cancelled subscriptions, manual and lifetime subscriptions get no
reminder. Each charge is claimed once in the payment-event ledger, so a webhook and the daily job
cannot both send it.

- **Stripe** reminders are triggered by webhooks: subscribe the endpoint to
  `customer.subscription.trial_will_end` and `invoice.upcoming` (see [Webhook setup](#webhook-setup))
  and set **Billing → Subscriptions and emails → Upcoming renewal events** to 7 days in the Stripe
  dashboard.
- **PayPal, App Store and Google Play** have no such webhook. The daily `payments-renewal-reminders`
  Inngest function (03:45 UTC) syncs each subscription's trial and period end from the provider and
  sends any reminder that is due, so it needs `USE_INNGEST=true`.

Providers can send their own reminder emails as well. Turn those off in the provider's dashboard if
customers should get only Postmill's.

## Stripe

Set these in your `.env` file or container environment:

| Variable | Purpose |
|----------|---------|
| `STRIPE_PUBLISHABLE_KEY` | Stripe publishable key (enables the provider; used by the frontend billing page). |
| `STRIPE_SECRET_KEY` | Stripe secret key (used server-side for charges, subscriptions, and the customer portal). |
| `STRIPE_SIGNING_KEY` | Stripe webhook signing secret (see [Webhook setup](#webhook-setup)). |

If `STRIPE_PUBLISHABLE_KEY` is absent (and no other provider is enabled), the entire billing gate
is disabled and every org gets the [Agency defaults](#self-hosted-default).

Stripe supports everything the billing UI offers: embedded checkout, the customer portal,
proration previews, coupons, add-on packs, invoices and refunds, period-end cancellation with
resume, and the 30-day trial with a card check.

## PayPal

Hosted checkout through the PayPal Subscriptions API: the buyer is redirected to PayPal to
approve the subscription and returned to Postmill. Plans and products are created in your PayPal
catalog on first use (`Postmill PRO MONTHLY`, `… TRIAL`, …), so nothing needs pre-creating.

| Variable | Purpose |
|----------|---------|
| `PAYPAL_CLIENT_ID` | REST app client id (enables the provider; also exposed to the browser). |
| `PAYPAL_CLIENT_SECRET` | REST app secret. |
| `PAYPAL_WEBHOOK_ID` | The id of the webhook you register below — PayPal verifies deliveries against it. |
| `PAYPAL_ENV` | `live` (default) or `sandbox`. |
| `PAYPAL_BRAND_NAME` | Name shown on the PayPal approval page (default `Postmill`). |

Setup: [developer.paypal.com](https://developer.paypal.com) → **Apps & Credentials** → create a
REST app (a sandbox app for testing, a live app for production) → copy the client id and secret →
**Webhooks** → add `https://<your-domain>/payments/webhooks/paypal` subscribed to
`BILLING.SUBSCRIPTION.*`, `PAYMENT.SALE.COMPLETED`, `PAYMENT.SALE.REFUNDED`, `PAYMENT.SALE.REVERSED`
and `CUSTOMER.DISPUTE.CREATED` → copy the **Webhook ID**. For sandbox
testing create a business and a personal sandbox account under **Sandbox → Accounts** and set
`PAYPAL_ENV=sandbox`.

What differs from Stripe: refund amounts are not reported per transaction by PayPal's subscription API, so the invoice list marks refunded transactions without an amount. PayPal has no customer portal (the buyer manages the agreement at
paypal.com), no proration preview (PayPal does not prorate plan revisions; an approved revision
takes effect at the next billing cycle, and Postmill keeps the paid tier and billing period until
that renewal payment succeeds, then applies the approved tier and period together). Until the
customer approves a revision in PayPal, Postmill stores the requested target only as an
approval-pending marker: abandoning the approval page leaves the current plan and billing period
unchanged. No coupons and no add-on packs. Cancelling is immediate at PayPal, so Postmill keeps the subscription active until
the paid-through date and a daily job (`payments-expire-canceled`) downgrades it after that; a
cancelled PayPal subscription cannot be resumed — the customer subscribes again. PayPal webhooks
can lag the approval redirect by a minute or two; the post-checkout page reconciles from the
`subscription_id` PayPal appends to the return URL, so the wait is short.

## Apple App Store (mobile app)

For the Postmill mobile app. Purchases happen in the app through StoreKit; the server verifies
the signed transaction the app hands over (`POST /billing/native/verify`) and consumes App Store
Server Notifications. Nothing is sold through the web UI for this provider.

| Variable | Purpose |
|----------|---------|
| `APPLE_IAP_BUNDLE_ID` | The app's bundle id (enables the provider). |
| `APPLE_IAP_ISSUER_ID`, `APPLE_IAP_KEY_ID`, `APPLE_IAP_PRIVATE_KEY` | An **In-App Purchase** key from App Store Connect → Users and Access → Integrations → In-App Purchase (base64 of the `.p8`). This is a different key from Sign in with Apple's. |
| `APPLE_IAP_APP_APPLE_ID` | The numeric Apple ID of the app (App Store Connect → App Information). Required — Apple's verifier refuses production payloads without it. |
| `APPLE_IAP_ENV` | `Production` (default) or `Sandbox`. |
| `APPLE_IAP_ALLOW_SANDBOX` | `true` to also accept sandbox/TestFlight purchases on a production backend. **Sandbox purchases are free, so this grants real paid tiers to anyone with a TestFlight build** — pair it with `APPLE_IAP_SANDBOX_ORG_IDS` (comma-separated organization ids allowed to activate sandbox purchases) and turn it off after launch testing. |
| `PAYMENTS_APPLE_PRODUCT_PREFIX` | Product-id prefix (default `postmill`). |
| `APPLE_IAP_ROOT_CA_BASE64` | Override for Apple's root certificates (comma-separated base64 DER); normally unset. |

Products: create auto-renewable subscriptions in one subscription group with ids
`<prefix>.<tier>.monthly` / `<prefix>.<tier>.yearly` (e.g. `postmill.pro.monthly`); the free
trial is the group's introductory offer. Notifications: App Store Connect → your app → **App
Information → App Store Server Notifications** → version 2 → URL
`https://<your-domain>/payments/webhooks/apple` for Production and Sandbox. The app must set the
purchase's `appAccountToken` to the Postmill organization id so the server can bind it.

## Google Play (mobile app)

Same shape as Apple: the app buys through Play Billing and hands `{ purchaseToken, productId }`
to `POST /billing/native/verify`; Real-time Developer Notifications arrive through Pub/Sub.

| Variable | Purpose |
|----------|---------|
| `GOOGLE_PLAY_PACKAGE_NAME` | The app's package name (enables the provider). |
| `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON` | Base64 of a service-account key JSON with access to the Play Developer API. |
| `GOOGLE_PLAY_RTDN_SERVICE_ACCOUNT_EMAIL` | The service account Pub/Sub uses to sign push requests; the webhook refuses requests when unset. |
| `GOOGLE_PLAY_RTDN_AUDIENCE` | Audience of the push OIDC token (default: the webhook URL). |
| `PAYMENTS_GOOGLE_PRODUCT_PREFIX` | Product-id prefix (default `postmill`). |

Setup: Google Cloud → **Pub/Sub** → create a topic → grant
`google-play-developer-notifications@system.gserviceaccount.com` the *Pub/Sub Publisher* role →
add a **push** subscription to `https://<your-domain>/payments/webhooks/google` with
*Enable authentication* on (choose a service account; its email goes into
`GOOGLE_PLAY_RTDN_SERVICE_ACCOUNT_EMAIL`, the audience into `GOOGLE_PLAY_RTDN_AUDIENCE`). Play
Console → **Monetize → Monetization setup** → paste the topic name and send a test notification.
Invite the API service account under **Users and permissions** with *View financial data* and
*Manage orders and subscriptions*. Products: subscription ids `<prefix>.<tier>.monthly` / `.yearly`,
or one product per tier with `monthly`/`yearly` base plans. The app must set
`obfuscatedExternalAccountId` to the Postmill organization id at purchase time. Postmill
acknowledges every verified purchase (Play refunds unacknowledged ones after three days). Purchases that do not carry the organization id are rejected.

## Plans

Plans are defined in `pricing.ts` and created dynamically in Stripe as products/prices on first
use. You do **not** need to pre-create Stripe price IDs.

| Plan | Monthly | Yearly | Channels | Posts / month | Team seats | Brand kits | Campaigns | API | MCP | Webhooks | Competitors | Analytics retention | Video exports | Storage |
|------|---------|--------|----------|---------------|------------|------------|-----------|-----|-----|----------|-------------|---------------------|---------------|---------|
| **Starter** | $9 | $90 | 3 | 100 | 1 | 0 | No | No | No | 1 | 1 | 180 days | 15 | 1 GB |
| **Pro** | $29 | $290 | 10 | 1,000,000 | 3 | 2 | Yes | Yes | Yes | 5 | 5 | 548 days | 60 | 5 GB |
| **Team** | $99 | $990 | 30 | 1,000,000 | 10 | 10 | Yes | Yes | Yes | 20 | 20 | 548 days | 200 | 20 GB |
| **Agency** | $249 | $2,490 | 100 | 1,000,000 | 25 | 1,000,000 | Yes | Yes | Yes | 1,000,000 | 50 | 548 days | 600 | 100 GB |

All prices are in USD. Yearly billing is roughly two months free compared to monthly.

## Trials

New organizations start with `allowTrial: true`. When a user subscribes to any plan, the checkout
session is created with `trial_period_days: 30`. The trial flag is cleared once the subscription is
persisted, so each org can trial only once. Operators can force a trial to end immediately via
`POST /billing/finish-trial`.

## Metered limits and enforcement

The `PermissionsService` evaluates every billed action against the org's effective limits: the
base plan limits plus purchased add-ons (the `extra*` columns on `Subscription`) plus any manual
[limit overrides](#manual-overrides). The same merged value feeds the storage upload quota, the
channel-enable gate, and the dashboard usage read.

| Dimension | Counted as | Reset behavior |
|-----------|-----------|----------------|
| Channels | Enabled integrations (not refresh-needed) | Hard cap; excess channels are disabled on downgrade. |
| Posts / month | Posts created since the subscription's monthly anniversary | Billing-month window based on `subscription.createdAt`. |
| Team seats | Enabled org members | Disabled members do not count. |
| Brand kits | Rows in the `AIBrandProfile` table | — |
| Webhooks | Rows in the `Webhooks` table | — |
| Competitors | Rows in `WatchedAccount` | — |
| Video exports | Rows in `Credits` with `type = 'video_export'` | Resets at the start of each billing month. |
| Storage | Bytes used in the `File` table | Hard cap (over-cap writes throw 402); [BYO storage](./storage.md) bypasses it entirely. |

A `POST` or `PATCH` that would exceed a limit throws `SubscriptionException` → HTTP 402 with a
message naming the specific limit and a `url` field pointing to `/billing`.

## Add-ons

Every capped plan dimension can be expanded without changing plans. Eight add-on types exist; each
pack adds a fixed amount and bills monthly alongside the base subscription. Pack sizes and prices
are env-overridable per type:

| Add-on | Default pack | Default price | Pack-size env | Price env |
|--------|--------------|---------------|---------------|-----------|
| Extra storage | 25 GB | $19 / pack / month | `ADDON_STORAGE_GB_PER_PACK` | `ADDON_STORAGE_PRICE_CENTS` |
| Extra video exports | 50 exports | $19 / pack / month | `ADDON_VIDEO_EXPORTS_PER_PACK` | `ADDON_VIDEO_EXPORTS_PRICE_CENTS` |
| Extra channels | 5 channels | $19 / pack / month | `ADDON_CHANNELS_PER_PACK` | `ADDON_CHANNELS_PRICE_CENTS` |
| Extra team seats | 5 seats | $15 / pack / month | `ADDON_TEAM_SEATS_PER_PACK` | `ADDON_TEAM_SEATS_PRICE_CENTS` |
| Extra posts | 500 posts / month | $9 / pack / month | `ADDON_POSTS_PER_PACK` | `ADDON_POSTS_PRICE_CENTS` |
| Extra brand kits | 5 kits | $9 / pack / month | `ADDON_BRAND_KITS_PER_PACK` | `ADDON_BRAND_KITS_PRICE_CENTS` |
| Extra webhooks | 10 webhooks | $9 / pack / month | `ADDON_WEBHOOKS_PER_PACK` | `ADDON_WEBHOOKS_PRICE_CENTS` |
| Extra competitors | 10 competitors | $9 / pack / month | `ADDON_COMPETITORS_PER_PACK` | `ADDON_COMPETITORS_PRICE_CENTS` |

Add-ons are Stripe subscriptions marked with `metadata.addon`. Their quantities are synced back to
the `Subscription` table (the matching `extra*` column) on every relevant Stripe webhook so
effective limits update immediately.

Operational notes:

- **Frontend mirrors:** the frontend reads pack sizes and prices from `NEXT_PUBLIC_ADDON_*`
  variables baked in at build time. If you change a backend `ADDON_*` value, rebuild the frontend
  with matching `NEXT_PUBLIC_ADDON_*` values or the UI shows stale pack sizes/prices. See
  [Configuration](./configuration.md).
- **Price grandfathering:** changing an `ADDON_*_PRICE_CENTS` variable creates a **new** Stripe
  Price used for new purchases only. Existing add-on subscriptions keep billing the old price;
  migrating them to the new price is a manual Stripe operation.
- **Downgrades:** when a plan downgrade prunes excess channels/team seats, it prunes to the
  org's **effective** limits (new plan + surviving add-on packs + overrides) — add-ons survive a
  downgrade.
- **Lifetime, manual, and never-subscribed orgs:** organizations on a lifetime code, with an
  admin-granted (manual) subscription, or with no subscription at all cannot purchase add-ons (the
  UI hides the section and the backend rejects the purchase) — they have no base Stripe
  subscription for add-on items to ride on, and no local row to hold the add-on capacity.
- **Scheduled cancellation:** while `Subscription.cancelAt` is set the UI also hides the add-on
  section and `POST /billing/addons` answers **409** — buying or changing an add-on clears the
  scheduled cancellation on that Stripe item, so it would keep billing past the end date. Resume
  the subscription to change add-ons again.

### Manual overrides

Super-admins can override any numeric limit for a specific org, replacing base + add-ons for that
dimension entirely. This is a **backend-only** surface — there is no UI for it in this repo; it
exists for the separate administration app.

```
PATCH /admin/orgs/:orgId/limit-overrides
```

Body: `{ "overrides": { "<key>": <number|null> } }` where key is one of `channel`,
`team_members`, `posts_per_month`, `brand_kits`, `webhooks`, `competitors`, `storage_gb`,
`video_exports`. A number sets the override, `null` clears it, and an absent key is left
untouched. `analytics_retention_days` is deliberately **not** overridable (a data-lifecycle
decision, not a purchasable quota) and is rejected like any unknown key.

Overrides are stored on `Subscription.limitOverrides` (JSON) and win last in the effective-limits
merge. The endpoint requires super-admin authentication: the admin app sends the super-admin
user's JWT in the custom `auth` header (`auth: <jwt>`) — CSRF is skipped for header auth, and
there is no API-key path.

### Releasing a stuck deletion claim

When an organization or account erasure cancels the payment-vendor subscription and then fails
locally, the durable `OrganizationDeletionIntent` keeps `vendorCanceledAt` set so a retry can
finish erasing the organization. While that claim exists, new invites and member adds are refused
with "Organization is being deleted". The intent records the cancelled subscription binding; the
claim is released automatically only once the organization has a live subscription with a new
binding (for example the owner resubscribes or an operator grants a plan), not while the
just-cancelled local row is still present for teardown. An operator can also release it without a
new subscription:

```
DELETE /admin/orgs/:orgId/deletion-claim
```

This uses the same super-admin authentication as the limit-override endpoint and returns
`{ "id": "<orgId>", "released": true|false }`.

## Self-hosted default

If no payment provider is configured (no `STRIPE_PUBLISHABLE_KEY`, `PAYPAL_CLIENT_ID`, `APPLE_IAP_BUNDLE_ID` or `GOOGLE_PLAY_PACKAGE_NAME`):

- All billing checks short-circuit to "allowed."
- Every organization is treated as `AGENCY`.
- The `/billing` page shows empty packages and does not offer checkout.

This is controlled by `SELF_HOST_PLAN = 'AGENCY'` in the pricing module.

## Webhook setup

Create a Stripe webhook endpoint that points to:

```
POST https://<your-domain>/payments/webhooks/stripe
```

::: tip Upgrading from a release before the payments domain
`POST https://<your-domain>/stripe` still works as a deprecated alias, so an existing dashboard
webhook keeps delivering. Re-point it to `/payments/webhooks/stripe` at your convenience — the
alias will be removed in a later release.
:::

Subscribe to these events:

- `customer.subscription.created`
- `customer.subscription.updated`
- `customer.subscription.deleted`
- `customer.subscription.trial_will_end`
- `invoice.upcoming`
- `invoice.payment_succeeded`
- `invoice.payment_failed`
- `charge.refunded`
- `charge.dispute.created`

Copy the webhook signing secret into `STRIPE_SIGNING_KEY`. The controller rejects events whose
`metadata.service !== 'postmill'` (except for the invoice and charge-refund/dispute events, which
are inspected through their subscription or payment intent). Events are recorded in the
payment-event ledger (the `StripeEvent` table, shared by every provider) for idempotency;
redeliveries of the same `event.id` are ignored.

A full `charge.refunded` or an opened `charge.dispute.created` immediately cancels the
organization's subscription and falls back to the Starter limits only when that charge paid for the
live base subscription. A charge for an add-on, a cancelled duplicate or previous subscription, or
one whose subscription cannot be resolved leaves the live plan untouched and raises an operator
alert instead; a partial `charge.refunded` also leaves the subscription active for an operator to
judge. When the refund came
from `POST /billing/refund-charges`, the endpoint records that choice before calling Stripe, so the
resulting `charge.refunded` webhook honors it even when it arrives while the refund request is still
in flight: `false` keeps the subscription active, while the default `true` path recognizes that the
operator request already cancelled it instead of reporting it as left active. A delayed webhook for
an already-cancelled operator refund never tears down a later resubscription (the recorded row id,
vendor ref and purchase identifier must still match, including legacy rows with a null vendor ref),
and a failed or partial retry preserves any decision already recorded for a charge — finalized or
pending for an earlier attempt — without overwriting it. Every refund/dispute webhook raises an
operator alert (logged warning, audit row when the organization resolves, and an email to
`ADMIN_NOTIFICATIONS_EMAIL` when configured).

## Subscription lifecycle

### Creation and updates

`customer.subscription.created` / `.updated` read `metadata.billing`, `metadata.period`, and
`metadata.uniqueId`, validate the card with a $1 manual-capture authorization (during a trial), and
upsert the org's `Subscription` row. The `totalChannels` column is set to the plan's channel limit.

### Payment failure and dunning

`invoice.payment_failed` for the base plan does **not** immediately downgrade the org. Instead it
enters a 7-day grace period (`GRACE_PERIOD_DAYS = 7`), records `gracePeriodEnd`, and sends a
`budget` notification to the org with a link to `/billing`. Channels and features remain usable
during the grace window.

A failed add-on invoice never opens the grace window or changes the plan. The org gets the same
`budget` notification, and only that add-on's extra capacity is off while its subscription is
unpaid.

### Terminal cancellation

`customer.subscription.deleted` downgrades the org to `STARTER` and prunes excess channels/team
members. The `Subscription` row is **hard-deleted** (`deleteSubscriptionByCustomerId` in
`subscription.repository.ts`, via `deleteMany`); the `deletedAt` column exists but is not used for
cancellation.

### Plan changes

- **Upgrades** apply immediately via a new checkout session or a Stripe subscription update with
  `proration_behavior: 'always_invoice'`.
- **Downgrades** set `pendingTier` on the subscription, update the Stripe price so the next invoice
  uses the lower amount, and apply the new limits at the next billing period (triggered by
  `invoice.payment_succeeded`).

## Operator plan grants

`POST /billing/add-subscription` is a super-admin/operator action that applies a plan without a
vendor purchase. If the organization is still bound to a payment provider, the backend first
cancels that live vendor subscription immediately, with no proration and no refund, then rebinds the
organization to the manual plan. Any refund the customer is owed has to go through
`POST /billing/refund-charges` **before** the grant: afterwards the org is bound to `manual`, so
there is no customer ref and refunds answer `400 No payment customer found for this organization`.

If the vendor cannot cancel — a provider that is no longer configured, or a failed vendor call —
the grant is refused with an error asking the operator to cancel first. An App Store or Google Play
subscription is billed by the store, so only the customer can cancel it in their store settings;
the grant succeeds once it has expired. Auto-renew off still counts as live until then.

If the vendor reports the subscription as already cancelled or absent — for example because a
`customer.subscription.deleted` webhook was missed — the grant proceeds and overwrites the stale
local row in place. No Starter teardown runs, so the grant does not prune channels or team members
before reapplying the new tier. Vendor authentication and network failures are real errors, so they
still refuse the grant. Organizations with no vendor binding are granted without any vendor call.
A grant to an organization on a lifetime plan is refused with a 400: a lifetime plan cannot be replaced.

## Lifetime codes

Operators can mint lifetime codes through the super-admin API. A code is an AES-256-GCM
(`v2:`) value encrypted with the deployment key (`ENCRYPTION_KEY`, or a key derived from
`JWT_SECRET`) — **not** a JWT — so the operator never handles the key directly.

```
POST /admin/lifetime-codes
```

The separate admin app authenticates as a super-admin and sends the JWT in the custom `auth`
header. Body `{ "count": 1 }` is optional (`1`–`10000`, default `1`); the response is
`{ "codes": ["v2:…"], "count": 1 }`. The route carries `SuperAdminGuard` and an explicit
`isSuperAdmin` check, so a tenant org owner gets `403` and no code is minted. Treat the returned
codes as bearer entitlements: they are not logged or stored at mint time.

Redeem a code with `POST /billing/lifetime` and body `{ "code": "v2:…" }`. The handler decrypts it
with `AuthService.fixedDecryption`, applies the `AGENCY` plan permanently (`isLifetime: true`), and
records the decrypted plaintext in `UsedCodes` so the same code cannot be reused and in
`RedeemedLifetimeCode` as a permanent tombstone. The tombstone has no organization link, so deleting
the redeeming org (or its owner user) cannot free the code for a second redemption. `UsedCodes` is
kept as a detached legacy-visible receipt (`orgId` becomes `NULL`) so v1.7.0 replicas still reject
the code during a rolling upgrade, and an insert trigger mirrors legacy-written receipts into
`RedeemedLifetimeCode` before detached rows can be cleaned up. Redemption is
tenant self-service for members with `billing:manage` (the `/billing/lifetime` page); only minting
is operator-only.

This path is intended for special deals, migration credits, or operator-granted exceptions.

## Charges, refunds, and cancellation

- `GET /billing/charges` lists succeeded charges and links to Stripe receipts/PDFs.
- `POST /billing/refund-charges` refunds specific charge IDs and, by default, immediately cancels
  the vendor subscription so a refunded customer cannot keep renewing. Body
  `{ "chargeIds": ["ch_…"], "cancelSubscription": true }`; pass `"cancelSubscription": false` to
  keep the subscription active for a goodwill or partial refund (the later `charge.refunded`
  webhook honors that choice and only alerts/audits). The response is
  `{ refunded, failed, cancelled }`. **Operator-only:** the caller must be a super-admin
  (`User.isSuperAdmin`); a tenant org owner gets 403. If the refund succeeds but vendor
  cancellation fails, the request answers 400 with the refunded charge IDs and the operator can
  retry cancellation with `POST /billing/cancel-subscription`.
- `POST /billing/add-subscription` grants a manual plan and is likewise **operator-only**
  (super-admin). Tenants cannot grant themselves a paid plan.
- `POST /billing/cancel` schedules cancellation at period end and emails the operator-defined
  billing address with the user's feedback. An optional reason and comment are also stored in
  `SubscriptionCancellationFeedback`; storing feedback and the operator email are best-effort and
  never block the cancellation. Owners get one confirmation email per scheduled cancellation.
- `POST /billing/resume` undoes a scheduled cancellation, and `POST /billing/cancellation-feedback`
  adds feedback to a cancellation that is already scheduled.
- `POST /billing/cancel-subscription` cancels immediately.
- `GET /billing/portal` returns the provider's management link (Stripe Customer Portal; the store's
  subscription page for app-store providers). Providers without one answer 400
  `PAYMENTS_UNSUPPORTED` and the button is hidden.

Every billing mutation requires the `billing:manage` RBAC permission. Billing-state reads (`GET /billing`, `/config`, `/check/:id`, `/check-discount`, and `/is-trial-finished`) require `billing:read`; charge history and the payment portal (`GET /portal`) remain restricted to `billing:manage`.

## Related

- [Configuration](./configuration.md) — full env var reference including every payment provider and add-on pack sizes
- [Writing a payment provider](../developer-docs/payment-providers.md) — add a provider that isn't shipped
- [Security](./security.md) — webhook signature verification and audit logging
- [Settings](../user-guide/settings.md) — the Team & Roles tab where the `billing:manage` permission is granted
- [Subscription & Billing](../user-guide/subscription-and-billing.md) — end-user guide to plans, add-ons, and the `/billing` UI

> Verified against v2.0.0
