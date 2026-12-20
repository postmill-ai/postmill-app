import { forwardRef, Inject, Injectable, BadRequestException, NotFoundException } from '@nestjs/common';
import {
  pricing,
  AddonExtraColumn,
} from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/pricing';
import {
  OVERRIDABLE_LIMIT_KEYS,
  mergeEffectiveLimits,
} from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/effective.limits';
import { SubscriptionRepository } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/subscription.repository';
import { IntegrationService } from '@postmill-ai/nestjs-libraries/database/prisma/integrations/integration.service';
import { OrganizationService } from '@postmill-ai/nestjs-libraries/database/prisma/organizations/organization.service';
import { Organization, Subscription } from '@prisma/client';
import { isSubscriptionLive } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/subscription.liveness';
import dayjs from 'dayjs';
import { makeId } from '@postmill-ai/nestjs-libraries/services/make.is';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';

export type BillingTier = 'STARTER' | 'PRO' | 'TEAM' | 'AGENCY';
export type BillingPeriod = 'MONTHLY' | 'YEARLY';

@Injectable()
export class SubscriptionService {
  constructor(
    private readonly _subscriptionRepository: SubscriptionRepository,
    @Inject(forwardRef(() => IntegrationService))
    private readonly _integrationService: IntegrationService,
    @Inject(forwardRef(() => OrganizationService))
    private readonly _organizationService: OrganizationService
  ) {}

  getSubscriptionByOrganizationId(organizationId: string) {
    return this._subscriptionRepository.getSubscriptionByOrganizationId(
      organizationId
    );
  }

  async getOrganizationCreatedAt(organizationId: string) {
    return (await this._organizationService.getOrgById(organizationId))?.createdAt;
  }

  getCreditsFrom(organizationId: string, from: dayjs.Dayjs, type: string) {
    return this._subscriptionRepository.getCreditsFrom(organizationId, from, type);
  }

  useCredit<T>(
    organization: Organization,
    type = 'video_export',
    func: () => Promise<T>
  ): Promise<T> {
    return this._subscriptionRepository.useCredit(organization, type, func);
  }

  // Record one credit for an already-completed operation (plain insert, no transaction).
  // Pass `jobId` for job-scoped metering so the repository's unique key makes retries
  // and reconciliation idempotent.
  recordCredit(
    organization: Organization | string,
    type = 'video_export',
    jobId?: string
  ) {
    const organizationId =
      typeof organization === 'string' ? organization : organization.id;
    return this._subscriptionRepository.recordCredit(organizationId, type, jobId);
  }

  getCode(code: string) {
    return this._subscriptionRepository.getCode(code);
  }

  async deleteSubscription(customerId: string, provider?: string) {
    await this.modifySubscription(
      customerId,
      pricing.STARTER.channel || 0,
      'STARTER',
      provider,
      false,
      undefined,
      true
    );
    return this._subscriptionRepository.deleteSubscriptionByCustomerId(
      customerId,
      provider
    );
  }

  updateCustomerId(organizationId: string, customerId: string, provider: string) {
    return this._subscriptionRepository.updateCustomerId(
      organizationId,
      customerId,
      provider
    );
  }

  async checkSubscription(organizationId: string, subscriptionId: string) {
    return await this._subscriptionRepository.checkSubscription(
      organizationId,
      subscriptionId
    );
  }

  private async _pruneToPlanLimits(
    organizationId: string,
    totalChannels: number,
    billing: BillingTier,
    preserveEffectiveLimits = true,
    loadedSubscription?: Subscription | null
  ) {
    // Ordinary downgrades preserve resources covered by surviving add-ons and
    // overrides. Terminal deletion ignores them because their row is removed.
    const subscription = preserveEffectiveLimits
      ? loadedSubscription !== undefined
        ? loadedSubscription
        : await this._subscriptionRepository.getSubscription(organizationId)
      : null;
    const effective = mergeEffectiveLimits(pricing[billing], {
      extraStorageGb: 0,
      extraVideoExports: 0,
      extraChannels: 0,
      extraTeamMembers: 0,
      extraPosts: 0,
      extraBrandKits: 0,
      extraWebhooks: 0,
      extraCompetitors: 0,
      ...(subscription || {}),
      totalChannels,
    });

    const currentTotalChannels = (
      await this._integrationService.getIntegrationsList(organizationId)
    ).filter((f) => !f.disabled);

    if (currentTotalChannels.length > effective.channel) {
      await this._integrationService.disableIntegrations(
        organizationId,
        currentTotalChannels.length - effective.channel
      );
    }

    await this._organizationService.disableExcessNonOwnerUsers(
      organizationId,
      effective.team_members
    );
    // A later upgrade raises the seat cap: restore members disabled by an
    // earlier prune (oldest first) rather than leaving them locked out.
    await this._organizationService.reEnableNonOwnerUsers(
      organizationId,
      effective.team_members
    );
  }

