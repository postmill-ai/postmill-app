import { inject } from 'vitest';
import {
  PrismaRepository,
  PrismaService,
} from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { getTestPrisma } from '@postmill-ai/nestjs-libraries/testing/test-db';
import { AiSettingsRepository } from './ai-settings.repository';

// §6.2 sweep-starvation, at the database boundary: the fairness policy has to hold over
// the WHOLE eligible queue. A candidate window (`take: limit * 3` oldest rows) meant one
// org's backlog pushed every other org out of the sweep entirely, no matter that the
// per-org cap would have admitted them.
describe('AiSettingsRepository.getPendingMediaJobs fairness (integration)', () => {
  function makeRepository(db: PrismaService) {
    return new AiSettingsRepository(
      new PrismaRepository<'aISystemSettings'>(db),
      new PrismaRepository<'aISpendLog'>(db),
      new PrismaRepository<'aISettingsAudit'>(db),
      new PrismaRepository<'aIBrandProfile'>(db),
      new PrismaRepository<'aIPromptTemplate'>(db),
      new PrismaRepository<'aIMediaJob'>(db),
      new PrismaRepository<'aIPromptLibraryItem'>(db),
      new PrismaRepository<'aIContentIndex'>(db),
      new PrismaRepository<'aIOrgProviderConfig'>(db),
      new PrismaRepository<'organization'>(db)
    );
  }

  function jobsFor(organizationId: string, count: number, startMs: number) {
    return Array.from({ length: count }, (_, i) => ({
      organizationId,
      provider: 'replicate',
      operation: 'generate',
      status: 'pending',
      createdAt: new Date(startMs + i * 1_000),
    }));
  }

  it('selects an organization whose job sits behind a backlog deeper than the old candidate pool', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const db = prisma as unknown as PrismaService;
    const repository = makeRepository(db);

    try {
      const orgA = 'fairness-flood-org-a';
      const orgB = 'fairness-starved-org-b';
      const base = Date.now() - 3_600_000;
      await prisma.organization.createMany({
        data: [
          { id: orgA, name: 'Flooding org' },
          { id: orgB, name: 'Starved org' },
        ],
      });
      // 300 older pending jobs for org A — the entire former `limit * 3` pool — and the
      // starved org's only job just past it.
      await prisma.aIMediaJob.createMany({ data: jobsFor(orgA, 300, base) });
      await prisma.aIMediaJob.create({
        data: {
          organizationId: orgB,
          provider: 'replicate',
          operation: 'generate',
          status: 'pending',
          createdAt: new Date(base + 400_000),
        },
      });

      const selected = await repository.getPendingMediaJobs(100);

      expect(selected).toHaveLength(100);
      expect(selected.filter((job) => job.organizationId === orgB)).toHaveLength(1);
      expect(selected.filter((job) => job.organizationId === orgA)).toHaveLength(99);
    } finally {
      await prisma.organization
        .deleteMany({ where: { id: { in: ['fairness-flood-org-a', 'fairness-starved-org-b'] } } })
        .catch(() => undefined);
      await prisma.$disconnect();
    }
  });

  it('applies the per-org cap to the whole queue and fills the rest with oldest leftovers', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const db = prisma as unknown as PrismaService;
    const repository = makeRepository(db);

    try {
      const orgA = 'fairness-cap-org-a';
      const orgB = 'fairness-cap-org-b';
      const orgC = 'fairness-cap-org-c';
      const base = Date.now() - 3_600_000;
      await prisma.organization.createMany({
        data: [
          { id: orgA, name: 'Cap org A' },
          { id: orgB, name: 'Cap org B' },
          { id: orgC, name: 'Cap org C' },
        ],
      });
      // Both smaller orgs are newer than the whole 400-row head backlog.
      await prisma.aIMediaJob.createMany({ data: jobsFor(orgA, 400, base) });
      await prisma.aIMediaJob.createMany({ data: jobsFor(orgB, 5, base + 500_000) });
      await prisma.aIMediaJob.createMany({ data: jobsFor(orgC, 5, base + 600_000) });

      const selected = await repository.getPendingMediaJobs(100);
      const countOf = (org: string) => selected.filter((job) => job.organizationId === org).length;

      expect(selected).toHaveLength(100);
      // per-org cap = ceil(100/5) = 20 → A keeps 20 in the capped pass, B and C all 5,
      // then the leftover pass fills the remaining 70 slots from A's overflow.
      expect(countOf(orgA)).toBe(90);
      expect(countOf(orgB)).toBe(5);
      expect(countOf(orgC)).toBe(5);
    } finally {
      await prisma.organization
        .deleteMany({
          where: { id: { in: ['fairness-cap-org-a', 'fairness-cap-org-b', 'fairness-cap-org-c'] } },
        })
        .catch(() => undefined);
      await prisma.$disconnect();
    }
  });

  it('never selects jobs that already reached a terminal status', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const db = prisma as unknown as PrismaService;
    const repository = makeRepository(db);

    try {
      const orgId = 'fairness-terminal-org';
      const base = Date.now() - 600_000;
      await prisma.organization.create({ data: { id: orgId, name: 'Terminal org' } });
      await prisma.aIMediaJob.createMany({
        data: [
          ...jobsFor(orgId, 2, base),
          {
            organizationId: orgId,
            provider: 'replicate',
            operation: 'generate',
            status: 'completed',
            createdAt: new Date(base),
          },
          {
            organizationId: orgId,
            provider: 'replicate',
            operation: 'generate',
            status: 'failed',
            createdAt: new Date(base),
          },
        ],
      });

      const selected = await repository.getPendingMediaJobs(100);

      expect(selected).toHaveLength(2);
      expect(selected.every((job) => job.status === 'pending')).toBe(true);
    } finally {
      await prisma.organization
        .deleteMany({ where: { id: 'fairness-terminal-org' } })
        .catch(() => undefined);
      await prisma.$disconnect();
    }
  });
});
