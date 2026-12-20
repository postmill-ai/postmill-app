import { PrismaRepository, PrismaService, PrismaTransaction } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { ShortLinkPreference, SubscriptionTier, Provider, StorageProviderType, Prisma } from '@prisma/client';
import { BadRequestException, HttpException, HttpStatus, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import { CreateOrgUserDto } from '@postmill-ai/nestjs-libraries/dtos/auth/create.org.user.dto';
import { makeId } from '@postmill-ai/nestjs-libraries/services/make.is';
import { billingEnabled } from '@postmill-ai/helpers/billing/payments.env';
import {
  assertAnotherEnabledOwnerRemains,
  getOwnerRoleIdsInTransaction,
  lockOwnerMembershipChanges,
} from '@postmill-ai/nestjs-libraries/database/prisma/owner-membership.guard';
import { lockOrganizationForMembership } from '@postmill-ai/nestjs-libraries/database/prisma/organization-lock';
import {
  hasActiveOrganizationDeletionClaim,
  isOrganizationDeletionClaimActive,
} from '@postmill-ai/nestjs-libraries/database/prisma/organization-deletion-claim';
import {
  effectiveTeamSeatLimit,
  TEAM_SEAT_LIMIT_MESSAGE,
  TeamSeatSubscriptionColumns,
} from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/effective.limits';
import { QuotaExceededException } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/quota.exception';

// Terms-of-Service version recorded at account creation (I4 — consent tracking).
// Bump when the ToS materially changes so re-acceptance can be detected.
export const TOS_VERSION = '1.0';

// Serialises the empty-instance bootstrap exception around DISABLE_REGISTRATION.
// The transaction-scoped advisory lock is released on commit/rollback, so the
// organization count and the first organization insert form one atomic step.
const FIRST_REGISTRATION_LOCK_KEY = 'postmill:first-registration';

// Why an existing user could not be added to the invited organization. Kept as
// stable codes so the login API can return the reason and the UI can translate
// it instead of guessing from a boolean.
export type InviteJoinFailureReason =
  | 'invitation_already_used'
  | 'invitation_join_failed'
  | 'workspace_plan_requires_upgrade';

@Injectable()
export class OrganizationRepository {
  constructor(
    private _organization: PrismaRepository<'organization'>,
    private _userOrg: PrismaRepository<'userOrganization'>,
    private _user: PrismaRepository<'user'>,
    private _storage: PrismaRepository<'storageProviderConfig'>,
    private _appRole: PrismaRepository<'appRole'>,
    private _transaction: PrismaTransaction
  ) {}

  async createMaxUser(id: string, name: string, saasName: string, email: string) {
    const ownerRole = await this._appRole.model.appRole.findFirst({
      where: { organizationId: null, key: 'owner', isSystem: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return this._organization.model.organization.create({
      select: {
        id: true,
      },
      data: {
        name: name ? `${name}###${id}` : `Unnamed User###${id}`,
        isTrailing: false,
        subscription: {
          create: {
            totalChannels: 1000000,
            subscriptionTier: 'AGENCY',
            isLifetime: true,
            period: 'YEARLY',
          },
        },
        users: {
          create: {
            roleRef: ownerRole ? { connect: { id: ownerRole.id } } : undefined,
            user: {
              create: {
                activated: true,
                email: email
                  ? email.split('@').join(`+${saasName}@`)
                  : `${saasName}+` + makeId(10) + '@postmill.ai',
                providerName: 'LOCAL',
                password: AuthService.hashPassword(makeId(500)),
                profile: {
                  create: {
                    name: name ? `${name}###${id}` : `Unnamed User###${id}`,
                  },
                },
              },
            },
          },
        },
        storageProviders: {
          create: {
            type: StorageProviderType.LOCAL,
            name: 'Local Storage',
          },
        },
      },
    });
  }

  getCount() {
    return this._organization.model.organization.count();
  }

  getAllIds() {
    return this._organization.model.organization.findMany({
      select: { id: true },
    });
  }

  async getCommentDigestLastNotifiedAt(id: string) {
    const organization = await this._organization.model.organization.findUnique({
      where: { id },
      select: { commentDigestLastNotifiedAt: true },
    });
    return organization?.commentDigestLastNotifiedAt ?? null;
  }

  setCommentDigestLastNotifiedAt(id: string, notifiedAt: Date) {
    return this._organization.model.organization.update({
      where: { id },
      data: { commentDigestLastNotifiedAt: notifiedAt },
    });
  }

  getUserOrg(id: string) {
    return this._userOrg.model.userOrganization.findFirst({
      where: {
        id,
      },
      select: {
        user: true,
        organization: {
          include: {
            users: {
              select: {
                id: true,
                disabled: true,
                roleId: true,
                userId: true,
                roleRef: {
                  select: {
                    key: true,
                  },
                },
              },
            },
            subscription: {
              select: {
                subscriptionTier: true,
                totalChannels: true,
                isLifetime: true,
              },
            },
          },
        },
      },
    });
  }

  getImpersonateUser(name: string) {
    return this._userOrg.model.userOrganization.findMany({
      where: {
        OR: [
          {
            organizationId: {
              contains: name,
            },
          },
          {
            user: {
              OR: [
                {
                  profile: {
                    name: {
                      contains: name,
                    },
                  },
                },
                {
                  email: {
                    contains: name,
                  },
                },
                {
                  id: {
                    contains: name,
                  },
                },
              ],
            },
          },
        ],
      },
      select: {
        id: true,
        organization: {
          select: {
            id: true,
          },
        },
        user: {
          select: {
            id: true,
            email: true,
            profile: {
              select: {
                name: true,
              },
            },
          },
        },
      },
    });
  }

  async getOrgsByUserId(userId: string) {
    return this._organization.model.organization.findMany({
      where: {
        users: {
          some: {
            userId,
          },
        },
      },
      include: {
        users: {
          where: {
            userId,
          },
          select: {
            disabled: true,
            roleId: true,
            roleRef: {
              select: {
                key: true,
              },
            },
          },
        },
        subscription: {
          select: {
            subscriptionTier: true,
            totalChannels: true,
            isLifetime: true,
            createdAt: true,
          },
        },
      },
    });
  }

  async getOrgById(id: string) {
    return this._organization.model.organization.findUnique({
      where: {
        id,
      },
    });
  }

  getPauseState(id: string) {
    return this._organization.model.organization.findUnique({
      where: { id },
      select: {
        id: true,
        name: true,
        pausedAt: true,
        resumeDispatchPausedAt: true,
        resumeDispatchPendingAt: true,
        resumeDispatchClaimedAt: true,
        pausedById: true,
        pausedBy: {
          select: {
            profile: { select: { name: true, lastName: true } },
          },
        },
      },
    });
  }

  async pause(id: string, userId: string, pausedAt: Date) {
    const { count } = await this._organization.model.organization.updateMany({
      where: { id, pausedAt: null },
      data: { pausedAt, pausedById: userId },
    });
    return count;
  }

  async resume(id: string, pausedAt: Date) {
    const transition = await this._transaction.model.$transaction(async (tx) => {
      const current = await tx.organization.findUnique({
        where: { id },
        select: {
          resumeDispatchPausedAt: true,
          resumeDispatchClaimedAt: true,
        },
      });
      const dispatchPausedAt = current?.resumeDispatchPausedAt ?? pausedAt;
      const { count } = await tx.organization.updateMany({
        where: { id, pausedAt },
        data: {
          pausedAt: null,
          pausedById: null,
          resumeDispatchPausedAt: dispatchPausedAt,
          resumeDispatchPendingAt: null,
        },
      });
      return {
        count,
        pausedAt: dispatchPausedAt,
        claimedAt: current?.resumeDispatchClaimedAt ?? null,
      };
    });
    if (!transition.count) {
      return { ...transition, pendingAt: null };
    }

    const pendingAt = new Date();
    const { count } = await this._organization.model.organization.updateMany({
      where: {
        id,
        pausedAt: null,
        resumeDispatchPausedAt: transition.pausedAt,
        resumeDispatchPendingAt: null,
      },
      data: { resumeDispatchPendingAt: pendingAt },
    });
    return { ...transition, pendingAt: count ? pendingAt : null };
  }

  async claimResumeDispatch(
    id: string,
    pausedAt: Date,
    pendingAt: Date | null,
    claimedAt: Date | null
  ) {
    const claimAt = new Date();
    const { count } = await this._organization.model.organization.updateMany({
      where: {
        id,
        pausedAt: null,
        resumeDispatchPausedAt: pausedAt,
        resumeDispatchPendingAt: pendingAt,
        resumeDispatchClaimedAt: claimedAt,
      },
      data: {
        resumeDispatchPendingAt: pendingAt ?? claimAt,
        resumeDispatchClaimedAt: claimAt,
      },
    });
    return count ? claimAt : null;
  }

  async completeResumeDispatch(
    id: string,
    pendingAt: Date,
    claimedAt: Date
  ) {
    const { count } = await this._organization.model.organization.updateMany({
      where: {
        id,
        resumeDispatchPendingAt: pendingAt,
        resumeDispatchClaimedAt: claimedAt,
      },
      data: {
        resumeDispatchPausedAt: null,
        resumeDispatchPendingAt: null,
        resumeDispatchClaimedAt: null,
      },
    });
    return count;
  }

  async releaseResumeDispatch(id: string, claimedAt: Date) {
    const { count } = await this._organization.model.organization.updateMany({
      where: { id, resumeDispatchClaimedAt: claimedAt },
      data: { resumeDispatchClaimedAt: null },
    });
    return count;
  }

  async addUserToOrg(
    userId: string,
    id: string,
    orgId: string,
    role: 'USER' | 'ADMIN',
    roleId?: string,
  ) {
    const checkIfInviteExists = await this._user.model.user.findFirst({
      where: {
        inviteId: id,
      },
    });

    if (checkIfInviteExists) {
      if (checkIfInviteExists.id === userId) {
        const membership = await this._userOrg.model.userOrganization.findUnique({
          where: {
            userId_organizationId: { userId, organizationId: orgId },
          },
        });
        if (membership) {
          return membership;
        }
        return false;
      } else {
        Logger.warn(
          `addUserToOrg: invite ${id} already consumed (user=${userId} org=${orgId})`,
          OrganizationRepository.name
        );
        return false;
      }
    }

    const appRole = roleId
      ? await this._resolveOrgRole(orgId, roleId)
      : await this._appRole.model.appRole.findFirst({
          where: { organizationId: null, key: role === 'ADMIN' ? 'admin' : 'member', isSystem: true },
        });

    try {
      return await this._transaction.model.$transaction(async (tx) => {
        // Serialise admission with account deletion, which erases a sole-member
        // organization only while this lock is held. This is also the seat
        // admission lock used when billing is enabled.
        await lockOrganizationForMembership(tx, orgId);
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${id}, 0))`;
        if (await hasActiveOrganizationDeletionClaim(tx, orgId)) {
          Logger.warn(
            `addUserToOrg: org=${orgId} is being deleted`,
            OrganizationRepository.name
          );
          return false;
        }
        const inviteConsumed = await tx.user.findFirst({
          where: { inviteId: id },
          select: { id: true },
        });
        if (inviteConsumed) {
          if (inviteConsumed.id !== userId) {
            return false;
          }
          const membership = await tx.userOrganization.findUnique({
            where: {
              userId_organizationId: { userId, organizationId: orgId },
            },
          });
          return membership ?? false;
        }

        const existingMembership = await tx.userOrganization.findUnique({
          where: {
            userId_organizationId: { userId, organizationId: orgId },
          },
        });
        if (existingMembership) {
          return existingMembership;
        }

        const organization = await tx.organization.findFirst({
          where: {
            id: orgId,
          },
          select: {
            id: true,
            subscription: true,
          },
        });
        if (!organization) {
          Logger.warn(
            `addUserToOrg: org=${orgId} no longer exists (user=${userId})`,
            OrganizationRepository.name
          );
          return false;
        }
        if (
          !(await this._seatAvailable(
            tx,
            orgId,
            organization.subscription
          ))
        ) {
          return false;
        }

        const membership = await tx.userOrganization.create({
          data: {
            roleId: appRole?.id,
            userId,
            organizationId: orgId,
          },
        });

        await tx.user.update({
          where: {
            id: userId,
          },
          data: {
            inviteId: id,
          },
        });

        return membership;
      });
    } catch (error) {
      if ((error as { code?: string })?.code !== 'P2002') {
        throw error;
      }
      const membership = await this._userOrg.model.userOrganization.findUnique({
        where: {
          userId_organizationId: { userId, organizationId: orgId },
        },
      });
      if (!membership) {
        throw error;
      }
      return membership;
    }
  }

  private async _seatAvailable(
    db: Pick<Prisma.TransactionClient, 'userOrganization'>,
    orgId: string,
    subscription: TeamSeatSubscriptionColumns | null | undefined
  ): Promise<boolean> {
    if (!billingEnabled()) {
      return true;
    }

    const limit = effectiveTeamSeatLimit(subscription);
    const enabledMembers = await db.userOrganization.count({
      where: {
        organizationId: orgId,
        disabled: false,
      },
    });

    if (enabledMembers >= limit) {
      Logger.warn(
        `_seatAvailable: org=${orgId} has ${enabledMembers}/${limit} enabled seats`,
        OrganizationRepository.name
      );
      return false;
    }

    return true;
  }

  // Shared by the write path and the read-only pre-check so an existing
  // account and a new one get the same invite errors.
  private async _assertInviteOpen(
    db: Pick<Prisma.TransactionClient, 'user' | 'organization' | 'userOrganization'>,
    invite: { orgId: string; id: string },
  ) {
    const inviteConsumed = await db.user.findFirst({
      where: { inviteId: invite.id },
      select: { id: true },
    });
    if (inviteConsumed) {
      throw new BadRequestException('Invitation has already been used');
    }

    const organization = await db.organization.findFirst({
      where: { id: invite.orgId },
      select: { subscription: true },
    });
    if (!organization) {
      throw new BadRequestException('Organization not found');
    }
    if (
      !(await this._seatAvailable(
        db,
        invite.orgId,
        organization.subscription
      ))
    ) {
      throw new BadRequestException(TEAM_SEAT_LIMIT_MESSAGE);
    }
  }

  // Read-only invite validation for an existing account at registration: it
  // must surface the same errors `createInvitedUser` would, without joining or
  // attaching the existing account to the org.
  async assertInviteUsable(invite: {
    orgId: string;
    role: 'USER' | 'ADMIN';
    id: string;
    roleId?: string;
  }) {
    if (invite.roleId) {
      await this._resolveOrgRole(invite.orgId, invite.roleId);
    }
    await this._assertInviteOpen(
      {
        user: this._user.model.user,
        organization: this._organization.model.organization,
        userOrganization: this._userOrg.model.userOrganization,
      },
      invite,
    );
  }

  /**
   * Explains why addUserToOrg returned false for this invite. Only called
   * after a failed join, so the extra reads never sit on the success path.
   */
  async getInviteJoinFailureReason(
    id: string,
    orgId: string,
  ): Promise<InviteJoinFailureReason | null> {
    const inviteOwner = await this._user.model.user.findFirst({
      where: { inviteId: id },
      select: { id: true },
    });

    if (inviteOwner) {
      return 'invitation_already_used';
    }

    const organization = await this._organization.model.organization.findFirst({
      where: { id: orgId },
      select: {
        subscription: true,
        organizationDeletionIntent: {
          select: {
            id: true,
            vendorCanceledAt: true,
            updatedAt: true,
            canceledSubscriptionId: true,
            canceledSubscriptionProvider: true,
            canceledSubscriptionRef: true,
            canceledSubscriptionIdentifier: true,
          },
        },
      },
    });

    if (
      isOrganizationDeletionClaimActive(
        organization?.organizationDeletionIntent,
        new Date(),
        organization?.subscription
      )
    ) {
      return 'invitation_join_failed';
    }

    if (
      !(await this._seatAvailable(
        this._userOrg.model,
        orgId,
        organization?.subscription
      ))
    ) {
      return 'workspace_plan_requires_upgrade';
    }

    return null;
  }

  async createInvitedUser(
    body: Omit<CreateOrgUserDto, 'providerToken'> & { providerId?: string; name?: string; lastName?: string; emailVerified?: boolean },
    hasEmail: boolean,
    ip: string,
    userAgent: string,
    invite: { orgId: string; role: 'USER' | 'ADMIN'; id: string; roleId?: string },
  ) {
    const appRole = invite.roleId
      ? await this._resolveOrgRole(invite.orgId, invite.roleId)
      : await this._appRole.model.appRole.findFirst({
          where: { organizationId: null, key: invite.role === 'ADMIN' ? 'admin' : 'member', isSystem: true },
        });

    return this._transaction.model.$transaction(async (tx) => {
      // Same admission lock as addUserToOrg: a new invited account must not
      // commit a membership into an organization that account deletion is
      // erasing as its sole-member organization.
      await lockOrganizationForMembership(tx, invite.orgId);
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${invite.id}, 0))`;
      if (await hasActiveOrganizationDeletionClaim(tx, invite.orgId)) {
        throw new BadRequestException('Organization is being deleted');
      }
      await this._assertInviteOpen(tx, invite);

      const existingUser = await tx.user.findFirst({
        where: { email: body.email, providerName: body.provider },
        select: { id: true },
      });
      if (existingUser) {
        throw new BadRequestException('Email already exists');
      }

      const user = await tx.user.create({
        data: {
          activated: body.provider !== 'LOCAL' || !hasEmail,
          // Only an explicit provider assertion marks the address verified.
          emailVerified: body.emailVerified === true,
          email: body.email,
          password: body.password ? AuthService.hashPassword(body.password) : '',
          providerName: body.provider,
          providerId: body.providerId || null,
          inviteId: invite.id,
          ip,
          agent: userAgent,
          tosAcceptedAt: new Date(),
          tosVersion: TOS_VERSION,
          profile: {
            create: {
              name: body.name || null,
              lastName: body.lastName || null,
              preferredLanguage: body.preferredLanguage || null,
            },
          },
        },
        include: { profile: true },
      });
      const membership = await tx.userOrganization.create({
        data: {
          roleId: appRole?.id,
          userId: user.id,
          organizationId: invite.orgId,
        },
      });
      return { user, membership };
    });
  }

  async createOrgAndUser(
    body: Omit<CreateOrgUserDto, 'providerToken'> & { providerId?: string; name?: string; lastName?: string; emailVerified?: boolean },
    hasEmail: boolean,
    ip: string,
    userAgent: string,
    options: { enforceBootstrapLimit?: boolean } = {}
  ) {
    const ownerRole = await this._appRole.model.appRole.findFirst({
      where: { organizationId: null, key: 'owner', isSystem: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const data = {
      name: body.company,
      allowTrial: true,
      isTrailing: true,
      users: {
        create: {
          roleRef: ownerRole ? { connect: { id: ownerRole.id } } : undefined,
          user: {
            create: {
              activated: body.provider !== 'LOCAL' || !hasEmail,
              // Only an explicit provider assertion marks the address verified.
              emailVerified: body.emailVerified === true,
              email: body.email,
              password: body.password
                ? AuthService.hashPassword(body.password)
                : '',
              providerName: body.provider,
              providerId: body.providerId || null,
              ip,
              agent: userAgent,
              tosAcceptedAt: new Date(),
              tosVersion: TOS_VERSION,
              profile: {
                create: {
                  name: body.name || null,
                  lastName: body.lastName || null,
                  preferredLanguage: body.preferredLanguage || null,
                },
              },
            },
          },
        },
      },
      storageProviders: {
        create: {
          type: StorageProviderType.LOCAL,
          name: 'Local Storage',
        },
      },
    };
    const select = {
      id: true,
      users: {
        select: {
          user: {
            include: {
              profile: true,
            },
          },
        },
      },
    };
    const create = (client: Pick<PrismaService, 'organization'>) =>
      client.organization.create({ data, select });

    if (!options.enforceBootstrapLimit) {
      return create(this._organization.model);
    }

    return this._transaction.model.$transaction(async (tx) => {
      // Wait for any concurrent bootstrap transaction to commit before counting:
      // the second caller then sees the tenant created by the first and refuses.
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${FIRST_REGISTRATION_LOCK_KEY}))::text`;
      if ((await tx.organization.count()) > 0) {
        throw new Error('Registration is disabled');
      }
      return create(tx);
    });
  }

  getOrgByCustomerId(customerId: string, provider?: string) {
    return this._organization.model.organization.findFirst({
      where: {
        paymentId: customerId,
        ...(provider ? { paymentProvider: provider } : {}),
      },
    });
  }

  async setStreak(organizationId: string, type: 'start' | 'end') {
    try {
      await this._organization.model.organization.update({
        where: {
          id: organizationId,
          ...(type === 'start'
            ? {
                streakSince: null,
              }
            : {}),
        },
        data: {
          ...(type === 'end' ? { streakSince: null } : {}),
          ...(type === 'start' ? { streakSince: new Date() } : {}),
        },
      });
    } catch (err) {}
  }

  async createTeamUser(orgId: string, email: string, password: string, roleKey: string, roleId?: string) {
    // Resolve the role before creating the user so a rejected roleId does not
    // leave an orphaned user row behind.
    const appRole = roleId
      ? await this._resolveOrgRole(orgId, roleId)
      : await this._appRole.model.appRole.findFirst({
          where: { organizationId: null, key: roleKey, isSystem: true },
        });

    // Store the canonical form (trimmed + lowercase) so a typed case variant
    // cannot create a second LOCAL account for the same mailbox. The lookup is
    // case-insensitive too, because rows created before this normalization may
    // still carry mixed-case addresses. Prisma renders `equals` with
    // `mode: 'insensitive'` as `ILIKE`, so escape the LIKE metacharacters in
    // the lookup value; otherwise `%`/`_` in a typed address become wildcards
    // that probe other users' emails. The stored value stays unescaped. A
    // duplicate used to surface as a bare Prisma P2002 → 500 (POSTMILL-APP-X);
    // answer with an actionable 409.
    const normalizedEmail = email.trim().toLowerCase();
    const existing = await this._user.model.user.findFirst({
      where: {
        email: {
          equals: normalizedEmail.replace(/[\\%_]/g, '\\$&'),
          mode: 'insensitive',
        },
      },
    });
    if (existing) {
      throw new HttpException(
        'A user with this email already exists — use "Invite member" to add them to this team',
        HttpStatus.CONFLICT
      );
    }

    try {
      // The enabled-seat count, the seat admission decision, and the user +
      // membership writes must share one transaction: the entitlement guard ran
      // before this request reached the repository, so only a lock held across
      // the re-check can stop two concurrent creates from both taking the last
      // seat. Reuse the invite-redemption admission (KAN-1035) so direct
      // creation cannot race an invite acceptance for the same key.
      return await this._transaction.model.$transaction(async (tx) => {
        // Hold the per-organization lock even when billing is disabled so
        // account deletion cannot erase this org while a member is added.
        await lockOrganizationForMembership(tx, orgId);
        if (await hasActiveOrganizationDeletionClaim(tx, orgId)) {
          throw new BadRequestException('Organization is being deleted');
        }
        if (billingEnabled()) {
          const organization = await tx.organization.findFirst({
            where: { id: orgId },
            select: { subscription: true },
          });
          if (!(await this._seatAvailable(tx, orgId, organization?.subscription))) {
            throw new QuotaExceededException('team_members');
          }
        }

        const user = await tx.user.create({
          data: {
            email: normalizedEmail,
            password: AuthService.hashPassword(password),
            providerName: Provider.LOCAL,
            activated: true,
          },
        });

        await tx.userOrganization.create({
          data: {
            userId: user.id,
            organizationId: orgId,
            roleId: appRole?.id,
          },
        });

        return { id: user.id, email: user.email, role: appRole?.key ?? roleKey };
      });
    } catch (err: any) {
      // A duplicate that raced the pre-check gets the same clean 409. Anything
      // else (including the quota rejection) propagates after rollback, so a
      // rejected admission leaves neither an orphan user nor a membership.
      if (err?.code === 'P2002') {
        throw new HttpException(
          'A user with this email already exists — use "Invite member" to add them to this team',
          HttpStatus.CONFLICT
        );
      }
      throw err;
    }
  }

  // Tenant-guarded member profile: returns null when the user is not a member of
  // this org (the findFirst scope is the access check), so callers cannot look up
  // an arbitrary user across orgs.
  async getMemberProfile(orgId: string, userId: string) {
    return this._userOrg.model.userOrganization.findFirst({
      where: { organizationId: orgId, userId, disabled: false },
      select: {
        createdAt: true,
        roleRef: { select: { key: true, name: true } },
        user: {
          select: {
            id: true,
            profile: {
              select: {
                name: true,
                lastName: true,
                bio: true,
                avatarUrl: true,
                picture: { select: { path: true } },
              },
            },
          },
        },
      },
    });
  }

  async getTeam(orgId: string) {
    return this._organization.model.organization.findUnique({
      where: {
        id: orgId,
      },
      select: {
        users: {
          select: {
            disabled: true,
            roleId: true,
            user: {
              select: {
                activated: true,
                email: true,
                id: true,
                profile: {
                  select: {
                    name: true,
                    pictureId: true,
                    preferredLanguage: true,
                    timezone: true,
                  },
                },
              },
            },
            roleRef: {
              select: {
                key: true,
                isSystem: true,
              },
            },
          },
        },
      },
    });
  }

  getAllUsersOrgs(orgId: string) {
    return this._organization.model.organization.findUnique({
      where: {
        id: orgId,
      },
      select: {
        users: {
          select: {
            user: {
              select: {
                email: true,
                id: true,
                profile: {
                  select: {
                    name: true,
                  },
                },
              },
            },
          },
        },
      },
    });
  }

  async deleteTeamMember(orgId: string, userId: string) {
    // Revoke the member's personal API keys for this org in the same
    // transaction as the membership delete. Authentication already fails closed
    // without an enabled membership; revoking also stops the stale key row from
    // being revived if the user is re-invited later with a different role.
    // Removing a member must also retire every credential that acted for that
    // membership. OAuth authorizations and federation grants are separate rows
    // (not FK children of UserOrganization), so without this they outlive the
    // membership and the ex-member keeps org access until the token expires.
    // Fail-closed verification happens on every token use as well; this cleanup
    // makes sure a later re-join cannot resurrect an old credential.
    return this._transaction.model.$transaction(async (tx) => {
      await tx.oAuthAuthorization.deleteMany({
        where: { organizationId: orgId, userId },
      });
      await tx.federationGrant.deleteMany({
        where: { organizationId: orgId, userId },
      });
      await tx.apiKey.updateMany({
        where: { userId, organizationId: orgId, revokedAt: null },
        data: { revokedAt: new Date() },
      });

      // Lock and re-check inside the mutation transaction: the service-level
      // count is only an early rejection and can race another owner change.
      await lockOwnerMembershipChanges(tx, orgId);

      const membership = await tx.userOrganization.findFirst({
        where: { userId, organizationId: orgId },
        select: { roleId: true, disabled: true },
      });
      const ownerRoleIds = await getOwnerRoleIdsInTransaction(tx);
      if (
        membership &&
        membership.roleId &&
        ownerRoleIds.includes(membership.roleId) &&
        !membership.disabled
      ) {
        await assertAnotherEnabledOwnerRemains(tx, orgId);
      }

      // Digest queue rows belong to the membership, not the user: drop this
      // organization's queued items in the same transaction so a later re-invite
      // cannot deliver notifications that were queued before the removal
      // (KAN-1402). Other organizations' rows are untouched.
      await tx.notificationDigestQueue.deleteMany({
        where: { userId, organizationId: orgId },
      });
      await tx.notificationDigestDelivery.deleteMany({
        where: { userId, organizationId: orgId },
      });

      return tx.userOrganization.delete({
        where: {
          userId_organizationId: {
            userId,
            organizationId: orgId,
          },
        },
      });
    });
  }

  /**
   * Self-service leave: remove the caller's own membership, retire every
   * credential that acted for it (OAuth authorizations, federation grants,
   * active API keys), and drop the digest rows queued for this organization in
   * one transaction, under the shared owner lock so a concurrent
   * removal/demotion cannot leave the org ownerless. Other organizations' rows
   * and credentials are untouched (KAN-1566, KAN-2290).
   */
  async leaveOrganization(orgId: string, userId: string) {
    return this._transaction.model.$transaction(async (tx) => {
      await lockOwnerMembershipChanges(tx, orgId);

      const membership = await tx.userOrganization.findFirst({
        where: { userId, organizationId: orgId },
        select: { roleId: true, disabled: true },
      });
      if (!membership) {
        throw new NotFoundException('User is not part of this organization');
      }

      const ownerRoleIds = await getOwnerRoleIdsInTransaction(tx);
      if (
        membership.roleId &&
        ownerRoleIds.includes(membership.roleId) &&
        !membership.disabled
      ) {
        await assertAnotherEnabledOwnerRemains(tx, orgId);
      }

      // Same credential retirement as deleteTeamMember: a later re-invite must
      // not resurrect old org credentials that outlived the membership.
      await tx.oAuthAuthorization.deleteMany({
        where: { organizationId: orgId, userId },
      });
      await tx.federationGrant.deleteMany({
        where: { organizationId: orgId, userId },
      });
      await tx.apiKey.updateMany({
        where: { userId, organizationId: orgId, revokedAt: null },
        data: { revokedAt: new Date() },
      });

      await tx.notificationDigestQueue.deleteMany({
        where: { userId, organizationId: orgId },
      });
      await tx.notificationDigestDelivery.deleteMany({
        where: { userId, organizationId: orgId },
      });

      return tx.userOrganization.delete({
        where: {
          userId_organizationId: {
            userId,
            organizationId: orgId,
          },
        },
      });
    });
  }

  async changeTeamMemberRole(
    orgId: string,
    userId: string,
    role: 'USER' | 'ADMIN',
    roleId?: string,
  ) {
    const appRole = roleId
      ? await this._resolveOrgRole(orgId, roleId)
      : await this._appRole.model.appRole.findFirst({
          where: { organizationId: null, key: role === 'ADMIN' ? 'admin' : 'member', isSystem: true },
        });

    return this._transaction.model.$transaction(async (tx) => {
      // Same lock as every other owner-mutating path so the count below sees
      // any owner change that committed while this request was in flight.
      await lockOwnerMembershipChanges(tx, orgId);

      const membership = await tx.userOrganization.findFirst({
        where: { userId, organizationId: orgId },
        select: { roleId: true, disabled: true },
      });
      const ownerRoleIds = await getOwnerRoleIdsInTransaction(tx);
      if (
        membership &&
        membership.roleId &&
        ownerRoleIds.includes(membership.roleId) &&
        !membership.disabled &&
        !(appRole && ownerRoleIds.includes(appRole.id))
      ) {
        await assertAnotherEnabledOwnerRemains(tx, orgId);
      }

      return tx.userOrganization.update({
        where: {
          userId_organizationId: {
            userId,
            organizationId: orgId,
          },
        },
        data: { roleId: appRole?.id },
      });
    });
  }

  // F1: a caller-supplied roleId must resolve inside the org scope — a system
  // template role or a role owned by this org. An arbitrary cross-org (or
  // nonexistent) role id is rejected instead of silently trusted.
  private async _resolveOrgRole(orgId: string, roleId: string) {
    const role = await this._appRole.model.appRole.findFirst({
      where: {
        id: roleId,
        OR: [
          { organizationId: null, isSystem: true },
          { organizationId: orgId },
        ],
      },
    });
    if (!role) {
      throw new BadRequestException('Role not found in organization');
    }
    return role;
  }

  // Every system owner role id. Normal operation has one; reading all of them
  // keeps pruning consistent even if duplicate owner roles predate the
  // reconciliation migration, so an actual Owner is never disabled/pruned.
  async getOwnerRoleIds(): Promise<string[]> {
    const roles = await this._appRole.model.appRole.findMany({
      where: { organizationId: null, key: 'owner', isSystem: true },
      select: { id: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return roles.map((role) => role.id);
  }

  async disableOrEnableNonSuperAdminUsers(orgId: string, disable: boolean) {
    const ownerRoleIds = await this.getOwnerRoleIds();
    return this._userOrg.model.userOrganization.updateMany({
      where: {
        organizationId: orgId,
        roleId: {
          notIn: ownerRoleIds,
        },
      },
      data: {
        disabled: disable,
      },
    });
  }

  /**
   * Disable non-owner members past the requested seat limit.
   * `keep` is the total enabled seat allowance and includes every owner.
   * Owners are never disabled: the non-owner allowance is whatever remains
   * after the enabled owners. If the owners alone exceed `keep`, all owners
   * stay enabled, every non-owner is disabled, and the overage is logged so
   * an operator can reconcile the plan.
   */
  async disableExcessNonOwnerUsers(orgId: string, keep: number) {
    const ownerRoleIds = await this.getOwnerRoleIds();

    // Only enabled memberships consume seats; disabled rows must not hide an
    // active member from pruning or occupy a retention slot.
    const [enabledOwnerCount, members] = await Promise.all([
      this._userOrg.model.userOrganization.count({
        where: {
          organizationId: orgId,
          roleId: { in: ownerRoleIds },
          disabled: false,
        },
      }),
      this._userOrg.model.userOrganization.findMany({
        where: {
          organizationId: orgId,
          roleId: { notIn: ownerRoleIds },
          disabled: false,
        },
        orderBy: { createdAt: 'asc' },
        select: { id: true },
      }),
    ]);

    if (enabledOwnerCount > keep) {
      Logger.warn(
        `disableExcessNonOwnerUsers: org=${orgId} has ${enabledOwnerCount} enabled owners but the plan allows ${keep} seats; keeping all owners and disabling non-owners`,
        OrganizationRepository.name
      );
    }

    const nonOwnerSeats = Math.max(0, keep - enabledOwnerCount);
    const excess = members.slice(nonOwnerSeats);
    if (!excess.length) return;

    // Re-check the role and enabled state at write time. A member selected above
    // can be promoted to owner before this write runs; filtering on the current
    // role keeps a just-promoted owner enabled instead of trusting the stale read.
    await this._userOrg.model.userOrganization.updateMany({
      where: {
        id: { in: excess.map((m) => m.id) },
        organizationId: orgId,
        roleId: { notIn: ownerRoleIds },
        disabled: false,
      },
      data: { disabled: true },
    });
  }

  /**
   * Re-enable disabled non-owner members up to the plan's seat allowance.
   *
   * A downgrade disables excess members (`disableExcessNonOwnerUsers`); when a
   * later plan change raises the seat cap, those members would otherwise stay
   * locked out forever. Restore them oldest-first so an upgrade predictably
   * reverses the prune order. Owners always count against the allowance but are
   * never disabled by pruning, so only non-owner memberships are restored here.
   * The per-org membership lock serialises seat accounting with invites and
   * direct account creation.
   */
  async reEnableNonOwnerUsers(orgId: string, keep: number) {
    return this._transaction.model.$transaction(async (tx) => {
      await lockOrganizationForMembership(tx, orgId);

      // Only enabled memberships consume seats; owners count against `keep`
      // just like non-owners.
      const enabledCount = await tx.userOrganization.count({
        where: {
          organizationId: orgId,
          disabled: false,
        },
      });
      const freeSeats = Math.max(0, keep - enabledCount);
      if (!freeSeats) {
        return { count: 0 };
      }

      const ownerRoleIds = await getOwnerRoleIdsInTransaction(tx);
      const disabledMembers = await tx.userOrganization.findMany({
        where: {
          organizationId: orgId,
          roleId: { notIn: ownerRoleIds },
          disabled: true,
        },
        orderBy: { createdAt: 'asc' },
        select: { id: true },
      });
      if (!disabledMembers.length) {
        return { count: 0 };
      }

      const toEnable = disabledMembers.slice(0, freeSeats).map((m) => m.id);
      // Re-check role and disabled state at write time so a membership promoted
      // or enabled between the read and the write is not touched.
      return tx.userOrganization.updateMany({
        where: {
          id: { in: toEnable },
          organizationId: orgId,
          roleId: { notIn: ownerRoleIds },
          disabled: true,
        },
        data: { disabled: false },
      });
    });
  }

  /**
   * Re-enable one disabled membership after an owner-facing action. The seat
   * count and write share the per-org admission lock and re-run `_seatAvailable`
   * so concurrent invites/re-enables cannot both take the last seat. Re-enabling
   * an already-enabled membership is idempotent.
   */
  async reEnableTeamMember(orgId: string, userId: string) {
    return this._transaction.model.$transaction(async (tx) => {
      await lockOrganizationForMembership(tx, orgId);

      const membership = await tx.userOrganization.findUnique({
        where: {
          userId_organizationId: { userId, organizationId: orgId },
        },
      });
      if (!membership) {
        throw new NotFoundException('User is not part of this organization');
      }
      if (!membership.disabled) {
        return membership;
      }

      const organization = await tx.organization.findFirst({
        where: { id: orgId },
        select: { subscription: true },
      });
      if (!organization) {
        throw new NotFoundException('Organization not found');
      }
      if (
        !(await this._seatAvailable(
          tx,
          orgId,
          organization.subscription
        ))
      ) {
        throw new QuotaExceededException('team_members');
      }

      return tx.userOrganization.update({
        where: {
          userId_organizationId: { userId, organizationId: orgId },
        },
        data: { disabled: false },
      });
    });
  }

  getShortlinkPreference(orgId: string) {
    return this._organization.model.organization.findUnique({
      where: {
        id: orgId,
      },
      select: {
        shortlink: true,
      },
    });
  }

  updateShortlinkPreference(orgId: string, shortlink: ShortLinkPreference) {
    return this._organization.model.organization.update({
      where: {
        id: orgId,
      },
      data: {
        shortlink,
      },
    });
  }

  async markSetupCompleted(orgId: string) {
    return this._organization.model.organization.update({
      where: { id: orgId },
      data: { setupCompletedAt: new Date() },
    });
  }
}
