import { describe, expect, it, vi } from 'vitest';
import { AnalyticsRepository } from './analytics.repository';

const rawRepo = () => {
  const queryRaw = vi.fn().mockResolvedValue([]);
  const repo = Object.create(AnalyticsRepository.prototype) as AnalyticsRepository;
  (repo as any)._prisma = { $queryRaw: queryRaw };
  return { repo, queryRaw };
};

const containsRawValue = (value: any, needle: any): boolean => {
  if (Array.isArray(value)) return value.some((v) => containsRawValue(v, needle));
  if (value && typeof value === 'object' && 'values' in value) {
    return containsRawValue(value.values, needle);
  }
  return value === needle;
};

const containsRawText = (value: any, needle: string): boolean => {
  if (Array.isArray(value)) return value.some((v) => containsRawText(v, needle));
  if (typeof value === 'string') return value.includes(needle);
  if (value && typeof value === 'object') {
    if ('strings' in value && containsRawText(value.strings, needle)) return true;
    if ('values' in value) return containsRawText(value.values, needle);
  }
  return false;
};

describe('AnalyticsRepository — campaign scope (1.1)', () => {
  // Two campaigns (A/B) share one integration (i1). Seeded post snapshots are
  // tagged with the campaign of the post they belong to; the mock findMany
  // applies the `post.campaignId.in` relation filter, so the assertion proves
  // only the requested campaign's rows come back even though the channel is
  // shared.
  const seed = [
    { id: 's1', integrationId: 'i1', metric: 'likes', value: 10, date: new Date('2024-01-01'), _campaignId: 'A' },
    { id: 's2', integrationId: 'i1', metric: 'likes', value: 20, date: new Date('2024-01-02'), _campaignId: 'A' },
    { id: 's3', integrationId: 'i1', metric: 'likes', value: 99, date: new Date('2024-01-01'), _campaignId: 'B' },
  ];

  const makeRepo = () => {
    const findMany = vi.fn(async (args: any) => {
      const wanted: string[] = args.where.post.campaignId.in;
      const intFilter: string[] | undefined = args.where.integrationId?.in;
      return seed
        .filter((r) => wanted.includes(r._campaignId))
        .filter((r) => (intFilter ? intFilter.includes(r.integrationId) : true))
        .map(({ _campaignId, ...row }) => row);
    });
    const repo = Object.create(AnalyticsRepository.prototype) as AnalyticsRepository;
    (repo as any)._postAnalyticsSnapshot = {
      model: { postAnalyticsSnapshot: { findMany } },
    };
    return { repo, findMany };
  };

  it('getPostSnapshotsByCampaigns returns only the requested campaign rows', async () => {
    const { repo, findMany } = makeRepo();

    const rows = await repo.getPostSnapshotsByCampaigns(
      'org1',
      ['A'],
      new Date('2024-01-01'),
      new Date('2024-01-31'),
    );

    // Only campaign A's rows, even though B shares integration i1.
    expect(rows.map((r: any) => r.id)).toEqual(['s1', 's2']);

    const where = findMany.mock.calls[0][0].where;
    expect(where.organizationId).toBe('org1');
    expect(where.post).toEqual({ campaignId: { in: ['A'] }, deletedAt: null });
    // No integration filter when omitted.
    expect(where.integrationId).toBeUndefined();
    expect(findMany.mock.calls[0][0].orderBy).toEqual({ date: 'asc' });
  });

  it('getPostSnapshotsByCampaigns applies the optional integration filter', async () => {
    const { repo, findMany } = makeRepo();

    await repo.getPostSnapshotsByCampaigns(
      'org1',
      ['A', 'B'],
      new Date('2024-01-01'),
      new Date('2024-01-31'),
      ['i1'],
    );

    const where = findMany.mock.calls[0][0].where;
    expect(where.integrationId).toEqual({ in: ['i1'] });
    expect(where.post).toEqual({ campaignId: { in: ['A', 'B'] }, deletedAt: null });
  });

  it('getPostSnapshotsByCampaigns treats [] as match-nothing, not no filter (KAN-1143)', async () => {
    const { repo, findMany } = makeRepo();

    const rows = await repo.getPostSnapshotsByCampaigns(
      'org1',
      ['A'],
      new Date('2024-01-01'),
      new Date('2024-01-31'),
      [],
    );

    expect(rows).toEqual([]);
    const where = findMany.mock.calls[0][0].where;
    // `in: []` matches no rows. Dropping the key here would widen to all of A.
    expect(where.integrationId).toEqual({ in: [] });
  });

  // R1.3 baselines are read via a raw DISTINCT ON query (Prisma client-side
  // `distinct` would ship every pre-window row from the DB — see the repo
  // comment). The spec asserts the raw path is used, its params ride through,
  // and the degenerate inputs short-circuit without touching the DB.
  const makeRawRepo = () => {
    const queryRaw = vi.fn(async () => [
      { postId: 'p1', metric: 'likes', value: 90 },
    ]);
    const repo = Object.create(AnalyticsRepository.prototype) as AnalyticsRepository;
    (repo as any)._prisma = { $queryRaw: queryRaw };
    return { repo, queryRaw };
  };

  it('getLatestPostSnapshotsBeforeByCampaigns runs DISTINCT ON in the DB and returns the rows (R1.3)', async () => {
    const { repo, queryRaw } = makeRawRepo();
    const before = new Date('2024-02-01');

    const rows = await repo.getLatestPostSnapshotsBeforeByCampaigns(
      'org1',
      ['A'],
      before,
      ['i1'],
    );

    expect(rows).toEqual([{ postId: 'p1', metric: 'likes', value: 90 }]);
    expect(queryRaw).toHaveBeenCalledTimes(1);
    // Tagged template: params ride as values (orgId, before, campaign ids,
    // integration ids); the SQL text carries DISTINCT ON + date DESC ordering.
    const [strings, ...values] = queryRaw.mock.calls[0] as any[];
    const sql = strings.join(' ');
    expect(sql).toContain('DISTINCT ON');
    expect(sql).toContain('"date" DESC');
    expect(values).toContainEqual('org1');
    expect(values).toContainEqual(before);
  });

  it('getLatestPostSnapshotsBeforeByCampaigns short-circuits on empty inputs (R1.3)', async () => {
    const { repo, queryRaw } = makeRawRepo();

    await expect(
      repo.getLatestPostSnapshotsBeforeByCampaigns('org1', [], new Date()),
    ).resolves.toEqual([]);
    await expect(
      repo.getLatestPostSnapshotsBeforeByCampaigns('org1', ['A'], new Date(), []),
    ).resolves.toEqual([]);
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it('getLatestPostSnapshotsBeforeByIntegrations runs DISTINCT ON for one channel set + metric', async () => {
    const { repo, queryRaw } = makeRawRepo();
    const before = new Date('2024-02-01');

    const rows = await repo.getLatestPostSnapshotsBeforeByIntegrations(
      'org1',
      ['i1', 'i2'],
      'impressions',
      before,
    );

    expect(rows).toEqual([{ postId: 'p1', metric: 'likes', value: 90 }]);
    expect(queryRaw).toHaveBeenCalledTimes(1);
    const [strings, ...values] = queryRaw.mock.calls[0] as any[];
    const sql = strings.join(' ');
    expect(sql).toContain('DISTINCT ON');
    expect(sql).toContain('"date" DESC');
    expect(values).toContainEqual('org1');
    expect(values).toContainEqual(before);
    expect(values).toContainEqual('impressions');
    const channelIds = values.find(
      (v: any) => v && Array.isArray(v.values) && v.values.includes('i1')
    );
    expect(channelIds?.values).toEqual(['i1', 'i2']);
  });

  it('getLatestPostSnapshotsBeforeByIntegrations short-circuits on empty inputs', async () => {
    const { repo, queryRaw } = makeRawRepo();

    await expect(
      repo.getLatestPostSnapshotsBeforeByIntegrations(
        'org1',
        [],
        'impressions',
        new Date()
      )
    ).resolves.toEqual([]);
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it('getPostsByCampaigns scopes by campaignId + org/date and includes integration', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const repo = Object.create(AnalyticsRepository.prototype) as AnalyticsRepository;
    (repo as any)._post = { model: { post: { findMany } } };
    const from = new Date('2024-01-01T08:00:00Z');
    const to = new Date('2024-02-01T07:59:59.999Z');
    const snapshotFrom = new Date('2024-01-01T00:00:00Z');
    const snapshotTo = new Date('2024-01-31T23:59:59.999Z');

    await repo.getPostsByCampaigns(
      'org1',
      ['A'],
      from,
      to,
      0,
      20,
      snapshotFrom,
      snapshotTo,
    );

    const args = findMany.mock.calls[0][0];
    expect(args.where.campaignId).toEqual({ in: ['A'] });
    expect(args.where.organizationId).toBe('org1');
    expect(args.where.integrationId).toBeUndefined();
    expect(args.where.releaseId).toEqual({ not: null });
    expect(args.where.deletedAt).toBeNull();
    expect(args.where.OR).toEqual([
      { publishDate: { gte: from, lte: to } },
      {
        publishDate: { lt: from },
        analyticsSnapshots: {
          some: { date: { gte: snapshotFrom, lte: snapshotTo } },
        },
      },
    ]);
    expect(args.include).toEqual({ integration: true });
    expect(args.orderBy).toEqual({ publishDate: 'desc' });
    expect(args.skip).toBe(0);
    expect(args.take).toBe(20);
  });

  it('getPostsByCampaigns honors ascending publish-date order', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const repo = Object.create(AnalyticsRepository.prototype) as AnalyticsRepository;
    (repo as any)._post = { model: { post: { findMany } } };
    const from = new Date('2024-01-01');
    const to = new Date('2024-01-31');

    await repo.getPostsByCampaigns(
      'org1', ['A'], from, to, 0, 20, from, to, 'asc',
    );

    expect(findMany.mock.calls[0][0].orderBy).toEqual({ publishDate: 'asc' });
  });

  it('getDayPostSnapshots restricts campaign-scoped day posts to the selected campaigns', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const repo = Object.create(AnalyticsRepository.prototype) as AnalyticsRepository;
    (repo as any)._postAnalyticsSnapshot = {
      model: { postAnalyticsSnapshot: { findMany } },
    };

    await repo.getDayPostSnapshots(
      'org1',
      ['i1'],
      'likes',
      new Date('2024-01-01'),
      new Date('2024-01-01'),
      ['A'],
    );

    const args = findMany.mock.calls[0][0];
    expect(args.where.organizationId).toBe('org1');
    expect(args.where.integrationId).toEqual({ in: ['i1'] });
    expect(args.where.metric).toBe('likes');
    // Sibling-campaign posts on the same channel must not leak into the day
    // drill-down, and deleted posts are never surfaced.
    expect(args.where.post).toEqual({
      campaignId: { in: ['A'] },
      deletedAt: null,
    });
  });

  it('getDayPostSnapshots keeps the deleted-post filter when unscoped', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const repo = Object.create(AnalyticsRepository.prototype) as AnalyticsRepository;
    (repo as any)._postAnalyticsSnapshot = {
      model: { postAnalyticsSnapshot: { findMany } },
    };

    await repo.getDayPostSnapshots(
      'org1',
      ['i1'],
      'likes',
      new Date('2024-01-01'),
      new Date('2024-01-01'),
    );

    expect(findMany.mock.calls[0][0].where.post).toEqual({ deletedAt: null });
  });


  it('getMetricDetailTopPosts restricts campaign-scoped rows to the selected campaigns', async () => {
    const { repo, queryRaw } = rawRepo();

    await repo.getMetricDetailTopPosts(
      'org1',
      ['i1'],
      'likes',
      new Date('2024-01-01'),
      new Date('2024-01-31'),
      ['A'],
    );

    const [strings, ...values] = queryRaw.mock.calls[0] as any[];
    const sql = strings.join(' ');
    expect(sql).toContain('p."deletedAt" IS NULL');
    expect(containsRawText([strings, ...values], 'p."campaignId" IN')).toBe(true);
    expect(containsRawValue(values, 'org1')).toBe(true);
    expect(containsRawValue(values, 'i1')).toBe(true);
    expect(containsRawValue(values, 'likes')).toBe(true);
    // Sibling-campaign posts on a shared channel must not appear in campaign
    // metric drill-down top posts.
    expect(containsRawValue(values, 'A')).toBe(true);
  });

  it('getMetricDetailTopPosts ranks and limits in SQL before reading post content', async () => {
    const { repo, queryRaw } = rawRepo();

    await repo.getMetricDetailTopPosts(
      'org1',
      ['i1'],
      'likes',
      new Date('2024-01-01'),
      new Date('2024-01-31'),
    );

    const [strings, ...values] = queryRaw.mock.calls[0] as any[];
    const sql = strings.join(' ');
    expect(sql).toContain('LIMIT 10');
    expect(sql).toContain('ORDER BY contribution DESC');
    expect(
      containsRawText(
        [strings, ...values],
        'GREATEST(0, l."value" - COALESCE(b."value", 0))'
      )
    ).toBe(true);
    // The content join sits after the winners LIMIT, so non-winners never
    // have their post content selected.
    expect(sql.indexOf('LIMIT 10')).toBeLessThan(
      sql.indexOf('p."content" AS "postContent"')
    );
    expect(sql).not.toContain('"campaignId"');
  });

  it('getMetricDetailTopPosts maps winning rows with their post content', async () => {
    const { repo, queryRaw } = rawRepo();
    const date = new Date('2024-01-02T00:00:00.000Z');
    queryRaw.mockResolvedValue([
      {
        id: 's1',
        organizationId: 'org1',
        postId: 'p1',
        integrationId: 'i1',
        metric: 'likes',
        value: 50,
        date,
        createdAt: date,
        postContent: 'Winner',
        postPublishDate: date,
      },
    ]);

    const rows = await repo.getMetricDetailTopPosts(
      'org1',
      ['i1'],
      'likes',
      new Date('2024-01-01'),
      new Date('2024-01-31'),
    );

    expect(rows).toEqual([
      {
        id: 's1',
        organizationId: 'org1',
        postId: 'p1',
        integrationId: 'i1',
        metric: 'likes',
        value: 50,
        date,
        createdAt: date,
        post: { content: 'Winner', publishDate: date },
      },
    ]);
  });

  it('getMetricDetailTopPosts short-circuits when no integration is selected', async () => {
    const { repo, queryRaw } = rawRepo();

    await expect(
      repo.getMetricDetailTopPosts(
        'org1',
        [],
        'likes',
        new Date('2024-01-01'),
        new Date('2024-01-31'),
      ),
    ).resolves.toEqual([]);
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it('countPostsByCampaigns uses the same published-post window', async () => {
    const count = vi.fn().mockResolvedValue(2);
    const repo = Object.create(AnalyticsRepository.prototype) as AnalyticsRepository;
    (repo as any)._post = { model: { post: { count } } };
    const from = new Date('2024-01-01T08:00:00Z');
    const to = new Date('2024-02-01T07:59:59.999Z');
    const snapshotFrom = new Date('2024-01-01T00:00:00Z');
    const snapshotTo = new Date('2024-01-31T23:59:59.999Z');

    const total = await repo.countPostsByCampaigns(
      'org1',
      ['A'],
      from,
      to,
      snapshotFrom,
      snapshotTo,
    );

    expect(total).toBe(2);
    expect(count.mock.calls[0][0].where).toEqual({
      organizationId: 'org1',
      campaignId: { in: ['A'] },
      releaseId: { not: null },
      deletedAt: null,
      OR: [
        { publishDate: { gte: from, lte: to } },
        {
          publishDate: { lt: from },
          analyticsSnapshots: {
            some: { date: { gte: snapshotFrom, lte: snapshotTo } },
          },
        },
      ],
    });
    expect(count.mock.calls[0][0].where.integrationId).toBeUndefined();
  });

  it('getPostsByCampaigns intersects campaigns with the selected channels', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const repo = Object.create(AnalyticsRepository.prototype) as AnalyticsRepository;
    (repo as any)._post = { model: { post: { findMany } } };
    const from = new Date('2024-01-01');
    const to = new Date('2024-01-31');

    await repo.getPostsByCampaigns(
      'org1',
      ['A'],
      from,
      to,
      0,
      20,
      from,
      to,
      'desc',
      ['i1'],
    );

    expect(findMany.mock.calls[0][0].where.integrationId).toEqual({
      in: ['i1'],
    });

    // An explicit filter that resolved to no channels must match nothing, not
    // silently widen to every campaign channel.
    await repo.getPostsByCampaigns(
      'org1', ['A'], from, to, 0, 20, from, to, 'desc', [],
    );

    expect(findMany.mock.calls[1][0].where.integrationId).toEqual({ in: [] });
  });

  it('countPostsByCampaigns counts only the selected channels', async () => {
    const count = vi.fn().mockResolvedValue(0);
    const repo = Object.create(AnalyticsRepository.prototype) as AnalyticsRepository;
    (repo as any)._post = { model: { post: { count } } };
    const from = new Date('2024-01-01');
    const to = new Date('2024-01-31');

    await repo.countPostsByCampaigns('org1', ['A'], from, to, from, to, ['i1']);

    expect(count.mock.calls[0][0].where.integrationId).toEqual({ in: ['i1'] });

    await repo.countPostsByCampaigns('org1', ['A'], from, to, from, to, []);

    expect(count.mock.calls[1][0].where.integrationId).toEqual({ in: [] });
  });
});

describe('AnalyticsRepository — published post window', () => {
  it('uses identical list and count predicates with an earlier-post snapshot branch', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const count = vi.fn().mockResolvedValue(0);
    const repo = Object.create(AnalyticsRepository.prototype) as AnalyticsRepository;
    (repo as any)._post = { model: { post: { findMany, count } } };
    const from = new Date('2024-01-08T08:00:00Z');
    const to = new Date('2024-01-09T07:59:59.999Z');
    const snapshotFrom = new Date('2024-01-08T00:00:00Z');
    const snapshotTo = new Date('2024-01-08T23:59:59.999Z');

    await repo.findPosts(
      'org1',
      ['i1'],
      from,
      to,
      0,
      20,
      snapshotFrom,
      snapshotTo,
    );
    await repo.countPosts(
      'org1',
      ['i1'],
      from,
      to,
      snapshotFrom,
      snapshotTo,
    );

    const expectedWhere = {
      organizationId: 'org1',
      integrationId: { in: ['i1'] },
      releaseId: { not: null },
      deletedAt: null,
      OR: [
        { publishDate: { gte: from, lte: to } },
        {
          publishDate: { lt: from },
          analyticsSnapshots: {
            some: { date: { gte: snapshotFrom, lte: snapshotTo } },
          },
        },
      ],
    };
    expect(findMany.mock.calls[0][0].where).toEqual(expectedWhere);
    expect(count.mock.calls[0][0].where).toEqual(expectedWhere);
  });

  it('honors ascending publish-date order', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const repo = Object.create(AnalyticsRepository.prototype) as AnalyticsRepository;
    (repo as any)._post = { model: { post: { findMany } } };
    const from = new Date('2024-01-01');
    const to = new Date('2024-01-31');

    await repo.findPosts('org1', ['i1'], from, to, 0, 20, from, to, 'asc');

    expect(findMany.mock.calls[0][0].orderBy).toEqual({ publishDate: 'asc' });
  });
});


