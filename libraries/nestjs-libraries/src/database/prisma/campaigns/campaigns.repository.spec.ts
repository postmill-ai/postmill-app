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

function makeUpdateRepository() {
  const update = vi.fn();
  const repository = new CampaignsRepository({
    campaign: { update },
  } as any);
  return { repository, update };
}

describe('CampaignsRepository', () => {
  it('uses DbNull when clearing campaign goals', async () => {
    const update = vi.fn();
    const repository = new CampaignsRepository({
      campaign: { update },
    } as any);

    await repository.update('campaign-1', 'org-1', { goals: null });

    expect(update).toHaveBeenCalledWith({
      where: { id: 'campaign-1', organizationId: 'org-1', deletedAt: null },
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
      where: { id: 'campaign-1', organizationId: 'org-1', deletedAt: null },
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
      where: { id: 'campaign-1', organizationId: 'org-1', deletedAt: null },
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
      where: { id: 'campaign-1', organizationId: 'org-1', deletedAt: null },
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

  describe('update', () => {
    it('only updates a non-deleted campaign scoped to the organization', async () => {
      const { repository, update } = makeUpdateRepository();
      const row = { id: 'c1', archived: true };
      update.mockResolvedValue(row);

      const result = await repository.update('c1', 'org1', { archived: true });

      expect(result).toBe(row);
      expect(update).toHaveBeenCalledWith({
        where: { id: 'c1', organizationId: 'org1', deletedAt: null },
        data: { archived: true },
      });
    });

    it('returns null when the campaign is soft-deleted or belongs to another org', async () => {
      const { repository, update } = makeUpdateRepository();
      update.mockRejectedValue(
        Object.assign(new Error('Record to update not found'), { code: 'P2025' })
      );

      await expect(
        repository.update('c1', 'org1', { archived: true })
      ).resolves.toBeNull();
    });

    it('rethrows unrelated Prisma errors', async () => {
      const { repository, update } = makeUpdateRepository();
      const error = Object.assign(new Error('unique constraint'), {
        code: 'P2002',
      });
      update.mockRejectedValue(error);

      await expect(
        repository.update('c1', 'org1', { shareToken: 'duplicate' })
      ).rejects.toBe(error);
    });
  });

  describe('copy claim fencing', () => {
    it('marks a copy complete only while the matching live claim exists', async () => {
      const updateMany = vi.fn().mockResolvedValue({ count: 1 });
      const repository = new CampaignsRepository({
        campaign: { updateMany },
      } as any);

      await expect(
        repository.markCopyCompleted('copy-1', 'org-1', 'fingerprint-1')
      ).resolves.toBe(true);

      expect(updateMany).toHaveBeenCalledWith({
        where: {
          id: 'copy-1',
          organizationId: 'org-1',
          deletedAt: null,
          copyIdempotencyKey: 'fingerprint-1',
          copyCompletedAt: null,
        },
        data: { copyCompletedAt: expect.any(Date) },
      });
    });

    it('reports a lost claim when the conditional completion matches no row', async () => {
      const updateMany = vi.fn().mockResolvedValue({ count: 0 });
      const repository = new CampaignsRepository({
        campaign: { updateMany },
      } as any);

      await expect(
        repository.markCopyCompleted('copy-1', 'org-1', 'fingerprint-1')
      ).resolves.toBe(false);
    });

    it('looks up only an active claim owned by the expected key', async () => {
      const findFirst = vi.fn().mockResolvedValue({ id: 'copy-1' });
      const repository = new CampaignsRepository({
        campaign: { findFirst },
      } as any);

      await expect(
        repository.findActiveCopyClaim('copy-1', 'org-1', 'fingerprint-1')
      ).resolves.toEqual({ id: 'copy-1' });

      expect(findFirst).toHaveBeenCalledWith({
        where: {
          id: 'copy-1',
          organizationId: 'org-1',
          deletedAt: null,
          copyIdempotencyKey: 'fingerprint-1',
          copyCompletedAt: null,
        },
        select: { id: true },
      });
    });

    it('discards artifacts only for an already soft-deleted campaign', async () => {
      const findFirst = vi.fn().mockResolvedValue(null);
      const postUpdateMany = vi.fn();
      const campaignItemDeleteMany = vi.fn();
      const tx = {
        campaign: { findFirst },
        post: { updateMany: postUpdateMany },
        campaignItem: { deleteMany: campaignItemDeleteMany },
      };
      const repository = new CampaignsRepository({
        $transaction: vi.fn(async (work: (client: typeof tx) => Promise<boolean>) => work(tx)),
      } as any);

      await expect(
        repository.discardAbandonedCopyArtifacts('copy-1', 'org-1')
      ).resolves.toBe(false);
      expect(findFirst).toHaveBeenCalledWith({
        where: {
          id: 'copy-1',
          organizationId: 'org-1',
          deletedAt: { not: null },
        },
        select: { id: true },
      });
      expect(postUpdateMany).not.toHaveBeenCalled();
      expect(campaignItemDeleteMany).not.toHaveBeenCalled();
    });
  });

  describe('releaseIncompleteCopy', () => {
    function makeReleaseRepository(count: number) {
      const campaignUpdateMany = vi.fn().mockResolvedValue({ count });
      const postUpdateMany = vi.fn().mockResolvedValue({ count: 2 });
      const campaignItemDeleteMany = vi.fn().mockResolvedValue({ count: 1 });
      const tx = {
        campaign: { updateMany: campaignUpdateMany },
        post: { updateMany: postUpdateMany },
        campaignItem: { deleteMany: campaignItemDeleteMany },
      };
      const repository = new CampaignsRepository({
        $transaction: vi.fn(async (work: (client: typeof tx) => Promise<boolean>) => work(tx)),
      } as any);
      return { repository, campaignUpdateMany, postUpdateMany, campaignItemDeleteMany };
    }

    it('soft-deletes the partial campaign and its drafts/tags and releases the key', async () => {
      const {
        repository,
        campaignUpdateMany,
        postUpdateMany,
        campaignItemDeleteMany,
      } = makeReleaseRepository(1);
      const staleBefore = new Date('2026-12-17T10:00:00.000Z');

      await expect(
        repository.releaseIncompleteCopy('copy-1', 'org-1', staleBefore)
      ).resolves.toBe(true);

      expect(campaignUpdateMany).toHaveBeenCalledWith({
        where: {
          id: 'copy-1',
          organizationId: 'org-1',
          deletedAt: null,
          copyCompletedAt: null,
          createdAt: { lt: staleBefore },
        },
        data: { deletedAt: expect.any(Date), copyIdempotencyKey: null },
      });
      expect(postUpdateMany).toHaveBeenCalledWith({
        where: { campaignId: 'copy-1', organizationId: 'org-1', deletedAt: null },
        data: { deletedAt: expect.any(Date) },
      });
      expect(campaignItemDeleteMany).toHaveBeenCalledWith({
        where: { campaignId: 'copy-1', organizationId: 'org-1' },
      });
    });

    it('leaves drafts/tags alone when the conditional release does not match', async () => {
      const {
        repository,
        campaignUpdateMany,
        postUpdateMany,
        campaignItemDeleteMany,
      } = makeReleaseRepository(0);

      await expect(
        repository.releaseIncompleteCopy('copy-1', 'org-1')
      ).resolves.toBe(false);

      expect(campaignUpdateMany).toHaveBeenCalledWith({
        where: {
          id: 'copy-1',
          organizationId: 'org-1',
          deletedAt: null,
          copyCompletedAt: null,
        },
        data: { deletedAt: expect.any(Date), copyIdempotencyKey: null },
      });
      expect(postUpdateMany).not.toHaveBeenCalled();
      expect(campaignItemDeleteMany).not.toHaveBeenCalled();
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


interface Snapshot {
  shortLinkId: string;
  clicks: number;
  date: Date;
}

interface Link {
  id: string;
  postId: string;
  createdAt: Date;
}

interface SnapshotFilters {
  from?: Date;
  to?: Date;
  before?: Date;
}

function pickPerLink(
  snapshots: Snapshot[],
  filters: SnapshotFilters,
  newest: boolean,
) {
  const picked = new Map<string, Snapshot>();
  for (const snapshot of snapshots) {
    if (filters.from && snapshot.date < filters.from) continue;
    if (filters.to && snapshot.date > filters.to) continue;
    if (filters.before && snapshot.date >= filters.before) continue;
    const current = picked.get(snapshot.shortLinkId);
    const isNewer = !current || snapshot.date > current.date;
    const isOlder = !current || snapshot.date < current.date;
    if ((newest && isNewer) || (!newest && isOlder)) {
      picked.set(snapshot.shortLinkId, snapshot);
    }
  }
  return Array.from(picked.values()).map(({ shortLinkId, clicks }) => ({
    shortLinkId,
    clicks,
  }));
}

// Flatten the tagged-template query exactly the way Prisma does, so the fake
// can see the SQL text and parameters (including nested Prisma.sql fragments).
function isSqlFragment(
  value: unknown,
): value is { strings: ReadonlyArray<string>; values: ReadonlyArray<unknown> } {
  return (
    !!value &&
    typeof value === 'object' &&
    Array.isArray((value as any).strings) &&
    Array.isArray((value as any).values)
  );
}

function flattenSql(
  strings: ReadonlyArray<string>,
  values: ReadonlyArray<unknown>,
): { text: string; params: unknown[] } {
  let text = '';
  const params: unknown[] = [];
  values.forEach((value, index) => {
    text += strings[index];
    if (isSqlFragment(value)) {
      const nested = flattenSql(value.strings, value.values);
      text += nested.text;
      params.push(...nested.params);
    } else {
      text += '?';
      params.push(value);
    }
  });
  text += strings[strings.length - 1];
  return { text, params };
}

function sqlText(call: unknown[]) {
  return flattenSql(
    call[0] as ReadonlyArray<string>,
    call.slice(1) as ReadonlyArray<unknown>,
  ).text;
}

function makeClickTotalsRepository(
  options: {
    posts?: string[];
    links?: Link[];
    snapshots?: Snapshot[];
  } = {},
) {
  const posts = options.posts ?? ['p1'];
  const links =
    options.links ??
    ([
      {
        id: 'l1',
        postId: 'p1',
        createdAt: new Date('2023-12-01T00:00:00.000Z'),
      },
    ] satisfies Link[]);
  const snapshots = options.snapshots ?? [];

  const aggregate = vi.fn().mockResolvedValue({
    _sum: { clicks: snapshots.reduce((total, row) => total + row.clicks, 0) },
  });
  const groupBy = vi.fn().mockImplementation(async ({ where }: any) => {
    const linkIds: string[] = where.shortLinkId.in;
    return linkIds.map((shortLinkId) => ({
      shortLinkId,
      _sum: {
        clicks: snapshots
          .filter((row) => row.shortLinkId === shortLinkId)
          .reduce((total, row) => total + row.clicks, 0),
      },
    }));
  });
  const queryRaw = vi.fn(
    async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const { text, params } = flattenSql(strings, values);
      const dates = params.filter(
        (value): value is Date => value instanceof Date,
      );
      if (text.includes('"date" >=')) {
        const filters = { from: dates[0], to: dates[1] };
        return text.includes(' ASC')
          ? pickPerLink(snapshots, filters, false)
          : pickPerLink(snapshots, filters, true);
      }
      if (text.includes('"date" <')) {
        return pickPerLink(snapshots, { before: dates[0] }, true);
      }
      return pickPerLink(snapshots, {}, true);
    },
  );

  const prisma = {
    post: {
      findMany: vi.fn().mockResolvedValue(posts.map((id) => ({ id }))),
    },
    shortLink: { findMany: vi.fn().mockResolvedValue(links) },
    shortLinkSnapshot: { aggregate, groupBy },
    $queryRaw: queryRaw,
  };

  return {
    repository: new CampaignsRepository(prisma as any),
    aggregate,
    groupBy,
    queryRaw,
  };
}

describe('CampaignsRepository click totals', () => {
  it('getCampaignClickTotal counts the latest lifetime total per link, not every snapshot', async () => {
    const { repository, aggregate, queryRaw } = makeClickTotalsRepository({
      snapshots: [
        {
          shortLinkId: 'l1',
          clicks: 10,
          date: new Date('2024-01-01T00:00:00.000Z'),
        },
        {
          shortLinkId: 'l1',
          clicks: 12,
          date: new Date('2024-01-02T00:00:00.000Z'),
        },
        {
          shortLinkId: 'l1',
          clicks: 15,
          date: new Date('2024-01-03T00:00:00.000Z'),
        },
      ],
    });

    await expect(repository.getCampaignClickTotal('c1', 'org1')).resolves.toBe(
      15,
    );

    expect(aggregate).not.toHaveBeenCalled();
    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(sqlText(queryRaw.mock.calls[0])).toContain(
      'DISTINCT ON ("shortLinkId")',
    );
  });

  it('getCampaignClickTotal uses the gain across the goal window', async () => {
    const { repository, aggregate, queryRaw } = makeClickTotalsRepository({
      snapshots: [
        {
          shortLinkId: 'l1',
          clicks: 10,
          date: new Date('2023-12-30T00:00:00.000Z'),
        },
        {
          shortLinkId: 'l1',
          clicks: 11,
          date: new Date('2024-01-01T00:00:00.000Z'),
        },
        {
          shortLinkId: 'l1',
          clicks: 13,
          date: new Date('2024-01-02T00:00:00.000Z'),
        },
        {
          shortLinkId: 'l1',
          clicks: 16,
          date: new Date('2024-01-05T00:00:00.000Z'),
        },
      ],
    });

    await expect(
      repository.getCampaignClickTotal(
        'c1',
        'org1',
        new Date('2024-01-01T00:00:00.000Z'),
        new Date('2024-01-07T23:59:59.999Z'),
      ),
    ).resolves.toBe(6);

    expect(aggregate).not.toHaveBeenCalled();
    // Latest in-window, first in-window, and the pre-window baseline.
    expect(queryRaw).toHaveBeenCalledTimes(3);
    for (const call of queryRaw.mock.calls) {
      expect(sqlText(call)).toContain('DISTINCT ON ("shortLinkId")');
    }
  });

  it('getCampaignClickTotal counts a link created inside the window from zero', async () => {
    const { repository } = makeClickTotalsRepository({
      links: [
        {
          id: 'l1',
          postId: 'p1',
          createdAt: new Date('2024-01-02T00:00:00.000Z'),
        },
      ],
      snapshots: [
        {
          shortLinkId: 'l1',
          clicks: 5,
          date: new Date('2024-01-02T00:00:00.000Z'),
        },
        {
          shortLinkId: 'l1',
          clicks: 8,
          date: new Date('2024-01-03T00:00:00.000Z'),
        },
      ],
    });

    await expect(
      repository.getCampaignClickTotal(
        'c1',
        'org1',
        new Date('2024-01-01T00:00:00.000Z'),
        new Date('2024-01-07T23:59:59.999Z'),
      ),
    ).resolves.toBe(8);
  });

  it('getCampaignClickTotal does not attribute pruned pre-window clicks to the window', async () => {
    const { repository } = makeClickTotalsRepository({
      links: [
        {
          id: 'l1',
          postId: 'p1',
          createdAt: new Date('2023-01-01T00:00:00.000Z'),
        },
      ],
      snapshots: [
        {
          shortLinkId: 'l1',
          clicks: 5000,
          date: new Date('2024-01-01T00:00:00.000Z'),
        },
        {
          shortLinkId: 'l1',
          clicks: 5012,
          date: new Date('2024-01-02T00:00:00.000Z'),
        },
      ],
    });

    await expect(
      repository.getCampaignClickTotal(
        'c1',
        'org1',
        new Date('2024-01-01T00:00:00.000Z'),
        new Date('2024-01-07T23:59:59.999Z'),
      ),
    ).resolves.toBe(12);
  });

  it('getClickTotalsForPosts counts the latest level per link and groups by post', async () => {
    const { repository, groupBy, queryRaw } = makeClickTotalsRepository({
      links: [
        {
          id: 'l1',
          postId: 'p1',
          createdAt: new Date('2023-12-01T00:00:00.000Z'),
        },
        {
          id: 'l2',
          postId: 'p1',
          createdAt: new Date('2023-12-01T00:00:00.000Z'),
        },
        {
          id: 'l3',
          postId: 'p2',
          createdAt: new Date('2023-12-01T00:00:00.000Z'),
        },
      ],
      snapshots: [
        {
          shortLinkId: 'l1',
          clicks: 10,
          date: new Date('2024-01-01T00:00:00.000Z'),
        },
        {
          shortLinkId: 'l1',
          clicks: 12,
          date: new Date('2024-01-02T00:00:00.000Z'),
        },
        {
          shortLinkId: 'l1',
          clicks: 15,
          date: new Date('2024-01-03T00:00:00.000Z'),
        },
        {
          shortLinkId: 'l2',
          clicks: 4,
          date: new Date('2024-01-01T00:00:00.000Z'),
        },
        {
          shortLinkId: 'l2',
          clicks: 7,
          date: new Date('2024-01-02T00:00:00.000Z'),
        },
        {
          shortLinkId: 'l3',
          clicks: 1,
          date: new Date('2024-01-01T00:00:00.000Z'),
        },
        {
          shortLinkId: 'l3',
          clicks: 3,
          date: new Date('2024-01-02T00:00:00.000Z'),
        },
        {
          shortLinkId: 'l3',
          clicks: 9,
          date: new Date('2024-01-03T00:00:00.000Z'),
        },
      ],
    });

    const result = await repository.getClickTotalsForPosts('org1', [
      'p1',
      'p2',
    ]);

    expect(result).toEqual(
      new Map([
        ['p1', 22],
        ['p2', 9],
      ]),
    );
    expect(groupBy).not.toHaveBeenCalled();
    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(sqlText(queryRaw.mock.calls[0])).toContain(
      'DISTINCT ON ("shortLinkId")',
    );
  });

  it('getClickTotalsForPosts short-circuits without querying for no posts', async () => {
    const { repository, queryRaw } = makeClickTotalsRepository();

    await expect(
      repository.getClickTotalsForPosts('org1', []),
    ).resolves.toEqual(new Map());
    expect(queryRaw).not.toHaveBeenCalled();
  });
});
