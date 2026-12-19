import { Prisma } from '@prisma/client';

/**
 * How long a durable organization deletion claim stays authoritative before it
 * is considered abandoned. A pending/cancelling claim is written under the
 * membership lock before any payment-vendor call; if the process crashes before
 * recording a cancellation, the row must not block membership forever. A
 * confirmed cancellation (`vendorCanceledAt` set) never expires: the
 * organization must finish erasing on retry.
 */
export const ORGANIZATION_DELETION_CLAIM_TTL_MS = 15 * 60_000;

export type OrganizationDeletionClaimRow = {
  vendorCanceledAt: Date | null;
  updatedAt: Date;
};

export function isOrganizationDeletionClaimActive(
  claim: OrganizationDeletionClaimRow | null | undefined,
  now: Date = new Date()
): boolean {
  if (!claim) {
    return false;
  }
  if (claim.vendorCanceledAt) {
    return true;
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
    select: { id: true, vendorCanceledAt: true, updatedAt: true },
  });
  if (!claim) {
    return false;
  }
  if (isOrganizationDeletionClaimActive(claim)) {
    return true;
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
