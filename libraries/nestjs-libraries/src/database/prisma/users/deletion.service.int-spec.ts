import { inject } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import {
  PrismaRepository,
  PrismaService,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { AuditRepository } from '@postmill-ai/nestjs-libraries/database/prisma/audit/audit.repository';
import { AuditService } from '@postmill-ai/nestjs-libraries/database/prisma/audit/audit.service';
import { DeletionService } from './deletion.service';

describe('DeletionService.deleteUser (integration)', () => {
  it('deletes a member whose DesignBatch/DesignVersion/FederationGrant rows sit in a shared org', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const service = new DeletionService(
      prisma as unknown as PrismaService,
      {
        create: async () => ({}),
      } as any,
      {
        queueOrganizationObjects: async () => ({
          queued: 0,
          unreachable: [] as string[],
        }),
        processOrganizationTasks: async () => ({ removed: 0, pending: 0 }),
      } as any
    );
    let orgId: string | undefined;
    let spoolDir: string | undefined;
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
      // The MEMBER's Bulk Create batch and one of the designs it produced.
      // Both are erased with the account (DesignBatch.createdById is RESTRICT).
      const batch = await prisma.designBatch.create({
        data: {
          organizationId: org.id,
          createdById: member.id,
          name: 'Member bulk batch',
          jobId: 'deletion-int-member-batch',
        },
      });
      const memberDesign = await prisma.design.create({
        data: {
          organizationId: org.id,
          name: 'Member batch design',
          doc: {},
          createdById: member.id,
          batchId: batch.id,
        },
      });
      await prisma.federationGrant.create({
        data: { userId: member.id, organizationId: org.id, redirectUri: 'https://rp.example/cb' },
      });
      spoolDir = mkdtempSync(path.join(tmpdir(), 'deletion-int-spool-'));
      const spoolPath = path.join(spoolDir, 'member-export.zip');
      writeFileSync(spoolPath, 'encrypted archive', { mode: 0o600 });
      await prisma.orgPortabilityJob.create({
        data: {
          organizationId: org.id,
          ownerId: member.id,
          kind: 'export',
          status: 'completed',
          spoolPath,
          archiveSha256: 'member-export-sha',
          expiresAt: new Date(Date.now() + 24 * 3_600_000),
        },
      });

      await expect(service.deleteUser(member.id)).resolves.toEqual({ id: member.id });

      expect(await prisma.user.findUnique({ where: { id: member.id } })).toBeNull();
      // The member-owned export archive is removed with the job row while the
      // shared organization and the owner's own jobs survive.
      expect(await prisma.orgPortabilityJob.count({ where: { ownerId: member.id } })).toBe(0);
      expect(existsSync(spoolPath)).toBe(false);
      // The version the member saved on the TEAMMATE's design is preserved,
      // anonymized to createdById = null via the SetNull FK.
      const saved = await prisma.designVersion.findUnique({ where: { id: version.id } });
      expect(saved).not.toBeNull();
      expect(saved!.createdById).toBeNull();
      // The member's batch and its design are erased with the account.
      expect(await prisma.designBatch.findUnique({ where: { id: batch.id } })).toBeNull();
      expect(await prisma.design.findUnique({ where: { id: memberDesign.id } })).toBeNull();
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
      await prisma.designBatch.deleteMany({ where: { organizationId: orgId ?? '__none__' } });
      await prisma.organization.deleteMany({ where: { id: orgId ?? '__none__' } });
      await prisma.user.deleteMany({ where: { email: { in: emails } } });
      if (spoolDir) rmSync(spoolDir, { recursive: true, force: true });
      await prisma.$disconnect();
    }
  });

  it('deleteOrganization removes analytics shares and org-wide alert rules', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const service = new DeletionService(
      prisma as unknown as PrismaService,
      {
        create: async () => ({}),
        // #1519 writes the erasure tombstone via createInTransaction.
        createInTransaction: async () => ({}),
      } as any,
      {
        queueOrganizationObjects: async () => ({
          queued: 0,
          unreachable: [] as string[],
        }),
        processOrganizationTasks: async () => ({ removed: 0, pending: 0 }),
      } as any
    );
    let orgId: string | undefined;
    try {
      const org = await prisma.organization.create({ data: { name: 'Analytics teardown' } });
      orgId = org.id;
      const share = await prisma.analyticsShare.create({
        data: {
          organizationId: org.id,
          token: `${org.id.replace(/-/g, '')}${'0'.repeat(32)}`.slice(0, 64),
          enabled: true,
          config: { rangePreset: '7d' },
        },
      });
      const rule = await prisma.analyticsAlertRule.create({
        data: {
          organizationId: org.id,
          integrationId: null,
          metric: 'views',
          comparator: 'gte',
          threshold: 100,
        },
      });

      await expect(service.deleteOrganization(org.id)).resolves.toEqual({ id: org.id });

      expect(await prisma.organization.findUnique({ where: { id: org.id } })).toBeNull();
      expect(await prisma.analyticsShare.findUnique({ where: { id: share.id } })).toBeNull();
      expect(await prisma.analyticsAlertRule.findUnique({ where: { id: rule.id } })).toBeNull();
    } finally {
      if (orgId) {
        await prisma.analyticsShare.deleteMany({ where: { organizationId: orgId } });
        await prisma.analyticsAlertRule.deleteMany({ where: { organizationId: orgId } });
        await prisma.organization.deleteMany({ where: { id: orgId } });
      }
      await prisma.$disconnect();
    }
  });

  it('rejects deleting the sole enabled owner of a shared org', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const service = new DeletionService(
      prisma as unknown as PrismaService,
      {
        create: async () => ({}),
      } as any,
      {
        queueOrganizationObjects: async () => ({
          queued: 0,
          unreachable: [] as string[],
        }),
        processOrganizationTasks: async () => ({ removed: 0, pending: 0 }),
      } as any
    );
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
});

