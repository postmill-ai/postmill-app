import {
  PrismaRepository,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { ConflictException, Injectable } from '@nestjs/common';
import {
  assertAnotherEnabledOwnerRemains,
  getOwnerRoleIdsInTransaction,
  lockOwnerMembershipChanges,
} from '@postmill-ai/nestjs-libraries/database/prisma/owner-membership.guard';
import { lockOrganizationForMembership } from '@postmill-ai/nestjs-libraries/database/prisma/organization-lock';

@Injectable()
export class RolesRepository {
  constructor(
    private _appRole: PrismaRepository<'appRole'>,
    private _permission: PrismaRepository<'permission'>,
    private _appRolePermission: PrismaRepository<'appRolePermission'>,
    private _userOrganization: PrismaRepository<'userOrganization'>,
    private _transaction: PrismaTransaction,
  ) {}

  getRoles(orgId: string) {
    return this._appRole.model.appRole.findMany({
      where: {
        OR: [
          { organizationId: null, isSystem: true },
          { organizationId: orgId },
        ],
      },
      include: {
        permissions: {
          include: { permission: true },
        },
      },
      orderBy: [{ isSystem: 'desc' }, { createdAt: 'asc' }],
    });
  }

  getRole(orgId: string, roleId: string) {
    return this._appRole.model.appRole.findFirst({
      where: {
        id: roleId,
        OR: [
          { organizationId: null, isSystem: true },
          { organizationId: orgId },
        ],
      },
      include: {
        permissions: {
          include: { permission: true },
        },
      },
    });
  }

  // Legacy creation/invite paths carry a USER/ADMIN string rather than a role
  // id. Resolve it to the seeded system template so the same assignment
  // ceiling can be applied before the role is persisted.
  getSystemRoleByKey(key: string) {
    return this._appRole.model.appRole.findFirst({
      where: { organizationId: null, key, isSystem: true },
      include: {
        permissions: {
          include: { permission: true },
        },
      },
    });
  }

  async createRole(
    orgId: string,
    data: { key: string; name: string; description?: string; permissionIds: string[] },
  ) {
    // De-duplicate here as well as in the service so a repeated id can never
    // trip the (roleId, permissionId) primary key, even for direct repository
    // callers.
    const permissionIds = [...new Set(data.permissionIds)];

    // Create the role and its grants in one transaction: if the grant insert
    // fails, the role insert must roll back instead of leaving a
    // permission-less role behind.
    const roleId = await this._transaction.model.$transaction(async (tx) => {
      const role = await tx.appRole.create({
        data: {
          organizationId: orgId,
          key: data.key,
          name: data.name,
          description: data.description,
          isSystem: false,
        },
      });

      if (permissionIds.length > 0) {
        await tx.appRolePermission.createMany({
          data: permissionIds.map((permissionId) => ({
            roleId: role.id,
            permissionId,
          })),
          skipDuplicates: true,
        });
      }

      return role.id;
    });

    return this.getRole(orgId, roleId);
  }

  async updateRole(
    orgId: string,
    roleId: string,
    data: { name?: string; description?: string; permissionIds?: string[] },
  ) {
    const role = await this._appRole.model.appRole.findFirst({
      where: { id: roleId, organizationId: orgId, isSystem: false },
    });
    if (!role) return null;

    if (data.name !== undefined || data.description !== undefined) {
      const { count } = await this._appRole.model.appRole.updateMany({
        where: { id: roleId, organizationId: orgId, isSystem: false },
        data: {
          ...(data.name !== undefined && { name: data.name }),
          ...(data.description !== undefined && { description: data.description }),
        },
      });
      if (count === 0) return null;
    }

    if (data.permissionIds !== undefined) {
      // Replace the join rows atomically: a failed insert must not leave the
      // role permission-less after the delete has committed. De-duplicate here
      // too so a repeated id can never trip the (roleId, permissionId) key.
      const permissionIds = [...new Set(data.permissionIds)];
      await this._transaction.model.$transaction(async (tx) => {
        await tx.appRolePermission.deleteMany({
          where: { roleId },
        });
        if (permissionIds.length > 0) {
          await tx.appRolePermission.createMany({
            data: permissionIds.map((permissionId) => ({
              roleId,
              permissionId,
            })),
            skipDuplicates: true,
          });
        }
      });
    }

    return this.getRole(orgId, roleId);
  }

  async deleteRole(orgId: string, roleId: string) {
    return this._transaction.model.$transaction(async (tx) => {
      // Membership admission and role assignment take these locks; hold both
      // while checking references and deleting so a member cannot be assigned
      // to the role between the check and the delete (the FK is ON DELETE SET
      // NULL, which would silently strip the member's role).
      await lockOrganizationForMembership(tx, orgId);
      await lockOwnerMembershipChanges(tx, orgId);

      const role = await tx.appRole.findFirst({
        where: { id: roleId, organizationId: orgId, isSystem: false },
      });
      if (!role) return null;

      const memberCount = await tx.userOrganization.count({
        where: { roleId },
      });
      if (memberCount > 0) {
        throw new ConflictException(
          `Cannot delete a role that is assigned to ${memberCount} member${
            memberCount === 1 ? '' : 's'
          }. Reassign them to another role first.`,
        );
      }

      const { count } = await tx.appRole.deleteMany({
        where: { id: roleId, organizationId: orgId, isSystem: false },
      });
      if (count === 0) return null;
      return { id: roleId };
    });
  }

  getMemberEffectivePermissions(orgId: string, userId: string) {
    return this._userOrganization.model.userOrganization.findFirst({
      where: { userId, organizationId: orgId, disabled: false },
      include: {
        roleRef: {
          include: {
            permissions: {
              include: { permission: true },
            },
          },
        },
      },
    });
  }

  getMemberRoleId(orgId: string, userId: string) {
    return this._userOrganization.model.userOrganization.findFirst({
      where: { userId, organizationId: orgId, disabled: false },
      select: { roleId: true },
    });
  }

  // All system owner roles. Normal operation has exactly one (migration
  // 20261212000000_reconcile_system_roles deduplicates legacy rows and a partial
  // unique index prevents new ones), but owner checks read every id so a
  // pre-reconciliation duplicate cannot hide an actual Owner from counting,
  // downgrade pruning, or the last-owner guard.
  async getOwnerRoleIds(): Promise<string[]> {
    const roles = await this._appRole.model.appRole.findMany({
      where: { organizationId: null, key: 'owner', isSystem: true },
      select: { id: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return roles.map((role) => role.id);
  }

  // Enabled members holding any system owner role — the input to the
  // last-owner guard (a zero-owner org is never valid). Filtering by the role
  // relation (rather than one role id) counts every enabled Owner even if
  // duplicate system roles predate reconciliation.
  async countOwners(orgId: string): Promise<number> {
    return this._userOrganization.model.userOrganization.count({
      where: {
        organizationId: orgId,
        disabled: false,
        roleRef: { organizationId: null, key: 'owner', isSystem: true },
      },
    });
  }

  async assignRoleToMember(orgId: string, userId: string, roleId: string) {
    return this._transaction.model.$transaction(async (tx) => {
      // The last-owner check and the write must share one lock and one
      // transaction; a standalone count can race another owner change.
      await lockOwnerMembershipChanges(tx, orgId);

      const membership = await tx.userOrganization.findFirst({
        where: { userId, organizationId: orgId },
        select: { roleId: true, disabled: true },
      });
      if (!membership) return null;

      const ownerRoleIds = await getOwnerRoleIdsInTransaction(tx);
      if (
        membership.roleId &&
        ownerRoleIds.includes(membership.roleId) &&
        !membership.disabled &&
        !ownerRoleIds.includes(roleId)
      ) {
        await assertAnotherEnabledOwnerRemains(tx, orgId);
      }

      return tx.userOrganization.update({
        where: { userId_organizationId: { userId, organizationId: orgId } },
        data: { roleId },
      });
    });
  }

  getPermissions() {
    return this._permission.model.permission.findMany({
      orderBy: [{ resource: 'asc' }, { action: 'asc' }],
    });
  }
}
