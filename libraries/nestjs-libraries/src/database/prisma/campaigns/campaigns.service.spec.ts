import { describe, it, expect, vi } from 'vitest';
import { CampaignsService, COPY_CLAIM_STALE_MS } from './campaigns.service';

function makeService(overrides: any = {}) {
  const campaignsRepository = {
    create: vi.fn().mockResolvedValue({ id: 'c1' }),
    update: vi.fn().mockResolvedValue({ id: 'c1' }),
    findById: vi.fn().mockResolvedValue({
      id: 'c1',
      organizationId: 'org1',
      name: 'Launch',
      goals: null,
      createdById: 'u1',
      shareToken: 'secret-token',
      shareEnabled: true,
    }),
    findByOrg: vi.fn().mockResolvedValue([]),
    findByCopyIdempotencyKey: vi.fn().mockResolvedValue(null),
    markCopyCompleted: vi.fn().mockResolvedValue(true),
    findActiveCopyClaim: vi.fn().mockResolvedValue({ id: 'c1' }),
    releaseIncompleteCopy: vi.fn().mockResolvedValue(true),
    discardAbandonedCopyArtifacts: vi.fn().mockResolvedValue(false),
    enableShare: vi.fn().mockResolvedValue({ count: 1 }),
    getEngagement: vi.fn().mockResolvedValue({ totalComments: 0 }),
    getPostStateCounts: vi.fn().mockResolvedValue({}),
    getUpcomingQueuePosts: vi.fn().mockResolvedValue([]),
    getCampaignClickTotal: vi.fn().mockResolvedValue(0),
    getPublishedPostCount: vi.fn().mockResolvedValue(0),
    getCappedItemsByCampaign: vi
      .fn()
      .mockResolvedValue([{ entityId: 'i3', createdAt: new Date(0) }]),
    findActiveCampaigns: vi.fn().mockResolvedValue([]),
    getSummaryPosts: vi.fn().mockResolvedValue([]),
    getClickTotalsForPosts: vi.fn().mockResolvedValue(new Map()),
    ...overrides.campaignsRepository,
  };
  const campaignItems = {
    countByCampaignGroupedByType: vi
      .fn()
      .mockResolvedValue([{ entityType: 'INTEGRATION' }]),
    listByCampaign: vi.fn().mockResolvedValue([]),
    copyAllToCampaign: vi.fn().mockResolvedValue(undefined),
    ...overrides.campaignItems,
  };
  const campaignTagService = {
    copyTags: vi.fn().mockResolvedValue(undefined),
    ...overrides.campaignTagService,
  };
  const campaignItemResolver = {
    resolveBatch: vi
      .fn()
      .mockResolvedValue(
        new Map([['i3', { id: 'i3', name: 'YouTube', icon: 'youtube', subtitle: 'youtube' }]])
      ),
    ...overrides.campaignItemResolver,
  };
  const audit = {
    findByEntity: vi.fn().mockResolvedValue([]),
    create: vi.fn().mockResolvedValue(undefined),
    ...overrides.audit,
  };
  const postsService = {
    getCampaignPosts: vi.fn().mockResolvedValue([
      { integration: { id: 'i1', name: 'X', providerIdentifier: 'x', picture: 'p1' } },
      { integration: { id: 'i1', name: 'X', providerIdentifier: 'x', picture: 'p1' } },
      { integration: { id: 'i2', name: 'LI', providerIdentifier: 'linkedin', picture: null } },
    ]),
    getCampaignDrafts: vi.fn().mockResolvedValue({}),
    buildCreateDtoFromPost: vi.fn().mockReturnValue({}),
    createPost: vi.fn().mockResolvedValue([]),
    setDraftPending: vi.fn().mockResolvedValue(undefined),
    ...overrides.postsService,
  };
  const usersService = {
    getNamesByIds: vi.fn().mockResolvedValue(new Map()),
    getPublicProfilesByIds: vi
      .fn()
      .mockResolvedValue(
        new Map([['u1', { id: 'u1', name: 'Maya Chen', email: 'm@a.test', avatarUrl: null }]])
      ),
    ...overrides.usersService,
  };
  const rolesService = {
    canReadTeam: vi.fn().mockResolvedValue(false),
    ...overrides.rolesService,
  };
  const socialCommentsService = { countCampaignComments: vi.fn().mockResolvedValue(0) };
  const fileService = { getByIds: vi.fn().mockResolvedValue([]) };
  const analyticsService = {
    getFollowerGrowth: vi.fn().mockResolvedValue(0),
    getOverview: vi.fn().mockResolvedValue({
      kpis: [],
      byChannel: [],
      derived: { engagementRate: null },
    }),
    ...overrides.analyticsService,
  };
  const brandsService = {
    getBrandOwnedStrict: vi.fn().mockResolvedValue({ id: 'b1', name: 'Acme' }),
    ...overrides.brandsService,
  };

  const service = new CampaignsService(
    campaignsRepository as any,
    campaignItems as any,
    campaignTagService as any,
    campaignItemResolver as any,
    audit as any,
    postsService as any,
    usersService as any,
    socialCommentsService as any,
    fileService as any,
    analyticsService as any,
    brandsService as any,
    rolesService as any
  );
  return { service, campaignsRepository, campaignItems, campaignTagService, postsService, usersService, rolesService, audit, analyticsService, brandsService };
}

