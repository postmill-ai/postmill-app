import type { Prisma } from '@prisma/client';

export type QuotaLockDimension = 'channels' | 'video_exports';

/**
 * Advisory-lock key for one org's quota dimension.
 *
 * Independent quotas add a suffix so they never block one another. Seat
 * admission has its own organization membership lock
 * (`lockOrganizationForMembership` in `organization-lock.ts`, KAN-1035).
 */
export function quotaLockKey(
  organizationId: string,
  dimension: QuotaLockDimension
): string {
  return `${organizationId}:${dimension}`;
}

/**
 * Take a transaction-scoped Postgres advisory lock for one org quota dimension.
 *
 * MUST be called inside the same transaction that re-reads usage and performs
 * the write: the lock is released on commit/rollback, so a check made after
 * acquiring it cannot race another admission for the last slot.
 */
export async function acquireQuotaLock(
  tx: Prisma.TransactionClient,
  organizationId: string,
  dimension: QuotaLockDimension
): Promise<void> {
  const key = quotaLockKey(organizationId, dimension);
  // `::text` keeps the void-returning lock call deserialisable by $queryRaw.
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))::text`;
}
