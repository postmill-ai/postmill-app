import {
  BadRequestException,
  ConflictException,
  Injectable,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { User } from '@prisma/client';
import { RolesRepository } from './roles.repository';
import { AuditService } from '@postmill-ai/nestjs-libraries/database/prisma/audit/audit.service';

export const RESERVED_SYSTEM_ROLE_KEYS = ['owner', 'admin', 'editor', 'member', 'viewer'] as const;

export function assertCustomRoleKey(key: string) {
  if ((RESERVED_SYSTEM_ROLE_KEYS as readonly string[]).includes(key)) {
    throw new BadRequestException('Role key is reserved for system roles');
  }
}

type RolePermissionRow = {
  permission: { id?: string; resource: string; action: string };
};
type AssignableRole = {
  key: string;
  isSystem: boolean;
  permissions: RolePermissionRow[];
};

@Injectable()
export class RolesService {
  private readonly _logger = new Logger(RolesService.name);
  constructor(
    private _repository: RolesRepository,
    private _audit: AuditService
  ) {}

  // Best-effort audit (B4): a logging failure must never break the role mutation.
  private async _audited(entry: {
    organizationId: string;
    action: string;
    entity: string;
    entityId?: string;
    entityName?: string;
    details?: string;
  }) {
    try {
      await this._audit.create(entry);
    } catch (err) {
      this._logger.warn(`Failed to audit ${entry.action}: ${(err as any)?.message}`);
    }
  }

  getRoles(orgId: string) {
    return this._repository.getRoles(orgId);
  }

  getRole(orgId: string, roleId: string) {
    return this._repository.getRole(orgId, roleId);
  }

  async createRole(
    orgId: string,
    actor: User,
    data: { key: string; name: string; description?: string; permissionIds: string[] },
  ) {
    assertCustomRoleKey(data.key);
    if (!data.permissionIds || data.permissionIds.length === 0) {
      throw new HttpException('At least one permission is required', HttpStatus.BAD_REQUEST);
    }

    // Repeated ids are valid client input for the same grant; normalize them
    // before validation and persistence instead of failing on the join-table
    // primary key.
    const permissionIds = [...new Set(data.permissionIds)];

    const permissions = await this._repository.getPermissions();
    const validIds = new Set(permissions.map((p) => p.id));
    const invalidIds = permissionIds.filter((id) => !validIds.has(id));
    if (invalidIds.length > 0) {
      throw new HttpException(
        `Invalid permission IDs: ${invalidIds.join(', ')}`,
        HttpStatus.BAD_REQUEST,
      );
    }

    await this.assertCanGrantPermissions(
      orgId,
      actor,
      permissions
        .filter((permission) => permissionIds.includes(permission.id))
        .map((permission) => ({ permission })),
    );

    const created = await this._repository
      .createRole(orgId, {
        ...data,
        permissionIds,
      })
      .catch((error: unknown) => {
        if ((error as { code?: string })?.code === 'P2002') {
          throw new ConflictException('A role with this name already exists');
        }
        throw error;
      });
    await this._audited({
      organizationId: orgId,
      action: 'role.create',
      entity: 'role',
      entityId: created?.id,
      entityName: data.name,
      details: JSON.stringify({ key: data.key, permissionIds }),
    });
    return created;
  }

  async updateRole(
    orgId: string,
    actor: User,
    roleId: string,
    data: { name?: string; description?: string; permissionIds?: string[] },
  ) {
    let role: Awaited<ReturnType<RolesRepository['getRole']>> | undefined;

    if (data.permissionIds !== undefined) {
      if (data.permissionIds.length === 0) {
        throw new HttpException('At least one permission is required', HttpStatus.BAD_REQUEST);
      }

      const permissions = await this._repository.getPermissions();
      const validIds = new Set(permissions.map((p) => p.id));
      const invalidIds = data.permissionIds.filter((id) => !validIds.has(id));
      if (invalidIds.length > 0) {
        throw new HttpException(
          `Invalid permission IDs: ${invalidIds.join(', ')}`,
          HttpStatus.BAD_REQUEST,
        );
      }

      role = await this._repository.getRole(orgId, roleId);
      if (!role) return null;
      if (role.isSystem) {
        throw new HttpException('Cannot modify system roles', HttpStatus.FORBIDDEN);
      }

      const currentPermissionIds = new Set(
        role.permissions.map((rolePermission) => rolePermission.permission.id),
      );
      await this.assertCanGrantPermissions(
        orgId,
        actor,
        permissions
          .filter(
            (permission) =>
              data.permissionIds!.includes(permission.id) &&
              !currentPermissionIds.has(permission.id),
          )
          .map((permission) => ({ permission })),
      );
    }

    role ??= await this._repository.getRole(orgId, roleId);
    if (!role) return null;
    if (role.isSystem) {
      throw new HttpException('Cannot modify system roles', HttpStatus.FORBIDDEN);
    }

    const updated = await this._repository.updateRole(orgId, roleId, {
      ...data,
      ...(data.permissionIds !== undefined && {
        permissionIds: [...new Set(data.permissionIds)],
      }),
    });
    await this._audited({
      organizationId: orgId,
      action: 'role.update',
      entity: 'role',
      entityId: roleId,
      entityName: data.name ?? role.name,
      details: JSON.stringify(data),
    });
    return updated;
  }

  async deleteRole(orgId: string, roleId: string) {
    const role = await this._repository.getRole(orgId, roleId);
    if (!role) return null;
    if (role.isSystem) {
      throw new HttpException('Cannot delete system roles', HttpStatus.FORBIDDEN);
    }

    const deleted = await this._repository.deleteRole(orgId, roleId);
    await this._audited({
      organizationId: orgId,
      action: 'role.delete',
      entity: 'role',
      entityId: roleId,
      entityName: role.name,
    });
    return deleted;
  }

  async assignRoleToMember(
    orgId: string,
    actor: User,
    targetUserId: string,
    roleId: string
  ) {
    const targetRole = await this._repository.getRole(orgId, roleId);
    if (!targetRole) {
      throw new HttpException('Role not found', HttpStatus.NOT_FOUND);
    }

    // Superadmins bypass the privilege ceiling (they already bypass
    // OrgRbacGuard) and the owner-role-change check, but never the
    // last-owner guard below.
    if (!actor.isSuperAdmin) {
      const actorEff = await this.getEffectivePermissions(orgId, actor.id);
      if (!actorEff) {
        throw new HttpException(
          'Not a member of this organization',
          HttpStatus.FORBIDDEN
        );
      }
      this._assertAssignableRole(targetRole, actorEff);
    }

    await this._assertOwnerRoleChangeAuthorized(
      orgId,
      actor,
      targetUserId,
      targetRole,
    );

    const result = await this._repository.assignRoleToMember(orgId, targetUserId, roleId);
    if (!result) {
      throw new HttpException('Member not found in organization', HttpStatus.NOT_FOUND);
    }

    await this._audited({
      organizationId: orgId,
      action: 'member.role.assign',
      entity: 'member',
      entityId: targetUserId,
      entityName: targetRole.name,
      details: JSON.stringify({ memberUserId: targetUserId, roleId, actorUserId: actor.id }),
    });
    return result;
  }

  /**
   * F1 — the shared role-assignment ceiling for team-user creation, invites
   * and the legacy role-change route: the actor may only assign a role whose
   * (manage-expanded) permission set is a subset of their own effective set.
   * Superadmins bypass. Throws 400 when the role does not resolve in the org.
   */
  async assertCanAssignRole(orgId: string, actor: User, roleId: string) {
    if (actor.isSuperAdmin) {
      return;
    }
    const targetRole = await this._repository.getRole(orgId, roleId);
    await this._assertActorCanAssignRole(orgId, actor, targetRole);
  }

  /**
   * F1 — the legacy USER/ADMIN role-string paths (direct creation and invites)
   * resolve to the seeded system template and go through the same ceiling as
   * an explicit roleId. Without this an actor with only `members:manage` could
   * mint a system Admin by omitting roleId.
   */
  async assertCanAssignRoleKey(
    orgId: string,
    actor: User,
    roleKey: 'admin' | 'member'
  ) {
    if (actor.isSuperAdmin) {
      return;
    }
    const targetRole = await this._repository.getSystemRoleByKey(roleKey);
    await this._assertActorCanAssignRole(orgId, actor, targetRole);
  }

  private async _assertActorCanAssignRole(
    orgId: string,
    actor: User,
    targetRole: AssignableRole | null
  ) {
    if (!targetRole) {
      throw new BadRequestException('Role not found in organization');
    }
    const actorEff = await this.getEffectivePermissions(orgId, actor.id);
    if (!actorEff) {
      throw new HttpException(
        'Not a member of this organization',
        HttpStatus.FORBIDDEN
      );
    }
    this._assertAssignableRole(targetRole, actorEff);
  }

  countOwners(orgId: string) {
    return this._repository.countOwners(orgId);
  }

  // Mirrors OrgRbacGuard's wildcard semantics: `resource:manage` implies all
  // five actions. Both sides of the subset check are expanded so an owner
  // holding only the 18 seeded `resource:manage` rows can still assign the
  // lower roles (without expansion an owner could assign nothing).
  private _expandManage(permissions: string[]): Set<string> {
    const expanded = new Set<string>();
    for (const permission of permissions) {
      expanded.add(permission);
      if (permission.endsWith(':manage')) {
        const resource = permission.slice(0, -':manage'.length);
        for (const action of ['create', 'read', 'update', 'delete', 'manage']) {
          expanded.add(`${resource}:${action}`);
        }
      }
    }
    return expanded;
  }

  async assertCanGrantPermissions(
    orgId: string,
    actor: User,
    permissions: RolePermissionRow[],
  ) {
    if (actor.isSuperAdmin) {
      return;
    }
    const actorEff = await this.getEffectivePermissions(orgId, actor.id);
    if (!actorEff) {
      throw new HttpException(
        'Not a member of this organization',
        HttpStatus.FORBIDDEN,
      );
    }
    this._assertAssignableRole(
      { key: 'custom', isSystem: false, permissions },
      actorEff,
    );
  }

  private _assertAssignableRole(
    targetRole: AssignableRole,
    actorEff: { role: string; isSystem: boolean; permissions: string[] }
  ) {
    const actorPerms = this._expandManage(actorEff.permissions);
    const targetPerms = this._expandManage(
      targetRole.permissions.map(
        (rp) => `${rp.permission.resource}:${rp.permission.action}`
      )
    );
    for (const permission of targetPerms) {
      if (!actorPerms.has(permission)) {
        throw new HttpException(
          'Cannot assign a role with permissions beyond your own',
          HttpStatus.FORBIDDEN
        );
      }
    }

    if (
      targetRole.isSystem &&
      targetRole.key === 'owner' &&
      (actorEff.role !== 'owner' || !actorEff.isSystem)
    ) {
      throw new HttpException(
        'Only an owner can assign the owner role',
        HttpStatus.FORBIDDEN
      );
    }
  }

  // Owner-sensitive role changes: when the target currently holds the system
  // owner role and the proposed role is not owner, only an actual owner (or a
  // superadmin, who bypasses RBAC) may proceed. The last-owner guard is
  // unconditional (applies even to a superadmin actor) and checked first so
  // stranding the org reports the stronger invariant. This count is the fast
  // path; the repository repeats it under a per-org lock so two concurrent
  // demotions cannot both observe the pre-mutation owner count.
  private async _assertOwnerRoleChangeAuthorized(
    orgId: string,
    actor: User,
    targetUserId: string,
    targetRole: { id: string; key?: string; isSystem?: boolean },
  ) {
    if (targetRole.isSystem && targetRole.key === 'owner') {
      return; // assigning the owner role can never strand the org
    }
    const membership = await this._repository.getMemberRoleId(orgId, targetUserId);
    if (!membership?.roleId) {
      return;
    }
    // Compare against every system owner role id: a duplicated owner template
    // role (pre-reconciliation) must not let a real Owner slip past the guard.
    const ownerRoleIds = await this._repository.getOwnerRoleIds();
    if (!ownerRoleIds.includes(membership.roleId)) {
      return;
    }
    const owners = await this._repository.countOwners(orgId);
    if (owners <= 1) {
      throw new HttpException(
        'Cannot remove the last owner',
        HttpStatus.FORBIDDEN
      );
    }
    if (actor.isSuperAdmin) {
      return;
    }
    // Compare the membership's role id with the system owner role, not the
    // role key: a custom org role may also carry the key 'owner'.
    const actorMembership = await this._repository.getMemberRoleId(orgId, actor.id);
    if (!actorMembership?.roleId || !ownerRoleIds.includes(actorMembership.roleId)) {
      throw new HttpException(
        "Only an owner can change another owner's role",
        HttpStatus.FORBIDDEN
      );
    }
  }

  getPermissions() {
    return this._repository.getPermissions();
  }

  /**
   * Resolves the acting member's effective permission set for an org —
   * the single resolution path shared by `OrgRbacGuard` and `GET /settings/roles/me`.
   * Returns null when the user is not an enabled member.
   *
   * Legacy roleless memberships (enabled row with roleId: null) keep the
   * pre-RBAC `member` behaviour by resolving to the seeded system Member role.
   * A membership with a dangling roleId or a missing system Member template
   * still fails closed.
   */
  async getEffectivePermissions(
    orgId: string,
    userId: string,
  ): Promise<{ role: string; isSystem: boolean; permissions: string[] } | null> {
    const membership = await this._repository.getMemberEffectivePermissions(
      orgId,
      userId,
    );
    if (!membership) {
      return null;
    }

    const role =
      membership.roleRef ??
      (membership.roleId == null
        ? await this._repository.getSystemRoleByKey('member')
        : null);
    if (!role) {
      return null;
    }

    return {
      role: role.key,
      isSystem: role.isSystem,
      permissions: role.permissions.map(
        (rp) => `${rp.permission.resource}:${rp.permission.action}`,
      ),
    };
  }

  async canReadTeam(orgId: string, userId: string, isSuperAdmin = false) {
    if (isSuperAdmin) return true;
    const effective = await this.getEffectivePermissions(orgId, userId);
    return !!effective?.permissions.some(
      (permission) => permission === 'members:read' || permission === 'members:manage'
    );
  }
}
