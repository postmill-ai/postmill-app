import { Prisma } from '@prisma/client';

/**
 * Serialize provider activation for one organization inside the caller's
 * transaction.
 *
 * Activation is a clear-then-set pair. Wrapping it in a transaction makes the
 * pair atomic, but under READ COMMITTED two concurrent transactions can still
 * each clear the row they saw and then commit different targets — leaving two
 * active rows. Locking the organization row first makes the second activation
 * wait, so by the time it clears it sees the first activation's committed row.
 * The lock is released automatically when the transaction ends.
 */
export async function lockProviderActivation(
  tx: Prisma.TransactionClient,
  organizationId: string,
): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "Organization" WHERE "id" = ${organizationId} FOR UPDATE`;
}
