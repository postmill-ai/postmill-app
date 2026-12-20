import { Prisma } from '@prisma/client';
import {
  isSubscriptionLive,
  type SubscriptionLivenessColumns,
} from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/subscription.liveness';

/**
 * How long a durable organization deletion claim stays authoritative before it
 * is considered abandoned. A pending/cancelling claim is written under the
 * membership lock before any payment-vendor call; if the process crashes before
 * recording a cancellation, the row must not block membership forever. A
 * confirmed cancellation (`vendorCanceledAt` set) stays authoritative until the
 * erasure finishes or the organization has a live subscription again.
 */
export const ORGANIZATION_DELETION_CLAIM_TTL_MS = 15 * 60_000;

export type OrganizationDeletionClaimRow = {
  vendorCanceledAt: Date | null;
  updatedAt: Date;
};

export function isOrganizationDeletionClaimActive(
  claim: OrganizationDeletionClaimRow | null | undefined,
  now: Date = new Date(),
  subscription?: SubscriptionLivenessColumns | null
): boolean {
  if (!claim) {
    return false;
  }
  if (claim.vendorCanceledAt) {
    // A vendor-cancelled claim blocks membership until the erasure retries. If
    // the organization has a live subscription again (resubscribed or granted a
    // new plan after the failed erasure), the claim is obsolete and must not
    // block invites or member adds forever.
    return !isSubscriptionLive(subscription, now);
  }
  // Tests construct minimal claim rows without a timestamp; treat them as live.
  if (!claim.updatedAt) {
    return true;
  }
  return now.getTime() - claim.updatedAt.getTime() < ORGANIZATION_DELETION_CLAIM_TTL_MS;
}

export function organizationDeletionClaimCutoff(now: Date = new Date()): Date {
  return new Date(now.getTime() - ORGANIZATION_DELETION_CLAIM_TTL_MS);
}

/**
 * Check for an active deletion claim on an organization inside the caller's
 * membership-lock transaction. A stale unconfirmed claim is removed so a crash
 * between claiming and cancelling cannot block membership admission forever.
 */
export async function hasActiveOrganizationDeletionClaim(
  tx: Pick<Prisma.TransactionClient, 'organizationDeletionIntent'>,
  organizationId: string
): Promise<boolean> {
  const claim = await tx.organizationDeletionIntent.findUnique({
    where: { organizationId },
    select: {
      id: true,
      vendorCanceledAt: true,
      updatedAt: true,
      organization: {
        select: {
          subscription: {
            select: { deletedAt: true, gracePeriodEnd: true, cancelAt: true },
          },
        },
      },
    },
  });
  if (!claim) {
    return false;
  }
  if (
    isOrganizationDeletionClaimActive(
      claim,
      new Date(),
      claim.organization?.subscription
    )
  ) {
    return true;
  }
  if (claim.vendorCanceledAt) {
    // Release the vendor-cancelled claim because the organization has a live
    // subscription again.
    await tx.organizationDeletionIntent.deleteMany({
      where: { organizationId, vendorCanceledAt: { not: null } },
    });
    return false;
  }
  await tx.organizationDeletionIntent.deleteMany({
    where: {
      organizationId,
      vendorCanceledAt: null,
      updatedAt: { lte: organizationDeletionClaimCutoff() },
    },
  });
  return false;
}
