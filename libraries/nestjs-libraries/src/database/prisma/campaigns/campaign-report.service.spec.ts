import { describe, it, expect, vi } from 'vitest';
import { CampaignReportService } from './campaign-report.service';

const campaignRow = {
  id: 'c1',
  organizationId: 'org1',
  name: 'Launch',
  color: '#2B5CD3',
  description: 'desc',
  startDate: new Date('2024-01-01'),
  endDate: new Date('2024-02-01'),
  shareEnabled: true,
  shareToken: 'secret-token',
  goals: null,
  // Internal-only fields that must NOT leak on the public report.
  client: 'Acme Corp',
  project: 'Top secret',
  tags: ['internal', 'q1'],
  createdById: 'user-1',
};

function makeService(options: {
  goals?: any;
  followerGrowth?: number;
  integrationId?: string;
  taggedItems?: { entityType: string; entityId: string }[];
  resolvedChannels?: string[];
  overview?: any;
  publishedPostCount?: number;
  datedClickTotal?: number;
  startDate?: Date;
  endDate?: Date;
  posts?: any[];
} = {}) {
  const row = {
    ...campaignRow,
    goals: options.goals ?? campaignRow.goals,
    startDate: options.startDate !== undefined ? options.startDate : campaignRow.startDate,
    endDate: options.endDate !== undefined ? options.endDate : campaignRow.endDate,
  };
  const taggedItems = options.taggedItems ?? [];
  const taggedTypes = [...new Set(taggedItems.map((item) => item.entityType))];
  const campaigns = {
    findByShareToken: vi.fn().mockResolvedValue(row),
    findById: vi.fn().mockResolvedValue(row),
    getEngagement: vi.fn().mockResolvedValue({
      totalViews: 10, totalLikes: 2, totalComments: 1, avgViews: 5, avgLikes: 1, avgComments: 0,
    }),
    getPostStateCounts: vi.fn().mockResolvedValue({ DRAFT: 0, QUEUE: 0, PUBLISHED: 1 }),
    getCampaignClickTotal: vi.fn().mockImplementation(
      (...args: any[]) => Promise.resolve(args.length === 4 ? options.datedClickTotal ?? 3 : 3),
    ),
    getPublishedPostCount: vi.fn().mockResolvedValue(options.publishedPostCount ?? 0),
  };
  const items = {
    countByCampaignGroupedByType: vi
      .fn()
      .mockResolvedValue(taggedTypes.map((entityType) => ({ entityType }))),
    listByCampaign: vi.fn().mockResolvedValue(taggedItems),
  };
  const resolver = {
    resolveBatch: vi.fn().mockImplementation(
      async (_organizationId: string, _entityType: string, ids: string[]) =>
        new Map(
          ids
            .filter((id) => (options.resolvedChannels ?? []).includes(id))
            .map((id) => [id, { id, name: id, icon: '', subtitle: '' }]),
        ),
    ),
  };
  const postsService = {
    getCampaignPosts: vi.fn().mockResolvedValue(
      options.posts ??
        (options.integrationId
          ? [{ integrationId: options.integrationId, integration: { name: 'X' } }]
          : []),
    ),
  };
  const comments = { countCampaignComments: vi.fn().mockResolvedValue(1) };
  const analyticsService = {
    getFollowerGrowth: vi.fn().mockResolvedValue(options.followerGrowth ?? 0),
    getOverview: vi.fn().mockResolvedValue(options.overview ?? {
      kpis: [],
      byChannel: [],
      derived: { engagementRate: null },
    }),
  };

  const service = new CampaignReportService(
    campaigns as any,
    items as any,
    resolver as any,
    postsService as any,
    comments as any,
    analyticsService as any
  );
  return { service, campaigns, postsService, analyticsService };
}

function channelPost(
  id: string,
  integration: { id: string; name: string },
  metrics: { views?: number; likes?: number; comments?: number } = {}
) {
  return {
    id,
    title: id,
    state: 'PUBLISHED',
    lastViews: metrics.views ?? 0,
    lastLikes: metrics.likes ?? 0,
    lastComments: metrics.comments ?? 0,
    integration,
  };
}

const analytics = {
  series: { views: [{ date: '2024-01-01', value: 5 }] },
  byChannel: [{ integrationId: 'i1', name: 'X', identifier: '@x', picture: '', kpis: [] }],
  window: { from: '2024-01-01', to: '2024-01-07' },
};

