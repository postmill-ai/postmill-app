import { CreateOrgUserDto } from '@postmill-ai/nestjs-libraries/dtos/auth/create.org.user.dto';
import {
  BadRequestException,
  ForbiddenException,
  forwardRef,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  InviteJoinFailureReason,
  OrganizationRepository,
} from '@postmill-ai/nestjs-libraries/database/prisma/organizations/organization.repository';
import { NotificationService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification.service';
import { OrgAiSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/ai-settings/org-ai-settings.service';
import { RolesService } from '@postmill-ai/nestjs-libraries/database/prisma/roles/roles.service';
import { AddTeamMemberDto } from '@postmill-ai/nestjs-libraries/dtos/settings/add.team.member.dto';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import dayjs from 'dayjs';
import { makeId } from '@postmill-ai/nestjs-libraries/services/make.is';
import { Organization, ShortLinkPreference, User } from '@prisma/client';
import { AutopostService } from '@postmill-ai/nestjs-libraries/database/prisma/autopost/autopost.service';

export type { InviteJoinFailureReason };

// The org attached to the request carries the caller's membership row
// (see org.from.request decorator) — surface just the roleId we read here.
type OrganizationWithMembership = Organization & {
  users?: { roleId: string | null }[];
};

@Injectable()
export class OrganizationService {
  constructor(
    private _organizationRepository: OrganizationRepository,
    private _notificationsService: NotificationService,
    @Inject(forwardRef(() => OrgAiSettingsService))
    private _orgAiSettingsService: OrgAiSettingsService,
    private _rolesService: RolesService
  ) {}
  async createOrgAndUser(
    body: Omit<CreateOrgUserDto, 'providerToken'> & { providerId?: string },
    ip: string,
    userAgent: string,
    options: { enforceBootstrapLimit?: boolean } = {}
  ) {
    return this._organizationRepository.createOrgAndUser(
      { ...body, name: body.name, lastName: body.lastName },
      this._notificationsService.hasEmailProvider(),
      ip,
      userAgent,
      options
    );
  }

  async createInvitedUser(
    body: Omit<CreateOrgUserDto, 'providerToken'> & { providerId?: string; name?: string; lastName?: string },
    ip: string,
    userAgent: string,
    invite: { orgId: string; role: 'USER' | 'ADMIN'; id: string; roleId?: string },
  ) {
    return this._organizationRepository.createInvitedUser(
      body,
      this._notificationsService.hasEmailProvider(),
      ip,
      userAgent,
      invite,
    );
  }

  assertInviteUsable(invite: {
    orgId: string;
    role: 'USER' | 'ADMIN';
    id: string;
    roleId?: string;
  }) {
    return this._organizationRepository.assertInviteUsable(invite);
  }

  async getCount() {
    return this._organizationRepository.getCount();
  }

  async getAllIds() {
    return this._organizationRepository.getAllIds();
  }

  async createMaxUser(id: string, name: string, saasName: string, email: string) {
    return this._organizationRepository.createMaxUser(id, name, saasName, email);
  }

  addUserToOrg(
    userId: string,
    id: string,
    orgId: string,
    role: 'USER' | 'ADMIN',
    roleId?: string,
  ) {
    return this._organizationRepository.addUserToOrg(userId, id, orgId, role, roleId);
  }

  getInviteJoinFailureReason(
    id: string,
    orgId: string,
  ): Promise<InviteJoinFailureReason | null> {
    return this._organizationRepository.getInviteJoinFailureReason(id, orgId);
  }

  getOrgById(id: string) {
    return this._organizationRepository.getOrgById(id);
  }

  getPauseState(id: string) {
    return this._organizationRepository.getPauseState(id);
  }

  pause(id: string, userId: string, pausedAt: Date) {
    return this._organizationRepository.pause(id, userId, pausedAt);
  }

  resume(id: string, pausedAt: Date) {
    return this._organizationRepository.resume(id, pausedAt);
  }

  claimResumeDispatch(
    id: string,
    pausedAt: Date,
    pendingAt: Date | null,
    claimedAt: Date | null
  ) {
    return this._organizationRepository.claimResumeDispatch(
      id,
      pausedAt,
      pendingAt,
      claimedAt
    );
  }

  completeResumeDispatch(id: string, pendingAt: Date, claimedAt: Date) {
    return this._organizationRepository.completeResumeDispatch(
      id,
      pendingAt,
      claimedAt
    );
  }

  releaseResumeDispatch(id: string, claimedAt: Date) {
    return this._organizationRepository.releaseResumeDispatch(id, claimedAt);
  }

  getUserOrg(id: string) {
    return this._organizationRepository.getUserOrg(id);
  }

  getOrgsByUserId(userId: string) {
    return this._organizationRepository.getOrgsByUserId(userId);
  }

  getTeam(orgId: string) {
    return this._organizationRepository.getTeam(orgId);
  }

  getMemberProfile(orgId: string, userId: string) {
    return this._organizationRepository.getMemberProfile(orgId, userId);
  }

  async createTeamUser(orgId: string, actor: User, email: string, password: string, userRole: string, roleId?: string) {
    const roleKey = userRole === 'ADMIN' ? 'admin' : 'member';
    if (roleId) {
      // F1: the creator may only assign a role within their own permissions.
      await this._rolesService.assertCanAssignRole(orgId, actor, roleId);
    } else {
      // Legacy role-string path: resolve USER/ADMIN to the seeded system role
      // and apply the same ceiling, otherwise ADMIN skips the check entirely.
      await this._rolesService.assertCanAssignRoleKey(orgId, actor, roleKey);
    }
    return this._organizationRepository.createTeamUser(orgId, email, password, roleKey, roleId);
  }

  async setStreak(organizationId: string, type: 'start' | 'end') {
    return this._organizationRepository.setStreak(organizationId, type);
  }

  getOrgByCustomerId(customerId: string, provider?: string) {
    return this._organizationRepository.getOrgByCustomerId(customerId, provider);
  }

  async inviteTeamMember(orgId: string, actor: User, body: AddTeamMemberDto) {
    if (body.roleId) {
      // F1: the roleId rides the signed invite JWT unchanged into addUserToOrg,
      // so the inviter's ceiling is enforced here, at signing time.
      await this._rolesService.assertCanAssignRole(orgId, actor, body.roleId);
    } else {
      // The legacy role string rides the same JWT; resolve it to the system
      // template and enforce the identical ceiling before signing.
      const roleKey = body.role === 'ADMIN' ? 'admin' : 'member';
      await this._rolesService.assertCanAssignRoleKey(orgId, actor, roleKey);
    }
    const timeLimit = dayjs().add(1, 'hour').format('YYYY-MM-DD HH:mm:ss');
    const id = makeId(5);
    const url =
      process.env.FRONTEND_URL +
      `/?org=${AuthService.signJWT({ ...body, orgId, timeLimit, id })}`;
    if (body.sendEmail) {
      await this._notificationsService.sendEmail(
        body.email,
        'You have been invited to join an organization',
        `You have been invited to join an organization. Click <a href="${url}">here</a> to join.<br />The link will expire in 1 hour.`
      );
    }
    return { url };
  }

  async deleteTeamMember(org: Organization, userId: string, actorId: string) {
    // Self-removal is not a team-management action, so clearing a bulk selection
    // can never delete the caller — or, for an owner, the last owner. There is
    // no self-service leave flow: another member with members:manage removes
    // you, or you delete your account (DELETE /user/me).
    if (actorId === userId) {
      throw new ForbiddenException('You cannot remove your own membership');
    }

    const userOrgs = await this._organizationRepository.getOrgsByUserId(userId);
    const findOrgToDelete = userOrgs.find((orgUser) => orgUser.id === org.id);
    if (!findOrgToDelete) {
      throw new NotFoundException('User is not part of this organization');
    }

    const myRole = (org as OrganizationWithMembership).users?.[0]?.roleId;
    const userRole = findOrgToDelete.users?.[0]?.roleId;
    const ownerRoleIds = await this._organizationRepository.getOwnerRoleIds();
    const isOwner = (id: string | null | undefined) =>
      !!id && ownerRoleIds.includes(id);
    const myLevel = isOwner(myRole) ? 2 : myRole ? 1 : 0;
    const userLevel = isOwner(userRole) ? 2 : userRole ? 1 : 0;

    if (myLevel < userLevel) {
      throw new ForbiddenException('You do not have permission to delete this user');
    }

    // F1: removing the last enabled owner strands the org — rejected
    // unconditionally, even for a superadmin caller. The repository repeats
    // this check under a per-org lock so concurrent removals cannot race it.
    if (isOwner(userRole)) {
      const owners = await this._rolesService.countOwners(org.id);
      if (owners <= 1) {
        throw new HttpException(
          'Cannot remove the last owner',
          HttpStatus.FORBIDDEN
        );
      }
    }

    return this._organizationRepository.deleteTeamMember(org.id, userId);
  }

  /**
   * Self-service leave (KAN-1566). Unlike `deleteTeamMember`, this is not an
   * admin action: the caller removes only their own membership. The last
   * enabled owner still cannot leave (that would strand the organization);
   * the repository repeats the check under the per-org owner lock.
   */
  async leaveOrganization(org: Organization, actor: User) {
    const userOrgs = await this._organizationRepository.getOrgsByUserId(actor.id);
    const membership = userOrgs.find((userOrg) => userOrg.id === org.id);
    if (!membership) {
      throw new NotFoundException('User is not part of this organization');
    }

    const myRole = membership.users?.[0]?.roleId;
    const ownerRoleIds = await this._organizationRepository.getOwnerRoleIds();
    const isOwner = (id: string | null | undefined) =>
      !!id && ownerRoleIds.includes(id);
    if (isOwner(myRole)) {
      const owners = await this._rolesService.countOwners(org.id);
      if (owners <= 1) {
        throw new HttpException(
          'Cannot leave as the last owner',
          HttpStatus.FORBIDDEN
        );
      }
    }

    await this._organizationRepository.leaveOrganization(org.id, actor.id);

    // The session cookie's `showorg` points at the org we just left. Switch to
    // the first remaining active org, or none when this was the last one.
    const nextOrg = userOrgs.find(
      (userOrg) =>
        userOrg.id !== org.id && !userOrg.users?.[0]?.disabled
    );

    return { nextOrgId: nextOrg?.id ?? null };
  }

  async changeTeamMemberRole(
    org: Organization,
    actor: User,
    userId: string,
    role: 'USER' | 'ADMIN',
    roleId?: string,
  ) {
    const userOrgs = await this._organizationRepository.getOrgsByUserId(userId);
    const findOrg = userOrgs.find((orgUser) => orgUser.id === org.id);
    if (!findOrg) {
      throw new NotFoundException('User is not part of this organization');
    }

    const myRole = (org as OrganizationWithMembership).users?.[0]?.roleId;
    const userRole = findOrg.users?.[0]?.roleId;
    const ownerRoleIds = await this._organizationRepository.getOwnerRoleIds();
    const isOwner = (id: string | null | undefined) =>
      !!id && ownerRoleIds.includes(id);

    if (roleId) {
      // F1: an explicit roleId goes through the permission-subset ceiling —
      // the legacy level math below never sees it (it derived the target level
      // from the 'USER'/'ADMIN' string only, so role:'USER' + roleId:<owner>
      // used to sail through).
      await this._rolesService.assertCanAssignRole(org.id, actor, roleId);
    } else {
      // Pure legacy role-string path: keep the level guard, with the target
      // level derived from the resolved role key, not the raw string.
      const myLevel = isOwner(myRole) ? 2 : myRole ? 1 : 0;
      const userLevel = isOwner(userRole) ? 2 : userRole ? 1 : 0;
      const targetKey = role === 'ADMIN' ? 'admin' : 'member';
      const targetLevel = targetKey === 'admin' ? 1 : 0;

      // Only act on members strictly below you, and never promote above your own level.
      if (myLevel <= userLevel || myLevel <= targetLevel) {
        throw new HttpException(
          'You do not have permission to change this user role',
          HttpStatus.FORBIDDEN
        );
      }
    }

    // F1: demoting the last enabled owner strands the org — unconditional.
    // The repository repeats this check under a per-org lock so concurrent
    // demotions cannot both observe the pre-mutation owner count.
    const newRoleIsOwner = roleId ? isOwner(roleId) : false;
    if (isOwner(userRole) && !newRoleIsOwner) {
      const owners = await this._rolesService.countOwners(org.id);
      if (owners <= 1) {
        throw new HttpException(
          'Cannot remove the last owner',
          HttpStatus.FORBIDDEN
        );
      }

      // Only an actual owner (or a superadmin) may change another owner's
      // role. The pure legacy path already enforces this through its level
      // guard; an explicit roleId must apply the same actor-versus-target rule.
      if (roleId && !actor.isSuperAdmin && !isOwner(myRole)) {
        throw new HttpException(
          "Only an owner can change another owner's role",
          HttpStatus.FORBIDDEN
        );
      }
    }

    return this._organizationRepository.changeTeamMemberRole(
      org.id,
      userId,
      role,
      roleId,
    );
  }

  disableOrEnableNonSuperAdminUsers(orgId: string, disable: boolean) {
    return this._organizationRepository.disableOrEnableNonSuperAdminUsers(
      orgId,
      disable
    );
  }

  disableExcessNonOwnerUsers(orgId: string, keep: number) {
    return this._organizationRepository.disableExcessNonOwnerUsers(orgId, keep);
  }

  reEnableNonOwnerUsers(orgId: string, keep: number) {
    return this._organizationRepository.reEnableNonOwnerUsers(orgId, keep);
  }

  /**
   * Re-enable a disabled team member. Applies the same actor-versus-target
   * role ceiling as member removal so an admin cannot re-enable an owner role.
   */
  async reEnableTeamMember(org: Organization, actor: User, userId: string) {
    const userOrgs = await this._organizationRepository.getOrgsByUserId(userId);
    const findOrg = userOrgs.find((orgUser) => orgUser.id === org.id);
    if (!findOrg) {
      throw new NotFoundException('User is not part of this organization');
    }

    const myRole = (org as OrganizationWithMembership).users?.[0]?.roleId;
    const userRole = findOrg.users?.[0]?.roleId;
    const ownerRoleIds = await this._organizationRepository.getOwnerRoleIds();
    const isOwner = (id: string | null | undefined) =>
      !!id && ownerRoleIds.includes(id);
    const myLevel = isOwner(myRole) ? 2 : myRole ? 1 : 0;
    const userLevel = isOwner(userRole) ? 2 : userRole ? 1 : 0;
    if (!actor.isSuperAdmin && myLevel < userLevel) {
      throw new ForbiddenException(
        'You do not have permission to re-enable this user'
      );
    }

    return this._organizationRepository.reEnableTeamMember(org.id, userId);
  }

  getShortlinkPreference(orgId: string) {
    return this._organizationRepository.getShortlinkPreference(orgId);
  }

  updateShortlinkPreference(orgId: string, shortlink: ShortLinkPreference) {
    return this._organizationRepository.updateShortlinkPreference(
      orgId,
      shortlink
    );
  }

  getImpersonateUser(name: string) {
    return this._organizationRepository.getImpersonateUser(name);
  }

  async completeSetup(orgId: string) {
    const activeProvider = await this._orgAiSettingsService.getActiveProvider(orgId);
    if (!activeProvider) {
      throw new BadRequestException('An active LLM provider is required before completing setup.');
    }
    return this._organizationRepository.markSetupCompleted(orgId);
  }
}
