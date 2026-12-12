import { describe, expect, inject, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { PrismaService } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { OrgPortabilityRepository } from './org-portability.repository';
import { OrgPortabilityService } from './org-portability.service';

describe('OrgPortabilityService expiry cleanup (integration)', () => {
  it('retries an expired archive after a failed deletion and clears it only once removed', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const userId = `expiry-user-${suffix}`;
    const orgId = `expiry-org-${suffix}`;
    const root = mkdtempSync(path.join(tmpdir(), 'org-portability-expiry-int-'));
    const spoolPath = path.join(root, 'expired.zip');
    try {
      await prisma.user.create({
        data: { id: userId, email: `${userId}@example.com`, providerName: 'LOCAL' },
      });
      await prisma.organization.create({ data: { id: orgId, name: 'Expiry cleanup' } });
      // A directory makes rmSync fail without `recursive`, standing in for the
      // EACCES/EPERM/EIO failure the sweep has to survive.
      mkdirSync(spoolPath);
      writeFileSync(path.join(spoolPath, 'archive'), 'still on disk');
      const job = await prisma.orgPortabilityJob.create({
        data: {
          organizationId: orgId,
          ownerId: userId,
          kind: 'export',
          status: 'expired',
          spoolPath,
          expiresAt: new Date(Date.now() - 60_000),
        },
      });
      const repository = new OrgPortabilityRepository(prisma as unknown as PrismaService);
      const service = new OrgPortabilityService(repository, {} as any, {} as any, {} as any);

      await expect(service.purgeExpired()).rejects.toThrow('Failed to purge 1 expired organization archive');

      const failed = await repository.getJob(job.id);
      expect(failed).toMatchObject({ status: 'expired', spoolPath, error: expect.stringContaining('ERR_FS_EISDIR') });
      expect(existsSync(path.join(spoolPath, 'archive'))).toBe(true);

      rmSync(spoolPath, { recursive: true, force: true });
      writeFileSync(spoolPath, 'archive');

      await expect(service.purgeExpired()).resolves.toBe(1);

      const cleaned = await repository.getJob(job.id);
      expect(cleaned).toMatchObject({ status: 'expired', spoolPath: null, error: null });
      expect(existsSync(spoolPath)).toBe(false);
    } finally {
      await prisma.organization.deleteMany({ where: { id: orgId } });
      await prisma.user.deleteMany({ where: { id: userId } });
      await prisma.$disconnect();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