  /**
   * Prune channels and members down to the org's current effective limits
   * (live tier + surviving add-on packs + overrides) without changing the tier.
   * Add-on reductions call this after rewriting the extra* columns so excess
   * capacity is removed immediately instead of waiting for a base-plan event.
   */
  async pruneToPlanLimits(organizationId: string) {
    const subscription = await this._subscriptionRepository.getSubscription(
      organizationId
    );
    if (!subscription) {
      return false;
    }
    // A lapsed row (expired dunning grace, cancelAt past its slack, or
    // soft-deleted) entitles the org only to STARTER with no add-ons or
    // overrides — the same rule every entitlement gate applies via
    // isSubscriptionLive.
    const live = isSubscriptionLive(subscription) ? subscription : null;
    const billing = (live?.subscriptionTier || 'STARTER') as BillingTier;
    await this._pruneToPlanLimits(
      organizationId,
      live ? live.totalChannels : pricing.STARTER.channel,
      billing,
      true,
      live
    );
    return true;
  }

  async modifySubscriptionByOrg(
    organizationId: string,
    totalChannels: number,
    billing: BillingTier,
    period?: BillingPeriod
  ) {
    if (!organizationId) {
      return false;
    }

    await this._pruneToPlanLimits(organizationId, totalChannels, billing);
    // Persist the applied tier + channel cap (and period for an approved revision
    // that changed the billing cycle). _pruneToPlanLimits only disables excess
    // resources; without this the Subscription row keeps its old subscriptionTier and every
    // tier-keyed gate (campaigns/api/mcp/brand_kits/analytics/storage) would still grant the
    // pre-change tier — e.g. a scheduled downgrade would never actually take effect.
    if (period) {
      await this._subscriptionRepository.applyTier(organizationId, billing, totalChannels, period);
    } else {
      await this._subscriptionRepository.applyTier(organizationId, billing, totalChannels);
    }
    return true;
  }

  /**
   * Parse a provisioning-JWT-signed `params` payload from the public
   * `/modify-subscription` webhook and apply the requested billing tier.
   *
   * This route mutates billing for an arbitrary organization, so it must never
   * accept the app-wide `JWT_SECRET`: any other signing site that signs
   * caller-controlled JSON with that secret would otherwise become a free
   * tier-upgrade primitive. It uses the dedicated enterprise provisioning
   * credential instead (same rules as `POST /enterprise/create-user`): separate
   * `ENTERPRISE_PROVISIONING_SECRET`, `purpose: 'enterprise-provision'`,
   * `iat`/`exp`, and a lifetime of at most five minutes. Non-fatal: returns
   * { success: false } on any validation or processing error.
   */
  async modifyFromJwtToken(params: string): Promise<{ success: boolean }> {
    try {
      const load = AuthService.verifyEnterpriseProvisioningJWT(params) as {
        orgId?: unknown;
        billing?: unknown;
      };

      const orgId = load.orgId;
      const billing = load.billing;
      if (
        typeof orgId !== 'string' ||
        !orgId ||
        typeof billing !== 'string' ||
        !Object.prototype.hasOwnProperty.call(pricing, billing)
      ) {
        return { success: false };
      }

      const plan = pricing[billing as BillingTier];

      await this.modifySubscriptionByOrg(orgId, plan.channel, billing as BillingTier);

      return { success: true };
    } catch {
      return { success: false };
    }
  }

