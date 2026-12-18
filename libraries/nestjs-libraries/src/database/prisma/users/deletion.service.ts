import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { rmSync } from 'fs';
import { PrismaService } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { AuditService } from '@postmill-ai/nestjs-libraries/database/prisma/audit/audit.service';
import { lockOwnerMembershipChanges } from '@postmill-ai/nestjs-libraries/database/prisma/owner-membership.guard';
import { lockOrganizationForMembership } from '@postmill-ai/nestjs-libraries/database/prisma/organization-lock';
import { StorageCleanupService } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage-cleanup.service';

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
    private readonly _storageCleanup: StorageCleanupService
  ) {}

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
   */
  async deleteOrganization(
    orgId: string,
    actor?: { userId?: string }
  ): Promise<{ id: string }> {
    const spoolPaths: Array<string | null> = [];
    // Record cleanup targets inside the teardown transaction (while the File /
    // TemplateStoreSubmission / config rows still exist). A rollback discards
    // them with the organization; a commit leaves a durable record.
    const queued = await this._prisma.$transaction(async (tx) => {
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
    if (queued.unreachable.length) {
      this._logger.warn(
        `Organization ${orgId}: ${queued.unreachable.length} storage object(s) could not be queued because their adapter was unreachable`
      );
    }
    return { id: orgId };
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
    queued: { queued: number; unreachable: string[] };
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
   * Unlocked snapshot checks fail fast without opening a transaction. Every
   * destructive write then runs in one transaction: membership admission locks
   * are taken for sole-member candidates before any teardown, owner locks are
   * taken for shared organizations, and the authoritative rechecks precede the
   * writes. A concurrent join, owner removal, or demotion therefore either
   * commits before the recheck (and the request is kept or rejected as a whole)
   * or waits until the transaction finishes. A rejection rolls back every
   * organization erasure and user write, so no partially deleted account is left.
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

    // 3. Revalidate under the shared locks and perform every destructive write
    // in one transaction. A failure at any point (for example the owner recheck
    // below) rolls back the sole-member organization teardowns too.
    const erasedOrganizations: Array<{
      orgId: string;
      spoolPaths: Array<string | null>;
      queued: { queued: number; unreachable: string[] };
    }> = [];
    const spoolPaths: Array<string | null> = [];
    await this._prisma.$transaction(async (tx) => {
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
      if (queued.unreachable.length) {
        this._logger.warn(
          `Organization ${orgId}: ${queued.unreachable.length} storage object(s) could not be queued because their adapter was unreachable`
        );
      }
    }

    this._logger.log(`Deleted user ${userId} and owned data`);
    return { id: userId };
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
  ): Promise<{ queued: number; unreachable: string[] }> {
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
    // The per-org receipt can go; `RedeemedLifetimeCode` (no org link) is the
    // permanent tombstone that keeps the code from being redeemed again.
    await tx.usedCodes.deleteMany({ where: { orgId } });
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
    await tx.oAuthApp.deleteMany({ where: org });

    // --- Files (after every file/folder reference above is gone)
    // Record the storage objects while File / TemplateStoreSubmission / config
    // rows still exist. This runs inside the teardown transaction so a rollback
    // discards the tasks; the caller removes the bytes after commit. Every
    // erasure path that reaches this method is covered, including the
    // sole-member account path.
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

    // --- Subscription
    await tx.subscription.deleteMany({ where: org });

    return storageQueue;
  }
}
