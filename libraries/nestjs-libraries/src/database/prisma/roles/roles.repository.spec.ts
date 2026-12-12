import { describe, it, expect, vi, beforeEach } from 'vitest';
import { RolesRepository } from './roles.repository';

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
