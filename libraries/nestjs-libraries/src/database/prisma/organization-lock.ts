import { Prisma } from '@prisma/client';

/**
 * Serialises membership admission with organization erasure for one organization.
 *
 * Invite acceptance and account deletion both take this transaction-scoped
 * PostgreSQL advisory lock before deciding whether a membership may be created
 * or the organization may be destroyed. It is released on commit/rollback.
 *
 * `hashtext` returns a 32-bit key, so two organizations can hash to the same
 * lock. That only over-serialises unrelated work; it never weakens the
 * invariant. Keep this key derivation in sync with every path that admits a
 * member into an existing organization.
 */
export async function lockOrganizationForMembership(
  tx: Prisma.TransactionClient,
  organizationId: string
): Promise<void> {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${organizationId}))::text`;
}
