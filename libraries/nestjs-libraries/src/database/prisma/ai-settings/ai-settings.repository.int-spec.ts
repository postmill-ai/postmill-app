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

  it('selects every organization on every sweep under a sustained six-organization backlog', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const db = prisma as unknown as PrismaService;
    const repository = makeRepository(db);
    const orgIds = Array.from({ length: 6 }, (_, index) => `fairness-six-org-${index + 1}`);

    try {
      const base = Date.now() - 3_600_000;
      await prisma.organization.createMany({
        data: orgIds.map((id, index) => ({ id, name: `Fairness six org ${index + 1}` })),
      });
      // Every organization has more than the per-org cap (20 for limit 100), and the
      // oldest five organizations precede the sixth by enough rows to fill all 100
      // capped slots on their own without a per-organization reservation.
      await prisma.aIMediaJob.createMany({
        data: orgIds.flatMap((organizationId, orgIndex) =>
          jobsFor(organizationId, 200, base + orgIndex * 1_000_000)
        ),
      });

      for (let sweep = 0; sweep < 5; sweep++) {
        const selected = await repository.getPendingMediaJobs(100);

        expect(selected).toHaveLength(100);
        expect(new Set(selected.map((job) => job.id)).size).toBe(100);
        for (const orgId of orgIds) {
          expect(
            selected.filter((job) => job.organizationId === orgId).length,
            `sweep ${sweep + 1} omitted ${orgId}`
          ).toBeGreaterThan(0);
        }

        await prisma.aIMediaJob.updateMany({
          where: { id: { in: selected.map((job) => job.id) } },
          data: { status: 'completed' },
        });
      }
    } finally {
      await prisma.organization
        .deleteMany({ where: { id: { in: orgIds } } })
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

describe('AiSettingsRepository media-job pagination (integration)', () => {
  it('does not skip the next matching job when the page-boundary job leaves the status filter', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new AiSettingsRepository(
      null as any, // AISystemSettings
      null as any, // AISpendLog
      null as any, // AISettingsAudit
      null as any, // AIBrandProfile
      null as any, // AIPromptTemplate
      new PrismaRepository<'aIMediaJob'>(prisma as unknown as PrismaService),
      null as any, // AIPromptLibraryItem
      null as any, // AIContentIndex
      null as any, // AIOrgProviderConfig
      null as any, // Organization
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `media-jobs-pagination-${suffix}`;
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    const jobId = (index: number) => `job-${String(index).padStart(3, '0')}`;

    try {
      await prisma.organization.create({
        data: { id: organizationId, name: 'Media jobs pagination' },
      });
      await prisma.aIMediaJob.createMany({
        data: Array.from({ length: 60 }, (_, index) => {
          const number = index + 1;
          return {
            id: jobId(number),
            organizationId,
            provider: 'runway',
            operation: 'video',
            status: 'pending',
            createdAt: new Date(base + number * 1000),
          };
        }),
      });

      const firstPage = await repository.getMediaJobs(organizationId, 20, {
        status: 'pending',
      });
      expect(firstPage).toHaveLength(20);
      expect(firstPage[0].id).toBe(jobId(60));
      const boundaryId = firstPage[firstPage.length - 1].id;
      expect(boundaryId).toBe(jobId(41));

      // A background worker moves the page-boundary job out of the filter before
      // the next page is requested.
      await prisma.aIMediaJob.update({
        where: { id: boundaryId, organizationId },
        data: { status: 'processing' },
      });

      const secondPage = await repository.getMediaJobs(organizationId, 20, {
        status: 'pending',
        cursor: boundaryId,
      });

      // The boundary row itself is excluded, but no *matching* row may be skipped.
      expect(secondPage).toHaveLength(20);
      expect(secondPage[0].id).toBe(jobId(40));
      expect(secondPage[secondPage.length - 1].id).toBe(jobId(21));
    } finally {
      await prisma.organization.deleteMany({ where: { id: organizationId } });
      await prisma.$disconnect();
    }
  });

  it('breaks createdAt ties with the id so no row is skipped or repeated', async () => {
    const prisma = getTestPrisma(inject('dbUrl'));
    const repository = new AiSettingsRepository(
      null as any,
      null as any,
      null as any,
      null as any,
      null as any,
      new PrismaRepository<'aIMediaJob'>(prisma as unknown as PrismaService),
      null as any,
      null as any,
      null as any,
      null as any,
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = `media-jobs-ties-${suffix}`;
    const createdAt = new Date('2026-02-01T00:00:00.000Z');

    try {
      await prisma.organization.create({
        data: { id: organizationId, name: 'Media jobs ties' },
      });
      await prisma.aIMediaJob.createMany({
        data: ['job-d', 'job-c', 'job-b', 'job-a'].map((id) => ({
          id,
          organizationId,
          provider: 'runway',
          operation: 'video',
          status: 'pending',
          createdAt,
        })),
      });

      const firstPage = await repository.getMediaJobs(organizationId, 2, {
        status: 'pending',
      });
      expect(firstPage.map((job) => job.id)).toEqual(['job-d', 'job-c']);

      const secondPage = await repository.getMediaJobs(organizationId, 2, {
        status: 'pending',
        cursor: 'job-c',
      });
      expect(secondPage.map((job) => job.id)).toEqual(['job-b', 'job-a']);
    } finally {
      await prisma.organization.deleteMany({ where: { id: organizationId } });
      await prisma.$disconnect();
    }
  });
});
