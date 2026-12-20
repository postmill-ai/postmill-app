import { HttpException } from '@nestjs/common';
import { inject, vi } from 'vitest';
import { PrismaClient, StorageProviderType } from '@prisma/client';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import {
  PrismaRepository,
  PrismaService,
  PrismaTransaction,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { OrganizationRepository } from '@postmill-ai/nestjs-libraries/database/prisma/organizations/organization.repository';
import { AuditRepository } from '@postmill-ai/nestjs-libraries/database/prisma/audit/audit.repository';
import { AuditService } from '@postmill-ai/nestjs-libraries/database/prisma/audit/audit.service';
import { StorageCleanupRepository } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage-cleanup.repository';
import { StorageCleanupService } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage-cleanup.service';
import { SubscriptionRepository } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/subscription.repository';
import { SubscriptionService } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/subscription.service';
import { PaymentsService } from '@postmill-ai/nestjs-libraries/payments/payments.service';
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
        queueOrganizationObjects: async () => ({ queued: 0 }),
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
        queueOrganizationObjects: async () => ({ queued: 0 }),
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
        queueOrganizationObjects: async () => ({ queued: 0 }),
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
        queueOrganizationObjects: async () => ({ queued: 0 }),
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

  it('deletes cleanly when a second organization authorized this org OAuth app', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const service = new DeletionService(
      prisma as unknown as PrismaService,
      {
        create: async () => ({}),
        createInTransaction: async () => ({}),
      } as any,
      {
        queueOrganizationObjects: async () => ({ queued: 0 }),
        processOrganizationTasks: async () => ({ removed: 0, pending: 0 }),
      } as any
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const orgIds: string[] = [];
    const userIds: string[] = [];
    const emails = [
      `oauth-owner-${suffix}@deletion.int`,
      `oauth-authorizer-${suffix}@deletion.int`,
    ];
    try {
      const owner = await prisma.user.create({
        data: { email: emails[0], providerName: 'LOCAL' },
      });
      const authorizer = await prisma.user.create({
        data: { email: emails[1], providerName: 'LOCAL' },
      });
      userIds.push(owner.id, authorizer.id);
      const appOwner = await prisma.organization.create({
        data: { name: `OAuth app owner ${suffix}` },
      });
      const authorizingOrg = await prisma.organization.create({
        data: { name: `OAuth authorizing org ${suffix}` },
      });
      orgIds.push(appOwner.id, authorizingOrg.id);
      await prisma.userOrganization.createMany({
        data: [
          { userId: owner.id, organizationId: appOwner.id },
          { userId: authorizer.id, organizationId: authorizingOrg.id },
        ],
      });
      const activeApp = await prisma.oAuthApp.create({
        data: {
          organizationId: appOwner.id,
          name: 'Active app',
          redirectUrl: 'https://example.test/cb',
          clientId: `client-active-${suffix}`,
          clientSecret: 'secret-active',
        },
      });
      const softDeletedApp = await prisma.oAuthApp.create({
        data: {
          organizationId: appOwner.id,
          name: 'Deleted app',
          redirectUrl: 'https://example.test/cb',
          clientId: `client-deleted-${suffix}`,
          clientSecret: 'secret-deleted',
          deletedAt: new Date(),
        },
      });
      await prisma.oAuthAuthorization.createMany({
        data: [
          {
            oauthAppId: activeApp.id,
            userId: authorizer.id,
            organizationId: authorizingOrg.id,
          },
          {
            oauthAppId: softDeletedApp.id,
            userId: authorizer.id,
            organizationId: authorizingOrg.id,
          },
        ],
      });

      await expect(service.deleteOrganization(appOwner.id)).resolves.toEqual({
        id: appOwner.id,
      });

      expect(
        await prisma.organization.findUnique({ where: { id: appOwner.id } })
      ).toBeNull();
      expect(
        await prisma.oAuthApp.count({ where: { organizationId: appOwner.id } })
      ).toBe(0);
      expect(
        await prisma.oAuthAuthorization.count({
          where: { oauthAppId: { in: [activeApp.id, softDeletedApp.id] } },
        })
      ).toBe(0);
      // The authorizing organization and its user survive.
      expect(
        await prisma.organization.findUnique({
          where: { id: authorizingOrg.id },
        })
      ).not.toBeNull();
      expect(
        await prisma.user.findUnique({ where: { id: authorizer.id } })
      ).not.toBeNull();
    } finally {
      await prisma.oAuthAuthorization.deleteMany({
        where: { organizationId: { in: orgIds.length ? orgIds : ['__none__'] } },
      });
      await prisma.oAuthApp.deleteMany({
        where: { organizationId: { in: orgIds.length ? orgIds : ['__none__'] } },
      });
      await prisma.userOrganization.deleteMany({
        where: { userId: { in: userIds.length ? userIds : ['__none__'] } },
      });
      await prisma.organization.deleteMany({
        where: { id: { in: orgIds.length ? orgIds : ['__none__'] } },
      });
      await prisma.user.deleteMany({ where: { email: { in: emails } } });
      await prisma.$disconnect();
    }
  });

  it('releaseOrganizationDeletionClaim releases a stuck vendor-cancelled claim', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const service = new DeletionService(
      prisma as unknown as PrismaService,
      {
        create: async () => ({}),
        createInTransaction: async () => ({}),
      } as any,
      {
        queueOrganizationObjects: async () => ({ queued: 0 }),
        processOrganizationTasks: async () => ({ removed: 0, pending: 0 }),
      } as any
    );
    let orgId: string | undefined;
    try {
      const org = await prisma.organization.create({
        data: { name: 'Stuck deletion claim' },
      });
      orgId = org.id;
      await prisma.organizationDeletionIntent.create({
        data: {
          organizationId: org.id,
          provider: 'stripe',
          customerRef: 'cus_stuck',
          status: 'vendor_canceled',
          vendorCanceledAt: new Date(),
        },
      });

      await expect(
        service.releaseOrganizationDeletionClaim(org.id)
      ).resolves.toEqual({ id: org.id, released: true });
      expect(
        await prisma.organizationDeletionIntent.findUnique({
          where: { organizationId: org.id },
        })
      ).toBeNull();
      await expect(
        service.releaseOrganizationDeletionClaim(org.id)
      ).resolves.toEqual({ id: org.id, released: false });
    } finally {
      await prisma.organizationDeletionIntent.deleteMany({
        where: { organizationId: orgId ?? '__none__' },
      });
      await prisma.organization.deleteMany({
        where: { id: orgId ?? '__none__' },
      });
      await prisma.$disconnect();
    }
  });

  it('releaseOrganizationDeletionClaim leaves an unconfirmed claim untouched', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const service = new DeletionService(
      prisma as unknown as PrismaService,
      {
        create: async () => ({}),
        createInTransaction: async () => ({}),
      } as any,
      {
        queueOrganizationObjects: async () => ({ queued: 0 }),
        processOrganizationTasks: async () => ({ removed: 0, pending: 0 }),
      } as any
    );
    let orgId: string | undefined;
    try {
      const org = await prisma.organization.create({
        data: { name: 'Pending deletion claim' },
      });
      orgId = org.id;
      await prisma.organizationDeletionIntent.create({
        data: { organizationId: org.id, status: 'pending' },
      });

      await expect(
        service.releaseOrganizationDeletionClaim(org.id)
      ).resolves.toEqual({ id: org.id, released: false });
      expect(
        await prisma.organizationDeletionIntent.findUnique({
          where: { organizationId: org.id },
        })
      ).not.toBeNull();
    } finally {
      await prisma.organizationDeletionIntent.deleteMany({
        where: { organizationId: orgId ?? '__none__' },
      });
      await prisma.organization.deleteMany({
        where: { id: orgId ?? '__none__' },
      });
      await prisma.$disconnect();
    }
  });

  it('erases an organization when render metadata is deleted or stale and queues only live objects', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const prismaService = prisma as unknown as PrismaService;
    const storage: Record<string, unknown> = {
      resolveStorageConfigIdsForPaths: async () => new Map(),
      snapshotForConfig: async () => {
        throw new Error('Storage config not found');
      },
      snapshotForBase: (id: string) => ({
        organizationId: id,
        baseStorage: true,
        type: StorageProviderType.LOCAL,
        version: 'v1',
        credentials: null,
        region: null,
        bucket: null,
        endpoint: null,
        publicUrl: null,
      }),
      removeObjectForSnapshot: async () => undefined,
    };
    const cleanup = new StorageCleanupService(
      new StorageCleanupRepository(prismaService),
      storage as any,
      {} as any
    );
    // Inspect the queued rows rather than draining them in this test.
    cleanup.processOrganizationTasks = async () => ({ removed: 0, pending: 0 });
    const service = new DeletionService(
      prismaService,
      {
        create: async () => ({}),
        createInTransaction: async () => ({}),
      } as any,
      cleanup
    );
    let orgId: string | undefined;
    try {
      const org = await prisma.organization.create({
        data: { name: 'Erasure stale render metadata' },
      });
      orgId = org.id;
      const file = await prisma.file.create({
        data: {
          name: 'live.png',
          path: '/uploads/live.png',
          organizationId: org.id,
        },
      });
      await prisma.templateStoreSubmission.create({
        data: {
          organizationId: org.id,
          submittedByUserId: 'user-1',
          sourceName: 'Stale render submission',
          sourceDoc: {},
          metadataJson: '{}',
          sellerAgreementVersion: 'agreement-1',
          idempotencyKey: 'stale-render-key',
          mode: 'video',
          status: 'cancelled',
          renders: [
            {
              outputId: 'output-1',
              fileId: 'deleted-file',
              status: 'deleted',
              storagePath: 'cloud/deleted.mp4',
              storageProviderId: 'removed-provider',
            },
            {
              outputId: 'output-2',
              fileId: 'missing-file',
              status: 'completed',
              storagePath: 'cloud/stale.mp4',
              storageProviderId: 'removed-provider',
            },
          ],
        },
      });

      await expect(service.deleteOrganization(org.id)).resolves.toEqual({
        id: org.id,
      });

      expect(
        await prisma.organization.findUnique({ where: { id: org.id } })
      ).toBeNull();
      expect(await prisma.file.findUnique({ where: { id: file.id } })).toBeNull();
      const tasks = await prisma.storageCleanupTask.findMany({
        where: { organizationId: org.id },
      });
      expect(tasks.map((task) => task.path)).toEqual(['/uploads/live.png']);
    } finally {
      if (orgId) {
        await prisma.storageCleanupTask.deleteMany({
          where: { organizationId: orgId },
        });
        await prisma.file.deleteMany({ where: { organizationId: orgId } });
        await prisma.templateStoreSubmission.deleteMany({
          where: { organizationId: orgId },
        });
        await prisma.storageProviderConfig.deleteMany({
          where: { organizationId: orgId },
        });
        await prisma.auditLog.deleteMany({
          where: { action: 'organization.delete', entityId: orgId },
        });
        await prisma.organization.deleteMany({ where: { id: orgId } });
      }
      await prisma.$disconnect();
    }
  });

  it.each([
    {
      label: 'secondary storage-owner resolution',
      configureStorage: (storage: Record<string, unknown>) => {
        storage.resolveStorageConfigIdsForPaths = async () => {
          throw new Error('config lookup failed');
        };
      },
    },
    {
      label: 'adapter snapshot',
      configureStorage: (storage: Record<string, unknown>) => {
        storage.snapshotForConfig = async () => {
          throw new Error('Storage config not found');
        };
      },
    },
  ])(
    'does not commit the erasure when $label fails, preserving the File and config rows',
    async ({ configureStorage }) => {
      const prisma = getTestPrisma(inject('dbUrl'));
      const prismaService = prisma as unknown as PrismaService;
      const storage: Record<string, unknown> = {
        resolveStorageConfigIdsForPaths: async () => new Map(),
        snapshotForConfig: async () => {
          throw new Error('unexpected snapshot call');
        },
        snapshotForBase: () => {
          throw new Error('unexpected base snapshot call');
        },
      };
      configureStorage(storage);
      const cleanup = new StorageCleanupService(
        new StorageCleanupRepository(prismaService),
        storage as any,
        {} as any
      );
      const service = new DeletionService(
        prismaService,
        {
          create: async () => ({}),
          createInTransaction: async () => ({}),
        } as any,
        cleanup
      );
      let orgId: string | undefined;
      try {
        const org = await prisma.organization.create({
          data: { name: 'Erasure cleanup blocker' },
        });
        orgId = org.id;
        const config = await prisma.storageProviderConfig.create({
          data: {
            organizationId: org.id,
            type: StorageProviderType.S3,
            name: 'BYO storage',
            bucket: 'bucket',
          },
        });
        const file = await prisma.file.create({
          data: {
            name: 'remote.mp4',
            path: 's3/org/remote.mp4',
            thumbnail: 's3/org/remote-thumb.jpg',
            organizationId: org.id,
            storageProviderId: config.id,
          },
        });

        await expect(service.deleteOrganization(org.id)).rejects.toThrow(
          /erasure aborted/
        );

        expect(
          await prisma.organization.findUnique({ where: { id: org.id } })
        ).not.toBeNull();
        expect(
          await prisma.file.findUnique({ where: { id: file.id } })
        ).not.toBeNull();
        expect(
          await prisma.storageProviderConfig.findUnique({
            where: { id: config.id },
          })
        ).not.toBeNull();
        expect(
          await prisma.storageCleanupTask.count({
            where: { organizationId: org.id },
          })
        ).toBe(0);
      } finally {
        if (orgId) {
          await prisma.storageCleanupTask.deleteMany({
            where: { organizationId: orgId },
          });
          await prisma.file.deleteMany({ where: { organizationId: orgId } });
          await prisma.storageProviderConfig.deleteMany({
            where: { organizationId: orgId },
          });
          await prisma.auditLog.deleteMany({
            where: { action: 'organization.delete', entityId: orgId },
          });
          await prisma.organization.deleteMany({ where: { id: orgId } });
        }
        await prisma.$disconnect();
      }
    }
  );
});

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

