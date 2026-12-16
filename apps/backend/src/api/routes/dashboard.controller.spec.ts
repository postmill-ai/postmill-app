import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { UnauthorizedException } from '@nestjs/common';

vi.mock('@postmill-ai/nestjs-libraries/dashboard/dashboard.service', () => ({
  DashboardService: class {},
}));
vi.mock('@postmill-ai/nestjs-libraries/dashboard/dashboard-brief.service', () => ({
  DashboardBriefService: class {},
}));
vi.mock('@postmill-ai/backend/services/auth/permissions/permissions.service', () => ({
  PermissionsService: class {},
}));

import { DashboardController } from './dashboard.controller';
import type { DashboardService } from '@postmill-ai/nestjs-libraries/dashboard/dashboard.service';
import type { DashboardBriefService } from '@postmill-ai/nestjs-libraries/dashboard/dashboard-brief.service';

const org = { id: 'org-1', timezone: 'UTC', createdAt: new Date('2024-01-01') } as any;
const user = { id: 'user-1' } as any;

const summaryFixture = {
  totalPosts: 12,
  scheduledPosts: 3,
  publishedNext7: 5,
  channelsConnected: 2,
  drafts: 2,
  upcomingPosts: [
    {
      id: 'post-1',
      content: 'Hello world',
      publishDate: new Date('2026-06-11T10:00:00.000Z'),
      channelName: 'My X',
      providerIdentifier: 'x',
    },
  ],
  commentUnreadCount: 4,
  aiProviderActive: true,
  mediaProviderActive: true,
  storageProviderActive: false,
  teamMembers: 3,
};

const allAttentionKinds = [
  'failed-posts',
  'channel-health',
  'pending-approvals',
  'unread-comments',
  'schedule-gaps',
  'budget',
  'failed-media-jobs',
  'anomalies',
];

const manageOnlyPermissions = [
  'posts:manage',
  'comments:manage',
  'billing:manage',
  'media:manage',
  'analytics:manage',
];

