import { inject } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { PrismaService } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { DeletionService } from './deletion.service';

async function waitForAdvisoryWaiter(db: PrismaClient): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const [row] = await db.$queryRaw<Array<{ waiting: bigint }>>`
      SELECT count(*)::bigint AS waiting
      FROM pg_locks
      WHERE locktype = 'advisory'
        AND NOT granted
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
    `;
    if (Number(row.waiting) > 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('deleteUser never blocked on the organization membership lock');
}

describe('DeletionService.deleteUser (integration)', () => {
  it('deletes a member whose DesignVersion/FederationGrant rows sit in a shared org', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const service = new DeletionService(prisma as unknown as PrismaService, {
      create: async () => ({}),
    } as any);
    let orgId: string | undefined;
    try {
      const owner = await prisma.user.create({
        data: { email: 'owner@deletion.int', providerName: 'LOCAL' },
      });
      const member = await prisma.user.create({
        data: { email: 'member@deletion.int', providerName: 'LOCAL' },
      });
      const org = await prisma.organization.create({ data: { name: 'Shared' } });
      orgId = org.id;
      await prisma.userOrganization.createMany({
        data: [
          { userId: owner.id, organizationId: org.id },
          { userId: member.id, organizationId: org.id },
        ],
      });
      // The OWNER's design; the MEMBER saved a version of it (SetNull FK to member).
      const design = await prisma.design.create({
        data: { organizationId: org.id, name: 'Teammate design', doc: {}, createdById: owner.id },
      });
      const version = await prisma.designVersion.create({
        data: { designId: design.id, organizationId: org.id, doc: {}, createdById: member.id },
      });
      await prisma.federationGrant.create({
        data: { userId: member.id, organizationId: org.id, redirectUri: 'https://rp.example/cb' },
      });

      await expect(service.deleteUser(member.id)).resolves.toEqual({ id: member.id });

      expect(await prisma.user.findUnique({ where: { id: member.id } })).toBeNull();
      // The version the member saved on the TEAMMATE's design is preserved,
      // anonymized to createdById = null via the SetNull FK.
      const saved = await prisma.designVersion.findUnique({ where: { id: version.id } });
      expect(saved).not.toBeNull();
      expect(saved!.createdById).toBeNull();
      expect(await prisma.federationGrant.count({ where: { userId: member.id } })).toBe(0);
      // Shared org and the teammate's design survive.
      expect(await prisma.organization.findUnique({ where: { id: org.id } })).not.toBeNull();
      expect(await prisma.design.findUnique({ where: { id: design.id } })).not.toBeNull();
      expect(await prisma.user.findUnique({ where: { id: owner.id } })).not.toBeNull();
    } finally {
      // The per-run DB is shared across int specs (test-db.int-spec asserts 0 users).
      const emails = ['owner@deletion.int', 'member@deletion.int'];
      const users = { user: { email: { in: emails } } };
      // The saved version's createdById is null by now — scope by design, not creator.
      await prisma.designVersion.deleteMany({ where: { design: { createdBy: { email: { in: emails } } } } });
      await prisma.design.deleteMany({ where: { createdBy: { email: { in: emails } } } });
      await prisma.federationGrant.deleteMany({ where: users });
      await prisma.userOrganization.deleteMany({ where: users });
      await prisma.organization.deleteMany({ where: { id: orgId ?? '__none__' } });
      await prisma.user.deleteMany({ where: { email: { in: emails } } });
      await prisma.$disconnect();
    }
  });

  it('rejects deleting the sole enabled owner of a shared org', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const service = new DeletionService(prisma as unknown as PrismaService, {
      create: async () => ({}),
    } as any);
    const emails = ['sole-owner@deletion.int', 'teammate@deletion.int'];
    let organizationId: string | undefined;
    const roleIds: string[] = [];
    try {
      const ownerRole = await prisma.appRole.create({
        data: { key: 'owner', name: 'Owner', isSystem: true },
      });
      const adminRole = await prisma.appRole.create({
        data: { key: 'admin', name: 'Admin', isSystem: true },
      });
      roleIds.push(ownerRole.id, adminRole.id);
      const owner = await prisma.user.create({
        data: { email: emails[0], providerName: 'LOCAL' },
      });
      const teammate = await prisma.user.create({
        data: { email: emails[1], providerName: 'LOCAL' },
      });
      const org = await prisma.organization.create({ data: { name: 'Stranded' } });
      organizationId = org.id;
      await prisma.userOrganization.createMany({
        data: [
          { userId: owner.id, organizationId: org.id, roleId: ownerRole.id },
          { userId: teammate.id, organizationId: org.id, roleId: adminRole.id },
        ],
      });

      await expect(service.deleteUser(owner.id)).rejects.toThrow(/last owner/i);

      expect(await prisma.user.findUnique({ where: { id: owner.id } })).not.toBeNull();
      expect(
        await prisma.userOrganization.findUnique({
          where: {
            userId_organizationId: {
              userId: owner.id,
              organizationId: org.id,
            },
          },
        })
      ).not.toBeNull();
      expect(
        await prisma.userOrganization.count({
          where: {
            organizationId: org.id,
            roleId: ownerRole.id,
            disabled: false,
          },
        })
      ).toBe(1);
    } finally {
      await prisma.userOrganization.deleteMany({
        where: { organization: { id: organizationId ?? '__none__' } },
      });
      await prisma.organization.deleteMany({
        where: { id: organizationId ?? '__none__' },
      });
      await prisma.user.deleteMany({ where: { email: { in: emails } } });
      await prisma.appRole.deleteMany({ where: { id: { in: roleIds } } });
      await prisma.$disconnect();
    }
  });

  it('keeps the organization and the joining membership when a join commits after the sole-member scan', async () => {
    const dbUrl = inject('dbUrl');
    const prisma = getTestPrisma(dbUrl);
    // Separate connections so the gate can hold the lock and the joiner can
    // commit while deleteUser waits on it.
    const gate = getTestPrisma(dbUrl);
    const observer = getTestPrisma(dbUrl);
    const writer = getTestPrisma(dbUrl);
    const service = new DeletionService(prisma as unknown as PrismaService, {
      create: async () => ({}),
    } as any);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const emails = [`sole-${suffix}@deletion-race.int`, `joiner-${suffix}@deletion-race.int`];
    let orgId: string | undefined;
    let deletion: Promise<{ id: string }> | undefined;
    let designId: string | undefined;

    try {
      const sole = await prisma.user.create({
        data: { email: emails[0], providerName: 'LOCAL' },
      });
      const joiner = await prisma.user.create({
        data: { email: emails[1], providerName: 'LOCAL' },
      });
      const org = await prisma.organization.create({ data: { name: 'Sole-member race' } });
      orgId = org.id;
      await prisma.userOrganization.create({
        data: { userId: sole.id, organizationId: org.id },
      });
      const design = await prisma.design.create({
        data: {
          organizationId: org.id,
          name: 'Joiner content',
          doc: {},
          createdById: joiner.id,
        },
      });
      designId = design.id;

      await gate.$transaction(async (tx) => {
        // Hold the membership lock so deleteUser completes its stale
        // sole-member scan and then blocks before it can tear anything down.
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${org.id}))::text`;
        deletion = service.deleteUser(sole.id);
        await waitForAdvisoryWaiter(observer);

        // Another user's membership commits while deleteUser is still waiting.
        await writer.userOrganization.create({
          data: { userId: joiner.id, organizationId: org.id },
        });
      });

      await expect(deletion!).resolves.toEqual({ id: sole.id });

      expect(await prisma.organization.findUnique({ where: { id: org.id } })).not.toBeNull();
      expect(await prisma.design.findUnique({ where: { id: design.id } })).not.toBeNull();
      expect(
        await prisma.userOrganization.findUnique({
          where: { userId_organizationId: { userId: joiner.id, organizationId: org.id } },
        })
      ).not.toBeNull();
      expect(
        await prisma.userOrganization.findUnique({
          where: { userId_organizationId: { userId: sole.id, organizationId: org.id } },
        })
      ).toBeNull();
      expect(await prisma.user.findUnique({ where: { id: sole.id } })).toBeNull();
      expect(await prisma.user.findUnique({ where: { id: joiner.id } })).not.toBeNull();
    } finally {
      await deletion?.catch(() => undefined);
      await prisma.design.deleteMany({ where: { id: designId ?? '__none__' } });
      await prisma.userOrganization.deleteMany({ where: { user: { email: { in: emails } } } });
      await prisma.organization.deleteMany({ where: { id: orgId ?? '__none__' } });
      await prisma.user.deleteMany({ where: { email: { in: emails } } });
      await Promise.all([
        prisma.$disconnect(),
        gate.$disconnect(),
        observer.$disconnect(),
        writer.$disconnect(),
      ]);
    }
  });
});