describe('DeletionService.deleteUser membership race (integration)', () => {
  it('keeps the organization and the joining membership when a join commits after the sole-member scan', async () => {
    const dbUrl = inject('dbUrl');
    const prisma = getTestPrisma(dbUrl);
    const gate = getTestPrisma(dbUrl);
    const observer = getTestPrisma(dbUrl);
    const writer = getTestPrisma(dbUrl);
    const service = new DeletionService(
      prisma as unknown as PrismaService,
      { create: async () => ({}), createInTransaction: async () => ({}) } as any,
      {
        queueOrganizationObjects: async () => ({ queued: 0 }),
        processOrganizationTasks: async () => ({ removed: 0, pending: 0 }),
      } as any
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const emails = [
      `sole-${suffix}@deletion-race.int`,
      `joiner-${suffix}@deletion-race.int`,
    ];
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
      const org = await prisma.organization.create({
        data: { name: 'Sole-member race' },
      });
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
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${org.id}))::text`;
        deletion = service.deleteUser(sole.id);
        await waitForAdvisoryWaiter(observer);

        await writer.userOrganization.create({
          data: { userId: joiner.id, organizationId: org.id },
        });
      });

      await expect(deletion!).resolves.toEqual({ id: sole.id });

      expect(
        await prisma.organization.findUnique({ where: { id: org.id } })
      ).not.toBeNull();
      expect(
        await prisma.design.findUnique({ where: { id: design.id } })
      ).not.toBeNull();
      expect(
        await prisma.userOrganization.findUnique({
          where: {
            userId_organizationId: {
              userId: joiner.id,
              organizationId: org.id,
            },
          },
        })
      ).not.toBeNull();
      expect(
        await prisma.userOrganization.findUnique({
          where: {
            userId_organizationId: {
              userId: sole.id,
              organizationId: org.id,
            },
          },
        })
      ).toBeNull();
      expect(
        await prisma.user.findUnique({ where: { id: sole.id } })
      ).toBeNull();
      expect(
        await prisma.user.findUnique({ where: { id: joiner.id } })
      ).not.toBeNull();
    } finally {
      await deletion?.catch(() => undefined);
      await prisma.design.deleteMany({ where: { id: designId ?? '__none__' } });
      await prisma.userOrganization.deleteMany({
        where: { user: { email: { in: emails } } },
      });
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

  it('rolls back a sole-member organization when the shared-org owner check rejects the same deletion', async () => {
    const dbUrl = inject('dbUrl');
    const prisma = getTestPrisma(dbUrl);
    const gate = getTestPrisma(dbUrl);
    const observer = getTestPrisma(dbUrl);
    const writer = getTestPrisma(dbUrl);
    const service = new DeletionService(
      prisma as unknown as PrismaService,
      { create: async () => ({}), createInTransaction: async () => ({}) } as any,
      {
        queueOrganizationObjects: async () => ({
          queued: 0,
        }),
        processOrganizationTasks: async () => ({ removed: 0, pending: 0 }),
      } as any
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const emails = [
      `deleting-${suffix}@deletion-combined-race.int`,
      `coowner-${suffix}@deletion-combined-race.int`,
    ];
    let soleOrgId: string | undefined;
    let sharedOrgId: string | undefined;
    let roleId: string | undefined;
    let deletion: Promise<{ id: string }> | undefined;

    try {
      const ownerRole = await prisma.appRole.create({
        data: { key: 'owner', name: 'Owner', isSystem: true },
      });
      roleId = ownerRole.id;
      const deleting = await prisma.user.create({
        data: { email: emails[0], providerName: 'LOCAL' },
      });
      const coowner = await prisma.user.create({
        data: { email: emails[1], providerName: 'LOCAL' },
      });
      const soleOrg = await prisma.organization.create({
        data: { name: `Sole org ${suffix}` },
      });
      soleOrgId = soleOrg.id;
      const sharedOrg = await prisma.organization.create({
        data: { name: `Shared org ${suffix}` },
      });
      sharedOrgId = sharedOrg.id;
      await prisma.userOrganization.createMany({
        data: [
          {
            userId: deleting.id,
            organizationId: soleOrg.id,
            roleId: ownerRole.id,
          },
          {
            userId: deleting.id,
            organizationId: sharedOrg.id,
            roleId: ownerRole.id,
          },
          {
            userId: coowner.id,
            organizationId: sharedOrg.id,
            roleId: ownerRole.id,
          },
        ],
      });
      await prisma.design.create({
        data: {
          organizationId: soleOrg.id,
          name: 'Sole org content that must survive',
          doc: {},
          createdById: deleting.id,
        },
      });

      await gate.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${soleOrg.id}))::text`;
        deletion = service.deleteUser(deleting.id);
        await waitForAdvisoryWaiter(observer);

        // The unlocked pre-check saw this co-owner. Demote them while account
        // deletion waits on the sole-member organization's membership lock.
        await writer.userOrganization.update({
          where: {
            userId_organizationId: {
              userId: coowner.id,
              organizationId: sharedOrg.id,
            },
          },
          data: { roleId: null },
        });
      });

      const error = await deletion!.catch((err) => err);
      expect(error).toBeInstanceOf(HttpException);
      expect(error.getStatus()).toBe(409);
      expect(error.message).toMatch(/last owner/i);

      // The shared-org rejection rolled back the sole-member organization too.
      expect(
        await prisma.organization.findUnique({ where: { id: soleOrg.id } })
      ).not.toBeNull();
      expect(
        await prisma.organization.findUnique({ where: { id: sharedOrg.id } })
      ).not.toBeNull();
      expect(
        await prisma.design.count({ where: { organizationId: soleOrg.id } })
      ).toBe(1);
      expect(
        await prisma.user.findUnique({ where: { id: deleting.id } })
      ).not.toBeNull();
      expect(
        await prisma.userOrganization.count({ where: { userId: deleting.id } })
      ).toBe(2);
    } finally {
      await deletion?.catch(() => undefined);
      const orgIds = [soleOrgId, sharedOrgId].filter(
        (id): id is string => !!id
      );
      await prisma.design.deleteMany({
        where: { organizationId: { in: orgIds } },
      });
      await prisma.userOrganization.deleteMany({
        where: {
          OR: [
            { user: { email: { in: emails } } },
            { organizationId: { in: orgIds } },
          ],
        },
      });
      await prisma.organization.deleteMany({
        where: { id: { in: orgIds } },
      });
      await prisma.user.deleteMany({ where: { email: { in: emails } } });
      if (roleId) {
        await prisma.appRole.deleteMany({ where: { id: roleId } });
      }
      await Promise.all([
        prisma.$disconnect(),
        gate.$disconnect(),
        observer.$disconnect(),
        writer.$disconnect(),
      ]);
    }
  });
});

