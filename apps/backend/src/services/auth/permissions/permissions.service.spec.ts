import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PermissionsService } from './permissions.service';
import { pricing } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/pricing';
import {
  AuthorizationActions,
  Sections,
} from './permission.exception.class';
import { StorageProviderType } from '@prisma/client';

const orgId = 'org-1';

function subscriptionFixture(
  tier: 'STARTER' | 'PRO' | 'TEAM' | 'AGENCY',
  extra: Record<string, unknown> = {}
) {
  return {
    subscriptionTier: tier,
    totalChannels: pricing[tier].channel,
    createdAt: new Date(),
    extraStorageGb: 0,
    extraVideoExports: 0,
    extraChannels: 0,
    extraTeamMembers: 0,
    extraPosts: 0,
    extraBrandKits: 0,
    extraWebhooks: 0,
    extraCompetitors: 0,
    limitOverrides: null,
    ...extra,
  };
}

function buildService(overrides: Record<string, unknown> = {}) {
  const subscriptionService = {
    getSubscriptionByOrganizationId: vi.fn().mockResolvedValue(null),
    getCreditsFrom: vi.fn().mockResolvedValue(0),
    ...((overrides.subscriptionService as any) || {}),
  };
  const postsService = {
    countPostsFromDay: vi.fn().mockResolvedValue(0),
    ...((overrides.postsService as any) || {}),
  };
  const integrationService = {
    getIntegrationsList: vi.fn().mockResolvedValue([]),
    getIntegrationById: vi.fn().mockResolvedValue(null),
    disableIntegrations: vi.fn().mockResolvedValue(undefined),
    ...((overrides.integrationService as any) || {}),
  };
  const webhooksService = {
    getTotal: vi.fn().mockResolvedValue(0),
    ...((overrides.webhooksService as any) || {}),
  };
  const organizationService = {
    getTeam: vi.fn().mockResolvedValue({ users: [] }),
    getOrgById: vi.fn().mockResolvedValue({ id: orgId }),
    disableExcessNonOwnerUsers: vi.fn().mockResolvedValue(undefined),
    ...((overrides.organizationService as any) || {}),
  };
  const brandsRepository = {
    countBrands: vi.fn().mockResolvedValue(0),
    ...((overrides.brandsRepository as any) || {}),
  };
  const watchlistRepository = {
    countByOrg: vi.fn().mockResolvedValue(0),
    ...((overrides.watchlistRepository as any) || {}),
  };
  const fileRepository = {
    getStorageBytes: vi.fn().mockResolvedValue(0),
    ...((overrides.fileRepository as any) || {}),
  };
  const storageService = {
    getMountedConfigs: vi.fn().mockResolvedValue([]),
    ...((overrides.storageService as any) || {}),
  };
  const aiSettingsRepository = {
    countInFlightVideoExports: vi.fn().mockResolvedValue(0),
    getMediaJobByIdempotencyKey: vi.fn().mockResolvedValue(null),
    ...((overrides.aiSettingsRepository as any) || {}),
  };

  const service = new PermissionsService(
    subscriptionService as any,
    postsService as any,
    integrationService as any,
    webhooksService as any,
    organizationService as any,
    brandsRepository as any,
    watchlistRepository as any,
    fileRepository as any,
    storageService as any,
    aiSettingsRepository as any
  );

  return {
    service,
    subscriptionService,
    postsService,
    integrationService,
    webhooksService,
    organizationService,
    brandsRepository,
    watchlistRepository,
    fileRepository,
    storageService,
    aiSettingsRepository,
  };
}

function abilityCan(
  ability: any,
  action: AuthorizationActions,
  section: Sections
) {
  return ability.can(action, section);
}

async function can(
  service: PermissionsService,
  section: Sections,
  action: AuthorizationActions = AuthorizationActions.Create,
  createdAt = new Date()
) {
  const ability = await service.check(orgId, createdAt, 'ADMIN', [
    [action, section],
  ]);
  return abilityCan(ability, action, section);
}

