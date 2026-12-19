import { describe, expect, it, vi } from 'vitest';
import { OrgPortabilityRepository } from './org-portability.repository';
import { OrgImportRepository } from './org-import.repository';
import { ORG_PORTABILITY_BATCH_SIZE } from './org-portability.types';

describe('OrgPortabilityRepository export claims', () => {
  it('atomically claims pending jobs and stale processing jobs with an owner token', async () => {
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const repository = new OrgPortabilityRepository({
      orgPortabilityJob: { updateMany },
    } as any);

    await repository.claimExportJob('job-1', 'claim-1');

    const input = updateMany.mock.calls[0][0];
    expect(input).toMatchObject({
      where: {
        id: 'job-1',
        kind: 'export',
        OR: [{ status: 'pending' }, { status: 'processing' }],
      },
      data: { status: 'processing', error: null, claimToken: 'claim-1', updatedAt: expect.any(Date) },
    });
    const staleBefore = input.where.OR[1].updatedAt.lt as Date;
    expect(staleBefore.getTime()).toBeLessThanOrEqual(Date.now() - 3_600_000);
    expect(staleBefore.getTime()).toBeGreaterThan(Date.now() - 3_601_000);
  });

  it('renews only the claim owned by its token', async () => {
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const repository = new OrgPortabilityRepository({
      orgPortabilityJob: { updateMany },
    } as any);

    await repository.renewExportClaim('job-1', 'claim-1');

    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'job-1', kind: 'export', status: 'processing', claimToken: 'claim-1' },
      data: { updatedAt: expect.any(Date) },
    });
  });

  it('finds interrupted processing exports whose claim is stale and still has a key', async () => {
    const findMany = vi.fn(async () => []);
    const repository = new OrgPortabilityRepository({
      orgPortabilityJob: { findMany },
    } as any);
    const staleBefore = new Date('2026-12-12T10:00:00.000Z');

    await repository.staleExportJobs(staleBefore);

    expect(findMany).toHaveBeenCalledWith({
      where: {
        kind: 'export',
        status: 'processing',
        archiveKeyCiphertext: { not: null },
        updatedAt: { lt: staleBefore },
      },
      select: { id: true, updatedAt: true, expiresAt: true, claimToken: true },
      orderBy: { id: 'asc' },
      take: ORG_PORTABILITY_BATCH_SIZE,
    });
  });

  it('pages stale exports by id greater than the cursor without skip', async () => {
    const findMany = vi.fn(async () => []);
    const repository = new OrgPortabilityRepository({
      orgPortabilityJob: { findMany },
    } as any);
    const staleBefore = new Date('2026-12-12T10:00:00.000Z');

    await repository.staleExportJobs(staleBefore, 'job-250');

    expect(findMany).toHaveBeenCalledWith({
      where: {
        kind: 'export',
        status: 'processing',
        archiveKeyCiphertext: { not: null },
        updatedAt: { lt: staleBefore },
        id: { gt: 'job-250' },
      },
      select: { id: true, updatedAt: true, expiresAt: true, claimToken: true },
      orderBy: { id: 'asc' },
      take: ORG_PORTABILITY_BATCH_SIZE,
    });
    const call = findMany.mock.calls[0][0];
    expect(call).not.toHaveProperty('cursor');
    expect(call).not.toHaveProperty('skip');
  });

  it('does not skip the first stale export of the next page after the cursor row leaves the filter', async () => {
    const staleBefore = new Date('2026-12-12T10:00:00.000Z');
    const jobs = Array.from({ length: ORG_PORTABILITY_BATCH_SIZE + 2 }, (_, index) => ({
      id: `job-${String(index).padStart(4, '0')}`,
      kind: 'export',
      status: 'processing',
      archiveKeyCiphertext: 'v2:key',
      updatedAt: new Date('2026-12-12T08:00:00.000Z'),
      expiresAt: new Date('2026-12-13T08:00:00.000Z'),
      claimToken: null as string | null,
    }));
    const matchesWhere = (job: any, where: any) => (
      job.kind === where.kind
      && job.status === where.status
      && job.archiveKeyCiphertext !== null
      && job.updatedAt < where.updatedAt.lt
      && (!where.id?.gt || job.id > where.id.gt)
    );
    const findMany = vi.fn(async ({ where, cursor, skip, take }: any) => {
      const sorted = [...jobs].sort((a, b) => a.id.localeCompare(b.id));
      let candidates = sorted;
      if (cursor) {
        const anchor = sorted.findIndex((job) => job.id === cursor.id);
        candidates = sorted.slice(anchor + 1);
      }
      candidates = candidates.filter((job) => matchesWhere(job, where));
      if (skip) candidates = candidates.slice(skip);
      return candidates.slice(0, take);
    });
    const repository = new OrgPortabilityRepository({
      orgPortabilityJob: { findMany },
    } as any);

    const firstPage = await repository.staleExportJobs(staleBefore);
    const last = firstPage[firstPage.length - 1];
    last.status = 'failed';
    const secondPage = await repository.staleExportJobs(staleBefore, last.id);

    expect([...firstPage, ...secondPage].map((job) => job.id))
      .toEqual(jobs.map((job) => job.id));
  });
});

