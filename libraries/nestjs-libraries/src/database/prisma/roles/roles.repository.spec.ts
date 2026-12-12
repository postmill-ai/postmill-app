import { describe, it, expect, vi, beforeEach } from 'vitest';
import { RolesRepository } from './roles.repository';

const txClient = {
  appRole: {
    findFirst: vi.fn(),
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
    txClient.appRole.findFirst.mockReset();
    txClient.userOrganization.findFirst.mockReset();
    txClient.userOrganization.update.mockReset();
    txClient.userOrganization.count.mockReset();
  });

  it('serializes and rejects demoting the last enabled owner inside the transaction', async () => {
    txClient.appRole.findFirst.mockResolvedValue({ id: 'role-owner' });
    txClient.userOrganization.findFirst.mockResolvedValue({
      roleId: 'role-owner',
      disabled: false,
    });
    txClient.userOrganization.count.mockResolvedValue(1);

    await expect(
      repository.assignRoleToMember('org-1', 'u-1', 'role-admin')
    ).rejects.toMatchObject({ message: 'Cannot remove the last owner', status: 403 });

    expect(txClient.$executeRaw).toHaveBeenCalledTimes(1);
    expect(txClient.userOrganization.update).not.toHaveBeenCalled();
  });

  it('allows demoting an owner when another enabled owner remains', async () => {
    txClient.appRole.findFirst.mockResolvedValue({ id: 'role-owner' });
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
    txClient.appRole.findFirst.mockResolvedValue({ id: 'role-owner' });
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
    txClient.appRole.findFirst.mockResolvedValue({ id: 'role-owner' });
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

    expect(txClient.appRole.findFirst).not.toHaveBeenCalled();
    expect(txClient.userOrganization.update).not.toHaveBeenCalled();
  });
});