async function canWithRefresh(
  service: PermissionsService,
  section: Sections,
  refreshChannelId: string,
  action: AuthorizationActions = AuthorizationActions.Create
) {
  const ability = await service.check(
    orgId,
    new Date(),
    'ADMIN',
    [[action, section]],
    refreshChannelId
  );
  return abilityCan(ability, action, section);
}

describe('PermissionsService — subscription matrix', () => {
  beforeEach(() => {
    delete process.env.STRIPE_PUBLISHABLE_KEY;
    vi.clearAllMocks();
  });

  describe('self-host (no Stripe)', () => {
    it('unlocks every section regardless of usage', async () => {
      delete process.env.STRIPE_PUBLISHABLE_KEY;
      const { service, subscriptionService } = buildService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue(
        subscriptionFixture('STARTER')
      );

      const sections: Sections[] = Object.values(Sections).filter(
        (s): s is Sections => typeof s === 'string'
      );

      for (const section of sections) {
        expect(
          await can(service, section),
          `${section} should be allowed in self-host`
        ).toBe(true);
      }
    });
  });

  describe('Stripe-enabled: no subscription defaults to STARTER', () => {
    beforeEach(() => {
      process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
    });

    it('uses STARTER limits when there is no subscription', async () => {
      const { service, subscriptionService, integrationService } =
        buildService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue(
        null
      );
      integrationService.getIntegrationsList.mockResolvedValue([
        { refreshNeeded: false },
        { refreshNeeded: false },
      ]);

      expect(await can(service, Sections.CHANNEL)).toBe(true);

      integrationService.getIntegrationsList.mockResolvedValue([
        { refreshNeeded: false },
        { refreshNeeded: false },
        { refreshNeeded: false },
      ]);
      expect(await can(service, Sections.CHANNEL)).toBe(false);
    });
  });

  describe('CHANNEL', () => {
    beforeEach(() => {
      process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
    });

    it.each([
      { tier: 'STARTER', channel: 3 },
      { tier: 'PRO', channel: 10 },
      { tier: 'TEAM', channel: 30 },
      { tier: 'AGENCY', channel: 100 },
    ] as const)('$tier allows up to $channel channels', async ({ tier, channel }) => {
      const { service, subscriptionService, integrationService } = buildService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue(
        subscriptionFixture(tier)
      );

      integrationService.getIntegrationsList.mockResolvedValue(
        Array.from({ length: channel }, () => ({ refreshNeeded: false }))
      );
      expect(await can(service, Sections.CHANNEL)).toBe(false);

      integrationService.getIntegrationsList.mockResolvedValue(
        Array.from({ length: channel - 1 }, () => ({ refreshNeeded: false }))
      );
      expect(await can(service, Sections.CHANNEL)).toBe(true);
    });

    it('refreshing an existing channel is allowed even at the cap', async () => {
      const { service, subscriptionService, integrationService } = buildService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue(
        subscriptionFixture('STARTER')
      );
      integrationService.getIntegrationsList.mockResolvedValue(
        Array.from({ length: 3 }, () => ({ refreshNeeded: false }))
      );
      integrationService.getIntegrationById.mockResolvedValue({ id: 'ch-1' });

      expect(await can(service, Sections.CHANNEL)).toBe(false);
      expect(await canWithRefresh(service, Sections.CHANNEL, 'ch-1')).toBe(true);
    });

    it('channel add-on extras raise the gate beyond the persisted base cap', async () => {
      const { service, subscriptionService, integrationService } = buildService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue(
        subscriptionFixture('STARTER', { extraChannels: 2 })
      );

      // Effective cap is 3 (totalChannels) + 2 (extraChannels) = 5.
      integrationService.getIntegrationsList.mockResolvedValue(
        Array.from({ length: 4 }, () => ({ refreshNeeded: false }))
      );
      expect(await can(service, Sections.CHANNEL)).toBe(true);

      integrationService.getIntegrationsList.mockResolvedValue(
        Array.from({ length: 5 }, () => ({ refreshNeeded: false }))
      );
      expect(await can(service, Sections.CHANNEL)).toBe(false);
    });

    it('a channel limitOverride wins over base + add-ons in the gate', async () => {
      const { service, subscriptionService, integrationService } = buildService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue(
        subscriptionFixture('STARTER', {
          extraChannels: 10,
          limitOverrides: { channel: 4 },
        })
      );

      integrationService.getIntegrationsList.mockResolvedValue(
        Array.from({ length: 3 }, () => ({ refreshNeeded: false }))
      );
      expect(await can(service, Sections.CHANNEL)).toBe(true);

      integrationService.getIntegrationsList.mockResolvedValue(
        Array.from({ length: 4 }, () => ({ refreshNeeded: false }))
      );
      expect(await can(service, Sections.CHANNEL)).toBe(false);
    });
  });

  describe('POSTS_PER_MONTH', () => {
    beforeEach(() => {
      process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
    });

    it.each([
      { tier: 'STARTER', limit: 100 },
      { tier: 'PRO', limit: 1000000 },
      { tier: 'TEAM', limit: 1000000 },
      { tier: 'AGENCY', limit: 1000000 },
    ] as const)('$tier allows up to $limit posts this cycle', async ({ tier, limit }) => {
      const { service, subscriptionService, postsService } = buildService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue(
        subscriptionFixture(tier)
      );

      postsService.countPostsFromDay.mockResolvedValue(limit - 1);
      expect(await can(service, Sections.POSTS_PER_MONTH)).toBe(true);

      postsService.countPostsFromDay.mockResolvedValue(limit);
      expect(await can(service, Sections.POSTS_PER_MONTH)).toBe(false);
    });

    it('keeps reads, edits, and deletions available at the post cap', async () => {
      const { service, subscriptionService, postsService } = buildService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue(
        subscriptionFixture('PRO')
      );
      postsService.countPostsFromDay.mockResolvedValue(
        pricing.PRO.posts_per_month
      );

      expect(
        await can(service, Sections.POSTS_PER_MONTH, AuthorizationActions.Create)
      ).toBe(false);
      for (const action of [
        AuthorizationActions.Read,
        AuthorizationActions.Update,
        AuthorizationActions.Delete,
      ]) {
        expect(
          await can(service, Sections.POSTS_PER_MONTH, action),
          `${action} should remain available at the post cap`
        ).toBe(true);
      }
    });
  });

  describe('TEAM_MEMBERS', () => {
    beforeEach(() => {
      process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
    });

    it.each([
      { tier: 'STARTER', limit: 1 },
      { tier: 'PRO', limit: 3 },
      { tier: 'TEAM', limit: 10 },
      { tier: 'AGENCY', limit: 25 },
    ] as const)('$tier allows up to $limit team members', async ({ tier, limit }) => {
      const { service, subscriptionService, organizationService } = buildService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue(
        subscriptionFixture(tier)
      );

      organizationService.getTeam.mockResolvedValue({
        users: Array.from({ length: limit }, () => ({})),
      });
      expect(await can(service, Sections.TEAM_MEMBERS)).toBe(false);

      organizationService.getTeam.mockResolvedValue({
        users: Array.from({ length: limit - 1 }, () => ({})),
      });
      expect(await can(service, Sections.TEAM_MEMBERS)).toBe(true);
    });

    it.each([
      { position: 'at', extraSeats: 0 },
      { position: 'above', extraSeats: 2 },
    ])(
      'blocks only seat additions $position the cap',
      async ({ extraSeats }) => {
        const { service, subscriptionService, organizationService } =
          buildService();
        subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue(
          subscriptionFixture('PRO')
        );
        organizationService.getTeam.mockResolvedValue({
          users: Array.from(
            { length: pricing.PRO.team_members + extraSeats },
            () => ({})
          ),
        });

        expect(
          await can(service, Sections.TEAM_MEMBERS, AuthorizationActions.Create)
        ).toBe(false);
        for (const action of [
          AuthorizationActions.Read,
          AuthorizationActions.Update,
          AuthorizationActions.Delete,
        ]) {
          expect(
            await can(service, Sections.TEAM_MEMBERS, action),
            `${action} should remain available at the seat cap`
          ).toBe(true);
        }
      }
    );
  });

  describe('seat count is loaded only for a seat addition', () => {
    beforeEach(() => {
      process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
    });

    it.each([
      [Sections.TEAM_MEMBERS, AuthorizationActions.Read],
      [Sections.TEAM_MEMBERS, AuthorizationActions.Update],
      [Sections.TEAM_MEMBERS, AuthorizationActions.Delete],
      [Sections.POSTS_PER_MONTH, AuthorizationActions.Create],
    ] as Array<[Sections, AuthorizationActions]>)(
      'does not load the team for %s %s',
      async (section, action) => {
        const { service, subscriptionService, organizationService } =
          buildService();
        subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue(
          subscriptionFixture('PRO')
        );

        await can(service, section, action);

        expect(organizationService.getTeam).not.toHaveBeenCalled();
      }
    );
  });

  describe('WEBHOOKS', () => {
    beforeEach(() => {
      process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
    });

    it.each([
      { tier: 'STARTER', limit: 1 },
      { tier: 'PRO', limit: 5 },
      { tier: 'TEAM', limit: 20 },
      { tier: 'AGENCY', limit: 1000000 },
    ] as const)('$tier allows up to $limit webhooks', async ({ tier, limit }) => {
      const { service, subscriptionService, webhooksService } = buildService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue(
        subscriptionFixture(tier)
      );

      webhooksService.getTotal.mockResolvedValue(limit - 1);
      expect(await can(service, Sections.WEBHOOKS)).toBe(true);

      webhooksService.getTotal.mockResolvedValue(limit);
      expect(await can(service, Sections.WEBHOOKS)).toBe(false);
    });
  });

  describe('BRANDS', () => {
    beforeEach(() => {
      process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
    });

    it.each([
      { tier: 'STARTER', limit: 0 },
      { tier: 'PRO', limit: 2 },
      { tier: 'TEAM', limit: 10 },
      { tier: 'AGENCY', limit: 1000000 },
    ] as const)('$tier limits only brand creation to $limit kits', async ({ tier, limit }) => {
      const { service, subscriptionService, brandsRepository } = buildService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue(
        subscriptionFixture(tier)
      );

      brandsRepository.countBrands.mockResolvedValue(limit > 0 ? limit - 1 : 0);
      expect(await can(service, Sections.BRANDS)).toBe(limit > 0);

      brandsRepository.countBrands.mockResolvedValue(limit);
      expect(await can(service, Sections.BRANDS)).toBe(false);
      for (const action of [AuthorizationActions.Read, AuthorizationActions.Update, AuthorizationActions.Delete]) {
        expect(await can(service, Sections.BRANDS, action)).toBe(true);
      }
    });
  });

  describe('CAMPAIGNS / API / MCP', () => {
    beforeEach(() => {
      process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
    });

    it.each([
      { tier: 'STARTER', campaigns: false, api: false, mcp: false },
      { tier: 'PRO', campaigns: true, api: true, mcp: true },
      { tier: 'TEAM', campaigns: true, api: true, mcp: true },
      { tier: 'AGENCY', campaigns: true, api: true, mcp: true },
    ] as const)('$tier boolean gates match plan', async ({ tier, campaigns, api, mcp }) => {
      const { service, subscriptionService } = buildService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue(
        subscriptionFixture(tier)
      );

      expect(await can(service, Sections.CAMPAIGNS)).toBe(campaigns);
      expect(await can(service, Sections.API)).toBe(api);
      expect(await can(service, Sections.MCP)).toBe(mcp);
    });
  });

  describe('BYO_STORAGE (F2)', () => {
    beforeEach(() => {
      process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
    });

    it.each([
      { tier: 'STARTER', entitled: false },
      { tier: 'PRO', entitled: false },
      { tier: 'TEAM', entitled: true },
      { tier: 'AGENCY', entitled: true },
    ] as const)('$tier byo_storage gate = $entitled', async ({ tier, entitled }) => {
      const { service, subscriptionService } = buildService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue(
        subscriptionFixture(tier)
      );

      expect(await can(service, Sections.BYO_STORAGE)).toBe(entitled);
    });
  });

  describe('COMPETITORS', () => {
    beforeEach(() => {
      process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
    });

    it.each([
      { tier: 'STARTER', limit: 1 },
      { tier: 'PRO', limit: 5 },
      { tier: 'TEAM', limit: 20 },
      { tier: 'AGENCY', limit: 50 },
    ] as const)('$tier allows up to $limit competitors', async ({ tier, limit }) => {
      const { service, subscriptionService, watchlistRepository } = buildService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue(
        subscriptionFixture(tier)
      );

      watchlistRepository.countByOrg.mockResolvedValue(limit - 1);
      expect(await can(service, Sections.COMPETITORS)).toBe(true);

      watchlistRepository.countByOrg.mockResolvedValue(limit);
      expect(await can(service, Sections.COMPETITORS)).toBe(false);
    });
  });

  describe('VIDEO_EXPORTS', () => {
    beforeEach(() => {
      process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
    });

    it.each([
      { tier: 'STARTER', cap: 15 },
      { tier: 'PRO', cap: 60 },
      { tier: 'TEAM', cap: 200 },
      { tier: 'AGENCY', cap: 600 },
    ] as const)('$tier cap $cap blocks at the limit', async ({ tier, cap }) => {
      const { service, subscriptionService } = buildService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue(
        subscriptionFixture(tier, { extraVideoExports: 0 })
      );
      subscriptionService.getCreditsFrom.mockResolvedValue(cap - 1);

      expect(await can(service, Sections.VIDEO_EXPORTS)).toBe(true);

      subscriptionService.getCreditsFrom.mockResolvedValue(cap);
      expect(await can(service, Sections.VIDEO_EXPORTS)).toBe(false);
    });

    it('adds extraVideoExports to the cap', async () => {
      const { service, subscriptionService } = buildService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue(
        subscriptionFixture('STARTER', { extraVideoExports: 10 })
      );
      subscriptionService.getCreditsFrom.mockResolvedValue(24);

      expect(await can(service, Sections.VIDEO_EXPORTS)).toBe(true);

      subscriptionService.getCreditsFrom.mockResolvedValue(25);
      expect(await can(service, Sections.VIDEO_EXPORTS)).toBe(false);
    });

    it('counts in-flight renders toward the cap (F4 TOCTOU)', async () => {
      const { service, subscriptionService, aiSettingsRepository } =
        buildService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue(
        subscriptionFixture('STARTER', { extraVideoExports: 0 })
      );
      // STARTER cap is 15: one slot left by recorded credits, but one render
      // is still in flight — concurrent calls must not both pass the gate.
      subscriptionService.getCreditsFrom.mockResolvedValue(14);
      aiSettingsRepository.countInFlightVideoExports.mockResolvedValue(1);

      expect(await can(service, Sections.VIDEO_EXPORTS)).toBe(false);
      expect(
        aiSettingsRepository.countInFlightVideoExports
      ).toHaveBeenCalledWith(orgId, expect.any(Date));
    });

    it('allows an existing keyed render to replay at the cap without admitting a new key', async () => {
      const { service, subscriptionService, aiSettingsRepository } = buildService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue(
        subscriptionFixture('STARTER')
      );
      subscriptionService.getCreditsFrom.mockResolvedValue(15);
      aiSettingsRepository.getMediaJobByIdempotencyKey.mockImplementation(
        async (_orgId: string, key: string) => key === 'existing-attempt' ? {
          provider: 'chromium-ffmpeg',
          operation: 'video',
          creditType: 'video_export',
        } : null
      );
      const checkWithKey = (key: string) => service.check(
        orgId,
        new Date(),
        'ADMIN',
        [[AuthorizationActions.Create, Sections.VIDEO_EXPORTS]],
        undefined,
        key
      );

      expect(abilityCan(
        await checkWithKey('existing-attempt'),
        AuthorizationActions.Create,
        Sections.VIDEO_EXPORTS
      )).toBe(true);
      expect(abilityCan(
        await checkWithKey('new-attempt'),
        AuthorizationActions.Create,
        Sections.VIDEO_EXPORTS
      )).toBe(false);
    });

    it('admits the next render once the in-flight job reaches a terminal state', async () => {
      const { service, subscriptionService, aiSettingsRepository } =
        buildService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue(
        subscriptionFixture('STARTER', { extraVideoExports: 0 })
      );
      subscriptionService.getCreditsFrom.mockResolvedValue(14);
      // The pending job from the previous test just flipped to `failed` — it no
      // longer counts as in-flight, so the slot is free again.
      aiSettingsRepository.countInFlightVideoExports.mockResolvedValue(0);

      expect(await can(service, Sections.VIDEO_EXPORTS)).toBe(true);
    });
  });

  describe('getEffectiveLimits', () => {
    it('returns plan caps unchanged when there are no add-ons', async () => {
      const { service, subscriptionService } = buildService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue(
        subscriptionFixture('STARTER')
      );

      const { options } = await service.getEffectiveLimits(orgId);

      expect(options.storage_gb).toBe(pricing.STARTER.storage_gb);
      expect(options.video_exports).toBe(pricing.STARTER.video_exports);
    });

    it('is behavior-neutral with no add-ons or overrides (identical to plan limits)', async () => {
      const { service, subscriptionService } = buildService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue(
        subscriptionFixture('PRO')
      );

      const { options } = await service.getEffectiveLimits(orgId);

      // The merged channel is rebuilt from totalChannels (not the -10
      // sentinel) and every other dimension equals the base plan.
      expect(options).toEqual(pricing.PRO);
    });

    it('merges every extra* add-on column into its plan limit', async () => {
      const { service, subscriptionService } = buildService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue(
        subscriptionFixture('STARTER', {
          extraChannels: 5,
          extraTeamMembers: 2,
          extraPosts: 500,
          extraBrandKits: 3,
          extraWebhooks: 10,
          extraCompetitors: 10,
          extraStorageGb: 25,
          extraVideoExports: 50,
        })
      );

      const { options } = await service.getEffectiveLimits(orgId);

      expect(options.channel).toBe(pricing.STARTER.channel + 5);
      expect(options.team_members).toBe(pricing.STARTER.team_members + 2);
      expect(options.posts_per_month).toBe(
        pricing.STARTER.posts_per_month + 500
      );
      expect(options.brand_kits).toBe(pricing.STARTER.brand_kits + 3);
      expect(options.webhooks).toBe(pricing.STARTER.webhooks + 10);
      expect(options.competitors).toBe(pricing.STARTER.competitors + 10);
      expect(options.storage_gb).toBe(pricing.STARTER.storage_gb + 25);
      expect(options.video_exports).toBe(pricing.STARTER.video_exports + 50);
    });

    it('limitOverrides replace base + add-ons on every dimension, channel included', async () => {
      const { service, subscriptionService } = buildService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue(
        subscriptionFixture('STARTER', {
          extraChannels: 5,
          extraTeamMembers: 2,
          extraPosts: 500,
          extraBrandKits: 3,
          extraWebhooks: 10,
          extraCompetitors: 10,
          extraStorageGb: 25,
          extraVideoExports: 50,
          limitOverrides: {
            channel: 500,
            team_members: 100,
            posts_per_month: 42,
            brand_kits: 7,
            webhooks: 8,
            competitors: 9,
            storage_gb: 10,
            video_exports: 11,
          },
        })
      );

      const { options } = await service.getEffectiveLimits(orgId);

      expect(options.channel).toBe(500);
      expect(options.team_members).toBe(100);
      expect(options.posts_per_month).toBe(42);
      expect(options.brand_kits).toBe(7);
      expect(options.webhooks).toBe(8);
      expect(options.competitors).toBe(9);
      expect(options.storage_gb).toBe(10);
      expect(options.video_exports).toBe(11);
    });

    it('returns the real plan channel (not the -10 sentinel) when there is no subscription', async () => {
      process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
      const { service, subscriptionService } = buildService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue(
        null
      );

      const { options } = await service.getEffectiveLimits(orgId);

      expect(options.channel).toBe(pricing.STARTER.channel);
    });

    it('adds extraStorageGb / extraVideoExports to the plan caps', async () => {
      const { service, subscriptionService } = buildService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue(
        subscriptionFixture('STARTER', {
          extraStorageGb: 50,
          extraVideoExports: 100,
        })
      );

      const { options } = await service.getEffectiveLimits(orgId);

      expect(options.storage_gb).toBe(pricing.STARTER.storage_gb + 50);
      expect(options.video_exports).toBe(pricing.STARTER.video_exports + 100);
    });

    it('sets byoStorageActive when a non-LOCAL provider is mounted', async () => {
      const { service, subscriptionService, storageService } = buildService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue(
        subscriptionFixture('TEAM')
      );
      storageService.getMountedConfigs.mockResolvedValue([
        { type: StorageProviderType.S3 },
      ]);

      const { byoStorageActive } = await service.getEffectiveLimits(orgId);
      expect(byoStorageActive).toBe(true);
    });

    it('leaves byoStorageActive false for LOCAL-only or no mounted storage', async () => {
      // LOCAL only
      {
        const { service, subscriptionService, storageService } = buildService();
        subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue(
          subscriptionFixture('TEAM')
        );
        storageService.getMountedConfigs.mockResolvedValue([
          { type: StorageProviderType.LOCAL },
        ]);

        const { byoStorageActive } = await service.getEffectiveLimits(orgId);
        expect(byoStorageActive).toBe(false);
      }

      // none mounted
      {
        const { service, subscriptionService } = buildService();
        subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue(
          subscriptionFixture('TEAM')
        );

        const { byoStorageActive } = await service.getEffectiveLimits(orgId);
        expect(byoStorageActive).toBe(false);
      }
    });
  });

  describe('STORAGE', () => {
    beforeEach(() => {
      process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
    });

    it.each([
      { tier: 'STARTER', cap: 1 },
      { tier: 'PRO', cap: 5 },
      { tier: 'TEAM', cap: 20 },
      { tier: 'AGENCY', cap: 100 },
    ] as const)('$tier cap ${cap}GB blocks over the limit', async ({ tier, cap }) => {
      const { service, subscriptionService, fileRepository } = buildService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue(
        subscriptionFixture(tier, { extraStorageGb: 0 })
      );

      const gb = 1024 * 1024 * 1024;
      fileRepository.getStorageBytes.mockResolvedValue(cap * gb - 1);
      expect(await can(service, Sections.STORAGE)).toBe(true);

      fileRepository.getStorageBytes.mockResolvedValue(cap * gb);
      expect(await can(service, Sections.STORAGE)).toBe(false);
    });

    it('waives the cap for a BYO-entitled tier when a non-LOCAL provider is mounted', async () => {
      const { service, subscriptionService, storageService } = buildService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue(
        subscriptionFixture('TEAM')
      );
      storageService.getMountedConfigs.mockResolvedValue([
        { type: StorageProviderType.S3 },
      ]);

      expect(await can(service, Sections.STORAGE)).toBe(true);
    });

    it('meters a non-entitled tier even when a non-LOCAL provider is mounted (F2)', async () => {
      const { service, subscriptionService, storageService, fileRepository } =
        buildService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue(
        subscriptionFixture('STARTER', { extraStorageGb: 0 })
      );
      storageService.getMountedConfigs.mockResolvedValue([
        { type: StorageProviderType.S3 },
      ]);

      // STARTER cap is 1GB — the mount no longer waives the meter.
      const gb = 1024 * 1024 * 1024;
      fileRepository.getStorageBytes.mockResolvedValue(gb - 1);
      expect(await can(service, Sections.STORAGE)).toBe(true);

      fileRepository.getStorageBytes.mockResolvedValue(gb);
      expect(await can(service, Sections.STORAGE)).toBe(false);
    });

    it('adds extraStorageGb to the cap', async () => {
      const { service, subscriptionService, fileRepository } = buildService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue(
        subscriptionFixture('STARTER', { extraStorageGb: 5 })
      );

      const gb = 1024 * 1024 * 1024;
      fileRepository.getStorageBytes.mockResolvedValue(5 * gb + 1 * gb - 1);
      expect(await can(service, Sections.STORAGE)).toBe(true);

      fileRepository.getStorageBytes.mockResolvedValue(5 * gb + 1 * gb);
      expect(await can(service, Sections.STORAGE)).toBe(false);
    });
  });

  describe('dunning grace (F5)', () => {
    beforeEach(() => {
      process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
    });

    it('lapses to STARTER limits when gracePeriodEnd is in the past', async () => {
      const { service, subscriptionService } = buildService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue(
        subscriptionFixture('TEAM', {
          gracePeriodEnd: new Date(Date.now() - 60 * 1000),
        })
      );

      const { subscription, options } = await service.getPackageOptions(orgId);

      // The lapsed subscription is treated as absent: baseline tier, no
      // unlimited channel, no add-on reads downstream.
      expect(subscription).toBeNull();
      expect(options.team_members).toBe(pricing.STARTER.team_members);
      expect(options.byo_storage).toBe(pricing.STARTER.byo_storage);
      expect(options.channel).toBe(pricing.STARTER.channel);
    });

    it('keeps the paid tier while the grace window is still open', async () => {
      const { service, subscriptionService } = buildService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue(
        subscriptionFixture('TEAM', {
          gracePeriodEnd: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        })
      );

      const { subscription, options } = await service.getPackageOptions(orgId);

      expect(subscription).not.toBeNull();
      expect(options.team_members).toBe(pricing.TEAM.team_members);
      expect(options.channel).toBe(-10);
    });

    it('keeps the paid tier after recovery cleared the marker (regression F5 prevents)', async () => {
      const { service, subscriptionService } = buildService();
      // Post-recovery state: the stripe webhook cleared gracePeriodEnd, so a
      // window that has since passed cannot wrongly downgrade a paid customer.
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue(
        subscriptionFixture('TEAM', { gracePeriodEnd: null })
      );

      const { subscription, options } = await service.getPackageOptions(orgId);

      expect(subscription).not.toBeNull();
      expect(options.team_members).toBe(pricing.TEAM.team_members);
      expect(options.byo_storage).toBe(pricing.TEAM.byo_storage);
    });

    it('treats a period-end cancellation more than a day past cancelAt as lapsed', async () => {
      const { service, subscriptionService } = buildService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue(
        subscriptionFixture('TEAM', {
          cancelAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
        })
      );

      const { subscription, options } = await service.getPackageOptions(orgId);

      expect(subscription).toBeNull();
      expect(options.channel).toBe(pricing.STARTER.channel);
      expect(options.team_members).toBe(pricing.STARTER.team_members);
    });

    it('keeps the paid tier while a scheduled cancellation is still current', async () => {
      const { service, subscriptionService } = buildService();
      subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue(
        subscriptionFixture('TEAM', {
          cancelAt: new Date(Date.now() + 60 * 60 * 1000),
        })
      );

      const { subscription, options } = await service.getPackageOptions(orgId);

      expect(subscription).not.toBeNull();
      expect(options.channel).toBe(-10);
      expect(options.team_members).toBe(pricing.TEAM.team_members);
    });
  });
});


describe('PermissionsService video-export allowance snapshot', () => {
  beforeEach(() => {
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
  });

  it('returns the remaining whole-batch capacity from used credits plus in-flight renders', async () => {
    const { service, subscriptionService, aiSettingsRepository } = buildService();
    subscriptionService.getSubscriptionByOrganizationId.mockResolvedValue(
      subscriptionFixture('STARTER', { extraVideoExports: 0 })
    );
    subscriptionService.getCreditsFrom.mockResolvedValue(12);
    aiSettingsRepository.countInFlightVideoExports.mockResolvedValue(1);

    await expect(service.getVideoExportAllowance(orgId, new Date())).resolves.toEqual({
      used: 12,
      inFlight: 1,
      available: 2,
    });
  });

  it('uses null for unlimited self-hosted allowance', async () => {
    delete process.env.STRIPE_PUBLISHABLE_KEY;
    const { service, subscriptionService } = buildService();

    await expect(service.getVideoExportAllowance(orgId, new Date())).resolves.toEqual({
      used: 0,
      inFlight: 0,
      available: null,
    });
    expect(subscriptionService.getCreditsFrom).not.toHaveBeenCalled();
  });
});
