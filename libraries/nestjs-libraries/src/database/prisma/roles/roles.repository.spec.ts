import { describe, it, expect, vi, beforeEach } from 'vitest';
import { RolesRepository } from './roles.repository';

const txClient = {
  appRole: {
    findMany: vi.fn(),
  },
  userOrganization: {
    findFirst: vi.fn(),
    update: vi.fn(),
    count: vi.fn(),
  },
  $executeRaw: vi.fn(async () => 1),
};

const transaction = {
  model: {
    $transaction: vi.fn((callback: (tx: typeof txClient) => unknown) => callback(txClient)),
  },
};

const repository = new RolesRepository(
  { model: { appRole: { findFirst: vi.fn() } } } as any,
  { model: { permission: { findMany: vi.fn() } } } as any,
  { model: { appRolePermission: {} } } as any,
  { model: { userOrganization: {} } } as any,
  transaction as any
);

describe('RolesRepository.assignRoleToMember owner invariant', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    txClient.appRole.findMany.mockReset();
    txClient.appRole.findMany.mockResolvedValue([]);
    txClient.userOrganization.findFirst.mockReset();
    txClient.userOrganization.update.mockReset();
    txClient.userOrganization.count.mockReset();
  });

  it('serializes and rejects demoting the last enabled owner inside the transaction', async () => {
    txClient.appRole.findMany.mockResolvedValue([{ id: 'role-owner' }]);
    txClient.userOrganization.findFirst.mockResolvedValue({
      roleId: 'role-owner',
      disabled: false,
    });
    txClient.userOrganization.count.mockResolvedValue(1);

    await expect(
      repository.assignRoleToMember('org-1', 'u-1', 'role-admin')
    ).rejects.toMatchObject({ message: 'Cannot remove the last owner', status: 403 });

    expect(txClient.$executeRaw).toHaveBeenCalledTimes(1);
    expect(txClient.userOrganization.count).toHaveBeenCalledWith({
      where: {
        organizationId: 'org-1',
        disabled: false,
        roleRef: { organizationId: null, key: 'owner', isSystem: true },
      },
    });
    expect(txClient.userOrganization.update).not.toHaveBeenCalled();
  });

  it('counts owners on every system owner role when the target holds a duplicate one', async () => {
    txClient.appRole.findMany.mockResolvedValue([
      { id: 'role-owner' },
      { id: 'role-owner-dup' },
    ]);
    txClient.userOrganization.findFirst.mockResolvedValue({
      roleId: 'role-owner-dup',
      disabled: false,
    });
    txClient.userOrganization.count.mockResolvedValue(1);

    await expect(
      repository.assignRoleToMember('org-1', 'u-1', 'role-admin')
    ).rejects.toMatchObject({ message: 'Cannot remove the last owner', status: 403 });

    expect(txClient.userOrganization.count).toHaveBeenCalledWith({
      where: {
        organizationId: 'org-1',
        disabled: false,
        roleRef: { organizationId: null, key: 'owner', isSystem: true },
      },
    });
    expect(txClient.userOrganization.update).not.toHaveBeenCalled();
  });

  it('allows demoting an owner when another enabled owner remains', async () => {
    txClient.appRole.findMany.mockResolvedValue([{ id: 'role-owner' }]);
    txClient.userOrganization.findFirst.mockResolvedValue({
      roleId: 'role-owner',
      disabled: false,
    });
    txClient.userOrganization.count.mockResolvedValue(2);
    txClient.userOrganization.update.mockResolvedValue({ id: 'uo-1' });

    await expect(
      repository.assignRoleToMember('org-1', 'u-1', 'role-admin')
    ).resolves.toEqual({ id: 'uo-1' });

    expect(txClient.userOrganization.update).toHaveBeenCalledWith({
      where: { userId_organizationId: { userId: 'u-1', organizationId: 'org-1' } },
      data: { roleId: 'role-admin' },
    });
  });

  it('does not count owners when the target is not an enabled owner', async () => {
    txClient.appRole.findMany.mockResolvedValue([{ id: 'role-owner' }]);
    txClient.userOrganization.findFirst.mockResolvedValue({
      roleId: 'role-member',
      disabled: false,
    });
    txClient.userOrganization.update.mockResolvedValue({ id: 'uo-1' });

    await repository.assignRoleToMember('org-1', 'u-1', 'role-admin');

    expect(txClient.userOrganization.count).not.toHaveBeenCalled();
    expect(txClient.userOrganization.update).toHaveBeenCalled();
  });

  it('does not count disabled owners', async () => {
    txClient.appRole.findMany.mockResolvedValue([{ id: 'role-owner' }]);
    txClient.userOrganization.findFirst.mockResolvedValue({
      roleId: 'role-owner',
      disabled: true,
    });
    txClient.userOrganization.update.mockResolvedValue({ id: 'uo-1' });

    await repository.assignRoleToMember('org-1', 'u-1', 'role-admin');

    expect(txClient.userOrganization.count).not.toHaveBeenCalled();
    expect(txClient.userOrganization.update).toHaveBeenCalled();
  });

  it('returns null when the member is not part of the organization', async () => {
    txClient.userOrganization.findFirst.mockResolvedValue(null);

    await expect(
      repository.assignRoleToMember('org-1', 'u-1', 'role-admin')
    ).resolves.toBeNull();

    expect(txClient.appRole.findMany).not.toHaveBeenCalled();
    expect(txClient.userOrganization.update).not.toHaveBeenCalled();
  });
});