describe('AnalyticsRepository — integration selection', () => {
  const makeRepo = () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const repo = Object.create(AnalyticsRepository.prototype) as AnalyticsRepository;
    (repo as any)._integration = { model: { integration: { findMany } } };
    return { repo, findMany };
  };

  it('omits the id filter for an unscoped all-channel query', async () => {
    const { repo, findMany } = makeRepo();

    await repo.getIntegrations('org1', []);

    expect(findMany).toHaveBeenCalledWith({
      where: {
        organizationId: 'org1',
        deletedAt: null,
        disabled: false,
      },
    });
  });

  it('retains the id filter for an explicit channel selection', async () => {
    const { repo, findMany } = makeRepo();

    await repo.getIntegrations('org1', ['i1', 'i2']);

    expect(findMany).toHaveBeenCalledWith({
      where: {
        organizationId: 'org1',
        id: { in: ['i1', 'i2'] },
        deletedAt: null,
        disabled: false,
      },
    });
  });
});

describe('AnalyticsRepository — org-scoped integration lookup (ANALYTICS-01)', () => {
  const makeRepo = (findFirst: ReturnType<typeof vi.fn>) => {
    const repo = Object.create(AnalyticsRepository.prototype) as AnalyticsRepository;
    (repo as any)._integration = {
      model: { integration: { findFirst } },
    };
    return repo;
  };

  it('returns the integration when it belongs to the requested org', async () => {
    const integration = {
      id: 'i1',
      organizationId: 'org1',
      providerIdentifier: 'x',
    };
    const findFirst = vi.fn().mockResolvedValue(integration);
    const repo = makeRepo(findFirst);

    const result = await repo.findIntegrationByIdRaw('i1', 'org1');

    expect(result).toEqual(integration);
    expect(findFirst).toHaveBeenCalledWith({
      where: { id: 'i1', organizationId: 'org1' },
    });
  });

  it('returns null when the integration belongs to a different organization', async () => {
    const findFirst = vi.fn().mockResolvedValue(null);
    const repo = makeRepo(findFirst);

    const result = await repo.findIntegrationByIdRaw('i1', 'org2');

    expect(result).toBeNull();
    expect(findFirst).toHaveBeenCalledWith({
      where: { id: 'i1', organizationId: 'org2' },
    });
  });


});

