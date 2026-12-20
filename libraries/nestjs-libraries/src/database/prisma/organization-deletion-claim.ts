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
 * erasure finishes or the organization has a genuinely new live subscription
 * binding again.
 */
export const ORGANIZATION_DELETION_CLAIM_TTL_MS = 15 * 60_000;

export type OrganizationDeletionClaimRow = {
  vendorCanceledAt: Date | null;
  updatedAt?: Date;
  canceledSubscriptionId?: string | null;
  canceledSubscriptionProvider?: string | null;
  canceledSubscriptionRef?: string | null;
  canceledSubscriptionIdentifier?: string | null;
};

type SubscriptionBindingColumns = SubscriptionLivenessColumns & {
  id?: string | null;
  provider?: string | null;
  providerSubscriptionRef?: string | null;
  identifier?: string | null;
};

function hasCanceledSubscriptionSnapshot(
  claim: OrganizationDeletionClaimRow
): boolean {
  return (
    claim.canceledSubscriptionId != null ||
    claim.canceledSubscriptionProvider != null ||
    claim.canceledSubscriptionRef != null ||
    claim.canceledSubscriptionIdentifier != null
  );
}

/**
 * True only when the live subscription row is a different binding than the one
 * recorded as cancelled at the vendor. The just-cancelled local row is left in
 * place for the teardown transaction, so liveness alone is not proof of
 * resubscription. Only recorded (non-null) snapshot fields can prove a
 * replacement: a legacy snapshot that did not know a field (for example a
 * providerSubscriptionRef backfilled later on the same row) must not treat
 * null-to-value as a new binding. Claims written before the snapshot existed
 * cannot prove a replacement and stay blocking until operator release or
 * erasure.
 */
export function isSubscriptionBindingReplaced(
  claim: OrganizationDeletionClaimRow,
  subscription: SubscriptionBindingColumns | null | undefined
): boolean {
  if (!subscription || !hasCanceledSubscriptionSnapshot(claim)) {
    return false;
  }
  if (
    claim.canceledSubscriptionId != null &&
    claim.canceledSubscriptionId !== (subscription.id ?? null)
  ) {
    return true;
  }
  if (
    claim.canceledSubscriptionProvider != null &&
    claim.canceledSubscriptionProvider !== (subscription.provider ?? null)
  ) {
    return true;
  }
  if (
    claim.canceledSubscriptionRef != null &&
    claim.canceledSubscriptionRef !==
      (subscription.providerSubscriptionRef ?? null)
  ) {
    return true;
  }
  if (
    claim.canceledSubscriptionIdentifier != null &&
    claim.canceledSubscriptionIdentifier !== (subscription.identifier ?? null)
  ) {
    return true;
  }
  return false;
}

export function isOrganizationDeletionClaimActive(
  claim: OrganizationDeletionClaimRow | null | undefined,
  now: Date = new Date(),
  subscription?: SubscriptionBindingColumns | null
): boolean {
  if (!claim) {
    return false;
  }
  if (claim.vendorCanceledAt) {
    // A vendor-cancelled claim blocks membership until the erasure retries. A
    // live subscription only releases it when it is a genuinely new binding
    // (resubscription or operator plan grant), not the subscription row that
    // was just cancelled at the vendor and is still present for teardown.
    if (!isSubscriptionLive(subscription, now)) {
      return true;
    }
    return !isSubscriptionBindingReplaced(claim, subscription);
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
      canceledSubscriptionId: true,
      canceledSubscriptionProvider: true,
      canceledSubscriptionRef: true,
      canceledSubscriptionIdentifier: true,
      organization: {
        select: {
          subscription: {
            select: {
              id: true,
              provider: true,
              providerSubscriptionRef: true,
              identifier: true,
              deletedAt: true,
              gracePeriodEnd: true,
              cancelAt: true,
            },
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
    // subscription binding that replaces the cancelled one.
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
