import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  BadRequestException,
  ConflictException,
  HttpException,
} from '@nestjs/common';
import { RolesService } from './roles.service';

interface MockRolesRepository {
  getRoles: ReturnType<typeof vi.fn>;
  getRole: ReturnType<typeof vi.fn>;
  getSystemRoleByKey: ReturnType<typeof vi.fn>;
  createRole: ReturnType<typeof vi.fn>;
  updateRole: ReturnType<typeof vi.fn>;
  deleteRole: ReturnType<typeof vi.fn>;
  assignRoleToMember: ReturnType<typeof vi.fn>;
  getPermissions: ReturnType<typeof vi.fn>;
  getMemberEffectivePermissions: ReturnType<typeof vi.fn>;
  getMemberRoleId: ReturnType<typeof vi.fn>;
  getOwnerRoleIds: ReturnType<typeof vi.fn>;
  countOwners: ReturnType<typeof vi.fn>;
}

const perm = (resource: string, action: string) => ({
  permission: { resource, action },
});

// Seeder-faithful role fixtures: owner holds ONLY `resource:manage` rows.
const ownerRole = {
  id: 'role-owner',
  key: 'owner',
  name: 'Owner',
  isSystem: true,
  permissions: [perm('posts', 'manage'), perm('billing', 'manage'), perm('organization', 'manage')],
};
const adminRole = {
  id: 'role-admin',
  key: 'admin',
  name: 'Admin',
  isSystem: true,
  permissions: [perm('posts', 'manage'), perm('posts', 'create'), perm('billing', 'read')],
};
const editorRole = {
  id: 'role-editor',
  key: 'editor',
  name: 'Editor',
  isSystem: true,
  permissions: [perm('posts', 'create'), perm('posts', 'read')],
};
const memberRole = {
  id: 'role-member',
  key: 'member',
  name: 'Member',
  isSystem: true,
  permissions: [perm('posts', 'create'), perm('posts', 'read')],
};
const viewerRole = {
  id: 'role-viewer',
  key: 'viewer',
  name: 'Viewer',
  isSystem: true,
  permissions: [perm('posts', 'read')],
};
const customBillingRole = {
  id: 'role-custom',
  key: 'billing-admin',
  name: 'Billing Admin',
  isSystem: false,
  permissions: [
    {
      permission: {
        id: 'p-billing-manage',
        resource: 'billing',
        action: 'manage',
      },
    },
  ],
};

const OWNER_EFF = {
  role: 'owner',
  isSystem: true,
  permissions: ['posts:manage', 'billing:manage', 'organization:manage'],
};
const ADMIN_EFF = {
  role: 'admin',
  isSystem: true,
  permissions: ['posts:manage', 'billing:read', 'organization:read'],
};

const ownerActor = { id: 'u-owner', isSuperAdmin: false } as never;
const adminActor = { id: 'u-admin', isSuperAdmin: false } as never;
const superAdminActor = { id: 'u-sa', isSuperAdmin: true } as never;

