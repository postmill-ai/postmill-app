import { describe, it, expect, vi, beforeEach } from 'vitest';
import { RolesRepository } from './roles.repository';

const appRoleModel = {
  findFirst: vi.fn(),
};

const repositoryOf = (model: unknown) => ({ model }) as never;

describe('RolesRepository', () => {
  let repository: RolesRepository;

  beforeEach(() => {
    vi.clearAllMocks();
    repository = new RolesRepository(
      repositoryOf({ appRole: appRoleModel }),
      repositoryOf({}),
      repositoryOf({}),
      repositoryOf({})
    );
  });

  describe('getSystemRoleByKey', () => {
    it('resolves only the seeded system template for the key', async () => {
      const role = { id: 'role-admin', key: 'admin' };
      appRoleModel.findFirst.mockResolvedValue(role);

      await expect(repository.getSystemRoleByKey('admin')).resolves.toBe(role);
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

      await expect(repository.getSystemRoleByKey('missing')).resolves.toBeNull();
    });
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
