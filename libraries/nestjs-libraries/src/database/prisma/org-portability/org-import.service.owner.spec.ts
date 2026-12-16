import { HttpException, HttpStatus } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';

vi.mock('./org-import-archive', async (importOriginal) => ({
  ...(await importOriginal()),
  readOrgDomainRows: vi.fn(async () => []),
}));

import { readOrgDomainRows } from './org-import-archive';
import { OrgImportService } from './org-import.service';

const makeService = (owner: any) => {
  const repository = {
    systemRoles: vi.fn(async () => [
      { id: 'system-admin', key: 'admin' },
      { id: 'system-member', key: 'member' },
    ]),
    permissions: vi.fn(async () => []),
    organizationOwner: vi.fn(async () => owner),
    defaultLocalProvider: vi.fn(async () => null),
    createManyModel: vi.fn(async () => ({ count: 1 })),
  };
  const organizations = { inviteTeamMember: vi.fn(async () => ({ url: 'https://example.test/invite' })) };
  const roles = {
    assertCanAssignRole: vi.fn(async () => undefined),
    assertCanGrantPermissions: vi.fn(async () => undefined),
  };
  return {
    service: new OrgImportService(
      {} as any,
      repository as any,
      {} as any,
      {} as any,
      {} as any,
      organizations as any,
      roles as any,
      {} as any,
      {} as any,
    ),
    repository,
    organizations,
    roles,
  };
};

const extraction = { manifest: { schema: 'postmill.org-export.v1.1', assets: {} } } as any;

const destinationOwner = {
  userId: 'destination-owner',
  user: { email: 'Owner@Example.com' },
};

describe('OrgImportService destination ownership', () => {
  it('maps imported authorship to the destination owner when an admin runs the import', async () => {
    const { service, repository } = makeService(destinationOwner);

    const maps = await (service as any)._initialMaps({} as any, 'org-1', extraction, {});

    expect(repository.organizationOwner).toHaveBeenCalledWith({}, 'org-1');
    expect(maps).toMatchObject({
      ownerId: 'destination-owner',
      ownerEmail: 'owner@example.com',
    });
  });

  it('refuses to import when the destination organization has no owner', async () => {
    const { service } = makeService(null);

    await expect((service as any)._initialMaps({} as any, 'org-1', extraction, {}))
      .rejects.toThrow('Destination organization owner not found.');
  });
});

describe('OrgImportService invitation authority', () => {
  const archiveWithManageRole = {
    manifest: { schema: 'postmill.org-export.v1.1', assets: {} },
  } as any;

  const mockArchive = (manageRoleOnly = true) => {
    vi.mocked(readOrgDomainRows).mockImplementation(async (_extraction, domain) => {
      if (domain === 'customRoles') {
        return [{
          id: 'source-manage-role',
          key: 'manage',
          name: 'Organization manager',
          permissions: [{ permission: { resource: 'organization', action: 'manage' } }],
        }];
      }
      if (domain === 'members') {
        return [{
          userId: 'source-member',
          roleId: manageRoleOnly ? 'source-manage-role' : null,
          roleRef: manageRoleOnly ? null : { key: 'member' },
          user: { email: 'member@example.test' },
        }];
      }
      return [];
    });
  };

  it('skips and reports an archive role the importing admin cannot assign', async () => {
    mockArchive();
    const { service, organizations, roles } = makeService(destinationOwner);
    roles.assertCanAssignRole.mockRejectedValue(new Error('Permission out of actor scope'));

    const maps = await (service as any)._initialMaps({} as any, 'org-1', archiveWithManageRole, {});
    const invites = await (service as any)._mapMembers(archiveWithManageRole, maps);
    const report = await (service as any)._sendInvitations('org-1', 'importing-admin', invites);

    expect(organizations.inviteTeamMember).not.toHaveBeenCalled();
    expect(report).toEqual({
      sent: 0,
      skipped: [{
        email: 'member@example.test',
        roleId: maps.roles.get('source-manage-role'),
        reason: expect.stringContaining('Role is not assignable by the importer'),
      }],
    });
  });

  it('issues an assignable invitation as the importing user, not the destination owner', async () => {
    mockArchive(false);
    const { service, organizations, roles } = makeService(destinationOwner);

    const maps = await (service as any)._initialMaps({} as any, 'org-1', archiveWithManageRole, {});
    const invites = await (service as any)._mapMembers(archiveWithManageRole, maps);
    const report = await (service as any)._sendInvitations('org-1', 'importing-admin', invites);

    expect(roles.assertCanAssignRole).toHaveBeenCalledWith(
      'org-1',
      expect.objectContaining({ id: 'importing-admin', isSuperAdmin: false }),
      'system-member',
    );
    expect(organizations.inviteTeamMember).toHaveBeenCalledWith(
      'org-1',
      expect.objectContaining({ id: 'importing-admin' }),
      { email: 'member@example.test', roleId: 'system-member', sendEmail: true },
    );
    expect(report).toEqual({ sent: 1, skipped: [] });
  });
});

