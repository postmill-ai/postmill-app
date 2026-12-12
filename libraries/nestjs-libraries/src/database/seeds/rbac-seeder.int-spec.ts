import { inject } from 'vitest';
import {
  PrismaRepository,
  PrismaService,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { RolesRepository } from '@postmill-ai/nestjs-libraries/database/prisma/roles/roles.repository';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { RbacSeeder } from './rbac-seeder';

const SYSTEM_ROLE_KEYS = ['admin', 'editor', 'member', 'owner', 'viewer'];

describe('RbacSeeder concurrency (integration)', () => {
  it('converges simultaneous boot seeds to exactly one system role per key', async () => {
    const url = inject('dbUrl');
    const prismaA = getTestPrisma(url);
    const prismaB = getTestPrisma(url);

    try {
      // Start from a clean system-role set so the assertion is about this run.
      await prismaA.appRole.deleteMany({ where: { organizationId: null } });

      await Promise.all([
        new RbacSeeder(prismaA as unknown as PrismaService).seed(),
        new RbacSeeder(prismaB as unknown as PrismaService).seed(),
      ]);

      const roles = await prismaA.appRole.findMany({
        where: { organizationId: null, isSystem: true },
        select: { key: true },
        orderBy: { key: 'asc' },
      });
      expect(roles.map((role) => role.key)).toEqual(SYSTEM_ROLE_KEYS);
      expect(
        await prismaA.appRole.count({
          where: { organizationId: null, key: 'owner', isSystem: true },
        }),
      ).toBe(1);

      // Both seeds reconcile the same canonical roles, so the permission set must
      // be complete exactly once (no duplicate grant rows).
      const owner = await prismaA.appRole.findFirstOrThrow({
        where: { organizationId: null, key: 'owner', isSystem: true },
        include: { permissions: true },
      });
      expect(owner.permissions).toHaveLength(18);
    } finally {
      await prismaA.$disconnect();
      await prismaB.$disconnect();
    }
  });
});

describe('RolesRepository owner accounting (integration)', () => {
  it('counts and resolves every system owner role when duplicates exist', async () => {
    const url = inject('dbUrl');
    const prisma = getTestPrisma(url);
    const repository = new RolesRepository(
      new PrismaRepository<'appRole'>(prisma as unknown as PrismaService),
      new PrismaRepository<'permission'>(prisma as unknown as PrismaService),
      new PrismaRepository<'appRolePermission'>(
        prisma as unknown as PrismaService,
      ),
      new PrismaRepository<'userOrganization'>(
        prisma as unknown as PrismaService,
      ),
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `owner-count-org-${suffix}`;
    const canonicalId = `owner-canonical-${suffix}`;
    const duplicateId = `owner-duplicate-${suffix}`;
    const userIds = [1, 2, 3].map((n) => `owner-user-${n}-${suffix}`);

    try {
      const baselineOwnerIds = await repository.getOwnerRoleIds();
      await prisma.organization.create({
        data: { id: organizationId, name: 'Owner accounting org' },
      });
      // A duplicate system owner is what concurrent pre-fix boots could persist.
      // The integration DB is created with `db push`, so the partial unique index
      // from the reconciliation migration is intentionally absent here.
      await prisma.appRole.create({
        data: {
          id: canonicalId,
          key: 'owner',
          name: 'Owner',
          isSystem: true,
          organizationId: null,
        },
      });
      await prisma.appRole.create({
        data: {
          id: duplicateId,
          key: 'owner',
          name: 'Owner',
          isSystem: true,
          organizationId: null,
        },
      });
      for (const [index, userId] of userIds.entries()) {
        await prisma.user.create({
          data: {
            id: userId,
            email: `${userId}@example.com`,
            providerName: 'LOCAL',
          },
        });
        await prisma.userOrganization.create({
          data: {
            userId,
            organizationId,
            roleId: index === 0 ? canonicalId : duplicateId,
            disabled: index === 2,
          },
        });
      }

      expect(await repository.getOwnerRoleIds()).toEqual([
        ...baselineOwnerIds,
        canonicalId,
        duplicateId,
      ]);
      expect(await repository.getOwnerRoleId()).toBe(
        baselineOwnerIds[0] ?? canonicalId,
      );
      // Two enabled owners across the two role ids; the disabled third is ignored.
      expect(await repository.countOwners(organizationId)).toBe(2);
    } finally {
      await prisma.userOrganization
        .deleteMany({ where: { organizationId } })
        .catch(() => undefined);
      await prisma.user
        .deleteMany({ where: { id: { in: userIds } } })
        .catch(() => undefined);
      await prisma.organization
        .delete({ where: { id: organizationId } })
        .catch(() => undefined);
      await prisma.appRole
        .deleteMany({ where: { id: { in: [canonicalId, duplicateId] } } })
        .catch(() => undefined);
      await prisma.$disconnect();
    }
  });
});