describe('AnalyticsRepository — batch snapshot upserts (ANALYTICS-04 / ANALYTICS-05)', () => {
  const makePrismaRepo = () => {
    const analyticsDeleteMany = vi.fn().mockResolvedValue({ count: 1 });
    const analyticsCreateMany = vi.fn().mockResolvedValue({ count: 2 });
    const postAnalyticsDeleteMany = vi.fn().mockResolvedValue({ count: 1 });
    const postAnalyticsCreateMany = vi.fn().mockResolvedValue({ count: 2 });
    const $transaction = vi.fn(async (ops: any[]) => {
      for (const op of ops) await op;
      return [await ops[0], await ops[1]];
    });

    const repo = Object.create(AnalyticsRepository.prototype) as AnalyticsRepository;
    (repo as any)._prisma = {
      $transaction,
      analyticsSnapshot: { deleteMany: analyticsDeleteMany, createMany: analyticsCreateMany },
      postAnalyticsSnapshot: {
        deleteMany: postAnalyticsDeleteMany,
        createMany: postAnalyticsCreateMany,
      },
    };

    return {
      repo,
      $transaction,
      analyticsDeleteMany,
      analyticsCreateMany,
      postAnalyticsDeleteMany,
      postAnalyticsCreateMany,
    };
  };

  it('upsertChannelSnapshots deletes then creates rows keyed by org + integration + metric + date', async () => {
    const {
      repo,
      $transaction,
      analyticsDeleteMany,
      analyticsCreateMany,
    } = makePrismaRepo();

    const rows = [
      {
        organizationId: 'org1',
        integrationId: 'i1',
        metric: 'likes',
        value: 10,
        date: new Date('2024-01-01'),
      },
      {
        organizationId: 'org1',
        integrationId: 'i1',
        metric: 'views',
        value: 100,
        date: new Date('2024-01-02'),
      },
    ];

    await repo.upsertChannelSnapshots(rows);

    expect($transaction).toHaveBeenCalledTimes(1);
    expect(analyticsDeleteMany).toHaveBeenCalledWith({
      where: {
        OR: [
          {
            organizationId: 'org1',
            integrationId: 'i1',
            metric: 'likes',
            date: rows[0].date,
          },
          {
            organizationId: 'org1',
            integrationId: 'i1',
            metric: 'views',
            date: rows[1].date,
          },
        ],
      },
    });
    expect(analyticsCreateMany).toHaveBeenCalledWith({
      data: rows,
      skipDuplicates: true,
    });
  });

  it('upsertPostSnapshots deletes then creates rows keyed by org + post + metric + date', async () => {
    const {
      repo,
      $transaction,
      postAnalyticsDeleteMany,
      postAnalyticsCreateMany,
    } = makePrismaRepo();

    const rows = [
      {
        organizationId: 'org1',
        postId: 'p1',
        integrationId: 'i1',
        metric: 'likes',
        value: 10,
        date: new Date('2024-01-01'),
      },
      {
        organizationId: 'org1',
        postId: 'p1',
        integrationId: 'i1',
        metric: 'views',
        value: 100,
        date: new Date('2024-01-02'),
      },
    ];

    await repo.upsertPostSnapshots(rows);

    expect($transaction).toHaveBeenCalledTimes(1);
    expect(postAnalyticsDeleteMany).toHaveBeenCalledWith({
      where: {
        OR: [
          {
            organizationId: 'org1',
            postId: 'p1',
            metric: 'likes',
            date: rows[0].date,
          },
          {
            organizationId: 'org1',
            postId: 'p1',
            metric: 'views',
            date: rows[1].date,
          },
        ],
      },
    });
    expect(postAnalyticsCreateMany).toHaveBeenCalledWith({
      data: rows,
      skipDuplicates: true,
    });
  });

  it('batch upserts short-circuit on empty rows', async () => {
    const { repo, $transaction } = makePrismaRepo();

    const channelResult = await repo.upsertChannelSnapshots([]);
    const postResult = await repo.upsertPostSnapshots([]);

    expect($transaction).not.toHaveBeenCalled();
    expect(channelResult).toEqual({ count: 0 });
    expect(postResult).toEqual({ count: 0 });
  });
});