  async modifySubscription(
    customerId: string,
    totalChannels: number,
    billing: BillingTier,
    provider?: string,
    preserveEffectiveLimits = true,
    organizationId?: string,
    requireProviderMatch = false
  ) {
    if (!customerId && !organizationId) {
      return false;
    }

    // When the caller already knows the org (manual grants, webhook events),
    // resolve by id. A customer ref is not unique in the manual namespace: the
    // same operator can grant several orgs, and older grants stored the user id
    // in Organization.paymentId.
    const getOrgByCustomerId = organizationId
      ? { id: organizationId }
      : await this._subscriptionRepository.getOrganizationByCustomerId(
          customerId,
          provider
        );

    const getCurrentSubscription = organizationId
      ? await this._subscriptionRepository.getSubscription(organizationId)
      : (await this._subscriptionRepository.getSubscriptionByCustomerId(
          customerId,
          provider
        ))!;

    if (
      !getOrgByCustomerId ||
      (getCurrentSubscription && getCurrentSubscription?.isLifetime)
    ) {
      return false;
    }

    // A vendor teardown may only prune an entitlement its own provider bills.
    // An org rebound to a manual plan can still carry a vendor customer ref
    // from a checkout; that vendor must not downgrade the manual plan's
    // limits. Plan replacements (checkout activations and manual grants) still
    // prune to the incoming plan because they rewrite the row's provider.
    const providerOwnsRow =
      !requireProviderMatch ||
      !provider ||
      !getCurrentSubscription ||
      getCurrentSubscription.provider === provider;
    if (providerOwnsRow) {
      await this._pruneToPlanLimits(
        getOrgByCustomerId.id,
        totalChannels,
        billing,
        preserveEffectiveLimits
      );
    }

    return true;
  }

  async createOrUpdateSubscription(
    isTrailing: boolean,
    identifier: string,
    customerId: string,
    totalChannels: number,
    billing: BillingTier,
    period: 'MONTHLY' | 'YEARLY',
    cancelAt: number | null,
    code?: string,
    org?: string,
    provider = 'stripe',
    schedule?: {
      trialEndsAt: Date | null;
      currentPeriodEnd: Date | null;
      providerSubscriptionRef?: string | null;
    },
  ) {
    if (!code) {
      // Prune to the new plan BEFORE the upsert, and let every failure escape.
      // The webhook pipeline claims its idempotency ledger before applying and
      // releases the claim on failure, so swallowing a transient lookup/pruning
      // error here would ack the vendor and permanently discard a paid activation. A
      // `false` result is the deliberate no-op (unknown customer ref or a
      // lifetime row) and is safe to acknowledge.
      const modified = await this.modifySubscription(
        customerId,
        totalChannels,
        billing,
        provider,
        true,
        org
      );
      if (!modified) {
        return {};
      }
    }
    const args = [
      isTrailing,
      identifier,
      customerId,
      totalChannels,
      billing,
      period,
      cancelAt,
      code,
      org ? { id: org } : undefined,
      provider,
    ] as const;
    return schedule
      ? this._subscriptionRepository.createOrUpdateSubscription(...args, schedule)
      : this._subscriptionRepository.createOrUpdateSubscription(...args);
  }

  getSubscriptionByIdentifier(identifier: string) {
    return this._subscriptionRepository.getSubscriptionByIdentifier(identifier);
  }

  async getSubscription(organizationId: string) {
    return this._subscriptionRepository.getSubscription(organizationId);
  }

  async addSubscription(orgId: string, userId: string, subscription: BillingTier) {
    // Manual customer refs must identify one org. Using the granting user's id
    // made every org that operator granted share a paymentId, so a later lookup
    // by that ref could resolve (and prune) the wrong organization.
    // The org binding is written inside the subscription transaction (see
    // SubscriptionRepository.createOrUpdateSubscription), so a failed upsert
    // leaves the previous vendor binding and local row intact.
    const customerId = `manual:${orgId}`;
    return this.createOrUpdateSubscription(
      false,
      makeId(5),
      customerId,
      pricing[subscription].channel,
      subscription,
      'MONTHLY',
      null,
      undefined,
      orgId,
      'manual'
    );
  }

  async setPendingTier(
    organizationId: string,
    tier: BillingTier | null,
    period: BillingPeriod | null = null
  ) {
    return period === null
      ? this._subscriptionRepository.setPendingTier(organizationId, tier)
      : this._subscriptionRepository.setPendingTier(organizationId, tier, period);
  }