describe('DeletionService vendor subscription cancellation (integration)', () => {
  function makeService(
    prisma: PrismaClient,
    cancelNow: any,
    options: { audit?: any; capabilities?: Record<string, any> } = {}
  ) {
    const prismaService = prisma as unknown as PrismaService;
    const repository = new SubscriptionRepository(
      new PrismaRepository<'subscription'>(prismaService),
      new PrismaRepository<'organization'>(prismaService),
      new PrismaRepository<'user'>(prismaService),
      new PrismaRepository<'credits'>(prismaService),
      new PrismaRepository<'usedCodes'>(prismaService),
      prismaService
    );
    const subscription = new SubscriptionService(repository, {} as any, {} as any);
    const capability = {
      name: 'stripe',
      isConfigured: () => true,
      cancelNow,
    };
    const capabilities = options.capabilities ?? {
      [capability.name]: capability,
    };
    const payments = new PaymentsService(
      subscription,
      {
        getOrgById: (id: string) =>
          prisma.organization.findUnique({ where: { id } }),
      } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        tryResolve: (id: string) => capabilities[id] ?? null,
      } as any
    );
    const deletion = new DeletionService(
      prismaService,
      options.audit ?? {
        create: async () => ({}),
        createInTransaction: async () => ({}),
      },
      {
        queueOrganizationObjects: async () => ({ queued: 0 }),
        processOrganizationTasks: async () => ({ removed: 0, pending: 0 }),
      } as any,
      payments
    );
    return { deletion, capability };
  }

  it('cancels a live vendor subscription at the vendor before deleting the organization rows', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    let orgId: string | undefined;
    const cancelNow = vi.fn(async () => {
      const [org, subscription] = await Promise.all([
        prisma.organization.findUnique({ where: { id: orgId! } }),
        prisma.subscription.findUnique({ where: { organizationId: orgId! } }),
      ]);
      expect(org).not.toBeNull();
      expect(subscription).not.toBeNull();
      return { canceled: true };
    });
    const { deletion } = makeService(prisma, cancelNow);
    try {
      const org = await prisma.organization.create({
        data: {
          name: 'Vendor subscription deletion',
          paymentId: 'cus_live',
          paymentProvider: 'stripe',
        },
      });
      orgId = org.id;
      await prisma.subscription.create({
        data: {
          organizationId: org.id,
          subscriptionTier: 'PRO',
          totalChannels: 10,
          provider: 'stripe',
        },
      });

      await expect(deletion.deleteOrganization(org.id)).resolves.toEqual({
        id: org.id,
      });

      expect(cancelNow).toHaveBeenCalledWith('cus_live');
      expect(
        await prisma.organization.findUnique({ where: { id: org.id } })
      ).toBeNull();
      expect(
        await prisma.subscription.findUnique({
          where: { organizationId: org.id },
        })
      ).toBeNull();
    } finally {
      await prisma.subscription.deleteMany({
        where: { organizationId: orgId ?? '__none__' },
      });
      await prisma.organization.deleteMany({
        where: { id: orgId ?? '__none__' },
      });
      await prisma.$disconnect();
    }
  });

  it('leaves the organization and subscription intact when the vendor cancellation fails', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    let orgId: string | undefined;
    const cancelNow = vi.fn().mockRejectedValue(new Error('stripe unavailable'));
    const { deletion } = makeService(prisma, cancelNow);
    try {
      const org = await prisma.organization.create({
        data: {
          name: 'Vendor failure deletion',
          paymentId: 'cus_fail',
          paymentProvider: 'stripe',
        },
      });
      orgId = org.id;
      const subscription = await prisma.subscription.create({
        data: {
          organizationId: org.id,
          subscriptionTier: 'PRO',
          totalChannels: 10,
          provider: 'stripe',
        },
      });

      await expect(deletion.deleteOrganization(org.id)).rejects.toMatchObject({
        status: 400,
        message: expect.stringContaining('stripe unavailable'),
      });

      expect(cancelNow).toHaveBeenCalledWith('cus_fail');
      expect(
        await prisma.organization.findUnique({ where: { id: org.id } })
      ).not.toBeNull();
      expect(
        await prisma.subscription.findUnique({ where: { id: subscription.id } })
      ).not.toBeNull();
    } finally {
      await prisma.subscription.deleteMany({
        where: { organizationId: orgId ?? '__none__' },
      });
      await prisma.organization.deleteMany({
        where: { id: orgId ?? '__none__' },
      });
      await prisma.$disconnect();
    }
  });

  it('cancels a sole-member organization subscription before erasing the account', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const email = `sole-vendor-${Date.now()}@deletion.int`;
    let orgId: string | undefined;
    const cancelNow = vi.fn().mockResolvedValue({ canceled: true });
    const { deletion } = makeService(prisma, cancelNow);
    try {
      const user = await prisma.user.create({
        data: { email, providerName: 'LOCAL' },
      });
      const org = await prisma.organization.create({
        data: {
          name: 'Sole vendor subscription deletion',
          paymentId: 'cus_sole',
          paymentProvider: 'stripe',
        },
      });
      orgId = org.id;
      await prisma.userOrganization.create({
        data: { userId: user.id, organizationId: org.id },
      });
      await prisma.subscription.create({
        data: {
          organizationId: org.id,
          subscriptionTier: 'PRO',
          totalChannels: 10,
          provider: 'stripe',
        },
      });

      await expect(deletion.deleteUser(user.id)).resolves.toEqual({ id: user.id });

      expect(cancelNow).toHaveBeenCalledWith('cus_sole');
      expect(await prisma.user.findUnique({ where: { id: user.id } })).toBeNull();
      expect(
        await prisma.organization.findUnique({ where: { id: org.id } })
      ).toBeNull();
      expect(
        await prisma.subscription.findUnique({
          where: { organizationId: org.id },
        })
      ).toBeNull();
    } finally {
      await prisma.subscription.deleteMany({
        where: { organizationId: orgId ?? '__none__' },
      });
      await prisma.userOrganization.deleteMany({
        where: { organizationId: orgId ?? '__none__' },
      });
      await prisma.organization.deleteMany({
        where: { id: orgId ?? '__none__' },
      });
      await prisma.user.deleteMany({ where: { email } });
      await prisma.$disconnect();
    }
  });

  it('deletes a manual subscription organization without making a vendor call', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    let orgId: string | undefined;
    const cancelNow = vi.fn();
    const { deletion } = makeService(prisma, cancelNow);
    try {
      const org = await prisma.organization.create({
        data: { name: 'Manual subscription deletion' },
      });
      orgId = org.id;
      await prisma.organization.update({
        where: { id: org.id },
        data: {
          paymentId: `manual:${org.id}`,
          paymentProvider: 'manual',
        },
      });
      await prisma.subscription.create({
        data: {
          organizationId: org.id,
          subscriptionTier: 'AGENCY',
          totalChannels: 100,
          provider: 'manual',
        },
      });

      await expect(deletion.deleteOrganization(org.id)).resolves.toEqual({
        id: org.id,
      });

      expect(cancelNow).not.toHaveBeenCalled();
      expect(
        await prisma.organization.findUnique({ where: { id: org.id } })
      ).toBeNull();
    } finally {
      await prisma.subscription.deleteMany({
        where: { organizationId: orgId ?? '__none__' },
      });
      await prisma.organization.deleteMany({
        where: { id: orgId ?? '__none__' },
      });
      await prisma.$disconnect();
    }
  });
  it('leaves a sole-member subscription uncancelled when another member joins after the sole-member scan', async () => {
    const dbUrl = inject('dbUrl');
    const prisma = getTestPrisma(dbUrl);
    const gate = getTestPrisma(dbUrl);
    const observer = getTestPrisma(dbUrl);
    const writer = getTestPrisma(dbUrl);
    const cancelNow = vi.fn().mockResolvedValue({ canceled: true });
    const { deletion } = makeService(prisma, cancelNow);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const emails = [
      `vendor-sole-${suffix}@deletion-race.int`,
      `vendor-joiner-${suffix}@deletion-race.int`,
    ];
    let orgId: string | undefined;
    let deletionPromise: Promise<{ id: string }> | undefined;

    try {
      const sole = await prisma.user.create({
        data: { email: emails[0], providerName: 'LOCAL' },
      });
      const joiner = await prisma.user.create({
        data: { email: emails[1], providerName: 'LOCAL' },
      });
      const org = await prisma.organization.create({
        data: {
          name: `Vendor race ${suffix}`,
          paymentId: 'cus_race',
          paymentProvider: 'stripe',
        },
      });
      orgId = org.id;
      await prisma.userOrganization.create({
        data: { userId: sole.id, organizationId: org.id },
      });
      await prisma.subscription.create({
        data: {
          organizationId: org.id,
          subscriptionTier: 'PRO',
          totalChannels: 10,
          provider: 'stripe',
        },
      });

      await gate.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${org.id}))::text`;
        deletionPromise = deletion.deleteUser(sole.id);
        await waitForAdvisoryWaiter(observer);

        await writer.userOrganization.create({
          data: { userId: joiner.id, organizationId: org.id },
        });
      });

      await expect(deletionPromise!).resolves.toEqual({ id: sole.id });

      expect(cancelNow).not.toHaveBeenCalled();
      expect(
        await prisma.organization.findUnique({ where: { id: org.id } })
      ).not.toBeNull();
      expect(
        await prisma.subscription.findUnique({
          where: { organizationId: org.id },
        })
      ).not.toBeNull();
      expect(
        await prisma.userOrganization.findUnique({
          where: {
            userId_organizationId: {
              userId: joiner.id,
              organizationId: org.id,
            },
          },
        })
      ).not.toBeNull();
      expect(
        await prisma.organizationDeletionIntent.findUnique({
          where: { organizationId: org.id },
        })
      ).toBeNull();
    } finally {
      await deletionPromise?.catch(() => undefined);
      await prisma.organizationDeletionIntent.deleteMany({
        where: { organizationId: orgId ?? '__none__' },
      });
      await prisma.subscription.deleteMany({
        where: { organizationId: orgId ?? '__none__' },
      });
      await prisma.userOrganization.deleteMany({
        where: { user: { email: { in: emails } } },
      });
      await prisma.organization.deleteMany({
        where: { id: orgId ?? '__none__' },
      });
      await prisma.user.deleteMany({ where: { email: { in: emails } } });
      await Promise.all([
        prisma.$disconnect(),
        gate.$disconnect(),
        observer.$disconnect(),
        writer.$disconnect(),
      ]);
    }
  });

  it('leaves every earlier organization untouched when a later organization fails preflight', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const cancelNow = vi.fn().mockResolvedValue({ canceled: true });
    const { deletion } = makeService(prisma, cancelNow);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const email = `preflight-${suffix}@deletion.int`;
    const orgIds: string[] = [];

    try {
      const user = await prisma.user.create({
        data: { email, providerName: 'LOCAL' },
      });
      const orgA = await prisma.organization.create({
        data: {
          name: `Preflight A ${suffix}`,
          paymentId: 'cus_preflight_a',
          paymentProvider: 'stripe',
        },
      });
      orgIds.push(orgA.id);
      const orgB = await prisma.organization.create({
        data: {
          name: `Preflight B ${suffix}`,
          paymentId: 'I-preflight-b',
          paymentProvider: 'paypal',
        },
      });
      orgIds.push(orgB.id);
      await prisma.userOrganization.createMany({
        data: [
          { userId: user.id, organizationId: orgA.id },
          { userId: user.id, organizationId: orgB.id },
        ],
      });
      await prisma.subscription.createMany({
        data: [
          {
            organizationId: orgA.id,
            subscriptionTier: 'PRO',
            totalChannels: 10,
            provider: 'stripe',
          },
          {
            organizationId: orgB.id,
            subscriptionTier: 'PRO',
            totalChannels: 10,
            provider: 'paypal',
          },
        ],
      });

      await expect(deletion.deleteUser(user.id)).rejects.toThrow(
        /paypal subscription that cannot be cancelled because the provider is no longer configured/
      );

      expect(cancelNow).not.toHaveBeenCalled();
      for (const orgId of orgIds) {
        expect(
          await prisma.organization.findUnique({ where: { id: orgId } })
        ).not.toBeNull();
        expect(
          await prisma.subscription.findUnique({
            where: { organizationId: orgId },
          })
        ).not.toBeNull();
        expect(
          await prisma.organizationDeletionIntent.findUnique({
            where: { organizationId: orgId },
          })
        ).toBeNull();
      }
      expect(
        await prisma.user.findUnique({ where: { id: user.id } })
      ).not.toBeNull();
    } finally {
      for (const orgId of orgIds) {
        await prisma.organizationDeletionIntent.deleteMany({
          where: { organizationId: orgId },
        });
      }
      await prisma.subscription.deleteMany({
        where: { organizationId: { in: orgIds.length ? orgIds : ['__none__'] } },
      });
      await prisma.userOrganization.deleteMany({
        where: { organizationId: { in: orgIds.length ? orgIds : ['__none__'] } },
      });
      await prisma.organization.deleteMany({
        where: { id: { in: orgIds.length ? orgIds : ['__none__'] } },
      });
      await prisma.user.deleteMany({ where: { email } });
      await prisma.$disconnect();
    }
  });

  it('keeps a durable cancellation intent and completes the erasure on retry after a local teardown failure', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const cancelNow = vi.fn().mockResolvedValue({ canceled: true });
    let failAudit = true;
    const { deletion: failingDeletion } = makeService(prisma, cancelNow, {
      audit: {
        create: async () => ({}),
        createInTransaction: async () => {
          if (failAudit) {
            throw new Error('audit unavailable');
          }
          return {};
        },
      },
    });
    const { deletion: healthyDeletion } = makeService(prisma, cancelNow);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const email = `recovery-${suffix}@deletion.int`;
    const orgName = `Recovery ${suffix}`;
    let orgId: string | undefined;

    try {
      const user = await prisma.user.create({
        data: { email, providerName: 'LOCAL' },
      });
      const org = await prisma.organization.create({
        data: {
          name: orgName,
          paymentId: 'cus_recovery',
          paymentProvider: 'stripe',
        },
      });
      orgId = org.id;
      await prisma.userOrganization.create({
        data: { userId: user.id, organizationId: org.id },
      });
      const subscription = await prisma.subscription.create({
        data: {
          organizationId: org.id,
          subscriptionTier: 'PRO',
          totalChannels: 10,
          provider: 'stripe',
          providerSubscriptionRef: 'sub_recovery',
          identifier: 'purchase_recovery',
        },
      });

      const error = await failingDeletion
        .deleteOrganization(org.id)
        .catch((err) => err);
      expect(error).toBeInstanceOf(HttpException);
      expect(error.message).toContain('local deletion failed: audit unavailable');
      expect(error.message).toContain('Retry deleting the organization');

      expect(cancelNow).toHaveBeenCalledTimes(1);
      expect(
        await prisma.organization.findUnique({ where: { id: org.id } })
      ).not.toBeNull();
      const intent = await prisma.organizationDeletionIntent.findUnique({
        where: { organizationId: org.id },
      });
      expect(intent).not.toBeNull();
      expect(intent!.vendorCanceledAt).not.toBeNull();
      expect(intent!.lastError).toContain('audit unavailable');
      expect(intent).toMatchObject({
        canceledSubscriptionId: subscription.id,
        canceledSubscriptionProvider: 'stripe',
        canceledSubscriptionRef: 'sub_recovery',
        canceledSubscriptionIdentifier: 'purchase_recovery',
      });

      failAudit = false;
      await expect(healthyDeletion.deleteOrganization(org.id)).resolves.toEqual({
        id: org.id,
      });
      expect(
        await prisma.organization.findUnique({ where: { id: org.id } })
      ).toBeNull();
      expect(
        await prisma.organizationDeletionIntent.findUnique({
          where: { organizationId: org.id },
        })
      ).toBeNull();
    } finally {
      await prisma.organizationDeletionIntent.deleteMany({
        where: { organizationId: orgId ?? '__none__' },
      });
      await prisma.subscription.deleteMany({
        where: { organizationId: orgId ?? '__none__' },
      });
      await prisma.userOrganization.deleteMany({
        where: { organizationId: orgId ?? '__none__' },
      });
      await prisma.organization.deleteMany({
        where: { id: orgId ?? '__none__' },
      });
      await prisma.user.deleteMany({ where: { email } });
      await prisma.$disconnect();
    }
  });

  it('keeps membership blocked by the just-cancelled live row until a new subscription binding admits the invite', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const cancelNow = vi.fn().mockResolvedValue({ canceled: true });
    const { deletion } = makeService(prisma, cancelNow, {
      audit: {
        create: async () => ({}),
        createInTransaction: async () => {
          throw new Error('audit unavailable');
        },
      },
    });
    const repository = new OrganizationRepository(
      new PrismaRepository<'organization'>(prisma as unknown as PrismaService),
      new PrismaRepository<'userOrganization'>(prisma as unknown as PrismaService),
      new PrismaRepository<'user'>(prisma as unknown as PrismaService),
      new PrismaRepository<'storageProviderConfig'>(prisma as unknown as PrismaService),
      new PrismaRepository<'appRole'>(prisma as unknown as PrismaService),
      new PrismaTransaction(prisma as unknown as PrismaService)
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const joinerEmail = `claim-joiner-${suffix}@deletion.int`;
    const inviteId = `claim-invite-${suffix}`;
    let orgId: string | undefined;
    let joinerId: string | undefined;
    let roleId: string | undefined;

    try {
      const joiner = await prisma.user.create({
        data: { email: joinerEmail, providerName: 'LOCAL' },
      });
      joinerId = joiner.id;
      const role = await prisma.appRole.create({
        data: { key: 'member', name: 'Member', isSystem: true },
      });
      roleId = role.id;
      const org = await prisma.organization.create({
        data: {
          name: `Claim binding ${suffix}`,
          paymentId: `cus_claim_${suffix}`,
          paymentProvider: 'stripe',
        },
      });
      orgId = org.id;
      const subscription = await prisma.subscription.create({
        data: {
          organizationId: org.id,
          subscriptionTier: 'PRO',
          totalChannels: 10,
          provider: 'stripe',
          providerSubscriptionRef: `sub_old_${suffix}`,
          identifier: `old_${suffix}`,
        },
      });

      await expect(deletion.deleteOrganization(org.id)).rejects.toThrow(
        /audit unavailable/
      );

      // The vendor-cancelled claim exists while the untouched local row still
      // looks live; admission must refuse and keep the claim.
      await expect(
        repository.addUserToOrg(joiner.id, inviteId, org.id, 'USER')
      ).resolves.toBe(false);
      expect(
        await prisma.userOrganization.count({
          where: { userId: joiner.id, organizationId: org.id },
        })
      ).toBe(0);
      await expect(
        prisma.organizationDeletionIntent.findUnique({
          where: { organizationId: org.id },
        })
      ).resolves.toMatchObject({
        vendorCanceledAt: expect.any(Date),
        canceledSubscriptionId: subscription.id,
        canceledSubscriptionProvider: 'stripe',
        canceledSubscriptionRef: `sub_old_${suffix}`,
        canceledSubscriptionIdentifier: `old_${suffix}`,
      });

      // A new live binding replaces the cancelled subscription's identity.
      await prisma.subscription.update({
        where: { organizationId: org.id },
        data: {
          provider: 'manual',
          identifier: `new_${suffix}`,
        },
      });
      await expect(
        repository.addUserToOrg(joiner.id, inviteId, org.id, 'USER')
      ).resolves.toMatchObject({ userId: joiner.id, organizationId: org.id });
      await expect(
        prisma.organizationDeletionIntent.findUnique({
          where: { organizationId: org.id },
        })
      ).resolves.toBeNull();
    } finally {
      await prisma.organizationDeletionIntent.deleteMany({
        where: { organizationId: orgId ?? '__none__' },
      });
      await prisma.subscription.deleteMany({
        where: { organizationId: orgId ?? '__none__' },
      });
      await prisma.userOrganization.deleteMany({
        where: { organizationId: orgId ?? '__none__' },
      });
      await prisma.organization.deleteMany({
        where: { id: orgId ?? '__none__' },
      });
      await prisma.user.deleteMany({
        where: { id: joinerId ?? '__none__' },
      });
      await prisma.appRole.deleteMany({
        where: { id: roleId ?? '__none__' },
      });
      await prisma.$disconnect();
    }
  });

  it('clears every uncancelled claim when the first of several vendor cancellations fails', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    let cancelCalls = 0;
    const cancelNow = vi.fn(async () => {
      if (cancelCalls++ === 0) {
        throw new Error('stripe unavailable');
      }
      return { canceled: true };
    });
    const { deletion } = makeService(prisma, cancelNow);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const email = `aborted-${suffix}@deletion.int`;
    const orgIds: string[] = [];

    try {
      const user = await prisma.user.create({
        data: { email, providerName: 'LOCAL' },
      });
      for (const label of ['a', 'b']) {
        const org = await prisma.organization.create({
          data: {
            name: `Aborted deletion ${label} ${suffix}`,
            paymentId: `cus_aborted_${label}_${suffix}`,
            paymentProvider: 'stripe',
          },
        });
        orgIds.push(org.id);
        await prisma.userOrganization.create({
          data: { userId: user.id, organizationId: org.id },
        });
        await prisma.subscription.create({
          data: {
            organizationId: org.id,
            subscriptionTier: 'PRO',
            totalChannels: 10,
            provider: 'stripe',
          },
        });
      }

      await expect(deletion.deleteUser(user.id)).rejects.toMatchObject({
        status: 400,
        message: expect.stringContaining('stripe unavailable'),
      });

      // The first cancellation aborted the deletion; the second organization
      // was never processed. Neither may keep a pending deletion claim.
      expect(cancelNow).toHaveBeenCalledTimes(1);
      expect(await prisma.user.findUnique({ where: { id: user.id } })).not.toBeNull();
      for (const orgId of orgIds) {
        expect(
          await prisma.organization.findUnique({ where: { id: orgId } })
        ).not.toBeNull();
        expect(
          await prisma.subscription.findUnique({
            where: { organizationId: orgId },
          })
        ).not.toBeNull();
        expect(
          await prisma.organizationDeletionIntent.findUnique({
            where: { organizationId: orgId },
          })
        ).toBeNull();
      }
    } finally {
      await prisma.organizationDeletionIntent.deleteMany({
        where: { organizationId: { in: orgIds.length ? orgIds : ['__none__'] } },
      });
      await prisma.subscription.deleteMany({
        where: { organizationId: { in: orgIds.length ? orgIds : ['__none__'] } },
      });
      await prisma.userOrganization.deleteMany({
        where: { organizationId: { in: orgIds.length ? orgIds : ['__none__'] } },
      });
      await prisma.organization.deleteMany({
        where: { id: { in: orgIds.length ? orgIds : ['__none__'] } },
      });
      await prisma.user.deleteMany({ where: { email } });
      await prisma.$disconnect();
    }
  });
});