describe('DeletionService.deleteOrganization (integration)', () => {
  it('persists a durable organization.delete tombstone without an FK violation', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const prismaService = prisma as unknown as PrismaService;
    const service = new DeletionService(
      prismaService,
      new AuditService(
        new AuditRepository(new PrismaRepository<'auditLog'>(prismaService))
      ),
      {
        queueOrganizationObjects: async () => ({
          queued: 0,
          unreachable: [] as string[],
        }),
        processOrganizationTasks: async () => ({ removed: 0, pending: 0 }),
      } as any
    );
    let orgId: string | undefined;
    try {
      const org = await prisma.organization.create({
        data: { name: 'Organization to erase' },
      });
      orgId = org.id;
      // An ordinary, org-scoped audit row that the teardown must still erase.
      await prisma.auditLog.create({
        data: {
          organizationId: org.id,
          action: 'storage.update',
          entity: 'storage_provider',
          entityId: 'cfg-1',
        },
      });

      await expect(
        service.deleteOrganization(org.id, { userId: 'actor-1' })
      ).resolves.toEqual({ id: org.id });

      expect(
        await prisma.organization.findUnique({ where: { id: org.id } })
      ).toBeNull();
      // Ordinary child audit rows are erased with the org.
      expect(
        await prisma.auditLog.count({ where: { organizationId: org.id } })
      ).toBe(0);

      // The erasure tombstone survives with a null organizationId (written after
      // the org row is gone); the deleted id stays in entityId/details.
      const tombstone = await prisma.auditLog.findFirst({
        where: { action: 'organization.delete', entityId: org.id },
      });
      expect(tombstone).not.toBeNull();
      expect(tombstone!.organizationId).toBeNull();
      expect(tombstone!.userId).toBe('actor-1');
      expect(JSON.parse(tombstone!.details!)).toMatchObject({
        actorUserId: 'actor-1',
        deletedOrganizationId: org.id,
      });
    } finally {
      if (orgId) {
        await prisma.auditLog.deleteMany({
          where: { action: 'organization.delete', entityId: orgId },
        });
        await prisma.organization.deleteMany({ where: { id: orgId } });
      }
      await prisma.$disconnect();
    }
  });
});