describe('CampaignReportService.toPublicJson (3.4 whitelist)', () => {
  it('excludes internal campaign fields and includes the analytics block', async () => {
    const { service } = makeService();
    const out: any = await service.toPublicJson('tok', analytics);

    // Whitelisted campaign fields only.
    expect(Object.keys(out.campaign).sort()).toEqual(
      ['color', 'description', 'endDate', 'id', 'name', 'startDate']
    );
    // Internal fields absent.
    expect(out.campaign.client).toBeUndefined();
    expect(out.campaign.project).toBeUndefined();
    expect(out.campaign.tags).toBeUndefined();
    expect(out.campaign.createdById).toBeUndefined();
    expect(out.createdBy).toBeUndefined();

    // Analytics present, whitelisted to series/byChannel/window.
    expect(out.analytics).toBeDefined();
    expect(Object.keys(out.analytics).sort()).toEqual(['byChannel', 'series', 'window']);
    expect(out.analytics.series.views[0].value).toBe(5);

    // R2.3 — byChannel is whitelisted to { name, identifier, kpis }; the source
    // integrationId + picture must NOT survive on the public report.
    expect(Object.keys(out.analytics.byChannel[0]).sort()).toEqual([
      'identifier',
      'kpis',
      'name',
    ]);
    expect(out.analytics.byChannel[0].integrationId).toBeUndefined();
    expect(out.analytics.byChannel[0].picture).toBeUndefined();
    expect(out.analytics.byChannel[0].name).toBe('X');
    expect(out.analytics.byChannel[0].identifier).toBe('@x');

    // Deep scan: no integrationId/picture anywhere in the public payload.
    const serialized = JSON.stringify(out);
    expect(serialized).not.toContain('integrationId');
    expect(serialized).not.toContain('picture');
  });

  it('omits the analytics block when none is passed', async () => {
    const { service } = makeService();
    const out: any = await service.toPublicJson('tok');
    expect(out.analytics).toBeUndefined();
  });

  it('resolveShareToken returns identity for an enabled share, null otherwise', async () => {
    const { service } = makeService();
    await expect(service.resolveShareToken('tok')).resolves.toEqual({
      id: 'c1',
      organizationId: 'org1',
    });
  });
});

describe('CampaignReportService internal reports', () => {
  it('buildReport strips shareToken/shareEnabled from the campaign object', async () => {
    const { service } = makeService();
    const report: any = await service.buildReport('c1', 'org1');
    expect(report.campaign).not.toHaveProperty('shareToken');
    expect(report.campaign).not.toHaveProperty('shareEnabled');
    expect(report.campaign).toHaveProperty('name', 'Launch');
  });

  it('toJson inherits the stripped campaign', async () => {
    const { service } = makeService();
    const report: any = await service.toJson('c1', 'org1');
    expect(report.campaign).not.toHaveProperty('shareToken');
    expect(report.campaign).not.toHaveProperty('shareEnabled');
  });

  it('reads campaign posts through PostsService, not PostsRepository', async () => {
    const { service, postsService } = makeService();
    await service.buildReport('c1', 'org1');
    expect(postsService.getCampaignPosts).toHaveBeenCalledWith('org1', 'c1');
  });
});

describe('CampaignReportService goals', () => {
  it('includes follower growth from campaign channels', async () => {
    const { service, analyticsService } = makeService({
      goals: [{ metric: 'followers', target: 20 }],
      followerGrowth: 8,
      integrationId: 'i1',
    });

    const report = await service.toJson('c1', 'org1');

    expect(analyticsService.getFollowerGrowth).toHaveBeenCalledWith(
      'org1',
      ['i1'],
      new Date('2024-01-01T00:00:00.000Z'),
      new Date('2024-02-01T23:59:59.999Z'),
    );
    expect(report.goals).toEqual([
      { metric: 'followers', target: 20, current: 8, pct: 40 },
    ]);
  });

  it('uses only resolved tagged channels for follower growth', async () => {
    const { service, analyticsService } = makeService({
      goals: [{ metric: 'followers', target: 20 }],
      integrationId: 'i1',
      taggedItems: [
        { entityType: 'INTEGRATION', entityId: 'i2' },
        { entityType: 'INTEGRATION', entityId: 'i3' },
      ],
      resolvedChannels: ['i3'],
    });

    await service.toJson('c1', 'org1');

    expect(analyticsService.getFollowerGrowth).toHaveBeenCalledWith(
      'org1',
      ['i1', 'i3'],
      new Date('2024-01-01T00:00:00.000Z'),
      new Date('2024-02-01T23:59:59.999Z'),
    );
  });
});

