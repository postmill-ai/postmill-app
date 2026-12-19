import { HttpException, HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

export const LAST_OWNER_MESSAGE = 'Cannot remove the last owner';

/**
 * Serializes owner-destructive membership writes for one organization.
 *
 * The advisory lock is transaction-scoped: the next owner change for the same
 * organization waits until this transaction commits or rolls back, then reads
 * the committed owner count. Call it inside the same transaction as the
 * membership write so the check and the mutation cannot interleave.
 */
export async function lockOwnerMembershipChanges(
  tx: Prisma.TransactionClient,
  organizationId: string,
): Promise<void> {
  // `$executeRaw` is intentional: pg_advisory_xact_lock returns `void`, which
  // `$queryRaw` cannot deserialize. The lock itself is the observable effect.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${organizationId}, 0))`;
}

/** All system Owner role ids, resolved inside the caller's transaction. */
export async function getOwnerRoleIdsInTransaction(
  tx: Prisma.TransactionClient,
): Promise<string[]> {
  const roles = await tx.appRole.findMany({
    where: { organizationId: null, key: 'owner', isSystem: true },
    select: { id: true },
  });
  return roles.map((role) => role.id);
}

/**
 * Rejects the mutation when the organization would be left without an enabled
 * Owner. Must run after `lockOwnerMembershipChanges` in the same transaction.
 */
export async function assertAnotherEnabledOwnerRemains(
  tx: Prisma.TransactionClient,
  organizationId: string,
): Promise<void> {
  const owners = await tx.userOrganization.count({
    where: {
      organizationId,
      disabled: false,
      roleRef: { organizationId: null, key: 'owner', isSystem: true },
    },
  });
  if (owners <= 1) {
    throw new HttpException(LAST_OWNER_MESSAGE, HttpStatus.FORBIDDEN);
  }
}
