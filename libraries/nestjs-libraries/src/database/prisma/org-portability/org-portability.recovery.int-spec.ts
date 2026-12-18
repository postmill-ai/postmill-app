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
        expect.objectContaining({ id: stale.id }),
      ]);
      await expect(repository.claimExportJob(fresh.id)).resolves.toEqual({ count: 0 });
      await expect(repository.claimExportJob(stale.id)).resolves.toEqual({ count: 1 });
      await expect(repository.staleExportJobs(staleBefore)).resolves.toEqual([]);

      const reclaimed = await prisma.orgPortabilityJob.findUnique({ where: { id: stale.id } });
      expect(reclaimed).toMatchObject({ status: 'processing', error: null });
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