describe('DashboardController', () => {
  let dashboardService: {
    getSummary: ReturnType<typeof vi.fn>;
    getSchedule: ReturnType<typeof vi.fn>;
    getCampaignSummaries: ReturnType<typeof vi.fn>;
    getMediaJobs: ReturnType<typeof vi.fn>;
    getAttention: ReturnType<typeof vi.fn>;
    buildUsage: ReturnType<typeof vi.fn>;
    buildPlanUsage: ReturnType<typeof vi.fn>;
  };
  let briefService: {
    getCachedBrief: ReturnType<typeof vi.fn>;
    generateBrief: ReturnType<typeof vi.fn>;
  };
  let permissionsService: {
    getPackageOptions: ReturnType<typeof vi.fn>;
    getEffectiveLimits: ReturnType<typeof vi.fn>;
  };
  let rolesService: {
    getEffectivePermissions: ReturnType<typeof vi.fn>;
  };
  let controller: DashboardController;

  beforeEach(() => {
    dashboardService = {
      getSummary: vi.fn().mockResolvedValue(summaryFixture),
      getSchedule: vi.fn().mockResolvedValue({ days: [], gaps: [] }),
      getCampaignSummaries: vi.fn().mockResolvedValue([]),
      getMediaJobs: vi.fn().mockResolvedValue({ jobs: [], counts: {} }),
      getAttention: vi.fn().mockResolvedValue({ items: [] }),
      buildUsage: vi.fn().mockResolvedValue({
        billingEnabled: true,
        tier: 'PRO',
        limits: {
          postsPerMonth: 1000,
          channels: -10,
          teamMembers: 5,
        },
        usage: {
          postsThisCycle: 12,
          channels: 1,
          teamMembers: 2,
        },
      }),
      buildPlanUsage: vi.fn().mockResolvedValue({
        postsThisCycle: 12,
        postsLimit: 1000,
        channels: 1,
        channelsLimit: -10,
        teamMembers: 2,
        teamLimit: 5,
      }),
    };
    briefService = {
      getCachedBrief: vi.fn().mockResolvedValue({ cached: false }),
      generateBrief: vi.fn().mockResolvedValue({ brief: 'Brief text', generatedAt: '2026-01-01T00:00:00Z' }),
    };
    permissionsService = {
      getPackageOptions: vi.fn().mockResolvedValue({
        subscription: { subscriptionTier: 'PRO', createdAt: new Date('2024-01-01') },
        options: { posts_per_month: 1000, channel: -10, team_members: 5 },
      }),
      getEffectiveLimits: vi.fn().mockResolvedValue({
        subscription: { subscriptionTier: 'PRO', createdAt: new Date('2024-01-01') },
        options: { posts_per_month: 1000, channel: -10, team_members: 5, storage_gb: 5, video_exports: 60 },
        byoStorageActive: false,
      }),
    };
    rolesService = {
      getEffectivePermissions: vi.fn().mockResolvedValue({
        role: 'owner',
        permissions: ['posts:read', 'billing:read', 'comments:read', 'media:read', 'analytics:read', 'posts:update'],
      }),
    };

    controller = new DashboardController(
      dashboardService as unknown as DashboardService,
      permissionsService as any,
      rolesService as any,
      briefService as unknown as DashboardBriefService,
    );
  });

  it('throws UnauthorizedException when there is no org', async () => {
    await expect(controller.getSummary(undefined as any, user)).rejects.toThrow(
      UnauthorizedException,
    );
    await expect(controller.getSummary({} as any, user)).rejects.toThrow(
      UnauthorizedException,
    );
    expect(dashboardService.getSummary).not.toHaveBeenCalled();
  });

  it('returns the summary shape the dashboard frontend relies on', async () => {
    const result = await controller.getSummary(org, user);
    expect(result).toEqual(summaryFixture);
  });

  it('scopes the summary lookup to the requesting org and user', async () => {
    await controller.getSummary(org, user);
    expect(dashboardService.getSummary).toHaveBeenCalledWith(org, user);
  });

  it('returns the complete summary for manage permissions', async () => {
    rolesService.getEffectivePermissions.mockResolvedValue({
      role: 'owner',
      permissions: ['posts:manage', 'comments:manage'],
    });

    const result = await controller.getSummary(org, user);

    expect(result).toEqual(summaryFixture);
  });

  it('returns the complete summary for a super-admin without an org role', async () => {
    rolesService.getEffectivePermissions.mockResolvedValue(null);

    const result = await controller.getSummary(org, {
      ...user,
      isSuperAdmin: true,
    });

    expect(result).toEqual(summaryFixture);
  });

  it('removes post data from the summary without posts:read', async () => {
    rolesService.getEffectivePermissions.mockResolvedValue({
      role: 'custom',
      permissions: ['comments:read'],
    });

    const result = await controller.getSummary(org, user);

    expect(result).toEqual({
      ...summaryFixture,
      totalPosts: 0,
      scheduledPosts: 0,
      publishedNext7: 0,
      drafts: 0,
      upcomingPosts: [],
      commentUnreadCount: 4,
    });
  });

  it('removes the unread comment count without comments:read', async () => {
    rolesService.getEffectivePermissions.mockResolvedValue({
      role: 'custom',
      permissions: ['posts:read'],
    });

    const result = await controller.getSummary(org, user);

    expect(result).toEqual({ ...summaryFixture, commentUnreadCount: 0 });
  });

  it('removes all governed data without posts:read or comments:read', async () => {
    rolesService.getEffectivePermissions.mockResolvedValue({
      role: 'custom',
      permissions: ['analytics:read'],
    });

    const result = await controller.getSummary(org, user);

    expect(result).toEqual({
      ...summaryFixture,
      totalPosts: 0,
      scheduledPosts: 0,
      publishedNext7: 0,
      drafts: 0,
      upcomingPosts: [],
      commentUnreadCount: 0,
    });
  });

  it('returns usage numbers when billing is enabled', async () => {
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
    const result = await controller.getUsage(org);

    expect(result.billingEnabled).toBe(true);
    if (!('usage' in result)) {
      throw new Error('expected usage to be present');
    }
    expect(result.usage.postsThisCycle).toBe(12);
    expect(result.usage.channels).toBe(1);
    expect(result.usage.teamMembers).toBe(2);
    expect(dashboardService.buildUsage).toHaveBeenCalledWith(
      org,
      expect.objectContaining({ subscriptionTier: 'PRO' }),
      expect.objectContaining({ posts_per_month: 1000 }),
      false,
    );
    delete process.env.STRIPE_PUBLISHABLE_KEY;
  });

  it('returns minimal usage payload when billing is disabled', async () => {
    delete process.env.STRIPE_PUBLISHABLE_KEY;
    const result = await controller.getUsage(org);
    expect(result).toEqual({ billingEnabled: false });
    expect(dashboardService.buildUsage).not.toHaveBeenCalled();
  });

  it('filters attention kinds by effective permissions', async () => {
    await controller.getAttention(org, user);
    expect(dashboardService.getAttention).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      expect.arrayContaining(['failed-posts', 'channel-health', 'pending-approvals', 'unread-comments', 'schedule-gaps', 'budget', 'failed-media-jobs', 'anomalies']),
      expect.any(Object),
      undefined,
    );
  });

  it('returns manage-only attention kinds and plan usage for an owner', async () => {
    rolesService.getEffectivePermissions.mockResolvedValue({
      role: 'owner',
      permissions: manageOnlyPermissions,
    });

    await controller.getAttention(org, user);

    expect(dashboardService.getAttention).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      expect.arrayContaining(allAttentionKinds),
      expect.any(Object),
      undefined,
    );
  });

  it('returns all attention kinds and plan usage for a super-admin without an org role', async () => {
    rolesService.getEffectivePermissions.mockResolvedValue(null);

    await controller.getAttention(org, { ...user, isSuperAdmin: true });

    expect(dashboardService.getAttention).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      expect.arrayContaining(allAttentionKinds),
      expect.any(Object),
      undefined,
    );
  });

  it('GET /attention forwards the configured timezone from the client', async () => {
    await controller.getAttention(org, user, 'Pacific/Auckland');

    expect(dashboardService.getAttention).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      expect.any(Array),
      expect.any(Object),
      'Pacific/Auckland',
    );
  });

  it('prefers a valid query zone over the profile zone', async () => {
    const profiledUser = {
      ...user,
      profile: { timezone: 'America/Los_Angeles' },
    } as any;

    await controller.getAttention(org, profiledUser, 'Pacific/Auckland');

    expect(dashboardService.getAttention).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      expect.any(Array),
      expect.any(Object),
      'Pacific/Auckland',
    );
  });

  it('falls back to the profile zone when the query zone is invalid', async () => {
    const profiledUser = {
      ...user,
      profile: { timezone: 'America/Los_Angeles' },
    } as any;

    await controller.getAttention(org, profiledUser, 'Not/AZone');

    expect(dashboardService.getAttention).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      expect.any(Array),
      expect.any(Object),
      'America/Los_Angeles',
    );
  });

  it('GET /brief returns the cached brief response', async () => {
    briefService.getCachedBrief.mockResolvedValue({
      brief: 'Already cached',
      generatedAt: '2026-01-01T00:00:00Z',
    });

    const result = await controller.getBrief(org, user);

    expect(briefService.getCachedBrief).toHaveBeenCalledWith(
      org,
      user,
      {
        permittedKinds: expect.arrayContaining(allAttentionKinds),
        canReadPosts: true,
      },
      undefined,
    );
    expect(result).toEqual({ brief: 'Already cached', generatedAt: '2026-01-01T00:00:00Z' });
  });

  it('GET /brief forwards the configured timezone from the client', async () => {
    await controller.getBrief(org, user, 'Pacific/Auckland');

    expect(briefService.getCachedBrief).toHaveBeenCalledWith(
      org,
      user,
      {
        permittedKinds: expect.arrayContaining(allAttentionKinds),
        canReadPosts: true,
      },
      'Pacific/Auckland',
    );
  });

  it('POST /brief delegates to brief service with permitted kinds and plan usage', async () => {
    const result = await controller.generateBrief(org, user);

    expect(briefService.generateBrief).toHaveBeenCalledWith(
      org,
      user,
      {
        permittedKinds: expect.arrayContaining(allAttentionKinds),
        canReadPosts: true,
      },
      expect.any(Object),
      undefined,
    );
    expect(result).toEqual({ brief: 'Brief text', generatedAt: '2026-01-01T00:00:00Z' });
  });

  it('POST /brief forwards the configured timezone from the client', async () => {
    await controller.generateBrief(org, user, 'Pacific/Auckland');

    expect(briefService.generateBrief).toHaveBeenCalledWith(
      org,
      user,
      {
        permittedKinds: expect.arrayContaining(allAttentionKinds),
        canReadPosts: true,
      },
      expect.any(Object),
      'Pacific/Auckland',
    );
  });

  it('uses restricted access for cached and generated briefs without post or billing permissions', async () => {
    rolesService.getEffectivePermissions.mockResolvedValue({
      role: 'member',
      permissions: ['analytics:read'],
    });
    const access = { permittedKinds: ['anomalies'], canReadPosts: false };

    await controller.getBrief(org, user);
    await controller.generateBrief(org, user);

    expect(briefService.getCachedBrief).toHaveBeenCalledWith(org, user, access, undefined);
    expect(briefService.generateBrief).toHaveBeenCalledWith(
      org,
      user,
      access,
      undefined,
      undefined,
    );
    expect(permissionsService.getPackageOptions).not.toHaveBeenCalled();
  });

  it('includes manage-only attention kinds and plan usage in an owner brief', async () => {
    rolesService.getEffectivePermissions.mockResolvedValue({
      role: 'owner',
      permissions: manageOnlyPermissions,
    });

    await controller.generateBrief(org, user);

    expect(briefService.generateBrief).toHaveBeenCalledWith(
      org,
      user,
      {
        permittedKinds: expect.arrayContaining(allAttentionKinds),
        canReadPosts: true,
      },
      expect.any(Object),
      undefined,
    );
  });

  it('includes all attention kinds and plan usage in a super-admin brief without an org role', async () => {
    rolesService.getEffectivePermissions.mockResolvedValue(null);
    const superAdmin = { ...user, isSuperAdmin: true };

    await controller.generateBrief(org, superAdmin);

    expect(briefService.generateBrief).toHaveBeenCalledWith(
      org,
      superAdmin,
      {
        permittedKinds: expect.arrayContaining(allAttentionKinds),
        canReadPosts: true,
      },
      expect.any(Object),
      undefined,
    );
  });

  describe('GET /schedule', () => {
    it('returns the schedule from the dashboard service', async () => {
      const schedule = { days: [{ date: '2026-06-11' }], gaps: [] as any[] };
      dashboardService.getSchedule.mockResolvedValue(schedule);

      const result = await controller.getSchedule(org, 14, 'America/New_York');

      expect(dashboardService.getSchedule).toHaveBeenCalledWith(
        'org-1',
        14,
        'America/New_York',
      );
      expect(result).toEqual(schedule);
    });

    it('clamps days to [1, 30] and falls back to UTC when timezone is omitted', async () => {
      await controller.getSchedule(org, 0);
      expect(dashboardService.getSchedule).toHaveBeenCalledWith('org-1', 1, 'UTC');

      await controller.getSchedule(org, 365);
      expect(dashboardService.getSchedule).toHaveBeenCalledWith('org-1', 30, 'UTC');
    });

    it('throws UnauthorizedException when org is missing', async () => {
      await expect(controller.getSchedule(undefined as any, 7)).rejects.toThrow(
        UnauthorizedException,
      );
      expect(dashboardService.getSchedule).not.toHaveBeenCalled();
    });
  });

  describe('GET /campaigns', () => {
    it('returns campaign summaries from the dashboard service', async () => {
      const campaigns = [{ id: 'c1', name: 'Launch' }];
      dashboardService.getCampaignSummaries.mockResolvedValue(campaigns);

      const result = await controller.getCampaigns(org, 10);

      expect(dashboardService.getCampaignSummaries).toHaveBeenCalledWith(
        'org-1',
        10,
      );
      expect(result).toEqual(campaigns);
    });

    it('clamps limit to [1, 50]', async () => {
      await controller.getCampaigns(org, 0);
      expect(dashboardService.getCampaignSummaries).toHaveBeenCalledWith(
        'org-1',
        1,
      );

      await controller.getCampaigns(org, 100);
      expect(dashboardService.getCampaignSummaries).toHaveBeenCalledWith(
        'org-1',
        50,
      );
    });

    it('throws UnauthorizedException when org is missing', async () => {
      await expect(controller.getCampaigns(undefined as any, 6)).rejects.toThrow(
        UnauthorizedException,
      );
      expect(dashboardService.getCampaignSummaries).not.toHaveBeenCalled();
    });
  });

  describe('GET /media-jobs', () => {
    it('returns media jobs from the dashboard service', async () => {
      const jobs = {
        jobs: [{ id: 'j1' }],
        counts: {},
        nextCursor: null as string | null,
      };
      dashboardService.getMediaJobs.mockResolvedValue(jobs);

      const result = await controller.getMediaJobs(org, {});

      // The dashboard widget calls this bare; every option must be undefined so
      // the service falls back to its original 20-job payload.
      expect(dashboardService.getMediaJobs).toHaveBeenCalledWith('org-1', {
        limit: undefined,
        status: undefined,
        provider: undefined,
        cursor: undefined,
      });
      expect(result).toEqual(jobs);
    });

    it('passes the queue page filters and cursor through', async () => {
      dashboardService.getMediaJobs.mockResolvedValue({
        jobs: [],
        counts: {},
        nextCursor: null as string | null,
      });

      await controller.getMediaJobs(org, {
        limit: 50,
        status: 'failed',
        provider: 'openai',
        cursor: 'job-20',
      });

      expect(dashboardService.getMediaJobs).toHaveBeenCalledWith('org-1', {
        limit: 50,
        status: 'failed',
        provider: 'openai',
        cursor: 'job-20',
      });
    });

    it('throws UnauthorizedException when org is missing', async () => {
      await expect(controller.getMediaJobs(undefined as any, {})).rejects.toThrow(
        UnauthorizedException,
      );
      expect(dashboardService.getMediaJobs).not.toHaveBeenCalled();
    });
  });
});