const appRoleModel = {
  findFirst: vi.fn(),
};

const repositoryOf = (model: unknown) => ({ model }) as never;

describe('RolesRepository', () => {
  let systemRoleRepository: RolesRepository;

  beforeEach(() => {
    vi.clearAllMocks();
    systemRoleRepository = new RolesRepository(
      repositoryOf({ appRole: appRoleModel }),
      repositoryOf({}),
      repositoryOf({}),
      repositoryOf({}),
      repositoryOf({})
    );
  });

  describe('getSystemRoleByKey', () => {
    it('resolves only the seeded system template for the key', async () => {
      const role = { id: 'role-admin', key: 'admin' };
      appRoleModel.findFirst.mockResolvedValue(role);

      await expect(systemRoleRepository.getSystemRoleByKey('admin')).resolves.toBe(role);
      expect(appRoleModel.findFirst).toHaveBeenCalledWith({
        where: { organizationId: null, key: 'admin', isSystem: true },
        include: {
          permissions: {
            include: { permission: true },
          },
        },
      });
    });

    it('returns null when the key has no system template', async () => {
      appRoleModel.findFirst.mockResolvedValue(null);

      await expect(systemRoleRepository.getSystemRoleByKey('missing')).resolves.toBeNull();
    });
  });
});

describe('RolesRepository.createRole', () => {
  let appRoleModel: Record<string, ReturnType<typeof vi.fn>>;
  let txAppRoleCreate: ReturnType<typeof vi.fn>;
  let createMany: ReturnType<typeof vi.fn>;
  let baseCreateMany: ReturnType<typeof vi.fn>;
  let transaction: ReturnType<typeof vi.fn>;
  let repository: RolesRepository;

  beforeEach(() => {
    vi.clearAllMocks();
    appRoleModel = {
      create: vi.fn().mockResolvedValue({ id: 'r1' }),
      findFirst: vi.fn().mockResolvedValue({ id: 'r1', permissions: [] }),
    };
    // The transaction client is a separate object from the base models, so a
    // write issued outside the transaction is visible as a base-model call.
    txAppRoleCreate = vi.fn().mockResolvedValue({ id: 'r1' });
    createMany = vi.fn().mockResolvedValue({ count: 1 });
    baseCreateMany = vi.fn().mockResolvedValue({ count: 1 });
    transaction = vi.fn(async (callback: (tx: unknown) => unknown) =>
      callback({
        appRole: { create: txAppRoleCreate },
        appRolePermission: { createMany },
      })
    );

    repository = new RolesRepository(
      { model: { appRole: appRoleModel } } as never,
      { model: { permission: {} } } as never,
      { model: { appRolePermission: { createMany: baseCreateMany } } } as never,
      { model: { userOrganization: {} } } as never,
      { model: { $transaction: transaction } } as never
    );
  });

  it('creates the role and its grants in one transaction', async () => {
    const result = await repository.createRole('o1', {
      key: 'content-lead',
      name: 'Content Lead',
      permissionIds: ['p1'],
    });

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(appRoleModel.create).not.toHaveBeenCalled();
    expect(baseCreateMany).not.toHaveBeenCalled();
    expect(txAppRoleCreate).toHaveBeenCalledWith({
      data: {
        organizationId: 'o1',
        key: 'content-lead',
        name: 'Content Lead',
        description: undefined,
        isSystem: false,
      },
    });
    expect(createMany).toHaveBeenCalledWith({
      data: [{ roleId: 'r1', permissionId: 'p1' }],
      skipDuplicates: true,
    });
    expect(appRoleModel.findFirst).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ id: 'r1', permissions: [] });
  });

  it('normalizes repeated permission ids to one grant row', async () => {
    await repository.createRole('o1', {
      key: 'content-lead',
      name: 'Content Lead',
      permissionIds: ['p1', 'p1'],
    });

    expect(createMany).toHaveBeenCalledWith({
      data: [{ roleId: 'r1', permissionId: 'p1' }],
      skipDuplicates: true,
    });
  });

  it('rolls back and never returns the role when the grant insert fails', async () => {
    createMany.mockRejectedValue(new Error('insert failed'));

    await expect(
      repository.createRole('o1', {
        key: 'content-lead',
        name: 'Content Lead',
        permissionIds: ['p1'],
      })
    ).rejects.toThrow('insert failed');

    expect(transaction).toHaveBeenCalledTimes(1);
    // The role insert ran on the transaction client, so it rolls back too.
    expect(txAppRoleCreate).toHaveBeenCalledTimes(1);
    expect(appRoleModel.create).not.toHaveBeenCalled();
    // The post-write read only runs after the transaction commits, so a
    // rolled-back role is never reported as successfully created.
    expect(appRoleModel.findFirst).not.toHaveBeenCalled();
  });

  it('creates a role without grants when called directly with no permission ids', async () => {
    await repository.createRole('o1', {
      key: 'content-lead',
      name: 'Content Lead',
      permissionIds: [],
    });

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(createMany).not.toHaveBeenCalled();
  });
});

