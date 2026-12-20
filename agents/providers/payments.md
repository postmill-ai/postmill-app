# Payments providers (`payments` domain)

Subscription billing through the ProviderKernel: Stripe, PayPal, the Apple App Store, Google
Play, or a provider you add. Sibling docs: `agents/billing.md` (the 402 gate, plan table,
`PaymentsService` surface), `agents/providers/overview.md` (kernel essentials), `agents/jobs.md`
(the expiry cron). Human-facing setup per provider: `docs/operations-guide/subscriptions.md`.

## Shape of the domain

| Fact | Detail |
|---|---|
| Configuration | **Platform `.env` keys only** — never per-org BYOK, never a settings-kit surface. A provider is *enabled* when its `enabledBy` key is set; the rest of its keys are validated at boot with a warning. |
| Master switch | `billingEnabled()` in `libraries/helpers/src/billing/payments.env.ts` = "at least one provider enabled". This replaced `!!process.env.STRIPE_PUBLISHABLE_KEY` everywhere; a grep-guard spec (`apps/backend/src/__tests__/no-direct-stripe-env.spec.ts`) fails the build on a new raw `process.env.STRIPE_*` read outside the Stripe adapter. |
| Default web provider | `PAYMENTS_PROVIDER=<id>` (bare or `id@v1`). Unset + one web provider → it. Unset + several → `Logger.error` at boot + deterministic pick (table order, Stripe first). Native providers are rejected as a web default. Logic: `resolveDefaultWebPaymentProvider()`; boot log in `PaymentsConfigService.onModuleInit`. |
| Org binding | `Subscription.provider` (which provider bills the active row; `'manual'` for lifetime/admin grants) and `Organization.paymentProvider` + `paymentId` (the vendor customer/account ref: Stripe customer, PayPal subscription id, Apple originalTransactionId, Google purchaseToken). **An org is locked to the provider it first subscribed through, even after lapsing** (product decision 2026-09-21); an operator clears `paymentProvider`/`paymentId` (and any old subscription row) to let it switch. Resolution order in `PaymentsService.resolveOrgProvider`: subscription's provider → org's `paymentProvider` → default web provider → default native provider (so a never-subscribed org on a native-only deployment sees the store copy, never web purchase buttons). `GET /billing/config` exposes the lock as `org.lockedTo`. |
| Two families | `capabilities.checkoutMode`: `hosted`/`embedded` = the web app starts the purchase (`createCheckout`); `native` = a mobile app buys through the store and the server only verifies (`verifyPurchase`) + consumes store notifications. |
| Webhooks | `POST /payments/webhooks/:provider` (public; the vendor signature is the auth). `POST /stripe` is a deprecated alias. Unknown/unconfigured provider → 404, bad signature → 401, ledger claim failure → retryable 500, apply error → retryable 500 with the claim released, completion error after apply → retryable 500 with the claim and durable `appliedAt` marker kept (redelivery retries completion only), duplicate during an unexpired claim → retryable 409 (nothing runs). |
| Idempotency | `PaymentEvent` ledger (`@@map("StripeEvent")`, `id` = raw vendor event id + `provider`, `leaseUntil?` = in-flight webhook lease; `null` = done, `appliedAt?` = durable apply-committed marker) plus `PaymentEventEffect` per-event pending-intent/completed side-effect markers. A webhook claims its id with a lease **before** any side effect: a completed event is acknowledged, a duplicate that finds an unexpired lease answers a retryable 409 and runs nothing, an expired lease (crashed delivery) is taken over atomically, each repeatable effect claims a pending intent before running and marks it completed with `completedAt` + result after, each normalized event records an event-applied marker, success records `appliedAt` then clears the lease, and a failed apply releases the claim so redelivery retries. A delivery that finds `appliedAt` reacquires the lease and retries only completion, and a pending/completed effect intent makes tracking, cancellation/dunning notifications, vendor card checks/pending-tier/add-on transitions at-most-once even if the process crashed or the post-effect marker write failed before `appliedAt` persisted (a post-effect marker failure keeps the claim; a thrown effect failure discards its pending intent so redelivery retries). `skipRecord` on a receipt acknowledges foreign traffic without a row (Stripe other-app events, Apple other-app/other-environment notifications, Google other-package pushes). `id` stays the sole PK: vendor id formats are disjoint by construction, and adapters derive fallback ids from the payload (sha256), never from the clock. Synthetic `reminder:{provider}:{subscriptionId}:{kind}:{chargeDate}` rows claim with a null lease (done) before sending and are released on send failure; they dedupe webhook/cron delivery for one charge. |

