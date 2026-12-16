import { Prisma } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CampaignsRepository } from './campaigns.repository';

function makeRepository(findMany: ReturnType<typeof vi.fn>) {
  const repository = Object.create(
    CampaignsRepository.prototype,
  ) as CampaignsRepository;
  (repository as any)._prisma = { campaign: { findMany } };
  return repository;
}

describe('CampaignsRepository', () => {
  it('uses DbNull when clearing campaign goals', async () => {
    const update = vi.fn();
    const repository = new CampaignsRepository({
      campaign: { update },
    } as any);

    await repository.update('campaign-1', 'org-1', { goals: null });

    expect(update).toHaveBeenCalledWith({
      where: { id: 'campaign-1', organizationId: 'org-1' },
      data: { goals: Prisma.DbNull },
    });
  });

  it('passes campaign goal arrays through unchanged', async () => {
    const update = vi.fn();
    const repository = new CampaignsRepository({
      campaign: { update },
    } as any);
    const goals = [{ metric: 'posts', target: 10 }];

    await repository.update('campaign-1', 'org-1', {
      name: 'Renamed',
      goals,
    });

    expect(update).toHaveBeenCalledWith({
      where: { id: 'campaign-1', organizationId: 'org-1' },
      data: { name: 'Renamed', goals },
    });
  });

  it('uses DbNull when clearing campaign tags', async () => {
    const update = vi.fn();
    const repository = new CampaignsRepository({
      campaign: { update },
    } as any);

    await repository.update('campaign-1', 'org-1', { tags: null });

    expect(update).toHaveBeenCalledWith({
      where: { id: 'campaign-1', organizationId: 'org-1' },
      data: { tags: Prisma.DbNull },
    });
  });

  it('preserves undefined goals and tags on update', async () => {
    const update = vi.fn();
    const repository = new CampaignsRepository({
      campaign: { update },
    } as any);

    await repository.update('campaign-1', 'org-1', {
      name: 'Renamed',
      goals: undefined,
      tags: undefined,
    });

    expect(update).toHaveBeenCalledWith({
      where: { id: 'campaign-1', organizationId: 'org-1' },
      data: { name: 'Renamed', goals: undefined, tags: undefined },
    });
  });

  it('uses DbNull for null goals and tags on create', async () => {
    const create = vi.fn();
    const repository = new CampaignsRepository({
      campaign: { create },
    } as any);

    await repository.create({
      organizationId: 'org-1',
      name: 'Copy',
      goals: null,
      tags: null,
    });

    expect(create).toHaveBeenCalledWith({
      data: {
        organizationId: 'org-1',
        name: 'Copy',
        goals: Prisma.DbNull,
        tags: Prisma.DbNull,
      },
    });
  });
});

describe('CampaignsRepository.findActiveCampaigns', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps a campaign active through its whole last UTC day and drops one that ended yesterday', async () => {
    vi.setSystemTime(new Date('2026-12-10T15:00:00.000Z'));

    const campaigns = [
      { id: 'ends-today', endDate: new Date('2026-12-10T00:00:00.000Z') },
      {
        id: 'ended-yesterday',
        endDate: new Date('2026-12-09T00:00:00.000Z'),
      },
      { id: 'ongoing', endDate: null },
    ];

    // Mirror the Prisma predicate so the fake query behaves like the database.
    const findMany = vi.fn().mockImplementation(async ({ where }: any) => {
      const endDateWhere = where.OR.find(
        (branch: any) => branch.endDate != null,
      ).endDate;
      return campaigns.filter(
        (campaign) =>
          campaign.endDate === null || campaign.endDate >= endDateWhere.gte,
      );
    });
    const repository = makeRepository(findMany);

    const result = await repository.findActiveCampaigns('org-1', 6);

    expect(result.map((campaign) => campaign.id)).toEqual([
      'ends-today',
      'ongoing',
    ]);
    expect(findMany).toHaveBeenCalledWith({
      where: {
        organizationId: 'org-1',
        deletedAt: null,
        archived: false,
        OR: [
          { endDate: null },
          { endDate: { gte: new Date('2026-12-10T00:00:00.000Z') } },
        ],
      },
      orderBy: { createdAt: 'desc' },
      take: 6,
      select: {
        id: true,
        name: true,
        startDate: true,
        endDate: true,
        goals: true,
      },
    });
  });

  it('still keeps a campaign ending today late in the UTC day', async () => {
    vi.setSystemTime(new Date('2026-12-10T23:59:59.000Z'));

    const findMany = vi.fn().mockResolvedValue([{ id: 'ends-today' }]);
    const repository = makeRepository(findMany);

    const result = await repository.findActiveCampaigns('org-1', 6);

    expect(result).toEqual([{ id: 'ends-today' }]);
    expect(findMany.mock.calls[0][0].where.OR[1]).toEqual({
      endDate: { gte: new Date('2026-12-10T00:00:00.000Z') },
    });
  });
});