describe('RolesRepository.updateRole', () => {
  let appRoleModel: Record<string, ReturnType<typeof vi.fn>>;
  let deleteMany: ReturnType<typeof vi.fn>;
  let createMany: ReturnType<typeof vi.fn>;
  let transaction: ReturnType<typeof vi.fn>;
  let repository: RolesRepository;

  beforeEach(() => {
    vi.clearAllMocks();
    appRoleModel = {
      findFirst: vi
        .fn()
        .mockResolvedValue({ id: 'r1', key: 'content-lead', isSystem: false }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    };
    deleteMany = vi.fn().mockResolvedValue({ count: 1 });
    createMany = vi.fn().mockResolvedValue({ count: 1 });
    transaction = vi.fn(async (callback: (tx: unknown) => unknown) =>
      callback({
        appRolePermission: { deleteMany, createMany },
      })
    );

    repository = new RolesRepository(
      { model: { appRole: appRoleModel } } as any,
      { model: { permission: {} } } as any,
      { model: { appRolePermission: {} } } as any,
      { model: { userOrganization: {} } } as any,
      { model: { $transaction: transaction } } as any
    );
  });

  it('replaces repeated permission ids with exactly one join row', async () => {
    await repository.updateRole('o1', 'r1', {
      permissionIds: ['p1', 'p1'],
    });

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(deleteMany).toHaveBeenCalledWith({ where: { roleId: 'r1' } });
    expect(createMany).toHaveBeenCalledWith({
      data: [{ roleId: 'r1', permissionId: 'p1' }],
      skipDuplicates: true,
    });
  });

  it('runs the delete and insert in one transaction so a failed insert cannot leave the role empty', async () => {
    createMany.mockRejectedValue(new Error('insert failed'));

    await expect(
      repository.updateRole('o1', 'r1', {
        permissionIds: ['p1'],
      })
    ).rejects.toThrow('insert failed');

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(deleteMany).toHaveBeenCalledWith({ where: { roleId: 'r1' } });
    expect(createMany).toHaveBeenCalledWith({
      data: [{ roleId: 'r1', permissionId: 'p1' }],
      skipDuplicates: true,
    });
    // The failure aborts before the post-write read, so the caller never sees
    // a successfully "updated" role after a rolled-back permission replace.
    expect(appRoleModel.findFirst).toHaveBeenCalledTimes(1);
  });

  it('does not open a transaction when permissions are not changing', async () => {
    await repository.updateRole('o1', 'r1', { name: 'Renamed' });

    expect(transaction).not.toHaveBeenCalled();
    expect(deleteMany).not.toHaveBeenCalled();
    expect(createMany).not.toHaveBeenCalled();
  });
});

describe('RolesRepository.deleteRole', () => {
  let appRoleModel: {
    findFirst: ReturnType<typeof vi.fn>;
    deleteMany: ReturnType<typeof vi.fn>;
  };
  let userOrganizationModel: { count: ReturnType<typeof vi.fn> };
  let txAppRole: {
    findFirst: ReturnType<typeof vi.fn>;
    deleteMany: ReturnType<typeof vi.fn>;
  };
  let txUserOrganization: { count: ReturnType<typeof vi.fn> };
  let transaction: ReturnType<typeof vi.fn>;
  let repository: RolesRepository;

  beforeEach(() => {
    vi.clearAllMocks();
    appRoleModel = {
      findFirst: vi.fn(),
      deleteMany: vi.fn(),
    };
    userOrganizationModel = { count: vi.fn() };
    txAppRole = {
      findFirst: vi
        .fn()
        .mockResolvedValue({ id: 'r1', organizationId: 'o1', isSystem: false }),
      deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
    };
    txUserOrganization = { count: vi.fn().mockResolvedValue(0) };
    transaction = vi.fn(async (callback: (tx: unknown) => unknown) =>
      callback({
        appRole: txAppRole,
        userOrganization: txUserOrganization,
        $executeRaw: vi.fn(async () => 1),
        $queryRaw: vi.fn(async () => [{ pg_advisory_xact_lock: '' }]),
      })
    );

    repository = new RolesRepository(
      { model: { appRole: appRoleModel } } as never,
      { model: { permission: {} } } as never,
      { model: { appRolePermission: {} } } as never,
      { model: { userOrganization: userOrganizationModel } } as never,
      { model: { $transaction: transaction } } as never
    );
  });

  it('returns null without deleting when the role does not resolve in the org', async () => {
    txAppRole.findFirst.mockResolvedValue(null);

    await expect(repository.deleteRole('o1', 'r1')).resolves.toBeNull();

    expect(txUserOrganization.count).not.toHaveBeenCalled();
    expect(txAppRole.deleteMany).not.toHaveBeenCalled();
  });

  it('refuses with 409 and keeps the role when any membership references it', async () => {
    txUserOrganization.count.mockResolvedValue(2);

    await expect(repository.deleteRole('o1', 'r1')).rejects.toMatchObject({
      status: 409,
      message: 'Cannot delete a role that is assigned to 2 members. Reassign them to another role first.',
    });

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(txUserOrganization.count).toHaveBeenCalledWith({
      where: { roleId: 'r1' },
    });
    expect(txAppRole.deleteMany).not.toHaveBeenCalled();
    expect(appRoleModel.deleteMany).not.toHaveBeenCalled();
  });

  it('deletes the role in the same transaction when no membership references it', async () => {
    await expect(repository.deleteRole('o1', 'r1')).resolves.toEqual({ id: 'r1' });

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(txUserOrganization.count).toHaveBeenCalledWith({
      where: { roleId: 'r1' },
    });
    expect(txAppRole.deleteMany).toHaveBeenCalledWith({
      where: { id: 'r1', organizationId: 'o1', isSystem: false },
    });
    expect(appRoleModel.deleteMany).not.toHaveBeenCalled();
  });
});