## Division of labour — adapter vs orchestrator

The **adapter** (`libraries/providers/<id>/src/v1/payments.adapter.ts`, implements
`PaymentsCapability` from `kernel/src/domains/payments.ts`) talks to the vendor only: creates
checkouts, mutates vendor subscriptions, verifies webhooks/receipts and translates vendor payloads
into `NormalizedPaymentEvent`s. **It never sees the database.** Prices reach it through the
request (`PaymentsPlanPrice` / `PaymentsAddonSpec`) because provider packages depend on the
kernel only — they cannot import `pricing.ts`.

The **orchestrator** (`libraries/nestjs-libraries/src/payments/payments.service.ts`,
`PaymentsService`) owns every database transition: subscription rows, dunning grace
(`_enterGracePeriod`, 7 days, live-status guard via `fetchSubscriptionState`), audit
(`billing.subscription.changed`), purchase tracking, pending downgrades, add-on quantity sync,
webhook idempotency, the `$1` card check decision (`requiresCardCheck` × `org.allowTrial` ×
`capabilities.cardCheck`). **`applyEvent(providerId, event)` is the single sink** — webhooks,
native receipt verification (`POST /billing/native/verify`), post-checkout polling
(`pullSubscription`) and the expiry cron all end there.

Org resolution inside `applyEvent`: by `customerRef` scoped to the provider; else by `orgIdHint`
(Apple `appAccountToken`, Google `obfuscatedExternalAccountId`, PayPal `custom_id`), which binds the
org to that ref (`updateCustomerId`) on `subscription.activated` — this is also how Google's rotated
`linkedPurchaseToken` and PayPal's first activation attach. PayPal also carries the hint on its
recovery `subscription.updated` events; on an update the hint never binds or re-points the org, it
only resolves a same-provider live-row collision so the stale guard can verify the event's own
subscription at the vendor and cancel a duplicate (or ignore a delayed event). A hint can never
steal an org whose live subscription belongs to a different provider; the adapter's signature
verification is what makes a hint trustworthy.

Operator plan grants (`POST /billing/add-subscription`) go through
`PaymentsService.grantSubscription`: it reads the bound provider's live state and calls the
adapter's `cancelNow` **before** `SubscriptionService.addSubscription` rebinds the org to
`manual`. The domain refuses the grant with a 400 when the provider cannot cancel (a disabled
provider, or a failed vendor call) instead of orphaning a subscription that can keep charging.
For an App Store or Google Play subscription only the customer can cancel, in their store
settings; the grant succeeds once it has expired, and auto-renew off still counts as live until
then. If the vendor confirms the subscription is already canceled or gone (such as a missed
`customer.subscription.deleted` webhook), the grant proceeds and its row upsert overwrites the
stale local row in place, with no Starter teardown; vendor auth/network failures still refuse it.
Unbound orgs make no vendor call. `cancelNow` reports `{ canceled: false }` when the vendor had
nothing left to cancel.

## Capability flags → methods

Declared in `capabilities`; `runPaymentsConformance` (`kernel/src/testing/conformance.ts`)
fails the module when a flag is true and its method is missing, or a family is missing its base set.

| Flag / mode | Required methods | Orchestrator behaviour when `false` |
|---|---|---|
| `checkoutMode: hosted \| embedded` | `ensureCustomer`, `createCheckout`, `setCancelAtPeriodEnd`, `cancelNow`, `checkoutStatus` | — |
| `checkoutMode: native` | `verifyPurchase` | `/billing/embedded`, `/subscribe`, `/change-plan` etc. → 400 `PAYMENTS_UNSUPPORTED` |
| `portal` | `manageUrl(customerRef, returnUrl)` — vendor portal or the store's subscription page | `/billing/portal` → 400; `GET /billing/config` returns `manageUrl: null` |
| `proration` | `previewProration` | `/billing/prorate` → `{ price: 0 }` |
| `addons` | `upsertAddon`, `cancelAddon`, `cancelAddons`, `listAddonQuantities` (optional `listPastDueAddonTypes`) | `/billing/addons` → 400 |
| `refunds` | `refund` | `/billing/refund-charges` → 400 |
| `chargesHistory` | `listCharges` | `/billing/charges` → `[]` |
| `promoCodes` | `checkDiscount`, `applyDiscount` | `/billing/check-discount` → `offerCoupon: false` |
| `trials` | `finishTrial` (web providers) | `/billing/finish-trial` no-op |
| `cardCheck` | `verifyPaymentMethod` | no authorise-and-void on trial activation |
| `planChange` | `changePlan` (upgrade / downgrade / undo), optionally `commitPendingTier` | `/billing/change-plan` → 400 |
| `periodEndCancel` | (semantics of `setCancelAtPeriodEnd`) | the adapter cancels at the vendor **now** and returns the period end as `cancelAt`; the orchestrator keeps the row and the `payments-expire-canceled` cron tears it down after `cancelAt` (+1 day slack) |