  async clearPendingTier(organizationId: string) {
    return this._subscriptionRepository.clearPendingTier(organizationId);
  }

  async setPendingApproval(
    organizationId: string,
    tier: BillingTier,
    period: BillingPeriod
  ) {
    return this._subscriptionRepository.setPendingApproval(organizationId, tier, period);
  }

  async clearPendingApproval(organizationId: string) {
    return this._subscriptionRepository.clearPendingApproval(organizationId);
  }

  setCancelAt(organizationId: string, cancelAt: Date | null) {
    return this._subscriptionRepository.setCancelAt(organizationId, cancelAt);
  }

  findReminderCandidates(
    now: Date,
    trialBefore: Date,
    renewalBefore: Date,
    limit?: number,
    afterId?: string
  ) {
    return this._subscriptionRepository.findReminderCandidates(
      now,
      trialBefore,
      renewalBefore,
      limit,
      afterId
    );
  }

  findSubscriptionsMissingSchedule(now: Date, limit?: number) {
    return this._subscriptionRepository.findSubscriptionsMissingSchedule(now, limit);
  }

  updateSchedule(
    organizationId: string,
    schedule: { trialEndsAt: Date | null; currentPeriodEnd: Date | null },
  ) {
    return this._subscriptionRepository.updateSchedule(organizationId, schedule);
  }

  markScheduleChecked(organizationId: string, checkedAt: Date) {
    return this._subscriptionRepository.markScheduleChecked(organizationId, checkedAt);
  }

  /**
   * Clear the organization's trial marker. A trial that could not charge ends
   * in dunning, not in a still-running trial: `GET /billing/is-trial-finished`
   * must report finished for the whole grace window, while the subscription's
   * `gracePeriodEnd` (written separately) carries the dunning state.
   */
  endTrial(organizationId: string) {
    return this._subscriptionRepository.clearTrial(organizationId);
  }

  findExpiredCancellations(before: Date, limit?: number) {
    return this._subscriptionRepository.findExpiredCancellations(before, limit);
  }

  markExpiryChecked(organizationId: string, checkedAt: Date) {
    return this._subscriptionRepository.markExpiryChecked(organizationId, checkedAt);
  }

  findStaleStripeCancellations(before: Date, sampleLimit?: number) {
    return this._subscriptionRepository.findStaleStripeCancellations(before, sampleLimit);
  }

  markStaleStripeChecked(organizationId: string, checkedAt: Date) {
    return this._subscriptionRepository.markStaleStripeChecked(organizationId, checkedAt);
  }

  async updateAddonQuantities(
    organizationId: string,
    quantities: Partial<Record<AddonExtraColumn, number>>
  ) {
    return this._subscriptionRepository.updateAddonQuantities(
      organizationId,
      quantities
    );
  }

  /**
   * Super-admin manual limit overrides: merge-patch the `limitOverrides` JSON.
   * A number sets the key, `null` deletes it, absent keys stay untouched.
   * Only OVERRIDABLE_LIMIT_KEYS are accepted.
   */
  async setLimitOverrides(
    orgId: string,
    patch: Record<string, number | null>
  ) {
    const unknown = Object.keys(patch).filter(
      (key) => !(OVERRIDABLE_LIMIT_KEYS as readonly string[]).includes(key)
    );
    if (unknown.length) {
      throw new BadRequestException(
        `Unknown limit override keys: ${unknown.join(', ')}`
      );
    }

    const subscription =
      await this._subscriptionRepository.getSubscription(orgId);
    if (!subscription) {
      // updateMany would silently match 0 rows — tell the admin app the org
      // has no subscription to override instead of returning success.
      throw new NotFoundException(
        `Organization ${orgId} has no subscription to override`
      );
    }
    const current = subscription.limitOverrides;
    const merged: Record<string, number> = {
      ...(current && typeof current === 'object' && !Array.isArray(current)
        ? (current as Record<string, number>)
        : {}),
    };
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) {
        delete merged[key];
      } else {
        merged[key] = value;
      }
    }

    return this._subscriptionRepository.setLimitOverrides(orgId, merged);
  }
}