describe('AnalyticsRepository — channel synchronization times', () => {
  const makeRepo = () => {
    const groupBy = vi.fn().mockResolvedValue([
      { integrationId: 'i1', _max: { createdAt: new Date('2026-12-07T10:00:00.000Z') } },
    ]);
    const upsert = vi.fn();
    const repo = Object.create(AnalyticsRepository.prototype) as AnalyticsRepository;
    (repo as any)._analyticsSnapshot = {
      model: { analyticsSnapshot: { groupBy, upsert } },
    };
    return { repo, groupBy, upsert };
  };

  it('bounds max(createdAt) to recent metric dates so old weekly rollups cannot win', async () => {
    const { repo, groupBy } = makeRepo();
    const from = new Date('2026-12-01T00:00:00.000Z');

    const rows = await repo.getLastSyncedDates('org1', ['i1'], from);

    expect(rows).toEqual([
      { integrationId: 'i1', createdAt: new Date('2026-12-07T10:00:00.000Z') },
    ]);
    expect(groupBy).toHaveBeenCalledWith({
      by: ['integrationId'],
      where: {
        organizationId: 'org1',
        integrationId: { in: ['i1'] },
        date: { gte: from },
      },
      _max: { createdAt: true },
    });
  });

  it('short-circuits an empty integration list', async () => {
    const { repo, groupBy } = makeRepo();
    await expect(repo.getLastSyncedDates('org1', [], new Date())).resolves.toEqual([]);
    expect(groupBy).not.toHaveBeenCalled();
  });

  it('stamps synchronization time when manual refresh updates an existing row', async () => {
    const { repo, upsert } = makeRepo();
    await repo.upsertChannelSnapshot({
      organizationId: 'org1',
      integrationId: 'i1',
      metric: 'likes',
      value: 42,
      date: new Date('2026-12-07'),
    });

    expect(upsert.mock.calls[0][0].update.value).toBe(42);
    expect(upsert.mock.calls[0][0].update.createdAt).toBeInstanceOf(Date);
  });
});

