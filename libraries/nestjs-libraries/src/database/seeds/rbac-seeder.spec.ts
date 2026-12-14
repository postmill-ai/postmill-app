import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Prisma } from '@prisma/client';
import { RbacSeeder } from './rbac-seeder';

// Mock the Prisma client. `permission.upsert` returns id === "resource:action"
// so the assertions below read in human-readable permission strings.
const makePrisma = () => {
  const prisma: any = {
    // The seeder wraps the whole write set in one interactive transaction so the
    // advisory lock and the reads/writes it protects share a connection.
    $transaction: vi.fn(async (fn: any) => fn(prisma)),
    $queryRaw: vi.fn().mockResolvedValue([{ pg_advisory_xact_lock: null }]),
    permission: {
      upsert: vi.fn(({ where }: any) => {
        const { resource, action } = where.resource_action;
        return Promise.resolve({ id: `${resource}:${action}` });
      }),
    },
    appRole: {
      // Role already exists → exercises the reconcile (delete-stale) path, which is
      // what fixes existing deployments (a fresh create would never carry stale grants).
      findFirst: vi.fn(({ where }: any) => Promise.resolve({ id: where.key })),
      create: vi.fn(),
    },
    appRolePermission: {
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      createMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
  };
  return prisma;
};

const idsFor = (prisma: ReturnType<typeof makePrisma>, roleKey: string) => {
  const call = prisma.appRolePermission.createMany.mock.calls
    .map((c) => c[0])
    .find((a: any) => a.data[0]?.roleId === roleKey);
  return (call?.data ?? []).map((d: any) => d.permissionId);
};

describe('RbacSeeder', () => {
  let prisma: ReturnType<typeof makePrisma>;
  let seeder: RbacSeeder;

  beforeEach(() => {
    prisma = makePrisma();
    seeder = new RbacSeeder(prisma as any);
  });

  it('serializes the seed with a transaction-scoped advisory lock', async () => {
    await seeder.seed();
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    // The lock is taken before the first role lookup/create or permission write.
    expect(prisma.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      prisma.permission.upsert.mock.invocationCallOrder[0]
    );
    expect(prisma.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      prisma.appRole.findFirst.mock.invocationCallOrder[0]
    );
  });

  it('retries once when a concurrent insert wins the unique-index race', async () => {
    prisma.$transaction.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('duplicate system role', {
        code: 'P2002',
        clientVersion: '6.5.0',
      }),
    );
    await seeder.seed();
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
  });

  it('does not retry unrelated failures', async () => {
    prisma.$transaction.mockRejectedValueOnce(new Error('connection reset'));
    await expect(seeder.seed()).rejects.toThrow('connection reset');
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it('grants admin organization create/read/update but NOT the manage wildcard or delete', async () => {
    await seeder.seed();
    const ids = idsFor(prisma, 'admin');
    expect(ids).toContain('organization:create');
    expect(ids).toContain('organization:read');
    expect(ids).toContain('organization:update');
    // The bug: `organization:manage` implies delete via the guard wildcard, so
    // admin must hold neither — otherwise admin can delete the org.
    expect(ids).not.toContain('organization:manage');
    expect(ids).not.toContain('organization:delete');
    // Billing exclusion unchanged: wildcard dropped, explicit actions retained.
    expect(ids).not.toContain('billing:manage');
    expect(ids).toContain('billing:delete');
  });

  it('owner keeps the full manage wildcard (incl. billing:manage / organization:manage)', async () => {
    await seeder.seed();
    const ids = idsFor(prisma, 'owner');
    expect(ids).toContain('billing:manage');
    expect(ids).toContain('organization:manage');
  });

  it('member has full media CRUD (create without update broke designer autosave) but no posts:delete', async () => {
    await seeder.seed();
    const ids = idsFor(prisma, 'member');
    // POSTMILL-APP-1N: media:create without media:update let members create a
    // design but never save it — every autosave PUT 403'd.
    expect(ids).toContain('media:create');
    expect(ids).toContain('media:read');
    expect(ids).toContain('media:update');
    expect(ids).toContain('media:delete');
    expect(ids).not.toContain('media:manage');
    // Posts asymmetry is intentional: members edit posts but cannot delete them.
    expect(ids).toContain('posts:update');
    expect(ids).not.toContain('posts:delete');
  });

  it('reconciles: deletes any grant not in the role definition (sheds a stale admin→organization:manage)', async () => {
    await seeder.seed();
    const adminDelete = prisma.appRolePermission.deleteMany.mock.calls
      .map((c) => c[0])
      .find((a: any) => a.where.roleId === 'admin');
    expect(adminDelete).toBeTruthy();
    const notIn = adminDelete.where.permissionId.notIn as string[];
    // A previously-seeded organization:manage row is not in the desired set, so it
    // matches `notIn` and is removed on the next boot.
    expect(notIn).not.toContain('organization:manage');
    expect(notIn).not.toContain('organization:delete');
    // Desired perms are protected from deletion.
    expect(notIn).toContain('organization:update');
    // Scoped to this one template role only.
    expect(adminDelete.where.roleId).toBe('admin');
  });
});
