import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { expectTypeOf } from 'vitest';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { sign } from 'jsonwebtoken';
import { SubscriptionService, type BillingTier } from './subscription.service';
import { pricing } from './pricing';

const JWT_SECRET = 'subscription-service-session-secret-for-tests';
const PROVISIONING_SECRET =
  'subscription-service-provisioning-secret-for-tests';

function provisioningToken(
  claims: Record<string, unknown>,
  options: { secret?: string; expiresIn?: number } = {}
) {
  return sign(
    { purpose: 'enterprise-provision', ...claims },
    options.secret ?? PROVISIONING_SECRET,
    { algorithm: 'HS256', expiresIn: options.expiresIn ?? 300 }
  );
}

describe('SubscriptionService', () => {
  const orgId = 'org-1';
  const userId = 'user-1';

  function buildService(overrides: Record<string, unknown> = {}) {
    const subscriptionRepository = {
      getSubscriptionByOrganizationId: vi.fn().mockResolvedValue(null),
      getCreditsFrom: vi.fn().mockResolvedValue(0),
      useCredit: vi.fn(async (_org: any, _type: any, fn: any) => fn()),
      getCode: vi.fn(),
      deleteSubscriptionByCustomerId: vi.fn(),
      updateCustomerId: vi.fn(),
      checkSubscription: vi.fn(),
      getOrganizationByCustomerId: vi.fn(),
      getSubscriptionByCustomerId: vi.fn(),
      createOrUpdateSubscription: vi.fn().mockResolvedValue({}),
      getSubscriptionByIdentifier: vi.fn(),
      getSubscription: vi.fn(),
      setCustomerId: vi.fn(),
      setPendingTier: vi.fn().mockResolvedValue({ count: 1 }),
      clearPendingTier: vi.fn().mockResolvedValue({ count: 1 }),
      setPendingApproval: vi.fn().mockResolvedValue({ count: 1 }),
      clearPendingApproval: vi.fn().mockResolvedValue({ count: 1 }),
      clearTrial: vi.fn().mockResolvedValue({ count: 1 }),
      applyTier: vi.fn().mockResolvedValue({ count: 1 }),
      recordCredit: vi.fn().mockResolvedValue({}),
      updateAddonQuantities: vi.fn().mockResolvedValue({ count: 1 }),
      setLimitOverrides: vi.fn().mockResolvedValue({ count: 1 }),
      ...((overrides.subscriptionRepository as any) || {}),
    };

    const integrationService = {
      getIntegrationsList: vi.fn().mockResolvedValue([]),
      disableIntegrations: vi.fn().mockResolvedValue(undefined),
      ...((overrides.integrationService as any) || {}),
    };

    const organizationService = {
      getOrgById: vi.fn().mockResolvedValue({ id: orgId }),
      disableExcessNonOwnerUsers: vi.fn().mockResolvedValue(undefined),
      reEnableNonOwnerUsers: vi.fn().mockResolvedValue({ count: 0 }),
      ...((overrides.organizationService as any) || {}),
    };

    const service = new SubscriptionService(
      subscriptionRepository as any,
      integrationService as any,
      organizationService as any
    );

    return {
      service,
      subscriptionRepository,
      integrationService,
      organizationService,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('recordCredit', () => {
    it('passes the job id through for idempotent job-scoped metering', async () => {
      const { service, subscriptionRepository } = buildService();

      await service.recordCredit({ id: orgId } as any, 'video_export', 'job-1');

      expect(subscriptionRepository.recordCredit).toHaveBeenCalledWith(
        orgId,
        'video_export',
        'job-1'
      );
    });

    it('accepts an organization id string (reconciliation sweep path)', async () => {
      const { service, subscriptionRepository } = buildService();

      await service.recordCredit(orgId, 'video_export', 'job-2');

      expect(subscriptionRepository.recordCredit).toHaveBeenCalledWith(
        orgId,
        'video_export',
        'job-2'
      );
    });
  });

  describe('BillingTier type', () => {
    it('matches the four Postmill tiers exactly', () => {
      expectTypeOf<BillingTier>().toEqualTypeOf<
        'STARTER' | 'PRO' | 'TEAM' | 'AGENCY'
      >();
    });

    it('accepts all four valid tier values at runtime', () => {
      const tiers: BillingTier[] = ['STARTER', 'PRO', 'TEAM', 'AGENCY'];
      for (const tier of tiers) {
        expect(pricing[tier]).toBeDefined();
        expect(pricing[tier].current).toBe(tier);
      }
    });
  });

  describe('getOrganizationCreatedAt', () => {
    it('reads the organization creation date for quota period anchoring', async () => {
      const createdAt = new Date('2026-11-25T12:00:00.000Z');
      const { service, organizationService } = buildService({
        organizationService: {
          getOrgById: vi.fn().mockResolvedValue({ id: orgId, createdAt }),
        },
      });

      await expect(service.getOrganizationCreatedAt(orgId)).resolves.toBe(createdAt);
      expect(organizationService.getOrgById).toHaveBeenCalledWith(orgId);
    });
  });

  describe('modifySubscriptionByOrg', () => {
    it('prunes channels and members to the new plan limits', async () => {
      const { service, integrationService, organizationService, subscriptionRepository } =
        buildService();

      integrationService.getIntegrationsList.mockResolvedValue([
        { id: 'c1', disabled: false },
        { id: 'c2', disabled: false },
        { id: 'c3', disabled: false },
        { id: 'c4', disabled: false },
      ]);

      const result = await service.modifySubscriptionByOrg(orgId, 2, 'STARTER');

      expect(result).toBe(true);
      expect(integrationService.disableIntegrations).toHaveBeenCalledWith(
        orgId,
        2
      );
      expect(organizationService.disableExcessNonOwnerUsers).toHaveBeenCalledWith(
        orgId,
        pricing.STARTER.team_members
      );
      expect(organizationService.reEnableNonOwnerUsers).toHaveBeenCalledWith(
        orgId,
        pricing.STARTER.team_members
      );
      expect(subscriptionRepository.getSubscriptionByOrganizationId).not.toHaveBeenCalled();
    });

    it('prunes to 1 seat on downgrade and re-enables up to the TEAM limit on upgrade', async () => {
      const { service, organizationService } = buildService();

      await service.modifySubscriptionByOrg(orgId, 1, 'STARTER');
      expect(
        organizationService.disableExcessNonOwnerUsers
      ).toHaveBeenCalledWith(orgId, 1);
      expect(organizationService.reEnableNonOwnerUsers).toHaveBeenCalledWith(
        orgId,
        1
      );

      organizationService.disableExcessNonOwnerUsers.mockClear();
      organizationService.reEnableNonOwnerUsers.mockClear();

      await service.modifySubscriptionByOrg(
        orgId,
        pricing.TEAM.channel,
        'TEAM'
      );
      expect(
        organizationService.disableExcessNonOwnerUsers
      ).toHaveBeenCalledWith(orgId, pricing.TEAM.team_members);
      expect(organizationService.reEnableNonOwnerUsers).toHaveBeenCalledWith(
        orgId,
        pricing.TEAM.team_members
      );
    });

    it('does not disable integrations when already within channel limit', async () => {
      const { service, integrationService, organizationService } = buildService();

      integrationService.getIntegrationsList.mockResolvedValue([
        { id: 'c1', disabled: false },
      ]);

      await service.modifySubscriptionByOrg(orgId, 10, 'PRO');

      expect(integrationService.disableIntegrations).not.toHaveBeenCalled();
      expect(organizationService.disableExcessNonOwnerUsers).toHaveBeenCalledWith(
        orgId,
        pricing.PRO.team_members
      );
    });

    it('returns false when organizationId is empty', async () => {
      const { service } = buildService();
      expect(await service.modifySubscriptionByOrg('', 10, 'PRO')).toBe(false);
    });

    it('persists an approved billing-period change alongside the tier', async () => {
      const { service, subscriptionRepository } = buildService();

      await service.modifySubscriptionByOrg(orgId, 10, 'TEAM', 'YEARLY');

      expect(subscriptionRepository.applyTier).toHaveBeenCalledWith(
        orgId,
        'TEAM',
        10,
        'YEARLY'
      );
    });
  });

  describe('modifyFromJwtToken', () => {
    beforeEach(() => {
      vi.stubEnv('JWT_SECRET', JWT_SECRET);
      vi.stubEnv('ENTERPRISE_PROVISIONING_SECRET', PROVISIONING_SECRET);
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('rejects a JWT_SECRET-signed payload without a purpose claim', async () => {
      const {
        service,
        subscriptionRepository,
        integrationService,
        organizationService,
      } = buildService();
      const modifySpy = vi.spyOn(service, 'modifySubscriptionByOrg');
      const token = sign(
        { orgId, billing: 'PRO' },
        JWT_SECRET,
        { algorithm: 'HS256', expiresIn: 300 }
      );

      expect(await service.modifyFromJwtToken(token)).toEqual({
        success: false,
      });
      expect(modifySpy).not.toHaveBeenCalled();
      expect(subscriptionRepository.applyTier).not.toHaveBeenCalled();
      expect(integrationService.disableIntegrations).not.toHaveBeenCalled();
      expect(
        organizationService.disableExcessNonOwnerUsers
      ).not.toHaveBeenCalled();
    });

    it('rejects an enterprise-purpose token signed with the session secret', async () => {
      const { service, subscriptionRepository } = buildService();
      const token = provisioningToken(
        { orgId, billing: 'PRO' },
        { secret: JWT_SECRET }
      );

      expect(await service.modifyFromJwtToken(token)).toEqual({
        success: false,
      });
      expect(subscriptionRepository.applyTier).not.toHaveBeenCalled();
    });

    it('applies the tier for a dedicated provisioning-secret token', async () => {
      const { service, subscriptionRepository } = buildService();
      const token = provisioningToken({ orgId, billing: 'PRO' });

      expect(await service.modifyFromJwtToken(token)).toEqual({
        success: true,
      });
      expect(subscriptionRepository.applyTier).toHaveBeenCalledWith(
        orgId,
        'PRO',
        pricing.PRO.channel
      );
    });

    it.each([
      ['missing purpose', { purpose: undefined }],
      ['wrong purpose', { purpose: 'password_reset' }],
      ['missing orgId', { orgId: undefined }],
      ['unknown billing tier', { billing: 'ENTERPRISE' }],
    ])('rejects a provisioning token with %s', async (_name, claims) => {
      const { service, subscriptionRepository } = buildService();
      const token = provisioningToken({ orgId, billing: 'PRO', ...claims });

      expect(await service.modifyFromJwtToken(token)).toEqual({
        success: false,
      });
      expect(subscriptionRepository.applyTier).not.toHaveBeenCalled();
    });

    it('rejects an expired provisioning token', async () => {
      const { service, subscriptionRepository } = buildService();
      const token = provisioningToken(
        { orgId, billing: 'PRO' },
        { expiresIn: -1 }
      );

      expect(await service.modifyFromJwtToken(token)).toEqual({
        success: false,
      });
      expect(subscriptionRepository.applyTier).not.toHaveBeenCalled();
    });

    it('fails closed when the provisioning secret is not configured', async () => {
      vi.stubEnv('ENTERPRISE_PROVISIONING_SECRET', '');
      const { service, subscriptionRepository } = buildService();
      const token = provisioningToken({ orgId, billing: 'PRO' });

      expect(await service.modifyFromJwtToken(token)).toEqual({
        success: false,
      });
      expect(subscriptionRepository.applyTier).not.toHaveBeenCalled();
    });
  });

  describe('addSubscription', () => {
    function setupAddSubscriptionMocks(repo: any) {
      repo.setCustomerId.mockResolvedValue(undefined);
      repo.getSubscription.mockResolvedValue(null);
      repo.getOrganizationByCustomerId.mockResolvedValue({ id: 'org-other' });
      repo.getSubscriptionByCustomerId.mockResolvedValue(null);
    }

    it('creates a subscription with the plan channel count and valid BillingTier', async () => {
      const { service, subscriptionRepository } = buildService();
      setupAddSubscriptionMocks(subscriptionRepository);

      await service.addSubscription(orgId, userId, 'TEAM');

      expect(subscriptionRepository.setCustomerId).not.toHaveBeenCalled();
      expect(subscriptionRepository.createOrUpdateSubscription).toHaveBeenCalledWith(
        false,
        expect.any(String),
        `manual:${orgId}`,
        pricing.TEAM.channel,
        'TEAM',
        'MONTHLY',
        null,
        undefined,
        { id: orgId },
        'manual'
      );

      const call = subscriptionRepository.createOrUpdateSubscription.mock.calls[0];
      expect(pricing[call[4] as BillingTier]).toBeDefined();
      expect(call[3]).toBe(pricing[call[4] as BillingTier].channel);
    });

    it('prunes only the targeted org when the same user granted another org', async () => {
      const otherOrgId = 'org-other';
      const { service, subscriptionRepository, integrationService } = buildService({
        subscriptionRepository: {
          getOrganizationByCustomerId: vi.fn().mockResolvedValue({ id: otherOrgId }),
          getSubscriptionByCustomerId: vi.fn().mockResolvedValue(null),
        },
        integrationService: {
          getIntegrationsList: vi.fn().mockResolvedValue([
            { id: 'c1', disabled: false },
            { id: 'c2', disabled: false },
            { id: 'c3', disabled: false },
            { id: 'c4', disabled: false },
          ]),
        },
      });
      setupAddSubscriptionMocks(subscriptionRepository);

      await service.addSubscription(orgId, userId, 'STARTER');

      // The old customer-id lookup would have returned `otherOrgId` and pruned
      // that org to STARTER while leaving the grant's target untouched.
      expect(subscriptionRepository.getOrganizationByCustomerId).not.toHaveBeenCalled();
      expect(integrationService.getIntegrationsList).toHaveBeenCalledWith(orgId);
      expect(integrationService.getIntegrationsList).not.toHaveBeenCalledWith(otherOrgId);
      expect(integrationService.disableIntegrations).toHaveBeenCalledWith(orgId, 1);
      expect(integrationService.disableIntegrations).not.toHaveBeenCalledWith(
        otherOrgId,
        expect.anything()
      );
    });

    it.each(['STARTER', 'PRO', 'TEAM', 'AGENCY'] as const)(
      'accepts %s as a valid BillingTier',
      async (tier) => {
        const { service, subscriptionRepository } = buildService();
        setupAddSubscriptionMocks(subscriptionRepository);

        await service.addSubscription(orgId, userId, tier);

        const call = subscriptionRepository.createOrUpdateSubscription.mock.calls[0];
        expect(call[4]).toBe(tier);
        expect(call[3]).toBe(pricing[tier].channel);
      }
    );
  });

  describe('createOrUpdateSubscription', () => {
    function setupModifyMocks(repo: any) {
      repo.getOrganizationByCustomerId.mockResolvedValue({ id: orgId });
      repo.getSubscriptionByCustomerId.mockResolvedValue(null);
      repo.getSubscription.mockResolvedValue(null);
    }

    const upsert = (
      service: SubscriptionService,
      code?: string,
      org: string | null = orgId
    ) =>
      service.createOrUpdateSubscription(
        false,
        'u1',
        'cus_1',
        pricing.TEAM.channel,
        'TEAM',
        'MONTHLY',
        null,
        code,
        org ?? undefined,
        'stripe'
      );

    it('prunes to the new plan and then upserts on a successful activation', async () => {
      const { service, subscriptionRepository, integrationService } = buildService();
      setupModifyMocks(subscriptionRepository);

      await upsert(service);

      expect(integrationService.getIntegrationsList).toHaveBeenCalledWith(orgId);
      expect(subscriptionRepository.createOrUpdateSubscription).toHaveBeenCalledWith(
        false,
        'u1',
        'cus_1',
        pricing.TEAM.channel,
        'TEAM',
        'MONTHLY',
        null,
        undefined,
        { id: orgId },
        'stripe'
      );
    });

    it('propagates a channel-pruning failure instead of acking the webhook', async () => {
      const { service, subscriptionRepository, integrationService } = buildService();
      setupModifyMocks(subscriptionRepository);
      integrationService.getIntegrationsList.mockRejectedValue(new Error('db down'));

      await expect(upsert(service)).rejects.toThrow('db down');
      expect(subscriptionRepository.createOrUpdateSubscription).not.toHaveBeenCalled();
    });

    it('propagates a member-pruning failure instead of acking the webhook', async () => {
      const { service, subscriptionRepository, organizationService } = buildService();
      setupModifyMocks(subscriptionRepository);
      organizationService.disableExcessNonOwnerUsers.mockRejectedValue(
        new Error('member prune failed')
      );

      await expect(upsert(service)).rejects.toThrow('member prune failed');
      expect(subscriptionRepository.createOrUpdateSubscription).not.toHaveBeenCalled();
    });

    it('propagates a subscription-lookup failure instead of acking the webhook', async () => {
      const { service, subscriptionRepository } = buildService();
      setupModifyMocks(subscriptionRepository);
      subscriptionRepository.getSubscription.mockRejectedValue(
        new Error('lookup failed')
      );

      await expect(upsert(service)).rejects.toThrow('lookup failed');
      expect(subscriptionRepository.createOrUpdateSubscription).not.toHaveBeenCalled();
    });

    it('still returns {} without upserting for a lifetime subscription (deliberate no-op)', async () => {
      const { service, subscriptionRepository } = buildService();
      setupModifyMocks(subscriptionRepository);
      subscriptionRepository.getSubscription.mockResolvedValue({
        isLifetime: true,
      });

      expect(await upsert(service)).toEqual({});
      expect(subscriptionRepository.createOrUpdateSubscription).not.toHaveBeenCalled();
    });

    it('still returns {} without upserting when the customer ref resolves no org', async () => {
      const { service, subscriptionRepository } = buildService();
      setupModifyMocks(subscriptionRepository);
      subscriptionRepository.getOrganizationByCustomerId.mockResolvedValue(null);

      expect(await upsert(service, undefined, null)).toEqual({});
      expect(subscriptionRepository.createOrUpdateSubscription).not.toHaveBeenCalled();
    });

    it('skips pruning entirely for a lifetime code grant', async () => {
      const { service, subscriptionRepository, integrationService } = buildService();
      setupModifyMocks(subscriptionRepository);

      await upsert(service, 'LIFETIME-CODE');

      expect(integrationService.getIntegrationsList).not.toHaveBeenCalled();
      expect(subscriptionRepository.createOrUpdateSubscription).toHaveBeenCalled();
    });
  });

  describe('pending tier helpers', () => {
    it('setPendingTier delegates the target and period to the repository', async () => {
      const { service, subscriptionRepository } = buildService();

      await service.setPendingTier(orgId, 'PRO');
      await service.setPendingTier(orgId, 'TEAM', 'YEARLY');

      expect(subscriptionRepository.setPendingTier).toHaveBeenNthCalledWith(
        1,
        orgId,
        'PRO'
      );
      expect(subscriptionRepository.setPendingTier).toHaveBeenNthCalledWith(
        2,
        orgId,
        'TEAM',
        'YEARLY'
      );
    });

    it('clearPendingTier delegates to the repository', async () => {
      const { service, subscriptionRepository } = buildService();

      await service.clearPendingTier(orgId);

      expect(subscriptionRepository.clearPendingTier).toHaveBeenCalledWith(orgId);
    });

    it('setPendingApproval and clearPendingApproval delegate to the repository', async () => {
      const { service, subscriptionRepository } = buildService();

      await service.setPendingApproval(orgId, 'TEAM', 'YEARLY');
      await service.clearPendingApproval(orgId);

      expect(subscriptionRepository.setPendingApproval).toHaveBeenCalledWith(
        orgId,
        'TEAM',
        'YEARLY'
      );
      expect(subscriptionRepository.clearPendingApproval).toHaveBeenCalledWith(orgId);
    });

    it('endTrial clears the trial marker through the repository', async () => {
      const { service, subscriptionRepository } = buildService();

      await service.endTrial(orgId);

      expect(subscriptionRepository.clearTrial).toHaveBeenCalledWith(orgId);
    });
  });

  describe('updateAddonQuantities', () => {
    it('delegates a partial extra-column payload to the repository', async () => {
      const { service, subscriptionRepository } = buildService();

      await service.updateAddonQuantities(orgId, { extraChannels: 15 });

      expect(subscriptionRepository.updateAddonQuantities).toHaveBeenCalledWith(
        orgId,
        { extraChannels: 15 }
      );
    });

    it('delegates a multi-column payload to the repository', async () => {
      const { service, subscriptionRepository } = buildService();

      await service.updateAddonQuantities(orgId, {
        extraStorageGb: 50,
        extraVideoExports: 100,
      });

      expect(subscriptionRepository.updateAddonQuantities).toHaveBeenCalledWith(
        orgId,
        { extraStorageGb: 50, extraVideoExports: 100 }
      );
    });
  });

  describe('pruneToPlanLimits', () => {
    it('prunes channels and seats to the effective limits after an add-on decrease', async () => {
      const { service, integrationService, organizationService, subscriptionRepository } =
        buildService();
      subscriptionRepository.getSubscription.mockResolvedValue({
        subscriptionTier: 'PRO',
        totalChannels: pricing.PRO.channel,
        extraStorageGb: 0,
        extraVideoExports: 0,
        extraChannels: 5,
        extraTeamMembers: 5,
        extraPosts: 0,
        extraBrandKits: 0,
        extraWebhooks: 0,
        extraCompetitors: 0,
        limitOverrides: null,
      });
      integrationService.getIntegrationsList.mockResolvedValue(
        Array.from({ length: 20 }, (_, i) => ({ id: `c${i}`, disabled: false }))
      );

      expect(await service.pruneToPlanLimits(orgId)).toBe(true);

      expect(subscriptionRepository.getSubscription).toHaveBeenCalledTimes(1);
      expect(integrationService.disableIntegrations).toHaveBeenCalledWith(
        orgId,
        20 - (pricing.PRO.channel + 5)
      );
      expect(organizationService.disableExcessNonOwnerUsers).toHaveBeenCalledWith(
        orgId,
        pricing.PRO.team_members + 5
      );
    });

    it('is a no-op when the organization has no subscription row', async () => {
      const { service, integrationService, organizationService, subscriptionRepository } =
        buildService();
      subscriptionRepository.getSubscription.mockResolvedValue(null);

      expect(await service.pruneToPlanLimits(orgId)).toBe(false);
      expect(integrationService.disableIntegrations).not.toHaveBeenCalled();
      expect(organizationService.disableExcessNonOwnerUsers).not.toHaveBeenCalled();
    });

    it('prunes a lapsed-grace row to STARTER with no add-ons or overrides', async () => {
      const { service, integrationService, organizationService, subscriptionRepository } =
        buildService();
      subscriptionRepository.getSubscription.mockResolvedValue({
        subscriptionTier: 'AGENCY',
        totalChannels: pricing.AGENCY.channel,
        gracePeriodEnd: new Date(Date.now() - 60_000),
        cancelAt: null,
        deletedAt: null,
        extraStorageGb: 0,
        extraVideoExports: 0,
        extraChannels: 50,
        extraTeamMembers: 10,
        extraPosts: 0,
        extraBrandKits: 0,
        extraWebhooks: 0,
        extraCompetitors: 0,
        limitOverrides: { channel: 200, team_members: 50 },
      });
      integrationService.getIntegrationsList.mockResolvedValue(
        Array.from({ length: 20 }, (_, i) => ({ id: `c${i}`, disabled: false }))
      );

      expect(await service.pruneToPlanLimits(orgId)).toBe(true);

      expect(integrationService.disableIntegrations).toHaveBeenCalledWith(
        orgId,
        20 - pricing.STARTER.channel
      );
      expect(organizationService.disableExcessNonOwnerUsers).toHaveBeenCalledWith(
        orgId,
        pricing.STARTER.team_members
      );
    });

    it('prunes a row past the cancelAt slack to STARTER with no add-ons or overrides', async () => {
      const { service, integrationService, organizationService, subscriptionRepository } =
        buildService();
      subscriptionRepository.getSubscription.mockResolvedValue({
        subscriptionTier: 'AGENCY',
        totalChannels: pricing.AGENCY.channel,
        gracePeriodEnd: null,
        cancelAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000),
        deletedAt: null,
        extraStorageGb: 0,
        extraVideoExports: 0,
        extraChannels: 50,
        extraTeamMembers: 10,
        extraPosts: 0,
        extraBrandKits: 0,
        extraWebhooks: 0,
        extraCompetitors: 0,
        limitOverrides: { channel: 200, team_members: 50 },
      });
      integrationService.getIntegrationsList.mockResolvedValue(
        Array.from({ length: 20 }, (_, i) => ({ id: `c${i}`, disabled: false }))
      );

      expect(await service.pruneToPlanLimits(orgId)).toBe(true);

      expect(integrationService.disableIntegrations).toHaveBeenCalledWith(
        orgId,
        20 - pricing.STARTER.channel
      );
      expect(organizationService.disableExcessNonOwnerUsers).toHaveBeenCalledWith(
        orgId,
        pricing.STARTER.team_members
      );
    });
  });

  describe('downgrade pruning with active add-on packs (effective limits)', () => {
    it('prunes channels to plan + surviving add-on packs, not the bare plan', async () => {
      const { service, integrationService, organizationService, subscriptionRepository } =
        buildService();

      // 4 active channels; downgrading to a 3-channel plan, but the org owns
      // 2 channel packs (10 extra channels) — nothing should be pruned.
      subscriptionRepository.getSubscription.mockResolvedValue({
        totalChannels: 30,
        extraStorageGb: 0,
        extraVideoExports: 0,
        extraChannels: 10,
        extraTeamMembers: 0,
        extraPosts: 0,
        extraBrandKits: 0,
        extraWebhooks: 0,
        extraCompetitors: 0,
        limitOverrides: null,
      });
      integrationService.getIntegrationsList.mockResolvedValue([
        { id: 'c1', disabled: false },
        { id: 'c2', disabled: false },
        { id: 'c3', disabled: false },
        { id: 'c4', disabled: false },
      ]);

      await service.modifySubscriptionByOrg(orgId, 3, 'STARTER');

      expect(integrationService.disableIntegrations).not.toHaveBeenCalled();
      expect(organizationService.disableExcessNonOwnerUsers).toHaveBeenCalledWith(
        orgId,
        pricing.STARTER.team_members
      );
    });

    it('a manual override wins over plan + add-ons when pruning', async () => {
      const { service, integrationService, organizationService, subscriptionRepository } =
        buildService();

      subscriptionRepository.getSubscription.mockResolvedValue({
        totalChannels: 30,
        extraStorageGb: 0,
        extraVideoExports: 0,
        extraChannels: 10,
        extraTeamMembers: 0,
        extraPosts: 0,
        extraBrandKits: 0,
        extraWebhooks: 0,
        extraCompetitors: 0,
        limitOverrides: { channel: 2, team_members: 5 },
      });
      integrationService.getIntegrationsList.mockResolvedValue([
        { id: 'c1', disabled: false },
        { id: 'c2', disabled: false },
        { id: 'c3', disabled: false },
        { id: 'c4', disabled: false },
      ]);

      await service.modifySubscriptionByOrg(orgId, 3, 'STARTER');

      expect(integrationService.disableIntegrations).toHaveBeenCalledWith(orgId, 2);
      expect(organizationService.disableExcessNonOwnerUsers).toHaveBeenCalledWith(
        orgId,
        5
      );
    });
  });

  describe('provider-scoped cancellation', () => {
    it('leaves a manual row and the org limits untouched when stripe cancels', async () => {
      const { service, integrationService, organizationService, subscriptionRepository } =
        buildService({
          subscriptionRepository: {
            getOrganizationByCustomerId: vi.fn().mockResolvedValue({ id: orgId }),
            getSubscriptionByCustomerId: vi.fn().mockResolvedValue({
              isLifetime: false,
              provider: 'manual',
            }),
          },
        });

      await service.deleteSubscription('cus_1', 'stripe');

      expect(integrationService.getIntegrationsList).not.toHaveBeenCalled();
      expect(integrationService.disableIntegrations).not.toHaveBeenCalled();
      expect(organizationService.disableExcessNonOwnerUsers).not.toHaveBeenCalled();
      expect(organizationService.reEnableNonOwnerUsers).not.toHaveBeenCalled();
      expect(subscriptionRepository.deleteSubscriptionByCustomerId).toHaveBeenCalledWith(
        'cus_1',
        'stripe'
      );
    });
  });

  describe('provider-transition plan replacements', () => {
    const activeIntegrations = [
      { id: 'c1', disabled: false },
      { id: 'c2', disabled: false },
      { id: 'c3', disabled: false },
      { id: 'c4', disabled: false },
    ];

    const existingRow = (provider: string, tier: BillingTier) => ({
      isLifetime: false,
      provider,
      subscriptionTier: tier,
      totalChannels: pricing[tier].channel,
      extraStorageGb: 0,
      extraVideoExports: 0,
      extraChannels: 0,
      extraTeamMembers: 0,
      extraPosts: 0,
      extraBrandKits: 0,
      extraWebhooks: 0,
      extraCompetitors: 0,
      limitOverrides: null,
    });

    it('prunes to the new plan when a paid checkout replaces a manual row', async () => {
      const { service, integrationService, organizationService, subscriptionRepository } =
        buildService({
          subscriptionRepository: {
            getSubscription: vi.fn().mockResolvedValue(existingRow('manual', 'STARTER')),
          },
        });
      integrationService.getIntegrationsList.mockResolvedValue(activeIntegrations);

      await service.createOrUpdateSubscription(
        false,
        'u1',
        'cus_1',
        pricing.TEAM.channel,
        'TEAM',
        'MONTHLY',
        null,
        undefined,
        orgId,
        'stripe'
      );

      expect(integrationService.getIntegrationsList).toHaveBeenCalledWith(orgId);
      expect(organizationService.disableExcessNonOwnerUsers).toHaveBeenCalledWith(
        orgId,
        pricing.TEAM.team_members
      );
      expect(subscriptionRepository.createOrUpdateSubscription).toHaveBeenCalledWith(
        false,
        'u1',
        'cus_1',
        pricing.TEAM.channel,
        'TEAM',
        'MONTHLY',
        null,
        undefined,
        { id: orgId },
        'stripe'
      );
    });

    it('prunes a stripe row when a manual grant lowers the tier', async () => {
      const { service, integrationService, organizationService, subscriptionRepository } =
        buildService({
          subscriptionRepository: {
            getSubscription: vi.fn().mockResolvedValue(existingRow('stripe', 'TEAM')),
          },
        });
      integrationService.getIntegrationsList.mockResolvedValue(activeIntegrations);

      await service.addSubscription(orgId, userId, 'STARTER');

      expect(integrationService.getIntegrationsList).toHaveBeenCalledWith(orgId);
      expect(integrationService.disableIntegrations).toHaveBeenCalledWith(
        orgId,
        activeIntegrations.length - pricing.STARTER.channel
      );
      expect(organizationService.disableExcessNonOwnerUsers).toHaveBeenCalledWith(
        orgId,
        pricing.STARTER.team_members
      );
      expect(subscriptionRepository.createOrUpdateSubscription).toHaveBeenCalledWith(
        false,
        expect.any(String),
        `manual:${orgId}`,
        pricing.STARTER.channel,
        'STARTER',
        'MONTHLY',
        null,
        undefined,
        { id: orgId },
        'manual'
      );
    });

    it('prunes a manual row when a paid checkout lowers the tier', async () => {
      const { service, integrationService, organizationService, subscriptionRepository } =
        buildService({
          subscriptionRepository: {
            getSubscription: vi.fn().mockResolvedValue(existingRow('manual', 'TEAM')),
          },
        });
      integrationService.getIntegrationsList.mockResolvedValue(activeIntegrations);

      await service.createOrUpdateSubscription(
        false,
        'u1',
        'cus_1',
        pricing.STARTER.channel,
        'STARTER',
        'MONTHLY',
        null,
        undefined,
        orgId,
        'stripe'
      );

      expect(integrationService.getIntegrationsList).toHaveBeenCalledWith(orgId);
      expect(integrationService.disableIntegrations).toHaveBeenCalledWith(
        orgId,
        activeIntegrations.length - pricing.STARTER.channel
      );
      expect(organizationService.disableExcessNonOwnerUsers).toHaveBeenCalledWith(
        orgId,
        pricing.STARTER.team_members
      );
      expect(subscriptionRepository.createOrUpdateSubscription).toHaveBeenCalledWith(
        false,
        'u1',
        'cus_1',
        pricing.STARTER.channel,
        'STARTER',
        'MONTHLY',
        null,
        undefined,
        { id: orgId },
        'stripe'
      );
    });

    it('re-enables pruned members when a paid upgrade replaces a manual row', async () => {
      const { service, integrationService, organizationService } = buildService({
        subscriptionRepository: {
          getSubscription: vi.fn().mockResolvedValue(existingRow('manual', 'STARTER')),
        },
      });
      integrationService.getIntegrationsList.mockResolvedValue(activeIntegrations);

      await service.createOrUpdateSubscription(
        false,
        'u1',
        'cus_1',
        pricing.TEAM.channel,
        'TEAM',
        'MONTHLY',
        null,
        undefined,
        orgId,
        'stripe'
      );

      expect(integrationService.getIntegrationsList).toHaveBeenCalledWith(orgId);
      expect(organizationService.reEnableNonOwnerUsers).toHaveBeenCalledWith(
        orgId,
        pricing.TEAM.team_members
      );
    });
  });

  describe('terminal cancellation pruning', () => {
    it('ignores soon-deleted add-ons and overrides when pruning to Starter', async () => {
      const { service, integrationService, organizationService, subscriptionRepository } =
        buildService({
          subscriptionRepository: {
            getOrganizationByCustomerId: vi.fn().mockResolvedValue({ id: orgId }),
            getSubscriptionByCustomerId: vi
              .fn()
              .mockResolvedValue({ isLifetime: false, provider: 'stripe' }),
            getSubscription: vi.fn().mockResolvedValue({
              totalChannels: 30,
              extraStorageGb: 0,
              extraVideoExports: 0,
              extraChannels: 10,
              extraTeamMembers: 0,
              extraPosts: 0,
              extraBrandKits: 0,
              extraWebhooks: 0,
              extraCompetitors: 0,
              limitOverrides: { team_members: 20 },
            }),
          },
        });
      integrationService.getIntegrationsList.mockResolvedValue([
        { id: 'c1', disabled: false },
        { id: 'c2', disabled: false },
        { id: 'c3', disabled: false },
        { id: 'c4', disabled: false },
      ]);

      await service.deleteSubscription('customer-1', 'stripe');

      expect(integrationService.disableIntegrations).toHaveBeenCalledWith(
        orgId,
        4 - pricing.STARTER.channel
      );
      expect(organizationService.disableExcessNonOwnerUsers).toHaveBeenCalledWith(
        orgId,
        pricing.STARTER.team_members
      );
      expect(subscriptionRepository.deleteSubscriptionByCustomerId).toHaveBeenCalledWith(
        'customer-1',
        'stripe'
      );
    });
  });

  describe('setLimitOverrides', () => {
    it('sets keys on an empty override map', async () => {
      const { service, subscriptionRepository } = buildService();
      subscriptionRepository.getSubscription.mockResolvedValue({
        limitOverrides: null,
      });

      await service.setLimitOverrides(orgId, { channel: 500 });

      expect(subscriptionRepository.setLimitOverrides).toHaveBeenCalledWith(orgId, {
        channel: 500,
      });
    });

    it('clears keys set to null and leaves absent keys untouched', async () => {
      const { service, subscriptionRepository } = buildService();
      subscriptionRepository.getSubscription.mockResolvedValue({
        limitOverrides: { channel: 500, team_members: 10 },
      });

      await service.setLimitOverrides(orgId, { channel: null, webhooks: 50 });

      expect(subscriptionRepository.setLimitOverrides).toHaveBeenCalledWith(orgId, {
        team_members: 10,
        webhooks: 50,
      });
    });

    it('rejects unknown keys with BadRequestException', async () => {
      const { service, subscriptionRepository } = buildService();

      await expect(
        service.setLimitOverrides(orgId, { analytics_retention_days: 30 })
      ).rejects.toThrow(BadRequestException);
      await expect(
        service.setLimitOverrides(orgId, { campaigns: 1 } as any)
      ).rejects.toThrow(BadRequestException);
      expect(subscriptionRepository.setLimitOverrides).not.toHaveBeenCalled();
    });

    it('throws NotFoundException when the org has no subscription row', async () => {
      const { service, subscriptionRepository } = buildService();
      subscriptionRepository.getSubscription.mockResolvedValue(null);

      await expect(
        service.setLimitOverrides(orgId, { channel: 500 })
      ).rejects.toThrow(NotFoundException);
      expect(subscriptionRepository.setLimitOverrides).not.toHaveBeenCalled();
    });
  });
});