`verifyPaymentMethod` returns `false` **only** for a definitive rejection (a decline, or a request
the vendor will never accept for this payment method); the adapter must already have detached the
card and cancelled the vendor subscription. Transient vendor/network failures must **throw**:
`applyEvent` lets the error escape, `handleWebhook` answers 500 and releases the claim so redelivery retries, and the
vendor's redelivery retries the activation. Never acknowledge a transient failure as an invalid
card — that permanently drops a legitimate trial. If the card-check marker write fails (or the
process crashes after the check), the pending `PaymentEventEffect` intent is indeterminate and is
never treated as definitive `false`: redelivery does not repeat the `$1` authorization, and the
orchestrator calls `cancelNow` to tear down the vendor subscription before denying the trial
(staying retryable if the cancellation fails, or if the adapter has no `cancelNow` hook).

Optional hooks any provider may implement: `fetchSubscriptionState` (live-status guard before
entering grace, and before an update clears an existing grace marker; also the authoritative-state
check before an update may recreate a torn-down subscription — without it the vendor's word is final
for grace but an update can never recreate a row), `pullSubscription(providerRef)` (poll fallback
for vendors whose webhooks lag the checkout redirect), `commitPendingTier`, `cancelSubscription(customerRef,
providerSubscriptionRef)` (cancels one specific subscription at the vendor without touching the org's
other subscriptions — used to stop a duplicate checkout; native stores omit it because only the
customer can cancel there).

Store notifications are historical snapshots, and a vendor may replay one after a newer failure.
Apple therefore derives a `DID_RENEW`'s `subscriptionStatus` (and its `subscription.updated`) from
the live subscription-status API, falling back to the signed transaction expiry when that lookup
returns no state (`null`). Never label a renewal `active` from the payload alone: doing so clears an
open dunning grace window and restores the paid tier without payment.

## Normalized events