describe('RolesService', () => {
  let repository: MockRolesRepository;
  let service: RolesService;

  beforeEach(() => {
    repository = {
      getRoles: vi.fn(),
      getRole: vi.fn(),
      getSystemRoleByKey: vi.fn(),
      createRole: vi.fn(),
      updateRole: vi.fn(),
      deleteRole: vi.fn(),
      assignRoleToMember: vi.fn(),
      getPermissions: vi.fn(),
      getMemberEffectivePermissions: vi.fn(),
      getMemberRoleId: vi.fn(),
      getOwnerRoleIds: vi.fn(),
      countOwners: vi.fn(),
    };
    service = new RolesService(repository as never, { create: vi.fn() } as never);
    repository.getOwnerRoleIds.mockResolvedValue([]);
  });

  describe('getEffectivePermissions', () => {
    it('returns null when the user is not a member', async () => {
      repository.getMemberEffectivePermissions.mockResolvedValue(null);
      expect(await service.getEffectivePermissions('o1', 'u1')).toBeNull();
      expect(repository.getMemberEffectivePermissions).toHaveBeenCalledWith(
        'o1',
        'u1'
      );
    });

    it('resolves an enabled roleless membership to the seeded system member role', async () => {
      repository.getMemberEffectivePermissions.mockResolvedValue({
        id: 'uo1',
        roleId: null,
        roleRef: null,
      });
      repository.getSystemRoleByKey.mockResolvedValue(memberRole);

      expect(await service.getEffectivePermissions('o1', 'u1')).toEqual({
        role: 'member',
        isSystem: true,
        permissions: ['posts:create', 'posts:read'],
      });
      expect(repository.getSystemRoleByKey).toHaveBeenCalledWith('member');
    });

    it('returns null when a roleless membership has no seeded member role', async () => {
      repository.getMemberEffectivePermissions.mockResolvedValue({
        id: 'uo1',
        roleId: null,
        roleRef: null,
      });
      repository.getSystemRoleByKey.mockResolvedValue(null);

      expect(await service.getEffectivePermissions('o1', 'u1')).toBeNull();
    });

    it('fails closed when a membership carries a roleId but no role reference', async () => {
      repository.getMemberEffectivePermissions.mockResolvedValue({
        id: 'uo1',
        roleId: 'deleted-role',
        roleRef: null,
      });

      expect(await service.getEffectivePermissions('o1', 'u1')).toBeNull();
      expect(repository.getSystemRoleByKey).not.toHaveBeenCalled();
    });

    it('maps the role key and flattens resource:action permission strings', async () => {
      repository.getMemberEffectivePermissions.mockResolvedValue({
        id: 'uo1',
        roleRef: {
          key: 'editor',
          isSystem: false,
          permissions: [
            { permission: { resource: 'posts', action: 'manage' } },
            { permission: { resource: 'analytics', action: 'read' } },
          ],
        },
      });

      expect(await service.getEffectivePermissions('o1', 'u1')).toEqual({
        role: 'editor',
        isSystem: false,
        permissions: ['posts:manage', 'analytics:read'],
      });
    });
  });

  describe('canReadTeam', () => {
    it.each(['members:read', 'members:manage'])('allows %s', async (permission) => {
      repository.getMemberEffectivePermissions.mockResolvedValue({
        id: 'uo1',
        roleRef: { key: 'admin', permissions: [perm('members', permission.split(':')[1])] },
      });

      await expect(service.canReadTeam('o1', 'u1')).resolves.toBe(true);
    });

    it('denies members without members read access', async () => {
      repository.getMemberEffectivePermissions.mockResolvedValue({
        id: 'uo1',
        roleRef: { key: 'member', permissions: [perm('comments', 'read')] },
      });

      await expect(service.canReadTeam('o1', 'u1')).resolves.toBe(false);
    });

    it('denies a settings-only role that cannot read the team roster', async () => {
      repository.getMemberEffectivePermissions.mockResolvedValue({
        id: 'uo1',
        roleRef: { key: 'custom', permissions: [perm('settings', 'read')] },
      });

      await expect(service.canReadTeam('o1', 'u1')).resolves.toBe(false);
    });

    it('preserves the platform super-admin RBAC bypass', async () => {
      await expect(service.canReadTeam('o1', 'u1', true)).resolves.toBe(true);
      expect(repository.getMemberEffectivePermissions).not.toHaveBeenCalled();
    });
  });

  describe('createRole', () => {
    it.each(['owner', 'admin', 'editor', 'member', 'viewer'])(
      'rejects the reserved system key %s before writing',
      async (key) => {
        await expect(
          service.createRole('o1', ownerActor, {
            key,
            name: 'Custom',
            permissionIds: ['p1'],
          })
        ).rejects.toMatchObject({ status: 400 });
        expect(repository.createRole).not.toHaveBeenCalled();
      },
    );

    it('rejects an empty permission set', async () => {
      await expect(
        service.createRole('o1', ownerActor, {
          key: 'k',
          name: 'n',
          permissionIds: [],
        })
      ).rejects.toThrow(HttpException);
    });

    it('returns a conflict when the role key already exists', async () => {
      repository.getPermissions.mockResolvedValue([
        { id: 'p1', resource: 'posts', action: 'read' },
      ]);
      repository.getMemberEffectivePermissions.mockResolvedValue(
        membershipFromEff(OWNER_EFF)
      );
      repository.createRole.mockRejectedValue({ code: 'P2002' });

      const result = service.createRole('o1', ownerActor, {
        key: 'content-lead',
        name: 'Content Lead',
        permissionIds: ['p1'],
      });

      await expect(result).rejects.toBeInstanceOf(ConflictException);
      await expect(result).rejects.toMatchObject({
        status: 409,
        message: 'A role with this name already exists',
      });
    });

    it('creates each repeated permission id once', async () => {
      repository.getPermissions.mockResolvedValue([
        { id: 'p1', resource: 'posts', action: 'read' },
      ]);
      repository.getMemberEffectivePermissions.mockResolvedValue(
        membershipFromEff(OWNER_EFF)
      );
      repository.createRole.mockResolvedValue({ id: 'r1' });

      await service.createRole('o1', ownerActor, {
        key: 'content-lead',
        name: 'Content Lead',
        permissionIds: ['p1', 'p1'],
      });

      expect(repository.createRole).toHaveBeenCalledWith(
        'o1',
        expect.objectContaining({ permissionIds: ['p1'] })
      );
    });

    it('rejects unknown permission ids', async () => {
      repository.getPermissions.mockResolvedValue([{ id: 'p1' }]);
      await expect(
        service.createRole('o1', ownerActor, {
          key: 'k',
          name: 'n',
          permissionIds: ['p1', 'bogus'],
        })
      ).rejects.toThrow('Invalid permission IDs: bogus');
    });

    it('creates a role with permissions covered by an owner manage grant', async () => {
      repository.getPermissions.mockResolvedValue([
        { id: 'p1', resource: 'posts', action: 'read' },
      ]);
      repository.getMemberEffectivePermissions.mockResolvedValue(
        membershipFromEff(OWNER_EFF)
      );
      repository.createRole.mockResolvedValue({ id: 'r1' });
      expect(
        await service.createRole('o1', ownerActor, {
          key: 'k',
          name: 'n',
          permissionIds: ['p1'],
        })
      ).toEqual({ id: 'r1' });
    });

    it('rejects permissions beyond the actor ceiling', async () => {
      repository.getPermissions.mockResolvedValue([
        { id: 'p1', resource: 'posts', action: 'read' },
        { id: 'p2', resource: 'billing', action: 'manage' },
      ]);
      repository.getMemberEffectivePermissions.mockResolvedValue(
        membershipFromEff(ADMIN_EFF)
      );

      await expect(
        service.createRole('o1', adminActor, {
          key: 'k',
          name: 'n',
          permissionIds: ['p1', 'p2'],
        })
      ).rejects.toThrow('Cannot assign a role with permissions beyond your own');
      expect(repository.createRole).not.toHaveBeenCalled();
    });

    it('lets a superadmin create any valid role without an actor permission lookup', async () => {
      repository.getPermissions.mockResolvedValue([
        { id: 'p2', resource: 'billing', action: 'manage' },
      ]);
      repository.createRole.mockResolvedValue({ id: 'r1' });

      await expect(
        service.createRole('o1', superAdminActor, {
          key: 'k',
          name: 'n',
          permissionIds: ['p2'],
        })
      ).resolves.toEqual({ id: 'r1' });
      expect(repository.getMemberEffectivePermissions).not.toHaveBeenCalled();
    });

    it('normalizes each repeated permission id once', async () => {
      repository.getPermissions.mockResolvedValue([
        { id: 'p1', resource: 'posts', action: 'read' },
      ]);
      repository.getMemberEffectivePermissions.mockResolvedValue(
        membershipFromEff(OWNER_EFF)
      );
      repository.createRole.mockResolvedValue({ id: 'r1' });

      await service.createRole('o1', ownerActor, {
        key: 'k',
        name: 'n',
        permissionIds: ['p1', 'p1'],
      });

      expect(repository.createRole).toHaveBeenCalledWith('o1', {
        key: 'k',
        name: 'n',
        permissionIds: ['p1'],
      });
    });

    it('reports each invalid permission id once', async () => {
      repository.getPermissions.mockResolvedValue([{ id: 'p1' }]);

      await expect(
        service.createRole('o1', ownerActor, {
          key: 'k',
          name: 'n',
          permissionIds: ['bogus', 'bogus'],
        })
      ).rejects.toThrow(/^Invalid permission IDs: bogus$/);
    });
  });

  describe('updateRole', () => {
    it('returns null for an unknown role', async () => {
      repository.getRole.mockResolvedValue(null);
      expect(
        await service.updateRole('o1', ownerActor, 'r1', { name: 'x' })
      ).toBeNull();
    });

    it('refuses to modify system roles', async () => {
      repository.getRole.mockResolvedValue({ id: 'r1', isSystem: true });
      await expect(
        service.updateRole('o1', ownerActor, 'r1', { name: 'x' })
      ).rejects.toThrow('Cannot modify system roles');
    });

    it('rejects clearing all permissions', async () => {
      await expect(
        service.updateRole('o1', ownerActor, 'r1', { permissionIds: [] })
      ).rejects.toThrow(HttpException);
    });

    it('updates a custom role with permissions within the actor ceiling', async () => {
      repository.getPermissions.mockResolvedValue([
        { id: 'p1', resource: 'posts', action: 'read' },
      ]);
      repository.getRole.mockResolvedValue({
        id: 'r1',
        isSystem: false,
        permissions: [],
      });
      repository.getMemberEffectivePermissions.mockResolvedValue(
        membershipFromEff(OWNER_EFF)
      );
      repository.updateRole.mockResolvedValue({ id: 'r1', name: 'x' });
      expect(
        await service.updateRole('o1', ownerActor, 'r1', {
          name: 'x',
          permissionIds: ['p1'],
        })
      ).toEqual({ id: 'r1', name: 'x' });
    });

    it('updates each repeated permission id once', async () => {
      repository.getPermissions.mockResolvedValue([
        { id: 'p1', resource: 'posts', action: 'read' },
      ]);
      repository.getRole.mockResolvedValue({
        id: 'r1',
        isSystem: false,
        permissions: [],
      });
      repository.getMemberEffectivePermissions.mockResolvedValue(
        membershipFromEff(OWNER_EFF)
      );
      repository.updateRole.mockResolvedValue({ id: 'r1' });

      await service.updateRole('o1', ownerActor, 'r1', {
        permissionIds: ['p1', 'p1'],
      });

      expect(repository.updateRole).toHaveBeenCalledWith(
        'o1',
        'r1',
        expect.objectContaining({ permissionIds: ['p1'] })
      );
    });

    it('rejects adding permissions beyond the actor to an assigned custom role', async () => {
      repository.getPermissions.mockResolvedValue([
        { id: 'p1', resource: 'posts', action: 'read' },
        { id: 'p2', resource: 'organization', action: 'manage' },
      ]);
      repository.getRole.mockResolvedValue({
        id: 'r1',
        key: 'limited',
        name: 'Limited',
        isSystem: false,
        permissions: [
          {
            permission: { id: 'p1', resource: 'posts', action: 'read' },
          },
        ],
      });
      repository.getMemberEffectivePermissions.mockResolvedValue(
        membershipFromEff(ADMIN_EFF)
      );

      await expect(
        service.updateRole('o1', adminActor, 'r1', {
          permissionIds: ['p1', 'p2'],
        })
      ).rejects.toThrow('Cannot assign a role with permissions beyond your own');
      expect(repository.updateRole).not.toHaveBeenCalled();
    });

    it('lets an admin rename an owner-made role while retaining its permissions', async () => {
      repository.getPermissions.mockResolvedValue([
        {
          id: 'p-billing-manage',
          resource: 'billing',
          action: 'manage',
        },
      ]);
      repository.getRole.mockResolvedValue(customBillingRole);
      repository.getMemberEffectivePermissions.mockResolvedValue(
        membershipFromEff(ADMIN_EFF)
      );
      repository.updateRole.mockResolvedValue({
        ...customBillingRole,
        name: 'Renamed Billing Admin',
      });

      await expect(
        service.updateRole('o1', adminActor, customBillingRole.id, {
          name: 'Renamed Billing Admin',
          permissionIds: ['p-billing-manage'],
        })
      ).resolves.toEqual({
        ...customBillingRole,
        name: 'Renamed Billing Admin',
      });
      expect(repository.updateRole).toHaveBeenCalledWith(
        'o1',
        customBillingRole.id,
        {
          name: 'Renamed Billing Admin',
          permissionIds: ['p-billing-manage'],
        }
      );
    });

    it('rejects adding organization:delete to an owner-made role', async () => {
      repository.getPermissions.mockResolvedValue([
        {
          id: 'p-billing-manage',
          resource: 'billing',
          action: 'manage',
        },
        {
          id: 'p-organization-delete',
          resource: 'organization',
          action: 'delete',
        },
      ]);
      repository.getRole.mockResolvedValue(customBillingRole);
      repository.getMemberEffectivePermissions.mockResolvedValue(
        membershipFromEff(ADMIN_EFF)
      );

      await expect(
        service.updateRole('o1', adminActor, customBillingRole.id, {
          name: 'Renamed Billing Admin',
          permissionIds: ['p-billing-manage', 'p-organization-delete'],
        })
      ).rejects.toThrow('Cannot assign a role with permissions beyond your own');
      expect(repository.updateRole).not.toHaveBeenCalled();
    });

    it('updates role metadata without resolving actor permissions', async () => {
      repository.getRole.mockResolvedValue({ id: 'r1', isSystem: false });
      repository.updateRole.mockResolvedValue({ id: 'r1', name: 'x' });

      await expect(
        service.updateRole('o1', adminActor, 'r1', { name: 'x' })
      ).resolves.toEqual({ id: 'r1', name: 'x' });
      expect(repository.getMemberEffectivePermissions).not.toHaveBeenCalled();
    });
  });

  describe('deleteRole', () => {
    it('returns null for an unknown role', async () => {
      repository.getRole.mockResolvedValue(null);
      expect(await service.deleteRole('o1', 'r1')).toBeNull();
    });

    it('refuses to delete system roles', async () => {
      repository.getRole.mockResolvedValue({ id: 'r1', isSystem: true });
      await expect(service.deleteRole('o1', 'r1')).rejects.toThrow(
        'Cannot delete system roles'
      );
    });

    it('deletes custom roles', async () => {
      repository.getRole.mockResolvedValue({ id: 'r1', isSystem: false });
      repository.deleteRole.mockResolvedValue({ id: 'r1' });
      expect(await service.deleteRole('o1', 'r1')).toEqual({ id: 'r1' });
    });

    it('propagates the 409 when the role still has members', async () => {
      repository.getRole.mockResolvedValue({ id: 'r1', isSystem: false });
      repository.deleteRole.mockRejectedValue(
        new ConflictException(
          'Cannot delete a role that is assigned to 1 member. Reassign them to another role first.'
        )
      );

      await expect(service.deleteRole('o1', 'r1')).rejects.toMatchObject({
        status: 409,
        message:
          'Cannot delete a role that is assigned to 1 member. Reassign them to another role first.',
      });
    });
  });

  // The service reads the actor's effective permissions through the membership
  // row — build the membership shape the repository would return from the flat
  // { role, permissions } effective set.
  const membershipFromEff = (
    eff: { role: string; isSystem: boolean; permissions: string[] } | null
  ) =>
    eff === null
      ? null
      : {
          id: 'uo-actor',
          roleRef: {
            key: eff.role,
            isSystem: eff.isSystem,
            permissions: eff.permissions.map((p) => {
              const [resource, action] = p.split(':');
              return perm(resource, action);
            }),
          },
        };

  // getMemberRoleId is read for the target and, on an owner demotion, the actor.
  const memberRoles = (roles: Record<string, string>) =>
    repository.getMemberRoleId.mockImplementation(
      async (_orgId: string, userId: string) =>
        roles[userId] ? { roleId: roles[userId] } : null
    );

  describe('assignRoleToMember', () => {
    it('404s for an unknown role', async () => {
      repository.getRole.mockResolvedValue(null);
      await expect(
        service.assignRoleToMember('o1', ownerActor, 'u1', 'r1')
      ).rejects.toThrow('Role not found');
    });

    it('403s when the actor is not a member of the org', async () => {
      repository.getRole.mockResolvedValue(memberRole);
      repository.getMemberEffectivePermissions.mockResolvedValue(null);
      await expect(
        service.assignRoleToMember('o1', adminActor, 'u1', 'role-member')
      ).rejects.toThrow(HttpException);
      expect(repository.assignRoleToMember).not.toHaveBeenCalled();
    });

    // A1 regression: owner holds only the 18 `resource:manage` rows, so these
    // are all RED unless the subset check expands the manage wildcard.
    it.each([
      ['admin', adminRole],
      ['editor', editorRole],
      ['member', memberRole],
      ['viewer', viewerRole],
    ])('lets an owner assign the %s role', async (_key, role) => {
      repository.getRole.mockResolvedValue(role);
      repository.getMemberEffectivePermissions.mockResolvedValue(
        membershipFromEff(OWNER_EFF)
      );
      repository.getOwnerRoleIds.mockResolvedValue(['role-owner']);
      repository.getMemberRoleId.mockResolvedValue({ roleId: 'role-viewer' });
      repository.assignRoleToMember.mockResolvedValue({ id: 'uo1' });

      await expect(
        service.assignRoleToMember('o1', ownerActor, 'u-target', role.id)
      ).resolves.toEqual({ id: 'uo1' });
    });

    it.each([
      ['editor', editorRole],
      ['member', memberRole],
      ['viewer', viewerRole],
    ])('lets an admin assign the %s role', async (_key, role) => {
      repository.getRole.mockResolvedValue(role);
      repository.getMemberEffectivePermissions.mockResolvedValue(
        membershipFromEff(ADMIN_EFF)
      );
      repository.getOwnerRoleIds.mockResolvedValue(['role-owner']);
      repository.getMemberRoleId.mockResolvedValue({ roleId: 'role-viewer' });
      repository.assignRoleToMember.mockResolvedValue({ id: 'uo1' });

      await expect(
        service.assignRoleToMember('o1', adminActor, 'u-target', role.id)
      ).resolves.toEqual({ id: 'uo1' });
    });

    it('403s when an admin assigns the owner role', async () => {
      repository.getRole.mockResolvedValue(ownerRole);
      repository.getMemberEffectivePermissions.mockResolvedValue(
        membershipFromEff(ADMIN_EFF)
      );
      await expect(
        service.assignRoleToMember('o1', adminActor, 'u-target', 'role-owner')
      ).rejects.toThrow(
        'Cannot assign a role with permissions beyond your own'
      );
      expect(repository.assignRoleToMember).not.toHaveBeenCalled();
    });

    it('403s when an admin assigns a custom role holding billing:manage', async () => {
      repository.getRole.mockResolvedValue(customBillingRole);
      repository.getMemberEffectivePermissions.mockResolvedValue(
        membershipFromEff(ADMIN_EFF)
      );
      await expect(
        service.assignRoleToMember('o1', adminActor, 'u-target', 'role-custom')
      ).rejects.toThrow(
        'Cannot assign a role with permissions beyond your own'
      );
      expect(repository.assignRoleToMember).not.toHaveBeenCalled();
    });

    it('lets a superadmin assign any role without an actor permission lookup', async () => {
      repository.getRole.mockResolvedValue(ownerRole);
      repository.getOwnerRoleIds.mockResolvedValue(['role-owner']);
      repository.assignRoleToMember.mockResolvedValue({ id: 'uo1' });

      await expect(
        service.assignRoleToMember('o1', superAdminActor, 'u-target', 'role-owner')
      ).resolves.toEqual({ id: 'uo1' });
      expect(repository.getMemberEffectivePermissions).not.toHaveBeenCalled();
    });

    it('does not treat a custom owner key as authority to assign the system owner role', async () => {
      repository.getRole.mockResolvedValue(ownerRole);
      repository.getMemberEffectivePermissions.mockResolvedValue({
        id: 'uo-custom-owner',
        roleRef: {
          key: 'owner',
          isSystem: false,
          permissions: ownerRole.permissions,
        },
      });

      await expect(
        service.assignRoleToMember('o1', adminActor, 'u-target', 'role-owner')
      ).rejects.toThrow('Only an owner can assign the owner role');
      expect(repository.assignRoleToMember).not.toHaveBeenCalled();
    });

    it('403s when demoting the sole owner', async () => {
      repository.getRole.mockResolvedValue(adminRole);
      repository.getMemberEffectivePermissions.mockResolvedValue(
        membershipFromEff(OWNER_EFF)
      );
      repository.getOwnerRoleIds.mockResolvedValue(['role-owner']);
      repository.getMemberRoleId.mockResolvedValue({ roleId: 'role-owner' });
      repository.countOwners.mockResolvedValue(1);

      await expect(
        service.assignRoleToMember('o1', ownerActor, 'u-target', 'role-admin')
      ).rejects.toThrow('Cannot remove the last owner');
      expect(repository.assignRoleToMember).not.toHaveBeenCalled();
    });

    it('treats a duplicate system owner role as an owner for the last-owner guard', async () => {
      repository.getRole.mockResolvedValue(adminRole);
      repository.getMemberEffectivePermissions.mockResolvedValue(
        membershipFromEff(OWNER_EFF)
      );
      repository.getOwnerRoleIds.mockResolvedValue([
        'role-owner',
        'role-owner-legacy',
      ]);
      repository.getMemberRoleId.mockResolvedValue({
        roleId: 'role-owner-legacy',
      });
      repository.countOwners.mockResolvedValue(1);

      await expect(
        service.assignRoleToMember('o1', ownerActor, 'u-target', 'role-admin')
      ).rejects.toThrow('Cannot remove the last owner');
      expect(repository.assignRoleToMember).not.toHaveBeenCalled();
    });

    it('applies the last-owner guard even to a superadmin', async () => {
      repository.getRole.mockResolvedValue(adminRole);
      repository.getOwnerRoleIds.mockResolvedValue(['role-owner']);
      repository.getMemberRoleId.mockResolvedValue({ roleId: 'role-owner' });
      repository.countOwners.mockResolvedValue(1);

      await expect(
        service.assignRoleToMember('o1', superAdminActor, 'u-target', 'role-admin')
      ).rejects.toThrow('Cannot remove the last owner');
      expect(repository.assignRoleToMember).not.toHaveBeenCalled();
    });

    it('allows demoting an owner when another owner remains', async () => {
      repository.getRole.mockResolvedValue(adminRole);
      repository.getMemberEffectivePermissions.mockResolvedValue(
        membershipFromEff(OWNER_EFF)
      );
      repository.getOwnerRoleIds.mockResolvedValue(['role-owner']);
      repository.getMemberRoleId.mockResolvedValue({ roleId: 'role-owner' });
      repository.countOwners.mockResolvedValue(2);
      repository.assignRoleToMember.mockResolvedValue({ id: 'uo1' });

      await expect(
        service.assignRoleToMember('o1', ownerActor, 'u-target', 'role-admin')
      ).resolves.toEqual({ id: 'uo1' });
    });

    it('403s when a non-owner admin demotes another owner', async () => {
      repository.getRole.mockResolvedValue(adminRole);
      repository.getMemberEffectivePermissions.mockResolvedValue(
        membershipFromEff(ADMIN_EFF)
      );
      repository.getOwnerRoleIds.mockResolvedValue(['role-owner']);
      memberRoles({ 'u-target': 'role-owner', 'u-admin': 'role-admin' });
      repository.countOwners.mockResolvedValue(2);

      await expect(
        service.assignRoleToMember('o1', adminActor, 'u-target', 'role-admin')
      ).rejects.toThrow('Only an owner can change another owner');
      expect(repository.assignRoleToMember).not.toHaveBeenCalled();
    });

    it('403s when an admin holding a custom role keyed owner demotes another owner', async () => {
      repository.getRole.mockResolvedValue(adminRole);
      repository.getMemberEffectivePermissions.mockResolvedValue(
        membershipFromEff({ role: 'owner', permissions: ADMIN_EFF.permissions })
      );
      repository.getOwnerRoleIds.mockResolvedValue(['role-owner']);
      memberRoles({ 'u-target': 'role-owner', 'u-admin': 'role-custom-owner' });
      repository.countOwners.mockResolvedValue(2);

      await expect(
        service.assignRoleToMember('o1', adminActor, 'u-target', 'role-admin')
      ).rejects.toThrow('Only an owner can change another owner');
      expect(repository.assignRoleToMember).not.toHaveBeenCalled();
    });

    it('lets a non-owner superadmin demote another owner when another owner remains', async () => {
      repository.getRole.mockResolvedValue(adminRole);
      repository.getOwnerRoleIds.mockResolvedValue(['role-owner']);
      memberRoles({ 'u-target': 'role-owner' });
      repository.countOwners.mockResolvedValue(2);
      repository.assignRoleToMember.mockResolvedValue({ id: 'uo1' });

      await expect(
        service.assignRoleToMember('o1', superAdminActor, 'u-target', 'role-admin')
      ).resolves.toEqual({ id: 'uo1' });
      expect(repository.getMemberEffectivePermissions).not.toHaveBeenCalled();
    });

    it('lets a superadmin who is also an owner demote another owner', async () => {
      repository.getRole.mockResolvedValue(adminRole);
      repository.getOwnerRoleIds.mockResolvedValue(['role-owner']);
      repository.getMemberRoleId.mockResolvedValue({ roleId: 'role-owner' });
      repository.countOwners.mockResolvedValue(2);
      repository.getMemberEffectivePermissions.mockResolvedValue(
        membershipFromEff(OWNER_EFF)
      );
      repository.assignRoleToMember.mockResolvedValue({ id: 'uo1' });

      await expect(
        service.assignRoleToMember('o1', superAdminActor, 'u-target', 'role-admin')
      ).resolves.toEqual({ id: 'uo1' });
    });

    it('404s when the member is not part of the org', async () => {
      repository.getRole.mockResolvedValue(memberRole);
      repository.getOwnerRoleIds.mockResolvedValue(['role-owner']);
      repository.getMemberRoleId.mockResolvedValue({ roleId: 'role-viewer' });
      repository.assignRoleToMember.mockResolvedValue(null);
      await expect(
        service.assignRoleToMember('o1', superAdminActor, 'u1', 'role-member')
      ).rejects.toThrow('Member not found in organization');
    });
  });

  describe('assertCanAssignRole', () => {
    it('returns immediately for a superadmin without resolving the role', async () => {
      await expect(
        service.assertCanAssignRole('o1', superAdminActor, 'any-role')
      ).resolves.toBeUndefined();
      expect(repository.getRole).not.toHaveBeenCalled();
    });

    it('400s when the role does not resolve in the org scope', async () => {
      repository.getRole.mockResolvedValue(null);
      await expect(
        service.assertCanAssignRole('o1', adminActor, 'foreign-role')
      ).rejects.toThrow(BadRequestException);
      await expect(
        service.assertCanAssignRole('o1', adminActor, 'foreign-role')
      ).rejects.toThrow('Role not found in organization');
    });

    it('403s when an admin tries to assign the owner role', async () => {
      repository.getRole.mockResolvedValue(ownerRole);
      repository.getMemberEffectivePermissions.mockResolvedValue(
        membershipFromEff(ADMIN_EFF)
      );
      await expect(
        service.assertCanAssignRole('o1', adminActor, 'role-owner')
      ).rejects.toThrow(
        'Cannot assign a role with permissions beyond your own'
      );
    });

    it('resolves when the role is within the actor ceiling', async () => {
      repository.getRole.mockResolvedValue(editorRole);
      repository.getMemberEffectivePermissions.mockResolvedValue(
        membershipFromEff(OWNER_EFF)
      );
      await expect(
        service.assertCanAssignRole('o1', ownerActor, 'role-editor')
      ).resolves.toBeUndefined();
    });
  });

  describe('assertCanAssignRoleKey', () => {
    it('returns immediately for a superadmin without resolving the system role', async () => {
      await expect(
        service.assertCanAssignRoleKey('o1', superAdminActor, 'admin')
      ).resolves.toBeUndefined();
      expect(repository.getSystemRoleByKey).not.toHaveBeenCalled();
    });

    it('400s when the system role key does not resolve', async () => {
      repository.getSystemRoleByKey.mockResolvedValue(null);

      await expect(
        service.assertCanAssignRoleKey('o1', adminActor, 'admin')
      ).rejects.toThrow('Role not found in organization');
    });

    it('403s when a members:manage-only actor tries to assign the system Admin role', async () => {
      repository.getSystemRoleByKey.mockResolvedValue(adminRole);
      repository.getMemberEffectivePermissions.mockResolvedValue(
        membershipFromEff({
          role: 'members-manager',
          permissions: ['members:manage'],
        })
      );

      await expect(
        service.assertCanAssignRoleKey('o1', adminActor, 'admin')
      ).rejects.toThrow(
        'Cannot assign a role with permissions beyond your own'
      );
      expect(repository.getSystemRoleByKey).toHaveBeenCalledWith('admin');
    });

    it('lets an owner assign the system Admin role through the legacy path', async () => {
      repository.getSystemRoleByKey.mockResolvedValue(adminRole);
      repository.getMemberEffectivePermissions.mockResolvedValue(
        membershipFromEff(OWNER_EFF)
      );

      await expect(
        service.assertCanAssignRoleKey('o1', ownerActor, 'admin')
      ).resolves.toBeUndefined();
    });

    it('lets an admin assign the system Member role through the legacy path', async () => {
      repository.getSystemRoleByKey.mockResolvedValue(memberRole);
      repository.getMemberEffectivePermissions.mockResolvedValue(
        membershipFromEff(ADMIN_EFF)
      );

      await expect(
        service.assertCanAssignRoleKey('o1', adminActor, 'member')
      ).resolves.toBeUndefined();
    });
  });

  describe('countOwners', () => {
    it('passes through to the repository', async () => {
      repository.countOwners.mockResolvedValue(2);
      expect(await service.countOwners('o1')).toBe(2);
      expect(repository.countOwners).toHaveBeenCalledWith('o1');
    });
  });
});