describe('AnalyticsRepository — soft-deleted post exclusion', () => {
  const date = new Date('2026-01-02');
  // The deleted post would win every list on value alone; only the live post
  // may come back. The mock applies the `post.deletedAt` predicate the real
  // query emits, so the assertions prove the rows (not just the WHERE shape).
  const rows = [
    {
      id: 'live',
      postId: 'p-live',
      integrationId: 'i1',
      metric: 'impressions',
      value: 10,
      date,
      post: { content: 'live', publishDate: date },
    },
    {
      id: 'gone',
      postId: 'p-gone',
      integrationId: 'i1',
      metric: 'impressions',
      value: 999,
      date,
      post: { content: 'soft-deleted', publishDate: date },
    },
  ];
  const deletedAt = new Map<string, Date | null>([
    ['p-live', null],
    ['p-gone', new Date('2026-01-03')],
  ]);

  const makeRepo = () => {
    const findMany = vi.fn(async (args: any) => {
      const postFilter = args.where.post as
        | { deletedAt?: null }
        | undefined;
      const groups = args.where.OR as
        | { integrationId: string; metric: string }[]
        | undefined;
      return rows
        .filter(
          (row) =>
            postFilter?.deletedAt !== null ||
            deletedAt.get(row.postId) === null
        )
        .filter(
          (row) =>
            !groups ||
            groups.some(
              (g) =>
                g.integrationId === row.integrationId &&
                g.metric === row.metric
            )
        )
        .sort((a, b) => b.value - a.value);
    });
    const repo = Object.create(AnalyticsRepository.prototype) as AnalyticsRepository;
    (repo as any)._postAnalyticsSnapshot = {
      model: { postAnalyticsSnapshot: { findMany } },
    };
    return { repo, findMany };
  };

  it('getMetricDetailTopPosts excludes a soft-deleted post with snapshots', async () => {
    const queryRaw = vi.fn().mockResolvedValue([]);
    const repo = Object.create(AnalyticsRepository.prototype) as AnalyticsRepository;
    (repo as any)._prisma = { $queryRaw: queryRaw };

    await repo.getMetricDetailTopPosts(
      'org1',
      ['i1'],
      'impressions',
      new Date('2026-01-01'),
      new Date('2026-01-07')
    );

    const [strings] = queryRaw.mock.calls[0] as any[];
    expect(strings.join(' ')).toContain('p."deletedAt" IS NULL');
  });

  it('getDayPostSnapshots excludes a soft-deleted post with snapshots', async () => {
    const { repo, findMany } = makeRepo();

    const result = await repo.getDayPostSnapshots(
      'org1',
      ['i1'],
      'impressions',
      new Date('2026-01-02'),
      new Date('2026-01-02')
    );

    expect(result.map((r) => r.postId)).toEqual(['p-live']);
    expect(findMany.mock.calls[0][0].where.post).toEqual({ deletedAt: null });
  });

  it('getDayPostSnapshotsForGroups excludes a soft-deleted post with snapshots', async () => {
    const { repo, findMany } = makeRepo();

    const result = await repo.getDayPostSnapshotsForGroups(
      'org1',
      [{ integrationId: 'i1', metric: 'impressions' }],
      new Date('2026-01-02'),
      new Date('2026-01-02')
    );

    expect(result.map((r) => r.postId)).toEqual(['p-live']);
    expect(findMany.mock.calls[0][0].where.post).toEqual({ deletedAt: null });
  });
});