describe('CampaignsService', () => {
  it('passes client/project/tags through create', async () => {
    const { service, campaignsRepository } = makeService();
    await service.create({
      organizationId: 'org1',
      name: 'Launch',
      client: 'Acme',
      project: 'v4',
      tags: ['paid', 'launch'],
    });
    expect(campaignsRepository.create).toHaveBeenCalledWith(
      expect.objectContaining({ client: 'Acme', project: 'v4', tags: ['paid', 'launch'] })
    );
  });

  it('validates and passes brandId through create and update', async () => {
    const { service, campaignsRepository, brandsService } = makeService();
    await service.create({ organizationId: 'org1', name: 'Launch', brandId: 'b1' });
    await service.update('c1', 'org1', { brandId: 'b1' });
    await service.update('c1', 'org1', { brandId: null });

    expect(brandsService.getBrandOwnedStrict).toHaveBeenCalledTimes(2);
    expect(brandsService.getBrandOwnedStrict).toHaveBeenCalledWith('org1', 'b1');
    expect(campaignsRepository.create).toHaveBeenCalledWith(
      expect.objectContaining({ brandId: 'b1' }),
    );
    expect(campaignsRepository.update).toHaveBeenCalledWith(
      'c1',
      'org1',
      expect.objectContaining({ brandId: null }),
    );
  });

  it('rejects a brand outside the organization before writing', async () => {
    const { service, campaignsRepository, brandsService } = makeService({
      brandsService: {
        getBrandOwnedStrict: vi.fn().mockRejectedValue(new Error('Brand not found')),
      },
    });

    await expect(
      service.create({ organizationId: 'org1', name: 'Launch', brandId: 'foreign' }),
    ).rejects.toThrow('Brand not found');
    expect(campaignsRepository.create).not.toHaveBeenCalled();
  });

  it('validates goals on create and rejects non-array shapes', async () => {
    const { service, campaignsRepository } = makeService();
    await expect(
      service.create({
        organizationId: 'org1',
        name: 'Launch',
        goals: { metric: 'posts', target: 10 } as any,
      })
    ).rejects.toBeInstanceOf(Error);
    expect(campaignsRepository.create).not.toHaveBeenCalled();
  });

  it('validates goals on create and rejects invalid goal fields', async () => {
    const { service, campaignsRepository } = makeService();
    await expect(
      service.create({
        organizationId: 'org1',
        name: 'Launch',
        goals: [{ metric: '', target: -1 }],
      })
    ).rejects.toBeInstanceOf(Error);
    expect(campaignsRepository.create).not.toHaveBeenCalled();
  });

  it('rejects unsupported goal metrics', async () => {
    const { service, campaignsRepository } = makeService();
    await expect(
      service.create({
        organizationId: 'org1',
        name: 'Launch',
        goals: [{ metric: 'not_a_real_metric', target: 10 }],
      }),
    ).rejects.toThrow();
    expect(campaignsRepository.create).not.toHaveBeenCalled();
  });

  it('passes validated goals through create', async () => {
    const { service, campaignsRepository } = makeService();
    await service.create({
      organizationId: 'org1',
      name: 'Launch',
      goals: [{ metric: 'posts', target: 10 }],
    });
    expect(campaignsRepository.create).toHaveBeenCalledWith(
      expect.objectContaining({ goals: [{ metric: 'posts', target: 10 }] })
    );
  });

  it('validates goals on update and strips undefined goals', async () => {
    const { service, campaignsRepository } = makeService();
    await service.update('c1', 'org1', { name: 'Renamed' });
    expect(campaignsRepository.update).toHaveBeenCalledWith(
      'c1',
      'org1',
      expect.objectContaining({ name: 'Renamed', goals: undefined })
    );
  });

  it('passes explicit nulls through update to clear optional fields', async () => {
    const { service, campaignsRepository } = makeService();
    await service.update('c1', 'org1', {
      color: null,
      description: null,
      startDate: null,
      endDate: null,
      goals: null,
    });
    expect(campaignsRepository.update).toHaveBeenCalledWith(
      'c1',
      'org1',
      expect.objectContaining({
        color: null,
        description: null,
        startDate: null,
        endDate: null,
        goals: null,
      })
    );
  });

  it('returns not found when an update matches a soft-deleted or foreign campaign', async () => {
    const { service, campaignsRepository } = makeService({
      campaignsRepository: { update: vi.fn().mockResolvedValue(null) },
    });

    await expect(
      service.update('c1', 'org1', { archived: true })
    ).rejects.toThrow('Campaign not found');
  });

  it('returns not found when disabling the share of a soft-deleted or foreign campaign', async () => {
    const { service } = makeService({
      campaignsRepository: { update: vi.fn().mockResolvedValue(null) },
    });

    await expect(service.disableShare('c1', 'org1')).rejects.toThrow(
      'Campaign not found'
    );
  });

  it('returns not found when the campaign is deleted before the share token is saved', async () => {
    const { service } = makeService({
      campaignsRepository: {
        enableShare: vi.fn().mockResolvedValue(null),
        findById: vi.fn()
          .mockResolvedValueOnce({ id: 'c1' })
          .mockResolvedValueOnce(null),
      },
    });

    await expect(service.mintShareToken('c1', 'org1')).rejects.toThrow(
      'Campaign not found'
    );
  });

  it('rejects create when endDate is one day before startDate', async () => {
    const { service, campaignsRepository } = makeService();
    await expect(
      service.create({
        organizationId: 'org1',
        name: 'Launch',
        startDate: new Date('2024-02-01'),
        endDate: new Date('2024-01-31'),
      })
    ).rejects.toMatchObject({
      status: 400,
      message: 'endDate must be after startDate',
    });
    expect(campaignsRepository.create).not.toHaveBeenCalled();
  });

  it('allows creating a campaign on one UTC calendar day', async () => {
    const { service, campaignsRepository } = makeService();
    const startDate = new Date('2024-01-01T23:30:00.000Z');
    const endDate = new Date('2024-01-01T01:00:00.000Z');

    await service.create({
      organizationId: 'org1',
      name: 'Launch',
      startDate,
      endDate,
    });

    expect(campaignsRepository.create).toHaveBeenCalledWith(
      expect.objectContaining({ startDate, endDate })
    );
  });

  it('allows updating a campaign to the same start and end date', async () => {
    const { service, campaignsRepository } = makeService();
    const date = new Date('2024-01-01');

    await service.update('c1', 'org1', {
      startDate: date,
      endDate: date,
    });

    expect(campaignsRepository.update).toHaveBeenCalledWith(
      'c1',
      'org1',
      expect.objectContaining({ startDate: date, endDate: date })
    );
  });

  it.each([
    {
      data: { endDate: new Date('2023-12-01') },
      description: 'an end date before the stored start date',
    },
    {
      data: { startDate: new Date('2024-02-01') },
      description: 'a start date after the stored end date',
    },
  ])('rejects $description on a partial update', async ({ data }) => {
    const { service, campaignsRepository } = makeService({
      campaignsRepository: {
        findById: vi.fn().mockResolvedValue({
          id: 'c1',
          organizationId: 'org1',
          startDate: new Date('2024-01-01'),
          endDate: new Date('2024-01-31'),
        }),
      },
    });

    await expect(service.update('c1', 'org1', data)).rejects.toThrow(
      'endDate must be after startDate'
    );
    expect(campaignsRepository.update).not.toHaveBeenCalled();
  });

  it('allows a one-sided date update within the stored range', async () => {
    const { service, campaignsRepository } = makeService({
      campaignsRepository: {
        findById: vi.fn().mockResolvedValue({
          id: 'c1',
          organizationId: 'org1',
          startDate: new Date('2024-01-01'),
          endDate: new Date('2024-01-31'),
        }),
      },
    });

    await service.update('c1', 'org1', { endDate: new Date('2024-02-15') });

    expect(campaignsRepository.update).toHaveBeenCalledWith(
      'c1',
      'org1',
      expect.objectContaining({ endDate: new Date('2024-02-15') })
    );
  });

  it('allows an explicit null to clear one side of a stored range', async () => {
    const { service, campaignsRepository } = makeService({
      campaignsRepository: {
        findById: vi.fn().mockResolvedValue({
          id: 'c1',
          organizationId: 'org1',
          startDate: new Date('2024-01-01'),
          endDate: new Date('2024-01-31'),
        }),
      },
    });

    await service.update('c1', 'org1', { startDate: null });

    expect(campaignsRepository.update).toHaveBeenCalledWith(
      'c1',
      'org1',
      expect.objectContaining({ startDate: null })
    );
  });

  it('returns not found for a date update on a missing or foreign campaign', async () => {
    const { service, campaignsRepository } = makeService({
      campaignsRepository: { findById: vi.fn().mockResolvedValue(null) },
    });

    await expect(
      service.update('c1', 'org1', { endDate: new Date('2024-02-15') })
    ).rejects.toThrow('Campaign not found');
    expect(campaignsRepository.update).not.toHaveBeenCalled();
  });

  it('strips shareToken/shareEnabled from single get', async () => {
    const { service } = makeService();
    const result = await service.get('c1', 'org1');
    expect(result).not.toBeNull();
    expect(result).not.toHaveProperty('shareToken');
    expect(result).not.toHaveProperty('shareEnabled');
    expect(result).toHaveProperty('name', 'Launch');
  });

  it('strips shareToken/shareEnabled from list responses', async () => {
    const { service, campaignsRepository } = makeService({
      campaignsRepository: {
        findByOrg: vi.fn().mockResolvedValue([
          {
            id: 'c1',
            name: 'Launch',
            shareToken: 'secret',
            shareEnabled: true,
            posts: [{ integrationId: 'i1' }],
          },
        ]),
      },
    });
    const result = await service.list('org1');
    expect(result).toHaveLength(1);
    expect(result[0]).not.toHaveProperty('shareToken');
    expect(result[0]).not.toHaveProperty('shareEnabled');
    expect(result[0]).toHaveProperty('integrationIds');
  });

  it('keeps shareToken/shareEnabled on the authenticated dashboard response', async () => {
    // The dashboard header's share control needs the token/state to build & toggle the
    // public link. This is the authenticated, org-scoped surface (get/list and the public
    // report still strip it — see toPublicJson / the strip tests above).
    const { service } = makeService();
    const dash = await service.getDashboard('c1', 'org1');
    expect(dash.campaign).toHaveProperty('shareToken');
    expect(dash.campaign).toHaveProperty('shareEnabled');
    expect(dash.campaign).toHaveProperty('createdBy');
  });

  it('mints a CSPRNG share token once and returns the persisted campaign', async () => {
    const { service, campaignsRepository } = makeService({
      campaignsRepository: {
        findById: vi.fn()
          .mockResolvedValueOnce({ id: 'c1', shareEnabled: false, shareToken: null })
          .mockResolvedValueOnce({ id: 'c1', shareEnabled: true, shareToken: 'persisted-token' }),
      },
    });

    const result = await service.mintShareToken('c1', 'org1');

    expect(result).toMatchObject({ id: 'c1', shareEnabled: true, shareToken: 'persisted-token' });
    expect(campaignsRepository.enableShare).toHaveBeenCalledWith(
      'c1',
      'org1',
      expect.stringMatching(/^[0-9a-f]{64}$/),
    );
    expect(campaignsRepository.update).not.toHaveBeenCalled();
  });

  it('returns the winner token when a concurrent enable persists first', async () => {
    const { service, campaignsRepository } = makeService({
      campaignsRepository: {
        findById: vi.fn()
          .mockResolvedValueOnce({ id: 'c1', shareEnabled: false, shareToken: null })
          .mockResolvedValueOnce({ id: 'c1', shareEnabled: true, shareToken: 'winner-token' }),
        enableShare: vi.fn().mockResolvedValue({ count: 0 }),
      },
    });

    const result = await service.mintShareToken('c1', 'org1');

    expect(result.shareToken).toBe('winner-token');
    expect(campaignsRepository.update).not.toHaveBeenCalled();
  });

  it('rejects enabling an unknown campaign without writing a token', async () => {
    const { service, campaignsRepository } = makeService({
      campaignsRepository: { findById: vi.fn().mockResolvedValue(null) },
    });

    await expect(service.mintShareToken('missing', 'org1')).rejects.toThrow('Campaign not found');
    expect(campaignsRepository.enableShare).not.toHaveBeenCalled();
  });

  it('builds the channel union (post-derived + tagged), deduped with postCount', async () => {
    const { service } = makeService({
      campaignItems: {
        listByCampaign: vi.fn().mockResolvedValue([
          { entityType: 'INTEGRATION', entityId: 'i3' },
        ]),
      },
    });
    const dash = await service.getDashboard('c1', 'org1');
    // i1 appears in two posts, i2 in one, i3 is tagged-only (no posts).
    expect(dash.channels).toEqual([
      { id: 'i1', name: 'X', picture: 'p1', providerIdentifier: 'x', postCount: 2 },
      { id: 'i2', name: 'LI', picture: null, providerIdentifier: 'linkedin', postCount: 1 },
      { id: 'i3', name: 'YouTube', picture: null, providerIdentifier: 'youtube', postCount: 0 },
    ]);
  });

  it('omits creator email for callers without team-read permission', async () => {
    const { service, usersService } = makeService();
    const dash = await service.getDashboard('c1', 'org1', { id: 'member-1' });
    expect(usersService.getPublicProfilesByIds).toHaveBeenCalledWith(['u1'], false);
    expect(dash.campaign.createdBy).toEqual({
      id: 'u1',
      name: 'Maya Chen',
      avatarUrl: null,
    });
    expect(dash.campaign.createdBy).not.toHaveProperty('email');
  });

  it('retains creator email for callers with team-read permission', async () => {
    const { service, usersService } = makeService({
      rolesService: { canReadTeam: vi.fn().mockResolvedValue(true) },
    });
    const dash = await service.getDashboard('c1', 'org1', { id: 'admin-1' });
    expect(usersService.getPublicProfilesByIds).toHaveBeenCalledWith(['u1'], true);
    expect(dash.campaign.createdBy).toHaveProperty('email', 'm@a.test');
  });

  it('never uses an email as a changelog user name', async () => {
    const { service } = makeService({
      usersService: {
        getNamesByIds: vi.fn().mockResolvedValue(new Map([['u1', null]])),
      },
    });
    (service as any)._audit.findByEntity.mockResolvedValue([
      { id: 'log-1', userId: 'u1', action: 'campaign.copy', user: { email: 'private@example.com' } },
    ]);

    const dash = await service.getDashboard('c1', 'org1', { id: 'member-1' });

    expect(dash.recentChangelog[0].user).toEqual({ name: null });
    expect(JSON.stringify(dash.recentChangelog)).not.toContain('private@example.com');
  });

  it('returns batched active campaign summaries with post counts and goals', async () => {
    const { service, campaignsRepository } = makeService({
      campaignsRepository: {
        findActiveCampaigns: vi.fn().mockResolvedValue([
          { id: 'c1', name: 'Launch', endDate: null, goals: [{ metric: 'posts', target: 10 }] },
          { id: 'c2', name: 'Relaunch', endDate: null, goals: [{ metric: 'likes', target: 100 }] },
        ]),
        getSummaryPosts: vi.fn().mockResolvedValue([
          { id: 'p1', campaignId: 'c1', state: 'QUEUE', lastViews: 0, lastLikes: 5, lastComments: 1 },
          { id: 'p2', campaignId: 'c1', state: 'PUBLISHED', lastViews: 100, lastLikes: 20, lastComments: 3 },
          { id: 'p3', campaignId: 'c2', state: 'ERROR', lastViews: 0, lastLikes: 0, lastComments: 0 },
        ]),
        getClickTotalsForPosts: vi.fn().mockResolvedValue(new Map([['p2', 42]])),
        getPublishedPostCount: vi.fn().mockResolvedValue(1),
      },
    });

    const result = await service.getSummaries('org1', 6);

    expect(result).toHaveLength(2);
    expect(result[0].postCounts).toEqual({ queue: 1, published: 1, draft: 0, error: 0 });
    expect(result[0].goals).toContainEqual({ metric: 'posts', target: 10, current: 1, pct: 10 });
    expect(result[1].postCounts).toEqual({ queue: 0, published: 0, draft: 0, error: 1 });
  });

  it('includes follower growth from post and tagged channels in dashboard goals', async () => {
    const { service, analyticsService } = makeService({
      campaignsRepository: {
        findById: vi.fn().mockResolvedValue({
          id: 'c1',
          organizationId: 'org1',
          name: 'Launch',
          startDate: new Date('2026-01-01'),
          endDate: new Date('2026-01-31'),
          goals: [{ metric: 'followers', target: 20 }],
        }),
      },
      campaignItems: {
        listByCampaign: vi.fn().mockResolvedValue([
          { entityType: 'INTEGRATION', entityId: 'i3' },
        ]),
      },
      analyticsService: { getFollowerGrowth: vi.fn().mockResolvedValue(12) },
    });

    const dash = await service.getDashboard('c1', 'org1');

    expect(analyticsService.getFollowerGrowth).toHaveBeenCalledWith(
      'org1',
      ['i1', 'i2', 'i3'],
      new Date('2026-01-01T00:00:00.000Z'),
      new Date('2026-01-31T23:59:59.999Z'),
    );
    expect(dash.goals).toEqual([
      { metric: 'followers', target: 20, current: 12, pct: 60 },
    ]);
  });

  it('counts every tagged channel toward the dashboard follower goal', async () => {
    // The dashboard's display panel is capped at 10 tagged channels, but the
    // follower goal must use the full resolved channel set, matching the
    // summary widget and report.
    const taggedChannels = Array.from({ length: 11 }, (_, index) => ({
      entityType: 'INTEGRATION',
      entityId: `i${index + 2}`,
      createdAt: new Date(2026, 0, 11 - index),
    }));
    const resolvedChannels = new Map(
      taggedChannels.map(({ entityId }) => [
        entityId,
        { id: entityId, name: entityId, icon: 'x', subtitle: 'x' },
      ]),
    );
    const { service, analyticsService } = makeService({
      campaignsRepository: {
        findById: vi.fn().mockResolvedValue({
          id: 'c1',
          organizationId: 'org1',
          name: 'Launch',
          startDate: new Date('2026-01-01'),
          endDate: new Date('2026-01-31'),
          goals: [{ metric: 'followers', target: 20 }],
        }),
        getCappedItemsByCampaign: vi
          .fn()
          .mockResolvedValue(taggedChannels.slice(0, 10)),
        findActiveCampaigns: vi.fn().mockResolvedValue([
          {
            id: 'c1',
            name: 'Launch',
            startDate: new Date('2026-01-01'),
            endDate: new Date('2026-01-31'),
            goals: [{ metric: 'followers', target: 20 }],
          },
        ]),
        getSummaryPosts: vi.fn().mockResolvedValue([
          {
            id: 'p1',
            campaignId: 'c1',
            integrationId: 'i1',
            state: 'PUBLISHED',
            lastViews: 0,
            lastLikes: 0,
            lastComments: 0,
          },
        ]),
      },
      campaignItems: {
        listByCampaign: vi.fn().mockResolvedValue(taggedChannels),
      },
      campaignItemResolver: {
        resolveBatch: vi.fn().mockResolvedValue(resolvedChannels),
      },
      postsService: {
        getCampaignPosts: vi.fn().mockResolvedValue([
          { integration: { id: 'i1', name: 'X', providerIdentifier: 'x', picture: null } },
        ]),
      },
      analyticsService: { getFollowerGrowth: vi.fn().mockResolvedValue(12) },
    });

    const expectedIds = ['i1', ...taggedChannels.map((item) => item.entityId)];
    const dash = await service.getDashboard('c1', 'org1');

    expect(analyticsService.getFollowerGrowth).toHaveBeenCalledWith(
      'org1',
      expectedIds,
      new Date('2026-01-01T00:00:00.000Z'),
      new Date('2026-01-31T23:59:59.999Z'),
    );
    expect(dash.goals).toEqual([
      { metric: 'followers', target: 20, current: 12, pct: 60 },
    ]);
    // The full set is returned; the Channels panel caps its own display.
    expect(dash.channels).toHaveLength(12);

    const summaries = await service.getSummaries('org1', 6);
    expect(summaries[0].goals).toEqual(dash.goals);
  });

  it('includes follower growth in active campaign summaries', async () => {
    const { service, analyticsService } = makeService({
      campaignsRepository: {
        findActiveCampaigns: vi.fn().mockResolvedValue([
          {
            id: 'c1',
            name: 'Launch',
            startDate: new Date('2026-01-01'),
            endDate: null,
            goals: [{ metric: 'followers', target: 10 }],
          },
        ]),
        getSummaryPosts: vi.fn().mockResolvedValue([
          {
            id: 'p1',
            campaignId: 'c1',
            integrationId: 'i1',
            state: 'PUBLISHED',
            lastViews: 0,
            lastLikes: 0,
            lastComments: 0,
          },
        ]),
      },
      campaignItems: {
        listByCampaign: vi.fn().mockResolvedValue([
          { entityType: 'INTEGRATION', entityId: 'i2' },
          { entityType: 'INTEGRATION', entityId: 'i3' },
        ]),
      },
      analyticsService: { getFollowerGrowth: vi.fn().mockResolvedValue(5) },
    });

    const result = await service.getSummaries('org1', 6);

    expect(analyticsService.getFollowerGrowth).toHaveBeenCalledWith(
      'org1',
      ['i1', 'i3'],
      expect.any(Date),
      expect.any(Date),
    );
    expect(result[0].goals).toEqual([
      { metric: 'followers', target: 10, current: 5, pct: 50 },
    ]);
  });

  it('excludes posts on disconnected channels from summary follower goals', async () => {
    const { service, analyticsService } = makeService({
      campaignsRepository: {
        findActiveCampaigns: vi.fn().mockResolvedValue([
          {
            id: 'c1',
            name: 'Launch',
            startDate: new Date('2026-01-01'),
            endDate: null,
            goals: [{ metric: 'followers', target: 10 }],
          },
        ]),
        getSummaryPosts: vi.fn().mockResolvedValue([
          {
            id: 'p1',
            campaignId: 'c1',
            integrationId: 'i1',
            integration: { deletedAt: null },
            state: 'PUBLISHED',
            lastViews: 0,
            lastLikes: 0,
            lastComments: 0,
          },
          {
            id: 'p2',
            campaignId: 'c1',
            integrationId: 'disconnected',
            integration: { deletedAt: new Date('2026-01-15') },
            state: 'PUBLISHED',
            lastViews: 0,
            lastLikes: 0,
            lastComments: 0,
          },
          {
            id: 'p3',
            campaignId: 'c1',
            integrationId: null,
            integration: null,
            state: 'DRAFT',
            lastViews: 0,
            lastLikes: 0,
            lastComments: 0,
          },
        ]),
      },
      campaignItems: {
        listByCampaign: vi.fn().mockResolvedValue([
          { entityType: 'INTEGRATION', entityId: 'i2' },
        ]),
      },
      campaignItemResolver: {
        resolveBatch: vi.fn().mockResolvedValue(
          new Map([['i2', { id: 'i2', name: 'LI', icon: 'linkedin', subtitle: 'linkedin' }]])
        ),
      },
      analyticsService: { getFollowerGrowth: vi.fn().mockResolvedValue(5) },
    });

    await service.getSummaries('org1', 6);

    expect(analyticsService.getFollowerGrowth).toHaveBeenCalledWith(
      'org1',
      ['i1', 'i2'],
      expect.any(Date),
      expect.any(Date),
    );
  });

  it('returns zero follower growth for summaries with only channelless posts', async () => {
    const { service, analyticsService } = makeService({
      campaignsRepository: {
        findActiveCampaigns: vi.fn().mockResolvedValue([
          {
            id: 'c1',
            name: 'Launch',
            startDate: new Date('2026-01-01'),
            endDate: null,
            goals: [{ metric: 'followers', target: 10 }],
          },
        ]),
        getSummaryPosts: vi.fn().mockResolvedValue([
          {
            id: 'p1',
            campaignId: 'c1',
            integrationId: null,
            state: 'DRAFT',
            lastViews: 0,
            lastLikes: 0,
            lastComments: 0,
          },
        ]),
      },
    });

    const result = await service.getSummaries('org1', 6);

    expect(analyticsService.getFollowerGrowth).not.toHaveBeenCalled();
    expect(result[0].goals).toEqual([
      { metric: 'followers', target: 10, current: 0, pct: 0 },
    ]);
  });

  it('uses dated clicks, published posts, and post analytics in dashboard goals', async () => {
    const { service, campaignsRepository, analyticsService } = makeService({
      campaignsRepository: {
        findById: vi.fn().mockResolvedValue({
          id: 'c1',
          organizationId: 'org1',
          name: 'Launch',
          startDate: new Date('2026-01-01'),
          endDate: new Date('2026-01-31'),
          goals: [
            { metric: 'reach', target: 10 },
            { metric: 'clicks', target: 50 },
            { metric: 'posts', target: 10 },
          ],
        }),
        getCampaignClickTotal: vi.fn().mockImplementation(
          (...args: any[]) => Promise.resolve(args.length === 4 ? 42 : 0),
        ),
        getPublishedPostCount: vi.fn().mockResolvedValue(7),
      },
      analyticsService: {
        getOverview: vi.fn().mockResolvedValue({
          kpis: [{ metric: 'reach', total: 9 }],
          byChannel: [],
          derived: { engagementRate: null },
        }),
      },
    });

    const dash = await service.getDashboard('c1', 'org1');

    expect(campaignsRepository.getCampaignClickTotal).toHaveBeenCalledWith(
      'c1',
      'org1',
      new Date('2026-01-01T00:00:00.000Z'),
      new Date('2026-01-31T23:59:59.999Z'),
    );
    expect(campaignsRepository.getPublishedPostCount).toHaveBeenCalledWith(
      'c1',
      'org1',
      new Date('2026-01-01T00:00:00.000Z'),
      new Date('2026-01-31T23:59:59.999Z'),
    );
    // Stored campaign dates are UTC midnight; local-time formatting shifts them.
    expect(analyticsService.getOverview).toHaveBeenCalledWith(
      { id: 'org1' },
      '2026-01-01',
      '2026-01-31',
      [],
      false,
      { campaignIds: ['c1'] },
    );
    expect(dash.goals).toEqual([
      { metric: 'reach', target: 10, current: 9, pct: 90 },
      { metric: 'clicks', target: 50, current: 42, pct: 84 },
      { metric: 'posts', target: 10, current: 7, pct: 70 },
    ]);
  });

  it('keeps future dashboard goals at zero without querying dated goal metrics', async () => {
    const { service, campaignsRepository, analyticsService } = makeService({
      campaignsRepository: {
        findById: vi.fn().mockResolvedValue({
          id: 'c1',
          organizationId: 'org1',
          name: 'Future launch',
          startDate: new Date('2099-01-01'),
          endDate: new Date('2099-01-31'),
          goals: [
            { metric: 'impressions', target: 100 },
            { metric: 'clicks', target: 50 },
            { metric: 'followers', target: 20 },
            { metric: 'posts', target: 10 },
          ],
        }),
        getEngagement: vi.fn().mockResolvedValue({
          totalViews: 100,
          totalLikes: 20,
          totalComments: 5,
        }),
        getCampaignClickTotal: vi.fn().mockResolvedValue(42),
        getPublishedPostCount: vi.fn().mockResolvedValue(7),
      },
      analyticsService: {
        getFollowerGrowth: vi.fn().mockResolvedValue(12),
        getOverview: vi.fn().mockResolvedValue({
          kpis: [{ metric: 'impressions', total: 100 }],
          byChannel: [],
          derived: { engagementRate: null },
        }),
      },
    });

    const dash = await service.getDashboard('c1', 'org1');

    expect(dash.goals).toEqual([
      { metric: 'impressions', target: 100, current: 0, pct: 0 },
      { metric: 'clicks', target: 50, current: 0, pct: 0 },
      { metric: 'followers', target: 20, current: 0, pct: 0 },
      { metric: 'posts', target: 10, current: 0, pct: 0 },
    ]);
    expect(analyticsService.getOverview).not.toHaveBeenCalled();
    expect(analyticsService.getFollowerGrowth).not.toHaveBeenCalled();
    expect(campaignsRepository.getCampaignClickTotal).toHaveBeenCalledTimes(1);
    expect(campaignsRepository.getCampaignClickTotal).toHaveBeenCalledWith('c1', 'org1');
    expect(campaignsRepository.getPublishedPostCount).not.toHaveBeenCalled();
  });

  it('keeps future summary goals at zero without querying goal analytics', async () => {
    const { service, analyticsService } = makeService({
      campaignsRepository: {
        findActiveCampaigns: vi.fn().mockResolvedValue([
          {
            id: 'c1',
            name: 'Future launch',
            startDate: new Date('2099-01-01'),
            endDate: null,
            goals: [{ metric: 'likes', target: 100 }],
          },
        ]),
        getSummaryPosts: vi.fn().mockResolvedValue([
          {
            id: 'p1',
            campaignId: 'c1',
            integrationId: 'i1',
            state: 'PUBLISHED',
            lastViews: 100,
            lastLikes: 20,
            lastComments: 5,
          },
        ]),
      },
      analyticsService: {
        getOverview: vi.fn().mockResolvedValue({
          kpis: [{ metric: 'likes', total: 20 }],
          byChannel: [],
          derived: { engagementRate: null },
        }),
      },
    });

    const result = await service.getSummaries('org1', 6);

    expect(result[0].goals).toEqual([
      { metric: 'likes', target: 100, current: 0, pct: 0 },
    ]);
    expect(analyticsService.getOverview).not.toHaveBeenCalled();
  });

  it('copies utmEnabled, client, project and tags', async () => {
    const { service, campaignsRepository } = makeService({
      campaignsRepository: {
        findById: vi.fn().mockResolvedValue({
          id: 'src',
          organizationId: 'org1',
          name: 'Source',
          color: '#fff',
          description: 'desc',
          startDate: new Date('2024-01-01'),
          endDate: new Date('2024-02-01'),
          goals: null,
          createdById: 'u1',
          brandId: 'b1',
          utmEnabled: true,
          client: 'Acme',
          project: 'v4',
          tags: ['paid'],
        }),
      },
    });
    await service.copy('src', 'org1', 'u2', {});
    expect(campaignsRepository.create).toHaveBeenCalledWith(
      expect.objectContaining({
        utmEnabled: true,
        brandId: 'b1',
        client: 'Acme',
        project: 'v4',
        tags: ['paid'],
      })
    );
  });

  it('handles drafts with no publishDate when copying', async () => {
    const postsService = {
      getCampaignDrafts: vi.fn().mockResolvedValue({
        group1: [{ id: 'd1', title: 'Draft without date', publishDate: null }],
      }),
      buildCreateDtoFromPost: vi.fn().mockReturnValue({}),
      createPost: vi.fn().mockResolvedValue([{ postId: 'p1' }]),
      setDraftPending: vi.fn().mockResolvedValue(undefined),
    };
    const { service, postsService: ps } = makeService({ postsService });

    await service.copy('c1', 'org1', 'u2', { shiftDates: true });
    expect(ps.createPost).toHaveBeenCalled();
    const dtoArg = ps.createPost.mock.calls[0][1];
    expect(dtoArg.date).toBeDefined();
    expect(() => new Date(dtoArg.date)).not.toThrow();
  });

  it('reports drafts copied without media without dropping them', async () => {
    const postsService = {
      getCampaignDrafts: vi.fn().mockResolvedValue({
        group1: [
          { id: 'd1', title: 'Missing image', publishDate: new Date('2024-01-01') },
          { id: 'd2', title: 'Good draft', publishDate: new Date('2024-01-02') },
        ],
      }),
      buildCreateDtoFromPost: vi.fn((draft: any) => ({ draftId: draft.id })),
      createPost: vi.fn(
        async (
          _orgId: string,
          dto: any,
          _creationMethod: string,
          _createdById: string | undefined,
          options: { onUnresolvedMedia?: () => void }
        ) => {
          if (dto.draftId === 'd1') {
            options.onUnresolvedMedia?.();
          }
          return [{ postId: `p-${dto.draftId}` }];
        }
      ),
      setDraftPending: vi.fn().mockResolvedValue(undefined),
    };
    const { service, postsService: ps } = makeService({ postsService });

    const result = await service.copy('c1', 'org1', 'u2', {});

    expect(result).toMatchObject({
      draftsCopiedWithoutMedia: 1,
      draftIdsCopiedWithoutMedia: ['d1'],
    });
    expect(ps.createPost).toHaveBeenCalledTimes(2);
    expect(ps.setDraftPending).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['with an idempotency key', 'retry-key'],
    ['without an idempotency key', undefined],
  ])(
    'strips copy idempotency bookkeeping from the initial copy response %s',
    async (_label, idempotencyKey) => {
      const created = {
        id: 'copy-1',
        organizationId: 'org1',
        name: 'Source (Copy)',
        copyIdempotencyKey: idempotencyKey ? 'stored-fingerprint' : null,
        copyCompletedAt: null,
      };
      const { service } = makeService({
        campaignsRepository: {
          create: vi.fn().mockResolvedValue(created),
        },
      });

      const result = await service.copy('src', 'org1', 'u2', {}, idempotencyKey);

      expect(result).toMatchObject({
        id: 'copy-1',
        organizationId: 'org1',
        name: 'Source (Copy)',
        draftsCopiedWithoutMedia: 0,
        draftIdsCopiedWithoutMedia: [],
        draftsFailedToCopy: 0,
        draftIdsFailedToCopy: [],
      });
      expect(result).not.toHaveProperty('copyIdempotencyKey');
      expect(result).not.toHaveProperty('copyCompletedAt');
    }
  );

  it('replays an already-completed copy for the same idempotency key', async () => {
    const existing = {
      id: 'copy-1',
      organizationId: 'org1',
      name: 'Source (Copy)',
      copyIdempotencyKey: 'stored-fingerprint',
      copyCompletedAt: new Date(),
    };
    const auditOverride = {
      findByEntity: vi.fn().mockResolvedValue([
        {
          action: 'campaign.copy',
          details: JSON.stringify({
            sourceId: 'src',
            sourceName: 'Source',
            draftsCopiedWithoutMedia: 2,
            draftsFailedToCopy: 1,
            draftIdsCopiedWithoutMedia: ['d1', 'd2'],
            draftIdsFailedToCopy: ['d3'],
          }),
        },
      ]),
    };
    const { service, campaignsRepository, campaignTagService, postsService, audit } = makeService({
      campaignsRepository: {
        findByCopyIdempotencyKey: vi.fn().mockResolvedValue(existing),
      },
      audit: auditOverride,
    });

    const result = await service.copy('src', 'org1', 'u2', {}, 'retry-key');

    expect(result).toEqual({
      id: 'copy-1',
      organizationId: 'org1',
      name: 'Source (Copy)',
      draftsCopiedWithoutMedia: 2,
      draftIdsCopiedWithoutMedia: ['d1', 'd2'],
      draftsFailedToCopy: 1,
      draftIdsFailedToCopy: ['d3'],
    });
    expect(campaignsRepository.findByCopyIdempotencyKey).toHaveBeenCalledWith(
      'org1',
      expect.stringMatching(/^[a-f0-9]{64}$/)
    );
    expect(audit.findByEntity).toHaveBeenCalledWith('org1', 'campaign', 'copy-1', {
      limit: 20,
    });
    expect(campaignsRepository.create).not.toHaveBeenCalled();
    expect(campaignTagService.copyTags).not.toHaveBeenCalled();
    expect(postsService.createPost).not.toHaveBeenCalled();
    expect(audit.create).not.toHaveBeenCalled();
  });

  it('reconstructs counts only when replaying a copy with pre-outcome audit details', async () => {
    const existing = {
      id: 'copy-1',
      organizationId: 'org1',
      name: 'Source (Copy)',
      copyIdempotencyKey: 'stored-fingerprint',
      copyCompletedAt: new Date(),
    };
    const auditOverride = {
      findByEntity: vi.fn().mockResolvedValue([
        {
          action: 'campaign.copy',
          details: JSON.stringify({
            sourceId: 'src',
            sourceName: 'Source',
            draftsCopiedWithoutMedia: 2,
            draftsFailedToCopy: 1,
          }),
        },
      ]),
    };
    const { service } = makeService({
      campaignsRepository: {
        findByCopyIdempotencyKey: vi.fn().mockResolvedValue(existing),
      },
      audit: auditOverride,
    });

    const result = await service.copy('src', 'org1', 'u2', {}, 'retry-key');

    expect(result).toMatchObject({
      id: 'copy-1',
      draftsCopiedWithoutMedia: 2,
      draftIdsCopiedWithoutMedia: [],
      draftsFailedToCopy: 1,
      draftIdsFailedToCopy: [],
    });
  });

  it('replays zero warnings when the copy audit details are missing or malformed', async () => {
    const existing = {
      id: 'copy-1',
      organizationId: 'org1',
      name: 'Source (Copy)',
      copyIdempotencyKey: 'stored-fingerprint',
      copyCompletedAt: new Date(),
    };
    const auditOverride = {
      findByEntity: vi.fn().mockResolvedValue([
        { action: 'campaign.copy', details: 'not-json' },
        { action: 'campaign.item.add', details: '{}' },
      ]),
    };
    const { service } = makeService({
      campaignsRepository: {
        findByCopyIdempotencyKey: vi.fn().mockResolvedValue(existing),
      },
      audit: auditOverride,
    });

    const result = await service.copy('src', 'org1', 'u2', {}, 'retry-key');

    expect(result).toEqual({
      id: 'copy-1',
      organizationId: 'org1',
      name: 'Source (Copy)',
      draftsCopiedWithoutMedia: 0,
      draftIdsCopiedWithoutMedia: [],
      draftsFailedToCopy: 0,
      draftIdsFailedToCopy: [],
    });
  });

  it('refuses to replay an interrupted copy as success while its claim is live', async () => {
    const existing = {
      id: 'copy-partial',
      organizationId: 'org1',
      name: 'Source (Copy)',
      copyIdempotencyKey: 'stored-fingerprint',
      copyCompletedAt: null,
      createdAt: new Date(),
    };
    const { service, campaignsRepository, campaignTagService } = makeService({
      campaignsRepository: {
        findByCopyIdempotencyKey: vi.fn().mockResolvedValue(existing),
      },
    });

    await expect(service.copy('src', 'org1', 'u2', {}, 'retry-key')).rejects.toMatchObject({
      status: 409,
    });

    expect(campaignsRepository.create).not.toHaveBeenCalled();
    expect(campaignsRepository.releaseIncompleteCopy).not.toHaveBeenCalled();
    expect(campaignTagService.copyTags).not.toHaveBeenCalled();
  });

  it('reclaims a stale interrupted copy claim and creates a fresh copy', async () => {
    const existing = {
      id: 'copy-stale',
      organizationId: 'org1',
      name: 'Source (Copy)',
      copyIdempotencyKey: 'stored-fingerprint',
      copyCompletedAt: null,
      createdAt: new Date(Date.now() - COPY_CLAIM_STALE_MS - 1000),
    };
    const releaseIncompleteCopy = vi.fn().mockResolvedValue(true);
    const { service, campaignsRepository } = makeService({
      campaignsRepository: {
        findByCopyIdempotencyKey: vi.fn().mockResolvedValueOnce(existing),
        releaseIncompleteCopy,
      },
    });

    const result = await service.copy('src', 'org1', 'u2', {}, 'retry-key');

    expect(result.id).toBe('c1');
    expect(releaseIncompleteCopy).toHaveBeenCalledWith(
      'copy-stale',
      'org1',
      expect.any(Date)
    );
    const staleBefore = releaseIncompleteCopy.mock.calls[0][2] as Date;
    expect(Date.now() - staleBefore.getTime()).toBeGreaterThanOrEqual(
      COPY_CLAIM_STALE_MS - 100
    );
    expect(campaignsRepository.create).toHaveBeenCalledTimes(1);
    expect(campaignsRepository.markCopyCompleted).toHaveBeenCalledWith(
      'c1',
      'org1',
      expect.stringMatching(/^[a-f0-9]{64}$/)
    );
  });

  it('fences an in-flight copy after a same-key retry reclaims its stale claim', async () => {
    let releaseOriginalTagCopy!: () => void;
    let originalTagCopyStarted!: () => void;
    const originalPaused = new Promise<void>((resolve) => {
      releaseOriginalTagCopy = resolve;
    });
    const tagCopyStarted = new Promise<void>((resolve) => {
      originalTagCopyStarted = resolve;
    });

    const create = vi
      .fn()
      .mockResolvedValueOnce({
        id: 'copy-original',
        organizationId: 'org1',
        name: 'Source (Copy)',
      })
      .mockResolvedValueOnce({
        id: 'copy-retry',
        organizationId: 'org1',
        name: 'Source (Copy)',
      });
    const copyTags = vi.fn(async () => {
      if (copyTags.mock.calls.length === 1) {
        originalTagCopyStarted();
        await originalPaused;
      }
    });
    const staleClaim = {
      id: 'copy-original',
      organizationId: 'org1',
      name: 'Source (Copy)',
      copyIdempotencyKey: 'stored-fingerprint',
      copyCompletedAt: null,
      createdAt: new Date(Date.now() - COPY_CLAIM_STALE_MS - 1000),
    };
    let released = false;
    const releaseIncompleteCopy = vi.fn(
      async (campaignId: string, _orgId: string, staleBefore?: Date) => {
        if (campaignId !== 'copy-original') return true;
        if (staleBefore && !released) {
          released = true;
          return true;
        }
        return false;
      }
    );
    const findActiveCopyClaim = vi.fn(async (campaignId: string) => {
      if (campaignId === 'copy-original') {
        return released ? null : { id: campaignId };
      }
      return { id: campaignId };
    });
    const markCopyCompleted = vi.fn(
      async (campaignId: string) => campaignId === 'copy-retry'
    );
    const createdCampaignIds: string[] = [];
    const createPost = vi.fn(async (_orgId: string, dto: any) => {
      createdCampaignIds.push(dto.campaignId);
      return [{ postId: 'p-retry' }];
    });
    const { service, campaignsRepository, audit } = makeService({
      campaignsRepository: {
        create,
        findByCopyIdempotencyKey: vi
          .fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(staleClaim),
        releaseIncompleteCopy,
        findActiveCopyClaim,
        markCopyCompleted,
      },
      campaignTagService: { copyTags },
      postsService: {
        getCampaignDrafts: vi.fn().mockResolvedValue({
          group1: [
            { id: 'd1', title: 'Draft', publishDate: new Date('2024-01-01') },
          ],
        }),
        buildCreateDtoFromPost: vi.fn().mockReturnValue({}),
        createPost,
        setDraftPending: vi.fn().mockResolvedValue(undefined),
      },
    });

    const originalSettled = service
      .copy('src', 'org1', 'u2', {}, 'same-key')
      .then(
        (value) => ({ ok: true as const, value }),
        (error) => ({ ok: false as const, error })
      );
    await tagCopyStarted;

    // The retry sees the stale claim, reclaims it, and completes a fresh copy
    // while the original request is still paused after its tag copy.
    await expect(
      service.copy('src', 'org1', 'u2', {}, 'same-key')
    ).resolves.toMatchObject({ id: 'copy-retry' });

    releaseOriginalTagCopy();
    const original = await originalSettled;

    expect(original.ok).toBe(false);
    if (!original.ok) {
      expect(original.error).toMatchObject({ status: 409 });
    }
    // The original never creates a draft under the released campaign.
    expect(createdCampaignIds).toEqual(['copy-retry']);
    // Only the reclaiming copy marks its own campaign complete.
    expect(markCopyCompleted).toHaveBeenCalledTimes(1);
    expect(markCopyCompleted).toHaveBeenCalledWith(
      'copy-retry',
      'org1',
      expect.stringMatching(/^[a-f0-9]{64}$/)
    );
    expect(audit.create).toHaveBeenCalledTimes(1);
    expect(audit.create.mock.calls[0][0].entityId).toBe('copy-retry');
    expect(campaignsRepository.discardAbandonedCopyArtifacts).toHaveBeenCalledWith(
      'copy-original',
      'org1'
    );
  });

  it('aborts when the conditional completion write loses claim ownership', async () => {
    const markCopyCompleted = vi.fn().mockResolvedValue(false);
    const releaseIncompleteCopy = vi.fn().mockResolvedValue(false);
    const { service, campaignsRepository, audit } = makeService({
      campaignsRepository: { markCopyCompleted, releaseIncompleteCopy },
    });

    await expect(
      service.copy('src', 'org1', 'u2', {}, 'client-key')
    ).rejects.toMatchObject({ status: 409 });

    expect(markCopyCompleted).toHaveBeenCalledTimes(1);
    expect(campaignsRepository.discardAbandonedCopyArtifacts).toHaveBeenCalledWith(
      'c1',
      'org1'
    );
    expect(audit.create).toHaveBeenCalledTimes(1);
  });

  it('treats a live incomplete winner of the unique-key race as in progress', async () => {
    const create = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }));
    const { service } = makeService({
      campaignsRepository: {
        create,
        findByCopyIdempotencyKey: vi.fn().mockResolvedValue({
          id: 'copy-partial',
          organizationId: 'org1',
          copyCompletedAt: null,
          createdAt: new Date(),
        }),
      },
    });

    await expect(service.copy('src', 'org1', 'u2', {}, 'same-key')).rejects.toMatchObject({
      status: 409,
    });
  });

  it('marks the copy complete only after tags, drafts and audit have committed', async () => {
    const { service, campaignsRepository, campaignTagService, postsService, audit } =
      makeService();

    await service.copy('src', 'org1', 'u2', {}, 'client-key');

    expect(campaignTagService.copyTags).toHaveBeenCalledTimes(1);
    expect(postsService.getCampaignDrafts).toHaveBeenCalledTimes(1);
    expect(audit.create).toHaveBeenCalledTimes(1);
    expect(campaignsRepository.markCopyCompleted).toHaveBeenCalledWith(
      'c1',
      'org1',
      expect.stringMatching(/^[a-f0-9]{64}$/)
    );
    const order = (fn: any) => fn.mock.invocationCallOrder[0];
    expect(order(campaignsRepository.markCopyCompleted)).toBeGreaterThan(
      order(campaignTagService.copyTags)
    );
    expect(order(campaignsRepository.markCopyCompleted)).toBeGreaterThan(
      order(postsService.getCampaignDrafts)
    );
    expect(order(campaignsRepository.markCopyCompleted)).toBeGreaterThan(
      order(audit.create)
    );
  });

  it('does not mark a copy complete when a copy step fails', async () => {
    const { service, campaignsRepository, campaignTagService } = makeService({
      campaignTagService: {
        copyTags: vi.fn().mockRejectedValue(new Error('transient tag failure')),
      },
    });

    await expect(service.copy('src', 'org1', 'u2', {}, 'client-key')).rejects.toThrow(
      'transient tag failure'
    );
    expect(campaignsRepository.markCopyCompleted).not.toHaveBeenCalled();
    expect(campaignsRepository.releaseIncompleteCopy).toHaveBeenCalledWith('c1', 'org1');
    expect(campaignTagService.copyTags).toHaveBeenCalledTimes(1);
  });

  it('releases a failed copy claim so the same key retries cleanly', async () => {
    const create = vi
      .fn()
      .mockResolvedValueOnce({ id: 'copy-partial', name: 'Source (Copy)' })
      .mockResolvedValueOnce({ id: 'copy-retry', name: 'Source (Copy)' });
    const copyTags = vi
      .fn()
      .mockRejectedValueOnce(new Error('transient tag failure'))
      .mockResolvedValueOnce(undefined);
    const releaseIncompleteCopy = vi.fn().mockResolvedValue(true);
    const { service, campaignsRepository, audit } = makeService({
      campaignsRepository: { create, releaseIncompleteCopy },
      campaignTagService: { copyTags },
    });

    await expect(
      service.copy('src', 'org1', 'u2', {}, 'client-key')
    ).rejects.toThrow('transient tag failure');

    expect(releaseIncompleteCopy).toHaveBeenCalledWith('copy-partial', 'org1');
    expect(campaignsRepository.markCopyCompleted).not.toHaveBeenCalled();
    expect(audit.create).not.toHaveBeenCalled();

    const result = await service.copy('src', 'org1', 'u2', {}, 'client-key');

    expect(result.id).toBe('copy-retry');
    expect(campaignsRepository.findByCopyIdempotencyKey).toHaveBeenCalledTimes(2);
    expect(copyTags).toHaveBeenCalledTimes(2);
    expect(campaignsRepository.markCopyCompleted).toHaveBeenCalledWith(
      'copy-retry',
      'org1',
      expect.stringMatching(/^[a-f0-9]{64}$/)
    );
    expect(audit.create).toHaveBeenCalledTimes(1);
  });

  it('stores a source-scoped fingerprint, never the raw key, when copying', async () => {
    const { service, campaignsRepository } = makeService();

    await service.copy('src', 'org1', 'u2', {}, 'client-key');
    const stored = campaignsRepository.create.mock.calls[0][0].copyIdempotencyKey;
    expect(stored).toMatch(/^[a-f0-9]{64}$/);
    expect(stored).not.toContain('client-key');

    campaignsRepository.create.mockClear();
    await service.copy('other-src', 'org1', 'u2', {}, 'client-key');
    // The same client key against a different source must not collide.
    expect(campaignsRepository.create.mock.calls[0][0].copyIdempotencyKey).not.toEqual(stored);
  });

  it('replays the winner when a concurrent copy loses the unique-key race', async () => {
    const existing = {
      id: 'copy-winner',
      organizationId: 'org1',
      name: 'Source (Copy)',
      copyIdempotencyKey: 'stored-fingerprint',
      copyCompletedAt: new Date(),
    };
    const create = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }));
    const { service, campaignsRepository } = makeService({
      campaignsRepository: {
        create,
        // Miss before the insert (so it runs), then find the winner that won
        // the unique-index race.
        findByCopyIdempotencyKey: vi
          .fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValue(existing),
      },
    });

    await expect(service.copy('src', 'org1', 'u2', {}, 'same-key')).resolves.toEqual({
      id: 'copy-winner',
      organizationId: 'org1',
      name: 'Source (Copy)',
      draftsCopiedWithoutMedia: 0,
      draftIdsCopiedWithoutMedia: [],
      draftsFailedToCopy: 0,
      draftIdsFailedToCopy: [],
    });
    // The lookup runs before the create and again after the P2002.
    expect(campaignsRepository.findByCopyIdempotencyKey).toHaveBeenCalledTimes(2);
  });

  it('rejects an over-long idempotency key', async () => {
    const { service, campaignsRepository } = makeService();

    await expect(service.copy('src', 'org1', 'u2', {}, 'k'.repeat(201))).rejects.toBeInstanceOf(
      Error
    );
    expect(campaignsRepository.create).not.toHaveBeenCalled();
  });

  it('keeps copy behaviour unchanged when no idempotency key is sent', async () => {
    const { service, campaignsRepository } = makeService();

    await service.copy('src', 'org1', 'u2', {});

    expect(campaignsRepository.findByCopyIdempotencyKey).not.toHaveBeenCalled();
    expect(campaignsRepository.create).toHaveBeenCalledWith(
      expect.objectContaining({ copyIdempotencyKey: undefined })
    );
    // Nothing can ever replay this copy, so it needs no completion marker write.
    expect(campaignsRepository.markCopyCompleted).not.toHaveBeenCalled();
  });

  it('continues copying when a single draft fails and logs the error', async () => {
    const postsService = {
      getCampaignDrafts: vi.fn().mockResolvedValue({
        group1: [
          { id: 'd1', title: 'Bad draft', publishDate: new Date('2024-01-01') },
          { id: 'd2', title: 'Good draft', publishDate: new Date('2024-01-02') },
        ],
      }),
      buildCreateDtoFromPost: vi.fn().mockReturnValue({}),
      createPost: vi
        .fn()
        .mockRejectedValueOnce(new Error('validation failed'))
        .mockResolvedValueOnce([{ postId: 'p2' }]),
      setDraftPending: vi.fn().mockResolvedValue(undefined),
    };
    const { service, postsService: ps, audit } = makeService({ postsService });
    const warnSpy = vi.spyOn((service as any).logger, 'warn').mockImplementation(() => {});

    const result = await service.copy('c1', 'org1', 'u2', {});

    expect(result).toMatchObject({
      draftsFailedToCopy: 1,
      draftIdsFailedToCopy: ['d1'],
      draftsCopiedWithoutMedia: 0,
    });
    expect(JSON.parse(audit.create.mock.calls[0][0].details)).toMatchObject({
      draftsFailedToCopy: 1,
      draftsCopiedWithoutMedia: 0,
      draftIdsFailedToCopy: ['d1'],
      draftIdsCopiedWithoutMedia: [],
    });
    expect(ps.createPost).toHaveBeenCalledTimes(2);
    expect(ps.setDraftPending).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalled();
    expect(audit.create).toHaveBeenCalled();
    warnSpy.mockRestore();
  });
});