describe('OrgImportService membership role mapping', () => {
  it('invites a second archive owner as an admin', async () => {
    vi.mocked(readOrgDomainRows).mockImplementation(async (_extraction, domain) => {
      if (domain === 'members') {
        return [{
          userId: 'source-owner',
          roleId: 'source-system-owner',
          roleRef: { key: 'owner' },
          user: { email: 'co-owner@example.test' },
        }];
      }
      return [];
    });
    const { service } = makeService(destinationOwner);
    const maps = {
      organizationId: 'org-1',
      ownerId: 'destination-owner',
      ownerEmail: 'owner@example.com',
      users: new Map(),
      roles: new Map(),
      systemRoles: new Map([
        ['owner', 'system-owner'],
        ['admin', 'system-admin'],
        ['member', 'system-member'],
      ]),
    };

    const invites = await (service as any)._mapMembers({} as any, maps);

    expect(maps.users.get('source-owner')).toBe('destination-owner');
    expect(invites).toEqual([{ email: 'co-owner@example.test', roleId: 'system-admin' }]);
  });
});

describe('OrgImportService custom role authority', () => {
  const archive = { manifest: { schema: 'postmill.org-export.v1.1', assets: {} } } as any;
  const maps = {
    organizationId: 'org-1',
    roles: new Map([['source-billing-role', 'destination-billing-role']]),
    permissions: new Map([['billing:manage', 'permission-billing-manage']]),
  } as any;

  const mockBillingRole = () => {
    vi.mocked(readOrgDomainRows).mockImplementation(async (_extraction, domain) => {
      if (domain === 'customRoles') {
        return [{
          id: 'source-billing-role',
          key: 'billing-admin',
          name: 'Billing administrator',
          permissions: [{ permission: { resource: 'billing', action: 'manage' } }],
        }];
      }
      return [];
    });
  };

  it('rejects an imported role above the importing admin permissions with a 403 naming the role', async () => {
    mockBillingRole();
    const { service, repository, roles } = makeService(destinationOwner);
    const importer = { id: 'importing-admin', isSuperAdmin: false };
    roles.assertCanGrantPermissions.mockRejectedValue(
      new HttpException('Cannot assign a role with permissions beyond your own', HttpStatus.FORBIDDEN),
    );

    await expect(
      (service as any)._importCustomRoles({} as any, archive, maps, importer),
    ).rejects.toMatchObject({
      status: HttpStatus.FORBIDDEN,
      message: expect.stringContaining('Billing administrator'),
    });
    expect(roles.assertCanGrantPermissions).toHaveBeenCalledWith(
      'org-1',
      importer,
      [{ permission: { resource: 'billing', action: 'manage' } }],
    );
    expect(repository.createManyModel).not.toHaveBeenCalled();
  });

  it('rejects an imported custom role with a reserved system key before any writes', async () => {
    vi.mocked(readOrgDomainRows).mockImplementation(async (_extraction, domain) => {
      if (domain === 'customRoles') {
        return [{
          id: 'source-billing-role',
          key: 'admin',
          name: 'Viewer administrator',
          permissions: [{ permission: { resource: 'billing', action: 'manage' } }],
        }];
      }
      return [];
    });
    const { service, repository, roles } = makeService(destinationOwner);

    await expect(
      (service as any)._importCustomRoles({} as any, archive, maps, { id: 'importing-owner' }),
    ).rejects.toMatchObject({ status: HttpStatus.BAD_REQUEST });
    expect(roles.assertCanGrantPermissions).not.toHaveBeenCalled();
    expect(repository.createManyModel).not.toHaveBeenCalled();
  });

  it('imports the same role unchanged for an owner', async () => {
    mockBillingRole();
    const { service, repository, roles } = makeService(destinationOwner);
    const importer = { id: 'importing-owner', isSuperAdmin: false };

    await (service as any)._importCustomRoles({} as any, archive, maps, importer);

    expect(roles.assertCanGrantPermissions).toHaveBeenCalledWith(
      'org-1',
      importer,
      [{ permission: { resource: 'billing', action: 'manage' } }],
    );
    expect(repository.createManyModel).toHaveBeenCalledWith(
      {},
      'appRole',
      [expect.objectContaining({
        id: 'destination-billing-role',
        organizationId: 'org-1',
        key: 'billing-admin',
        name: 'Billing administrator',
        isSystem: false,
      })],
    );
    expect(repository.createManyModel).toHaveBeenCalledWith(
      {},
      'appRolePermission',
      [{ roleId: 'destination-billing-role', permissionId: 'permission-billing-manage' }],
    );
  });
});