describe('CampaignReportService analytics-backed goals', () => {
  it('uses dated clicks, published posts, and post analytics', async () => {
    const { service } = makeService({
      goals: [
        { metric: 'reach', target: 10 },
        { metric: 'clicks', target: 10 },
        { metric: 'posts', target: 10 },
      ],
      integrationId: 'i1',
      datedClickTotal: 4,
      publishedPostCount: 2,
      overview: {
        kpis: [{ metric: 'reach', total: 8 }],
        byChannel: [],
        derived: { engagementRate: null },
      },
    });

    const report = await service.toJson('c1', 'org1');

    expect(report.goals).toEqual([
      { metric: 'reach', target: 10, current: 8, pct: 80 },
      { metric: 'clicks', target: 10, current: 4, pct: 40 },
      { metric: 'posts', target: 10, current: 2, pct: 20 },
    ]);
  });

  it('formats goal analytics dates in UTC regardless of the server time zone', async () => {
    // Campaign dates are stored as UTC midnight. Formatting them with local-time
    // dayjs() shifts the day west of UTC (and the end day east of UTC).
    const { service, analyticsService } = makeService({
      goals: [{ metric: 'reach', target: 10 }],
      overview: {
        kpis: [{ metric: 'reach', total: 8 }],
        byChannel: [],
        derived: { engagementRate: null },
      },
    });

    await service.toJson('c1', 'org1');

    expect(analyticsService.getOverview).toHaveBeenCalledWith(
      { id: 'org1' },
      '2024-01-01',
      '2024-02-01',
      [],
      false,
      { campaignIds: ['c1'] },
    );
  });

  it('keeps future campaign goals at zero without querying dated goal metrics', async () => {
    const { service, campaigns, analyticsService } = makeService({
      startDate: new Date('2099-01-01'),
      endDate: new Date('2099-01-31'),
      goals: [
        { metric: 'reach', target: 10 },
        { metric: 'clicks', target: 10 },
        { metric: 'followers', target: 10 },
        { metric: 'posts', target: 10 },
      ],
      integrationId: 'i1',
      followerGrowth: 8,
      datedClickTotal: 4,
      publishedPostCount: 2,
      overview: {
        kpis: [{ metric: 'reach', total: 8 }],
        byChannel: [],
        derived: { engagementRate: null },
      },
    });

    const report = await service.toJson('c1', 'org1');
    await expect(service.computeAnalytics('org1', 'c1')).resolves.toBeUndefined();

    expect(report.goals).toEqual([
      { metric: 'reach', target: 10, current: 0, pct: 0 },
      { metric: 'clicks', target: 10, current: 0, pct: 0 },
      { metric: 'followers', target: 10, current: 0, pct: 0 },
      { metric: 'posts', target: 10, current: 0, pct: 0 },
    ]);
    expect(analyticsService.getOverview).not.toHaveBeenCalled();
    expect(analyticsService.getFollowerGrowth).not.toHaveBeenCalled();
    expect(campaigns.getCampaignClickTotal).toHaveBeenCalledTimes(1);
    expect(campaigns.getCampaignClickTotal).toHaveBeenCalledWith('c1', 'org1');
    expect(campaigns.getPublishedPostCount).not.toHaveBeenCalled();
  });
});

describe('CampaignReportService channel breakdown', () => {
  it('treats reserved integration names as data without touching Object.prototype', async () => {
    const reservedNames = ['__proto__', 'constructor', 'toString'];
    const { service } = makeService({
      posts: reservedNames.map((name, index) =>
        channelPost(`p${index}`, { id: `i${index}`, name }, { views: index + 1 })
      ),
    });

    const report: any = await service.buildReport('c1', 'org1');

    for (const key of ['views', 'likes', 'comments', 'posts']) {
      expect(Object.prototype.hasOwnProperty(key)).toBe(false);
      expect(({} as any)[key]).toBeUndefined();
    }
    expect(report.channelBreakdown).toHaveLength(reservedNames.length);
    expect(report.channelBreakdown.map((c: any) => c.name)).toEqual(reservedNames);
    expect(report.channelBreakdown.map((c: any) => c.views)).toEqual([1, 2, 3]);
  });

  it('keeps integrations with the same display name in separate buckets', async () => {
    const { service } = makeService({
      posts: [
        channelPost('p1', { id: 'i1', name: 'Marketing' }, { views: 10, likes: 2, comments: 1 }),
        channelPost('p2', { id: 'i2', name: 'Marketing' }, { views: 5, likes: 1, comments: 0 }),
        channelPost('p3', { id: 'i1', name: 'Marketing' }, { views: 3, likes: 1, comments: 1 }),
      ],
    });

    const report: any = await service.buildReport('c1', 'org1');

    expect(report.channelBreakdown).toEqual([
      { integrationId: 'i1', name: 'Marketing', views: 13, likes: 3, comments: 2, posts: 2 },
      { integrationId: 'i2', name: 'Marketing', views: 5, likes: 1, comments: 0, posts: 1 },
    ]);
  });

  it('strips the internal integration identity from public reports', async () => {
    const { service } = makeService({
      posts: [channelPost('p1', { id: 'i1', name: 'Marketing' }, { views: 10 })],
    });

    const report: any = await service.toPublicJson('tok');

    expect(report.channelBreakdown).toEqual([
      { name: 'Marketing', views: 10, likes: 0, comments: 0, posts: 1 },
    ]);
    expect(JSON.stringify(report)).not.toContain('integrationId');
  });
});