describe('OrgPortabilityRepository expiry', () => {
  const now = new Date('2026-11-11T12:00:00.000Z');
  const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 3_600_000);
  const matches = (job: any, where: any): boolean => {
    if (typeof where.id === 'string' && job.id !== where.id) return false;
    if (where.id && typeof where.id === 'object' && 'gt' in where.id && !(job.id > where.id.gt)) return false;
    if (!(job.expiresAt < where.expiresAt.lt)) return false;
    return where.OR.some((branch: any) =>
      branch.status.in.includes(job.status)
      && (!branch.updatedAt || job.updatedAt < branch.updatedAt.lt));
  };
  const makeRepository = (jobs: any[]) => {
    const findMany = vi.fn(async ({ where }: any) => jobs.filter((job) => matches(job, where)));
    const updateMany = vi.fn(async ({ where, data }: any) => {
      const hits = jobs.filter((job) => matches(job, where));
      hits.forEach((job) => Object.assign(job, data));
      return { count: hits.length };
    });
    return {
      repository: new OrgPortabilityRepository({ orgPortabilityJob: { findMany, updateMany } } as any),
      updateMany,
    };
  };

  it('never expires an in-flight job that is still active past its deadline', async () => {
    const jobs = ['uploading', 'validating', 'pending', 'processing'].map((status) => ({
      id: status,
      status,
      expiresAt: hoursAgo(1),
      updatedAt: hoursAgo(2),
      archiveKeyCiphertext: 'v2:key',
    }));
    const { repository } = makeRepository(jobs);

    await expect(repository.expireJobs(now)).resolves.toEqual([]);
    expect(jobs.every((job) => job.status !== 'expired' && job.archiveKeyCiphertext)).toBe(true);
  });

  it('expires idle jobs past their deadline and orphaned active jobs idle for a full TTL', async () => {
    const jobs = [
      { id: 'completed', status: 'completed', expiresAt: hoursAgo(1), updatedAt: hoursAgo(1) },
      { id: 'ready', status: 'ready', expiresAt: hoursAgo(1), updatedAt: hoursAgo(2) },
      { id: 'failed', status: 'failed', expiresAt: hoursAgo(1), updatedAt: hoursAgo(20) },
      { id: 'stuck', status: 'processing', expiresAt: hoursAgo(30), updatedAt: hoursAgo(25), archiveKeyCiphertext: 'v2:key' },
      { id: 'fresh', status: 'completed', expiresAt: new Date(now.getTime() + 60_000), updatedAt: hoursAgo(30) },
      { id: 'done', status: 'expired', expiresAt: hoursAgo(50), updatedAt: hoursAgo(50) },
    ];
    const { repository } = makeRepository(jobs);

    const expired = await repository.expireJobs(now);

    expect(expired.map((job) => job.id)).toEqual(['completed', 'ready', 'failed', 'stuck']);
    expect(jobs.find((job) => job.id === 'stuck')).toMatchObject({ status: 'expired', archiveKeyCiphertext: null });
    expect(jobs.find((job) => job.id === 'fresh')!.status).toBe('completed');
  });

  it('skips a job that changed status between the read and the guarded write', async () => {
    const job = { id: 'ready', status: 'ready', expiresAt: hoursAgo(1), updatedAt: hoursAgo(1) };
    const { repository, updateMany } = makeRepository([job]);
    updateMany.mockImplementationOnce(async () => ({ count: 0 }));

    await expect(repository.expireJobs(now)).resolves.toEqual([]);
    expect(updateMany.mock.calls[0][0].where).toMatchObject({ id: 'ready', expiresAt: { lt: now } });
  });

  it('lists expired jobs that still reference an archive in bounded pages', async () => {
    const findMany = vi.fn(async () => []);
    const repository = new OrgPortabilityRepository({
      orgPortabilityJob: { findMany },
    } as any);

    await repository.expiredArchives();

    expect(findMany).toHaveBeenCalledWith({
      where: { status: 'expired', spoolPath: { not: null } },
      orderBy: { id: 'asc' },
      take: ORG_PORTABILITY_BATCH_SIZE,
    });

    await repository.expiredArchives('job-250');

    expect(findMany).toHaveBeenLastCalledWith({
      where: {
        status: 'expired',
        spoolPath: { not: null },
        id: { gt: 'job-250' },
      },
      orderBy: { id: 'asc' },
      take: ORG_PORTABILITY_BATCH_SIZE,
    });
    const call = findMany.mock.calls[1][0];
    expect(call).not.toHaveProperty('cursor');
    expect(call).not.toHaveProperty('skip');
  });

  it('does not skip the first expired archive of the next page after the cursor row drops its spool', async () => {
    const jobs = Array.from({ length: ORG_PORTABILITY_BATCH_SIZE + 2 }, (_, index) => ({
      id: `job-${String(index).padStart(4, '0')}`,
      status: 'expired',
      spoolPath: `/spool/job-${index}.zip` as string | null,
    }));
    const matchesWhere = (job: any, where: any) => (
      job.status === where.status
      && job.spoolPath !== null
      && (!where.id?.gt || job.id > where.id.gt)
    );
    const findMany = vi.fn(async ({ where, cursor, skip, take }: any) => {
      const sorted = [...jobs].sort((a, b) => a.id.localeCompare(b.id));
      let candidates = sorted;
      if (cursor) {
        const anchor = sorted.findIndex((job) => job.id === cursor.id);
        candidates = sorted.slice(anchor + 1);
      }
      candidates = candidates.filter((job) => matchesWhere(job, where));
      if (skip) candidates = candidates.slice(skip);
      return candidates.slice(0, take);
    });
    const repository = new OrgPortabilityRepository({
      orgPortabilityJob: { findMany },
    } as any);

    const firstPage = await repository.expiredArchives();
    const last = firstPage[firstPage.length - 1];
    last.spoolPath = null;
    const secondPage = await repository.expiredArchives(last.id);

    expect([...firstPage, ...secondPage].map((job) => job.id))
      .toEqual(jobs.map((job) => job.id));
  });

  it('expires large backlogs in id-paged batches without skipping rows the sweep rewrites', async () => {
    const jobs = Array.from({ length: ORG_PORTABILITY_BATCH_SIZE + 2 }, (_, index) => ({
      id: `job-${String(index).padStart(4, '0')}`,
      status: 'completed',
      expiresAt: hoursAgo(1),
      updatedAt: hoursAgo(1),
      spoolPath: null as string | null,
    }));
    const findMany = vi.fn(async ({ where, cursor, skip, take }: any) => {
      const sorted = [...jobs].sort((a, b) => a.id.localeCompare(b.id));
      let candidates = sorted;
      if (cursor) {
        const anchor = sorted.findIndex((job) => job.id === cursor.id);
        candidates = sorted.slice(anchor + 1);
      }
      candidates = candidates.filter((job) => matches(job, where));
      if (skip) candidates = candidates.slice(skip);
      return candidates.slice(0, take);
    });
    const updateMany = vi.fn(async ({ where, data }: any) => {
      const hits = jobs.filter((job) => matches(job, where));
      hits.forEach((job) => Object.assign(job, data));
      return { count: hits.length };
    });
    const repository = new OrgPortabilityRepository({
      orgPortabilityJob: { findMany, updateMany },
    } as any);

    const expired = await repository.expireJobs(now);

    expect(expired.map((job) => job.id)).toEqual(jobs.map((job) => job.id));
    expect(findMany).toHaveBeenCalledTimes(2);
    expect(findMany).toHaveBeenNthCalledWith(1, expect.objectContaining({
      take: ORG_PORTABILITY_BATCH_SIZE,
    }));
    expect(findMany).toHaveBeenNthCalledWith(2, expect.objectContaining({
      where: expect.objectContaining({ id: { gt: jobs[ORG_PORTABILITY_BATCH_SIZE - 1].id } }),
      take: ORG_PORTABILITY_BATCH_SIZE,
    }));
    expect(findMany.mock.calls[1][0]).not.toHaveProperty('cursor');
    expect(findMany.mock.calls[1][0]).not.toHaveProperty('skip');
  });

  it('clears the archive pointer only after its file was removed', async () => {
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const repository = new OrgPortabilityRepository({
      orgPortabilityJob: { updateMany },
    } as any);

    await repository.clearExpiredArchive('job-1', '/spool/job-1.zip');

    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'job-1', status: 'expired', spoolPath: '/spool/job-1.zip' },
      data: { spoolPath: null, error: null },
    });
  });

  it('records a durable cleanup failure against the expired row that still owns the archive', async () => {
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const repository = new OrgPortabilityRepository({
      orgPortabilityJob: { updateMany },
    } as any);

    await repository.recordExpiredArchiveFailure('job-1', '/spool/job-1.zip', 'EACCES: permission denied');

    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'job-1', status: 'expired', spoolPath: '/spool/job-1.zip' },
      data: { error: 'EACCES: permission denied' },
    });
  });

  it('restarts the 24-hour download window when an export completes', async () => {
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const repository = new OrgPortabilityRepository({ orgPortabilityJob: { updateMany } } as any);
    const before = Date.now();

    await repository.completeExportJob(
      'job-1',
      { spoolPath: '/spool/job-1.zip', archiveSha256: 'sha', progress: {} },
      'claim-1',
    );

    const input = (updateMany.mock.calls[0] as any[])[0];
    expect(input.where).toEqual({ id: 'job-1', kind: 'export', status: 'processing', claimToken: 'claim-1' });
    expect(input.data).toMatchObject({ claimToken: null });
    const expiresAt = input.data.expiresAt as Date;
    expect(expiresAt.getTime()).toBeGreaterThanOrEqual(before + 24 * 3_600_000);
    expect(expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 24 * 3_600_000);
  });

  it('fences failure on the claim token snapshot', async () => {
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const repository = new OrgPortabilityRepository({ orgPortabilityJob: { updateMany } } as any);

    await repository.failExportJob('job-1', 'boom', 'claim-1');

    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'job-1', status: { in: ['pending', 'processing'] }, claimToken: 'claim-1' },
      data: { status: 'failed', error: 'boom', archiveKeyCiphertext: null, claimToken: null },
    });
  });

  it('never leaves a row both expired and completed, whichever transition lands first', async () => {
    const stale = () => ({
      id: 'job-1',
      kind: 'export',
      status: 'processing',
      claimToken: 'claim-1',
      spoolPath: null as string | null,
      expiresAt: hoursAgo(30),
      updatedAt: hoursAgo(25),
    });
    const conditional = (jobs: any[]) => vi.fn(async ({ where, data }: any) => {
      const hits = jobs.filter((job) => (
        where.expiresAt ? matches(job, where) : job.id === where.id && job.status === where.status
      ) && (!('spoolPath' in where) || job.spoolPath === where.spoolPath)
        && (!('claimToken' in where) || job.claimToken === where.claimToken));
      hits.forEach((job) => Object.assign(job, data, data.expiresAt ? { updatedAt: now } : {}));
      return { count: hits.length };
    });
    const completion = { spoolPath: '/spool/job-1.zip', archiveSha256: 'sha', progress: {} };

    // Expiry wins: the worker's completion loses its claim and the row stays expired.
    const expiredFirst = [stale()];
    const a = new OrgPortabilityRepository({
      orgPortabilityJob: {
        findMany: vi.fn(async ({ where }: any) => expiredFirst.filter((job) => matches(job, where))),
        updateMany: conditional(expiredFirst),
      },
    } as any);
    expect(await a.expireJobs(now)).toHaveLength(1);
    await expect(a.completeExportJob('job-1', completion, 'claim-1')).resolves.toEqual({ count: 0 });
    expect(expiredFirst[0]).toMatchObject({ status: 'expired', spoolPath: null });

    // Completion lands after the sweep's read: the guarded expire update no longer matches,
    // so the sweep returns nothing and the fresh archive is never removed.
    const completedFirst = [stale()];
    const b = new OrgPortabilityRepository({
      orgPortabilityJob: {
        findMany: vi.fn(async ({ where }: any) => completedFirst.filter((job) => matches(job, where)).map((job) => ({ ...job }))),
        updateMany: conditional(completedFirst),
      },
    } as any);
    const findMany = (b as any)._prisma.orgPortabilityJob.findMany;
    findMany.mockImplementationOnce(async ({ where }: any) => {
      const read = completedFirst.filter((job) => matches(job, where)).map((job) => ({ ...job }));
      await b.completeExportJob('job-1', completion, 'claim-1');
      return read;
    });
    await expect(b.expireJobs(now)).resolves.toEqual([]);
    expect(completedFirst[0]).toMatchObject({ status: 'completed', spoolPath: '/spool/job-1.zip' });
  });
});