describe('AnalyticsRepository — channel metric top posts', () => {
  it('getChannelPostSnapshots filters deleted posts, ranks/limits in SQL, and reads content only for winners', async () => {
    const queryRaw = vi.fn().mockResolvedValue([]);
    const repo = Object.create(AnalyticsRepository.prototype) as AnalyticsRepository;
    (repo as any)._prisma = { $queryRaw: queryRaw };

    await repo.getChannelPostSnapshots(
      'org1',
      'i1',
      'impressions',
      new Date('2026-01-01'),
      new Date('2026-01-07')
    );

    const [strings, ...values] = queryRaw.mock.calls[0] as any[];
    const sql = strings.join(' ');
    expect(sql).toContain('p."deletedAt" IS NULL');
    expect(sql).toContain('LIMIT 10');
    expect(
      containsRawText(
        [strings, ...values],
        'GREATEST(0, l."value" - COALESCE(b."value", 0))'
      )
    ).toBe(true);
    expect(sql.indexOf('LIMIT 10')).toBeLessThan(
      sql.indexOf('p."content" AS "postContent"')
    );
    expect(containsRawValue(values, 'i1')).toBe(true);
  });

  it('getChannelPostSnapshots maps winning rows with their post content', async () => {
    const queryRaw = vi.fn().mockResolvedValue([
      {
        id: 's1',
        organizationId: 'org1',
        postId: 'p1',
        integrationId: 'i1',
        metric: 'impressions',
        value: 10,
        date: new Date('2026-01-02T00:00:00.000Z'),
        createdAt: new Date('2026-01-02T00:00:00.000Z'),
        postContent: 'Channel winner',
        postPublishDate: new Date('2026-01-01T00:00:00.000Z'),
      },
    ]);
    const repo = Object.create(AnalyticsRepository.prototype) as AnalyticsRepository;
    (repo as any)._prisma = { $queryRaw: queryRaw };

    const result = await repo.getChannelPostSnapshots(
      'org1',
      'i1',
      'impressions',
      new Date('2026-01-01'),
      new Date('2026-01-07')
    );

    expect(result[0]).toMatchObject({
      postId: 'p1',
      value: 10,
      post: {
        content: 'Channel winner',
        publishDate: new Date('2026-01-01T00:00:00.000Z'),
      },
    });
  });
});

