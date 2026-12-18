import { inject } from 'vitest';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { OrgPortabilityRepository } from './org-portability.repository';

describe('OrgPortabilityRepository export recovery (integration)', () => {
  it('re-dispatches only stale processing exports and lets a retry reclaim them', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new OrgPortabilityRepository(prisma as any);
    let userId: string | undefined;
    let organizationId: string | undefined;
    try {
      const user = await prisma.user.create({
        data: { email: 'export-recovery@example.test', providerName: 'LOCAL' },
      });
      userId = user.id;
      const organization = await prisma.organization.create({
        data: { name: 'Export recovery organization' },
      });
      organizationId = organization.id;
      const createJob = (status: string) => prisma.orgPortabilityJob.create({
        data: {
          organizationId: organization.id,
          ownerId: user.id,
          kind: 'export',
          status,
          archiveKeyCiphertext: 'v2:temporary-archive-key',
          expiresAt: new Date(Date.now() + 3_600_000),
        },
      });
      const fresh = await createJob('processing');
      const stale = await createJob('processing');
      const staleAt = new Date(Date.now() - 2 * 3_600_000);
      await prisma.$executeRaw`UPDATE "OrgPortabilityJob" SET "updatedAt" = ${staleAt} WHERE "id" = ${stale.id}`;
      const staleBefore = new Date(Date.now() - 3_600_000);

      await expect(repository.staleExportJobs(staleBefore)).resolves.toEqual([
        expect.objectContaining({ id: stale.id, claimToken: null }),
      ]);
      await expect(repository.claimExportJob(fresh.id, 'claim-fresh')).resolves.toEqual({ count: 0 });
      await expect(repository.claimExportJob(stale.id, 'claim-stale')).resolves.toEqual({ count: 1 });
      await expect(repository.staleExportJobs(staleBefore)).resolves.toEqual([]);

      const reclaimed = await prisma.orgPortabilityJob.findUnique({ where: { id: stale.id } });
      expect(reclaimed).toMatchObject({ status: 'processing', error: null, claimToken: 'claim-stale' });
    } finally {
      if (organizationId) {
        await prisma.orgPortabilityJob
          .deleteMany({ where: { organizationId } })
          .catch(() => undefined);
        await prisma.organization
          .delete({ where: { id: organizationId } })
          .catch(() => undefined);
      }
      if (userId) {
        await prisma.user.delete({ where: { id: userId } }).catch(() => undefined);
      }
      await prisma.$disconnect();
    }
  });

  it('keeps a heartbeating export claim healthy across the stale threshold and fences old owners', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new OrgPortabilityRepository(prisma as any);
    let userId: string | undefined;
    let organizationId: string | undefined;
    try {
      const user = await prisma.user.create({
        data: { email: 'export-heartbeat@example.test', providerName: 'LOCAL' },
      });
      userId = user.id;
      const organization = await prisma.organization.create({
        data: { name: 'Export heartbeat organization' },
      });
      organizationId = organization.id;
      const job = await prisma.orgPortabilityJob.create({
        data: {
          organizationId: organization.id,
          ownerId: user.id,
          kind: 'export',
          status: 'pending',
          archiveKeyCiphertext: 'v2:temporary-archive-key',
          expiresAt: new Date(Date.now() + 3_600_000),
        },
      });
      const staleAt = new Date(Date.now() - 2 * 3_600_000);
      const staleBefore = new Date(Date.now() - 3_600_000);
      const setUpdatedAt = (value: Date) => prisma.$executeRaw`
        UPDATE "OrgPortabilityJob" SET "updatedAt" = ${value} WHERE "id" = ${job.id}
      `;

      await expect(repository.claimExportJob(job.id, 'claim-a')).resolves.toEqual({ count: 1 });
      await setUpdatedAt(staleAt);
      await expect(repository.renewExportClaim(job.id, 'claim-a')).resolves.toEqual({ count: 1 });
      await expect(repository.staleExportJobs(staleBefore)).resolves.toEqual([]);

      // A worker that stops heartbeating can be reclaimed, but its old token can no longer
      // renew, fail, or complete the job the new worker owns.
      await setUpdatedAt(staleAt);
      await expect(repository.claimExportJob(job.id, 'claim-b')).resolves.toEqual({ count: 1 });
      await expect(repository.renewExportClaim(job.id, 'claim-a')).resolves.toEqual({ count: 0 });
      await expect(repository.failExportJob(job.id, 'old failure', 'claim-a')).resolves.toEqual({ count: 0 });
      await expect(repository.completeExportJob(job.id, {
        spoolPath: '/spool/old.zip',
        archiveSha256: 'a'.repeat(64),
        progress: {},
      }, 'claim-a')).resolves.toEqual({ count: 0 });
      await expect(prisma.orgPortabilityJob.findUnique({ where: { id: job.id } }))
        .resolves.toMatchObject({ status: 'processing', claimToken: 'claim-b' });

      await expect(repository.completeExportJob(job.id, {
        spoolPath: '/spool/new.zip',
        archiveSha256: 'b'.repeat(64),
        progress: {},
      }, 'claim-b')).resolves.toEqual({ count: 1 });
      await expect(prisma.orgPortabilityJob.findUnique({ where: { id: job.id } }))
        .resolves.toMatchObject({ status: 'completed', spoolPath: '/spool/new.zip', claimToken: null });
    } finally {
      if (organizationId) {
        await prisma.orgPortabilityJob
          .deleteMany({ where: { organizationId } })
          .catch(() => undefined);
        await prisma.organization
          .delete({ where: { id: organizationId } })
          .catch(() => undefined);
      }
      if (userId) {
        await prisma.user.delete({ where: { id: userId } }).catch(() => undefined);
      }
      await prisma.$disconnect();
    }
  });
});