describe('OrgImportRepository completion', () => {
  it('completes an import only while it is still claimed as processing', async () => {
    const updateMany = vi.fn(async () => ({ count: 0 }));
    const repository = new OrgImportRepository({} as any);

    await expect(repository.completeJobInTransaction({ orgPortabilityJob: { updateMany } } as any, 'job-1', {}))
      .resolves.toEqual({ count: 0 });
    expect((updateMany.mock.calls[0] as any[])[0].where).toEqual({ id: 'job-1', kind: 'import', status: 'processing' });
  });
});

describe('OrgPortabilityRepository import role resolution', () => {
  const makeRepository = (memberships: number) => {
    const count = vi.fn(async () => memberships);
    return {
      repository: new OrgPortabilityRepository({ userOrganization: { count } } as any),
      count,
    };
  };

  it('accepts an organization owner or admin membership', async () => {
    const { repository, count } = makeRepository(1);
    await expect(repository.isOwnerOrAdmin('org-1', 'owner-or-admin-1')).resolves.toBe(true);
    expect(count).toHaveBeenCalledWith({
      where: {
        organizationId: 'org-1',
        userId: 'owner-or-admin-1',
        disabled: false,
        roleRef: { key: { in: ['owner', 'admin'] }, isSystem: true },
      },
    });
  });

  it('rejects a non-owner, non-admin member', async () => {
    const { repository } = makeRepository(0);
    await expect(repository.isOwnerOrAdmin('org-1', 'member-1')).resolves.toBe(false);
  });

  it('rejects a platform super admin without an owner/admin membership', async () => {
    const { repository } = makeRepository(0);
    await expect(repository.isOwnerOrAdmin('org-1', 'super-admin-1')).resolves.toBe(false);
  });

  it('keeps export ownership actual-owner-only', async () => {
    const { repository } = makeRepository(0);
    await expect(repository.isOwner('org-1', 'admin-1')).resolves.toBe(false);
  });
});

