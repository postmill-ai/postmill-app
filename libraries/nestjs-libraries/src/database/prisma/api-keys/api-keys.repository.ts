import { Injectable } from '@nestjs/common';
import { PrismaService } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';

@Injectable()
export class ApiKeysRepository {
  constructor(private prisma: PrismaService) {}

  async create(data: { organizationId: string; userId: string; name: string; hashedKey: string; prefix: string; expiresAt?: Date | null }) {
    return this.prisma.apiKey.create({ data });
  }

  async listForUserOrg(userId: string, orgId: string) {
    return this.prisma.apiKey.findMany({
      where: { userId, organizationId: orgId },
      orderBy: { createdAt: 'desc' },
    });
  }

  async findActiveByHash(hash: string) {
    const apiKey = await this.prisma.apiKey.findFirst({
      where: {
        hashedKey: hash,
        revokedAt: null,
        user: { is: { activated: true } },
        AND: [
          { OR: [{ expiresAt: null }, { expiresAt: { gte: new Date() } }] },
        ],
      },
      include: {
        organization: {
          include: {
            subscription: {
              select: {
                subscriptionTier: true,
                totalChannels: true,
                isLifetime: true,
                // PublicAuthMiddleware's liveness gate needs the teardown
                // markers too; a narrow select would make a lapsed row look live.
                deletedAt: true,
                gracePeriodEnd: true,
                cancelAt: true,
              },
            },
          },
        },
        user: {
          include: {
            organizations: {
              include: {
                roleRef: true,
              },
            },
          },
        },
      },
    });

    // A removed membership is deleted and a seat-disabled one is flagged, but
    // neither touches the key row. Fail closed unless the granting user is
    // activated and still has an enabled membership in the key's OWN
    // organization; membership in another org must not keep this credential alive.
    if (
      !apiKey?.user.activated ||
      !apiKey.user.organizations.some(
        (membership) =>
          membership.organizationId === apiKey.organizationId &&
          !membership.disabled,
      )
    ) {
      return null;
    }

    return apiKey;
  }

  async revoke(id: string, userId: string, orgId: string) {
    return this.prisma.apiKey.updateMany({
      where: { id, userId, organizationId: orgId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  /**
   * Check whether a key exists within the caller's scope, regardless of its
   * revocation state. Revocation uses this after a conditional update matches
   * no active row: an owned but already-revoked key is an idempotent success,
   * while a missing or foreign key is a 404.
   */
  async findOwned(id: string, userId: string, orgId: string) {
    return this.prisma.apiKey.findFirst({
      where: { id, userId, organizationId: orgId },
      select: { id: true },
    });
  }

  /**
   * Read the expiry of an active key owned by the caller, scoped exactly like
   * {@link revoke}. Rotation uses it to preserve the boundary before any write.
   * A revoked key has no row here, so rotation of one cannot mint a replacement.
   */
  async findOwnedExpiry(id: string, userId: string, orgId: string) {
    return this.prisma.apiKey.findFirst({
      where: { id, userId, organizationId: orgId, revokedAt: null },
      select: { expiresAt: true },
    });
  }

  /**
   * Revoke the old key and persist its replacement in one transaction.
   *
   * A rotation must never leave the caller with a revoked old key and no new
   * key. Running both writes in a single transaction means a failed insert
   * rolls back the revocation, so the old key keeps its prior validity.
   *
   * The revoke is a conditional `updateMany` (`revokedAt: null`) rather than an
   * `update`: a key can be revoked once. If it is already revoked, or another
   * concurrent rotation won the row lock first, `count` is 0 and this returns
   * `null` without creating a replacement.
   */
  async rotate(
    id: string,
    userId: string,
    orgId: string,
    data: { name: string; hashedKey: string; prefix: string; expiresAt?: Date | null },
  ) {
    return this.prisma.$transaction(async (tx) => {
      const revoked = await tx.apiKey.updateMany({
        where: { id, userId, organizationId: orgId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      if (revoked.count !== 1) {
        return null;
      }
      return tx.apiKey.create({
        data: { ...data, userId, organizationId: orgId },
      });
    });
  }

  async touchLastUsed(id: string, organizationId: string) {
    // Throttle writes: only update when lastUsedAt is null or older than a minute,
    // so a busy key doesn't write on every request.
    const oneMinuteAgo = new Date(Date.now() - 60_000);
    return this.prisma.apiKey.updateMany({
      where: {
        id,
        organizationId,
        OR: [{ lastUsedAt: null }, { lastUsedAt: { lt: oneMinuteAgo } }],
      },
      data: { lastUsedAt: new Date() },
    });
  }
}
