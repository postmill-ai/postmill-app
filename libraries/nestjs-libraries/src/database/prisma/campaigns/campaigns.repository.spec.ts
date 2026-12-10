import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CampaignsRepository } from './campaigns.repository';

function makeRepository(findMany: ReturnType<typeof vi.fn>) {
  const repository = Object.create(
    CampaignsRepository.prototype,
  ) as CampaignsRepository;
  (repository as any)._prisma = { campaign: { findMany } };
  return repository;
}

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
      { id: 'ended-yesterday', endDate: new Date('2026-12-09T00:00:00.000Z') },
      { id: 'ongoing', endDate: null },
    ];

    // Mirror the Prisma predicate so the fake query behaves like the database.
    const findMany = vi.fn().mockImplementation(async ({ where }: any) => {
      const endDateWhere = where.OR.find(
        (branch: any) => branch.endDate != null,
      ).endDate;
      return campaigns.filter(
        (campaign) =>
          campaign.endDate === null ||
          campaign.endDate >= endDateWhere.gte,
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

    const findMany = vi
      .fn()
      .mockResolvedValue([{ id: 'ends-today' }]);
    const repository = makeRepository(findMany);

    const result = await repository.findActiveCampaigns('org-1', 6);

    expect(result).toEqual([{ id: 'ends-today' }]);
    expect(findMany.mock.calls[0][0].where.OR[1]).toEqual({
      endDate: { gte: new Date('2026-12-10T00:00:00.000Z') },
    });
  });
});