describe('AnalyticsRepository — best-time post eligibility', () => {
  it('queries only published posts up to now', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const repo = Object.create(AnalyticsRepository.prototype) as AnalyticsRepository;
    (repo as any)._post = { model: { post: { findMany } } };
    const from = new Date('2024-01-01T00:00:00.000Z');
    const now = new Date('2024-01-31T23:59:59.000Z');

    await repo.getBestTimePosts('org1', ['i1'], from, now);

    expect(findMany.mock.calls[0][0].where).toEqual({
      organizationId: 'org1',
      integrationId: { in: ['i1'] },
      state: 'PUBLISHED',
      publishDate: { gte: from, lte: now },
      deletedAt: null,
    });
  });
});

describe('AnalyticsRepository — anomaly ledger hygiene (KAN-1146)', () => {
  const makeAnomalyRepo = () => {
    const findFirst = vi.fn().mockResolvedValue(null);
    const createManyAndReturn = vi.fn().mockResolvedValue([]);
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const $transaction = vi.fn(async (ops: Promise<unknown>[]) => Promise.all(ops));
    const repo = Object.create(AnalyticsRepository.prototype) as AnalyticsRepository;
    (repo as any)._analyticsAnomaly = {
      model: { analyticsAnomaly: { findFirst, createManyAndReturn } },
    };
    (repo as any)._prisma = {
      analyticsAlertRule: { updateMany },
      $transaction,
    };
    return { repo, findFirst, createManyAndReturn, updateMany, $transaction };
  };

  it('getRecentAnomaly keys cooldown off delivery time, not the metric date', async () => {
    const { repo, findFirst } = makeAnomalyRepo();
    const since = new Date('2024-01-10T00:00:00.000Z');

    await repo.getRecentAnomaly('org1', 'i1', 'impressions', 'spike', since);

    const args = findFirst.mock.calls[0][0];
    expect(args.where).toEqual({
      organizationId: 'org1',
      integrationId: 'i1',
      metric: 'impressions',
      direction: 'spike',
      notifiedAt: { gte: since },
    });
    expect(args.where.date).toBeUndefined();
    expect(args.orderBy).toEqual({ notifiedAt: 'desc' });
  });

  it('createAnomaliesAndStampRules returns only the rows actually inserted', async () => {
    const {
      repo,
      createManyAndReturn,
      updateMany,
      $transaction,
    } = makeAnomalyRepo();
    const inserted = [
      {
        integrationId: 'i1',
        metric: 'impressions',
        date: new Date('2024-01-02'),
        direction: 'spike',
      },
    ];
    createManyAndReturn.mockResolvedValue(inserted);
    const rows = [
      {
        organizationId: 'org1',
        integrationId: 'i1',
        metric: 'impressions',
        date: new Date('2024-01-02'),
        value: 900,
        baseline: 100,
        deviation: 8,
        direction: 'spike',
      },
    ];
    const now = new Date();

    const result = await repo.createAnomaliesAndStampRules(
      rows,
      'org1',
      ['rule-1'],
      now,
    );

    expect(createManyAndReturn).toHaveBeenCalledWith({
      data: rows,
      skipDuplicates: true,
      select: {
        integrationId: true,
        metric: true,
        date: true,
        direction: true,
      },
    });
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['rule-1'] }, organizationId: 'org1' },
      data: { lastFiredAt: now },
    });
    expect($transaction).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      created: inserted,
      stamped: { count: 1 },
    });
  });

  it('stamps rules without inserting when there are no anomaly rows', async () => {
    const { repo, createManyAndReturn, updateMany, $transaction } =
      makeAnomalyRepo();
    const now = new Date();

    const result = await repo.createAnomaliesAndStampRules(
      [],
      'org1',
      ['rule-1'],
      now,
    );

    expect(createManyAndReturn).not.toHaveBeenCalled();
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['rule-1'] }, organizationId: 'org1' },
      data: { lastFiredAt: now },
    });
    expect($transaction).not.toHaveBeenCalled();
    expect(result).toEqual({ created: [], stamped: { count: 1 } });
  });

  it('short-circuits when neither rows nor rules need persisting', async () => {
    const { repo, createManyAndReturn, updateMany, $transaction } =
      makeAnomalyRepo();

    const result = await repo.createAnomaliesAndStampRules(
      [],
      'org1',
      [],
      new Date(),
    );

    expect(createManyAndReturn).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
    expect($transaction).not.toHaveBeenCalled();
    expect(result).toEqual({ created: [], stamped: { count: 0 } });
  });
});

