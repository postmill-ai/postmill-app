import { HttpException, HttpStatus, Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { rmSync } from 'fs';
import { PrismaService } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { AuditService } from '@postmill-ai/nestjs-libraries/database/prisma/audit/audit.service';
import { lockOwnerMembershipChanges } from '@postmill-ai/nestjs-libraries/database/prisma/owner-membership.guard';
import { lockOrganizationForMembership } from '@postmill-ai/nestjs-libraries/database/prisma/organization-lock';
import { StorageCleanupService } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage-cleanup.service';
import {
  PaymentsService,
  type OrganizationDeletionCancellationPlan,
} from '@postmill-ai/nestjs-libraries/payments/payments.service';

type DeletionMembership = {
  organizationId: string;
  disabled: boolean;
  roleRef: { id: string; key: string; isSystem: boolean } | null;
  organization?: { name: string } | null;
};

const DELETION_MEMBERSHIP_SELECT = {
  organizationId: true,
  disabled: true,
  roleRef: { select: { id: true, key: true, isSystem: true } },
  organization: { select: { name: true } },
} satisfies Prisma.UserOrganizationSelect;

/**
 * DeletionService (ENHANCEMENTS_2 I1) — GDPR erasure of an organization or a user
 * and all of their owned children.
 *
 * Layering note: this is a sanctioned seeder/teardown-style exception (mirrors
 * `BackfillService`/`RbacSeeder`) — it touches `PrismaService` + `$transaction`
 * directly because the work is an ordered cross-table teardown that no single
 * domain repository owns.
 *
 * Correctness: even though every direct `Organization` child relation now carries
 * `onDelete: Cascade` (schema change in this task), a single `organization.delete()`
 * cannot be relied on alone — required cross-child FKs (e.g. `Post.integrationId`)
 * have no cascade and would fail mid-cascade in an undefined order. So we perform an
 * explicit child→parent `deleteMany` teardown that is deterministic and FK-safe, and
 * delete the (now childless) organization row last. The cascades remain as
 * defense-in-depth for any table this list might miss.
 *
 * Spooled organization-portability archives live outside PostgreSQL. Their files
 * are removed only after the row deletion commits, so a cascade or rollback can
 * never leave an archive without a job row pointing at its expiry.
 */
@Injectable()
export class DeletionService {
  private readonly _logger = new Logger(DeletionService.name);

  // Generous bound — a busy org has many rows across ~50 tables. Interactive
  // transactions default to 5s, which is too tight for a full teardown.
  private static readonly TX_OPTIONS: { maxWait: number; timeout: number } = {
    maxWait: 30_000,
    timeout: 120_000,
  };

  constructor(
    private readonly _prisma: PrismaService,
    private readonly _audit: AuditService,
    private readonly _storageCleanup: StorageCleanupService,
    // PaymentsModule is @Global in the backend, but some standalone contexts
    // (tests, commands) construct DatabaseModule without it; erasure with no
    // payment wiring has no vendor billing to cancel.
    @Optional() private readonly _payments?: PaymentsService
  ) {}

  private _recordedVendorCancellation(
    intent:
      | {
          provider: string | null;
          customerRef: string | null;
          vendorCanceledAt: Date | null;
        }
      | null
      | undefined
  ): { provider: string; customerRef: string } | null {
    if (!intent?.vendorCanceledAt || !intent.provider || !intent.customerRef) {
      return null;
    }
    return { provider: intent.provider, customerRef: intent.customerRef };
  }

  private _canceledSubscriptionSnapshot(
    plan: OrganizationDeletionCancellationPlan
  ): {
    canceledSubscriptionId: string | null;
    canceledSubscriptionProvider: string | null;
    canceledSubscriptionRef: string | null;
    canceledSubscriptionIdentifier: string | null;
  } {
    const identity = plan.subscription;
    return {
      canceledSubscriptionId: identity?.id ?? null,
      canceledSubscriptionProvider: identity?.provider ?? plan.providerId ?? null,
      canceledSubscriptionRef: identity?.providerSubscriptionRef ?? null,
      canceledSubscriptionIdentifier: identity?.identifier ?? null,
    };
  }

  /**
   * Record the durable deletion claim/intent for an organization inside the
   * caller's transaction, under the membership lock. Membership admission
   * refuses new members while this row exists, so the vendor call that follows
   * cannot race a join that preserves the organization. An existing row from a
   * failed earlier attempt is kept, preserving any recorded vendor cancellation.
   */
  private async _claimOrganizationDeletion(
    tx: Prisma.TransactionClient,
    organizationId: string,
    userId?: string
  ) {
    const existing = await tx.organizationDeletionIntent.findUnique({
      where: { organizationId },
      select: {
        provider: true,
        customerRef: true,
        vendorCanceledAt: true,
      },
    });
    await tx.organizationDeletionIntent.upsert({
      where: { organizationId },
      create: {
        organizationId,
        requestedByUserId: userId ?? null,
        status: 'pending',
      },
      update: { requestedByUserId: userId ?? null },
    });
    return existing;
  }

  private async _clearUncancelledDeletionClaims(
    organizationIds: string[]
  ): Promise<void> {
    if (!organizationIds.length) {
      return;
    }
    try {
      await this._prisma.organizationDeletionIntent.deleteMany({
        where: {
          organizationId: { in: organizationIds },
          vendorCanceledAt: null,
        },
      });
    } catch (err) {
      this._logger.warn(
        `Could not clear uncancelled deletion intent(s) ${organizationIds.join(', ')}: ${
          (err as Error)?.message ?? String(err)
        }`
      );
    }
  }

  private async _recordDeletionIntentFailure(
    organizationIds: string[],
    message: string
  ): Promise<void> {
    if (!organizationIds.length) {
      return;
    }
    try {
      await this._prisma.organizationDeletionIntent.updateMany({
        where: { organizationId: { in: organizationIds } },
        data: { lastError: message },
      });
    } catch (err) {
      this._logger.warn(
        `Could not record deletion failure on intent(s) ${organizationIds.join(', ')}: ${
          (err as Error)?.message ?? String(err)
        }`
      );
    }
  }

  private _withTeardownFailureContext(
    error: unknown,
    cancelledOrganizationIds: string[],
    subject: 'organization' | 'account'
  ): unknown {
    if (!cancelledOrganizationIds.length) {
      return error;
    }
    const message = (error as Error)?.message ?? String(error);
    const status =
      error instanceof HttpException
        ? error.getStatus()
        : HttpStatus.INTERNAL_SERVER_ERROR;
    const scope =
      subject === 'organization'
        ? 'The organization'
        : `Account deletion cancelled vendor subscriptions for organization(s) ${cancelledOrganizationIds.join(', ')}`;
    const tail =
      subject === 'organization'
        ? 'Retry deleting the organization to finish erasing it; the vendor cancellation is recorded on the deletion intent.'
        : 'Retry account deletion to finish erasing them; their vendor cancellations are recorded on the deletion intents.';
    return new HttpException(
      `${
        subject === 'organization' ? `${scope}'s` : `${scope}, but`
      } local deletion failed: ${message}. ${tail}`,
      status
    );
  }

  /**
   * Remove spooled organization portability archives after their job rows are
   * gone. The files are outside PostgreSQL, so deleting the row (or letting the
   * Organization/User cascade remove it) does not remove the archive. Called only
   * after a successful transaction: if the delete rolls back, the job rows and
   * their archives must stay together.
   */
  private _removeSpoolArchives(paths: Array<string | null | undefined>): void {
    for (const spoolPath of new Set(
      paths.filter((value): value is string => !!value)
    )) {
      try {
        rmSync(spoolPath, { force: true });
      } catch (error) {
        this._logger.warn(
          `Failed to delete organization portability archive: ${(error as Error)?.message}`
        );
      }
    }
  }

  /**
   * Delete an organization and every owned child in one transaction.
   * Returns the org id on success.
   *
   * A live vendor subscription is preflighted and cancelled before the teardown
   * transaction opens (never inside it), with a durable deletion intent recorded
   * first. If the local teardown fails after that irreversible vendor write, the
   * intent keeps the cancellation outcome and the error tells the caller to
   * retry; the organization delete cascades the intent on success.
   */
  async deleteOrganization(
    orgId: string,
    actor?: { userId?: string }
  ): Promise<{ id: string }> {
    let cancelledVendor = false;
    if (this._payments) {
      const existing = await this._prisma.organizationDeletionIntent.findUnique({
        where: { organizationId: orgId },
        select: {
          provider: true,
          customerRef: true,
          vendorCanceledAt: true,
        },
      });
      const plan = await this._payments.prepareOrganizationDeletion(
        orgId,
        this._recordedVendorCancellation(existing)
      );
      if (plan) {
        await this._prisma.organizationDeletionIntent.upsert({
          where: { organizationId: orgId },
          create: {
            organizationId: orgId,
            requestedByUserId: actor?.userId ?? null,
            provider: plan.providerId,
            customerRef: plan.customerRef,
            status: 'cancelling',
          },
          update: {
            requestedByUserId: actor?.userId ?? null,
            provider: plan.providerId,
            customerRef: plan.customerRef,
            status: 'cancelling',
            lastError: null,
          },
        });
        try {
          await this._payments.cancelPreparedOrganizationDeletion(plan);
        } catch (err) {
          if (!existing?.vendorCanceledAt) {
            await this._clearUncancelledDeletionClaims([orgId]);
          } else {
            await this._recordDeletionIntentFailure(
              [orgId],
              (err as Error)?.message ?? String(err)
            );
          }
          throw err;
        }
        await this._prisma.organizationDeletionIntent.update({
          where: { organizationId: orgId },
          data: {
            provider: plan.providerId,
            customerRef: plan.customerRef,
            status: 'vendor_canceled',
            vendorCanceledAt: new Date(),
            ...this._canceledSubscriptionSnapshot(plan),
            lastError: null,
          },
        });
        cancelledVendor = true;
      } else if (existing?.vendorCanceledAt) {
        cancelledVendor = true;
      }
    }

    const spoolPaths: Array<string | null> = [];
    // Record cleanup targets inside the teardown transaction (while the File /
    // TemplateStoreSubmission / config rows still exist). A rollback discards
    // them with the organization; a commit leaves a durable record.
    let queued: { queued: number };
    try {
      queued = await this._prisma.$transaction(async (tx) => {
        // Read the private spool paths before the job rows are removed. The
        // organization delete below cascades those rows; their ZIPs live on disk
        // and would otherwise become unreachable and never expire.
        const jobs = await tx.orgPortabilityJob.findMany({
          where: { organizationId: orgId },
          select: { spoolPath: true },
        });
        spoolPaths.push(...jobs.map((job) => job.spoolPath));
        const result = await this._teardownOrg(tx, orgId);
        await tx.organization.delete({ where: { id: orgId } });

        // Write the erasure tombstone inside the same transaction, after the org
        // row is gone. `organizationId` is null (the FK is nullable) and the
        // erased organization id is kept in `entityId`/`details`, so this never
        // attempts to reference a deleted organization. If the audit write fails
        // the whole erasure rolls back: a successful deletion must never be
        // missing its audit record.
        await this._audit.createInTransaction(tx, {
          organizationId: null,
          userId: actor?.userId,
          action: 'organization.delete',
          entity: 'organization',
          entityId: orgId,
          details: JSON.stringify({
            actorUserId: actor?.userId ?? null,
            deletedOrganizationId: orgId,
          }),
        });
        return result;
      }, DeletionService.TX_OPTIONS);
    } catch (err) {
      if (cancelledVendor) {
        await this._recordDeletionIntentFailure(
          [orgId],
          (err as Error)?.message ?? String(err)
        );
        throw this._withTeardownFailureContext(err, [orgId], 'organization');
      }
      throw err;
    }
    this._removeSpoolArchives(spoolPaths);

    // Remove the bytes only after commit. A removal failure leaves the durable
    // task behind for the retention sweep; it can no longer roll the erasure back.
    let storage: { removed: number; pending: number } = {
      removed: 0,
      pending: queued.queued,
    };
    try {
      storage = await this._storageCleanup.processOrganizationTasks(orgId);
    } catch (err) {
      this._logger.warn(
        `Organization ${orgId} was deleted but its queued storage cleanup could not run yet: ${(err as Error)?.message}`
      );
    }

    this._logger.log(
      `Deleted organization ${orgId} and all owned children ` +
        `(storage objects queued: ${queued.queued}, removed: ${storage.removed}, ` +
        `still pending: ${storage.pending})`
    );
    return { id: orgId };
  }

  /**
   * Operator recovery for a stuck vendor-cancelled deletion claim. A confirmed
   * cancellation leaves an OrganizationDeletionIntent that blocks membership
   * admission until the erasure retries successfully; when the erasure is
   * abandoned, an operator can drop that claim without deleting the
   * organization. Unconfirmed claims are left to their TTL expiry.
   */
  async releaseOrganizationDeletionClaim(
    orgId: string
  ): Promise<{ id: string; released: boolean }> {
    const result = await this._prisma.organizationDeletionIntent.deleteMany({
      where: { organizationId: orgId, vendorCanceledAt: { not: null } },
    });
    if (result.count > 0) {
      this._logger.log(
        `Released vendor-cancelled deletion claim for organization ${orgId}`
      );
    }
    return { id: orgId, released: result.count > 0 };
  }

  /**
   * Erase one organization inside the caller's account-deletion transaction.
   *
   * `deleteUser` has already verified, under the organization's membership and
   * owner locks, that `userId` is its only member. Writing the teardown, the
   * organization row, and the audit tombstone in that same transaction makes
   * the organization erasure atomic with the rest of the account deletion: any
   * later rejection rolls all of it back.
   */
  private async _eraseOrganizationInTransaction(
    tx: Prisma.TransactionClient,
    orgId: string,
    userId: string
  ): Promise<{
    spoolPaths: Array<string | null>;
    queued: { queued: number };
  }> {
    const jobs = await tx.orgPortabilityJob.findMany({
      where: { organizationId: orgId },
      select: { spoolPath: true },
    });
    const spoolPaths = jobs.map((job) => job.spoolPath);
    const queued = await this._teardownOrg(tx, orgId);
    await tx.organization.delete({ where: { id: orgId } });
    await this._audit.createInTransaction(tx, {
      organizationId: null,
      userId,
      action: 'organization.delete',
      entity: 'organization',
      entityId: orgId,
      details: JSON.stringify({
        actorUserId: userId,
        deletedOrganizationId: orgId,
      }),
    });
    return { spoolPaths, queued };
  }

  /**
   * Delete a user account: erase the organizations they solely own, drop their
   * memberships of shared orgs, remove their personal rows, then delete the user.
   *
   * Unlocked snapshot checks fail fast without opening a transaction. When
   * payment wiring is present, a short claim transaction takes the membership
   * locks, rechecks membership/ownership, and writes durable deletion intents
   * for the organizations that will be erased before any irreversible vendor
   * cancellation. Membership admission honors those intents, so a join cannot
   * preserve an organization whose vendor subscription was already cancelled.
   * Every vendor plan is preflighted before the first vendor write, then the
   * existing teardown transaction revalidates and performs every destructive
   * local write atomically. A failed teardown leaves the vendor cancellation
   * recorded on the intent for the retry to finish.
   */
  async deleteUser(userId: string): Promise<{ id: string }> {
    const memberships = await this._prisma.userOrganization.findMany({
      where: { userId },
      select: DELETION_MEMBERSHIP_SELECT,
    });

    // 1. Erase only organizations where this user is the SOLE MEMBER (no co-tenants).
    // An org where the user is the sole *owner* but other members still exist is NOT torn
    // down — that would destroy those members' content/access.
    const soleMemberOrgIds = await this._soleMemberOrgIds(userId, memberships);

    // 2. A shared org must keep at least one enabled Owner. If deleting this user
    // would leave none, require an ownership transfer first. This is the self-service
    // equivalent of the "Cannot remove the last owner" guard on member removal.
    // Check every org before tearing any of them down so a blocked request changes
    // nothing.
    const soleMemberOrgIdSet = new Set(soleMemberOrgIds);
    this._assertNoStrandedOrgs(
      await this._lastOwnerSharedOrgNames(
        userId,
        memberships,
        soleMemberOrgIdSet
      )
    );

    let claimedOrgIds: string[] = [];
    if (this._payments && soleMemberOrgIds.length > 0) {
      // Claim the sole-member organizations under the membership locks before
      // reading vendor state or issuing any cancellation. Membership admission
      // checks the durable claim row, so an organization claimed here cannot
      // gain a member while its vendor call is in flight.
      claimedOrgIds = await this._prisma.$transaction(async (tx) => {
        const eraseOrgIds = await this._planEraseOrganizationsInTransaction(
          tx,
          userId,
          memberships,
          soleMemberOrgIds
        );
        for (const orgId of eraseOrgIds) {
          await this._claimOrganizationDeletion(tx, orgId, userId);
        }
        return eraseOrgIds;
      }, DeletionService.TX_OPTIONS);

      const intents = await this._prisma.organizationDeletionIntent.findMany({
        where: { organizationId: { in: claimedOrgIds } },
        select: {
          organizationId: true,
          provider: true,
          customerRef: true,
          vendorCanceledAt: true,
        },
      });
      const intentByOrg = new Map(
        intents.map((intent) => [intent.organizationId, intent])
      );

      // Preflight every target organization before the first vendor write. An
      // ineligible later organization therefore aborts without touching any
      // earlier organization's billing.
      const plans: Array<{
        orgId: string;
        plan: OrganizationDeletionCancellationPlan | null;
      }> = [];
      try {
        for (const orgId of claimedOrgIds) {
          const intent = intentByOrg.get(orgId);
          plans.push({
            orgId,
            plan: await this._payments.prepareOrganizationDeletion(
              orgId,
              this._recordedVendorCancellation(intent)
            ),
          });
        }
      } catch (err) {
        await this._clearUncancelledDeletionClaims(claimedOrgIds);
        throw err;
      }

      const cancelledOrgIds: string[] = [];
      try {
        for (const { orgId, plan } of plans) {
          if (!plan) {
            continue;
          }
          const hadRecordedCancellation =
            !!intentByOrg.get(orgId)?.vendorCanceledAt;
          await this._prisma.organizationDeletionIntent.update({
            where: { organizationId: orgId },
            data: {
              provider: plan.providerId,
              customerRef: plan.customerRef,
              status: 'cancelling',
              lastError: null,
            },
          });
          try {
            await this._payments.cancelPreparedOrganizationDeletion(plan);
          } catch (err) {
            const message = (err as Error)?.message ?? String(err);
            if (hadRecordedCancellation) {
              await this._recordDeletionIntentFailure([orgId], message);
            }
            if (cancelledOrgIds.length > 0) {
              const status =
                err instanceof HttpException
                  ? err.getStatus()
                  : HttpStatus.BAD_REQUEST;
              throw new HttpException(
                `Failed to cancel the vendor subscription for organization ${orgId}: ${message}. Cancellation already completed for organization(s) ${cancelledOrgIds.join(', ')}; their vendor cancellations are recorded on the deletion intents and account deletion must be retried to finish erasing them.`,
                status
              );
            }
            throw err;
          }
          await this._prisma.organizationDeletionIntent.update({
            where: { organizationId: orgId },
            data: {
              status: 'vendor_canceled',
              vendorCanceledAt: new Date(),
              ...this._canceledSubscriptionSnapshot(plan),
              lastError: null,
            },
          });
          cancelledOrgIds.push(orgId);
        }
      } catch (err) {
        // Abort the whole account deletion: clear every claim that has no
        // confirmed vendor cancellation (the failing org if it was not already
        // cancelled on an earlier attempt, unprocessed orgs, and plan-null
        // orgs). Claims with vendorCanceledAt set are retained because those
        // organizations must finish erasing on retry. This also covers a
        // failure outside cancelPreparedOrganizationDeletion (for example an
        // intent update).
        await this._clearUncancelledDeletionClaims(claimedOrgIds);
        throw err;
      }
    }

    // 3. Revalidate under the shared locks and perform every destructive write
    // in one transaction. A failure at any point (for example the owner recheck
    // below) rolls back the sole-member organization teardowns too.
    const erasedOrganizations: Array<{
      orgId: string;
      spoolPaths: Array<string | null>;
      queued: { queued: number };
    }> = [];
    const spoolPaths: Array<string | null> = [];
    try {
      await this._prisma.$transaction(async (tx) => {
        const eraseOrgIds = await this._planEraseOrganizationsInTransaction(
          tx,
          userId,
          memberships,
          soleMemberOrgIds
        );

        // All authoritative checks passed: erase the sole-member organizations.
        for (const orgId of eraseOrgIds) {
          const erased = await this._eraseOrganizationInTransaction(
            tx,
            orgId,
            userId
          );
          erasedOrganizations.push({ orgId, ...erased });
        }

        // Portability jobs owned by the user but still attached to a shared org
        // would cascade with the user row and strand their archives. Read the
        // paths and remove the rows explicitly before the user delete.
        const jobs = await tx.orgPortabilityJob.findMany({
          where: { ownerId: userId },
          select: { spoolPath: true },
        });
        spoolPaths.push(...jobs.map((job) => job.spoolPath));
        await tx.orgPortabilityJob.deleteMany({ where: { ownerId: userId } });

        // Required-FK rows that would block the user delete (no cascade).
        // (DesignTemplate has no creator FK — nothing to delete there.
        //  DesignVersion.createdById is SetNull: versions this user saved on a
        //  TEAMMATE's design are preserved, anonymized to createdById = null.)
        await tx.design.deleteMany({ where: { createdById: userId } });
        // DesignBatch.createdById is RESTRICT. Only Bulk Create sets Design.batchId,
        // always with the batch creator as the design's creator, so the delete
        // above has already emptied this user's batches.
        await tx.designBatch.deleteMany({ where: { createdById: userId } });
        await tx.comments.deleteMany({ where: { userId } });
        await tx.postCommentRead.deleteMany({ where: { userId } });
        await tx.oAuthAuthorization.deleteMany({ where: { userId } });
        // FederationGrant.userId is RESTRICT (only the org side cascades).
        await tx.federationGrant.deleteMany({ where: { userId } });
        await tx.apiKey.deleteMany({ where: { userId } });
        // AiDesignerSession.userId is RESTRICT (messages cascade off the session).
        await tx.aiDesignerSession.deleteMany({ where: { userId } });

        // Membership rows for shared orgs (the sole-owned ones are already gone).
        await tx.userOrganization.deleteMany({ where: { userId } });

        // Every RESTRICT FK to User is cleared above: UserOrganization, Comments,
        // PostCommentRead, OAuthAuthorization, FederationGrant, ApiKey, Design,
        // DesignBatch, AiDesignerSession. A new required User relation without
        // onDelete: Cascade MUST be added here, or account deletion 500s.
        // Cascade-marked children (Session, UserProfile, NotificationPreference,
        // NotificationDigestQueue, PushToken, NotificationRead, CommsUserLink)
        // drop with the user.
        // Optional FKs (AISpendLog/AISettingsAudit/AIMediaJob.userId,
        // SocialComment.assigneeId, DesignVersion.createdById) null out via
        // their relation's SetNull.
        // Post.approvedById/createdById, Campaign/CampaignItem/CampaignNote
        // .createdById are plain scalars with no FK — left as dangling ids.
        await tx.user.delete({ where: { id: userId } });
      }, DeletionService.TX_OPTIONS);
    } catch (err) {
      if (claimedOrgIds.length) {
        const intents = await this._prisma.organizationDeletionIntent
          .findMany({
            where: { organizationId: { in: claimedOrgIds } },
            select: { organizationId: true, vendorCanceledAt: true },
          })
          .catch(() => []);
        const cancelledIds = intents
          .filter((intent) => !!intent.vendorCanceledAt)
          .map((intent) => intent.organizationId);
        const uncancelledIds = intents
          .filter((intent) => !intent.vendorCanceledAt)
          .map((intent) => intent.organizationId);
        await this._clearUncancelledDeletionClaims(uncancelledIds);
        if (cancelledIds.length) {
          await this._recordDeletionIntentFailure(
            cancelledIds,
            (err as Error)?.message ?? String(err)
          );
          throw this._withTeardownFailureContext(err, cancelledIds, 'account');
        }
      }
      throw err;
    }

    this._removeSpoolArchives(spoolPaths);
    for (const { orgId, spoolPaths: orgSpoolPaths, queued } of erasedOrganizations) {
      this._removeSpoolArchives(orgSpoolPaths);

      let storage: { removed: number; pending: number } = {
        removed: 0,
        pending: queued.queued,
      };
      try {
        storage = await this._storageCleanup.processOrganizationTasks(orgId);
      } catch (err) {
        this._logger.warn(
          `Organization ${orgId} was deleted but its queued storage cleanup could not run yet: ${(err as Error)?.message}`
        );
      }

      this._logger.log(
        `Deleted organization ${orgId} and all owned children ` +
          `(storage objects queued: ${queued.queued}, removed: ${storage.removed}, ` +
          `still pending: ${storage.pending})`
      );
    }

    this._logger.log(`Deleted user ${userId} and owned data`);
    return { id: userId };
  }

  /**
   * Lock the sole-member candidates and shared organizations, repeat the
   * membership and owner rechecks under those locks, and return the
   * organizations that are safe to erase. Shared by the claim transaction and
   * the teardown transaction so both observe the same authoritative checks.
   */
  private async _planEraseOrganizationsInTransaction(
    tx: Prisma.TransactionClient,
    userId: string,
    memberships: DeletionMembership[],
    soleMemberOrgIds: string[]
  ): Promise<string[]> {
    // Membership admission takes this lock before adding a member. Lock every
    // sole-member candidate, sorted, then re-count under the locks so a join
    // that raced the snapshot is seen before erasing anything.
    const soleCandidates = [...soleMemberOrgIds].sort();
    for (const orgId of soleCandidates) {
      await lockOrganizationForMembership(tx, orgId);
    }
    const eraseOrgIds: string[] = [];
    for (const orgId of soleCandidates) {
      const otherMembers = await tx.userOrganization.count({
        where: { organizationId: orgId, userId: { not: userId } },
      });
      if (otherMembers === 0) {
        eraseOrgIds.push(orgId);
      } else {
        this._logger.log(
          `Kept organization ${orgId}: another member joined after the sole-member scan`
        );
      }
    }
    const eraseOrgIdSet = new Set(eraseOrgIds);

    // Repeat the owner check under the per-org owner lock that member removal
    // and role changes take, so a concurrent demotion or removal of the other
    // Owner cannot commit between the check above and the membership delete.
    // Lock every shared org (including a sole-member candidate that gained a
    // member), not only those where the snapshot shows an Owner, and re-read
    // this user's memberships under the locks: a concurrent promotion of this
    // user is then seen too. Sorted so two deletions that share orgs lock
    // them in the same order.
    const sharedOrgIds = [
      ...new Set(
        memberships
          .map((m) => m.organizationId)
          .filter((orgId) => !eraseOrgIdSet.has(orgId))
      ),
    ].sort();
    if (sharedOrgIds.length > 0) {
      for (const orgId of sharedOrgIds) {
        await lockOwnerMembershipChanges(tx, orgId);
      }
      const lockedMemberships = await tx.userOrganization.findMany({
        where: { userId, organizationId: { in: sharedOrgIds } },
        select: DELETION_MEMBERSHIP_SELECT,
      });
      this._assertNoStrandedOrgs(
        await this._lastOwnerSharedOrgNames(
          userId,
          lockedMemberships,
          eraseOrgIdSet,
          tx
        )
      );
    }
    return eraseOrgIds;
  }

  /**
   * Organizations where `userId` is the ONLY member (no other members of any role).
   * Only these are safe to fully erase on user deletion — an org with co-tenants is left
   * intact (the user's membership is removed separately) so we never destroy other users'
   * data when one member deletes their account.
   */
  private async _soleMemberOrgIds(
    userId: string,
    memberships: DeletionMembership[]
  ): Promise<string[]> {
    const sole: string[] = [];
    for (const { organizationId } of memberships) {
      const otherMembers = await this._prisma.userOrganization.count({
        where: { organizationId, userId: { not: userId } },
      });
      if (otherMembers === 0) {
        sole.push(organizationId);
      }
    }
    return sole;
  }

  /**
   * Shared organizations (not being torn down) where `userId` is the only enabled
   * Owner. Deleting the user would leave those orgs with zero enabled Owners, so the
   * caller must transfer ownership first. Disabled owners do not count — they cannot
   * administer the org until re-enabled.
   *
   * `client` lets the transaction-time re-check count through its own snapshot:
   * the pre-check runs on the pooled client before any lock is held.
   */
  private async _lastOwnerSharedOrgNames(
    userId: string,
    memberships: DeletionMembership[],
    soleMemberOrgIds: Set<string>,
    client: Pick<Prisma.TransactionClient, 'userOrganization'> = this._prisma
  ): Promise<string[]> {
    const stranded: string[] = [];
    for (const membership of memberships) {
      if (
        !this._isEnabledOwnerOfSharedOrg(membership, soleMemberOrgIds) ||
        !membership.roleRef
      ) {
        continue;
      }
      const otherOwners = await client.userOrganization.count({
        where: {
          organizationId: membership.organizationId,
          userId: { not: userId },
          disabled: false,
          roleRef: { organizationId: null, key: 'owner', isSystem: true },
        },
      });
      if (otherOwners === 0) {
        stranded.push(
          membership.organization?.name ?? membership.organizationId
        );
      }
    }
    return [...new Set(stranded)].sort();
  }

  /**
   * An enabled membership on the system owner role of a shared org — the only
   * membership shape under which deleting this user can strand the organization.
   * Sole-member orgs are erased with the account, so they need no owner check.
   */
  private _isEnabledOwnerOfSharedOrg(
    membership: DeletionMembership,
    soleMemberOrgIds: Set<string>
  ): boolean {
    return (
      !membership.disabled &&
      !soleMemberOrgIds.has(membership.organizationId) &&
      !!membership.roleRef?.isSystem &&
      membership.roleRef.key === 'owner'
    );
  }

  private _assertNoStrandedOrgs(strandedOrgNames: string[]): void {
    if (strandedOrgNames.length > 0) {
      throw new HttpException(
        `Cannot remove the last owner: transfer ownership of ${strandedOrgNames.join(
          ', '
        )} before deleting your account`,
        HttpStatus.CONFLICT
      );
    }
  }

  /**
   * Ordered child→parent deleteMany teardown for one org. Every statement is
   * scoped to the org (directly via `organizationId`/`orgId`, or via a relation
   * filter for grandchildren keyed off a child). Order matters only for required
   * FKs without a cascade (Post↔Integration, *→Post, *→Integration, role chain).
   */
  private async _teardownOrg(
    tx: Prisma.TransactionClient,
    orgId: string
  ): Promise<{ queued: number }> {
    const org = { organizationId: orgId };

    // --- Post graph: post-children → posts → integration-children → integrations
    await tx.plugs.deleteMany({ where: org });
    await tx.tagsPosts.deleteMany({
      where: { post: { organizationId: orgId } },
    });
    await tx.postCommentRead.deleteMany({
      where: { post: { organizationId: orgId } },
    });
    await tx.comments.deleteMany({ where: org });
    await tx.socialComment.deleteMany({ where: org });
    await tx.postAnalyticsSnapshot.deleteMany({ where: org });
    await tx.analyticsSnapshot.deleteMany({ where: org });
    // Explicit org-wide delete: integration deletion only cascades channel-scoped
    // rules, and the public share must not survive its organization.
    await tx.analyticsAlertRule.deleteMany({ where: org });
    await tx.analyticsShare.deleteMany({ where: org });
    await tx.errors.deleteMany({ where: org });
    await tx.shortLinkSnapshot.deleteMany({ where: org });
    await tx.shortLink.deleteMany({ where: org });
    await tx.post.deleteMany({ where: { organizationId: orgId } });
    await tx.integration.deleteMany({ where: org });

    // --- Watchlist
    await tx.watchedAccountMetric.deleteMany({
      where: { watchedAccount: { organizationId: orgId } },
    });
    await tx.watchedAccount.deleteMany({ where: org });

    // --- Notifications
    await tx.notificationDelivery.deleteMany({
      where: { notification: { organizationId: orgId } },
    });
    await tx.notificationRead.deleteMany({
      where: { notification: { organizationId: orgId } },
    });
    await tx.notificationDigestQueue.deleteMany({ where: org });
    await tx.notificationDigestDelivery.deleteMany({ where: org });
    await tx.notifications.deleteMany({ where: org });

    // --- Campaigns / Designs (Post.campaignId / Design.campaignId already gone)
    await tx.campaignItem.deleteMany({ where: org });
    await tx.design.deleteMany({ where: org });
    await tx.designTemplate.deleteMany({ where: org });
    await tx.campaign.deleteMany({ where: org });

    // --- Tags (after TagsPosts)
    await tx.tags.deleteMany({ where: { orgId } });

    // --- Misc org-scoped content
    await tx.signatures.deleteMany({ where: org });
    await tx.webhooks.deleteMany({ where: org });
    await tx.autoPost.deleteMany({ where: org });
    await tx.sets.deleteMany({ where: org });
    // Keep `UsedCodes` receipts: v1.7.0 replicas check only that table during a
    // rolling upgrade. Detach them (`orgId` -> NULL) before the organization
    // delete cascades, while `RedeemedLifetimeCode` (no org link) stays the
    // permanent tombstone for new replicas. The trigger added in
    // 20261220000026_lifetime_code_legacy_receipt does the same for older
    // replicas that delete UsedCodes explicitly.
    await tx.usedCodes.updateMany({
      where: { orgId },
      data: { orgId: null },
    });
    await tx.credits.deleteMany({ where: org });

    // --- Organization portability jobs (spool archives removed after commit)
    await tx.orgPortabilityJob.deleteMany({ where: org });

    // --- AI Designer sessions (messages cascade from the session)
    await tx.aiDesignerSession.deleteMany({ where: org });

    // --- AI configuration & ledgers
    await tx.aISpendLog.deleteMany({ where: org });
    await tx.aIMediaJob.deleteMany({ where: org });
    await tx.aIBrandProfile.deleteMany({ where: org });
    await tx.aIPromptTemplate.deleteMany({ where: org });
    await tx.aIPromptLibraryItem.deleteMany({ where: org });
    await tx.aIContentIndex.deleteMany({ where: org });
    await tx.aIOrgProviderConfig.deleteMany({ where: org });

    // --- Provider / storage / media configs
    await tx.orgShortLinkConfig.deleteMany({ where: org });
    await tx.orgVpnConfig.deleteMany({ where: org });
    await tx.contentPackConfig.deleteMany({ where: org });
    await tx.mediaProviderConfig.deleteMany({ where: org });
    await tx.orgProviderConfiguration.deleteMany({ where: org });
    await tx.multipartUpload.deleteMany({ where: org });

    // --- OAuth apps the org issued
    await tx.oAuthAuthorization.deleteMany({ where: org });
    // Authorizations from other organizations can target this org's app. The
    // oauthAppId FK is RESTRICT, so remove every authorization against this
    // org's apps (active or soft-deleted) before deleting the apps.
    await tx.oAuthAuthorization.deleteMany({
      where: { oauthApp: { organizationId: orgId } },
    });
    await tx.oAuthApp.deleteMany({ where: org });

    // --- Files (after every file/folder reference above is gone)
    // Record the storage objects while File / TemplateStoreSubmission / config
    // rows still exist. This runs inside the teardown transaction so a rollback
    // discards the tasks; the caller removes the bytes after commit. A storage
    // cleanup enqueue failure throws and aborts the erasure before any
    // identifying rows are deleted. Every erasure path that reaches this method
    // is covered, including the sole-member account path.
    const storageQueue = await this._storageCleanup.queueOrganizationObjects(
      tx,
      orgId
    );
    await tx.file.deleteMany({ where: org });
    await tx.fileFolder.deleteMany({ where: org });
    await tx.storageProviderConfig.deleteMany({ where: org });

    // --- Audit + email logs
    await tx.emailLog.deleteMany({ where: org });
    await tx.auditLog.deleteMany({ where: org });

    // --- API keys
    await tx.apiKey.deleteMany({ where: org });

    // --- RBAC roles (after AppRolePermission + UserOrganization.roleId)
    await tx.appRolePermission.deleteMany({
      where: { role: { organizationId: orgId } },
    });
    await tx.userOrganization.deleteMany({ where: org });
    await tx.appRole.deleteMany({ where: org });

    // --- Subscription + deletion intent (the organization delete also cascades both)
    await tx.subscription.deleteMany({ where: org });
    await tx.organizationDeletionIntent.deleteMany({ where: org });

    return storageQueue;
  }
}