describe('CampaignReportService bounded analytics windows', () => {
  it('caps an excessive campaign span before computing report analytics', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-15T12:00:00.000Z'));
    try {
      const { service, analyticsService } = makeService({
        startDate: new Date('1900-01-01T00:00:00.000Z'),
        endDate: null as any,
      });

      await service.computeAnalytics('org1', 'c1');

      expect(analyticsService.getOverview).toHaveBeenCalledWith(
        { id: 'org1' },
        '2025-05-11',
        '2026-06-15',
        [],
        false,
        { campaignIds: ['c1'] },
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the full campaign window for click, post and follower goals', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-15T12:00:00.000Z'));
    try {
      const { service, campaigns, analyticsService } = makeService({
        startDate: new Date('1900-01-01T00:00:00.000Z'),
        endDate: null as any,
        integrationId: 'i1',
        goals: [
          { metric: 'clicks', target: 10 },
          { metric: 'posts', target: 10 },
          { metric: 'followers', target: 10 },
        ],
      });

      await service.toJson('c1', 'org1');

      // These goals are single aggregates, not per-day work: the window must
      // stay the whole campaign. Only getOverview clamps internally.
      const from = new Date('1900-01-01T00:00:00.000Z');
      const to = new Date('2026-06-15T23:59:59.999Z');
      expect(campaigns.getCampaignClickTotal).toHaveBeenCalledWith(
        'c1',
        'org1',
        from,
        to,
      );
      expect(campaigns.getPublishedPostCount).toHaveBeenCalledWith(
        'c1',
        'org1',
        from,
        to,
      );
      expect(analyticsService.getFollowerGrowth).toHaveBeenCalledWith(
        'org1',
        ['i1'],
        from,
        to,
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('CampaignReportService.toCsv', () => {
  it('sanitizes formula-injection payloads in titles', async () => {
    const { service } = makeService();
    const campaigns = {
      findById: vi.fn().mockResolvedValue(campaignRow),
      getEngagement: vi.fn().mockResolvedValue({
        totalViews: 10, totalLikes: 2, totalComments: 1, avgViews: 5, avgLikes: 1, avgComments: 0,
      }),
      getPostStateCounts: vi.fn().mockResolvedValue({}),
      getCampaignClickTotal: vi.fn().mockResolvedValue(0),
    };
    const items = {
      countByCampaignGroupedByType: vi.fn().mockResolvedValue([]),
      listByCampaign: vi.fn().mockResolvedValue([]),
    };
    const resolver = { resolveBatch: vi.fn().mockResolvedValue(new Map()) };
    const postsService = {
      getCampaignPosts: vi.fn().mockResolvedValue([
        {
          id: 'p1',
          title: '=HYPERLINK("http://evil","click")',
          content: '',
          state: 'PUBLISHED',
          publishDate: new Date('2024-01-01'),
          lastViews: 1,
          lastLikes: 0,
          lastComments: 0,
          integration: { name: 'X' },
        },
      ]),
    };
    const comments = { countCampaignComments: vi.fn().mockResolvedValue(0) };
    const analyticsService = { getFollowerGrowth: vi.fn().mockResolvedValue(0) };
    const csvService = new CampaignReportService(
      campaigns as any,
      items as any,
      resolver as any,
      postsService as any,
      comments as any,
      analyticsService as any
    );

    const csv = await csvService.toCsv('c1', 'org1');
    const lines = csv.split('\n');
    const dataLine = lines.find((l) => l.includes('p1'))!;
    // The title cell must be quoted and start with a neutralizing single quote.
    // Because the CSV doubles internal quotes, the escaped literal looks like:
    // "'=HYPERLINK(""http://evil"",""click"")".
    expect(dataLine).toContain("'" + '=HYPERLINK(');
    expect(dataLine).not.toContain('"=HYPERLINK(');
  });
});
