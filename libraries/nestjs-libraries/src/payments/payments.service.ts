import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Organization } from '@prisma/client';
import {
  NormalizedPaymentEvent,
  NormalizedSubscriptionState,
  PaymentsAddonSpec,
  PaymentsCapability,
  PaymentsPeriod,
  PaymentsPlanPrice,
  PaymentsTier,
  PaymentsUnsupportedOperationError,
  WebhookReceipt,
  planUnitAmountCents,
} from '@postmill-ai/provider-kernel';
import {
  BillingTier,
  SubscriptionService,
} from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/subscription.service';
import { OrganizationService } from '@postmill-ai/nestjs-libraries/database/prisma/organizations/organization.service';
import { makeId } from '@postmill-ai/nestjs-libraries/services/make.is';
import { BillingSubscribeDto } from '@postmill-ai/nestjs-libraries/dtos/billing/billing.subscribe.dto';
import {
  pricing,
  ADDONS,
  AddonType,
  AddonExtraColumn,
  addonPackSize,
  addonPriceCents,
} from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/pricing';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import { TrackService } from '@postmill-ai/nestjs-libraries/track/track.service';
import { UsersService } from '@postmill-ai/nestjs-libraries/database/prisma/users/users.service';
import { TrackEnum } from '@postmill-ai/nestjs-libraries/user/track.enum';
// layering: sanctioned leaf-read — PaymentEventRepository lives in the subscriptions
// domain, but SubscriptionService does not depend on PaymentsService, and these are
// narrow webhook idempotency/grace reads with no service-level cycle.
import {
  type PaymentEventClaimOutcome,
  PaymentEventRepository,
} from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/payment-event.repository';
import { SubscriptionGrantIntentRepository } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/subscription-grant-intent.repository';
import { NotificationService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification.service';
import { AuditService } from '@postmill-ai/nestjs-libraries/database/prisma/audit/audit.service';
import { PaymentsConfigService } from './payments-config.service';
import {
  CANCEL_AT_SLACK_MS,
  isSubscriptionLive,
} from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/subscription.liveness';
import { escapeHtml } from '@postmill-ai/nestjs-libraries/utils/escape.html';
import { isWebhookVerificationError } from './payments.errors';
import {
  acquireLockWithOwner,
  releaseLock,
  renewLock,
} from '@postmill-ai/nestjs-libraries/redis/redis-lock';

/** A `Subscription.provider` value that no kernel module answers to (lifetime codes, admin grants). */
export const MANUAL_PROVIDER = 'manual';

/**
 * How long a webhook processing claim stays owned. It must outlast the slowest
 * apply — Google's 2 s activation retry, the Stripe card check, and every vendor
 * commit call — so a stalled delivery is not taken over while it is still
 * running. A crashed delivery is retried once the lease expires.
 */
const WEBHOOK_CLAIM_LEASE_MS = 10 * 60_000;

// Add-on vendors create a recurring subscription per item. Serialize the whole
// check-create/write-through sequence per org+type so two first purchases cannot
// both observe "none" and each create a separate Stripe subscription.
const ADDON_LOCK_TTL_SECONDS = 120;
const ADDON_LOCK_RENEW_MS = Math.floor((ADDON_LOCK_TTL_SECONDS * 1000) / 3);
const ADDON_LOCK_RETRY_MS = 250;
const ADDON_LOCK_RETRIES = 20;

interface Binding {
  providerId: string;
  capability: PaymentsCapability;
  /** `Organization.paymentId` when it was issued by this provider, else null. */
  customerRef: string | null;
}

export interface OrganizationDeletionSubscriptionIdentity {
  id: string | null;
  provider: string | null;
  providerSubscriptionRef: string | null;
  identifier: string | null;
}

export interface OrganizationDeletionCancellationPlan {
  organizationId: string;
  providerId: string;
  customerRef: string;
  capability: PaymentsCapability;
  /** Local row binding captured before the vendor cancellation. */
  subscription: OrganizationDeletionSubscriptionIdentity;
}

interface AddonLease {
  /** Renew and verify ownership before a side effect; throws if the lease was lost. */
  assertHeld(): Promise<void>;
  /** Stop background renewal; does not release the Redis lock. */
  stop(): void;
}

interface ReminderSubscription {
  id: string;
  organizationId: string;
  provider: string;
  period: string;
  subscriptionTier: BillingTier;
  trialEndsAt: Date | null;
  currentPeriodEnd: Date | null;
  organization: {
    id: string;
    paymentId: string | null;
    paymentProvider: string | null;
    isTrailing: boolean;
  };
}

type UpcomingPaymentEvent = Extract<NormalizedPaymentEvent, { type: 'subscription.renewal_upcoming' }>;

/**
 * Identity of one normalized event inside a webhook receipt. When present,
 * applyEvent routes its repeatable side effects through the durable
 * `PaymentEventEffect` ledger keyed by event id + position, so a redelivery
 * after a crash or a failed `markApplied` cannot repeat them.
 */
interface PaymentEventApplyContext {
  eventId: string;
  eventIndex: number;
}

/**
 * A repeatable side effect ran, but persisting its completion marker failed.
 * The pending intent row still exists, so redelivery skips the effect; this
 * error must NOT release the webhook claim for a full re-apply.
 */
class PaymentEffectMarkerError extends Error {
  constructor(eventId: string, effectKey: string, cause: unknown) {
    super(
      `Failed to record payment event ${eventId} effect ${effectKey}: ${
        (cause as Error)?.message ?? cause
      }`
    );
    this.name = 'PaymentEffectMarkerError';
  }
}

/**
 * Provider-agnostic billing orchestration — what `StripeService` used to be,
 * minus every vendor call. Resolves the provider an org is bound to, drives
 * the adapter through `PaymentsCapability`, and owns every database transition:
 * subscription rows, dunning grace, audit, purchase tracking, pending
 * downgrades, add-on quantities, webhook idempotency. `applyEvent()` is the
 * single sink for vendor state — webhooks, native receipt verification and
 * the expiry cron all end up there.
 */
@Injectable()
export class PaymentsService {
  private readonly _logger = new Logger(PaymentsService.name);
  // In-process queue behind the Redis lock. Development (no REDIS_URL) grants
  // every distributed lock, so this is what still serializes two requests in a
  // single replica; production gets both layers.
  private readonly _addonLocks = new Map<string, Promise<void>>();
  // Dunning grace window (C2): how long after a payment failure we keep channels live
  // before the terminal cancellation teardown.
  private readonly GRACE_PERIOD_DAYS = 7;
  private readonly TRIAL_REMINDER_DAYS = 3;
  private readonly ANNUAL_REMINDER_DAYS = 7;
  private static readonly TIER_RANK: Record<BillingTier, number> = {
    STARTER: 1,
    PRO: 2,
    TEAM: 3,
    AGENCY: 4,
  };

  constructor(
    private _subscriptionService: SubscriptionService,
    private _organizationService: OrganizationService,
    private _userService: UsersService,
    private _trackService: TrackService,
    // layering: sanctioned leaf-read — see import comment above.
    private _paymentEventRepository: PaymentEventRepository,
    // layering: sanctioned leaf-read — grant recovery intent is a narrow
    // org-scoped persistence row owned by the payments orchestrator.
    private _grantIntent: SubscriptionGrantIntentRepository,
    private _notificationService: NotificationService,
    private _audit: AuditService,
    private _config: PaymentsConfigService
  ) {}

  // ---------------------------------------------------------------- resolution

  /**
   * The provider that bills this org: the active subscription's provider, else
   * the provider the org's customer ref belongs to, else the deployment's web
   * default. `manual` rows (lifetime/admin) fall through to the default.
   */
  async resolveOrgProvider(org: Organization): Promise<Binding | null> {
    const subscription = await this._subscriptionService.getSubscription(org.id);
    // Web default wins; the store fallback only exists so a never-subscribed org on
    // a native-only deployment sees the store copy instead of web purchase buttons.
    const candidates = [
      subscription?.provider,
      org.paymentProvider,
      this._config.defaultWebProvider(),
      this._config.defaultNativeProvider(),
    ];
    for (const id of candidates) {
      if (!id || id === MANUAL_PROVIDER) continue;
      const capability = this._config.tryResolve(id);
      if (capability) {
        return {
          providerId: id,
          capability,
          customerRef: org.paymentProvider === id ? org.paymentId : null,
        };
      }
    }
    return null;
  }

  private async _bind(org: Organization): Promise<Binding> {
    const binding = await this.resolveOrgProvider(org);
    if (!binding) {
      throw new BadRequestException('No payment provider is configured');
    }
    return binding;
  }

  private _require<K extends keyof PaymentsCapability>(
    binding: Binding,
    method: K
  ): NonNullable<PaymentsCapability[K]> {
    const fn = binding.capability[method];
    if (typeof fn !== 'function') {
      throw new PaymentsUnsupportedOperationError(binding.providerId, String(method));
    }
    return fn.bind(binding.capability) as NonNullable<PaymentsCapability[K]>;
  }

  private _plan(tier: BillingTier): PaymentsPlanPrice {
    return {
      tier,
      monthlyCents: pricing[tier].month_price * 100,
      yearlyCents: pricing[tier].year_price * 100,
      currency: 'usd',
    };
  }

  private _addon(type: AddonType): PaymentsAddonSpec {
    return {
      type,
      productName: ADDONS[type].productName,
      unitAmountCents: addonPriceCents(type),
      currency: 'usd',
    };
  }

  private async _org(organizationId: string): Promise<Organization> {
    const org = await this._organizationService.getOrgById(organizationId);
    if (!org) {
      throw new BadRequestException('Organization not found');
    }
    return org as Organization;
  }

  /**
   * Customer ref for a web provider, creating the vendor customer on first use and
   * binding the org to it. Callers that hold an add-on lease pass it so ownership is
   * rechecked immediately before the local customer write, after the vendor call.
   */
  private async _ensureCustomer(
    org: Organization,
    binding: Binding,
    lease?: AddonLease
  ): Promise<string | null> {
    if (binding.customerRef) {
      return binding.customerRef;
    }
    const ensure = binding.capability.ensureCustomer;
    if (!ensure) {
      return null;
    }
    const team = await this._organizationService.getTeam(org.id);
    const email = team!.users[0].user.email;
    const ref = await ensure.call(binding.capability, {
      orgId: org.id,
      orgName: org.name,
      email,
      existingRef: null,
    });
    if (ref) {
      // The vendor call can outlast the remaining lease and another replica may
      // already have acquired it, so recheck ownership adjacent to the DB write.
      await lease?.assertHeld();
      await this._subscriptionService.updateCustomerId(org.id, ref, binding.providerId);
      binding.customerRef = ref;
    }
    return ref;
  }

  private _requireCustomer(binding: Binding): string {
    if (!binding.customerRef) {
      throw new BadRequestException('No payment customer found for this organization');
    }
    return binding.customerRef;
  }

  // ---------------------------------------------------------------- read surface

  /** Browser-safe deployment + org billing configuration for the billing UI. */
  async getConfig(org: Organization) {
    const deployment = this._config.publicConfig();
    const binding = await this.resolveOrgProvider(org);
    // Only native providers expose their manage URL here (it is a constant store
    // page). Web providers mint a portal session lazily behind GET /billing/portal
    // — never a vendor round-trip per billing-page load.
    let manageUrl: string | null = null;
    if (
      binding?.capability.capabilities.checkoutMode === 'native' &&
      binding.capability.capabilities.portal &&
      binding.capability.manageUrl
    ) {
      try {
        manageUrl = await binding.capability.manageUrl(
          binding.customerRef,
          (process.env.FRONTEND_URL || '') + '/billing'
        );
      } catch {
        manageUrl = null;
      }
    }
    return {
      ...deployment,
      org: binding
        ? {
            provider: binding.providerId,
            checkoutMode: binding.capability.capabilities.checkoutMode,
            capabilities: binding.capability.capabilities,
            manageUrl,
            // From the org row, not the binding: an org stays locked to the provider
            // it first subscribed through even after lapsing (see _resolveEventOrg).
            lockedTo:
              org.paymentProvider && org.paymentProvider !== MANUAL_PROVIDER ? org.paymentProvider : null,
          }
        : null,
    };
  }

  getPackages() {
    // Self-hosted instances have no provider: return an empty catalog rather
    // than letting a vendor 401 bubble up (the frontend force-logs-out on 401).
    if (!this._config.billingEnabled()) {
      return {};
    }
    const plans = Object.entries(pricing).map(([name, plan]) => ({
      name,
      month: plan.month_price,
      year: plan.year_price,
    }));
    return {
      month: plans.map((p) => ({ name: p.name, recurring: 'month', price: p.month })),
      year: plans.map((p) => ({ name: p.name, recurring: 'year', price: p.year })),
    };
  }

  /** 2 = the subscription landed, 1 = the vendor reports it abandoned, 0 = keep polling. */
  async checkSubscription(org: Organization, identifier: string, providerRef?: string) {
    if (await this._subscriptionService.checkSubscription(org.id, identifier)) {
      return 2;
    }
    const binding = await this.resolveOrgProvider(org);
    if (!binding) {
      return 0;
    }
    // Providers whose webhooks lag the redirect can hand us the state directly.
    if (providerRef && binding.capability.pullSubscription) {
      try {
        const events = await binding.capability.pullSubscription(providerRef);
        for (const event of events) {
          await this.applyEvent(binding.providerId, event, binding.capability);
        }
        if (events.length && (await this._subscriptionService.checkSubscription(org.id, identifier))) {
          return 2;
        }
      } catch (err) {
        this._logger.warn(`pullSubscription(${providerRef}) failed: ${(err as Error)?.message ?? err}`);
      }
    }
    if (!binding.capability.checkoutStatus) {
      return 0;
    }
    const status = await binding.capability.checkoutStatus({
      customerRef: binding.customerRef,
      identifier,
      providerRef,
    });
    return status === 'canceled' ? 1 : 0;
  }

  // ---------------------------------------------------------------- checkout + plan

  /**
   * `/billing/embedded` and `/billing/subscribe`. First purchase → vendor
   * checkout; an org whose subscription is billed by this provider → in-place
   * plan change. Manual (admin-granted) rows have no vendor subscription, so
   * they take the checkout path instead — the plan-change path must never
   * create a customer. Lifetime rows are refused: the entitlement exists
   * outside any vendor subscription, so a checkout would charge for nothing.
   * Response shapes are the historical wire contract.
   */
  async startCheckout(
    mode: 'embedded' | 'hosted',
    trackingRef: string | undefined,
    organizationId: string,
    userId: string,
    body: BillingSubscribeDto,
    allowTrial: boolean
  ) {
    const org = await this._org(organizationId);
    const current = await this._subscriptionService.getSubscription(organizationId);
    if (current?.isLifetime) {
      throw new BadRequestException('Checkout is not available for a lifetime subscription');
    }
    const binding = await this._bind(org);
    const identifier = makeId(10);
    const { billing, period, ...attribution } = body;
    const metadata = Object.fromEntries(
      Object.entries(attribution).filter(([, v]) => typeof v === 'string' && v !== '')
    ) as Record<string, string>;

    // A manual (admin-granted) row has no vendor subscription. Treat it like a
    // first purchase: start a fresh checkout (which creates the customer
    // legitimately) instead of attempting an in-place change at the vendor.
    // Also never create a customer just to attempt an in-place upgrade.
    if (current && !current.isLifetime && current.provider !== MANUAL_PROVIDER && binding.customerRef) {
      const customerRef = this._requireCustomer(binding);
      const currentPeriod = (current.period as PaymentsPeriod) || 'MONTHLY';
      const sameTier = current.subscriptionTier === billing;
      // Re-selecting the current plan and period is a no-op.
      if (sameTier && currentPeriod === period) {
        return { id: identifier };
      }
      // A same-tier period switch (monthly ↔ yearly) is an immediate re-price,
      // like an upgrade; only a lower tier is deferred to renewal.
      const isUpgrade =
        sameTier ||
        PaymentsService.TIER_RANK[billing] > PaymentsService.TIER_RANK[current.subscriptionTier];
      // A past-due subscription has no active vendor subscription to rewrite.
      // Keep the upgrade path so the vendor answers with its payment-update
      // portal instead of throwing on the downgrade branch.
      const pastDue = !!current.gracePeriodEnd;
      const immediate = isUpgrade || pastDue;
      // A deferred downgrade keeps the vendor's current billing cycle. Refuse a
      // different period instead of silently charging the customer for a period
      // they did not choose; they can switch it after the downgrade lands.
      if (!immediate && period !== currentPeriod) {
        throw new BadRequestException(
          'Downgrades keep the current billing period. Switch the billing period after the downgrade takes effect.'
        );
      }
      const targetPeriod: PaymentsPeriod = immediate ? period : currentPeriod;
      const result = await this._require(binding, 'changePlan')({
        customerRef,
        currentTier: current.subscriptionTier,
        plan: this._plan(billing),
        // Only an immediate plan change (upgrade, same-tier period switch, or
        // past-due recovery) may change the billing period on the spot.
        period: targetPeriod,
        direction: immediate ? 'upgrade' : 'downgrade',
        identifier,
        userId,
        metadata: { ...metadata, returnUrl: (process.env.FRONTEND_URL || '') + '/billing' },
      });
      if (result.kind === 'pending') {
        // Deferred revisions (downgrades everywhere; PayPal revisions of any
        // direction) stay on the current plan until `payment.succeeded`.
        await this._setPendingTier(
          organizationId,
          result.tier,
          targetPeriod !== currentPeriod ? targetPeriod : null
        );
        await this._subscriptionService.clearPendingApproval(organizationId);
      } else if (result.kind === 'redirect') {
        // An approval redirect (PayPal revise) is not approval yet: record the
        // requested target separately from `pendingTier`, so an abandoned
        // approval never changes entitlements at renewal. The verified approval
        // snapshot promotes it to `pendingTier`/`pendingPeriod`.
        await this._subscriptionService.setPendingApproval(organizationId, billing, targetPeriod);
      } else if (isUpgrade && result.kind !== 'portal') {
        // Only a successful upgrade supersedes a deferred downgrade. A portal
        // fallback (or a thrown error) leaves the vendor's scheduled downgrade in
        // place, so the local marker must stay too.
        await this._subscriptionService.clearPendingTier(organizationId);
        await this._subscriptionService.clearPendingApproval(organizationId);
      }
      return this._planChangeResponse(result, identifier);
    }

    const customerRef = await this._ensureCustomer(org, binding);
    const utm = body.utm ? `&utm_source=${body.utm}` : '';
    const user = await this._userService.getUserById(userId);
    const checkout = await this._require(binding, 'createCheckout')({
      customerRef,
      orgId: org.id,
      userId,
      email: user?.email || '',
      plan: this._plan(billing),
      period,
      allowTrial,
      identifier,
      trackingRef,
      metadata,
      returnUrls: {
        success: (process.env.FRONTEND_URL || '') + `/posts?onboarding=true&check=${identifier}${utm}`,
        cancel: (process.env.FRONTEND_URL || '') + `/billing?cancel=true${utm}`,
      },
      mode: mode === 'embedded' && binding.capability.capabilities.checkoutMode === 'embedded' ? 'embedded' : 'hosted',
    });
    switch (checkout.kind) {
      case 'client_secret':
        return {
          client_secret: checkout.clientSecret,
          ...(checkout.autoApplyCoupon ? { auto_apply_coupon: checkout.autoApplyCoupon } : {}),
        };
      case 'redirect':
        return { url: checkout.url };
      case 'portal':
        return { portal: checkout.url };
      default:
        return { id: identifier };
    }
  }

  private _setPendingTier(
    organizationId: string,
    tier: BillingTier | null,
    period: PaymentsPeriod | null
  ) {
    return period
      ? this._subscriptionService.setPendingTier(organizationId, tier, period)
      : this._subscriptionService.setPendingTier(organizationId, tier);
  }

  private _planChangeResponse(
    result: Awaited<ReturnType<NonNullable<PaymentsCapability['changePlan']>>>,
    identifier: string
  ) {
    switch (result.kind) {
      case 'redirect':
        return { url: result.url };
      case 'portal':
        return { portal: result.url };
      case 'pending':
        return { pendingTier: result.tier };
      default:
        return { id: identifier };
    }
  }

  async changePlan(organizationId: string, userId: string, tier: BillingTier) {
    const current = await this._subscriptionService.getSubscription(organizationId);
    const currentTier = current?.subscriptionTier || 'STARTER';
    if (currentTier === tier) {
      // Posting the current tier is how the UI undoes a deferred downgrade. It
      // must cancel the vendor-side change before clearing the local marker —
      // returning `{ok:true}` here without that left the lower price and pending
      // Stripe metadata active while telling the user it was cleared.
      if (current?.pendingTier) {
        return this._undoPendingTier(
          organizationId,
          userId,
          currentTier,
          (current.period as PaymentsPeriod) || 'MONTHLY'
        );
      }
      if (current?.pendingApprovalTier) {
        await this._subscriptionService.clearPendingApproval(organizationId);
      }
      return { ok: true };
    }
    const isUpgrade = PaymentsService.TIER_RANK[tier] > PaymentsService.TIER_RANK[currentTier];
    if (isUpgrade) {
      return this.startCheckout(
        'hosted',
        makeId(10),
        organizationId,
        userId,
        { billing: tier, period: (current?.period as PaymentsPeriod) || 'MONTHLY' } as BillingSubscribeDto,
        false
      );
    }

    // Downgrade: the vendor swaps the price for the next invoice; limits stay on
    // the current tier until `payment.succeeded` applies the pending tier.
    const org = await this._org(organizationId);
    const binding = await this._bind(org);
    const customerRef = this._requireCustomer(binding);
    const identifier = makeId(10);
    const currentPeriod = (current?.period as PaymentsPeriod) || 'MONTHLY';
    const result = await this._require(binding, 'changePlan')({
      customerRef,
      currentTier,
      plan: this._plan(tier),
      period: currentPeriod,
      direction: 'downgrade',
      identifier,
      userId,
      metadata: {
        returnUrl: (process.env.FRONTEND_URL || '') + '/settings/subscription',
      },
    });
    if (result.kind === 'pending') {
      await this._setPendingTier(organizationId, result.tier, null);
      await this._subscriptionService.clearPendingApproval(organizationId);
      return { pendingTier: result.tier };
    }
    if (result.kind === 'redirect') {
      // An approval-gated revision (PayPal) keeps the paid tier until approval
      // and the next payment. Record the requested target separately so an
      // abandoned approval is discarded rather than applied at renewal.
      await this._subscriptionService.setPendingApproval(organizationId, tier, currentPeriod);
      return this._planChangeResponse(result, identifier);
    }
    return this._planChangeResponse(result, identifier);
  }

  /**
   * Cancel a deferred downgrade. The vendor is restored to the current tier
   * first and the local `pendingTier` is cleared only after that write succeeds.
   * A PayPal approval `redirect` is not approval yet: it records the undo as an
   * approval-pending target and leaves `pendingTier` until the verified approval
   * snapshot arrives. A `portal` result means the change is unfinished, so the
   * marker stays.
   */
  private async _undoPendingTier(
    organizationId: string,
    userId: string,
    currentTier: BillingTier,
    period: PaymentsPeriod
  ) {
    const org = await this._org(organizationId);
    const binding = await this._bind(org);
    const customerRef = await this._ensureCustomer(org, binding);
    const identifier = makeId(10);
    const result = await this._require(binding, 'changePlan')({
      customerRef: customerRef!,
      currentTier,
      plan: this._plan(currentTier),
      period,
      direction: 'undo',
      identifier,
      userId,
      metadata: {
        returnUrl: (process.env.FRONTEND_URL || '') + '/settings/subscription',
      },
    });
    if (result.kind === 'pending') {
      // The provider did not actually cancel the scheduled change.
      return { pendingTier: result.tier };
    }
    if (result.kind === 'portal') {
      return this._planChangeResponse(result, identifier);
    }
    if (result.kind === 'redirect') {
      // The undo itself still needs PayPal approval. Keep the scheduled change
      // in place until the approval snapshot confirms the restore to current.
      await this._subscriptionService.setPendingApproval(organizationId, currentTier, period);
      return this._planChangeResponse(result, identifier);
    }
    await this._subscriptionService.clearPendingTier(organizationId);
    await this._subscriptionService.clearPendingApproval(organizationId);
    return { ok: true };
  }

  async prorate(organizationId: string, body: BillingSubscribeDto) {
    const current = await this._subscriptionService.getSubscription(organizationId);
    // A downgrade has no charge today — it is deferred to renewal.
    if (
      current &&
      !current.isLifetime &&
      PaymentsService.TIER_RANK[body.billing] < PaymentsService.TIER_RANK[current.subscriptionTier]
    ) {
      return { price: 0 };
    }
    const org = await this._org(organizationId);
    const binding = await this.resolveOrgProvider(org);
    const customerRef = binding?.customerRef;
    // Previewing never creates a vendor customer; an org without one has no
    // current subscription to prorate from.
    if (!binding || !customerRef || !binding.capability.previewProration) {
      return { price: 0 };
    }
    const { amountCents } = await binding.capability.previewProration({
      customerRef,
      plan: this._plan(body.billing),
      period: body.period,
    });
    return { price: amountCents ? amountCents / 100 : 0 };
  }

  // ---------------------------------------------------------------- lifecycle

  cancelAtPeriodEnd(organizationId: string) {
    return this._setCancellation(organizationId, true);
  }

  resumeSubscription(organizationId: string) {
    return this._setCancellation(organizationId, false);
  }

  private async _setCancellation(organizationId: string, cancel: boolean) {
    const id = makeId(10);
    const org = await this._org(organizationId);
    const binding = await this._bind(org);
    const customerRef = this._requireCustomer(binding);
    const current = await this._subscriptionService.getSubscription(organizationId);
    const result = await this._require(binding, 'setCancelAtPeriodEnd')(customerRef, cancel);
    if (result.canceledNow) {
      // The vendor already tore it down (payment had failed) — drop our row too.
      const accessEndsAt = result.cancelAt ?? new Date();
      await this._subscriptionService.deleteSubscription(customerRef, binding.providerId);
      if (cancel && current && !current.cancelAt) {
        await this._notifyCancellation(organizationId, current.subscriptionTier, accessEndsAt);
      }
      return { id, cancel_at: accessEndsAt };
    }
    if (!binding.capability.capabilities.periodEndCancel) {
      // The vendor cancelled immediately but access runs to the period end: keep
      // the row with `cancelAt` so the expiry cron tears it down later.
      await this._subscriptionService.setCancelAt(organizationId, result.cancelAt);
      if (cancel && current && !current.cancelAt && result.cancelAt) {
        await this._notifyCancellation(organizationId, current.subscriptionTier, result.cancelAt);
      }
    }
    return { id, cancel_at: result.cancelAt ?? undefined };
  }

  /** `/billing/cancel-subscription` — immediate teardown. */
  async cancelSubscription(organizationId: string) {
    const org = await this._org(organizationId);
    const binding = await this._bind(org);
    const customerRef = this._requireCustomer(binding);
    await this._require(binding, 'cancelNow')(customerRef);
    await this._subscriptionService.deleteSubscription(customerRef, binding.providerId);
    return { cancelled: true };
  }

  /**
   * Resolve what an organization erasure must cancel at the payment vendor
   * before any rows are removed. This is a read-only preflight: it resolves the
   * provider, customer reference and live vendor state, and throws a clear
   * error when the subscription cannot be safely cancelled. Call it for every
   * organization in a multi-organization account deletion before issuing the
   * first vendor write, then execute each returned plan with
   * `cancelPreparedOrganizationDeletion`.
   *
   * Manual grants and lifetime codes have no vendor subscription and need no
   * call. A cancelled/none live vendor state (with the same row-based dunning
   * fallback the grant path uses) is also a no-op, so a stale local store row
   * never blocks deletion forever. `recordedCancellation` is a previously
   * confirmed cancellation recorded on the durable deletion intent; it is used
   * as proof when the provider configuration disappeared between attempts.
   */
  async prepareOrganizationDeletion(
    organizationId: string,
    recordedCancellation?: { provider: string; customerRef: string } | null
  ): Promise<OrganizationDeletionCancellationPlan | null> {
    const subscription = await this._subscriptionService.getSubscription(organizationId);
    if (
      !subscription ||
      subscription.deletedAt ||
      subscription.isLifetime ||
      subscription.provider === MANUAL_PROVIDER
    ) {
      return null;
    }

    const providerId = subscription.provider;
    const capability = this._config.tryResolve(providerId);
    if (!capability) {
      if (recordedCancellation?.provider === providerId) {
        this._logger.warn(
          `Provider ${providerId} is no longer configured for org ${organizationId}; using the recorded vendor cancellation ${recordedCancellation.customerRef} on the deletion intent`
        );
        return null;
      }
      throw new BadRequestException(
        `The organization has a ${providerId} subscription that cannot be cancelled because the provider is no longer configured. Cancel it at ${providerId} before deleting the organization.`
      );
    }

    const org = await this._org(organizationId);
    // A paymentId belongs to the provider in Organization.paymentProvider.
    // Older rows may have no paymentProvider recorded, in which case the
    // subscription's provider is the only billing vendor it can belong to.
    const boundToProvider =
      !org.paymentProvider ||
      (org.paymentProvider !== MANUAL_PROVIDER && org.paymentProvider === providerId);
    const customerRef =
      (boundToProvider ? org.paymentId : null) ??
      (recordedCancellation?.provider === providerId
        ? recordedCancellation.customerRef
        : null);
    if (!customerRef) {
      throw new BadRequestException(
        `The organization has a ${providerId} subscription but no ${providerId} customer reference is stored. Cancel it at ${providerId} before deleting the organization.`
      );
    }

    const vendorState = await this._vendorSubscriptionStateForDeletion(
      subscription,
      providerId,
      customerRef,
      capability
    );
    if (vendorState.status !== 'live') {
      if (vendorState.status === 'canceled') {
        this._logger.warn(
          `Vendor ${providerId} reports no live subscription for org ${organizationId}; the stale local row can be erased without a vendor cancellation`
        );
      }
      return null;
    }

    if (!capability.cancelNow) {
      // Store subscriptions are billed by the store; only the customer can turn
      // them off. Auto-renew off still reports a live state until expiry, but
      // `cancelAt` proves no further charge will be attempted, so the local row
      // can be erased safely.
      if (vendorState.cancelAt) {
        this._logger.log(
          `Store subscription for org ${organizationId} has auto-renew off (ends ${vendorState.cancelAt.toISOString()}); erasing without a vendor cancellation`
        );
        return null;
      }
      throw new BadRequestException(
        `The organization has a live ${providerId} subscription that Postmill cannot cancel. The customer must cancel it in their ${providerId} subscription settings before deleting the organization.`
      );
    }

    return {
      organizationId,
      providerId,
      customerRef,
      capability,
      subscription: {
        id: subscription.id ?? null,
        provider: subscription.provider ?? null,
        providerSubscriptionRef: subscription.providerSubscriptionRef ?? null,
        identifier: subscription.identifier ?? null,
      },
    };
  }

  /**
   * Execute a vendor cancellation preflighted by `prepareOrganizationDeletion`.
   * `cancelNow` tears down the base plan and every add-on subscription; local
   * rows are left for the teardown transaction to remove.
   */
  async cancelPreparedOrganizationDeletion(
    plan: OrganizationDeletionCancellationPlan
  ): Promise<void> {
    const cancelNow = plan.capability.cancelNow;
    if (!cancelNow) {
      throw new BadRequestException(
        `The organization has a live ${plan.providerId} subscription that Postmill cannot cancel. The customer must cancel it in their ${plan.providerId} subscription settings before deleting the organization.`
      );
    }

    let result: Awaited<ReturnType<NonNullable<PaymentsCapability['cancelNow']>>>;
    try {
      result = await cancelNow.call(plan.capability, plan.customerRef);
    } catch (err) {
      throw new BadRequestException(
        `Failed to cancel the organization's ${plan.providerId} subscription: ${
          (err as Error)?.message ?? String(err)
        }. Cancel it at ${plan.providerId} before deleting the organization.`
      );
    }
    if (result && result.canceled === false) {
      this._logger.warn(
        `Vendor ${plan.providerId} reports no live subscription to cancel for org ${plan.organizationId}`
      );
      return;
    }

    this._logger.log(
      `Cancelled ${plan.providerId} subscription ${plan.customerRef} before deleting organization ${plan.organizationId}`
    );
  }

  /**
   * Cancel any vendor-billed subscription an organization still has before an
   * account/organization erasure deletes its local rows. Convenience wrapper
   * around the preflight + execute pair for single-organization callers.
   */
  async cancelForOrganizationDeletion(organizationId: string): Promise<void> {
    const plan = await this.prepareOrganizationDeletion(organizationId);
    if (plan) {
      await this.cancelPreparedOrganizationDeletion(plan);
    }
  }

  /**
   * The vendor's view of a subscription an organization is about to erase.
   * Mirrors the grant-path live-state precheck: an explicit canceled state, or
   * an absent live state that our local row cannot still bill (dunning grace
   * included), is safe to erase without a vendor write. A lookup failure is
   * indeterminate and refuses deletion rather than risk deleting a live
   * subscription.
   */
  private async _vendorSubscriptionStateForDeletion(
    subscription: NonNullable<
      Awaited<ReturnType<SubscriptionService['getSubscription']>>
    >,
    providerId: string,
    customerRef: string,
    capability: PaymentsCapability
  ): Promise<{
    status: 'live' | 'canceled' | 'none';
    cancelAt: Date | null;
  }> {
    if (!capability.fetchSubscriptionState) {
      return {
        status: this._rowCanStillBeBilled(subscription, providerId) ? 'live' : 'none',
        cancelAt: null,
      };
    }
    let state: NormalizedSubscriptionState | null;
    try {
      state = await capability.fetchSubscriptionState({ customerRef });
    } catch (err) {
      this._logger.warn(
        `Could not read ${providerId} subscription state before deleting an organization: ${
          (err as Error)?.message ?? String(err)
        }`
      );
      throw new BadRequestException(
        `Could not verify the organization's ${providerId} subscription state before deleting the organization: ${
          (err as Error)?.message ?? String(err)
        }. Try again, or cancel it at ${providerId} before deleting the organization.`
      );
    }
    if (state) {
      return {
        status: state.status === 'canceled' ? 'canceled' : 'live',
        cancelAt: state.cancelAt ?? null,
      };
    }
    return {
      status: this._rowCanStillBeBilled(subscription, providerId) ? 'live' : 'none',
      cancelAt: null,
    };
  }

  /**
   * Operator plan grant (`POST /billing/add-subscription`). A manual plan must
   * not leave a live vendor subscription behind: the vendor would keep charging
   * the card while Postmill has rebound the org to a fake `manual` customer ref,
   * so later vendor events resolve to nothing. Cancel the vendor subscription
   * first (immediately, not at period end) and refuse the grant with an operator
   * error when the provider cannot cancel it. An unbound org makes no vendor
   * call.
   */
  async grantSubscription(organizationId: string, userId: string, tier: BillingTier) {
    const org = await this._org(organizationId);
    // Snapshot the plan/vendor before the grant rewrites both: the audit trail
    // explicitly needs the previous vendor and tier, not just the new plan.
    const previous = await this._subscriptionService.getSubscription(organizationId);
    if (previous?.isLifetime) {
      // A lifetime row cannot be modified (`modifySubscription` returns false), so
      // the grant would only rebind the org to `manual` while the audit row claimed
      // a tier the org never received. Refuse before any vendor read or write.
      throw new BadRequestException(
        'The organization has a lifetime plan, which an operator grant cannot replace.'
      );
    }

    // Only resume an intent whose recorded previous binding still matches the
    // org. A stale row left after a completed grant (e.g. a crash between the
    // local write and cleanup) must not make the next grant skip cancelling a
    // newly-created vendor subscription.
    const storedIntent = await this._grantIntent.get(organizationId);
    const resumableIntent =
      storedIntent &&
      (storedIntent.previousPaymentId ?? null) === (org.paymentId ?? null) &&
      (storedIntent.previousPaymentProvider ?? null) === (org.paymentProvider ?? null)
        ? storedIntent
        : null;

    const previousPaymentId = resumableIntent?.previousPaymentId ?? org.paymentId ?? null;
    const previousPaymentProvider =
      resumableIntent?.previousPaymentProvider ?? org.paymentProvider ?? null;
    const previousTier = resumableIntent?.previousTier ?? previous?.subscriptionTier ?? null;
    const previousProvider =
      resumableIntent?.previousProvider ?? previous?.provider ?? org.paymentProvider ?? null;
    const vendorProvider = resumableIntent?.vendorProvider ?? org.paymentProvider ?? null;
    const vendorCustomerRef = resumableIntent?.vendorCustomerRef ?? org.paymentId ?? null;

    const recordedVendorCancellation =
      resumableIntent?.vendorCanceledAt &&
      resumableIntent.vendorProvider &&
      resumableIntent.vendorCustomerRef
        ? {
            provider: resumableIntent.vendorProvider,
            customerRef: resumableIntent.vendorCustomerRef,
          }
        : null;

    // Persist the recovery intent before the vendor call so a crash or a failed
    // local write always leaves the previous binding and the cancellation
    // outcome on record for reconciliation. Only a retry of the same snapshot
    // preserves a recorded cancellation marker; any rewritten snapshot clears it.
    await this._grantIntent.begin({
      organizationId,
      userId,
      tier,
      previousPaymentId,
      previousPaymentProvider,
      previousTier,
      previousProvider,
      vendorProvider,
      vendorCustomerRef,
      ...(resumableIntent ? { resumeVendorCancellation: true } : {}),
    });

    let cancelledVendor: { provider: string; customerRef: string } | null = null;
    try {
      // A recorded cancellation is not proof that the vendor is still clear: the
      // customer may have started a new subscription under the same customer ref
      // after the cancellation webhook. Re-read vendor state on every attempt
      // (except when the provider configuration disappeared, where the durable
      // marker is the only available proof) so a live subscription is cancelled
      // before the org is rebound to manual.
      if (
        recordedVendorCancellation &&
        !(org.paymentProvider && this._config.tryResolve(org.paymentProvider))
      ) {
        cancelledVendor = recordedVendorCancellation;
      } else {
        const newlyCancelled = await this._cancelVendorSubscriptionForGrant(org);
        cancelledVendor = newlyCancelled ?? recordedVendorCancellation;
        if (newlyCancelled) {
          try {
            await this._grantIntent.markVendorCanceled(
              organizationId,
              newlyCancelled.provider,
              newlyCancelled.customerRef
            );
          } catch (err) {
            // The intent row already holds the previous binding and vendor ref.
            // A retry re-reads vendor state and still reconciles the cancellation.
            this._logger.warn(
              `Could not record vendor cancellation on the grant intent for org ${organizationId}: ${
                (err as Error)?.message ?? String(err)
              }`
            );
          }
        }
      }
    } catch (err) {
      if (recordedVendorCancellation) {
        // Keep the durable intent so the next retry can re-check vendor state
        // and report the failure, rather than losing the recorded cancellation.
        const message = (err as Error)?.message ?? String(err);
        try {
          await this._grantIntent.recordFailure(organizationId, message);
        } catch (recordErr) {
          this._logger.warn(
            `Could not record grant failure on the intent for org ${organizationId}: ${
              (recordErr as Error)?.message ?? String(recordErr)
            }`
          );
        }
      } else {
        // Cancellation was refused or failed before a confirmed vendor side
        // effect. No local entitlements changed, so a fresh intent can be
        // cleared; an ambiguous cancelNow failure is re-checked on retry.
        await this._clearGrantIntent(organizationId);
      }
      throw err;
    }

    try {
      const result = await this._subscriptionService.addSubscription(
        organizationId,
        userId,
        tier
      );
      await this._clearGrantIntent(organizationId);
      await this._auditSubscriptionGranted({
        organizationId,
        userId,
        tier,
        previousTier,
        previousProvider,
        cancelledVendor,
      });
      return result;
    } catch (err) {
      const message = (err as Error)?.message ?? String(err);
      try {
        await this._grantIntent.recordFailure(organizationId, message);
      } catch (recordErr) {
        this._logger.warn(
          `Could not record grant failure on the intent for org ${organizationId}: ${
            (recordErr as Error)?.message ?? String(recordErr)
          }`
        );
      }
      if (cancelledVendor) {
        // The vendor subscription is already gone and the local binding/row
        // stayed intact. Surface the vendor outcome and the retry path instead
        // of hiding the cancelled subscription behind a generic write error.
        throw new BadRequestException(
          `Cancelled the organization's ${cancelledVendor.provider} subscription ${cancelledVendor.customerRef}, but the manual plan grant failed: ${message}. The pending grant intent was recorded; retry the grant to finish applying ${tier}.`
        );
      }
      throw err;
    }
  }

  private async _clearGrantIntent(organizationId: string) {
    try {
      await this._grantIntent.clear(organizationId);
    } catch (err) {
      this._logger.warn(
        `Could not clear the grant intent for org ${organizationId}: ${
          (err as Error)?.message ?? String(err)
        }`
      );
    }
  }

  private async _cancelVendorSubscriptionForGrant(
    org: Organization
  ): Promise<{ provider: string; customerRef: string } | null> {
    const providerId = org.paymentProvider;
    const customerRef = org.paymentId;
    if (!providerId || providerId === MANUAL_PROVIDER || !customerRef) {
      return null;
    }

    const capability = this._config.tryResolve(providerId);
    if (!capability) {
      // The binding outlived its provider configuration. If a row still points
      // at that vendor we cannot prove it is dead, so make the operator cancel
      // it rather than risk an untracked charge.
      const subscription = await this._subscriptionService.getSubscription(org.id);
      if (subscription && subscription.provider === providerId && !subscription.deletedAt) {
        throw new BadRequestException(
          `The organization has a ${providerId} subscription that cannot be cancelled because the provider is no longer configured. Cancel it at ${providerId} before granting a plan.`
        );
      }
      return null;
    }

    const liveState = await this._vendorSubscriptionStateForGrant(
      org,
      providerId,
      customerRef,
      capability
    );
    if (liveState === 'none') {
      return null;
    }
    if (liveState === 'canceled') {
      this._warnStaleVendorRow(org, providerId);
      return null;
    }

    const cancelNow = capability.cancelNow;
    if (!cancelNow) {
      // Store subscriptions are billed by the store; only the customer can turn
      // them off, and auto-renew off still reads as live until expiry.
      throw new BadRequestException(
        `The organization has a live ${providerId} subscription that Postmill cannot cancel. The customer must cancel it in their ${providerId} subscription settings; grant the plan after it has expired.`
      );
    }
    let result: Awaited<ReturnType<NonNullable<PaymentsCapability['cancelNow']>>>;
    try {
      result = await cancelNow.call(capability, customerRef);
    } catch (err) {
      throw new BadRequestException(
        `Failed to cancel the organization's ${providerId} subscription: ${
          (err as Error)?.message ?? String(err)
        }. Cancel it at ${providerId} before granting a plan.`
      );
    }
    if (result && result.canceled === false) {
      this._warnStaleVendorRow(org, providerId);
      return null;
    }
    this._logger.log(
      `Cancelled live ${providerId} subscription ${customerRef} before granting a manual plan to org ${org.id}`
    );
    return { provider: providerId, customerRef };
  }

  /**
   * The vendor's view of the subscription a grant would replace.
   * `canceled` means the vendor confirmed it is already gone, so the local row
   * is stale. `live` includes dunning states that must still be torn down.
   */
  private async _vendorSubscriptionStateForGrant(
    org: Organization,
    providerId: string,
    customerRef: string,
    capability: PaymentsCapability
  ): Promise<'live' | 'canceled' | 'none'> {
    if (capability.fetchSubscriptionState) {
      try {
        const state = await capability.fetchSubscriptionState({ customerRef });
        if (state) {
          // A state that is not canceled (active, trialing, past_due, incomplete)
          // can still bill.
          return state.status === 'canceled' ? 'canceled' : 'live';
        }
        // `null` means the adapter found no active/trialing base subscription.
        // That is not enough: Stripe's live read deliberately excludes past_due,
        // whose dunning retries can still charge. Fall back to our own row.
        const subscription = await this._subscriptionService.getSubscription(org.id);
        return this._rowCanStillBeBilled(subscription, providerId) ? 'live' : 'none';
      } catch (err) {
        this._logger.warn(
          `Could not read ${providerId} subscription state for org ${org.id} before a plan grant: ${
            (err as Error)?.message ?? String(err)
          }`
        );
        // The read failed, not the subscription. Treat a surviving row as
        // potentially billable; cancelNow below either resolves the vendor or
        // surfaces the auth/network error and refuses the grant.
        const subscription = await this._subscriptionService.getSubscription(org.id);
        return subscription?.provider === providerId && !subscription.deletedAt
          ? 'live'
          : 'none';
      }
    }
    // Provider without a live-state read: fall back to the row.
    const subscription = await this._subscriptionService.getSubscription(org.id);
    return this._rowCanStillBeBilled(subscription, providerId) ? 'live' : 'none';
  }

  /**
   * A missed `customer.subscription.deleted` webhook left a live-looking local
   * row while the vendor has nothing left to cancel. Do not run the normal
   * cancellation teardown: that would prune the org to Starter (disabling
   * channels and members) before the grant reapplies its tier. The grant's
   * `addSubscription` upsert rewrites the stale row in place.
   */
  private _warnStaleVendorRow(org: Organization, providerId: string) {
    this._logger.warn(
      `Vendor ${providerId} reports no live subscription for org ${org.id}; the manual plan grant replaces the stale local row`
    );
  }

  private _rowCanStillBeBilled(
    subscription:
      | {
          provider?: string | null;
          deletedAt?: Date | null;
          gracePeriodEnd?: Date | null;
          cancelAt?: Date | null;
        }
      | null
      | undefined,
    providerId: string
  ): boolean {
    if (!subscription || subscription.provider !== providerId || subscription.deletedAt) {
      return false;
    }
    // Live access, or a dunning marker (including one whose grace already
    // lapsed) — the vendor may still recover or retry the open invoice.
    return isSubscriptionLive(subscription) || !!subscription.gracePeriodEnd;
  }

  async finishTrial(org: Organization) {
    // The return URL keeps `?finishTrial=true`, so a reload or second tab posts
    // again after the webhook cleared `isTrailing`; there is nothing left to end.
    if (!org.isTrailing) {
      return;
    }
    const binding = await this._bind(org);
    await this._require(binding, 'finishTrial')(this._requireCustomer(binding));
  }

  async checkDiscount(org: Organization): Promise<boolean> {
    const binding = await this.resolveOrgProvider(org);
    if (!binding?.capability.checkDiscount || !binding.customerRef) {
      return false;
    }
    return binding.capability.checkDiscount(binding.customerRef);
  }

  async applyDiscount(org: Organization): Promise<boolean> {
    const binding = await this.resolveOrgProvider(org);
    if (!binding?.capability.applyDiscount || !binding.customerRef) {
      return false;
    }
    return binding.capability.applyDiscount(binding.customerRef);
  }

  async portalUrl(organizationId: string) {
    const org = await this._org(organizationId);
    const binding = await this._bind(org);
    const url = await this._require(binding, 'manageUrl')(
      binding.customerRef,
      (process.env.FRONTEND_URL || '') + '/billing'
    );
    return { portal: url };
  }

  async getCharges(organizationId: string) {
    const org = await this._org(organizationId);
    const binding = await this.resolveOrgProvider(org);
    if (!binding?.customerRef || !binding.capability.listCharges) {
      return [];
    }
    // Historical wire shape (Stripe charge fields) kept for the admin app.
    return (await binding.capability.listCharges(binding.customerRef)).map((c) => ({
      id: c.id,
      amount: c.amountCents,
      currency: c.currency,
      created: Math.floor(c.createdAt.getTime() / 1000),
      status: 'succeeded',
      refunded: c.refunded,
      amount_refunded: c.amountRefundedCents,
      description: c.description ?? null,
      receipt_url: c.receiptUrl ?? null,
      invoice: null,
      invoice_pdf: c.invoicePdfUrl ?? null,
    }));
  }

  async refundCharges(
    organizationId: string,
    chargeIds: string[],
    cancelSubscription = true
  ) {
    const org = await this._org(organizationId);
    const binding = await this._bind(org);
    const customerRef = this._requireCustomer(binding);
    const currentSubscription = await this._subscriptionService.getSubscription(org.id);
    const trackedSubscription =
      currentSubscription &&
      currentSubscription.provider === binding.providerId &&
      !currentSubscription.deletedAt
        ? currentSubscription
        : null;
    const decisionBase = {
      provider: binding.providerId,
      organizationId: org.id,
      cancelSubscription,
      subscriptionId: trackedSubscription?.id ?? null,
      providerSubscriptionRef: trackedSubscription?.providerSubscriptionRef ?? null,
      subscriptionIdentifier: trackedSubscription?.identifier ?? null,
    };
    // Resolve the refund capability before writing any durable decision rows:
    // providers that cannot refund (Apple/Google) must reject the request
    // without leaving orphan pending markers behind.
    const refund = this._require(binding, 'refund');
    const attemptId = randomUUID();
    // Persist the intended per-charge decision BEFORE calling the vendor
    // refund. Stripe can emit charge.refunded while refunds.create is still in
    // flight, so the webhook must already see the operator's choice (and the
    // subscription identity this operator action is cancelling). A failure to
    // write the marker aborts before any money moves. Finalized decisions and
    // pending rows left by an earlier attempt are never overwritten by this
    // prewrite; only rows inserted by this attempt may be cleaned up below.
    const beginOutcomes = await Promise.allSettled(
      chargeIds.map((chargeId) =>
        this._paymentEventRepository.beginRefundDecision({
          ...decisionBase,
          chargeId,
          attemptId,
        })
      )
    );
    const attemptOwned = new Set(
      chargeIds.filter((_, index) => {
        const outcome = beginOutcomes[index];
        return outcome.status === 'fulfilled' && outcome.value === true;
      })
    );
    const beginFailure = beginOutcomes.find(
      (outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected'
    );
    if (beginFailure) {
      const ownedIds = chargeIds.filter((chargeId) => attemptOwned.has(chargeId));
      if (ownedIds.length) {
        await this._paymentEventRepository
          .deletePendingRefundDecisions(binding.providerId, ownedIds, attemptId)
          .catch(() => undefined);
      }
      throw beginFailure.reason;
    }
    let result: Awaited<ReturnType<typeof refund>>;
    try {
      result = await refund(customerRef, chargeIds);
    } catch (err) {
      const ownedIds = chargeIds.filter((chargeId) => attemptOwned.has(chargeId));
      if (ownedIds.length) {
        await this._paymentEventRepository
          .deletePendingRefundDecisions(binding.providerId, ownedIds, attemptId)
          .catch((cleanupErr) => {
            this._logger.warn(
              `Could not clean up pending refund decisions for org ${organizationId}: ${
                (cleanupErr as Error)?.message ?? String(cleanupErr)
              }`
            );
          });
      }
      throw err;
    }
    const refunded = new Set(result.refunded);
    const notRefundedOwned = chargeIds.filter(
      (chargeId) => !refunded.has(chargeId) && attemptOwned.has(chargeId)
    );
    if (notRefundedOwned.length) {
      await this._paymentEventRepository
        .deletePendingRefundDecisions(binding.providerId, notRefundedOwned, attemptId)
        .catch((cleanupErr) => {
          this._logger.warn(
            `Could not clean up refund decisions for unrefunded charges ${notRefundedOwned.join(
              ', '
            )}: ${(cleanupErr as Error)?.message ?? String(cleanupErr)}`
          );
        });
    }
    if (result.refunded.length === 0) {
      return { ...result, cancelled: false };
    }
    const finalizeDecision = (
      cancelled: boolean,
      cancellationError: string | null = null
    ) =>
      Promise.all(
        result.refunded.map((chargeId) =>
          this._paymentEventRepository.recordRefundDecision({
            ...decisionBase,
            chargeId,
            attemptId,
            pending: false,
            cancelled,
            cancellationError,
          })
        )
      );
    if (!cancelSubscription) {
      // The pending row already suppresses the webhook's auto-revocation; a
      // failure to clear `pending` after the vendor refund must not turn a
      // completed refund into a request error.
      await finalizeDecision(false).catch((err) => {
        this._logger.warn(
          `Refunded ${result.refunded.join(', ')} for org ${organizationId} but could not finalize the keep-active refund decision: ${
            (err as Error)?.message ?? String(err)
          }`
        );
      });
      return { ...result, cancelled: false };
    }
    const cancelNow = binding.capability.cancelNow;
    if (!cancelNow) {
      const message = `${binding.providerId} cannot cancel the subscription`;
      await finalizeDecision(false, message).catch(() => undefined);
      throw new BadRequestException(
        `Refunded ${result.refunded.join(', ')} but ${binding.providerId} cannot cancel the subscription. Cancel it manually.`
      );
    }
    try {
      await cancelNow.call(binding.capability, customerRef);
    } catch (err) {
      const message = (err as Error)?.message ?? String(err);
      await finalizeDecision(false, message).catch(() => undefined);
      this._logger.warn(
        `Refunded ${result.refunded.join(', ')} for org ${organizationId} but ${
          binding.providerId
        } cancellation failed: ${message}`
      );
      throw new BadRequestException(
        `Refunded ${result.refunded.join(', ')} but failed to cancel the ${binding.providerId} subscription: ${message}. Cancel it with POST /billing/cancel-subscription.`
      );
    }
    // Record the completed vendor cancellation BEFORE local teardown. If the
    // local delete is interrupted (or the marker write fails and the request
    // throws before deleting), the delayed webhook can finish only the matching
    // local row and still know a later resubscription must be left untouched.
    await this._paymentEventRepository.markRefundDecisionCancelled(
      binding.providerId,
      result.refunded
    );
    await this._subscriptionService.deleteSubscription(customerRef, binding.providerId);
    if (org) {
      await this._auditSubscriptionChanged(org.id, 'deleted');
    }
    return { ...result, cancelled: true };
  }

  async lifetimeDeal(organizationId: string, code: string) {
    const current = await this._subscriptionService.getSubscriptionByOrganizationId(organizationId);
    if (current && !current?.isLifetime) {
      // A machine-readable code lets the lifetime page tell "already subscribed"
      // apart from a claimed/invalid code instead of showing the wrong reason.
      throw new BadRequestException({
        error: 'billing_already_subscribed',
        message: 'You already have a non lifetime subscription',
      });
    }
    try {
      const testCode = AuthService.fixedDecryption(code);
      if (await this._subscriptionService.getCode(testCode)) {
        return { success: false };
      }
      const nextPackage: BillingTier = 'AGENCY';
      const granted = await this._subscriptionService.createOrUpdateSubscription(
        false,
        makeId(10),
        organizationId,
        pricing[nextPackage].channel,
        nextPackage,
        'MONTHLY',
        null,
        testCode,
        organizationId,
        MANUAL_PROVIDER
      );
      // `false` means a concurrent request reserved the code first; the
      // repository transaction rolled back this org's grant.
      return { success: granted !== false };
    } catch (err) {
      this._logger.warn((err as Error)?.message ?? String(err));
      return { success: false };
    }
  }

  // ---------------------------------------------------------------- add-ons

  /**
   * In-process FIFO for a lock key. Each caller links a fresh gate after the
   * previous tail and waits for it, so only one action runs locally at a time.
   */
  private async _queueAddonLock(lockKey: string): Promise<() => void> {
    const previous = this._addonLocks.get(lockKey) ?? Promise.resolve();
    let releaseLocal!: () => void;
    const held = new Promise<void>((resolve) => {
      releaseLocal = resolve;
    });
    const tail = previous.then(() => held);
    this._addonLocks.set(lockKey, tail);
    await previous;
    return () => {
      releaseLocal();
      if (this._addonLocks.get(lockKey) === tail) {
        this._addonLocks.delete(lockKey);
      }
    };
  }

  /**
   * Keep an add-on lock alive while a vendor/database sequence may outlast its
   * TTL, and fence critical side effects with an ownership check. Renewal is
   * compare-and-expire, so a replica that paused past the TTL and resumes after
   * another owner took over cannot extend or complete the stale sequence.
   */
  private _startAddonLease(lockKey: string, owner: string): AddonLease {
    let lost = false;
    let stopped = false;
    let renewing = false;

    const renew = async (): Promise<boolean> => {
      try {
        const renewed = await renewLock(lockKey, owner, ADDON_LOCK_TTL_SECONDS);
        if (!renewed) {
          lost = true;
        }
        return renewed;
      } catch (err) {
        this._logger.warn(
          `Failed to renew add-on lock ${lockKey}: ${(err as Error)?.message ?? err}`
        );
        return false;
      }
    };

    const timer = setInterval(() => {
      if (stopped || lost || renewing) {
        return;
      }
      renewing = true;
      void renew().finally(() => {
        renewing = false;
      });
    }, ADDON_LOCK_RENEW_MS);
    timer.unref?.();

    return {
      assertHeld: async () => {
        if (stopped || lost || !(await renew())) {
          throw new ConflictException(
            'The add-on update lost its lock for this organization; please retry'
          );
        }
      },
      stop: () => {
        stopped = true;
        clearInterval(timer);
      },
    };
  }

  /**
   * Serialize add-on mutations per organization + type across replicas. The
   * locks are renewed through the vendor call and the local quantity
   * write-through, so a duplicate request waits and then converges on the
   * subscription the winner created instead of creating a second recurring
   * charge. If ownership is lost anyway (e.g. the process paused past the TTL),
   * completion is fenced and the stale sequence does not write local state.
   */
  private async _withAddonLock<T>(
    organizationId: string,
    type: AddonType,
    action: (lease: AddonLease) => Promise<T>
  ): Promise<T> {
    const lockKey = `billing:addon:${organizationId}:${type}`;
    const releaseLocal = await this._queueAddonLock(lockKey);
    try {
      let owner = await acquireLockWithOwner(lockKey, ADDON_LOCK_TTL_SECONDS);
      for (let attempt = 0; !owner && attempt < ADDON_LOCK_RETRIES; attempt++) {
        await new Promise((resolveWait) => setTimeout(resolveWait, ADDON_LOCK_RETRY_MS));
        owner = await acquireLockWithOwner(lockKey, ADDON_LOCK_TTL_SECONDS);
      }
      if (!owner) {
        // Never fall through to an unlocked vendor call: creating a second
        // subscription is worse than making the client retry.
        throw new ConflictException('An add-on update is already in progress for this organization');
      }
      const lease = this._startAddonLease(lockKey, owner);
      try {
        return await action(lease);
      } finally {
        lease.stop();
        try {
          await releaseLock(lockKey, owner);
        } catch (err) {
          // The lock expires on its own; a release failure must not mask the result.
          this._logger.warn(
            `Failed to release add-on lock ${lockKey}: ${(err as Error)?.message ?? err}`
          );
        }
      }
    } finally {
      releaseLocal();
    }
  }

  async createOrUpdateAddon(organizationId: string, type: AddonType, packs: number) {
    return this._withAddonLock(organizationId, type, async (lease) => {
      const org = await this._org(organizationId);
      // Add-ons are separate vendor subscriptions that ride on a base
      // subscription. Without one (never subscribed, base torn down, or a
      // lifetime/manual grant) there is no local row to hold the extra*
      // capacity, so the purchase would bill for nothing and create an orphan.
      const subscription = await this._subscriptionService.getSubscription(organizationId);
      if (!subscription) {
        throw new BadRequestException('Add-ons require an active subscription');
      }
      if (subscription.isLifetime || subscription.provider === MANUAL_PROVIDER) {
        throw new BadRequestException('Add-ons are not available for this subscription');
      }
      // A scheduled cancellation ends the base subscription (and its add-ons) at
      // the period end. Buying or changing an add-on now would clear that
      // scheduled cancellation and keep billing the customer past the date they
      // asked to stop, so refuse it until the cancellation is undone.
      if (subscription?.cancelAt) {
        throw new ConflictException(
          'Add-ons cannot be changed while the subscription is scheduled to cancel'
        );
      }
      const binding = await this._bind(org);
      await lease.assertHeld();
      const customerRef = await this._ensureCustomer(org, binding, lease);
      await lease.assertHeld();
      await this._require(binding, 'upsertAddon')(customerRef!, this._addon(type), packs);
      // Write-through so the purchased capacity reflects immediately; the vendor
      // webhook stays the reconciler. Idempotent.
      await lease.assertHeld();
      await this.syncAddonQuantities(binding.providerId, customerRef!, binding.capability, lease);
      return { ok: true };
    });
  }

  async cancelAddon(organizationId: string, type: AddonType) {
    return this._withAddonLock(organizationId, type, async (lease) => {
      const org = await this._org(organizationId);
      const binding = await this.resolveOrgProvider(org);
      // Cancelling never creates a vendor customer. An org that never subscribed,
      // or holds a manual/lifetime grant, has no add-on to cancel.
      const customerRef = binding?.customerRef;
      if (!binding || !customerRef) {
        return { ok: true };
      }
      await lease.assertHeld();
      await this._require(binding, 'cancelAddon')(customerRef, type);
      await lease.assertHeld();
      await this.syncAddonQuantities(binding.providerId, customerRef, binding.capability, lease);
      return { ok: true };
    });
  }

  /**
   * Reconcile local add-on quantities from the vendor. Callers that hold an add-on
   * lease pass it so ownership is rechecked immediately before the local write,
   * after the vendor read; webhook/checkout callers omit it.
   */
  async syncAddonQuantities(
    providerId: string,
    customerRef: string,
    capability?: PaymentsCapability,
    lease?: AddonLease
  ) {
    const org = await this._organizationService.getOrgByCustomerId(customerRef, providerId);
    if (!org?.id) {
      return { ok: true };
    }
    const cap = capability ?? this._config.resolve(providerId);
    if (!cap.listAddonQuantities) {
      return { ok: true };
    }
    const quantities = await cap.listAddonQuantities(customerRef);
    const pastDueTypes = new Set(
      (cap.listPastDueAddonTypes ? await cap.listPastDueAddonTypes(customerRef) : []).filter(
        (type): type is AddonType => type in ADDONS
      )
    );
    const payload: Partial<Record<AddonExtraColumn, number>> = {};
    for (const type of Object.keys(ADDONS) as AddonType[]) {
      if (pastDueTypes.has(type)) {
        // Dunning: leave the previously paid packs and their extra column
        // untouched. A failed renewal or declined increase (past_due) must not
        // disable capacity; the add-on's final cancellation syncs the decrease.
        continue;
      }
      payload[ADDONS[type].column] = (quantities[type] || 0) * addonPackSize(type);
    }
    // The vendor read is unbounded; if the lease expired or was taken over while
    // it ran, reject before persisting stale quantities.
    await lease?.assertHeld();
    if (Object.keys(payload).length > 0) {
      await this._subscriptionService.updateAddonQuantities(org.id, payload);
    }
    // Prune on every pass instead of inferring a decrease from the pre-update
    // snapshot: pruning is idempotent and re-reads the stored extras, so a retry
    // after the quantity write commits and pruning fails still converges. This
    // also runs while an add-on is past_due: its column was preserved in the
    // update above, so pruning leaves its paid capacity in place while still
    // converging other changes and re-enabling seats after an increase.
    await this._subscriptionService.pruneToPlanLimits(org.id);
    return { ok: true };
  }

  // ---------------------------------------------------------------- native purchases

  /** A store purchase handed over by the mobile app: verify with the store, then apply. */
  async verifyNativePurchase(org: Organization, providerId: string, payload: unknown) {
    const capability = this._config.resolve(providerId);
    if (capability.capabilities.checkoutMode !== 'native' || !capability.verifyPurchase) {
      throw new PaymentsUnsupportedOperationError(providerId, 'verifyPurchase');
    }
    let events: NormalizedPaymentEvent[];
    try {
      events = await capability.verifyPurchase({ orgId: org.id, payload });
    } catch (err) {
      // A receipt the store rejects is the client's problem (400) — never a 401,
      // which the frontend treats as a dead session.
      if (isWebhookVerificationError(err)) {
        throw new BadRequestException((err as Error).message);
      }
      throw err;
    }
    for (const event of events) {
      await this.applyEvent(providerId, event, capability);
    }
    const subscription = await this._subscriptionService.getSubscription(org.id);
    return { ok: !!subscription, tier: subscription?.subscriptionTier ?? null };
  }

  // ---------------------------------------------------------------- webhooks

  /**
   * Verify → translate → claim (lease) → apply → mark applied → complete.
   * Exactly one delivery owns an event id at a time: a completed event is
   * acknowledged, a duplicate of an in-flight apply answers a retryable 409 and
   * runs nothing, and a delivery that finds an expired lease takes it over. A
   * failed apply releases the claim so the vendor's redelivery retries the
   * transition. Once apply commits, the durable `appliedAt` marker is recorded
   * before completion; a completion failure never releases the claim and a
   * redelivery retries only completion instead of replaying side effects. Each
   * repeatable side effect also records an event-scoped marker in
   * `PaymentEventEffect`, so a crash or marker-write failure between apply and
   * completion cannot repeat tracking, notifications or vendor transitions.
   */
  async handleWebhook(
    providerId: string,
    rawBody: Buffer,
    headers: Record<string, string | undefined>,
    query: Record<string, string>
  ) {
    const capability = this._config.resolve(providerId);
    let receipt: WebhookReceipt;
    try {
      receipt = await capability.receiveWebhook({ rawBody, headers, query });
    } catch (err) {
      if (isWebhookVerificationError(err)) {
        throw new UnauthorizedException((err as Error).message);
      }
      // Not a forgery (adapters raise the verification error for those, including
      // malformed bodies) — a vendor API hiccup while translating. 500 so the
      // vendor redelivers instead of dropping the event.
      throw new HttpException(
        { statusCode: 500, message: (err as Error)?.message ?? 'Webhook processing failed' },
        500
      );
    }

    const ack = receipt.ackBody ?? { ok: true };
    if (receipt.skipRecord) {
      return ack;
    }
    // Idempotency (C1): claim the event id with a lease BEFORE applying any side
    // effect. Vendors redeliver concurrently; exactly one request runs the
    // transitions and the rest observe the outcome instead of replaying card
    // checks, tracking, pruning or provider commits.
    const leaseUntil = new Date(Date.now() + WEBHOOK_CLAIM_LEASE_MS);
    let claim: PaymentEventClaimOutcome;
    try {
      claim = await this._paymentEventRepository.claimForProcessing(
        receipt.eventId,
        receipt.eventType,
        providerId,
        leaseUntil
      );
    } catch (e) {
      // A ledger outage is retryable; nothing ran, so nothing is released.
      throw new HttpException(
        { statusCode: 500, message: (e as Error)?.message ?? 'Webhook processing failed' },
        500
      );
    }
    if (claim === 'done') {
      return ack;
    }
    if (claim === 'in_progress') {
      // Another delivery holds an unexpired lease. Do not run anything and do
      // not acknowledge: a non-2xx makes the vendor retry after the lease (or
      // the original delivery) settles.
      throw new HttpException(
        { statusCode: 409, message: 'Payment event is already being processed' },
        409
      );
    }
    if (claim === 'applied') {
      // The apply already committed in an earlier delivery; only completion
      // remains. Retry it without replaying any side effect.
      try {
        await this._paymentEventRepository.completeProcessing(receipt.eventId, leaseUntil);
        return ack;
      } catch (e) {
        this._logger.error(
          `Failed to complete applied payment event ${receipt.eventId}: ${
            (e as Error)?.message ?? e
          }`
        );
        throw new HttpException(
          { statusCode: 500, message: (e as Error)?.message ?? 'Webhook processing failed' },
          500
        );
      }
    }
    let result: unknown = ack;
    for (let eventIndex = 0; eventIndex < receipt.events.length; eventIndex++) {
      const context: PaymentEventApplyContext = { eventId: receipt.eventId, eventIndex };
      let alreadyApplied: boolean;
      try {
        alreadyApplied = await this._effectAlreadyApplied(context, 'apply');
      } catch (e) {
        // A ledger read failure leaves the apply state unknown: keep the claim
        // so the vendor retries after this lease instead of releasing for a
        // possible full re-apply.
        this._logger.error(
          `Failed to read applied payment event ${receipt.eventId}: ${
            (e as Error)?.message ?? e
          }`
        );
        throw new HttpException(
          { statusCode: 500, message: (e as Error)?.message ?? 'Webhook processing failed' },
          500
        );
      }
      if (alreadyApplied) {
        continue;
      }
      try {
        result = await this.applyEvent(providerId, receipt.events[eventIndex], capability, context);
      } catch (e) {
        if (e instanceof PaymentEffectMarkerError) {
          // The effect committed and its durable pending intent exists, so
          // keep the claim instead of releasing for a full re-apply. A later
          // delivery skips this effect and only finishes the remaining work.
          this._logger.error(e.message);
          throw new HttpException(
            { statusCode: 500, message: e.message ?? 'Webhook processing failed' },
            500
          );
        }
        // Release only our own claim so the vendor's redelivery can retry. A
        // release failure must not mask the original processing error; the row
        // stays leased and becomes retryable once the lease expires.
        await this._paymentEventRepository.release(receipt.eventId, leaseUntil).catch((releaseError) => {
          this._logger.error(
            `Failed to release payment event claim ${receipt.eventId}: ${
              (releaseError as Error)?.message ?? releaseError
            }`
          );
        });
        // Sanitized: the vendor only needs a retryable status, never our stack.
        throw new HttpException(
          { statusCode: 500, message: (e as Error)?.message ?? 'Webhook processing failed' },
          500
        );
      }
      try {
        await this._markEffectApplied(context, 'apply');
      } catch (e) {
        // The apply committed; never release for a full re-apply. Keep the
        // claim so a post-expiry redelivery skips completed effects through
        // the durable effect ledger and only finishes completion.
        this._logger.error(
          `Failed to record applied payment event ${receipt.eventId}: ${
            (e as Error)?.message ?? e
          }`
        );
        throw new HttpException(
          { statusCode: 500, message: (e as Error)?.message ?? 'Webhook processing failed' },
          500
        );
      }
    }
    // Apply committed. Persist the durable marker BEFORE completion so a
    // completion failure or crash cannot release the claim and replay the
    // already-committed side effects (tracking, notifications, pruning and
    // vendor transitions) on redelivery.
    try {
      await this._paymentEventRepository.markApplied(receipt.eventId, leaseUntil);
    } catch (e) {
      // The apply committed, so never release for a full re-apply. Keep the
      // lease so the event is not immediately retried; surface a retryable
      // error instead.
      this._logger.error(
        `Failed to record applied payment event ${receipt.eventId}: ${
          (e as Error)?.message ?? e
        }`
      );
      throw new HttpException(
        { statusCode: 500, message: (e as Error)?.message ?? 'Webhook processing failed' },
        500
      );
    }
    try {
      // Mark the claim done so later redeliveries are acknowledged without
      // replaying the transition.
      await this._paymentEventRepository.completeProcessing(receipt.eventId, leaseUntil);
    } catch (e) {
      // The apply is durably marked, so do not release the claim. A later
      // redelivery sees `applied` and retries only this completion step.
      this._logger.error(
        `Failed to complete payment event ${receipt.eventId}: ${(e as Error)?.message ?? e}`
      );
      throw new HttpException(
        { statusCode: 500, message: (e as Error)?.message ?? 'Webhook processing failed' },
        500
      );
    }
    return receipt.ackBody ?? result ?? ack;
  }

  private _effectKey(context: PaymentEventApplyContext, key: string): string {
    return `${context.eventIndex}:${key}`;
  }

  private async _effectAlreadyApplied(
    context: PaymentEventApplyContext | undefined,
    key: string
  ): Promise<boolean> {
    if (!context) return false;
    return this._paymentEventRepository.hasEffect(
      context.eventId,
      this._effectKey(context, key)
    );
  }

  private async _markEffectApplied(
    context: PaymentEventApplyContext | undefined,
    key: string,
    result?: string | null
  ): Promise<void> {
    if (!context) return;
    await this._paymentEventRepository.recordEffect(
      context.eventId,
      this._effectKey(context, key),
      result
    );
  }

  /**
   * Run a repeatable side effect at most once per webhook event. A durable
   * pending intent is inserted BEFORE the effect runs, so a crash or a failed
   * post-effect marker write leaves the intent behind and redelivery skips the
   * effect instead of repeating it. If the effect itself throws (transient
   * vendor/ledger failure before commit), the pending intent is discarded so
   * the caller can release the claim and let redelivery retry it.
   */
  private async _runGuardedEffect<T>(
    context: PaymentEventApplyContext | undefined,
    key: string,
    run: () => Promise<T> | T,
    options?: {
      encode?: (value: T) => string | null;
      decode?: (result: string | null) => T;
      pendingValue?: () => T;
    }
  ): Promise<T> {
    if (!context) {
      return await run();
    }
    const effectKey = this._effectKey(context, key);
    const claim = await this._paymentEventRepository.beginEffect(context.eventId, effectKey);
    if (!claim.started) {
      if (claim.status === 'done' && options?.decode) {
        return options.decode(claim.result);
      }
      if (claim.status === 'pending' && options?.pendingValue) {
        return options.pendingValue();
      }
      return undefined as T;
    }
    let value: T;
    try {
      value = await run();
    } catch (err) {
      await this._paymentEventRepository
        .discardEffect(context.eventId, effectKey)
        .catch((discardError) => {
          this._logger.error(
            `Failed to discard payment event effect ${effectKey} for ${context.eventId}: ${
              (discardError as Error)?.message ?? discardError
            }`
          );
        });
      throw err;
    }
    try {
      await this._paymentEventRepository.recordEffect(
        context.eventId,
        effectKey,
        options?.encode ? options.encode(value) : null
      );
    } catch (err) {
      throw new PaymentEffectMarkerError(context.eventId, effectKey, err);
    }
    return value;
  }

  /**
   * Ordering guard (F5/I3): vendor events are unordered snapshots and an org
   * keeps its `paymentId` after teardown, so a delayed `subscription.updated`
   * processed after `subscription.canceled` would otherwise upsert a fresh
   * paid row from the stale snapshot. When the org has no live subscription
   * there is nothing legitimate for an update to mutate: reconcile against the
   * vendor's current state and only rebuild from an authoritative active/
   * trialing snapshot.
   *
   * A canceled/expired live state means the event is stale, so an update is
   * ignored rather than resurrecting access. A failed live lookup is
   * indeterminate: it propagates so the webhook answers 500 and the vendor
   * redelivers, instead of permanently dropping a genuine update. A
   * (re)activation may fall back to its own snapshot only when the vendor
   * reports no state (`null`); an explicit non-entitled live state still
   * rejects it. A first native purchase runs the same lookup
   * (`verifyNativePurchase` → `applyEvent`), and Apple's and Google's
   * `fetchSubscriptionState` throw on a store outage, so
   * `POST /billing/native/verify` answers 500 and writes no row; the store's
   * server notification (redelivered on a 500) or a repeated handover applies
   * it later.
   *
   * Returns the state to apply, or `null` when the event must be ignored.
   */
  private async _reconcileRecreatedSubscription(
    providerId: string,
    cap: PaymentsCapability,
    orgId: string,
    type: 'subscription.activated' | 'subscription.updated',
    customerRef: string,
    state: NormalizedSubscriptionState
  ): Promise<NormalizedSubscriptionState | null> {
    const existing = await this._subscriptionService.getSubscription(orgId);
    if (isSubscriptionLive(existing)) {
      return state;
    }
    if (!cap.fetchSubscriptionState) {
      // Without a live-state hook an update must never recreate a torn-down row.
      return type === 'subscription.updated' ? null : state;
    }
    let live: NormalizedSubscriptionState | null;
    try {
      live = await cap.fetchSubscriptionState({
        customerRef,
        providerSubscriptionRef: state.providerSubscriptionRef,
      });
    } catch (err) {
      this._logger.warn(
        `Could not verify ${providerId} ${type} for ref ${customerRef}: ${
          (err as Error)?.message ?? err
        }`
      );
      // Do not decide on an indeterminate lookup: leave the event unapplied so
      // the webhook answers 500 and the vendor redelivers it.
      throw err;
    }
    if (live && (live.status === 'active' || live.status === 'trialing')) {
      return live;
    }
    // On activation, a vendor that reports no state (`null`) keeps the
    // historical snapshot path; an explicit canceled/incomplete/past_due state
    // is a stale replay.
    return type === 'subscription.activated' && !live ? state : null;
  }

  /** The single sink for vendor state. Returns the historical `{ ok }` shapes. */
  async applyEvent(
    providerId: string,
    event: NormalizedPaymentEvent,
    capability?: PaymentsCapability,
    context?: PaymentEventApplyContext
  ) {
    const cap = capability ?? this._config.resolve(providerId);
    const { org, rebound } = await this._resolveEventOrg(providerId, event);

    switch (event.type) {
      case 'subscription.activated':
      case 'subscription.updated': {
        if (!org) {
          this._logger.warn(
            `${providerId} ${event.type} for ref ${event.customerRef}${
              event.orgIdHint ? ` (hint ${event.orgIdHint})` : ''
            } resolved no organization — acknowledged without activation`
          );
          return { ok: false };
        }
        const state = await this._reconcileRecreatedSubscription(
          providerId,
          cap,
          org.id,
          event.type,
          event.customerRef,
          event.state
        );
        if (!state) {
          this._logger.warn(
            `${providerId} ${event.type} for ref ${event.customerRef} resolved org ${org.id} with no live subscription; ignoring the stale snapshot instead of recreating paid access`
          );
          return { ok: false };
        }
        if (state.status === 'incomplete') {
          return { ok: false };
        }
        const dbSub = await this._subscriptionService.getSubscription(org.id);
        // Vendor events are unordered snapshots. An activation or update for
        // an old subscription that lands after the org resubscribed must not
        // overwrite the live row (that would also resurrect its stale pending
        // downgrade). Only a live row this provider bills blocks replacement:
        // a lapsed row re-binds freely (the reconciliation live-vendor check
        // still protects it), an event over a manual (admin-granted) or
        // lifetime row is the checkout that supersedes it and may arrive before
        // its `created` event, and a vendor-asserted rotation explicitly names
        // the ref it supersedes.
        if (
          dbSub?.provider === providerId &&
          isSubscriptionLive(dbSub) &&
          !this._eventSupersedesSubscription(dbSub, event.previousCustomerRef) &&
          this._isStaleSubscriptionEvent(dbSub, state.providerSubscriptionRef, state.identifier)
        ) {
          if (
            await this._cancelDuplicateSubscription(
              providerId,
              cap,
              event.type,
              event.customerRef,
              org,
              state,
              dbSub!
            )
          ) {
            return { ok: false };
          }
          this._warnStaleSubscriptionEvent(
            providerId,
            event.type,
            event.customerRef,
            dbSub!,
            state.providerSubscriptionRef,
            state.identifier
          );
          return { ok: false };
        }
        if (event.requiresCardCheck && org.allowTrial && cap.capabilities.cardCheck && cap.verifyPaymentMethod) {
          // `false` is a definitive card rejection (the adapter has already
          // cancelled the vendor subscription). A thrown error is transient: let
          // it propagate so the webhook stays unrecorded and the vendor retries.
          const valid = await this._runGuardedEffect<boolean | null>(
            context,
            'vendor.verifyPaymentMethod',
            () =>
              cap.verifyPaymentMethod!({
                customerRef: event.customerRef,
                providerSubscriptionRef: state.providerSubscriptionRef,
              }),
            {
              encode: (value) => (value === null ? null : String(value)),
              decode: (result) => (result === 'true' ? true : result === 'false' ? false : null),
              // A crash or marker-write failure after the intent but before the
              // result persists leaves an unknown card-check outcome. Never
              // repeat the $1 authorization on redelivery. `null` is NOT the
              // definitive false rejection (which promises the adapter already
              // cancelled the vendor subscription): cancel the vendor
              // subscription before denying, so the event cannot complete with
              // an active uncancelled subscription and no local entitlement.
              pendingValue: () => null,
            }
          );
          if (valid === null) {
            this._logger.warn(
              `${providerId} card check for ${event.customerRef} already started without a recorded outcome; cancelling the vendor subscription instead of repeating the charge`
            );
            if (!cap.cancelNow) {
              // Without a teardown hook we cannot safely deny the trial or mark
              // the event complete; leave it retryable (the pending intent keeps
              // the card check itself from repeating).
              throw new Error(
                `Cannot reconcile pending ${providerId} card check for ${event.customerRef}: adapter cannot cancel the vendor subscription`
              );
            }
            await cap.cancelNow(event.customerRef);
            return { ok: false };
          }
          if (!valid) {
            return { ok: false };
          }
        }
        // Dunning recovery (F5/I1): clear the grace marker ONLY on a genuine
        // recovery — never on unpaid/canceled, which would grant permanent access.
        // A re-bind (a lapsed org's fresh purchase) upserts the SAME row, whose
        // lapsed grace marker and deferred downgrade would otherwise survive and
        // keep the newly paying org downgraded. An update is different: a vendor
        // can redeliver an older active snapshot after a newer failure, so its
        // payload alone is not a recovery — confirm the live subscription is
        // still paid first, and only when there is a marker to clear.
        const paid = state.status === 'active' || state.status === 'trialing';
        if (paid && rebound) {
          await this._paymentEventRepository.setGracePeriod(event.customerRef, providerId, null);
        } else if (paid && event.type === 'subscription.updated') {
          const graceMarker = await this._paymentEventRepository.getGracePeriod(
            event.customerRef,
            providerId
          );
          if (
            graceMarker &&
            (await this._liveSubscriptionIsPaid(
              cap,
              event.customerRef,
              state.providerSubscriptionRef
            ))
          ) {
            await this._paymentEventRepository.setGracePeriod(event.customerRef, providerId, null);
          }
        }
        // An adapter echoing pendingTier === tier is "no downgrade pending"; a
        // re-bound zombie row must not keep its old deferred downgrade either way.
        if (rebound && paid && (!state.pendingTier || state.pendingTier === state.tier)) {
          await this._subscriptionService.clearPendingTier(org.id);
          await this._subscriptionService.clearPendingApproval(org.id);
        }
        const previous = dbSub;
        const previousCancelAt = state.cancelAt ? previous?.cancelAt ?? null : null;
        const previousTier = previous?.subscriptionTier as PaymentsTier | undefined;
        const previousPeriod = ((previous?.period as PaymentsPeriod) || state.period) as PaymentsPeriod;
        // PayPal's approval snapshot exposes the revised plan immediately even
        // though the revision is only paid for at the next cycle. Match it
        // against the separate approval-pending target (or an already approved
        // pending change replayed by a later snapshot), keep the paid tier AND
        // period, and carry the approved target (tier + period) as pending until
        // `payment.succeeded`.
        const approvalTier = previous?.pendingApprovalTier as PaymentsTier | null | undefined;
        const approvalPeriod = previous?.pendingApprovalPeriod as PaymentsPeriod | null | undefined;
        const approvalMatches =
          paid &&
          !!previous &&
          event.type === 'subscription.updated' &&
          !!approvalTier &&
          state.tier === approvalTier &&
          (!approvalPeriod || state.period === approvalPeriod);
        const approvalTargetPeriod = approvalPeriod || previousPeriod;
        const approvalUndo =
          approvalMatches &&
          approvalTier === previousTier &&
          approvalTargetPeriod === previousPeriod;
        // PayPal only changes a plan through an approved revision that starts at
        // the next cycle. Any PayPal updated snapshot that reports a different
        // plan/period is therefore a revision approval snapshot even if an older
        // approval-pending marker was already discarded (a late approval).
        const paypalPlanRevision =
          paid &&
          !!previous &&
          event.type === 'subscription.updated' &&
          providerId === 'paypal' &&
          !!previousTier &&
          (state.tier !== previousTier || state.period !== previousPeriod);
        const approvalRevision =
          (approvalMatches && !approvalUndo) || (!approvalMatches && paypalPlanRevision);

        const pendingTier = previous?.pendingTier as PaymentsTier | null | undefined;
        const pendingPeriod = previous?.pendingPeriod as PaymentsPeriod | null | undefined;
        const pendingTargetTier = pendingTier ?? previousTier;
        const pendingTargetPeriod = pendingPeriod ?? previousPeriod;
        // Only PayPal's snapshot exposes the revised plan before it is paid.
        // Stripe commits `billing`/`pendingTier` metadata at payment time, so a
        // Stripe snapshot at the pending tier is the commit itself — deferring
        // it would let the commit-triggered webhook undo a local apply that
        // raced with it and leave the org on the old tier for another period.
        const pendingRevision =
          paid &&
          !!previous &&
          event.type === 'subscription.updated' &&
          providerId === 'paypal' &&
          (!!pendingTier || !!pendingPeriod) &&
          !!pendingTargetTier &&
          state.tier === pendingTargetTier &&
          (!pendingPeriod || state.period === pendingPeriod) &&
          (pendingTargetTier !== previousTier || (pendingPeriod || null) !== previousPeriod);

        const deferredRevision = approvalRevision || pendingRevision;
        const appliedTier = deferredRevision
          ? (previousTier as PaymentsTier)
          : state.tier;
        const appliedPeriod = deferredRevision
          ? previousPeriod
          : state.period;
        // A snapshot that raises the tier means the customer upgraded. That
        // abandons a scheduled downgrade — even when a stale provider snapshot
        // still carries the old pending marker (upgrades unset it provider-side,
        // but a queued event or another adapter may replay it).
        const isUpgrade =
          paid &&
          !!previous &&
          PaymentsService.TIER_RANK[appliedTier] > PaymentsService.TIER_RANK[previous.subscriptionTier];
        await this._auditSubscriptionChanged(org.id, state.status);
        const result = await this._subscriptionService.createOrUpdateSubscription(
          state.isTrialing,
          state.identifier,
          event.customerRef,
          pricing[appliedTier].channel!,
          appliedTier,
          appliedPeriod,
          state.cancelAt ? Math.floor(state.cancelAt.getTime() / 1000) : null,
          undefined,
          org.id,
          providerId,
          {
            trialEndsAt: state.trialEndsAt ?? null,
            currentPeriodEnd: state.currentPeriodEnd ?? state.expiresAt ?? null,
            providerSubscriptionRef: state.providerSubscriptionRef,
          }
        );
        if (approvalRevision) {
          const targetTier = (
            approvalMatches ? approvalTier : state.tier
          ) as PaymentsTier;
          const targetPeriod = (
            approvalMatches ? approvalTargetPeriod : state.period
          ) as PaymentsPeriod;
          const nextTier = targetTier !== previousTier ? targetTier : null;
          const nextPeriod = targetPeriod !== previousPeriod ? targetPeriod : null;
          await this._setPendingTier(org.id, nextTier, nextPeriod);
          await this._subscriptionService.clearPendingApproval(org.id);
        } else if (pendingRevision) {
          // Re-record the approved pending change and capture a period that an
          // older pending marker did not carry (e.g. rows written before
          // pendingPeriod existed).
          const nextPeriod =
            pendingPeriod ?? (state.period !== previousPeriod ? state.period : null);
          await this._setPendingTier(org.id, pendingTier ?? null, nextPeriod);
        } else if (approvalUndo) {
          await this._subscriptionService.clearPendingTier(org.id);
          await this._subscriptionService.clearPendingApproval(org.id);
        } else if (isUpgrade) {
          await this._subscriptionService.clearPendingTier(org.id);
          await this._subscriptionService.clearPendingApproval(org.id);
        } else if (state.pendingTier && state.pendingTier !== state.tier) {
          await this._setPendingTier(
            org.id,
            state.pendingTier,
            state.period !== previousPeriod ? state.period : null
          );
        }
        if (state.cancelAt && !previousCancelAt) {
          await this._notifyCancellation(org.id, appliedTier, state.cancelAt, context);
        }
        return result;
      }
      case 'subscription.past_due': {
        const dbSub = org ? await this._subscriptionService.getSubscription(org.id) : null;
        // A delayed past_due for subscription A must not open grace, end the
        // live subscription B's trial, or notify while B is the org's live row.
        if (this._isStaleSubscriptionEvent(dbSub, event.providerSubscriptionRef)) {
          this._warnStaleSubscriptionEvent(
            providerId,
            event.type,
            event.customerRef,
            dbSub!,
            event.providerSubscriptionRef
          );
          return { ok: false };
        }
        const result = await this._enterGracePeriod(
          providerId,
          cap,
          event.customerRef,
          event.providerSubscriptionRef,
          context
        );
        // A trial that ends unpaid is over, even though the subscription is not
        // cancelled: clear the org's trial marker so the finish-trial gate
        // (`GET /billing/is-trial-finished`) stops polling for the whole dunning
        // window. Only when dunning actually engaged — a delayed past_due
        // processed after recovery must not end a genuinely running trial.
        if (org && result.grace) {
          await this._subscriptionService.endTrial(org.id);
        }
        return result;
      }
      case 'payment.failed': {
        if (event.isAddon) {
          await this._notifyPaymentFailed(
            providerId,
            event.customerRef,
            "We couldn't process your latest add-on payment. Your paid add-on capacity stays active while the payment is retried, so please update your billing details.",
            context,
            'notify.payment_failed.addon',
          );
          return { ok: true };
        }
        const dbSub = org ? await this._subscriptionService.getSubscription(org.id) : null;
        // A delayed failed invoice for subscription A must not open grace or
        // notify while B is the org's live subscription on the shared customer.
        // Add-on failures carry the add-on subscription ref, not the base row's.
        if (this._isStaleSubscriptionEvent(dbSub, event.providerSubscriptionRef)) {
          this._warnStaleSubscriptionEvent(
            providerId,
            event.type,
            event.customerRef,
            dbSub!,
            event.providerSubscriptionRef
          );
          return { ok: false };
        }
        return this._enterGracePeriod(
          providerId,
          cap,
          event.customerRef,
          event.providerSubscriptionRef,
          context
        );
      }
      case 'subscription.canceled': {
        const dbSub = org
          ? await this._subscriptionService.getSubscription(org.id)
          : null;
        // A delayed teardown for subscription A must not delete the org's live
        // subscription B (and prune it to STARTER limits).
        if (this._isStaleSubscriptionEvent(dbSub, event.providerSubscriptionRef, event.identifier)) {
          this._warnStaleSubscriptionEvent(
            providerId,
            event.type,
            event.customerRef,
            dbSub!,
            event.providerSubscriptionRef,
            event.identifier
          );
          return { ok: false };
        }
        // Only a mid-period subscription-level cancellation (PayPal
        // BILLING.SUBSCRIPTION.CANCELLED, marked preservePaidTime by its
        // adapter) may defer teardown: when the live row for the same ref
        // already has a future cancelAt, record the event and keep the paid
        // access until the expiry sweep tears the row down at cancelAt.
        // Refund/void/revoke/delete events from any provider tear down at once.
        const sameSubscriptionRef =
          !!dbSub &&
          !!event.providerSubscriptionRef &&
          (dbSub.providerSubscriptionRef
            ? dbSub.providerSubscriptionRef === event.providerSubscriptionRef
            : !!event.identifier && event.identifier === dbSub.identifier);
        const cancelAt = dbSub?.cancelAt ? new Date(dbSub.cancelAt) : null;
        if (
          event.preservePaidTime === true &&
          dbSub &&
          isSubscriptionLive(dbSub) &&
          sameSubscriptionRef &&
          cancelAt &&
          Number.isFinite(cancelAt.getTime()) &&
          cancelAt.getTime() > Date.now()
        ) {
          return { ok: true };
        }
        // The BASE subscription ended (an add-on's own end arrives as
        // `addons.changed`). Cancel every remaining add-on too, or a
        // dunning-exhausted / dashboard-cancelled plan keeps charging for extras.
        // The adapter skips terminal add-ons, so a redelivery or retry after a
        // partial failure is a no-op. Cancel before dropping the local row: a
        // vendor failure leaves the event unrecorded and retryable.
        await this._runGuardedEffect(context, 'vendor.cancelAddons', async () => {
          await cap.cancelAddons?.(event.customerRef);
        });
        await this._subscriptionService.deleteSubscription(event.customerRef, providerId);
        if (org) {
          await this._auditSubscriptionChanged(org.id, 'deleted');
        }
        return { ok: true };
      }
      case 'payment.succeeded': {
        // Add-on invoices have no purchase attribution and no pending tier.
        if (event.isAddon) {
          return { ok: true };
        }
        const dbSub = org ? await this._subscriptionService.getSubscription(org.id) : null;
        // A delayed sale for a replaced subscription must not clear the live
        // row's grace marker, commit its pending tier or record a purchase.
        if (this._isStaleSubscriptionEvent(dbSub, event.providerSubscriptionRef)) {
          this._warnStaleSubscriptionEvent(
            providerId,
            event.type,
            event.customerRef,
            dbSub!,
            event.providerSubscriptionRef
          );
          return { ok: false };
        }
        // A payment only proves the charge, not the subscription's current
        // state: vendors can deliver a sale late, after a newer suspension.
        // Recover or apply a deferred tier only when the adapter says the
        // subscription is live at payment time.
        const recovered = event.subscriptionStatus === 'active' || event.subscriptionStatus === 'trialing';
        if (recovered) {
          await this._paymentEventRepository.setGracePeriod(event.customerRef, providerId, null);
        }
        // Conversion tracking wants the real charge; an adapter that cannot
        // normalize the amount (Google RTDN) skips it rather than attributing the
        // list price to a prorated or discounted payment.
        if (event.userIdHint && typeof event.amountCents === 'number') {
          const amountCents = event.amountCents;
          const user = await this._userService.getUserById(event.userIdHint);
          if (user && user.ip && user.agent) {
            await this._runGuardedEffect(context, 'track.purchase', () => {
              const tracked = this._trackService.track(
                event.trackingRef || '',
                user.ip,
                user.agent,
                TrackEnum.Purchase,
                { value: amountCents / 100 }
              );
              // Preserve the historical fire-and-forget behavior while making
              // sure a late promise rejection cannot escape unhandled.
              if (tracked && typeof (tracked as Promise<unknown>).catch === 'function') {
                (tracked as Promise<unknown>).catch((error) => {
                  this._logger.warn(
                    `Failed to track purchase for ${event.customerRef}: ${
                      (error as Error)?.message ?? String(error)
                    }`
                  );
                });
              }
            });
          }
        }
        // Apply a scheduled downgrade or approved PayPal revision now that the
        // period has been paid for and the new price is in effect — never from
        // a stale sale processed after a suspension. Commit at the vendor BEFORE
        // touching the local row: if the vendor write fails, the event is not
        // recorded and the durable pending marker lets the redelivery finish the
        // whole transition. Clearing it first would leave Stripe on stale
        // billing/pendingTier metadata that no later delivery can repair.
        const pendingTier = dbSub?.pendingTier ?? null;
        const pendingPeriod = (dbSub?.pendingPeriod as PaymentsPeriod | null) ?? null;
        if (recovered && org && (pendingTier || pendingPeriod)) {
          if (pendingTier) {
            await this._runGuardedEffect(context, 'vendor.commitPendingTier', async () => {
              await cap.commitPendingTier?.(
                event.customerRef,
                pendingTier,
                event.providerSubscriptionRef
              );
            });
          }
          const targetTier = (pendingTier ?? dbSub!.subscriptionTier) as BillingTier;
          if (pendingPeriod) {
            await this._subscriptionService.modifySubscriptionByOrg(
              org.id,
              pricing[targetTier].channel,
              targetTier,
              pendingPeriod
            );
          } else {
            await this._subscriptionService.modifySubscriptionByOrg(
              org.id,
              pricing[targetTier].channel,
              targetTier
            );
          }
          await this._subscriptionService.clearPendingTier(org.id);
        }
        // An unapproved/abandoned PayPal approval did not take effect for this
        // cycle; discard its marker so it cannot linger as a pending request.
        if (recovered && org && dbSub?.pendingApprovalTier) {
          await this._subscriptionService.clearPendingApproval(org.id);
        }
        return { ok: true };
      }
      case 'payment.refunded':
      case 'payment.disputed': {
        const refundEvent = event.type === 'payment.refunded' ? event : null;
        const disputeEvent = event.type === 'payment.disputed' ? event : null;
        const isDisputed = !!disputeEvent;
        const dbSub = org ? await this._subscriptionService.getSubscription(org.id) : null;
        const canRevokeLocally = !!org && dbSub?.provider === providerId && !dbSub.deletedAt;
        const chargeId = refundEvent?.providerChargeRef ?? disputeEvent?.providerChargeRef;
        const refundDecision =
          !isDisputed && refundEvent?.providerChargeRef
            ? await this._paymentEventRepository.getRefundDecision(
                providerId,
                refundEvent.providerChargeRef
              )
            : null;
        // The operator refund HTTP path records whether it intentionally kept
        // the subscription active or already cancelled it. Only the async
        // refund webhook for that same provider+charge honors that decision;
        // disputes always revoke.
        const operatorKeptActive =
          !!refundDecision && !refundDecision.cancelSubscription;
        // Identify whether the live row is the same local subscription the
        // operator refund HTTP path cancelled. A later resubscription creates a
        // new row (new id/vendor ref) or upserts the legacy row in place with a
        // new vendor ref/identifier under the same customer; a delayed refund
        // webhook must not tear that paying subscription down. Prefer the
        // vendor ref when recorded because an interrupted local delete can be
        // overwritten in place by a later checkout. Legacy rows recorded before
        // providerSubscriptionRef existed must still have a null vendor ref and
        // an unchanged purchase identifier (and row id when recorded).
        const recordedProviderRef = refundDecision?.providerSubscriptionRef ?? null;
        const recordedIdentifier = refundDecision?.subscriptionIdentifier ?? null;
        const liveProviderRef = dbSub?.providerSubscriptionRef ?? null;
        const liveIdentifier = dbSub?.identifier ?? null;
        const cancelledSubscriptionMatches =
          !!refundDecision &&
          !!dbSub &&
          (recordedProviderRef
            ? liveProviderRef === recordedProviderRef
            : liveProviderRef === null &&
              liveIdentifier === recordedIdentifier &&
              (!!refundDecision.subscriptionId || recordedIdentifier !== null) &&
              (!refundDecision.subscriptionId ||
                dbSub.id === refundDecision.subscriptionId));
        const decisionIdentityRecorded =
          !!refundDecision?.subscriptionId ||
          !!refundDecision?.providerSubscriptionRef ||
          !!refundDecision?.subscriptionIdentifier;
        const operatorCancelled =
          !!refundDecision &&
          refundDecision.cancelSubscription &&
          (refundDecision.cancelled ||
            !canRevokeLocally ||
            (decisionIdentityRecorded && !cancelledSubscriptionMatches));
        // A refund/dispute event carries the vendor subscription the charge
        // paid for. Only a charge for the live base subscription may revoke
        // the entitlement; a charge for an add-on, a cancelled duplicate or
        // replaced subscription, or an unresolved one only alerts the operator.
        const chargeSubscriptionRef =
          refundEvent?.providerSubscriptionRef ?? disputeEvent?.providerSubscriptionRef;
        const chargeIsAddon = refundEvent?.isAddon ?? disputeEvent?.isAddon ?? false;
        const targetsLiveBaseSubscription =
          !!dbSub &&
          !chargeIsAddon &&
          !!chargeSubscriptionRef &&
          dbSub.providerSubscriptionRef === chargeSubscriptionRef;
        // Policy: a full refund or an opened dispute revokes the entitlement
        // immediately unless the operator refund path explicitly kept it
        // active; a partial refund only alerts an operator to decide.
        const shouldRevoke =
          !operatorKeptActive &&
          targetsLiveBaseSubscription &&
          (isDisputed || refundEvent?.fullRefund === true);
        const disputeId = disputeEvent?.providerDisputeRef;
        const amountCents = refundEvent?.amountCents ?? disputeEvent?.amountCents;
        const currency = refundEvent?.currency ?? disputeEvent?.currency;
        const reason = disputeEvent?.reason;
        let autoRevoked = false;
        let cancellationError: string | undefined;
        let operatorDecision: 'keep' | 'cancelled' | undefined;
        if (operatorKeptActive) {
          operatorDecision = 'keep';
        } else if (operatorCancelled) {
          operatorDecision = 'cancelled';
          if (canRevokeLocally && org && cancelledSubscriptionMatches) {
            // The HTTP refund path already cancelled this exact local
            // subscription at the vendor; only then finish any local teardown
            // an interrupted request left behind. A resubscribed row has a
            // different identity and is deliberately left untouched.
            await this._subscriptionService.deleteSubscription(event.customerRef, providerId);
            await this._auditSubscriptionChanged(org.id, 'deleted');
          }
        } else if (shouldRevoke && canRevokeLocally) {
          const cancelNow = cap.cancelNow;
          if (!cancelNow) {
            cancellationError = `${providerId} does not support immediate cancellation`;
          } else {
            try {
              await cancelNow.call(cap, event.customerRef);
              await this._subscriptionService.deleteSubscription(event.customerRef, providerId);
              await this._auditSubscriptionChanged(org!.id, 'deleted');
              autoRevoked = true;
            } catch (err) {
              cancellationError = (err as Error)?.message ?? String(err);
              await this._notifyBillingOperator({
                action: isDisputed ? 'disputed' : 'refunded',
                providerId,
                org,
                customerRef: event.customerRef,
                chargeId,
                disputeId,
                amountCents,
                currency,
                fullRefund: refundEvent?.fullRefund,
                reason,
                autoRevoked: false,
                cancellationError,
              });
              throw err;
            }
          }
        }
        await this._notifyBillingOperator({
          action: isDisputed ? 'disputed' : 'refunded',
          providerId,
          org,
          customerRef: event.customerRef,
          chargeId,
          disputeId,
          amountCents,
          currency,
          fullRefund: refundEvent?.fullRefund,
          reason,
          autoRevoked,
          ...(operatorDecision ? { operatorDecision } : {}),
          ...(cancellationError ? { cancellationError } : {}),
        });
        return {
          ok: true,
          revoked: autoRevoked || operatorDecision === 'cancelled',
        };
      }
      case 'subscription.renewal_upcoming':
        return this._sendUpcomingReminder(providerId, event, org);
      case 'addons.changed':
        return this.syncAddonQuantities(providerId, event.customerRef, cap);
      default:
        return { ok: true };
    }
  }

  private async _sendUpcomingReminder(
    providerId: string,
    event: UpcomingPaymentEvent,
    org: Organization | null,
  ) {
    if (!org || !this._config.billingEnabled()) {
      return { ok: true, reminded: false };
    }
    const subscription = await this._subscriptionService.getSubscription(org.id);
    if (
      !subscription ||
      subscription.cancelAt ||
      subscription.isLifetime ||
      subscription.provider === MANUAL_PROVIDER ||
      subscription.provider !== providerId ||
      !Number.isFinite(event.amountCents) ||
      Number.isNaN(event.chargeDate.getTime()) ||
      (event.kind === 'renewal' &&
        (event.period !== 'YEARLY' ||
          subscription.period !== 'YEARLY' ||
          subscription.trialEndsAt?.getTime() === event.chargeDate.getTime()))
    ) {
      return { ok: true, reminded: false };
    }

    const reminderId = `reminder:${providerId}:${subscription.id}:${event.kind}:${event.chargeDate.toISOString()}`;
    if (!(await this._paymentEventRepository.claim(reminderId, event.type, providerId))) {
      return { ok: true, reminded: false };
    }

    try {
      const team = await this._organizationService.getTeam(org.id);
      const ownerIds = (team?.users || [])
        .filter(
          (member) =>
            member.roleRef?.key === 'owner' &&
            member.roleRef.isSystem &&
            !member.disabled &&
            member.user.activated !== false,
        )
        .map((member) => member.user.id);
      if (ownerIds.length === 0) {
        // Nothing was sent, so the claim must not stand. An owner who becomes
        // active before the charge date should still get this reminder from a
        // later webhook retry or daily sweep.
        await this._paymentEventRepository.release(reminderId);
        return { ok: true, reminded: false };
      }

      const date = event.chargeDate.toLocaleDateString('en-US', {
        dateStyle: 'long',
        timeZone: 'UTC',
      });
      const amount = this._formatReminderAmount(event.amountCents, event.currency);
      const isTrial = event.kind === 'trial_end';
      const title = isTrial
        ? `Your Postmill trial ends on ${date}`
        : `Your Postmill plan renews on ${date}`;
      const message = `${
        isTrial ? 'Your free trial' : `Your ${event.tier} plan`
      } will ${isTrial ? 'end' : 'renew'} on ${date}, with a charge of ${amount} for the ${event.tier} plan. Change or cancel your plan: ${
        process.env.FRONTEND_URL || ''
      }/billing`;
      await this._notificationService.notify({
        orgId: org.id,
        category: 'budget',
        title,
        message,
        link: `${process.env.FRONTEND_URL || ''}/billing`,
        channels: { email: true, push: false, inApp: false, comms: false },
        override: true,
        targetUserIds: ownerIds,
      });
      return { ok: true, reminded: true };
    } catch (err) {
      await this._paymentEventRepository.release(reminderId);
      throw err;
    }
  }

  private _formatReminderAmount(amountCents: number, currency: string): string {
    try {
      return new Intl.NumberFormat('en-US', {
        style: 'currency',
        currency: currency.toUpperCase(),
      }).format(amountCents / 100);
    } catch {
      return `${currency.toUpperCase()} ${(amountCents / 100).toFixed(2)}`;
    }
  }

  private async _liveReminderState(subscription: ReminderSubscription) {
    const customerRef = subscription.organization.paymentId;
    const capability = this._config.tryResolve(subscription.provider);
    if (!customerRef || !capability?.fetchSubscriptionState) {
      return null;
    }
    const state = await capability.fetchSubscriptionState({ customerRef });
    return { capability, state };
  }

  async sendUpcomingReminders(now = new Date()) {
    if (!this._config.billingEnabled()) {
      return { checked: 0, synced: 0, reminded: 0, failed: 0 };
    }
    const dayMs = 24 * 60 * 60 * 1000;
    const trialBefore = new Date(now.getTime() + this.TRIAL_REMINDER_DAYS * dayMs);
    const renewalBefore = new Date(now.getTime() + this.ANNUAL_REMINDER_DAYS * dayMs);
    let synced = 0;
    let failed = 0;

    const missing = (await this._subscriptionService.findSubscriptionsMissingSchedule(
      now,
    )) as ReminderSubscription[];
    for (const subscription of missing) {
      try {
        // Stamp the check first so a row that fails (or has no live state to
        // sync) is skipped for the recheck window instead of pinning the
        // oldest-200 cap forever; successes leave the set via updateSchedule.
        await this._subscriptionService.markScheduleChecked(subscription.organizationId, now);
        const live = await this._liveReminderState(subscription);
        if (!live?.state) {
          continue;
        }
        await this._subscriptionService.updateSchedule(subscription.organizationId, {
          trialEndsAt: live.state.trialEndsAt ?? null,
          currentPeriodEnd: live.state.currentPeriodEnd ?? live.state.expiresAt ?? null,
        });
        synced += 1;
      } catch {
        failed += 1;
      }
    }

    const pageSize = 200;
    let checked = 0;
    let reminded = 0;
    let afterId: string | undefined;
    while (true) {
      const candidates = (await this._subscriptionService.findReminderCandidates(
        now,
        trialBefore,
        renewalBefore,
        pageSize,
        afterId,
      )) as ReminderSubscription[];
      checked += candidates.length;
      for (const subscription of candidates) {
        try {
          const live = await this._liveReminderState(subscription);
          const state = live?.state;
          if (
            !live ||
            !state ||
            state.cancelAt ||
            (state.status !== 'active' && state.status !== 'trialing')
          ) {
            continue;
          }
          const trialEndsAt = state.trialEndsAt ?? null;
          const currentPeriodEnd = state.currentPeriodEnd ?? state.expiresAt ?? null;
          await this._subscriptionService.updateSchedule(subscription.organizationId, {
            trialEndsAt,
            currentPeriodEnd,
          });

          const trialDue =
            state.isTrialing &&
            trialEndsAt &&
            trialEndsAt.getTime() >= now.getTime() &&
            trialEndsAt.getTime() <= trialBefore.getTime();
          const renewalDue =
            state.period === 'YEARLY' &&
            currentPeriodEnd &&
            currentPeriodEnd.getTime() >= now.getTime() &&
            currentPeriodEnd.getTime() <= renewalBefore.getTime();
          const kind = trialDue ? 'trial_end' : renewalDue ? 'renewal' : null;
          const chargeDate = trialDue ? trialEndsAt : renewalDue ? currentPeriodEnd : null;
          if (!kind || !chargeDate) {
            continue;
          }

          const plan = this._plan(state.tier);
          const result = await this.applyEvent(
            subscription.provider,
            {
              type: 'subscription.renewal_upcoming',
              customerRef: subscription.organization.paymentId!,
              providerSubscriptionRef: state.providerSubscriptionRef,
              kind,
              amountCents:
                state.upcomingAmountCents ?? planUnitAmountCents(plan, state.period),
              currency: state.upcomingCurrency ?? plan.currency,
              chargeDate,
              tier: state.tier,
              period: state.period,
            },
            live.capability,
          );
          if (
            result &&
            typeof result === 'object' &&
            'reminded' in result &&
            result.reminded
          ) {
            reminded += 1;
          }
        } catch {
          failed += 1;
        }
      }
      if (candidates.length < pageSize) {
        break;
      }
      afterId = candidates[candidates.length - 1].id;
    }
    return { checked, synced, reminded, failed };
  }

  /**
   * True when an event names a different subscription than the org's live row.
   * The stored vendor ref is authoritative; a row created before it was stored
   * falls back to the app purchase id both the adapter and the row carry.
   */
  private _isStaleSubscriptionEvent(
    subscription: { providerSubscriptionRef?: string | null; identifier?: string | null } | null,
    providerSubscriptionRef?: string,
    identifier?: string
  ): boolean {
    if (!subscription) {
      return false;
    }
    if (providerSubscriptionRef && subscription.providerSubscriptionRef) {
      return providerSubscriptionRef !== subscription.providerSubscriptionRef;
    }
    if (identifier && subscription.identifier) {
      return identifier !== subscription.identifier;
    }
    return false;
  }

  /**
   * True when the vendor explicitly links an activation to the stored row it
   * replaces (e.g. Google's `linkedPurchaseToken` on a plan-change token
   * rotation), so the differing ref is a legitimate rotation rather than a
   * delayed snapshot for a replaced subscription.
   */
  private _eventSupersedesSubscription(
    subscription: { providerSubscriptionRef?: string | null; identifier?: string | null } | null,
    previousCustomerRef?: string
  ): boolean {
    if (!subscription || !previousCustomerRef) {
      return false;
    }
    const storedRef = subscription.providerSubscriptionRef ?? subscription.identifier;
    return !!storedRef && previousCustomerRef === storedRef;
  }

  /**
   * A mismatched subscription event is either a delayed snapshot of a replaced
   * subscription (vendor reports it canceled/gone) or a second live subscription
   * created by a duplicate checkout (vendor confirms it active/trialing). Only
   * the latter is cancelled at the vendor; the local row stays on the stored
   * subscription, and a delayed event for a replaced row is still ignored.
   */
  private async _cancelDuplicateSubscription(
    providerId: string,
    cap: PaymentsCapability,
    eventType: string,
    customerRef: string,
    org: Organization,
    state: NormalizedSubscriptionState,
    subscription: { providerSubscriptionRef?: string | null; identifier?: string | null }
  ): Promise<boolean> {
    const eventRef = state.providerSubscriptionRef;
    if (!eventRef || !cap.cancelSubscription || !cap.fetchSubscriptionState) {
      return false;
    }
    let live: NormalizedSubscriptionState | null;
    try {
      live = await cap.fetchSubscriptionState({
        customerRef,
        providerSubscriptionRef: eventRef,
      });
    } catch (err) {
      this._logger.warn(
        `Could not verify duplicate ${providerId} ${eventType} subscription ${eventRef} for customer ${customerRef}: ${
          (err as Error)?.message ?? err
        }`
      );
      // Indeterminate lookup: leave the event unapplied so the vendor redelivers.
      throw err;
    }
    if (!live || (live.status !== 'active' && live.status !== 'trialing')) {
      return false;
    }
    const storedRef = subscription.providerSubscriptionRef ?? subscription.identifier ?? 'unknown';
    const result = await cap.cancelSubscription(customerRef, eventRef);
    this._logger.warn(
      result.canceled
        ? `Cancelled duplicate ${providerId} ${eventType} for customer ${customerRef}: event subscription ${eventRef} is ${live.status} at the vendor while org ${org.id} is on ${storedRef} — the extra subscription was cancelled`
        : `Duplicate ${providerId} ${eventType} for customer ${customerRef}: event subscription ${eventRef} is ${live.status} at the vendor while org ${org.id} is on ${storedRef}, but the vendor reported nothing left to cancel`
    );
    if (result.canceled) {
      // The customer may already have been charged for the duplicate's first
      // period. Cancelling the subscription stops future billing but does not
      // return that money, so tell an operator (warning + audit + email) with
      // the duplicate and kept subscription refs to inspect/refund by hand.
      await this._notifyBillingOperator({
        action: 'duplicate_cancelled',
        providerId,
        org,
        customerRef,
        duplicateSubscriptionRef: eventRef,
        storedSubscriptionRef: storedRef,
        eventType,
        autoRevoked: false,
      });
    }
    return result.canceled;
  }

  private _warnStaleSubscriptionEvent(
    providerId: string,
    eventType: string,
    customerRef: string,
    subscription: { providerSubscriptionRef?: string | null; identifier?: string | null },
    providerSubscriptionRef?: string,
    identifier?: string
  ) {
    const liveRef = subscription.providerSubscriptionRef ?? subscription.identifier ?? 'unknown';
    const eventRef = providerSubscriptionRef ?? identifier ?? 'unknown';
    this._logger.warn(
      `Ignoring stale ${providerId} ${eventType} for customer ${customerRef}: event subscription ${eventRef} does not match the live row's ${liveRef} — a delayed event for a replaced subscription`
    );
  }

  /**
   * Which org a vendor event belongs to. By customer ref (scoped to the
   * provider) first. Otherwise by the org id the vendor echoed back — which
   * binds the org to this ref on `subscription.activated`. PayPal recovery
   * updates (`subscription.updated`) also carry the hint, but a hint on an
   * update only resolves a same-provider live-row collision for the stale
   * guard; it never binds or re-points the org.
   *
   * Rules (documented in agents/providers/payments.md):
   * - An org is LOCKED to the provider it first subscribed through, even after
   *   lapsing; a hint from another provider is refused (an operator clears
   *   `Organization.paymentProvider`/`paymentId` to let it switch).
   * - A same-provider re-bind is refused while the org has a LIVE row on that
   *   provider (`isSubscriptionLive`) with a different ref, unless the vendor
   *   asserts the rotation (`previousCustomerRef`). On a collision whose stored
   *   ref differs from the event, the hinted org is returned with `rebound:false`
   *   so `applyEvent`'s stale guard can verify the event's own subscription at
   *   the vendor and cancel a live duplicate; the org's binding is untouched.
   *   A lapsed org (torn down, lapsed grace, or a missed teardown past
   *   `cancelAt`) re-binds freely — a fresh Google token or a new Apple ID is
   *   the ordinary resubscribe.
   * Org ids are not secret, so anything looser lets a stranger's cheap purchase
   * re-bind and downgrade an actively billed org.
   */
  private async _resolveEventOrg(
    providerId: string,
    event: NormalizedPaymentEvent
  ): Promise<{ org: Organization | null; rebound: boolean }> {
    const byRef = await this._organizationService.getOrgByCustomerId(event.customerRef, providerId);
    if (byRef || !event.orgIdHint) {
      return { org: byRef, rebound: false };
    }
    // Hints resolve activation and update snapshots only; cancel/past-due/
    // payment events must be emitted by ref alone.
    if (event.type !== 'subscription.activated' && event.type !== 'subscription.updated') {
      return { org: null, rebound: false };
    }
    const hinted = await this._organizationService.getOrgById(event.orgIdHint);
    if (!hinted) {
      return { org: null, rebound: false };
    }
    const boundElsewhere =
      hinted.paymentProvider &&
      hinted.paymentProvider !== providerId &&
      hinted.paymentProvider !== MANUAL_PROVIDER;
    const subscription = await this._subscriptionService.getSubscription(hinted.id);
    const billedElsewhere =
      subscription && subscription.provider !== providerId && subscription.provider !== MANUAL_PROVIDER;
    if (boundElsewhere || billedElsewhere) {
      const lockedTo = subscription?.provider ?? hinted.paymentProvider;
      this._logger.warn(
        `Ignoring ${providerId} activation (ref ${event.customerRef}) for org ${hinted.id}: the organization is locked to ${lockedTo} — it first subscribed there and stays with that provider even after lapsing. To let it buy through ${providerId}, an operator clears Organization.paymentProvider and Organization.paymentId for this org (and removes any ${lockedTo} subscription row).`
      );
      return { org: null, rebound: false };
    }
    // A same-provider re-bind is refused only while the org has a LIVE
    // subscription on this provider (the theft this guards against needs an
    // actively billed victim). A lapsed org keeps a stale `paymentId` after
    // teardown, and its ordinary resubscribe (a fresh Google token with no
    // linkedPurchaseToken, a new Apple ID) must re-bind freely.
    const livelyBoundHere =
      subscription?.provider === providerId &&
      isSubscriptionLive(subscription) &&
      !!hinted.paymentId &&
      hinted.paymentId !== event.customerRef;
    if (livelyBoundHere && hinted.paymentId !== event.previousCustomerRef) {
      // A mismatched ref over a live same-provider row is either a delayed
      // snapshot for a replaced subscription or a duplicate from a second
      // completed checkout. Pass the hinted org (without rebinding it) to the
      // stale guard so it verifies the event's own ref at the vendor and
      // cancels it when still live. A row with no stored ref/identifier cannot
      // be matched by that guard, so keep refusing it here.
      if (
        this._isStaleSubscriptionEvent(
          subscription,
          event.state.providerSubscriptionRef,
          event.state.identifier
        )
      ) {
        return { org: hinted, rebound: false };
      }
      this._logger.warn(
        `Ignoring ${providerId} activation for org ${hinted.id}: it has a live ${providerId} subscription on another ref and the event does not supersede it`
      );
      return { org: null, rebound: false };
    }
    // Updates never bind or re-point an org from a hint; only activation does.
    if (event.type !== 'subscription.activated') {
      return { org: null, rebound: false };
    }
    await this._subscriptionService.updateCustomerId(hinted.id, event.customerRef, providerId);
    return {
      org: { ...hinted, paymentId: event.customerRef, paymentProvider: providerId } as Organization,
      rebound: true,
    };
  }

  private async _notifyCancellation(
    organizationId: string,
    plan: 'STARTER' | 'PRO' | 'TEAM' | 'AGENCY',
    cancelAt: Date,
    context?: PaymentEventApplyContext
  ) {
    if (!this._config.billingEnabled()) return;
    await this._runGuardedEffect(context, 'notify.cancellation', async () => {
      try {
        await this._notificationService.notifySubscriptionCancellation(
          organizationId,
          plan,
          cancelAt
        );
      } catch (error) {
        this._logger.warn(
          `Failed to send cancellation notification: ${(error as Error)?.message || String(error)}`
        );
      }
    });
  }

  /**
   * True only when the vendor's LIVE subscription is still paid. Webhook events
   * are unordered snapshots, so an older `active` update can arrive after a
   * newer failure; clearing grace from it would restore access while the vendor
   * still reports `past_due`/`canceled`. A lookup rejection propagates so the
   * webhook stays retryable instead of recording a recovery we could not verify.
   */
  private async _liveSubscriptionIsPaid(
    cap: PaymentsCapability,
    customerRef: string,
    providerSubscriptionRef: string
  ): Promise<boolean> {
    if (!cap.fetchSubscriptionState) {
      // No live hook: the vendor's signed event is the only signal (historical
      // contract; every shipped payments provider implements the hook).
      return true;
    }
    const live = await cap.fetchSubscriptionState({ customerRef, providerSubscriptionRef });
    return live?.status === 'active' || live?.status === 'trialing';
  }

  // Dunning (C2): a past-due subscription enters a grace window + notifies the org
  // instead of tearing down channels. The terminal cancellation still downgrades.
  private async _enterGracePeriod(
    providerId: string,
    cap: PaymentsCapability,
    customerRef: string,
    providerSubscriptionRef?: string,
    context?: PaymentEventApplyContext
  ) {
    if (!customerRef) {
      return { ok: true };
    }
    // Webhook-ordering guard (F5/I2): vendor events are unordered snapshots — a
    // delayed past_due processed AFTER the recovery payment would otherwise open
    // a fresh window and downgrade a fully-paid customer when it lapses. Enter
    // grace only when the LIVE subscription is genuinely past_due.
    if (cap.fetchSubscriptionState) {
      if (!providerSubscriptionRef) {
        this._logger.warn(
          `Skipping grace window for customer ${customerRef}: no subscription ref to verify live status`
        );
        return { ok: true };
      }
      try {
        const live = await cap.fetchSubscriptionState({ customerRef, providerSubscriptionRef });
        if (!live || live.status !== 'past_due') {
          return { ok: true };
        }
      } catch (err) {
        // A verification outage is not a verified "not past_due". Swallowing it
        // here would let handleWebhook ledger the failure event and permanently
        // drop the dunning window. Rethrow so the webhook answers 500, keeps no
        // processed-event row, and the vendor's redelivery re-runs the guard.
        this._logger.warn(
          `Could not verify live status of subscription ${providerSubscriptionRef}; the webhook will retry: ${
            (err as Error)?.message ?? String(err)
          }`
        );
        throw err;
      }
    }

    const now = new Date();
    const existing = await this._paymentEventRepository.getGracePeriod(customerRef, providerId);
    // Any non-null marker means this unpaid episode is already in dunning, even
    // after the window lapses. A later retry must not re-arm the window or
    // re-notify; only a null marker (after recovery) opens a new one.
    if (existing) {
      return { ok: true, grace: true };
    }
    const until = new Date(now.getTime() + this.GRACE_PERIOD_DAYS * 24 * 60 * 60 * 1000);
    await this._paymentEventRepository.setGracePeriod(customerRef, providerId, until);

    await this._notifyPaymentFailed(
      providerId,
      customerRef,
      `We couldn't process your latest payment. Please update your billing details before ${until.toDateString()} to keep your channels active.`,
      context,
      'notify.payment_failed',
    );
    return { ok: true, grace: true };
  }

  private async _notifyPaymentFailed(
    providerId: string,
    customerRef: string,
    message: string,
    context?: PaymentEventApplyContext,
    effectKey = 'notify.payment_failed'
  ) {
    const org = await this._organizationService.getOrgByCustomerId(customerRef, providerId);
    if (!org?.id) {
      return;
    }
    await this._runGuardedEffect(context, effectKey, async () => {
      try {
        const team = await this._organizationService.getTeam(org.id);
        const ownerIds = (team?.users || [])
          .filter(
            (member) =>
              member.roleRef?.key === 'owner' &&
              member.roleRef.isSystem &&
              !member.disabled &&
              member.user.activated !== false,
          )
          .map((member) => member.user.id);
        if (ownerIds.length === 0) {
          return;
        }
        await this._notificationService.notify({
          orgId: org.id,
          category: 'budget',
          title: 'Payment failed — action needed',
          message,
          link: (process.env.FRONTEND_URL || '') + '/billing',
          override: true,
          targetUserIds: ownerIds,
        });
      } catch (err) {
        this._logger.warn(
          `Failed to send dunning notification for customer ${customerRef}: ${
            (err as Error)?.message ?? String(err)
          }`
        );
      }
    });
  }

  /**
   * Operator-facing billing alert for async money movements that bypass the
   * refund HTTP path (Stripe-dashboard refunds, chargebacks) and for cancelled
   * duplicate subscriptions whose first charge was kept. Always logs a warning
   * and records an audit row when the org resolves, and emails
   * ADMIN_NOTIFICATIONS_EMAIL when configured. Non-fatal by design: an alert
   * failure must not block the entitlement teardown or webhook acknowledgement.
   */
  private async _notifyBillingOperator(params: {
    action: 'refunded' | 'disputed' | 'duplicate_cancelled';
    providerId: string;
    org: Organization | null;
    customerRef: string;
    chargeId?: string;
    disputeId?: string;
    amountCents?: number;
    currency?: string;
    fullRefund?: boolean;
    reason?: string;
    duplicateSubscriptionRef?: string;
    storedSubscriptionRef?: string;
    eventType?: string;
    autoRevoked: boolean;
    operatorDecision?: 'keep' | 'cancelled';
    cancellationError?: string;
  }) {
    const isDuplicate = params.action === 'duplicate_cancelled';
    const outcome = isDuplicate
      ? `duplicate subscription ${params.duplicateSubscriptionRef ?? 'unknown'} cancelled; kept subscription ${
          params.storedSubscriptionRef ?? 'unknown'
        }; its charge was not refunded — operator action required`
      : params.autoRevoked
        ? 'subscription revoked immediately'
        : params.cancellationError
          ? `subscription NOT revoked: ${params.cancellationError}`
          : params.operatorDecision === 'cancelled'
            ? 'subscription already cancelled by the operator refund'
            : params.operatorDecision === 'keep'
              ? 'subscription kept active by operator refund decision'
              : 'subscription left active; operator action required';
    this._logger.warn(
      `Billing operator alert (${params.action}) for ${params.providerId} customer ${
        params.customerRef
      }${params.org ? ` org ${params.org.id}` : ''}${
        params.chargeId ? ` charge ${params.chargeId}` : ''
      }${
        params.duplicateSubscriptionRef
          ? ` duplicate subscription ${params.duplicateSubscriptionRef}`
          : ''
      }${
        params.storedSubscriptionRef
          ? ` kept subscription ${params.storedSubscriptionRef}`
          : ''
      }${
        params.amountCents !== undefined
          ? ` amount ${params.amountCents} ${params.currency || ''}`.trimEnd()
          : ''
      }${params.reason ? ` reason ${params.reason}` : ''} — ${outcome}`
    );
    if (params.org) {
      try {
        await this._audit.record({
          orgId: params.org.id,
          action: isDuplicate
            ? 'billing.subscription.duplicate_cancelled'
            : `billing.charge.${params.action}`,
          resource: 'subscription',
          resourceId: params.org.id,
          metadata: {
            provider: params.providerId,
            customerRef: params.customerRef,
            chargeId: params.chargeId ?? null,
            disputeId: params.disputeId ?? null,
            amountCents: params.amountCents ?? null,
            currency: params.currency ?? null,
            fullRefund: params.fullRefund ?? null,
            reason: params.reason ?? null,
            autoRevoked: params.autoRevoked,
            ...(params.duplicateSubscriptionRef
              ? { duplicateSubscriptionRef: params.duplicateSubscriptionRef }
              : {}),
            ...(params.storedSubscriptionRef
              ? { storedSubscriptionRef: params.storedSubscriptionRef }
              : {}),
            ...(params.eventType ? { eventType: params.eventType } : {}),
            ...(isDuplicate ? { chargeRefunded: false } : {}),
            ...(params.operatorDecision
              ? { operatorDecision: params.operatorDecision }
              : {}),
            ...(params.cancellationError
              ? { cancellationError: params.cancellationError }
              : {}),
          },
        });
      } catch {
        /* non-fatal: an alert must never break webhook processing */
      }
    }
    const to = process.env.ADMIN_NOTIFICATIONS_EMAIL?.trim();
    if (!to) {
      return;
    }
    const orgLabel = params.org
      ? `${escapeHtml(params.org.name)} (${escapeHtml(params.org.id)})`
      : 'unknown organization';
    const amountLabel =
      params.amountCents !== undefined
        ? `${(params.amountCents / 100).toFixed(2)} ${(params.currency || '').toUpperCase()}`.trim()
        : 'unknown';
    const refundKind = params.fullRefund === false ? 'partial refund' : 'refund';
    const subject =
      params.action === 'duplicate_cancelled'
        ? `Billing alert: duplicate subscription cancelled for ${params.org?.name || params.customerRef}`
        : params.action === 'disputed'
          ? `Billing alert: chargeback dispute for ${params.org?.name || params.customerRef}`
          : `Billing alert: ${refundKind} for ${params.org?.name || params.customerRef}`;
    const html = `<ul>
  <li><strong>Provider:</strong> ${escapeHtml(params.providerId)}</li>
  <li><strong>Organization:</strong> ${orgLabel}</li>
  <li><strong>Customer:</strong> ${escapeHtml(params.customerRef)}</li>
  ${params.duplicateSubscriptionRef ? `<li><strong>Duplicate subscription:</strong> ${escapeHtml(params.duplicateSubscriptionRef)} (cancelled)</li>` : ''}
  ${params.storedSubscriptionRef ? `<li><strong>Kept subscription:</strong> ${escapeHtml(params.storedSubscriptionRef)}</li>` : ''}
  ${
    params.chargeId
      ? `<li><strong>Charge:</strong> ${escapeHtml(params.chargeId)}</li>`
      : isDuplicate
        ? `<li><strong>Charge:</strong> not recorded on the subscription webhook — inspect the duplicate subscription's charge and refund it if needed</li>`
        : ''
  }
  ${params.disputeId ? `<li><strong>Dispute:</strong> ${escapeHtml(params.disputeId)}</li>` : ''}
  <li><strong>Amount:</strong> ${escapeHtml(amountLabel)}</li>
  ${params.action === 'refunded' ? `<li><strong>Type:</strong> ${params.fullRefund ? 'full refund' : 'partial refund'}</li>` : ''}
  ${params.reason ? `<li><strong>Reason:</strong> ${escapeHtml(params.reason)}</li>` : ''}
  <li><strong>Subscription:</strong> ${
    params.autoRevoked
      ? 'cancelled immediately'
      : params.cancellationError
        ? `cancellation failed: ${escapeHtml(params.cancellationError)}`
        : params.operatorDecision === 'cancelled'
          ? 'already cancelled by the operator refund'
          : params.operatorDecision === 'keep'
            ? 'kept active by operator refund decision (cancelSubscription=false)'
            : isDuplicate
              ? 'duplicate cancelled; kept subscription left active; duplicate charge kept — refund if needed'
              : 'left active — review and cancel if needed'
  }</li>
  <li><strong>Time:</strong> ${new Date().toISOString()}</li>
</ul>`;
    try {
      await this._notificationService.sendEmail(to, subject, html);
    } catch (err) {
      this._logger.warn(
        `Failed to send billing operator alert: ${(err as Error)?.message ?? String(err)}`
      );
    }
  }

  // Operator plan grants are privileged billing changes: record who granted
  // what (and which vendor subscription, if any, the grant cancelled) even
  // though Organization.paymentId now only holds the org-scoped manual ref.
  private async _auditSubscriptionGranted(data: {
    organizationId: string;
    userId: string;
    tier: BillingTier;
    previousTier: string | null;
    previousProvider: string | null;
    cancelledVendor: { provider: string; customerRef: string } | null;
  }) {
    try {
      await this._audit.record({
        orgId: data.organizationId,
        userId: data.userId,
        action: 'billing.subscription.granted',
        resource: 'subscription',
        resourceId: data.organizationId,
        resourceName: data.tier,
        metadata: {
          tier: data.tier,
          previousTier: data.previousTier,
          previousProvider: data.previousProvider,
          cancelledVendorSubscription: data.cancelledVendor,
        },
      });
    } catch {
      /* non-fatal: a completed grant must not be rolled back by the audit table */
    }
  }

  // F2(b): record a subscription state transition as a non-fatal audit event.
  private async _auditSubscriptionChanged(orgId: string, status: string) {
    try {
      await this._audit.record({
        orgId,
        action: 'billing.subscription.changed',
        resource: 'subscription',
        metadata: { status },
      });
    } catch {
      /* non-fatal: auditing must never break webhook processing */
    }
  }

  // ---------------------------------------------------------------- expiry cron

  /**
   * Tear down subscriptions whose scheduled end has passed. Required for
   * providers without period-end cancel (PayPal cancels at the vendor at once
   * and we keep the row until `cancelAt`); a missed-webhook safety net for the
   * rest. Stripe rows are excluded at the query: Stripe keeps a cancelled
   * subscription alive to period end and its `subscription.deleted` webhook is
   * the authoritative teardown.
   */
  async expireCanceledSubscriptions(now = new Date()) {
    const cutoff = new Date(now.getTime() - CANCEL_AT_SLACK_MS);
    const expired = await this._subscriptionService.findExpiredCancellations(cutoff);
    let torn = 0;
    let failed = 0;
    for (const sub of expired) {
      const org = sub.organization;
      // Stamp the check first so a row that can never be torn down (no
      // paymentId, a provider whose keys were removed, a vendor outage) sorts
      // behind never-checked rows and rotates through the oldest-200 cap
      // instead of pinning it and starving newer expired rows.
      try {
        await this._subscriptionService.markExpiryChecked(sub.organizationId, now);
      } catch (err) {
        failed += 1;
        this._logger.error(
          `Expiry check stamp failed for subscription ${sub.id} (${sub.provider}): ${(err as Error)?.message ?? err}`
        );
        continue;
      }
      if (!org?.paymentId || sub.provider === MANUAL_PROVIDER) {
        continue;
      }
      // One row's failure (a provider whose keys were removed, a vendor outage)
      // must not stop every later row from being torn down.
      try {
        const eventId = `expiry:${sub.id}:${sub.cancelAt?.getTime()}`;
        if (await this._paymentEventRepository.exists(eventId)) {
          continue;
        }
        await this.applyEvent(sub.provider, {
          type: 'subscription.canceled',
          customerRef: org.paymentId,
        });
        await this._paymentEventRepository.record(eventId, 'subscription.expired', sub.provider);
        torn += 1;
      } catch (err) {
        failed += 1;
        this._logger.error(
          `Expiry teardown failed for subscription ${sub.id} (${sub.provider}): ${(err as Error)?.message ?? err}`
        );
      }
    }
    // Stripe rows are excluded from the sweep (its own webhook tears them down),
    // so this is the only signal that a Stripe teardown webhook went missing.
    let staleStripe = 0;
    try {
      const stale = await this._subscriptionService.findStaleStripeCancellations(cutoff);
      staleStripe = stale.count;
      if (stale.count > 0) {
        this._logger.warn(
          `${stale.count} Stripe subscription(s) passed cancelAt more than a day ago with no customer.subscription.deleted webhook — check the Stripe webhook endpoint and redeliver. Sample: ${stale.sample
            .map((s) => `${s.id} (org ${s.organizationId}, cancelAt ${s.cancelAt?.toISOString()})`)
            .join('; ')}`
        );
        // Stamp the sampled rows so the capped observability sample rotates
        // instead of always showing the same oldest stale rows.
        for (const row of stale.sample) {
          try {
            await this._subscriptionService.markStaleStripeChecked(row.organizationId, now);
          } catch (stampErr) {
            this._logger.warn(
              `Failed to stamp stale-Stripe check for subscription ${row.id}: ${(stampErr as Error)?.message ?? stampErr}`
            );
          }
        }
      }
    } catch (err) {
      this._logger.warn(
        `Stale Stripe cancellation check failed (non-fatal): ${(err as Error)?.message ?? err}`
      );
    }
    return { checked: expired.length, tornDown: torn, failed, staleStripe };
  }
}