| Event | Carries | Orchestrator does |
|---|---|---|
| `subscription.activated` / `subscription.updated` | `state` (`tier`, `period`, `status`, `identifier` = app purchase id, `providerSubscriptionRef`, `isTrialing`, `cancelAt?`, `pendingTier?`), `requiresCardCheck?` | Ordering guard when the org has no live row: `updated` is reconciled via `fetchSubscriptionState` and only an active/trialing live state may recreate the row (a stale canceled snapshot is ignored); an `activated` event is rejected on an explicit non-entitled live state but falls back to its snapshot only when the vendor reports no state (`null`); a live lookup that throws leaves either event unapplied, so the webhook answers 500 and the vendor redelivers, and a first native purchase (`POST /billing/native/verify`) answers 500 and writes no row while the store's lookup is down. Then `incomplete` ⇒ `{ok:false}` (recorded, no row); an `activated` or `updated` whose ref/identifier differs from a live row billed by the same provider is checked against the vendor: if the event's own subscription is still `active`/`trialing` it is a duplicate from a second completed checkout and is cancelled at the vendor via `cancelSubscription` (operator-visible warning logged); otherwise it is ignored as a delayed event for a replaced subscription (logged, recorded), unless an activation carries a matching `previousCustomerRef` (vendor-asserted token rotation), while a lapsed row re-binds freely and an update over a manual/lifetime row applies; card check for trial orgs; `updated` + `active\|trialing` clears grace **only after the live subscription confirms paid** (a rejected live lookup stays retryable); a re-bind + `active\|trialing` clears it outright; audit; `createOrUpdateSubscription(..., provider)` persists the ref; an `updated` snapshot matching the approval-pending target (PayPal's approval snapshot) keeps the paid tier/period, promotes the approved target to `pendingTier`/`pendingPeriod` and clears `pendingApprovalTier`/`pendingApprovalPeriod`; an `updated` snapshot matching an already-approved `pendingTier`/`pendingPeriod` keeps the paid row and re-records the pending change (capturing a changed period); `pendingTier` ≠ tier ⇒ `setPendingTier`; a snapshot that raises the tier ⇒ **clear** the pending downgrade (even if the snapshot still echoes the old marker) |
| `subscription.past_due`, `payment.failed` | `providerSubscriptionRef?`; failed invoices also carry `isAddon?` | A base-plan failure whose ref differs from the org's live `Subscription.providerSubscriptionRef` (or legacy `identifier`) is ignored as a delayed event for a replaced subscription before live verification, grace writes, `endTrial`, or notification. Otherwise base-plan failures enter `_enterGracePeriod` (live check when `fetchSubscriptionState` exists) + `budget` notification linking `/billing`; a `subscription.past_due` that genuinely engages dunning also clears `Organization.isTrailing` (a trial that ended unpaid is over — the finish-trial gate must report finished); add-on failures only send the `budget` notification and never change organization grace or tier |
| `subscription.canceled` | `providerSubscriptionRef?`, `identifier?` (legacy-row fallback), `preservePaidTime?` | stale ref/identifier ⇒ ignored (logged, no teardown); only when the adapter marks the event `preservePaidTime` (PayPal's mid-period `BILLING.SUBSCRIPTION.CANCELLED`) and the live row is for the same subscription ref and already has a **future `cancelAt`**, acknowledge/record the event and leave the row for `payments-expire-canceled` (paid time is preserved); otherwise (including every refund/void/revoke/delete event from Stripe, Google and Apple) `cancelAddons` (when the provider bills add-ons) then `deleteSubscription` (prunes to STARTER limits) + audit `deleted` |
| `payment.succeeded` | `amountCents?` (falls back to the plan price), `currency`, `isAddon`, `subscriptionStatus?` (**must be the vendor's live status at payment time**, never assumed), `providerSubscriptionRef?`, `userIdHint?`, `trackingRef?` | add-on ⇒ nothing; stale ref ⇒ ignored before any side effect; `TrackService` purchase; only when `active\|trialing`: clear grace, `commitPendingTier` at the vendor (when a tier is pending), then apply + clear `pendingTier`/`pendingPeriod` — including updating `Subscription.period` for an approved period change (a vendor failure leaves the marker for the redelivery) |
| `payment.refunded` | `providerChargeRef?`, `providerSubscriptionRef?` (the paid subscription, when the vendor resolves it), `isAddon?`, `amountCents?`, `currency?`, `fullRefund` (false = partial) | Alert an operator (warning + audit + `ADMIN_NOTIFICATIONS_EMAIL`). Auto-revocation is scoped to the live base subscription: only a **full** refund whose `providerSubscriptionRef` matches the live `Subscription.providerSubscriptionRef` and is not an add-on immediately calls `cancelNow` and tears down the local subscription (prunes to STARTER) before alerting. A charge for an add-on, a cancelled duplicate or replaced subscription, or one whose subscription cannot be resolved only alerts and leaves the live plan untouched. A vendor cancellation failure alerts and rethrows so the webhook retries. Honors the operator refund path's durable prewritten `PaymentRefundDecision` for the charge: `cancelSubscription: false` suppresses auto-revocation, and a completed default-path cancellation leaves a newly resubscribed row untouched while alerting that the refunded subscription was already cancelled |
| `payment.disputed` | `providerChargeRef?`, `providerSubscriptionRef?`, `isAddon?`, `providerDisputeRef?`, `amountCents?`, `currency?`, `reason?` | Alert an operator (warning + audit + `ADMIN_NOTIFICATIONS_EMAIL`). An opened dispute immediately calls `cancelNow` and tears down the live local subscription before alerting **only when** `providerSubscriptionRef` matches the live base subscription and it is not an add-on; a dispute of an add-on, stale/replaced subscription, or one that cannot be resolved alerts only and leaves the live plan untouched. A vendor cancellation failure alerts and rethrows so the webhook retries |
| `addons.changed` | — | `listAddonQuantities` × `addonPackSize` → `updateAddonQuantities`; types reported `past_due` by the optional `listPastDueAddonTypes` keep their existing extra columns out of the update payload so their paid capacity is preserved during dunning (the final cancellation writes zero). `pruneToPlanLimits` still runs on every sync (idempotent, so redelivery after a partial failure converges) and disables excess channels and seats immediately |
| `subscription.renewal_upcoming` | `kind` (`trial_end`/`renewal`), exact or normalized-fallback `amountCents`/`currency`, `chargeDate`, tier/period, optional provider subscription ref | Sends a transactional owner-only email through `NotificationService`; trial reminders at 3 days and yearly renewals at 7 days, no ordinary monthly reminders. Billing-off, cancelled, deleted, manual/lifetime, and duplicate per-charge claims no-op. |

`NormalizedSubscriptionState` also carries optional `trialEndsAt`, `currentPeriodEnd`, `upcomingAmountCents`, and `upcomingCurrency`. Stripe maps `customer.subscription.trial_will_end` plus `invoice.upcoming` (with invoice preview for the trial amount); PayPal, Apple, and Google expose schedule/price state for the daily `payments-renewal-reminders` fallback. The fallback refreshes live state before sending and reconciles null or elapsed schedules on existing rows.

PayPal omits `billing_info.next_billing_time` once a subscription is CANCELLED. The adapter reads the
live subscription on `BILLING.SUBSCRIPTION.CANCELLED` and derives the paid-through date from
`billing_info.cycle_executions[].current_cycle.period.end_time` first — the period actually paid for,
which stays correct after an approved plan/period revision — and falls back to
`billing_info.last_payment.time` plus the period that charge actually covered: the live plan period
when the amount matches the live plan price; otherwise it compares the charge against the priced
plans across every Postmill catalog product (the old tier may differ after an approved revision) and
uses the opposite period only when the charge matches an opposite-period plan and no live-period
plan. A charge matching neither (or matching both periods, ambiguous) keeps the live period rather
than guessing. That keeps a mid-period cancel as `subscription.updated` with `cancelAt` (for both the
in-app cancel and a cancel made at paypal.com). Only when the derived paid-through date is absent or
already elapsed does it emit `subscription.canceled` (marked `preservePaidTime`) for immediate
teardown, or deferral when the live row already holds a future `cancelAt`.

PayPal's `BILLING.SUBSCRIPTION.RE-ACTIVATED` (a suspended subscription restored) normalizes to
`subscription.updated`, **not** `subscription.activated`: it is dunning recovery for the org's
already-bound subscription ref, so it clears that ref's grace marker. Like `UPDATED` it carries the
`orgIdHint` from `custom_id` so a missed activation's duplicate checkout can still reach the stale
guard and be cancelled at the vendor. The hint never rebinds an org: a re-activation for a different
subscription id leaves the original subscription's state untouched, and is ignored as stale unless
the vendor reports that other subscription still live, in which case it is cancelled as a duplicate.
Because it clears the marker, the adapter reads the **live** subscription rather than trusting the
payload: a late `RE-ACTIVATED` delivered after a newer suspension reports `past_due`, so it is not
treated as a recovery.

PayPal's `PAYMENT.SALE.REFUNDED` and `PAYMENT.SALE.REVERSED` normalize to `payment.refunded`, and
`CUSTOMER.DISPUTE.CREATED` to `payment.disputed`. A refund/reversal resource names the sale rather
than the subscription, and a dispute names the disputed sale transaction, so the adapter reads the
sale (`GET /v1/payments/sale/{id}`) to carry its `billing_agreement_id` as `customerRef`; a missing
sale or a sale with no billing agreement is ignored, while a transient lookup failure stays
retryable. Both carry the subscription id as `providerSubscriptionRef` and `isAddon: false` (PayPal
has no add-ons) so auto-revocation stays scoped to the live base subscription. A refund's
`fullRefund` comes from the live sale state/amount so partial refunds only alert the operator.

`WebhookReceipt.events: []` means "nothing to apply" (still recorded); `ackBody` is returned
verbatim to the vendor (Pub/Sub, challenge handshakes). A signature only proves vendor origin,
not subscription ownership: invoice objects carry no `service` metadata, so the Stripe adapter
retrieves the invoice's subscription and returns `skipRecord` for every invoice whose
subscription is not `postmill`-tagged. A foreign app's invoice on a shared Stripe customer must
never clear grace, open dunning, track a purchase, or apply a pending tier.

The same ownership rule applies to customer-scoped reads: `_activeSubscriptions` (and the
cancel/finish-trial/discount lookups) only consider `service=postmill` subscriptions, so another
application's subscription on a shared Stripe customer is never selected as the org's base or
add-on subscription, cancelled, re-priced, prorated, or used as its live state.

The same ownership rule applies to customer-scoped charge reads: `listCharges` and
`checkDiscount` only include a charge when its invoice subscription (or, for a one-off charge,
its payment intent) carries `metadata.service === 'postmill'`. Another application's charge on a
shared Stripe customer must never appear in the org's billing history or satisfy the discount
threshold. `refund` applies the rule before creating a refund: the charge must belong to the
resolved customer **and** resolve to a Postmill-owned invoice subscription or payment intent, so a
foreign charge id on a shared customer is returned as failed instead of refunded.

## Env keys

Every provider's keys live in **two lockstep places**: the adapter's `requiredEnvKeys` (first =
the enabling key) and the row in `PAYMENT_PROVIDER_ENV` (`libraries/helpers/src/billing/payments.env.ts`).
`apps/backend/src/__tests__/payments-env-lockstep.spec.ts` fails when they drift or a row has no
module. The helpers table exists because the master switch is evaluated in leaf services, Inngest
activities, MCP tools and Next.js server layouts (`apps/frontend/src/app/payments.vars.ts`) that
have no kernel access. Never read a vendor key anywhere else.

| Provider | Enabling key | Other keys | Mode |
|---|---|---|---|
| `stripe` | `STRIPE_PUBLISHABLE_KEY` | `STRIPE_SECRET_KEY`, `STRIPE_SIGNING_KEY`, optional `STRIPE_DISCOUNT_ID` | embedded |
| `paypal` | `PAYPAL_CLIENT_ID` | `PAYPAL_CLIENT_SECRET`, `PAYPAL_WEBHOOK_ID`, optional `PAYPAL_ENV`, `PAYPAL_BRAND_NAME` | hosted |
| `apple` | `APPLE_IAP_BUNDLE_ID` | `APPLE_IAP_ISSUER_ID`, `APPLE_IAP_KEY_ID`, `APPLE_IAP_PRIVATE_KEY`, `APPLE_IAP_APP_APPLE_ID`, optional `APPLE_IAP_SANDBOX_ORG_IDS`, `APPLE_IAP_ENV`, `APPLE_IAP_ALLOW_SANDBOX`, `PAYMENTS_APPLE_PRODUCT_PREFIX`, `APPLE_IAP_ROOT_CA_BASE64` | native |
| `google` | `GOOGLE_PLAY_PACKAGE_NAME` | `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON`, optional `GOOGLE_PLAY_RTDN_SERVICE_ACCOUNT_EMAIL` (webhook fails closed without it), `GOOGLE_PLAY_RTDN_AUDIENCE`, `PAYMENTS_GOOGLE_PRODUCT_PREFIX` | native |

`Subscription.providerSubscriptionRef` stores the vendor subscription the live row represents (Stripe `sub_…`, PayPal `I-…`, Apple `originalTransactionId`, Google `purchaseToken`). Cancel/update/sale events carry it, and `PaymentsService` ignores one whose ref (or, for legacy rows without a stored ref, whose `identifier`) differs from the live row as a delayed event for a replaced subscription. For subscription updates only a row billed by the same provider is compared, so an update over a manual (admin-granted) or lifetime row applies as the checkout that supersedes it. PayPal/Apple/Google rows were backfilled from `Organization.paymentId`; Stripe's customer ref is shared across subscriptions, so its legacy rows learn the ref on their next event and fall back to `identifier` until then.

Org binding rules (`PaymentsService._resolveEventOrg`): by `(customerRef, provider)` first. A vendor `orgIdHint` binds an org **only on `subscription.activated`** and never re-points an org bound to a *different* provider (the locked rule — logged at `warn` with the operator escape hatch). On `subscription.updated` (PayPal's recovery updates) the hint never binds: when it names an org with a **live** same-provider row whose stored ref/identifier differs from the event's, the resolver returns the hinted org with `rebound: false` so the stale guard can verify the event's subscription at the vendor and cancel it if still live; otherwise the update resolves no org. A same-provider re-bind is refused while the org has a **live** row on that provider — `isSubscriptionLive` in `database/prisma/subscriptions/subscription.liveness.ts`: exists, not deleted, dunning grace not lapsed, `cancelAt` not more than a day in the past — unless the event carries `previousCustomerRef` equal to the org's current ref (Google `linkedPurchaseToken`). A lapsed org (torn down, lapsed grace, or a missed teardown webhook past `cancelAt`) re-binds freely, and the re-bind clears the row's stale `gracePeriodEnd`/pending tier and approval markers (the upsert never touches them). Cancel/past-due/payment events must be emitted by ref alone. Support signature of a grace-lapsed re-bind: if the *old* store subscription later recovers at the vendor, the vendor keeps billing the dead ref while Postmill tracks the new one — its events resolve by ref to nothing and no-op; the customer should cancel the old subscription in the store.

Flag matrix as shipped:

| Provider | portal | proration | addons | refunds | promoCodes | trials | cardCheck | chargesHistory | periodEndCancel | planChange |
|---|---|---|---|---|---|---|---|---|---|---|
| stripe | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| paypal | – | – | – | ✓ | – | ✓ (trial cycle; `finishTrial` unsupported) | – | ✓ | – (immediate cancel + `cancelAt`) | ✓ (revise; approval-gated, expected next cycle, recorded pending until `payment.succeeded`) |
| apple | ✓ (store page) | – | – | – | – | ✓ (intro offer) | – | – | – (store cancels) | – |
| google | ✓ (store page) | – | – | – | – | ✓ | – | – | – (store cancels) | – |

Frontend branches: `apps/frontend/src/components/billing/first.billing.component.tsx` on
`useVariables().payments.checkoutMode` (embedded → Stripe.js form, hosted → "Continue with
<Provider>" redirect, native → store copy); `main.billing.component.tsx` and
`settings/subscription/subscription.panel.tsx` hide portal/proration/coupon/add-on/resume/plan-change
affordances from `GET /billing/config` (`useBillingConfig`), gate "charged the prorated difference
today" copy on the provider's `proration` capability (PayPal revisions start at the next billing
date), hide add-ons while `cancelAt` is set, and render "managed through the app store" +
`manageUrl` for native orgs. `CheckPayment` forwards `?subscription_id=`/`?ref=` from the
return URL to `/billing/check/:id?ref=`.

## HTTP surface

- `GET /billing/config` — `{ enabled, defaultProvider, providers[{providerId, displayName, checkoutMode, publicKey?}], org: { provider, checkoutMode, capabilities, manageUrl } | null }`. The billing UI branches on this; no secret ever appears.
- `POST /billing/embedded` / `POST /billing/subscribe` — first purchase → vendor checkout (`{client_secret, auto_apply_coupon?}` for embedded, `{url}` for hosted); an org whose row is billed by the resolved provider and has a bound customer ref → in-place upgrade (`{id}` / `{portal}` / `{url}`); only a `provider = 'manual'` admin-granted row, or one without a bound customer, starts a new checkout; lifetime rows (`isLifetime`) are refused with a **400** before binding the provider, creating a customer, or making any vendor call. Vendor cancellation leaves lifetime rows in place. When the provider applies the upgrade (not on a portal fallback), any scheduled downgrade is cancelled locally + at the vendor.
- `GET /billing/check/:id?ref=` — 2 = landed, 1 = abandoned, 0 = keep polling; `ref` lets `pullSubscription` reconcile before the webhook.
- `POST /billing/native/verify { provider, payload }` (`billing:manage`) — store purchase handover.
- `POST /payments/webhooks/:provider`; `POST /stripe` (deprecated alias).
- Everything else on `/billing/*` is unchanged (see `agents/billing.md`).

## Adding a provider

Follow the skill `agents/skills/add-payments-provider/SKILL.md`. In short: scaffold
`libraries/providers/<id>` (or add a `payments.adapter.ts` to an existing package — `apple` and
`google` already host auth/ai modules), implement `PaymentsCapability` with honest flags, lazy
SDK client (`create()` must be pure), `receiveWebhook` that **verifies before parsing**, add the
`PAYMENT_PROVIDER_ENV` row, register (`providers.generated.ts`, `tsconfig.base.json`,
`apps/backend/package.json`), write the adapter spec with the vendor SDK mocked plus a
`runPaymentsConformance` spec, then update `PROVIDERS_INVENTORY.md`, `.env.example`, this doc's
env table and `docs/operations-guide/subscriptions.md`.

## Invariants

- Adapters never touch Prisma or `pricing.ts`; the orchestrator never calls a vendor SDK.
- Add-on mutations are serialized by the orchestrator per organization + type with a Redis lock
  that is renewed while the vendor/write-through sequence runs and ownership-checked before side
  effects and immediately before each local write (customer binding and add-on quantities), so a
  stale owner that lost the lock never completes the write-through. Stripe `upsertAddon` charges
  increases immediately with `proration_behavior: 'always_invoice'` and applies decreases with
  `proration_behavior: 'none'` — no credit is issued for the unused time (KAN-2795). Stripe creates
  carry a purchase-generation idempotency key derived from the latest terminal or incomplete add-on
  subscription, so a retry after lock expiry (including replacing an incomplete add-on that the
  first attempt canceled) dedupes against the first create while a re-purchase after cancellation
  gets a fresh key. Duplicate add-on subscriptions left by the pre-serialization race
  are never cancelled automatically; an operator reconciles them and any refund.
- Webhook handlers verify the signature first, and `receiveWebhook` must throw
  `PaymentsWebhookVerificationError` (→ 401) on failure — never return `events: []`.
- Claim the ledger event id **before** any side effect, with a webhook processing lease; success records the durable `appliedAt` marker before clearing the lease and a failed apply releases the claim (a thrown error must stay retryable). A duplicate of an in-flight claim answers a retryable 409, an expired lease may be taken over, and a redelivery that sees `appliedAt` retries only completion (never re-applies side effects). Repeatable apply effects (tracking, notifications, vendor commits/card checks, per-event applied markers) must go through the `PaymentEventEffect` ledger: claim a pending intent before running and mark it completed with `completedAt` + result after, so a crash or post-effect marker write cannot replay them; discard a pending intent when the effect itself throws so redelivery can retry. A post-effect marker failure must keep the claim instead of releasing for a full re-apply. A pending card-check intent must not take the definitive-rejection path: the orchestrator cancels the vendor subscription before denying the trial and keeps the event retryable if teardown fails.
- Native `verifyPurchase` derives entitlement state from the vendor's **current** transaction
  (Apple's status-item `signedTransactionInfo`), never from the receipt the app submitted. A
  replayed older receipt must not restore a tier, period, expiry, or pending schedule the store
  has since changed.
- Vendor events are unordered snapshots and `Organization.paymentId` survives teardown: a
  `subscription.updated` for an org with no live local row must be reconciled against
  `fetchSubscriptionState` before it may recreate the row. Never trust a delayed snapshot to
  resurrect paid access after `subscription.canceled`.
- Vendor events are unordered snapshots: activation/cancel/update/sale events must match the live row's
  `providerSubscriptionRef` (or legacy `identifier`) before mutating it. A delayed event for a
  replaced subscription is logged and ignored — never allowed to delete, overwrite, or downgrade
  the org's current subscription. When the vendor confirms a mismatched activation/update
  subscription is itself still live, it is a duplicate from a second checkout: cancel that
  specific subscription at the vendor (`cancelSubscription`, when supported), keep the stored
  row, and raise a billing-operator alert (warning + `billing.subscription.duplicate_cancelled`
  audit row + optional `ADMIN_NOTIFICATIONS_EMAIL` email) carrying both subscription refs so the
  kept first charge can be inspected/refunded. PayPal activation and recovery-update snapshots carry the org hint so a hinted duplicate
  collision resolves to the org without rebinding it and still reaches this check. Only a live row
  blocks replacement: a lapsed row re-binds freely, and a vendor-asserted rotation
  (`previousCustomerRef` matching the stored ref) supersedes it.
- `finishTrial` is idempotent: when the customer has no trialing base subscription (the trial ended
  at the vendor before the webhook cleared the org's trial flag), the adapter no-ops. A repeated
  `/billing/finish-trial` must never 500.
- Stripe metadata keys (`service`, `billing`, `period`, `uniqueId`, `userId`, `ud`, `addon`,
  `pendingTier`) are a wire contract with live subscriptions — do not rename. Because metadata
  updates preserve unspecified keys, an upgrade must delete `pendingTier` (empty string on
  Stripe) as well as clearing it locally — otherwise a later snapshot recreates the abandoned
  downgrade.
- `Subscription.cancelAt` is informational for `periodEndCancel: true` providers; only the
  expiry cron acts on it, and only for providers that need it.
- Undoing a scheduled downgrade sends `changePlan` with `direction: 'undo'` and the current
  tier as `plan`. The adapter must restore renewal at that tier **without proration** and
  delete its pending marker; the orchestrator clears the local `pendingTier` on `applied` and
  after the verified approval snapshot of a PayPal undo `redirect`, and keeps it on `portal`,
  `pending` or an error; the adapter must not change the subscription's scheduled cancellation.
- `changePlan` never changes a scheduled cancellation: the Stripe adapter omits
  `cancel_at_period_end` on both the upgrade and downgrade branches, and the UI hides plan
  selection while `cancelAt` is set. Only `setCancelAtPeriodEnd`/`resumeSubscription` may resume.