describe('OrgPortabilityRepository template-store artifacts', () => {
  it('excludes submission renders from organization export File rows and assets', async () => {
    const findMany = vi.fn(async () => []);
    const repository = new OrgPortabilityRepository({ file: { findMany } } as any);
    await repository.files('org-1');
    expect(findMany).toHaveBeenCalledWith({
      where: {
        organizationId: 'org-1',
        deletedAt: null,
        AND: [{
          OR: [
            { metadata: { path: ['internal'], equals: expect.anything() } },
            { NOT: { metadata: { path: ['internal'], equals: 'design-submission' } } },
          ],
        }],
      },
      orderBy: { id: 'asc' },
    });
  });

  it('exports the same File rows as the asset inventory', async () => {
    const findMany = vi.fn(async () => []);
    const repository = new OrgPortabilityRepository({ file: { findMany } } as any);
    await repository.modelBatch('file', 'org-1');
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        organizationId: 'org-1',
        deletedAt: null,
        AND: [{
          OR: [
            { metadata: { path: ['internal'], equals: expect.anything() } },
            { NOT: { metadata: { path: ['internal'], equals: 'design-submission' } } },
          ],
        }],
      },
    }));
  });

  it('exports notification delivery rows through the notification relation', async () => {
    const findMany = vi.fn(async () => []);
    const repository = new OrgPortabilityRepository({
      notificationDelivery: { findMany },
    } as any);

    await repository.relatedBatch('notificationDelivery', 'org-1');

    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { notification: { organizationId: 'org-1' } },
      orderBy: { id: 'asc' },
    }));
  });

  it('omits usage events whose File is excluded from the archive', async () => {
    const findMany = vi.fn(async () => []);
    const repository = new OrgPortabilityRepository({
      fileUsageEvent: { findMany },
    } as any);
    await repository.modelBatch('fileUsageEvent', 'org-1');
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        organizationId: 'org-1',
        file: {
          is: {
            organizationId: 'org-1',
            deletedAt: null,
            AND: [{
              OR: [
                { metadata: { path: ['internal'], equals: expect.anything() } },
                { NOT: { metadata: { path: ['internal'], equals: 'design-submission' } } },
              ],
            }],
          },
        },
      },
    }));
  });
});