describe('AnalyticsRepository — post snapshot eligibility', () => {
  it('returns LinkedIn roots and X thread posts, but not LinkedIn comment children', async () => {
    const posts = [
      { id: 'linkedin-root', parentPostId: null, integration: { providerIdentifier: 'linkedin' } },
      { id: 'linkedin-comment', parentPostId: 'linkedin-root', integration: { providerIdentifier: 'linkedin' } },
      { id: 'x-root', parentPostId: null, integration: { providerIdentifier: 'x' } },
      { id: 'x-thread', parentPostId: 'x-root', integration: { providerIdentifier: 'x' } },
    ];
    const findMany = vi.fn(async ({ where }: any) =>
      posts.filter((post) => {
        if (!where.OR) return true;
        return where.OR.some((clause: any) => {
          if (clause.parentPostId === null) return post.parentPostId === null;
          const notIn = clause.integration?.is?.providerIdentifier?.notIn;
          return post.parentPostId !== null && notIn &&
            !notIn.includes(post.integration.providerIdentifier);
        });
      })
    );
    const repo = Object.create(AnalyticsRepository.prototype) as AnalyticsRepository;
    (repo as any)._post = { model: { post: { findMany } } };

    const result = await repo.findPostsForSnapshots(
      'org1',
      new Date('2024-01-01')
    );

    expect(result.map((post) => post.id)).toEqual([
      'linkedin-root',
      'x-root',
      'x-thread',
    ]);
  });

  it('excludes Facebook comment children from post analytics', async () => {
    const posts = [
      { id: 'facebook-root', parentPostId: null, integration: { providerIdentifier: 'facebook' } },
      { id: 'facebook-comment', parentPostId: 'facebook-root', integration: { providerIdentifier: 'facebook' } },
      { id: 'x-root', parentPostId: null, integration: { providerIdentifier: 'x' } },
      { id: 'x-thread', parentPostId: 'x-root', integration: { providerIdentifier: 'x' } },
    ];
    const findMany = vi.fn(async ({ where }: any) =>
      posts.filter((post) => {
        if (!where.OR) return true;
        return where.OR.some((clause: any) => {
          if (clause.parentPostId === null) return post.parentPostId === null;
          const notIn = clause.integration?.is?.providerIdentifier?.notIn;
          return post.parentPostId !== null && notIn &&
            !notIn.includes(post.integration.providerIdentifier);
        });
      })
    );
    const repo = Object.create(AnalyticsRepository.prototype) as AnalyticsRepository;
    (repo as any)._post = { model: { post: { findMany } } };

    const result = await repo.findPostsForSnapshots(
      'org1',
      new Date('2024-01-01')
    );

    expect(result.map((post) => post.id)).toEqual([
      'facebook-root',
      'x-root',
      'x-thread',
    ]);
  });
});

describe('AnalyticsRepository — post snapshot sweep keyset paging (KAN-1631)', () => {
  const makeRepo = () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const repo = Object.create(AnalyticsRepository.prototype) as AnalyticsRepository;
    (repo as any)._post = { model: { post: { findMany } } };
    return { repo, findMany };
  };

  it('starts the sweep without a keyset boundary', async () => {
    const { repo, findMany } = makeRepo();
    const since = new Date('2024-01-01');

    await repo.findPostsForSnapshots('org1', since, 2);

    const args = findMany.mock.calls[0][0];
    expect(args.where).toMatchObject({
      organizationId: 'org1',
      releaseId: { not: null },
      publishDate: { gte: since },
      deletedAt: null,
    });
    expect(args.where.id).toBeUndefined();
    expect(args.cursor).toBeUndefined();
    expect(args.skip).toBeUndefined();
    expect(args.orderBy).toEqual({ id: 'asc' });
    expect(args.take).toBe(2);
  });

  it('continues with a keyset boundary instead of a cursor row lookup', async () => {
    const { repo, findMany } = makeRepo();
    const since = new Date('2024-01-01');

    await repo.findPostsForSnapshots('org1', since, 2, 'post-2');

    const args = findMany.mock.calls[0][0];
    // The boundary is expressed in the filter, so the sweep does not depend on
    // the boundary post still existing or still matching `deletedAt: null`.
    expect(args.where.id).toEqual({ gt: 'post-2' });
    expect(args.where.deletedAt).toBeNull();
    expect(args.cursor).toBeUndefined();
    expect(args.skip).toBeUndefined();
    expect(args.orderBy).toEqual({ id: 'asc' });
    expect(args.take).toBe(2);
  });
});
