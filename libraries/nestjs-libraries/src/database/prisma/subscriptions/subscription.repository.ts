import { Injectable } from '@nestjs/common';
import {
  PrismaRepository,
  PrismaTransaction,
  PrismaService,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { AddonExtraColumn } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/pricing';
import dayjs from 'dayjs';
import { Organization } from '@prisma/client';

// How long a swept-but-un-syncable subscription row is skipped before the
// daily backfill retries it (see findSubscriptionsMissingSchedule).
const SCHEDULE_RECHECK_AFTER_MS = 24 * 60 * 60 * 1000;

/** True for a Prisma unique violation on a redeemed code (not row `id`). */
function isUsedCodeViolation(err: unknown): boolean {
  const error = err as { code?: string; meta?: { target?: unknown } };
  if (error?.code !== 'P2002') {
    return false;
  }
  const target = error.meta?.target;
  return Array.isArray(target)
    ? target.includes('code')
    : target === 'code';
}

// `Subscription.provider` for operator/lifetime grants (same value as
// MANUAL_PROVIDER in payments.service.ts; imported from there it would create a
// payments.service → subscription.service → repository import cycle).
const MANUAL_PROVIDER_ID = 'manual';

@Injectable()
export class SubscriptionRepository {
  constructor(
    private readonly _subscription: PrismaRepository<'subscription'>,
    private readonly _organization: PrismaRepository<'organization'>,
    private readonly _user: PrismaRepository<'user'>,
    private readonly _credits: PrismaRepository<'credits'>,
    private _usedCodes: PrismaRepository<'usedCodes'>,
    private _prisma: PrismaService,
  ) {}

  async getCode(code: string) {
    return (
      (await this._usedCodes.model.usedCodes.findFirst({
        where: {
          code,
        },
      })) ??
      (await this._prisma.redeemedLifetimeCode.findUnique({
        where: {
          code,
        },
      }))
    );
  }

  getSubscriptionByOrganizationId(organizationId: string) {
    return this._subscription.model.subscription.findFirst({
      where: {
        organizationId,
        deletedAt: null,
      },
    });
  }

  getCustomerIdByOrgId(organizationId: string) {
    return this._organization.model.organization.findFirst({
      where: {
        id: organizationId,
      },
      select: {
        paymentId: true,
      },
    });
  }

  checkSubscription(organizationId: string, subscriptionId: string) {
    return this._subscription.model.subscription.findFirst({
      where: {
        organizationId,
        identifier: subscriptionId,
        deletedAt: null,
      },
    });
  }

  // `provider` scopes every customer-ref lookup: paymentId is a cross-provider
  // namespace, so a ref string alone could match another provider's org.
  private _customerWhere(customerId: string, provider?: string) {
    return { paymentId: customerId, ...(provider ? { paymentProvider: provider } : {}) };
  }

  deleteSubscriptionByCustomerId(customerId: string, provider?: string) {
    return this._subscription.model.subscription.deleteMany({
      where: {
        organization: this._customerWhere(customerId, provider),
        // A vendor cancellation only owns rows billed by that vendor: an org
        // rebound to a manual plan keeps its row even if a checkout bound a
        // vendor customer ref to it.
        ...(provider ? { provider } : {}),
        // A lifetime entitlement has no vendor subscription, so a vendor
        // cancellation must never tombstone it.
        isLifetime: false,
      },
    });
  }

  updateCustomerId(organizationId: string, customerId: string, provider: string) {
    return this._organization.model.organization.update({
      where: {
        id: organizationId,
      },
      data: {
        paymentId: customerId,
        paymentProvider: provider,
      },
    });
  }

  async getSubscriptionByOrgId(orgId: string) {
    return this._subscription.model.subscription.findFirst({
      where: {
        organizationId: orgId,
      },
    });
  }

  async getSubscriptionByCustomerId(customerId: string, provider?: string) {
    return this._subscription.model.subscription.findFirst({
      where: {
        organization: this._customerWhere(customerId, provider),
      },
    });
  }

  async getOrganizationByCustomerId(customerId: string, provider?: string) {
    return this._organization.model.organization.findFirst({
      where: this._customerWhere(customerId, provider),
    });
  }

  async createOrUpdateSubscription(
    isTrailing: boolean,
    identifier: string,
    customerId: string,
    totalChannels: number,
    billing: 'STARTER' | 'PRO' | 'TEAM' | 'AGENCY',
    period: 'MONTHLY' | 'YEARLY',
    cancelAt: number | null,
    code?: string,
    org?: { id: string },
    provider = 'stripe',
    schedule?: {
      trialEndsAt: Date | null;
      currentPeriodEnd: Date | null;
      providerSubscriptionRef?: string | null;
    },
  ) {
    const findOrg =
      org || (await this.getOrganizationByCustomerId(customerId, provider))!;

    if (!findOrg) {
      return;
    }

    // An operator manual grant owns the org binding atomically with the
    // subscription write. It must not be committed separately: if the upsert
    // fails after the vendor subscription was cancelled, the org would point
    // at `manual` with its old tier/provider row still in place.
    const bindManualGrant = !code && provider === MANUAL_PROVIDER_ID && !!org;

    try {
      // One transaction so a losing concurrent redemption leaves no partial
      // grant behind: either the code is reserved and the subscription is
      // written, or neither happens.
      return await this._prisma.$transaction(async (tx) => {
        if (code) {
          // Record the permanent tombstone before granting anything. It has no
          // organization link, so it outlives the redeeming org. Both tables
          // key on `code`, so two simultaneous redemptions serialize here; the
          // second insert blocks until the first commits, then fails P2002.
          await tx.redeemedLifetimeCode.create({
            data: {
              code,
            },
          });
          await tx.usedCodes.create({
            data: {
              code,
              orgId: findOrg.id,
            },
          });
        }

        await tx.subscription.upsert({
          where: {
            organizationId: findOrg.id,
            ...(!code && !bindManualGrant
              ? {
                  organization: this._customerWhere(customerId, provider),
                }
              : {}),
          },
          update: {
            subscriptionTier: billing,
            totalChannels,
            period,
            identifier,
            isLifetime: !!code,
            cancelAt: cancelAt ? new Date(cancelAt * 1000) : null,
            deletedAt: null,
            provider,
            // Manual grants clear stale dunning and deferred-downgrade markers;
            // vendor events retain their own handling in PaymentsService.applyEvent.
            ...(provider === MANUAL_PROVIDER_ID
              ? {
                  gracePeriodEnd: null,
                  pendingTier: null,
                  pendingPeriod: null,
                  pendingApprovalTier: null,
                  pendingApprovalPeriod: null,
                }
              : {}),
            ...(schedule?.providerSubscriptionRef
              ? { providerSubscriptionRef: schedule.providerSubscriptionRef }
              : {}),
            ...(schedule
              ? {
                  trialEndsAt: schedule.trialEndsAt,
                  currentPeriodEnd: schedule.currentPeriodEnd,
                }
              : {}),
          },
          create: {
            organizationId: findOrg.id,
            subscriptionTier: billing,
            isLifetime: !!code,
            totalChannels,
            period,
            cancelAt: cancelAt ? new Date(cancelAt * 1000) : null,
            identifier,
            deletedAt: null,
            provider,
            ...(schedule?.providerSubscriptionRef
              ? { providerSubscriptionRef: schedule.providerSubscriptionRef }
              : {}),
            ...(schedule
              ? {
                  trialEndsAt: schedule.trialEndsAt,
                  currentPeriodEnd: schedule.currentPeriodEnd,
                }
              : {}),
          },
        });

        await tx.organization.update({
          where: {
            id: findOrg.id,
          },
          data: {
            isTrailing,
            allowTrial: false,
            ...(bindManualGrant
              ? {
                  paymentId: customerId,
                  paymentProvider: provider,
                }
              : {}),
          },
        });
      });
    } catch (err) {
      // A P2002 on `code` means another request redeemed this lifetime code
      // first. The transaction rolled back, so report "already used" instead of
      // letting the caller treat it as a server error.
      if (isUsedCodeViolation(err)) {
        return false;
      }
      throw err;
    }
  }

  getSubscriptionByIdentifier(identifier: string) {
    return this._subscription.model.subscription.findFirst({
      where: {
        identifier,
        deletedAt: null,
      },
      include: {
        organization: true,
      },
    });
  }

  getSubscription(organizationId: string) {
    return this._subscription.model.subscription.findFirst({
      where: {
        organizationId,
        deletedAt: null,
      },
    });
  }

  async getCreditsFrom(
    organizationId: string,
    from: dayjs.Dayjs,
    type = 'video_export'
  ) {
    const load = await this._credits.model.credits.groupBy({
      by: ['organizationId'],
      where: {
        organizationId,
        type,
        createdAt: {
          gte: from.toDate(),
        },
      },
      _sum: {
        credits: true,
      },
    });

    return load?.[0]?._sum?.credits || 0;
  }

  async useCredit<T>(
    org: Organization,
    type = 'video_export',
    func: () => Promise<T>
  ) {
    return this._prisma.$transaction(async (tx: any) => {
      const data = await tx.credits.create({
        data: {
          organizationId: org.id,
          credits: 1,
          type,
        },
      });

      try {
        return await func();
      } catch (err) {
        await tx.credits.delete({
          where: {
            id: data.id,
          },
        });
        throw err;
      }
    });
  }

  setCustomerId(orgId: string, customerId: string, provider: string) {
    return this._organization.model.organization.update({
      where: {
        id: orgId,
      },
      data: {
        paymentId: customerId,
        paymentProvider: provider,
      },
    });
  }

  setPendingTier(
    organizationId: string,
    tier: 'STARTER' | 'PRO' | 'TEAM' | 'AGENCY' | null,
    period: string | null = null
  ) {
    return this._subscription.model.subscription.updateMany({
      where: { organizationId, deletedAt: null },
      data: { pendingTier: tier, pendingPeriod: period },
    });
  }

  clearPendingTier(organizationId: string) {
    return this._subscription.model.subscription.updateMany({
      where: { organizationId, deletedAt: null },
      data: { pendingTier: null, pendingPeriod: null },
    });
  }

  setPendingApproval(
    organizationId: string,
    tier: 'STARTER' | 'PRO' | 'TEAM' | 'AGENCY',
    period: string
  ) {
    return this._subscription.model.subscription.updateMany({
      where: { organizationId, deletedAt: null },
      data: { pendingApprovalTier: tier, pendingApprovalPeriod: period },
    });
  }

  clearPendingApproval(organizationId: string) {
    return this._subscription.model.subscription.updateMany({
      where: { organizationId, deletedAt: null },
      data: { pendingApprovalTier: null, pendingApprovalPeriod: null },
    });
  }

  setCancelAt(organizationId: string, cancelAt: Date | null) {
    return this._subscription.model.subscription.updateMany({
      where: { organizationId, deletedAt: null },
      data: { cancelAt },
    });
  }

  // `Organization.isTrailing` is the historical trial marker; the dunning state
  // lives on the row's `gracePeriodEnd`. Only the trial marker is cleared here.
  clearTrial(organizationId: string) {
    return this._organization.model.organization.updateMany({
      where: { id: organizationId, isTrailing: true },
      data: { isTrailing: false },
    });
  }

  // Stripe rows whose scheduled end passed without the `customer.subscription.deleted`
  // webhook that is supposed to tear them down. This query never mutates: the caller
  // stamps the sampled rows. The capped sample orders never-checked rows first, then
  // oldest-checked, so a block of persistently stale Stripe rows cannot starve newer
  // ones from the log.
  async findStaleStripeCancellations(before: Date, sampleLimit = 10) {
    const where = { provider: 'stripe', cancelAt: { lt: before }, deletedAt: null as null, isLifetime: false };
    const [count, sample] = await Promise.all([
      this._subscription.model.subscription.count({ where }),
      this._subscription.model.subscription.findMany({
        where,
        select: { id: true, organizationId: true, cancelAt: true },
        orderBy: [{ staleStripeCheckedAt: { sort: 'asc', nulls: 'first' } }, { cancelAt: 'asc' }],
        take: sampleLimit,
      }),
    ]);
    return { count, sample };
  }

  findReminderCandidates(
    now: Date,
    trialBefore: Date,
    renewalBefore: Date,
    limit = 200,
    afterId?: string
  ) {
    return this._subscription.model.subscription.findMany({
      where: {
        id: afterId ? { gt: afterId } : undefined,
        deletedAt: null,
        cancelAt: null,
        isLifetime: false,
        provider: { notIn: ['manual', 'stripe'] },
        OR: [
          { trialEndsAt: { gte: now, lte: trialBefore } },
          {
            period: 'YEARLY',
            currentPeriodEnd: { gte: now, lte: renewalBefore },
          },
        ],
      },
      include: {
        organization: {
          select: { id: true, paymentId: true, paymentProvider: true, isTrailing: true },
        },
      },
      orderBy: { id: 'asc' },
      take: limit,
    });
  }

  // Rows that can never sync (no paymentId, a provider without state, a fetch
  // that throws) would otherwise stay in this set forever: with the oldest-200
  // cap ordered by insertion, 200 stuck rows re-fetch every day and newer rows
  // starve. So each swept row stamps `scheduleCheckedAt`, and the query skips
  // anything checked within the last day — a failed row is retried after the
  // cooldown while the cap rotates through the backlog. Never-checked rows
  // sweep first, then the oldest retry batch.
  findSubscriptionsMissingSchedule(now: Date, limit = 200) {
    const recheckBefore = new Date(now.getTime() - SCHEDULE_RECHECK_AFTER_MS);
    return this._subscription.model.subscription.findMany({
      where: {
        deletedAt: null,
        cancelAt: null,
        isLifetime: false,
        provider: { notIn: ['manual', 'stripe'] },
        OR: [
          { currentPeriodEnd: null },
          { currentPeriodEnd: { lt: now } },
          { trialEndsAt: null, organization: { isTrailing: true } },
        ],
        AND: [
          { OR: [{ scheduleCheckedAt: null }, { scheduleCheckedAt: { lt: recheckBefore } }] },
        ],
      },
      include: {
        organization: {
          select: { id: true, paymentId: true, paymentProvider: true, isTrailing: true },
        },
      },
      orderBy: [
        { scheduleCheckedAt: { sort: 'asc', nulls: 'first' } },
        { createdAt: 'asc' },
      ],
      take: limit,
    });
  }

  markScheduleChecked(organizationId: string, checkedAt: Date) {
    return this._subscription.model.subscription.updateMany({
      where: { organizationId, deletedAt: null },
      data: { scheduleCheckedAt: checkedAt },
    });
  }

  updateSchedule(
    organizationId: string,
    schedule: { trialEndsAt: Date | null; currentPeriodEnd: Date | null },
  ) {
    return this._subscription.model.subscription.updateMany({
      where: { organizationId, deletedAt: null },
      data: schedule,
    });
  }

  markStaleStripeChecked(organizationId: string, checkedAt: Date) {
    return this._subscription.model.subscription.updateMany({
      where: { organizationId, deletedAt: null },
      data: { staleStripeCheckedAt: checkedAt },
    });
  }

  // Rows whose scheduled end has passed — the expiry cron tears these down for
  // providers that cannot keep a cancelled subscription alive until period end.
  // Only providers without period-end cancel keep a row past `cancelAt`; Stripe
  // (its own teardown webhook) and manual grants are excluded so they can never
  // crowd out rows that genuinely need the cron.
  // Rows that can never be torn down (org with no paymentId, a provider whose
  // keys were removed, a vendor outage) would otherwise stay in this set
  // forever: with the oldest-200 cap ordered by cancelAt, 200 stuck rows
  // re-fetch every day and newer expired rows are never processed. So each
  // swept row stamps `expiryCheckedAt`. The cap rotates through the backlog:
  // never-checked rows sweep first, then the oldest previously-checked rows,
  // so a failed row eventually comes back around without starving newer rows.
  findExpiredCancellations(before: Date, limit = 200) {
    return this._subscription.model.subscription.findMany({
      where: {
        cancelAt: { lt: before },
        deletedAt: null,
        isLifetime: false,
        provider: { notIn: ['stripe', 'manual'] },
      },
      include: { organization: { select: { id: true, paymentId: true, paymentProvider: true } } },
      orderBy: [{ expiryCheckedAt: { sort: 'asc', nulls: 'first' } }, { cancelAt: 'asc' }],
      take: limit,
    });
  }

  markExpiryChecked(organizationId: string, checkedAt: Date) {
    return this._subscription.model.subscription.updateMany({
      where: { organizationId, deletedAt: null },
      data: { expiryCheckedAt: checkedAt },
    });
  }

  applyTier(
    organizationId: string,
    tier: 'STARTER' | 'PRO' | 'TEAM' | 'AGENCY',
    totalChannels: number,
    period?: string
  ) {
    return this._subscription.model.subscription.updateMany({
      where: { organizationId, deletedAt: null },
      data: {
        subscriptionTier: tier,
        totalChannels,
        ...(period ? { period } : {}),
      },
    });
  }

  // Plain single-credit insert (no $transaction) — for metering an operation that has
  // ALREADY succeeded, where wrapping the work in an interactive transaction would risk a
  // timeout rollback. When `jobId` is supplied, the `(jobId, type)` unique index makes
  // the insert idempotent: a retry that races or follows a committed insert resolves to
  // the existing row instead of charging twice.
  async recordCredit(organizationId: string, type: string, jobId?: string) {
    try {
      return await this._credits.model.credits.create({
        data: { organizationId, credits: 1, type, ...(jobId ? { jobId } : {}) },
      });
    } catch (err) {
      if (jobId && (err as { code?: string })?.code === 'P2002') {
        const existing = await this._credits.model.credits.findFirst({
          where: { jobId, type },
        });
        if (existing) return existing;
      }
      throw err;
    }
  }

  updateAddonQuantities(
    organizationId: string,
    quantities: Partial<Record<AddonExtraColumn, number>>
  ) {
    return this._subscription.model.subscription.updateMany({
      where: { organizationId, deletedAt: null },
      data: { ...quantities },
    });
  }

  setLimitOverrides(
    organizationId: string,
    overrides: Record<string, number>
  ) {
    return this._subscription.model.subscription.updateMany({
      where: { organizationId, deletedAt: null },
      data: { limitOverrides: overrides },
    });
  }
}
